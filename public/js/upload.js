/**
 * public/js/upload.js
 * 文件上传队列：Key 校验、同名覆盖确认、失败重试、401 暂停恢复、10MB XHR 实时进度分块与 localStorage 断点续传
 */

import {
  API,
  CHUNK_SIZE,
  MULTIPART_THRESHOLD,
  MAX_CONCURRENT_CHUNKS,
  MAX_CONCURRENT_FILES,
  STORAGE_MULTIPART_KEY,
  formatSize,
  getFileType,
  uid,
  escapeHtml,
  renderSvgIcon,
  hasFullVirtualTree,
} from './config.js?v=20261230_01';
import { state, dom, $, isModalVisible } from './state.js?v=20261230_01';
import { apiFetch, showToast, showConfirm } from './api.js?v=20261230_01';
import { optimisticAddFile } from './cache.js?v=20261230_01';

const MAX_KEY_BYTES = 1024;
const MAX_CHUNK_RETRIES = 2;
const MAX_DROP_FILES = 2000;
const RESUME_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000; // 6 天（略小于 R2 默认 7 天未完成分块过期）
const RESUME_MAX_ENTRIES = 30;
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

let queuePausedForAuth = false;
let uploadAuthEpoch = 0;

function byteLengthUtf8(str) {
  if (keyEncoder) return keyEncoder.encode(str).length;
  return unescape(encodeURIComponent(str)).length;
}

function getQueueItemKey(item) {
  return (item.targetPrefix ?? state.currentPrefix) + (item.relativePath || item.name);
}

/**
 * 上传前校验文件名与完整 R2 Key 字节长度（<= 1024 B）
 * @param {string} prefix
 * @param {string} fileName
 * @returns {{ ok: boolean, key?: string, error?: string }}
 */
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

/**
 * 校验并规范化文件夹/单文件上传的相对路径（保留子目录层级，拦截 .. / 控制字符 / 超 1024 字节）
 * @param {string} targetPrefix
 * @param {string} rawRelPath
 * @returns {{ ok: true, relativePath: string, key: string, fileName: string } | { ok: false, error: string }}
 */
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

/**
 * 为粘贴上传的文件生成规范文件名（无名或通用截图名自动生成 paste-YYYYMMDD-HHMMSS[-N].ext）
 * @param {{ name?: string, type?: string }} file
 * @param {Date} [now]
 * @param {Set<string>} [usedNames]
 * @returns {string}
 */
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

/**
 * 构造分块断点续传指纹（路径 + 字节数 + 最后修改时间）
 */
export function buildResumeFingerprint(key, file) {
  const size = Number(file?.size) || 0;
  const lastMod = Number(file?.lastModified) || 0;
  return `${key}|${size}|${lastMod}`;
}

/**
 * 清理过期或过多的断点续传记录
 */
export function pruneMultipartResumeMap(map, now = Date.now()) {
  if (!map || typeof map !== 'object') return {};
  const entries = Object.entries(map).filter(([, entry]) => {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.uploadId !== 'string' || !entry.uploadId.trim()) return false;
    if (!Array.isArray(entry.parts)) return false;
    const updatedAt = Number(entry.updatedAt) || 0;
    return updatedAt > 0 && (now - updatedAt) < RESUME_MAX_AGE_MS;
  });
  entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0));
  const pruned = {};
  for (const [k, v] of entries.slice(0, RESUME_MAX_ENTRIES)) {
    pruned[k] = v;
  }
  return pruned;
}

export function loadMultipartResumeMap() {
  try {
    const raw = localStorage.getItem(STORAGE_MULTIPART_KEY);
    if (!raw) return {};
    return pruneMultipartResumeMap(JSON.parse(raw));
  } catch (_) {
    return {};
  }
}

function writeMultipartResumeMap(map) {
  try {
    const pruned = pruneMultipartResumeMap(map);
    if (Object.keys(pruned).length === 0) {
      localStorage.removeItem(STORAGE_MULTIPART_KEY);
    } else {
      localStorage.setItem(STORAGE_MULTIPART_KEY, JSON.stringify(pruned));
    }
  } catch (_) {}
}

export function saveMultipartResumeEntry(fingerprint, entry) {
  const map = loadMultipartResumeMap();
  map[fingerprint] = { ...entry, updatedAt: Date.now() };
  writeMultipartResumeMap(map);
}

export function removeMultipartResumeEntry(fingerprint) {
  const map = loadMultipartResumeMap();
  if (!(fingerprint in map)) return;
  delete map[fingerprint];
  writeMultipartResumeMap(map);
}

// ─── 上传下拉菜单（桌面端：上传文件 / 上传文件夹） ────────────────────────────
export function isUploadMenuOpen() {
  return Boolean(dom.uploadMenu && !dom.uploadMenu.hidden);
}

export function closeUploadMenu() {
  if (!dom.uploadMenu) return;
  dom.uploadMenu.hidden = true;
  dom.btnUpload?.setAttribute('aria-expanded', 'false');
}

function openUploadMenu() {
  if (!dom.uploadMenu) return;
  dom.uploadMenu.hidden = false;
  dom.btnUpload?.setAttribute('aria-expanded', 'true');
}

dom.btnUpload?.addEventListener('click', e => {
  e.stopPropagation();
  if (!dom.uploadMenu) {
    dom.fileInput?.click();
    return;
  }
  if (isUploadMenuOpen()) closeUploadMenu();
  else openUploadMenu();
});

dom.btnUploadFiles?.addEventListener('click', () => {
  closeUploadMenu();
  dom.fileInput?.click();
});

dom.btnUploadFolder?.addEventListener('click', () => {
  closeUploadMenu();
  dom.folderInput?.click();
});

document.addEventListener?.('click', e => {
  if (!isUploadMenuOpen()) return;
  if (dom.uploadMenuWrap && !dom.uploadMenuWrap.contains(e.target)) {
    closeUploadMenu();
  }
});

window.addEventListener?.('scroll', () => {
  if (isUploadMenuOpen()) closeUploadMenu();
}, { passive: true, capture: true });

dom.fileInput?.addEventListener('change', e => {
  const files = Array.from(e.target.files || []);
  if (files.length) enqueueFiles(files);
  dom.fileInput.value = '';
});

dom.folderInput?.addEventListener('change', e => {
  const files = Array.from(e.target.files || []);
  if (files.length) {
    const entries = files.map(file => ({
      file,
      relativePath: file.webkitRelativePath || file.name,
    }));
    enqueueFiles(entries);
  }
  dom.folderInput.value = '';
});

// ─── 递归拖拽文件与目录（含 Chrome readEntries 100 项分页读取） ─────────────────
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

let dragCounter = 0;
function resetDragOverlay() {
  dragCounter = 0;
  if (dom.dropOverlay) dom.dropOverlay.hidden = true;
}

document.addEventListener?.('dragenter', e => {
  if (dom.loginModal?.hidden === false) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragCounter++;
  if (dom.dropOverlay) {
    dom.dropOverlay.hidden = false;
  }
});

document.addEventListener?.('dragleave', e => {
  if (e.dataTransfer?.types && !e.dataTransfer.types.includes('Files')) return;
  dragCounter--;
  if (dragCounter <= 0) {
    resetDragOverlay();
  }
});

document.addEventListener?.('dragend', resetDragOverlay);
window.addEventListener?.('blur', resetDragOverlay);
document.addEventListener?.('dragover', e => {
  if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
});
document.addEventListener?.('drop', async e => {
  e.preventDefault();
  resetDragOverlay();
  if (dom.loginModal?.hidden === false) return;
  closeUploadMenu();
  // 必须在首个 await 之前同步提取 items 的 webkitGetAsEntry 与 fallback files
  const fallbackFiles = Array.from(e.dataTransfer?.files || []);
  const rootEntries = [];
  if (e.dataTransfer?.items) {
    for (const item of Array.from(e.dataTransfer.items)) {
      if (item.kind === 'file' && typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) rootEntries.push(entry);
      }
    }
  }
  if (rootEntries.length === 0 && fallbackFiles.length === 0) return;
  const entries = await collectDroppedEntries(rootEntries, fallbackFiles);
  if (entries.length) enqueueFiles(entries);
});

// ─── Ctrl+V / Cmd+V 全局剪贴板粘贴即传 ─────────────────────────────────────────
function isAnyModalBlockingPaste() {
  return (
    dom.loginModal?.hidden === false ||
    dom.app?.hidden === true ||
    isModalVisible(dom.previewModal) ||
    isModalVisible(dom.shareModal) ||
    isModalVisible(dom.shareManagerModal) ||
    isModalVisible(dom.settingsModal) ||
    isModalVisible(dom.noteModal) ||
    isModalVisible(dom.confirmModal) ||
    isModalVisible(dom.mkdirModal) ||
    isModalVisible(dom.renameModal) ||
    isModalVisible(dom.moveModal)
  );
}

document.addEventListener?.('paste', e => {
  if (isAnyModalBlockingPaste()) return;
  const target = e.target;
  const tag = target?.tagName?.toUpperCase() || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable)) {
    return;
  }

  const cd = e.clipboardData;
  if (!cd) return;
  const rawFiles = [];
  if (cd.items && cd.items.length > 0) {
    for (const item of Array.from(cd.items)) {
      if (item.kind === 'file' && typeof item.getAsFile === 'function') {
        const f = item.getAsFile();
        if (f) rawFiles.push(f);
      }
    }
  }
  if (rawFiles.length === 0 && cd.files && cd.files.length > 0) {
    rawFiles.push(...Array.from(cd.files));
  }
  if (rawFiles.length === 0) return;

  e.preventDefault();
  const now = new Date();
  const usedNames = new Set();
  const entries = rawFiles.map(file => {
    const fileName = buildPasteFileName(file, now, usedNames);
    return { file, relativePath: fileName };
  });
  showToast(`已从剪贴板添加 ${entries.length} 个文件`, 'info', 2500);
  enqueueFiles(entries);
});

function pauseActiveUploadsForAuth(reasonMessage) {
  uploadAuthEpoch++;
  queuePausedForAuth = true;
  for (const item of state.uploadQueue) {
    if (item.status === 'uploading') {
      item.status = 'paused';
      item.error = reasonMessage;
      item.explicitCancel = false;
      if (typeof item.abort === 'function') {
        try { item.abort(); } catch (_) {}
      }
      updateUploadItemUI(item);
    }
  }
}

window.addEventListener?.('auth:unauthorized', () => {
  pauseActiveUploadsForAuth('会话已过期，登录后自动续传或点击重试');
});

window.addEventListener?.('auth:pause', () => {
  pauseActiveUploadsForAuth('服务暂不可用，恢复后可重试');
});

window.addEventListener?.('auth:logout', e => {
  const skipServerAbort = Boolean(e?.detail?.skipServerAbort);
  uploadAuthEpoch++;
  queuePausedForAuth = false;
  closeUploadMenu();
  // 尽力清理已记录或活跃的 R2 Multipart 碎片，防止登出后孤儿分片残留（会话已失效时跳过网络 abort）
  const resumeMap = loadMultipartResumeMap();
  const seenAbortKeys = new Set();
  const tryAbort = (targetKey, uploadId) => {
    if (skipServerAbort || !targetKey || !uploadId) return;
    const dedup = `${targetKey}\0${uploadId}`;
    if (seenAbortKeys.has(dedup)) return;
    seenAbortKeys.add(dedup);
    apiFetch(
      `${API.file}?key=${encodeURIComponent(targetKey)}&action=abortMultipart&uploadId=${encodeURIComponent(uploadId)}`,
      { method: 'DELETE' }
    ).catch(() => {});
  };
  for (const entry of Object.values(resumeMap)) {
    if (entry?.key && entry?.uploadId) {
      tryAbort(entry.key, entry.uploadId);
    }
  }
  for (const item of state.uploadQueue) {
    const itemKey = getQueueItemKey(item);
    if (item.uploadId && item.status !== 'done' && item.status !== 'canceled') {
      tryAbort(itemKey, item.uploadId);
    }
    if (item.status === 'uploading' || item.status === 'pending' || item.status === 'paused') {
      item.status = 'canceled';
      item.explicitCancel = false;
      if (typeof item.abort === 'function') {
        try { item.abort(); } catch (_) {}
      }
    }
  }
  state.uploadQueue.length = 0;
  try { localStorage.removeItem(STORAGE_MULTIPART_KEY); } catch (_) {}
  if (dom.uploadList) dom.uploadList.innerHTML = '';
  if (dom.uploadPanel) dom.uploadPanel.hidden = true;
  if (dom.uploadPanelBadge) dom.uploadPanelBadge.textContent = '0';
});

window.addEventListener?.('auth:authorized', () => {
  if (!queuePausedForAuth) return;
  queuePausedForAuth = false;
  let resumedCount = 0;
  for (const item of state.uploadQueue) {
    if (item.status === 'paused') {
      item.status = 'pending';
      item.error = null;
      item.explicitCancel = false;
      resumedCount++;
      updateUploadItemUI(item);
    }
  }
  if (resumedCount > 0) {
    showToast(`已恢复 ${resumedCount} 个待上传任务`, 'info');
    processUploadQueue();
  }
});

function getStatusText(item) {
  return {
    pending:   '排队中',
    uploading: `${Math.round(item.progress)}%`,
    done:      '已完成',
    error:     `失败: ${item.error || '未知错误'}`,
    paused:    '已暂停',
    canceled:  '已取消',
  }[item.status] || '';
}

function syncUploadPanelSummary() {
  const total = state.uploadQueue.length;
  const active = state.uploadQueue.filter(i => i.status === 'pending' || i.status === 'uploading' || i.status === 'paused').length;
  if (dom.uploadPanelBadge) {
    dom.uploadPanelBadge.textContent = active > 0 ? `${active}/${total}` : `${total}`;
  }
  if (dom.uploadPanel) {
    dom.uploadPanel.classList.toggle('is-collapsed', state.uploadPanelCollapsed);
  }
  if (dom.btnToggleUploadPanel) {
    dom.btnToggleUploadPanel.setAttribute('aria-expanded', String(!state.uploadPanelCollapsed));
  }
  if (dom.btnClosePanel) {
    const label = active > 0 ? '收起上传队列（仍有任务进行中）' : '关闭面板';
    dom.btnClosePanel.title = label;
    dom.btnClosePanel.setAttribute('aria-label', label);
  }
}

function findExistingConflictKeys(targetPrefix, validEntries) {
  const existingKeys = new Set();
  if (hasFullVirtualTree(state)) {
    for (const obj of state.allObjects) {
      if (obj?.key) existingKeys.add(obj.key);
    }
  } else {
    for (const f of state.files) {
      if (f?.key) existingKeys.add(f.key);
    }
  }
  // 同时检查正在队列中待上传/上传中的同名目标
  for (const item of state.uploadQueue) {
    if (item.status === 'pending' || item.status === 'uploading' || item.status === 'paused') {
      existingKeys.add(getQueueItemKey(item));
    }
  }
  return validEntries.filter(e => existingKeys.has(e.key));
}

export async function enqueueFiles(inputList) {
  const targetPrefix = state.currentPrefix;
  const validEntries = [];
  const seenBatchKeys = new Set();
  const invalidErrors = [];

  for (const rawItem of inputList) {
    const isWrapped = rawItem && typeof rawItem === 'object' && 'file' in rawItem && rawItem.file;
    const file = isWrapped ? rawItem.file : rawItem;
    if (!file) continue;
    const rawRelPath = isWrapped
      ? (rawItem.relativePath || file.webkitRelativePath || file.name)
      : (file.webkitRelativePath || file.name);
    const check = normalizeUploadRelativePath(targetPrefix, rawRelPath);
    if (!check.ok) {
      invalidErrors.push(check.error);
      continue;
    }
    if (seenBatchKeys.has(check.key)) {
      continue;
    }
    seenBatchKeys.add(check.key);
    validEntries.push({
      file,
      key: check.key,
      relativePath: check.relativePath,
      fileName: check.fileName,
    });
  }

  if (invalidErrors.length > 0) {
    const preview = invalidErrors.slice(0, 2).join('；');
    showToast(
      invalidErrors.length > 2 ? `${preview}（共 ${invalidErrors.length} 个文件被跳过）` : preview,
      'error',
      4500
    );
  }

  if (validEntries.length === 0) return;

  let toEnqueue = validEntries;
  const conflicts = findExistingConflictKeys(targetPrefix, validEntries);
  if (conflicts.length > 0) {
    const confirmEpoch = uploadAuthEpoch;
    const names = conflicts.slice(0, 3).map(c => `「${c.relativePath}」`).join('、');
    const suffix = conflicts.length > 3 ? ` 等 ${conflicts.length} 个文件` : '';
    const overwrite = await showConfirm(
      '确认覆盖同名文件？',
      `目标位置已存在同名文件 ${names}${suffix}。点击「覆盖上传」将替换原有内容；点击「取消」则跳过这些同名文件。`,
      { okText: '覆盖上传', variant: 'primary' }
    );
    if (confirmEpoch !== uploadAuthEpoch || dom.app?.hidden) {
      return;
    }
    if (!overwrite) {
      const conflictSet = new Set(conflicts.map(c => c.key));
      toEnqueue = validEntries.filter(e => !conflictSet.has(e.key));
      if (toEnqueue.length === 0) {
        showToast('已跳过全部同名文件', 'info');
        return;
      }
      showToast(`已跳过 ${conflicts.length} 个同名文件，继续上传其余 ${toEnqueue.length} 个文件`, 'info');
    }
  }

  // 若队列中已有同目标 key 的活跃任务，先取消旧任务防止并发覆盖踩踏
  const enqueueKeySet = new Set(toEnqueue.map(e => e.key));
  for (const existing of [...state.uploadQueue]) {
    const existingKey = getQueueItemKey(existing);
    if (
      enqueueKeySet.has(existingKey) &&
      (existing.status === 'pending' || existing.status === 'uploading' || existing.status === 'paused')
    ) {
      cancelUpload(existing.id);
    }
  }

  const items = toEnqueue.map(({ file, relativePath, fileName }) => ({
    id:             uid(),
    file,
    name:           fileName,
    relativePath,
    size:           file.size,
    targetPrefix,
    status:         'pending',
    progress:       0,
    error:          null,
    abort:          null,
    explicitCancel: false,
  }));
  state.uploadQueue.push(...items);
  state.uploadPanelCollapsed = false;
  if (dom.uploadPanel) dom.uploadPanel.hidden = false;
  renderUploadPanel();
  processUploadQueue();
}

function hasOtherActiveItemWithFingerprint(excludeId, fingerprint) {
  return state.uploadQueue.some(other => {
    if (other.id === excludeId) return false;
    if (other.status !== 'pending' && other.status !== 'uploading' && other.status !== 'paused') return false;
    const otherKey = getQueueItemKey(other);
    return buildResumeFingerprint(otherKey, other.file) === fingerprint;
  });
}

export function cancelUpload(id) {
  const item = state.uploadQueue.find(i => i.id === id);
  if (!item) return;

  if (item.status === 'pending' || item.status === 'paused') {
    const targetKey = getQueueItemKey(item);
    const fp = buildResumeFingerprint(targetKey, item.file);
    if (!hasOtherActiveItemWithFingerprint(item.id, fp)) {
      const saved = loadMultipartResumeMap()[fp];
      if (saved?.uploadId) {
        removeMultipartResumeEntry(fp);
        apiFetch(
          `${API.file}?key=${encodeURIComponent(targetKey)}&action=abortMultipart&uploadId=${encodeURIComponent(saved.uploadId)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
    }
    item.explicitCancel = true;
    item.status = 'canceled';
    updateUploadItemUI(item);
    showToast(`已取消 ${item.relativePath || item.name} 的上传`, 'info');
    processUploadQueue();
    return;
  }

  if (item.status === 'uploading') {
    item.explicitCancel = true;
    item.status = 'canceled';
    if (typeof item.abort === 'function') {
      try { item.abort(); } catch (_) {}
    }
    updateUploadItemUI(item);
    showToast(`已取消 ${item.relativePath || item.name} 的上传`, 'info');
    processUploadQueue();
  }
}

export function retryUpload(id) {
  const item = state.uploadQueue.find(i => i.id === id);
  if (!item) return;
  if (item.status !== 'error' && item.status !== 'canceled' && item.status !== 'paused') return;
  if (queuePausedForAuth) {
    queuePausedForAuth = false;
  }
  item.status = 'pending';
  item.error = null;
  item.explicitCancel = false;
  item.abort = null;
  updateUploadItemUI(item);
  processUploadQueue();
}

dom.uploadList?.addEventListener('click', e => {
  const retryBtn = e.target.closest('[data-retry-id]');
  if (retryBtn) {
    e.stopPropagation();
    retryUpload(retryBtn.dataset.retryId);
    return;
  }
  const cancelBtn = e.target.closest('[data-cancel-id]');
  if (cancelBtn) {
    e.stopPropagation();
    cancelUpload(cancelBtn.dataset.cancelId);
  }
});

function buildUploadActionsHtml(item) {
  const statusText = getStatusText(item);
  const isCancellable = item.status === 'pending' || item.status === 'uploading' || item.status === 'paused';
  const isRetryable = item.status === 'error' || item.status === 'canceled' || item.status === 'paused';

  return `
    <span class="upload-item-status status-${item.status}" title="${escapeHtml(item.error || statusText)}">${escapeHtml(statusText)}</span>
    ${isRetryable ? `
      <button type="button" class="btn-retry-upload" data-retry-id="${item.id}" title="重试/续传" aria-label="重试上传">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 12a9 9 0 1 1-2.64-6.36"/>
          <polyline points="21 3 21 9 15 9"/>
        </svg>
      </button>` : ''}
    ${isCancellable ? `
      <button type="button" class="btn-cancel-upload" data-cancel-id="${item.id}" title="取消上传" aria-label="取消上传">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <line x1="18" y1="6" x2="6" y2="18"/>
          <line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>` : ''}`;
}

function renderUploadPanel() {
  if (!dom.uploadList) return;
  dom.uploadList.innerHTML = '';
  syncUploadPanelSummary();
  state.uploadQueue.forEach(item => {
    const div = document.createElement('div');
    div.className = 'upload-item';
    div.id = `upload-item-${item.id}`;
    const displayName = item.relativePath || item.name;

    div.innerHTML = `
      <div style="flex-shrink:0;width:28px;height:28px;display:flex;align-items:center;justify-content:center">
        ${renderSvgIcon(getFileType(item.name), 22)}
      </div>
      <div class="upload-item-info">
        <div class="upload-item-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</div>
        <div class="upload-item-meta">${formatSize(item.size)}</div>
        ${item.status === 'uploading' ? `
          <div class="upload-progress-bar">
            <div class="upload-progress-fill" style="width:${item.progress}%"></div>
          </div>` : ''}
      </div>
      <div class="upload-item-actions" data-status="${item.status}">
        ${buildUploadActionsHtml(item)}
      </div>`;

    dom.uploadList.appendChild(div);
  });
}

function updateUploadItemUI(item) {
  syncUploadPanelSummary();
  const el = $(`upload-item-${item.id}`);
  if (!el) return;

  const actionsEl = el.querySelector('.upload-item-actions');
  if (actionsEl) {
    if (actionsEl.dataset?.status !== item.status) {
      actionsEl.innerHTML = buildUploadActionsHtml(item);
      if (actionsEl.dataset) actionsEl.dataset.status = item.status;
    } else {
      const statusEl = actionsEl.querySelector('.upload-item-status');
      if (statusEl) {
        const statusText = getStatusText(item);
        statusEl.textContent = statusText;
        statusEl.title = item.error || statusText;
      }
    }
  }

  const info = el.querySelector('.upload-item-info');
  if (info) {
    let bar = info.querySelector('.upload-progress-bar');
    if (item.status === 'uploading') {
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'upload-progress-bar';
        bar.innerHTML = '<div class="upload-progress-fill"></div>';
        info.appendChild(bar);
      }
      const fill = bar.querySelector('.upload-progress-fill');
      if (fill) fill.style.width = item.progress + '%';
    } else {
      bar?.remove();
    }
  }
}

async function processUploadQueue() {
  if (queuePausedForAuth) return;
  const uploadingCount = state.uploadQueue.filter(i => i.status === 'uploading').length;
  if (uploadingCount >= MAX_CONCURRENT_FILES) return;

  const pending = state.uploadQueue.filter(i => i.status === 'pending');
  const toStart = pending.slice(0, MAX_CONCURRENT_FILES - uploadingCount);

  for (const item of toStart) {
    item.status = 'uploading';
    updateUploadItemUI(item);
    uploadFile(item).then(() => {
      processUploadQueue();
    });
  }
}

async function uploadFile(item) {
  if (item.status === 'canceled' || item.status === 'paused') return;
  const key = getQueueItemKey(item);
  try {
    const result = item.size >= MULTIPART_THRESHOLD
      ? await uploadMultipart(item, key)
      : await uploadSimple(item, key);
    if (item.status === 'canceled' || item.status === 'paused') return;
    item.status = 'done';
    item.progress = 100;
    showToast(`${item.name} 上传成功`, 'success');
    const savedKey = result?.key || key;
    const savedEtag = result?.etag || null;
    optimisticAddFile(savedKey, item.size, item.file.type, savedEtag);
  } catch (err) {
    if (err?.status === 401 || err?.code === 'UNAUTHORIZED') {
      queuePausedForAuth = true;
      item.status = 'paused';
      item.error = '会话已过期，登录后重试';
      return;
    }
    if (item.status === 'paused') return;
    if (item.explicitCancel || item.status === 'canceled' || err.name === 'AbortError' || err.message === 'Upload aborted') {
      item.status = 'canceled';
      return;
    }
    item.status = 'error';
    item.error = err.message;
    showToast(`${item.name} 上传失败：${err.message}`, 'error');
  } finally {
    updateUploadItemUI(item);
  }
}

function getEffectiveChunkConcurrency() {
  const lowMem = typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
  const narrowScreen = typeof window !== 'undefined' && window.innerWidth <= 768;
  return (lowMem || narrowScreen) ? Math.min(3, MAX_CONCURRENT_CHUNKS) : MAX_CONCURRENT_CHUNKS;
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Upload aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Upload aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function uploadPartViaXhr(url, chunk, signal, onProgress) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Upload aborted'));
      return;
    }
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      try { xhr.abort(); } catch (_) {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    xhr.open('PUT', url);
    xhr.withCredentials = true;

    xhr.upload.onprogress = e => {
      if (e.lengthComputable && typeof onProgress === 'function') {
        onProgress(e.loaded);
      }
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      if (xhr.status === 401) {
        window.dispatchEvent(new CustomEvent('auth:unauthorized'));
      }
      const err = new Error(data.error || `HTTP ${xhr.status}`);
      err.status = xhr.status;
      if (data.code) err.code = data.code;
      reject(err);
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('网络中断，分块上传失败'));
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Upload aborted'));
    };

    xhr.send(chunk);
  });
}

async function uploadSimple(item, key) {
  const contentType = item.file.type || 'application/octet-stream';
  return await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let lastProgressTs = 0;
    item.abort = () => {
      xhr.abort();
    };

    xhr.open('PUT', `${API.file}?key=${encodeURIComponent(key)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', contentType);

    xhr.upload.onprogress = e => {
      if (item.status === 'canceled' || item.status === 'paused') return;
      if (e.lengthComputable && e.total > 0) {
        item.progress = (e.loaded / e.total) * 100;
        const now = Date.now();
        if (now - lastProgressTs >= 100 || e.loaded >= e.total) {
          lastProgressTs = now;
          updateUploadItemUI(item);
        }
      }
    };

    xhr.onload = () => {
      if (item.status === 'canceled' || item.status === 'paused') return resolve(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        let etag = null;
        let savedKey = key;
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          etag = data.etag || null;
          if (typeof data.key === 'string' && data.key) savedKey = data.key;
        } catch (_) {}
        resolve({ key: savedKey, etag });
      } else {
        if (xhr.status === 401) {
          window.dispatchEvent(new CustomEvent('auth:unauthorized'));
        }
        let errMsg = `HTTP ${xhr.status}`;
        try {
          const d = JSON.parse(xhr.responseText || '{}');
          if (d && d.error) errMsg = d.error;
        } catch (_) {}
        const err = new Error(errMsg);
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => {
      if (item.status === 'canceled' || item.status === 'paused') return resolve(null);
      reject(new Error('网络中断，上传失败'));
    };
    xhr.onabort = () => {
      if (item.status !== 'paused') item.status = 'canceled';
      resolve(null);
    };
    xhr.send(item.file);
  });
}

async function uploadMultipart(item, key) {
  const abortController = new AbortController();
  item.abort = () => {
    abortController.abort();
  };

  const fingerprint = buildResumeFingerprint(key, item.file);
  const totalChunks = Math.ceil(item.size / CHUNK_SIZE);
  const existingMap = loadMultipartResumeMap();
  const saved = existingMap[fingerprint];

  let uploadId = null;
  const completedPartMap = new Map();

  if (
    saved &&
    saved.key === key &&
    saved.chunkSize === CHUNK_SIZE &&
    saved.size === item.size &&
    typeof saved.uploadId === 'string' &&
    saved.uploadId.trim()
  ) {
    uploadId = saved.uploadId;
    item.uploadId = uploadId;
    for (const p of saved.parts) {
      if (
        p &&
        Number.isInteger(p.partNumber) &&
        p.partNumber >= 1 &&
        p.partNumber <= totalChunks &&
        typeof p.etag === 'string' &&
        p.etag.trim()
      ) {
        completedPartMap.set(p.partNumber, p.etag);
      }
    }
  }

  if (!uploadId) {
    const createRes = await apiFetch(
      `${API.file}?key=${encodeURIComponent(key)}&action=createMultipart`,
      {
        method: 'POST',
        signal: abortController.signal,
      }
    );
    if (!createRes.ok) {
      const d = await createRes.json().catch(() => ({}));
      const err = new Error(d.error || '创建分块上传失败');
      err.status = createRes.status;
      throw err;
    }
    const created = await createRes.json();
    uploadId = created.uploadId;
    item.uploadId = uploadId;
    if (item.status === 'canceled' || item.status === 'paused' || item.explicitCancel || abortController.signal.aborted) {
      if (uploadId) {
        apiFetch(
          `${API.file}?key=${encodeURIComponent(key)}&action=abortMultipart&uploadId=${encodeURIComponent(uploadId)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
      throw new Error('Upload aborted');
    }
    saveMultipartResumeEntry(fingerprint, {
      key,
      uploadId,
      size: item.size,
      lastModified: Number(item.file?.lastModified) || 0,
      chunkSize: CHUNK_SIZE,
      parts: [],
    });
  }

  const persistProgress = () => {
    const partsArr = Array.from(completedPartMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag }));
    saveMultipartResumeEntry(fingerprint, {
      key,
      uploadId,
      size: item.size,
      lastModified: Number(item.file?.lastModified) || 0,
      chunkSize: CHUNK_SIZE,
      parts: partsArr,
    });
  };

  try {
    let uploadedBytes = 0;
    const pendingChunkIndices = [];
    for (let idx = 0; idx < totalChunks; idx++) {
      const partNumber = idx + 1;
      const start = idx * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, item.size);
      if (completedPartMap.has(partNumber)) {
        uploadedBytes += (end - start);
      } else {
        pendingChunkIndices.push(idx);
      }
    }

    if (uploadedBytes > 0) {
      item.progress = Math.min(99, (uploadedBytes / item.size) * 100);
      updateUploadItemUI(item);
      showToast(`已从 ${Math.round(item.progress)}% 断点续传 ${item.name}`, 'info');
    }

    const activeChunkLoaded = new Map();
    let lastUiUpdateTs = 0;
    const flushProgress = (force = false) => {
      if (item.status !== 'uploading') return;
      const now = Date.now();
      if (!force && now - lastUiUpdateTs < 100) return;
      lastUiUpdateTs = now;
      let inFlightBytes = 0;
      for (const b of activeChunkLoaded.values()) inFlightBytes += b;
      item.progress = Math.min(99.5, ((uploadedBytes + inFlightBytes) / item.size) * 100);
      updateUploadItemUI(item);
    };

    let nextQueueIdx = 0;
    let firstError = null;

    async function uploadSinglePartWithRetry(chunkIdx) {
      const partNumber = chunkIdx + 1;
      const start = chunkIdx * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, item.size);
      const chunkLen = end - start;
      const chunk = item.file.slice(start, end);
      const partUrl = `${API.file}?key=${encodeURIComponent(key)}&action=uploadPart&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`;

      for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
        if (item.status === 'canceled' || item.status === 'paused' || abortController.signal.aborted) {
          throw new Error('Upload aborted');
        }
        try {
          activeChunkLoaded.set(partNumber, 0);
          const data = await uploadPartViaXhr(partUrl, chunk, abortController.signal, loaded => {
            activeChunkLoaded.set(partNumber, Math.min(chunkLen, loaded));
            flushProgress(false);
          });
          activeChunkLoaded.delete(partNumber);
          if (item.status === 'canceled' || item.status === 'paused' || item.explicitCancel || abortController.signal.aborted) {
            throw new Error('Upload aborted');
          }
          if (!data || typeof data.etag !== 'string' || !data.etag.trim()) {
            throw new Error('分块上传响应缺少有效 ETag');
          }
          uploadedBytes += chunkLen;
          completedPartMap.set(partNumber, data.etag.trim());
          persistProgress();
          flushProgress(true);
          return;
        } catch (err) {
          activeChunkLoaded.delete(partNumber);
          if (item.status === 'canceled' || item.status === 'paused' || abortController.signal.aborted || err.message === 'Upload aborted') {
            throw new Error('Upload aborted');
          }
          if (err.code === 'NO_SUCH_UPLOAD') {
            removeMultipartResumeEntry(fingerprint);
            item.progress = 0;
            throw new Error('分块上传会话已过期，请点击重试重新上传');
          }
          // 4xx 客户端错误或鉴权失效不重试
          if (err.status >= 400 && err.status < 500) {
            throw err;
          }
          if (attempt >= MAX_CHUNK_RETRIES) throw err;
        }
        await sleepWithAbort(Math.min(2000, 400 * Math.pow(2, attempt)), abortController.signal);
      }
    }

    const concurrency = Math.min(getEffectiveChunkConcurrency(), Math.max(1, pendingChunkIndices.length));
    async function worker() {
      while (!firstError) {
        const pos = nextQueueIdx++;
        if (pos >= pendingChunkIndices.length) break;
        const idx = pendingChunkIndices[pos];
        try {
          await uploadSinglePartWithRetry(idx);
        } catch (err) {
          if (!firstError) {
            firstError = err;
            try { abortController.abort(); } catch (_) {}
          }
          break;
        }
      }
    }

    if (pendingChunkIndices.length > 0) {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    if (firstError) throw firstError;
    if (item.status === 'canceled' || item.status === 'paused' || abortController.signal.aborted) {
      throw new Error('Upload aborted');
    }

    const parts = Array.from(completedPartMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag }));

    const completeRes = await apiFetch(
      `${API.file}?key=${encodeURIComponent(key)}&action=completeMultipart`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId, parts }),
        signal: abortController.signal,
      }
    );
    if (!completeRes.ok) {
      const d = await completeRes.json().catch(() => ({}));
      if (d?.code === 'NO_SUCH_UPLOAD') {
        removeMultipartResumeEntry(fingerprint);
        item.progress = 0;
        throw new Error('分块上传会话已过期，请点击重试重新上传');
      }
      const err = new Error(d.error || '完成分块合并失败');
      err.status = completeRes.status;
      throw err;
    }
    const completeData = await completeRes.json().catch(() => ({}));
    item.uploadId = null;
    removeMultipartResumeEntry(fingerprint);
    return {
      key: (typeof completeData?.key === 'string' && completeData.key) ? completeData.key : key,
      etag: completeData?.etag || null,
    };
  } catch (err) {
    // 仅在用户显式取消且无其他活动任务共享同一指纹时中止 R2 分块并删除续传记录
    if (item.explicitCancel && !hasOtherActiveItemWithFingerprint(item.id, fingerprint)) {
      removeMultipartResumeEntry(fingerprint);
      apiFetch(
        `${API.file}?key=${encodeURIComponent(key)}&action=abortMultipart&uploadId=${encodeURIComponent(uploadId)}`,
        { method: 'DELETE' }
      ).catch(() => {});
    }
    throw err;
  }
}

dom.btnToggleUploadPanel?.addEventListener('click', () => {
  state.uploadPanelCollapsed = !state.uploadPanelCollapsed;
  syncUploadPanelSummary();
});

dom.btnClearDone?.addEventListener('click', () => {
  state.uploadQueue = state.uploadQueue.filter(i => i.status !== 'done' && i.status !== 'error' && i.status !== 'canceled');
  if (state.uploadQueue.length === 0) {
    state.uploadPanelCollapsed = false;
    if (dom.uploadPanel) dom.uploadPanel.hidden = true;
    syncUploadPanelSummary();
  } else {
    renderUploadPanel();
  }
});

dom.btnClosePanel?.addEventListener('click', () => {
  const hasActive = state.uploadQueue.some(i => i.status === 'pending' || i.status === 'uploading' || i.status === 'paused');
  if (hasActive) {
    state.uploadPanelCollapsed = true;
    syncUploadPanelSummary();
    showToast('仍有文件正在后台上传，已收起队列至底部', 'info');
    return;
  }
  if (dom.uploadPanel) dom.uploadPanel.hidden = true;
});

window.addEventListener?.('beforeunload', e => {
  const hasActiveUploads = state.uploadQueue.some(i => i.status === 'uploading');
  if (hasActiveUploads) {
    e.preventDefault();
    e.returnValue = '';
  }
});
