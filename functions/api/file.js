/**
 * functions/api/file.js
 * 文件操作主路由入口：获取/预览/下载、秒传握手、普通上传、新建文件夹，并分发至 ./_file/* 子模块
 *
 * 路由分发（通过 ?action= 参数区分）：
 *
 * GET    /api/file?key=xxx                                             → 预览/下载文件（VFS 物理键映射 + XSS 沙箱 + Edge Cache）
 * GET    /api/file?key=xxx&download=1                                  → 强制下载
 * POST   /api/file?action=instantUpload                                → <= 50MB SHA-256 秒传检测与原子绑定
 * PUT    /api/file?key=xxx                                             → 普通上传（<= 100MB，VFS 下服务端实时计算 SHA-256 去重）
 * PUT    /api/file?key=xxx&action=mkdir                                → 新建文件夹（VFS 模式下 0 R2 写入）
 * POST   /api/file?key=xxx&action=createMultipart                      → 创建 Multipart Upload，返回 uploadId
 * PUT    /api/file?key=xxx&action=uploadPart&uploadId=xxx&partNumber=N → 上传单个分块
 * POST   /api/file?key=xxx&action=completeMultipart                    → 完成分块上传
 * DELETE /api/file?key=xxx&action=abortMultipart&uploadId=xxx          → 中止分块上传
 * DELETE /api/file?key=xxx                                             → 删除文件或空文件夹
 * POST   /api/file?action=batchDelete                                  → 批量原子删除
 * POST   /api/file?action=move                                         → 移动/重命名（VFS 毫秒级整目录事务）
 */

import {
  validateAndNormalizeKey,
  jsonResponse,
  withHeaders,
  isEtagMatch,
  isStrongEtagMatch,
  isIfRangeSatisfied,
  formatQuotedEtag,
  readTextWithLimit,
  logStructured,
} from './_utils.js';
import { DANGEROUS_MIME_TYPES, MIME_MAP, inferContentType } from './_file/mime.js';
import {
  MAX_EDGE_CACHE_BYTES,
  MAX_JSON_BODY_BYTES,
  MAX_SIMPLE_PUT_BYTES,
  getRequestId,
  isPlainObject,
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
  DEDUP_MAX_BYTES,
  SHA256_HEX_RE,
  hexFromBytes,
  generatePhysicalBlobKey,
  isVfsReady,
  resolveVfsObject,
  vfsInstantUpload,
  vfsCommitFile,
  vfsMkdir,
  upsertIndexedObject,
  revokeSharesByKeys,
  recordAuditLog,
  runD1IndexWrite,
  runD1SideEffect,
} from './_d1.js';

export { MIME_MAP, inferContentType };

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

  let physicalKey = key;
  if (env.DB && await isVfsReady(env.DB)) {
    const vfsNode = await resolveVfsObject(env.DB, key);
    if (!vfsNode || vfsNode.isDir || !vfsNode.r2Key) {
      return jsonResponse({ error: '文件不存在', key }, 404);
    }
    physicalKey = vfsNode.r2Key;
  }

  let precheckedSize = null;
  try {
    let useRange = Boolean(rangeHeader);
    if (rangeHeader && ifRangeHeader) {
      const meta = await env.R2_BUCKET.head(physicalKey);
      if (!meta) {
        return jsonResponse({ error: '文件不存在', key }, 404);
      }
      const metaEtag = formatQuotedEtag(meta.httpEtag || meta.etag || '');
      precheckedSize = meta.size ?? 0;
      if (!isIfRangeSatisfied(ifRangeHeader, metaEtag, meta.uploaded)) {
        useRange = false;
      }
    }

    const object = await env.R2_BUCKET.get(physicalKey, {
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

    headers.set('Content-Length', object.size.toString());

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
        const meta = await env.R2_BUCKET.head(physicalKey).catch(() => null);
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
 * POST /api/file?action=instantUpload
 * <= 50 MB 自动 SHA-256 秒传握手（命中已有物理 Blob 时 0 R2 写入直接完成）
 */
async function handleInstantUpload(request, env, context) {
  const requestId = getRequestId(context);
  if (!env.DB || !(await isVfsReady(env.DB))) {
    return jsonResponse({ hit: false, vfs: false });
  }

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体过大' }, 413);
  }
  const readRes = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!readRes.ok) {
    return jsonResponse({ error: readRes.reason === 'too_large' ? '请求体过大' : '请求体读取失败' }, readRes.reason === 'too_large' ? 413 : 400);
  }
  let body = null;
  try {
    body = JSON.parse(readRes.text);
  } catch (_) {
    return jsonResponse({ error: '请求体必须为有效 JSON' }, 400);
  }
  if (!isPlainObject(body)) {
    return jsonResponse({ error: '请求体必须为 JSON 对象' }, 400);
  }

  const keyCheck = validateAndNormalizeKey(body.key, { allowDir: false });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;
  const sha256 = String(body.sha256 || '').trim().toLowerCase();
  const size = Number(body.size);
  if (!SHA256_HEX_RE.test(sha256) || !Number.isInteger(size) || size < 0 || size > DEDUP_MAX_BYTES) {
    return jsonResponse({ hit: false });
  }

  try {
    const contentType = inferContentType(key);
    const res = await vfsInstantUpload(env.DB, { key, sha256, size, contentType });
    if (res.conflictDir) {
      return jsonResponse({ error: '目标路径已存在同名文件夹' }, 409);
    }
    if (!res.hit) {
      return jsonResponse({ hit: false });
    }
    purgeEdgeCache(context, request.url, key);
    if (res.gcR2Keys?.length > 0) {
      await deletePhysicalBlobsSafely(env.R2_BUCKET, res.gcR2Keys, requestId, 'instantUpload.gc');
    }
    recordAuditLog(context, env, request, {
      action: 'file.instant_upload',
      targetKey: key,
      detail: `秒传去重（${res.size} B）`,
    });
    return jsonResponse({
      success: true,
      hit: true,
      key,
      etag: res.etag,
      size: res.size,
      uploaded: res.uploadedAt,
      message: '秒传成功',
    });
  } catch (err) {
    logStructured('error', 'file.instant_upload_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '秒传校验失败，请稍后重试' }, 500);
  }
}

/**
 * PUT /api/file?key=xxx
 * 普通上传（<= 100MB 小文件；VFS 模式下写入唯一不可变物理键并实时计算 SHA-256 参与去重）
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

  const contentType = inferContentType(key);
  const vfsActive = Boolean(env.DB && await isVfsReady(env.DB));

  if (vfsActive) {
    const claimedSha = (request.headers.get('X-Content-Sha256') || '').trim().toLowerCase();
    if (claimedSha && !SHA256_HEX_RE.test(claimedSha)) {
      return jsonResponse({ error: 'X-Content-Sha256 格式无效' }, 400);
    }

    const shouldHash = !Number.isFinite(contentLength) || contentLength <= DEDUP_MAX_BYTES;
    const r2Key = generatePhysicalBlobKey(claimedSha || null);
    let putObj = null;
    let computedSha = null;

    try {
      if (shouldHash && request.body && typeof crypto !== 'undefined' && typeof crypto.DigestStream === 'function' && typeof request.body.tee === 'function') {
        // Cloudflare Workers 零拷贝双流 tee：边写 R2 边计算真实 SHA-256
        const [r2Stream, hashStream] = request.body.tee();
        const digestStream = new crypto.DigestStream('SHA-256');
        const [resPut] = await Promise.all([
          env.R2_BUCKET.put(r2Key, r2Stream, { httpMetadata: { contentType } }),
          hashStream.pipeTo(digestStream),
        ]);
        putObj = resPut;
        computedSha = hexFromBytes(new Uint8Array(await digestStream.digest));
      } else if (shouldHash) {
        // Node / 兼容运行时回退：读取体计算真实 SHA-256 后写入 R2
        const rawBuf = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array(0);
        if (rawBuf.byteLength > MAX_SIMPLE_PUT_BYTES) {
          return jsonResponse({ error: '单次上传体积超过上限（100 MB），请使用分块上传' }, 413);
        }
        if (rawBuf.byteLength <= DEDUP_MAX_BYTES) {
          const digest = await crypto.subtle.digest('SHA-256', rawBuf);
          computedSha = hexFromBytes(new Uint8Array(digest));
        }
        putObj = await env.R2_BUCKET.put(r2Key, rawBuf, { httpMetadata: { contentType } });
      } else {
        putObj = await env.R2_BUCKET.put(r2Key, request.body, { httpMetadata: { contentType } });
      }

      const actualSize = Number(putObj?.size ?? (Number.isFinite(contentLength) ? contentLength : 0));
      if (claimedSha && computedSha && claimedSha !== computedSha) {
        await deletePhysicalBlobsSafely(env.R2_BUCKET, [r2Key], requestId, 'put.sha_mismatch');
        return jsonResponse({ error: '文件完整性校验失败（SHA-256 不匹配），请重试上传' }, 400);
      }

      const finalSha = (computedSha && actualSize <= DEDUP_MAX_BYTES) ? computedSha : null;
      const commit = await vfsCommitFile(env.DB, {
        key,
        r2Key,
        sha256: finalSha,
        size: actualSize,
        etag: putObj?.etag || null,
        contentType,
        uploadedAt: putObj?.uploaded || new Date(),
      });

      purgeEdgeCache(context, request.url, key);
      if (commit.gcR2Keys?.length > 0) {
        await deletePhysicalBlobsSafely(env.R2_BUCKET, commit.gcR2Keys, requestId, 'put.gc');
      }
      recordAuditLog(context, env, request, {
        action: 'file.upload',
        targetKey: key,
        detail: `${actualSize} B${commit.deduped ? '（去重复用）' : ''}`,
      });
      return jsonResponse({
        success: true,
        key,
        etag: commit.etag || putObj?.etag || null,
        deduped: commit.deduped,
        message: '上传成功',
      });
    } catch (err) {
      await deletePhysicalBlobsSafely(env.R2_BUCKET, [r2Key], requestId, 'put.rollback');
      if (err && err.status === 409) {
        return jsonResponse({ error: err.message || '目标路径冲突' }, 409);
      }
      logStructured('error', 'file.put_failed', {
        requestId,
        key,
        error: err instanceof Error ? err.message : String(err),
      });
      return jsonResponse({ error: '上传失败，请稍后重试' }, 500);
    }
  }

  // 非 VFS 降级路径（如无 D1 绑定的 Preview 环境）
  try {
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
 * 新建文件夹（VFS 模式下仅写 D1，0 R2 写入；无 DB 降级模式写入 R2 0 字节占位符）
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
    if (env.DB && await isVfsReady(env.DB)) {
      await vfsMkdir(env.DB, key);
      purgeEdgeCache(context, request.url, key);
      recordAuditLog(context, env, request, {
        action: 'folder.mkdir',
        targetKey: key,
      });
      return jsonResponse({ success: true, key, message: '文件夹创建成功' });
    }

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
      if (action === 'instantUpload') {
        return await handleInstantUpload(request, env, context);
      }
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
