CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  object_key TEXT NOT NULL,
  etag TEXT NOT NULL,
  file_size INTEGER NOT NULL DEFAULT 0,
  ttl_seconds INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  last_downloaded_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_share_links_created_at ON share_links (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_share_links_expires_at ON share_links (expires_at);
CREATE INDEX IF NOT EXISTS idx_share_links_revoked_at ON share_links (revoked_at);
