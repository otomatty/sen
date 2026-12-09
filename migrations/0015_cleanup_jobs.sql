-- 削除後の R2 と同期の後始末。成功したら消し、失敗したら定期処理でやり直す。
CREATE TABLE IF NOT EXISTS cleanup_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                 -- 'r2_workspace' | 'sync'
  target TEXT NOT NULL,               -- ワークスペース ID
  payload TEXT NOT NULL DEFAULT '[]', -- sync のときに配る変更の JSON 配列
  group_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cleanup_jobs_next ON cleanup_jobs(next_at);
