/**
 * public/js/actions.js
 * 文件及文件夹操作协调模块：新建目录、批量下载（≥3 文件自动打包 ZIP）、递归原子删除、VFS 瞬时重命名与单项操作路由
 */

import {
  API,
  getFileName,
  hasFullVirtualTree,
} from './config.js?v=20270102_02';
import { state, dom, openOverlayModal, closeOverlayModal } from './state.js?v=20270102_02';
import { apiFetch, downloadFile, showToast, showConfirm } from './api.js?v=20270102_02';
import {
  getFolderStats,
  optimisticAddFolder,
  optimisticRemoveItems,
  optimisticMoveItems,
} from './cache.js?v=20270102_02';
import {
  updateSelectionUI,
  clearSelection,
} from './ui.js?v=20270102_02';
import {
  deduplicateSelectedKeys,
  planZipDownloadTargets,
  downloadSelectionAsZip,
  abortActiveZipDownload,
} from './actions/zip.js?v=20270102_02';
import {
  registerMobileActionHandlers,
  isFabMenuOpen,
  openFabMenu,
  closeFabMenu,
  isRowSheetOpen,
  openRowSheet,
  closeRowSheet,
} from './actions/mobile.js?v=20270102_02';
import {
  openShareModal,
  closeShareModal,
} from './actions/share.js?v=20270102_02';
import {
  openShareManagerModal,
  closeShareManagerModal,
  refreshShareBadge,
  registerShareManagerHandlers,
} from './actions/share-manager.js?v=20270102_02';
import {
  loadFileMetaMap,
  toggleFileStar,
  openNoteModal,
  closeNoteModal,
  moveFileMetaEntries,
  removeFileMetaEntries,
  registerWorkspaceHandlers,
} from './actions/workspace.js?v=20270102_02';
import {
  openSettingsModal,
  closeSettingsModal,
  registerSettingsHandlers,
} from './actions/settings.js?v=20270102_02';
import {
  executeChunkedMove,
  expandFolderForMoveDegraded,
  openMoveModal,
  closeMoveModal,
} from './actions/move-modal.js?v=20270102_02';

export {
  deduplicateSelectedKeys,
  planZipDownloadTargets,
  downloadSelectionAsZip,
  abortActiveZipDownload,
  isFabMenuOpen,
  openFabMenu,
  closeFabMenu,
  isRowSheetOpen,
  openRowSheet,
  closeRowSheet,
  openShareModal,
  closeShareModal,
  openShareManagerModal,
  closeShareManagerModal,
  refreshShareBadge,
  registerShareManagerHandlers,
  loadFileMetaMap,
  toggleFileStar,
  openNoteModal,
  closeNoteModal,
  openSettingsModal,
  closeSettingsModal,
  registerSettingsHandlers,
  registerWorkspaceHandlers,
  openMoveModal,
  closeMoveModal,
};

let actionNavHandlers = {
  onOpenFolder: () => {},
  onOpenPreview: () => {},
};

export function registerActionNavHandlers(handlers) {
  actionNavHandlers = { ...actionNavHandlers, ...handlers };
}

registerMobileActionHandlers({
  onOpenMkdir: () => openMkdirModal(),
  onItemAction: (action, key, entry) => runSingleItemAction(action, key, entry),
});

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

  const reqEpoch = state.authEpoch;
  const reqPrefix = state.currentPrefix;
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
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (res.ok) {
      closeMkdirModal();
      showToast('文件夹创建成功', 'success');
      if (state.currentPrefix === reqPrefix) {
        optimisticAddFolder(key);
      }
    } else {
      const data = await res.json().catch(() => ({}));
      dom.mkdirError.textContent = data.error || '创建失败';
      dom.mkdirError.hidden = false;
    }
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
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

// ─── 批量下载 & 递归批量删除 ───────────────────────────────────────────────────
export const MULTI_FILE_ZIP_THRESHOLD = 3;

export function shouldUseZipForBatchDownload(selectedKeys) {
  if (!Array.isArray(selectedKeys) || selectedKeys.length === 0) return false;
  return selectedKeys.some(k => k.endsWith('/')) || selectedKeys.length >= MULTI_FILE_ZIP_THRESHOLD;
}

function triggerBatchDownload() {
  if (state.selectedKeys.size === 0) return;

  const selected = Array.from(state.selectedKeys);
  if (shouldUseZipForBatchDownload(selected)) {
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

export async function deleteSelected(explicitKeys = null) {
  if (isDeletingBatch) return;
  const selected = Array.isArray(explicitKeys) && explicitKeys.length > 0
    ? Array.from(new Set(explicitKeys))
    : Array.from(state.selectedKeys);
  const count = selected.length;
  if (count === 0) return;

  const expandedKeySet = new Set(selected);
  let subItemCount = 0;

  if (hasFullVirtualTree(state)) {
    for (const selKey of selected) {
      if (selKey.endsWith('/')) {
        for (const obj of state.allObjects) {
          if (obj.key.startsWith(selKey) && obj.key !== selKey) {
            if (!expandedKeySet.has(obj.key)) subItemCount++;
            expandedKeySet.add(obj.key);
          }
        }
      }
    }
  }

  const confirmMsg = subItemCount > 0
    ? `确定要删除已选中的 ${count} 个项目吗？（其中包含文件夹内的 ${subItemCount} 个子文件/对象，将一并彻底删除，此操作不可撤销）`
    : `确定要删除已选中的 ${count} 个项目吗？此操作无法撤销。`;

  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm('确认删除', confirmMsg);
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  const allKeysToDelete = state.vfsEnabled ? selected : Array.from(expandedKeySet);
  isDeletingBatch = true;
  if (dom.btnBatchDelete) dom.btnBatchDelete.disabled = true;
  showToast(`正在删除 ${expandedKeySet.size} 个对象...`, 'info');

  const deletedKeysSoFar = [];
  let totalDeleted = 0;

  try {
    const BATCH_LIMIT = 1000;

    for (let i = 0; i < allKeysToDelete.length; i += BATCH_LIMIT) {
      const chunk = allKeysToDelete.slice(i, i + BATCH_LIMIT);
      const res = await apiFetch(`${API.file}?action=batchDelete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keys: chunk,
          expandFolders: state.vfsEnabled || !hasFullVirtualTree(state),
        }),
      });
      if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || '批量删除失败');
      }
      const data = await res.json().catch(() => ({}));
      const batchDeleted = Array.isArray(data.deletedKeys) ? data.deletedKeys : chunk;
      deletedKeysSoFar.push(...batchDeleted);
      totalDeleted += (data.deletedCount || batchDeleted.length);
    }

    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(`成功删除 ${totalDeleted} 个对象`, 'success');
    removeFileMetaEntries(deletedKeysSoFar);
    optimisticRemoveItems(deletedKeysSoFar);
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (deletedKeysSoFar.length > 0) {
      removeFileMetaEntries(deletedKeysSoFar);
      optimisticRemoveItems(deletedKeysSoFar);
    }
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
let currentRenamingKey = null;
let isRenaming = false;

export function openRenameModal(explicitKey = null) {
  const key = explicitKey || (state.selectedKeys.size === 1 ? Array.from(state.selectedKeys)[0] : null);
  if (!key) return;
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
  if (!currentRenamingKey || isRenaming) return;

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

    if (state.vfsEnabled) {
      items = [{ from: key, to: toKey, expandFolder: true }];
    } else if (hasFullTree) {
      items = state.allObjects
        .filter(o => o.key.startsWith(key))
        .map(o => ({ from: o.key, to: toKey + o.key.slice(key.length) }));
      if (items.length === 0) items = [{ from: key, to: toKey }];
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

  const reqEpoch = state.authEpoch;
  isRenaming = true;
  dom.btnRenameSubmit.disabled = true;
  dom.btnRenameSubmit.textContent = '重命名中...';

  try {
    if (isFolder && !state.vfsEnabled && !hasFullTree) {
      items = await expandFolderForMoveDegraded(key, toKey);
      if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    }
    const { results } = await executeChunkedMove(items, '重命名失败');
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    const failedResults = results.filter(r => !r.success);
    const succeededResults = results.filter(r => r.success);

    if (failedResults.length === 0) {
      moveFileMetaEntries([{ from: key, to: toKey }]);
      optimisticMoveItems([{ from: key, to: toKey, isFolder }]);
      showToast('重命名成功', 'success');
    } else {
      const exactMappings = succeededResults
        .filter(r => r.from && r.to)
        .map(r => ({ from: r.from, to: r.to, isFolder: r.from.endsWith('/'), exactOnly: true }));
      if (exactMappings.length > 0) {
        moveFileMetaEntries(exactMappings);
        optimisticMoveItems(exactMappings);
      }
      showToast(`部分项目重命名失败（成功 ${succeededResults.length} 项，失败 ${failedResults.length} 项）`, 'warning');
    }
    closeRenameModal();
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    dom.renameError.textContent = err.message;
    dom.renameError.hidden = false;
  } finally {
    isRenaming = false;
    dom.btnRenameSubmit.disabled = false;
    dom.btnRenameSubmit.textContent = '确认修改';
  }
}

dom.btnBatchRename?.addEventListener('click', () => openRenameModal());
dom.btnRenameCancel?.addEventListener('click', closeRenameModal);
dom.renameForm?.addEventListener('submit', submitRename);
dom.renameModal?.addEventListener('click', e => {
  if (e.target === dom.renameModal) closeRenameModal();
});

// ─── 单项操作路由 ──────────────────────────────────────────────────────────────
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
      if (entry.isFolder) actionNavHandlers.onOpenFolder(entry.key);
      else if (entry.file) actionNavHandlers.onOpenPreview(entry.file);
      break;
    case 'download':
      if (entry.isFolder) downloadSelectionAsZip([entry.key]);
      else downloadFile(entry.key);
      break;
    case 'star':
      if (!entry.isFolder) await toggleFileStar(entry.key);
      break;
    case 'note':
      if (!entry.isFolder) openNoteModal(entry.key);
      break;
    case 'share':
      if (entry.isFolder) {
        const stat = getFolderStats(entry.key);
        openShareModal({ key: entry.key, isDir: true, size: stat?.size ?? 0 });
      } else if (entry.file) {
        openShareModal(entry.file);
      }
      break;
    case 'rename':
      openRenameModal(entry.key);
      break;
    case 'move':
      openMoveModal([entry.key]);
      break;
    case 'delete':
      await deleteSelected([entry.key]);
      break;
    default:
      break;
  }
}
