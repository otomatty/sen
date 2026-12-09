-- ワークスペースごとの GitHub の接続（sen-bot が発行した fine-grained PAT）。トークンは AES-GCM で暗号化して置く
CREATE TABLE IF NOT EXISTS github_credentials (
  workspace_id TEXT PRIMARY KEY,
  token_ciphertext TEXT NOT NULL,   -- base64
  token_iv TEXT NOT NULL,           -- base64
  key_version INTEGER NOT NULL DEFAULT 1,
  token_last4 TEXT NOT NULL,
  github_login TEXT NOT NULL,
  owner TEXT NOT NULL,              -- 連携先の Organization（またはユーザー）
  expires_at INTEGER,               -- 管理者が入れる期限（ミリ秒）。無期限なら NULL
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'invalid' | 'expired'
  last_error TEXT,
  last_checked_at INTEGER,
  webhook_secret_ciphertext TEXT NOT NULL,
  webhook_secret_iv TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
