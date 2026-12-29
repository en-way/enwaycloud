/**
 * functions/api/_d1.js
 * Cloudflare D1 (enwaycloud-db) 统一数据访问层：
 *   - 会话版本与单会话撤销校验（支持真正登出 & 下线全部设备）
 *   - 全网强一致限流（登录防爆破 + 分享提取码防爆破）
 *   - 分享链接删除/覆盖/移动自动联动撤销
 *   - R2 对象元数据索引（突破 1,000 对象上限，支持 0 Class A 搜索与列表）
 *   - 文件收藏（星标）与备注
 *   - 操作审计日志（自动裁剪 30 天 / 500 条）
 */

import { logStructured } from './_utils.js';

const encoder = new TextEncoder();
const SQL_CHUNK_SIZE = 50; // 严格低于 D1 单条 SQL 100 绑定参数上限
const AUDIT_MAX_ROWS = 500;
const AUDIT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export const SHARE_PASSCODE_RE = /^[A-Za-z0-9]{4,6}$/;
export const MAX_FILE_NOTE_LENGTH = 500;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function escapeSqlLike(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

function hexFromBytes(bytes) {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function hashIpOrRateKey(scope, ip, env) {
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`d1-rl-v1:${secret}:${scope}:${ip || 'unknown'}`)
  );
  return hexFromBytes(new Uint8Array(digest).slice(0, 16));
}

export async function hashClientIp(request, env) {
  const cfIp = (request?.headers?.get('CF-Connecting-IP') || '').trim();
  const xff = (request?.headers?.get('X-Forwarded-For') || '').split(',')[0].trim();
  const ip = cfIp || xff || 'unknown';
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`d1-ip-v1:${secret}:${ip}`)
  );
  return hexFromBytes(new Uint8Array(digest).slice(0, 6));
}

// ─── 1. 会话版本与单会话撤销 ────────────────────────────────────────────────────

export async function getCurrentSessionVersion(db) {
  if (!db) return 1;
  const row = await db.prepare("SELECT value FROM app_meta WHERE key = 'session_version'").first();
  const ver = parseInt(row?.value || '1', 10);
  return Number.isInteger(ver) && ver >= 1 ? ver : 1;
}

/**
 * 单条 SQL 同时校验全局 session_version 与单会话 jti 是否已被撤销
 * @returns {Promise<{ sessionVersion: number, revoked: boolean }>}
 */
export async function getSessionCheck(db, jti) {
  if (!db) return { sessionVersion: 1, revoked: false };
  const t = nowSec();
  const row = await db.prepare(
    `SELECT
       (SELECT value FROM app_meta WHERE key = 'session_version') AS ver,
       EXISTS(SELECT 1 FROM revoked_sessions WHERE jti = ? AND expires_at > ?) AS is_revoked`
  ).bind(jti, t).first();
  const ver = parseInt(row?.ver || '1', 10);
  return {
    sessionVersion: Number.isInteger(ver) && ver >= 1 ? ver : 1,
    revoked: Number(row?.is_revoked ?? 0) === 1,
  };
}

export async function revokeSessionJti(db, jti, expiresAt) {
  if (!db || !jti) return;
  const t = nowSec();
  const exp = Number.isFinite(Number(expiresAt)) ? Math.floor(Number(expiresAt)) : (t + 7 * 86400);
  await db.prepare(
    'INSERT OR REPLACE INTO revoked_sessions (jti, expires_at, revoked_at) VALUES (?, ?, ?)'
  ).bind(jti, exp, t).run();
  await db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').bind(t).run();
}

export async function bumpSessionVersion(db) {
  if (!db) return 1;
  const t = nowSec();
  const next = (await getCurrentSessionVersion(db)) + 1;
  await db.prepare(
    `INSERT INTO app_meta (key, value, updated_at) VALUES ('session_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(String(next), t).run();
  await db.prepare('DELETE FROM revoked_sessions').run();
  return next;
}

// ─── 2. 全网强一致限流（登录 & 提取码共用） ──────────────────────────────────────

export async function readRateLimit(db, rateKey) {
  if (!db || !rateKey) return { count: 0, resetAt: 0 };
  const row = await db.prepare(
    'SELECT count, reset_at FROM auth_attempts WHERE rate_key = ?'
  ).bind(rateKey).first();
  if (!row) return { count: 0, resetAt: 0 };
  const resetAtMs = Number(row.reset_at || 0);
  if (resetAtMs <= Date.now()) {
    return { count: 0, resetAt: 0 };
  }
  return { count: Number(row.count || 0), resetAt: resetAtMs };
}

export async function incrementRateLimit(db, rateKey, windowSeconds) {
  if (!db || !rateKey) return { count: 1, resetAt: Date.now() + windowSeconds * 1000 };
  const nowMs = Date.now();
  const freshResetAt = nowMs + windowSeconds * 1000;
  await db.prepare(
    `INSERT INTO auth_attempts (rate_key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(rate_key) DO UPDATE SET
       count = CASE WHEN auth_attempts.reset_at <= ? THEN 1 ELSE auth_attempts.count + 1 END,
       reset_at = CASE WHEN auth_attempts.reset_at <= ? THEN ? ELSE auth_attempts.reset_at END`
  ).bind(rateKey, freshResetAt, nowMs, nowMs, freshResetAt).run();
  const row = await db.prepare(
    'SELECT count, reset_at FROM auth_attempts WHERE rate_key = ?'
  ).bind(rateKey).first();
  return {
    count: Number(row?.count || 1),
    resetAt: Number(row?.reset_at || freshResetAt),
  };
}

export async function clearRateLimit(db, rateKey) {
  if (!db || !rateKey) return;
  await db.prepare('DELETE FROM auth_attempts WHERE rate_key = ?').bind(rateKey).run();
  // 顺带惰性清理过期窗口，保持表精简
  await db.prepare('DELETE FROM auth_attempts WHERE reset_at <= ?').bind(Date.now()).run();
}

// ─── 3. 分享链接联动撤销 ────────────────────────────────────────────────────────

export async function revokeSharesByKeys(db, keys, reason = 'deleted') {
  if (!db) return 0;
  const list = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(k => typeof k === 'string' && k && !k.endsWith('/'))));
  if (list.length === 0) return 0;
  const t = nowSec();
  let total = 0;
  for (let i = 0; i < list.length; i += SQL_CHUNK_SIZE) {
    const chunk = list.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const res = await db.prepare(
      `UPDATE share_links SET revoked_at = ?, revoke_reason = ?
       WHERE revoked_at IS NULL AND object_key IN (${placeholders})`
    ).bind(t, reason, ...chunk).run();
    total += Number(res?.meta?.changes ?? 0);
  }
  return total;
}

// ─── 4. R2 对象元数据索引 ──────────────────────────────────────────────────────

export async function getObjectIndexMeta(db) {
  if (!db) return { complete: false, syncedAt: 0, objectCount: 0, totalSize: 0 };
  const [metaRows, stats] = await Promise.all([
    db.prepare("SELECT key, value FROM app_meta WHERE key IN ('index_complete', 'index_synced_at')").all(),
    db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total_size FROM objects').first(),
  ]);
  const map = new Map((metaRows?.results || []).map(r => [r.key, r.value]));
  return {
    complete: map.get('index_complete') === '1',
    syncedAt: Number(map.get('index_synced_at') || 0),
    objectCount: Number(stats?.cnt || 0),
    totalSize: Number(stats?.total_size || 0),
  };
}

export async function markObjectIndexState(db, { complete, syncedAt }) {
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
  if (stmts.length > 0) {
    await db.batch(stmts);
  }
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

export async function deleteOrphanIndexedObjects(db, syncToken) {
  if (!db || !syncToken) return 0;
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
  for (const { from, to } of mappings) {
    if (!from || !to || from === to) continue;
    stmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token)
         SELECT ?, size, etag, content_type, uploaded_at, ?, sync_token FROM objects WHERE key = ?`
      ).bind(to, to.endsWith('/') ? 1 : 0, from)
    );
    stmts.push(db.prepare('DELETE FROM objects WHERE key = ?').bind(from));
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
  const rowsRes = prefix
    ? await db.prepare(
        "SELECT key, size, etag, uploaded_at FROM objects WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC LIMIT 5000"
      ).bind(`${escapeSqlLike(prefix)}%`).all()
    : await db.prepare('SELECT key, size, etag, uploaded_at FROM objects ORDER BY key ASC LIMIT 5000').all();
  const rows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];
  const folderSet = new Set();
  const files = [];
  for (const r of rows) {
    const key = r.key;
    if (!key || key === prefix) continue;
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
    truncated: files.length > limit,
    cursor: null,
    prefix,
  };
}

export async function searchIndexedObjects(db, query, limit = 200) {
  const terms = String(query || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (terms.length === 0) return [];
  const whereClauses = terms.map(() => "key LIKE ? ESCAPE '\\'").join(' AND ');
  const params = terms.map(t => `%${escapeSqlLike(t)}%`);
  const res = await db.prepare(
    `SELECT key, size, etag, uploaded_at, is_dir FROM objects WHERE is_dir = 0 AND ${whereClauses} ORDER BY key ASC LIMIT ?`
  ).bind(...params, limit).all();
  return (res?.results || []).map(r => ({
    key: r.key,
    size: Number(r.size || 0),
    uploaded: r.uploaded_at || null,
    etag: r.etag || null,
  }));
}

// ─── 5. 文件收藏（星标）与备注 ────────────────────────────────────────────────────

export async function listFileMeta(db) {
  if (!db) return [];
  const res = await db.prepare(
    'SELECT key, starred, note, updated_at FROM file_meta WHERE starred = 1 OR note != \'\' ORDER BY updated_at DESC LIMIT 1000'
  ).all();
  return (res?.results || []).map(r => ({
    key: r.key,
    starred: Number(r.starred || 0) === 1,
    note: r.note || '',
    updatedAt: r.updated_at ? new Date(Number(r.updated_at) * 1000).toISOString() : null,
  }));
}

export async function setFileStar(db, key, starred) {
  if (!db || !key) return { starred: false, note: '' };
  const t = nowSec();
  const flag = starred ? 1 : 0;
  const existing = await db.prepare('SELECT starred, note FROM file_meta WHERE key = ?').bind(key).first();
  const note = existing?.note || '';
  if (!flag && !note) {
    await db.prepare('DELETE FROM file_meta WHERE key = ?').bind(key).run();
    return { starred: false, note: '' };
  }
  await db.prepare(
    `INSERT INTO file_meta (key, starred, note, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET starred = excluded.starred, updated_at = excluded.updated_at`
  ).bind(key, flag, note, t).run();
  return { starred: Boolean(flag), note };
}

export async function setFileNote(db, key, noteRaw) {
  if (!db || !key) return { starred: false, note: '' };
  const t = nowSec();
  const note = String(noteRaw || '').trim().slice(0, MAX_FILE_NOTE_LENGTH);
  const existing = await db.prepare('SELECT starred, note FROM file_meta WHERE key = ?').bind(key).first();
  const starred = Number(existing?.starred || 0) === 1 ? 1 : 0;
  if (!starred && !note) {
    await db.prepare('DELETE FROM file_meta WHERE key = ?').bind(key).run();
    return { starred: false, note: '' };
  }
  await db.prepare(
    `INSERT INTO file_meta (key, starred, note, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at`
  ).bind(key, starred, note, t).run();
  return { starred: Boolean(starred), note };
}

export async function moveFileMeta(db, mappings) {
  if (!db || !Array.isArray(mappings) || mappings.length === 0) return;
  const stmts = [];
  for (const { from, to } of mappings) {
    if (!from || !to || from === to) continue;
    stmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO file_meta (key, starred, note, updated_at)
         SELECT ?, starred, note, updated_at FROM file_meta WHERE key = ?`
      ).bind(to, from)
    );
    stmts.push(db.prepare('DELETE FROM file_meta WHERE key = ?').bind(from));
  }
  for (let i = 0; i < stmts.length; i += SQL_CHUNK_SIZE) {
    await db.batch(stmts.slice(i, i + SQL_CHUNK_SIZE));
  }
}

export async function deleteFileMeta(db, keys) {
  if (!db) return;
  const list = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean)));
  for (let i = 0; i < list.length; i += SQL_CHUNK_SIZE) {
    const chunk = list.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    await db.prepare(`DELETE FROM file_meta WHERE key IN (${placeholders})`).bind(...chunk).run();
  }
}

// ─── 6. 操作审计日志（保留 30 天 / 500 条） ────────────────────────────────────

export function recordAuditLog(context, env, request, { action, targetKey = '', detail = '' }) {
  if (!env?.DB || !action) return Promise.resolve();
  const task = Promise.resolve()
    .then(async () => {
      const t = nowSec();
      const ipHash = request ? await hashClientIp(request, env) : '';
      const safeDetail = String(detail || '').slice(0, 200);
      const safeKey = String(targetKey || '').slice(0, 300);
      await env.DB.prepare(
        'INSERT INTO audit_logs (action, target_key, detail, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)'
      ).bind(action, safeKey, safeDetail, ipHash, t).run();
      // 自动裁剪：超过 30 天或超过最新 500 条
      await env.DB.prepare(
        `DELETE FROM audit_logs WHERE created_at < ?
         OR id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT ?)`
      ).bind(t - AUDIT_MAX_AGE_SECONDS, AUDIT_MAX_ROWS).run();
    })
    .catch((err) => {
      logStructured('warn', 'audit.write_failed', {
        action,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(task);
  }
  return task;
}

export async function listAuditLogs(db, limit = 100) {
  if (!db) return [];
  const safeLimit = Math.max(1, Math.min(AUDIT_MAX_ROWS, Number(limit) || 100));
  const res = await db.prepare(
    'SELECT id, action, target_key, detail, ip_hash, created_at FROM audit_logs ORDER BY id DESC LIMIT ?'
  ).bind(safeLimit).all();
  return (res?.results || []).map(r => ({
    id: Number(r.id),
    action: r.action,
    targetKey: r.target_key || '',
    detail: r.detail || '',
    ipHash: r.ip_hash || '',
    createdAt: r.created_at ? new Date(Number(r.created_at) * 1000).toISOString() : null,
  }));
}

export async function clearAuditLogs(db) {
  if (!db) return 0;
  const res = await db.prepare('DELETE FROM audit_logs').run();
  return Number(res?.meta?.changes ?? 0);
}
