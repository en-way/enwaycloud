/**
 * public/js/actions.js
 * 文件及文件夹操作协调模块：新建目录、批量下载（≥3 文件自动打包 ZIP）、递归原子删除、重命名、目录树移动
 */

import {
  API,
  getFileName,
  escapeHtml,
  renderSvgIcon,
  hasFullVirtualTree,
} from './config.js?v=20261230_01';
import { state, dom, openOverlayModal, closeOverlayModal } from './state.js?v=20261230_01';
import { apiFetch, downloadFile, showToast, showConfirm } from './api.js?v=20261230_01';
import {
  dirCache,
  optimisticAddFolder,
  optimisticRemoveItems,
  optimisticMoveItems,
} from './cache.js?v=20261230_01';
import {
  updateSelectionUI,
  clearSelection,
} from './ui.js?v=20261230_01';
import {
  deduplicateSelectedKeys,
  planZipDownloadTargets,
  downloadSelectionAsZip,
  abortActiveZipDownload,
} from './actions/zip.js?v=20261230_01';
import {
  registerMobileActionHandlers,
  isFabMenuOpen,
  openFabMenu,
  closeFabMenu,
  isRowSheetOpen,
  openRowSheet,
  closeRowSheet,
} from './actions/mobile.js?v=20261230_01';
import {
  openShareModal,
  closeShareModal,
} from './actions/share.js?v=20261230_01';
import {
  openShareManagerModal,
  closeShareManagerModal,
  refreshShareBadge,
  registerShareManagerHandlers,
} from './actions/share-manager.js?v=20261230_01';
import {
  loadFileMetaMap,
  toggleFileStar,
  openNoteModal,
  closeNoteModal,
  moveFileMetaEntries,
  removeFileMetaEntries,
  registerWorkspaceHandlers,
} from './actions/workspace.js?v=20261230_01';
import {
  openSettingsModal,
  closeSettingsModal,
  registerSettingsHandlers,
} from './actions/settings.js?v=20261230_01';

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

// ─── 批量下载 & 递归批量删除（≥3 个文件或含文件夹自动走 ZIP 打包避免浏览器拦截） ───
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

  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm('确认删除', confirmMsg);
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  const allKeysToDelete = Array.from(expandedKeySet);
  isDeletingBatch = true;
  if (dom.btnBatchDelete) dom.btnBatchDelete.disabled = true;
  showToast(`正在删除 ${allKeysToDelete.length} 个对象...`, 'info');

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
          expandFolders: !hasFullVirtualTree(state),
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
const MOVE_BATCH_SIZE = 6; // 6 × 3 + 1 = 19 次 R2 操作 + <=24 次缓存清理 <= 43 < 50（Free 子请求上限）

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

async function expandFolderForMoveDegraded(fromKey, toKey) {
  const collected = [];
  let cursor = null;
  let page = 0;
  do {
    const url = `${API.files}?prefix=${encodeURIComponent(fromKey)}&recursive=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await apiFetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || '展开待移动文件夹失败');
    }
    for (const f of (Array.isArray(data.files) ? data.files : [])) {
      if (f?.key && f.key.startsWith(fromKey)) {
        collected.push({ from: f.key, to: toKey + f.key.slice(fromKey.length) });
      }
    }
    for (const emptyDir of (Array.isArray(data.emptyDirs) ? data.emptyDirs : [])) {
      if (typeof emptyDir === 'string' && emptyDir.startsWith(fromKey)) {
        collected.push({ from: emptyDir, to: toKey + emptyDir.slice(fromKey.length) });
      }
    }
    cursor = data.truncated ? data.cursor : null;
    page++;
  } while (cursor && page < 5);

  if (cursor) {
    throw new Error(`文件夹「${fromKey}」内对象数量超出单次展开上限，请进入子目录分批移动`);
  }
  if (!collected.some(item => item.from === fromKey)) {
    collected.push({ from: fromKey, to: toKey });
  }
  return collected;
}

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

    if (hasFullTree) {
      items = state.allObjects
        .filter(o => o.key.startsWith(key))
        .map(o => ({ from: o.key, to: toKey + o.key.slice(key.length) }));
      if (items.length === 0) {
        items = [{ from: key, to: toKey }];
      }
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
    if (isFolder && !hasFullTree) {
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

// ─── 文件与文件夹移动系统 (含同名冲突零成本拦截) ─────────────────────────────
let selectedMoveDest = null;
let currentMoveKeys = [];
let isMoving = false;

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

export function openMoveModal(explicitKeys = null) {
  const selected = Array.isArray(explicitKeys) && explicitKeys.length > 0
    ? Array.from(new Set(explicitKeys))
    : Array.from(state.selectedKeys);
  if (selected.length === 0) return;
  currentMoveKeys = selected;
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
    : `💡 当前处于大桶降级模式，移动文件夹时将自动展开列表并按 6 项分片安全移动`;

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
    const padLeft = 12 + Math.min(depth, 10) * 16;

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
      <button type="button" class="move-tree-item ${disabled ? 'disabled' : ''}" data-path="${escapeHtml(f)}" style="padding-left:${padLeft}px" ${disabled ? 'disabled' : ''}>
        ${renderSvgIcon('folder', 16)}
        <span>${escapeHtml(displayName)}</span>
        <span class="move-tree-badge">${badge}</span>
      </button>`;
  });

  dom.moveFolderTree.innerHTML = treeHtml;
  dom.btnMoveConfirm.disabled = true;
  openOverlayModal(dom.moveModal);

  dom.moveFolderTree.querySelectorAll('.move-tree-item:not(:disabled)').forEach(el => {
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
  currentMoveKeys = [];
}

async function submitMove() {
  if (isMoving || selectedMoveDest === null || currentMoveKeys.length === 0) return;
  const destPrefix = selectedMoveDest;
  const selected = [...currentMoveKeys];
  const reqEpoch = state.authEpoch;

  const mappings = [];
  const hasFullTree = hasFullVirtualTree(state);
  const directItems = [];
  const degradedFolders = [];

  for (const k of selected) {
    const isFolder = k.endsWith('/');
    if (isFolder) {
      const folderDisplay = getFileName(k.slice(0, -1));
      const folderName = folderDisplay + '/';
      const toKey = destPrefix + folderName;
      if (toKey === k) continue;

      if (checkTargetExists(toKey, true, destPrefix)) {
        showToast(`目标目录已存在同名文件夹 "${folderDisplay}"，已取消移动以避免覆盖`, 'error');
        return;
      }

      mappings.push({ from: k, to: toKey, isFolder: true });

      if (hasFullTree) {
        const subObjs = state.allObjects.filter(o => o.key.startsWith(k));
        if (subObjs.length > 0) {
          subObjs.forEach(o => {
            directItems.push({ from: o.key, to: toKey + o.key.slice(k.length) });
          });
        } else {
          directItems.push({ from: k, to: toKey });
        }
      } else {
        degradedFolders.push({ from: k, to: toKey });
      }
    } else {
      const fileName = getFileName(k);
      const toKey = destPrefix + fileName;
      if (toKey === k) continue;

      if (checkTargetExists(toKey, false, destPrefix)) {
        showToast(`目标目录已存在同名文件 "${fileName}"，已取消移动以避免覆盖`, 'error');
        return;
      }

      mappings.push({ from: k, to: toKey, isFolder: false });
      directItems.push({ from: k, to: toKey });
    }
  }

  if (mappings.length === 0) {
    closeMoveModal();
    showToast('所选项目均已在目标目录中', 'info');
    return;
  }

  isMoving = true;
  dom.btnMoveConfirm.disabled = true;
  dom.btnMoveConfirm.textContent = '移动中...';

  try {
    const items = [...directItems];
    for (const df of degradedFolders) {
      const expanded = await expandFolderForMoveDegraded(df.from, df.to);
      if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
      items.push(...expanded);
    }

    const { results } = await executeChunkedMove(items, '移动失败');
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;

    const failedResults = results.filter(r => !r.success);
    const succeededResults = results.filter(r => r.success);

    if (failedResults.length === 0) {
      if (mappings.length > 0) {
        moveFileMetaEntries(mappings);
        optimisticMoveItems(mappings);
      }
      showToast(`成功移动 ${mappings.length} 个项目`, 'success');
    } else {
      // 存在部分失败（如目录内某子文件冲突）时，按后端逐对象成功明细精确更新，避免误移失败子文件
      const exactMappings = succeededResults
        .filter(r => r.from && r.to)
        .map(r => ({ from: r.from, to: r.to, isFolder: r.from.endsWith('/'), exactOnly: true }));
      if (exactMappings.length > 0) {
        moveFileMetaEntries(exactMappings);
        optimisticMoveItems(exactMappings);
      }
      showToast(`部分项目移动失败（成功 ${succeededResults.length} 项，失败 ${failedResults.length} 项）`, 'warning');
    }
    closeMoveModal();
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err.message, 'error');
  } finally {
    isMoving = false;
    dom.btnMoveConfirm.disabled = selectedMoveDest === null;
    dom.btnMoveConfirm.textContent = '确认移动';
  }
}

dom.btnBatchMove?.addEventListener('click', () => openMoveModal());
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
    case 'star':
      if (!entry.isFolder) {
        await toggleFileStar(entry.key);
      }
      break;
    case 'note':
      if (!entry.isFolder) {
        openNoteModal(entry.key);
      }
      break;
    case 'share':
      if (!entry.isFolder && entry.file) {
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
