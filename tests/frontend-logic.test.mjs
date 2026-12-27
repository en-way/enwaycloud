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
globalThis.document = { getElementById: () => null };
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
