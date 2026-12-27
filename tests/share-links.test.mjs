import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  signShareToken,
  verifyShareToken,
  signSessionToken,
  verifySessionToken,
  isExactEtagMatch,
} from '../functions/api/_utils.js';
import {
  inferContentType,
  isSafeInlinePreviewMime,
} from '../functions/api/_file/mime.js';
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

describe('PR #3 pre-release audit regressions', () => {
  it('enforces canonical Base64URL, supports 1024B quoted key, and rejects wildcard ETag matching', async () => {
    // 1. 1024-byte key full of quotes expands > 2048 chars when JSON-escaped; must round-trip under 4096 cap
    const quotedKey = 'a"'.repeat(512);
    assert.equal(encoder.encode(quotedKey).byteLength, 1024);
    const { token } = await signShareToken({ key: quotedKey, etag: 'e-long' }, TEST_ENV, 3600);
    assert.ok(token.length > 2048 && token.length <= 4096);
    const verified = await verifyShareToken(token, TEST_ENV);
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.key, quotedKey);

    // 2. Non-canonical Base64URL rejected
    const [p, s] = token.split('.');
    assert.deepEqual(await verifyShareToken(`${p}.${s}=`, TEST_ENV), { ok: false, reason: 'invalid' });
    assert.deepEqual(await verifyShareToken(`${p}. ${s}`, TEST_ENV), { ok: false, reason: 'invalid' });
    assert.deepEqual(await verifyShareToken(`${p}+.${s}`, TEST_ENV), { ok: false, reason: 'invalid' });
    assert.deepEqual(await verifyShareToken(`${p}/${s}`, TEST_ENV), { ok: false, reason: 'invalid' });

    // 3. Exact ETag check rejects '*' and comma lists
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

  it('disables PDF inline preview, validates spoofed MIME fallback, and matches HEAD/Range/If-Range/RFC5987', async () => {
    assert.equal(isSafeInlinePreviewMime('application/pdf'), false);
    assert.equal(isSafeInlinePreviewMime('image/png'), true);
    assert.equal(isSafeInlinePreviewMime('image/svg+xml'), false);
    assert.equal(isSafeInlinePreviewMime('image/custom+xml'), false);
    assert.equal(inferContentType('noext', { contentType: 'text/html\r\nX-Evil: 1' }), 'application/octet-stream');
    assert.equal(inferContentType('feed.rss', {}), 'application/rss+xml');

    const fileKey = 'report (final)*1.pdf';
    const bucket = makeMemoryBucket({
      [fileKey]: { bytes: encoder.encode('0123456789'), etag: 'etag-pdf' },
      'empty.txt': { bytes: new Uint8Array(0), etag: 'etag-empty' },
    });
    const { token } = await signShareToken({ key: fileKey, etag: 'etag-pdf' }, TEST_ENV, 3600);
    const { token: emptyToken } = await signShareToken({ key: 'empty.txt', etag: 'etag-empty' }, TEST_ENV, 3600);

    // HEAD without ?dl=1 matches HTML landing headers and includes X-Robots-Tag
    const pageHead = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}`, { method: 'HEAD' }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(pageHead.status, 200);
    assert.equal(pageHead.headers.get('Content-Type'), 'text/html; charset=utf-8');
    assert.equal(pageHead.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(pageHead.headers.get('Content-Disposition'), null);

    // HEAD ?dl=1 supports Range 206 and RFC 5987 encoding of '()*
    const dlHead = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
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

    // PDF inline=1 still forces attachment
    const pdfInline = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1&inline=1`),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(pdfInline.status, 200);
    assert.match(pdfInline.headers.get('Content-Disposition') || '', /^attachment;/);

    // If-Range mismatch downgrades to full 200
    const ifRangeMismatch = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
        headers: { Range: 'bytes=0-3', 'If-Range': '"stale-etag"' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(ifRangeMismatch.status, 200);
    assert.equal(await ifRangeMismatch.text(), '0123456789');

    // 0-byte file Range returns 416 with bytes */0
    const zeroRange = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${emptyToken}?dl=1`, {
        headers: { Range: 'bytes=0-0' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token: emptyToken },
    });
    assert.equal(zeroRange.status, 416);
    assert.equal(zeroRange.headers.get('Content-Range'), 'bytes */0');
  });

  it('enforces strict RFC 9110 If-Range (weak ETag, future/loose dates, blank value) and skips extra head() without Range', async () => {
    let headCalls = 0;
    const uploaded = new Date('2026-12-27T00:00:00Z');
    const bucket = makeMemoryBucket({
      'weak.txt': { bytes: encoder.encode('0123456789'), etag: 'etag-w', uploaded },
    });
    const origHead = bucket.head.bind(bucket);
    bucket.head = async k => {
      headCalls++;
      return origHead(k);
    };
    const origHeadWeak = bucket.head;
    const { token } = await signShareToken({ key: 'weak.txt', etag: 'etag-w' }, TEST_ENV, 3600);

    // 1. If-Range without Range must not perform an extra head()
    const noRangeRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
        headers: { 'If-Range': '"etag-w"' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(noRangeRes.status, 200);
    assert.equal(headCalls, 0);

    // 2. Future HTTP-date, loose JS date string, and empty If-Range all downgrade to 200
    for (const badIfRange of ['Wed, 01 Jan 2099 00:00:00 GMT', '2099', '   ']) {
      const res = await sharePublicOnRequest({
        request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
          headers: { Range: 'bytes=0-3', 'If-Range': badIfRange },
        }),
        env: { ...TEST_ENV, R2_BUCKET: bucket },
        params: { token },
      });
      assert.equal(res.status, 200, `expected 200 for If-Range=${JSON.stringify(badIfRange)}`);
    }

    // 3. Exact IMF-fixdate match returns 206
    const exactDateRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
        headers: { Range: 'bytes=0-3', 'If-Range': uploaded.toUTCString() },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(exactDateRes.status, 206);
    assert.equal(await exactDateRes.text(), '0123');

    // 4. Strong If-Range against weak current httpEtag downgrades to 200
    bucket.head = async k => {
      const h = await origHeadWeak(k);
      return h ? { ...h, httpEtag: 'W/"etag-w"' } : null;
    };
    const weakRes = await sharePublicOnRequest({
      request: new Request(`https://enwaycloud.0000075.xyz/s/${token}?dl=1`, {
        headers: { Range: 'bytes=0-3', 'If-Range': '"etag-w"' },
      }),
      env: { ...TEST_ENV, R2_BUCKET: bucket },
      params: { token },
    });
    assert.equal(weakRes.status, 200);
  });
});
