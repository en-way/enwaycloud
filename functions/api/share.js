/**
 * functions/api/share.js
 * 单文件分享链接管理接口（Cloudflare D1 share_links + HMAC-SHA256 v2 令牌）
 *
 * GET    /api/share                   → 获取最近 200 条分享记录与状态统计
 * POST   /api/share                   → 签发 v2 令牌并写入 D1 share_links
 * DELETE /api/share?id=<id>           → 撤销单条分享链接（保留记录供统计与清理）
 * DELETE /api/share?action=cleanup    → 一键清理已撤销或已过期的记录
 *
 * 注：位于 /api/* 下，受 _middleware.js 登录会话 Cookie 与同源 CSRF 校验保护
 */

import {
  validateAndNormalizeKey,
  jsonResponse,
  logStructured,
  signShareToken,
  readTextWithLimit,
  formatQuotedEtag,
  SHARE_ID_RE,
  SHARE_DEFAULT_TTL_SECONDS,
  SHARE_MAX_TTL_SECONDS,
} from './_utils.js';

const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KB
const MIN_TTL_SECONDS = 60;
const LIST_LIMIT = 200;

function toIsoFromSec(sec) {
  if (sec === null || sec === undefined) return null;
  const num = Number(sec);
  if (!Number.isFinite(num) || num <= 0) return null;
  return new Date(num * 1000).toISOString();
}

function computeShareStatus(row, nowSec) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return 'revoked';
  if (Number(row.expires_at) <= nowSec) return 'expired';
  return 'active';
}

async function handleListShares(request, env, requestId) {
  const nowSec = Math.floor(Date.now() / 1000);
  const origin = new URL(request.url).origin;
  try {
    const listStmt = env.DB.prepare(
      `SELECT id, token, object_key, file_size, ttl_seconds, created_at, expires_at, revoked_at, download_count, last_downloaded_at
       FROM share_links
       ORDER BY created_at DESC
       LIMIT ?`
    ).bind(LIST_LIMIT);

    const rowsRes = await listStmt.all();
    const rows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];

    // 用单独的聚合查询避免超过 200 条时角标与总计失真
    let activeCount = 0;
    let expiredCount = 0;
    let revokedCount = 0;
    let totalCount = rows.length;

    const shares = rows.map((row) => {
      const status = computeShareStatus(row, nowSec);
      const sharePath = `/s/${row.token}`;
      return {
        id: row.id,
        key: row.object_key,
        size: Number(row.file_size ?? 0),
        ttlSeconds: Number(row.ttl_seconds ?? 0),
        createdAt: toIsoFromSec(row.created_at),
        expiresAt: toIsoFromSec(row.expires_at),
        revokedAt: toIsoFromSec(row.revoked_at),
        downloadCount: Number(row.download_count ?? 0),
        lastDownloadedAt: toIsoFromSec(row.last_downloaded_at),
        status,
        sharePath,
        shareUrl: `${origin}${sharePath}`,
      };
    });

    try {
      const statsRow = await env.DB.prepare(
        `SELECT
           COUNT(*) AS total_count,
           SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked_count,
           SUM(CASE WHEN revoked_at IS NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired_count,
           SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS active_count
         FROM share_links`
      ).bind(nowSec, nowSec).first();
      if (statsRow) {
        totalCount = Number(statsRow.total_count ?? 0);
        revokedCount = Number(statsRow.revoked_count ?? 0);
        expiredCount = Number(statsRow.expired_count ?? 0);
        activeCount = Number(statsRow.active_count ?? 0);
      }
    } catch (_) {
      for (const s of shares) {
        if (s.status === 'active') activeCount += 1;
        else if (s.status === 'expired') expiredCount += 1;
        else revokedCount += 1;
      }
    }

    return jsonResponse({
      shares,
      activeCount,
      expiredCount,
      revokedCount,
      totalCount,
    });
  } catch (err) {
    logStructured('error', 'share.list_failed', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '读取分享链接列表失败，请稍后重试' }, 500);
  }
}

async function handleCreateShare(request, env, requestId) {
  if (!env.R2_BUCKET) {
    return jsonResponse({ error: 'R2_BUCKET 绑定未配置' }, 500);
  }

  if (!env.DRIVE_PASSWORD && !env.SESSION_SECRET) {
    return jsonResponse({ error: '未配置签名密钥（DRIVE_PASSWORD 或 SESSION_SECRET），无法生成分享链接' }, 503);
  }

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return jsonResponse({ error: '请求体过大' }, 413);
  }

  const readRes = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!readRes.ok) {
    if (readRes.reason === 'too_large') {
      return jsonResponse({ error: '请求体过大' }, 413);
    }
    return jsonResponse({ error: '请求体编码或读取失败' }, 400);
  }

  let body = null;
  try {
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

    const etag = formatQuotedEtag(obj.httpEtag || obj.etag || '');
    if (!etag) {
      return jsonResponse({ error: '无法读取文件版本标识 (ETag)，暂不支持分享' }, 500);
    }

    const { token, exp, id } = await signShareToken({ key, etag }, env, ttlSeconds);
    const createdAt = Math.min(Math.floor(Date.now() / 1000), exp);
    const size = Number(obj.size ?? 0);

    await env.DB.prepare(
      `INSERT INTO share_links
         (id, token, object_key, etag, file_size, ttl_seconds, created_at, expires_at, revoked_at, download_count, last_downloaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`
    ).bind(id, token, key, etag, size, ttlSeconds, createdAt, exp).run();

    const origin = new URL(request.url).origin;
    const sharePath = `/s/${token}`;

    logStructured('log', 'share.created', {
      requestId,
      id,
      key,
      ttlSeconds,
      exp,
    });

    return jsonResponse({
      success: true,
      id,
      key,
      size,
      etag,
      ttlSeconds,
      createdAt: toIsoFromSec(createdAt),
      expiresAt: toIsoFromSec(exp),
      sharePath,
      shareUrl: `${origin}${sharePath}`,
      downloadCount: 0,
      status: 'active',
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

async function handleDeleteShare(request, env, requestId) {
  const url = new URL(request.url);
  const action = (url.searchParams.get('action') || '').trim();
  const id = (url.searchParams.get('id') || '').trim();
  const nowSec = Math.floor(Date.now() / 1000);

  if (action === 'cleanup') {
    try {
      const res = await env.DB.prepare(
        'DELETE FROM share_links WHERE revoked_at IS NOT NULL OR expires_at <= ?'
      ).bind(nowSec).run();
      const deletedCount = Number(res?.meta?.changes ?? 0);
      logStructured('log', 'share.cleaned_up', { requestId, deletedCount });
      return jsonResponse({ success: true, deletedCount });
    } catch (err) {
      logStructured('error', 'share.cleanup_failed', {
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
      return jsonResponse({ error: '清理失效记录失败，请稍后重试' }, 500);
    }
  }

  if (!id) {
    return jsonResponse({ error: '缺少 id 或 action=cleanup 参数' }, 400);
  }
  if (!SHARE_ID_RE.test(id)) {
    return jsonResponse({ error: '无效的分享链接 ID' }, 400);
  }

  try {
    const res = await env.DB.prepare(
      'UPDATE share_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
    ).bind(nowSec, id).run();

    const changed = Number(res?.meta?.changes ?? 0);
    if (changed === 0) {
      const existing = await env.DB.prepare(
        'SELECT id, revoked_at FROM share_links WHERE id = ?'
      ).bind(id).first();
      if (!existing) {
        return jsonResponse({ error: '分享记录不存在' }, 404);
      }
      return jsonResponse({
        success: true,
        id,
        revokedAt: toIsoFromSec(existing.revoked_at),
        alreadyRevoked: true,
      });
    }

    logStructured('log', 'share.revoked', { requestId, id });
    return jsonResponse({
      success: true,
      id,
      revokedAt: toIsoFromSec(nowSec),
    });
  } catch (err) {
    logStructured('error', 'share.revoke_failed', {
      requestId,
      id,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '撤销分享链接失败，请稍后重试' }, 500);
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const requestId = context?.data?.requestId || '';
  const method = request.method.toUpperCase();

  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    return jsonResponse(
      { error: `不支持的请求方法: ${method}` },
      405,
      { Allow: 'GET, POST, DELETE' }
    );
  }

  const allowPublic = String(env.ALLOW_PUBLIC_ACCESS || '').trim().toLowerCase() === 'true';
  if (!env.DRIVE_PASSWORD && allowPublic) {
    return jsonResponse({ error: '免密公开模式下已禁用分享链接管理' }, 403);
  }

  if (!env.DB) {
    return jsonResponse({ error: 'D1 数据库绑定 (DB) 未配置' }, 503);
  }

  if (method === 'GET') {
    return handleListShares(request, env, requestId);
  }
  if (method === 'POST') {
    return handleCreateShare(request, env, requestId);
  }
  return handleDeleteShare(request, env, requestId);
}
