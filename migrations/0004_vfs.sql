-- migrations/0004_vfs.sql
-- 升级 enwaycloud-db 为 D1 虚拟文件系统（VFS）内核，零拷贝原地纳管既有 R2 对象
-- 并预留 PR #17 文件夹分享字段（share_links.is_dir）

-- 1. 物理 Blob 引用计数表（唯一不可变 r2_key + 可选 <=50MB SHA-256 去重索引）
CREATE TABLE IF NOT EXISTS blobs (
  blob_id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL UNIQUE,
  sha256 TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  ref_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_blobs_sha256 ON blobs (sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blobs_ref_count ON blobs (ref_count);

-- 2. 分块上传会话映射表（逻辑 key -> 物理 __vfs__/blobs/u_<uuid>）
CREATE TABLE IF NOT EXISTS multipart_uploads (
  upload_id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  logical_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_multipart_uploads_created_at ON multipart_uploads (created_at);

-- 3. 扩展 objects 为 VFS 逻辑目录树节点（所有新列均带默认值或可空，100% 兼容零停机发布）
ALTER TABLE objects ADD COLUMN blob_id TEXT;
ALTER TABLE objects ADD COLUMN parent_prefix TEXT NOT NULL DEFAULT '';
ALTER TABLE objects ADD COLUMN name TEXT NOT NULL DEFAULT '';

-- 4. 预留 PR #17 文件夹分享字段
ALTER TABLE share_links ADD COLUMN is_dir INTEGER NOT NULL DEFAULT 0;

-- 5. 物化所有缺失的祖先目录行（确保 WHERE parent_prefix = ? 精确返回直接子目录）
WITH RECURSIVE dirs(dir_key, rest) AS (
  SELECT substr(key, 1, instr(key, '/')), substr(key, instr(key, '/') + 1)
  FROM objects
  WHERE instr(key, '/') > 0
  UNION ALL
  SELECT dir_key || substr(rest, 1, instr(rest, '/')), substr(rest, instr(rest, '/') + 1)
  FROM dirs
  WHERE instr(rest, '/') > 0
)
INSERT OR IGNORE INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token)
SELECT DISTINCT dir_key, 0, NULL, 'application/x-directory', NULL, 1, NULL
FROM dirs
WHERE dir_key != '' AND dir_key LIKE '%/';

-- 6. 精确回填所有节点（文件与文件夹）的 parent_prefix 与 name
WITH RECURSIVE trimmed AS (
  SELECT
    key,
    CASE
      WHEN is_dir = 1 AND key LIKE '%/' THEN substr(key, 1, length(key) - 1)
      ELSE key
    END AS clean_key
  FROM objects
),
walk(key, prefix, rest) AS (
  SELECT key, '', clean_key FROM trimmed
  UNION ALL
  SELECT
    key,
    prefix || substr(rest, 1, instr(rest, '/')),
    substr(rest, instr(rest, '/') + 1)
  FROM walk
  WHERE instr(rest, '/') > 0
),
resolved AS (
  SELECT key, prefix AS parent_prefix, rest AS name
  FROM walk
  WHERE instr(rest, '/') = 0
)
UPDATE objects
SET
  parent_prefix = COALESCE((SELECT parent_prefix FROM resolved WHERE resolved.key = objects.key), ''),
  name = COALESCE((SELECT name FROM resolved WHERE resolved.key = objects.key), key);

-- 7. 原地零拷贝纳管既有 R2 对象为 legacy Blob（0 R2 复制）
INSERT OR IGNORE INTO blobs (blob_id, r2_key, sha256, size, etag, ref_count, created_at)
SELECT
  'legacy:' || key,
  key,
  NULL,
  size,
  etag,
  1,
  CAST(strftime('%s', 'now') AS INTEGER)
FROM objects
WHERE is_dir = 0;

UPDATE objects
SET blob_id = 'legacy:' || key
WHERE is_dir = 0 AND blob_id IS NULL;

-- 8. 精确校准每个 blob 的 ref_count
UPDATE blobs
SET ref_count = (SELECT COUNT(*) FROM objects WHERE objects.blob_id = blobs.blob_id);

-- 9. 创建 VFS 目录与 Blob 复合索引
CREATE INDEX IF NOT EXISTS idx_objects_parent_dir_name ON objects (parent_prefix, is_dir DESC, name ASC);
CREATE INDEX IF NOT EXISTS idx_objects_blob_id ON objects (blob_id);

-- 10. 标记 VFS 内核已启用
INSERT INTO app_meta (key, value, updated_at)
VALUES ('vfs_version', '1', CAST(strftime('%s', 'now') AS INTEGER))
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;

INSERT OR IGNORE INTO app_meta (key, value, updated_at)
VALUES ('vfs_audited_at', '0', CAST(strftime('%s', 'now') AS INTEGER));
