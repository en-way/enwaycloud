/**
 * functions/s/[token].js
 * 公开只读分享下载落地页与直链下载端点（位于 /api/* 外，自行附加严格安全头）
 *
 * GET  /s/<token>            → Apple 毛玻璃落地页（文件名/大小/过期时间/下载按钮/安全预览入口）
 * GET  /s/<token>?dl=1       → 直链下载（支持 Range 206 断点续传）
 * GET  /s/<token>?dl=1&inline=1 → 安全 MIME 在线预览（高危可执行类型始终强制 attachment + 沙箱 CSP）
 * HEAD /s/<token>[?dl=1]     → 仅返回响应头（供下载器探测）
 */

import {
  verifyShareToken,
  isExactEtagMatch,
  logStructured,
  toBase64Url,
} from '../api/_utils.js';
import {
  DANGEROUS_MIME_TYPES,
  inferContentType,
  isSafeInlinePreviewMime,
} from '../api/_file/mime.js';

const BASE_SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'private, no-store',
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSize(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

function makeNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

function buildContentDisposition(fileName, inline) {
  const safeAsciiName = String(fileName || 'file').replace(/[^\x20-\x7E]|["\\]/g, '_') || 'file';
  const encodedFileName = encodeURIComponent(fileName || 'file').replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="${safeAsciiName}"; filename*=UTF-8''${encodedFileName}`;
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return { ok: true, none: true };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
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

const IMF_FIXDATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function isIfRangeSatisfied(ifRangeHeader, currentEtag, uploadedDate) {
  if (ifRangeHeader === null || ifRangeHeader === undefined) return true;
  const val = String(ifRangeHeader).trim();
  if (!val) return false;
  if (val.startsWith('W/') || val.startsWith('"')) {
    // RFC 9110 §13.1.5: If-Range 仅允许双方均为强 ETag 且字面完全匹配
    if (val.startsWith('W/') || !currentEtag) return false;
    const rawCurrent = String(currentEtag).trim();
    if (rawCurrent.startsWith('W/')) return false;
    const quotedCurrent = (rawCurrent.startsWith('"') && rawCurrent.endsWith('"'))
      ? rawCurrent
      : `"${rawCurrent}"`;
    return val === quotedCurrent;
  }
  if (!IMF_FIXDATE_RE.test(val) || !uploadedDate) return false;
  const condMs = Date.parse(val);
  if (Number.isNaN(condMs)) return false;
  return Math.floor(uploadedDate.getTime() / 1000) === Math.floor(condMs / 1000);
}

function renderHtmlPage({ title, bodyHtml, scriptText = '', status = 200 }) {
  const nonce = scriptText ? makeNonce() : '';
  const csp = nonce
    ? `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
    : `default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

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
      --card: rgba(255, 255, 255, 0.86);
      --border: rgba(15, 23, 42, 0.08);
      --text: #111827;
      --sub: #64748b;
      --accent: #007aff;
      --accent-hover: #0066d6;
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
    @media (prefers-reduced-motion: reduce) {
      .btn { transition: none !important; }
    }
    .card {
      width: 100%;
      max-width: 440px;
      padding: 32px 28px 26px;
      border-radius: 22px;
      background: var(--card);
      border: 1px solid var(--border);
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08), 0 1px 0 rgba(255, 255, 255, 0.8) inset;
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      text-align: center;
    }
    .badge {
      width: 60px;
      height: 60px;
      margin: 0 auto 18px;
      border-radius: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(0, 122, 255, 0.1);
      color: var(--accent);
      font-weight: 700;
      font-size: 13px;
      letter-spacing: 0.04em;
    }
    .badge.is-error {
      background: var(--danger-bg);
      color: var(--danger);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 19px;
      line-height: 1.38;
      font-weight: 650;
      word-break: break-word;
    }
    .meta {
      margin: 0 0 22px;
      font-size: 13.5px;
      line-height: 1.6;
      color: var(--sub);
    }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      height: 44px;
      padding: 0 18px;
      border-radius: 12px;
      border: 1px solid transparent;
      font-size: 14.5px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      transition: transform 0.12s ease, background-color 0.16s ease, border-color 0.16s ease;
    }
    .btn:active { transform: scale(0.985); }
    .btn-primary {
      background: var(--accent);
      color: #fff;
      box-shadow: 0 8px 20px rgba(0, 122, 255, 0.22);
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary {
      background: rgba(255, 255, 255, 0.78);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-secondary:hover { background: #fff; }
    .row-actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .row-actions.single {
      grid-template-columns: 1fr;
    }
    .foot {
      margin-top: 20px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--sub);
      line-height: 1.5;
    }
    .toast {
      margin-top: 10px;
      font-size: 12.5px;
      color: var(--accent);
      min-height: 18px;
    }
  </style>
</head>
<body>
  <main class="card">
    ${bodyHtml}
  </main>
  ${scriptText ? `<script nonce="${nonce}">${scriptText}</script>` : ''}
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
    },
  });
}

function renderErrorPage(status, title, message) {
  return renderHtmlPage({
    status,
    title,
    bodyHtml: `
      <div class="badge is-error" aria-hidden="true">!</div>
      <h1>${escapeHtml(title)}</h1>
      <p class="meta">${escapeHtml(message)}</p>
      <div class="foot">来自 R2 云盘 · 临时只读分享链接</div>
    `,
  });
}

function getRequestId(request) {
  return (request.headers.get('CF-Ray') || request.headers.get('X-Request-Id') || '').trim().slice(0, 64);
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();
  const requestId = getRequestId(request);

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...BASE_SECURITY_HEADERS, Allow: 'GET, HEAD' },
    });
  }

  if (!env.R2_BUCKET) {
    return renderErrorPage(500, '服务暂不可用', '存储绑定未配置，请联系空间管理员。');
  }

  const rawToken = typeof params?.token === 'string' ? params.token.trim() : '';
  const verified = await verifyShareToken(rawToken, env);
  if (!verified.ok) {
    if (verified.reason === 'config') {
      return renderErrorPage(503, '分享功能未启用', '服务端尚未配置签名密钥，请联系空间管理员。');
    }
    if (verified.reason === 'expired') {
      return renderErrorPage(410, '分享链接已过期', '该临时链接已超过有效期，请联系分享者重新生成。');
    }
    return renderErrorPage(403, '分享链接无效', '链接可能已损坏、被篡改，或因访问密码变更而全局失效。');
  }

  const { key, etag: expectedEtag, exp } = verified.payload;
  const url = new URL(request.url);
  const wantDownload = url.searchParams.get('dl') === '1';
  const wantInline = url.searchParams.get('inline') === '1';
  const fileName = key.split('/').pop() || 'file';
  const dotIdx = fileName.lastIndexOf('.');
  const extLabel = dotIdx > 0 ? fileName.slice(dotIdx + 1).toUpperCase().slice(0, 6) : 'FILE';

  // HEAD /s/<token>（无 ?dl=1）与 GET 保持一致，返回 HTML 响应头（无正文）
  if (method === 'HEAD' && !wantDownload) {
    try {
      const obj = await env.R2_BUCKET.head(key);
      if (!obj) {
        return new Response(null, { status: 404, headers: { ...BASE_SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
      }
      const currentEtag = obj.httpEtag || obj.etag || '';
      if (!isExactEtagMatch(expectedEtag, currentEtag)) {
        return new Response(null, { status: 410, headers: { ...BASE_SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
      }
      return new Response(null, {
        status: 200,
        headers: {
          ...BASE_SECURITY_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        },
      });
    } catch (err) {
      logStructured('error', 'share.page_head_failed', {
        requestId,
        key,
        error: err instanceof Error ? err.message : String(err),
      });
      return new Response(null, { status: 500, headers: BASE_SECURITY_HEADERS });
    }
  }

  // 直链下载或 HEAD /s/<token>?dl=1 探测
  if (wantDownload) {
    const rangeHeader = request.headers.get('Range');
    const ifRangeHeader = request.headers.get('If-Range');
    try {
      if (method === 'HEAD') {
        const obj = await env.R2_BUCKET.head(key);
        if (!obj) {
          return new Response(null, { status: 404, headers: BASE_SECURITY_HEADERS });
        }
        const currentEtag = obj.httpEtag || obj.etag || '';
        if (!isExactEtagMatch(expectedEtag, currentEtag)) {
          return new Response(null, { status: 410, headers: BASE_SECURITY_HEADERS });
        }
        const totalSize = obj.size ?? 0;
        const contentType = inferContentType(key, obj.httpMetadata || {});
        const baseMime = contentType.split(';')[0].trim().toLowerCase();
        const allowInline = wantInline && !DANGEROUS_MIME_TYPES.has(baseMime) && isSafeInlinePreviewMime(contentType);
        const headers = new Headers({
          ...BASE_SECURITY_HEADERS,
          'Content-Type': contentType,
          'ETag': currentEtag,
          'Accept-Ranges': 'bytes',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Disposition': buildContentDisposition(fileName, allowInline),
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
      let precheckedSize = null;
      if (rangeHeader) {
        const meta = await env.R2_BUCKET.head(key);
        if (!meta) {
          return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
        }
        const metaEtag = meta.httpEtag || meta.etag || '';
        if (!isExactEtagMatch(expectedEtag, metaEtag)) {
          return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，为防错发旧链接已自动作废，请联系分享者重新生成。');
        }
        precheckedSize = meta.size ?? 0;
        if (rangeHeader) {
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
          }
        }
      }

      const obj = await env.R2_BUCKET.get(key, {
        range: useRange ? request.headers : undefined,
      });
      if (!obj) {
        return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
      }
      const currentEtag = obj.httpEtag || obj.etag || '';
      if (!isExactEtagMatch(expectedEtag, currentEtag)) {
        if (obj.body && typeof obj.body.cancel === 'function') {
          try { await obj.body.cancel(); } catch (_) {}
        }
        return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，为防错发旧链接已自动作废，请联系分享者重新生成。');
      }

      const contentType = inferContentType(key, obj.httpMetadata || {});
      const baseMime = contentType.split(';')[0].trim().toLowerCase();
      const allowInline = wantInline && !DANGEROUS_MIME_TYPES.has(baseMime) && isSafeInlinePreviewMime(contentType);

      const headers = new Headers({
        ...BASE_SECURITY_HEADERS,
        'Content-Type': contentType,
        'ETag': currentEtag,
        'Accept-Ranges': 'bytes',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': buildContentDisposition(fileName, allowInline),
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
        return new Response(obj.body, { status: 206, headers });
      }

      headers.set('Content-Length', String(totalSize));
      return new Response(obj.body, { status: 200, headers });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (rangeHeader && !(err instanceof RangeError) && /\b(range|unsatisfiable)\b/i.test(msg)) {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: { ...BASE_SECURITY_HEADERS, 'Content-Range': 'bytes */*' },
        });
      }
      logStructured('error', 'share.download_failed', { requestId, key, error: msg });
      return renderErrorPage(500, '下载失败', '读取文件时发生临时错误，请稍后重试。');
    }
  }

  // HTML 分享落地页（仅 1 次 R2 head 读取）
  try {
    const obj = await env.R2_BUCKET.head(key);
    if (!obj) {
      return renderErrorPage(404, '文件不存在', '分享的文件可能已被移动或删除。');
    }
    const currentEtag = obj.httpEtag || obj.etag || '';
    if (!isExactEtagMatch(expectedEtag, currentEtag)) {
      return renderErrorPage(410, '分享链接已失效', '该文件已被覆盖更新，为防错发旧链接已自动作废，请联系分享者重新生成。');
    }

    const contentType = inferContentType(key, obj.httpMetadata || {});
    const canInlinePreview = isSafeInlinePreviewMime(contentType);
    const expiresIso = new Date(exp * 1000).toISOString();
    const expiresFallback = expiresIso.replace('T', ' ').slice(0, 16) + ' UTC';
    const dlHref = `/s/${encodeURIComponent(rawToken)}?dl=1`;
    const previewHref = `${dlHref}&inline=1`;

    const scriptText = `
      (function () {
        var el = document.getElementById('share-exp');
        if (el) {
          var iso = el.getAttribute('data-iso');
          var d = iso ? new Date(iso) : null;
          if (d && !isNaN(d.getTime())) {
            el.textContent = d.toLocaleString('zh-CN', {
              year: 'numeric', month: '2-digit', day: '2-digit',
              hour: '2-digit', minute: '2-digit'
            });
          }
        }
        var copyBtn = document.getElementById('btn-copy-dl');
        var toast = document.getElementById('copy-toast');
        var toastTimer = null;
        if (copyBtn) {
          copyBtn.addEventListener('click', function () {
            var fullUrl = new URL(copyBtn.getAttribute('data-href'), location.origin).toString();
            function done(ok) {
              if (!toast) return;
              if (toastTimer) clearTimeout(toastTimer);
              toast.textContent = ok ? '已复制下载直链' : '复制失败，请长按下载按钮复制链接';
              toastTimer = setTimeout(function () { toast.textContent = ''; toastTimer = null; }, 2400);
            }
            function fallbackCopy() {
              var ta = null;
              try {
                ta = document.createElement('textarea');
                ta.value = fullUrl;
                ta.setAttribute('readonly', '');
                ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, fullUrl.length);
                return Boolean(document.execCommand('copy'));
              } catch (_) {
                return false;
              } finally {
                if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
              }
            }
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(fullUrl).then(
                function () { done(true); },
                function () { done(fallbackCopy()); }
              );
            } else {
              done(fallbackCopy());
            }
          });
        }
      })();
    `;

    return renderHtmlPage({
      title: fileName,
      scriptText,
      bodyHtml: `
        <div class="badge" aria-hidden="true">${escapeHtml(extLabel)}</div>
        <h1>${escapeHtml(fileName)}</h1>
        <p class="meta">
          文件大小：${escapeHtml(formatSize(obj.size))}<br />
          有效期至：<span id="share-exp" data-iso="${escapeHtml(expiresIso)}">${escapeHtml(expiresFallback)}</span>
        </p>
        <div class="actions">
          <a class="btn btn-primary" href="${escapeHtml(dlHref)}">立即下载</a>
          <div class="row-actions ${canInlinePreview ? '' : 'single'}">
            ${canInlinePreview ? `<a class="btn btn-secondary" href="${escapeHtml(previewHref)}" target="_blank" rel="noopener noreferrer">在线预览</a>` : ''}
            <button type="button" id="btn-copy-dl" class="btn btn-secondary" data-href="${escapeHtml(dlHref)}">复制直链</button>
          </div>
        </div>
        <div id="copy-toast" class="toast" aria-live="polite"></div>
        <div class="foot">来自 R2 云盘 · 只读临时分享（文件更新或链接过期后自动失效）</div>
      `,
    });
  } catch (err) {
    logStructured('error', 'share.page_failed', {
      requestId,
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return renderErrorPage(500, '加载失败', '读取文件信息时发生临时错误，请稍后重试。');
  }
}
