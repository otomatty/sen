import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { AuditAction } from "../../shared/audit";
import { auditPage, buildAuditQuery } from "../../shared/audit-query";
import type { InvitationCreateResponse, MutateResponse } from "../../shared/types";
import { devSignIn, dismissWelcome, inviteToken, uniqueEmail } from "./helpers";

const CLIENT = { "x-sen-client": "1" };
const WORKSPACE_NAME = "監査ログのテスト";

async function createWorkspace(page: Page) {
  const name = "監査 管理者";
  const email = await devSignIn(page, { name });
  const created = await page.request.post("/api/workspaces", { headers: CLIENT, data: { name: WORKSPACE_NAME } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { workspaceKey: ws } = (await created.json()) as { workspaceKey: string };
  const me = await page.request.get("/api/me");
  expect(me.ok(), await me.text()).toBeTruthy();
  const { user: { id } } = (await me.json()) as { user: { id: string } };
  return { ws, actor: { actor_id: id, actor_name: name, actor_email: email, actor_status: "member" } };
}

async function rename(request: APIRequestContext, ws: string, name: string) {
  const result = await request.post("/api/mutate", {
    params: { ws },
    headers: CLIENT,
    data: { ops: [{ clientId: randomUUID(), mutation: { type: "workspace.update", args: { name } } }] },
  });
  expect(result.ok(), await result.text()).toBeTruthy();
  const body = (await result.json()) as MutateResponse;
  expect(body.results[0]).toMatchObject({ ok: true });
}

async function invite(request: APIRequestContext, ws: string, email: string) {
  const result = await request.post("/api/invitations", {
    params: { ws },
    headers: CLIENT,
    data: { emails: [email], role: "member" },
  });
  expect(result.ok(), await result.text()).toBeTruthy();
  const body = (await result.json()) as InvitationCreateResponse;
  return body.results[0];
}

async function list(request: APIRequestContext, ws: string, params: Record<string, string> = {}) {
  const result = await request.get("/api/dev/audit-logs", { params: { ws, ...params } });
  expect(result.ok(), await result.text()).toBeTruthy();
  return (await result.json()) as ReturnType<typeof auditPage>;
}

test("名前の変更と招待が新しい順に記録される", async ({ page }) => {
  const { ws, actor } = await createWorkspace(page);
  const name = "変更後のワークスペース";
  await rename(page.request, ws, name);
  await rename(page.request, ws, name);
  const email = uniqueEmail("audit-invite");
  const { invitation } = await invite(page.request, ws, email);

  const { entries } = await list(page.request, ws);
  expect(entries.map((entry) => entry.action)).toEqual(["invitation.create", "workspace.rename", "workspace.create"]);
  expect(entries[0]).toMatchObject({
    ...actor, workspace_name: name, workspace_url_key: ws, target_type: "invitation", target_id: invitation.id, target_status: null,
  });
  expect(JSON.parse(entries[0].data)).toEqual({ email, role: "member" });
  expect(entries[1]).toMatchObject(actor);
  expect(JSON.parse(entries[1].data)).toEqual({ from: WORKSPACE_NAME, to: name });
});

test("同じ招待を並行して承諾しても参加の監査ログは 1 件だけ残る", async ({ page, browser }) => {
  const { ws } = await createWorkspace(page);
  const email = uniqueEmail("audit-member");
  const { link, invitation } = await invite(page.request, ws, email);
  const token = inviteToken(link);
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    await devSignIn(member, { email, name: "一般 メンバー" });
    const accept = () => member.request.post(`/api/invite/${token}/accept`, { headers: CLIENT, data: {} });
    const responses = await Promise.all([accept(), accept()]);
    expect(responses.map((response) => response.status()).sort()).toEqual([200, 404]);

    const { entries } = await list(member.request, ws, { action: "member.join" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actor_email: email, actor_status: "member", target_type: "user",
      target_id: entries[0].actor_id, target_name: "一般 メンバー", target_email: email, target_status: "member",
    });
    expect(JSON.parse(entries[0].data)).toEqual({ role: "member", invitationId: invitation.id });
  } finally {
    await context.close();
  }
});

test("操作と実行者で絞り込み、カーソルで 1 件ずつ取得できる", async ({ page }) => {
  const { ws, actor } = await createWorkspace(page);
  await invite(page.request, ws, uniqueEmail("audit-first"));
  await invite(page.request, ws, uniqueEmail("audit-second"));
  const filters = { action: "invitation.create", actor: actor.actor_id };
  const all = await list(page.request, ws, filters);
  expect(all.entries).toHaveLength(2);
  expect(await list(page.request, ws, { ...filters, actor: actor.actor_email })).toEqual(all);
  expect(all.entries.every((entry) => entry.action === "invitation.create")).toBe(true);
  expect((await list(page.request, ws, { ...filters, actor: randomUUID() })).entries).toEqual([]);

  const first = await list(page.request, ws, { ...filters, limit: "1" });
  expect(first.entries).toEqual([all.entries[0]]);
  expect(first.nextCursor).toBeTruthy();
  const second = await list(page.request, ws, { ...filters, limit: "1", before: first.nextCursor! });
  expect(second).toEqual({ entries: [all.entries[1]], nextCursor: null });

  const invalid = await page.request.get("/api/dev/audit-logs", { params: { ws, action: "toString" } });
  expect(invalid.status()).toBe(400);
});

test("招待の差し替えとドメイン制限による取り消しが記録される", async ({ page }) => {
  const { ws, actor } = await createWorkspace(page);
  const email = uniqueEmail("audit-revoke", "outside.example.com");
  const original = await invite(page.request, ws, email);
  const replacement = await invite(page.request, ws, email);

  for (const domains of [["example.com"], ["example.com"], ["example.com", "allowed.example.com"]]) {
    const response = await page.request.post("/api/mutate", {
      params: { ws },
      headers: CLIENT,
      data: {
        ops: [{ clientId: randomUUID(), mutation: { type: "workspace.setAllowedDomains", args: { domains } } }],
      },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    expect(((await response.json()) as MutateResponse).results[0]).toMatchObject({ ok: true });
  }
  const { entries: changes } = await list(page.request, ws, { action: "workspace.allowed_domains" });
  expect(changes).toHaveLength(2);
  expect(changes.map(({ data }) => JSON.parse(data))).toEqual(expect.arrayContaining([
    { from: [], to: ["example.com"] },
    { from: ["example.com"], to: ["example.com", "allowed.example.com"] },
  ]));

  const { entries } = await list(page.request, ws, { action: "invitation.revoke" });
  expect(entries).toHaveLength(2);
  expect(entries.every((entry) => entry.actor_id === actor.actor_id)).toBe(true);
  const reasons = Object.fromEntries(entries.map(({ target_id, data }) => [target_id, JSON.parse(data)]));
  expect(reasons).toEqual({
    [original.invitation.id]: { email, reason: "replaced" },
    [replacement.invitation.id]: { email, reason: "domain_restricted" },
  });
});

test("通常の API は管理者にも監査ログを返さない", async ({ page }) => {
  const { ws } = await createWorkspace(page);
  const response = await page.request.get("/api/audit-logs", { params: { ws } });
  expect(response.status()).toBe(404);
});

test("管理者の設定ナビゲーションに監査ログは表示されない", async ({ page }) => {
  const { ws } = await createWorkspace(page);
  await page.goto(`/${ws}/settings`);
  await dismissWelcome(page);

  await expect(page.getByRole("link", { name: "全般" })).toBeVisible();
  await expect(page.getByRole("link", { name: "監査ログ", exact: true })).toHaveCount(0);
});

test("運用 CLI でローカル D1 に記録した操作を読める", async ({ page, browser }, testInfo) => {
  const { ws, actor } = await createWorkspace(page);
  const name = "CLI で確認するワークスペース";
  await rename(page.request, ws, name);
  const persist = testInfo.config.webServer?.env?.SEN_PERSIST_DIR;
  expect(persist).toBeTruthy();
  const cli = (...args: string[]) => execFileSync("bun", [
    "run", "audit-log", "--", "--workspace", ws, "--local", "--persist-to", persist!, ...args,
  ], { encoding: "utf8", timeout: 30_000 });
  const output = cli("--json");
  const { entries } = JSON.parse(output) as ReturnType<typeof auditPage>;
  expect(entries[0]).toMatchObject({ ...actor, action: "workspace.rename", workspace_url_key: ws });
  expect(JSON.parse(entries[0].data)).toEqual({ from: WORKSPACE_NAME, to: name });

  const email = uniqueEmail("audit-cli-member");
  const { link } = await invite(page.request, ws, email);
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    await devSignIn(member, { email, name: "CLI メンバー" });
    const joined = await member.request.post(`/api/invite/${inviteToken(link)}/accept`, { headers: CLIENT, data: {} });
    expect(joined.ok(), await joined.text()).toBeTruthy();
    const [{ target_id: userId }] = (await list(page.request, ws, { action: "member.join" })).entries;
    const removed = await page.request.post("/api/mutate", {
      params: { ws }, headers: CLIENT,
      data: { ops: [{ clientId: randomUUID(), mutation: { type: "member.remove", args: { userId } } }] },
    });
    expect(removed.ok(), await removed.text()).toBeTruthy();
    expect(((await removed.json()) as MutateResponse).results[0]).toMatchObject({ ok: true });

    const text = cli("--since", "24h", "--until", "0h", "--limit", "1");
    expect(text).toContain(` | CLI メンバー <${email}> [退出] | `);
    const next = text.trimEnd().split("\n").at(-1)!;
    expect(next).not.toContain("24h");
    expect(next).not.toContain("0h");
    const bounds = next.match(/--(?:since|until)=-?\d+/g) ?? [];
    expect(bounds).toHaveLength(2);
    const cursor = next.match(/--before (\S+)$/)?.[1];
    expect(cursor).toBeTruthy();
    const second = JSON.parse(cli("--json", ...bounds, "--limit", "1", "--before", cursor!)) as ReturnType<typeof auditPage>;
    expect(second.entries[0]).toMatchObject({ action: "member.join", target_id: userId });
  } finally {
    await context.close();
  }
});

test("監査ログの検索条件を検証し、単一の SELECT を組み立てる", () => {
  expect(() => buildAuditQuery({ workspace: "invalid'key" })).toThrow("URL キー");
  expect(() => buildAuditQuery({ actor: "o'neil@example.com" })).toThrow("UUID またはメールアドレス");
  expect(() => buildAuditQuery({ action: "toString" as AuditAction })).toThrow("操作");
  expect(() => buildAuditQuery({ workspace: "acme", accountOnly: true })).toThrow("同時に指定できません");
  expect(() => buildAuditQuery({ before: "2026.bad-id" })).toThrow("カーソル");
  expect(() => buildAuditQuery({ limit: 501 })).toThrow("1〜500");
  const { sql } = buildAuditQuery({
    workspace: "acme", actor: "user@example.com", action: "member.remove", since: 1, until: 200,
    limit: 1, before: `100.${randomUUID()}`,
  });
  expect(sql).toMatch(/^SELECT /);
  expect(sql).not.toContain(";");
});
