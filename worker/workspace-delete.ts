import type { R2Bucket } from "@cloudflare/workers-types";

const WORKSPACE_TABLES = [
  "teams", "workflow_states", "labels", "projects", "cycles", "issues", "comments", "activities",
  "notifications", "sync_log", "sync_meta", "api_tokens", "invitations", "github_repos",
  "github_issue_links", "github_comment_links", "github_pull_links", "github_sync_attempts",
  "github_issue_create_skips", "github_import_skips", "github_pull_pending_refs",
  "oauth_codes", "oauth_grants", "attachments", "google_chat_webhooks", "members",
];

/** oauth_grants を削除する前に、接続に属するトークンを削除する。 */
export function oauthGrantTokenDeleteStatements(db: D1Database, column: "workspace_id" | "user_id", id: string) {
  return ["oauth_access_tokens", "oauth_refresh_used"].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE grant_id IN (SELECT id FROM oauth_grants WHERE ${column} = ?)`).bind(id),
  );
}

/** ワークスペースのデータを削除する。監査ログは保存期間まで残す。 */
export function workspaceDeleteStatements(db: D1Database, workspaceId: string): D1PreparedStatement[] {
  return [
    ...oauthGrantTokenDeleteStatements(db, "workspace_id", workspaceId),
    db.prepare("DELETE FROM attachment_refs WHERE attachment_id IN (SELECT id FROM attachments WHERE workspace_id = ?)").bind(workspaceId),
    ...WORKSPACE_TABLES.map((table) => db.prepare(`DELETE FROM ${table} WHERE workspace_id = ?`).bind(workspaceId)),
    db.prepare("DELETE FROM workspaces WHERE id = ?").bind(workspaceId),
  ];
}

export async function deleteWorkspaceFiles(files: R2Bucket, workspaceId: string) {
  try {
    let cursor: string | undefined;
    do {
      const page = await files.list({ prefix: `${workspaceId}/`, cursor, limit: 1000 });
      if (page.objects.length) await files.delete(page.objects.map(({ key }) => key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
  } catch (e) {
    console.error("ワークスペースの添付ファイルを削除できませんでした", workspaceId, e);
  }
}
