import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  signSessionToken,
  verifySessionTokenDetails,
  verifySessionToken,
  parseCookie,
  SESSION_COOKIE_NAME,
} from '../functions/api/_utils.js';
import { onRequest as middlewareOnRequest } from '../functions/api/_middleware.js';
import { onRequestPost as authPost, onRequestDelete as authDelete } from '../functions/api/auth.js';
import { onRequest as shareApiOnRequest } from '../functions/api/share.js';
import { onRequest as sharePublicOnRequest } from '../functions/s/[token].js';
import { onRequest as fileOnRequest } from '../functions/api/file.js';
import { onRequestGet as filesGet } from '../functions/api/files.js';
import { onRequest as metaOnRequest } from '../functions/api/meta.js';
import {
  parseUserAgentInfo,
  maskClientIp,
  getClientLocation,
  upsertActiveSession,
  deleteOrphanIndexedObjects,
  runD1IndexWrite,
  queryIndexedDir,
} from '../functions/api/_d1.js';

const encoder = new TextEncoder();

function makeMemoryBucket(initial = {}) {
  const map = new Map(Object.entries(initial));
  let listCalls = 0;
  let headCalls = 0;
  return {
    map,
    get listCalls() { return listCalls; },
    get headCalls() { return headCalls; },
    resetListCalls() { listCalls = 0; },
    resetHeadCalls() { headCalls = 0; },
    async head(key) {
      headCalls++;
      const obj = map.get(key);
      if (!obj) return null;
      return {
        key,
        size: obj.bytes.byteLength,
        etag: obj.etag,
        httpEtag: `"${obj.etag}"`,
        uploaded: obj.uploaded || new Date('2026-12-29T00:00:00Z'),
        httpMetadata: obj.httpMetadata || {},
      };
    },
    async get(key) {
      const obj = map.get(key);
      if (!obj) return null;
      return {
        key,
        size: obj.bytes.byteLength,
        etag: obj.etag,
        httpEtag: `"${obj.etag}"`,
        uploaded: obj.uploaded || new Date('2026-12-29T00:00:00Z'),
        httpMetadata: obj.httpMetadata || {},
        body: new ReadableStream({
          start(c) {
            c.enqueue(obj.bytes);
            c.close();
          },
        }),
      };
    },
    async put(key, body, opts = {}) {
      let bytes;
      if (body instanceof ReadableStream) {
        const reader = body.getReader();
        const chunks = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        const len = chunks.reduce((a, b) => a + b.byteLength, 0);
        bytes = new Uint8Array(len);
        let off = 0;
        for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
      } else if (typeof body === 'string') {
        bytes = encoder.encode(body);
      } else if (body instanceof Uint8Array) {
        bytes = body;
      } else {
        bytes = new Uint8Array(0);
      }
      if (opts?.onlyIf?.etagDoesNotMatch === '*' && map.has(key)) return null;
      const etag = `etag-${Math.random().toString(36).slice(2, 10)}`;
      const uploaded = new Date();
      map.set(key, { bytes, etag, uploaded, httpMetadata: opts.httpMetadata || {} });
      return { key, size: bytes.byteLength, etag, uploaded };
    },
    async delete(keysOrKey) {
      const arr = Array.isArray(keysOrKey) ? keysOrKey : [keysOrKey];
      for (const k of arr) map.delete(k);
    },
    async list(opts = {}) {
      listCalls++;
      const prefix = opts.prefix || '';
      const delim = opts.delimiter || '';
      const all = Array.from(map.entries())
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const objects = [];
      const delimited = new Set();
      for (const [key, obj] of all) {
        if (delim) {
          const rel = key.slice(prefix.length);
          const idx = rel.indexOf(delim);
          if (idx >= 0) {
            delimited.add(prefix + rel.slice(0, idx + 1));
            continue;
          }
        }
        objects.push({
          key,
          size: obj.bytes.byteLength,
          etag: obj.etag,
          uploaded: obj.uploaded || new Date('2026-12-29T00:00:00Z'),
          httpMetadata: obj.httpMetadata || {},
        });
      }
      return {
        objects: objects.slice(0, opts.limit || 1000),
        delimitedPrefixes: Array.from(delimited).sort(),
        truncated: false,
      };
    },
  };
}

function makeFullMemoryD1() {
  const shareLinks = new Map();
  const authAttempts = new Map();
  const appMeta = new Map([
    ['session_version', '1'],
    ['index_complete', '0'],
    ['index_synced_at', '0'],
  ]);
  const revokedSessions = new Map();
  const activeSessions = new Map();
  const objects = new Map();
  const fileMeta = new Map();
  const auditLogs = [];
  let auditSeq = 1;

  const db = {
    shareLinks,
    authAttempts,
    appMeta,
    revokedSessions,
    activeSessions,
    objects,
    fileMeta,
    auditLogs,
    async batch(stmts) {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
    prepare(sql) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      let bound = [];
      const stmt = {
        bind(...args) { bound = args; return stmt; },
        async all() {
          if (norm.startsWith('SELECT key, value FROM app_meta')) {
            return { results: Array.from(appMeta.entries()).map(([key, value]) => ({ key, value })) };
          }
          if (norm.startsWith('SELECT id, token, object_key')) {
            return {
              results: Array.from(shareLinks.values())
                .sort((a, b) => Number(b.created_at) - Number(a.created_at))
                .slice(0, Number(bound[0] || 200))
                .map(r => ({ ...r })),
            };
          }
          if (norm.startsWith('SELECT key, size, etag, uploaded_at, is_dir FROM objects WHERE is_dir = 0')) {
            const limit = Number(bound[bound.length - 1] || 200);
            const patterns = bound.slice(0, -1).map(p => String(p).replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1').toLowerCase());
            const rows = Array.from(objects.values())
              .filter(r => r.is_dir === 0 && patterns.every(p => r.key.toLowerCase().includes(p)))
              .sort((a, b) => a.key.localeCompare(b.key))
              .slice(0, limit);
            return { results: rows };
          }
          if (norm.startsWith('SELECT key, size, etag, uploaded_at FROM objects')) {
            let rows = Array.from(objects.values());
            if (norm.includes('WHERE key LIKE ?')) {
              const pfx = String(bound[0]).replace(/%$/, '').replace(/\\([%_\\])/g, '$1');
              rows = rows.filter(r => r.key.startsWith(pfx));
            }
            rows.sort((a, b) => a.key.localeCompare(b.key));
            const lim = bound.length && norm.includes('LIMIT ?') ? Number(bound[0]) : (norm.includes('LIMIT 5001') ? 5001 : 5000);
            return { results: rows.slice(0, lim) };
          }
          if (norm.startsWith('SELECT key, starred, note, updated_at FROM file_meta')) {
            return { results: Array.from(fileMeta.values()).filter(r => r.starred === 1 || r.note !== '') };
          }
          if (norm.startsWith('SELECT id, action, target_key, detail, ip_hash, created_at FROM audit_logs')) {
            return { results: auditLogs.slice().reverse().slice(0, Number(bound[0] || 100)) };
          }
          if (norm.startsWith('SELECT jti, session_version, device_label, browser, ip_masked, location, created_at, last_seen_at, expires_at FROM active_sessions')) {
            const [now, ver, currentJti, limit] = bound;
            const rows = Array.from(activeSessions.values())
              .filter(r => r.revoked_at === null && r.expires_at > now && r.session_version === ver)
              .sort((a, b) => {
                if (a.jti === currentJti) return -1;
                if (b.jti === currentJti) return 1;
                return b.last_seen_at - a.last_seen_at;
              })
              .slice(0, Number(limit || 50))
              .map(r => ({ ...r }));
            return { results: rows };
          }
          throw new Error(`Unsupported all SQL: ${norm}`);
        },
        async first() {
          if (norm.startsWith("SELECT value FROM app_meta WHERE key = 'session_version'")) {
            return { value: appMeta.get('session_version') || '1' };
          }
          if (norm.startsWith("SELECT value FROM app_meta WHERE key = 'index_sync_started_at'")) {
            return { value: appMeta.get('index_sync_started_at') || '0' };
          }
          if (norm.includes('EXISTS(SELECT 1 FROM revoked_sessions')) {
            const [jti, now] = bound;
            const rev = revokedSessions.get(jti);
            const sess = activeSessions.get(jti);
            return {
              ver: appMeta.get('session_version') || '1',
              is_revoked: rev && rev.expires_at > now ? 1 : 0,
              last_seen_at: sess ? sess.last_seen_at : null,
              session_revoked_at: sess ? sess.revoked_at : null,
            };
          }
          if (norm.startsWith('SELECT jti, expires_at, revoked_at FROM active_sessions WHERE jti = ?')) {
            const r = activeSessions.get(bound[0]);
            return r ? { jti: r.jti, expires_at: r.expires_at, revoked_at: r.revoked_at } : null;
          }
          if (norm.includes("SELECT value FROM app_meta WHERE key = 'index_complete'") && norm.includes('LEFT JOIN objects o ON o.key = ?')) {
            const o = objects.get(bound[0]);
            return {
              index_complete: appMeta.get('index_complete') || '0',
              size: o ? o.size : null,
              etag: o ? o.etag : null,
              is_dir: o ? o.is_dir : null,
            };
          }
          if (norm.startsWith('SELECT count, reset_at FROM auth_attempts WHERE rate_key = ?')) {
            const row = authAttempts.get(bound[0]);
            return row ? { ...row } : null;
          }
          if (norm.startsWith('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total_size FROM objects')) {
            let total_size = 0;
            for (const o of objects.values()) total_size += Number(o.size || 0);
            return { cnt: objects.size, total_size };
          }
          if (norm.startsWith('SELECT id, object_key, etag,') && norm.includes('FROM share_links WHERE id = ?')) {
            const r = shareLinks.get(bound[0]);
            return r ? { ...r } : null;
          }
          if (norm.includes('AS total_count') && norm.includes('FROM share_links')) {
            const now = Number(bound[0]);
            let revoked_count = 0, expired_count = 0, exhausted_count = 0, active_count = 0;
            for (const r of shareLinks.values()) {
              if (r.revoked_at !== null) revoked_count++;
              else if (r.expires_at <= now) expired_count++;
              else if (r.max_downloads !== null && r.download_count >= r.max_downloads) exhausted_count++;
              else active_count++;
            }
            return { total_count: shareLinks.size, revoked_count, expired_count, exhausted_count, active_count };
          }
          if (norm.startsWith('SELECT starred, note FROM file_meta WHERE key = ?')) {
            const r = fileMeta.get(bound[0]);
            return r ? { starred: r.starred, note: r.note } : null;
          }
          throw new Error(`Unsupported first SQL: ${norm}`);
        },
        async run() {
          if (norm.startsWith('INSERT OR REPLACE INTO revoked_sessions')) {
            revokedSessions.set(bound[0], { jti: bound[0], expires_at: bound[1], revoked_at: bound[2] });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM revoked_sessions')) {
            if (norm.includes('WHERE expires_at <= ?')) {
              for (const [k, v] of revokedSessions.entries()) if (v.expires_at <= bound[0]) revokedSessions.delete(k);
            } else {
              revokedSessions.clear();
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT OR REPLACE INTO active_sessions') || norm.startsWith('INSERT OR IGNORE INTO active_sessions')) {
            const [jti, session_version, device_label, browser, ip_masked, location, created_at, last_seen_at, expires_at] = bound;
            if (norm.startsWith('INSERT OR IGNORE')) {
              if (activeSessions.has(jti)) return { success: true, meta: { changes: 0 } };
              if (norm.includes('revoked_sessions')) {
                const now = bound[10];
                const rev = revokedSessions.get(jti);
                if (rev && rev.expires_at > now) return { success: true, meta: { changes: 0 } };
              }
            }
            activeSessions.set(jti, {
              jti, session_version, device_label, browser, ip_masked, location, created_at, last_seen_at, expires_at, revoked_at: null,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT OR REPLACE INTO revoked_sessions (jti, expires_at, revoked_at) SELECT jti, expires_at, ? FROM active_sessions')) {
            const [revokedAt, currentJti, ver, now] = bound;
            let changes = 0;
            for (const s of activeSessions.values()) {
              if (s.jti !== currentJti && s.session_version === ver && s.revoked_at === null && s.expires_at > now) {
                revokedSessions.set(s.jti, { jti: s.jti, expires_at: s.expires_at, revoked_at: revokedAt });
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('UPDATE active_sessions SET last_seen_at = ?')) {
            const [lastSeenAt, ipMasked, location, jti] = bound;
            const s = activeSessions.get(jti);
            if (s && s.revoked_at === null) {
              s.last_seen_at = lastSeenAt;
              s.ip_masked = ipMasked;
              s.location = location;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (norm.startsWith('UPDATE active_sessions SET revoked_at = ? WHERE jti = ?')) {
            const [revokedAt, jti] = bound;
            const s = activeSessions.get(jti);
            if (s && s.revoked_at === null) {
              s.revoked_at = revokedAt;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (norm.startsWith('UPDATE active_sessions SET revoked_at = ? WHERE jti != ?')) {
            const [revokedAt, currentJti, ver, now] = bound;
            let changes = 0;
            for (const s of activeSessions.values()) {
              if (s.jti !== currentJti && s.session_version === ver && s.revoked_at === null && s.expires_at > now) {
                s.revoked_at = revokedAt;
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('DELETE FROM active_sessions')) {
            if (norm.includes('revoked_at IS NOT NULL AND revoked_at < ?')) {
              const [expCutoff, revCutoff] = bound;
              for (const [k, v] of activeSessions.entries()) {
                if (v.expires_at <= expCutoff || (v.revoked_at !== null && v.revoked_at < revCutoff)) activeSessions.delete(k);
              }
            } else if (norm.includes('WHERE expires_at <= ?')) {
              for (const [k, v] of activeSessions.entries()) if (v.expires_at <= bound[0]) activeSessions.delete(k);
            } else {
              activeSessions.clear();
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("INSERT INTO app_meta (key, value, updated_at) VALUES ('session_version'")) {
            appMeta.set('session_version', String(bound[0]));
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("INSERT INTO app_meta (key, value, updated_at) VALUES ('index_complete'")) {
            appMeta.set('index_complete', String(bound[0]));
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("INSERT INTO app_meta (key, value, updated_at) VALUES ('index_synced_at'")) {
            appMeta.set('index_synced_at', String(bound[0]));
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith("INSERT INTO app_meta (key, value, updated_at) VALUES ('index_sync_started_at'")) {
            appMeta.set('index_sync_started_at', String(bound[0]));
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT INTO auth_attempts')) {
            const [rateKey, freshResetAt, nowMs] = bound;
            const prev = authAttempts.get(rateKey);
            if (!prev || prev.reset_at <= nowMs) {
              authAttempts.set(rateKey, { rate_key: rateKey, count: 1, reset_at: freshResetAt });
            } else {
              prev.count += 1;
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM auth_attempts WHERE rate_key = ?')) {
            authAttempts.delete(bound[0]);
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM auth_attempts WHERE reset_at <= ?')) {
            for (const [k, v] of authAttempts.entries()) if (v.reset_at <= bound[0]) authAttempts.delete(k);
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT INTO share_links')) {
            const [id, token, object_key, etag, file_size, ttl_seconds, created_at, expires_at, max_downloads, passcode_hash, passcode_salt] = bound;
            shareLinks.set(id, {
              id, token, object_key, etag, file_size, ttl_seconds, created_at, expires_at,
              revoked_at: null, download_count: 0, last_downloaded_at: null,
              max_downloads: max_downloads ?? null,
              passcode_hash: passcode_hash ?? null,
              passcode_salt: passcode_salt ?? null,
              revoke_reason: null,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('UPDATE share_links SET revoked_at = ?, revoke_reason = ? WHERE revoked_at IS NULL AND object_key IN')) {
            const [revokedAt, reason, ...keys] = bound;
            const set = new Set(keys);
            let changes = 0;
            for (const r of shareLinks.values()) {
              if (r.revoked_at === null && set.has(r.object_key)) {
                r.revoked_at = revokedAt;
                r.revoke_reason = reason;
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('UPDATE share_links SET download_count = download_count + 1')) {
            const [lastDl, id, now] = bound;
            const r = shareLinks.get(id);
            if (!r) return { success: true, meta: { changes: 0 } };
            if (norm.includes('download_count < max_downloads')) {
              if (r.revoked_at !== null || r.expires_at <= now || r.download_count >= r.max_downloads) {
                return { success: true, meta: { changes: 0 } };
              }
            }
            r.download_count += 1;
            r.last_downloaded_at = lastDl;
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT INTO objects')) {
            const [key, size, etag, content_type, uploaded_at, is_dir, sync_token] = bound;
            const prev = objects.get(key);
            objects.set(key, {
              key,
              size,
              etag,
              content_type: content_type ?? prev?.content_type ?? null,
              uploaded_at,
              is_dir,
              sync_token: sync_token ?? prev?.sync_token ?? null,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM objects WHERE (sync_token IS NULL OR sync_token != ?) AND (uploaded_at IS NULL OR uploaded_at < ?)')) {
            const [token, safeBeforeIso] = bound;
            let changes = 0;
            for (const [k, v] of Array.from(objects.entries())) {
              const badToken = !v.sync_token || v.sync_token !== token;
              const oldEnough = !v.uploaded_at || v.uploaded_at < safeBeforeIso;
              if (badToken && oldEnough) { objects.delete(k); changes++; }
            }
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('DELETE FROM objects WHERE sync_token IS NULL OR sync_token != ?')) {
            let changes = 0;
            for (const [k, v] of Array.from(objects.entries())) {
              if (!v.sync_token || v.sync_token !== bound[0]) { objects.delete(k); changes++; }
            }
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('DELETE FROM objects WHERE key IN')) {
            let changes = 0;
            for (const k of bound) if (objects.delete(k)) changes++;
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('INSERT OR REPLACE INTO objects')) {
            const [to, isDir, from] = bound;
            const src = objects.get(from);
            if (src) objects.set(to, { ...src, key: to, is_dir: isDir });
            return { success: true, meta: { changes: src ? 1 : 0 } };
          }
          if (norm.startsWith('DELETE FROM objects WHERE key = ?')) {
            objects.delete(bound[0]);
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT INTO file_meta')) {
            if (norm.includes('DO UPDATE SET starred')) {
              const [key, starred, note, updated_at] = bound;
              fileMeta.set(key, { key, starred, note, updated_at });
            } else {
              const [key, starred, note, updated_at] = bound;
              fileMeta.set(key, { key, starred, note, updated_at });
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT OR REPLACE INTO file_meta')) {
            const [to, from] = bound;
            const src = fileMeta.get(from);
            if (src) fileMeta.set(to, { ...src, key: to });
            return { success: true, meta: { changes: src ? 1 : 0 } };
          }
          if (norm.startsWith('DELETE FROM file_meta WHERE key = ?')) {
            fileMeta.delete(bound[0]);
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM file_meta WHERE key IN')) {
            for (const k of bound) fileMeta.delete(k);
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT INTO audit_logs')) {
            auditLogs.push({ id: auditSeq++, action: bound[0], target_key: bound[1], detail: bound[2], ip_hash: bound[3], created_at: bound[4] });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM audit_logs WHERE created_at')) {
            const [minTs, maxRows] = bound;
            while (auditLogs.length > 0 && auditLogs[0].created_at < minTs) auditLogs.shift();
            while (auditLogs.length > maxRows) auditLogs.shift();
            return { success: true, meta: { changes: 1 } };
          }
          if (norm === 'DELETE FROM audit_logs') {
            const count = auditLogs.length;
            auditLogs.length = 0;
            return { success: true, meta: { changes: count } };
          }
          throw new Error(`Unsupported run SQL: ${norm}`);
        },
      };
      return stmt;
    },
  };
  return db;
}

const TEST_ENV = {
  DRIVE_PASSWORD: 'secret-password-99',
  SESSION_SECRET: 'secret-session-key-88',
  DISABLE_AUTH_DELAY: 'true',
};

describe('PR #11 D1 Auth: global rate limit & session revocation', () => {
  it('enforces global D1 rate limiting (429 after 8 failures), single logout jti revocation, and revokeAll', async () => {
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, DB: db };

    // 8 wrong logins -> 8th returns 429; 9th blocked immediately
    let lastStatus = 0;
    for (let i = 0; i < 9; i++) {
      const res = await authPost({
        request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
          body: JSON.stringify({ password: 'wrong' }),
        }),
        env,
      });
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 429);
    assert.ok(db.auditLogs.some(l => l.action === 'auth.login_fail'));

    // Different IP logs in cleanly and gets v2 session cookie
    const loginRes = await authPost({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.20' },
        body: JSON.stringify({ password: TEST_ENV.DRIVE_PASSWORD }),
      }),
      env,
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = loginRes.headers.get('Set-Cookie').split(';')[0];
    const token1 = parseCookie(new Request('https://x', { headers: { Cookie: cookieHeader } }), SESSION_COOKIE_NAME);
    const details1 = await verifySessionTokenDetails(token1, env);
    assert.equal(details1.ok, true);
    assert.equal(details1.ver, 1);
    assert.equal(await verifySessionToken(token1, env), true);

    // Middleware allows valid session
    const mwOk = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=audit', {
        headers: { Cookie: cookieHeader },
      }),
      env,
      data: {},
      next: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(mwOk.status, 200);

    // Single logout revokes jti -> middleware immediately returns 401
    await authDelete({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        method: 'DELETE',
        headers: { Cookie: cookieHeader },
      }),
      env,
    });
    const mwAfterLogout = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=audit', {
        headers: { Cookie: cookieHeader },
      }),
      env,
      data: {},
      next: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(mwAfterLogout.status, 401);

    // Mint two fresh sessions, call revokeAll -> both invalidated immediately
    const tokenA = await signSessionToken(env, 3600, 1);
    const revRes = await authPost({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth?action=revokeAll', {
        method: 'POST',
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(tokenA)}` },
      }),
      env,
    });
    assert.equal(revRes.status, 200);
    assert.equal(db.appMeta.get('session_version'), '2');

    const mwAfterRevokeAll = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=audit', {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(tokenA)}` },
      }),
      env,
      data: {},
      next: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(mwAfterRevokeAll.status, 401);
  });
});

describe('PR #11 D1 Shares: maxDownloads, passcode & auto-revoke linkage', () => {
  it('enforces maxDownloads=1 atomically under concurrency and protects passcode links with global rate limiting', async () => {
    const bucket = makeMemoryBucket({
      'once.txt': { bytes: encoder.encode('secret-once'), etag: 'e-once' },
      'locked.txt': { bytes: encoder.encode('secret-locked'), etag: 'e-lock' },
    });
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, R2_BUCKET: bucket, DB: db };

    // 1. maxDownloads = 1 burn-after-reading
    const mintOnce = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'once.txt', maxDownloads: 1 }),
      }),
      env,
    });
    const onceData = await mintOnce.json();
    const onceTok = onceData.sharePath.slice(3);

    // HEAD does NOT consume download quota
    const headOnce = await sharePublicOnRequest({
      request: new Request(onceData.shareUrl, { method: 'HEAD' }),
      env,
      params: { token: onceTok },
    });
    assert.equal(headOnce.status, 200);

    // Concurrent double GET -> exactly 1x 200 and 1x 410
    const [r1, r2] = await Promise.all([
      sharePublicOnRequest({ request: new Request(onceData.shareUrl), env, params: { token: onceTok } }),
      sharePublicOnRequest({ request: new Request(onceData.shareUrl), env, params: { token: onceTok } }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 410]);

    // 2. Passcode-protected share
    const mintLocked = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'locked.txt', passcode: 'Ab12' }),
      }),
      env,
    });
    const lockedData = await mintLocked.json();
    assert.equal(lockedData.hasPasscode, true);
    const lockedTok = lockedData.sharePath.slice(3);
    assert.equal(db.shareLinks.get(lockedData.id).passcode_hash.includes('Ab12'), false);

    // GET renders scriptless passcode form
    const formPage = await sharePublicOnRequest({
      request: new Request(lockedData.shareUrl),
      env,
      params: { token: lockedTok },
    });
    assert.equal(formPage.status, 200);
    assert.equal((formPage.headers.get('Content-Security-Policy') || '').includes("form-action 'self'"), true);
    assert.match(await formPage.text(), /请输入提取码/);

    // HEAD returns 401
    const lockedHead = await sharePublicOnRequest({
      request: new Request(lockedData.shareUrl, { method: 'HEAD' }),
      env,
      params: { token: lockedTok },
    });
    assert.equal(lockedHead.status, 401);

    // Wrong POST returns 403
    const badPost = await sharePublicOnRequest({
      request: new Request(lockedData.shareUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.5' },
        body: 'passcode=0000',
      }),
      env,
      params: { token: lockedTok },
    });
    assert.equal(badPost.status, 403);

    // Correct POST streams attachment immediately
    const okPost = await sharePublicOnRequest({
      request: new Request(lockedData.shareUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.5' },
        body: 'passcode=Ab12',
      }),
      env,
      params: { token: lockedTok },
    });
    assert.equal(okPost.status, 200);
    assert.match(okPost.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(await okPost.text(), 'secret-locked');
  });

  it('auto-revokes share links on overwrite, move, and delete with accurate revoke_reason', async () => {
    const bucket = makeMemoryBucket({
      'a.txt': { bytes: encoder.encode('v1'), etag: 'e1' },
      'b.txt': { bytes: encoder.encode('b1'), etag: 'e2' },
    });
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, R2_BUCKET: bucket, DB: db };

    const sA = await (await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'a.txt' }),
      }),
      env,
    })).json();
    const sB = await (await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'b.txt' }),
      }),
      env,
    })).json();

    // Overwrite a.txt -> share revoked with reason 'overwritten'
    await fileOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/file?key=a.txt', {
        method: 'PUT',
        body: 'v2-new',
      }),
      env,
    });
    assert.equal(db.shareLinks.get(sA.id).revoke_reason, 'overwritten');

    // Star & note b.txt, then move to c.txt -> file_meta follows, share revoked with 'moved'
    await metaOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=star', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'b.txt', starred: true }),
      }),
      env,
    });
    await metaOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'b.txt', note: 'important doc' }),
      }),
      env,
    });
    await fileOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/file?action=move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ from: 'b.txt', to: 'c.txt' }] }),
      }),
      env,
    });
    assert.equal(db.shareLinks.get(sB.id).revoke_reason, 'moved');
    assert.equal(db.fileMeta.has('b.txt'), false);
    assert.equal(db.fileMeta.get('c.txt').starred, 1);
    assert.equal(db.fileMeta.get('c.txt').note, 'important doc');

    // Delete c.txt -> removes object index & file_meta
    await fileOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/file?key=c.txt', { method: 'DELETE' }),
      env,
    });
    assert.equal(db.fileMeta.has('c.txt'), false);
    assert.equal(db.objects.has('c.txt'), false);
  });
});

describe('PR #11 D1 Object Index, syncR2 & audit logs', () => {
  it('auto-backfills on empty bucket, reads from D1 with 0 R2 list calls, supports ?q= search, and cleans orphans on syncR2', async () => {
    const bucket = makeMemoryBucket({
      'docs/report_2026.pdf': { bytes: encoder.encode('pdfdata'), etag: 'epdf' },
      'photos/cat.png': { bytes: encoder.encode('pngdata'), etag: 'epng' },
    });
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, R2_BUCKET: bucket, DB: db };

    // First call triggers auto-backfill
    const first = await (await filesGet({
      request: new Request('https://enwaycloud.0000075.xyz/api/files?all=1'),
      env,
    })).json();
    assert.equal(first.source, 'r2-backfill');
    assert.equal(db.appMeta.get('index_complete'), '1');
    assert.equal(db.objects.size, 2);

    // Second call hits D1 directly with 0 R2 list calls!
    bucket.resetListCalls();
    const second = await (await filesGet({
      request: new Request('https://enwaycloud.0000075.xyz/api/files?all=1'),
      env,
    })).json();
    assert.equal(second.source, 'd1');
    assert.equal(bucket.listCalls, 0);
    assert.equal(second.objects.length, 2);

    // Server-side search ?q=
    const searchRes = await (await filesGet({
      request: new Request('https://enwaycloud.0000075.xyz/api/files?q=report_2026'),
      env,
    })).json();
    assert.equal(searchRes.source, 'd1');
    assert.deepEqual(searchRes.files.map(f => f.key), ['docs/report_2026.pdf']);

    // Simulate direct R2 Console deletion & addition, then syncR2 cleans orphan
    bucket.map.delete('photos/cat.png');
    bucket.map.set('new.txt', { bytes: encoder.encode('hi'), etag: 'enew' });
    const pending = [];
    const syncRes = await (await metaOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=syncR2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      env,
      waitUntil: p => pending.push(p),
    })).json();
    await Promise.all(pending);
    assert.equal(syncRes.done, true);
    assert.equal(syncRes.removedCount, 1);
    assert.equal(db.objects.has('photos/cat.png'), false);
    assert.equal(db.objects.has('new.txt'), true);
    assert.ok(db.auditLogs.some(l => l.action === 'index.synced'));
  });
});

describe('PR #12 active sessions & share fast lookup', () => {
  it('parses UA labels, masks IPv4/IPv6 without leaking raw IP, and formats CF location', () => {
    assert.deepEqual(
      parseUserAgentInfo('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'),
      { deviceLabel: 'macOS', browser: 'Chrome' }
    );
    assert.deepEqual(
      parseUserAgentInfo('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'),
      { deviceLabel: 'iPhone', browser: 'Safari' }
    );
    assert.deepEqual(
      parseUserAgentInfo('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0.0.0'),
      { deviceLabel: 'Windows', browser: 'Edge' }
    );
    assert.equal(maskClientIp(new Request('https://x.test/', { headers: { 'CF-Connecting-IP': '203.0.113.42' } })), '203.0.*.*');
    assert.equal(maskClientIp(new Request('https://x.test/', { headers: { 'CF-Connecting-IP': '2001:db8:12:34::abcd' } })), '2001:0db8:0012:0034::/64');
    const reqLoc = new Request('https://x.test/');
    Object.defineProperty(reqLoc, 'cf', { value: { country: 'JP', city: 'Tokyo' } });
    assert.equal(getClientLocation(reqLoc), 'JP · Tokyo');
  });

  it('tracks logins, auto-registers legacy v2 sessions, kicks single device, and revokes others keeping current', async () => {
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, DB: db };

    // Device A logs in (macOS Chrome)
    const loginA = await authPost({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36',
          'CF-Connecting-IP': '203.0.113.10',
        },
        body: JSON.stringify({ password: TEST_ENV.DRIVE_PASSWORD }),
      }),
      env,
    });
    assert.equal(loginA.status, 200);
    const cookieA = loginA.headers.get('Set-Cookie').split(';')[0];
    const detailsA = await verifySessionTokenDetails(cookieA.split('=')[1], env);

    // Device B logs in (iPhone Safari)
    const loginB = await authPost({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1',
          'CF-Connecting-IP': '198.51.100.77',
        },
        body: JSON.stringify({ password: TEST_ENV.DRIVE_PASSWORD }),
      }),
      env,
    });
    const cookieB = loginB.headers.get('Set-Cookie').split(';')[0];
    const detailsB = await verifySessionTokenDetails(cookieB.split('=')[1], env);

    // Legacy v2 Device C (signed before active_sessions existed) auto-registers on first middleware request
    const tokenC = await signSessionToken(env, 3600, 1);
    const detailsC = await verifySessionTokenDetails(tokenC, env);
    const pending = [];
    const mwRes = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${tokenC}`,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/133.0',
          'CF-Connecting-IP': '192.0.2.9',
        },
      }),
      env,
      waitUntil: p => pending.push(p),
      next: async () => new Response('ok', { status: 200 }),
    });
    await Promise.all(pending);
    assert.equal(mwRes.status, 200);
    assert.equal(db.activeSessions.has(detailsC.jti), true);

    // List sessions as Device A -> 3 sessions, A is first and isCurrent=true
    const listRes = await (await metaOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=sessions'),
      env,
      data: { session: detailsA },
    })).json();
    assert.equal(listRes.count, 3);
    assert.equal(listRes.sessions[0].jti, detailsA.jti);
    assert.equal(listRes.sessions[0].isCurrent, true);
    assert.equal(listRes.sessions[0].ipMasked, '203.0.*.*');

    // Kick single Device B
    const kickRes = await (await metaOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/api/meta?action=session&jti=${encodeURIComponent(detailsB.jti)}`, {
        method: 'DELETE',
      }),
      env,
      data: { session: detailsA },
    })).json();
    assert.equal(kickRes.success, true);
    assert.equal(kickRes.isCurrent, false);

    // Device B is now rejected by middleware with 401
    const bAfterKick = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        headers: { Cookie: cookieB },
      }),
      env,
      next: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(bAfterKick.status, 401);

    // Revoke others as Device A -> kicks Device C, keeps Device A alive
    const revOthersRes = await (await metaOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=revokeOthers', {
        method: 'POST',
      }),
      env,
      data: { session: detailsA },
    })).json();
    assert.equal(revOthersRes.revokedCount, 1);

    const cAfter = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${tokenC}` },
      }),
      env,
      next: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(cAfter.status, 401);

    const aAfter = await middlewareOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/auth', {
        headers: { Cookie: cookieA },
      }),
      env,
      next: async () => new Response('ok', { status: 200 }),
    });
    assert.equal(aAfter.status, 200);
  });

  it('skips R2 head() when D1 objects index is complete, and falls back to R2 when missing or incomplete', async () => {
    const bucket = makeMemoryBucket({
      'docs/fast.pdf': { bytes: encoder.encode('fastpdf'), etag: 'efast' },
      'docs/direct.pdf': { bytes: encoder.encode('directpdf'), etag: 'edirect' },
    });
    const db = makeFullMemoryD1();
    db.appMeta.set('index_complete', '1');
    db.objects.set('docs/fast.pdf', {
      key: 'docs/fast.pdf',
      size: 7,
      etag: 'efast',
      content_type: 'application/pdf',
      uploaded_at: '2026-12-29T00:00:00Z',
      is_dir: 0,
      sync_token: 'tok1',
    });
    const env = { ...TEST_ENV, R2_BUCKET: bucket, DB: db };

    // 1. Hit D1 index -> 0 R2 HEAD calls!
    const fastRes = await (await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/fast.pdf', ttlSeconds: 3600 }),
      }),
      env,
    })).json();
    assert.equal(fastRes.success, true);
    assert.equal(fastRes.source, 'd1');
    assert.equal(bucket.headCalls, 0);

    // 2. Key missing from D1 index -> falls back to R2 HEAD
    const fallbackRes = await (await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/direct.pdf', ttlSeconds: 3600 }),
      }),
      env,
    })).json();
    assert.equal(fallbackRes.success, true);
    assert.equal(fallbackRes.source, 'r2');
    assert.equal(bucket.headCalls, 1);
  });
});

describe('PR #13 security audit regressions', () => {
  it('blocks cross-origin and Sec-Fetch-Site cross-site POST /s/<token>, rejects oversized body & bad Content-Type, and sets CORP/COOP', async () => {
    const bucket = makeMemoryBucket({ 'secret.txt': { bytes: encoder.encode('data'), etag: 'esec' } });
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, R2_BUCKET: bucket, DB: db, DISABLE_AUTH_DELAY: 'true' };

    const created = await (await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'secret.txt', ttlSeconds: 3600, passcode: '4321' }),
      }),
      env,
    })).json();
    const token = created.sharePath.slice(3);

    // Cross-origin Origin header -> 403 + CORP/COOP
    const csrfOrigin = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'passcode=4321',
      }),
      env,
      params: { token },
    });
    assert.equal(csrfOrigin.status, 403);
    assert.equal(csrfOrigin.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    assert.equal(csrfOrigin.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');

    // Cross-site Sec-Fetch-Site -> 403
    const csrfSecFetch = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'passcode=4321',
      }),
      env,
      params: { token },
    });
    assert.equal(csrfSecFetch.status, 403);

    // Oversized Content-Length -> 413
    const tooLarge = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'POST',
        headers: {
          Origin: 'https://enwaycloud.0000075.xyz',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': '5000',
        },
        body: 'passcode=4321',
      }),
      env,
      params: { token },
    });
    assert.equal(tooLarge.status, 413);

    // Unsupported Content-Type -> 400
    const badCt = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'POST',
        headers: { Origin: 'https://enwaycloud.0000075.xyz', 'Content-Type': 'application/json' },
        body: '{"passcode":"4321"}',
      }),
      env,
      params: { token },
    });
    assert.equal(badCt.status, 400);
  });

  it('shares passcode rate limit across IPv6 /64 subnet and enforces atomic pre-increment lockout', async () => {
    const bucket = makeMemoryBucket({ 'pw.txt': { bytes: encoder.encode('secret'), etag: 'epw' } });
    const db = makeFullMemoryD1();
    const env = { ...TEST_ENV, R2_BUCKET: bucket, DB: db, DISABLE_AUTH_DELAY: 'true' };

    const created = await (await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'pw.txt', ttlSeconds: 3600, passcode: '7788' }),
      }),
      env,
    })).json();
    const token = created.sharePath.slice(3);

    for (let i = 1; i <= 8; i++) {
      const res = await sharePublicOnRequest({
        request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
          method: 'POST',
          headers: {
            Origin: 'https://enwaycloud.0000075.xyz',
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': `2001:db8:1:2::${i.toString(16)}`,
          },
          body: 'passcode=0000',
        }),
        env,
        params: { token },
      });
      assert.equal(res.status, i < 8 ? 403 : 429, `attempt ${i} expected ${i < 8 ? 403 : 429}`);
      if (i === 8) assert.ok(Number(res.headers.get('Retry-After')) > 0);
    }

    // 9th attempt even with correct passcode from another /64 host is blocked with 429
    const locked = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'POST',
        headers: {
          Origin: 'https://enwaycloud.0000075.xyz',
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '2001:db8:1:2::ffff',
        },
        body: 'passcode=7788',
      }),
      env,
      params: { token },
    });
    assert.equal(locked.status, 429);
  });

  it('prevents ghost active_sessions row for revoked jti and preserves newly uploaded files during sync orphan cleanup', async () => {
    const db = makeFullMemoryD1();
    const now = Math.floor(Date.now() / 1000);
    db.revokedSessions.set('jti_revoked_00000001', { jti: 'jti_revoked_00000001', expires_at: now + 3600, revoked_at: now });
    await upsertActiveSession(db, {
      jti: 'jti_revoked_00000001',
      sessionVersion: 1,
      expiresAt: now + 3600,
      request: new Request('https://x.test/', { headers: { 'User-Agent': 'Chrome/131' } }),
      ignoreConflict: true,
    });
    assert.equal(db.activeSessions.has('jti_revoked_00000001'), false);

    // Sync orphan cleanup protects newly uploaded files (uploaded_at >= safeBeforeIso)
    const oldIso = new Date((now - 3600) * 1000).toISOString();
    const freshIso = new Date((now + 5) * 1000).toISOString();
    const safeBeforeIso = new Date((now - 60) * 1000).toISOString();
    db.objects.set('old-orphan.txt', { key: 'old-orphan.txt', size: 1, etag: 'e1', uploaded_at: oldIso, is_dir: 0, sync_token: 'old_tok' });
    db.objects.set('new-upload.txt', { key: 'new-upload.txt', size: 2, etag: 'e2', uploaded_at: freshIso, is_dir: 0, sync_token: null });

    const removed = await deleteOrphanIndexedObjects(db, 'new_tok', safeBeforeIso);
    assert.equal(removed, 1);
    assert.equal(db.objects.has('old-orphan.txt'), false);
    assert.equal(db.objects.has('new-upload.txt'), true);
  });

  it('rejects oversized syncR2 cursor, resets index_complete=0 on index write failure, and marks queryIndexedDir truncated > 5000', async () => {
    const db = makeFullMemoryD1();
    db.appMeta.set('index_complete', '1');
    const bucket = makeMemoryBucket();
    const env = { ...TEST_ENV, DB: db, R2_BUCKET: bucket };

    const badCursorRes = await metaOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/meta?action=syncR2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor: 'x'.repeat(1025) }),
      }),
      env,
    });
    assert.equal(badCursorRes.status, 400);

    // Index write failure invalidates index_complete to '0'
    await runD1IndexWrite(db, 'req-1', 'test.write', async () => {
      throw new Error('simulated D1 error');
    });
    assert.equal(db.appMeta.get('index_complete'), '0');

    // > 5000 indexed rows reports truncated: true
    for (let i = 0; i < 5002; i++) {
      db.objects.set(`f${String(i).padStart(5, '0')}.txt`, {
        key: `f${String(i).padStart(5, '0')}.txt`,
        size: 1,
        etag: `e${i}`,
        uploaded_at: '2026-12-29T00:00:00Z',
        is_dir: 0,
        sync_token: 't',
      });
    }
    const dirRes = await queryIndexedDir(db, '', 1000);
    assert.equal(dirRes.truncated, true);
    assert.equal(dirRes.files.length, 1000);
  });
});


