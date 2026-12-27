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

const { VENDOR_URLS, EXT_TYPE_MAP, hasFullVirtualTree } = await import('../public/js/config.js?v=20261227_08');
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
} = await import('../public/js/cache.js?v=20261227_08');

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
    const { state } = await import('../public/js/state.js?v=20261227_08');
    const { optimisticMoveItems } = await import('../public/js/cache.js?v=20261227_08');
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
    const { readZipEntryWithLimit } = await import('../public/js/preview.js?v=20261227_08');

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
    const { sanitizeDocxContainer } = await import('../public/js/preview.js?v=20261227_08');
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

describe('Iteration 3 features: search, ZIP threshold, upload validation & resume', () => {
  beforeEach(() => {
    storageMap.clear();
  });

  it('filters objects and folder keys case-insensitively with multi-term AND search', async () => {
    const { filterObjectsByQuery } = await import('../public/js/ui.js?v=20261227_08');
    const items = [
      { key: 'docs/2026/Annual-Report.pdf' },
      { key: 'docs/2025/Annual-Report.pdf' },
      { key: 'photos/vacation/beach.jpg' },
      'docs/2026/notes/',
    ];
    assert.equal(filterObjectsByQuery(items, '  ').length, 4);
    assert.deepEqual(
      filterObjectsByQuery(items, '2026 report').map(i => i.key || i),
      ['docs/2026/Annual-Report.pdf']
    );
    assert.deepEqual(
      filterObjectsByQuery(items, '2026').map(i => i.key || i),
      ['docs/2026/Annual-Report.pdf', 'docs/2026/notes/']
    );
    assert.deepEqual(filterObjectsByQuery(items, 'nonexistent'), []);
  });

  it('routes batch downloads to ZIP when folder selected or >= 3 files selected', async () => {
    const { shouldUseZipForBatchDownload, MULTI_FILE_ZIP_THRESHOLD } = await import('../public/js/actions.js?v=20261227_08');
    assert.equal(MULTI_FILE_ZIP_THRESHOLD, 3);
    assert.equal(shouldUseZipForBatchDownload(['a.txt']), false);
    assert.equal(shouldUseZipForBatchDownload(['a.txt', 'b.txt']), false);
    assert.equal(shouldUseZipForBatchDownload(['a.txt', 'b.txt', 'c.txt']), true);
    assert.equal(shouldUseZipForBatchDownload(['folder/']), true);
    assert.equal(shouldUseZipForBatchDownload([]), false);
  });

  it('validates upload filenames and 1024-byte UTF-8 key limit', async () => {
    if (!globalThis.window) globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {} };
    const { validateUploadKey } = await import('../public/js/upload.js?v=20261227_08');
    assert.deepEqual(validateUploadKey('docs/', 'report.pdf'), { ok: true, key: 'docs/report.pdf' });
    assert.equal(validateUploadKey('docs/', '').ok, false);
    assert.equal(validateUploadKey('docs/', '..').ok, false);
    assert.equal(validateUploadKey('docs/', 'a/b.txt').ok, false);
    assert.equal(validateUploadKey('docs/', 'bad\x00name.txt').ok, false);
    // 350 CJK chars = 1050 UTF-8 bytes > 1024
    assert.equal(validateUploadKey('', '中'.repeat(350) + '.txt').ok, false);
  });

  it('persists, prunes, and removes multipart resume sessions cleanly', async () => {
    if (!globalThis.window) globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {} };
    const {
      buildResumeFingerprint,
      pruneMultipartResumeMap,
      saveMultipartResumeEntry,
      loadMultipartResumeMap,
      removeMultipartResumeEntry,
    } = await import('../public/js/upload.js?v=20261227_08');

    const fp = buildResumeFingerprint('video/demo.mp4', { size: 50_000_000, lastModified: 1700000000 });
    assert.equal(fp, 'video/demo.mp4|50000000|1700000000');

    saveMultipartResumeEntry(fp, {
      key: 'video/demo.mp4',
      uploadId: 'u-123',
      size: 50_000_000,
      lastModified: 1700000000,
      chunkSize: 10 * 1024 * 1024,
      parts: [{ partNumber: 1, etag: 'e1' }],
    });
    const loaded = loadMultipartResumeMap();
    assert.equal(loaded[fp].uploadId, 'u-123');
    assert.deepEqual(loaded[fp].parts, [{ partNumber: 1, etag: 'e1' }]);

    const now = Date.now();
    const expiredMap = {
      old: { uploadId: 'u-old', parts: [], updatedAt: now - 7 * 24 * 60 * 60 * 1000 },
      fresh: { uploadId: 'u-fresh', parts: [], updatedAt: now - 1000 },
    };
    assert.deepEqual(Object.keys(pruneMultipartResumeMap(expiredMap, now)), ['fresh']);

    removeMultipartResumeEntry(fp);
    assert.equal(loadMultipartResumeMap()[fp], undefined);
  });

  it('keeps actions.js decoupled from preview.js and delegates to vendor-loader.js', async () => {
    const fs = await import('node:fs');
    const actionsSrc = fs.readFileSync(new URL('../public/js/actions.js', import.meta.url), 'utf8');
    const zipSrc = fs.readFileSync(new URL('../public/js/actions/zip.js', import.meta.url), 'utf8');
    assert.equal(actionsSrc.includes('./preview.js'), false);
    assert.equal(zipSrc.includes('preview.js'), false);
    assert.equal(zipSrc.includes('../vendor-loader.js'), true);
  });

  it('cancels pending search debounce timer via clearSearchState', async () => {
    const { state } = await import('../public/js/state.js?v=20261227_08');
    const { setSearchQuery, clearSearchState } = await import('../public/js/ui.js?v=20261227_08');
    state.selectedKeys = new Set(['keep-me.txt']);
    setSearchQuery('pending-query');
    clearSearchState();
    await new Promise(r => setTimeout(r, 150));
    assert.equal(state.searchQuery, '');
    assert.equal(state.selectedKeys.has('keep-me.txt'), true);
  });

  it('keeps identical ?v= cache-busting query string across index.html and all public ES module imports', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const html = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');

    const versions = new Set();
    for (const m of html.matchAll(/(?:href="(\/style\.css[^"]*)"|src="(\/app\.js[^"]*)"|rel="modulepreload"\s+href="(\/js\/[^"]*)")/g)) {
      const url = m[1] || m[2] || m[3];
      const vm = /\?v=([A-Za-z0-9_.-]+)$/.exec(url);
      assert.ok(vm, `missing ?v= on index.html asset: ${url}`);
      versions.add(vm[1]);
    }

    function walk(dir) {
      const out = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...walk(p));
        else if (e.name.endsWith('.js')) out.push(p);
      }
      return out;
    }
    const jsFiles = [path.join(repoRoot, 'public/app.js'), ...walk(path.join(repoRoot, 'public/js'))];
    for (const f of jsFiles) {
      const src = fs.readFileSync(f, 'utf8');
      for (const m of src.matchAll(/(?:from|import)\s+['"](\.\.?\/[^'"]+\.js(?:\?[^'"]*)?)['"]/g)) {
        const spec = m[1];
        const vm = /\?v=([A-Za-z0-9_.-]+)$/.exec(spec);
        assert.ok(vm, `missing ?v= on ES module import in ${path.relative(repoRoot, f)}: ${spec}`);
        versions.add(vm[1]);
      }
    }

    assert.equal(versions.size, 1, `expected single unified ?v= version, found: ${[...versions].join(', ')}`);
  });
});

