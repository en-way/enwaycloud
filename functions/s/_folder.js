/**
 * functions/s/_folder.js
 * 零 JS 服务端渲染（SSR）文件夹只读分享浏览器：
 *   - 严格路径边界防护（resolveSafeFolderSubpath）
 *   - 纯 HTML + 内联 CSS 苹果风毛玻璃响应式目录页（零脚本、兼容严格 CSP）
 *   - 支持多级子目录面包屑、返回上级、200 项分页与单文件强制下载链接
 */

import { validateAndNormalizeKey, isValidKeyByteLength } from '../api/_utils.js';

export const FOLDER_PAGE_SIZE = 200;
export const FOLDER_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatSizeShort(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateShort(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/**
 * 严格校验文件夹分享相对路径（?p= 子目录 或 ?dl= 文件），杜绝任意目录穿越
 */
export function resolveSafeFolderSubpath(rootPrefix, rawParam, { requireDir = false, allowEmpty = false } = {}) {
  const root = String(rootPrefix || '');
  if (!root || !root.endsWith('/')) {
    return { ok: false, error: '无效的分享根目录' };
  }
  const raw = rawParam === null || rawParam === undefined ? '' : String(rawParam).trim();
  if (!raw) {
    return allowEmpty
      ? { ok: true, relPath: '', fullKey: root }
      : { ok: false, error: '缺少目标路径参数' };
  }
  if (raw.includes('://') || raw.startsWith('/') || raw.startsWith('\\')) {
    return { ok: false, error: '路径参数非法' };
  }
  const check = validateAndNormalizeKey(raw, {
    allowDir: requireDir,
    requireDir,
    allowEmpty: false,
  });
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  const relPath = check.key;
  const fullKey = root + relPath;
  if (!fullKey.startsWith(root) || !isValidKeyByteLength(fullKey, 1024)) {
    return { ok: false, error: '目标路径超出分享范围或长度限制' };
  }
  return { ok: true, relPath, fullKey };
}

function folderBrowserStyles() {
  return `
    :root {
      color-scheme: light;
      --bg: #f4f6fa;
      --card: rgba(255, 255, 255, 0.90);
      --row-hover: rgba(15, 23, 42, 0.035);
      --border: rgba(15, 23, 42, 0.08);
      --text: #111827;
      --sub: #475569;
      --accent: #0066cc;
      --accent-bg: rgba(0, 102, 204, 0.10);
      --folder: #f59e0b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      padding: 28px 16px 40px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--text);
      background: radial-gradient(circle at 18% 12%, #e0ecff 0%, transparent 45%),
                  radial-gradient(circle at 82% 85%, #f3e8ff 0%, transparent 42%),
                  var(--bg);
    }
    .shell {
      width: 100%;
      max-width: 820px;
      margin: 0 auto;
      border-radius: 22px;
      background: var(--card);
      border: 1px solid var(--border);
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.08), 0 1px 0 rgba(255, 255, 255, 0.85) inset;
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      overflow: hidden;
    }
    .head {
      padding: 22px 24px 18px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .title-row {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .dir-badge {
      width: 42px;
      height: 42px;
      border-radius: 13px;
      background: rgba(245, 158, 11, 0.14);
      color: var(--folder);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    h1 {
      margin: 0;
      font-size: 19px;
      line-height: 1.35;
      font-weight: 680;
      word-break: break-word;
      flex: 1;
      min-width: 0;
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12px;
      color: var(--sub);
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.05);
      color: var(--sub);
    }
    .pill.lock {
      background: var(--accent-bg);
      color: var(--accent);
      font-weight: 600;
    }
    .crumb {
      padding: 11px 24px;
      border-bottom: 1px solid var(--border);
      background: rgba(248, 250, 252, 0.72);
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 13px;
      color: var(--sub);
    }
    .crumb a {
      color: var(--accent);
      text-decoration: none;
      font-weight: 500;
    }
    .crumb a:hover { text-decoration: underline; }
    .crumb .sep { color: #94a3b8; }
    .crumb .cur { color: var(--text); font-weight: 600; word-break: break-word; }
    .list {
      list-style: none;
      margin: 0;
      padding: 6px 0;
    }
    .row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 11px 24px;
      border-bottom: 1px solid rgba(15, 23, 42, 0.045);
      transition: background 120ms ease;
    }
    .row:last-child { border-bottom: none; }
    .row:hover { background: var(--row-hover); }
    .icon {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      background: rgba(0, 102, 204, 0.09);
      color: var(--accent);
    }
    .icon.is-dir {
      background: rgba(245, 158, 11, 0.13);
      color: var(--folder);
    }
    .info {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .name-link {
      color: var(--text);
      text-decoration: none;
      font-size: 14.5px;
      font-weight: 550;
      line-height: 1.4;
      word-break: break-word;
    }
    .name-link:hover { color: var(--accent); }
    .sub-meta {
      font-size: 12px;
      color: var(--sub);
    }
    .dl-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 34px;
      padding: 0 14px;
      border-radius: 10px;
      background: var(--accent-bg);
      color: var(--accent);
      text-decoration: none;
      font-size: 13px;
      font-weight: 600;
      flex-shrink: 0;
      white-space: nowrap;
    }
    .dl-btn:hover { background: var(--accent); color: #fff; }
    .empty {
      padding: 46px 24px;
      text-align: center;
      color: var(--sub);
      font-size: 14px;
    }
    .pager {
      padding: 14px 24px;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
      color: var(--sub);
    }
    .pager a {
      color: var(--accent);
      text-decoration: none;
      font-weight: 600;
      padding: 6px 12px;
      border-radius: 8px;
      background: var(--accent-bg);
    }
    .foot {
      padding: 14px 24px;
      border-top: 1px solid var(--border);
      background: rgba(248, 250, 252, 0.5);
      font-size: 12px;
      color: var(--sub);
      text-align: center;
    }
    @media (max-width: 600px) {
      body { padding: 14px 10px 28px; }
      .head { padding: 18px 16px 14px; }
      .crumb { padding: 10px 16px; }
      .row { padding: 10px 16px; gap: 10px; }
      .dl-btn { padding: 0 11px; font-size: 12.5px; }
      .pager, .foot { padding: 12px 16px; }
    }`;
}

const FOLDER_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const FILE_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
const BACK_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>';

/**
 * 渲染零 JS SSR 文件夹分享浏览页
 */
export function renderFolderBrowserPage({
  token,
  rootPrefix,
  relPrefix = '',
  folders = [],
  files = [],
  page = 1,
  hasMore = false,
  expiresAtSec = 0,
  remainingDownloads = null,
  hasPasscode = false,
  baseHeaders = {},
}) {
  const safeToken = encodeURIComponent(token);
  const basePath = `/s/${safeToken}`;
  const rootName = rootPrefix.slice(0, -1).split('/').pop() || '共享文件夹';

  // 构建面包屑
  const crumbs = [];
  if (!relPrefix) {
    crumbs.push(`<span class="cur">${escapeHtml(rootName)}</span>`);
  } else {
    crumbs.push(`<a href="${basePath}">${escapeHtml(rootName)}</a>`);
    const segs = relPrefix.slice(0, -1).split('/').filter(Boolean);
    let acc = '';
    segs.forEach((seg, idx) => {
      acc += `${seg}/`;
      crumbs.push('<span class="sep" aria-hidden="true">/</span>');
      if (idx === segs.length - 1) {
        crumbs.push(`<span class="cur">${escapeHtml(seg)}</span>`);
      } else {
        crumbs.push(`<a href="${basePath}?p=${encodeURIComponent(acc)}">${escapeHtml(seg)}</a>`);
      }
    });
  }

  // 构建返回上级链接
  let parentRowHtml = '';
  if (relPrefix) {
    const segs = relPrefix.slice(0, -1).split('/').filter(Boolean);
    segs.pop();
    const parentRel = segs.length > 0 ? `${segs.join('/')}/` : '';
    const parentHref = parentRel ? `${basePath}?p=${encodeURIComponent(parentRel)}` : basePath;
    parentRowHtml = `
      <li class="row">
        <div class="icon is-dir" aria-hidden="true">${BACK_ICON_SVG}</div>
        <div class="info">
          <a class="name-link" href="${parentHref}">返回上一级</a>
          <span class="sub-meta">上级目录</span>
        </div>
        <a class="dl-btn" href="${parentHref}">返回</a>
      </li>`;
  }

  const folderRowsHtml = folders.map(dirKey => {
    const rel = dirKey.startsWith(rootPrefix) ? dirKey.slice(rootPrefix.length) : dirKey;
    const label = dirKey.slice(0, -1).split('/').pop() || dirKey;
    const href = `${basePath}?p=${encodeURIComponent(rel)}`;
    return `
      <li class="row">
        <div class="icon is-dir" aria-hidden="true">${FOLDER_ICON_SVG}</div>
        <div class="info">
          <a class="name-link" href="${href}">${escapeHtml(label)}</a>
          <span class="sub-meta">文件夹</span>
        </div>
        <a class="dl-btn" href="${href}">打开</a>
      </li>`;
  }).join('');

  const fileRowsHtml = files.map(file => {
    const rel = file.key.startsWith(rootPrefix) ? file.key.slice(rootPrefix.length) : file.key;
    const label = file.key.split('/').pop() || file.key;
    const dlHref = `${basePath}?dl=${encodeURIComponent(rel)}`;
    const metaText = `${formatSizeShort(file.size)}${file.uploaded ? ` · ${formatDateShort(file.uploaded)}` : ''}`;
    return `
      <li class="row">
        <div class="icon" aria-hidden="true">${FILE_ICON_SVG}</div>
        <div class="info">
          <a class="name-link" href="${dlHref}">${escapeHtml(label)}</a>
          <span class="sub-meta">${escapeHtml(metaText)}</span>
        </div>
        <a class="dl-btn" href="${dlHref}">下载</a>
      </li>`;
  }).join('');

  const isEmpty = folders.length === 0 && files.length === 0;
  const listContent = isEmpty && !parentRowHtml
    ? '<div class="empty">当前共享文件夹为空</div>'
    : `<ul class="list">${parentRowHtml}${folderRowsHtml}${fileRowsHtml}${isEmpty ? '<li class="empty">当前子目录为空</li>' : ''}</ul>`;

  let pagerHtml = '';
  if (page > 1 || hasMore) {
    const pParam = relPrefix ? `p=${encodeURIComponent(relPrefix)}&` : '';
    const prevLink = page > 1
      ? `<a href="${basePath}?${pParam}page=${page - 1}">← 上一页</a>`
      : '<span></span>';
    const nextLink = hasMore
      ? `<a href="${basePath}?${pParam}page=${page + 1}">下一页 →</a>`
      : '<span></span>';
    pagerHtml = `<nav class="pager" aria-label="分页导航">${prevLink}<span>第 ${page} 页</span>${nextLink}</nav>`;
  }

  const expiryText = expiresAtSec > 0 ? `有效期至 ${formatDateShort(new Date(expiresAtSec * 1000).toISOString())}` : '';
  const limitPill = remainingDownloads !== null ? `<span class="pill">剩余 ${remainingDownloads} 次下载</span>` : '';
  const lockPill = hasPasscode ? '<span class="pill lock">🔒 已验证提取码</span>' : '';

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(rootName)} · 共享文件夹 · R2 云盘</title>
  <style>${folderBrowserStyles()}</style>
</head>
<body>
  <main class="shell">
    <header class="head">
      <div class="title-row">
        <div class="dir-badge" aria-hidden="true">${FOLDER_ICON_SVG}</div>
        <h1>${escapeHtml(rootName)}</h1>
      </div>
      <div class="pills">
        <span class="pill">只读文件夹分享</span>
        ${expiryText ? `<span class="pill">${escapeHtml(expiryText)}</span>` : ''}
        ${limitPill}
        ${lockPill}
      </div>
    </header>
    <nav class="crumb" aria-label="目录位置">${crumbs.join('')}</nav>
    ${listContent}
    ${pagerHtml}
    <footer class="foot">来自 R2 云盘 · 零脚本安全只读文件夹分享页</footer>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': FOLDER_PAGE_CSP,
    },
  });
}
