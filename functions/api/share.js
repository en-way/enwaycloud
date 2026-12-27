/**
 * functions/api/share.js
 * 单文件免数据库 HMAC-SHA256 分享下载链接签发接口
 *
 * POST /api/share
 * Body: { key: string, ttlSeconds?: number }
 * 注：位于 /api/* 下，受 _middleware.js 登录会话 Cookie 与同源 CSRF 校验保护
 */

import {
  validateAndNormalizeKey,
  jsonResponse,
  logStructured,
  signShareToken,
  SHARE_DEFAULT_TTL_SECONDS,
  SHARE_MAX_TTL_SECONDS,
} from './_utils.js';

const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KB
const MIN_TTL_SECONDS = 60;
const bodyDecoder = new TextDecoder();

async function readTextWithLimit(request, maxBytes) {
  if (!request.body || typeof request.body.getReader !== 'function') {
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: bodyDecoder.decode(merged) };
}

export async function onRequest(context) {
  const { request, env } = context;
  const requestId = context?.data?.requestId || '';
  const method = request.method.toUpperCase();

  if (method !== 'POST') {
    return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'POST' });
  }

  if (!env.R2_BUCKET) {
    return jsonResponse({ error: 'R2_BUCKET 绑定未配置' }, 500);
  }

  const allowPublic = String(env.ALLOW_PUBLIC_ACCESS || '').trim().toLowerCase() === 'true';
  if (!env.DRIVE_PASSWORD && allowPublic) {
    return jsonResponse({ error: '免密公开模式下已禁用分享链接签发' }, 403);
  }

  if (!env.DRIVE_PASSWORD && !env.SESSION_SECRET) {
    return jsonResponse({ error: '未配置签名密钥（DRIVE_PASSWORD 或 SESSION_SECRET），无法生成分享链接' }, 503);
  }

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体过大' }, 413);
  }

  let body = null;
  try {
    const readRes = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
    if (!readRes.ok) {
      return jsonResponse({ error: '请求体过大' }, 413);
    }
    body = JSON.parse(readRes.text);
  } catch (_) {
    return jsonResponse({ error: '请求体必须为有效 JSON' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: '请求体必须为 JSON 对象' }, 400);
  }

  const keyCheck = validateAndNormalizeKey(body.key, { allowDir: false });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;

  let ttlSeconds = SHARE_DEFAULT_TTL_SECONDS;
  if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
    if (
      typeof body.ttlSeconds !== 'number'
      || !Number.isInteger(body.ttlSeconds)
      || body.ttlSeconds < MIN_TTL_SECONDS
      || body.ttlSeconds > SHARE_MAX_TTL_SECONDS
    ) {
      return jsonResponse(
        { error: `有效期须为 ${MIN_TTL_SECONDS} 秒至 ${SHARE_MAX_TTL_SECONDS} 秒（30 天）之间的整数` },
        400
      );
    }
    ttlSeconds = body.ttlSeconds;
  }

  try {
    const obj = await env.R2_BUCKET.head(key);
    if (!obj) {
      return jsonResponse({ error: '文件不存在', key }, 404);
    }

    const etag = obj.httpEtag || obj.etag || '';
    if (!etag) {
      return jsonResponse({ error: '无法读取文件版本标识 (ETag)，暂不支持分享' }, 500);
    }

    const { token, exp } = await signShareToken({ key, etag }, env, ttlSeconds);
    const origin = new URL(request.url).origin;
    const sharePath = `/s/${token}`;
    const downloadPath = `${sharePath}?dl=1`;

    logStructured('log', 'share.created', {
      requestId,
      key,
      ttlSeconds,
      exp,
    });

    return jsonResponse({
      success: true,
      key,
      size: obj.size ?? 0,
      etag,
      expiresAt: new Date(exp * 1000).toISOString(),
      sharePath,
      downloadPath,
      shareUrl: `${origin}${sharePath}`,
      downloadUrl: `${origin}${downloadPath}`,
    });
  } catch (err) {
    if (err && err.status === 400) {
      return jsonResponse({ error: err.message || '分享参数无效' }, 400);
    }
    logStructured('error', 'share.create_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '生成分享链接失败，请稍后重试' }, 500);
  }
}
