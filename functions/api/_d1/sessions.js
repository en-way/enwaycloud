/**
 * functions/api/_d1/sessions.js
 * 会话版本、单会话撤销、已登录设备追踪与全网强一致限流
 */

import { normalizeIpForRateLimit } from '../_utils.js';
import { nowSec } from './common.js';

const REVOKED_SESSION_GRACE_SECONDS = 24 * 60 * 60;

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
