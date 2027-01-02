/**
 * public/js/preview/security.js
 * ZIP/DOCX 流式防炸弹解压与 DOCX Shadow DOM XSS 净化工具
 */

import { formatSize } from '../config.js?v=20270102_01';

export const MAX_ZIP_EXTRACT_BYTES = 100 * 1024 * 1024; // 单文件本地解压上限 100 MB，防 ZIP 炸弹导致 OOM
const MAX_DOCX_XML_FILES = 200;
const MAX_DOCX_TOTAL_ENTRIES = 600;
const MAX_DOCX_SINGLE_XML_BYTES = 8 * 1024 * 1024;  // 单个 XML 解压上限 8 MB
const MAX_DOCX_TOTAL_XML_BYTES = 32 * 1024 * 1024;  // DOCX 全部 XML 解压总上限 32 MB
const MAX_DOCX_SINGLE_MEDIA_BYTES = 32 * 1024 * 1024; // 单个内嵌媒体/字体解压上限 32 MB
const MAX_DOCX_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // DOCX 全包解压总上限 64 MB
const MAX_XLSX_ENTRIES = 500;
const MAX_XLSX_SINGLE_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

const DOCX_SAFE_URL_RE = /^(?:https?:|mailto:|blob:|#|data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,)/i;
const DOCX_DANGEROUS_SELECTOR = 'script, iframe, object, embed, meta, base, form, link, applet, frame, frameset, svg, math, foreignObject, animate, set';
const DOCX_BLOCKED_ATTRS = new Set(['srcdoc', 'formaction', 'srcset', 'poster', 'background', 'ping', 'action', 'data']);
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
 * 使用真实 XML DOMParser 净化 Word XML 中任意命名空间前缀的 *:sym/@*:char，
 * 封堵连字符命名空间（如 <w-1:sym>）与前序属性内 `>` 导致的正则绕过；XML 解析失败时 Fail-Closed 抛错。
 * @param {string} xml
 * @returns {{ xml: string, modified: boolean }}
 */
export function sanitizeDocxSymXml(xml) {
  const source = String(xml || '');
  if (!/sym/i.test(source)) {
    return { xml: source, modified: false };
  }
  const ParserCtor = typeof DOMParser === 'function' ? DOMParser : globalThis.DOMParser;
  const SerializerCtor = typeof XMLSerializer === 'function' ? XMLSerializer : globalThis.XMLSerializer;
  if (typeof ParserCtor !== 'function' || typeof SerializerCtor !== 'function') {
    throw new Error('当前浏览器不支持安全 XML 解析，已中止 Word 文档预览');
  }
  const doc = new ParserCtor().parseFromString(source, 'application/xml');
  if (!doc || (typeof doc.getElementsByTagName === 'function' && doc.getElementsByTagName('parsererror').length > 0)) {
    throw new Error('Word 文档内部 XML 结构无效或受损，已中止在线预览');
  }
  let modified = false;
  const nodes = typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('*') : [];
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const localName = String(el.localName || el.nodeName || '').split(':').pop().toLowerCase();
    if (localName !== 'sym') continue;
    const attrs = Array.from(el.attributes || []);
    for (const attr of attrs) {
      const attrLocal = String(attr.localName || attr.name || '').split(':').pop().toLowerCase();
      if (attrLocal !== 'char') continue;
      const trimmed = String(attr.value || '').trim();
      if (/^[0-9a-fA-F]{1,6}$/.test(trimmed)) continue;
      const hexPrefix = trimmed.match(/^[0-9a-fA-F]{1,6}/);
      const safeVal = hexPrefix ? hexPrefix[0] : '20';
      if (attr.namespaceURI && typeof el.setAttributeNS === 'function') {
        el.setAttributeNS(attr.namespaceURI, attr.name, safeVal);
      } else {
        el.setAttribute(attr.name, safeVal);
      }
      modified = true;
    }
  }
  if (!modified) {
    return { xml: source, modified: false };
  }
  return { xml: new SerializerCtor().serializeToString(doc), modified: true };
}

/**
 * 渲染前使用已加载的 JSZip 全量扫描 DOCX 全部条目真实解压体积（防媒体/字体/XML ZIP 炸弹），
 * 并用真实 XML DOMParser 预清洗 word/*.xml 中异常非十六进制 sym/@char；异常时 Fail-Closed 抛错降级为下载。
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
  let totalDecompressedBytes = 0;
  let xmlCount = 0;
  const allEntries = [];
  zip.forEach((relPath, entry) => {
    if (!entry.dir) {
      const isXml = DOCX_XML_ENTRY_RE.test(relPath);
      if (isXml) xmlCount++;
      allEntries.push({ relPath, entry, isXml });
    }
  });
  if (allEntries.length > MAX_DOCX_TOTAL_ENTRIES) {
    throw new Error('Word 文档内部条目过多，已中止在线预览');
  }
  if (xmlCount > MAX_DOCX_XML_FILES) {
    throw new Error('Word 文档内部 XML 文件过多，已中止在线预览');
  }
  for (const { relPath, entry, isXml } of allEntries) {
    const remainingTotal = MAX_DOCX_TOTAL_DECOMPRESSED_BYTES - totalDecompressedBytes;
    if (remainingTotal <= 0) {
      throw new Error('Word 文档解压后总体积超出安全上限，建议下载查看');
    }
    if (isXml) {
      const remainingXml = MAX_DOCX_TOTAL_XML_BYTES - totalXmlBytes;
      if (remainingXml <= 0) {
        throw new Error('Word 文档 XML 解压体积超出安全上限，建议下载查看');
      }
      const rawBytes = await readZipEntryWithLimit(
        entry,
        Math.min(MAX_DOCX_SINGLE_XML_BYTES, remainingXml, remainingTotal),
        signal
      );
      totalXmlBytes += rawBytes.byteLength;
      totalDecompressedBytes += rawBytes.byteLength;
      if (!/\.xml$/i.test(relPath) || !relPath.toLowerCase().startsWith('word/')) continue;
      const xml = xmlDecoder.decode(rawBytes);
      const sanitized = sanitizeDocxSymXml(xml);
      if (sanitized.modified) {
        modified = true;
        zip.file(relPath, sanitized.xml);
      }
    } else {
      const rawBytes = await readZipEntryWithLimit(
        entry,
        Math.min(MAX_DOCX_SINGLE_MEDIA_BYTES, remainingTotal),
        signal
      );
      totalDecompressedBytes += rawBytes.byteLength;
    }
  }
  if (!modified) return blob;
  return await zip.generateAsync({ type: 'blob' });
}

/**
 * 预扫描 ZIP 格式 Excel（.xlsx / .xlsm）条目数与真实解压总字节数，拦截高压缩比 ZIP 炸弹
 * @param {ArrayBuffer | Uint8Array} buffer
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export async function validateXlsxZipBuffer(buffer, signal) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  // 非 ZIP 容器（如旧版二进制 .xls 或纯文本 CSV）跳过 ZIP 扫描
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return;
  }
  if (!window.JSZip) {
    throw new Error('缺少本地 JSZip 组件，无法安全校验 Excel 工作簿');
  }
  const zip = await window.JSZip.loadAsync(bytes);
  const entries = [];
  zip.forEach((relPath, entry) => {
    if (!entry.dir) entries.push({ relPath, entry });
  });
  if (entries.length > MAX_XLSX_ENTRIES) {
    throw new Error('Excel 工作簿内部条目过多，已中止在线预览');
  }
  let totalBytes = 0;
  for (const { entry } of entries) {
    const remaining = MAX_XLSX_TOTAL_DECOMPRESSED_BYTES - totalBytes;
    if (remaining <= 0) {
      throw new Error('Excel 工作簿解压后体积超出安全上限，建议下载查看');
    }
    const raw = await readZipEntryWithLimit(
      entry,
      Math.min(MAX_XLSX_SINGLE_ENTRY_BYTES, remaining),
      signal
    );
    totalBytes += raw.byteLength;
  }
}

function isSafeDocxCssUrl(rawUrl) {
  const compact = String(rawUrl || '').replace(/[\u0000-\u0020]+/g, '');
  if (!compact) return false;
  return /^(?:blob:|data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,)/i.test(compact);
}

function decodeCssEscapes(rawCss) {
  return String(rawCss || '')
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
    .replace(/\\\r?\n/g, '')
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_, hex) => {
      const code = parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '';
      }
      return String.fromCodePoint(code);
    })
    .replace(/\\([^\r\n\f0-9a-fA-F])/g, '$1');
}

export function sanitizeDocxCssText(rawCss, blobUrls) {
  const normalized = decodeCssEscapes(rawCss);
  if (blobUrls) {
    const blobMatches = normalized.match(/blob:[^\s'")]+/g);
    if (blobMatches) {
      blobMatches.forEach(u => blobUrls.add(u));
    }
  }
  return normalized
    .replace(/@import\b[^;{}]*(?:;|$)/gi, '')
    .replace(/(?:-webkit-)?image-set\s*\([^)]*\)/gi, 'none')
    .replace(/\bexpression\s*\([^)]*\)/gi, 'none')
    .replace(DOCX_CSS_URL_TOKEN_RE, (match, sq, dq, uq) => {
      const val = sq ?? dq ?? uq ?? '';
      return isSafeDocxCssUrl(val) ? match : 'none';
    });
}

/**
 * 净化 docx-preview 渲染后的 ShadowRoot，剥离危险标签/事件/协议/外链 CSS（含内联 style 与 CSS 转义）并收集全部 blob: URL 以便关闭回收
 * @param {ParentNode} root
 * @returns {string[]}
 */
export function sanitizeDocxContainer(root) {
  const blobUrls = new Set();
  if (!root || typeof root.querySelectorAll !== 'function') return [];

  root.querySelectorAll(DOCX_DANGEROUS_SELECTOR).forEach(el => el.remove());

  root.querySelectorAll('style').forEach(styleEl => {
    const cssText = styleEl.textContent || '';
    const cleanedCss = sanitizeDocxCssText(cssText, blobUrls);
    if (cleanedCss !== cssText) {
      styleEl.textContent = cleanedCss;
    }
  });

  root.querySelectorAll('*').forEach(el => {
    const attrs = Array.from(el.attributes || []);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      const val = attr.value || '';
      if (name.startsWith('on') || DOCX_BLOCKED_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'style') {
        const cleanedInline = sanitizeDocxCssText(val, blobUrls);
        if (cleanedInline !== val) {
          el.setAttribute(attr.name, cleanedInline);
        }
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
