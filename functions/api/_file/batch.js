/**
 * functions/api/_file/batch.js
 * 删除、批量原子删除与移动/重命名处理器
 * - VFS 模式：毫秒级 D1 事务移动/重命名整目录（0 R2 复制）+ 原子引用计数物理回收（无回收站）
 * - 降级模式（无 DB）：保留原有 R2 流式复制与批量删除逻辑
 */

import { validateAndNormalizeKey, jsonResponse, logStructured, readTextWithLimit } from '../_utils.js';
import { inferContentType } from './mime.js';
import {
  MAX_JSON_BODY_BYTES,
  MOVE_CONCURRENCY,
  getRequestId,
  isPlainObject,
  purgeEdgeCache,
  listAllUnderPrefix,
} from './common.js';
import {
  isVfsReady,
  vfsIsDirEmpty,
  vfsDeleteNodes,
  vfsMoveNodes,
  deleteIndexedObjects,
  moveIndexedObjects,
  deleteFileMeta,
  moveFileMeta,
  revokeSharesByKeys,
  recordAuditLog,
  runD1IndexWrite,
  runD1SideEffect,
} from '../_d1.js';

const MAX_EXPANDED_MOVE_ITEMS = 6; // 仅用于无 DB 降级模式下的 R2 流式复制上限

async function deletePhysicalBlobsSafely(bucket, r2Keys, requestId, label) {
  if (!bucket || !Array.isArray(r2Keys) || r2Keys.length === 0) return;
  const unique = Array.from(new Set(r2Keys.filter(Boolean)));
  for (let i = 0; i < unique.length; i += 1000) {
    const chunk = unique.slice(i, i + 1000);
    try {
      await bucket.delete(chunk.length === 1 ? chunk[0] : chunk);
    } catch (err) {
      logStructured('warn', 'vfs.r2_gc_delete_failed', {
        requestId,
        label,
        count: chunk.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * DELETE /api/file?key=xxx
 * 删除文件或空文件夹
 */
export async function handleDelete(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: true });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  try {
    if (env.DB && await isVfsReady(env.DB)) {
      if (key.endsWith('/')) {
        const empty = await vfsIsDirEmpty(env.DB, key);
        if (!empty) {
          return jsonResponse({ error: '文件夹不为空，无法删除' }, 409);
        }
      }
      const delRes = await vfsDeleteNodes(env.DB, [key], { expandFolders: false });
      await deletePhysicalBlobsSafely(env.R2_BUCKET, delRes.gcR2Keys, requestId, 'delete.gc');
      purgeEdgeCache(context, request.url, key);
      recordAuditLog(context, env, request, {
        action: 'file.delete',
        targetKey: key,
      });
      return jsonResponse({ success: true, key, message: '删除成功' });
    }

    if (key.endsWith('/')) {
      const listed = await env.R2_BUCKET.list({ prefix: key, limit: 2 });
      const nonPlaceholder = (listed.objects || []).filter(obj => obj.key !== key);
      if (nonPlaceholder.length > 0 || (listed.delimitedPrefixes || []).length > 0) {
        return jsonResponse({ error: '文件夹不为空，无法删除' }, 409);
      }
    }

    await env.R2_BUCKET.delete(key);
    purgeEdgeCache(context, request.url, key);
    if (env.DB) {
      await Promise.all([
        runD1IndexWrite(env.DB, requestId, 'delete.objects', () => deleteIndexedObjects(env.DB, [key])),
        runD1SideEffect(requestId, 'delete.file_meta', () => deleteFileMeta(env.DB, [key])),
        runD1SideEffect(requestId, 'delete.revoke_shares', () => revokeSharesByKeys(env.DB, [key], 'deleted')),
      ]);
      recordAuditLog(context, env, request, {
        action: 'file.delete',
        targetKey: key,
      });
    }
    return jsonResponse({ success: true, key, message: '删除成功' });
  } catch (err) {
    logStructured('error', 'file.delete_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '删除失败，请稍后重试' }, 500);
  }
}

/**
 * POST /api/file?action=batchDelete
 * Body: { keys: string[], expandFolders?: boolean }
 */
export async function handleBatchDelete(request, env, context) {
  const requestId = getRequestId(context);
  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
  }

  const bodyRead = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!bodyRead.ok) {
    if (bodyRead.reason === 'too_large') {
      return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
    }
    return jsonResponse({
      error: bodyRead.reason === 'invalid_utf8' ? '请求体不是有效的 UTF-8 编码' : '读取请求体失败',
    }, 400);
  }

  let body = null;
  try {
    body = JSON.parse(bodyRead.text);
  } catch (_) {
    return jsonResponse({ error: '请求体必须为有效 JSON' }, 400);
  }

  if (!isPlainObject(body)) {
    return jsonResponse({ error: '请求体必须为 JSON 对象' }, 400);
  }

  try {
    const { keys, expandFolders } = body;

    if (!Array.isArray(keys) || keys.length === 0) {
      return jsonResponse({ error: '缺少有效的 keys 数组' }, 400);
    }

    const keySet = new Set();
    for (const rawKey of keys) {
      if (typeof rawKey !== 'string') {
        return jsonResponse({ error: 'keys 中包含非法元素' }, 400);
      }
      const check = validateAndNormalizeKey(rawKey, { allowDir: true });
      if (!check.ok) {
        return jsonResponse({ error: check.error }, 400);
      }
      keySet.add(check.key);
    }

    if (keySet.size === 0) {
      return jsonResponse({ error: 'keys 列表中无有效项' }, 400);
    }
    if (keySet.size > 1000) {
      return jsonResponse({ error: '单次批量删除最多支持 1000 个对象，请分批操作' }, 400);
    }

    // VFS 快速路径：直接通过 D1 展开目录并原子扣减引用，仅物理删除归零 Blob（0 R2 list 开销）
    if (env.DB && await isVfsReady(env.DB)) {
      const delRes = await vfsDeleteNodes(env.DB, Array.from(keySet), { expandFolders: true });
      await deletePhysicalBlobsSafely(env.R2_BUCKET, delRes.gcR2Keys, requestId, 'batchDelete.gc');
      const affected = delRes.requestedKeys.length > 0 ? delRes.requestedKeys : Array.from(keySet);
      purgeEdgeCache(context, request.url, affected);
      recordAuditLog(context, env, request, {
        action: 'file.batch_delete',
        targetKey: affected[0] || '',
        detail: `删除 ${affected.length} 项（回收物理块 ${delRes.gcR2Keys.length} 个）`,
      });
      return jsonResponse({
        success: true,
        message: `成功批量删除 ${affected.length} 个项目`,
        deletedCount: affected.length,
        deletedKeys: affected,
        reclaimedBlobs: delRes.gcR2Keys.length,
      });
    }

    // 降级模式（无 DB）
    if (expandFolders) {
      const rawFolders = Array.from(keySet).filter(k => k.endsWith('/')).sort();
      const folderKeys = [];
      for (const fKey of rawFolders) {
        if (!folderKeys.some(parent => fKey.startsWith(parent))) {
          folderKeys.push(fKey);
        }
      }
      const MAX_BATCH_DELETE_LIST_CALLS = 16;
      let remainingListCalls = MAX_BATCH_DELETE_LIST_CALLS;
      for (const fKey of folderKeys) {
        if (remainingListCalls <= 0) {
          return jsonResponse({ error: '单次展开删除的文件夹数量过多（超出安全子请求上限），请减少勾选数量后分批删除' }, 413);
        }
        const remainingObjBudget = Math.max(1, 1001 - keySet.size);
        const { objects, truncated, pagesUsed } = await listAllUnderPrefix(
          env.R2_BUCKET,
          fKey,
          Math.min(2, remainingListCalls),
          { maxObjects: remainingObjBudget }
        );
        remainingListCalls -= (pagesUsed || 1);
        if (truncated) {
          return jsonResponse({ error: `文件夹「${fKey}」内对象数量超出单次展开上限，请进入子目录分批删除` }, 413);
        }
        for (const obj of objects) {
          keySet.add(obj.key);
          if (keySet.size > 1000) {
            return jsonResponse({ error: '展开后的待删除对象总数超过 1000 个，请分批操作' }, 413);
          }
        }
      }
    }

    const validKeys = Array.from(keySet);
    await env.R2_BUCKET.delete(validKeys);

    purgeEdgeCache(context, request.url, validKeys);
    if (env.DB) {
      await Promise.all([
        runD1IndexWrite(env.DB, requestId, 'batch_delete.objects', () => deleteIndexedObjects(env.DB, validKeys)),
        runD1SideEffect(requestId, 'batch_delete.file_meta', () => deleteFileMeta(env.DB, validKeys)),
        runD1SideEffect(requestId, 'batch_delete.revoke_shares', () => revokeSharesByKeys(env.DB, validKeys, 'deleted')),
      ]);
      recordAuditLog(context, env, request, {
        action: 'file.batch_delete',
        targetKey: validKeys[0] || '',
        detail: `删除 ${validKeys.length} 项`,
      });
    }

    return jsonResponse({
      success: true,
      message: `成功批量删除 ${validKeys.length} 个项目`,
      deletedCount: validKeys.length,
      deletedKeys: validKeys,
    });
  } catch (err) {
    if (err && err.status === 413) {
      return jsonResponse({ error: err.message }, 413);
    }
    logStructured('error', 'file.batch_delete_failed', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '批量删除失败，请稍后重试' }, 500);
  }
}

/**
 * POST /api/file?action=move
 * Body: { items: [{ from: string, to: string, expandFolder?: boolean }], overwrite?: boolean }
 */
export async function handleMove(request, env, context) {
  const requestId = getRequestId(context);
  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
  }

  const bodyRead = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!bodyRead.ok) {
    if (bodyRead.reason === 'too_large') {
      return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
    }
    return jsonResponse({
      error: bodyRead.reason === 'invalid_utf8' ? '请求体不是有效的 UTF-8 编码' : '读取请求体失败',
    }, 400);
  }

  let body = null;
  try {
    body = JSON.parse(bodyRead.text);
  } catch (_) {
    return jsonResponse({ error: '请求体必须为有效 JSON' }, 400);
  }

  if (!isPlainObject(body)) {
    return jsonResponse({ error: '请求体必须为 JSON 对象' }, 400);
  }

  try {
    const { items } = body;
    const allowOverwrite = body.overwrite === true;

    if (!Array.isArray(items) || items.length === 0) {
      return jsonResponse({ error: '缺少有效的 items 数组' }, 400);
    }
    if (items.length > 500) {
      return jsonResponse({ error: '单次移动最多支持 500 个项目，请分批操作' }, 400);
    }

    // VFS 毫秒级事务路径（0 R2 复制，支持单文件/多文件/整目录一次原子移动）
    if (env.DB && await isVfsReady(env.DB)) {
      const normalizedItems = [];
      for (const item of items) {
        if (!isPlainObject(item) || typeof item.from !== 'string' || typeof item.to !== 'string') {
          return jsonResponse({ error: 'items 中包含非法元素' }, 400);
        }
        const fromCheck = validateAndNormalizeKey(item.from, { allowDir: true });
        const toCheck = validateAndNormalizeKey(item.to, { allowDir: true });
        if (!fromCheck.ok || !toCheck.ok) {
          return jsonResponse({ error: !fromCheck.ok ? fromCheck.error : toCheck.error }, 400);
        }
        normalizedItems.push({ from: fromCheck.key, to: toCheck.key });
      }

      const vfsRes = await vfsMoveNodes(env.DB, normalizedItems, {
        allowOverwrite,
        inferContentType,
      });
      if (!vfsRes.ok) {
        return jsonResponse({ error: vfsRes.error }, vfsRes.status || 400);
      }

      if (vfsRes.gcR2Keys.length > 0) {
        await deletePhysicalBlobsSafely(env.R2_BUCKET, vfsRes.gcR2Keys, requestId, 'move.gc');
      }
      if (vfsRes.affectedKeys.length > 0) {
        purgeEdgeCache(context, request.url, vfsRes.affectedKeys);
      }
      if (vfsRes.movedMappings.length > 0) {
        recordAuditLog(context, env, request, {
          action: 'file.move',
          targetKey: `${vfsRes.movedMappings[0].from} → ${vfsRes.movedMappings[0].to}`,
          detail: vfsRes.movedMappings.length > 1 ? `VFS 瞬移共 ${vfsRes.movedMappings.length} 项` : 'VFS 瞬移',
        });
      }

      const results = vfsRes.results;
      const movedCount = results.filter(r => r && r.success).length;
      const failedCount = results.length - movedCount;

      if (movedCount === 0 && failedCount > 0) {
        const hasConflict = results.some(r => r && (r.conflict || r.status === 409));
        const allBadRequest = results.every(r => !r || r.status === 400);
        const httpStatus = hasConflict ? 409 : (allBadRequest ? 400 : 404);
        return jsonResponse({
          success: false,
          error: results[0]?.error || '移动失败，未找到源对象',
          movedCount: 0,
          failedCount,
          results,
          vfs: true,
        }, httpStatus);
      }

      return jsonResponse({
        success: true,
        message: failedCount > 0
          ? `部分移动成功（成功 ${movedCount} 项，失败 ${failedCount} 项）`
          : `成功移动/重命名 ${movedCount} 个项目`,
        movedCount,
        failedCount,
        results,
        vfs: true,
      });
    }

    // 非 VFS 降级路径（Preview 无 DB 绑定）
    const expandedItems = [];
    let usedExpandFolder = false;
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.from !== 'string' || typeof item.to !== 'string') {
        return jsonResponse({ error: 'items 中包含非法元素' }, 400);
      }

      const fromCheck = validateAndNormalizeKey(item.from, { allowDir: true });
      const toCheck = validateAndNormalizeKey(item.to, { allowDir: true });
      if (!fromCheck.ok || !toCheck.ok) {
        return jsonResponse({ error: !fromCheck.ok ? fromCheck.error : toCheck.error }, 400);
      }
      const fromKey = fromCheck.key;
      const toKey = toCheck.key;

      if (fromKey.endsWith('/') !== toKey.endsWith('/')) {
        return jsonResponse({ error: '源路径与目标路径类型不一致（文件与文件夹不能互转）' }, 400);
      }

      if (fromKey.endsWith('/') && toKey.startsWith(fromKey)) {
        return jsonResponse({ error: '不能将文件夹移动到自身或其子目录下' }, 400);
      }

      if (item.expandFolder && fromKey.endsWith('/') && toKey.endsWith('/')) {
        usedExpandFolder = true;
        const { objects: objs, truncated } = await listAllUnderPrefix(
          env.R2_BUCKET,
          fromKey,
          1,
          { limit: MAX_EXPANDED_MOVE_ITEMS + 1, maxObjects: MAX_EXPANDED_MOVE_ITEMS + 1 }
        );
        if (truncated || objs.length > MAX_EXPANDED_MOVE_ITEMS) {
          return jsonResponse(
            { error: `目录内对象超过单次安全移动上限（${MAX_EXPANDED_MOVE_ITEMS} 项），请先展开列表后分片移动` },
            400
          );
        }
        if (objs.length === 0) {
          expandedItems.push({ from: fromKey, to: toKey });
        } else {
          for (const obj of objs) {
            const dstCheck = validateAndNormalizeKey(toKey + obj.key.slice(fromKey.length), { allowDir: true });
            if (!dstCheck.ok) {
              return jsonResponse({ error: dstCheck.error }, 400);
            }
            expandedItems.push({
              from: obj.key,
              to: dstCheck.key,
            });
            if (expandedItems.length > MAX_EXPANDED_MOVE_ITEMS) {
              return jsonResponse(
                { error: `目录内对象超过单次安全移动上限（${MAX_EXPANDED_MOVE_ITEMS} 项），请先展开列表后分片移动` },
                400
              );
            }
          }
        }
      } else {
        expandedItems.push({ from: fromKey, to: toKey });
      }
      if (usedExpandFolder && expandedItems.length > MAX_EXPANDED_MOVE_ITEMS) {
        return jsonResponse(
          { error: `展开后的移动对象超过单次安全上限（${MAX_EXPANDED_MOVE_ITEMS} 项），请先展开列表后分片移动` },
          400
        );
      }
      if (expandedItems.length > 500) {
        return jsonResponse({ error: '展开后的移动对象总数超过 500 个，请分批操作' }, 413);
      }
    }

    const validItems = expandedItems;
    const results = new Array(validItems.length);
    const affectedCacheKeys = [];
    const copiedEntries = [];

    const seenFromKeys = new Set();
    const seenToKeys = new Set();
    for (const item of validItems) {
      if (item.from && item.to && item.from.endsWith('/') && item.to.startsWith(item.from)) {
        return jsonResponse({ error: '不能将文件夹移动到自身或其子目录下' }, 400);
      }
      if (seenFromKeys.has(item.from) || seenToKeys.has(item.to)) {
        return jsonResponse({ error: '批内包含重复的源路径或目标路径，已拒绝执行以防覆盖冲突' }, 400);
      }
      seenFromKeys.add(item.from);
      seenToKeys.add(item.to);
    }

    for (const item of validItems) {
      if (item.from !== item.to && seenFromKeys.has(item.to)) {
        return jsonResponse({ error: '批内存在交叉源/目标路径（如 a→b 与 b→a），请分步执行以防覆盖丢失' }, 400);
      }
    }

    let cursorIdx = 0;
    async function moveWorker() {
      while (cursorIdx < validItems.length) {
        const idx = cursorIdx++;
        const item = validItems[idx];
        const fromKey = item.from;
        const toKey = item.to;

        if (!fromKey || !toKey || fromKey === toKey) {
          results[idx] = { from: item.from, to: item.to, success: false, status: 400, error: '无效的源路径或目标路径' };
          continue;
        }

        if (fromKey.endsWith('/') !== toKey.endsWith('/')) {
          results[idx] = { from: fromKey, to: toKey, success: false, status: 400, error: '源路径与目标路径类型不一致' };
          continue;
        }

        let srcObj = null;
        try {
          if (!allowOverwrite) {
            const dstExisting = typeof env.R2_BUCKET.head === 'function'
              ? await env.R2_BUCKET.head(toKey)
              : await env.R2_BUCKET.get(toKey);
            if (dstExisting) {
              if (dstExisting.body && typeof dstExisting.body.cancel === 'function') {
                try { await dstExisting.body.cancel(); } catch (_) {}
              }
              results[idx] = { from: fromKey, to: toKey, success: false, status: 409, conflict: true, error: '目标路径已存在同名对象' };
              continue;
            }
          }

          srcObj = await env.R2_BUCKET.get(fromKey);
          if (!srcObj) {
            if (fromKey.endsWith('/')) {
              affectedCacheKeys.push(fromKey, toKey);
              results[idx] = { from: fromKey, to: toKey, success: true, virtualFolder: true };
              continue;
            }
            results[idx] = { from: fromKey, to: toKey, success: false, status: 404, error: '源文件不存在' };
            continue;
          }

          let objBody = '';
          if (srcObj.size === 0 || !srcObj.body) {
            if (srcObj.body && typeof srcObj.body.cancel === 'function' && !srcObj.body.locked) {
              try { await srcObj.body.cancel(); } catch (_) {}
            }
          } else {
            objBody = srcObj.body;
          }
          const nextContentType = toKey.endsWith('/')
            ? 'application/x-directory'
            : inferContentType(toKey, srcObj.httpMetadata || {});
          const putOptions = {
            httpMetadata: { ...(srcObj.httpMetadata || {}), contentType: nextContentType },
            customMetadata: srcObj.customMetadata,
            ...(!allowOverwrite ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
          };
          const putResult = await env.R2_BUCKET.put(toKey, objBody, putOptions);
          if (!allowOverwrite && putResult === null) {
            if (srcObj.body && typeof srcObj.body.cancel === 'function' && !srcObj.body.locked) {
              try { await srcObj.body.cancel(); } catch (_) {}
            }
            results[idx] = { from: fromKey, to: toKey, success: false, status: 409, conflict: true, error: '目标路径已存在同名对象（并发冲突）' };
            continue;
          }

          copiedEntries.push({
            fromKey,
            toKey,
            size: Number(putResult?.size ?? srcObj.size ?? 0),
            etag: putResult?.etag || null,
            contentType: nextContentType,
            uploadedAt: putResult?.uploaded || new Date(),
          });
          affectedCacheKeys.push(fromKey, toKey);
          results[idx] = { from: fromKey, to: toKey, success: true };
        } catch (itemErr) {
          if (srcObj?.body && typeof srcObj.body.cancel === 'function' && !srcObj.body.locked) {
            try { await srcObj.body.cancel(); } catch (_) {}
          }
          logStructured('error', 'file.move_item_failed', {
            requestId,
            fromKey,
            toKey,
            error: itemErr instanceof Error ? itemErr.message : String(itemErr),
          });
          results[idx] = { from: fromKey, to: toKey, success: false, status: 500, error: '对象复制失败，请稍后重试' };
        }
      }
    }

    let cleanupFailedKeys = [];
    const workerCount = Math.min(MOVE_CONCURRENCY, Math.max(1, validItems.length));
    try {
      await Promise.all(Array.from({ length: workerCount }, () => moveWorker()));
    } finally {
      if (copiedEntries.length > 0) {
        const destKeySet = new Set(copiedEntries.map(e => e.toKey));
        const keysToDelete = copiedEntries
          .map(e => e.fromKey)
          .filter(k => !destKeySet.has(k));
        if (keysToDelete.length > 0) {
          try {
            await env.R2_BUCKET.delete(keysToDelete);
          } catch (delErr) {
            cleanupFailedKeys = keysToDelete;
            logStructured('error', 'file.move_cleanup_delete_failed', {
              requestId,
              count: keysToDelete.length,
              error: delErr instanceof Error ? delErr.message : String(delErr),
            });
          }
        }
      }
      if (affectedCacheKeys.length > 0) {
        purgeEdgeCache(context, request.url, affectedCacheKeys);
      }
      if (env.DB && copiedEntries.length > 0) {
        const cleanupFailedSet = new Set(cleanupFailedKeys);
        const moveMappings = copiedEntries.map(e => ({
          from: e.fromKey,
          to: e.toKey,
          size: e.size,
          etag: e.etag,
          contentType: e.contentType,
          uploadedAt: e.uploadedAt,
          keepSource: cleanupFailedSet.has(e.fromKey),
        }));
        const oldKeys = copiedEntries.map(e => e.fromKey);
        const overwrittenToKeys = allowOverwrite ? copiedEntries.map(e => e.toKey) : [];
        const d1Tasks = [
          runD1IndexWrite(env.DB, requestId, 'move.objects', () => moveIndexedObjects(env.DB, moveMappings)),
          runD1SideEffect(requestId, 'move.file_meta', () => moveFileMeta(env.DB, moveMappings)),
          runD1SideEffect(requestId, 'move.revoke_shares', () => revokeSharesByKeys(env.DB, oldKeys, 'moved')),
        ];
        if (overwrittenToKeys.length > 0) {
          d1Tasks.push(
            runD1SideEffect(requestId, 'move.revoke_overwritten_shares', () => revokeSharesByKeys(env.DB, overwrittenToKeys, 'overwritten'))
          );
        }
        await Promise.all(d1Tasks);
        recordAuditLog(context, env, request, {
          action: 'file.move',
          targetKey: `${moveMappings[0].from} → ${moveMappings[0].to}`,
          detail: moveMappings.length > 1 ? `共 ${moveMappings.length} 项` : '',
        });
      }
    }

    const movedCount = results.filter(r => r && r.success).length;
    const failedCount = results.length - movedCount;

    if (movedCount === 0 && failedCount > 0) {
      const hasConflict = results.some(r => r && (r.conflict || r.status === 409));
      const allBadRequest = results.every(r => !r || r.status === 400);
      const hasServerErr = results.some(r => r && r.status === 500);
      const httpStatus = hasConflict ? 409 : (allBadRequest ? 400 : (hasServerErr ? 500 : 404));
      return jsonResponse({
        success: false,
        error: results[0]?.error || '移动失败，未找到源对象',
        movedCount: 0,
        failedCount,
        results,
      }, httpStatus);
    }

    const payload = {
      success: true,
      message: failedCount > 0
        ? `部分移动成功（成功 ${movedCount} 项，失败 ${failedCount} 项）`
        : `成功移动/重命名 ${movedCount} 个项目`,
      movedCount,
      failedCount,
      results,
    };
    if (cleanupFailedKeys.length > 0) {
      const warning = `新副本已写入，但清理 ${cleanupFailedKeys.length} 个旧源对象失败，请检查并手动删除残留旧文件`;
      payload.cleanupFailedKeys = cleanupFailedKeys;
      payload.warning = warning;
      payload.message = `${payload.message}（警告：${warning}）`;
    }

    return jsonResponse(payload);
  } catch (err) {
    logStructured('error', 'file.move_failed', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '移动操作失败，请稍后重试' }, 500);
  }
}
