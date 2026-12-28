/**
 * public/js/preview/security.js
 * ZIP/DOCX 流式防炸弹解压与 DOCX Shadow DOM XSS 净化工具
 */

import { formatSize } from '../config.js?v=20261227_10';

export const MAX_ZIP_EXTRACT_BYTES = 100 * 1024 * 1024; // 单文件本地解压上限 100 MB，防 ZIP 炸弹导致 OOM
const MAX_DOCX_XML_FILES = 200;
const MAX_DOCX_SINGLE_XML_BYTES = 8 * 1024 * 1024;  // 单个 XML 解压上限 8 MB
const MAX_DOCX_TOTAL_XML_BYTES = 32 * 1024 * 1024;  // DOCX 全部 XML 解压总上限 32 MB

const DOCX_SAFE_URL_RE = /^(?:https?:|mailto:|blob:|#|data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,)/i;
const DOCX_DANGEROUS_SELECTOR = 'script, iframe, object, embed, meta, base, form, link, applet, frame, frameset, svg, math, foreignObject, animate, set';
const xmlDecoder = new TextDecoder('utf-8');
const DOCX_XML_ENTRY_RE = /^(?:word\/.*(?:\.xml|\.rels)|\[Content_Types\]\.xml|_rels\/\.rels)$/i;
const DOCX_CSS_URL_TOKEN_RE = /url\(\s*(?:'([^']*)'|"([^"]*)"|([^'")\s]+))\s*\)/gi;

/**
 * 基于 JSZip internalStream 逐块统计真实解压字节数，不信任可伪造的中央目录 uncompressedSize
 * @param {any} zipEntry
 * @param {number} maxBytes
 * @param {AbortSignal} [signal]
 * @returns {Promise<Uint8Array>}
 */
export function readZipEntryWithLimit(zipEntry, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    if (!zipEntry || typeof zipEntry.internalStream !== 'function') {
      reject(new Error('当前压缩库不支持流式解压校验'));
      return;
    }
    if (signal?.aborted) {
      const abortErr = new Error('操作已取消');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    const stream = zipEntry.internalStream('uint8array');
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      try { stream.pause?.(); } catch (_) {}
      reject(err);
    };

    const onAbort = () => {
      const abortErr = new Error('操作已取消');
      abortErr.name = 'AbortError';
      fail(abortErr);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    stream.on('data', chunk => {
      if (settled) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      total += bytes.byteLength;
      if (total > maxBytes) {
        fail(new Error(`解压后体积超过安全上限（${formatSize(maxBytes)}），已中止以防内存溢出`));
        return;
      }
      chunks.push(bytes);
    });
    stream.on('error', err => fail(err || new Error('解压数据流异常')));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      resolve(merged);
    });
    stream.resume();
  });
}

/**
 * 渲染前使用已加载的 JSZip 预清洗 word/*.xml 中异常非十六进制 w:sym/@char，
 * 并基于真实流式解压字节数防御 DOCX ZIP 炸弹（含 .rels 与 [Content_Types].xml）；异常时 Fail-Closed 抛错降级为下载。
 * @param {Blob} blob
 * @param {AbortSignal} [signal]
 * @returns {Promise<Blob>}
 */
export async function sanitizeDocxZipBlob(blob, signal) {
  if (!window.JSZip) {
    throw new Error('缺少本地 JSZip 组件，无法安全校验 Word 文档');
  }
  const zip = await window.JSZip.loadAsync(blob);
  let modified = false;
  let totalXmlBytes = 0;
  const xmlFiles = [];
  zip.forEach((relPath, entry) => {
    if (!entry.dir && DOCX_XML_ENTRY_RE.test(relPath)) {
      xmlFiles.push({ relPath, entry });
    }
  });
  if (xmlFiles.length > MAX_DOCX_XML_FILES) {
    throw new Error('Word 文档内部 XML 文件过多，已中止在线预览');
  }
  for (const { relPath, entry } of xmlFiles) {
    const remaining = MAX_DOCX_TOTAL_XML_BYTES - totalXmlBytes;
    if (remaining <= 0) {
      throw new Error('Word 文档解压后体积超出安全上限，建议下载查看');
    }
    const rawBytes = await readZipEntryWithLimit(entry, Math.min(MAX_DOCX_SINGLE_XML_BYTES, remaining), signal);
    totalXmlBytes += rawBytes.byteLength;
    if (!/\.xml$/i.test(relPath) || !relPath.toLowerCase().startsWith('word/')) continue;
    const xml = xmlDecoder.decode(rawBytes);
    if (!xml.includes(':sym') && !xml.includes('<sym')) continue;
    const cleaned = xml.replace(
      /(<(?:\w+:)?sym\b[^>]*?\b(?:\w+:)?char\s*=\s*["'])([^"']*)(["'])/gi,
      (match, pre, val, quote) => {
        const trimmed = val.trim();
        if (/^[0-9a-fA-F]{1,6}$/.test(trimmed)) return match;
        modified = true;
        const hexPrefix = trimmed.match(/^[0-9a-fA-F]{1,6}/);
        return `${pre}${hexPrefix ? hexPrefix[0] : '20'}${quote}`;
      }
    );
    if (cleaned !== xml) {
      zip.file(relPath, cleaned);
    }
  }
  if (!modified) return blob;
  return await zip.generateAsync({ type: 'blob' });
}

function isSafeDocxCssUrl(rawUrl) {
  const compact = String(rawUrl || '').replace(/[\u0000-\u0020]+/g, '');
  if (!compact) return false;
  return /^(?:blob:|data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,)/i.test(compact);
}

/**
 * 净化 docx-preview 渲染后的 ShadowRoot，剥离危险标签/事件/协议/外链 CSS 并收集全部 blob: URL 以便关闭回收
 * @param {ParentNode} root
 * @returns {string[]}
 */
export function sanitizeDocxContainer(root) {
  const blobUrls = new Set();
  if (!root || typeof root.querySelectorAll !== 'function') return [];

  root.querySelectorAll(DOCX_DANGEROUS_SELECTOR).forEach(el => el.remove());

  root.querySelectorAll('style').forEach(styleEl => {
    const cssText = styleEl.textContent || '';
    const blobMatches = cssText.match(/blob:[^\s'")]+/g);
    if (blobMatches) {
      blobMatches.forEach(u => blobUrls.add(u));
    }
    const cleanedCss = cssText
      .replace(/@import[^;]*;?/gi, '')
      .replace(DOCX_CSS_URL_TOKEN_RE, (match, sq, dq, uq) => {
        const val = sq ?? dq ?? uq ?? '';
        return isSafeDocxCssUrl(val) ? match : 'none';
      });
    if (cleanedCss !== cssText) {
      styleEl.textContent = cleanedCss;
    }
  });

  root.querySelectorAll('*').forEach(el => {
    const attrs = Array.from(el.attributes || []);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      const val = attr.value || '';
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'xlink:href' || name === 'src') {
        const compact = val.replace(/[\u0000-\u0020]+/g, '');
        if (compact.startsWith('blob:')) {
          blobUrls.add(compact);
        }
        if (compact && !DOCX_SAFE_URL_RE.test(compact)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (el.tagName && el.tagName.toLowerCase() === 'a' && (name === 'href') && /^https?:/i.test(compact)) {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
      }
    }
  });

  return Array.from(blobUrls);
}
