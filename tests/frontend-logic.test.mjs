import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Provide minimal browser globals before importing cache.js
const storageMap = new Map();
globalThis.localStorage = {
  getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
  removeItem: k => storageMap.delete(k),
};
globalThis.sessionStorage = globalThis.localStorage;
const stubEl = () => ({ addEventListener: () => {}, hidden: true, classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false }, style: {} });
globalThis.document = {
  getElementById: () => stubEl(),
  addEventListener: () => {},
  body: { style: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {} } },
};
const revokedUrls = [];
globalThis.URL = class MockURL extends globalThis.URL {};
globalThis.URL.revokeObjectURL = u => revokedUrls.push(u);

const { VENDOR_URLS, EXT_TYPE_MAP, hasFullVirtualTree } = await import('../public/js/config.js');
const { MIME_MAP } = await import('../functions/api/file.js');
const {
  setTextCache,
  getTextCache,
  setXlsxCache,
  getXlsxCache,
  setHeicCache,
  getHeicCache,
  clearTextCache,
  clearXlsxCache,
  clearHeicCache,
} = await import('../public/js/cache.js');

describe('frontend config & MIME parity', () => {
  it('appends ?v= cache-busting query string to every VENDOR_URLS entry', () => {
    for (const [name, url] of Object.entries(VENDOR_URLS)) {
      assert.match(url, /\?v=[A-Za-z0-9._-]+$/, `${name} must include ?v= query`);
    }
  });

  it('keeps EXT_TYPE_MAP and backend MIME_MAP synchronized for code/image/archive extensions', () => {
    for (const ext of Object.keys(EXT_TYPE_MAP)) {
      assert.ok(MIME_MAP[ext], `MIME_MAP missing extension: ${ext}`);
    }
    for (const ext of ['cjs', 'mjs', 'svgz', 'xhtml']) {
      assert.ok(EXT_TYPE_MAP[ext], `EXT_TYPE_MAP missing backend extension: ${ext}`);
    }
  });

  it('validates hasFullVirtualTree accurately', () => {
    assert.equal(hasFullVirtualTree({ isVirtualTree: true, allObjects: [] }), true);
    assert.equal(hasFullVirtualTree({ isVirtualTree: false, allObjects: [{ key: 'a' }] }), false);
    assert.equal(hasFullVirtualTree({ isVirtualTree: true, allObjects: null }), false);
  });
});

describe('versioned preview LRU caches', () => {
  beforeEach(() => {
    clearTextCache();
    clearXlsxCache();
    clearHeicCache();
    revokedUrls.length = 0;
  });

  it('invalidates cached text when etag/version changes', () => {
    setTextCache('note.txt', 'v1', 'etag-1');
    assert.equal(getTextCache('note.txt', 'etag-1'), 'v1');
    assert.equal(getTextCache('note.txt', 'etag-2'), null);
    assert.equal(getTextCache('note.txt', 'etag-1'), null);
  });

  it('invalidates cached xlsx ArrayBuffer when version changes', () => {
    const buf = new ArrayBuffer(8);
    setXlsxCache('sheet.xlsx', buf, 'v1');
    assert.equal(getXlsxCache('sheet.xlsx', 'v1'), buf);
    assert.equal(getXlsxCache('sheet.xlsx', 'v2'), null);
  });

  it('invalidates and revokes HEIC ObjectURL when version changes', () => {
    setHeicCache('photo.heic', 'blob:heic-1', 'etag-1');
    assert.equal(getHeicCache('photo.heic', 'etag-1'), 'blob:heic-1');
    assert.equal(getHeicCache('photo.heic', 'etag-2'), null);
    assert.deepEqual(revokedUrls, ['blob:heic-1']);
  });
});

describe('PR #1 review regression tests', () => {
  it('does not rewrite failed child files when exactOnly folder placeholder moves', async () => {
    const { state } = await import('../public/js/state.js');
    const { optimisticMoveItems } = await import('../public/js/cache.js');
    state.isVirtualTree = true;
    state.allObjects = [
      { key: 'docs/', size: 0, uploaded: null, etag: null },
      { key: 'docs/ok.txt', size: 10, uploaded: null, etag: 'e1' },
      { key: 'docs/failed.txt', size: 20, uploaded: null, etag: 'e2' },
    ];
    optimisticMoveItems([
      { from: 'docs/', to: 'docs2/', isFolder: true, exactOnly: true },
      { from: 'docs/ok.txt', to: 'docs2/ok.txt', isFolder: false, exactOnly: true },
    ]);
    const keys = state.allObjects.map(o => o.key).sort();
    assert.deepEqual(keys, ['docs/failed.txt', 'docs2/', 'docs2/ok.txt']);
  });

  it('aborts real vendored JSZip stream on bomb limit and AbortSignal', async () => {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const JSZip = require('../public/vendor/jszip.min.js');
    const { readZipEntryWithLimit } = await import('../public/js/preview.js');

    const zip = new JSZip();
    zip.file('bomb.txt', new Uint8Array(512 * 1024), { compression: 'DEFLATE', compressionOptions: { level: 9 } });
    const buf = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    const loaded = await JSZip.loadAsync(buf);
    const entry = loaded.file('bomb.txt');

    await assert.rejects(
      () => readZipEntryWithLimit(entry, 64 * 1024),
      /安全上限/
    );

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => readZipEntryWithLimit(entry, 1024 * 1024, ac.signal),
      err => err && err.name === 'AbortError'
    );
  });

  it('sanitizes DOCX CSS using strict url() allowlist', async () => {
    const { sanitizeDocxContainer } = await import('../public/js/preview.js');
    const styleEl = {
      textContent: [
        "@import url('https://evil.com/a.css');",
        ".a { background: url(/api/file?key=secret.txt); }",
        ".b { background: url('https://evil.com/a)b'); }",
        ".c { background: url(vbscript:msgbox(1)); }",
        ".d { background: url(blob:https://self.example/img1); }",
        ".e { background: url(data:image/png;base64,AAAA); }",
        ".f { background: url(data:image/svg+xml;base64,PHN2Zz4=); }",
      ].join('\n'),
    };
    const mockRoot = {
      querySelectorAll(sel) {
        if (sel === 'style') return [styleEl];
        return [];
      },
    };
    const blobUrls = sanitizeDocxContainer(mockRoot);
    assert.deepEqual(blobUrls, ['blob:https://self.example/img1']);
    assert.equal(styleEl.textContent.includes('/api/file'), false);
    assert.equal(styleEl.textContent.includes('vbscript:'), false);
    assert.equal(styleEl.textContent.includes('evil.com'), false);
    assert.equal(styleEl.textContent.includes('svg+xml'), false);
    assert.equal(styleEl.textContent.includes('blob:https://self.example/img1'), true);
    assert.equal(styleEl.textContent.includes('data:image/png;base64,AAAA'), true);
  });
});
