/**
 * functions/api/files.js
 * 处理文件目录列表查询 (集成全盘虚拟树单次扫描与 Cloudflare Edge 目录缓存)
 *
 * GET /api/files?prefix=folder/&cursor=xxx
 * GET /api/files?prefix=folder/&recursive=1 // 降级模式下按需递归展开目录文件（供文件夹 ZIP 打包）
 * GET /api/files?all=1                      // 全盘轻量虚拟树索引扫描 (整盘仅消耗 1 次 Class A)
 * GET /api/files?refresh=1                  // 强制穿透 Edge 缓存并刷新
 */

import { validateAndNormalizeKey, jsonResponse, withHeaders, logStructured } from './_utils.js';

const MAX_RECURSIVE_PAGES = 3; // 按需递归列表最多扫描 3 页（3000 对象），防止超深目录耗尽子请求配额

export async function onRequestGet(context) {
  const { request, env } = context;
  const requestId = context?.data?.requestId || '';

  try {
    // 校验 R2_BUCKET 绑定
    if (!env.R2_BUCKET) {
      return jsonResponse({ error: 'R2_BUCKET 绑定未配置' }, 500);
    }

    const url = new URL(request.url);
    const isAll = url.searchParams.get('all') === '1';
    const isRecursive = url.searchParams.get('recursive') === '1';
    const isRefresh = url.searchParams.get('refresh') === '1';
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

    // 1. Cloudflare Edge CDN 目录缓存检查（严格规范化缓存键，与 purgeEdgeCache 100% 对齐）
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

    // 2. 策略一：全盘虚拟树扫描模式 (?all=1)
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

    // 2.5 策略二：按需递归展开目录文件 (?prefix=folder/&recursive=1，仅降级模式打包下载触发)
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
        files,
        emptyDirs,
        totalSize,
        truncated,
        cursor: truncated ? nextCursor : null,
      }, 200, { 'Cache-Control': 'private, no-cache' });
    }

    // 3. 策略三：按需单目录查询模式 (带 delimiter)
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
