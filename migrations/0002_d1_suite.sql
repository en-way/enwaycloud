-- 1. 扩展分享表（完全兼容 PR #10 既有数据）
ALTER TABLE share_links ADD COLUMN max_downloads INTEGER;
ALTER TABLE share_links ADD COLUMN passcode_hash TEXT;
ALTER TABLE share_links ADD COLUMN passcode_salt TEXT;
ALTER TABLE share_links ADD COLUMN revoke_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_share_links_object_key ON share_links (object_key);

-- 2. 全网强一致限流表（复用：登录防爆破 + 分享提取码防爆破）
CREATE TABLE IF NOT EXISTS auth_attempts (
  rate_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_attempts_reset_at ON auth_attempts (reset_at);

-- 3. 应用级强一致状态（session_version / index_synced_at / index_complete）
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO app_meta (key, value, updated_at) VALUES ('session_version', '1', 0);
INSERT OR IGNORE INTO app_meta (key, value, updated_at) VALUES ('index_complete', '0', 0);
INSERT OR IGNORE INTO app_meta (key, value, updated_at) VALUES ('index_synced_at', '0', 0);

-- 4. 单会话撤销表（DELETE /api/auth 写入，过期自动清理）
CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revoked_sessions_expires_at ON revoked_sessions (expires_at);

-- 5. R2 对象元数据索引表（突破 1,000 对象上限）
CREATE TABLE IF NOT EXISTS objects (
  key TEXT PRIMARY KEY,
  size INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  content_type TEXT,
  uploaded_at TEXT,
  is_dir INTEGER NOT NULL DEFAULT 0,
  sync_token TEXT
);
CREATE INDEX IF NOT EXISTS idx_objects_is_dir ON objects (is_dir);
CREATE INDEX IF NOT EXISTS idx_objects_uploaded_at ON objects (uploaded_at DESC);

-- 6. 文件收藏与备注（独立于 R2 元数据，移动/重命名自动跟随）
CREATE TABLE IF NOT EXISTS file_meta (
  key TEXT PRIMARY KEY,
  starred INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_file_meta_starred ON file_meta (starred, updated_at DESC);

-- 7. 操作审计日志（自动保留最近 30 天且最多 500 条）
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  target_key TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
