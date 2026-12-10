import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { serialize } from "hono/utils/cookie";
import { APIError } from "better-auth/api";
import type { AuditAction } from "../shared/audit";
import { auditPage, buildAuditQuery, type AuditRow } from "../shared/audit-query";
import { AVATAR_COLORS } from "../shared/constants";
import type {
  AccountDeletionPreview,
  ApiTokenCreateRequest,
  ApiTokenCreateResponse,
  ApiTokenListResponse,
  BootstrapPayload,
  DeviceAccount,
  GitHubRepoPatch,
  MutateRequest,
  MutateResponse,
  Mutation,
  ProgressStartedResponse,
} from "../shared/types";
import { isEmailAllowed, normalizeEmail, parseAllowedDomains } from "../shared/domains";
import { workspaceAccess } from "./access";
import { auditStatement, DELETED_USER_RETENTION_MS, invitationRevocationAuditStatement, requestIp } from "./audit";
import { MAX_ACCOUNTS, forwardCookies, getAuth, getSession, getSessionUser, isGoogleConfigured } from "./auth";
import { runCleanupJob, runDueCleanupJobs, type CleanupJob } from "./cleanup-jobs";
import { all, ensureMigrated, first, run, stmt } from "./db";
import type { AppEnv, WorkspaceRow } from "./env";
import { applyMutation, MutationError, type MutationCtx } from "./mutations";
import { createWorkspace, seedDemo } from "./seed";
import {
  toActivity,
  toComment,
  toCycle,
  toGithubLink,
  toGithubPull,
  toGithubRepo,
  toIssue,
  toLabel,
  toNotification,
  toProject,
  toState,
  toTeam,
  toUser,
  toWorkspace,
} from "./serialize";
import { getLastSyncId, notifyRealtime, readChanges, writeChanges, type Change } from "./sync";
import { USER_REFS } from "./user-refs";
import { oauthGrantTokenDeleteStatements, workspaceDeleteStatements } from "./workspace-delete";
import { applyOAuthCors } from "./oauth/cors";
import { registerClient } from "./oauth/clients";
import { registerAuthorization } from "./oauth/authorize";
import { issueToken, revokeToken } from "./oauth/token";
import { listConnections, deleteConnection } from "./oauth/grants";
import { handleMcp } from "./mcp/server";
import { createToken, deleteToken, listTokens, publicOrigin } from "./tokens";
import {
  acceptInvitationById,
  acceptInvitationByToken,
  createInvitations,
  deleteInvitation,
  listInvitations,
  listPendingInvitations,
  previewInvitation,
  resendInvitation,
} from "./invitations";
import { serveFile, uploadFile } from "./files";
import { loadStartedOn } from "./progress";
import { scheduleGitHubSync, loadGitHubConfig } from "./github/config";
import { expireGitHubCredentials, readGitHubConnection, removeGitHubConnection, saveGitHubConnection } from "./github/connection";
import { handleGitHubWebhook } from "./github/webhook";
import { requestGitHubIssueOp, requestWorkspaceGitHubReconcile } from "./github/issues";
import { linkGitHubRepo, readGitHubStatus, unlinkGitHubRepo, updateGitHubRepo } from "./github/repos";
import { scheduleGoogleChat } from "./google-chat/schedule";
import { googleChatSettings } from "./google-chat/settings";

declare module "hono" {
  interface ContextVariableMap {
    authSession: { token: string; createdAt: Date };
  }
}

function err(c: Context, message: string, status = 400) {
  return c.json({ error: message }, status as 400);
}

async function readJson<T>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return {} as T;
  }
}

// ログイン中のアカウントは Cookie でブラウザ全体に 1 つ。別のタブで切り替えると、このタブは画面を変えないまま別の人として送ってしまうので、画面が思っている利用者と違えば止める
function accountSwitched(c: Context<AppEnv>, userId: string): Response | null {
  const expected = c.req.header("x-sen-user");
  if (expected && expected !== userId) {
    return c.json({ error: "別のアカウントに切り替わりました。読み込み直します", code: "account-switched" }, 409);
  }
  return null;
}

export const ACCOUNT_DELETION_FRESH_MS = 24 * 60 * 60 * 1000;

const INVALID_DELETION_CONFIRMATION = "確認した内容がありません。画面を開き直してください";
const DELETION_WORKSPACES_CHANGED = "ワークスペースの状態が変わりました。確認してからもう一度お試しください";

const DELETION_WORKSPACES = `
  WITH memberships AS (
    SELECT w.id, w.name, w.url_key AS urlKey, m.role,
      (SELECT COUNT(*) FROM members WHERE workspace_id = w.id) AS memberCount,
      EXISTS (SELECT 1 FROM members WHERE workspace_id = w.id AND role = 'admin' AND user_id != m.user_id) AS otherAdmin,
      EXISTS (SELECT 1 FROM github_repos WHERE workspace_id = w.id) AS hasGitHub
    FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?
  ), deletion_workspaces AS (
    SELECT id, name, urlKey, role, memberCount, CASE
      WHEN memberCount = 1 AND hasGitHub THEN 'blocked'
      WHEN memberCount = 1 THEN 'delete_workspace'
      WHEN role = 'admin' AND NOT otherAdmin THEN 'blocked'
      ELSE 'leave'
    END AS outcome FROM memberships
  )`;

async function deletionWorkspaces(db: D1Database, userId: string): Promise<AccountDeletionPreview["workspaces"]> {
  const rows = await all<AccountDeletionPreview["workspaces"][number]>(
    db, `${DELETION_WORKSPACES} SELECT * FROM deletion_workspaces ORDER BY name, id`, userId,
  );
  return rows.map((row) => row.outcome === "blocked" ? {
    ...row,
    reason: row.memberCount === 1
      ? "GitHub 連携を解除してから削除してください"
      : "ほかのメンバーを管理者にしてから削除してください",
  } : row);
}

function deletionBlockedMessage(workspaces: AccountDeletionPreview["workspaces"]) {
  return workspaces.filter(({ outcome }) => outcome === "blocked")
    .map(({ name, reason }) => `${name}：${reason}`).join("\n");
}

function isDeletionSessionFresh(c: Context<AppEnv>) {
  return Date.now() - new Date(c.get("authSession").createdAt).getTime() <= ACCOUNT_DELETION_FRESH_MS;
}

const hasSubscriber = (column: string) => `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ?)`;

function userRefDeleteStatements(db: D1Database, userId: string, now: number): D1PreparedStatement[] {
  return USER_REFS.flatMap(({ table, column, onAccountDelete }) => {
    switch (onAccountDelete) {
      case "delete":
        return [stmt(db, `DELETE FROM ${table} WHERE ${column} = ?`, userId)];
      case "null":
        return [stmt(db, `UPDATE ${table} SET ${column} = NULL, updated_at = ? WHERE ${column} = ?`, now, userId)];
      case "json_remove":
        return [stmt(db,
          `UPDATE ${table} SET ${column} = (SELECT json_group_array(value) FROM json_each(${column}) WHERE value IS NOT ?),
           updated_at = ? WHERE ${hasSubscriber(column)}`, userId, now, userId,
        )];
      case "keep":
        return [];
    }
  });
}

async function signOutDeletedAccount(c: Context<AppEnv>, remainingTokens: string[], deletedTokens: Set<string>) {
  const auth = getAuth(c);
  const headers = c.req.raw.headers;
  for (const sessionToken of remainingTokens) {
    try {
      // setActiveSession は切り替え先の署名付き Cookie とセッションを検証する。
      const switched = await auth.api.setActiveSession({ body: { sessionToken }, headers, returnHeaders: true });
      const { name, attributes } = (await auth.$context).authCookies.sessionToken;
      forwardCookies(c, switched.headers);
      // revokeDeviceSession は削除済みのセッションでは認証できないので、Cookie を直接失効させる。
      for (const token of deletedTokens) {
        c.header("set-cookie", serialize(`${name}_multi-${token.toLowerCase()}`, "", {
          ...attributes, maxAge: 0,
        }), { append: true });
      }
      return;
    } catch (e) {
      // 切り替え先が同時にログアウトしていたら、次に残っているアカウントを試す。
      if (!(e instanceof APIError) || e.statusCode !== 401) throw e;
    }
  }
  const result = await auth.api.signOut({ headers, returnHeaders: true });
  forwardCookies(c, result.headers);
}

async function deleteAccount(c: Context<AppEnv>) {
  const db = c.env.DB;
  const { id: userId, email } = c.get("user");
  const body = await readJson<{ confirmEmail?: unknown; workspaces?: unknown } | null>(c);
  if (typeof body?.confirmEmail !== "string" || body.confirmEmail.toLowerCase() !== email.toLowerCase()) {
    return err(c, "確認のメールアドレスが一致しません");
  }
  if (!Array.isArray(body.workspaces)) return err(c, INVALID_DELETION_CONFIRMATION);
  const confirmedRows: unknown[] = body.workspaces;
  const confirmedWorkspaces = new Map<string, "leave" | "delete_workspace">();
  for (const row of confirmedRows) {
    if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string" ||
        !("outcome" in row) || (row.outcome !== "leave" && row.outcome !== "delete_workspace")) {
      return err(c, INVALID_DELETION_CONFIRMATION);
    }
    confirmedWorkspaces.set(row.id, row.outcome);
  }
  if (!isDeletionSessionFresh(c)) {
    return c.json({ error: "安全のため、もう一度ログインしてから削除してください", code: "reauth_required" }, 403);
  }
  const workspaces = await deletionWorkspaces(db, userId);
  const blockedMessage = deletionBlockedMessage(workspaces);
  if (blockedMessage) return err(c, blockedMessage, 409);
  if (confirmedRows.length !== workspaces.length ||
      workspaces.some(({ id, outcome }) => confirmedWorkspaces.get(id) !== outcome)) {
    return err(c, DELETION_WORKSPACES_CHANGED, 409);
  }

  const deletedWorkspaces = workspaces.filter(({ outcome }) => outcome === "delete_workspace");
  const leavingWorkspaceIds = workspaces.filter(({ outcome }) => outcome === "leave").map(({ id }) => id);
  const groupId = crypto.randomUUID();
  const auditContext = { actorId: userId, ip: requestIp(c), now: Date.now() };
  const { now } = auditContext;
  const userDeletion: Change = { entity: "user", entityId: userId, op: "delete" };
  const sessions = await getAuth(c).api.listDeviceSessions({ headers: c.req.raw.headers });
  const remainingTokens: string[] = [];
  const deletedTokens = new Set([c.get("authSession").token]);
  for (const { user, session } of sessions) {
    if (user.id === userId) deletedTokens.add(session.token);
    else remainingTokens.push(session.token);
  }

  const outcomes = workspaces.map(({ id, name, outcome }) => ({ id, name, outcome }));
  const recipientEmail = normalizeEmail(email);
  try {
    await db.batch([
      // プレビュー後の参加・権限変更・GitHub 連携で削除結果が変わった場合は、制約違反で batch 全体を取り消す。
      stmt(db,
        `${DELETION_WORKSPACES}, expected AS (
           SELECT value ->> 'id' AS id, value ->> 'name' AS name, value ->> 'outcome' AS outcome,
             value ->> 'urlKey' AS urlKey FROM json_each(?)
         )
         INSERT INTO deleted_users (id, email, name, github_login, google_sub, deleted_at, purge_after)
         SELECT account.id, COALESCE(u.email, ''), COALESCE(u.name, ''), u.github_login,
           (SELECT account_id FROM auth_accounts WHERE user_id = u.id AND provider_id = 'google' LIMIT 1),
           CASE WHEN u.id IS NOT NULL
             AND (SELECT COUNT(*) FROM deletion_workspaces) = (SELECT COUNT(*) FROM expected)
             AND NOT EXISTS (SELECT id, name, outcome, urlKey FROM deletion_workspaces EXCEPT SELECT * FROM expected)
             THEN ? END, ?
         FROM (SELECT ? AS id) account LEFT JOIN users u ON u.id = account.id`,
        userId, JSON.stringify(workspaces), now, now + DELETED_USER_RETENTION_MS, userId,
      ),
      auditStatement(db, {
        ...auditContext, workspaceId: null, action: "account.delete", targetType: "user", targetId: userId,
        data: { workspaces: outcomes },
      }, true),
      ...workspaces.map(({ id, outcome }) => auditStatement(db, {
        ...auditContext, workspaceId: id, action: "account.delete", targetType: "user", targetId: userId, data: { outcome },
      })),
      // 未承諾の招待は取り消しとして監査ログに残し、承諾済みも含めて本人あての招待を消す。
      invitationRevocationAuditStatement(db, "email = ?", [recipientEmail], { ...auditContext, workspaceId: null }, "account_deleted"),
      stmt(db, "DELETE FROM invitations WHERE email = ?", recipientEmail),
      ...oauthGrantTokenDeleteStatements(db, "user_id", userId),
      // 参照を解除する直前に同期対象を保存する。退出済みのワークスペースに残っていた参照も同期する。
      stmt(db,
        `WITH affected(target, change) AS (
           SELECT value, json(?) FROM json_each(?)
           UNION ALL
           SELECT workspace_id, json_object('entity', 'issue', 'entityId', id, 'op', 'upsert')
           FROM issues WHERE assignee_id = ? OR ${hasSubscriber("subscriber_ids")}
           UNION ALL
           SELECT workspace_id, json_object('entity', 'project', 'entityId', id, 'op', 'upsert')
           FROM projects WHERE lead_id = ?
         )
         INSERT INTO cleanup_jobs (id, kind, target, payload, group_id, next_at, created_at)
         SELECT ? || ':' || target, 'sync', target, json_group_array(json(change)), ?, ?, ?
         FROM affected WHERE target NOT IN (SELECT value FROM json_each(?)) GROUP BY target`,
        JSON.stringify(userDeletion), JSON.stringify(leavingWorkspaceIds), userId, userId, userId,
        groupId, groupId, now, now, JSON.stringify(deletedWorkspaces.map(({ id }) => id)),
      ),
      ...userRefDeleteStatements(db, userId, now),
      stmt(db, "DELETE FROM sync_log WHERE entity = 'user' AND entity_id = ?", userId),
      ...deletedWorkspaces.flatMap(({ id, name, urlKey }) => [
        ...workspaceDeleteStatements(db, id, { groupId, now }),
        auditStatement(db, {
          ...auditContext, workspaceId: id, action: "workspace.delete", data: { name, urlKey, reason: "account_deleted" },
        }),
        stmt(db,
          "INSERT INTO cleanup_jobs (id, kind, target, group_id, next_at, created_at) VALUES (?, 'r2_workspace', ?, ?, ?, ?)",
          crypto.randomUUID(), id, groupId, now, now,
        ),
      ]),
      stmt(db, "DELETE FROM users WHERE id = ?", userId),
      stmt(db, "DELETE FROM auth_users WHERE id = ?", userId),
    ]);
  } catch (e) {
    if (e instanceof Error && e.message.includes("NOT NULL constraint failed: deleted_users.deleted_at")) {
      const current = await deletionWorkspaces(db, userId);
      return err(c, deletionBlockedMessage(current) || DELETION_WORKSPACES_CHANGED, 409);
    }
    throw e;
  }

  try {
    const jobs = await all<CleanupJob>(db, "SELECT * FROM cleanup_jobs WHERE group_id = ? AND next_at <= ?", groupId, Date.now());
    for (const job of jobs) {
      if (job.kind === "r2_workspace" || job.kind === "github_hook") c.executionCtx.waitUntil(runCleanupJob(c.env, job));
    }
    await Promise.all(jobs.filter(({ kind }) => kind === "sync").map((job) => runCleanupJob(c.env, job)));
  } catch (e) {
    console.error("account deletion cleanup could not start", groupId, e);
  }
  try {
    await signOutDeletedAccount(c, remainingTokens, deletedTokens);
  } catch (e) {
    // 削除は確定済み。セッションの行も消えているので、Cookie が残っても次のリクエストでログアウト扱いになる。
    console.error(e);
  }
  return c.json({ ok: true });
}

export function createApp() {
  const app = new Hono<AppEnv>().basePath("/api");

  app.onError((e, c) => {
    if (e instanceof MutationError) return err(c, e.message, e.status);
    console.error(e);
    return err(c, "サーバーでエラーが発生しました", 500);
  });

  // DB の準備 + CSRF 対策（状態を変えるリクエストには独自ヘッダーを必須にする）。
  // MCP と OAuth の登録・交換・失効は Cookie を使わず認証するので対象外。
  app.use("*", async (c, next) => {
    const preflight = applyOAuthCors(c);
    if (preflight) return preflight;
    await ensureMigrated(c.env.DB);
    // /api/github/webhook と /api/github/webhook/:workspaceId は GitHub からの POST。セッションも x-sen-client も無い。
    const csrfExempt = ["/api/mcp", "/api/github/webhook", "/api/oauth/token", "/api/oauth/register", "/api/oauth/revoke"].includes(c.req.path) ||
      c.req.path.startsWith("/api/github/webhook/");
    if (!csrfExempt && c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("x-sen-client") !== "1") {
      return err(c, "不正なリクエストです", 403);
    }
    c.header("Cache-Control", "no-store");
    await next();
  });

  const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
    const session = await getSession(c);
    if (!session) return err(c, "ログインが必要です", 401);
    const switched = accountSwitched(c, session.user.id);
    if (switched) return switched;
    c.set("user", session.user);
    c.set("emailVerified", session.emailVerified);
    c.set("authSession", session.authSession);
    await next();
  };

  const requireWorkspace: MiddlewareHandler<AppEnv> = async (c, next) => {
    const key = c.req.query("ws");
    if (!key) return err(c, "ワークスペースを指定してください");
    const ws = await first<WorkspaceRow>(c.env.DB, "SELECT * FROM workspaces WHERE url_key = ?", key);
    if (!ws) return err(c, "ワークスペースが見つかりません", 404);
    const access = await workspaceAccess(c.env.DB, ws, c.get("user"));
    if ("error" in access) return err(c, access.error, 403);
    c.set("workspace", ws);
    c.set("role", access.role);
    await next();
  };

  const listWorkspaces = async (c: Context<AppEnv>, userId: string, email: string) => {
    const rows = await all<{ id: string; name: string; url_key: string; allowed_domains: string }>(
      c.env.DB,
      `SELECT w.id, w.name, w.url_key, w.allowed_domains FROM workspaces w JOIN members m ON m.workspace_id = w.id
       WHERE m.user_id = ? ORDER BY m.created_at`,
      userId,
    );
    return rows
      .filter((r) => isEmailAllowed(email, parseAllowedDomains(r.allowed_domains)))
      .map((r) => ({ id: r.id, name: r.name, urlKey: r.url_key }));
  };

  registerAuthorization(app, requireUser, listWorkspaces);
  app.post("/oauth/register", registerClient);
  app.post("/oauth/token", issueToken);
  app.post("/oauth/revoke", revokeToken);
  app.get("/ai/connections", requireUser, requireWorkspace, listConnections);
  app.delete("/ai/connections/:id", requireUser, requireWorkspace, deleteConnection);

  app.get("/health", (c) => c.json({ ok: true, devTools: c.env.DEV_TOOLS === "1", files: !!c.env.FILES }));

  app.post("/files", requireUser, requireWorkspace, uploadFile);
  app.get("/files/:id/:name?", serveFile);

  // ---------------- 認証（Google のみ。Better Auth） ----------------
  app.post("/auth/sign-in/social", async (c, next) => {
    if (!isGoogleConfigured(c.env)) {
      return err(c, "Google ログインが設定されていません（GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET を設定してください）", 503);
    }
    await next();
  });
  app.on(["GET", "POST"], "/auth/*", (c) => getAuth(c).handler(c.req.raw));

  app.get("/me", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ user: null, workspaces: [], invitations: [], defaultWorkspaceId: null });
    const { user } = session;
    const [workspaces, invitations, row] = await Promise.all([
      listWorkspaces(c, user.id, user.email),
      listPendingInvitations(c.env.DB, user.id, user.email),
      first<{ default_workspace_id: string | null }>(c.env.DB, "SELECT default_workspace_id FROM users WHERE id = ?", user.id),
    ]);
    const stored = row?.default_workspace_id ?? null;
    const defaultWorkspaceId = stored && workspaces.some((w) => w.id === stored) ? stored : null;
    return c.json({ user, workspaces, invitations, defaultWorkspaceId });
  });

  app.get("/me/deletion", requireUser, async (c) => {
    const { id, email } = c.get("user");
    const workspaces = await deletionWorkspaces(c.env.DB, id);
    return c.json({
      email, sessionFresh: isDeletionSessionFresh(c), canDelete: !deletionBlockedMessage(workspaces), workspaces,
    } satisfies AccountDeletionPreview);
  });
  app.delete("/me", requireUser, deleteAccount);

  // 既定のワークスペース。users.settings はワークスペースのスナップショットに入るため、users の列に保存する。
  app.post("/me/default-workspace", requireUser, async (c) => {
    const body = await readJson<{ workspaceId?: unknown }>(c);
    const workspaceId = body.workspaceId;
    const userId = c.get("user").id;
    if (workspaceId === null) {
      await run(c.env.DB, "UPDATE users SET default_workspace_id = ? WHERE id = ?", null, userId);
      return c.json({ ok: true, defaultWorkspaceId: null });
    }
    if (typeof workspaceId !== "string") return err(c, "ワークスペースを指定してください");
    const member = await first<{ x: number }>(
      c.env.DB,
      "SELECT 1 AS x FROM members WHERE workspace_id = ? AND user_id = ?",
      workspaceId,
      userId,
    );
    if (!member) return err(c, "このワークスペースには参加していません", 404);
    await run(c.env.DB, "UPDATE users SET default_workspace_id = ? WHERE id = ?", workspaceId, userId);
    return c.json({ ok: true, defaultWorkspaceId: workspaceId });
  });

  app.get("/accounts", async (c) => {
    const me = await getSessionUser(c);
    if (!me) return c.json({ accounts: [], max: MAX_ACCOUNTS });
    try {
      const adopted = await getAuth(c).api.adoptCurrentSession({ headers: c.req.raw.headers, returnHeaders: true });
      forwardCookies(c, adopted.headers);
      const sessions = await getAuth(c).api.listDeviceSessions({ headers: c.req.raw.headers });
      // 記録したばかりの今のアカウントは、このリクエストの Cookie にはまだ無い
      const ids = [...new Set([me.id, ...sessions.map((s) => s.user.id)])];
      const rows = await all<{ id: string; name: string; email: string; avatar_color: string }>(
        c.env.DB,
        `SELECT id, name, email, avatar_color FROM users WHERE id IN (${ids.map(() => "?").join(",")})`,
        ...ids,
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      const bySession = new Map(sessions.map((s) => [s.user.id, s.user]));
      const accounts: DeviceAccount[] = ids.map((id) => {
        const row = byId.get(id);
        const sessionUser = bySession.get(id);
        return {
          id,
          name: row?.name ?? sessionUser?.name ?? (id === me.id ? me.name : ""),
          email: row?.email ?? sessionUser?.email ?? (id === me.id ? me.email : ""),
          avatarColor: row?.avatar_color ?? AVATAR_COLORS[0],
          current: id === me.id,
        };
      });
      accounts.sort((a, b) => a.email.localeCompare(b.email));
      return c.json({ accounts, max: MAX_ACCOUNTS });
    } catch (e) {
      if (e instanceof APIError) return err(c, e.message || "アカウントを切り替えられませんでした", 400);
      throw e;
    }
  });

  app.post("/accounts/switch", async (c) => {
    try {
      const body = await readJson<{ userId?: string }>(c);
      const current = await getSessionUser(c);
      if (!current) return err(c, "ログインが必要です", 401);
      const expected = c.req.header("x-sen-user");
      // 画面は別のアカウントのまま、Cookie だけ替わったタブが、さらに別のアカウントへ切り替えるのを止める。元のアカウントへ戻すときと、ヘッダーの無いリクエストは通す
      if (expected && expected !== current.id && expected !== body.userId) {
        const switched = accountSwitched(c, current.id);
        if (switched) return switched;
      }
      const sessions = await getAuth(c).api.listDeviceSessions({ headers: c.req.raw.headers });
      const target = sessions.find((s) => s.user.id === body.userId);
      if (!target) return err(c, "このアカウントは、もう一度ログインが必要です", 404);
      const switched = await getAuth(c).api.setActiveSession({
        body: { sessionToken: target.session.token },
        headers: c.req.raw.headers,
        returnHeaders: true,
      });
      forwardCookies(c, switched.headers);
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof APIError) return err(c, e.message || "アカウントを切り替えられませんでした", 400);
      throw e;
    }
  });

  app.post("/accounts/sign-out", async (c) => {
    try {
      const me = await getSessionUser(c);
      if (!me) return err(c, "ログインが必要です", 401);
      const switched = accountSwitched(c, me.id);
      if (switched) return switched;
      const sessions = await getAuth(c).api.listDeviceSessions({ headers: c.req.raw.headers });
      const cur = sessions.find((s) => s.user.id === me.id);
      if (!cur) return err(c, "ログアウトできませんでした。もう一度お試しください", 409);
      const revoked = await getAuth(c).api.revokeDeviceSession({
        body: { sessionToken: cur.session.token },
        headers: c.req.raw.headers,
        returnHeaders: true,
      });
      forwardCookies(c, revoked.headers);
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof APIError) return err(c, e.message || "アカウントを切り替えられませんでした", 400);
      throw e;
    }
  });

  // ---------------- ワークスペース ----------------
  app.post("/workspaces", requireUser, async (c) => {
    const body = await readJson<{ name?: string }>(c);
    const name = (body.name ?? "").trim();
    if (!name || name.length > 60) return err(c, "ワークスペース名を60文字以内で入力してください");
    const user = c.get("user");
    // どのワークスペースにも所属していない＝初回。画面側（NewWorkspacePage の firstTime）と同じ条件
    const member = await first<{ x: number }>(c.env.DB, "SELECT 1 AS x FROM members WHERE user_id = ? LIMIT 1", user.id);
    const db = c.env.DB;
    const ws = await createWorkspace(db, {
      name, ownerId: user.id, withSamples: !member,
      extra: (workspaceId) => [auditStatement(db, { workspaceId, actorId: user.id, action: "workspace.create", ip: requestIp(c) })],
    });
    return c.json({ ok: true, workspaceKey: ws.urlKey });
  });

  // ---------------- 招待（メール指定。管理者だけが発行・再送・取り消しできる） ----------------
  app.get("/invitations", requireUser, requireWorkspace, listInvitations);
  app.post("/invitations", requireUser, requireWorkspace, createInvitations);
  app.post("/invitations/:id/resend", requireUser, requireWorkspace, resendInvitation);
  app.delete("/invitations/:id", requireUser, requireWorkspace, deleteInvitation);
  app.get("/invite/:token", previewInvitation);
  app.post("/invite/:token/accept", requireUser, acceptInvitationByToken);
  app.post("/me/invitations/:id/accept", requireUser, acceptInvitationById);

  // ---------------- 同期 ----------------
  app.get("/bootstrap", requireUser, requireWorkspace, async (c) => {
    const db = c.env.DB;
    const ws = c.get("workspace");
    const user = c.get("user");
    // 先に syncId を取ってから読む（読んでいる間の変更は次の差分取得で拾える）
    const lastSyncId = await getLastSyncId(db, ws.id);
    // 連携の設定があれば、トークンが無効や期限切れのあいだも、紐づけは見せる。
    // 接続を外したあと（設定が無い）も、連携済みのリポジトリが残っていれば読む（画面で「連携を外す」を出すため）
    const githubOn =
      (await loadGitHubConfig(c.env, ws)) !== null ||
      (await first<{ one: number }>(db, "SELECT 1 AS one WHERE EXISTS (SELECT 1 FROM github_repos WHERE workspace_id = ?)", ws.id)) !== null;
    const [users, teams, states, labels, projects, cycles, issues, notifications, workspaces, githubRepos, githubLinks, githubPulls] = await Promise.all([
      all<never>(db, "SELECT u.*, m.role FROM users u JOIN members m ON m.user_id = u.id WHERE m.workspace_id = ? ORDER BY m.created_at", ws.id),
      all<never>(db, "SELECT * FROM teams WHERE workspace_id = ? ORDER BY created_at", ws.id),
      all<never>(db, "SELECT * FROM workflow_states WHERE workspace_id = ?", ws.id),
      all<never>(db, "SELECT * FROM labels WHERE workspace_id = ? ORDER BY name", ws.id),
      all<never>(db, "SELECT * FROM projects WHERE workspace_id = ? AND archived_at IS NULL", ws.id),
      all<never>(db, "SELECT * FROM cycles WHERE workspace_id = ?", ws.id),
      all<never>(db, "SELECT * FROM issues WHERE workspace_id = ?", ws.id),
      all<never>(
        db,
        "SELECT * FROM notifications WHERE workspace_id = ? AND user_id = ? AND archived_at IS NULL ORDER BY created_at DESC LIMIT 500",
        ws.id,
        user.id,
      ),
      listWorkspaces(c, user.id, user.email),
      githubOn ? all<never>(db, "SELECT * FROM github_repos WHERE workspace_id = ?", ws.id) : Promise.resolve([]),
      githubOn
        ? all<never>(
            db,
            `SELECT l.*, COALESCE(r.full_name, '') AS repo
             FROM github_issue_links l
             LEFT JOIN github_repos r ON r.repo_id = l.repo_id
             WHERE l.workspace_id = ?`,
            ws.id,
          )
        : Promise.resolve([]),
      githubOn ? all<never>(db, "SELECT * FROM github_pull_links WHERE workspace_id = ?", ws.id) : Promise.resolve([]),
    ]);
    const payload: BootstrapPayload = {
      me: { ...user, role: c.get("role") },
      workspace: toWorkspace(ws),
      workspaces,
      users: users.map(toUser),
      teams: teams.map(toTeam),
      states: states.map(toState),
      labels: labels.map(toLabel),
      projects: projects.map(toProject),
      cycles: cycles.map(toCycle),
      issues: issues.map(toIssue),
      notifications: notifications.map(toNotification),
      githubRepos: githubRepos.map(toGithubRepo),
      githubLinks: githubLinks.map(toGithubLink),
      githubPulls: githubPulls.map(toGithubPull),
      lastSyncId,
    };
    return c.json(payload);
  });

  app.get("/sync", requireUser, requireWorkspace, async (c) => {
    const after = Number(c.req.query("after") ?? 0);
    const limit = 2000;
    // 先に全体の最新 ID を取る（読み取り中に増えた分は次回拾う）。
    // 他ユーザー宛ての行しか無い場合でも lastSyncId を進められるよう、全体の最大値を返す。
    const meta = await first<{ pruned_before: number }>(
      c.env.DB,
      "SELECT pruned_before FROM sync_meta WHERE workspace_id = ?",
      c.get("workspace").id,
    );
    if (meta && after < meta.pruned_before) {
      // 必要な差分がすでに掃除されている → 全体を読み込み直してもらう
      return c.json({ changes: [], lastSyncId: after, hasMore: false, reset: true });
    }
    const globalLast = await getLastSyncId(c.env.DB, c.get("workspace").id);
    const changes = await readChanges(c.env.DB, c.get("workspace").id, c.get("user").id, after, limit);
    const hasMore = changes.length === limit;
    const lastSyncId = hasMore ? changes[changes.length - 1].id : Math.max(globalLast, changes.at(-1)?.id ?? 0, after);
    return c.json({ changes, lastSyncId, hasMore });
  });

  app.get("/issues/:id/thread", requireUser, requireWorkspace, async (c) => {
    const id = c.req.param("id");
    const ws = c.get("workspace");
    const issue = await first(c.env.DB, "SELECT id FROM issues WHERE id = ? AND workspace_id = ?", id, ws.id);
    if (!issue) return err(c, "課題が見つかりません", 404);
    const [comments, activities] = await Promise.all([
      all<never>(c.env.DB, "SELECT * FROM comments WHERE issue_id = ? ORDER BY created_at", id),
      all<never>(c.env.DB, "SELECT * FROM activities WHERE issue_id = ? ORDER BY created_at", id),
    ]);
    return c.json({ comments: comments.map(toComment), activities: activities.map(toActivity) });
  });

  app.post("/mutate", requireUser, requireWorkspace, async (c) => {
    const body = await readJson<MutateRequest>(c);
    const ops = Array.isArray(body.ops) ? body.ops.slice(0, 200) : [];
    const ctx: MutationCtx = {
      db: c.env.DB,
      ws: c.get("workspace"),
      user: c.get("user"),
      role: c.get("role"),
      ip: requestIp(c),
      now: Date.now(),
      changes: [],
    };
    const results: MutateResponse["results"] = [];
    for (const op of ops) {
      try {
        ctx.now = Date.now();
        await applyMutation(ctx, op.mutation as Mutation);
        results.push({ clientId: op.clientId, ok: true });
      } catch (e) {
        if (e instanceof MutationError) results.push({ clientId: op.clientId, ok: false, error: e.message });
        else {
          console.error(e);
          results.push({ clientId: op.clientId, ok: false, error: "サーバーでエラーが発生しました" });
        }
      }
    }
    const lastSyncId = await writeChanges(c.env.DB, ctx.ws.id, ctx.changes);
    if (ctx.changes.length) {
      c.executionCtx?.waitUntil?.(notifyRealtime(c.env, ctx.ws.id, lastSyncId));
      c.executionCtx?.waitUntil?.(scheduleGitHubSync(c.env, ctx.ws, ctx.changes, null));
      c.executionCtx?.waitUntil?.(scheduleGoogleChat(c.env, ctx.ws, ctx.changes));
    }
    return c.json({ results, lastSyncId } satisfies MutateResponse);
  });

  // ---------------- API トークン（AI ツール連携。Cookie のログインでのみ発行・削除できる） ----------------
  app.get("/tokens", requireUser, requireWorkspace, async (c) => {
    const tokens = await listTokens(c.env.DB, c.get("workspace").id, c.get("user").id);
    const body: ApiTokenListResponse = { tokens, mcpUrl: `${publicOrigin(c)}/api/mcp` };
    return c.json(body);
  });

  app.post("/tokens", requireUser, requireWorkspace, async (c) => {
    const req = await readJson<ApiTokenCreateRequest>(c);
    const workspaceId = c.get("workspace").id;
    const userId = c.get("user").id;
    const now = Date.now();
    const { summary, secret } = await createToken(c.env.DB, {
      workspaceId,
      userId,
      req,
      now,
      ip: requestIp(c),
    });
    const body: ApiTokenCreateResponse = { token: summary, secret, mcpUrl: `${publicOrigin(c)}/api/mcp` };
    return c.json(body);
  });

  app.delete("/tokens/:id", requireUser, requireWorkspace, async (c) => {
    const workspaceId = c.get("workspace").id;
    const userId = c.get("user").id;
    const id = c.req.param("id");
    await deleteToken(c.env.DB, workspaceId, userId, id, requestIp(c));
    return c.json({ ok: true });
  });

  // AI ツール（MCP）。Cookie のログインは見ず、Bearer トークンで認証する。
  app.all("/mcp", handleMcp);

  // ---------------- リアルタイム（Durable Object へ転送） ----------------
  app.get("/realtime", requireUser, requireWorkspace, async (c) => {
    if (!c.env.REALTIME) return err(c, "リアルタイム同期は無効です", 501);
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return err(c, "WebSocket が必要です", 426);
    const stub = c.env.REALTIME.get(c.env.REALTIME.idFromName(c.get("workspace").id));
    return stub.fetch(new Request("https://realtime/connect", c.req.raw));
  });

  // ---------------- GitHub 連携 ----------------
  app.post("/github/webhook", (c) => handleGitHubWebhook(c.req.raw, c.env));
  app.post("/github/webhook/:workspaceId", (c) => handleGitHubWebhook(c.req.raw, c.env, c.req.param("workspaceId")));
  app.route("/google-chat", googleChatSettings(requireUser, requireWorkspace));

  app.get("/github/status", requireUser, requireWorkspace, async (c) => {
    return c.json(await readGitHubStatus(c.env, c.get("workspace"), publicOrigin(c)));
  });

  // ワークスペースごとの接続（sen-bot の fine-grained PAT）。管理者だけ。トークン本体は返さない
  app.get("/github/connection", requireUser, requireWorkspace, async (c) => {
    return c.json(await readGitHubConnection(c.env, c.get("workspace"), c.get("role"), publicOrigin(c)));
  });

  app.put("/github/connection", requireUser, requireWorkspace, async (c) => {
    const body = await readJson<{ token?: unknown; owner?: unknown; expiresAt?: unknown }>(c);
    return c.json(await saveGitHubConnection(c.env, c.get("workspace"), c.get("user").id, c.get("role"), publicOrigin(c), body, requestIp(c)));
  });

  app.delete("/github/connection", requireUser, requireWorkspace, async (c) => {
    await removeGitHubConnection(c.env, c.get("workspace"), c.get("user").id, c.get("role"), requestIp(c));
    return c.json({ ok: true });
  });

  app.post("/github/repos", requireUser, requireWorkspace, async (c) => {
    const body = await readJson<{ teamId?: unknown; repo?: unknown }>(c);
    const repo = await linkGitHubRepo(c.env, c.get("workspace"), c.get("user").id, c.get("role"), publicOrigin(c), body, requestIp(c));
    return c.json({ repo });
  });

  app.patch("/github/repos/:teamId", requireUser, requireWorkspace, async (c) => {
    const patch = await readJson<GitHubRepoPatch>(c);
    const repo = await updateGitHubRepo(c.env, c.get("workspace"), c.get("role"), c.req.param("teamId"), patch, c.get("user").id, requestIp(c));
    return c.json({ repo });
  });

  app.delete("/github/repos/:teamId", requireUser, requireWorkspace, async (c) => {
    await unlinkGitHubRepo(c.env, c.get("workspace"), c.get("role"), c.req.param("teamId"), c.get("user").id, requestIp(c));
    return c.json({ ok: true });
  });

  // 課題の紐づけ。管理者でなくても、メンバーなら使える。GitHub への書き込みは Durable Object の中で行う。
  app.post("/github/issues/:issueId/link", requireUser, requireWorkspace, async (c) => {
    const body = await readJson<{ mode?: unknown; ref?: unknown; prefer?: unknown }>(c);
    const mode = body.mode === "create" || body.mode === "link" ? body.mode : null;
    if (!mode) return err(c, "要求が不正です", 400);
    await requestGitHubIssueOp(c.env, c.get("workspace"), c.get("user").id, c.req.param("issueId"), {
      action: mode,
      ref: typeof body.ref === "string" ? body.ref : undefined,
      prefer: body.prefer === "sen" || body.prefer === "github" ? body.prefer : undefined,
    });
    return c.json({ ok: true });
  });

  app.delete("/github/issues/:issueId/link", requireUser, requireWorkspace, async (c) => {
    await requestGitHubIssueOp(c.env, c.get("workspace"), c.get("user").id, c.req.param("issueId"), { action: "unlink" });
    return c.json({ ok: true });
  });

  // ---------------- 進捗（メンバーなら誰でも） ----------------
  app.get("/progress/started", requireUser, requireWorkspace, async (c) => {
    const startedOn = await loadStartedOn(c.env.DB, c.get("workspace").id);
    const body: ProgressStartedResponse = { startedOn };
    return c.json(body);
  });

  // AI アシスタント。デモ版のビルドでは登録しない（この分岐の中だけで SDK を import する）。
  if (!__SEN_DEMO__) {
    const loadAssistant = () => import("./assistant/http");
    app.get("/assistant/status", requireUser, requireWorkspace, (c) => loadAssistant().then((m) => m.assistantStatus(c)));
    app.post("/assistant", requireUser, requireWorkspace, (c) => loadAssistant().then((m) => m.assistantChat(c)));
  }

  // ---------------- 開発用 ----------------
  const requireDevTools: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.env.DEV_TOOLS !== "1") return err(c, "無効です", 404);
    await next();
  };
  app.post("/dev/age-session", requireDevTools, requireUser, async (c) => {
    const createdAt = new Date(Date.now() - ACCOUNT_DELETION_FRESH_MS - 60 * 60 * 1000).toISOString();
    await run(c.env.DB, "UPDATE auth_sessions SET created_at = ? WHERE token = ?", createdAt, c.get("authSession").token);
    return c.json({ ok: true });
  });
  app.get("/dev/cleanup-jobs", requireDevTools, requireUser, async (c) => {
    return c.json({ jobs: await all<CleanupJob>(c.env.DB, "SELECT * FROM cleanup_jobs ORDER BY next_at, id") });
  });
  app.post("/dev/cleanup-jobs/run", requireDevTools, requireUser, async (c) => {
    await runDueCleanupJobs(c.env, true);
    return c.json({ ok: true });
  });
  app.get("/dev/audit-logs", requireDevTools, requireUser, async (c) => {
    const { ws, accountOnly, actor, action, since, until, limit: rawLimit, before } = c.req.query();
    const integer = (value: string | undefined) => value === undefined ? undefined : /^-?\d+$/.test(value) ? Number(value) : NaN;
    const limit = integer(rawLimit);
    let sql: string;
    try {
      if (accountOnly !== undefined && accountOnly !== "1") throw new Error("アカウント単位は accountOnly=1 で指定してください");
      ({ sql } = buildAuditQuery({
        workspace: ws, accountOnly: accountOnly === "1", actor, action: action as AuditAction | undefined,
        since: integer(since), until: integer(until), limit, before,
      }));
    } catch (e) {
      return err(c, e instanceof Error ? e.message : "監査ログの絞り込みが不正です");
    }
    return c.json(auditPage(await all<AuditRow>(c.env.DB, sql), limit));
  });

  // 毎日の cron がする、期限切れの接続の更新を、すぐ実行する
  app.post("/dev/github/expire-credentials", requireDevTools, requireUser, async (c) => {
    // 判定の時刻を渡せる（実時間の経過に頼らないテスト用）。省略したら今
    const body = (await c.req.json().catch(() => ({}))) as { now?: unknown };
    const now = typeof body.now === "number" && Number.isSafeInteger(body.now) ? body.now : Date.now();
    return c.json({ expired: await expireGitHubCredentials(c.env, now) });
  });

  // 鍵を替えた状態をまねる：このワークスペースの Webhook secret を、今の鍵では復号できない値にする
  app.post("/dev/github/corrupt-webhook-secret", requireDevTools, requireUser, requireWorkspace, async (c) => {
    const res = await stmt(c.env.DB,
      "UPDATE github_credentials SET webhook_secret_ciphertext = ? WHERE workspace_id = ?",
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", c.get("workspace").id,
    ).run();
    return c.json({ corrupted: res.meta?.changes ?? 0 });
  });

  app.post("/dev/github/reconcile", requireUser, requireWorkspace, async (c) => {
    if (c.env.DEV_TOOLS !== "1") return err(c, "無効です", 404);
    await requestWorkspaceGitHubReconcile(c.env, c.get("workspace"));
    return c.json({ ok: true });
  });

  app.post("/dev/seed-demo", requireUser, requireWorkspace, async (c) => {
    if (c.env.DEV_TOOLS !== "1") return err(c, "無効です", 404);
    if (c.get("role") !== "admin") return err(c, "管理者のみ実行できます", 403);
    await seedDemo(c.env.DB, c.get("workspace").id, c.get("user").id);
    const last = await getLastSyncId(c.env.DB, c.get("workspace").id);
    return c.json({ ok: true, lastSyncId: last });
  });

  app.all("*", (c) => err(c, "見つかりません", 404));

  return app;
}
