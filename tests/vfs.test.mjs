import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { onRequest as fileHandler } from '../functions/api/file.js';
import { onRequestGet as filesGetHandler } from '../functions/api/files.js';
import { onRequest as shareHandler } from '../functions/api/share.js';
import { onRequest as shareDownloadHandler } from '../functions/s/[token].js';
import { onRequest as metaHandler } from '../functions/api/meta.js';
import { hexFromBytes } from '../functions/api/_d1.js';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

/**
 * 基于真实 SQLite 3 (node:sqlite) 的 Cloudflare D1 兼容测试适配器
 */
function createRealSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');

  function makeStmt(sql, boundParams = []) {
    return {
      _sql: sql,
      _params: boundParams,
      bind(...params) {
        return makeStmt(sql, params.map(p => (p === undefined ? null : p)));
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundParams);
        return row === undefined ? null : { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...boundParams);
        return { success: true, results: rows.map(r => ({ ...r })) };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        if (/\bRETURNING\b/i.test(sql)) {
          const rows = stmt.all(...boundParams);
          return {
            success: true,
            results: rows.map(r => ({ ...r })),
            meta: { changes: rows.length },
          };
        }
        const info = stmt.run(...boundParams);
        return {
          success: true,
          results: [],
          meta: { changes: Number(info.changes || 0) },
        };
      },
    };
  }

  return {
    sqlite,
    execMigration(filename) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
      sqlite.exec(sql);
    },
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN IMMEDIATE');
      const results = [];
      try {
        for (const s of stmts) {
          const res = await s.run();
          results.push(res);
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch (_) {}
        throw err;
      }
    },
  };
}

function createMemoryR2(initial = {}) {
  const store = new Map();
  const multiparts = new Map();
  let putCount = 0;
  let getCount = 0;
  let deleteCount = 0;
  let listCount = 0;

  async function toBytes(body) {
    if (body === null || body === undefined) return new Uint8Array(0);
    if (typeof body === 'string') return new TextEncoder().encode(body);
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    }
    return new Uint8Array(0);
  }

  let seq = 1;
  for (const [key, entry] of Object.entries(initial)) {
    const bytes = typeof entry.body === 'string' ? new TextEncoder().encode(entry.body) : (entry.body || new Uint8Array(0));
    store.set(key, {
      key,
      bytes,
      size: bytes.byteLength,
      etag: entry.etag || `etag_${seq++}`,
      uploaded: entry.uploaded || new Date('2026-12-01T00:00:00Z'),
      httpMetadata: entry.httpMetadata || {},
    });
  }

  const bucket = {
    _store: store,
    _stats: () => ({ putCount, getCount, deleteCount, listCount }),
    _resetStats: () => { putCount = 0; getCount = 0; deleteCount = 0; listCount = 0; },

    async put(key, body, opts = {}) {
      putCount++;
      const bytes = await toBytes(body);
      const etag = `e_${seq++}_${bytes.byteLength}`;
      const rec = {
        key,
        bytes,
        size: bytes.byteLength,
        etag,
        httpEtag: `"${etag}"`,
        uploaded: opts.uploaded || new Date(),
        httpMetadata: opts.httpMetadata || {},
      };
      store.set(key, rec);
      return rec;
    },

    async head(key) {
      const rec = store.get(key);
      if (!rec) return null;
      return {
        key: rec.key,
        size: rec.size,
        etag: rec.etag,
        httpEtag: `"${rec.etag}"`,
        uploaded: rec.uploaded,
        httpMetadata: rec.httpMetadata,
      };
    },

    async get(key) {
      getCount++;
      const rec = store.get(key);
      if (!rec) return null;
      return {
        key: rec.key,
        size: rec.size,
        etag: rec.etag,
        httpEtag: `"${rec.etag}"`,
        uploaded: rec.uploaded,
        httpMetadata: rec.httpMetadata,
        body: new ReadableStream({
          start(controller) {
            if (rec.bytes.byteLength > 0) controller.enqueue(rec.bytes);
            controller.close();
          },
        }),
      };
    },

    async delete(keys) {
      deleteCount++;
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) store.delete(k);
    },

    async list(opts = {}) {
      listCount++;
      const prefix = opts.prefix || '';
      const items = Array.from(store.values())
        .filter(r => r.key.startsWith(prefix))
        .sort((a, b) => a.key.localeCompare(b.key));
      return {
        objects: items.map(r => ({
          key: r.key,
          size: r.size,
          etag: r.etag,
          uploaded: r.uploaded,
          httpMetadata: r.httpMetadata,
        })),
        delimitedPrefixes: [],
        truncated: false,
      };
    },

    async createMultipartUpload(key, opts = {}) {
      const uploadId = `mpu_${seq++}`;
      multiparts.set(`${key}\0${uploadId}`, { key, opts, parts: new Map() });
      return { uploadId, key };
    },

    resumeMultipartUpload(key, uploadId) {
      const mapKey = `${key}\0${uploadId}`;
      return {
        async uploadPart(partNumber, body) {
          const rec = multiparts.get(mapKey);
          if (!rec) throw new Error('NoSuchUpload');
          const bytes = await toBytes(body);
          const etag = `part_${partNumber}_${bytes.byteLength}`;
          rec.parts.set(partNumber, { bytes, etag });
          return { partNumber, etag };
        },
        async complete(parts) {
          const rec = multiparts.get(mapKey);
          if (!rec) throw new Error('NoSuchUpload');
          let total = 0;
          const ordered = [];
          for (const p of parts) {
            const stored = rec.parts.get(p.partNumber);
            if (!stored) throw new Error('MissingPart');
            ordered.push(stored.bytes);
            total += stored.bytes.byteLength;
          }
          const merged = new Uint8Array(total);
          let off = 0;
          for (const b of ordered) {
            merged.set(b, off);
            off += b.byteLength;
          }
          multiparts.delete(mapKey);
          return await bucket.put(key, merged, rec.opts);
        },
        async abort() {
          if (!multiparts.has(mapKey)) throw new Error('NoSuchUpload');
          multiparts.delete(mapKey);
        },
      };
    },
  };

  return bucket;
}

function setupVfsEnv(initialR2 = {}) {
  const db = createRealSqliteD1();
  db.execMigration('0001_shares.sql');
  db.execMigration('0002_d1_suite.sql');
  db.execMigration('0003_active_sessions.sql');

  // 预置原有生产对象以验证 0004_vfs.sql 原地零拷贝迁移
  for (const [key, entry] of Object.entries(initialR2)) {
    const size = typeof entry.body === 'string' ? new TextEncoder().encode(entry.body).byteLength : (entry.body?.byteLength || 0);
    db.sqlite.prepare(
      'INSERT INTO objects (key, size, etag, content_type, uploaded_at, is_dir, sync_token) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(key, size, entry.etag || 'etag_init', 'text/plain', '2026-12-01T00:00:00Z', key.endsWith('/') ? 1 : 0, 'tok0');
  }
  db.sqlite.prepare("UPDATE app_meta SET value = '1' WHERE key = 'index_complete'").run();
  db.execMigration('0004_vfs.sql');

  const r2 = createMemoryR2(initialR2);
  const env = {
    DB: db,
    R2_BUCKET: r2,
    DRIVE_PASSWORD: 'vfs-test-secret-password',
    SESSION_SECRET: 'vfs-session-secret',
    DISABLE_AUTH_DELAY: 'true',
  };
  return { db, r2, env };
}

async function sha256Of(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return hexFromBytes(new Uint8Array(digest));
}

describe('PR #16 D1 VFS kernel (real SQLite 3 end-to-end)', () => {
  it('adopts legacy objects zero-copy on 0004_vfs.sql and serves O(direct children) directory listing', async () => {
    const { db, r2, env } = setupVfsEnv({
      'docs/a/hello.txt': { body: 'hello legacy', etag: 'e_legacy_1' },
      'root.txt': { body: 'root file', etag: 'e_legacy_2' },
    });

    // 验证祖先目录已自动物化且 legacy Blob ref_count = 1
    const dirRows = db.sqlite.prepare('SELECT key, parent_prefix, name, is_dir FROM objects ORDER BY key').all();
    assert.deepEqual(
      dirRows.map(r => [r.key, r.parent_prefix, r.name, r.is_dir]),
      [
        ['docs/', '', 'docs', 1],
        ['docs/a/', 'docs/', 'a', 1],
        ['docs/a/hello.txt', 'docs/a/', 'hello.txt', 0],
        ['root.txt', '', 'root.txt', 0],
      ]
    );

    // O(直接子项) 根目录查询：0 R2 list
    r2._resetStats();
    const resRoot = await filesGetHandler({
      request: new Request('https://drive.test/api/files?prefix='),
      env,
      data: {},
    });
    assert.equal(resRoot.status, 200);
    const rootJson = await resRoot.json();
    assert.equal(rootJson.source, 'd1-vfs');
    assert.equal(rootJson.vfs, true);
    assert.deepEqual(rootJson.folders, ['docs/']);
    assert.deepEqual(rootJson.files.map(f => f.key), ['root.txt']);
    assert.equal(r2._stats().listCount, 0);

    // 读取原地纳管的旧文件
    const getRes = await fileHandler({
      request: new Request('https://drive.test/api/file?key=docs%2Fa%2Fhello.txt'),
      env,
      data: {},
    });
    assert.equal(getRes.status, 200);
    assert.equal(await getRes.text(), 'hello legacy');
  });

  it('supports <=50MB SHA-256 instant upload, deduplication ref_count, and physical GC only at ref_count=0', async () => {
    const { db, r2, env } = setupVfsEnv();
    const payload = 'identical content for sha256 dedup test!';
    const hash = await sha256Of(payload);
    const size = new TextEncoder().encode(payload).byteLength;

    // 1. 首次秒传未命中
    const missRes = await fileHandler({
      request: new Request('https://drive.test/api/file?action=instantUpload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'copy1.txt', sha256: hash, size }),
      }),
      env,
      data: {},
    });
    assert.equal(missRes.status, 200);
    assert.equal((await missRes.json()).hit, false);

    // 2. 普通 PUT 上传（服务端计算真实 SHA-256 并写入唯一物理 Key）
    const putRes = await fileHandler({
      request: new Request('https://drive.test/api/file?key=copy1.txt', {
        method: 'PUT',
        headers: { 'X-Content-Sha256': hash },
        body: payload,
      }),
      env,
      data: {},
    });
    assert.equal(putRes.status, 200);
    assert.equal(r2._store.size, 1);
    const [physicalKey] = Array.from(r2._store.keys());
    assert.ok(physicalKey.startsWith('__vfs__/blobs/s_'), `expected __vfs__/blobs/s_ prefix, got ${physicalKey}`);

    // 3. 篡改 X-Content-Sha256 应被服务端完整性校验拦截且不残留物理块
    const badPutRes = await fileHandler({
      request: new Request('https://drive.test/api/file?key=bad.txt', {
        method: 'PUT',
        headers: { 'X-Content-Sha256': '0'.repeat(64) },
        body: payload,
      }),
      env,
      data: {},
    });
    assert.equal(badPutRes.status, 400);
    assert.equal(r2._store.size, 1);

    // 4. 相同内容上传到 nested/copy2.txt 命中秒传（0 次 R2 put，ref_count=2）
    r2._resetStats();
    const hitRes = await fileHandler({
      request: new Request('https://drive.test/api/file?action=instantUpload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'nested/copy2.txt', sha256: hash, size }),
      }),
      env,
      data: {},
    });
    assert.equal(hitRes.status, 200);
    const hitJson = await hitRes.json();
    assert.equal(hitJson.hit, true);
    assert.equal(r2._stats().putCount, 0);
    assert.equal(r2._store.size, 1);

    const blobRow = db.sqlite.prepare('SELECT ref_count FROM blobs WHERE sha256 = ?').get(hash);
    assert.equal(blobRow.ref_count, 2);

    // 验证统计面板返回准确去重节省空间
    const statusRes = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=indexStatus'),
      env,
      data: {},
    });
    const statusJson = await statusRes.json();
    assert.equal(statusJson.vfsEnabled, true);
    assert.equal(statusJson.totalSize, size * 2);
    assert.equal(statusJson.physicalSize, size);
    assert.equal(statusJson.savedBytes, size);

    // 5. 删除 copy1.txt -> ref_count 降为 1，物理 R2 对象必须保留，nested/copy2.txt 仍可读
    const del1 = await fileHandler({
      request: new Request('https://drive.test/api/file?key=copy1.txt', { method: 'DELETE' }),
      env,
      data: {},
    });
    assert.equal(del1.status, 200);
    assert.equal(r2._store.size, 1);
    const read2 = await fileHandler({
      request: new Request('https://drive.test/api/file?key=nested%2Fcopy2.txt'),
      env,
      data: {},
    });
    assert.equal(read2.status, 200);
    assert.equal(await read2.text(), payload);

    // 6. 删除最后一份副本 nested/copy2.txt -> ref_count 归零并物理删除 R2 对象
    const del2 = await fileHandler({
      request: new Request('https://drive.test/api/file?key=nested%2Fcopy2.txt', { method: 'DELETE' }),
      env,
      data: {},
    });
    assert.equal(del2.status, 200);
    assert.equal(r2._store.size, 0);
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS c FROM blobs').get().c, 0);
  });

  it('moves entire folder atomically in D1 with 0 R2 reads/writes, moves file_meta, and revokes old shares', async () => {
    const { db, r2, env } = setupVfsEnv({
      'proj/docs/a.txt': { body: 'alpha', etag: 'ea1' },
      'proj/docs/b.txt': { body: 'beta', etag: 'eb1' },
    });

    // 给 proj/docs/a.txt 加星标备注并生成分享链接
    await metaHandler({
      request: new Request('https://drive.test/api/meta?action=star', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'proj/docs/a.txt', starred: true }),
      }),
      env,
      data: {},
    });
    await metaHandler({
      request: new Request('https://drive.test/api/meta?action=note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'proj/docs/a.txt', note: '重要合同' }),
      }),
      env,
      data: {},
    });
    const shareRes = await shareHandler({
      request: new Request('https://drive.test/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'proj/docs/a.txt', ttlSeconds: 3600 }),
      }),
      env,
      data: {},
    });
    assert.equal(shareRes.status, 200);
    const shareJson = await shareRes.json();

    // 毫秒级移动整个 proj/ -> archive/proj/（0 次 R2 get/put/delete！）
    r2._resetStats();
    const moveRes = await fileHandler({
      request: new Request('https://drive.test/api/file?action=move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ from: 'proj/', to: 'archive/proj/', expandFolder: true }] }),
      }),
      env,
      data: {},
    });
    assert.equal(moveRes.status, 200);
    const moveJson = await moveRes.json();
    assert.equal(moveJson.vfs, true);
    assert.equal(moveJson.failedCount, 0);
    assert.equal(r2._stats().getCount, 0);
    assert.equal(r2._stats().putCount, 0);
    assert.equal(r2._stats().deleteCount, 0);

    // 验证新路径可读且内容无损
    const readNew = await fileHandler({
      request: new Request('https://drive.test/api/file?key=archive%2Fproj%2Fdocs%2Fa.txt'),
      env,
      data: {},
    });
    assert.equal(readNew.status, 200);
    assert.equal(await readNew.text(), 'alpha');

    // 验证 file_meta 跟随迁移
    const metaRow = db.sqlite.prepare('SELECT key, starred, note FROM file_meta').all().map(r => ({ ...r }));
    assert.deepEqual(metaRow, [{ key: 'archive/proj/docs/a.txt', starred: 1, note: '重要合同' }]);

    // 验证旧分享链接已自动撤销 (410)
    const token = shareJson.sharePath.replace('/s/', '');
    const dlOld = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}`),
      env,
      params: { token },
    });
    assert.equal(dlOld.status, 410);
  });

  it('supports multipart upload via multipart_uploads mapping and VFS share download via physical r2_key', async () => {
    const { db, r2, env } = setupVfsEnv();
    const part1 = 'chunk-one-';
    const part2 = 'chunk-two!';
    const fullText = part1 + part2;
    const sha = await sha256Of(fullText);

    const createRes = await fileHandler({
      request: new Request('https://drive.test/api/file?key=video%2Fclip.txt&action=createMultipart', {
        method: 'POST',
      }),
      env,
      data: {},
    });
    assert.equal(createRes.status, 200);
    const { uploadId } = await createRes.json();
    assert.ok(uploadId);

    const up1 = await fileHandler({
      request: new Request(`https://drive.test/api/file?key=video%2Fclip.txt&action=uploadPart&uploadId=${encodeURIComponent(uploadId)}&partNumber=1`, {
        method: 'PUT',
        body: part1,
      }),
      env,
      data: {},
    });
    const up2 = await fileHandler({
      request: new Request(`https://drive.test/api/file?key=video%2Fclip.txt&action=uploadPart&uploadId=${encodeURIComponent(uploadId)}&partNumber=2`, {
        method: 'PUT',
        body: part2,
      }),
      env,
      data: {},
    });
    const p1 = await up1.json();
    const p2 = await up2.json();

    const compRes = await fileHandler({
      request: new Request('https://drive.test/api/file?key=video%2Fclip.txt&action=completeMultipart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId,
          parts: [
            { partNumber: 1, etag: p1.etag },
            { partNumber: 2, etag: p2.etag },
          ],
          sha256: sha,
        }),
      }),
      env,
      data: {},
    });
    assert.equal(compRes.status, 200);
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS c FROM multipart_uploads').get().c, 0);

    // 验证物理 Key 存储在 __vfs__/blobs/u_ 且可通过分享直链正常下载
    const [physKey] = Array.from(r2._store.keys());
    assert.ok(physKey.startsWith('__vfs__/blobs/u_'));

    const shareRes = await shareHandler({
      request: new Request('https://drive.test/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'video/clip.txt', ttlSeconds: 3600 }),
      }),
      env,
      data: {},
    });
    assert.equal(shareRes.status, 200);
    const { sharePath } = await shareRes.json();
    const token = sharePath.replace('/s/', '');

    const dlRes = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}`),
      env,
      params: { token },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), fullText);
  });

  it('detects orphan blobs (respecting 10m grace period), cleans them safely, and adopts unmanaged console files without overwriting', async () => {
    const { db, r2, env } = setupVfsEnv({
      'existing.txt': { body: 'keep-me', etag: 'e_keep' },
    });

    // 放入 1 个过期孤儿 Blob（2 小时前）、1 个刚上传的保护期 Blob（1 分钟前）、1 个控制台手动上传的新文件
    await r2.put('__vfs__/blobs/s_deadbeef_orphan1', 'orphan-bytes', {
      uploaded: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    await r2.put('__vfs__/blobs/s_fresh_inflight', 'inflight-bytes', {
      uploaded: new Date(Date.now() - 60 * 1000),
    });
    await r2.put('console/manual.txt', 'from-r2-console', {
      uploaded: new Date(Date.now() - 3600 * 1000),
    });

    // 1. 扫描
    const scanRes = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=vfsHealthCheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'scan' }),
      }),
      env,
      data: {},
    });
    assert.equal(scanRes.status, 200);
    const scanJson = await scanRes.json();
    assert.equal(scanJson.done, true);
    assert.equal(scanJson.inFlightCount, 1);
    assert.deepEqual(scanJson.orphanBlobs.map(b => b.key), ['__vfs__/blobs/s_deadbeef_orphan1']);
    assert.deepEqual(scanJson.unmanagedLegacy.map(f => f.key), ['console/manual.txt']);

    // 2. 清理孤儿（即使请求里混入受保护的 existing.txt，也绝不删除）
    const cleanRes = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=vfsHealthCheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'cleanupOrphans',
          keys: ['__vfs__/blobs/s_deadbeef_orphan1', 'existing.txt'],
        }),
      }),
      env,
      data: {},
    });
    assert.equal(cleanRes.status, 200);
    const cleanJson = await cleanRes.json();
    assert.equal(cleanJson.deletedCount, 1);
    assert.equal(cleanJson.skippedProtected, 1);
    assert.equal(r2._store.has('__vfs__/blobs/s_deadbeef_orphan1'), false);
    assert.equal(r2._store.has('existing.txt'), true);
    assert.equal(r2._store.has('__vfs__/blobs/s_fresh_inflight'), true);

    // 3. 零拷贝纳管控制台文件（且不覆盖 existing.txt）
    const adoptRes = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=vfsHealthCheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'adoptLegacy',
          keys: ['console/manual.txt', 'existing.txt'],
        }),
      }),
      env,
      data: {},
    });
    assert.equal(adoptRes.status, 200);
    const adoptJson = await adoptRes.json();
    assert.equal(adoptJson.adoptedCount, 1);
    assert.equal(adoptJson.skippedCount, 1);

    // 验证纳管后可通过 /api/file 正常读取，且父目录 console/ 已物化
    const readAdopted = await fileHandler({
      request: new Request('https://drive.test/api/file?key=console%2Fmanual.txt'),
      env,
      data: {},
    });
    assert.equal(readAdopted.status, 200);
    assert.equal(await readAdopted.text(), 'from-r2-console');
    assert.ok(db.sqlite.prepare("SELECT key FROM objects WHERE key = 'console/' AND is_dir = 1").get());
  });
});

describe('PR #17 SSR folder share, per-share cookie isolation & D1 deep search (real SQLite 3)', () => {
  function seedVfsTree() {
    return setupVfsEnv({
      'docs/readme.txt': { body: 'Root readme content' },
      'docs/sub/nested.txt': { body: 'Nested secret guide' },
      'docs/sub/photo.jpg': { body: 'fake-jpg-bytes' },
      'other/note.md': { body: 'Other folder markdown' },
      'secret/top.txt': { body: 'Top secret outside share' },
      'finance/scan_001.pdf': { body: 'pdf-bytes-1' },
      'finance/invoice_100%_final.pdf': { body: 'pdf-bytes-2' },
      'finance/invoice_1000_final.pdf': { body: 'pdf-bytes-3' },
    });
  }

  it('creates folder share, renders zero-JS SSR directory & subdirs, downloads files, blocks traversal, and enforces maxDownloads', async () => {
    const { db, env } = seedVfsTree();

    // 1. 创建文件夹分享（限下载 1 次）
    const createRes = await shareHandler({
      request: new Request('https://drive.test/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/', ttlSeconds: 3600, maxDownloads: 1 }),
      }),
      env,
      data: {},
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.isDir, true);
    assert.equal(created.maxDownloads, 1);
    assert.ok(created.size > 0);
    const token = created.shareUrl.split('/s/')[1];
    assert.ok(token);

    // 2. GET /api/share 列表应返回 isDir: true
    const listRes = await shareHandler({
      request: new Request('https://drive.test/api/share', { method: 'GET' }),
      env,
      data: {},
    });
    const listJson = await listRes.json();
    assert.equal(listJson.shares[0].isDir, true);
    assert.equal(listJson.shares[0].key, 'docs/');

    // 3. GET /s/<token> 返回零 JS SSR 目录页且不泄露兄弟目录 secret/
    const rootPage = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}`, { method: 'GET' }),
      env,
      params: { token },
    });
    assert.equal(rootPage.status, 200);
    assert.match(rootPage.headers.get('Content-Security-Policy') || '', /default-src 'none'/);
    const rootHtml = await rootPage.text();
    assert.equal(rootHtml.includes('<script'), false);
    assert.ok(rootHtml.includes('readme.txt'));
    assert.ok(rootHtml.includes('sub'));
    assert.equal(rootHtml.includes('secret'), false);

    // 4. HEAD /s/<token> 返回 200 空响应体
    const headRes = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}`, { method: 'HEAD' }),
      env,
      params: { token },
    });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), '');

    // 5. 子目录浏览 ?p=sub/（不消耗下载次数）
    const subPage = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}?p=${encodeURIComponent('sub/')}`, { method: 'GET' }),
      env,
      params: { token },
    });
    assert.equal(subPage.status, 200);
    const subHtml = await subPage.text();
    assert.ok(subHtml.includes('返回上一级'));
    assert.ok(subHtml.includes('nested.txt'));
    assert.ok(subHtml.includes('photo.jpg'));

    // 6. 路径穿越拦截（?p= 与 ?dl=）
    for (const badQuery of [
      '?p=../secret/',
      '?p=https://evil.com/',
      '?dl=../secret/top.txt',
      '?dl=/etc/passwd',
      '?dl=sub/',
    ]) {
      const badRes = await shareDownloadHandler({
        request: new Request(`https://drive.test/s/${token}${badQuery}`, { method: 'GET' }),
        env,
        params: { token },
      });
      assert.equal(badRes.status, 400, `expected 400 for ${badQuery}`);
    }

    // 7. 下载子目录内文件 ?dl=sub/nested.txt（第 1 次成功并原子消耗 1 次额度）
    const dl1 = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}?dl=${encodeURIComponent('sub/nested.txt')}`, { method: 'GET' }),
      env,
      params: { token },
    });
    assert.equal(dl1.status, 200);
    assert.match(dl1.headers.get('Content-Disposition') || '', /^attachment;/);
    assert.match(dl1.headers.get('Content-Security-Policy') || '', /sandbox/);
    assert.equal(await dl1.text(), 'Nested secret guide');

    // 8. 第 2 次访问应返回 410（已达下载上限）
    const dl2 = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${token}?dl=readme.txt`, { method: 'GET' }),
      env,
      params: { token },
    });
    assert.equal(dl2.status, 410);
    const row = db.sqlite.prepare('SELECT download_count FROM share_links WHERE id = ?').get(created.id);
    assert.equal(row.download_count, 1);
  });

  it('enforces passcode verification with per-share HttpOnly Cookie and rejects cross-share cookie replay', async () => {
    const { env } = seedVfsTree();

    const [resA, resB] = await Promise.all([
      shareHandler({
        request: new Request('https://drive.test/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'docs/', ttlSeconds: 3600, passcode: 'AB12' }),
        }),
        env,
        data: {},
      }),
      shareHandler({
        request: new Request('https://drive.test/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'other/', ttlSeconds: 3600, passcode: 'CD34' }),
        }),
        env,
        data: {},
      }),
    ]);
    const tokenA = (await resA.json()).shareUrl.split('/s/')[1];
    const tokenB = (await resB.json()).shareUrl.split('/s/')[1];

    // 未解锁 GET 返回密码页并保留合法 next
    const gateRes = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}?p=${encodeURIComponent('sub/')}`),
      env,
      params: { token: tokenA },
    });
    assert.equal(gateRes.status, 200);
    const gateHtml = await gateRes.text();
    assert.ok(gateHtml.includes('验证并浏览'));
    assert.ok(gateHtml.includes('name="next" value="sub/"'));

    // 未解锁 HEAD 返回 401
    const headLocked = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}`, { method: 'HEAD' }),
      env,
      params: { token: tokenA },
    });
    assert.equal(headLocked.status, 401);

    // 错提取码返回 403
    const wrongPost = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}`, {
        method: 'POST',
        headers: {
          Origin: 'https://drive.test',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'passcode=ZZZZ&next=sub%2F',
      }),
      env,
      params: { token: tokenA },
    });
    assert.equal(wrongPost.status, 403);

    // 正确提取码签发 Path=/s/<tokenA> 的 HttpOnly Cookie 并 303 重定向
    const okPost = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}`, {
        method: 'POST',
        headers: {
          Origin: 'https://drive.test',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'passcode=AB12&next=sub%2F',
      }),
      env,
      params: { token: tokenA },
    });
    assert.equal(okPost.status, 303);
    assert.equal(okPost.headers.get('Location'), `/s/${encodeURIComponent(tokenA)}?p=sub%2F`);
    const setCookie = okPost.headers.get('Set-Cookie') || '';
    assert.ok(setCookie.includes(`Path=/s/${encodeURIComponent(tokenA)}`));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    assert.ok(setCookie.includes('Secure'));
    const cookiePair = setCookie.split(';')[0];

    // 恶意外部 next 不会造成开放重定向
    const evilNextPost = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}`, {
        method: 'POST',
        headers: {
          Origin: 'https://drive.test',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'passcode=AB12&next=https%3A%2F%2Fevil.com%2Fphish',
      }),
      env,
      params: { token: tokenA },
    });
    assert.equal(evilNextPost.status, 303);
    assert.equal(evilNextPost.headers.get('Location'), `/s/${encodeURIComponent(tokenA)}`);

    // 携带 Cookie 直接免密浏览与下载
    const authedSub = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}?p=sub%2F`, {
        headers: { Cookie: cookiePair },
      }),
      env,
      params: { token: tokenA },
    });
    assert.equal(authedSub.status, 200);
    assert.ok((await authedSub.text()).includes('nested.txt'));

    const authedDl = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenA}?dl=readme.txt`, {
        headers: { Cookie: cookiePair },
      }),
      env,
      params: { token: tokenA },
    });
    assert.equal(authedDl.status, 200);
    assert.equal(await authedDl.text(), 'Root readme content');

    // 跨分享重放攻击：拿分享 A 的 Cookie 访问分享 B 必须被拒绝（返回密码表单页）
    const replayB = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenB}`, {
        headers: { Cookie: cookiePair },
      }),
      env,
      params: { token: tokenB },
    });
    assert.equal(replayB.status, 200);
    const replayHtml = await replayB.text();
    assert.ok(replayHtml.includes('输入提取码'));
    assert.equal(replayHtml.includes('note.md'), false);
  });

  it('auto-revokes folder shares on folder move or delete (HTTP 410)', async () => {
    const { env } = seedVfsTree();

    const [resMove, resDel] = await Promise.all([
      shareHandler({
        request: new Request('https://drive.test/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'docs/', ttlSeconds: 3600 }),
        }),
        env,
        data: {},
      }),
      shareHandler({
        request: new Request('https://drive.test/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: 'other/', ttlSeconds: 3600 }),
        }),
        env,
        data: {},
      }),
    ]);
    const tokenMove = (await resMove.json()).shareUrl.split('/s/')[1];
    const tokenDel = (await resDel.json()).shareUrl.split('/s/')[1];

    // 移动 docs/ -> archive/docs/
    const moveRes = await fileHandler({
      request: new Request('https://drive.test/api/file?action=move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ from: 'docs/', to: 'archive/docs/', expandFolder: true }] }),
      }),
      env,
      data: {},
    });
    assert.equal(moveRes.status, 200);

    const movedAccess = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenMove}`),
      env,
      params: { token: tokenMove },
    });
    assert.equal(movedAccess.status, 410);
    assert.ok((await movedAccess.text()).includes('原文件夹已被移动或重命名'));

    // 删除 other/
    const delRes = await fileHandler({
      request: new Request('https://drive.test/api/file?action=batchDelete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: ['other/'], expandFolders: true }),
      }),
      env,
      data: {},
    });
    assert.equal(delRes.status, 200);

    const delAccess = await shareDownloadHandler({
      request: new Request(`https://drive.test/s/${tokenDel}`),
      env,
      params: { token: tokenDel },
    });
    assert.equal(delAccess.status, 410);
    assert.ok((await delAccess.text()).includes('原文件夹已被删除'));
  });

  it('supports D1 deep search across filename + file_meta.note with multi-term AND, starred, type, and LIKE escaping', async () => {
    const { env } = seedVfsTree();

    // 为 scan_001.pdf 和 photo.jpg 写入备注与星标
    const n1 = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'finance/scan_001.pdf', note: '2026 Q4 差旅报销发票' }),
      }),
      env,
      data: {},
    });
    assert.equal(n1.status, 200);
    const s1 = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=star', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'finance/scan_001.pdf', starred: true }),
      }),
      env,
      data: {},
    });
    assert.equal(s1.status, 200);
    const n2 = await metaHandler({
      request: new Request('https://drive.test/api/meta?action=note', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'docs/sub/photo.jpg', note: '东京团建报销凭证合影' }),
      }),
      env,
      data: {},
    });
    assert.equal(n2.status, 200);

    // 1. 仅按备注词搜索（文件名完全不含“报销”）
    const noteRes = await filesGetHandler({
      request: new Request(`https://drive.test/api/files?q=${encodeURIComponent('报销')}`),
      env,
      data: {},
    });
    assert.equal(noteRes.status, 200);
    const noteJson = await noteRes.json();
    assert.deepEqual(noteJson.matchedFields, ['name', 'note']);
    assert.deepEqual(noteJson.files.map(f => f.key), ['docs/sub/photo.jpg', 'finance/scan_001.pdf']);
    assert.equal(noteJson.files[0].matchedNote, true);
    assert.equal(noteJson.files[1].starred, true);

    // 2. 跨字段多词 AND（路径名 scan + 备注 报销）
    const crossRes = await filesGetHandler({
      request: new Request(`https://drive.test/api/files?q=${encodeURIComponent('scan 报销')}`),
      env,
      data: {},
    });
    const crossJson = await crossRes.json();
    assert.deepEqual(crossJson.files.map(f => f.key), ['finance/scan_001.pdf']);

    // 3. 结合 type=image 过滤
    const imgRes = await filesGetHandler({
      request: new Request(`https://drive.test/api/files?q=${encodeURIComponent('报销')}&type=image`),
      env,
      data: {},
    });
    const imgJson = await imgRes.json();
    assert.deepEqual(imgJson.files.map(f => f.key), ['docs/sub/photo.jpg']);

    // 4. 结合 starred=1 过滤
    const starRes = await filesGetHandler({
      request: new Request(`https://drive.test/api/files?q=${encodeURIComponent('报销')}&starred=1`),
      env,
      data: {},
    });
    const starJson = await starRes.json();
    assert.deepEqual(starJson.files.map(f => f.key), ['finance/scan_001.pdf']);

    // 5. LIKE 通配符 % 转义（100% 不能误匹配 1000）
    const escRes = await filesGetHandler({
      request: new Request(`https://drive.test/api/files?q=${encodeURIComponent('100%')}`),
      env,
      data: {},
    });
    const escJson = await escRes.json();
    assert.deepEqual(escJson.files.map(f => f.key), ['finance/invoice_100%_final.pdf']);
  });
});

