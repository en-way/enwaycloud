/**
 * functions/api/share.js
 * 单文件分享链接管理接口（Cloudflare D1 share_links + HMAC-SHA256 v3 隐私令牌）
 * 支持最大下载次数（如 1 次阅后即焚 / 5 次 / 10 次）、可选提取码（4–6 位盐值 HMAC 哈希）与撤销原因追踪
 *
 * GET    /api/share                   → 获取最近 200 条分享记录与全局状态统计
 * POST   /api/share                   → 签发 v3 隐私令牌（URL 不含明文路径）并写入 D1 share_links
 * DELETE /api/share?id=<id>           → 撤销单条分享链接（标记 revoke_reason='manual'）
 * DELETE /api/share?action=cleanup    → 一键清理已撤销、已过期或已达次数上限的记录
 */

import {
  validateAndNormalizeKey,
  jsonResponse,
  logStructured,
  signShareToken,
  hashSharePasscode,
  readTextWithLimit,
  formatQuotedEtag,
  SHARE_ID_RE,
  SHARE_DEFAULT_TTL_SECONDS,
  SHARE_MAX_TTL_SECONDS,
} from './_utils.js';
import {
  SHARE_PASSCODE_RE,
  recordAuditLog,
  getIndexedObjectForShare,
  isVfsReady,
  resolveVfsObject,
  nextPrefixUpperBound,
} from './_d1.js';

const MAX_JSON_BODY_BYTES = 16 * 1024;
const MIN_TTL_SECONDS = 60;
const MAX_DOWNLOAD_LIMIT = 1000;
const LIST_LIMIT = 200;
const DIR_SHARE_ETAG_SENTINEL = 'dir:v1';

function toIsoFromSec(sec) {
  if (sec === null || sec === undefined) return null;
  const num = Number(sec);
  if (!Number.isFinite(num) || num <= 0) return null;
  return new Date(num * 1000).toISOString();
}

function randomSaltHex(byteLen = 16) {
  return Array.from(crypto.getRandomValues(new Uint8Array(byteLen)))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function computeShareStatus(row, nowSec) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return 'revoked';
  if (Number(row.expires_at) <= nowSec) return 'expired';
  if (row.max_downloads !== null && row.max_downloads !== undefined && Number(row.download_count ?? 0) >= Number(row.max_downloads)) {
    return 'exhausted';
  }
  return 'active';
}

async function handleListShares(request, env, requestId) {
  const nowSec = Math.floor(Date.now() / 1000);
  const origin = new URL(request.url).origin;
  try {
    const vfsActive = await isVfsReady(env.DB);
    const selectCols = vfsActive
      ? `id, token, object_key, file_size, ttl_seconds, created_at, expires_at, revoked_at,
         download_count, last_downloaded_at, max_downloads, passcode_hash, revoke_reason, is_dir`
      : `id, token, object_key, file_size, ttl_seconds, created_at, expires_at, revoked_at,
         download_count, last_downloaded_at, max_downloads, passcode_hash, revoke_reason`;
    const rowsRes = await env.DB.prepare(
      `SELECT ${selectCols}
       FROM share_links
       ORDER BY created_at DESC
       LIMIT ?`
    ).bind(LIST_LIMIT).all();
    const rows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];

    let activeCount = 0;
    let expiredCount = 0;
    let revokedCount = 0;
    let exhaustedCount = 0;
    let totalCount = rows.length;

    const shares = rows.map((row) => {
      const status = computeShareStatus(row, nowSec);
      const sharePath = `/s/${row.token}`;
      const isDir = Number(row.is_dir ?? 0) === 1 || String(row.object_key || '').endsWith('/');
      return {
        id: row.id,
        key: row.object_key,
        isDir,
        size: Number(row.file_size ?? 0),
        ttlSeconds: Number(row.ttl_seconds ?? 0),
        createdAt: toIsoFromSec(row.created_at),
        expiresAt: toIsoFromSec(row.expires_at),
        revokedAt: toIsoFromSec(row.revoked_at),
        revokeReason: row.revoke_reason || null,
        downloadCount: Number(row.download_count ?? 0),
        maxDownloads: (row.max_downloads !== null && row.max_downloads !== undefined) ? Number(row.max_downloads) : null,
        hasPasscode: Boolean(row.passcode_hash),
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
           SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? AND max_downloads IS NOT NULL AND download_count >= max_downloads THEN 1 ELSE 0 END) AS exhausted_count,
           SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? AND (max_downloads IS NULL OR download_count < max_downloads) THEN 1 ELSE 0 END) AS active_count
         FROM share_links`
      ).bind(nowSec, nowSec, nowSec).first();
      if (statsRow) {
        totalCount = Number(statsRow.total_count ?? 0);
        revokedCount = Number(statsRow.revoked_count ?? 0);
        expiredCount = Number(statsRow.expired_count ?? 0);
        exhaustedCount = Number(statsRow.exhausted_count ?? 0);
        activeCount = Number(statsRow.active_count ?? 0);
      }
    } catch (_) {
      for (const s of shares) {
        if (s.status === 'active') activeCount += 1;
        else if (s.status === 'expired') expiredCount += 1;
        else if (s.status === 'exhausted') exhaustedCount += 1;
        else revokedCount += 1;
      }
    }

    return jsonResponse({
      shares,
      activeCount,
      expiredCount,
      revokedCount,
      exhaustedCount,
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

async function handleCreateShare(context, request, env, requestId) {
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

  const keyCheck = validateAndNormalizeKey(body.key, { allowDir: true });
  if (!keyCheck.ok) {
    return jsonResponse({ error: keyCheck.error }, 400);
  }
  const key = keyCheck.key;
  const isDir = key.endsWith('/');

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

  let maxDownloads = null;
  if (body.maxDownloads !== undefined && body.maxDownloads !== null && body.maxDownloads !== '') {
    if (
      typeof body.maxDownloads !== 'number'
      || !Number.isInteger(body.maxDownloads)
      || body.maxDownloads < 1
      || body.maxDownloads > MAX_DOWNLOAD_LIMIT
    ) {
      return jsonResponse({ error: `下载次数上限须为 1–${MAX_DOWNLOAD_LIMIT} 之间的整数` }, 400);
    }
    maxDownloads = body.maxDownloads;
  }

  let passcodeHash = null;
  let passcodeSalt = null;
  if (body.passcode !== undefined && body.passcode !== null && String(body.passcode).trim() !== '') {
    const rawCode = String(body.passcode).trim();
    if (!SHARE_PASSCODE_RE.test(rawCode)) {
      return jsonResponse({ error: '提取码须为 4–6 位字母或数字' }, 400);
    }
    passcodeSalt = randomSaltHex(16);
    passcodeHash = await hashSharePasscode(rawCode, passcodeSalt, env);
  }

  try {
    let etag = '';
    let size = 0;
    let source = 'd1';

    if (isDir) {
      if (!(await isVfsReady(env.DB))) {
        return jsonResponse({ error: '当前环境尚未启用 D1 VFS，暂不支持文件夹分享' }, 400);
      }
      const dirRow = await env.DB.prepare(
        'SELECT key, is_dir FROM objects WHERE key = ? AND is_dir = 1'
      ).bind(key).first();
      if (!dirRow) {
        return jsonResponse({ error: '文件夹不存在', key }, 404);
      }
      const upper = nextPrefixUpperBound(key);
      const sumRow = await env.DB.prepare(
        'SELECT COALESCE(SUM(size), 0) AS total_size FROM objects WHERE is_dir = 0 AND key >= ? AND key < ?'
      ).bind(key, upper).first();
      size = Number(sumRow?.total_size ?? 0);
      etag = DIR_SHARE_ETAG_SENTINEL;
      source = 'd1-vfs';
    } else {
      const indexed = await getIndexedObjectForShare(env.DB, key).catch(() => null);
      if (indexed && indexed.indexComplete && indexed.found && !indexed.isDir && indexed.etag) {
        etag = formatQuotedEtag(indexed.etag);
        size = indexed.size;
      }

      if (!etag) {
        let headKey = key;
        if (await isVfsReady(env.DB)) {
          const vfsObj = await resolveVfsObject(env.DB, key);
          if (!vfsObj || vfsObj.isDir || !vfsObj.r2Key) {
            return jsonResponse({ error: '文件不存在', key }, 404);
          }
          if (vfsObj.etag) {
            etag = formatQuotedEtag(vfsObj.etag);
            size = vfsObj.size;
          } else {
            headKey = vfsObj.r2Key;
          }
        }
        if (!etag) {
          source = 'r2';
          const obj = await env.R2_BUCKET.head(headKey);
          if (!obj) {
            return jsonResponse({ error: '文件不存在', key }, 404);
          }
          etag = formatQuotedEtag(obj.httpEtag || obj.etag || '');
          size = Number(obj.size ?? 0);
        }
      }

      if (!etag) {
        return jsonResponse({ error: '无法读取文件版本标识 (ETag)，暂不支持分享' }, 500);
      }
    }

    const { token, exp, id } = await signShareToken({ key, etag }, env, ttlSeconds);
    const createdAt = Math.min(Math.floor(Date.now() / 1000), exp);

    if (isDir) {
      await env.DB.prepare(
        `INSERT INTO share_links
           (id, token, object_key, etag, file_size, ttl_seconds, created_at, expires_at,
            revoked_at, download_count, last_downloaded_at, max_downloads, passcode_hash, passcode_salt, revoke_reason, is_dir)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, NULL, 1)`
      ).bind(id, token, key, etag, size, ttlSeconds, createdAt, exp, maxDownloads, passcodeHash, passcodeSalt).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO share_links
           (id, token, object_key, etag, file_size, ttl_seconds, created_at, expires_at,
            revoked_at, download_count, last_downloaded_at, max_downloads, passcode_hash, passcode_salt, revoke_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, NULL)`
      ).bind(id, token, key, etag, size, ttlSeconds, createdAt, exp, maxDownloads, passcodeHash, passcodeSalt).run();
    }

    const origin = new URL(request.url).origin;
    const sharePath = `/s/${token}`;

    logStructured('log', 'share.created', {
      requestId,
      id,
      key,
      isDir,
      ttlSeconds,
      exp,
      maxDownloads,
      hasPasscode: Boolean(passcodeHash),
      source,
    });
    recordAuditLog(context, env, request, {
      action: 'share.created',
      targetKey: key,
      detail: `${isDir ? '文件夹 · ' : ''}有效期 ${Math.round(ttlSeconds / 3600)}h${maxDownloads ? ` · 限 ${maxDownloads} 次` : ''}${passcodeHash ? ' · 提取码' : ''}`,
    });

    return jsonResponse({
      success: true,
      id,
      key,
      isDir,
      size,
      etag,
      ttlSeconds,
      createdAt: toIsoFromSec(createdAt),
      expiresAt: toIsoFromSec(exp),
      sharePath,
      shareUrl: `${origin}${sharePath}`,
      downloadCount: 0,
      maxDownloads,
      hasPasscode: Boolean(passcodeHash),
      status: 'active',
      source,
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

async function handleDeleteShare(context, request, env, requestId) {
  const url = new URL(request.url);
  const action = (url.searchParams.get('action') || '').trim();
  const id = (url.searchParams.get('id') || '').trim();
  const nowSec = Math.floor(Date.now() / 1000);

  if (action === 'cleanup') {
    try {
      const res = await env.DB.prepare(
        `DELETE FROM share_links
         WHERE revoked_at IS NOT NULL
            OR expires_at <= ?
            OR (max_downloads IS NOT NULL AND download_count >= max_downloads)`
      ).bind(nowSec).run();
      const deletedCount = Number(res?.meta?.changes ?? 0);
      logStructured('log', 'share.cleaned_up', { requestId, deletedCount });
      recordAuditLog(context, env, request, {
        action: 'share.cleanup',
        detail: `清理失效记录 ${deletedCount} 条`,
      });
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
      "UPDATE share_links SET revoked_at = ?, revoke_reason = 'manual' WHERE id = ? AND revoked_at IS NULL"
    ).bind(nowSec, id).run();

    const changed = Number(res?.meta?.changes ?? 0);
    if (changed === 0) {
      const existing = await env.DB.prepare(
        'SELECT id, revoked_at, revoke_reason FROM share_links WHERE id = ?'
      ).bind(id).first();
      if (!existing) {
        return jsonResponse({ error: '分享记录不存在' }, 404);
      }
      return jsonResponse({
        success: true,
        id,
        revokedAt: toIsoFromSec(existing.revoked_at),
        revokeReason: existing.revoke_reason || 'manual',
        alreadyRevoked: true,
      });
    }

    logStructured('log', 'share.revoked', { requestId, id });
    recordAuditLog(context, env, request, {
      action: 'share.revoked',
      detail: `手动撤销链接 ${id.slice(0, 8)}`,
    });
    return jsonResponse({
      success: true,
      id,
      revokedAt: toIsoFromSec(nowSec),
      revokeReason: 'manual',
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
    return handleCreateShare(context, request, env, requestId);
  }
  return handleDeleteShare(context, request, env, requestId);
}
