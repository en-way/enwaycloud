/**
 * functions/api/_d1/vfs.js
 * D1 虚拟文件系统（VFS）核心引擎：
 *   - 逻辑目录树（objects）与物理对象（blobs）彻底解耦
 *   - <= 50 MB 自动 SHA-256 秒传与并发去重
 *   - 毫秒级文件与整目录原子移动/重命名（0 R2 复制）
 *   - 原子引用计数回收（DELETE ... RETURNING 防并发双扣与 ABA 竞态）
 *   - O(直接子项) 目录列表、Multipart 映射与 VFS 健康巡检/孤儿清理/零拷贝纳管
 */

import { isValidKeyByteLength, validateAndNormalizeKey } from '../_utils.js';
import {
  nowSec,
  SQL_CHUNK_SIZE,
  VFS_BLOB_PREFIX,
  DEDUP_MAX_BYTES,
  SHA256_HEX_RE,
  nextPrefixUpperBound,
  parseKeyHierarchy,
} from './common.js';

const MAX_VFS_TREE_OPS = 2000;
const MULTIPART_EXPIRE_SECONDS = 7 * 24 * 60 * 60;

export async function isVfsReady(db) {
  if (!db) return false;
  try {
    const row = await db.prepare("SELECT value FROM app_meta WHERE key = 'vfs_version'").first();
    return Number(row?.value || 0) >= 1;
  } catch (_) {
    return false;
  }
}

export function buildAncestorDirStatements(db, keys) {
  const dirSet = new Set();
  const list = Array.isArray(keys) ? keys : [keys];
  for (const key of list) {
    if (!key) continue;
    const { ancestors } = parseKeyHierarchy(key);
    for (const dir of ancestors) {
      dirSet.add(dir);
    }
  }
  const stmts = [];
  for (const dirKey of Array.from(dirSet).sort()) {
    const { parentPrefix, name } = parseKeyHierarchy(dirKey);
    stmts.push(
      db.prepare(
        `INSERT OR IGNORE INTO objects
           (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
         VALUES (?, 0, NULL, 'application/x-directory', NULL, 1, NULL, NULL, ?, ?)`
      ).bind(dirKey, parentPrefix, name)
    );
  }
  return stmts;
}

export async function resolveVfsObject(db, key) {
  if (!db || !key) return null;
  const row = await db.prepare(
    `SELECT o.key, o.size, o.etag, o.content_type, o.uploaded_at, o.is_dir, o.blob_id, b.r2_key, b.sha256
     FROM objects o
     LEFT JOIN blobs b ON b.blob_id = o.blob_id
     WHERE o.key = ?`
  ).bind(key).first();
  if (!row) return null;
  return {
    key: row.key,
    size: Number(row.size || 0),
    etag: row.etag || null,
    contentType: row.content_type || null,
    uploadedAt: row.uploaded_at || null,
    isDir: Number(row.is_dir || 0) === 1,
    blobId: row.blob_id || null,
    r2Key: row.r2_key || null,
    sha256: row.sha256 || null,
  };
}

/**
 * 原子回收 ref_count <= 0 的 blobs，仅对本调用实际删掉的行返回 r2_key，彻底防并发误删
 */
export async function gcUnreferencedBlobs(db, blobIds) {
  if (!db) return [];
  const ids = Array.from(new Set((Array.isArray(blobIds) ? blobIds : [blobIds]).filter(Boolean)));
  if (ids.length === 0) return [];
  const r2Keys = [];
  for (let i = 0; i < ids.length; i += SQL_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const res = await db.prepare(
      `DELETE FROM blobs WHERE blob_id IN (${placeholders}) AND ref_count <= 0 RETURNING r2_key`
    ).bind(...chunk).all();
    for (const row of (res?.results || [])) {
      if (row?.r2_key) r2Keys.push(row.r2_key);
    }
  }
  return Array.from(new Set(r2Keys));
}

async function execBatchChunked(db, stmts, chunkSize = 80) {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await db.batch(stmts.slice(i, i + chunkSize));
  }
}

/**
 * <= 50 MB 自动 SHA-256 秒传：
 * 1. 先原子 UPDATE blobs SET ref_count = ref_count + 1 WHERE sha256 = ? AND size = ? AND ref_count > 0 RETURNING ...
 *    确保引用计数已锁定（>= 2），任何并发删除都无法回收该物理对象
 * 2. 在 D1 事务中写入逻辑节点、物化祖先目录、扣减被覆盖旧节点引用并撤销旧分享
 * 3. 若步骤 2 失败，立即回滚预留的 ref_count + 1
 */
export async function vfsInstantUpload(db, { key, sha256, size, contentType }) {
  if (!db || !key || !SHA256_HEX_RE.test(String(sha256 || ''))) {
    return { hit: false };
  }
  const numSize = Number(size);
  if (!Number.isInteger(numSize) || numSize < 0 || numSize > DEDUP_MAX_BYTES) {
    return { hit: false };
  }

  const existing = await db.prepare(
    'SELECT is_dir, blob_id FROM objects WHERE key = ?'
  ).bind(key).first();
  if (existing && Number(existing.is_dir || 0) === 1) {
    return { hit: false, conflictDir: true };
  }
  const oldBlobId = existing?.blob_id || null;

  const claimed = await db.prepare(
    `UPDATE blobs
     SET ref_count = ref_count + 1
     WHERE sha256 = ? AND size = ? AND ref_count > 0
     RETURNING blob_id, r2_key, size, etag`
  ).bind(sha256, numSize).first();

  if (!claimed?.blob_id) {
    return { hit: false };
  }

  const uploadedIso = new Date().toISOString();
  const t = nowSec();
  const { parentPrefix, name } = parseKeyHierarchy(key);
  const stmts = [
    ...buildAncestorDirStatements(db, [key]),
    db.prepare(
      `INSERT INTO objects
         (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
       VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         size = excluded.size,
         etag = excluded.etag,
         content_type = excluded.content_type,
         uploaded_at = excluded.uploaded_at,
         is_dir = 0,
         blob_id = excluded.blob_id,
         parent_prefix = excluded.parent_prefix,
         name = excluded.name`
    ).bind(key, Number(claimed.size || 0), claimed.etag || null, contentType || null, uploadedIso, claimed.blob_id, parentPrefix, name),
    db.prepare(
      "UPDATE share_links SET revoked_at = ?, revoke_reason = 'overwritten' WHERE revoked_at IS NULL AND object_key = ?"
    ).bind(t, key),
  ];

  // 若目标路径原有文件（不论指向同一 blob 还是旧 blob），旧引用被替换故需扣减 1
  if (oldBlobId) {
    stmts.push(
      db.prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE blob_id = ?').bind(oldBlobId)
    );
  }

  try {
    await db.batch(stmts);
  } catch (err) {
    await db.prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE blob_id = ?')
      .bind(claimed.blob_id)
      .run()
      .catch(() => {});
    throw err;
  }

  const gcR2Keys = (oldBlobId && oldBlobId !== claimed.blob_id)
    ? await gcUnreferencedBlobs(db, [oldBlobId])
    : [];

  return {
    hit: true,
    key,
    blobId: claimed.blob_id,
    etag: claimed.etag || null,
    size: Number(claimed.size || 0),
    uploadedAt: uploadedIso,
    gcR2Keys,
  };
}

/**
 * 提交已写入 R2 物理对象（唯一 r2Key）到 VFS：
 * - 若带合法 <= 50 MB sha256，自动处理并发同哈希去重（若竞争落败则复用胜出 blob 并返回自身多余 r2Key 供删除）
 * - 自动处理覆盖旧文件时的旧 blob 引用扣减与原子 GC
 */
export async function vfsCommitFile(db, { key, r2Key, sha256 = null, size = 0, etag = null, contentType = null, uploadedAt = null }) {
  const numSize = Math.max(0, Number(size || 0));
  const cleanSha = (typeof sha256 === 'string' && SHA256_HEX_RE.test(sha256) && numSize <= DEDUP_MAX_BYTES)
    ? sha256
    : null;
  const uploadedIso = uploadedAt instanceof Date
    ? uploadedAt.toISOString()
    : (typeof uploadedAt === 'string' && uploadedAt ? uploadedAt : new Date().toISOString());
  const t = nowSec();

  const existing = await db.prepare(
    'SELECT is_dir, blob_id FROM objects WHERE key = ?'
  ).bind(key).first();
  if (existing && Number(existing.is_dir || 0) === 1) {
    const err = new Error('目标路径已存在同名文件夹');
    err.status = 409;
    throw err;
  }
  const oldBlobId = existing?.blob_id || null;

  let activeBlobId = null;
  let activeEtag = etag || null;
  let deduped = false;
  const extraR2KeysToDelete = [];

  if (cleanSha) {
    const winner = await db.prepare(
      `UPDATE blobs
       SET ref_count = ref_count + 1
       WHERE sha256 = ? AND size = ? AND ref_count > 0
       RETURNING blob_id, etag`
    ).bind(cleanSha, numSize).first();
    if (winner?.blob_id) {
      activeBlobId = winner.blob_id;
      activeEtag = winner.etag || activeEtag;
      deduped = true;
      extraR2KeysToDelete.push(r2Key);
    } else {
      const candidateId = `b_${crypto.randomUUID().replace(/-/g, '')}`;
      const insRes = await db.prepare(
        `INSERT OR IGNORE INTO blobs (blob_id, r2_key, sha256, size, etag, ref_count, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).bind(candidateId, r2Key, cleanSha, numSize, activeEtag, t).run();
      if (Number(insRes?.meta?.changes ?? 0) === 1) {
        activeBlobId = candidateId;
      } else {
        // 极端竞态：微秒级内另一并发写入抢占了 sha256 唯一索引，再次尝试认领
        const retryWinner = await db.prepare(
          `UPDATE blobs
           SET ref_count = ref_count + 1
           WHERE sha256 = ? AND size = ? AND ref_count > 0
           RETURNING blob_id, etag`
        ).bind(cleanSha, numSize).first();
        if (retryWinner?.blob_id) {
          activeBlobId = retryWinner.blob_id;
          activeEtag = retryWinner.etag || activeEtag;
          deduped = true;
          extraR2KeysToDelete.push(r2Key);
        } else {
          // 兜底：若存在已归零未清理或大小不匹配行，不挂 sha256 直接落库，绝不让上传失败
          const fallbackId = `b_${crypto.randomUUID().replace(/-/g, '')}`;
          await db.prepare(
            `INSERT INTO blobs (blob_id, r2_key, sha256, size, etag, ref_count, created_at)
             VALUES (?, ?, NULL, ?, ?, 1, ?)`
          ).bind(fallbackId, r2Key, numSize, activeEtag, t).run();
          activeBlobId = fallbackId;
        }
      }
    }
  } else {
    const newId = `b_${crypto.randomUUID().replace(/-/g, '')}`;
    await db.prepare(
      `INSERT INTO blobs (blob_id, r2_key, sha256, size, etag, ref_count, created_at)
       VALUES (?, ?, NULL, ?, ?, 1, ?)`
    ).bind(newId, r2Key, numSize, activeEtag, t).run();
    activeBlobId = newId;
  }

  const { parentPrefix, name } = parseKeyHierarchy(key);
  const stmts = [
    ...buildAncestorDirStatements(db, [key]),
    db.prepare(
      `INSERT INTO objects
         (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
       VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         size = excluded.size,
         etag = excluded.etag,
         content_type = excluded.content_type,
         uploaded_at = excluded.uploaded_at,
         is_dir = 0,
         blob_id = excluded.blob_id,
         parent_prefix = excluded.parent_prefix,
         name = excluded.name`
    ).bind(key, numSize, activeEtag, contentType || null, uploadedIso, activeBlobId, parentPrefix, name),
    db.prepare(
      "UPDATE share_links SET revoked_at = ?, revoke_reason = 'overwritten' WHERE revoked_at IS NULL AND object_key = ?"
    ).bind(t, key),
  ];

  if (oldBlobId) {
    stmts.push(
      db.prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE blob_id = ?').bind(oldBlobId)
    );
  }

  try {
    await db.batch(stmts);
  } catch (err) {
    await db.prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE blob_id = ?')
      .bind(activeBlobId)
      .run()
      .catch(() => {});
    if (!deduped) {
      await gcUnreferencedBlobs(db, [activeBlobId]).catch(() => {});
    }
    throw err;
  }

  const oldGc = (oldBlobId && oldBlobId !== activeBlobId)
    ? await gcUnreferencedBlobs(db, [oldBlobId])
    : [];

  return {
    blobId: activeBlobId,
    etag: activeEtag,
    size: numSize,
    uploadedAt: uploadedIso,
    deduped,
    gcR2Keys: Array.from(new Set([...extraR2KeysToDelete, ...oldGc])),
  };
}

export async function vfsMkdir(db, key) {
  const { parentPrefix, name } = parseKeyHierarchy(key);
  const uploadedIso = new Date().toISOString();
  const stmts = [
    ...buildAncestorDirStatements(db, [key]),
    db.prepare(
      `INSERT INTO objects
         (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
       VALUES (?, 0, NULL, 'application/x-directory', ?, 1, NULL, NULL, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         is_dir = 1,
         parent_prefix = excluded.parent_prefix,
         name = excluded.name`
    ).bind(key, uploadedIso, parentPrefix, name),
  ];
  await db.batch(stmts);
}

export async function vfsIsDirEmpty(db, dirKey) {
  const row = await db.prepare(
    'SELECT 1 AS has_child FROM objects WHERE parent_prefix = ? LIMIT 1'
  ).bind(dirKey).first();
  return !row;
}

/**
 * 原子删除单个/批量 VFS 节点（含目录递归展开）：
 * - 使用 DELETE FROM objects ... RETURNING key, blob_id，并发重复删除绝不双扣 ref_count
 * - 同步删除 file_meta、撤销关联 share_links，并原子 GC 归零物理 Blob
 */
export async function vfsDeleteNodes(db, keys, { expandFolders = true, maxNodes = MAX_VFS_TREE_OPS } = {}) {
  const targetSet = new Set();
  const folderPrefixes = [];
  for (const k of keys) {
    if (!k) continue;
    targetSet.add(k);
    if (expandFolders && k.endsWith('/')) {
      folderPrefixes.push(k);
    }
  }

  // 折叠已被父目录覆盖的子目录前缀
  folderPrefixes.sort();
  const topFolders = [];
  for (const dir of folderPrefixes) {
    if (!topFolders.some(parent => dir.startsWith(parent))) {
      topFolders.push(dir);
    }
  }

  for (const dir of topFolders) {
    const upper = nextPrefixUpperBound(dir);
    const remainingBudget = Math.max(1, maxNodes - targetSet.size + 1);
    const rowsRes = await db.prepare(
      'SELECT key FROM objects WHERE key = ? OR (key >= ? AND key < ?) LIMIT ?'
    ).bind(dir, dir, upper, remainingBudget + 1).all();
    const rows = rowsRes?.results || [];
    for (const r of rows) {
      if (r?.key) targetSet.add(r.key);
      if (targetSet.size > maxNodes) {
        const err = new Error(`单次删除节点总数超过上限（${maxNodes} 项），请进入子目录分批删除`);
        err.status = 413;
        throw err;
      }
    }
  }

  const allKeys = Array.from(targetSet);
  const deletedKeys = [];
  const blobDecrementMap = new Map();

  for (let i = 0; i < allKeys.length; i += SQL_CHUNK_SIZE) {
    const chunk = allKeys.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const res = await db.prepare(
      `DELETE FROM objects WHERE key IN (${placeholders}) RETURNING key, blob_id`
    ).bind(...chunk).all();
    for (const row of (res?.results || [])) {
      if (row?.key) deletedKeys.push(row.key);
      if (row?.blob_id) {
        blobDecrementMap.set(row.blob_id, (blobDecrementMap.get(row.blob_id) || 0) + 1);
      }
    }
  }

  const t = nowSec();
  const sideStmts = [];
  for (let i = 0; i < allKeys.length; i += SQL_CHUNK_SIZE) {
    const chunk = allKeys.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    sideStmts.push(
      db.prepare(`DELETE FROM file_meta WHERE key IN (${placeholders})`).bind(...chunk)
    );
    sideStmts.push(
      db.prepare(
        `UPDATE share_links SET revoked_at = ?, revoke_reason = 'deleted'
         WHERE revoked_at IS NULL AND object_key IN (${placeholders})`
      ).bind(t, ...chunk)
    );
  }
  for (const [blobId, delta] of blobDecrementMap.entries()) {
    sideStmts.push(
      db.prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - ?) WHERE blob_id = ?').bind(delta, blobId)
    );
  }
  if (sideStmts.length > 0) {
    await execBatchChunked(db, sideStmts);
  }

  const gcR2Keys = await gcUnreferencedBlobs(db, Array.from(blobDecrementMap.keys()));

  return {
    requestedKeys: allKeys,
    deletedKeys,
    gcR2Keys,
  };
}

/**
 * 毫秒级 VFS 移动/重命名（单文件、多文件、整目录一次完成，0 R2 复制）：
 * - 自动展开目录后代节点（最多 2,000 节点）
 * - 校验冲突（非 overwrite 返回 409；overwrite 时精准扣减并 GC 被覆盖 Blob）
 * - 同步迁移 file_meta（星标/备注）并撤销旧路径/覆盖目标的 share_links
 */
export async function vfsMoveNodes(db, items, { allowOverwrite = false, maxNodes = MAX_VFS_TREE_OPS, inferContentType } = {}) {
  const expanded = [];
  const resultsMeta = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const fromKey = item.from;
    const toKey = item.to;

    if (fromKey === toKey) {
      resultsMeta.push({ from: fromKey, to: toKey, success: false, status: 400, error: '无效的源路径或目标路径' });
      continue;
    }
    if (fromKey.endsWith('/') !== toKey.endsWith('/')) {
      resultsMeta.push({ from: fromKey, to: toKey, success: false, status: 400, error: '源路径与目标路径类型不一致' });
      continue;
    }
    if (fromKey.endsWith('/') && toKey.startsWith(fromKey)) {
      return { ok: false, status: 400, error: '不能将文件夹移动到自身或其子目录下' };
    }

    if (fromKey.endsWith('/')) {
      const upper = nextPrefixUpperBound(fromKey);
      const rowsRes = await db.prepare(
        `SELECT key, size, etag, content_type, uploaded_at, is_dir, blob_id
         FROM objects
         WHERE key = ? OR (key >= ? AND key < ?)
         ORDER BY key ASC
         LIMIT ?`
      ).bind(fromKey, fromKey, upper, maxNodes + 1).all();
      const rows = rowsRes?.results || [];
      if (rows.length > maxNodes) {
        return { ok: false, status: 413, error: `目录内节点超过单次移动上限（${maxNodes} 项），请进入子目录分批移动` };
      }
      if (rows.length === 0) {
        resultsMeta.push({ from: fromKey, to: toKey, success: false, status: 404, error: '源文件夹不存在' });
        continue;
      }
      for (const row of rows) {
        const mappedTo = toKey + row.key.slice(fromKey.length);
        const check = validateAndNormalizeKey(mappedTo, { allowDir: true });
        if (!check.ok || !isValidKeyByteLength(check.key, 1024)) {
          return { ok: false, status: 400, error: check.ok ? '目标路径超过 1024 字节上限' : check.error };
        }
        expanded.push({ from: row.key, to: check.key, node: row, rootIndex: idx });
        if (expanded.length > maxNodes) {
          return { ok: false, status: 413, error: `展开后的移动节点总数超过上限（${maxNodes} 项），请分批操作` };
        }
      }
    } else {
      const row = await db.prepare(
        'SELECT key, size, etag, content_type, uploaded_at, is_dir, blob_id FROM objects WHERE key = ?'
      ).bind(fromKey).first();
      if (!row) {
        resultsMeta.push({ from: fromKey, to: toKey, success: false, status: 404, error: '源文件不存在' });
        continue;
      }
      expanded.push({ from: fromKey, to: toKey, node: row, rootIndex: idx });
    }
  }

  // 批内去重与交叉冲突校验（无论是否 overwrite 均拒绝以防数据丢失）
  const seenFrom = new Set();
  const seenTo = new Set();
  for (const entry of expanded) {
    if (seenFrom.has(entry.from) || seenTo.has(entry.to)) {
      return { ok: false, status: 400, error: '批内包含重复的源路径或目标路径，已拒绝执行以防覆盖冲突' };
    }
    seenFrom.add(entry.from);
    seenTo.add(entry.to);
  }
  for (const entry of expanded) {
    if (entry.from !== entry.to && seenFrom.has(entry.to)) {
      return { ok: false, status: 400, error: '批内存在交叉源/目标路径（如 a→b 与 b→a），请分步执行以防覆盖丢失' };
    }
  }

  if (expanded.length === 0) {
    return {
      ok: true,
      results: resultsMeta,
      movedMappings: [],
      gcR2Keys: [],
      affectedKeys: [],
    };
  }

  // 检查目标路径冲突
  const existingTargets = new Map();
  const toKeys = expanded.map(e => e.to);
  for (let i = 0; i < toKeys.length; i += SQL_CHUNK_SIZE) {
    const chunk = toKeys.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const res = await db.prepare(
      `SELECT key, is_dir, blob_id FROM objects WHERE key IN (${placeholders})`
    ).bind(...chunk).all();
    for (const r of (res?.results || [])) {
      existingTargets.set(r.key, r);
    }
  }

  const executable = [];
  const conflictRootIndexes = new Set();
  for (const entry of expanded) {
    const target = existingTargets.get(entry.to);
    if (!target) {
      executable.push(entry);
      continue;
    }
    const srcIsDir = Number(entry.node.is_dir || 0) === 1;
    const dstIsDir = Number(target.is_dir || 0) === 1;
    if (srcIsDir !== dstIsDir) {
      conflictRootIndexes.add(entry.rootIndex);
      resultsMeta.push({ from: entry.from, to: entry.to, success: false, status: 409, conflict: true, error: '目标路径存在不同类型同名项' });
      continue;
    }
    if (!allowOverwrite) {
      conflictRootIndexes.add(entry.rootIndex);
      resultsMeta.push({ from: entry.from, to: entry.to, success: false, status: 409, conflict: true, error: '目标路径已存在同名对象' });
      continue;
    }
    executable.push({ ...entry, overwrittenTarget: target });
  }

  // 若某个整目录移动触发了任意冲突，整棵目录回退跳过，避免移动一半
  const finalMoves = executable.filter(e => !conflictRootIndexes.has(e.rootIndex));
  if (finalMoves.length === 0) {
    return {
      ok: true,
      results: resultsMeta,
      movedMappings: [],
      gcR2Keys: [],
      affectedKeys: [],
    };
  }

  const t = nowSec();
  const stmts = [...buildAncestorDirStatements(db, finalMoves.map(m => m.to))];
  const overwrittenBlobCounts = new Map();
  const oldKeys = [];
  const overwrittenKeys = [];
  const affectedKeys = [];

  for (const entry of finalMoves) {
    const { from, to, node, overwrittenTarget } = entry;
    const isDir = Number(node.is_dir || 0) === 1;
    const { parentPrefix, name } = parseKeyHierarchy(to);
    const nextContentType = isDir
      ? 'application/x-directory'
      : (typeof inferContentType === 'function' ? inferContentType(to, { contentType: node.content_type }) : node.content_type);

    // 先写入新节点，再删除旧节点（已验证 seenFrom ∩ seenTo = ∅，确保绝不互相踩踏）
    stmts.push(
      db.prepare(
        `INSERT INTO objects
           (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           size = excluded.size,
           etag = excluded.etag,
           content_type = excluded.content_type,
           uploaded_at = excluded.uploaded_at,
           is_dir = excluded.is_dir,
           blob_id = excluded.blob_id,
           parent_prefix = excluded.parent_prefix,
           name = excluded.name`
      ).bind(
        to,
        Number(node.size || 0),
        node.etag || null,
        nextContentType || null,
        node.uploaded_at || null,
        isDir ? 1 : 0,
        isDir ? null : (node.blob_id || null),
        parentPrefix,
        name
      )
    );
    stmts.push(db.prepare('DELETE FROM objects WHERE key = ?').bind(from));

    // 同步迁移星标与备注（先删目标旧元数据防污染）
    stmts.push(db.prepare('DELETE FROM file_meta WHERE key = ?').bind(to));
    stmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO file_meta (key, starred, note, updated_at)
         SELECT ?, starred, note, updated_at FROM file_meta WHERE key = ?`
      ).bind(to, from)
    );
    stmts.push(db.prepare('DELETE FROM file_meta WHERE key = ?').bind(from));

    oldKeys.push(from);
    affectedKeys.push(from, to);
    if (overwrittenTarget) {
      overwrittenKeys.push(to);
      if (overwrittenTarget.blob_id) {
        overwrittenBlobCounts.set(
          overwrittenTarget.blob_id,
          (overwrittenBlobCounts.get(overwrittenTarget.blob_id) || 0) + 1
        );
      }
    }
    resultsMeta.push({ from, to, success: true });
  }

  for (let i = 0; i < oldKeys.length; i += SQL_CHUNK_SIZE) {
    const chunk = oldKeys.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    stmts.push(
      db.prepare(
        `UPDATE share_links SET revoked_at = ?, revoke_reason = 'moved'
         WHERE revoked_at IS NULL AND object_key IN (${placeholders})`
      ).bind(t, ...chunk)
    );
  }
  for (let i = 0; i < overwrittenKeys.length; i += SQL_CHUNK_SIZE) {
    const chunk = overwrittenKeys.slice(i, i + SQL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    stmts.push(
      db.prepare(
        `UPDATE share_links SET revoked_at = ?, revoke_reason = 'overwritten'
         WHERE revoked_at IS NULL AND object_key IN (${placeholders})`
      ).bind(t, ...chunk)
    );
  }
  for (const [blobId, delta] of overwrittenBlobCounts.entries()) {
    stmts.push(
      db.prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - ?) WHERE blob_id = ?').bind(delta, blobId)
    );
  }

  // <= 150 个语句直接放入单次 D1 事务（完全原子）；超大目录按安全块执行
  if (stmts.length <= 400) {
    await db.batch(stmts);
  } else {
    await execBatchChunked(db, stmts, 120);
  }

  const gcR2Keys = await gcUnreferencedBlobs(db, Array.from(overwrittenBlobCounts.keys()));

  return {
    ok: true,
    results: resultsMeta,
    movedMappings: finalMoves.map(m => ({ from: m.from, to: m.to })),
    gcR2Keys,
    affectedKeys: Array.from(new Set(affectedKeys)),
  };
}

// ─── VFS 高性能目录与全盘查询 ──────────────────────────────────────────────────

export async function vfsListDir(db, prefix = '', limit = 1000) {
  const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 1000));
  const res = await db.prepare(
    `SELECT key, size, etag, uploaded_at, is_dir
     FROM objects
     WHERE parent_prefix = ?
     ORDER BY is_dir DESC, name ASC
     LIMIT ?`
  ).bind(prefix, safeLimit + 1).all();
  const rows = Array.isArray(res?.results) ? res.results : [];
  const truncated = rows.length > safeLimit;
  const sliced = truncated ? rows.slice(0, safeLimit) : rows;
  const folders = [];
  const files = [];
  for (const r of sliced) {
    if (Number(r.is_dir || 0) === 1 || r.key.endsWith('/')) {
      folders.push(r.key);
    } else {
      files.push({
        key: r.key,
        size: Number(r.size || 0),
        uploaded: r.uploaded_at || null,
        etag: r.etag || null,
      });
    }
  }
  return {
    folders,
    files,
    truncated,
    cursor: null,
    prefix,
    vfs: true,
  };
}

export async function vfsListAll(db, limit = 5000) {
  const [rowsRes, objStats, blobStats] = await Promise.all([
    db.prepare(
      'SELECT key, size, etag, uploaded_at, is_dir FROM objects ORDER BY key ASC LIMIT ?'
    ).bind(limit + 1).all(),
    db.prepare(
      `SELECT
         COUNT(*) AS cnt,
         COALESCE(SUM(CASE WHEN is_dir = 0 THEN size ELSE 0 END), 0) AS logical_size
       FROM objects`
    ).first(),
    db.prepare(
      'SELECT COUNT(*) AS blob_cnt, COALESCE(SUM(size), 0) AS phys_size FROM blobs WHERE ref_count > 0'
    ).first(),
  ]);
  const rows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];
  const truncated = rows.length > limit;
  const sliced = truncated ? rows.slice(0, limit) : rows;
  const logicalSize = Number(objStats?.logical_size || 0);
  const physicalSize = Number(blobStats?.phys_size || 0);
  return {
    objects: sliced.map(r => ({
      key: r.key,
      size: Number(r.size || 0),
      uploaded: r.uploaded_at || null,
      etag: r.etag || null,
    })),
    totalSize: logicalSize,
    physicalSize,
    savedBytes: Math.max(0, logicalSize - physicalSize),
    blobCount: Number(blobStats?.blob_cnt || 0),
    totalCount: Number(objStats?.cnt || 0),
    truncated,
    vfs: true,
  };
}

export async function vfsListRecursive(db, prefix, limit = 3000) {
  const upper = nextPrefixUpperBound(prefix);
  const res = await db.prepare(
    `SELECT key, size, etag, uploaded_at, is_dir
     FROM objects
     WHERE key > ? AND key < ?
     ORDER BY key ASC
     LIMIT ?`
  ).bind(prefix, upper, limit + 1).all();
  const rows = Array.isArray(res?.results) ? res.results : [];
  const truncated = rows.length > limit;
  const sliced = truncated ? rows.slice(0, limit) : rows;
  const files = [];
  const emptyDirs = [];
  let totalSize = 0;
  for (const r of sliced) {
    if (Number(r.is_dir || 0) === 1 || r.key.endsWith('/')) {
      emptyDirs.push(r.key);
    } else {
      const sz = Number(r.size || 0);
      totalSize += sz;
      files.push({
        key: r.key,
        size: sz,
        uploaded: r.uploaded_at || null,
        etag: r.etag || null,
      });
    }
  }
  return { files, emptyDirs, totalSize, truncated };
}

// ─── Multipart 上传物理 Key 映射 ───────────────────────────────────────────────

export async function vfsRegisterMultipart(db, { uploadId, r2Key, logicalKey }) {
  if (!db || !uploadId || !r2Key) return;
  await db.prepare(
    'INSERT OR REPLACE INTO multipart_uploads (upload_id, r2_key, logical_key, created_at) VALUES (?, ?, ?, ?)'
  ).bind(uploadId, r2Key, logicalKey, nowSec()).run();
}

export async function vfsLookupMultipart(db, uploadId, logicalKey = '') {
  if (!db || !uploadId) return null;
  const row = await db.prepare(
    'SELECT upload_id, r2_key, logical_key, created_at FROM multipart_uploads WHERE upload_id = ?'
  ).bind(uploadId).first();
  if (!row) return null;
  if (logicalKey && row.logical_key !== logicalKey) return null;
  return {
    uploadId: row.upload_id,
    r2Key: row.r2_key,
    logicalKey: row.logical_key,
    createdAt: Number(row.created_at || 0),
  };
}

export async function vfsDeleteMultipart(db, uploadId) {
  if (!db || !uploadId) return;
  await db.prepare('DELETE FROM multipart_uploads WHERE upload_id = ?').bind(uploadId).run();
}

export async function vfsCleanupExpiredMultiparts(db) {
  if (!db) return 0;
  const cutoff = nowSec() - MULTIPART_EXPIRE_SECONDS;
  const res = await db.prepare('DELETE FROM multipart_uploads WHERE created_at < ?').bind(cutoff).run();
  return Number(res?.meta?.changes ?? 0);
}

// ─── VFS 健康巡检、引用校准与零拷贝纳管 ─────────────────────────────────────────

export async function vfsReconcileRefCounts(db) {
  if (!db) return { repairedCount: 0, zeroRefCount: 0 };
  const updRes = await db.prepare(
    `UPDATE blobs
     SET ref_count = (SELECT COUNT(*) FROM objects WHERE objects.blob_id = blobs.blob_id)
     WHERE ref_count != (SELECT COUNT(*) FROM objects WHERE objects.blob_id = blobs.blob_id)`
  ).run();
  const zeroRow = await db.prepare('SELECT COUNT(*) AS cnt FROM blobs WHERE ref_count <= 0').first();
  return {
    repairedCount: Number(updRes?.meta?.changes ?? 0),
    zeroRefCount: Number(zeroRow?.cnt ?? 0),
  };
}

export async function vfsGetActiveBlobR2Keys(db) {
  if (!db) return new Set();
  const res = await db.prepare('SELECT r2_key FROM blobs WHERE ref_count > 0').all();
  return new Set((res?.results || []).map(r => r.r2_key).filter(Boolean));
}

export async function vfsGetActiveMultipartR2Keys(db) {
  if (!db) return new Set();
  const cutoff = nowSec() - MULTIPART_EXPIRE_SECONDS;
  const res = await db.prepare('SELECT r2_key FROM multipart_uploads WHERE created_at >= ?').bind(cutoff).all();
  return new Set((res?.results || []).map(r => r.r2_key).filter(Boolean));
}

export async function vfsPurgeZeroRefBlobs(db) {
  if (!db) return [];
  const res = await db.prepare('DELETE FROM blobs WHERE ref_count <= 0 RETURNING r2_key').all();
  return (res?.results || []).map(r => r.r2_key).filter(Boolean);
}

/**
 * 原地零拷贝纳管 R2 控制台手动上传的未追踪文件（绝不覆盖已有 VFS 节点，跳过 __vfs__/ 内部前缀）
 */
export async function vfsAdoptLegacyObjects(db, r2Objects) {
  if (!db || !Array.isArray(r2Objects) || r2Objects.length === 0) {
    return { adoptedCount: 0, skippedCount: 0 };
  }
  const t = nowSec();
  let adoptedCount = 0;
  let skippedCount = 0;

  // 先读取所有已存在的 objects key 与 blobs r2_key
  const validItems = [];
  for (const obj of r2Objects) {
    const rawKey = String(obj?.key || '');
    if (!rawKey || rawKey.startsWith(VFS_BLOB_PREFIX)) {
      skippedCount++;
      continue;
    }
    const isDirPlaceholder = rawKey.endsWith('/') && Number(obj.size || 0) === 0;
    const check = validateAndNormalizeKey(rawKey, { allowDir: true });
    if (!check.ok || check.key !== rawKey) {
      skippedCount++;
      continue;
    }
    validItems.push({ obj, key: rawKey, isDirPlaceholder });
  }

  for (let i = 0; i < validItems.length; i += 25) {
    const chunk = validItems.slice(i, i + 25);
    const keys = chunk.map(c => c.key);
    const placeholders = keys.map(() => '?').join(',');
    const [existingObjsRes, existingBlobsRes] = await Promise.all([
      db.prepare(`SELECT key FROM objects WHERE key IN (${placeholders})`).bind(...keys).all(),
      db.prepare(`SELECT r2_key FROM blobs WHERE r2_key IN (${placeholders})`).bind(...keys).all(),
    ]);
    const existingObjSet = new Set((existingObjsRes?.results || []).map(r => r.key));
    const existingBlobSet = new Set((existingBlobsRes?.results || []).map(r => r.r2_key));

    const stmts = [];
    for (const entry of chunk) {
      if (existingObjSet.has(entry.key) || (!entry.isDirPlaceholder && existingBlobSet.has(entry.key))) {
        skippedCount++;
        continue;
      }
      const { obj, key, isDirPlaceholder } = entry;
      const uploadedIso = obj.uploaded instanceof Date
        ? obj.uploaded.toISOString()
        : (typeof obj.uploaded === 'string' && obj.uploaded ? obj.uploaded : new Date().toISOString());
      const { parentPrefix, name } = parseKeyHierarchy(key);

      stmts.push(...buildAncestorDirStatements(db, [key]));
      if (isDirPlaceholder) {
        stmts.push(
          db.prepare(
            `INSERT OR IGNORE INTO objects
               (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
             VALUES (?, 0, NULL, 'application/x-directory', ?, 1, NULL, NULL, ?, ?)`
          ).bind(key, uploadedIso, parentPrefix, name)
        );
      } else {
        const blobId = `legacy:${key}`;
        stmts.push(
          db.prepare(
            `INSERT OR IGNORE INTO blobs (blob_id, r2_key, sha256, size, etag, ref_count, created_at)
             VALUES (?, ?, NULL, ?, ?, 1, ?)`
          ).bind(blobId, key, Number(obj.size || 0), obj.etag || null, t)
        );
        stmts.push(
          db.prepare(
            `INSERT OR IGNORE INTO objects
               (key, size, etag, content_type, uploaded_at, is_dir, sync_token, blob_id, parent_prefix, name)
             VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`
          ).bind(
            key,
            Number(obj.size || 0),
            obj.etag || null,
            obj.contentType || obj.httpMetadata?.contentType || null,
            uploadedIso,
            blobId,
            parentPrefix,
            name
          )
        );
      }
      adoptedCount++;
    }
    if (stmts.length > 0) {
      await db.batch(stmts);
    }
  }

  return { adoptedCount, skippedCount };
}
