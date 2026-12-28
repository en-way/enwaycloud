/**
 * functions/api/_file/common.js
 * 文件操作共享常量、边缘缓存清理与分页前缀展开工具
 */

export const MAX_EDGE_CACHE_BYTES = 15 * 1024 * 1024; // 15 MB，防止 Workers 128MB 内存下 tee() 慢读 OOM
export const MAX_SIMPLE_PUT_BYTES = 100 * 1024 * 1024; // 普通 PUT 请求体硬上限 100 MB
export const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024; // 控制类 JSON 请求体上限 1 MB
export const MAX_EXPAND_PAGES = 5; // 降级模式目录展开分页上限（最多 5000 项）
export const MOVE_CONCURRENCY = 4;

export function getRequestId(context) {
  return context?.data?.requestId || '';
}

export function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export const MAX_FILE_CACHE_PURGES = 16; // 单次请求最多清理的单文件缓存数
export const MAX_TOTAL_CACHE_PURGES = 24; // 目录优先 + 单文件缓存总上限，配合 MOVE_BATCH_SIZE=6 严格低于 Workers Free 50 子请求上限

/**
 * 清除 Cloudflare Edge 边缘缓存 (支持单 key 或批量 key 数组，自动去重 URL)
 * 优先清理 ?all=1 与去重后的目录列表缓存，并对单文件与总清理数量设上限，防止子请求超限静默丢弃目录缓存
 * @param {object} context
 * @param {string} requestUrl
 * @param {string|string[]} keysOrKey
 * @param {{ maxFilePurges?: number, maxTotalPurges?: number }} [options]
 */
export function purgeEdgeCache(context, requestUrl, keysOrKey, options = {}) {
  if (typeof caches === 'undefined') return;
  try {
    const cache = caches.default;
    const keys = Array.isArray(keysOrKey) ? keysOrKey : [keysOrKey];
    const maxFilePurges = Number.isInteger(options.maxFilePurges) && options.maxFilePurges >= 0
      ? options.maxFilePurges
      : MAX_FILE_CACHE_PURGES;
    const maxTotalPurges = Number.isInteger(options.maxTotalPurges) && options.maxTotalPurges >= 1
      ? options.maxTotalPurges
      : MAX_TOTAL_CACHE_PURGES;
    const priorityUrls = new Set();
    const fileUrls = new Set();

    const baseAllUrl = new URL(requestUrl);
    baseAllUrl.pathname = '/api/files';
    baseAllUrl.search = '?all=1';
    priorityUrls.add(baseAllUrl.toString());

    for (const key of keys) {
      if (!key) continue;
      // 1. 如果是目录 key（以 / 结尾），优先清理该目录自身的列表缓存
      if (key.endsWith('/')) {
        const selfDirUrl = new URL(requestUrl);
        selfDirUrl.pathname = '/api/files';
        selfDirUrl.search = `?prefix=${encodeURIComponent(key)}`;
        priorityUrls.add(selfDirUrl.toString());
      }

      // 2. 优先清理上级父目录缓存（目录 key 先剥离尾部 / 再计算父级 prefix）
      const dirUrl = new URL(requestUrl);
      dirUrl.pathname = '/api/files';
      const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
      const prefix = trimmed.includes('/') ? trimmed.substring(0, trimmed.lastIndexOf('/') + 1) : '';
      dirUrl.search = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
      priorityUrls.add(dirUrl.toString());

      // 3. 单文件响应缓存（受单文件与总子请求预算上限约束）
      if (fileUrls.size < maxFilePurges) {
        const fileUrl = new URL(requestUrl);
        fileUrl.pathname = '/api/file';
        fileUrl.search = `?key=${encodeURIComponent(key)}`;
        fileUrls.add(fileUrl.toString());
      }
    }

    const finalUrls = [...priorityUrls, ...fileUrls].slice(0, maxTotalPurges);
    const promises = finalUrls.map(u =>
      cache.delete(new Request(u, { method: 'GET' }))
    );

    if (context && typeof context.waitUntil === 'function') {
      context.waitUntil(Promise.all(promises).catch(() => {}));
    }
  } catch (_) {}
}

/**
 * 分页列出指定前缀下的所有对象，支持按对象上限与单页 limit 提前终止，防止超额消耗 Class A 与子请求预算
 */
export async function listAllUnderPrefix(bucket, prefix, maxPages = MAX_EXPAND_PAGES, options = {}) {
  const maxObjects = Number.isInteger(options.maxObjects) && options.maxObjects > 0
    ? options.maxObjects
    : Infinity;
  const reqLimit = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(1000, options.limit)
    : 1000;
  const objects = [];
  let cursor = undefined;
  let truncated = false;
  let pagesUsed = 0;

  for (let page = 0; page < maxPages; page++) {
    const remainingCap = Number.isFinite(maxObjects) ? Math.max(1, maxObjects - objects.length) : reqLimit;
    const pageLimit = Math.min(1000, reqLimit, remainingCap);
    const listed = await bucket.list({ prefix, cursor, limit: pageLimit });
    pagesUsed++;
    const pageObjects = listed.objects || [];
    for (const obj of pageObjects) {
      objects.push(obj);
      if (objects.length >= maxObjects) {
        truncated = Boolean(listed.truncated || pageObjects.length > remainingCap);
        return { objects, truncated, pagesUsed };
      }
    }
    if (listed.truncated) {
      truncated = true;
      if (listed.cursor) {
        cursor = listed.cursor;
      } else {
        break;
      }
    } else {
      truncated = false;
      break;
    }
  }
  return { objects, truncated, pagesUsed };
}
