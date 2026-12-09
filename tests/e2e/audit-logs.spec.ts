import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { AuditLogListResponse } from "../../shared/audit";
import type { InvitationCreateResponse, MutateResponse } from "../../shared/types";
import { devSignIn, uniqueEmail } from "./helpers";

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
  return { ws, actor: { id, name, email, status: "member" } };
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
  const result = await request.get("/api/audit-logs", { params: { ws, ...params } });
  expect(result.ok(), await result.text()).toBeTruthy();
  return (await result.json()) as AuditLogListResponse;
}

test("管理者が名前の変更と招待を新しい順に確認できる", async ({ page }) => {
  const { ws, actor } = await createWorkspace(page);
  const name = "変更後のワークスペース";
  await rename(page.request, ws, name);
  await rename(page.request, ws, name);
  const email = uniqueEmail("audit-invite");
  const { invitation } = await invite(page.request, ws, email);

  const { entries } = await list(page.request, ws);
  expect(entries.map((entry) => entry.action)).toEqual(["invitation.create", "workspace.rename", "workspace.create"]);
  expect(entries[0]).toMatchObject({
    actor, targetType: "invitation", targetId: invitation.id, targetUser: null, data: { email, role: "member" },
  });
  expect(entries[1]).toMatchObject({ actor, data: { from: WORKSPACE_NAME, to: name } });
});

test("一般メンバーは監査ログを取得できない", async ({ page, browser }) => {
  const { ws } = await createWorkspace(page);
  const email = uniqueEmail("audit-member");
  const { link, invitation } = await invite(page.request, ws, email);
  const token = new URL(link).pathname.split("/").at(-1);
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    await devSignIn(member, { email, name: "一般 メンバー" });
    const joined = await member.request.post(`/api/invite/${token}/accept`, { headers: CLIENT, data: {} });
    expect(joined.ok(), await joined.text()).toBeTruthy();

    const denied = await member.request.get("/api/audit-logs", { params: { ws } });
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toEqual({ error: "監査ログは管理者だけが見られます" });

    const { entries } = await list(page.request, ws, { action: "member.join" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actor: { email, status: "member" }, targetType: "user", data: { role: "member", invitationId: invitation.id },
    });
    expect(entries[0].actor).toEqual(entries[0].targetUser);
  } finally {
    await context.close();
  }
});

test("操作と実行者で絞り込み、カーソルで 1 件ずつ取得できる", async ({ page }) => {
  const { ws, actor } = await createWorkspace(page);
  await invite(page.request, ws, uniqueEmail("audit-first"));
  await invite(page.request, ws, uniqueEmail("audit-second"));
  const filters = { action: "invitation.create", actor: actor.id };
  const all = await list(page.request, ws, filters);
  expect(all.entries).toHaveLength(2);
  expect(all.entries.every((entry) => entry.action === "invitation.create")).toBe(true);
  expect((await list(page.request, ws, { ...filters, actor: randomUUID() })).entries).toEqual([]);

  const first = await list(page.request, ws, { ...filters, limit: "1" });
  expect(first.entries).toEqual([all.entries[0]]);
  expect(first.nextCursor).toBeTruthy();
  const second = await list(page.request, ws, { ...filters, limit: "1", before: first.nextCursor! });
  expect(second).toEqual({ entries: [all.entries[1]], nextCursor: null });

  const invalid = await page.request.get("/api/audit-logs", { params: { ws, action: "toString" } });
  expect(invalid.status()).toBe(400);
});
