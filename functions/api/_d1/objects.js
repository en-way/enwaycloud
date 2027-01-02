/**
 * functions/api/_d1/objects.js
 * R2 对象元数据索引查询与兼容接口（兼容老版索引与新版 VFS 统计输出）
 */

import { logStructured } from '../_utils.js';
import { nowSec, SQL_CHUNK_SIZE, escapeSqlLike, nextPrefixUpperBound } from './common.js';

export async function markObjectIndexState(db, { complete, syncedAt, auditedAt }) {
  if (!db) return;
  const t = nowSec();
  const stmts = [];
  if (complete !== undefined) {
    stmts.push(
      db.prepare(
        `INSERT INTO app_meta (key, value, updated_at) VALUES ('index_complete', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(complete ? '1' : '0', t)
    );
  }
  if (syncedAt !== undefined) {
    stmts.push(
      db.prepare(
        `INSERT INTO app_meta (key, value, updated_at) VALUES ('index_synced_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(String(Math.floor(Number(syncedAt) || 0)), t)
    );
  }
  if (auditedAt !== undefined) {
    stmts.push(
      db.prepare(
        `INSERT INTO app_meta (key, value, updated_at) VALUES ('vfs_audited_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(String(Math.floor(Number(auditedAt) || 0)), t)
    );
  }
  if (stmts.length > 0) {
    await db.batch(stmts);
  }
}

export async function runD1IndexWrite(db, requestId, label, fn) {
  try {
    return await fn();
  } catch (err) {
    logStructured('warn', 'd1.index_write_failed', {
      requestId: requestId || '',
      label,
      error: err instanceof Error ? err.message : String(err),
    });
    if (db) {
      await markObjectIndexState(db, { complete: false }).catch(() => {});
    }
    return null;
  }
}

export async function getObjectIndexMeta(db) {
  if (!db) {
    return {
      complete: false,
      syncedAt: 0,
      objectCount: 0,
      totalSize: 0,
      vfsEnabled: false,
      fileCount: 0,
      folderCount: 0,
      blobCount: 0,
      physicalSize: 0,
      savedBytes: 0,
      lastAuditAt: 0,
    };
  }
  const [metaRows, stats] = await Promise.all([
    db.prepare(
      "SELECT key, value FROM app_meta WHERE key IN ('index_complete', 'index_synced_at', 'vfs_version', 'vfs_audited_at')"
    ).all(),
    db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total_size FROM objects').first(),
  ]);
  const map = new Map((metaRows?.results || []).map(r => [r.key, r.value]));
  const vfsEnabled = Number(map.get('vfs_version') || 0) >= 1;
  const totalSize = Number(stats?.total_size || 0);
  const objectCount = Number(stats?.cnt || 0);
  let fileCount = objectCount;
  let folderCount = 0;
  let blobCount = fileCount;
  let physicalSize = totalSize;
  if (vfsEnabled) {
    try {
      const [dirStats, blobStats] = await Promise.all([
        db.prepare(
          `SELECT
             SUM(CASE WHEN is_dir = 0 THEN 1 ELSE 0 END) AS file_cnt,
             SUM(CASE WHEN is_dir = 1 THEN 1 ELSE 0 END) AS folder_cnt
           FROM objects`
        ).first(),
        db.prepare(
          'SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS phys_size FROM blobs WHERE ref_count > 0'
        ).first(),
      ]);
      if (dirStats) {
        fileCount = Number(dirStats.file_cnt || 0);
        folderCount = Number(dirStats.folder_cnt || 0);
      }
      if (blobStats) {
        blobCount = Number(blobStats.cnt || 0);
        physicalSize = Number(blobStats.phys_size || 0);
      }
    } catch (_) {}
  }

  return {
    complete: map.get('index_complete') === '1',
    syncedAt: Number(map.get('index_synced_at') || 0),
    objectCount,
    totalSize,
    vfsEnabled,
    fileCount,
    folderCount,
    blobCount,
    physicalSize,
    savedBytes: Math.max(0, totalSize - physicalSize),
    lastAuditAt: Number(map.get('vfs_audited_at') || 0),
  };
}

export async function getIndexedObjectForShare(db, key) {
  if (!db || !key) return { indexComplete: false, found: false, size: 0, etag: null, isDir: false };
  const row = await db.prepare(
    `SELECT
       (SELECT value FROM app_meta WHERE key = 'index_complete') AS index_complete,
       o.size AS size,
       o.etag AS etag,
       o.is_dir AS is_dir
     FROM (SELECT 1) AS _
     LEFT JOIN objects o ON o.key = ?`
  ).bind(key).first();
  if (!row) return { indexComplete: false, found: false, size: 0, etag: null, isDir: false };
  const found = row.etag !== null && row.etag !== undefined;
  return {
    indexComplete: row.index_complete === '1',
    found,
    size: Number(row.size ?? 0),
    etag: found ? row.etag : null,
    isDir: Number(row.is_dir ?? 0) === 1,
  };
}

export async function upsertIndexedObject(db, { key, size = 0, etag = null, contentType = null, uploadedAt = null, isDir = null, syncToken = null }) {
  if (!db || !key) return;
  const dirFlag = isDir !== null ? (isDir ? 1 : 0) : (key.endsWith('/') ? 1 : 0);
  const uploadedIso = uploadedAt instanceof Date
    ? uploadedAt.toISOString()
    : (typeof uploadedAt === 'string' && uploadedAt ? uploadedAt : new Date().toISOString());
  await db.prepare(
    `INSERT INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       size = excluded.size,
       etag = excluded.etag,
       content_type = excluded.content_type,
       uploaded_at = excluded.uploaded_at,
       is_dir = excluded.is_dir,
       sync_token = COALESCE(excluded.sync_token, objects.sync_token)`
  ).bind(key, Number(size || 0), etag || null, contentType || null, uploadedIso, dirFlag, syncToken || null).run();
}

export async function upsertIndexedObjectsBatch(db, items, syncToken = null) {
  if (!db || !Array.isArray(items) || items.length === 0) return;
  for (let i = 0; i < items.length; i += SQL_CHUNK_SIZE) {
    const chunk = items.slice(i, i + SQL_CHUNK_SIZE);
    const stmts = chunk.map(obj => {
      const key = obj.key;
      const dirFlag = key.endsWith('/') && Number(obj.size || 0) === 0 ? 1 : 0;
      const uploadedIso = obj.uploaded instanceof Date
        ? obj.uploaded.toISOString()
        : (typeof obj.uploaded === 'string' && obj.uploaded ? obj.uploaded : (obj.uploaded_at || null));
      return db.prepare(
        `INSERT INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           size = excluded.size,
           etag = excluded.etag,
           content_type = COALESCE(excluded.content_type, objects.content_type),
           uploaded_at = excluded.uploaded_at,
           is_dir = excluded.is_dir,
           sync_token = excluded.sync_token`
      ).bind(
        key,
        Number(obj.size || 0),
        obj.etag || null,
        obj.contentType || obj.httpMetadata?.contentType || null,
        uploadedIso,
        dirFlag,
        syncToken || null
      );
    });
    await db.batch(stmts);
  }
}

export async function setIndexSyncStartedAt(db, startedAtSec) {
  if (!db) return;
  const t = nowSec();
  await db.prepare(
    `INSERT INTO app_meta (key, value, updated_at) VALUES ('index_sync_started_at', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(String(Math.floor(Number(startedAtSec) || t)), t).run();
}

export async function getIndexSyncStartedAt(db) {
  if (!db) return 0;
  const row = await db.prepare("SELECT value FROM app_meta WHERE key = 'index_sync_started_at'").first();
  const v = Number(row?.value || 0);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

export async function deleteOrphanIndexedObjects(db, syncToken, safeBeforeIso = null) {
  if (!db || !syncToken) return 0;
  if (safeBeforeIso) {
    const res = await db.prepare(
      'DELETE FROM objects WHERE (sync_token IS NULL OR sync_token != ?) AND (uploaded_at IS NULL OR uploaded_at < ?)'
    ).bind(syncToken, safeBeforeIso).run();
    return Number(res?.meta?.changes ?? 0);
  }
  const res = await db.prepare(
    'DELETE FROM objects WHERE sync_token IS NULL OR sync_token != ?'
  ).bind(syncToken).run();
  return Number(res?.meta?.changes ?? 0);
}

export async function deleteIndexedObjects(db, keys) {
  if (!db) return;
  const list = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean)));
  for (let i = 0; i < list.length; i += SQL_CHUNK_SIZE) {
    const chunk = list.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    await db.prepare(`DELETE FROM objects WHERE key IN (${placeholders})`).bind(...chunk).run();
  }
}

export async function moveIndexedObjects(db, mappings) {
  if (!db || !Array.isArray(mappings) || mappings.length === 0) return;
  const stmts = [];
  for (const entry of mappings) {
    const { from, to, size, etag, contentType, uploadedAt, keepSource = false } = entry || {};
    if (!from || !to || from === to) continue;
    const isDir = to.endsWith('/') ? 1 : 0;
    if (etag !== undefined || size !== undefined || uploadedAt !== undefined) {
      const uploadedIso = uploadedAt instanceof Date
        ? uploadedAt.toISOString()
        : (typeof uploadedAt === 'string' && uploadedAt ? uploadedAt : new Date().toISOString());
      stmts.push(
        db.prepare(
          `INSERT OR REPLACE INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        ).bind(to, Number(size || 0), etag || null, contentType || null, uploadedIso, isDir)
      );
    } else {
      stmts.push(
        db.prepare(
          `INSERT OR REPLACE INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token)
           SELECT ?, size, etag, content_type, ?, ?, NULL FROM objects WHERE key = ?`
        ).bind(to, new Date().toISOString(), isDir, from)
      );
    }
    if (!keepSource) {
      stmts.push(db.prepare('DELETE FROM objects WHERE key = ?').bind(from));
    }
  }
  for (let i = 0; i < stmts.length; i += SQL_CHUNK_SIZE) {
    await db.batch(stmts.slice(i, i + SQL_CHUNK_SIZE));
  }
}

export async function queryAllIndexedObjects(db, limit = 5000) {
  const [rowsRes, statsRow] = await Promise.all([
    db.prepare(
      'SELECT key, size, etag, uploaded_at FROM objects ORDER BY key ASC LIMIT ?'
    ).bind(limit + 1).all(),
    db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total_size FROM objects').first(),
  ]);
  const rows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];
  const truncated = rows.length > limit;
  const sliced = truncated ? rows.slice(0, limit) : rows;
  return {
    objects: sliced.map(r => ({
      key: r.key,
      size: Number(r.size || 0),
      uploaded: r.uploaded_at || null,
      etag: r.etag || null,
    })),
    totalSize: Number(statsRow?.total_size || 0),
    totalCount: Number(statsRow?.cnt || 0),
    truncated,
  };
}

export async function queryIndexedDir(db, prefix = '', limit = 1000) {
  const upperBound = prefix ? nextPrefixUpperBound(prefix) : '';
  const rowsRes = prefix
    ? await db.prepare(
        'SELECT key, size, etag, uploaded_at FROM objects WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT 5001'
      ).bind(prefix, upperBound).all()
    : await db.prepare('SELECT key, size, etag, uploaded_at FROM objects ORDER BY key ASC LIMIT 5001').all();
  const rawRows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];
  const queryTruncated = rawRows.length > 5000;
  const rows = queryTruncated ? rawRows.slice(0, 5000) : rawRows;
  const folderSet = new Set();
  const files = [];
  for (const r of rows) {
    const key = r.key;
    if (!key || key === prefix || (prefix && !key.startsWith(prefix))) continue;
    const rel = key.slice(prefix.length);
    const slashIdx = rel.indexOf('/');
    if (slashIdx >= 0) {
      folderSet.add(prefix + rel.slice(0, slashIdx + 1));
      continue;
    }
    if (key.endsWith('/') && Number(r.size || 0) === 0) continue;
    files.push({
      key,
      size: Number(r.size || 0),
      uploaded: r.uploaded_at || null,
      etag: r.etag || null,
    });
  }
  const folders = Array.from(folderSet).sort();
  return {
    folders,
    files: files.slice(0, limit),
    truncated: queryTruncated || files.length > limit,
    queryTruncated,
    cursor: null,
    prefix,
  };
}

const SEARCH_TYPE_EXTS = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'svgz', 'bmp', 'ico', 'tiff', 'avif', 'heic', 'heif'],
  video: ['mp4', 'webm', 'mov', 'avi', 'mkv', 'flv'],
  doc: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'log', 'csv', 'yaml', 'yml', 'ini', 'conf'],
  archive: ['zip', 'tar', 'gz', '7z', 'rar', 'bz2'],
};

export function normalizeSearchTypeFilter(rawType) {
  const t = String(rawType || 'all').trim().toLowerCase();
  if (t === 'starred' || Object.prototype.hasOwnProperty.call(SEARCH_TYPE_EXTS, t)) return t;
  return 'all';
}

export async function searchIndexedObjects(db, query, options = {}) {
  const opts = typeof options === 'number' ? { limit: options } : (options || {});
  const terms = String(query || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (terms.length === 0) return { files: [], truncated: false };
  const safeLimit = Math.max(1, Math.min(500, Number(opts.limit) || 200));
  const starredOnly = Boolean(opts.starredOnly);
  const typeFilter = normalizeSearchTypeFilter(opts.type);
  const typeExts = typeFilter !== 'all' && typeFilter !== 'starred' ? SEARCH_TYPE_EXTS[typeFilter] : null;

  const whereParts = ['o.is_dir = 0'];
  const params = [];

  for (const term of terms) {
    const pattern = `%${escapeSqlLike(term)}%`;
    whereParts.push("(o.key LIKE ? ESCAPE '\\' OR COALESCE(m.note, '') LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (starredOnly || typeFilter === 'starred') {
    whereParts.push('COALESCE(m.starred, 0) = 1');
  }
  if (typeExts && typeExts.length > 0) {
    const extClauses = typeExts.map(() => "LOWER(o.key) LIKE ? ESCAPE '\\'").join(' OR ');
    whereParts.push(`(${extClauses})`);
    for (const ext of typeExts) {
      params.push(`%.${escapeSqlLike(ext)}`);
    }
  }

  const res = await db.prepare(
    `SELECT o.key, o.size, o.etag, o.uploaded_at, o.is_dir,
            COALESCE(m.starred, 0) AS starred,
            COALESCE(m.note, '') AS note
     FROM objects o
     LEFT JOIN file_meta m ON m.key = o.key
     WHERE ${whereParts.join(' AND ')}
     ORDER BY o.key ASC
     LIMIT ?`
  ).bind(...params, safeLimit + 1).all();

  const raw = Array.isArray(res?.results) ? res.results : [];
  const truncated = raw.length > safeLimit;
  const sliced = truncated ? raw.slice(0, safeLimit) : raw;
  const lowerTerms = terms.map(t => t.toLowerCase());
  return {
    files: sliced.map(r => {
      const note = String(r.note || '');
      const lowerNote = note.toLowerCase();
      const matchedNote = Boolean(note && lowerTerms.some(t => lowerNote.includes(t)));
      return {
        key: r.key,
        size: Number(r.size || 0),
        uploaded: r.uploaded_at || null,
        etag: r.etag || null,
        starred: Number(r.starred || 0) === 1,
        note,
        matchedNote,
      };
    }),
    truncated,
  };
}
