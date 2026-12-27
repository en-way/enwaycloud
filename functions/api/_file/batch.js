/**
 * functions/api/_file/batch.js
 * 删除、批量原子删除与并发移动/重命名处理器
 */

import { validateAndNormalizeKey, jsonResponse, logStructured } from '../_utils.js';
import { inferContentType } from './mime.js';
import {
  MAX_JSON_BODY_BYTES,
  MOVE_CONCURRENCY,
  getRequestId,
  isPlainObject,
  purgeEdgeCache,
  listAllUnderPrefix,
} from './common.js';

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
    // 检查是否为文件夹（以 / 结尾），若是则先验证是否为空
    if (key.endsWith('/')) {
      const listed = await env.R2_BUCKET.list({ prefix: key, limit: 2 });
      const nonPlaceholder = (listed.objects || []).filter(obj => obj.key !== key);
      if (nonPlaceholder.length > 0 || (listed.delimitedPrefixes || []).length > 0) {
        return jsonResponse({ error: '文件夹不为空，无法删除' }, 409);
      }
    }

    await env.R2_BUCKET.delete(key);
    purgeEdgeCache(context, request.url, key);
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
 * 批量删除文件与递归删除非空文件夹（单次原子操作，0 额外 Class A list 开销）
 * Body: { keys: string[], expandFolders?: boolean }
 */
export async function handleBatchDelete(request, env, context) {
  const requestId = getRequestId(context);
  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
  }

  let body = null;
  try {
    body = await request.json();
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

    // 仅在前端未持有全盘虚拟树（超大盘降级模式 expandFolders=true）且包含目录时，由后端展开目录子项
    if (expandFolders) {
      const folderKeys = Array.from(keySet).filter(k => k.endsWith('/'));
      for (const fKey of folderKeys) {
        const { objects, truncated } = await listAllUnderPrefix(env.R2_BUCKET, fKey);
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

    // R2 原生批量原子删除：delete(keys: string[])，单次最高 1000 项，免费且原子执行
    await env.R2_BUCKET.delete(validKeys);

    // 批量去重清理边缘缓存
    purgeEdgeCache(context, request.url, validKeys);

    return jsonResponse({
      success: true,
      message: `成功批量删除 ${validKeys.length} 个项目`,
      deletedCount: validKeys.length,
      deletedKeys: validKeys,
    });
  } catch (err) {
    logStructured('error', 'file.batch_delete_failed', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '批量删除失败，请稍后重试' }, 500);
  }
}

/**
 * POST /api/file?action=move
 * 移动/重命名文件或文件夹（单次或批量流式复制）
 * Body: { items: [{ from: string, to: string, expandFolder?: boolean }], overwrite?: boolean }
 */
export async function handleMove(request, env, context) {
  const requestId = getRequestId(context);
  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
  }

  let body = null;
  try {
    body = await request.json();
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

    // 若存在降级模式下的未展开文件夹（expandFolder=true），后端自动分页展开
    const expandedItems = [];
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
        const { objects: objs, truncated } = await listAllUnderPrefix(env.R2_BUCKET, fromKey);
        if (truncated) {
          return jsonResponse({ error: `文件夹「${fromKey}」内对象数量超出单次展开上限，请分批移动` }, 413);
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
            if (expandedItems.length > 500) {
              return jsonResponse({ error: '展开后的移动对象总数超过 500 个，请分批操作' }, 413);
            }
          }
        }
      } else {
        expandedItems.push({ from: fromKey, to: toKey });
      }
      if (expandedItems.length > 500) {
        return jsonResponse({ error: '展开后的移动对象总数超过 500 个，请分批操作' }, 413);
      }
    }

    const validItems = expandedItems;
    const results = new Array(validItems.length);
    const affectedCacheKeys = [];
    const copiedEntries = [];

    // 预校验自包含目录移动、批内重复源/目标路径及交叉互换冲突（杜绝并发覆盖竞态）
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

    if (allowOverwrite) {
      for (const item of validItems) {
        if (item.from !== item.to && seenFromKeys.has(item.to)) {
          return jsonResponse({ error: '批内存在交叉源/目标路径（如 a→b 与 b→a），请分步执行以防覆盖丢失' }, 400);
        }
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
          results[idx] = { from: item.from, to: item.to, success: false, error: '无效的源路径或目标路径' };
          continue;
        }

        if (fromKey.endsWith('/') !== toKey.endsWith('/')) {
          results[idx] = { from: fromKey, to: toKey, success: false, error: '源路径与目标路径类型不一致' };
          continue;
        }

        try {
          if (!allowOverwrite) {
            const dstExisting = typeof env.R2_BUCKET.head === 'function'
              ? await env.R2_BUCKET.head(toKey)
              : await env.R2_BUCKET.get(toKey);
            if (dstExisting) {
              if (dstExisting.body && typeof dstExisting.body.cancel === 'function') {
                try { await dstExisting.body.cancel(); } catch (_) {}
              }
              results[idx] = { from: fromKey, to: toKey, success: false, conflict: true, error: '目标路径已存在同名对象' };
              continue;
            }
          }

          const srcObj = await env.R2_BUCKET.get(fromKey);
          if (!srcObj) {
            if (fromKey.endsWith('/')) {
              results[idx] = { from: fromKey, to: toKey, success: true, virtualFolder: true };
              continue;
            }
            results[idx] = { from: fromKey, to: toKey, success: false, error: '源文件不存在' };
            continue;
          }

          const objBody = (srcObj.size === 0 || !srcObj.body) ? '' : srcObj.body;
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
            results[idx] = { from: fromKey, to: toKey, success: false, conflict: true, error: '目标路径已存在同名对象（并发冲突）' };
            continue;
          }

          copiedEntries.push({ fromKey, toKey });
          affectedCacheKeys.push(fromKey, toKey);
          results[idx] = { from: fromKey, to: toKey, success: true };
        } catch (itemErr) {
          logStructured('error', 'file.move_item_failed', {
            requestId,
            fromKey,
            toKey,
            error: itemErr instanceof Error ? itemErr.message : String(itemErr),
          });
          results[idx] = { from: fromKey, to: toKey, success: false, error: '对象复制失败，请稍后重试' };
        }
      }
    }

    const workerCount = Math.min(MOVE_CONCURRENCY, Math.max(1, validItems.length));
    try {
      await Promise.all(Array.from({ length: workerCount }, () => moveWorker()));
    } finally {
      // 确保即便出现未预期异常，已成功复制的源 key 也会批量删除并清理缓存，避免残留双份副本
      if (copiedEntries.length > 0) {
        const destKeySet = new Set(copiedEntries.map(e => e.toKey));
        const keysToDelete = copiedEntries
          .map(e => e.fromKey)
          .filter(k => !destKeySet.has(k));
        if (keysToDelete.length > 0) {
          try {
            await env.R2_BUCKET.delete(keysToDelete);
          } catch (delErr) {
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
    }

    const movedCount = results.filter(r => r && r.success).length;
    const failedCount = results.length - movedCount;

    if (movedCount === 0 && failedCount > 0) {
      const hasConflict = results.some(r => r && r.conflict);
      return jsonResponse({
        success: false,
        error: results[0]?.error || '移动失败，未找到源对象',
        movedCount: 0,
        results,
      }, hasConflict ? 409 : 404);
    }

    return jsonResponse({
      success: true,
      message: failedCount > 0
        ? `部分移动成功（成功 ${movedCount} 项，失败 ${failedCount} 项）`
        : `成功移动/重命名 ${movedCount} 个项目`,
      movedCount,
      failedCount,
      results,
    });
  } catch (err) {
    logStructured('error', 'file.move_failed', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '移动操作失败，请稍后重试' }, 500);
  }
}
