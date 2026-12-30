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

import { logStructured, normalizeIpForRateLimit } from './_utils.js';

const encoder = new TextEncoder();
const SQL_CHUNK_SIZE = 50; // 严格低于 D1 单条 SQL 100 绑定参数上限
const AUDIT_MAX_ROWS = 500;
const AUDIT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const REVOKED_SESSION_GRACE_SECONDS = 24 * 60 * 60;

export const SHARE_PASSCODE_RE = /^[A-Za-z0-9]{4,6}$/;
export const MAX_FILE_NOTE_LENGTH = 500;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

/**
 * 统一执行非索引类 D1 副作用，失败时输出结构化 warn 日志而非静默吞错
 */
export async function runD1SideEffect(requestId, label, fn) {
  try {
    return await fn();
  } catch (err) {
    logStructured('warn', 'd1.side_effect_failed', {
      requestId: requestId || '',
      label,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 统一执行 D1 objects 索引写入；若失败则记录 warn 日志并重置 index_complete='0'，
 * 确保后续列表查询与 POST /api/share 自动回源 R2，绝不长期读取陈旧索引
 */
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
  const ip = normalizeIpForRateLimit(cfIp || xff || 'unknown');
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`d1-ip-v1:${secret}:${ip}`)
  );
  return hexFromBytes(new Uint8Array(digest).slice(0, 6));
}

// ─── 1. 会话版本与单会话撤销 ────────────────────────────────────────────────────

export const SESSION_JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const SESSION_TOUCH_INTERVAL_SECONDS = 300; // 5 分钟节流更新活跃时间

export function parseUserAgentInfo(rawUa) {
  const ua = String(rawUa || '').trim();
  if (!ua) return { deviceLabel: '未知设备', browser: '未知浏览器' };

  let deviceLabel = '未知设备';
  if (/iPhone/i.test(ua)) deviceLabel = 'iPhone';
  else if (/iPad/i.test(ua)) deviceLabel = 'iPad';
  else if (/Android/i.test(ua)) deviceLabel = /Mobile/i.test(ua) ? 'Android 手机' : 'Android 平板';
  else if (/CrOS/i.test(ua)) deviceLabel = 'ChromeOS';
  else if (/Windows NT/i.test(ua)) deviceLabel = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) deviceLabel = 'macOS';
  else if (/Linux/i.test(ua)) deviceLabel = 'Linux';

  let browser = '未知浏览器';
  if (/MicroMessenger/i.test(ua)) browser = '微信';
  else if (/QQ\//i.test(ua) || /MQQBrowser/i.test(ua)) browser = 'QQ 浏览器';
  else if (/Edg[A-Za-z]*\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera\//i.test(ua)) browser = 'Opera';
  else if (/Vivaldi\//i.test(ua)) browser = 'Vivaldi';
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  else if (/curl\/|Wget\/|python-requests|node-fetch|undici/i.test(ua)) browser = 'API 客户端';

  return { deviceLabel, browser };
}

export function maskClientIp(request) {
  const cfIp = (request?.headers?.get('CF-Connecting-IP') || '').trim();
  const xff = (request?.headers?.get('X-Forwarded-For') || '').split(',')[0].trim();
  const raw = (cfIp || xff || '').trim();
  if (!raw) return '';
  const norm = normalizeIpForRateLimit(raw);
  if (!norm || norm === 'unknown') return '';
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(norm);
  if (v4) return `${v4[1]}.${v4[2]}.*.*`;
  if (norm.includes(':')) return norm.endsWith('/64') ? norm : 'IPv6';
  return '';
}

export function getClientLocation(request) {
  const cf = request?.cf;
  if (!cf || typeof cf !== 'object') return '';
  const sanitize = v => String(v || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32);
  const country = sanitize(cf.country);
  const city = sanitize(cf.city);
  if (country && city) return `${country} · ${city}`.slice(0, 64);
  return country || city;
}

export async function getCurrentSessionVersion(db) {
  if (!db) return 1;
  const row = await db.prepare("SELECT value FROM app_meta WHERE key = 'session_version'").first();
  const ver = parseInt(row?.value || '1', 10);
  return Number.isInteger(ver) && ver >= 1 ? ver : 1;
}

/**
 * 单条 SQL 同时校验全局 session_version、单会话撤销状态及 active_sessions 活跃时间
 * @returns {Promise<{ sessionVersion: number, revoked: boolean, lastSeenAt: number|null, hasSessionRow: boolean }>}
 */
export async function getSessionCheck(db, jti) {
  if (!db) return { sessionVersion: 1, revoked: false, lastSeenAt: null, hasSessionRow: true };
  const t = nowSec();
  const row = await db.prepare(
    `SELECT
       (SELECT value FROM app_meta WHERE key = 'session_version') AS ver,
       EXISTS(SELECT 1 FROM revoked_sessions WHERE jti = ? AND expires_at > ?) AS is_revoked,
       (SELECT last_seen_at FROM active_sessions WHERE jti = ?) AS last_seen_at,
       (SELECT revoked_at FROM active_sessions WHERE jti = ?) AS session_revoked_at`
  ).bind(jti, t, jti, jti).first();
  const ver = parseInt(row?.ver || '1', 10);
  const hasLastSeen = row?.last_seen_at !== null && row?.last_seen_at !== undefined;
  const hasSessionRow = hasLastSeen || (row?.session_revoked_at !== null && row?.session_revoked_at !== undefined);
  return {
    sessionVersion: Number.isInteger(ver) && ver >= 1 ? ver : 1,
    revoked: Number(row?.is_revoked ?? 0) === 1 || (row?.session_revoked_at !== null && row?.session_revoked_at !== undefined),
    lastSeenAt: hasLastSeen ? Number(row.last_seen_at) : null,
    hasSessionRow,
  };
}

export async function upsertActiveSession(db, { jti, sessionVersion = 1, expiresAt, request, ignoreConflict = false, createdAt = null }) {
  if (!db || !jti) return;
  const t = nowSec();
  const created = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Math.floor(Number(createdAt)) : t;
  const exp = Number.isFinite(Number(expiresAt)) ? Math.floor(Number(expiresAt)) : (t + 7 * 86400);
  const { deviceLabel, browser } = parseUserAgentInfo(request?.headers?.get('User-Agent') || '');
  const ipMasked = maskClientIp(request);
  const location = getClientLocation(request);
  const ver = Number.isInteger(sessionVersion) && sessionVersion >= 1 ? sessionVersion : 1;
  if (ignoreConflict) {
    await db.prepare(
      `INSERT OR IGNORE INTO active_sessions
         (jti, session_version, device_label, browser, ip_masked, location, created_at, last_seen_at, expires_at, revoked_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
       WHERE NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE jti = ? AND expires_at > ?)`
    ).bind(jti, ver, deviceLabel, browser, ipMasked, location, created, t, exp, jti, t).run();
    return;
  }
  await db.prepare(
    `INSERT OR REPLACE INTO active_sessions
       (jti, session_version, device_label, browser, ip_masked, location, created_at, last_seen_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
  ).bind(jti, ver, deviceLabel, browser, ipMasked, location, created, t, exp).run();
}

export async function touchActiveSession(db, jti, request) {
  if (!db || !jti) return;
  const t = nowSec();
  const ipMasked = maskClientIp(request);
  const location = getClientLocation(request);
  await db.prepare(
    `UPDATE active_sessions
     SET last_seen_at = ?, ip_masked = ?, location = ?
     WHERE jti = ? AND revoked_at IS NULL`
  ).bind(t, ipMasked, location, jti).run();
}

export async function listActiveSessions(db, currentJti = '', sessionVersion = 1, limit = 50) {
  if (!db) return [];
  const t = nowSec();
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  await db.prepare(
    'DELETE FROM active_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at < ?)'
  ).bind(t, t - REVOKED_SESSION_GRACE_SECONDS).run();
  const res = await db.prepare(
    `SELECT jti, session_version, device_label, browser, ip_masked, location, created_at, last_seen_at, expires_at
     FROM active_sessions
     WHERE revoked_at IS NULL AND expires_at > ? AND session_version = ?
     ORDER BY CASE WHEN jti = ? THEN 0 ELSE 1 END, last_seen_at DESC
     LIMIT ?`
  ).bind(t, sessionVersion, currentJti || '', safeLimit).all();
  return (res?.results || []).map(r => ({
    jti: r.jti,
    deviceLabel: r.device_label || '未知设备',
    browser: r.browser || '未知浏览器',
    ipMasked: r.ip_masked || '',
    location: r.location || '',
    createdAt: r.created_at ? new Date(Number(r.created_at) * 1000).toISOString() : null,
    lastSeenAt: r.last_seen_at ? new Date(Number(r.last_seen_at) * 1000).toISOString() : null,
    expiresAt: r.expires_at ? new Date(Number(r.expires_at) * 1000).toISOString() : null,
    isCurrent: Boolean(currentJti && r.jti === currentJti),
  }));
}

export async function revokeSessionJti(db, jti, expiresAt) {
  if (!db || !jti) return;
  const t = nowSec();
  const exp = Number.isFinite(Number(expiresAt)) ? Math.floor(Number(expiresAt)) : (t + 7 * 86400);
  await db.batch([
    db.prepare(
      'INSERT OR REPLACE INTO revoked_sessions (jti, expires_at, revoked_at) VALUES (?, ?, ?)'
    ).bind(jti, exp, t),
    db.prepare(
      'UPDATE active_sessions SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL'
    ).bind(t, jti),
    db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').bind(t),
  ]);
}

export async function revokeSingleActiveSession(db, targetJti) {
  if (!db || !targetJti) return { ok: false, found: false };
  const t = nowSec();
  const row = await db.prepare(
    'SELECT jti, expires_at, revoked_at FROM active_sessions WHERE jti = ?'
  ).bind(targetJti).first();
  if (!row) return { ok: false, found: false };
  const exp = Number.isFinite(Number(row.expires_at)) ? Math.floor(Number(row.expires_at)) : (t + 7 * 86400);
  await revokeSessionJti(db, targetJti, exp);
  return { ok: true, found: true, alreadyRevoked: row.revoked_at !== null && row.revoked_at !== undefined };
}

/**
 * 原子递增 session_version（彻底作废所有其他已登/未登设备），保留当前设备创建时间供调用方换发新 Cookie
 */
export async function bumpSessionVersionAtomic(db, currentJti = '') {
  if (!db) return { sessionVersion: 1, revokedCount: 0, currentCreatedAt: null };
  const t = nowSec();
  let currentCreatedAt = null;
  if (currentJti) {
    const existing = await db.prepare(
      'SELECT created_at FROM active_sessions WHERE jti = ?'
    ).bind(currentJti).first();
    if (existing?.created_at) currentCreatedAt = Number(existing.created_at);
  }
  const countRow = currentJti
    ? await db.prepare(
        'SELECT COUNT(*) AS cnt FROM active_sessions WHERE jti != ? AND revoked_at IS NULL AND expires_at > ?'
      ).bind(currentJti, t).first()
    : null;
  const revokedCount = Number(countRow?.cnt ?? 0);

  const batchRes = await db.batch([
    db.prepare('DELETE FROM revoked_sessions'),
    db.prepare('DELETE FROM active_sessions'),
    db.prepare(
      `INSERT INTO app_meta (key, value, updated_at) VALUES ('session_version', '2', ?)
       ON CONFLICT(key) DO UPDATE SET
         value = CAST(CAST(app_meta.value AS INTEGER) + 1 AS TEXT),
         updated_at = excluded.updated_at
       RETURNING value`
    ).bind(t),
  ]);
  const verResult = batchRes?.[2];
  const rawVal = verResult?.results?.[0]?.value ?? verResult?.value ?? '2';
  const nextVer = parseInt(rawVal, 10);
  const safeNext = Number.isInteger(nextVer) && nextVer >= 2 ? nextVer : 2;
  return { sessionVersion: safeNext, revokedCount, currentCreatedAt };
}

export async function bumpSessionVersion(db) {
  const { sessionVersion } = await bumpSessionVersionAtomic(db);
  return sessionVersion;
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
  const row = await db.prepare(
    `INSERT INTO auth_attempts (rate_key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(rate_key) DO UPDATE SET
       count = CASE WHEN auth_attempts.reset_at <= ? THEN 1 ELSE auth_attempts.count + 1 END,
       reset_at = CASE WHEN auth_attempts.reset_at <= ? THEN ? ELSE auth_attempts.reset_at END
     RETURNING count, reset_at`
  ).bind(rateKey, freshResetAt, nowMs, nowMs, freshResetAt).first();
  return {
    count: Number(row?.count || 1),
    resetAt: Number(row?.reset_at || freshResetAt),
  };
}

export async function clearRateLimit(db, rateKey) {
  if (!db || !rateKey) return;
  await db.batch([
    db.prepare('DELETE FROM auth_attempts WHERE rate_key = ?').bind(rateKey),
    db.prepare('DELETE FROM auth_attempts WHERE reset_at <= ?').bind(Date.now()),
  ]);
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

/**
 * 单条 SQL 同时读取 index_complete 与指定文件的 size/etag，供 POST /api/share 跳过 R2 HEAD 往返
 */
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

function nextPrefixUpperBound(prefix) {
  if (!prefix) return '';
  if (prefix.endsWith('/')) {
    return `${prefix.slice(0, -1)}0`; // ASCII '/' (0x2F) + 1 = '0' (0x30)，在 SQLite BINARY UTF-8 排序下严格精确
  }
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  if (lastCode < 0x7f) {
    return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
  }
  return `${prefix}\u{10FFFF}`;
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

export async function searchIndexedObjects(db, query, limit = 200) {
  const terms = String(query || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (terms.length === 0) return { files: [], truncated: false };
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  const whereClauses = terms.map(() => "key LIKE ? ESCAPE '\\'").join(' AND ');
  const params = terms.map(t => `%${escapeSqlLike(t)}%`);
  const res = await db.prepare(
    `SELECT key, size, etag, uploaded_at, is_dir FROM objects WHERE is_dir = 0 AND ${whereClauses} ORDER BY key ASC LIMIT ?`
  ).bind(...params, safeLimit + 1).all();
  const raw = Array.isArray(res?.results) ? res.results : [];
  const truncated = raw.length > safeLimit;
  const sliced = truncated ? raw.slice(0, safeLimit) : raw;
  return {
    files: sliced.map(r => ({
      key: r.key,
      size: Number(r.size || 0),
      uploaded: r.uploaded_at || null,
      etag: r.etag || null,
    })),
    truncated,
  };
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
    // 先清理目标路径可能存在的旧星标/备注，防止无星标文件覆盖有星标文件时错误继承旧元数据
    stmts.push(db.prepare('DELETE FROM file_meta WHERE key = ?').bind(to));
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
