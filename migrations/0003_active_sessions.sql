-- PR #12: 已登录设备/浏览器会话表（仅存掩码 IP 与 CF 粗粒度地区，不存完整 IP）
CREATE TABLE IF NOT EXISTS active_sessions (
  jti TEXT PRIMARY KEY,
  session_version INTEGER NOT NULL DEFAULT 1,
  device_label TEXT NOT NULL DEFAULT '未知设备',
  browser TEXT NOT NULL DEFAULT '未知浏览器',
  ip_masked TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_active_sessions_active
  ON active_sessions (revoked_at, session_version, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_active_sessions_expires_at
  ON active_sessions (expires_at);
