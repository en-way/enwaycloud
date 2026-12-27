/**
 * functions/api/_file/mime.js
 * 文件扩展名 MIME 白名单与高危可执行类型集合（与前端 EXT_TYPE_MAP 对齐）
 */

// 高危可执行 MIME 类型（强制 attachment + 沙箱 CSP，杜绝同源存储型 XSS）
export const DANGEROUS_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
  'text/xsl',
  'application/xslt+xml',
  'application/rdf+xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/x-httpd-php',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/mathml+xml',
  'message/rfc822',
  'multipart/related',
  'text/cache-manifest',
]);

// MIME 类型映射表（根据文件扩展名推断，与前端 EXT_TYPE_MAP 保持对齐）
export const MIME_MAP = {
  // 图片
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  tiff: 'image/tiff', heic: 'image/heic', heif: 'image/heif',
  // 视频
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  avi: 'video/x-msvideo', mkv: 'video/x-matroska', flv: 'video/x-flv',
  // 音频
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4',
  // 文档/代码
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  ini: 'text/plain; charset=utf-8',
  conf: 'text/plain; charset=utf-8',
  toml: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  shtml: 'text/html; charset=utf-8',
  shtm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml',
  xht: 'application/xhtml+xml',
  phtml: 'text/html; charset=utf-8',
  mht: 'multipart/related',
  mhtml: 'multipart/related',
  eml: 'message/rfc822',
  svgz: 'image/svg+xml',
  xsl: 'application/xml; charset=utf-8',
  xslt: 'application/xslt+xml',
  rdf: 'application/rdf+xml',
  rss: 'application/rss+xml',
  atom: 'application/atom+xml',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  jsx: 'text/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  tsx: 'text/typescript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  sh: 'text/x-sh; charset=utf-8',
  bash: 'text/x-sh; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  go: 'text/x-go; charset=utf-8',
  rs: 'text/x-rust; charset=utf-8',
  java: 'text/x-java; charset=utf-8',
  c: 'text/x-c; charset=utf-8',
  h: 'text/x-c; charset=utf-8',
  cpp: 'text/x-c++; charset=utf-8',
  php: 'text/x-php; charset=utf-8',
  rb: 'text/x-ruby; charset=utf-8',
  swift: 'text/x-swift; charset=utf-8',
  kt: 'text/x-kotlin; charset=utf-8',
  sql: 'text/x-sql; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  // 压缩包
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  bz2: 'application/x-bzip2',
  '7z': 'application/x-7z-compressed',
  rar: 'application/x-rar-compressed',
};

// 公开分享链接仅允许显式安全 MIME 在线预览（移除 application/pdf 以兼容严格 sandbox CSP，杜绝白屏）
const SAFE_INLINE_PREVIEW_MIMES = new Set([
  'text/plain',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/flac',
  'audio/aac',
  'audio/mp4',
  'audio/webm',
]);

const VALID_CONTENT_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*charset=[a-z0-9_-]+)?$/i;

/**
 * 判断 MIME 类型是否允许在公开分享链接中以 inline 方式预览（严禁高危可执行类型与前缀通配）
 * @param {string} contentType
 * @returns {boolean}
 */
export function isSafeInlinePreviewMime(contentType) {
  const baseMime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!baseMime || DANGEROUS_MIME_TYPES.has(baseMime)) return false;
  return SAFE_INLINE_PREVIEW_MIMES.has(baseMime);
}

/**
 * 根据文件 key 推断安全的 Content-Type（优先扩展名白名单，防止历史脏元数据伪造 MIME）
 * @param {string} key
 * @param {object} httpMetadata
 * @returns {string}
 */
export function inferContentType(key, httpMetadata = {}) {
  const fileName = key.split('/').pop() || '';
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = fileName.slice(dotIdx + 1).toLowerCase();
    if (MIME_MAP[ext]) return MIME_MAP[ext];
  }
  if (httpMetadata && typeof httpMetadata.contentType === 'string') {
    const candidate = httpMetadata.contentType.trim();
    if (candidate && VALID_CONTENT_TYPE_RE.test(candidate)) {
      return candidate;
    }
  }
  return 'application/octet-stream';
}
