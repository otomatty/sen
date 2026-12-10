// GitHub 連携の設定と、Durable Object への依頼。
// ブラウザ内デモ（demo/backend.ts → worker/app.ts）からも読み込まれるため、
// cloudflare:workers や Node の API は使わない。

import type { Env, WorkspaceRow } from "../env";
import { decryptSecret } from "./credentials";
import { githubWebhookReady } from "./signature";

/** scheduleGitHubSync が見る分だけ。sync.ts を読むと、テストからこのファイルを辿ったときに移行 SQL まで進む */
interface GitHubSyncChange {
  entity: string;
  entityId: string;
  op: string;
}

const API_ORIGIN = "https://api.github.com";
const DEFAULT_DELAY_MS = 3_000;

export type GitHubCredentialStatus = "active" | "invalid" | "expired";

/** GitHub の API を呼ぶのに要るもの。接続を登録する前の確かめでは、設定になる前のトークンをこれで渡す */
export interface GitHubAuth {
  token: string;
  /** API のオリジン（パスは付けない） */
  apiOrigin: string;
  /** GitHub が 401 を返したときに呼ぶ。表のトークンのときだけ、接続を「無効」にする */
  onUnauthorized?: () => Promise<void>;
}

export interface GitHubConfig extends GitHubAuth {
  /** table: ワークスペースごとの接続。env: 環境変数（移行のあいだ、表に行が無いワークスペースだけ） */
  source: "table" | "env";
  workspaceId: string;
  workspaceKey: string;
  webhookSecret: string;
  /** active 以外のときは、呼び出し側が同期を始めない */
  status: GitHubCredentialStatus;
  delayMs: number;
}

/** github_credentials の行。トークンと secret は暗号文のまま */
export interface GitHubCredentialRow {
  workspace_id: string;
  token_ciphertext: string;
  token_iv: string;
  key_version: number;
  token_last4: string;
  github_login: string;
  owner: string;
  expires_at: number | null;
  /** active / invalid / expired のほか、接続を外した行は disconnected（GitHubCredentialStatus には入れない） */
  status: string;
  last_error: string | null;
  last_checked_at: number | null;
  webhook_secret_ciphertext: string;
  webhook_secret_iv: string;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * このワークスペースの設定。
 * 1. github_credentials に行があれば、それを使う（status が active でなくても返す。呼び出し側が status を見て止める）。
 *    ただし status が disconnected（管理者が接続を外した）なら null。環境変数にも戻らない。
 * 2. 行が無く、環境変数が揃い、GITHUB_WORKSPACE がこのワークスペースなら、環境変数の設定。
 * 3. どちらでもなければ、REALTIME が無いときも含めて null（何もしない）。
 * 毎回読む。トークンを長く覚えておかない。
 */
export async function loadGitHubConfig(env: Env, ws: { id: string; url_key: string }): Promise<GitHubConfig | null> {
  if (!env.REALTIME) return null;
  if (env.DB) {
    const { first } = await import("../db");
    const row = await first<GitHubCredentialRow>(env.DB, "SELECT * FROM github_credentials WHERE workspace_id = ?", ws.id);
    if (row) return row.status === "disconnected" ? null : fromRow(env, ws, row);
  }
  if (!githubWebhookReady(env) || env.GITHUB_WORKSPACE!.trim() !== ws.url_key) return null;
  return {
    source: "env",
    workspaceId: ws.id,
    workspaceKey: ws.url_key,
    token: env.GITHUB_TOKEN!.trim(),
    webhookSecret: env.GITHUB_WEBHOOK_SECRET!.trim(),
    status: "active",
    delayMs: githubSyncDelayMs(env),
    apiOrigin: githubApiOrigin(env),
  };
}

/** ワークスペース ID だけが分かるとき（Durable Object の中、同期の処理）。ワークスペースが無ければ null */
export async function loadGitHubConfigForWorkspace(env: Env, workspaceId: string): Promise<GitHubConfig | null> {
  if (!env.DB || !env.REALTIME) return null;
  const { first } = await import("../db");
  const ws = await first<{ id: string; url_key: string }>(env.DB, "SELECT id, url_key FROM workspaces WHERE id = ?", workspaceId);
  return ws ? loadGitHubConfig(env, ws) : null;
}

/** 今の鍵で復号できるか。鍵が無い・違うときは false（原因は鍵の設定なので、例外は出さない） */
export async function canDecryptSecret(env: Env, workspaceId: string, ciphertext: string, iv: string): Promise<boolean> {
  try {
    await decryptSecret(env, workspaceId, ciphertext, iv);
    return true;
  } catch (e) {
    console.error("github credential decrypt failed", e instanceof Error ? e.name : "error");
    return false;
  }
}

async function fromRow(env: Env, ws: { id: string; url_key: string }, row: GitHubCredentialRow): Promise<GitHubConfig> {
  let token = "";
  let webhookSecret = "";
  let status: GitHubCredentialStatus = row.status === "invalid" || row.status === "expired" ? row.status : "active";
  try {
    token = await decryptSecret(env, ws.id, row.token_ciphertext, row.token_iv);
    webhookSecret = await decryptSecret(env, ws.id, row.webhook_secret_ciphertext, row.webhook_secret_iv);
  } catch (e) {
    // 鍵が無い・違うときは、トークンを使えない。原因は鍵の設定なので、行の status は変えない
    console.error("github credential decrypt failed", e instanceof Error ? e.name : "error");
    token = "";
    webhookSecret = "";
    status = "invalid";
  }
  return {
    source: "table",
    workspaceId: ws.id,
    workspaceKey: ws.url_key,
    token,
    webhookSecret,
    status,
    delayMs: githubSyncDelayMs(env),
    apiOrigin: githubApiOrigin(env),
    onUnauthorized: async () => {
      try {
        const { markTokenInvalid } = await import("./connection");
        await markTokenInvalid(env, ws.id, row.token_ciphertext);
      } catch (e) {
        console.error("github token invalid could not be recorded", e instanceof Error ? e.name : "error");
      }
    },
  };
}

/** 連携が有効で、このワークスペースのトークンが使えるか */
export async function isGitHubTarget(env: Env, ws: { id: string; url_key: string }): Promise<boolean> {
  const cfg = await loadGitHubConfig(env, ws);
  return cfg !== null && cfg.status === "active";
}

/** ワークスペースごとの接続（source "table"）の Webhook は、ワークスペース ID 付きの URL。環境変数のほうは従来の URL */
export function githubWebhookUrl(origin: string, workspaceId?: string): string {
  const base = `${origin.replace(/\/+$/, "")}/api/github/webhook`;
  return workspaceId ? `${base}/${encodeURIComponent(workspaceId)}` : base;
}

/**
 * 連携の設定があるワークスペースで、課題の変更かコメントの追加があれば Durable Object に印を付ける。
 * via が "GitHub" の変更（同期そのもの）では何もしない。失敗しても例外は出さない。
 */
export async function scheduleGitHubSync(
  env: Env,
  ws: WorkspaceRow,
  changes: GitHubSyncChange[],
  via: string | null | undefined,
): Promise<void> {
  if (via === "GitHub") return;
  const issues = [...new Set(changes.filter((ch) => ch.entity === "issue" && ch.op === "upsert").map((ch) => ch.entityId))];
  const commentIds = [...new Set(changes.filter((ch) => ch.entity === "comment" && ch.op === "upsert").map((ch) => ch.entityId))];
  try {
    // 無効・期限切れのあいだも印は付ける。順番待ちは消さずに残り、トークンを差し替えたあとで続きから流れる
    if (!(await loadGitHubConfig(env, ws))) return;
    const comments = await addedCommentIds(env, ws.id, commentIds);
    if (issues.length === 0 && comments.length === 0) return;
    const res = await githubRealtime(env, ws.id, "/github/mark", { workspaceId: ws.id, issues, comments });
    if (!res.ok) console.error("github schedule failed", res.status);
  } catch (e) {
    console.error("github schedule failed", e instanceof Error ? e.name : "error");
  }
}

/** 対象ワークスペースの Durable Object を呼ぶ。REALTIME が無いときは例外 */
export async function githubRealtime(env: Env, workspaceId: string, path: string, body?: unknown): Promise<Response> {
  const ns = env.REALTIME;
  if (!ns) throw new Error("リアルタイム同期は無効です");
  return ns.get(ns.idFromName(workspaceId)).fetch(`https://realtime${path}`, {
    method: body === undefined ? "GET" : "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** まだ GitHub に送っていないコメントだけ印を付ける。送ったあとの編集と、GitHub から来たコメントは付けない */
async function addedCommentIds(env: Env, workspaceId: string, ids: string[]): Promise<string[]> {
  const { all } = await import("../db");
  const found: string[] = [];
  const chunkSize = 90;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = await all<{ id: string }>(
      env.DB,
      `SELECT c.id FROM comments c
       WHERE c.workspace_id = ? AND c.github_author IS NULL
         AND (c.via IS NULL OR c.via != 'GitHub')
         AND c.id IN (${placeholders})
         AND NOT EXISTS (SELECT 1 FROM github_comment_links l WHERE l.comment_id = c.id)`,
      workspaceId,
      ...chunk,
    );
    for (const row of rows) found.push(row.id);
  }
  return found;
}

/** DEV_TOOLS が "1" のときだけ、GITHUB_API_ORIGIN_FOR_TESTS を使う */
export function githubApiOrigin(env: Env): string {
  const override = env.DEV_TOOLS === "1" ? env.GITHUB_API_ORIGIN_FOR_TESTS?.trim() : "";
  return override?.replace(/\/+$/, "") || API_ORIGIN;
}

/** 省略・不正な値は 3 秒。0 は「待たずに送る」として許す */
export function githubSyncDelayMs(env: Env): number {
  const raw = env.GITHUB_SYNC_DELAY_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_DELAY_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_DELAY_MS;
  return n;
}
