CREATE TABLE IF NOT EXISTS google_chat_webhooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  team_id TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  events TEXT NOT NULL,
  app_origin TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  last_error TEXT,
  last_error_at INTEGER,
  disabled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_google_chat_webhooks_ws ON google_chat_webhooks(workspace_id);
