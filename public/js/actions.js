/**
 * public/js/actions.js
 * 文件及文件夹批量操作：新建目录、批量下载、递归原子删除、重命名、目录树移动（含同名拦截）
 */

import {
  API,
  ZIP_CONFIRM_BYTES,
  ZIP_CONFIRM_FILES,
  ZIP_HARD_LIMIT_BYTES,
  ZIP_FETCH_CONCURRENCY,
  formatSize,
  formatDate,
  getFileName,
  getFileType,
  escapeHtml,
  renderSvgIcon,
  renderFileBadge,
  VENDOR_URLS,
  hasFullVirtualTree,
} from './config.js';
import { state, dom, openOverlayModal, closeOverlayModal, syncBodyScrollLock } from './state.js';
import { apiFetch, buildMediaUrl, downloadFile, showToast, showConfirm } from './api.js';
import {
  dirCache,
  getFolderStats,
  optimisticAddFolder,
  optimisticRemoveItems,
  optimisticMoveItems,
} from './cache.js';
import {
  formatFolderMeta,
  updateSelectionUI,
  updateRowsSelectionClass,
  clearSelection,
} from './ui.js';
import { loadScript } from './preview.js';

let actionNavHandlers = {
  onOpenFolder: () => {},
  onOpenPreview: () => {},
};

export function registerActionNavHandlers(handlers) {
  actionNavHandlers = { ...actionNavHandlers, ...handlers };
}

// ─── 新建文件夹 ────────────────────────────────────────────────────────────────
let isCreatingDir = false;

export function openMkdirModal() {
  dom.mkdirInput.value = '';
  dom.mkdirError.hidden = true;
  if (dom.btnMkdirSubmit) {
    dom.btnMkdirSubmit.disabled = false;
    dom.btnMkdirSubmit.textContent = '立即创建';
  }
  openOverlayModal(dom.mkdirModal);
  setTimeout(() => dom.mkdirInput.focus(), 80);
}

export function closeMkdirModal() {
  closeOverlayModal(dom.mkdirModal);
  dom.mkdirError.hidden = true;
}

dom.btnMkdir?.addEventListener('click', openMkdirModal);
dom.btnMkdirCancel?.addEventListener('click', closeMkdirModal);
dom.mkdirModal?.addEventListener('click', e => {
  if (e.target === dom.mkdirModal) closeMkdirModal();
});

dom.mkdirForm?.addEventListener('submit', async e => {
  e.preventDefault();
  if (isCreatingDir) return;
  const name = dom.mkdirInput.value.trim();
  if (!name || /[/\\:*?"<>|]/.test(name)) {
    dom.mkdirError.textContent = '文件夹名称不能为空，且不能包含 / \\ : * ? " < > | 等非法字符';
    dom.mkdirError.hidden = false;
    return;
  }

  const key = state.currentPrefix + name + '/';
  if (state.folders.includes(key)) {
    dom.mkdirError.textContent = '当前目录下已存在同名文件夹';
    dom.mkdirError.hidden = false;
    return;
  }

  dom.mkdirError.hidden = true;
  isCreatingDir = true;
  if (dom.btnMkdirSubmit) {
    dom.btnMkdirSubmit.disabled = true;
    dom.btnMkdirSubmit.textContent = '创建中...';
  }

  try {
    const res = await apiFetch(`${API.file}?key=${encodeURIComponent(key)}&action=mkdir`, {
      method: 'PUT',
    });
    if (res.ok) {
      closeMkdirModal();
      showToast('文件夹创建成功', 'success');
      optimisticAddFolder(key);
    } else {
      const data = await res.json().catch(() => ({}));
      dom.mkdirError.textContent = data.error || '创建失败';
      dom.mkdirError.hidden = false;
    }
  } catch (err) {
    dom.mkdirError.textContent = '网络错误：' + err.message;
    dom.mkdirError.hidden = false;
  } finally {
    isCreatingDir = false;
    if (dom.btnMkdirSubmit) {
      dom.btnMkdirSubmit.disabled = false;
      dom.btnMkdirSubmit.textContent = '立即创建';
    }
  }
});

// ─── 文件夹 & 混合选区浏览器端 ZIP 打包下载（复用本地 JSZip · STORE 极速打包） ───
const JSZIP_VENDOR_SRC = VENDOR_URLS.jszip;

let activeZipTask = null;

function sanitizeArchiveName(name) {
  const cleaned = String(name || '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim();
  return cleaned || 'folder';
}

function formatArchiveTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * 去除被父文件夹覆盖的子勾选项，防止打包重复文件或冗余递归扫描
 * @param {string[]} keys
 * @returns {string[]}
 */
export function deduplicateSelectedKeys(keys) {
  const unique = Array.from(new Set((keys || []).filter(Boolean)));
  const folders = unique.filter(k => k.endsWith('/')).sort((a, b) => a.length - b.length);
  return unique.filter(k => {
    for (const f of folders) {
      if (k !== f && k.startsWith(f)) return false;
    }
    return true;
  });
}

/**
 * 规划 ZIP 打包文件名、包内相对路径（保留层级）、空子目录与总字节数
 * @param {string[]} selectedKeys
 * @param {Array<{key:string,size?:number,uploaded?:string|null,etag?:string|null}>} sourceObjects
 * @param {string} currentPrefix
 */
export function planZipDownloadTargets(selectedKeys, sourceObjects, currentPrefix = '') {
  const effectiveSelected = deduplicateSelectedKeys(selectedKeys);
  const isSingleFolder = effectiveSelected.length === 1 && effectiveSelected[0].endsWith('/');

  let stripPrefix = '';
  if (isSingleFolder) {
    const folderKey = effectiveSelected[0];
    const parentEnd = folderKey.lastIndexOf('/', folderKey.length - 2);
    stripPrefix = parentEnd >= 0 ? folderKey.slice(0, parentEnd + 1) : '';
  } else if (currentPrefix && effectiveSelected.every(k => k.startsWith(currentPrefix))) {
    stripPrefix = currentPrefix;
  }

  const toRelPath = fullKey => {
    const raw = stripPrefix && fullKey.startsWith(stripPrefix)
      ? fullKey.slice(stripPrefix.length)
      : fullKey;
    return raw.replace(/^\/+/, '');
  };

  const fileMap = new Map();
  const emptyDirSet = new Set();
  const objList = Array.isArray(sourceObjects) ? sourceObjects : [];

  for (const sel of effectiveSelected) {
    if (sel.endsWith('/')) {
      for (const obj of objList) {
        if (!obj?.key || !obj.key.startsWith(sel)) continue;
        const isDirPlaceholder = obj.key.endsWith('/') && (Number(obj.size) || 0) === 0;
        const rel = toRelPath(obj.key);
        if (!rel) continue;
        if (isDirPlaceholder) {
          emptyDirSet.add(rel);
        } else if (!fileMap.has(obj.key)) {
          fileMap.set(obj.key, {
            key: obj.key,
            relPath: rel,
            size: Math.max(0, Number(obj.size) || 0),
            uploaded: obj.uploaded || null,
            etag: obj.etag || null,
          });
        }
      }
    } else {
      const matched = objList.find(o => o && o.key === sel);
      const rel = toRelPath(sel);
      if (rel && !fileMap.has(sel)) {
        fileMap.set(sel, {
          key: sel,
          relPath: rel,
          size: Math.max(0, Number(matched?.size) || 0),
          uploaded: matched?.uploaded || null,
          etag: matched?.etag || null,
        });
      }
    }
  }

  const files = Array.from(fileMap.values());
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const zipFileName = isSingleFolder
    ? `${sanitizeArchiveName(getFileName(effectiveSelected[0].slice(0, -1)))}.zip`
    : `R2云盘_打包下载_${formatArchiveTimestamp()}.zip`;

  return {
    zipFileName,
    files,
    emptyDirs: Array.from(emptyDirSet),
    totalBytes,
  };
}

function showZipPanel(title, totalFiles) {
  if (!dom.zipPanel) return;
  dom.zipPanel.hidden = false;
  if (dom.zipPanelTitle) dom.zipPanelTitle.textContent = title;
  if (dom.zipPanelBadge) dom.zipPanelBadge.textContent = `0/${totalFiles}`;
  if (dom.zipPanelStatus) dom.zipPanelStatus.textContent = '准备中...';
  if (dom.zipPanelPercent) dom.zipPanelPercent.textContent = '0%';
  if (dom.zipProgressFill) dom.zipProgressFill.style.width = '0%';
}

function updateZipPanel({ doneFiles, totalFiles, status, percent }) {
  if (!dom.zipPanel || dom.zipPanel.hidden) return;
  if (doneFiles != null && totalFiles != null && dom.zipPanelBadge) {
    dom.zipPanelBadge.textContent = `${doneFiles}/${totalFiles}`;
  }
  if (status != null && dom.zipPanelStatus) {
    dom.zipPanelStatus.textContent = status;
  }
  if (percent != null) {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (dom.zipPanelPercent) dom.zipPanelPercent.textContent = `${clamped}%`;
    if (dom.zipProgressFill) dom.zipProgressFill.style.width = `${clamped}%`;
  }
}

function hideZipPanel() {
  if (dom.zipPanel) dom.zipPanel.hidden = true;
}

export function abortActiveZipDownload(notify = false) {
  if (!activeZipTask) return;
  const task = activeZipTask;
  task.cancelled = true;
  activeZipTask = null;
  try {
    task.controller.abort();
  } catch (_) {}
  hideZipPanel();
  if (notify) {
    showToast('已取消打包下载', 'info');
  }
}

dom.btnZipCancel?.addEventListener('click', () => abortActiveZipDownload(true));

async function resolveObjectsForZip(selectedKeys, signal) {
  if (state.isVirtualTree && Array.isArray(state.allObjects)) {
    return { objects: state.allObjects, truncated: false };
  }

  const effectiveSelected = deduplicateSelectedKeys(selectedKeys);
  const objects = [...state.files];
  let truncated = false;

  for (const key of effectiveSelected) {
    if (!key.endsWith('/')) continue;
    const res = await apiFetch(`${API.files}?prefix=${encodeURIComponent(key)}&recursive=1`, { signal });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `扫描文件夹「${getFileName(key.slice(0, -1))}」失败`);
    }
    const data = await res.json();
    if (Array.isArray(data.files)) {
      objects.push(...data.files);
    }
    if (Array.isArray(data.emptyDirs)) {
      for (const dirKey of data.emptyDirs) {
        objects.push({ key: dirKey, size: 0, uploaded: null, etag: null });
      }
    }
    if (data.truncated) truncated = true;
  }

  return { objects, truncated };
}

async function fetchFileBytesWithProgress(file, signal, onBytesDelta) {
  const url = buildMediaUrl(file.key, file.etag || file.uploaded);
  const res = await fetch(url, { credentials: 'same-origin', signal });
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error('会话已过期，请重新登录');
  }
  if (!res.ok) {
    throw new Error(`下载「${getFileName(file.key)}」失败 (HTTP ${res.status})`);
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > 0) onBytesDelta(buf.byteLength);
    return new Uint8Array(buf);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let totalLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      totalLength += value.byteLength;
      onBytesDelta(value.byteLength);
    }
  }

  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function triggerBlobDownload(blob, fileName) {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    try { URL.revokeObjectURL(blobUrl); } catch (_) {}
  }, 60000);
}

export async function downloadSelectionAsZip(selectedKeys) {
  if (activeZipTask) {
    showToast('已有打包下载任务进行中，请等待完成或先取消', 'warning');
    return;
  }

  const controller = new AbortController();
  const task = { controller, cancelled: false };
  activeZipTask = task;

  try {
    if (!state.isVirtualTree || !Array.isArray(state.allObjects)) {
      showZipPanel('正在扫描目录...', 0);
      updateZipPanel({ status: '正在递归获取子文件列表...', percent: 0 });
    }

    const { objects, truncated } = await resolveObjectsForZip(selectedKeys, controller.signal);
    if (task.cancelled || controller.signal.aborted) return;

    const plan = planZipDownloadTargets(selectedKeys, objects, state.currentPrefix);
    if (plan.files.length === 0) {
      showToast('所选文件夹为空，没有可下载的文件', 'warning');
      return;
    }

    if (plan.totalBytes > ZIP_HARD_LIMIT_BYTES) {
      showToast(
        `待打包内容共 ${formatSize(plan.totalBytes)}，超过浏览器单次打包上限（${formatSize(ZIP_HARD_LIMIT_BYTES)}），请进入子目录分批或单文件下载`,
        'error',
        5000
      );
      return;
    }

    if (plan.totalBytes > ZIP_CONFIRM_BYTES || plan.files.length > ZIP_CONFIRM_FILES) {
      if (activeZipTask === task) hideZipPanel();
      const ok = await showConfirm(
        '确认打包下载',
        `即将打包 ${plan.files.length} 个文件（共 ${formatSize(plan.totalBytes)}）为「${plan.zipFileName}」。打包过程会在浏览器内存中缓存文件并依次拉取，确定继续吗？`,
        { okText: '继续打包', variant: 'primary' }
      );
      if (!ok || task.cancelled || controller.signal.aborted) return;
    }

    if (truncated) {
      showToast('目录文件数超过单次扫描上限，本次将打包已扫描到的文件', 'warning', 4500);
    }

    showZipPanel(`打包 ${plan.zipFileName}`, plan.files.length);
    updateZipPanel({ doneFiles: 0, totalFiles: plan.files.length, status: '正在加载打包引擎...', percent: 0 });

    if (!window.JSZip) {
      await loadScript(JSZIP_VENDOR_SRC);
    }
    if (task.cancelled || controller.signal.aborted) return;
    if (!window.JSZip) {
      throw new Error('本地 JSZip 打包库加载失败');
    }

    const zip = new window.JSZip();
    for (const dirRel of plan.emptyDirs) {
      zip.folder(dirRel);
    }

    const totalFiles = plan.files.length;
    const totalBytes = Math.max(1, plan.totalBytes);
    let completedFiles = 0;
    let loadedBytes = 0;
    let nextIdx = 0;
    let lastUiUpdate = 0;

    const flushProgress = (currentFileName, force = false) => {
      if (activeZipTask !== task) return;
      const now = Date.now();
      if (!force && now - lastUiUpdate < 80) return;
      lastUiUpdate = now;
      const fetchPct = plan.totalBytes > 0
        ? (loadedBytes / totalBytes) * 90
        : (completedFiles / totalFiles) * 90;
      updateZipPanel({
        doneFiles: completedFiles,
        totalFiles,
        status: `正在拉取 ${currentFileName}（${formatSize(loadedBytes)} / ${formatSize(plan.totalBytes)}）`,
        percent: Math.min(90, fetchPct),
      });
    };

    const worker = async () => {
      while (nextIdx < totalFiles) {
        if (task.cancelled || controller.signal.aborted) return;
        const idx = nextIdx++;
        const file = plan.files[idx];
        const displayName = getFileName(file.key);
        flushProgress(displayName, completedFiles === 0);

        const bytes = await fetchFileBytesWithProgress(file, controller.signal, delta => {
          loadedBytes += delta;
          flushProgress(displayName, false);
        });
        if (task.cancelled || controller.signal.aborted) return;

        const fileDate = file.uploaded ? new Date(file.uploaded) : new Date();
        zip.file(file.relPath, bytes, {
          binary: true,
          date: Number.isNaN(fileDate.getTime()) ? new Date() : fileDate,
        });
        completedFiles++;
        flushProgress(displayName, true);
      }
    };

    const workerCount = Math.min(ZIP_FETCH_CONCURRENCY, totalFiles);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (task.cancelled || controller.signal.aborted) return;

    updateZipPanel({
      doneFiles: totalFiles,
      totalFiles,
      status: '正在生成 ZIP 压缩包...',
      percent: 92,
    });

    const zipBlob = await zip.generateAsync(
      { type: 'blob', compression: 'STORE' },
      meta => {
        if (task.cancelled || controller.signal.aborted || activeZipTask !== task) return;
        const pct = 90 + (meta.percent || 0) * 0.1;
        updateZipPanel({
          doneFiles: totalFiles,
          totalFiles,
          status: '正在生成 ZIP 压缩包...',
          percent: pct,
        });
      }
    );

    if (task.cancelled || controller.signal.aborted) return;

    updateZipPanel({
      doneFiles: totalFiles,
      totalFiles,
      status: '打包完成，已开始下载',
      percent: 100,
    });

    triggerBlobDownload(zipBlob, plan.zipFileName);
    showToast(`已生成 ${plan.zipFileName}（${totalFiles} 个文件，${formatSize(plan.totalBytes)}）`, 'success', 4000);
  } catch (err) {
    // 任一文件拉取异常时立即中止其余兄弟并发请求，防止后台泄漏流量与读取额度
    try { controller.abort(); } catch (_) {}
    if (task.cancelled || err?.name === 'AbortError') {
      return;
    }
    showToast('打包下载失败：' + (err?.message || '未知错误'), 'error', 4500);
  } finally {
    try { controller.abort(); } catch (_) {}
    // 仅在仍为当前活跃任务时收尾隐藏面板，避免旧任务异步结束误关新启动的任务进度卡
    if (activeZipTask === task) {
      activeZipTask = null;
      hideZipPanel();
    }
  }
}

// ─── 批量下载 & 递归批量删除（浮动操作条与行内操作共用） ─────────────────────────
function triggerBatchDownload() {
  if (state.selectedKeys.size === 0) return;

  const selected = Array.from(state.selectedKeys);
  const hasFolder = selected.some(k => k.endsWith('/'));
  if (hasFolder) {
    downloadSelectionAsZip(selected);
    return;
  }

  showToast(`正在开始下载 ${selected.length} 个文件...`, 'info');
  selected.forEach((key, index) => {
    setTimeout(() => {
      downloadFile(key);
    }, index * 200);
  });
}

let isDeletingBatch = false;

export async function deleteSelected() {
  if (isDeletingBatch) return;
  const count = state.selectedKeys.size;
  if (count === 0) return;

  const selected = Array.from(state.selectedKeys);
  const expandedKeySet = new Set(selected);
  let subItemCount = 0;

  if (hasFullVirtualTree(state)) {
    for (const selKey of selected) {
      if (selKey.endsWith('/')) {
        for (const obj of state.allObjects) {
          if (obj.key.startsWith(selKey) && obj.key !== selKey) {
            if (!expandedKeySet.has(obj.key)) {
              subItemCount++;
            }
            expandedKeySet.add(obj.key);
          }
        }
      }
    }
  }

  const confirmMsg = subItemCount > 0
    ? `确定要删除已选中的 ${count} 个项目吗？（其中包含文件夹内的 ${subItemCount} 个子文件/对象，将一并彻底删除，此操作不可撤销）`
    : `确定要删除已选中的 ${count} 个项目吗？此操作无法撤销。`;

  const confirmed = await showConfirm('确认删除', confirmMsg);
  if (!confirmed) return;

  const allKeysToDelete = Array.from(expandedKeySet);
  isDeletingBatch = true;
  if (dom.btnBatchDelete) dom.btnBatchDelete.disabled = true;
  showToast(`正在删除 ${allKeysToDelete.length} 个对象...`, 'info');

  try {
    const BATCH_LIMIT = 1000;
    let totalDeleted = 0;

    for (let i = 0; i < allKeysToDelete.length; i += BATCH_LIMIT) {
      const chunk = allKeysToDelete.slice(i, i + BATCH_LIMIT);
      const res = await apiFetch(`${API.file}?action=batchDelete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keys: chunk,
          expandFolders: !hasFullVirtualTree(state),
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || '批量删除失败');
      }
      const data = await res.json().catch(() => ({}));
      totalDeleted += (data.deletedCount || chunk.length);
    }

    showToast(`成功删除 ${totalDeleted} 个对象`, 'success');
    optimisticRemoveItems(allKeysToDelete);
  } catch (err) {
    showToast('批量删除异常：' + err.message, 'error');
  } finally {
    isDeletingBatch = false;
    updateSelectionUI();
  }
}

dom.btnBatchDownload?.addEventListener('click', triggerBatchDownload);
dom.btnBatchDelete?.addEventListener('click', deleteSelected);
dom.btnSelectionClear?.addEventListener('click', clearSelection);

// ─── 文件与文件夹重命名系统 ──────────────────────────────────────────────────
const MOVE_BATCH_SIZE = 12; // 12 × 3 + 1 = 37，留足余量低于 Cloudflare Workers Free 50 子请求上限

async function executeChunkedMove(items, defaultError = '移动失败') {
  const allResults = [];
  let movedCount = 0;

  for (let i = 0; i < items.length; i += MOVE_BATCH_SIZE) {
    const chunk = items.slice(i, i + MOVE_BATCH_SIZE);
    const res = await apiFetch(`${API.file}?action=move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: chunk }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      if (movedCount === 0) {
        throw new Error(data.error || defaultError);
      }
      chunk.forEach(item => {
        allResults.push({ from: item.from, to: item.to, success: false, error: data.error || defaultError });
      });
      continue;
    }
    const batchResults = Array.isArray(data.results) ? data.results : [];
    allResults.push(...batchResults);
    movedCount += batchResults.filter(r => r.success).length;
  }

  return { results: allResults, movedCount };
}

let currentRenamingKey = null;

export function openRenameModal() {
  if (state.selectedKeys.size !== 1) return;
  const key = Array.from(state.selectedKeys)[0];
  currentRenamingKey = key;
  const isFolder = key.endsWith('/');
  const curName = isFolder ? getFileName(key.slice(0, -1)) : getFileName(key);

  dom.renameTitle.textContent = isFolder ? '重命名文件夹' : '重命名文件';
  dom.renameInput.value = curName;
  dom.renameError.hidden = true;
  openOverlayModal(dom.renameModal);

  setTimeout(() => {
    dom.renameInput.focus();
    if (!isFolder && curName.includes('.')) {
      const dotIdx = curName.lastIndexOf('.');
      dom.renameInput.setSelectionRange(0, dotIdx);
    } else {
      dom.renameInput.select();
    }
  }, 50);
}

export function closeRenameModal() {
  closeOverlayModal(dom.renameModal);
  currentRenamingKey = null;
  dom.renameError.hidden = true;
}

async function submitRename(e) {
  if (e) e.preventDefault();
  if (!currentRenamingKey) return;

  const key = currentRenamingKey;
  const isFolder = key.endsWith('/');
  const curName = isFolder ? getFileName(key.slice(0, -1)) : getFileName(key);
  const newName = dom.renameInput.value.trim();

  if (!newName) {
    dom.renameError.textContent = '名称不能为空';
    dom.renameError.hidden = false;
    return;
  }
  if (/[/\\:*?"<>|]/.test(newName)) {
    dom.renameError.textContent = '名称不能包含 / \\ : * ? " < > | 等非法字符';
    dom.renameError.hidden = false;
    return;
  }
  if (newName === curName) {
    closeRenameModal();
    return;
  }

  let toKey = '';
  let items = [];
  const hasFullTree = hasFullVirtualTree(state);
  if (isFolder) {
    const parentPrefix = key.slice(0, key.lastIndexOf('/', key.length - 2) + 1);
    toKey = parentPrefix + newName + '/';

    if (state.folders.includes(toKey)) {
      dom.renameError.textContent = '当前目录下已存在同名文件夹';
      dom.renameError.hidden = false;
      return;
    }

    if (hasFullTree) {
      items = state.allObjects
        .filter(o => o.key.startsWith(key))
        .map(o => ({ from: o.key, to: toKey + o.key.slice(key.length) }));
    }
    if (items.length === 0) {
      items = [{ from: key, to: toKey, expandFolder: !hasFullTree }];
    }
  } else {
    const parentPrefix = key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : '';
    toKey = parentPrefix + newName;

    const exists = hasFullTree
      ? state.allObjects.some(o => o.key === toKey)
      : state.files.some(f => f.key === toKey);
    if (exists) {
      dom.renameError.textContent = '当前目录下已存在同名文件';
      dom.renameError.hidden = false;
      return;
    }

    items = [{ from: key, to: toKey }];
  }

  dom.btnRenameSubmit.disabled = true;
  dom.btnRenameSubmit.textContent = '重命名中...';

  try {
    const { results } = await executeChunkedMove(items, '重命名失败');
    const failedResults = results.filter(r => !r.success);
    const succeededResults = results.filter(r => r.success);

    if (failedResults.length === 0) {
      optimisticMoveItems([{ from: key, to: toKey, isFolder }]);
      showToast('重命名成功', 'success');
    } else {
      const exactMappings = succeededResults
        .filter(r => r.from && r.to)
        .map(r => ({ from: r.from, to: r.to, isFolder: r.from.endsWith('/'), exactOnly: true }));
      if (exactMappings.length > 0) {
        optimisticMoveItems(exactMappings);
      }
      showToast(`部分项目重命名失败（成功 ${succeededResults.length} 项，失败 ${failedResults.length} 项）`, 'warning');
    }
    closeRenameModal();
  } catch (err) {
    dom.renameError.textContent = err.message;
    dom.renameError.hidden = false;
  } finally {
    dom.btnRenameSubmit.disabled = false;
    dom.btnRenameSubmit.textContent = '确认修改';
  }
}

dom.btnBatchRename?.addEventListener('click', openRenameModal);
dom.btnRenameCancel?.addEventListener('click', closeRenameModal);
dom.renameForm?.addEventListener('submit', submitRename);
dom.renameModal?.addEventListener('click', e => {
  if (e.target === dom.renameModal) closeRenameModal();
});

// ─── 文件与文件夹移动系统 (含同名冲突零成本拦截) ─────────────────────────────
let selectedMoveDest = null;

function getAllFolderPaths() {
  const folders = new Set();
  folders.add('');
  if (hasFullVirtualTree(state)) {
    for (const obj of state.allObjects) {
      const parts = obj.key.split('/');
      let cur = '';
      const limit = parts.length - 1;
      for (let i = 0; i < limit; i++) {
        cur += parts[i] + '/';
        folders.add(cur);
      }
    }
  }
  for (const [pfx, cached] of dirCache.entries()) {
    if (pfx) folders.add(pfx);
    (cached.folders || []).forEach(f => folders.add(f.endsWith('/') ? f : f + '/'));
  }
  state.folders.forEach(f => {
    folders.add(f.endsWith('/') ? f : f + '/');
  });
  return Array.from(folders).sort();
}

function checkTargetExists(toKey, isFolder, destPrefix) {
  if (hasFullVirtualTree(state)) {
    if (isFolder) {
      return state.allObjects.some(o => o.key === toKey || o.key.startsWith(toKey));
    }
    return state.allObjects.some(o => o.key === toKey);
  }
  const cached = dirCache.get(destPrefix);
  if (cached) {
    if (isFolder) {
      return (cached.folders || []).includes(toKey);
    }
    return (cached.files || []).some(f => f.key === toKey);
  }
  return false;
}

export function openMoveModal() {
  if (state.selectedKeys.size === 0) return;
  const selected = Array.from(state.selectedKeys);
  selectedMoveDest = null;

  dom.moveSubtitle.textContent = `将移动选中的 ${selected.length} 个项目至目标目录`;

  let totalFiles = 0;
  const hasFullTree = hasFullVirtualTree(state);
  selected.forEach(k => {
    if (k.endsWith('/')) {
      if (hasFullTree) {
        const countInFolder = state.allObjects.filter(o => o.key.startsWith(k)).length;
        totalFiles += Math.max(1, countInFolder);
      } else {
        totalFiles += 1;
      }
    } else {
      totalFiles += 1;
    }
  });

  dom.moveQuotaTip.innerHTML = hasFullTree
    ? `💡 该操作将移动 ${totalFiles} 个对象（预计消耗 ${totalFiles} 次写入与约 ${totalFiles * 2} 次读取，额外 List 扫描为 0）`
    : `💡 当前处于大桶降级模式，移动文件夹时后端将按前缀展开（受单次 500 项限制）`;

  const allFolders = getAllFolderPaths();
  let treeHtml = '';

  const firstParent = selected[0].endsWith('/')
    ? selected[0].slice(0, selected[0].lastIndexOf('/', selected[0].length - 2) + 1)
    : (selected[0].includes('/') ? selected[0].slice(0, selected[0].lastIndexOf('/') + 1) : '');
  const allSameParent = selected.every(k => {
    const p = k.endsWith('/')
      ? k.slice(0, k.lastIndexOf('/', k.length - 2) + 1)
      : (k.includes('/') ? k.slice(0, k.lastIndexOf('/') + 1) : '');
    return p === firstParent;
  });

  allFolders.forEach(f => {
    const isRoot = f === '';
    const depth = isRoot ? 0 : f.split('/').filter(Boolean).length;
    const displayName = isRoot ? '根目录 /' : getFileName(f.slice(0, -1));
    const padLeft = 12 + depth * 16;

    const isCurrent = allSameParent && f === firstParent;
    let isSelfOrChild = false;
    for (const sel of selected) {
      if (sel.endsWith('/') && (f === sel || f.startsWith(sel))) {
        isSelfOrChild = true;
        break;
      }
    }

    const disabled = isCurrent || isSelfOrChild;
    const badge = isCurrent ? ' (当前目录)' : (isSelfOrChild ? ' (不可移入自身)' : '');

    treeHtml += `
      <div class="move-tree-item ${disabled ? 'disabled' : ''}" data-path="${escapeHtml(f)}" style="padding-left:${padLeft}px">
        ${renderSvgIcon('folder', 16)}
        <span>${escapeHtml(displayName)}</span>
        <span class="move-tree-badge">${badge}</span>
      </div>`;
  });

  dom.moveFolderTree.innerHTML = treeHtml;
  dom.btnMoveConfirm.disabled = true;
  openOverlayModal(dom.moveModal);

  dom.moveFolderTree.querySelectorAll('.move-tree-item:not(.disabled)').forEach(el => {
    el.addEventListener('click', () => {
      dom.moveFolderTree.querySelectorAll('.move-tree-item').forEach(i => i.classList.remove('selected'));
      el.classList.add('selected');
      selectedMoveDest = el.dataset.path;
      dom.btnMoveConfirm.disabled = false;
    });
  });
}

export function closeMoveModal() {
  closeOverlayModal(dom.moveModal);
  selectedMoveDest = null;
}

async function submitMove() {
  if (selectedMoveDest === null || state.selectedKeys.size === 0) return;
  const destPrefix = selectedMoveDest;
  const selected = Array.from(state.selectedKeys);

  const items = [];
  const mappings = [];
  const hasFullTree = hasFullVirtualTree(state);

  for (const k of selected) {
    const isFolder = k.endsWith('/');
    if (isFolder) {
      const folderDisplay = getFileName(k.slice(0, -1));
      const folderName = folderDisplay + '/';
      const toKey = destPrefix + folderName;

      if (checkTargetExists(toKey, true, destPrefix)) {
        showToast(`目标目录已存在同名文件夹 "${folderDisplay}"，已取消移动以避免覆盖`, 'error');
        return;
      }

      mappings.push({ from: k, to: toKey, isFolder: true });

      if (hasFullTree) {
        const subObjs = state.allObjects.filter(o => o.key.startsWith(k));
        subObjs.forEach(o => {
          items.push({ from: o.key, to: toKey + o.key.slice(k.length) });
        });
      }
      if (!items.some(i => i.from.startsWith(k))) {
        items.push({ from: k, to: toKey, expandFolder: !hasFullTree });
      }
    } else {
      const fileName = getFileName(k);
      const toKey = destPrefix + fileName;

      if (checkTargetExists(toKey, false, destPrefix)) {
        showToast(`目标目录已存在同名文件 "${fileName}"，已取消移动以避免覆盖`, 'error');
        return;
      }

      mappings.push({ from: k, to: toKey, isFolder: false });
      items.push({ from: k, to: toKey });
    }
  }

  dom.btnMoveConfirm.disabled = true;
  dom.btnMoveConfirm.textContent = '移动中...';

  try {
    const { results } = await executeChunkedMove(items, '移动失败');

    const failedResults = results.filter(r => !r.success);
    const succeededResults = results.filter(r => r.success);

    if (failedResults.length === 0) {
      if (mappings.length > 0) {
        optimisticMoveItems(mappings);
      }
      showToast(`成功移动 ${mappings.length} 个项目`, 'success');
    } else {
      // 存在部分失败（如目录内某子文件冲突）时，按后端逐对象成功明细精确更新，避免误移失败子文件
      const exactMappings = succeededResults
        .filter(r => r.from && r.to)
        .map(r => ({ from: r.from, to: r.to, isFolder: r.from.endsWith('/'), exactOnly: true }));
      if (exactMappings.length > 0) {
        optimisticMoveItems(exactMappings);
      }
      showToast(`部分项目移动失败（成功 ${succeededResults.length} 项，失败 ${failedResults.length} 项）`, 'warning');
    }
    closeMoveModal();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    dom.btnMoveConfirm.disabled = false;
    dom.btnMoveConfirm.textContent = '确认移动';
  }
}

dom.btnBatchMove?.addEventListener('click', openMoveModal);
dom.btnMoveCancel?.addEventListener('click', closeMoveModal);
dom.btnMoveConfirm?.addEventListener('click', submitMove);
dom.moveModal?.addEventListener('click', e => {
  if (e.target === dom.moveModal) closeMoveModal();
});

// ─── 单项操作路由（桌面 Hover 快捷按钮 & 手机 Bottom Sheet 共用） ─────────────
function findItemEntry(key, providedEntry) {
  if (providedEntry) return providedEntry;
  if (key.endsWith('/')) return { isFolder: true, key, file: null };
  const file = state.files.find(f => f.key === key)
    || (Array.isArray(state.allObjects) ? state.allObjects.find(o => o.key === key) : null);
  return { isFolder: false, key, file };
}

export async function runSingleItemAction(action, key, providedEntry = null) {
  const entry = findItemEntry(key, providedEntry);
  switch (action) {
    case 'preview':
      if (entry.isFolder) {
        actionNavHandlers.onOpenFolder(entry.key);
      } else if (entry.file) {
        actionNavHandlers.onOpenPreview(entry.file);
      }
      break;
    case 'download':
      if (entry.isFolder) {
        downloadSelectionAsZip([entry.key]);
      } else {
        downloadFile(entry.key);
      }
      break;
    case 'rename':
      state.selectedKeys = new Set([entry.key]);
      updateSelectionUI();
      updateRowsSelectionClass();
      openRenameModal();
      break;
    case 'move':
      state.selectedKeys = new Set([entry.key]);
      updateSelectionUI();
      updateRowsSelectionClass();
      openMoveModal();
      break;
    case 'delete':
      state.selectedKeys = new Set([entry.key]);
      updateSelectionUI();
      updateRowsSelectionClass();
      await deleteSelected();
      break;
    default:
      break;
  }
}

// ─── 手机端 FAB 与快捷菜单 ─────────────────────────────────────────────────────
export function isFabMenuOpen() {
  return Boolean(dom.fabMenu && !dom.fabMenu.hidden);
}

export function openFabMenu() {
  if (!dom.fabMenu || !dom.fabBackdrop) return;
  dom.fabBackdrop.hidden = false;
  dom.fabMenu.hidden = false;
  requestAnimationFrame(() => {
    dom.fabBackdrop.classList.add('is-open');
    dom.fabMenu.classList.add('is-open');
    syncBodyScrollLock();
  });
  dom.fabAdd?.classList.add('is-open');
  dom.fabAdd?.setAttribute('aria-expanded', 'true');
  syncBodyScrollLock();
}

export function closeFabMenu() {
  if (!dom.fabMenu || !dom.fabBackdrop) return;
  dom.fabBackdrop.classList.remove('is-open');
  dom.fabMenu.classList.remove('is-open');
  dom.fabAdd?.classList.remove('is-open');
  dom.fabAdd?.setAttribute('aria-expanded', 'false');
  syncBodyScrollLock();
  setTimeout(() => {
    if (!dom.fabMenu.classList.contains('is-open')) {
      dom.fabMenu.hidden = true;
      dom.fabBackdrop.hidden = true;
    }
  }, 200);
}

dom.fabAdd?.addEventListener('click', () => {
  if (isFabMenuOpen()) closeFabMenu();
  else openFabMenu();
});
dom.fabBackdrop?.addEventListener('click', closeFabMenu);
dom.fabBtnUpload?.addEventListener('click', () => {
  closeFabMenu();
  dom.fileInput?.click();
});
dom.fabBtnMkdir?.addEventListener('click', () => {
  closeFabMenu();
  openMkdirModal();
});

// ─── 手机端单项 Bottom Sheet ──────────────────────────────────────────────────
export function isRowSheetOpen() {
  return Boolean(dom.rowSheet && !dom.rowSheet.hidden);
}

export function openRowSheet(entry) {
  if (!dom.rowSheet || !dom.rowSheetBackdrop || !entry) return;
  state.activeSheetItem = entry;

  const isFolder = entry.isFolder;
  const type = isFolder ? 'folder' : getFileType(entry.key);
  const name = isFolder ? getFileName(entry.key.slice(0, -1)) : getFileName(entry.key);

  if (dom.rowSheetIcon) {
    dom.rowSheetIcon.innerHTML = renderFileBadge(type, 'md');
  }
  if (dom.rowSheetName) {
    dom.rowSheetName.textContent = name;
  }
  if (dom.rowSheetMeta) {
    dom.rowSheetMeta.textContent = isFolder
      ? formatFolderMeta(getFolderStats(entry.key)).listSubText
      : `${formatSize(entry.file?.size)} · ${formatDate(entry.file?.uploaded)}`;
  }
  if (dom.sheetBtnDownload) {
    dom.sheetBtnDownload.hidden = false;
    const dlLabel = dom.sheetBtnDownload.querySelector('span');
    if (dlLabel) {
      dlLabel.textContent = isFolder ? '打包下载 (.zip)' : '下载';
    }
  }
  const previewLabel = dom.sheetBtnPreview?.querySelector('span');
  if (previewLabel) {
    previewLabel.textContent = isFolder ? '打开文件夹' : '预览文件';
  }

  dom.rowSheetBackdrop.hidden = false;
  dom.rowSheet.hidden = false;
  requestAnimationFrame(() => {
    dom.rowSheetBackdrop.classList.add('is-open');
    dom.rowSheet.classList.add('is-open');
    syncBodyScrollLock();
  });
  syncBodyScrollLock();
}

export function closeRowSheet() {
  if (!dom.rowSheet || !dom.rowSheetBackdrop) return;
  dom.rowSheetBackdrop.classList.remove('is-open');
  dom.rowSheet.classList.remove('is-open');
  state.activeSheetItem = null;
  syncBodyScrollLock();
  setTimeout(() => {
    if (!dom.rowSheet.classList.contains('is-open')) {
      dom.rowSheet.hidden = true;
      dom.rowSheetBackdrop.hidden = true;
    }
  }, 240);
}

dom.rowSheetBackdrop?.addEventListener('click', closeRowSheet);
dom.btnRowSheetCancel?.addEventListener('click', closeRowSheet);
dom.rowSheet?.addEventListener('click', e => {
  const btn = e.target.closest('[data-sheet-action]');
  if (!btn) return;
  const action = btn.dataset.sheetAction;
  const entry = state.activeSheetItem;
  closeRowSheet();
  if (entry) {
    runSingleItemAction(action, entry.key, entry);
  }
});
