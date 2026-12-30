import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  signShareToken,
  verifyShareToken,
  signSessionToken,
  verifySessionToken,
  isExactEtagMatch,
  toBase64Url,
} from '../functions/api/_utils.js';
import { inferContentType } from '../functions/api/_file/mime.js';
import { onRequest as shareApiOnRequest } from '../functions/api/share.js';
import { onRequest as sharePublicOnRequest } from '../functions/s/[token].js';

const encoder = new TextEncoder();

function makeMemoryBucket(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async head(key) {
      const obj = map.get(key);
      if (!obj) return null;
      return {
        key,
        size: obj.bytes.byteLength,
        etag: obj.etag,
        httpEtag: `"${obj.etag}"`,
        uploaded: obj.uploaded || new Date('2026-12-27T00:00:00Z'),
        httpMetadata: obj.httpMetadata || {},
      };
    },
    async get(key, opts = {}) {
      const obj = map.get(key);
      if (!obj) return null;
      const bytes = obj.bytes;
      let slice = bytes;
      let rangeInfo;
      const rangeHeader = opts.range instanceof Headers ? opts.range.get('Range') : null;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (!m) throw new Error('Invalid Range header');
        const start = Number(m[1]);
        const end = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
        if (start >= bytes.byteLength || end < start) throw new Error('Range Not Satisfiable');
        slice = bytes.slice(start, end + 1);
        rangeInfo = { offset: start, length: slice.byteLength };
      }
      return {
        key,
        size: bytes.byteLength,
        etag: obj.etag,
        httpEtag: `"${obj.etag}"`,
        uploaded: obj.uploaded || new Date('2026-12-27T00:00:00Z'),
        httpMetadata: obj.httpMetadata || {},
        range: rangeInfo,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
      };
    },
  };
}

function makeMemoryD1() {
  const rows = new Map();
  let failDownloadCountUpdate = false;
  const db = {
    rows,
    setFailDownloadCountUpdate(v) { failDownloadCountUpdate = Boolean(v); },
    insertRow(row) { rows.set(row.id, { ...row }); },
    prepare(sql) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async all() {
          if (norm.startsWith('SELECT id, token, object_key')) {
            const limit = Number(bound[0] ?? 200);
            const sorted = Array.from(rows.values())
              .sort((a, b) => Number(b.created_at) - Number(a.created_at))
              .slice(0, limit)
              .map(r => ({ ...r }));
            return { results: sorted, success: true };
          }
          throw new Error(`Unsupported D1 all() SQL: ${norm}`);
        },
        async first() {
          if (norm.includes('AS total_count')) {
            const nowSec = Number(bound[0]);
            const all = Array.from(rows.values());
            let revoked_count = 0;
            let expired_count = 0;
            let exhausted_count = 0;
            let active_count = 0;
            for (const r of all) {
              if (r.revoked_at !== null && r.revoked_at !== undefined) revoked_count++;
              else if (Number(r.expires_at) <= nowSec) expired_count++;
              else if (r.max_downloads !== null && r.max_downloads !== undefined && Number(r.download_count ?? 0) >= Number(r.max_downloads)) exhausted_count++;
              else active_count++;
            }
            return { total_count: all.length, revoked_count, expired_count, exhausted_count, active_count };
          }
          if (norm.startsWith('SELECT id, object_key, etag,') && norm.includes('WHERE id = ?')) {
            const row = rows.get(bound[0]);
            return row ? { ...row } : null;
          }
          if (norm.startsWith('SELECT id, revoked_at') && norm.includes('WHERE id = ?')) {
            const row = rows.get(bound[0]);
            return row ? { id: row.id, revoked_at: row.revoked_at, revoke_reason: row.revoke_reason || null } : null;
          }
          throw new Error(`Unsupported D1 first() SQL: ${norm}`);
        },
        async run() {
          if (norm.startsWith('INSERT INTO share_links')) {
            const [id, token, object_key, etag, file_size, ttl_seconds, created_at, expires_at, max_downloads = null, passcode_hash = null, passcode_salt = null] = bound;
            rows.set(id, {
              id,
              token,
              object_key,
              etag,
              file_size,
              ttl_seconds,
              created_at,
              expires_at,
              revoked_at: null,
              download_count: 0,
              last_downloaded_at: null,
              max_downloads,
              passcode_hash,
              passcode_salt,
              revoke_reason: null,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('UPDATE share_links SET revoked_at = ?') && norm.includes('WHERE id = ? AND revoked_at IS NULL')) {
            const [revokedAt, id] = bound;
            const row = rows.get(id);
            if (!row || (row.revoked_at !== null && row.revoked_at !== undefined)) {
              return { success: true, meta: { changes: 0 } };
            }
            row.revoked_at = revokedAt;
            row.revoke_reason = 'manual';
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('DELETE FROM share_links WHERE revoked_at IS NOT NULL OR expires_at <= ?')) {
            const nowSec = Number(bound[0]);
            let changes = 0;
            for (const [id, row] of Array.from(rows.entries())) {
              const exhausted = row.max_downloads !== null && row.max_downloads !== undefined && Number(row.download_count ?? 0) >= Number(row.max_downloads);
              if ((row.revoked_at !== null && row.revoked_at !== undefined) || Number(row.expires_at) <= nowSec || exhausted) {
                rows.delete(id);
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          }
          if (norm.startsWith('UPDATE share_links SET download_count = download_count + 1')) {
            if (failDownloadCountUpdate) {
              throw new Error('simulated D1 write error');
            }
            const [lastDl, id] = bound;
            const row = rows.get(id);
            if (!row) return { success: true, meta: { changes: 0 } };
            if (norm.includes('download_count < max_downloads')) {
              if (row.revoked_at !== null || Number(row.expires_at) <= Number(bound[2]) || Number(row.download_count ?? 0) >= Number(row.max_downloads)) {
                return { success: true, meta: { changes: 0 } };
              }
            }
            row.download_count = Number(row.download_count ?? 0) + 1;
            row.last_downloaded_at = lastDl;
            return { success: true, meta: { changes: 1 } };
          }
          if (norm.startsWith('INSERT INTO audit_logs') || norm.startsWith('DELETE FROM audit_logs')) {
            return { success: true, meta: { changes: 1 } };
          }
          throw new Error(`Unsupported D1 run() SQL: ${norm}`);
        },
      };
      return stmt;
    },
  };
  return db;
}

const TEST_ENV = {
  DRIVE_PASSWORD: 'test-password-123',
  SESSION_SECRET: 'test-session-secret-xyz',
};

async function mintLegacyV1Token(key, etag, env, ttlSeconds = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = JSON.stringify({ v: 1, p: 'share', k: key, e: etag, exp });
  const payloadB64 = toBase64Url(encoder.encode(payload));
  const keyMaterial = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`enwaycloud-share-v1:${env.SESSION_SECRET}:${env.DRIVE_PASSWORD}`)
  );
  const hmacKey = await crypto.subtle.importKey('raw', keyMaterial, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(payloadB64)));
  return `${payloadB64}.${toBase64Url(sig)}`;
}

async function mintAndRegister(db, { key, etag, size = 0 }, env = TEST_ENV, ttlSeconds = 3600) {
  const { token, exp, id } = await signShareToken({ key, etag }, env, ttlSeconds);
  const nowSec = Math.floor(Date.now() / 1000);
  db.insertRow({
    id,
    token,
    object_key: key,
    etag: etag.startsWith('"') ? etag : `"${etag}"`,
    file_size: size,
    ttl_seconds: ttlSeconds,
    created_at: nowSec,
    expires_at: exp,
    revoked_at: null,
    download_count: 0,
    last_downloaded_at: null,
  });
  return { token, exp, id };
}

function makeCtxWithWaitUntil() {
  const pending = [];
  return {
    waitUntil(promise) {
      pending.push(promise);
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

describe('share token v3 privacy signing, v2 backward compatibility & domain separation', () => {
  it('round-trips v3 privacy share token without plaintext path, supports legacy v2, and rejects tampering/v1/expiration', async () => {
    const { computeShareKeyHash } = await import('../functions/api/_utils.js');
    const { token, exp, id } = await signShareToken({ key: 'secret-folder/salary.pdf', etag: '"etag-1"' }, TEST_ENV, 3600);
    assert.ok(exp > Math.floor(Date.now() / 1000));
    assert.match(id, /^[A-Za-z0-9_-]{16,64}$/);
    // v3 payload must NOT expose plaintext folder/file path in URL token
    const decodedPayload = Buffer.from(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    assert.equal(decodedPayload.includes('secret-folder'), false);
    assert.equal(decodedPayload.includes('salary.pdf'), false);

    const ok = await verifyShareToken(token, TEST_ENV);
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.version, 3);
    assert.equal(ok.payload.id, id);
    assert.equal(ok.payload.keyHash, await computeShareKeyHash('secret-folder/salary.pdf', 'etag-1'));

    // Legacy v1 stateless token must be rejected immediately (strict mode)
    const legacyV1 = await mintLegacyV1Token('docs/a.pdf', 'etag-1', TEST_ENV, 3600);
    assert.deepEqual(await verifyShareToken(legacyV1, TEST_ENV), { ok: false, reason: 'invalid' });

    const badSig = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    assert.deepEqual(await verifyShareToken(badSig, TEST_ENV), { ok: false, reason: 'invalid' });

    assert.deepEqual(
      await verifyShareToken(token, { ...TEST_ENV, DRIVE_PASSWORD: 'rotated-password' }),
      { ok: false, reason: 'invalid' }
    );

    const origNow = Date.now;
    try {
      Date.now = () => origNow() + 2 * 3600 * 1000;
      assert.deepEqual(await verifyShareToken(token, TEST_ENV), { ok: false, reason: 'expired' });
    } finally {
      Date.now = origNow;
    }
  });

  it('strictly separates session tokens and share tokens', async () => {
    const sessionToken = await signSessionToken(TEST_ENV, 3600);
    const { token: shareToken } = await signShareToken({ key: 'file.txt', etag: 'e1' }, TEST_ENV, 3600);

    assert.equal(await verifySessionToken(shareToken, TEST_ENV), false);
    assert.deepEqual(await verifyShareToken(sessionToken, TEST_ENV), { ok: false, reason: 'invalid' });
  });
});

describe('GET/POST/DELETE /api/share (D1-backed)', () => {
  it('validates method, missing DB, missing secret, directory key, TTL bounds, and missing file', async () => {
    const bucket = makeMemoryBucket({
      'docs/hello.txt': { bytes: encoder.encode('hello world'), etag: 'etag-hello' },
    });
    const db = makeMemoryD1();

    const putRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', { method: 'PUT' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(putRes.status, 405);
    assert.equal(putRes.headers.get('Allow'), 'GET, POST, DELETE');

    const noDbRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', { method: 'GET' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(noDbRes.status, 503);

    const noSecretRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt' }),
      }),
      env: { R2_BUCKET: bucket, DB: db },
    });
    assert.equal(noSecretRes.status, 503);

    const dirRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(dirRes.status, 400);

    const badTtlRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt', ttlSeconds: 31 * 86400 }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(badTtlRes.status, 400);

    const strTtlRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt', ttlSeconds: '3600' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(strTtlRes.status, 400);

    assert.deepEqual(
      await verifyShareToken(`${'a'.repeat(4097)}.sig`, TEST_ENV),
      { ok: false, reason: 'invalid' }
    );

    const missingRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/missing.txt' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(missingRes.status, 404);
  });

  it('mints v2 shareUrl, inserts into D1, lists statuses, revokes single link (410), and cleans up expired/revoked only', async () => {
    const bucket = makeMemoryBucket({
      'docs/hello.txt': { bytes: encoder.encode('hello world'), etag: 'auth-etag' },
      'docs/old.txt': { bytes: encoder.encode('old'), etag: 'old-etag' },
    });
    const db = makeMemoryD1();

    // POST creates active share #1
    const res1 = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/hello.txt', ttlSeconds: 3600, etag: 'spoofed-etag' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(res1.status, 200);
    const created1 = await res1.json();
    assert.equal(created1.success, true);
    assert.equal(created1.etag, '"auth-etag"');
    assert.equal(created1.status, 'active');
    assert.equal(created1.downloadCount, 0);
    assert.ok(created1.shareUrl.startsWith('https://enwaycloud.0000075.xyz/s/'));
    assert.equal(created1.shareUrl.includes('?dl='), false);
    assert.equal('downloadUrl' in created1, false);
    assert.equal('downloadPath' in created1, false);

    // POST creates share #2 to be revoked
    const res2 = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/old.txt', ttlSeconds: 3600 }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    const created2 = await res2.json();

    // Seed an expired share #3 directly
    const nowSec = Math.floor(Date.now() / 1000);
    db.insertRow({
      id: 'expired_share_id_00001',
      token: 'expired-tok',
      object_key: 'docs/expired.txt',
      etag: '"e-exp"',
      file_size: 42,
      ttl_seconds: 60,
      created_at: nowSec - 120,
      expires_at: nowSec - 10,
      revoked_at: null,
      download_count: 3,
      last_downloaded_at: nowSec - 50,
    });

    // Revoke share #2
    const badDelRes = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share?id=bad', { method: 'DELETE' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(badDelRes.status, 400);

    const notFoundDelRes = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share?id=missing_share_id_0000', { method: 'DELETE' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(notFoundDelRes.status, 404);

    const revokeRes = await shareApiOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/api/share?id=${encodeURIComponent(created2.id)}`, { method: 'DELETE' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(revokeRes.status, 200);
    const revokeData = await revokeRes.json();
    assert.equal(revokeData.success, true);
    assert.ok(revokeData.revokedAt);

    // Revoked share #2 returns 410 immediately on GET and HEAD
    const tok2 = created2.sharePath.slice(3);
    const getRevoked = await sharePublicOnRequest({
      request: new Request(created2.shareUrl),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: tok2 },
    });
    assert.equal(getRevoked.status, 410);
    assert.match(await getRevoked.text(), /已被撤销/);

    const headRevoked = await sharePublicOnRequest({
      request: new Request(created2.shareUrl, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: tok2 },
    });
    assert.equal(headRevoked.status, 410);
    assert.equal(await headRevoked.text(), '');

    // GET /api/share lists all 3 with accurate counts
    const listRes = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share'),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.totalCount, 3);
    assert.equal(listData.activeCount, 1);
    assert.equal(listData.expiredCount, 1);
    assert.equal(listData.revokedCount, 1);
    assert.equal(listData.shares.find(s => s.id === created1.id).status, 'active');
    assert.equal(listData.shares.find(s => s.id === created2.id).status, 'revoked');
    assert.equal(listData.shares.find(s => s.id === 'expired_share_id_00001').status, 'expired');

    // Cleanup removes ONLY expired + revoked (2 rows) and preserves active #1
    const cleanupRes = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share?action=cleanup', { method: 'DELETE' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(cleanupRes.status, 200);
    assert.equal((await cleanupRes.json()).deletedCount, 2);
    assert.equal(db.rows.size, 1);
    assert.ok(db.rows.has(created1.id));
  });
});

describe('GET/HEAD /s/[token] strict D1 check & atomic download count', () => {
  it('downloads directly on GET, counts atomically skipping HEAD and mid-range chunks, and ignores count write failures', async () => {
    const xssKey = 'files/<img src=x onerror=alert(1)>.txt';
    const content = encoder.encode('0123456789ABCDEF');
    const bucket = makeMemoryBucket({
      [xssKey]: { bytes: content, etag: 'e-xss' },
    });
    const db = makeMemoryD1();
    const { token, id } = await mintAndRegister(db, { key: xssKey, etag: 'e-xss', size: content.byteLength });

    // Unregistered valid v2 token -> 403
    const { token: ghostToken } = await signShareToken({ key: xssKey, etag: 'e-xss' }, TEST_ENV, 3600);
    const ghostRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${ghostToken}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: ghostToken },
    });
    assert.equal(ghostRes.status, 403);

    // HEAD returns download headers with no body and does NOT increment download_count
    const ctxHead = makeCtxWithWaitUntil();
    const headRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
      waitUntil: ctxHead.waitUntil.bind(ctxHead),
    });
    await ctxHead.flush();
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Length'), '16');
    assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(headRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.match(headRes.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(await headRes.text(), '');
    assert.equal(db.rows.get(id).download_count, 0);

    // Direct GET downloads file immediately and increments count -> 1
    const ctxGet = makeCtxWithWaitUntil();
    const dlRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
      waitUntil: ctxGet.waitUntil.bind(ctxGet),
    });
    await ctxGet.flush();
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(dlRes.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(dlRes.headers.get('Cache-Control'), 'private, no-store');
    assert.match(dlRes.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(dlRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox; frame-ancestors 'none'");
    assert.equal(await dlRes.text(), '0123456789ABCDEF');
    assert.equal(db.rows.get(id).download_count, 1);
    assert.ok(db.rows.get(id).last_downloaded_at > 0);

    // Mid-range chunk (offset=4 > 0) does NOT increment download_count
    const ctxMidRange = makeCtxWithWaitUntil();
    const rangeRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { Range: 'bytes=4-7' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
      waitUntil: ctxMidRange.waitUntil.bind(ctxMidRange),
    });
    await ctxMidRange.flush();
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 4-7/16');
    assert.equal(await rangeRes.text(), '4567');
    assert.equal(db.rows.get(id).download_count, 1);

    // Initial range chunk (offset=0) increments count -> 2
    const ctxZeroRange = makeCtxWithWaitUntil();
    const zeroRangeRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { Range: 'bytes=0-3' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
      waitUntil: ctxZeroRange.waitUntil.bind(ctxZeroRange),
    });
    await ctxZeroRange.flush();
    assert.equal(zeroRangeRes.status, 206);
    assert.equal(await zeroRangeRes.text(), '0123');
    assert.equal(db.rows.get(id).download_count, 2);

    // Simulated D1 counter write error does NOT block streaming download
    db.setFailDownloadCountUpdate(true);
    const ctxErr = makeCtxWithWaitUntil();
    const resilientRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
      waitUntil: ctxErr.waitUntil.bind(ctxErr),
    });
    await ctxErr.flush();
    assert.equal(resilientRes.status, 200);
    assert.equal(await resilientRes.text(), '0123456789ABCDEF');
    assert.equal(db.rows.get(id).download_count, 2);
  });

  it('forces attachment and sandbox CSP on SVG/HTML/PDF', async () => {
    const bucket = makeMemoryBucket({
      'evil.svg': { bytes: encoder.encode('<svg onload=alert(1)>'), etag: 'e-svg' },
      'doc.pdf': { bytes: encoder.encode('%PDF-1.4'), etag: 'e-pdf' },
    });
    const db = makeMemoryD1();
    for (const [key, etag] of [['evil.svg', 'e-svg'], ['doc.pdf', 'e-pdf']]) {
      const { token } = await mintAndRegister(db, { key, etag });
      const res = await sharePublicOnRequest({
        request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?inline=1`),
        env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
        params: { token },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('Content-Disposition') || '', /^attachment;/);
      assert.equal(res.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox; frame-ancestors 'none'");
    }
  });

  it('returns scriptless error pages for 403/404/410/503 and empty body on HEAD errors', async () => {
    const bucket = makeMemoryBucket({
      'doc.pdf': { bytes: encoder.encode('v1'), etag: 'etag-v1' },
    });
    const db = makeMemoryD1();
    const { token } = await mintAndRegister(db, { key: 'doc.pdf', etag: 'etag-v1' });

    // Missing DB binding -> 503
    const noDbRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(noDbRes.status, 503);

    // Invalid token -> 403 scriptless HTML
    const badRes = await sharePublicOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/s/invalid-token'),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: 'invalid-token' },
    });
    assert.equal(badRes.status, 403);
    assert.equal(badRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal((badRes.headers.get('Content-Security-Policy') || '').includes('script-src'), false);
    assert.equal((await badRes.text()).includes('分享链接无效'), true);

    // Overwrite file -> 410
    bucket.map.set('doc.pdf', { bytes: encoder.encode('v2'), etag: 'etag-v2' });
    const overwrittenRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(overwrittenRes.status, 410);

    const overwrittenHead = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(overwrittenHead.status, 410);
    assert.equal(await overwrittenHead.text(), '');

    // Delete file -> 404
    bucket.map.delete('doc.pdf');
    const deletedRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(deletedRes.status, 404);
  });
});

describe('share audit regressions', () => {
  it('enforces canonical Base64URL, compact v3 tokens for 1024B key, v2 backward compatibility, and rejects tampered D1 row', async () => {
    const { computeShareKeyHash } = await import('../functions/api/_utils.js');
    const quotedKey = 'a"'.repeat(512);
    assert.equal(encoder.encode(quotedKey).byteLength, 1024);
    const { token } = await signShareToken({ key: quotedKey, etag: 'e-long' }, TEST_ENV, 3600);
    // v3 hashes (key, etag) so even 1024B keys produce a short privacy-preserving token
    assert.ok(token.length > 80 && token.length < 256);
    const verified = await verifyShareToken(token, TEST_ENV);
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.version, 3);
    assert.equal(verified.payload.keyHash, await computeShareKeyHash(quotedKey, 'e-long'));

    // Legacy v2 share token remains 100% backward compatible end-to-end
    const legacyId = 'LegacyV2ShareId123456';
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const legacyPayload = Buffer.from(
      JSON.stringify({ v: 2, p: 'share', j: legacyId, k: 'legacy/v2.txt', e: 'etag-v2', exp }),
      'utf8'
    ).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const rawShareKey = await crypto.subtle.digest(
      'SHA-256',
      encoder.encode(`enwaycloud-share-v1:${TEST_ENV.SESSION_SECRET}:${TEST_ENV.DRIVE_PASSWORD}`)
    );
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      rawShareKey,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', keyMaterial, encoder.encode(legacyPayload));
    const legacySig = Buffer.from(sigBuf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const legacyV2Token = `${legacyPayload}.${legacySig}`;

    const legacyVerified = await verifyShareToken(legacyV2Token, TEST_ENV);
    assert.equal(legacyVerified.ok, true);
    assert.equal(legacyVerified.payload.version, 2);
    assert.equal(legacyVerified.payload.key, 'legacy/v2.txt');

    const bucket = makeMemoryBucket({
      'legacy/v2.txt': { bytes: encoder.encode('legacy-ok'), etag: 'etag-v2' },
      'v3/secret.txt': { bytes: encoder.encode('v3-ok'), etag: 'etag-v3' },
    });
    const db = makeMemoryD1();
    db.rows.set(legacyId, {
      id: legacyId,
      token: legacyV2Token,
      object_key: 'legacy/v2.txt',
      etag: '"etag-v2"',
      file_size: 9,
      ttl_seconds: 3600,
      created_at: Math.floor(Date.now() / 1000),
      expires_at: exp,
      revoked_at: null,
      download_count: 0,
      last_downloaded_at: null,
    });
    const legacyDlRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${legacyV2Token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: legacyV2Token },
    });
    assert.equal(legacyDlRes.status, 200);
    assert.equal(await legacyDlRes.text(), 'legacy-ok');

    // v3 token rejects tampered D1 object_key (keyHash mismatch -> 403)
    const v3Minted = await mintAndRegister(db, { key: 'v3/secret.txt', etag: 'etag-v3', size: 5 });
    db.rows.get(v3Minted.id).object_key = 'legacy/v2.txt';
    const tamperedRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${v3Minted.token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: v3Minted.token },
    });
    assert.equal(tamperedRes.status, 403);

    const [p, s] = token.split('.');
    assert.deepEqual(await verifyShareToken(`${p}.${s}=`, TEST_ENV), { ok: false, reason: 'invalid' });
    assert.deepEqual(await verifyShareToken(`${p}. ${s}`, TEST_ENV), { ok: false, reason: 'invalid' });
    assert.deepEqual(await verifyShareToken(`${p}+.${s}`, TEST_ENV), { ok: false, reason: 'invalid' });
    assert.deepEqual(await verifyShareToken(`${p}/${s}`, TEST_ENV), { ok: false, reason: 'invalid' });

    assert.equal(isExactEtagMatch('*', 'etag-1'), false);
    assert.equal(isExactEtagMatch('etag-1, etag-2', 'etag-1'), false);
    assert.equal(isExactEtagMatch('etag-1', '"etag-1"'), true);
    assert.equal(isExactEtagMatch('etag-1', 'etag-2'), false);
  });

  it('blocks ALLOW_PUBLIC_ACCESS share operations and caps chunked JSON bodies without Content-Length', async () => {
    const bucket = makeMemoryBucket({
      'docs/hello.txt': { bytes: encoder.encode('hello'), etag: 'e1' },
    });
    const db = makeMemoryD1();

    const pubRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt' }),
      }),
      env: { ALLOW_PUBLIC_ACCESS: 'true', SESSION_SECRET: 's', R2_BUCKET: bucket, DB: db },
    });
    assert.equal(pubRes.status, 403);

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"key":"' + 'x'.repeat(20 * 1024) + '"}'));
        controller.close();
      },
    });
    const bigRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: stream,
        duplex: 'half',
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
    });
    assert.equal(bigRes.status, 413);
  });

  it('validates spoofed MIME fallback, encodes RFC 5987 chars, handles 0-byte Range 416, and enforces strict RFC 9110 If-Range', async () => {
    assert.equal(inferContentType('noext', { contentType: 'text/html\r\nX-Evil: 1' }), 'application/octet-stream');
    assert.equal(inferContentType('feed.rss', {}), 'application/rss+xml');

    let headCalls = 0;
    const uploaded = new Date('2026-12-27T00:00:00Z');
    const fileKey = 'report (final)*1.pdf';
    const bucket = makeMemoryBucket({
      [fileKey]: { bytes: encoder.encode('0123456789'), etag: 'etag-pdf', uploaded },
      'empty.txt': { bytes: new Uint8Array(0), etag: 'etag-empty', uploaded },
    });
    const db = makeMemoryD1();
    const origHead = bucket.head.bind(bucket);
    bucket.head = async k => {
      headCalls++;
      return origHead(k);
    };
    const origHeadWrapped = bucket.head;

    const { token } = await mintAndRegister(db, { key: fileKey, etag: 'etag-pdf', size: 10 });
    const { token: emptyToken } = await mintAndRegister(db, { key: 'empty.txt', etag: 'etag-empty', size: 0 });

    // HEAD Range 206 + RFC 5987 encoding of '()*
    const dlHead = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'HEAD',
        headers: { Range: 'bytes=2-5' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(dlHead.status, 206);
    assert.equal(dlHead.headers.get('Content-Range'), 'bytes 2-5/10');
    assert.equal(dlHead.headers.get('Content-Length'), '4');
    assert.match(dlHead.headers.get('Content-Disposition') || '', /filename\*=UTF-8''report%20%28final%29%2A1\.pdf/);

    // 0-byte file Range -> 416 bytes */0
    const zeroRange = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${emptyToken}`, {
        headers: { Range: 'bytes=0-0' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token: emptyToken },
    });
    assert.equal(zeroRange.status, 416);
    assert.equal(zeroRange.headers.get('Content-Range'), 'bytes */0');

    // If-Range without Range skips extra head()
    headCalls = 0;
    const noRangeRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { 'If-Range': '"etag-pdf"' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(noRangeRes.status, 200);
    assert.equal(headCalls, 0);

    // Stale, future, loose JS date, and blank If-Range all downgrade to 200
    for (const badIfRange of ['"stale-etag"', 'Wed, 01 Jan 2099 00:00:00 GMT', '2099', '   ']) {
      const res = await sharePublicOnRequest({
        request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
          headers: { Range: 'bytes=0-3', 'If-Range': badIfRange },
        }),
        env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
        params: { token },
      });
      assert.equal(res.status, 200, `expected 200 for If-Range=${JSON.stringify(badIfRange)}`);
    }

    // Exact IMF-fixdate match returns 206
    const exactDateRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { Range: 'bytes=0-3', 'If-Range': uploaded.toUTCString() },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(exactDateRes.status, 206);
    assert.equal(await exactDateRes.text(), '0123');

    // Strong If-Range against weak current httpEtag downgrades to 200
    bucket.head = async k => {
      const h = await origHeadWrapped(k);
      return h ? { ...h, httpEtag: 'W/"etag-pdf"' } : null;
    };
    const weakRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { Range: 'bytes=0-3', 'If-Range': '"etag-pdf"' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket, DB: db },
      params: { token },
    });
    assert.equal(weakRes.status, 200);
  });
});
