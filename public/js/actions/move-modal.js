/**
 * public/js/actions/move-modal.js
 * 文件与文件夹移动弹窗：目标目录树渲染、同名冲突拦截与 VFS 毫秒级整目录瞬移
 */

import {
  API,
  getFileName,
  escapeHtml,
  renderSvgIcon,
  hasFullVirtualTree,
} from '../config.js?v=20270102_02';
import { state, dom, openOverlayModal, closeOverlayModal } from '../state.js?v=20270102_02';
import { apiFetch, showToast } from '../api.js?v=20270102_02';
import { dirCache, optimisticMoveItems } from '../cache.js?v=20270102_02';
import { moveFileMetaEntries } from './workspace.js?v=20270102_02';

const MOVE_BATCH_SIZE = 6; // 仅用于无 DB 降级模式下的 R2 流式复制上限

export async function executeChunkedMove(items, defaultError = '移动失败') {
  // VFS 模式下整目录与多文件均由 D1 单事务毫秒级完成，单次最多提交 500 项，无需 6 项分片
  if (state.vfsEnabled && items.length <= 500) {
    const res = await apiFetch(`${API.file}?action=move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      throw new Error(data.error || defaultError);
    }
    const results = Array.isArray(data.results) ? data.results : [];
    return { results, movedCount: results.filter(r => r.success).length };
  }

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

export async function expandFolderForMoveDegraded(fromKey, toKey) {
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
    if (isFolder) return (cached.folders || []).includes(toKey);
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

  if (state.vfsEnabled) {
    dom.moveQuotaTip.innerHTML = `⚡ D1 VFS 毫秒级瞬移：移动 ${totalFiles} 个对象仅更新索引，0 次 R2 复制与流量消耗`;
  } else {
    dom.moveQuotaTip.innerHTML = hasFullTree
      ? `💡 该操作将移动 ${totalFiles} 个对象（预计消耗 ${totalFiles} 次写入与约 ${totalFiles * 2} 次读取，额外 List 扫描为 0）`
      : `💡 当前处于大桶降级模式，移动文件夹时将自动展开列表并按 6 项分片安全移动`;
  }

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

      if (state.vfsEnabled) {
        // VFS 模式下直接提交目录级条目，由后端 D1 事务毫秒级展开并原子移动整棵子树
        directItems.push({ from: k, to: toKey, expandFolder: true });
      } else if (hasFullTree) {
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
