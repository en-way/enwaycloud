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

/**
 * 清除 Cloudflare Edge 边缘缓存 (支持单 key 或批量 key 数组，自动去重 URL)
 * 使用 context.waitUntil 守护异步淘汰，杜绝 Worker 实例提前休眠导致任务丢失
 * @param {object} context
 * @param {string} requestUrl
 * @param {string|string[]} keysOrKey
 */
export function purgeEdgeCache(context, requestUrl, keysOrKey) {
  if (typeof caches === 'undefined') return;
  try {
    const cache = caches.default;
    const keys = Array.isArray(keysOrKey) ? keysOrKey : [keysOrKey];
    const urlSet = new Set();

    const baseAllUrl = new URL(requestUrl);
    baseAllUrl.pathname = '/api/files';
    baseAllUrl.search = '?all=1';
    urlSet.add(baseAllUrl.toString());

    for (const key of keys) {
      if (!key) continue;
      // 1. 单文件响应缓存
      const fileUrl = new URL(requestUrl);
      fileUrl.pathname = '/api/file';
      fileUrl.search = `?key=${encodeURIComponent(key)}`;
      urlSet.add(fileUrl.toString());

      // 2. 如果是目录 key（以 / 结尾），同时清理该目录自身的列表缓存
      if (key.endsWith('/')) {
        const selfDirUrl = new URL(requestUrl);
        selfDirUrl.pathname = '/api/files';
        selfDirUrl.search = `?prefix=${encodeURIComponent(key)}`;
        urlSet.add(selfDirUrl.toString());
      }

      // 3. 上级父目录缓存（目录 key 先剥离尾部 / 再计算父级 prefix）
      const dirUrl = new URL(requestUrl);
      dirUrl.pathname = '/api/files';
      const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
      const prefix = trimmed.includes('/') ? trimmed.substring(0, trimmed.lastIndexOf('/') + 1) : '';
      dirUrl.search = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
      urlSet.add(dirUrl.toString());
      if (!prefix) {
        dirUrl.search = '?prefix=';
        urlSet.add(dirUrl.toString());
      }
    }

    const promises = Array.from(urlSet).map(u =>
      cache.delete(new Request(u, { method: 'GET' }))
    );

    if (context && typeof context.waitUntil === 'function') {
      context.waitUntil(Promise.all(promises).catch(() => {}));
    }
  } catch (_) {}
}

/**
 * 分页列出指定前缀下的所有对象，防止单页 1000 项静默截断
 */
export async function listAllUnderPrefix(bucket, prefix, maxPages = MAX_EXPAND_PAGES) {
  const objects = [];
  let cursor = undefined;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of (listed.objects || [])) {
      objects.push(obj);
    }
    if (listed.truncated && listed.cursor) {
      cursor = listed.cursor;
      truncated = true;
    } else {
      truncated = false;
      break;
    }
  }
  return { objects, truncated };
}
