/**
 * functions/api/files.js
 * 处理文件目录列表查询（VFS 模式下 O(直接子项) 0 Class A 极速查询；兼容老索引与无 DB 降级模式）
 *
 * GET /api/files?prefix=folder/&cursor=xxx
 * GET /api/files?prefix=folder/&recursive=1 // 递归展开目录文件（VFS 模式下 0 R2 list 开销）
 * GET /api/files?all=1                      // 全盘虚拟树索引（VFS 模式下附带逻辑/物理空间统计）
 * GET /api/files?q=关键词                    // 服务端 D1 全盘搜索
 * GET /api/files?refresh=1                  // 强制穿透 Edge 缓存并刷新
 */

import { validateAndNormalizeKey, jsonResponse, withHeaders, logStructured, toBase64Url } from './_utils.js';
import {
  getObjectIndexMeta,
  queryAllIndexedObjects,
  queryIndexedDir,
  normalizeSearchTypeFilter,
  searchIndexedObjects,
  upsertIndexedObjectsBatch,
  deleteOrphanIndexedObjects,
  markObjectIndexState,
  vfsListDir,
  vfsListAll,
  vfsListRecursive,
  vfsAdoptLegacyObjects,
} from './_d1.js';

const MAX_RECURSIVE_PAGES = 3;

export async function onRequestGet(context) {
  const { request, env } = context;
  const requestId = context?.data?.requestId || '';

  try {
    if (!env.R2_BUCKET) {
      return jsonResponse({ error: 'R2_BUCKET 绑定未配置' }, 500);
    }

    const url = new URL(request.url);
    const isAll = url.searchParams.get('all') === '1';
    const isRecursive = url.searchParams.get('recursive') === '1';
    const isRefresh = url.searchParams.get('refresh') === '1';
    const searchQuery = (url.searchParams.get('q') || '').trim();
    const prefixCheck = validateAndNormalizeKey(url.searchParams.get('prefix') || '', {
      allowDir: true,
      requireDir: true,
      allowEmpty: true,
    });
    if (!prefixCheck.ok) {
      return jsonResponse({ error: prefixCheck.error }, 400);
    }
    const prefix = prefixCheck.key;
    const cursor = url.searchParams.get('cursor') || undefined;
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '1000', 10) || 1000, 1), 1000);

    // 0. 服务端 D1 全盘深度搜索 (?q=，同时匹配文件名路径与备注，支持 starred / type 过滤)
    if (searchQuery) {
      if (!env.DB) {
        return jsonResponse({ error: 'D1 数据库绑定 (DB) 未配置，暂不支持服务端搜索' }, 503);
      }
      const starredOnly = url.searchParams.get('starred') === '1';
      const typeFilter = normalizeSearchTypeFilter(url.searchParams.get('type') || 'all');
      const searchLimit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1), 500);
      const [indexMeta, searchRes] = await Promise.all([
        getObjectIndexMeta(env.DB),
        searchIndexedObjects(env.DB, searchQuery, {
          limit: searchLimit,
          starredOnly,
          type: typeFilter,
        }),
      ]);
      return jsonResponse({
        query: searchQuery,
        type: typeFilter,
        starred: starredOnly || typeFilter === 'starred',
        source: indexMeta.vfsEnabled ? 'd1-vfs' : 'd1',
        vfs: indexMeta.vfsEnabled,
        indexComplete: indexMeta.complete,
        matchedFields: ['name', 'note'],
        folders: [],
        files: searchRes.files,
        truncated: searchRes.truncated,
        totalCount: searchRes.files.length,
      }, 200, { 'Cache-Control': 'private, no-cache' });
    }

    // 0.5 D1 VFS / 元数据索引优先路径（0 R2 Class A，强一致）
    if (env.DB && !cursor) {
      try {
        const indexMeta = await getObjectIndexMeta(env.DB);
        if (indexMeta.complete) {
          // VFS 模式：O(直接子项) 索引查询 + 0 Class A 递归展开
          if (indexMeta.vfsEnabled) {
            if (isAll) {
              const vfsAll = await vfsListAll(env.DB, 5000);
              return jsonResponse({
                all: true,
                source: 'd1-vfs',
                vfs: true,
                objects: vfsAll.objects,
                totalSize: vfsAll.totalSize,
                physicalSize: vfsAll.physicalSize,
                savedBytes: vfsAll.savedBytes,
                blobCount: vfsAll.blobCount,
                totalCount: vfsAll.totalCount,
                indexSyncedAt: indexMeta.syncedAt,
                truncated: vfsAll.truncated,
                cursor: null,
              }, 200, { 'Cache-Control': 'private, no-cache' });
            }
            if (isRecursive) {
              if (!prefix) {
                return jsonResponse({ error: '递归查询必须指定有效目录前缀' }, 400);
              }
              const rec = await vfsListRecursive(env.DB, prefix, 3000);
              return jsonResponse({
                prefix,
                recursive: true,
                source: 'd1-vfs',
                vfs: true,
                files: rec.files,
                emptyDirs: rec.emptyDirs,
                totalSize: rec.totalSize,
                truncated: rec.truncated,
                cursor: null,
              }, 200, { 'Cache-Control': 'private, no-cache' });
            }
            const dirData = await vfsListDir(env.DB, prefix, limit);
            return jsonResponse({
              ...dirData,
              source: 'd1-vfs',
              indexSyncedAt: indexMeta.syncedAt,
            }, 200, { 'Cache-Control': 'private, no-cache' });
          }

          // 老版 D1 索引模式（向后兼容未升级 0004 的环境/测试）
          if (!isRecursive) {
            if (isAll) {
              const d1Data = await queryAllIndexedObjects(env.DB, 5000);
              return jsonResponse({
                all: true,
                source: 'd1',
                vfs: false,
                objects: d1Data.objects,
                totalSize: d1Data.totalSize,
                totalCount: d1Data.totalCount,
                indexSyncedAt: indexMeta.syncedAt,
                truncated: d1Data.truncated,
                cursor: null,
              }, 200, { 'Cache-Control': 'private, no-cache' });
            }
            const dirData = await queryIndexedDir(env.DB, prefix, limit);
            if (!dirData.queryTruncated) {
              const { queryTruncated: _qt, ...publicDir } = dirData;
              return jsonResponse({
                ...publicDir,
                source: 'd1',
                vfs: false,
                indexSyncedAt: indexMeta.syncedAt,
              }, 200, { 'Cache-Control': 'private, no-cache' });
            }
            logStructured('info', 'files.d1_dir_cap_fallback', { requestId, prefix });
          }
        }

        // 首次空库自动无缝回填（整盘 <= 1,000 对象时一次纳管并启用 0 Class A）
        if (isAll && !isRecursive && !indexMeta.complete) {
          const safeBeforeIso = new Date(Date.now() - 60_000).toISOString();
          const listed = await env.R2_BUCKET.list({ limit: 1000 });
          const rawObjects = listed.objects || [];
          const objects = rawObjects
            .filter(obj => !String(obj.key || '').startsWith('__vfs__/blobs/'))
            .map(obj => ({
              key: obj.key,
              size: obj.size,
              uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
              etag: obj.etag || null,
            }));
          const totalSize = objects.reduce((sum, obj) => sum + (obj.size || 0), 0);
          if (!listed.truncated) {
            const syncToken = toBase64Url(crypto.getRandomValues(new Uint8Array(12)));
            const backfillTask = (async () => {
              if (indexMeta.vfsEnabled) {
                await vfsAdoptLegacyObjects(env.DB, rawObjects);
              } else {
                await upsertIndexedObjectsBatch(env.DB, rawObjects, syncToken);
                await deleteOrphanIndexedObjects(env.DB, syncToken, safeBeforeIso);
              }
              await markObjectIndexState(env.DB, { complete: true, syncedAt: Math.floor(Date.now() / 1000) });
            })().catch(err => {
              logStructured('warn', 'files.d1_backfill_failed', {
                requestId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
            if (context && typeof context.waitUntil === 'function') {
              context.waitUntil(backfillTask);
            } else {
              await backfillTask;
            }
          }
          return jsonResponse({
            all: true,
            source: listed.truncated ? 'r2' : (indexMeta.vfsEnabled ? 'r2-vfs-backfill' : 'r2-backfill'),
            vfs: indexMeta.vfsEnabled,
            objects,
            totalSize,
            truncated: listed.truncated || false,
            cursor: listed.truncated ? (listed.cursor || null) : null,
          }, 200, { 'Cache-Control': 'private, no-cache' });
        }
      } catch (d1Err) {
        logStructured('warn', 'files.d1_query_fallback', {
          requestId,
          error: d1Err instanceof Error ? d1Err.message : String(d1Err),
        });
      }
    }

    // 1. Cloudflare Edge CDN 目录缓存检查（降级模式）
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const isCacheable = Boolean(cache && !cursor && !isRecursive && (isAll || limit === 1000));
    let cacheKey = null;
    if (isCacheable) {
      const canonicalUrl = new URL(request.url);
      canonicalUrl.pathname = '/api/files';
      if (isAll) {
        canonicalUrl.search = '?all=1';
      } else {
        canonicalUrl.search = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
      }
      cacheKey = new Request(canonicalUrl.toString(), { method: 'GET' });
    }

    if (cacheKey && !isRefresh) {
      try {
        const cachedResponse = await cache.match(cacheKey);
        if (cachedResponse) {
          return withHeaders(cachedResponse, { 'Cache-Control': 'private, no-cache' });
        }
      } catch (_) {}
    }

    // 2. 策略一：全盘虚拟树扫描模式 (?all=1，降级 R2)
    if (isAll) {
      const listed = await env.R2_BUCKET.list({
        cursor,
        limit: 1000,
      });

      const objects = (listed.objects || []).map(obj => ({
        key: obj.key,
        size: obj.size,
        uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
        etag: obj.etag || null,
      }));

      const totalSize = (listed.objects || []).reduce((sum, obj) => sum + (obj.size || 0), 0);

      const resData = {
        all: true,
        vfs: false,
        objects,
        totalSize,
        truncated: listed.truncated || false,
        cursor: listed.truncated ? (listed.cursor || null) : null,
      };

      const edgeResponse = jsonResponse(resData, 200, {
        'Cache-Control': 'public, max-age=3600',
      });
      if (cacheKey && context && typeof context.waitUntil === 'function') {
        try {
          context.waitUntil(cache.put(cacheKey, edgeResponse.clone()).catch(() => {}));
        } catch (_) {}
      }
      return withHeaders(edgeResponse, { 'Cache-Control': 'private, no-cache' });
    }

    // 2.5 策略二：按需递归展开目录文件 (?prefix=folder/&recursive=1，降级 R2)
    if (isRecursive) {
      if (!prefix) {
        return jsonResponse({ error: '递归查询必须指定有效目录前缀' }, 400);
      }

      const files = [];
      const emptyDirs = [];
      let totalSize = 0;
      let nextCursor = cursor;
      let truncated = false;
      let page = 0;

      while (page < MAX_RECURSIVE_PAGES) {
        const listed = await env.R2_BUCKET.list({
          prefix,
          cursor: nextCursor,
          limit: 1000,
        });

        for (const obj of (listed.objects || [])) {
          if (!obj?.key || obj.key === prefix) continue;
          if (obj.key.endsWith('/') && (obj.size || 0) === 0) {
            emptyDirs.push(obj.key);
            continue;
          }
          const size = obj.size || 0;
          totalSize += size;
          files.push({
            key: obj.key,
            size,
            uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
            etag: obj.etag || null,
          });
        }

        page++;
        if (listed.truncated && listed.cursor) {
          nextCursor = listed.cursor;
          truncated = true;
        } else {
          truncated = false;
          nextCursor = null;
          break;
        }
      }

      return jsonResponse({
        prefix,
        recursive: true,
        vfs: false,
        files,
        emptyDirs,
        totalSize,
        truncated,
        cursor: truncated ? nextCursor : null,
      }, 200, { 'Cache-Control': 'private, no-cache' });
    }

    // 3. 策略三：按需单目录查询模式 (带 delimiter，降级 R2)
    const listed = await env.R2_BUCKET.list({
      prefix,
      delimiter: '/',
      cursor,
      limit,
    });

    const folders = listed.delimitedPrefixes || [];
    const files = (listed.objects || [])
      .filter(obj => {
        if (obj.key === prefix) return false;
        if (obj.key.endsWith('/') && obj.size === 0) return false;
        return true;
      })
      .map(obj => ({
        key: obj.key,
        size: obj.size,
        uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
        etag: obj.etag || null,
      }));

    const resData = {
      folders,
      files,
      vfs: false,
      truncated: listed.truncated || false,
      cursor: listed.truncated ? (listed.cursor || null) : null,
      prefix,
    };

    const edgeResponse = jsonResponse(resData, 200, {
      'Cache-Control': 'public, max-age=3600',
    });
    if (cacheKey && context && typeof context.waitUntil === 'function') {
      try {
        context.waitUntil(cache.put(cacheKey, edgeResponse.clone()).catch(() => {}));
      } catch (_) {}
    }
    return withHeaders(edgeResponse, { 'Cache-Control': 'private, no-cache' });
  } catch (err) {
    logStructured('error', 'files.list_failed', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '获取文件列表失败，请稍后重试' }, 500);
  }
}
