import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type APIResponse, type Page } from "@playwright/test";
// @ts-expect-error 型定義のない CommonJS モジュール
import initSqlJs from "sql.js";
import type { AuditRow } from "../../shared/audit-query";
import type { AccountDeletionPreview, BootstrapPayload, InvitationCreateResponse, Me, Mutation, SyncChange } from "../../shared/types";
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

function confirmedWorkspaces({ workspaces }: AccountDeletionPreview) {
  return workspaces.flatMap(({ id, outcome }) => outcome === "blocked" ? [] : [{ id, outcome }]);
}

async function deleteAccount(page: Page, confirmEmail: string, workspaces?: ReturnType<typeof confirmedWorkspaces>) {
  return page.request.delete("/api/me", {
    headers: { ...CLIENT, origin: new URL(test.info().project.use.baseURL!).origin },
    data: { confirmEmail, workspaces: workspaces ?? confirmedWorkspaces(await preview(page)) },
  });
}

function me(page: Page) {
  return page.request.get("/api/me").then(json<{ user: Me | null }>);
}

async function audit(page: Page, params: Record<string, string>) {
  return (await json<{ entries: AuditRow[] }>(await page.request.get("/api/dev/audit-logs", { params }))).entries;
}

async function cleanupJobs(page: Page, target: string) {
  const { jobs } = await json<{ jobs: { target: string; next_at: number }[] }>(
    await page.request.get("/api/dev/cleanup-jobs"),
  );
  return jobs.filter((job) => job.target === target);
}

function localD1<T>(sql: string): T[] {
  const persist = test.info().config.webServer?.env?.SEN_PERSIST_DIR;
  expect(persist).toBeTruthy();
  const output = execFileSync("bunx", [
    "wrangler", "d1", "execute", "sen-db", "--local", "--persist-to", persist!, "--json", "--command", sql,
  ], { encoding: "utf8", timeout: 30_000 });
  const [result] = JSON.parse(output) as { success: boolean; results: T[] }[];
  expect(result.success).toBe(true);
  return result.results;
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

    const dialog = await openDeletionDialog(page, own);
    await expect(dialog.getByRole("status").filter({ hasText: "削除する前に、1 件の対応が必要です" })).toBeVisible();
    for (const [name, label] of [["自分だけ", "一緒に削除"], ["管理者は自分だけ", "対応が必要"], ["一般参加", "外れる"]]) {
      const row = dialog.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
      await expect(row.locator(".pill")).toHaveText(label);
    }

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
  const githubLogin = `deleted-${randomUUID().slice(0, 8)}`;
  const ownName = "削除するワークスペース";
  const own = await createWorkspace(page, ownName);
  const ownId = (await bootstrap(page, own)).workspace.id;
  const userId = (await me(page)).user!.id;
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await devSignIn(other);
    const shared = await createWorkspace(other, "残すワークスペース");
    const accepted = await invite(other, shared, email);
    await accept(page, accepted.link);
    const pending = await createWorkspace(other, "未承諾の招待");
    const { invitation } = await invite(other, pending, email);
    await mutate(other, shared, { type: "member.update", args: { userId, role: "admin" } });
    const outgoing = await invite(page, shared, uniqueEmail());
    const before = await bootstrap(other, shared);
    const issueId = randomUUID();
    const reassignedIssueId = randomUUID();
    const commentId = randomUUID();
    const projectId = randomUUID();
    await mutate(page, shared,
      { type: "user.update", args: { githubLogin } },
      { type: "issue.create", args: { id: issueId, teamId: before.teams[0].id, title: "残す課題", assigneeId: userId } },
      { type: "issue.create", args: { id: reassignedIssueId, teamId: before.teams[0].id, title: "削除直前に担当が変わる課題", assigneeId: null } },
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
    const readSync = async (cursor: number) => (await json<{ changes: SyncChange[] }>(
      await other.request.get("/api/sync", { params: { ws: shared, after: cursor } }),
    )).changes;
    const userChanges = (entries: SyncChange[]) => entries.filter(({ entity, entityId }) => entity === "user" && entityId === userId);
    expect(userChanges(await readSync(0))).toContainEqual(expect.objectContaining({
      op: "upsert", data: expect.objectContaining({ name, email, githubLogin }),
    }));

    expect(userId).toMatch(/^[0-9a-f-]+$/i);
    // 削除 batch が始まってから、参照の解除より前に担当が変わる状況を再現する。
    localD1(`CREATE TRIGGER assign_issue_during_account_deletion AFTER INSERT ON deleted_users
      WHEN new.id = '${userId}' BEGIN UPDATE issues SET assignee_id = new.id WHERE id = '${reassignedIssueId}'; END;`);
    try {
      expect(await json(await deleteAccount(page, email.toUpperCase()))).toEqual({ ok: true });
    } finally {
      localD1("DROP TRIGGER assign_issue_during_account_deletion");
    }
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
    expect(await readSync(lastSyncId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity: "user", entityId: userId, op: "delete" }),
      expect.objectContaining({ entity: "issue", entityId: issueId, op: "upsert", data: expect.objectContaining({ assigneeId: null }) }),
      expect.objectContaining({ entity: "issue", entityId: reassignedIssueId, op: "upsert", data: expect.objectContaining({ assigneeId: null }) }),
      expect.objectContaining({ entity: "project", entityId: projectId, op: "upsert", data: expect.objectContaining({ leadId: null }) }),
    ]));
    expect(userChanges(await readSync(0))).toEqual([expect.objectContaining({ op: "delete", data: null })]);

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
    // 削除したワークスペースも、URL キーで記録を探せる
    const ownHistory = await audit(other, { ws: own });
    expect(ownHistory.map(({ action }) => action)).toEqual(expect.arrayContaining(["workspace.create", "account.delete", "workspace.delete"]));
    for (const row of ownHistory) expect(row).toMatchObject({ workspace_id: ownId, workspace_name: ownName, workspace_url_key: own });
    const [left] = await audit(other, { ws: shared, actor: userId, action: "account.delete" });
    expect(JSON.parse(left.data)).toEqual({ outcome: "leave" });
    const [revoked] = await audit(other, { ws: pending, actor: userId, action: "invitation.revoke" });
    expect(revoked.target_id).toBe(invitation.id);
    expect(JSON.parse(revoked.data)).toEqual({ email, reason: "account_deleted" });
    const pendingList = await json(await other.request.get("/api/invitations", { params: { ws: pending } }));
    expect(pendingList).toMatchObject({ invitations: [] });
    const deletedInviteIds = [accepted.invitation.id, invitation.id];
    for (const id of deletedInviteIds) expect(id).toMatch(/^[0-9a-f-]+$/i);
    expect(localD1(`SELECT id FROM invitations WHERE id IN ('${deletedInviteIds.join("', '")}')`)).toEqual([]);
    const sharedInvitations = await json(await other.request.get("/api/invitations", { params: { ws: shared } }));
    expect(sharedInvitations).toMatchObject({
      invitations: expect.arrayContaining([expect.objectContaining({ id: outgoing.invitation.id })]),
    });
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

test("確認したワークスペースがないか形式が違うと 400 になる", async ({ page }) => {
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "確認内容が必要なワークスペース");
  const before = await preview(page);
  const [{ id }] = before.workspaces;

  for (const data of [
    { confirmEmail: email },
    { confirmEmail: email, workspaces: { id, outcome: "delete_workspace" } },
    { confirmEmail: email, workspaces: [null] },
    { confirmEmail: email, workspaces: [{ outcome: "delete_workspace" }] },
    { confirmEmail: email, workspaces: [{ id, outcome: "blocked" }] },
  ]) {
    const response = await page.request.delete("/api/me", { headers: CLIENT, data });
    expect(response.status()).toBe(400);
    expect(await response.json()).toEqual({ error: "確認した内容がありません。画面を開き直してください" });
  }
  expect(await preview(page)).toEqual(before);
  expect((await bootstrap(page, ws)).me.email).toBe(email);
});

test("ほかの管理者が削除したあと、古い確認内容で削除すると 409 になりワークスペースが残る", async ({ page: owner, browser }) => {
  const ownerEmail = await devSignIn(owner);
  const ws = await createWorkspace(owner, "管理者が一人になるワークスペース");
  const { workspace: { id } } = await bootstrap(owner, ws);
  const userContext = await browser.newContext();
  try {
    const user = await userContext.newPage();
    const userEmail = await devSignIn(user);
    await accept(user, (await invite(owner, ws, userEmail)).link);
    const userId = (await me(user)).user!.id;
    await mutate(owner, ws, { type: "member.update", args: { userId, role: "admin" } });

    const before = await preview(user);
    expect(before.canDelete).toBe(true);
    expect(confirmedWorkspaces(before)).toEqual([{ id, outcome: "leave" }]);
    expect(confirmedWorkspaces(await preview(owner))).toEqual([{ id, outcome: "leave" }]);
    expect(await json(await deleteAccount(owner, ownerEmail))).toEqual({ ok: true });

    const rejected = await deleteAccount(user, userEmail, confirmedWorkspaces(before));
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toEqual({ error: "ワークスペースの状態が変わりました。確認してからもう一度お試しください" });
    expect((await me(user)).user?.id).toBe(userId);
    expect((await bootstrap(user, ws)).workspace.id).toBe(id);
    const updated = await preview(user);
    expect(updated.canDelete).toBe(true);
    expect(confirmedWorkspaces(updated)).toEqual([{ id, outcome: "delete_workspace" }]);
  } finally {
    await userContext.close();
  }
});

test("同じブラウザに残るアカウントに切り替わる", async ({ page }) => {
  const remaining = await devSignIn(page);
  const storedSessions = () => page.context().cookies().then((cookies) => cookies.filter(({ name }) => name.includes("_multi-")));
  const remainingCookies = await storedSessions();
  expect(remainingCookies).toHaveLength(1);
  const email = await devSignIn(page);
  expect((await me(page)).user?.email).toBe(email);
  expect(await storedSessions()).toHaveLength(2);
  expect(await json(await deleteAccount(page, email))).toEqual({ ok: true });
  expect((await me(page)).user?.email).toBe(remaining);
  expect(await storedSessions()).toEqual(remainingCookies);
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
  const statements = workspaceDeleteStatements(db, "workspace-id", { groupId: "group-id", now: 0 }) as unknown as string[];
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

test("ワークスペースを持たないユーザーが作成画面からアカウントを削除できる", async ({ page }) => {
  const email = await devSignIn(page);
  await page.goto("/new-workspace");
  await page.getByTestId("new-workspace-delete-account").click();

  const dialog = page.getByTestId("delete-account-dialog");
  await expect(dialog.getByText("参加しているワークスペースはありません。", { exact: true })).toBeVisible();
  await dialog.getByLabel("メールアドレスを入力して確認").fill(email);
  await dialog.getByRole("button", { name: "アカウントを削除する" }).click();

  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByTestId("login-form").getByRole("status")).toHaveText("アカウントを削除しました");
});

test("ワークスペース作成画面に再ログインから戻ると削除ダイアログが開く", async ({ page }) => {
  await devSignIn(page);
  await page.goto("/new-workspace?delete=1");

  const dialog = page.getByTestId("delete-account-dialog");
  await expect(dialog.getByText("参加しているワークスペースはありません。", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/new-workspace$/);
});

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
    await expect(dialog.getByText("外れる", { exact: true })).toBeVisible();
    await expect(dialog.getByText("あなたしかいないため、ワークスペースごと削除されます", { exact: true })).toBeVisible();
    const remove = dialog.getByRole("button", { name: "アカウントを削除する" });
    const confirmation = dialog.getByLabel("メールアドレスを入力して確認");
    await expect(confirmation).toHaveAttribute("placeholder", email);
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
    await expect(dialog.getByRole("link", { name: "メンバーの設定を開く" })).toHaveAttribute("href", `/${ws}/settings/members`);
    await dialog.getByLabel("メールアドレスを入力して確認").fill(email);
    await expect(dialog.getByRole("button", { name: "アカウントを削除する" })).toBeDisabled();
  } finally {
    await otherContext.close();
  }
});

test("削除の確認後に別のメンバーが参加すると、409 で確認内容を更新し同じアカウントに留まる", async ({ page, browser }) => {
  await devSignIn(page);
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "確認後にメンバーが増えるワークスペース");
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    const invitation = await invite(page, ws, await devSignIn(other));
    const dialog = await openDeletionDialog(page, ws);
    await expect(dialog.getByText("一緒に削除", { exact: true })).toBeVisible();
    await dialog.getByLabel("メールアドレスを入力して確認").fill(email);
    const remove = dialog.getByRole("button", { name: "アカウントを削除する" });
    await expect(remove).toBeEnabled();
    const cookies = await page.context().cookies();

    await accept(other, invitation.link);
    const rejected = page.waitForResponse((response) => response.url().endsWith("/api/me") && response.request().method() === "DELETE");
    await remove.click();
    expect((await rejected).status()).toBe(409);
    await expect(dialog.getByRole("alert")).toHaveText(
      "確認後にメンバーが増えるワークスペース：ほかのメンバーを管理者にしてから削除してください",
    );
    await expect(dialog.locator(".pill")).toHaveText("対応が必要");
    await expect(remove).toBeDisabled();
    expect((await me(page)).user?.email).toBe(email);
    expect(await page.context().cookies()).toEqual(cookies);
  } finally {
    await otherContext.close();
  }
});

test("削除 batch が 409 で取り消されても、同じセッションで確認し直して削除できる", async ({ page }) => {
  const remaining = await devSignIn(page);
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "削除を再試行するワークスペース");
  const userId = (await me(page)).user!.id;
  expect(userId).toMatch(/^[0-9a-f-]+$/i);
  const dialog = await openDeletionDialog(page, ws);
  await dialog.getByLabel("メールアドレスを入力して確認").fill(email);
  const remove = dialog.getByRole("button", { name: "アカウントを削除する" });
  await expect(remove).toBeEnabled();
  const cookies = await page.context().cookies();

  // batch 内のワークスペース再検証に失敗した場合と同じ制約エラーを起こす。
  localD1(`CREATE TRIGGER reject_test_account_deletion BEFORE INSERT ON deleted_users
    WHEN new.id = '${userId}' BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: deleted_users.deleted_at'); END;`);
  try {
    const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/me/deletion"));
    await remove.click();
    expect((await refreshed).ok()).toBe(true);
    await expect(dialog.getByRole("alert")).toHaveText("ワークスペースの状態が変わりました。確認してからもう一度お試しください");
    await expect(remove).toBeEnabled();
    expect((await me(page)).user?.email).toBe(email);
    expect(await page.context().cookies()).toEqual(cookies);
  } finally {
    localD1("DROP TRIGGER reject_test_account_deletion");
  }

  const deleted = page.waitForResponse((response) => response.url().endsWith("/api/me") && response.request().method() === "DELETE");
  await remove.click();
  expect((await deleted).ok()).toBe(true);
  await expect.poll(async () => (await me(page)).user?.email).toBe(remaining);
});

test("削除したワークスペースの R2 の後始末が終わると予約が消える", async ({ page }) => {
  await devSignIn(page);
  const email = await devSignIn(page);
  const ws = await createWorkspace(page, "後始末が完了するワークスペース");
  const { workspace: { id } } = await bootstrap(page, ws);

  expect(await json(await deleteAccount(page, email))).toEqual({ ok: true });
  await expect.poll(() => cleanupJobs(page, id)).toEqual([]);
});

test("削除後の同期に失敗してもアカウントは切り替わり、同期を再試行できる", async ({ page, browser }) => {
  const remaining = await devSignIn(page);
  const email = await devSignIn(page);
  const userId = (await me(page)).user!.id;
  expect(userId).toMatch(/^[0-9a-f-]+$/i);
  const context = await browser.newContext();
  try {
    const admin = await context.newPage();
    await devSignIn(admin);
    const ws = await createWorkspace(admin, "同期の書き込みに失敗するワークスペース");
    await accept(page, (await invite(admin, ws, email)).link);
    const { workspace: { id }, lastSyncId } = await bootstrap(admin, ws);

    localD1(`CREATE TRIGGER reject_account_deletion_sync BEFORE INSERT ON sync_log
      WHEN new.entity = 'user' AND new.entity_id = '${userId}' AND new.op = 'delete'
      BEGIN SELECT RAISE(ABORT, 'test sync log write failed'); END;`);
    try {
      expect(await json(await deleteAccount(page, email))).toEqual({ ok: true });
      expect((await me(page)).user?.email).toBe(remaining);
      expect((await bootstrap(admin, ws)).users.map(({ id }) => id)).not.toContain(userId);
      const jobs = await cleanupJobs(admin, id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ attempts: 1, kind: "sync", last_error: expect.stringContaining("test sync log write failed") });
      expect(jobs[0].next_at).toBeGreaterThan(Date.now());
    } finally {
      localD1("DROP TRIGGER reject_account_deletion_sync");
    }
    expect(await json(await admin.request.post("/api/dev/cleanup-jobs/run", { headers: CLIENT }))).toEqual({ ok: true });
    expect(await cleanupJobs(admin, id)).toEqual([]);
    const { changes } = await json<{ changes: SyncChange[] }>(await admin.request.get("/api/sync", { params: { ws, after: lastSyncId } }));
    expect(changes).toContainEqual(expect.objectContaining({ entity: "user", entityId: userId, op: "delete" }));
  } finally {
    await context.close();
  }
});

test("古いセッションでは再ログインの案内が出て削除できない", async ({ page }) => {
  await devSignIn(page);
  const ws = await createWorkspace(page, "再ログインを確認するワークスペース");
  await json(await page.request.post("/api/dev/age-session", { headers: CLIENT }));

  const dialog = await openDeletionDialog(page, ws);
  await expect(dialog.getByText("安全のため、もう一度ログインしてください")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Google でログインし直す" })).toBeVisible();
  await expect(dialog.getByLabel("メールアドレスを入力して確認")).toHaveCount(0);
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
  await expect(dialog.getByRole("heading", { name: "ワークスペース", exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${profile}$`));
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  const cards = dialog.locator(".delete-account-card");
  const removed = (await cards.nth(0).boundingBox())!;
  const retained = (await cards.nth(1).boundingBox())!;
  expect(retained.y).toBeGreaterThanOrEqual(removed.y + removed.height);
  const remove = (await dialog.getByRole("button", { name: "アカウントを削除する" }).boundingBox())!;
  expect(remove.y + remove.height).toBeLessThanOrEqual(viewport.height);
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect(dialog).toBeHidden();
});
