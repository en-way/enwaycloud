/**
 * functions/api/file.js
 * 文件操作主路由入口：获取/预览/下载、普通上传、新建文件夹，并分发至 ./_file/* 子模块
 *
 * 路由分发（通过 ?action= 参数区分）：
 *
 * GET    /api/file?key=xxx                                             → 预览/下载文件（含 XSS 沙箱与 Edge Cache）
 * GET    /api/file?key=xxx&download=1                                  → 强制下载
 * PUT    /api/file?key=xxx                                             → 普通上传（<= 100MB 小文件）
 * PUT    /api/file?key=xxx&action=mkdir                                → 新建文件夹（上传 0 字节占位符）
 * POST   /api/file?key=xxx&action=createMultipart                      → 创建 Multipart Upload，返回 uploadId
 * PUT    /api/file?key=xxx&action=uploadPart&uploadId=xxx&partNumber=N → 上传单个分块
 * POST   /api/file?key=xxx&action=completeMultipart                    → 完成分块上传
 * DELETE /api/file?key=xxx&action=abortMultipart&uploadId=xxx          → 中止分块上传
 * DELETE /api/file?key=xxx                                             → 删除文件或空文件夹
 * POST   /api/file?action=batchDelete                                  → 批量原子删除
 * POST   /api/file?action=move                                         → 移动/重命名
 */

import {
  validateAndNormalizeKey,
  jsonResponse,
  withHeaders,
  isEtagMatch,
  isStrongEtagMatch,
  isIfRangeSatisfied,
  formatQuotedEtag,
  logStructured,
} from './_utils.js';
import { DANGEROUS_MIME_TYPES, MIME_MAP, inferContentType } from './_file/mime.js';
import {
  MAX_EDGE_CACHE_BYTES,
  MAX_SIMPLE_PUT_BYTES,
  getRequestId,
  purgeEdgeCache,
} from './_file/common.js';
import {
  handleCreateMultipart,
  handleUploadPart,
  handleCompleteMultipart,
  handleAbortMultipart,
} from './_file/multipart.js';
import {
  handleDelete,
  handleBatchDelete,
  handleMove,
} from './_file/batch.js';
import {
  upsertIndexedObject,
  revokeSharesByKeys,
  recordAuditLog,
  runD1IndexWrite,
  runD1SideEffect,
} from './_d1.js';

export { MIME_MAP, inferContentType };

function evaluateConditionalPreconditions(request, etag, lastModifiedStr) {
  const ifMatch = request.headers.get('If-Match');
  if (ifMatch && etag && !isStrongEtagMatch(ifMatch, etag)) {
    return 412;
  }
  const ifUnmodSince = request.headers.get('If-Unmodified-Since');
  if (!ifMatch && ifUnmodSince && lastModifiedStr) {
    const condMs = Date.parse(ifUnmodSince);
    const modMs = Date.parse(lastModifiedStr);
    if (!Number.isNaN(condMs) && !Number.isNaN(modMs) && Math.floor(modMs / 1000) > Math.floor(condMs / 1000)) {
      return 412;
    }
  }
  const ifNoneMatch = request.headers.get('If-None-Match');
  if (ifNoneMatch && etag && isEtagMatch(ifNoneMatch, etag)) {
    return 304;
  }
  const ifModSince = request.headers.get('If-Modified-Since');
  if (!ifNoneMatch && ifModSince && lastModifiedStr) {
    const condMs = Date.parse(ifModSince);
    const modMs = Date.parse(lastModifiedStr);
    if (!Number.isNaN(condMs) && !Number.isNaN(modMs) && Math.floor(modMs / 1000) <= Math.floor(condMs / 1000)) {
      return 304;
    }
  }
  return 0;
}

/**
 * GET /api/file?key=xxx[&download=1]
 * 获取/预览/下载文件 (集成 Range 单次精确读取、If-Range/304/412 条件校验、XSS 沙箱头与 Cloudflare Edge 缓存)
 */
async function handleGet(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: true });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;
  const forceDownload = url.searchParams.get('download') === '1';

  // 1. 规范化边缘缓存检查：剥离 ?v= 等非 key 参数，确保 purgeEdgeCache 按 key 精准清理
  //    同时对 Range 请求也先查 caches.default（Cloudflare 官方支持由缓存完整响应切片返回 206）
  const rangeHeader = request.headers.get('Range');
  const ifRangeHeader = request.headers.get('If-Range');
  const versionParam = (url.searchParams.get('v') || '').trim();
  const clientCacheControl = (versionParam && !forceDownload)
    ? 'private, max-age=604800, immutable'
    : 'private, max-age=300';

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const canonicalUrl = new URL(request.url);
  canonicalUrl.pathname = '/api/file';
  canonicalUrl.search = `?key=${encodeURIComponent(key)}`;
  const cacheKey = new Request(canonicalUrl.toString(), {
    method: 'GET',
  });

  if (cache && !forceDownload && !(rangeHeader && ifRangeHeader)) {
    try {
      const cacheMatchReq = rangeHeader
        ? new Request(canonicalUrl.toString(), {
            method: 'GET',
            headers: { Range: rangeHeader },
          })
        : cacheKey;
      const cachedResponse = await cache.match(cacheMatchReq);
      if (cachedResponse) {
        const cachedEtag = formatQuotedEtag(cachedResponse.headers.get('ETag') || '');
        const lastModified = cachedResponse.headers.get('Last-Modified');
        const hasCondHeaders = Boolean(
          request.headers.get('If-Match') ||
          request.headers.get('If-Unmodified-Since') ||
          request.headers.get('If-None-Match') ||
          request.headers.get('If-Modified-Since')
        );
        const cancelCachedBody = () => {
          if (cachedResponse.body && typeof cachedResponse.body.cancel === 'function') {
            const cancelPromise = cachedResponse.body.cancel().catch(() => {});
            if (context && typeof context.waitUntil === 'function') {
              try { context.waitUntil(cancelPromise); } catch (_) {}
            }
          }
        };
        // 若缓存返回 416 且缺失 ETag/Last-Modified，携带条件请求头时回源 R2 以保证条件头优先于 Range
        if (cachedResponse.status === 416 && hasCondHeaders && !cachedEtag && !lastModified) {
          cancelCachedBody();
        } else {
          const condStatus = evaluateConditionalPreconditions(request, cachedEtag, lastModified);
          if (condStatus === 304 || condStatus === 412) {
            cancelCachedBody();
            const condHeaders = {
              ...(cachedEtag ? { 'ETag': cachedEtag } : {}),
              'Cache-Control': condStatus === 304 ? clientCacheControl : 'private, no-store',
              'Accept-Ranges': 'bytes',
              'X-Content-Type-Options': 'nosniff',
              ...(lastModified ? { 'Last-Modified': lastModified } : {}),
            };
            return new Response(null, { status: condStatus, headers: condHeaders });
          }
          const finalCacheControl = (cachedResponse.status === 200 || cachedResponse.status === 206)
            ? clientCacheControl
            : 'private, no-store';
          return withHeaders(cachedResponse, { 'Cache-Control': finalCacheControl });
        }
      }
    } catch (_) {}
  }

  let precheckedSize = null;
  try {
    // 2. 若携带 Range + If-Range，先查 head 严格判定强 ETag / IMF-fixdate（R2 get 不自行处理 If-Range）
    let useRange = Boolean(rangeHeader);
    if (rangeHeader && ifRangeHeader) {
      const meta = await env.R2_BUCKET.head(key);
      if (!meta) {
        return jsonResponse({ error: '文件不存在', key }, 404);
      }
      const metaEtag = formatQuotedEtag(meta.httpEtag || meta.etag || '');
      precheckedSize = meta.size ?? 0;
      if (!isIfRangeSatisfied(ifRangeHeader, metaEtag, meta.uploaded)) {
        useRange = false;
      }
    }

    const object = await env.R2_BUCKET.get(key, {
      range: useRange ? request.headers : undefined,
      onlyIf: request.headers,
    });

    if (!object) {
      return jsonResponse({ error: '文件不存在', key }, 404);
    }

    const contentType = inferContentType(key, object.httpMetadata || {});
    const baseMime = contentType.split(';')[0].trim().toLowerCase();
    const isDangerousMime = DANGEROUS_MIME_TYPES.has(baseMime);
    const fileName = key.split('/').pop() || 'file';
    const etag = formatQuotedEtag(object.httpEtag || object.etag || '');
    const lastModifiedStr = object.uploaded ? object.uploaded.toUTCString() : '';

    // 3. 命中条件请求：区分 412 Precondition Failed（If-Match/If-Unmodified-Since）与 304 Not Modified
    if (!object.body) {
      const condStatus = evaluateConditionalPreconditions(request, etag, lastModifiedStr);
      const status = condStatus === 412 ? 412 : 304;
      const condHeaders = {
        ...(etag ? { 'ETag': etag } : {}),
        'Cache-Control': status === 304 ? clientCacheControl : 'private, no-store',
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        ...(lastModifiedStr ? { 'Last-Modified': lastModifiedStr } : {}),
      };
      return new Response(null, { status, headers: condHeaders });
    }

    const headers = new Headers({
      'Content-Type': contentType,
      'Cache-Control': clientCacheControl,
      ...(etag ? { 'ETag': etag } : {}),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
    });
    if (lastModifiedStr) {
      headers.set('Last-Modified', lastModifiedStr);
    }

    const safeAsciiName = fileName.replace(/[^\x20-\x7E]|["\\]/g, '_') || 'file';
    const encodedFileName = encodeURIComponent(fileName).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    if (forceDownload || isDangerousMime) {
      // 对下载或高危可执行文件（HTML/SVG/XML/JS）强制 attachment，杜绝同源 XSS
      headers.set(
        'Content-Disposition',
        `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodedFileName}`
      );
    } else {
      headers.set(
        'Content-Disposition',
        `inline; filename="${safeAsciiName}"; filename*=UTF-8''${encodedFileName}`
      );
    }

    // 4. 处理 Range 206 Partial Content（防止 0 字节文件产生 bytes 0--1/0）
    if (useRange && object.range) {
      const totalSize = object.size ?? 0;
      const offset = typeof object.range.suffix === 'number'
        ? Math.max(0, totalSize - object.range.suffix)
        : (object.range.offset ?? 0);
      const length = typeof object.range.suffix === 'number'
        ? Math.min(totalSize, object.range.suffix)
        : (object.range.length ?? Math.max(0, totalSize - offset));
      if (totalSize === 0 || length <= 0 || offset >= totalSize) {
        if (object.body && typeof object.body.cancel === 'function') {
          try { await object.body.cancel(); } catch (_) {}
        }
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: {
            'Content-Range': `bytes */${totalSize}`,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      const end = offset + length - 1;
      headers.set('Content-Range', `bytes ${offset}-${end}/${totalSize}`);
      headers.set('Content-Length', length.toString());

      return new Response(object.body, { status: 206, headers });
    }

    // 5. 完整 200 响应
    headers.set('Content-Length', object.size.toString());

    // 写入 Cloudflare 边缘缓存（仅针对状态码 200、非 Range、非下载且 < 15MB 的常规文件）
    if (cache && !useRange && !forceDownload && object.size < MAX_EDGE_CACHE_BYTES && context && typeof context.waitUntil === 'function') {
      const [clientBody, cacheBody] = object.body.tee();
      const cacheHeaders = new Headers(headers);
      cacheHeaders.set('Cache-Control', 'public, max-age=3600');
      const cacheResponse = new Response(cacheBody, { status: 200, headers: cacheHeaders });
      try {
        context.waitUntil(cache.put(cacheKey, cacheResponse).catch(() => {}));
      } catch (_) {}
      return new Response(clientBody, { status: 200, headers });
    }

    return new Response(object.body, { status: 200, headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (rangeHeader && !(err instanceof RangeError) && /range\s*not\s*satisfiable|\b(range|unsatisfiable)\b/i.test(msg)) {
      let totalSize = precheckedSize;
      if (totalSize === null && typeof env.R2_BUCKET.head === 'function') {
        const meta = await env.R2_BUCKET.head(key).catch(() => null);
        if (meta && Number.isFinite(meta.size)) {
          totalSize = meta.size;
        }
      }
      const headers416 = {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(totalSize !== null ? { 'Content-Range': `bytes */${totalSize}` } : {}),
      };
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: headers416,
      });
    }
    logStructured('error', 'file.get_failed', {
      requestId,
      key,
      error: msg,
    });
    return jsonResponse({ error: '获取文件失败，请稍后重试' }, 500);
  }
}

/**
 * PUT /api/file?key=xxx
 * 普通上传（<= 100MB 小文件，服务端基于扩展名白名单安全推断 Content-Type）
 */
async function handlePut(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: false });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_SIMPLE_PUT_BYTES) {
    return jsonResponse({ error: '单次上传体积超过上限（100 MB），请使用分块上传' }, 413);
  }

  try {
    const contentType = inferContentType(key);
    const putObj = await env.R2_BUCKET.put(key, request.body, {
      httpMetadata: { contentType },
    });
    purgeEdgeCache(context, request.url, key);
    if (env.DB) {
      const size = Number(putObj?.size ?? (Number.isFinite(contentLength) ? contentLength : 0));
      await Promise.all([
        runD1IndexWrite(env.DB, requestId, 'put.upsert_object', () =>
          upsertIndexedObject(env.DB, {
            key,
            size,
            etag: putObj?.etag || null,
            contentType,
            uploadedAt: putObj?.uploaded || new Date(),
            isDir: false,
          })
        ),
        runD1SideEffect(requestId, 'put.revoke_shares', () => revokeSharesByKeys(env.DB, [key], 'overwritten')),
      ]);
      recordAuditLog(context, env, request, {
        action: 'file.upload',
        targetKey: key,
        detail: `${size} B`,
      });
    }
    return jsonResponse({ success: true, key, etag: putObj?.etag || null, message: '上传成功' });
  } catch (err) {
    logStructured('error', 'file.put_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '上传失败，请稍后重试' }, 500);
  }
}

/**
 * PUT /api/file?key=xxx&action=mkdir
 * 新建文件夹（在 R2 中上传一个 0 字节的占位对象，key 以 / 结尾）
 */
async function handleMkdir(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: true, requireDir: true });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  try {
    await env.R2_BUCKET.put(key, new Uint8Array(0), {
      httpMetadata: { contentType: 'application/x-directory' },
    });
    purgeEdgeCache(context, request.url, key);
    if (env.DB) {
      await runD1IndexWrite(env.DB, requestId, 'mkdir.upsert_object', () =>
        upsertIndexedObject(env.DB, {
          key,
          size: 0,
          contentType: 'application/x-directory',
          uploadedAt: new Date(),
          isDir: true,
        })
      );
      recordAuditLog(context, env, request, {
        action: 'folder.mkdir',
        targetKey: key,
      });
    }
    return jsonResponse({ success: true, key, message: '文件夹创建成功' });
  } catch (err) {
    logStructured('error', 'file.mkdir_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '创建文件夹失败，请稍后重试' }, 500);
  }
}

// ─── 主路由入口 ────────────────────────────────────────────────────────────────

export async function onRequest(context) {
  const { request, env } = context;
  const requestId = getRequestId(context);

  if (!env.R2_BUCKET) {
    return jsonResponse({ error: 'R2_BUCKET 绑定未配置，请检查 wrangler.toml 或 Cloudflare 控制台设置' }, 500);
  }

  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  const method = request.method.toUpperCase();

  try {
    if (method === 'GET') {
      return await handleGet(request, env, context);
    }

    if (method === 'DELETE') {
      if (action === 'abortMultipart') {
        return await handleAbortMultipart(request, env, context);
      }
      return await handleDelete(request, env, context);
    }

    if (method === 'PUT') {
      if (action === 'mkdir') {
        return await handleMkdir(request, env, context);
      }
      if (action === 'uploadPart') {
        return await handleUploadPart(request, env, context);
      }
      return await handlePut(request, env, context);
    }

    if (method === 'POST') {
      if (action === 'batchDelete') {
        return await handleBatchDelete(request, env, context);
      }
      if (action === 'move') {
        return await handleMove(request, env, context);
      }
      if (action === 'createMultipart') {
        return await handleCreateMultipart(request, env, context);
      }
      if (action === 'completeMultipart') {
        return await handleCompleteMultipart(request, env, context);
      }
      return jsonResponse({ error: '不支持的 POST action' }, 400);
    }

    return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405);
  } catch (err) {
    logStructured('error', 'file.unexpected_error', {
      requestId,
      method,
      action,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '服务器内部错误，请稍后重试' }, 500);
  }
}
