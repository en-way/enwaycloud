import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  signShareToken,
  verifyShareToken,
  signSessionToken,
  verifySessionToken,
} from '../functions/api/_utils.js';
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

const TEST_ENV = {
  DRIVE_PASSWORD: 'test-password-123',
  SESSION_SECRET: 'test-session-secret-xyz',
};

describe('share token signing, verification & domain separation', () => {
  it('round-trips valid share token and rejects tampering and expiration', async () => {
    const { token, exp } = await signShareToken({ key: 'docs/a.pdf', etag: '"etag-1"' }, TEST_ENV, 3600);
    assert.ok(exp > Math.floor(Date.now() / 1000));
    const ok = await verifyShareToken(token, TEST_ENV);
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.key, 'docs/a.pdf');
    assert.equal(ok.payload.etag, 'etag-1');

    // Tamper signature
    const badSig = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    assert.deepEqual(await verifyShareToken(badSig, TEST_ENV), { ok: false, reason: 'invalid' });

    // Rotating password invalidates existing share tokens
    assert.deepEqual(
      await verifyShareToken(token, { ...TEST_ENV, DRIVE_PASSWORD: 'rotated-password' }),
      { ok: false, reason: 'invalid' }
    );

    // Expired token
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

describe('POST /api/share', () => {
  it('validates method, missing secret, directory key, TTL bounds, and missing file', async () => {
    const bucket = makeMemoryBucket({
      'docs/hello.txt': { bytes: encoder.encode('hello world'), etag: 'etag-hello' },
    });

    const getRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', { method: 'GET' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(getRes.status, 405);

    const noSecretRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt' }),
      }),
      env: { R2_BUCKET: bucket },
    });
    assert.equal(noSecretRes.status, 503);

    const dirRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(dirRes.status, 400);

    const badTtlRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt', ttlSeconds: 31 * 86400 }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(badTtlRes.status, 400);

    const strTtlRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt', ttlSeconds: '3600' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(strTtlRes.status, 400);

    assert.deepEqual(
      await verifyShareToken(`${'a'.repeat(2049)}.sig`, TEST_ENV),
      { ok: false, reason: 'invalid' }
    );

    const missingRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/missing.txt' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(missingRes.status, 404);
  });

  it('mints shareUrl and downloadUrl bound to authoritative R2 head ETag', async () => {
    const bucket = makeMemoryBucket({
      'docs/hello.txt': { bytes: encoder.encode('hello world'), etag: 'auth-etag' },
    });
    const res = await shareApiOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/hello.txt', ttlSeconds: 3600, etag: 'spoofed-etag' }),
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.etag, '"auth-etag"');
    assert.ok(data.shareUrl.startsWith('https://enwaycloud.0000075.xyz/s/'));
    assert.equal(data.downloadUrl, `${data.shareUrl}?dl=1`);
  });
});

describe('GET/HEAD /s/[token]', () => {
  it('renders XSS-safe landing page with nonce CSP and handles download, HEAD, and Range 206', async () => {
    const xssKey = 'files/<img src=x onerror=alert(1)>.txt';
    const content = encoder.encode('0123456789ABCDEF');
    const bucket = makeMemoryBucket({
      [xssKey]: { bytes: content, etag: 'e-xss' },
    });
    const { token } = await signShareToken({ key: xssKey, etag: 'e-xss' }, TEST_ENV, 3600);

    // Landing page
    const pageRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('Content-Security-Policy') || '', /script-src 'nonce-/);
    assert.equal(pageRes.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(pageRes.headers.get('Cache-Control'), 'private, no-store');
    const html = await pageRes.text();
    assert.equal(html.includes('<img src=x'), false);
    assert.equal(html.includes('&lt;img src=x onerror=alert(1)&gt;.txt'), true);
    assert.equal(html.includes('?dl=1'), true);
    assert.equal(html.includes('&amp;inline=1'), true);

    // HEAD probe
    const headRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Length'), '16');
    assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(await headRes.text(), '');

    // Direct download
    const dlRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(dlRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
    assert.equal(await dlRes.text(), '0123456789ABCDEF');

    // Range 206
    const rangeRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
        headers: { Range: 'bytes=4-7' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 4-7/16');
    assert.equal(await rangeRes.text(), '4567');
  });

  it('forces attachment and sandbox CSP on dangerous HTML/SVG even when inline=1', async () => {
    const bucket = makeMemoryBucket({
      'evil.svg': { bytes: encoder.encode('<svg onload=alert(1)>'), etag: 'e-svg' },
    });
    const { token } = await signShareToken({ key: 'evil.svg', etag: 'e-svg' }, TEST_ENV, 3600);

    const pageRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal((await pageRes.text()).includes('在线预览'), false);

    const inlineRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1&inline=1`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(inlineRes.status, 200);
    assert.match(inlineRes.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(inlineRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
  });

  it('returns 410 when file ETag changed (overwritten) and 404 when deleted', async () => {
    const bucket = makeMemoryBucket({
      'doc.pdf': { bytes: encoder.encode('v1'), etag: 'etag-v1' },
    });
    const { token } = await signShareToken({ key: 'doc.pdf', etag: 'etag-v1' }, TEST_ENV, 3600);

    // Overwrite file -> new ETag
    bucket.map.set('doc.pdf', { bytes: encoder.encode('v2'), etag: 'etag-v2' });
    const overwrittenPage = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(overwrittenPage.status, 410);

    const overwrittenDl = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(overwrittenDl.status, 410);

    // Delete file -> 404
    bucket.map.delete('doc.pdf');
    const deletedRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(deletedRes.status, 404);
  });
});
