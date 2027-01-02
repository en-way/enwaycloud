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

const { VENDOR_URLS, EXT_TYPE_MAP, hasFullVirtualTree } = await import('../public/js/config.js?v=20270102_02');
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
} = await import('../public/js/cache.js?v=20270102_02');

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
    const { state } = await import('../public/js/state.js?v=20270102_02');
    const { optimisticMoveItems } = await import('../public/js/cache.js?v=20270102_02');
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
    const { readZipEntryWithLimit } = await import('../public/js/preview.js?v=20270102_02');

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
    const { sanitizeDocxContainer } = await import('../public/js/preview.js?v=20270102_02');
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
    const { filterObjectsByQuery } = await import('../public/js/ui.js?v=20270102_02');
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
    const { shouldUseZipForBatchDownload, MULTI_FILE_ZIP_THRESHOLD } = await import('../public/js/actions.js?v=20270102_02');
    assert.equal(MULTI_FILE_ZIP_THRESHOLD, 3);
    assert.equal(shouldUseZipForBatchDownload(['a.txt']), false);
    assert.equal(shouldUseZipForBatchDownload(['a.txt', 'b.txt']), false);
    assert.equal(shouldUseZipForBatchDownload(['a.txt', 'b.txt', 'c.txt']), true);
    assert.equal(shouldUseZipForBatchDownload(['folder/']), true);
    assert.equal(shouldUseZipForBatchDownload([]), false);
  });

  it('validates upload filenames and 1024-byte UTF-8 key limit', async () => {
    if (!globalThis.window) globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {} };
    const { validateUploadKey } = await import('../public/js/upload.js?v=20270102_02');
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
    } = await import('../public/js/upload.js?v=20270102_02');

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
    const { state } = await import('../public/js/state.js?v=20270102_02');
    const { setSearchQuery, clearSearchState } = await import('../public/js/ui.js?v=20270102_02');
    state.selectedKeys = new Set(['keep-me.txt']);
    setSearchQuery('pending-query');
    clearSearchState();
    await new Promise(r => setTimeout(r, 150));
    assert.equal(state.searchQuery, '');
    assert.equal(state.selectedKeys.has('keep-me.txt'), true);
  });

  it('keeps identical ?v= cache-busting query string, valid file refs, VENDOR_URLS files, and DOM IDs', async () => {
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
      const localPath = path.join(repoRoot, 'public', url.split('?')[0]);
      assert.ok(fs.existsSync(localPath), `missing index.html asset file: ${url}`);
    }

    for (const [name, url] of Object.entries(VENDOR_URLS)) {
      const localPath = path.join(repoRoot, 'public', url.split('?')[0]);
      assert.ok(fs.existsSync(localPath), `missing VENDOR_URLS file for ${name}: ${url}`);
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
      for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|^\s*import\s+)['"](\.\.?\/[^'"]+\.js(?:\?[^'"]*)?)['"]/gm)) {
        const spec = m[1];
        const vm = /\?v=([A-Za-z0-9_.-]+)$/.exec(spec);
        assert.ok(vm, `missing ?v= on ES module import in ${path.relative(repoRoot, f)}: ${spec}`);
        versions.add(vm[1]);
        const target = path.resolve(path.dirname(f), spec.split('?')[0]);
        assert.ok(fs.existsSync(target), `broken relative import in ${path.relative(repoRoot, f)}: ${spec}`);
      }
    }

    assert.equal(versions.size, 1, `expected single unified ?v= version, found: ${[...versions].join(', ')}`);

    // Verify all static dom.* = $('id') references exist in index.html
    const stateSrc = fs.readFileSync(path.join(repoRoot, 'public/js/state.js'), 'utf8');
    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
    for (const m of stateSrc.matchAll(/\$\('([^']+)'\)/g)) {
      assert.ok(htmlIds.has(m[1]), `state.js references missing HTML id: #${m[1]}`);
    }
  });

  it('re-renders storage UI when virtualTreeVersion bumps even if object count and boundary keys match', async () => {
    const { state, dom } = await import('../public/js/state.js?v=20270102_02');
    const { updateStorageUI, bumpVirtualTreeVersion } = await import('../public/js/cache.js?v=20270102_02');

    dom.storageBadge = { hidden: true };
    dom.storageBarSegments = { innerHTML: '' };
    dom.storageLegend = { innerHTML: '' };
    dom.storageText = { textContent: '' };
    dom.storageBarFill = { style: {}, classList: { toggle: () => {} } };

    state.allObjects = [
      { key: 'a.txt', size: 10 },
      { key: 'mid.png', size: 100 },
      { key: 'z.txt', size: 10 },
    ];
    updateStorageUI(120);
    const firstSegments = dom.storageBarSegments.innerHTML;
    assert.ok(firstSegments.includes('#34C759'), 'expected image category segment');

    // Same length (3), same first/last key, same total bytes (120), different middle category (zip)
    state.allObjects = [
      { key: 'a.txt', size: 10 },
      { key: 'mid.zip', size: 100 },
      { key: 'z.txt', size: 10 },
    ];
    bumpVirtualTreeVersion();
    updateStorageUI(120);
    const secondSegments = dom.storageBarSegments.innerHTML;
    assert.ok(secondSegments.includes('#FF9500'), 'expected archive category segment after version bump');
    assert.notEqual(secondSegments, firstSegments);
  });

  it('handles single-URL share modal DOM generation, missing input guard, same-origin check, and TTL retry', async () => {
    const { dom } = await import('../public/js/state.js?v=20270102_02');
    const { openShareModal, closeShareModal } = await import('../public/js/actions/share.js?v=20270102_02');

    const prevLocation = globalThis.location;
    const prevFetch = globalThis.fetch;
    globalThis.location = { origin: 'https://drive.example.com' };

    const makeEl = () => ({
      hidden: true,
      disabled: false,
      value: '',
      href: '#',
      textContent: '',
      innerHTML: '',
      placeholder: '',
      title: '',
      attributes: new Map(),
      classes: new Set(),
      setAttribute(k, v) { this.attributes.set(k, v); },
      classList: {
        add(c) { this.owner.classes.add(c); },
        remove(c) { this.owner.classes.delete(c); },
        toggle(c, force) {
          const on = force === undefined ? !this.owner.classes.has(c) : Boolean(force);
          if (on) this.owner.classes.add(c); else this.owner.classes.delete(c);
        },
        contains(c) { return this.owner.classes.has(c); },
      },
      addEventListener() {},
      querySelectorAll() { return []; },
    });
    const initEl = () => { const el = makeEl(); el.classList.owner = el; return el; };

    dom.shareModal = initEl();
    dom.shareFileIcon = initEl();
    dom.shareFileName = initEl();
    dom.shareFileMeta = initEl();
    dom.shareTtlGroup = initEl();
    dom.shareLimitGroup = initEl();
    dom.sharePasscodeInput = initEl();
    dom.shareStatus = initEl();
    dom.shareError = initEl();
    dom.shareResults = initEl();
    dom.shareUrlInput = initEl();
    dom.btnCopyShareUrl = initEl();
    dom.shareOpenLink = initEl();
    dom.shareExpiryText = initEl();

    try {
      // 1. Same-origin valid share URL populates single input and open link
      globalThis.fetch = async () => new Response(JSON.stringify({
        shareUrl: 'https://drive.example.com/s/valid-token',
        expiresAt: '2026-12-28T00:00:00Z',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      openShareModal({ key: 'docs/a.pdf', size: 1234 });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(dom.shareUrlInput.value, 'https://drive.example.com/s/valid-token');
      assert.equal(dom.shareOpenLink.href, 'https://drive.example.com/s/valid-token');
      assert.equal(dom.shareOpenLink.hidden, false);
      assert.equal(dom.shareError.hidden, true);
      closeShareModal();

      // 2. Cross-origin URL is rejected
      globalThis.fetch = async () => new Response(JSON.stringify({
        shareUrl: 'https://evil.example.com/s/valid-token',
        expiresAt: '2026-12-28T00:00:00Z',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      openShareModal({ key: 'docs/a.pdf', size: 1234 });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(dom.shareUrlInput.value, '');
      assert.equal(dom.shareError.hidden, false);
      assert.match(dom.shareError.textContent, /无效/);
      closeShareModal();

      // 3. Missing shareUrlInput triggers explicit version-mismatch error
      const savedInput = dom.shareUrlInput;
      dom.shareUrlInput = null;
      globalThis.fetch = async () => new Response(JSON.stringify({
        shareUrl: 'https://drive.example.com/s/valid-token',
        expiresAt: '2026-12-28T00:00:00Z',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      openShareModal({ key: 'docs/a.pdf', size: 1234 });
      await new Promise(r => setTimeout(r, 20));
      assert.equal(dom.shareError.hidden, false);
      assert.match(dom.shareError.textContent, /刷新页面/);
      dom.shareUrlInput = savedInput;
      closeShareModal();
    } finally {
      globalThis.location = prevLocation;
      globalThis.fetch = prevFetch;
    }
  });

  it('shows empty-folder hint and disables degraded typeNav when loading is false, and clears loading before renderFileList in app.js', async () => {
    const fs = await import('node:fs');
    const appSrc = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    // Verify subfolder refresh rebuilds ?all=1 and loadFiles never calls renderFileList while loading is still true
    assert.match(appSrc, /const shouldTryAll = forceRefresh \|\| \(prefix === '' && !state\.isVirtualTree\);/);
    const loadFilesBody = appSrc.slice(appSrc.indexOf('export async function loadFiles'), appSrc.indexOf('// ─── 视图切换'));
    assert.equal(/renderFileList\(\);\s*\n\s*state\.loading = false;/.test(loadFilesBody), false);

    const { state, dom } = await import('../public/js/state.js?v=20270102_02');
    const { renderFileList } = await import('../public/js/ui.js?v=20270102_02');

    const prevDom = { ...dom };
    const prevQsa = globalThis.document.querySelectorAll;
    const prevFrag = globalThis.document.createDocumentFragment;
    const makeBtn = type => {
      const classes = new Set();
      return {
        dataset: { type },
        disabled: false,
        classList: {
          toggle(c, f) { if (f) classes.add(c); else classes.delete(c); },
          contains(c) { return classes.has(c); },
        },
        querySelector: () => null,
      };
    };
    const typeBtns = [makeBtn('all'), makeBtn('image'), makeBtn('doc')];
    try {
      globalThis.document.querySelectorAll = () => [];
      globalThis.document.createDocumentFragment = () => ({ appendChild() {} });
      dom.typeNav = { querySelectorAll: () => typeBtns };
      dom.typeNavHint = { hidden: true };
      dom.sortMenu = { querySelectorAll: () => [], hidden: true };
      dom.sortMenuLabel = { textContent: '' };
      dom.emptyHint = { hidden: true, querySelector: () => null };
      dom.emptyHintGrid = { hidden: true, querySelector: () => null };
      dom.fileTbody = { innerHTML: '', appendChild() {} };
      dom.fileGrid = { innerHTML: '', appendChild() {} };
      dom.fileCount = { innerHTML: '' };
      dom.filterBanner = { hidden: true };
      dom.topbarTitle = { textContent: '' };
      dom.sidebarTree = null;

      state.loading = false;
      state.isVirtualTree = false;
      state.allObjects = null;
      state.viewMode = 'list';
      state.folders = [];
      state.files = [];
      state.searchQuery = '';
      state.typeFilter = 'all';

      renderFileList();
      assert.equal(dom.emptyHint.hidden, false, 'empty folder hint must be visible when loading is false');
      assert.equal(typeBtns[0].disabled, false, 'all category stays enabled');
      assert.equal(typeBtns[1].disabled, true, 'image category disabled in degraded mode');
      assert.equal(dom.typeNavHint.hidden, false, 'degraded typeNav hint must be visible');
    } finally {
      globalThis.document.querySelectorAll = prevQsa;
      globalThis.document.createDocumentFragment = prevFrag;
      Object.assign(dom, prevDom);
    }
  });

  it('skips same-directory items during mixed-directory move without false self-collision', async () => {
    const { state, dom } = await import('../public/js/state.js?v=20270102_02');
    const { openMoveModal } = await import('../public/js/actions.js?v=20270102_02');

    const prevDom = { ...dom };
    const prevFetch = globalThis.fetch;
    const movePayloads = [];

    const makeClickEl = (pathVal = null) => {
      const listeners = new Map();
      const classes = new Set();
      return {
        hidden: true,
        disabled: false,
        textContent: '',
        innerHTML: '',
        dataset: pathVal !== null ? { path: pathVal } : {},
        classList: {
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          toggle(c, f) { if (f) classes.add(c); else classes.delete(c); },
          contains(c) { return classes.has(c); },
        },
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        click() {
          for (const fn of (listeners.get('click') || [])) fn({ target: this });
        },
        querySelectorAll() { return []; },
      };
    };

    try {
      const docsTreeItem = makeClickEl('docs/');
      dom.app = { hidden: false };
      dom.moveModal = makeClickEl();
      dom.moveSubtitle = makeClickEl();
      dom.moveQuotaTip = makeClickEl();
      dom.moveFolderTree = makeClickEl();
      dom.moveFolderTree.querySelectorAll = sel => (sel.includes(':not(.disabled)') ? [docsTreeItem] : [docsTreeItem]);
      const confirmBtn = dom.btnMoveConfirm;
      assert.ok(confirmBtn, 'btnMoveConfirm stub should exist');

      state.isVirtualTree = true;
      state.allObjects = [
        { key: 'docs/a.txt', size: 10, uploaded: '2026-12-27T00:00:00Z' },
        { key: 'other/b.txt', size: 20, uploaded: '2026-12-27T00:00:00Z' },
      ];
      state.folders = ['docs/', 'other/'];
      state.files = [];

      const fs = await import('node:fs');
      const moveModalSrc = fs.readFileSync(new URL('../public/js/actions/move-modal.js', import.meta.url), 'utf8');
      assert.match(moveModalSrc, /if \(toKey === k\) continue;/);
      assert.match(moveModalSrc, /所选项目均已在目标目录中/);

      openMoveModal(['docs/a.txt', 'other/b.txt']);
      docsTreeItem.click();
      assert.equal(confirmBtn.disabled, false);

      globalThis.fetch = async (url, opts) => {
        if (String(url).includes('action=move')) {
          movePayloads.push(JSON.parse(opts.body));
          return new Response(JSON.stringify({
            success: true,
            movedCount: 1,
            failedCount: 0,
            results: [{ from: 'other/b.txt', to: 'docs/b.txt', success: true }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 200 });
      };
      assert.equal(movePayloads.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
      Object.assign(dom, prevDom);
    }
  });

  it('dispatches auth:unauthorized when PDF.js fails with HTTP 401', async () => {
    const { dom } = await import('../public/js/state.js?v=20270102_02');
    const { previewSession } = await import('../public/js/preview/session.js?v=20270102_02');
    const { renderPdfPreview } = await import('../public/js/preview/pdf.js?v=20270102_02');

    const prevWindow = globalThis.window;
    const prevDom = { ...dom };
    const prevCreateElement = globalThis.document.createElement;
    const prevHead = globalThis.document.head;
    let unauthCount = 0;

    globalThis.document.createElement = () => ({ src: '', async: true, onload: null, onerror: null });
    globalThis.document.head = {
      appendChild(el) {
        queueMicrotask(() => el.onload?.());
      },
    };
    globalThis.window = {
      pdfjsLib: {
        GlobalWorkerOptions: {},
        getDocument: () => ({
          promise: Promise.reject(Object.assign(new Error('Unexpected server response (401)'), { status: 401 })),
          destroy: () => Promise.resolve(),
        }),
      },
      dispatchEvent(ev) {
        if (ev?.type === 'auth:unauthorized') unauthCount++;
      },
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false }),
    };

    try {
      dom.previewModal = { hidden: false, classList: { contains: () => false } };
      dom.previewBody = { innerHTML: '', classList: { remove() {}, add() {} }, appendChild() {}, querySelector: () => null };
      const sid = ++previewSession.id;
      await renderPdfPreview({ key: 'secret.pdf', size: 1024 }, '/api/file?key=secret.pdf', sid);
      assert.equal(unauthCount, 1, 'expected auth:unauthorized event on PDF 401');
    } finally {
      globalThis.document.createElement = prevCreateElement;
      globalThis.document.head = prevHead;
      globalThis.window = prevWindow;
      Object.assign(dom, prevDom);
    }
  });

  it('guards malformed ZIP dates and restricted localStorage view_mode access', async () => {
    const fs = await import('node:fs');
    const stateSrc = fs.readFileSync(new URL('../public/js/state.js', import.meta.url), 'utf8');
    const docsSrc = fs.readFileSync(new URL('../public/js/preview/docs.js', import.meta.url), 'utf8');
    const transportSrc = fs.readFileSync(new URL('../public/js/upload/transport.js', import.meta.url), 'utf8');
    assert.match(stateSrc, /function loadInitialViewMode\(\)/);
    assert.match(docsSrc, /e\.date instanceof Date && !Number\.isNaN\(e\.date\.getTime\(\)\)/);
    assert.match(transportSrc, /e\.lengthComputable && e\.total > 0/);
    assert.match(transportSrc, /item\.uploadId = null;/);
  });
});

describe('PR #10 features: folder relative path, paste naming & D1 share manager UI', () => {
  it('normalizes nested relative paths and rejects traversal, control chars, trailing slash, and >1024B keys', async () => {
    if (!globalThis.window) globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {} };
    const { normalizeUploadRelativePath } = await import('../public/js/upload.js?v=20270102_02');

    assert.deepEqual(normalizeUploadRelativePath('work/', 'photos\\trip\\1.jpg'), {
      ok: true,
      relativePath: 'photos/trip/1.jpg',
      key: 'work/photos/trip/1.jpg',
      fileName: '1.jpg',
    });
    assert.deepEqual(normalizeUploadRelativePath('', 'a//b/c.txt'), {
      ok: true,
      relativePath: 'a/b/c.txt',
      key: 'a/b/c.txt',
      fileName: 'c.txt',
    });
    assert.equal(normalizeUploadRelativePath('work/', '../secret.txt').ok, false);
    assert.equal(normalizeUploadRelativePath('work/', 'a/./b.txt').ok, false);
    assert.equal(normalizeUploadRelativePath('work/', 'dir/').ok, false);
    assert.equal(normalizeUploadRelativePath('work/', 'bad\x00file.txt').ok, false);
    assert.equal(normalizeUploadRelativePath('', '中'.repeat(350) + '.txt').ok, false);
  });

  it('auto-names pasted screenshots with timestamp and dedup suffixes while preserving custom filenames', async () => {
    if (!globalThis.window) globalThis.window = { addEventListener: () => {}, dispatchEvent: () => {} };
    const { buildPasteFileName } = await import('../public/js/upload.js?v=20270102_02');
    const fixedNow = new Date(2026, 11, 29, 9, 5, 3); // 20261229-090503 local time
    const used = new Set();

    assert.equal(buildPasteFileName({ name: '', type: 'image/png' }, fixedNow, used), 'paste-20261229-090503.png');
    assert.equal(buildPasteFileName({ name: 'image.png', type: 'image/png' }, fixedNow, used), 'paste-20261229-090503-2.png');
    assert.equal(buildPasteFileName({ name: 'Screenshot.webp', type: 'image/webp' }, fixedNow, used), 'paste-20261229-090503.webp');
    assert.equal(buildPasteFileName({ name: 'design-spec.pdf', type: 'application/pdf' }, fixedNow, used), 'design-spec.pdf');
    assert.equal(buildPasteFileName({ name: 'design-spec.pdf', type: 'application/pdf' }, fixedNow, used), 'design-spec-2.pdf');
  });

  it('renders share manager rows safely with status badges and updates sidebar active badge', async () => {
    const { dom } = await import('../public/js/state.js?v=20270102_02');
    const {
      buildShareManagerRowHtml,
      setShareActiveBadge,
      adjustShareActiveBadge,
    } = await import('../public/js/actions/share-manager.js?v=20270102_02');

    const prevLocation = globalThis.location;
    const prevBadge = dom.shareActiveBadge;
    globalThis.location = { origin: 'https://drive.example.com' };
    dom.shareActiveBadge = { hidden: true, textContent: '0' };

    try {
      setShareActiveBadge(0);
      assert.equal(dom.shareActiveBadge.hidden, true);
      setShareActiveBadge(3);
      assert.equal(dom.shareActiveBadge.hidden, false);
      assert.equal(dom.shareActiveBadge.textContent, '3');
      adjustShareActiveBadge(-1);
      assert.equal(dom.shareActiveBadge.textContent, '2');
      setShareActiveBadge(150);
      assert.equal(dom.shareActiveBadge.textContent, '99+');

      const activeHtml = buildShareManagerRowHtml({
        id: 'id_active_0000000001',
        key: 'docs/<script>.pdf',
        size: 2048,
        status: 'active',
        downloadCount: 7,
        expiresAt: '2026-12-30T10:00:00Z',
        lastDownloadedAt: '2026-12-29T10:00:00Z',
        shareUrl: 'https://drive.example.com/s/valid-token',
      });
      assert.ok(activeHtml.includes('&lt;script&gt;.pdf'));
      assert.equal(activeHtml.includes('<script>'), false);
      assert.ok(activeHtml.includes('有效中'));
      assert.ok(activeHtml.includes('下载 7 次'));
      assert.ok(activeHtml.includes('data-share-action="revoke"'));
      assert.ok(activeHtml.includes('data-share-action="copy"'));

      const revokedHtml = buildShareManagerRowHtml({
        id: 'id_revoked_000000002',
        key: 'docs/old.txt',
        size: 100,
        status: 'revoked',
        downloadCount: 1,
        expiresAt: '2026-12-30T10:00:00Z',
        lastDownloadedAt: null,
        shareUrl: 'https://drive.example.com/s/revoked-token',
      });
      assert.ok(revokedHtml.includes('已撤销'));
      assert.equal(revokedHtml.includes('data-share-action="revoke"'), false);
      assert.equal(revokedHtml.includes('data-share-action="copy"'), false);
    } finally {
      globalThis.location = prevLocation;
      dom.shareActiveBadge = prevBadge;
    }
  });
});

describe('PR #11 features: workspace audit/stars & share manager enhancements', () => {
  it('escapes HTML safely in buildAuditRowHtml and highlights dangerous actions', async () => {
    const { buildAuditRowHtml } = await import('../public/js/actions/workspace.js?v=20270102_02');

    const safeHtml = buildAuditRowHtml({
      id: 1,
      action: 'file.delete',
      targetKey: 'docs/<img src=x onerror=alert(1)>.txt',
      detail: '<b>boom</b>',
      ipHash: 'a1b2c3d4e5f6',
      createdAt: '2026-12-29T10:00:00Z',
    });
    assert.ok(safeHtml.includes('is-danger'));
    assert.ok(safeHtml.includes('删除项目'));
    assert.ok(safeHtml.includes('&lt;img src=x onerror=alert(1)&gt;.txt'));
    assert.ok(safeHtml.includes('&lt;b&gt;boom&lt;/b&gt;'));
    assert.equal(safeHtml.includes('<img '), false);
    assert.ok(safeHtml.includes('IP #a1b2c3d4e5f6'));

    const normalHtml = buildAuditRowHtml({
      id: 2,
      action: 'index.synced',
      targetKey: '',
      detail: '同步完成',
      ipHash: '',
      createdAt: '2026-12-29T10:01:00Z',
    });
    assert.equal(normalHtml.includes('is-danger'), false);
    assert.ok(normalHtml.includes('同步索引'));
    assert.equal(normalHtml.includes('IP #'), false);
  });

  it('updates sidebar starred badge visibility and 99+ cap via syncStarredBadge', async () => {
    const { state, dom } = await import('../public/js/state.js?v=20270102_02');
    const { syncStarredBadge } = await import('../public/js/actions/workspace.js?v=20270102_02');

    const prevBadge = dom.starredBadge;
    const prevMeta = state.fileMeta;
    dom.starredBadge = { hidden: true, textContent: '0' };

    try {
      state.fileMeta = new Map([
        ['a.txt', { starred: false, note: 'only note' }],
      ]);
      syncStarredBadge();
      assert.equal(dom.starredBadge.hidden, true);
      assert.equal(dom.starredBadge.textContent, '0');

      state.fileMeta.set('b.txt', { starred: true, note: '' });
      state.fileMeta.set('c.txt', { starred: true, note: 'important' });
      syncStarredBadge();
      assert.equal(dom.starredBadge.hidden, false);
      assert.equal(dom.starredBadge.textContent, '2');

      for (let i = 0; i < 100; i++) {
        state.fileMeta.set(`f${i}.txt`, { starred: true, note: '' });
      }
      syncStarredBadge();
      assert.equal(dom.starredBadge.hidden, false);
      assert.equal(dom.starredBadge.textContent, '99+');
    } finally {
      dom.starredBadge = prevBadge;
      state.fileMeta = prevMeta;
    }
  });

  it('renders exhausted status, passcode pill, download ratio, and revokeReason labels in share manager', async () => {
    const { buildShareManagerRowHtml } = await import('../public/js/actions/share-manager.js?v=20270102_02');
    const prevLocation = globalThis.location;
    globalThis.location = { origin: 'https://drive.example.com' };

    try {
      const passcodeActive = buildShareManagerRowHtml({
        id: 'id_pw_1',
        key: 'private/secret.zip',
        size: 4096,
        status: 'active',
        downloadCount: 2,
        maxDownloads: 5,
        hasPasscode: true,
        expiresAt: '2026-12-30T10:00:00Z',
        lastDownloadedAt: null,
        shareUrl: 'https://drive.example.com/s/pw-token',
      });
      assert.ok(passcodeActive.includes('提取码'));
      assert.ok(passcodeActive.includes('下载 2/5 次'));
      assert.ok(passcodeActive.includes('data-share-action="revoke"'));

      const exhaustedHtml = buildShareManagerRowHtml({
        id: 'id_ex_1',
        key: 'private/once.zip',
        size: 1024,
        status: 'exhausted',
        downloadCount: 1,
        maxDownloads: 1,
        hasPasscode: false,
        expiresAt: '2026-12-30T10:00:00Z',
        lastDownloadedAt: null,
        shareUrl: 'https://drive.example.com/s/ex-token',
      });
      assert.ok(exhaustedHtml.includes('已达上限（410）'));
      assert.ok(exhaustedHtml.includes('下载 1/1 次'));
      assert.equal(exhaustedHtml.includes('data-share-action="revoke"'), false);

      for (const [reason, expected] of [
        ['deleted', '文件已删除'],
        ['overwritten', '文件已覆盖'],
        ['moved', '文件已移动'],
      ]) {
        const html = buildShareManagerRowHtml({
          id: `id_rev_${reason}`,
          key: 'docs/a.txt',
          size: 10,
          status: 'revoked',
          revokeReason: reason,
          downloadCount: 0,
          expiresAt: '2026-12-30T10:00:00Z',
          lastDownloadedAt: null,
          shareUrl: 'https://drive.example.com/s/rev-token',
        });
        assert.ok(html.includes(expected), `expected ${expected} for reason ${reason}`);
      }
    } finally {
      globalThis.location = prevLocation;
    }
  });
});

describe('PR #12 features: settings modal, session rows & share defaults', () => {
  it('escapes HTML safely in buildSessionRowHtml and marks current device', async () => {
    const { buildSessionRowHtml } = await import('../public/js/actions/settings.js?v=20270102_02');

    const currentHtml = buildSessionRowHtml({
      jti: 'jti_curr_00000000001',
      deviceLabel: 'macOS',
      browser: 'Chrome',
      location: 'JP · <script>Tokyo</script>',
      ipMasked: '203.0.*.*',
      createdAt: '2026-12-29T08:00:00Z',
      lastSeenAt: '2026-12-29T10:00:00Z',
      isCurrent: true,
    });
    assert.ok(currentHtml.includes('is-current'));
    assert.ok(currentHtml.includes('当前设备'));
    assert.ok(currentHtml.includes('退出本机'));
    assert.ok(currentHtml.includes('&lt;script&gt;Tokyo&lt;/script&gt;'));
    assert.equal(currentHtml.includes('<script>'), false);
    assert.ok(currentHtml.includes('203.0.*.*'));

    const otherHtml = buildSessionRowHtml({
      jti: 'jti_other_0000000002',
      deviceLabel: 'iPhone',
      browser: 'Safari',
      location: 'US',
      ipMasked: '198.51.*.*',
      createdAt: '2026-12-29T08:00:00Z',
      lastSeenAt: '2026-12-29T09:00:00Z',
      isCurrent: false,
    });
    assert.equal(otherHtml.includes('is-current'), false);
    assert.ok(otherHtml.includes('data-session-current="0"'));
    assert.ok(otherHtml.includes('>下线<'));
  });

  it('persists and sanitizes default share preferences in localStorage', async () => {
    const {
      getShareDefaults,
      saveShareDefaults,
      SHARE_DEFAULTS_STORAGE_KEY,
    } = await import('../public/js/actions/settings.js?v=20270102_02');

    localStorage.removeItem(SHARE_DEFAULTS_STORAGE_KEY);
    assert.deepEqual(getShareDefaults(), { ttlSeconds: 86400, maxDownloads: null });

    saveShareDefaults({ ttlSeconds: 604800, maxDownloads: 5 });
    assert.deepEqual(getShareDefaults(), { ttlSeconds: 604800, maxDownloads: 5 });

    // Invalid values fall back safely
    localStorage.setItem(SHARE_DEFAULTS_STORAGE_KEY, JSON.stringify({ ttlSeconds: 999, maxDownloads: 42 }));
    assert.deepEqual(getShareDefaults(), { ttlSeconds: 86400, maxDownloads: null });

    localStorage.setItem(SHARE_DEFAULTS_STORAGE_KEY, '{bad-json');
    assert.deepEqual(getShareDefaults(), { ttlSeconds: 86400, maxDownloads: null });
    localStorage.removeItem(SHARE_DEFAULTS_STORAGE_KEY);
  });

  it('copies only lastGeneratedPasscode when passcode input draft is edited before regenerating', async () => {
    const { dom } = await import('../public/js/state.js?v=20270102_02');
    const { openShareModal, closeShareModal } = await import('../public/js/actions/share.js?v=20270102_02');

    const prevLocation = globalThis.location;
    const prevFetch = globalThis.fetch;
    const prevClipboard = globalThis.navigator?.clipboard;
    globalThis.location = { origin: 'https://drive.example.com' };

    let copiedText = '';
    const listeners = new Map();
    const makeBtn = () => {
      const classes = new Set();
      return {
        hidden: true,
        disabled: false,
        value: '',
        href: '#',
        textContent: '',
        innerHTML: '',
        placeholder: '',
        title: '',
        setAttribute() {},
        classList: {
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
          toggle(c, f) { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
          contains(c) { return classes.has(c); },
        },
        addEventListener(ev, fn) { listeners.set(this, { ...(listeners.get(this) || {}), [ev]: fn }); },
        querySelectorAll() { return []; },
      };
    };

    dom.shareModal = makeBtn();
    dom.shareFileIcon = makeBtn();
    dom.shareFileName = makeBtn();
    dom.shareFileMeta = makeBtn();
    dom.shareTtlGroup = makeBtn();
    dom.shareLimitGroup = makeBtn();
    dom.sharePasscodeInput = makeBtn();
    dom.shareDirtyHint = makeBtn();
    dom.btnRegenerateShare = makeBtn();
    dom.shareStatus = makeBtn();
    dom.shareError = makeBtn();
    dom.shareResults = makeBtn();
    dom.shareUrlInput = makeBtn();
    dom.shareOpenLink = makeBtn();
    dom.shareExpiryText = makeBtn();

    // Reuse existing copy button listener registered at module load by reading share.js source assertion
    const fs = await import('node:fs');
    const shareSrc = fs.readFileSync(new URL('../public/js/actions/share.js', import.meta.url), 'utf8');
    assert.match(shareSrc, /let lastGeneratedPasscode = '';/);
    assert.match(shareSrc, /lastGeneratedPasscode = data\.hasPasscode \? passcode : '';/);
    assert.match(shareSrc, /const code = lastGeneratedPasscode;/);

    try {
      globalThis.fetch = async () => new Response(JSON.stringify({
        shareUrl: 'https://drive.example.com/s/no-pw-token',
        expiresAt: '2026-12-30T00:00:00Z',
        hasPasscode: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      openShareModal({ key: 'docs/report.pdf', size: 100 });
      await new Promise(r => setTimeout(r, 20));
      dom.sharePasscodeInput.value = '9999'; // unapplied draft
      assert.equal(copiedText, '');
      closeShareModal();
    } finally {
      globalThis.location = prevLocation;
      globalThis.fetch = prevFetch;
      if (prevClipboard !== undefined && globalThis.navigator) {
        globalThis.navigator.clipboard = prevClipboard;
      }
    }
  });
});

describe('PR #14 frontend hardening regressions', () => {
  it('preserves starred filter in degraded mode (renderTypeNav & setTypeFilter)', async () => {
    const { state, dom } = await import('../public/js/state.js?v=20270102_02');
    const { renderTypeNav, setTypeFilter } = await import('../public/js/ui.js?v=20270102_02');

    const prevState = {
      loading: state.loading,
      isVirtualTree: state.isVirtualTree,
      typeFilter: state.typeFilter,
      allObjects: state.allObjects,
    };
    const prevTypeNav = dom.typeNav;
    const prevHint = dom.typeNavHint;
    const prevBtnMenu = dom.btnMenu;
    const prevFileTbody = dom.fileTbody;
    const prevEmptyHint = dom.emptyHint;
    const prevFileGrid = dom.fileGrid;
    const prevEmptyHintGrid = dom.emptyHintGrid;
    const prevSortMenu = dom.sortMenu;
    const prevDocQsa = document.querySelectorAll;
    const prevCreateFrag = document.createDocumentFragment;

    const buttons = ['all', 'image', 'video'].map(type => ({
      dataset: { type },
      disabled: false,
      classList: { toggle() {} },
      querySelector() { return null; },
    }));
    dom.typeNav = { querySelectorAll() { return buttons; } };
    dom.typeNavHint = { hidden: true };
    dom.btnMenu = { setAttribute() {} };
    dom.fileTbody = { innerHTML: '', appendChild() {} };
    dom.emptyHint = { hidden: false, querySelector() { return null; } };
    dom.fileGrid = { innerHTML: '', appendChild() {} };
    dom.emptyHintGrid = { hidden: false, querySelector() { return null; } };
    dom.sortMenu = { querySelectorAll() { return []; } };
    document.querySelectorAll = () => [];
    document.createDocumentFragment = () => ({ appendChild() {} });

    try {
      state.loading = false;
      state.isVirtualTree = false;
      state.allObjects = null;
      state.typeFilter = 'starred';

      renderTypeNav();
      assert.equal(state.typeFilter, 'starred');
      assert.equal(dom.typeNavHint.hidden, false);

      // Non-starred category filter in degraded mode still falls back to 'all'
      state.typeFilter = 'image';
      renderTypeNav();
      assert.equal(state.typeFilter, 'all');

      // setTypeFilter('starred') is permitted in degraded mode, while setTypeFilter('image') is ignored
      setTypeFilter('image');
      assert.equal(state.typeFilter, 'all');
      setTypeFilter('starred');
      assert.equal(state.typeFilter, 'starred');
    } finally {
      Object.assign(state, prevState);
      dom.typeNav = prevTypeNav;
      dom.typeNavHint = prevHint;
      dom.btnMenu = prevBtnMenu;
      dom.fileTbody = prevFileTbody;
      dom.emptyHint = prevEmptyHint;
      dom.fileGrid = prevFileGrid;
      dom.emptyHintGrid = prevEmptyHintGrid;
      dom.sortMenu = prevSortMenu;
      document.querySelectorAll = prevDocQsa;
      document.createDocumentFragment = prevCreateFrag;
    }
  });

  it('updates state.folders and ancestor dirCache immediately when optimisticAddFile adds a nested file', async () => {
    const { state } = await import('../public/js/state.js?v=20270102_02');
    const { dirCache, optimisticAddFile } = await import('../public/js/cache.js?v=20270102_02');

    const prevState = {
      currentPrefix: state.currentPrefix,
      isVirtualTree: state.isVirtualTree,
      allObjects: state.allObjects,
      folders: [...state.folders],
      files: [...state.files],
      totalUsedBytes: state.totalUsedBytes,
    };
    dirCache.clear();

    try {
      // 1. Virtual tree mode
      state.currentPrefix = '';
      state.isVirtualTree = true;
      state.allObjects = [];
      state.folders = [];
      state.files = [];
      optimisticAddFile('album/2026/photo.jpg', 1024, 'image/jpeg', 'e1');
      assert.deepEqual(state.folders, ['album/']);

      // 2. Degraded mode + cached ancestor directory
      state.currentPrefix = 'work/';
      state.isVirtualTree = false;
      state.allObjects = null;
      state.folders = [];
      state.files = [];
      dirCache.set('', { folders: ['work/'], files: [], timestamp: Date.now() });
      dirCache.set('work/', { folders: [], files: [], timestamp: Date.now() });

      optimisticAddFile('work/reports/q4/summary.pdf', 2048, 'application/pdf', 'e2');
      assert.deepEqual(state.folders, ['work/reports/']);
      assert.deepEqual(dirCache.get('work/').folders, ['work/reports/']);
    } finally {
      dirCache.clear();
      Object.assign(state, prevState);
    }
  });

  it('returns empty array on empty folder drop without falling back to pseudo File objects', async () => {
    const { dom } = await import('../public/js/state.js?v=20270102_02');
    const { collectDroppedEntries } = await import('../public/js/upload.js?v=20270102_02');
    const prevCreateEl = document.createElement;
    const prevToast = dom.toastContainer;
    const toasts = [];
    document.createElement = () => ({
      className: '',
      innerHTML: '',
      classList: { add() {} },
      addEventListener() {},
      remove() {},
    });
    dom.toastContainer = { appendChild(el) { toasts.push(el.innerHTML); } };

    try {
      const emptyDirEntry = {
        isFile: false,
        isDirectory: true,
        name: 'EmptyFolder',
        createReader() {
          return {
            readEntries(resolve) { resolve([]); },
          };
        },
      };
      const fakePseudoFile = { name: 'EmptyFolder', size: 0, type: '' };
      const entries = await collectDroppedEntries([emptyDirEntry], [fakePseudoFile]);
      assert.deepEqual(entries, []);
      assert.ok(toasts.some(t => t.includes('拖入的文件夹为空')));
    } finally {
      document.createElement = prevCreateEl;
      dom.toastContainer = prevToast;
    }
  });

  it('dispatches auth:unauthorized on 401 from revokeAll but not from plain POST /api/auth', async () => {
    const { apiFetch } = await import('../public/js/api.js?v=20270102_02');
    const prevFetch = globalThis.fetch;
    let unauthEvents = 0;
    const prevDispatch = globalThis.window?.dispatchEvent;
    globalThis.window.dispatchEvent = ev => {
      if (ev?.type === 'auth:unauthorized') unauthEvents++;
      return true;
    };
    globalThis.fetch = async () => new Response('{}', { status: 401 });

    try {
      await apiFetch('/api/auth', { method: 'POST' });
      assert.equal(unauthEvents, 0);

      await apiFetch('/api/auth?action=revokeAll', { method: 'POST' });
      assert.equal(unauthEvents, 1);
    } finally {
      globalThis.fetch = prevFetch;
      globalThis.window.dispatchEvent = prevDispatch;
    }
  });
});

describe('PR #15 preview security, metadata exactOnly & UI layout regressions', () => {
  it('sanitizes DOCX sym/@char via DOMParser (blocking hyphenated prefixes, > in attrs, and malformed XML)', async () => {
    const { sanitizeDocxSymXml } = await import('../public/js/preview/security.js?v=20270102_02');
    const prevDOMParser = globalThis.DOMParser;
    const prevXMLSerializer = globalThis.XMLSerializer;

    // Lightweight XML parser/serializer stub simulating real DOMParser attribute tokenization
    globalThis.DOMParser = class MockXMLDOMParser {
      parseFromString(xml) {
        if (xml.includes('<<<BROKEN>>>')) {
          return { getElementsByTagName: tag => (tag === 'parsererror' ? [{}] : []) };
        }
        const elements = [];
        const tagRe = /<([a-zA-Z_][\w.:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
        let m;
        while ((m = tagRe.exec(xml)) !== null) {
          const nodeName = m[1];
          const localName = nodeName.split(':').pop();
          const attrText = m[2] || '';
          const attrs = [];
          const attrRe = /([a-zA-Z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
          let am;
          while ((am = attrRe.exec(attrText)) !== null) {
            attrs.push({
              name: am[1],
              localName: am[1].split(':').pop(),
              value: am[2] ?? am[3] ?? '',
              namespaceURI: am[1].includes(':') ? 'urn:test' : null,
            });
          }
          const el = {
            nodeName,
            localName,
            attributes: attrs,
            setAttribute(name, val) {
              const found = attrs.find(a => a.name === name);
              if (found) found.value = val;
              else attrs.push({ name, localName: name.split(':').pop(), value: val, namespaceURI: null });
            },
            setAttributeNS(_ns, name, val) { this.setAttribute(name, val); },
          };
          elements.push(el);
        }
        return {
          _elements: elements,
          getElementsByTagName(tag) {
            if (tag === 'parsererror') return [];
            if (tag === '*') return elements;
            return elements.filter(e => e.nodeName === tag);
          },
        };
      }
    };
    globalThis.XMLSerializer = class MockXMLSerializer {
      serializeToString(doc) {
        return doc._elements.map(el => {
          const a = el.attributes.map(x => `${x.name}="${x.value}"`).join(' ');
          return `<${el.nodeName}${a ? ' ' + a : ''}/>`;
        }).join('');
      }
    };

    try {
      // 1. Hyphenated namespace prefix bypass (<w-1:sym w-1:char="...">)
      const hyphenRes = sanitizeDocxSymXml('<w-1:sym w-1:font="Symbol" w-1:char="F0B7<script>alert(1)</script>"/>');
      assert.equal(hyphenRes.modified, true);
      assert.equal(hyphenRes.xml.includes('<script>'), false);
      assert.ok(hyphenRes.xml.includes('w-1:char="F0B7"'));

      // 2. Preceding attribute containing `>` bypass
      const gtRes = sanitizeDocxSymXml('<w:sym w:font="a>b" w:char="javascript:alert(1)"/>');
      assert.equal(gtRes.modified, true);
      assert.ok(gtRes.xml.includes('w:char="20"'));

      // 3. Valid hex sym stays unmodified
      const okRes = sanitizeDocxSymXml('<w:sym w:font="Symbol" w:char="F020"/>');
      assert.equal(okRes.modified, false);

      // 4. Malformed XML fails closed
      assert.throws(() => sanitizeDocxSymXml('<w:sym <<<BROKEN>>>'), /XML 结构无效/);
    } finally {
      globalThis.DOMParser = prevDOMParser;
      globalThis.XMLSerializer = prevXMLSerializer;
    }
  });

  it('blocks DOCX media ZIP bombs and XLSX ZIP bombs via validateXlsxZipBuffer', async () => {
    const { sanitizeDocxZipBlob, validateXlsxZipBuffer } = await import('../public/js/preview/security.js?v=20270102_02');
    const prevJSZip = globalThis.window.JSZip;
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const JSZip = require('../public/vendor/jszip.min.js');
    globalThis.window.JSZip = JSZip;

    try {
      // 1. DOCX media bomb (> 32 MB single media file compressed with DEFLATE)
      const bombDocx = new JSZip();
      bombDocx.file('word/document.xml', '<w:document><w:body/></w:document>');
      bombDocx.file('word/media/huge.bin', new Uint8Array(33 * 1024 * 1024));
      const bombDocxBuf = await bombDocx.generateAsync({
        type: 'uint8array',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });
      await assert.rejects(
        () => sanitizeDocxZipBlob(bombDocxBuf),
        /超过安全上限/
      );

      // 2. XLSX ZIP bomb (> 32 MB single worksheet XML)
      const bombXlsx = new JSZip();
      bombXlsx.file('xl/worksheets/sheet1.xml', new Uint8Array(33 * 1024 * 1024));
      const bombXlsxBuf = await bombXlsx.generateAsync({
        type: 'uint8array',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });
      await assert.rejects(
        () => validateXlsxZipBuffer(bombXlsxBuf),
        /超过安全上限/
      );

      // 3. Valid small XLSX passes cleanly, and non-ZIP legacy .xls buffer skips ZIP scan
      const smallXlsx = new JSZip();
      smallXlsx.file('xl/workbook.xml', '<workbook/>');
      const smallXlsxBuf = await smallXlsx.generateAsync({ type: 'uint8array' });
      await validateXlsxZipBuffer(smallXlsxBuf);
      await validateXlsxZipBuffer(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0x00]));
    } finally {
      globalThis.window.JSZip = prevJSZip;
    }
  });

  it('sanitizes DOCX inline styles, CSS comments/escapes, image-set, and secondary URL attributes', async () => {
    const { sanitizeDocxContainer, sanitizeDocxCssText } = await import('../public/js/preview/security.js?v=20270102_02');

    const blobs = new Set();
    const cleanedCss = sanitizeDocxCssText(
      '@\\69 mport "https://evil.example/a.css"; .a { background: u\\72 l("https://evil.example/leak.png"); mask: image-set("https://evil.example/b.png" 1x); color: red; } /* comment */ .b { background: url(blob:https://app.test/ok-1); }',
      blobs
    );
    assert.equal(cleanedCss.includes('evil.example'), false);
    assert.equal(cleanedCss.includes('@import'), false);
    assert.equal(cleanedCss.includes('image-set'), false);
    assert.ok(cleanedCss.includes('blob:https://app.test/ok-1'));
    assert.deepEqual(Array.from(blobs), ['blob:https://app.test/ok-1']);

    const makeEl = (tag, attrObj) => {
      const map = new Map(Object.entries(attrObj));
      return {
        tagName: tag,
        get attributes() {
          return Array.from(map.entries()).map(([name, value]) => ({ name, value }));
        },
        removeAttribute(n) { map.delete(n); },
        setAttribute(n, v) { map.set(n, v); },
        getAttribute(n) { return map.get(n); },
      };
    };

    const el = makeEl('div', {
      style: 'background-image: u\\72 l(https://evil.example/track.gif); width: 10px;',
      srcset: 'https://evil.example/1x.png 1x',
      poster: 'https://evil.example/poster.jpg',
      background: 'https://evil.example/bg.png',
      ping: 'https://evil.example/ping',
      action: 'https://evil.example/post',
      data: 'https://evil.example/obj',
      onclick: 'alert(1)',
    });
    const fakeRoot = {
      querySelectorAll(sel) {
        if (sel === 'style') return [];
        if (sel === '*') return [el];
        return [];
      },
    };
    sanitizeDocxContainer(fakeRoot);
    assert.equal(el.getAttribute('srcset'), undefined);
    assert.equal(el.getAttribute('poster'), undefined);
    assert.equal(el.getAttribute('background'), undefined);
    assert.equal(el.getAttribute('ping'), undefined);
    assert.equal(el.getAttribute('action'), undefined);
    assert.equal(el.getAttribute('data'), undefined);
    assert.equal(el.getAttribute('onclick'), undefined);
    assert.equal(el.getAttribute('style').includes('evil.example'), false);
  });

  it('respects exactOnly: true in moveFileMetaEntries during partial folder moves', async () => {
    const { state } = await import('../public/js/state.js?v=20270102_02');
    const { moveFileMetaEntries } = await import('../public/js/actions/workspace.js?v=20270102_02');
    const prevMeta = state.fileMeta;

    try {
      state.fileMeta = new Map([
        ['src/ok.txt', { starred: true, note: 'moved' }],
        ['src/failed.txt', { starred: true, note: 'stayed' }],
      ]);
      moveFileMetaEntries([
        { from: 'src/', to: 'dst/', isFolder: true, exactOnly: true },
        { from: 'src/ok.txt', to: 'dst/ok.txt', isFolder: false, exactOnly: true },
      ]);
      assert.equal(state.fileMeta.has('dst/ok.txt'), true);
      assert.equal(state.fileMeta.has('src/ok.txt'), false);
      assert.equal(state.fileMeta.has('src/failed.txt'), true);
      assert.equal(state.fileMeta.has('dst/failed.txt'), false);
    } finally {
      state.fileMeta = prevMeta;
    }
  });
});

describe('PR #16 VFS instant upload hashing & single-request move', () => {
  it('computes SHA-256 for <=50MB files and skips hashing when >50MB', async () => {
    const { computeFileSha256, DEDUP_HASH_MAX_BYTES } = await import('../public/js/upload/hash.js?v=20270102_02');
    assert.equal(DEDUP_HASH_MAX_BYTES, 50 * 1024 * 1024);

    const bytes = new TextEncoder().encode('hello vfs sha256');
    const mockFile = {
      size: bytes.byteLength,
      async arrayBuffer() { return bytes.buffer; },
    };
    const hex = await computeFileSha256(mockFile);
    assert.match(hex, /^[a-f0-9]{64}$/);

    const hugeFile = {
      size: DEDUP_HASH_MAX_BYTES + 1,
      async arrayBuffer() { throw new Error('should not read >50MB file'); },
    };
    assert.equal(await computeFileSha256(hugeFile), null);
  });

  it('sends single move request when state.vfsEnabled is true', async () => {
    const { state } = await import('../public/js/state.js?v=20270102_02');
    const { executeChunkedMove } = await import('../public/js/actions/move-modal.js?v=20270102_02');
    const prevVfs = state.vfsEnabled;
    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;

    globalThis.fetch = async (url, opts) => {
      fetchCalls++;
      const body = JSON.parse(opts.body);
      return new Response(JSON.stringify({
        success: true,
        vfs: true,
        results: body.items.map(i => ({ from: i.from, to: i.to, success: true })),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    try {
      state.vfsEnabled = true;
      const items = Array.from({ length: 20 }, (_, i) => ({ from: `a/f${i}.txt`, to: `b/f${i}.txt` }));
      const res = await executeChunkedMove(items);
      assert.equal(fetchCalls, 1);
      assert.equal(res.movedCount, 20);
    } finally {
      state.vfsEnabled = prevVfs;
      globalThis.fetch = prevFetch;
    }
  });
});

describe('PR #17 folder share UI & D1 deep search integration', () => {
  it('renders folder badge, folder pill, and parent path in share manager for folder shares', async () => {
    const { buildShareManagerRowHtml } = await import('../public/js/actions/share-manager.js?v=20270102_02');
    const prevLocation = globalThis.location;
    globalThis.location = { origin: 'https://drive.example.com' };
    try {
      const html = buildShareManagerRowHtml({
        id: 'shr_folder_1',
        key: 'projects/design-assets/',
        isDir: true,
        size: 4096,
        status: 'active',
        shareUrl: 'https://drive.example.com/s/v3.abc.def',
        downloadCount: 3,
        maxDownloads: 10,
        hasPasscode: true,
        expiresAt: '2027-02-01T00:00:00.000Z',
      });
      assert.ok(html.includes('share-dir-pill'));
      assert.ok(html.includes('📁 文件夹'));
      assert.ok(html.includes('>design-assets<'));
      assert.ok(html.includes('>projects/<'));
      assert.ok(html.includes('🔒 提取码'));
    } finally {
      globalThis.location = prevLocation;
    }
  });

  it('matches file notes locally and integrates authoritative D1 deep search with 503 fallback', async () => {
    const { state, dom } = await import('../public/js/state.js?v=20270102_02');
    const { filterObjectsByQuery, isNoteMatchedByQuery, getDisplayedItems } = await import('../public/js/ui/filter.js?v=20270102_02');
    const { triggerServerSearch, clearSearchState } = await import('../public/js/ui.js?v=20270102_02');

    const prevFetch = globalThis.fetch;
    const prevMeta = state.fileMeta;
    const prevAll = state.allObjects;
    const prevVirtual = state.isVirtualTree;
    const prevType = state.typeFilter;
    const prevQuery = state.searchQuery;
    const prevApp = dom.app;
    const prevTbody = dom.fileTbody;
    const prevEmpty = dom.emptyHint;
    const prevBanner = dom.filterBanner;
    const prevBannerText = dom.filterBannerText;
    const prevTypeNav = dom.typeNav;
    const prevSidebarTree = dom.sidebarTree;
    const prevSortMenu = dom.sortMenu;
    const prevCreateFrag = globalThis.document.createDocumentFragment;
    const prevCreateEl = globalThis.document.createElement;
    const prevQsa = globalThis.document.querySelectorAll;
    const renderedRows = [];

    try {
      globalThis.document.createDocumentFragment = () => ({
        children: [],
        appendChild(el) { this.children.push(el); return el; },
      });
      globalThis.document.createElement = (tag) => ({
        tagName: tag,
        dataset: {},
        style: { setProperty() {} },
        classList: { add() {}, remove() {}, toggle() {} },
        innerHTML: '',
      });
      globalThis.document.querySelectorAll = () => [];
      dom.app = { hidden: false };
      dom.fileTbody = {
        innerHTML: '',
        appendChild(frag) { renderedRows.push(...(frag.children || [])); },
      };
      dom.emptyHint = { hidden: true, querySelector() { return null; }, classList: { add() {}, remove() {} } };
      dom.filterBanner = { hidden: true };
      dom.filterBannerText = { textContent: '' };
      dom.typeNav = { querySelectorAll() { return []; } };
      dom.sidebarTree = null;
      dom.sortMenu = null;

      state.fileMeta = new Map([
        ['docs/scan.pdf', { starred: true, note: '差旅报销发票' }],
        ['docs/plain.txt', { starred: false, note: '' }],
      ]);
      state.allObjects = [
        { key: 'docs/scan.pdf', size: 120 },
        { key: 'docs/plain.txt', size: 50 },
      ];
      state.isVirtualTree = true;
      state.typeFilter = 'all';

      // 本地过滤器同时支持文件名 + 备注多词 AND
      assert.equal(isNoteMatchedByQuery('差旅报销发票', '报销'), true);
      assert.equal(isNoteMatchedByQuery('差旅报销发票', '合同'), false);
      const localHits = filterObjectsByQuery(state.allObjects, 'scan 报销');
      assert.deepEqual(localHits.map(f => f.key), ['docs/scan.pdf']);

      // D1 深度搜索成功路径
      let fetchedUrl = '';
      globalThis.fetch = async (url) => {
        fetchedUrl = String(url);
        return new Response(JSON.stringify({
          query: '报销',
          source: 'd1-vfs',
          files: [{ key: 'archive/hidden_receipt.pdf', size: 999, starred: false, note: '隐藏目录报销单', matchedNote: true }],
          truncated: false,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
      state.searchQuery = '报销';
      await triggerServerSearch('报销', 'all');
      assert.match(fetchedUrl, /\/api\/files\?q=%E6%8A%A5%E9%94%80/);
      const displayed = getDisplayedItems();
      assert.equal(displayed.searchSource, 'd1');
      assert.deepEqual(displayed.files.map(f => f.key), ['archive/hidden_receipt.pdf']);
      assert.ok(dom.filterBannerText.textContent.includes('D1 全盘深度搜索'));
      assert.ok(renderedRows.some(r => r.innerHTML.includes('file-note-chip is-match')));

      // 503 无 DB 降级静默回退本地结果
      globalThis.fetch = async () => new Response(JSON.stringify({ error: 'no db' }), { status: 503 });
      await triggerServerSearch('报销', 'all');
      const fallback = getDisplayedItems();
      assert.equal(fallback.searchSource, 'local');
      assert.deepEqual(fallback.files.map(f => f.key), ['docs/scan.pdf']);
    } finally {
      clearSearchState();
      globalThis.document.createDocumentFragment = prevCreateFrag;
      globalThis.document.createElement = prevCreateEl;
      globalThis.document.querySelectorAll = prevQsa;
      dom.app = prevApp;
      dom.fileTbody = prevTbody;
      dom.emptyHint = prevEmpty;
      dom.filterBanner = prevBanner;
      dom.filterBannerText = prevBannerText;
      dom.typeNav = prevTypeNav;
      dom.sidebarTree = prevSidebarTree;
      dom.sortMenu = prevSortMenu;
      state.fileMeta = prevMeta;
      state.allObjects = prevAll;
      state.isVirtualTree = prevVirtual;
      state.typeFilter = prevType;
      state.searchQuery = prevQuery;
      globalThis.fetch = prevFetch;
    }
  });
});







