/**
 * functions/s/[token].js
 * 公开只读单文件分享直链下载端点（位于 /api/* 外，自行附加严格安全头）
 *
 * GET  /s/<token> → 直链强制下载（attachment + sandbox CSP + Range 206 / If-Range）
 * HEAD /s/<token> → 仅返回下载响应头（支持 Range 探测）
 * 失效/过期/删除/未配置时返回无脚本中文毛玻璃错误提示页（HEAD 仅返回状态头）
 */

import {
  verifyShareToken,
  isExactEtagMatch,
  isIfRangeSatisfied,
  formatQuotedEtag,
  logStructured,
} from '../api/_utils.js';
import { inferContentType } from '../api/_file/mime.js';

const BASE_SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'private, no-store',
};

const ERROR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildContentDisposition(fileName) {
  const safeAsciiName = String(fileName || 'file').replace(/[^\x20-\x7E]|["\\]/g, '_') || 'file';
  const encodedFileName = encodeURIComponent(fileName || 'file')
    .replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${safeAsciiName}"; filename*=UTF-8''${encodedFileName}`;
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return { ok: true, none: true };
  const raw = String(rangeHeader).trim();
  // RFC 9110 §14.2: 忽略未知 range 单位（如 items=0-5），回退完整 200
  if (!/^bytes=/i.test(raw)) return { ok: true, none: true };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match) return { ok: false };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { ok: false };
  if (totalSize <= 0) return { ok: false };

  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return { ok: false };
    const length = Math.min(totalSize, suffix);
    const offset = totalSize - length;
    return { ok: true, none: false, offset, length, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) return { ok: false };
  const end = endStr ? Math.min(totalSize - 1, Number(endStr)) : (totalSize - 1);
  if (!Number.isInteger(end) || end < start) return { ok: false };
  return { ok: true, none: false, offset: start, length: end - start + 1, end };
}

function renderErrorPage(status, title, message, isHead = false) {
  if (isHead) {
    return new Response(null, {
      status,
      headers: {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': ERROR_PAGE_CSP,
      },
    });
  }

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(title)} · R2 云盘</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f4f6fa;
      --card: rgba(255, 255, 255, 0.88);
      --border: rgba(15, 23, 42, 0.08);
      --text: #111827;
      --sub: #64748b;
      --danger: #dc2626;
      --danger-bg: rgba(220, 38, 38, 0.08);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--text);
      background: radial-gradient(circle at 20% 20%, #e0ecff 0%, transparent 45%),
                  radial-gradient(circle at 80% 80%, #f3e8ff 0%, transparent 42%),
                  var(--bg);
    }
    .card {
      width: 100%;
      max-width: 420px;
      padding: 32px 28px 24px;
      border-radius: 22px;
      background: var(--card);
      border: 1px solid var(--border);
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08), 0 1px 0 rgba(255, 255, 255, 0.8) inset;
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      text-align: center;
    }
    .badge {
      width: 56px;
      height: 56px;
      margin: 0 auto 16px;
      border-radius: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--danger-bg);
      color: var(--danger);
      font-weight: 700;
      font-size: 20px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 19px;
      line-height: 1.38;
      font-weight: 650;
    }
    .meta {
      margin: 0 0 20px;
      font-size: 13.5px;
      line-height: 1.6;
      color: var(--sub);
    }
    .foot {
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--sub);
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge" aria-hidden="true">!</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="meta">${escapeHtml(message)}</p>
    <div class="foot">来自 R2 云盘 · 临时只读分享下载链接</div>
  </main>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': ERROR_PAGE_CSP,
    },
  });
}

function getRequestId(request) {
  return (request.headers.get('CF-Ray') || request.headers.get('X-Request-Id') || '').trim().slice(0, 64);
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();
  const isHead = method === 'HEAD';
  const requestId = getRequestId(request);

  if (method !== 'GET' && !isHead) {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...BASE_SECURITY_HEADERS, Allow: 'GET, HEAD' },
    });
  }

  if (!env.R2_BUCKET) {
    return renderErrorPage(500, '服务暂不可用', '存储绑定未配置，请联系空间管理员。', isHead);
  }

  const rawToken = typeof params?.token === 'string' ? params.token.trim() : '';
  const verified = await verifyShareToken(rawToken, env);
  if (!verified.ok) {
    if (verified.reason === 'config') {
      return renderErrorPage(503, '分享功能未启用', '服务端尚未配置签名密钥，请联系空间管理员。', isHead);
    }
    if (verified.reason === 'expired') {
      return renderErrorPage(410, '分享链接已过期', '该临时链接已超过有效期，请联系分享者重新生成。', isHead);
    }
    return renderErrorPage(403, '分享链接无效', '链接可能已损坏、被篡改，或因访问密码变更而全局失效。', isHead);
  }

  const { id, key, etag: expectedEtag } = verified.payload;
  if (!env.DB) {
    return renderErrorPage(503, '服务暂不可用', '数据库绑定未配置，请联系空间管理员。', isHead);
  }

  try {
    const shareRow = await env.DB.prepare(
      'SELECT id, object_key, etag, expires_at, revoked_at FROM share_links WHERE id = ?'
    ).bind(id).first();
    if (!shareRow) {
      return renderErrorPage(403, '分享链接无效', '该分享链接未登记、已被清理或已失效。', isHead);
    }
    if (shareRow.revoked_at !== null && shareRow.revoked_at !== undefined) {
      return renderErrorPage(410, '分享链接已被撤销', '分享者已主动撤销该链接，如需访问请联系对方重新生成。', isHead);
    }
    if (Number(shareRow.expires_at) <= Math.floor(Date.now() / 1000)) {
      return renderErrorPage(410, '分享链接已过期', '该临时链接已超过有效期，请联系分享者重新生成。', isHead);
    }
    if (shareRow.object_key !== key || !isExactEtagMatch(expectedEtag, shareRow.etag)) {
      return renderErrorPage(403, '分享链接无效', '分享记录与令牌信息不一致，已拒绝访问。', isHead);
    }
  } catch (err) {
    logStructured('error', 'share.db_lookup_failed', {
      requestId,
      id,
      error: err instanceof Error ? err.message : String(err),
    });
    return renderErrorPage(500, '服务暂不可用', '校验分享状态时发生临时错误，请稍后重试。', isHead);
  }

  const recordShareDownload = () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const task = Promise.resolve()
      .then(() =>
        env.DB.prepare(
          'UPDATE share_links SET download_count = download_count + 1, last_downloaded_at = ? WHERE id = ?'
        ).bind(nowSec, id).run()
      )
      .catch((err) => {
        logStructured('warn', 'share.download_count_failed', {
          requestId,
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    if (context && typeof context.waitUntil === 'function') {
      context.waitUntil(task);
    }
    return task;
  };

  const fileName = key.split('/').pop() || 'file';
  const rangeHeader = request.headers.get('Range');
  const ifRangeHeader = request.headers.get('If-Range');
  let precheckedSize = null;

  try {
    if (isHead) {
      const obj = await env.R2_BUCKET.head(key);
      if (!obj) {
        return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。', true);
      }
      const currentEtag = formatQuotedEtag(obj.httpEtag || obj.etag || '');
      if (!isExactEtagMatch(expectedEtag, currentEtag)) {
        return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，请联系分享者重新生成。', true);
      }
      const totalSize = obj.size ?? 0;
      const contentType = inferContentType(key, obj.httpMetadata || {});
      const headers = new Headers({
        ...BASE_SECURITY_HEADERS,
        'Content-Type': contentType,
        'ETag': currentEtag,
        'Accept-Ranges': 'bytes',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': buildContentDisposition(fileName),
      });
      if (obj.uploaded) {
        headers.set('Last-Modified', obj.uploaded.toUTCString());
      }
      const useRange = Boolean(rangeHeader) && isIfRangeSatisfied(ifRangeHeader, currentEtag, obj.uploaded);
      if (useRange) {
        const parsed = parseByteRange(rangeHeader, totalSize);
        if (!parsed.ok) {
          return new Response(null, {
            status: 416,
            headers: { ...BASE_SECURITY_HEADERS, 'Content-Range': `bytes */${totalSize}` },
          });
        }
        if (!parsed.none) {
          headers.set('Content-Range', `bytes ${parsed.offset}-${parsed.end}/${totalSize}`);
          headers.set('Content-Length', String(parsed.length));
          return new Response(null, { status: 206, headers });
        }
      }
      headers.set('Content-Length', String(totalSize));
      return new Response(null, { status: 200, headers });
    }

    // 若携带 Range，先校验元数据以保证覆盖返回 410、If-Range 不匹配降级 200、无效 Range 返回 416
    let useRange = Boolean(rangeHeader);
    if (rangeHeader) {
      const meta = await env.R2_BUCKET.head(key);
      if (!meta) {
        return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
      }
      const metaEtag = formatQuotedEtag(meta.httpEtag || meta.etag || '');
      if (!isExactEtagMatch(expectedEtag, metaEtag)) {
        return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，为防错发旧链接已自动作废，请联系分享者重新生成。');
      }
      precheckedSize = meta.size ?? 0;
      if (!isIfRangeSatisfied(ifRangeHeader, metaEtag, meta.uploaded)) {
        useRange = false;
      } else {
        const parsed = parseByteRange(rangeHeader, precheckedSize);
        if (!parsed.ok) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { ...BASE_SECURITY_HEADERS, 'Content-Range': `bytes */${precheckedSize}` },
          });
        }
        if (parsed.none) {
          useRange = false;
        }
      }
    }

    const obj = await env.R2_BUCKET.get(key, {
      range: useRange ? request.headers : undefined,
    });
    if (!obj) {
      return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
    }
    const currentEtag = formatQuotedEtag(obj.httpEtag || obj.etag || '');
    if (!isExactEtagMatch(expectedEtag, currentEtag)) {
      if (obj.body && typeof obj.body.cancel === 'function') {
        try { await obj.body.cancel(); } catch (_) {}
      }
      return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，为防错发旧链接已自动作废，请联系分享者重新生成。');
    }

    const contentType = inferContentType(key, obj.httpMetadata || {});
    const headers = new Headers({
      ...BASE_SECURITY_HEADERS,
      'Content-Type': contentType,
      'ETag': currentEtag,
      'Accept-Ranges': 'bytes',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': buildContentDisposition(fileName),
    });
    if (obj.uploaded) {
      headers.set('Last-Modified', obj.uploaded.toUTCString());
    }

    const totalSize = obj.size ?? 0;
    if (useRange && obj.range) {
      const offset = typeof obj.range.suffix === 'number'
        ? Math.max(0, totalSize - obj.range.suffix)
        : (obj.range.offset ?? 0);
      const length = typeof obj.range.suffix === 'number'
        ? Math.min(totalSize, obj.range.suffix)
        : (obj.range.length ?? Math.max(0, totalSize - offset));
      if (totalSize === 0 || length <= 0 || offset >= totalSize) {
        if (obj.body && typeof obj.body.cancel === 'function') {
          try { await obj.body.cancel(); } catch (_) {}
        }
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: { ...BASE_SECURITY_HEADERS, 'Content-Range': `bytes */${totalSize}` },
        });
      }
      const end = offset + length - 1;
      headers.set('Content-Range', `bytes ${offset}-${end}/${totalSize}`);
      headers.set('Content-Length', String(length));
      if (offset === 0) {
        recordShareDownload();
      }
      return new Response(obj.body, { status: 206, headers });
    }

    headers.set('Content-Length', String(totalSize));
    recordShareDownload();
    return new Response(obj.body, { status: 200, headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (rangeHeader && !(err instanceof RangeError) && /range\s*not\s*satisfiable|\b(range|unsatisfiable)\b/i.test(msg)) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { ...BASE_SECURITY_HEADERS, 'Content-Range': `bytes */${precheckedSize ?? '*'}` },
      });
    }
    logStructured('error', 'share.download_failed', { requestId, key, error: msg });
    return renderErrorPage(500, '下载失败', '读取文件时发生临时错误，请稍后重试。', isHead);
  }
}
