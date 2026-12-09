/** ユーザー ID を参照する列と、アカウント削除時の扱い。 */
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
  { table: "attachments", column: "uploader_id", onAccountDelete: "keep" },
  { table: "audit_logs", column: "actor_id", onAccountDelete: "keep" },
];
