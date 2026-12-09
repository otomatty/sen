/**
 * ユーザー ID を参照する列と、アカウント削除時の扱い。
 * 削除 batch は別途、sync_log の entity = 'user' / entity_id = 本人の行も消す。
 * 全員向けのプロフィールには user_id が無い。削除を知らせる op: 'delete' は batch 後に書く。
 * 招待の宛先もユーザー ID ではなくメールアドレスで照合して削除する。
 */
export const USER_REFS: {
  table: string;
  column: string;
  onAccountDelete: "delete" | "null" | "keep" | "json_remove";
  note?: string;
}[] = [
  { table: "members", column: "user_id", onAccountDelete: "delete" },
  { table: "notifications", column: "user_id", onAccountDelete: "delete" },
  { table: "sync_log", column: "user_id", onAccountDelete: "delete" },
  { table: "api_tokens", column: "user_id", onAccountDelete: "delete" },
  { table: "oauth_codes", column: "user_id", onAccountDelete: "delete" },
  { table: "oauth_grants", column: "user_id", onAccountDelete: "delete" },
  { table: "assistant_usage", column: "user_id", onAccountDelete: "delete" },
  { table: "auth_sessions", column: "user_id", onAccountDelete: "delete" },
  { table: "auth_accounts", column: "user_id", onAccountDelete: "delete" },
  { table: "issues", column: "assignee_id", onAccountDelete: "null" },
  { table: "projects", column: "lead_id", onAccountDelete: "null" },
  { table: "issues", column: "subscriber_ids", onAccountDelete: "json_remove" },
  { table: "issues", column: "creator_id", onAccountDelete: "keep" },
  { table: "comments", column: "user_id", onAccountDelete: "keep" },
  { table: "activities", column: "actor_id", onAccountDelete: "keep" },
  { table: "notifications", column: "actor_id", onAccountDelete: "keep" },
  { table: "invitations", column: "invited_by", onAccountDelete: "keep" },
  { table: "invitations", column: "accepted_by", onAccountDelete: "keep" },
  { table: "github_repos", column: "linked_by", onAccountDelete: "keep" },
  { table: "github_credentials", column: "created_by", onAccountDelete: "keep" },
  { table: "google_chat_webhooks", column: "created_by", onAccountDelete: "keep" },
  { table: "attachments", column: "uploader_id", onAccountDelete: "keep" },
  { table: "audit_logs", column: "actor_id", onAccountDelete: "keep" },
];
