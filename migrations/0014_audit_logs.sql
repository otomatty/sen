-- 監査ログ。Sen の運用者だけが CLI（bun run audit-log）で見る。1 年で削除する
-- workspace_id が NULL の行はアカウント単位の操作（例：アカウント削除）
-- actor_id が NULL の行はシステム（GitHub の Webhook など）による操作
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  actor_id TEXT,
  via TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_ws ON audit_logs(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);

-- 削除したアカウントの身元。監査ログの actor_id / target_id から人を確かめるために、purge_after まで残す
-- google_sub は Google の sub（auth_accounts.account_id）。同じ Google アカウントの再登録を見分けるのに使う
CREATE TABLE IF NOT EXISTS deleted_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  github_login TEXT,
  google_sub TEXT,
  deleted_at INTEGER NOT NULL,
  purge_after INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deleted_users_sub ON deleted_users(google_sub);
CREATE INDEX IF NOT EXISTS idx_deleted_users_purge ON deleted_users(purge_after);
