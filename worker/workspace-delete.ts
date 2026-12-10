import type { R2Bucket } from "@cloudflare/workers-types";

const WORKSPACE_TABLES = [
  "teams", "workflow_states", "labels", "projects", "cycles", "issues", "comments", "activities",
  "notifications", "sync_log", "sync_meta", "api_tokens", "invitations", "github_repos",
  "github_issue_links", "github_comment_links", "github_pull_links", "github_sync_attempts",
  "github_issue_create_skips", "github_import_skips", "github_pull_pending_refs", "github_credentials",
  "oauth_codes", "oauth_grants", "attachments", "google_chat_webhooks", "members",
];

/** oauth_grants を削除する前に、接続に属するトークンを削除する。 */
export function oauthGrantTokenDeleteStatements(db: D1Database, column: "workspace_id" | "user_id", id: string) {
  return ["oauth_access_tokens", "oauth_refresh_used"].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE grant_id IN (SELECT id FROM oauth_grants WHERE ${column} = ?)`).bind(id),
  );
}

/**
 * ワークスペースを消したあとに GitHub の hook を消すための予約。hook_id があるリポジトリごとに 1 件。
 * リポジトリと接続の行を消す前に置く。トークンは暗号化したまま（AAD は元のワークスペース ID なので、target に残せば後で復号できる）。
 * 環境変数で動いていたワークスペースは、実行するときに環境変数のトークンを使う。
 */
function githubHookCleanupStatement(db: D1Database, workspaceId: string, groupId: string, now: number): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO cleanup_jobs (id, kind, target, payload, group_id, next_at, created_at)
     SELECT lower(hex(randomblob(16))), 'github_hook', r.workspace_id,
       CASE WHEN c.workspace_id IS NOT NULL
         THEN json_object('source', 'table', 'fullName', r.full_name, 'hookId', r.hook_id,
           'ciphertext', c.token_ciphertext, 'iv', c.token_iv)
         ELSE json_object('source', 'env', 'urlKey', w.url_key, 'fullName', r.full_name, 'hookId', r.hook_id)
       END, ?, ?, ?
     FROM github_repos r
     JOIN workspaces w ON w.id = r.workspace_id
     LEFT JOIN github_credentials c ON c.workspace_id = r.workspace_id
     WHERE r.workspace_id = ? AND r.hook_id IS NOT NULL
       AND (c.workspace_id IS NULL OR c.status != 'disconnected')`,
  ).bind(groupId, now, now, workspaceId);
}

/**
 * ワークスペースのデータを削除する。監査ログは保存期間まで残す。
 * 削除の前に、GitHub の hook の後始末を cleanup_jobs に予約する（同じ batch で確定する）。
 */
export function workspaceDeleteStatements(
  db: D1Database, workspaceId: string, cleanup: { groupId: string; now: number },
): D1PreparedStatement[] {
  return [
    githubHookCleanupStatement(db, workspaceId, cleanup.groupId, cleanup.now),
    ...oauthGrantTokenDeleteStatements(db, "workspace_id", workspaceId),
    db.prepare("DELETE FROM attachment_refs WHERE attachment_id IN (SELECT id FROM attachments WHERE workspace_id = ?)").bind(workspaceId),
    ...WORKSPACE_TABLES.map((table) => db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).bind(workspaceId)),
    db.prepare("DELETE FROM workspaces WHERE id = ?").bind(workspaceId),
  ];
}

export async function deleteWorkspaceFiles(files: R2Bucket, workspaceId: string) {
  let cursor: string | undefined;
  do {
    const page = await files.list({ prefix: `${workspaceId}/`, cursor, limit: 1000 });
    if (page.objects.length) await files.delete(page.objects.map(({ key }) => key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}
