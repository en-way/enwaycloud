/**
 * public/js/upload/paths.js
 * 上传路径校验、相对路径规范化、粘贴自动命名与递归拖拽目录收集
 */

import { showToast } from '../api.js?v=20270102_01';

const MAX_KEY_BYTES = 1024;
const MAX_DROP_FILES = 2000;
const keyEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

const MIME_EXT_MAP = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/html': 'html',
  'application/json': 'json',
  'application/pdf': 'pdf',
};

const GENERIC_PASTE_NAME_RE = /^(image|clipboard|pasted[-_\s]?image|screenshot)(\.[a-z0-9]{1,8})?$/i;

function byteLengthUtf8(str) {
  if (keyEncoder) return keyEncoder.encode(str).length;
  return unescape(encodeURIComponent(str)).length;
}

export function validateUploadKey(prefix, fileName) {
  const name = String(fileName ?? '');
  if (!name || !name.trim()) {
    return { ok: false, error: '文件名不能为空' };
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return { ok: false, error: `文件名「${name}」包含非法路径字符` };
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    return { ok: false, error: `文件名「${name}」包含非法控制字符` };
  }
  const key = `${prefix || ''}${name}`;
  if (byteLengthUtf8(key) > MAX_KEY_BYTES) {
    return { ok: false, error: `「${name}」路径超过 1024 字节上限` };
  }
  return { ok: true, key };
}

export function normalizeUploadRelativePath(targetPrefix, rawRelPath) {
  const raw = String(rawRelPath ?? '');
  if (!raw || !raw.trim()) {
    return { ok: false, error: '文件路径不能为空' };
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: `路径「${raw}」包含非法控制字符` };
  }
  const unified = raw.replace(/\\/g, '/').trim();
  if (!unified || unified.endsWith('/')) {
    return { ok: false, error: `路径「${raw}」无效` };
  }
  const rawSegments = unified.split('/');
  const parts = [];
  for (const seg of rawSegments) {
    if (!seg) continue;
    if (seg === '.' || seg === '..') {
      return { ok: false, error: `路径「${raw}」不允许包含 . 或 .. 跳转段` };
    }
    parts.push(seg);
  }
  if (parts.length === 0) {
    return { ok: false, error: '文件路径不能为空' };
  }
  const relativePath = parts.join('/');
  const key = `${targetPrefix || ''}${relativePath}`;
  if (byteLengthUtf8(key) > MAX_KEY_BYTES) {
    return { ok: false, error: `「${relativePath}」路径超过 1024 字节上限` };
  }
  return {
    ok: true,
    relativePath,
    key,
    fileName: parts[parts.length - 1],
  };
}

export function buildPasteFileName(file, now = new Date(), usedNames = new Set()) {
  const pad2 = n => String(n).padStart(2, '0');
  const rawName = String(file?.name || '').trim();
  const isSafeSimpleName = rawName && !rawName.includes('/') && !rawName.includes('\\') && !/[\x00-\x1f\x7f]/.test(rawName);
  const isGeneric = !isSafeSimpleName || GENERIC_PASTE_NAME_RE.test(rawName);

  const deduceUnique = (base, ext) => {
    const suffix = ext ? `.${ext}` : '';
    let candidate = `${base}${suffix}`;
    let idx = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base}-${idx}${suffix}`;
      idx++;
    }
    usedNames.add(candidate);
    return candidate;
  };

  if (!isGeneric) {
    const dotIdx = rawName.lastIndexOf('.');
    const hasExt = dotIdx > 0 && dotIdx < rawName.length - 1;
    const base = hasExt ? rawName.slice(0, dotIdx) : rawName;
    const ext = hasExt ? rawName.slice(dotIdx + 1) : '';
    return deduceUnique(base, ext);
  }

  let ext = '';
  if (isSafeSimpleName) {
    const m = /\.([a-z0-9]{1,8})$/i.exec(rawName);
    if (m) ext = m[1].toLowerCase();
  }
  if (!ext) {
    const mime = String(file?.type || '').toLowerCase().split(';')[0].trim();
    ext = MIME_EXT_MAP[mime] || 'bin';
  }
  const ts = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return deduceUnique(`paste-${ts}`, ext);
}

function readDirectoryEntriesBatch(dirReader) {
  return new Promise((resolve, reject) => {
    dirReader.readEntries(resolve, reject);
  });
}

function readEntryFile(fileEntry) {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

async function traverseDropEntry(entry, prefix, results, limitState) {
  if (!entry || limitState.truncated) return;
  if (entry.isFile) {
    if (results.length >= MAX_DROP_FILES) {
      limitState.truncated = true;
      return;
    }
    try {
      const file = await readEntryFile(entry);
      results.push({ file, relativePath: `${prefix}${entry.name}` });
    } catch (_) {}
    return;
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const nextPrefix = `${prefix}${entry.name}/`;
    try {
      while (!limitState.truncated) {
        const batch = await readDirectoryEntriesBatch(reader);
        if (!Array.isArray(batch) || batch.length === 0) break;
        for (const child of batch) {
          if (limitState.truncated) break;
          await traverseDropEntry(child, nextPrefix, results, limitState);
        }
      }
    } catch (_) {}
  }
}

export async function collectDroppedEntries(rootEntries, fallbackFiles) {
  if (rootEntries.length > 0) {
    const results = [];
    const limitState = { truncated: false };
    for (const entry of rootEntries) {
      if (limitState.truncated) break;
      await traverseDropEntry(entry, '', results, limitState);
    }
    if (limitState.truncated) {
      showToast(`单次拖拽最多支持 ${MAX_DROP_FILES} 个文件，超出部分已自动忽略`, 'warning', 4500);
    }
    if (results.length === 0) {
      showToast('拖入的文件夹为空', 'info');
    }
    return results;
  }
  return fallbackFiles.map(file => ({
    file,
    relativePath: file.webkitRelativePath || file.name,
  }));
}
