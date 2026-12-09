import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type APIResponse, type Page } from "@playwright/test";
// @ts-expect-error 型定義のない CommonJS モジュール
import initSqlJs from "sql.js";
import type { AuditRow } from "../../shared/audit-query";
import type { AccountDeletionPreview, BootstrapPayload, InvitationCreateResponse, Me, Mutation } from "../../shared/types";
import { USER_REFS } from "../../worker/user-refs";
import { workspaceDeleteStatements } from "../../worker/workspace-delete";
import { devSignIn, dismissWelcome, inviteToken, uniqueEmail } from "./helpers";

const CLIENT = { "x-sen-client": "1" };

async function json<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json() as Promise<T>;
}

async function createWorkspace(page: Page, name: string) {
  const response = await page.request.post("/api/workspaces", { headers: CLIENT, data: { name } });
  return (await json<{ workspaceKey: string }>(response)).workspaceKey;
}

async function bootstrap(page: Page, ws: string) {
  return json<BootstrapPayload>(await page.request.get("/api/bootstrap", { params: { ws } }));
}

async function invite(page: Page, ws: string, email: string) {
  const response = await page.request.post("/api/invitations", {
    params: { ws }, headers: CLIENT, data: { emails: [email], role: "member" },
  });
  return (await json<InvitationCreateResponse>(response)).results[0];
}

async function accept(page: Page, link: string) {
  await json(await page.request.post(`/api/invite/${inviteToken(link)}/accept`, { headers: CLIENT, data: {} }));
}

async function mutate(page: Page, ws: string, ...mutations: Mutation[]) {
  const response = await page.request.post("/api/mutate", {
    params: { ws }, headers: CLIENT, data: { ops: mutations.map((mutation) => ({ clientId: randomUUID(), mutation })) },
  });
  const { results } = await json<{ results: { ok: boolean }[] }>(response);
  expect(results).toHaveLength(mutations.length);
  for (const result of results) expect(result).toMatchObject({ ok: true });
}

function preview(page: Page) {
  return page.request.get("/api/me/deletion").then(json<AccountDeletionPreview>);
}

function deleteAccount(page: Page, confirmEmail: string) {
  return page.request.delete("/api/me", {
    headers: { ...CLIENT, origin: new URL(test.info().project.use.baseURL!).origin }, data: { confirmEmail },
  });
}

function me(page: Page) {
  return page.request.get("/api/me").then(json<{ user: Me | null }>);
}

async function audit(page: Page, params: Record<string, string>) {
  return (await json<{ entries: AuditRow[] }>(await page.request.get("/api/dev/audit-logs", { params }))).entries;
}

test("削除確認で、一人のワークスペース・管理者が自分だけのワークスペース・一般参加を区別する", async ({ page, browser }) => {
  const email = await devSignIn(page);
  const own = await createWorkspace(page, "自分だけ");
  const blocked = await createWorkspace(page, "管理者は自分だけ");
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    const otherEmail = await devSignIn(other);
    await accept(other, (await invite(page, blocked, otherEmail)).link);
    const joined = await createWorkspace(other, "一般参加");
    await accept(page, (await invite(other, joined, email)).link);

    const result = await preview(page);
    expect(result).toMatchObject({ email, sessionFresh: true, canDelete: false });
    expect(result.workspaces).toHaveLength(3);
    expect(result.workspaces).toEqual(expect.arrayContaining([
      expect.objectContaining({ urlKey: own, role: "admin", memberCount: 1, outcome: "delete_workspace" }),
      expect.objectContaining({
        urlKey: blocked, role: "admin", memberCount: 2, outcome: "blocked",
        reason: "ほかのメンバーを管理者にしてから削除してください",
      }),
      expect.objectContaining({ urlKey: joined, role: "member", memberCount: 2, outcome: "leave" }),
    ]));

    const rejected = await deleteAccount(page, email);
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toEqual({ error: "管理者は自分だけ：ほかのメンバーを管理者にしてから削除してください" });
    expect(await preview(page)).toEqual(result);
    expect((await bootstrap(other, blocked)).users.map((user) => user.email)).toContain(email);
    expect(await audit(other, { actor: email, action: "account.delete" })).toEqual([]);
  } finally {
    await otherContext.close();
  }
});

test("削除で担当・購読・リードが解除され、課題とコメントと監査ログは残る", async ({ page, browser }) => {
  const name = "削除 テスト";
  const email = await devSignIn(page, { name });
  const ownName = "削除するワークスペース";
  const own = await createWorkspace(page, ownName);
  const ownId = (await bootstrap(page, own)).workspace.id;
  const userId = (await me(page)).user!.id;
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await devSignIn(other);
    const shared = await createWorkspace(other, "残すワークスペース");
    await accept(page, (await invite(other, shared, email)).link);
    const pending = await createWorkspace(other, "未承諾の招待");
    const { invitation } = await invite(other, pending, email);
    const before = await bootstrap(other, shared);
    const issueId = randomUUID();
    const commentId = randomUUID();
    const projectId = randomUUID();
    await mutate(page, shared,
      { type: "issue.create", args: { id: issueId, teamId: before.teams[0].id, title: "残す課題", assigneeId: userId } },
      { type: "issue.update", args: { id: issueId, patch: { subscriberIds: [before.me.id, userId] } } },
      { type: "comment.create", args: { id: commentId, issueId, body: "残すコメント" } },
      { type: "project.create", args: { id: projectId, name: "残すプロジェクト", leadId: userId } },
    );
    const withMember = await bootstrap(other, shared);
    const { lastSyncId } = withMember;
    expect(withMember.issues.find(({ id }) => id === issueId)).toMatchObject({
      assigneeId: userId, subscriberIds: [before.me.id, userId],
    });
    expect(await preview(page)).toMatchObject({ canDelete: true, sessionFresh: true });

    expect(await json(await deleteAccount(page, email.toUpperCase()))).toEqual({ ok: true });
    expect((await me(page)).user).toBeNull();
    expect((await page.request.get("/api/me/deletion")).status()).toBe(401);
    expect((await other.request.get("/api/bootstrap", { params: { ws: own } })).status()).toBe(404);

    const after = await bootstrap(other, shared);
    expect(after.users.map(({ id }) => id)).not.toContain(userId);
    expect(after.issues.find(({ id }) => id === issueId)).toMatchObject({
      assigneeId: null, subscriberIds: [before.me.id], creatorId: userId,
    });
    expect(after.projects.find(({ id }) => id === projectId)).toMatchObject({ leadId: null });
    const thread = await json(await other.request.get(`/api/issues/${issueId}/thread`, { params: { ws: shared } }));
    expect(thread).toMatchObject({ comments: [expect.objectContaining({ id: commentId, userId, body: "残すコメント" })] });
    const sync = await json(await other.request.get("/api/sync", { params: { ws: shared, after: lastSyncId } }));
    expect(sync).toMatchObject({ changes: expect.arrayContaining([
      expect.objectContaining({ entity: "user", entityId: userId, op: "delete" }),
      expect.objectContaining({ entity: "issue", entityId: issueId, op: "upsert", data: expect.objectContaining({ assigneeId: null }) }),
      expect.objectContaining({ entity: "project", entityId: projectId, op: "upsert", data: expect.objectContaining({ leadId: null }) }),
    ]) });

    const [deleted] = await audit(other, { accountOnly: "1", actor: userId, action: "account.delete" });
    expect(deleted).toMatchObject({
      workspace_id: null, actor_id: userId, actor_status: "deleted", actor_name: name, actor_email: email,
      target_type: "user", target_id: userId, target_status: "deleted", target_name: name, target_email: email,
    });
    expect(JSON.parse(deleted.data).workspaces).toEqual(expect.arrayContaining([
      { id: ownId, name: ownName, outcome: "delete_workspace" },
      { id: before.workspace.id, name: before.workspace.name, outcome: "leave" },
    ]));
    const [workspaceDeleted] = await audit(other, { actor: userId, action: "workspace.delete" });
    expect(workspaceDeleted.workspace_id).toBe(ownId);
    expect(JSON.parse(workspaceDeleted.data)).toEqual({ name: ownName, urlKey: own, reason: "account_deleted" });
    const [left] = await audit(other, { ws: shared, actor: userId, action: "account.delete" });
    expect(JSON.parse(left.data)).toEqual({ outcome: "leave" });
    const [revoked] = await audit(other, { ws: pending, actor: userId, action: "invitation.revoke" });
    expect(revoked.target_id).toBe(invitation.id);
    expect(JSON.parse(revoked.data)).toEqual({ email, reason: "account_deleted" });
    const pendingList = await json(await other.request.get("/api/invitations", { params: { ws: pending } }));
    expect(pendingList).toMatchObject({ invitations: [] });
  } finally {
    await otherContext.close();
  }
});

test("確認メールが違う場合と古いセッションでは削除できない", async ({ page }) => {
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "削除を拒否するテスト");
  const initial = await preview(page);
  const wrong = await deleteAccount(page, uniqueEmail());
  expect(wrong.status()).toBe(400);
  expect(await wrong.json()).toEqual({ error: "確認のメールアドレスが一致しません" });
  expect(await preview(page)).toEqual(initial);

  await json(await page.request.post("/api/dev/age-session", { headers: CLIENT }));
  expect(await preview(page)).toEqual({ ...initial, sessionFresh: false });
  const stale = await deleteAccount(page, email);
  expect(stale.status()).toBe(403);
  expect(await stale.json()).toEqual({
    error: "安全のため、もう一度ログインしてから削除してください", code: "reauth_required",
  });
  expect((await bootstrap(page, ws)).me.email).toBe(email);
});

test("同じブラウザに残るアカウントに切り替わる", async ({ page }) => {
  const remaining = await devSignIn(page);
  const email = await devSignIn(page);
  expect((await me(page)).user?.email).toBe(email);
  expect(await json(await deleteAccount(page, email))).toEqual({ ok: true });
  expect((await me(page)).user?.email).toBe(remaining);
});

test("同じ Google の sub で再登録すると新しい ID になり、再登録の監査ログが一度だけ残る", async ({ page }) => {
  const email = await devSignIn(page);
  const googleSub = randomUUID();
  const linkGoogle = async () => {
    await json(await page.request.post("/api/auth/dev/google-account", {
      headers: { ...CLIENT, origin: new URL(test.info().project.use.baseURL!).origin }, data: { googleSub },
    }));
  };
  await linkGoogle();
  const previousId = (await me(page)).user!.id;
  expect(await audit(page, { accountOnly: "1", actor: previousId, action: "account.recreate" })).toEqual([]);
  await json(await deleteAccount(page, email));

  await devSignIn(page, { email });
  await linkGoogle();
  const currentId = (await me(page)).user!.id;
  expect(currentId).not.toBe(previousId);
  await me(page);
  const entries = await audit(page, { accountOnly: "1", actor: currentId, action: "account.recreate" });
  expect(entries).toHaveLength(1);
  expect(JSON.parse(entries[0].data)).toEqual({ previousUserIds: [previousId] });
});

async function migrationColumns(): Promise<[table: string, column: string][]> {
  const dir = resolve("migrations");
  const { Database } = await initSqlJs();
  const db = new Database();
  try {
    // CREATE TABLE と ALTER TABLE を適用した現在の列を調べる。廃止済みの sessions は対象外。
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
      db.run(readFileSync(resolve(dir, file), "utf8"));
    }
    return db.exec(`SELECT t.name, c.name FROM sqlite_schema t JOIN pragma_table_info(t.name) c
      WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'`)[0].values;
  } finally {
    db.close();
  }
}

test("ユーザーを参照するすべての列にアカウント削除時の扱いがある", async () => {
  const expected = (await migrationColumns())
    .filter(([, column]) => /^(?:user_id|actor_id|creator_id|assignee_id|lead_id|uploader_id|\w+_by|subscriber_ids)$/.test(column))
    .map(([table, column]) => `${table}.${column}`);
  expect(USER_REFS.map(({ table, column }) => `${table}.${column}`).sort()).toEqual(expected.sort());
});

test("workspace_id を持つすべてのテーブルを削除する。監査ログは保存する", async () => {
  const expected = (await migrationColumns())
    .filter(([table, column]) => table !== "audit_logs" && column === "workspace_id")
    .map(([table]) => table);
  const db = { prepare: (sql: string) => ({ bind: () => sql }) } as unknown as D1Database;
  const statements = workspaceDeleteStatements(db, "workspace-id") as unknown as string[];
  const directDeletes = statements.flatMap((sql) => /^DELETE FROM (\w+) WHERE workspace_id = \?$/.exec(sql)?.[1] ?? []);
  expect(directDeletes.sort()).toEqual(expected.sort());
  expect(statements).toContain("DELETE FROM workspaces WHERE id = ?");
  for (const child of ["attachment_refs", "oauth_access_tokens", "oauth_refresh_used"]) {
    expect(statements.some((sql) => sql.startsWith(`DELETE FROM ${child} WHERE`))).toBe(true);
  }
});

async function openDeletionDialog(page: Page, ws: string) {
  await page.goto(`/${ws}/settings`);
  await dismissWelcome(page);
  await page.getByRole("link", { name: "プロフィールと表示" }).click();
  await page.getByRole("button", { name: "アカウントを削除…", exact: true }).click();
  return page.getByTestId("delete-account-dialog");
}

test("ワークスペースごとの扱いを確認し、メールアドレスを入力してアカウントを削除できる", async ({ page, browser }) => {
  const email = await devSignIn(page);
  const own = await createWorkspace(page, "自分だけのワークスペース");
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await devSignIn(other);
    const joined = await createWorkspace(other, "一般メンバーのワークスペース");
    await accept(page, (await invite(other, joined, email)).link);

    const dialog = await openDeletionDialog(page, own);
    await expect(dialog.getByText("このワークスペースから外れます", { exact: true })).toBeVisible();
    await expect(dialog.getByText("あなたしかいないため、ワークスペースごと削除されます", { exact: true })).toBeVisible();
    const remove = dialog.getByRole("button", { name: "アカウントを削除する" });
    const confirmation = dialog.getByLabel(`確認のため、メールアドレス（${email}）を入力してください`);
    await expect(remove).toBeDisabled();
    await confirmation.fill(uniqueEmail());
    await expect(remove).toBeDisabled();
    await confirmation.fill(email.toUpperCase());
    await expect(remove).toBeEnabled();
    await remove.click();

    await expect(page).toHaveURL(/\/login$/);
    const notice = page.getByTestId("login-form").getByRole("status");
    await expect(notice).toHaveText("アカウントを削除しました");
    await page.reload();
    await expect(page.getByTestId("login-form")).toBeVisible();
    await expect(notice).toHaveCount(0);
  } finally {
    await otherContext.close();
  }
});

test("自分が唯一の管理者のワークスペースにほかのメンバーがいると削除できない", async ({ page, browser }) => {
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "管理者は自分だけのワークスペース");
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    const otherEmail = await devSignIn(other);
    await accept(other, (await invite(page, ws, otherEmail)).link);

    const dialog = await openDeletionDialog(page, ws);
    await expect(dialog.getByText("ほかのメンバーを管理者にしてから削除してください")).toBeVisible();
    await expect(dialog.getByRole("link", { name: "メンバーの設定" })).toHaveAttribute("href", `/${ws}/settings/members`);
    await dialog.getByLabel("確認のため、メールアドレス").fill(email);
    await expect(dialog.getByRole("button", { name: "アカウントを削除する" })).toBeDisabled();
  } finally {
    await otherContext.close();
  }
});

test("古いセッションでは再ログインの案内が出て削除できない", async ({ page }) => {
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "再ログインを確認するワークスペース");
  await json(await page.request.post("/api/dev/age-session", { headers: CLIENT }));

  const dialog = await openDeletionDialog(page, ws);
  await expect(dialog.getByText("安全のため、もう一度ログインしてから削除してください")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Google でログインし直す" })).toBeVisible();
  await dialog.getByLabel("確認のため、メールアドレス").fill(email);
  await expect(dialog.getByRole("button", { name: "アカウントを削除する" })).toBeDisabled();
});

test("スマホ幅で再ログインから戻ったときに削除ダイアログが画面内に開く", async ({ page }) => {
  const viewport = { width: 390, height: 844 };
  await page.setViewportSize(viewport);
  await devSignIn(page);
  const ws = await createWorkspace(page, "スマホ幅で確認するワークスペース");
  const profile = `/${ws}/settings/profile`;
  await page.goto(`${profile}?delete=1`);
  await dismissWelcome(page);

  const dialog = page.getByTestId("delete-account-dialog");
  await expect(dialog.getByText("ワークスペースごとの扱い")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${profile}$`));
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect(dialog).toBeHidden();
});
