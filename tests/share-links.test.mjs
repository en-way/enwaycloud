import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  signShareToken,
  verifyShareToken,
  signSessionToken,
  verifySessionToken,
  isExactEtagMatch,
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
      await verifyShareToken(`${'a'.repeat(4097)}.sig`, TEST_ENV),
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

  it('mints a single direct-download shareUrl bound to authoritative R2 head ETag', async () => {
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
    assert.equal(data.shareUrl.includes('?dl='), false);
    assert.equal('downloadUrl' in data, false);
    assert.equal('downloadPath' in data, false);
  });
});

describe('GET/HEAD /s/[token] direct download', () => {
  it('downloads directly on GET, probes cleanly on HEAD, enforces attachment + sandbox CSP + X-Robots-Tag, and handles Range 206', async () => {
    const xssKey = 'files/<img src=x onerror=alert(1)>.txt';
    const content = encoder.encode('0123456789ABCDEF');
    const bucket = makeMemoryBucket({
      [xssKey]: { bytes: content, etag: 'e-xss' },
    });
    const { token } = await signShareToken({ key: xssKey, etag: 'e-xss' }, TEST_ENV, 3600);

    // HEAD returns download headers with no body
    const headRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Length'), '16');
    assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(headRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.match(headRes.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(await headRes.text(), '');

    // Direct GET downloads file immediately
    const dlRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(dlRes.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(dlRes.headers.get('Cache-Control'), 'private, no-store');
    assert.match(dlRes.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.equal(dlRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
    assert.equal(await dlRes.text(), '0123456789ABCDEF');

    // Range 206
    const rangeRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { Range: 'bytes=4-7' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 4-7/16');
    assert.equal(await rangeRes.text(), '4567');
  });

  it('forces attachment and sandbox CSP on SVG/HTML/PDF', async () => {
    const bucket = makeMemoryBucket({
      'evil.svg': { bytes: encoder.encode('<svg onload=alert(1)>'), etag: 'e-svg' },
      'doc.pdf': { bytes: encoder.encode('%PDF-1.4'), etag: 'e-pdf' },
    });
    for (const [key, etag] of [['evil.svg', 'e-svg'], ['doc.pdf', 'e-pdf']]) {
      const { token } = await signShareToken({ key, etag }, TEST_ENV, 3600);
      const res = await sharePublicOnRequest({
        request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?inline=1`),
        env: { ...TEST_ENV, R2_BUCKET: bucket },
        params: { token },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('Content-Disposition') || '', /^attachment;/);
      assert.equal(res.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
    }
  });

  it('returns scriptless error pages for 403/404/410/503 and empty body on HEAD errors', async () => {
    const bucket = makeMemoryBucket({
      'doc.pdf': { bytes: encoder.encode('v1'), etag: 'etag-v1' },
    });
    const { token } = await signShareToken({ key: 'doc.pdf', etag: 'etag-v1' }, TEST_ENV, 3600);

    // Invalid token -> 403 scriptless HTML
    const badRes = await sharePublicOnRequest({
      request: new Request('https://enwaycloud.0000075.xyz/s/invalid-token'),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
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
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(overwrittenRes.status, 410);

    const overwrittenHead = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(overwrittenHead.status, 410);
    assert.equal(await overwrittenHead.text(), '');

    // Delete file -> 404
    bucket.map.delete('doc.pdf');
    const deletedRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(deletedRes.status, 404);
  });
});

describe('share audit regressions', () => {
  it('enforces canonical Base64URL, supports 1024B quoted key, and rejects wildcard ETag matching', async () => {
    const quotedKey = 'a"'.repeat(512);
    assert.equal(encoder.encode(quotedKey).byteLength, 1024);
    const { token } = await signShareToken({ key: quotedKey, etag: 'e-long' }, TEST_ENV, 3600);
    assert.ok(token.length > 2048 && token.length <= 4096);
    const verified = await verifyShareToken(token, TEST_ENV);
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.key, quotedKey);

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

  it('blocks ALLOW_PUBLIC_ACCESS share minting and caps chunked JSON bodies without Content-Length', async () => {
    const bucket = makeMemoryBucket({
      'docs/hello.txt': { bytes: encoder.encode('hello'), etag: 'e1' },
    });

    const pubRes = await shareApiOnRequest({
      request: new Request('https://drive.example.com/api/share', {
        method: 'POST',
        body: JSON.stringify({ key: 'docs/hello.txt' }),
      }),
      env: { ALLOW_PUBLIC_ACCESS: 'true', SESSION_SECRET: 's', R2_BUCKET: bucket },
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
      env: { ...TEST_ENV, R2_BUCKET: bucket },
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
    const origHead = bucket.head.bind(bucket);
    bucket.head = async k => {
      headCalls++;
      return origHead(k);
    };
    const origHeadWrapped = bucket.head;

    const { token } = await signShareToken({ key: fileKey, etag: 'etag-pdf' }, TEST_ENV, 3600);
    const { token: emptyToken } = await signShareToken({ key: 'empty.txt', etag: 'etag-empty' }, TEST_ENV, 3600);

    // HEAD Range 206 + RFC 5987 encoding of '()*
    const dlHead = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        method: 'HEAD',
        headers: { Range: 'bytes=2-5' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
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
      env: { ...TEST_ENV, R2_BUCKET: bucket },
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
      env: { ...TEST_ENV, R2_BUCKET: bucket },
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
        env: { ...TEST_ENV, R2_BUCKET: bucket },
        params: { token },
      });
      assert.equal(res.status, 200, `expected 200 for If-Range=${JSON.stringify(badIfRange)}`);
    }

    // Exact IMF-fixdate match returns 206
    const exactDateRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, {
        headers: { Range: 'bytes=0-3', 'If-Range': uploaded.toUTCString() },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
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
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(weakRes.status, 200);
  });
});
