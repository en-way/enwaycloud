/**
 * public/js/upload.js
 * 文件上传队列编排：<= 50 MB 自动 SHA-256 秒传去重、同名覆盖确认、拖拽/粘贴上传、401 暂停恢复与队列面板
 */

import {
  API,
  MULTIPART_THRESHOLD,
  MAX_CONCURRENT_FILES,
  STORAGE_MULTIPART_KEY,
  formatSize,
  getFileType,
  uid,
  escapeHtml,
  renderSvgIcon,
  hasFullVirtualTree,
} from './config.js?v=20270102_01';
import { state, dom, $, isModalVisible } from './state.js?v=20270102_01';
import { apiFetch, showToast, showConfirm } from './api.js?v=20270102_01';
import { optimisticAddFile } from './cache.js?v=20270102_01';
import {
  DEDUP_HASH_MAX_BYTES,
  computeFileSha256,
  tryInstantUpload,
} from './upload/hash.js?v=20270102_01';
import {
  validateUploadKey,
  normalizeUploadRelativePath,
  buildPasteFileName,
  collectDroppedEntries,
} from './upload/paths.js?v=20270102_01';
import {
  buildResumeFingerprint,
  pruneMultipartResumeMap,
  loadMultipartResumeMap,
  saveMultipartResumeEntry,
  removeMultipartResumeEntry,
} from './upload/resume.js?v=20270102_01';
import {
  uploadSimple,
  uploadMultipart,
} from './upload/transport.js?v=20270102_01';

export {
  DEDUP_HASH_MAX_BYTES,
  computeFileSha256,
  tryInstantUpload,
  validateUploadKey,
  normalizeUploadRelativePath,
  buildPasteFileName,
  collectDroppedEntries,
  buildResumeFingerprint,
  pruneMultipartResumeMap,
  loadMultipartResumeMap,
  saveMultipartResumeEntry,
  removeMultipartResumeEntry,
};

let queuePausedForAuth = false;
let uploadAuthEpoch = 0;

function getQueueItemKey(item) {
  return (item.targetPrefix ?? state.currentPrefix) + (item.relativePath || item.name);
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

// ─── 拖拽与剪贴板粘贴 ──────────────────────────────────────────────────────────
let dragCounter = 0;
function resetDragOverlay() {
  dragCounter = 0;
  if (dom.dropOverlay) dom.dropOverlay.hidden = true;
}

document.addEventListener?.('dragenter', e => {
  if (dom.loginModal?.hidden === false) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragCounter++;
  if (dom.dropOverlay) dom.dropOverlay.hidden = false;
});

document.addEventListener?.('dragleave', e => {
  if (e.dataTransfer?.types && !e.dataTransfer.types.includes('Files')) return;
  dragCounter--;
  if (dragCounter <= 0) resetDragOverlay();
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
  const entries = rawFiles.map(file => ({
    file,
    relativePath: buildPasteFileName(file, now, usedNames),
  }));
  showToast(`已从剪贴板添加 ${entries.length} 个文件`, 'info', 2500);
  enqueueFiles(entries);
});

// ─── 会话事件响应 ──────────────────────────────────────────────────────────────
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
    if (entry?.key && entry?.uploadId) tryAbort(entry.key, entry.uploadId);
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

// ─── 队列渲染与编排 ────────────────────────────────────────────────────────────
function getStatusText(item) {
  if (item.status === 'uploading' && item.phase === 'hashing') {
    return '校验秒传...';
  }
  if (item.status === 'done' && item.instantHit) {
    return '秒传完成 ⚡';
  }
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
    if (seenBatchKeys.has(check.key)) continue;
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
    if (confirmEpoch !== uploadAuthEpoch || dom.app?.hidden) return;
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
    phase:          'idle',
    instantHit:     false,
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
  if (queuePausedForAuth) queuePausedForAuth = false;
  item.status = 'pending';
  item.phase = 'idle';
  item.instantHit = false;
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
    let sha256 = null;
    if (item.size <= DEDUP_HASH_MAX_BYTES) {
      const hashAbort = new AbortController();
      item.phase = 'hashing';
      item.abort = () => hashAbort.abort();
      updateUploadItemUI(item);

      sha256 = await computeFileSha256(item.file, hashAbort.signal);
      if (item.status === 'canceled' || item.status === 'paused') return;

      if (sha256) {
        const instantRes = await tryInstantUpload(key, sha256, item.size, hashAbort.signal);
        if (item.status === 'canceled' || item.status === 'paused') return;
        if (instantRes.hit) {
          item.phase = 'done';
          item.instantHit = true;
          item.status = 'done';
          item.progress = 100;
          showToast(`${item.name} 秒传成功 ⚡`, 'success');
          optimisticAddFile(instantRes.key || key, item.size, item.file.type, instantRes.etag || null);
          return;
        }
      }
    }

    item.phase = 'uploading';
    updateUploadItemUI(item);
    const result = item.size >= MULTIPART_THRESHOLD
      ? await uploadMultipart(item, key, sha256, {
          onUpdateUI: updateUploadItemUI,
          hasOtherActiveWithFingerprint: hasOtherActiveItemWithFingerprint,
        })
      : await uploadSimple(item, key, sha256, updateUploadItemUI);
    if (item.status === 'canceled' || item.status === 'paused') return;
    item.phase = 'done';
    item.status = 'done';
    item.progress = 100;
    showToast(result?.deduped ? `${item.name} 上传成功（去重复用）` : `${item.name} 上传成功`, 'success');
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
