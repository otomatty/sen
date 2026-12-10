// ワークスペースごとの GitHub の接続（sen-bot の fine-grained PAT）。管理者が設定画面から登録・差し替え・解除する。
// トークンと Webhook の secret は暗号化して置く。応答・ログ・監査ログ・エラーメッセージには出さない
// （Webhook の secret だけは、hook を手で登録してもらうために、管理者への GET の応答に含める）。
// 解除しても行は消さず、status を disconnected にしてトークンの列を空にする（環境変数のトークンに戻さないため。webhook の secret は残す）。
// 変更と監査記録は同じ batch で確定する。

import type { GitHubConnection, Role } from "../../shared/types";
import { auditStatement } from "../audit";
import { all, first, stmt } from "../db";
import type { Env, WorkspaceRow } from "../env";
import { MutationError } from "../mutations";
import { notifyRealtime, writeChanges } from "../sync";
import { GitHubError, getAccount, getOrg, getUser, updateHookSecret } from "./api";
import {
  canDecryptSecret,
  githubApiOrigin,
  githubRealtime,
  githubWebhookUrl,
  loadGitHubConfig,
  type GitHubAuth,
  type GitHubCredentialRow,
  type GitHubCredentialStatus,
} from "./config";
import { GITHUB_KEY_VERSION, GitHubKeyError, decryptSecret, encryptSecret, githubKeyConfigured, randomHex32 } from "./credentials";

const TOKEN_MAX_LENGTH = 255;
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const INVALID_TOKEN_MESSAGE = "GitHub のトークンが無効です";
const KEY_CHANGED_MESSAGE = "暗号化の鍵が変わったため、トークンを読めません。トークンを登録し直してください";

export const STATUS_MESSAGES: Record<Exclude<GitHubCredentialStatus, "active">, string> = {
  invalid: "GitHub のトークンが無効です。設定で新しいトークンを登録してください",
  expired: "GitHub のトークンの期限が切れています。設定で新しいトークンを登録してください",
};

export async function readGitHubConnection(env: Env, ws: WorkspaceRow, role: Role, origin: string): Promise<GitHubConnection> {
  assertAdmin(role);
  return buildConnection(env, ws, origin);
}

export async function saveGitHubConnection(
  env: Env,
  ws: WorkspaceRow,
  userId: string,
  role: Role,
  origin: string,
  body: { token?: unknown; owner?: unknown; expiresAt?: unknown },
  ip?: string | null,
): Promise<GitHubConnection> {
  assertAdmin(role);
  if (!githubKeyConfigured(env)) fail("暗号化の鍵が設定されていません", 503);
  const now = Date.now();
  const token = readToken(body.token);
  const owner = readOwner(body.owner);
  const expiresAt = readExpiresAt(body.expiresAt, now);

  // 登録する前のトークンで確かめる。ここで 401 になっても、既存の接続は「無効」にしない
  const auth: GitHubAuth = { token, apiOrigin: githubApiOrigin(env) };
  const login = await verifyToken(auth);
  await verifyOwner(auth, owner);

  // 鍵（GITHUB_TOKEN_KEY）を替えたあとは、既存の Webhook secret を今の鍵で読めない。そのままだと同期が invalid のまま戻らないので、新しい secret に置き換える
  const existing = await first<GitHubCredentialRow>(env.DB, "SELECT * FROM github_credentials WHERE workspace_id = ?", ws.id);
  const replaceSecret = !existing || !(await canDecryptSecret(env, ws.id, existing.webhook_secret_ciphertext, existing.webhook_secret_iv));
  const newSecret = randomHex32();
  let sealedToken;
  let sealedSecret;
  try {
    sealedToken = await encryptSecret(env, ws.id, token);
    // 初めてのときと、既存の secret を読めないときだけ使われる。そうでなければ既存の secret をそのまま残す
    sealedSecret = await encryptSecret(env, ws.id, newSecret);
  } catch (e) {
    if (e instanceof GitHubKeyError) fail(e.message, 503);
    throw e;
  }
  const last4 = token.slice(-4);
  const db = env.DB;
  await db.batch([
    // 行が無い、または解除済み（disconnected）なら connect、それ以外は token_replace。どちらも、upsert の直前の状態で決める
    auditStatement(db, {
      workspaceId: ws.id, actorId: userId, action: "github.connect", ip, now,
      data: { login, owner, tokenLast4: last4, expiresAt },
    }, ["EXISTS (SELECT 1 FROM workspaces WHERE id = ?) AND NOT EXISTS (SELECT 1 FROM github_credentials WHERE workspace_id = ? AND status != 'disconnected')", ws.id, ws.id]),
    stmt(db,
      `INSERT INTO audit_logs (id, workspace_id, actor_id, via, action, target_type, target_id, data, ip_address, created_at)
       SELECT ?, workspace_id, ?, NULL, 'github.token_replace', NULL, NULL,
         json_object('tokenLast4', json_object('from', token_last4, 'to', ?), 'login', ?, 'owner', ?, 'expiresAt', ?), ?, ?
       FROM github_credentials WHERE workspace_id = ? AND status != 'disconnected'
         AND EXISTS (SELECT 1 FROM workspaces WHERE id = ?)`,
      crypto.randomUUID(), userId, last4, login, owner, expiresAt, ip ?? null, now, ws.id, ws.id,
    ),
    // ワークスペースが消えていたら行を作らない（削除との競合）
    stmt(db,
      `INSERT INTO github_credentials (
         workspace_id, token_ciphertext, token_iv, key_version, token_last4, github_login, owner, expires_at,
         status, last_error, last_checked_at, webhook_secret_ciphertext, webhook_secret_iv, created_by, created_at, updated_at
       ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         token_ciphertext = excluded.token_ciphertext, token_iv = excluded.token_iv, key_version = excluded.key_version,
         token_last4 = excluded.token_last4, github_login = excluded.github_login, owner = excluded.owner,
         expires_at = excluded.expires_at, status = 'active', last_error = NULL,
         last_checked_at = excluded.last_checked_at, updated_at = excluded.updated_at,
         webhook_secret_ciphertext = CASE WHEN ? = 1 THEN excluded.webhook_secret_ciphertext ELSE github_credentials.webhook_secret_ciphertext END,
         webhook_secret_iv = CASE WHEN ? = 1 THEN excluded.webhook_secret_iv ELSE github_credentials.webhook_secret_iv END`,
      ws.id, sealedToken.ciphertext, sealedToken.iv, GITHUB_KEY_VERSION, last4, login, owner, expiresAt,
      now, sealedSecret.ciphertext, sealedSecret.iv, userId, now, now,
      ws.id, replaceSecret ? 1 : 0, replaceSecret ? 1 : 0,
    ),
  ]);
  const saved = await first<{ workspace_id: string }>(db, "SELECT workspace_id FROM github_credentials WHERE workspace_id = ?", ws.id);
  if (!saved) fail("ワークスペースが見つかりません", 404);
  // 置き換えたときは、自動で作った hook の secret も新しくする（失敗してもログだけ。手動の hook は画面の secret を設定し直してもらう）
  if (existing && replaceSecret) await refreshHookSecrets(env, ws.id, { token, apiOrigin: auth.apiOrigin }, newSecret, origin);
  // 無効や期限切れで止まっていた同期を、続きから流す
  await wakeGitHub(env, ws.id);
  return buildConnection(env, ws, origin);
}

export async function removeGitHubConnection(
  env: Env, ws: WorkspaceRow, userId: string, role: Role, ip?: string | null,
): Promise<void> {
  assertAdmin(role);
  const row = await first<{ workspace_id: string }>(
    env.DB, "SELECT workspace_id FROM github_credentials WHERE workspace_id = ? AND status != 'disconnected'", ws.id,
  );
  if (!row) fail("GitHub の接続が登録されていません", 404);
  const db = env.DB;
  const now = Date.now();
  // 行は消さず disconnected にする（消すと環境変数のトークンに戻ってしまう）。トークンの列は空にし、webhook の secret は残す。
  // github_repos と紐づけも残す。同期だけが止まる。GitHub 側の Webhook は消さない（受け口は署名が合わず 401 にする）
  await db.batch([
    stmt(db,
      `INSERT INTO audit_logs (id, workspace_id, actor_id, via, action, target_type, target_id, data, ip_address, created_at)
       SELECT ?, workspace_id, ?, NULL, 'github.disconnect', NULL, NULL, json_object('login', github_login, 'owner', owner), ?, ?
       FROM github_credentials WHERE workspace_id = ? AND status != 'disconnected'`,
      crypto.randomUUID(), userId, ip ?? null, now, ws.id,
    ),
    stmt(db,
      `UPDATE github_credentials SET status = 'disconnected', token_ciphertext = '', token_iv = '', token_last4 = '',
         last_error = NULL, updated_at = ?
       WHERE workspace_id = ? AND status != 'disconnected'`,
      now, ws.id,
    ),
  ]);
}

/**
 * GitHub が表のトークンに 401 を返したとき。active の行だけを invalid にし、同じ batch でシステムの監査を残す。
 * すでに invalid なら何もしない。差し替え後に古いトークンの 401 が遅れて届いても、新しいトークンは無効にしない。
 */
export async function markTokenInvalid(env: Env, workspaceId: string, tokenCiphertext: string): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    stmt(env.DB,
      `UPDATE github_credentials SET status = 'invalid', last_error = ?, last_checked_at = ?, updated_at = ?
       WHERE workspace_id = ? AND status = 'active' AND token_ciphertext = ?`,
      INVALID_TOKEN_MESSAGE, now, now, workspaceId, tokenCiphertext,
    ),
    auditStatement(env.DB, { workspaceId, actorId: null, action: "github.token_invalid", data: { status: 401 }, now }, true),
  ]);
}

/** 毎日の cron。期限を過ぎた active の接続を expired にし、同じ batch でシステムの監査を残す */
export async function expireGitHubCredentials(env: Env, now = Date.now()): Promise<number> {
  const due = await all<{ workspace_id: string }>(
    env.DB,
    "SELECT workspace_id FROM github_credentials WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?",
    now,
  );
  for (const { workspace_id: workspaceId } of due) {
    await env.DB.batch([
      stmt(env.DB,
        `UPDATE github_credentials SET status = 'expired', last_error = NULL, updated_at = ?
         WHERE workspace_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`,
        now, workspaceId, now,
      ),
      auditStatement(env.DB, { workspaceId, actorId: null, action: "github.token_expired", data: {}, now }, true),
    ]);
  }
  return due.length;
}

/** hook を自動で作ったリポジトリの hook に、新しい secret を設定する。ベストエフォート */
async function refreshHookSecrets(env: Env, workspaceId: string, auth: GitHubAuth, secret: string, origin: string): Promise<void> {
  try {
    const repos = await all<{ full_name: string; hook_id: number; team_id: string }>(
      env.DB, "SELECT full_name, hook_id, team_id FROM github_repos WHERE workspace_id = ? AND hook_id IS NOT NULL", workspaceId,
    );
    const switched: string[] = [];
    for (const repo of repos) {
      const slash = repo.full_name.indexOf("/");
      if (slash <= 0) continue;
      try {
        await updateHookSecret(auth, repo.full_name.slice(0, slash), repo.full_name.slice(slash + 1), repo.hook_id, {
          url: githubWebhookUrl(origin, workspaceId), secret,
        });
      } catch (e) {
        console.error("github hook secret update failed", e instanceof GitHubError ? e.status : e instanceof Error ? e.name : "error");
        // 更新できなかった hook は手動の表示に切り替える（古い secret のまま 401 が続くのを防ぐ）
        try {
          const res = await stmt(env.DB,
            "UPDATE github_repos SET hook_id = NULL WHERE workspace_id = ? AND full_name = ? AND hook_id = ?",
            workspaceId, repo.full_name, repo.hook_id,
          ).run();
          if ((res.meta?.changes ?? 0) > 0) switched.push(repo.team_id);
        } catch (e2) {
          console.error("github hook id clear failed", e2 instanceof Error ? e2.name : "error");
        }
      }
    }
    // 手動の表示に切り替えたリポジトリを、画面（差分同期）へ配信する。失敗してもログだけ
    if (switched.length > 0) {
      try {
        const last = await writeChanges(env.DB, workspaceId, switched.map((teamId) => ({ entity: "githubRepo" as const, entityId: teamId, op: "upsert" as const })));
        await notifyRealtime(env, workspaceId, last);
      } catch (e3) {
        console.error("github repo publish failed", e3 instanceof Error ? e3.name : "error");
      }
    }
  } catch (e) {
    console.error("github hook secret update failed", e instanceof Error ? e.name : "error");
  }
}

/** 順番待ちを止めていたワークスペースの Durable Object を起こす。REALTIME が無いときは何もしない */
async function wakeGitHub(env: Env, workspaceId: string): Promise<void> {
  try {
    await githubRealtime(env, workspaceId, "/github/resume", { workspaceId });
  } catch (e) {
    console.error("github resume failed", e instanceof Error ? e.name : "error");
  }
}

async function buildConnection(env: Env, ws: WorkspaceRow, origin: string): Promise<GitHubConnection> {
  const row = await first<GitHubCredentialRow>(env.DB, "SELECT * FROM github_credentials WHERE workspace_id = ?", ws.id);
  if (row && row.status !== "disconnected") {
    let status: GitHubCredentialStatus = row.status === "invalid" || row.status === "expired" ? row.status : "active";
    let lastError = row.last_error;
    // 同期側（config.ts の fromRow）と同じく、今の鍵でトークンか Webhook secret のどちらかを読めなければ invalid として見せる。DB は変えない
    let webhookSecret: string | undefined;
    try {
      await decryptSecret(env, ws.id, row.token_ciphertext, row.token_iv);
      webhookSecret = await decryptSecret(env, ws.id, row.webhook_secret_ciphertext, row.webhook_secret_iv);
    } catch (e) {
      console.error("github credential decrypt failed", e instanceof Error ? e.name : "error");
      status = "invalid";
      lastError = KEY_CHANGED_MESSAGE;
    }
    const connection: GitHubConnection = {
      source: "table",
      status,
      login: row.github_login,
      owner: row.owner,
      tokenLast4: row.token_last4,
      expiresAt: row.expires_at,
      lastError,
      lastCheckedAt: row.last_checked_at,
      webhookUrl: githubWebhookUrl(origin, ws.id),
    };
    if (webhookSecret !== undefined) connection.webhookSecret = webhookSecret;
    return connection;
  }
  // 解除済みの行があるときは、環境変数にも戻らない（loadGitHubConfig が null を返す）
  const cfg = await loadGitHubConfig(env, ws);
  if (cfg) {
    return {
      source: "env", status: "active", login: null, owner: null, tokenLast4: null, expiresAt: null,
      lastError: null, lastCheckedAt: null, webhookUrl: githubWebhookUrl(origin),
    };
  }
  return {
    source: null, status: null, login: null, owner: null, tokenLast4: null, expiresAt: null,
    lastError: null, lastCheckedAt: null, webhookUrl: githubWebhookUrl(origin, ws.id),
  };
}

function readToken(value: unknown): string {
  if (typeof value !== "string" || value === "") fail("トークンを入力してください");
  if (value.length > TOKEN_MAX_LENGTH) fail("トークンが長すぎます");
  if (/\s/.test(value)) fail("トークンに空白は使えません");
  return value;
}

function readOwner(value: unknown): string {
  if (typeof value !== "string" || !OWNER_PATTERN.test(value)) {
    fail("連携先は GitHub の Organization かユーザーの名前で指定してください");
  }
  return value;
}

function readExpiresAt(value: unknown, now: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= now || Number.isNaN(new Date(value).getTime())) fail("期限は未来の日時にしてください");
  return value;
}

/** トークンの持ち主を返す。使えなければ 400 */
async function verifyToken(auth: GitHubAuth): Promise<string> {
  try {
    const user = await getUser(auth);
    if (typeof user?.login !== "string" || !user.login) fail("GitHub のユーザーを読み取れませんでした", 502);
    return user.login;
  } catch (e) {
    if (e instanceof GitHubError) throw checkError(e, "トークンが使えません");
    throw e;
  }
}

/** Organization として見えなければ、ユーザーとして試す。どちらも見えなければ 400 */
async function verifyOwner(auth: GitHubAuth, owner: string): Promise<void> {
  try {
    await getOrg(auth, owner);
    return;
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    if (e.status !== 404) throw checkError(e, "トークンが使えません");
  }
  try {
    await getAccount(auth, owner);
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    if (e.status === 404) fail("連携先の Organization かユーザーが GitHub で見つかりません");
    throw checkError(e, "トークンが使えません");
  }
}

function checkError(e: GitHubError, unusable: string): MutationError {
  if (e.status === 401) return new MutationError(unusable, 400);
  if (e.rateLimitReset != null || e.status === 429) return new MutationError(e.message, 429);
  if (e.status === 403) return new MutationError(unusable, 400);
  return new MutationError(e.status === 0 ? e.message : "GitHub に確かめられませんでした", 502);
}

function assertAdmin(role: Role) {
  if (role !== "admin") fail("この操作には管理者権限が必要です", 403);
}

function fail(message: string, status = 400): never {
  throw new MutationError(message, status);
}
