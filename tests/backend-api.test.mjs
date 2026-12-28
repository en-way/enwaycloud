import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateAndNormalizeKey,
  signSessionToken,
  SESSION_COOKIE_NAME,
} from '../functions/api/_utils.js';
import { onRequest as middlewareOnRequest } from '../functions/api/_middleware.js';
import { normalizeIpForRateLimit, onRequestPost as authPost } from '../functions/api/auth.js';
import { onRequestGet as filesGet } from '../functions/api/files.js';
import { onRequest as fileOnRequest, inferContentType, MIME_MAP } from '../functions/api/file.js';

function createMemoryCache() {
  const store = new Map();
  return {
    store,
    async match(req) {
      const url = typeof req === 'string' ? req : req.url;
      const entry = store.get(url);
      if (!entry) return undefined;
      const rangeHeader = req instanceof Request ? req.headers.get('Range') : null;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (m) {
          const fullBytes = new Uint8Array(entry.body);
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), fullBytes.length - 1) : fullBytes.length - 1;
          const slice = fullBytes.slice(start, end + 1);
          const headers = new Headers(entry.headers);
          headers.set('Content-Range', `bytes ${start}-${end}/${fullBytes.length}`);
          headers.set('Content-Length', String(slice.byteLength));
          return new Response(slice, { status: 206, headers });
        }
      }
      return new Response(entry.body.slice(0), {
        status: entry.status,
        headers: new Headers(entry.headers),
      });
    },
    async put(req, res) {
      const url = typeof req === 'string' ? req : req.url;
      const buf = new Uint8Array(await res.arrayBuffer());
      store.set(url, {
        status: res.status,
        headers: new Headers(res.headers),
        body: buf,
      });
    },
    async delete(req) {
      const url = typeof req === 'string' ? req : req.url;
      return store.delete(url);
    },
  };
}

function createMemoryBucket(initial = {}) {
  const map = new Map();
  const encoder = new TextEncoder();
  const stats = { get: 0, put: 0, head: 0, delete: 0, list: 0 };

  for (const [k, v] of Object.entries(initial)) {
    const bytes = typeof v === 'string' ? encoder.encode(v) : (v.bytes || encoder.encode(v.body || ''));
    map.set(k, {
      bytes,
      etag: v.etag || `"etag-${k}"`,
      uploaded: new Date('2026-12-01T00:00:00Z'),
      httpMetadata: v.httpMetadata || {},
      customMetadata: v.customMetadata || {},
    });
  }

  function makeObj(key, item, withBody = true) {
    return {
      key,
      size: item.bytes.byteLength,
      etag: item.etag,
      httpEtag: item.etag,
      uploaded: item.uploaded,
      httpMetadata: item.httpMetadata,
      customMetadata: item.customMetadata,
      ...(withBody ? {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(item.bytes.slice(0));
            controller.close();
          },
        }),
      } : {}),
    };
  }

  return {
    map,
    stats,
    async head(key) {
      stats.head++;
      const item = map.get(key);
      return item ? makeObj(key, item, false) : null;
    },
    async get(key) {
      stats.get++;
      const item = map.get(key);
      return item ? makeObj(key, item, true) : null;
    },
    async put(key, body, opts = {}) {
      stats.put++;
      if (opts?.onlyIf?.etagDoesNotMatch === '*' && map.has(key)) {
        return null;
      }
      let bytes;
      if (body instanceof ReadableStream) {
        const buf = await new Response(body).arrayBuffer();
        bytes = new Uint8Array(buf);
      } else if (body instanceof Uint8Array) {
        bytes = body.slice(0);
      } else if (typeof body === 'string') {
        bytes = encoder.encode(body);
      } else {
        bytes = new Uint8Array(0);
      }
      const next = {
        bytes,
        etag: `"etag-${key}-${stats.put}"`,
        uploaded: new Date('2026-12-02T00:00:00Z'),
        httpMetadata: opts.httpMetadata || {},
        customMetadata: opts.customMetadata || {},
      };
      map.set(key, next);
      return makeObj(key, next, false);
    },
    async delete(keys) {
      stats.delete++;
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) map.delete(k);
    },
    async list({ prefix = '', delimiter, cursor, limit = 1000 } = {}) {
      stats.list++;
      const matched = Array.from(map.keys())
        .filter(k => k.startsWith(prefix))
        .sort();
      const start = cursor ? Number(cursor) : 0;
      const slice = matched.slice(start, start + limit);
      const nextIdx = start + slice.length;
      const truncated = nextIdx < matched.length;
      const objects = [];
      const prefixSet = new Set();
      for (const k of slice) {
        if (delimiter) {
          const rest = k.slice(prefix.length);
          const idx = rest.indexOf(delimiter);
          if (idx >= 0) {
            prefixSet.add(prefix + rest.slice(0, idx + 1));
            continue;
          }
        }
        const item = map.get(k);
        objects.push({
          key: k,
          size: item.bytes.byteLength,
          etag: item.etag,
          uploaded: item.uploaded,
          httpMetadata: item.httpMetadata,
        });
      }
      return {
        objects,
        delimitedPrefixes: Array.from(prefixSet),
        truncated,
        cursor: truncated ? String(nextIdx) : undefined,
      };
    },
    resumeMultipartUpload() {
      return {
        async complete(parts) {
          return { etag: `"mp-${parts.length}"` };
        },
        async abort() {},
        async uploadPart(partNumber) {
          return { partNumber, etag: `"p-${partNumber}"` };
        },
      };
    },
  };
}

function makeContext(request, env, next) {
  const pending = [];
  return {
    request,
    env,
    data: {},
    next,
    waitUntil(p) { pending.push(p); },
    async flush() { await Promise.all(pending); },
  };
}

describe('validateAndNormalizeKey', () => {
  it('accepts normal files, Chinese names, and dotfiles', () => {
    assert.deepEqual(validateAndNormalizeKey('docs/测试 文件.pdf'), { ok: true, key: 'docs/测试 文件.pdf' });
    assert.deepEqual(validateAndNormalizeKey('.gitignore', { allowDir: false }), { ok: true, key: '.gitignore' });
    assert.deepEqual(validateAndNormalizeKey('a//b/c/', { requireDir: true }), { ok: true, key: 'a/b/c/' });
  });

  it('rejects path traversal, control chars, dir mismatch, and >1024 byte keys', () => {
    assert.equal(validateAndNormalizeKey('a/../secret.txt').ok, false);
    assert.equal(validateAndNormalizeKey('a/./b.txt').ok, false);
    assert.equal(validateAndNormalizeKey('bad\x00name.txt').ok, false);
    assert.equal(validateAndNormalizeKey('folder/', { allowDir: false }).ok, false);
    assert.equal(validateAndNormalizeKey('a'.repeat(1025)).ok, false);
  });
});

describe('middleware security headers & Fail-Closed', () => {
  it('returns 503 with HSTS, X-Request-Id, and default CSP when DRIVE_PASSWORD is missing', async () => {
    const req = new Request('https://drive.example.com/api/files');
    const ctx = makeContext(req, {}, async () => new Response('ok'));
    const res = await middlewareOnRequest(ctx);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
    assert.equal(res.headers.get('Content-Security-Policy'), "default-src 'none'; frame-ancestors 'none'");
    assert.ok(res.headers.get('X-Request-Id'));
  });

  it('preserves downstream sandbox CSP from file endpoint', async () => {
    const env = { DRIVE_PASSWORD: 'secret' };
    const token = await signSessionToken(env);
    const req = new Request('https://drive.example.com/api/file?key=a.txt', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}` },
    });
    const ctx = makeContext(req, env, async () => new Response('hello', {
      headers: { 'Content-Security-Policy': "default-src 'none'; sandbox" },
    }));
    const res = await middlewareOnRequest(ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
  });
});

describe('auth.js IPv6 /64 normalization & empty password counting', () => {
  let prevCaches;
  beforeEach(() => {
    prevCaches = globalThis.caches;
    globalThis.caches = { default: createMemoryCache() };
  });
  afterEach(() => {
    globalThis.caches = prevCaches;
  });

  it('normalizes different IPv6 interface IDs in the same /64 prefix and handles edge cases', () => {
    const a = normalizeIpForRateLimit('2001:db8:abcd:12::1');
    const b = normalizeIpForRateLimit('2001:0db8:abcd:0012:ffff:1111:2222:3333');
    assert.equal(a, b);
    assert.equal(a, '2001:0db8:abcd:0012::/64');
    assert.equal(normalizeIpForRateLimit('1.2.3.4:8080'), '1.2.3.4');
    assert.equal(normalizeIpForRateLimit('fe80::1%eth0'), 'fe80:0000:0000:0000::/64');
    assert.equal(normalizeIpForRateLimit('2001:db8::1::2'), '2001:db8::1::2');
  });

  it('counts empty password attempts toward 429 lockout', async () => {
    const env = { DRIVE_PASSWORD: 'secret', DISABLE_AUTH_DELAY: 'true' };
    let lastRes;
    for (let i = 0; i < 8; i++) {
      const req = new Request('https://drive.example.com/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '2001:db8:1:2::' + i },
        body: JSON.stringify({ password: '' }),
      });
      lastRes = await authPost(makeContext(req, env));
    }
    assert.equal(lastRes.status, 429);
  });
});

describe('files.js & file.js data safety and Range cache', () => {
  let prevCaches;
  let cache;
  beforeEach(() => {
    prevCaches = globalThis.caches;
    cache = createMemoryCache();
    globalThis.caches = { default: cache };
  });
  afterEach(() => {
    globalThis.caches = prevCaches;
  });

  it('omits empty httpMetadata from /api/files responses', async () => {
    const bucket = createMemoryBucket({ 'docs/a.txt': 'hello' });
    const req = new Request('https://drive.example.com/api/files?all=1');
    const ctx = makeContext(req, { R2_BUCKET: bucket });
    const res = await filesGet(ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal('httpMetadata' in json.objects[0], false);
  });

  it('prefers extension whitelist over poisoned httpMetadata.contentType on GET', () => {
    assert.equal(inferContentType('photo.jpg', { contentType: 'text/html' }), 'image/jpeg');
    assert.ok(MIME_MAP.tsx);
    assert.ok(MIME_MAP.sql);
  });

  it('serves Range requests from caches.default without hitting R2 again', async () => {
    const bucket = createMemoryBucket({ 'docs/big.pdf': '0123456789abcdef' });
    const env = { R2_BUCKET: bucket };
    const ctx1 = makeContext(new Request('https://drive.example.com/api/file?key=docs/big.pdf'), env);
    const res1 = await fileOnRequest(ctx1);
    assert.equal(await res1.text(), '0123456789abcdef');
    await ctx1.flush();
    assert.equal(bucket.stats.get, 1);

    const ctx2 = makeContext(
      new Request('https://drive.example.com/api/file?key=docs/big.pdf', {
        headers: { Range: 'bytes=0-3' },
      }),
      env
    );
    const res2 = await fileOnRequest(ctx2);
    assert.equal(res2.status, 206);
    assert.equal(await res2.text(), '0123');
    assert.equal(bucket.stats.get, 1);

    const ctx3 = makeContext(
      new Request('https://drive.example.com/api/file?key=docs/big.pdf', {
        headers: { Range: 'bytes=0-3', 'If-Range': '"old-etag"' },
      }),
      env
    );
    const res3 = await fileOnRequest(ctx3);
    assert.equal(res3.status, 200);
    assert.equal(bucket.stats.get, 2);
  });

  it('rejects batchDelete with >1000 keys instead of silently truncating', async () => {
    const bucket = createMemoryBucket();
    const keys = Array.from({ length: 1001 }, (_, i) => `f/${i}.txt`);
    const req = new Request('https://drive.example.com/api/file?action=batchDelete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    const res = await fileOnRequest(makeContext(req, { R2_BUCKET: bucket }));
    assert.equal(res.status, 400);
  });

  it('rejects cross-swap move when overwrite=true and deletes copied sources even when an item fails', async () => {
    const bucket = createMemoryBucket({ 'a.txt': 'AAA', 'b.txt': 'BBB' });
    // 1. Cross-swap guard
    const swapReq = new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        overwrite: true,
        items: [{ from: 'a.txt', to: 'b.txt' }, { from: 'b.txt', to: 'a.txt' }],
      }),
    });
    const swapRes = await fileOnRequest(makeContext(swapReq, { R2_BUCKET: bucket }));
    assert.equal(swapRes.status, 400);

    // 2. Partial failure still deletes already-copied source key
    const origPut = bucket.put.bind(bucket);
    bucket.put = async (k, body, opts) => {
      if (k === 'b2.txt') throw new Error('simulated R2 error');
      return origPut(k, body, opts);
    };
    const moveReq = new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ from: 'a.txt', to: 'a2.txt' }, { from: 'b.txt', to: 'b2.txt' }],
      }),
    });
    const ctx = makeContext(moveReq, { R2_BUCKET: bucket });
    const moveRes = await fileOnRequest(ctx);
    await ctx.flush();
    assert.equal(moveRes.status, 200);
    const json = await moveRes.json();
    assert.equal(json.movedCount, 1);
    assert.equal(json.failedCount, 1);
    assert.equal(bucket.map.has('a.txt'), false);
    assert.equal(bucket.map.has('a2.txt'), true);
    assert.equal(bucket.map.has('b.txt'), true);
  });

  it('rejects concurrent overwrite conflict when onlyIf returns null', async () => {
    const bucket = createMemoryBucket({ 'src.txt': 'SRC' });
    bucket.head = async () => null; // simulate race after head
    bucket.map.set('dst.txt', {
      bytes: new TextEncoder().encode('DST'),
      etag: '"dst"',
      uploaded: new Date(),
      httpMetadata: {},
      customMetadata: {},
    });
    const req = new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'src.txt', to: 'dst.txt' }] }),
    });
    const res = await fileOnRequest(makeContext(req, { R2_BUCKET: bucket }));
    assert.equal(res.status, 409);
    assert.equal(bucket.map.has('src.txt'), true);
  });

  it('rejects duplicate partNumber in completeMultipart', async () => {
    const bucket = createMemoryBucket();
    const req = new Request('https://drive.example.com/api/file?key=big.bin&action=completeMultipart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadId: 'u1',
        parts: [
          { partNumber: 1, etag: 'e1' },
          { partNumber: 1, etag: 'e2' },
        ],
      }),
    });
    const res = await fileOnRequest(makeContext(req, { R2_BUCKET: bucket }));
    assert.equal(res.status, 400);
  });

  it('returns 404 NO_SUCH_UPLOAD when multipart upload session expired', async () => {
    const bucket = createMemoryBucket();
    bucket.resumeMultipartUpload = () => ({
      uploadPart: async () => { throw new Error('NoSuchUpload: upload expired'); },
      complete: async () => { throw new Error('NoSuchUpload: upload expired'); },
    });

    const partReq = new Request('https://drive.example.com/api/file?key=big.bin&action=uploadPart&uploadId=expired-id&partNumber=1', {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3]),
    });
    const partRes = await fileOnRequest(makeContext(partReq, { R2_BUCKET: bucket }));
    assert.equal(partRes.status, 404);
    assert.equal((await partRes.json()).code, 'NO_SUCH_UPLOAD');

    const compReq = new Request('https://drive.example.com/api/file?key=big.bin&action=completeMultipart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: 'expired-id', parts: [{ partNumber: 1, etag: 'e1' }] }),
    });
    const compRes = await fileOnRequest(makeContext(compReq, { R2_BUCKET: bucket }));
    assert.equal(compRes.status, 404);
    assert.equal((await compRes.json()).code, 'NO_SUCH_UPLOAD');
  });

  it('preserves httpMetadata.contentType when moving extensionless files and caps purgeEdgeCache deletes', async () => {
    const bucket = createMemoryBucket();
    await bucket.put('blob-a', 'PDFDATA', { httpMetadata: { contentType: 'application/pdf' } });
    const moveReq = new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'blob-a', to: 'blob-b' }] }),
    });
    const ctx = makeContext(moveReq, { R2_BUCKET: bucket });
    const moveRes = await fileOnRequest(ctx);
    await ctx.flush();
    assert.equal(moveRes.status, 200);
    const moved = await bucket.head('blob-b');
    assert.equal(moved.httpMetadata?.contentType, 'application/pdf');

    // Verify purgeEdgeCache caps file-URL deletes while keeping ?all=1 and parent directory purges
    const deletedUrls = [];
    const origDelete = cache.delete.bind(cache);
    cache.delete = async req => {
      deletedUrls.push(req.url);
      return origDelete(req);
    };
    const manyKeys = Array.from({ length: 40 }, (_, i) => `dir/item-${i}.txt`);
    const delReq = new Request('https://drive.example.com/api/file?action=batchDelete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: manyKeys }),
    });
    const delCtx = makeContext(delReq, { R2_BUCKET: bucket });
    const delRes = await fileOnRequest(delCtx);
    await delCtx.flush();
    assert.equal(delRes.status, 200);
    assert.ok(deletedUrls.some(u => u.endsWith('/api/files?all=1')));
    assert.ok(deletedUrls.some(u => u.includes('/api/files?prefix=dir%2F')));
    const fileDeletes = deletedUrls.filter(u => u.includes('/api/file?key='));
    assert.ok(fileDeletes.length <= 16, `expected <= 16 file cache deletes, got ${fileDeletes.length}`);
    assert.ok(deletedUrls.length <= 24, `expected <= 24 total cache deletes, got ${deletedUrls.length}`);

    // Many distinct parent directories still stay capped at <= 24 total deletes
    deletedUrls.length = 0;
    const crossDirKeys = Array.from({ length: 30 }, (_, i) => `d${i}/f.txt`);
    const crossCtx = makeContext(new Request('https://drive.example.com/api/file?action=batchDelete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: crossDirKeys }),
    }), { R2_BUCKET: bucket });
    const crossRes = await fileOnRequest(crossCtx);
    await crossCtx.flush();
    assert.equal(crossRes.status, 200);
    assert.ok(deletedUrls.some(u => u.endsWith('/api/files?all=1')));
    assert.ok(deletedUrls.length <= 24, `expected <= 24 total cross-dir cache deletes, got ${deletedUrls.length}`);
  });
});

describe('PR #7 zero-bug backend regressions', () => {
  let cache;

  beforeEach(() => {
    cache = createMemoryCache();
    globalThis.caches = { default: cache };
  });

  afterEach(() => {
    delete globalThis.caches;
  });

  it('keeps public/_headers free of no-cache pollution on /vendor/* and sets form-action self', async () => {
    const fs = await import('node:fs');
    const headersText = fs.readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
    const blocks = new Map();
    let current = null;
    for (const rawLine of headersText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
        current = line;
        blocks.set(current, []);
      } else if (current) {
        blocks.get(current).push(line);
      }
    }
    const globalLines = blocks.get('/*') || [];
    assert.equal(globalLines.some(l => /^Cache-Control:/i.test(l)), false, '/* must not set Cache-Control to avoid comma-concat pollution on /vendor/*');
    assert.ok(globalLines.some(l => /^Content-Security-Policy:/i.test(l) && l.includes("form-action 'self'")), 'CSP must include form-action self');
    assert.ok((blocks.get('/') || []).some(l => /^Cache-Control:\s*no-cache$/i.test(l)));
    assert.ok((blocks.get('/index.html') || []).some(l => /^Cache-Control:\s*no-cache$/i.test(l)));
    assert.ok((blocks.get('/vendor/*') || []).some(l => /immutable/i.test(l)));
  });

  it('returns 412 for failed If-Match/If-Unmodified-Since, downgrades mismatched If-Range to 200, and marks 416 no-store', async () => {
    const bucket = createMemoryBucket({ 'doc.txt': { body: '0123456789', etag: 'abc123' } });
    const origGet = bucket.get.bind(bucket);
    bucket.get = async (key, opts) => {
      const obj = await origGet(key);
      if (!obj) return null;
      const ifMatch = opts?.onlyIf instanceof Headers ? opts.onlyIf.get('If-Match') : null;
      const currentQuoted = obj.etag.startsWith('"') ? obj.etag : `"${obj.etag}"`;
      if (ifMatch && ifMatch !== currentQuoted && ifMatch !== '*') {
        return { key: obj.key, size: obj.size, etag: obj.etag, httpEtag: currentQuoted, uploaded: obj.uploaded, httpMetadata: obj.httpMetadata };
      }
      const rangeHdr = opts?.range instanceof Headers ? opts.range.get('Range') : null;
      if (rangeHdr) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHdr.trim());
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), obj.size - 1) : obj.size - 1;
          if (start >= obj.size || start > end) throw new Error('RangeNotSatisfiable');
          const full = await new Response(obj.body).arrayBuffer();
          const slice = new Uint8Array(full).slice(start, end + 1);
          return {
            ...obj,
            body: new ReadableStream({ start(c) { c.enqueue(slice); c.close(); } }),
            range: { offset: start, length: slice.byteLength },
          };
        }
      }
      return obj;
    };

    const ifMatchRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=doc.txt', {
      headers: { 'If-Match': '"wrong-etag"' },
    }), { R2_BUCKET: bucket }));
    assert.equal(ifMatchRes.status, 412);

    const ifRangeMismatch = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=doc.txt', {
      headers: { Range: 'bytes=0-3', 'If-Range': '"old-etag"' },
    }), { R2_BUCKET: bucket }));
    assert.equal(ifRangeMismatch.status, 200);
    assert.equal(ifRangeMismatch.headers.get('ETag'), '"abc123"');
    assert.equal(await ifRangeMismatch.text(), '0123456789');

    const badRangeRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=doc.txt', {
      headers: { Range: 'bytes=999-1000' },
    }), { R2_BUCKET: bucket }));
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers.get('Cache-Control'), 'private, no-store');
  });

  it('validates empty uploadPart body, sorts completeMultipart parts, and returns 404 on abort NoSuchUpload', async () => {
    const bucket = createMemoryBucket();
    let completedParts = null;
    bucket.resumeMultipartUpload = () => ({
      uploadPart: async () => ({ partNumber: 1, etag: 'e1' }),
      complete: async parts => { completedParts = parts; return { key: 'big.bin', size: 10, etag: 'done' }; },
      abort: async () => { throw new Error('NoSuchUpload: gone'); },
    });

    const emptyPartRes = await fileOnRequest(makeContext(new Request(
      'https://drive.example.com/api/file?key=big.bin&action=uploadPart&uploadId=u1&partNumber=1',
      { method: 'PUT' }
    ), { R2_BUCKET: bucket }));
    assert.equal(emptyPartRes.status, 400);

    const compRes = await fileOnRequest(makeContext(new Request(
      'https://drive.example.com/api/file?key=big.bin&action=completeMultipart',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: 'u1',
          parts: [
            { partNumber: 2, etag: ' e2 ' },
            { partNumber: 1, etag: ' e1 ' },
          ],
        }),
      }
    ), { R2_BUCKET: bucket }));
    assert.equal(compRes.status, 200);
    assert.deepEqual(completedParts, [
      { partNumber: 1, etag: 'e1' },
      { partNumber: 2, etag: 'e2' },
    ]);

    const abortRes = await fileOnRequest(makeContext(new Request(
      'https://drive.example.com/api/file?key=big.bin&action=abortMultipart&uploadId=u1',
      { method: 'DELETE' }
    ), { R2_BUCKET: bucket }));
    assert.equal(abortRes.status, 404);
    assert.equal((await abortRes.json()).code, 'NO_SUCH_UPLOAD');
  });

  it('rejects chain/swap move with default overwrite:false, caps expandFolder to 6, and warns on cleanup delete error', async () => {
    const bucket = createMemoryBucket({
      'a.txt': 'A',
      'b.txt': 'B',
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`bulk/f${i}.txt`, String(i)])),
    });

    const swapRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'a.txt', to: 'b.txt' }, { from: 'b.txt', to: 'a.txt' }] }),
    }), { R2_BUCKET: bucket }));
    assert.equal(swapRes.status, 400);

    const bigExpandRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'bulk/', to: 'bulk2/', expandFolder: true }] }),
    }), { R2_BUCKET: bucket }));
    assert.equal(bigExpandRes.status, 400);

    bucket.delete = async () => { throw new Error('R2 delete outage'); };
    const warnRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'a.txt', to: 'c.txt' }] }),
    }), { R2_BUCKET: bucket }));
    assert.equal(warnRes.status, 200);
    const warnData = await warnRes.json();
    assert.deepEqual(warnData.cleanupFailedKeys, ['a.txt']);
    assert.ok(warnData.warning);
  });

  it('caps streaming auth body at 4KB, sets hardened session cookie, and normalizes expanded/hex IPv4-mapped IPv6', async () => {
    assert.equal(normalizeIpForRateLimit('0:0:0:0:0:ffff:1.2.3.4'), '1.2.3.4');
    assert.equal(normalizeIpForRateLimit('0000:0000:0000:0000:0000:FFFF:0102:0304'), '1.2.3.4');

    const bigStream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ password: 'x'.repeat(5000) })));
        c.close();
      },
    });
    const overRes = await authPost({
      request: new Request('https://drive.example.com/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigStream,
        duplex: 'half',
      }),
      env: { DRIVE_PASSWORD: 'secret', DISABLE_AUTH_DELAY: 'true' },
    });
    assert.equal(overRes.status, 413);

    const okRes = await authPost({
      request: new Request('https://drive.example.com/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'secret' }),
      }),
      env: { DRIVE_PASSWORD: 'secret', DISABLE_AUTH_DELAY: 'true' },
    });
    assert.equal(okRes.status, 200);
    const setCookie = okRes.headers.get('Set-Cookie') || '';
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /Path=\/api/i);
  });

  it('returns recursive folder files and emptyDirs with private no-cache', async () => {
    const bucket = createMemoryBucket({
      'sub/a.txt': 'hello',
      'sub/nested/b.txt': 'world',
      'sub/empty/': '',
    });
    const res = await filesGet(makeContext(
      new Request('https://drive.example.com/api/files?prefix=sub/&recursive=1'),
      { R2_BUCKET: bucket }
    ));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-cache');
    const data = await res.json();
    assert.equal(data.recursive, true);
    assert.deepEqual(data.files.map(f => f.key), ['sub/a.txt', 'sub/nested/b.txt']);
    assert.deepEqual(data.emptyDirs, ['sub/empty/']);
  });
});

describe('PR #8 final verification backend regressions', () => {
  let cache;

  beforeEach(() => {
    cache = createMemoryCache();
    globalThis.caches = { default: cache };
  });

  afterEach(() => {
    delete globalThis.caches;
  });

  it('caps batchDelete expandFolders list subrequests at 16 and deduplicates nested folder prefixes', async () => {
    const initial = {};
    for (let i = 0; i < 20; i++) {
      initial[`f${String(i).padStart(2, '0')}/a.txt`] = 'x';
    }
    const bucket = createMemoryBucket(initial);

    // 20 disjoint folders exceeds the 16-list budget -> 413 before blowing Workers 50-subrequest cap
    const keys20 = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}/`);
    const overRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=batchDelete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: keys20, expandFolders: true }),
    }), { R2_BUCKET: bucket }));
    assert.equal(overRes.status, 413);
    assert.ok(bucket.stats.list <= 16, `expected <= 16 list calls, got ${bucket.stats.list}`);

    // Nested folders (a/ + a/sub/ + a/sub/deep/) deduplicate into a single prefix list call
    const nestedBucket = createMemoryBucket({ 'a/1.txt': '1', 'a/sub/2.txt': '2', 'a/sub/deep/3.txt': '3' });
    const dedupRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=batchDelete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['a/', 'a/sub/', 'a/sub/deep/'], expandFolders: true }),
    }), { R2_BUCKET: nestedBucket }));
    assert.equal(dedupRes.status, 200);
    assert.equal(nestedBucket.stats.list, 1);
  });

  it('enforces strong ETag comparison on If-Match (412 on weak W/ tag on both miss and cache hit)', async () => {
    const bucket = createMemoryBucket({ 'doc.txt': { body: '0123456789', etag: 'abc123' } });
    const origGet = bucket.get.bind(bucket);
    bucket.get = async (key, opts) => {
      const obj = await origGet(key);
      if (!obj) return null;
      const ifMatch = opts?.onlyIf instanceof Headers ? opts.onlyIf.get('If-Match') : null;
      const quoted = obj.etag.startsWith('"') ? obj.etag : `"${obj.etag}"`;
      if (ifMatch && ifMatch !== '*' && (ifMatch.startsWith('W/') || ifMatch !== quoted)) {
        return { key: obj.key, size: obj.size, etag: obj.etag, httpEtag: quoted, uploaded: obj.uploaded, httpMetadata: obj.httpMetadata };
      }
      return obj;
    };

    // Cache miss with weak If-Match must return 412 (not 304)
    const missWeak = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=doc.txt', {
      headers: { 'If-Match': 'W/"abc123"' },
    }), { R2_BUCKET: bucket }));
    assert.equal(missWeak.status, 412);

    // Warm Edge Cache
    const warmCtx = makeContext(new Request('https://drive.example.com/api/file?key=doc.txt'), { R2_BUCKET: bucket });
    const warmRes = await fileOnRequest(warmCtx);
    assert.equal(warmRes.status, 200);
    await warmRes.text();
    await warmCtx.flush();

    // Cache hit with weak If-Match must return 412 (not 200)
    const hitWeak = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=doc.txt', {
      headers: { 'If-Match': 'W/"abc123"' },
    }), { R2_BUCKET: bucket }));
    assert.equal(hitWeak.status, 412);
  });

  it('evaluates conditional preconditions before Range on Edge Cache hits', async () => {
    const bucket = createMemoryBucket({ 'video.bin': { body: '0123456789', etag: 'v2' } });
    const warmCtx = makeContext(new Request('https://drive.example.com/api/file?key=video.bin'), { R2_BUCKET: bucket });
    const warmRes = await fileOnRequest(warmCtx);
    await warmRes.arrayBuffer();
    await warmCtx.flush();

    const rangeIfMatchFail = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=video.bin', {
      headers: { Range: 'bytes=0-3', 'If-Match': '"v1"' },
    }), { R2_BUCKET: bucket }));
    assert.equal(rangeIfMatchFail.status, 412);

    const rangeIfNoneMatch = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=video.bin', {
      headers: { Range: 'bytes=0-3', 'If-None-Match': '"v2"' },
    }), { R2_BUCKET: bucket }));
    assert.equal(rangeIfNoneMatch.status, 304);
  });

  it('purges parent directory Edge Cache when moving a virtual folder with no 0-byte placeholder', async () => {
    const bucket = createMemoryBucket({ 'photos/a.jpg': 'IMG' });
    const deletedUrls = [];
    const origDelete = cache.delete.bind(cache);
    cache.delete = async req => {
      deletedUrls.push(req.url);
      return origDelete(req);
    };

    const moveCtx = makeContext(new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { from: 'photos/a.jpg', to: 'gallery/a.jpg' },
          { from: 'photos/', to: 'gallery/' },
        ],
      }),
    }), { R2_BUCKET: bucket });
    const res = await fileOnRequest(moveCtx);
    await moveCtx.flush();
    assert.equal(res.status, 200);
    assert.ok(
      deletedUrls.some(u => u === 'https://drive.example.com/api/files'),
      `expected root /api/files cache purge for virtual folder rename, got: ${deletedUrls.join(', ')}`
    );
  });

  it('cancels unconsumed 0-byte R2 body streams during move and bounds expandFolder list to 1 call', async () => {
    const bucket = createMemoryBucket({ 'empty-dir/': '' });
    let canceled = false;
    const origGet = bucket.get.bind(bucket);
    bucket.get = async key => {
      const obj = await origGet(key);
      if (!obj) return null;
      return {
        ...obj,
        body: {
          locked: false,
          async cancel() { canceled = true; },
        },
      };
    };

    const res = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'empty-dir/', to: 'renamed-dir/' }] }),
    }), { R2_BUCKET: bucket }));
    assert.equal(res.status, 200);
    assert.equal(canceled, true, 'expected 0-byte srcObj.body to be canceled');

    // expandFolder over >6 items stops after a single bounded list call
    const bigBucket = createMemoryBucket(
      Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`big/f${i}.txt`, 'v']))
    );
    const expandRes = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?action=move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ from: 'big/', to: 'big2/', expandFolder: true }] }),
    }), { R2_BUCKET: bigBucket }));
    assert.equal(expandRes.status, 400);
    assert.equal(bigBucket.stats.list, 1);
  });

  it('returns RFC 9110 exact Content-Range bytes */<size> on 416 without If-Range', async () => {
    const bucket = createMemoryBucket({ 'ten.txt': { body: '0123456789', etag: 't1' } });
    const origGet = bucket.get.bind(bucket);
    bucket.get = async (key, opts) => {
      if (opts?.range instanceof Headers && opts.range.get('Range')) {
        throw new Error('RangeNotSatisfiable');
      }
      return origGet(key);
    };

    const res = await fileOnRequest(makeContext(new Request('https://drive.example.com/api/file?key=ten.txt', {
      headers: { Range: 'bytes=50-60' },
    }), { R2_BUCKET: bucket }));
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('Content-Range'), 'bytes */10');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  });
});


