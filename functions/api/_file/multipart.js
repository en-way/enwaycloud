/**
 * functions/api/_file/multipart.js
 * R2 Multipart 分块上传生命周期处理器
 */

import { validateAndNormalizeKey, jsonResponse, logStructured, readTextWithLimit } from '../_utils.js';
import { inferContentType } from './mime.js';
import {
  MAX_JSON_BODY_BYTES,
  MAX_SIMPLE_PUT_BYTES,
  getRequestId,
  isPlainObject,
  purgeEdgeCache,
} from './common.js';
import {
  upsertIndexedObject,
  revokeSharesByKeys,
  recordAuditLog,
  runD1IndexWrite,
  runD1SideEffect,
} from '../_d1.js';

/**
 * POST /api/file?key=xxx&action=createMultipart
 * 创建 Multipart Upload，返回 uploadId（服务端基于扩展名白名单推断 Content-Type）
 */
export async function handleCreateMultipart(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: false });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  try {
    const contentType = inferContentType(key);

    const multipartUpload = await env.R2_BUCKET.createMultipartUpload(key, {
      httpMetadata: { contentType },
    });

    return jsonResponse({
      success: true,
      key,
      uploadId: multipartUpload.uploadId,
    });
  } catch (err) {
    logStructured('error', 'file.create_multipart_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '创建分块上传失败，请稍后重试' }, 500);
  }
}

/**
 * PUT /api/file?key=xxx&action=uploadPart&uploadId=xxx&partNumber=N
 * 上传单个分块
 */
export async function handleUploadPart(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: false });
  const uploadId = (url.searchParams.get('uploadId') || '').trim();
  const rawPart = (url.searchParams.get('partNumber') || '').trim();
  const partNumber = /^\d+$/.test(rawPart) ? Number(rawPart) : NaN;

  if (!keyCheck.ok || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return jsonResponse({ error: keyCheck.ok ? '参数不合法: 需提供有效的 key、uploadId 及 1–10000 的整数 partNumber' : keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_SIMPLE_PUT_BYTES) {
    return jsonResponse({ error: '分块体积超过单次请求上限（100 MB）' }, 413);
  }
  if (!request.body) {
    return jsonResponse({ error: '分块请求体不能为空' }, 400);
  }

  try {
    const multipartUpload = env.R2_BUCKET.resumeMultipartUpload(key, uploadId);
    const uploadedPart = await multipartUpload.uploadPart(partNumber, request.body);

    return jsonResponse({
      success: true,
      partNumber,
      etag: uploadedPart.etag,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logStructured('error', 'file.upload_part_failed', {
      requestId,
      key,
      partNumber,
      error: message,
    });
    if (/NoSuchUpload|not found|expired/i.test(message)) {
      return jsonResponse({ error: '分块上传会话已失效或过期', code: 'NO_SUCH_UPLOAD' }, 404);
    }
    return jsonResponse({ error: `上传第 ${partNumber} 块失败，请稍后重试` }, 500);
  }
}

/**
 * POST /api/file?key=xxx&action=completeMultipart
 * 完成分块上传，合并所有分块
 * Body: { uploadId: string, parts: [{partNumber: number, etag: string}] }
 */
export async function handleCompleteMultipart(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: false });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
  }

  const readRes = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!readRes.ok) {
    if (readRes.reason === 'too_large') {
      return jsonResponse({ error: '请求体超过上限（1 MB）' }, 413);
    }
    return jsonResponse({ error: '请求体编码或读取失败' }, 400);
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

  const { uploadId, parts } = body;
  const seenParts = new Set();
  const normalizedParts = [];
  const validParts = Array.isArray(parts) && parts.length > 0 && parts.length <= 10000 && parts.every(p => {
    if (
      !isPlainObject(p)
      || !Number.isInteger(p.partNumber)
      || p.partNumber < 1
      || p.partNumber > 10000
      || typeof p.etag !== 'string'
      || !p.etag.trim()
      || seenParts.has(p.partNumber)
    ) {
      return false;
    }
    seenParts.add(p.partNumber);
    normalizedParts.push({ partNumber: p.partNumber, etag: p.etag.trim() });
    return true;
  });

  if (typeof uploadId !== 'string' || !uploadId.trim() || !validParts) {
    return jsonResponse({ error: '缺少有效的 uploadId 或 parts 数据（禁止重复或超过 10000 个分块）' }, 400);
  }

  normalizedParts.sort((a, b) => a.partNumber - b.partNumber);

  try {
    const multipartUpload = env.R2_BUCKET.resumeMultipartUpload(key, uploadId.trim());
    const object = await multipartUpload.complete(normalizedParts);
    purgeEdgeCache(context, request.url, key);
    if (env.DB) {
      const size = Number(object?.size ?? 0);
      await Promise.all([
        runD1IndexWrite(env.DB, requestId, 'multipart.upsert_object', () =>
          upsertIndexedObject(env.DB, {
            key,
            size,
            etag: object?.etag || null,
            contentType: inferContentType(key),
            uploadedAt: object?.uploaded || new Date(),
            isDir: false,
          })
        ),
        runD1SideEffect(requestId, 'multipart.revoke_shares', () => revokeSharesByKeys(env.DB, [key], 'overwritten')),
      ]);
      recordAuditLog(context, env, request, {
        action: 'file.upload',
        targetKey: key,
        detail: `分片合并完成（${size} B）`,
      });
    }

    return jsonResponse({
      success: true,
      key,
      etag: object.etag,
      message: '分块上传完成',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logStructured('error', 'file.complete_multipart_failed', {
      requestId,
      key,
      error: message,
    });
    if (/NoSuchUpload|not found|expired/i.test(message)) {
      return jsonResponse({ error: '分块上传会话已失效或过期', code: 'NO_SUCH_UPLOAD' }, 404);
    }
    return jsonResponse({ error: '完成分块上传失败，请稍后重试' }, 500);
  }
}

/**
 * DELETE /api/file?key=xxx&action=abortMultipart&uploadId=xxx
 * 中止分块上传
 */
export async function handleAbortMultipart(request, env, context) {
  const requestId = getRequestId(context);
  const url = new URL(request.url);
  const keyCheck = validateAndNormalizeKey(url.searchParams.get('key'), { allowDir: false });
  const uploadId = (url.searchParams.get('uploadId') || '').trim();

  if (!keyCheck.ok || !uploadId) {
    return jsonResponse({ error: keyCheck.ok ? '缺少有效的 key 或 uploadId 参数' : keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  try {
    const multipartUpload = env.R2_BUCKET.resumeMultipartUpload(key, uploadId);
    await multipartUpload.abort();
    return jsonResponse({ success: true, message: '分块上传已中止' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/NoSuchUpload|not found|expired/i.test(message)) {
      return jsonResponse({ error: '分块上传会话已不存在或已过期', code: 'NO_SUCH_UPLOAD' }, 404);
    }
    logStructured('error', 'file.abort_multipart_failed', {
      requestId,
      key,
      error: message,
    });
    return jsonResponse({ error: '中止分块上传失败，请稍后重试' }, 500);
  }
}
