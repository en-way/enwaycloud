/**
 * functions/api/_d1/meta.js
 * 文件星标与备注、分享链接联动撤销、操作审计日志
 */

import { logStructured } from '../_utils.js';
import {
  nowSec,
  SQL_CHUNK_SIZE,
  MAX_FILE_NOTE_LENGTH,
  hashClientIp,
  nextPrefixUpperBound,
} from './common.js';

const AUDIT_MAX_ROWS = 500;
const AUDIT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

// ─── 分享链接联动撤销 ──────────────────────────────────────────────────────────

export async function revokeSharesByKeys(db, keys, reason = 'deleted') {
  if (!db) return 0;
  const list = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(k => typeof k === 'string' && k)));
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

export async function revokeSharesByPrefixes(db, prefixes, reason = 'deleted') {
  if (!db) return 0;
  const dirs = Array.from(new Set((Array.isArray(prefixes) ? prefixes : [prefixes]).filter(p => typeof p === 'string' && p.endsWith('/'))));
  if (dirs.length === 0) return 0;
  const t = nowSec();
  let total = 0;
  for (const dir of dirs) {
    const upper = nextPrefixUpperBound(dir);
    const res = await db.prepare(
      `UPDATE share_links SET revoked_at = ?, revoke_reason = ?
       WHERE revoked_at IS NULL AND (object_key = ? OR (object_key >= ? AND object_key < ?))`
    ).bind(t, reason, dir, dir, upper).run();
    total += Number(res?.meta?.changes ?? 0);
  }
  return total;
}

// ─── 文件收藏（星标）与备注 ────────────────────────────────────────────────────

export async function listFileMeta(db) {
  if (!db) return [];
  const res = await db.prepare(
    "SELECT key, starred, note, updated_at FROM file_meta WHERE starred = 1 OR note != '' ORDER BY updated_at DESC LIMIT 1000"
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

// ─── 操作审计日志（保留 30 天 / 500 条） ──────────────────────────────────────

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
