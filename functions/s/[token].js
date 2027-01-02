/**
 * functions/s/[token].js
 * 公开只读单文件分享直链下载端点（位于 /api/* 外，自行附加严格安全头）
 *
 * GET  /s/<token> → 无提取码直链强制下载；有提取码返回无脚本毛玻璃密码表单页
 * POST /s/<token> → 校验提取码（全局 D1 限流防爆破）通过后直接下发 attachment 下载流
 * HEAD /s/<token> → 仅返回下载响应头（有提取码返回 401）
 */

import {
  verifyShareToken,
  computeShareKeyHash,
  hashSharePasscode,
  timingSafeEqualStr,
  isExactEtagMatch,
  isIfRangeSatisfied,
  formatQuotedEtag,
  readTextWithLimit,
  normalizeIpForRateLimit,
  logStructured,
  parseCookie,
  SHARE_AUTH_COOKIE_NAME,
  SHARE_AUTH_COOKIE_MAX_TTL,
  signShareAuthCookie,
  verifyShareAuthCookie,
  buildShareAuthCookie,
} from '../api/_utils.js';
import {
  hashIpOrRateKey,
  incrementRateLimit,
  clearRateLimit,
  isVfsReady,
  resolveVfsObject,
  SHARE_PASSCODE_RE,
} from '../api/_d1.js';
import { inferContentType } from '../api/_file/mime.js';
import {
  FOLDER_PAGE_SIZE,
  FOLDER_PAGE_CSP,
  resolveSafeFolderSubpath,
  renderFolderBrowserPage,
} from './_folder.js';

const BASE_SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'private, no-store',
};

const ERROR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const PASSCODE_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const MAX_PASSCODE_FAILURES = 8;
const PASSCODE_WINDOW_SECONDS = 300;
const MAX_FORM_BODY_BYTES = 2048;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSizeShort(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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

function sharedCardStyles() {
  return `
    :root {
      color-scheme: light;
      --bg: #f4f6fa;
      --card: rgba(255, 255, 255, 0.88);
      --border: rgba(15, 23, 42, 0.08);
      --text: #111827;
      --sub: #475569;
      --accent: #0066cc;
      --danger: #d92d20;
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
      padding: 30px 26px 22px;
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
      margin: 0 auto 14px;
      border-radius: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--danger-bg);
      color: var(--danger);
      font-weight: 700;
      font-size: 20px;
    }
    .badge.lock {
      background: rgba(0, 122, 255, 0.10);
      color: var(--accent);
      font-size: 22px;
    }
    h1 { margin: 0 0 8px; font-size: 18px; line-height: 1.38; font-weight: 650; word-break: break-word; }
    .meta { margin: 0 0 18px; font-size: 13.5px; line-height: 1.6; color: var(--sub); }
    .err { margin: 0 0 12px; padding: 8px 10px; border-radius: 10px; background: var(--danger-bg); color: var(--danger); font-size: 13px; }
    .field {
      width: 100%;
      height: 44px;
      padding: 0 14px;
      margin-bottom: 12px;
      border-radius: 12px;
      border: 1px solid rgba(15, 23, 42, 0.14);
      background: #fff;
      font-size: 15px;
      text-align: center;
      letter-spacing: 0.12em;
      outline: none;
    }
    .field:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(0, 122, 255, 0.16); }
    .submit-btn {
      width: 100%;
      height: 44px;
      border: none;
      border-radius: 12px;
      background: var(--accent);
      color: #fff;
      font-size: 14.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .foot {
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--sub);
    }`;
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
  <style>${sharedCardStyles()}</style>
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

function renderPasscodePage(token, fileName, fileSize, remainingDownloads, errorMsg = '', status = 200, { isDir = false, nextRel = '' } = {}) {
  const limitTip = remainingDownloads !== null ? ` · 剩余 ${remainingDownloads} 次下载` : '';
  const metaLine = isDir
    ? `文件夹分享${Number(fileSize || 0) > 0 ? ` · 约 ${formatSizeShort(fileSize)}` : ''}${limitTip} · 请输入提取码浏览`
    : `${formatSizeShort(fileSize)}${limitTip} · 请输入提取码下载`;
  const btnLabel = isDir ? '验证并浏览' : '验证并下载';
  const nextField = isDir && nextRel
    ? `<input type="hidden" name="next" value="${escapeHtml(nextRel)}" />`
    : '';
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>输入提取码 · R2 云盘</title>
  <style>${sharedCardStyles()}</style>
</head>
<body>
  <main class="card">
    <div class="badge lock" aria-hidden="true">🔒</div>
    <h1>${escapeHtml(fileName)}</h1>
    <p class="meta">${escapeHtml(metaLine)}</p>
    ${errorMsg ? `<p class="err" role="alert">${escapeHtml(errorMsg)}</p>` : ''}
    <form method="POST" action="/s/${escapeHtml(encodeURIComponent(token))}" autocomplete="off">
      ${nextField}
      <input class="field" type="password" name="passcode" aria-label="提取码" maxlength="6" placeholder="请输入 4–6 位提取码" required autofocus />
      <button class="submit-btn" type="submit">${btnLabel}</button>
    </form>
    <div class="foot">来自 R2 云盘 · 受提取码保护的临时分享</div>
  </main>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PASSCODE_PAGE_CSP,
    },
  });
}

function getRequestId(request) {
  return (request.headers.get('CF-Ray') || request.headers.get('X-Request-Id') || '').trim().slice(0, 64);
}

function getClientIp(request) {
  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  if (cfIp) return normalizeIpForRateLimit(cfIp);
  const xff = (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim();
  return xff ? normalizeIpForRateLimit(xff) : 'unknown';
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();
  const isHead = method === 'HEAD';
  const isPost = method === 'POST';
  const requestId = getRequestId(request);

  if (method !== 'GET' && !isHead && !isPost) {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...BASE_SECURITY_HEADERS, Allow: 'GET, HEAD, POST' },
    });
  }

  // 同源 CSRF 防护：阻止第三方站点通过隐藏表单跨站 POST 消耗提取码限流次数或触发下载
  if (isPost) {
    const reqOrigin = new URL(request.url).origin;
    const originHeader = request.headers.get('Origin');
    if (originHeader) {
      if (originHeader !== reqOrigin) {
        return renderErrorPage(403, '请求被拒绝', '不允许跨站提交验证请求，请直接打开分享链接后重试。');
      }
    } else {
      const secFetchSite = request.headers.get('Sec-Fetch-Site');
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return renderErrorPage(403, '请求被拒绝', '不允许跨站提交验证请求，请直接打开分享链接后重试。');
      }
    }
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

  const { version, id, key: tokenKey, etag: tokenEtag, keyHash } = verified.payload;
  if (!env.DB) {
    return renderErrorPage(503, '服务暂不可用', '数据库绑定未配置，请联系空间管理员。', isHead);
  }

  const reqUrl = new URL(request.url);
  const vfsReady = await isVfsReady(env.DB);

  let shareRow;
  let key = '';
  let expectedEtag = '';
  try {
    const shareSql = vfsReady
      ? `SELECT id, object_key, etag, file_size, expires_at, revoked_at,
                download_count, max_downloads, passcode_hash, passcode_salt, revoke_reason, is_dir
         FROM share_links WHERE id = ?`
      : `SELECT id, object_key, etag, file_size, expires_at, revoked_at,
                download_count, max_downloads, passcode_hash, passcode_salt, revoke_reason
         FROM share_links WHERE id = ?`;
    shareRow = await env.DB.prepare(shareSql).bind(id).first();
    if (!shareRow) {
      return renderErrorPage(403, '分享链接无效', '该分享链接未登记、已被清理或已失效。', isHead);
    }
    if (shareRow.revoked_at !== null && shareRow.revoked_at !== undefined) {
      const targetWord = (Number(shareRow.is_dir || 0) === 1 || String(shareRow.object_key || '').endsWith('/'))
        ? '原文件夹'
        : '原文件';
      const reasonTip = {
        deleted: `${targetWord}已被删除，该分享链接已自动撤销。`,
        overwritten: `${targetWord}已被覆盖更新，该分享链接已自动撤销。`,
        moved: `${targetWord}已被移动或重命名，该分享链接已自动撤销。`,
      }[shareRow.revoke_reason] || '分享者已主动撤销该链接，如需访问请联系对方重新生成。';
      return renderErrorPage(410, '分享链接已被撤销', reasonTip, isHead);
    }
    if (Number(shareRow.expires_at) <= Math.floor(Date.now() / 1000)) {
      return renderErrorPage(410, '分享链接已过期', '该临时链接已超过有效期，请联系分享者重新生成。', isHead);
    }
    if (version === 3) {
      const rowHash = await computeShareKeyHash(shareRow.object_key, shareRow.etag);
      if (!rowHash || !keyHash || !await timingSafeEqualStr(rowHash, keyHash)) {
        return renderErrorPage(403, '分享链接无效', '分享记录与令牌信息不一致，已拒绝访问。', isHead);
      }
      key = String(shareRow.object_key || '');
      expectedEtag = String(shareRow.etag || '');
    } else {
      if (shareRow.object_key !== tokenKey || !isExactEtagMatch(tokenEtag, shareRow.etag)) {
        return renderErrorPage(403, '分享链接无效', '分享记录与令牌信息不一致，已拒绝访问。', isHead);
      }
      key = tokenKey;
      expectedEtag = tokenEtag;
    }
    if (!key) {
      return renderErrorPage(403, '分享链接无效', '分享记录缺少目标文件路径，已拒绝访问。', isHead);
    }
    if (
      shareRow.max_downloads !== null
      && shareRow.max_downloads !== undefined
      && Number(shareRow.download_count ?? 0) >= Number(shareRow.max_downloads)
    ) {
      return renderErrorPage(410, '分享链接已达下载上限', '该临时链接已达到最大允许下载次数，无法继续访问。', isHead);
    }
  } catch (err) {
    logStructured('error', 'share.db_lookup_failed', {
      requestId,
      id,
      error: err instanceof Error ? err.message : String(err),
    });
    return renderErrorPage(500, '服务暂不可用', '校验分享状态时发生临时错误，请稍后重试。', isHead);
  }

  const isDirShare = vfsReady && (Number(shareRow.is_dir || 0) === 1 || key.endsWith('/'));
  if ((Number(shareRow.is_dir || 0) === 1 || key.endsWith('/')) && !vfsReady) {
    return renderErrorPage(503, '文件夹分享暂不可用', '当前存储空间尚未启用目录索引，请联系空间管理员。', isHead);
  }
  const shareDisplayName = isDirShare
    ? (key.slice(0, -1).split('/').pop() || '共享文件夹')
    : (key.split('/').pop() || 'file');

  const hasPasscode = Boolean(shareRow.passcode_hash && shareRow.passcode_salt);
  const hasMaxLimit = shareRow.max_downloads !== null && shareRow.max_downloads !== undefined;
  const remainingDownloads = hasMaxLimit
    ? Math.max(0, Number(shareRow.max_downloads) - Number(shareRow.download_count ?? 0))
    : null;

  // 文件夹提取码分享支持仅限当前 /s/<token> 路径的短期 HttpOnly Cookie 免重复输码
  let hasValidShareCookie = false;
  if (hasPasscode && isDirShare) {
    const rawShareCookie = parseCookie(request, SHARE_AUTH_COOKIE_NAME);
    if (rawShareCookie) {
      hasValidShareCookie = Boolean(await verifyShareAuthCookie(rawShareCookie, id, env));
    }
  }

  // 提取码保护校验（GET 展示无脚本密码页，HEAD 返回 401，POST 原子前置限流校验提取码）
  if (hasPasscode && !(isDirShare && hasValidShareCookie)) {
    if (isHead) {
      return new Response(null, { status: 401, headers: BASE_SECURITY_HEADERS });
    }
    if (method === 'GET') {
      let nextRel = '';
      if (isDirShare) {
        const pCheck = resolveSafeFolderSubpath(key, reqUrl.searchParams.get('p') || '', {
          requireDir: true,
          allowEmpty: true,
        });
        if (pCheck.ok) nextRel = pCheck.relPath;
      }
      return renderPasscodePage(rawToken, shareDisplayName, shareRow.file_size, remainingDownloads, '', 200, {
        isDir: isDirShare,
        nextRel,
      });
    }
    const contentLength = Number(request.headers.get('Content-Length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_FORM_BODY_BYTES) {
      return renderPasscodePage(rawToken, shareDisplayName, shareRow.file_size, remainingDownloads, '请求体过大，请刷新后重试。', 413, { isDir: isDirShare });
    }
    const contentTypeHeader = (request.headers.get('Content-Type') || '').toLowerCase();
    if (
      contentTypeHeader &&
      !contentTypeHeader.startsWith('application/x-www-form-urlencoded')
    ) {
      return renderPasscodePage(rawToken, shareDisplayName, shareRow.file_size, remainingDownloads, '不支持的请求格式，请使用页面表单提交。', 400, { isDir: isDirShare });
    }

    // POST 先原子递增限流计数（封死高并发突发绕过窗口），D1 异常时 Fail-Closed 返回 503，校验通过后再清零
    const rateKey = await hashIpOrRateKey(`share:${id}`, getClientIp(request), env);
    let attemptState;
    try {
      attemptState = await incrementRateLimit(env.DB, rateKey, PASSCODE_WINDOW_SECONDS);
    } catch (err) {
      logStructured('warn', 'share.rate_limit_failed', {
        requestId,
        id,
        error: err instanceof Error ? err.message : String(err),
      });
      return renderErrorPage(503, '服务暂不可用', '限流服务暂时不可用，请稍后重试。');
    }
    const attemptCount = Number(attemptState.count || 1);
    if (attemptCount > MAX_PASSCODE_FAILURES) {
      const retryAfter = Math.max(1, Math.ceil((Number(attemptState.resetAt || Date.now()) - Date.now()) / 1000));
      const res = renderPasscodePage(
        rawToken,
        shareDisplayName,
        shareRow.file_size,
        remainingDownloads,
        '尝试次数过多，请 5 分钟后再试。',
        429,
        { isDir: isDirShare }
      );
      res.headers.set('Retry-After', String(retryAfter));
      return res;
    }

    const readRes = await readTextWithLimit(request, MAX_FORM_BODY_BYTES);
    if (!readRes.ok) {
      return renderPasscodePage(rawToken, shareDisplayName, shareRow.file_size, remainingDownloads, '请求格式无效，请重试。', 400, { isDir: isDirShare });
    }
    const formParams = new URLSearchParams(readRes.text);
    const inputCode = String(formParams.get('passcode') || '').trim();
    const nextCheck = isDirShare
      ? resolveSafeFolderSubpath(key, String(formParams.get('next') || '').trim(), {
          requireDir: true,
          allowEmpty: true,
        })
      : { ok: false, relPath: '' };
    const safeNextRel = nextCheck.ok ? nextCheck.relPath : '';

    const validFormat = SHARE_PASSCODE_RE.test(inputCode);
    const inputHash = validFormat ? await hashSharePasscode(inputCode, shareRow.passcode_salt, env) : '';
    const matched = Boolean(inputHash && await timingSafeEqualStr(inputHash, shareRow.passcode_hash));
    if (!matched) {
      if (env.DISABLE_AUTH_DELAY !== 'true') {
        const delayMs = Math.min(1000, attemptCount * 120);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
      const left = Math.max(0, MAX_PASSCODE_FAILURES - attemptCount);
      const tip = left > 0 ? `提取码错误，还可尝试 ${left} 次。` : '尝试次数过多，请 5 分钟后再试。';
      const res = renderPasscodePage(rawToken, shareDisplayName, shareRow.file_size, remainingDownloads, tip, left > 0 ? 403 : 429, {
        isDir: isDirShare,
        nextRel: safeNextRel,
      });
      if (left === 0) {
        const retryAfter = Math.max(1, Math.ceil((Number(attemptState.resetAt || Date.now()) - Date.now()) / 1000));
        res.headers.set('Retry-After', String(retryAfter));
      }
      return res;
    }
    await clearRateLimit(env.DB, rateKey).catch(() => {});

    // 文件夹分享验证通过：签发绑定当前 shareId 与 Path=/s/<token> 的短期 HttpOnly Cookie 并 303 重定向
    if (isDirShare) {
      const nowSec = Math.floor(Date.now() / 1000);
      const cookieTtl = Math.min(SHARE_AUTH_COOKIE_MAX_TTL, Math.max(60, Number(shareRow.expires_at) - nowSec));
      const { cookieValue, maxAge } = await signShareAuthCookie(id, env, cookieTtl);
      const setCookieHeader = buildShareAuthCookie(cookieValue, rawToken, request.url, maxAge);
      const redirectTarget = `/s/${encodeURIComponent(rawToken)}${safeNextRel ? `?p=${encodeURIComponent(safeNextRel)}` : ''}`;
      return new Response(null, {
        status: 303,
        headers: {
          ...BASE_SECURITY_HEADERS,
          Location: redirectTarget,
          'Set-Cookie': setCookieHeader,
        },
      });
    }
  } else if (isPost) {
    if (isDirShare && hasPasscode && hasValidShareCookie) {
      return new Response(null, {
        status: 303,
        headers: {
          ...BASE_SECURITY_HEADERS,
          Location: `/s/${encodeURIComponent(rawToken)}`,
        },
      });
    }
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...BASE_SECURITY_HEADERS, Allow: 'GET, HEAD' },
    });
  }

  // 文件夹分享模式：?dl=<relFile> 进入下方单文件强制下载流；否则渲染零 JS SSR 目录页
  let downloadKey = key;
  let fileName = shareDisplayName;
  let physicalKey = key;
  let skipEtagCheck = false;

  if (isDirShare) {
    const rawDl = reqUrl.searchParams.get('dl');
    if (rawDl !== null && rawDl !== '') {
      const dlCheck = resolveSafeFolderSubpath(key, rawDl, { requireDir: false, allowEmpty: false });
      if (!dlCheck.ok) {
        return renderErrorPage(400, '路径参数无效', dlCheck.error || '请求的文件路径不合法。', isHead);
      }
      const vfsObj = await resolveVfsObject(env.DB, dlCheck.fullKey);
      if (!vfsObj || vfsObj.isDir || !vfsObj.r2Key) {
        return renderErrorPage(404, '文件不存在', '分享文件夹中的该文件可能已被移动或删除。', isHead);
      }
      downloadKey = dlCheck.fullKey;
      fileName = downloadKey.split('/').pop() || 'file';
      physicalKey = vfsObj.r2Key;
      skipEtagCheck = true;
    } else {
      const rawP = reqUrl.searchParams.get('p') || '';
      const dirCheck = resolveSafeFolderSubpath(key, rawP, { requireDir: true, allowEmpty: true });
      if (!dirCheck.ok) {
        return renderErrorPage(400, '目录路径无效', dirCheck.error || '请求的目录路径不合法。', isHead);
      }
      try {
        const dirExists = await env.DB.prepare(
          'SELECT key FROM objects WHERE key = ? AND is_dir = 1'
        ).bind(dirCheck.fullKey).first();
        if (!dirExists) {
          return renderErrorPage(404, '文件夹不存在', '该共享目录可能已被移动或删除。', isHead);
        }
        if (isHead) {
          return new Response(null, {
            status: 200,
            headers: {
              ...BASE_SECURITY_HEADERS,
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Security-Policy': FOLDER_PAGE_CSP,
            },
          });
        }
        const rawPage = Number.parseInt(reqUrl.searchParams.get('page') || '1', 10);
        const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(rawPage, 1000) : 1;
        const offset = (page - 1) * FOLDER_PAGE_SIZE;
        const rowsRes = await env.DB.prepare(
          `SELECT key, size, uploaded_at, is_dir
           FROM objects
           WHERE parent_prefix = ?
           ORDER BY is_dir DESC, name ASC
           LIMIT ? OFFSET ?`
        ).bind(dirCheck.fullKey, FOLDER_PAGE_SIZE + 1, offset).all();
        const rawRows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];
        const hasMore = rawRows.length > FOLDER_PAGE_SIZE;
        const pageRows = hasMore ? rawRows.slice(0, FOLDER_PAGE_SIZE) : rawRows;
        const folders = [];
        const files = [];
        for (const r of pageRows) {
          if (Number(r.is_dir || 0) === 1) {
            folders.push(r.key);
          } else {
            files.push({
              key: r.key,
              size: Number(r.size || 0),
              uploaded: r.uploaded_at || null,
            });
          }
        }
        return renderFolderBrowserPage({
          token: rawToken,
          rootPrefix: key,
          relPrefix: dirCheck.relPath,
          folders,
          files,
          page,
          hasMore,
          expiresAtSec: Number(shareRow.expires_at || 0),
          remainingDownloads,
          hasPasscode,
          baseHeaders: BASE_SECURITY_HEADERS,
        });
      } catch (err) {
        logStructured('error', 'share.folder_list_failed', {
          requestId,
          key: dirCheck.fullKey,
          error: err instanceof Error ? err.message : String(err),
        });
        return renderErrorPage(500, '读取目录失败', '加载共享文件夹内容时发生临时错误，请稍后重试。', isHead);
      }
    }
  } else if (vfsReady) {
    const vfsObj = await resolveVfsObject(env.DB, key);
    if (!vfsObj || vfsObj.isDir || !vfsObj.r2Key) {
      return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。', isHead);
    }
    physicalKey = vfsObj.r2Key;
  }

  // 下载计数：有次数上限时同步原子校验递增（防并发突破阅后即焚上限）；无上限时非阻塞 waitUntil
  const recordDownloadAsync = () => {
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

  const tryConsumeLimitedDownload = async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const res = await env.DB.prepare(
      `UPDATE share_links
       SET download_count = download_count + 1, last_downloaded_at = ?
       WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND download_count < max_downloads`
    ).bind(nowSec, id, nowSec).run();
    return Number(res?.meta?.changes ?? 0) === 1;
  };

  // 限次分享禁用 HTTP Range 断点续传（防止构造 Range: bytes=1- 绕过扣次无限读取），返回完整 200 流
  const rangeHeader = (isPost || hasMaxLimit) ? null : request.headers.get('Range');
  const ifRangeHeader = (isPost || hasMaxLimit) ? null : request.headers.get('If-Range');
  let precheckedSize = null;

  try {
    if (isHead) {
      const obj = await env.R2_BUCKET.head(physicalKey);
      if (!obj) {
        return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。', true);
      }
      const currentEtag = formatQuotedEtag(obj.httpEtag || obj.etag || '');
      if (!skipEtagCheck && !isExactEtagMatch(expectedEtag, currentEtag)) {
        return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，请联系分享者重新生成。', true);
      }
      const totalSize = obj.size ?? 0;
      const contentType = inferContentType(downloadKey, obj.httpMetadata || {});
      const headers = new Headers({
        ...BASE_SECURITY_HEADERS,
        'Content-Type': contentType,
        'ETag': currentEtag,
        'Accept-Ranges': hasMaxLimit ? 'none' : 'bytes',
        'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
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

    let useRange = Boolean(rangeHeader);
    if (rangeHeader) {
      const meta = await env.R2_BUCKET.head(physicalKey);
      if (!meta) {
        return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
      }
      const metaEtag = formatQuotedEtag(meta.httpEtag || meta.etag || '');
      if (!skipEtagCheck && !isExactEtagMatch(expectedEtag, metaEtag)) {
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

    const obj = await env.R2_BUCKET.get(physicalKey, {
      range: useRange ? request.headers : undefined,
    });
    if (!obj) {
      return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
    }
    const currentEtag = formatQuotedEtag(obj.httpEtag || obj.etag || '');
    if (!skipEtagCheck && !isExactEtagMatch(expectedEtag, currentEtag)) {
      if (obj.body && typeof obj.body.cancel === 'function') {
        try { await obj.body.cancel(); } catch (_) {}
      }
      return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，为防错发旧链接已自动作废，请联系分享者重新生成。');
    }

    const contentType = inferContentType(downloadKey, obj.httpMetadata || {});
    const headers = new Headers({
      ...BASE_SECURITY_HEADERS,
      'Content-Type': contentType,
      'ETag': currentEtag,
      'Accept-Ranges': hasMaxLimit ? 'none' : 'bytes',
      'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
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
      if (offset === 0) {
        recordDownloadAsync();
      }
      const end = offset + length - 1;
      headers.set('Content-Range', `bytes ${offset}-${end}/${totalSize}`);
      headers.set('Content-Length', String(length));
      return new Response(obj.body, { status: 206, headers });
    }

    if (hasMaxLimit) {
      const ok = await tryConsumeLimitedDownload();
      if (!ok) {
        if (obj.body && typeof obj.body.cancel === 'function') {
          try { await obj.body.cancel(); } catch (_) {}
        }
        return renderErrorPage(410, '分享链接已达下载上限', '该临时链接已达到最大允许下载次数，无法继续访问。');
      }
    } else {
      recordDownloadAsync();
    }

    headers.set('Content-Length', String(totalSize));
    return new Response(obj.body, { status: 200, headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (rangeHeader && !(err instanceof RangeError) && /range\s*not\s*satisfiable|\b(range|unsatisfiable)\b/i.test(msg)) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { ...BASE_SECURITY_HEADERS, 'Content-Range': `bytes */${precheckedSize ?? '*'}` },
      });
    }
    logStructured('error', 'share.download_failed', { requestId, key: downloadKey, error: msg });
    return renderErrorPage(500, '下载失败', '读取文件时发生临时错误，请稍后重试。', isHead);
  }
}
