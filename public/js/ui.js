/**
 * public/js/ui.js
 * 侧边栏导航/目录树/抽屉、面包屑、底部浮动选择栏与列表/网格视图协调入口
 */

import {
  API,
  formatSize,
  getFileName,
  getFileCategory,
  escapeHtml,
  renderSvgIcon,
  hasFullVirtualTree,
} from './config.js?v=20270102_02';
import {
  state,
  dom,
  syncBodyScrollLock,
  activateFocusTrap,
  deactivateFocusTrap,
} from './state.js?v=20270102_02';
import { apiFetch } from './api.js?v=20270102_02';
import { dirCache, updateStorageUI, getFolderStats } from './cache.js?v=20270102_02';
import {
  TYPE_FILTER_LABELS,
  SORT_LABELS,
  formatFolderMeta,
  filterObjectsByQuery,
  getDisplayedItems,
  getSortedItems,
} from './ui/filter.js?v=20270102_02';
import { renderListView } from './ui/list-view.js?v=20270102_02';
import { renderGridView } from './ui/grid-view.js?v=20270102_02';

export { formatFolderMeta, filterObjectsByQuery };

let itemHandlers = {
  onOpenFolder: () => {},
  onOpenPreview: () => {},
  onItemAction: () => {},
  onOpenRowSheet: () => {},
  onRetryLoad: () => {},
};

/** key -> { isFolder, key, file } */
const renderedItemMap = new Map();

export function registerUiItemHandlers(handlers) {
  itemHandlers = { ...itemHandlers, ...handlers };
}

// ─── 手机端抽屉控制 ──────────────────────────────────────────────────────────
export function isDrawerOpen() {
  return Boolean(dom.sidebar && dom.sidebar.classList.contains('drawer-open'));
}

let drawerRafId = 0;
let drawerCloseTimer = 0;

export function openDrawer() {
  if (!dom.sidebar || !dom.drawerBackdrop) return;
  if (drawerCloseTimer) {
    clearTimeout(drawerCloseTimer);
    drawerCloseTimer = 0;
  }
  if (drawerRafId) cancelAnimationFrame(drawerRafId);
  dom.drawerBackdrop.hidden = false;
  drawerRafId = requestAnimationFrame(() => {
    drawerRafId = 0;
    dom.sidebar.classList.add('drawer-open');
    dom.drawerBackdrop.classList.add('is-open');
    syncBodyScrollLock();
    if (typeof window !== 'undefined' && window.innerWidth < 900) {
      activateFocusTrap(dom.sidebar);
    }
  });
  dom.btnMenu?.setAttribute('aria-expanded', 'true');
  syncBodyScrollLock();
}

export function closeDrawer() {
  if (!dom.sidebar || !dom.drawerBackdrop) return;
  if (drawerRafId) {
    cancelAnimationFrame(drawerRafId);
    drawerRafId = 0;
  }
  if (drawerCloseTimer) {
    clearTimeout(drawerCloseTimer);
    drawerCloseTimer = 0;
  }
  const wasOpen = dom.sidebar.classList.contains('drawer-open');
  dom.sidebar.classList.remove('drawer-open');
  dom.drawerBackdrop.classList.remove('is-open');
  dom.btnMenu?.setAttribute('aria-expanded', 'false');
  if (wasOpen) deactivateFocusTrap(dom.sidebar);
  syncBodyScrollLock();
  drawerCloseTimer = setTimeout(() => {
    drawerCloseTimer = 0;
    if (!dom.sidebar.classList.contains('drawer-open')) {
      dom.drawerBackdrop.hidden = true;
    }
  }, 240);
}

// ─── 骨架屏加载态 ──────────────────────────────────────────────────────────────
export function setLoading(loading) {
  if (dom.btnRefresh) {
    dom.btnRefresh.classList.toggle('is-spinning', loading);
    dom.btnRefresh.disabled = loading;
  }
  if (!dom.loadingHint) return;
  dom.loadingHint.hidden = !loading;
  if (loading) {
    if (dom.fileListView) dom.fileListView.hidden = true;
    if (dom.fileGridView) dom.fileGridView.hidden = true;
    if (dom.emptyHint) dom.emptyHint.hidden = true;
    if (dom.emptyHintGrid) dom.emptyHintGrid.hidden = true;
  } else {
    applyViewMode();
  }
}

// ─── 侧边栏快捷分类 ────────────────────────────────────────────────────────────
export function renderTypeNav() {
  if (!dom.typeNav) return;
  const degraded = !state.loading && !state.isVirtualTree;
  if (degraded && state.typeFilter !== 'all' && state.typeFilter !== 'starred') {
    state.typeFilter = 'all';
    state.selectedKeys.clear();
    updateSelectionUI();
  }

  let counts = null;
  if (!degraded && Array.isArray(state.allObjects)) {
    counts = { all: 0, image: 0, video: 0, doc: 0, archive: 0 };
    for (const obj of state.allObjects) {
      if (!obj?.key || obj.key.endsWith('/')) continue;
      counts.all++;
      const cat = getFileCategory(obj.key);
      if (counts[cat] != null) counts[cat]++;
    }
  }

  dom.typeNav.querySelectorAll('[data-type]').forEach(btn => {
    const t = btn.dataset.type;
    const isAll = t === 'all';
    const disabled = !isAll && degraded;
    btn.disabled = disabled;
    btn.classList.toggle('is-disabled', disabled);
    btn.classList.toggle('active', state.typeFilter === t);

    const badge = btn.querySelector('[data-type-count]');
    if (badge) {
      if (counts && (counts[t] > 0 || isAll)) {
        badge.textContent = String(counts[t]);
        badge.hidden = false;
      } else {
        badge.textContent = '';
        badge.hidden = true;
      }
    }
  });

  if (dom.typeNavHint) {
    dom.typeNavHint.hidden = !degraded;
  }
}

// ─── 顶栏毛玻璃排序菜单 ────────────────────────────────────────────────────────
export function isSortMenuOpen() {
  return Boolean(dom.sortMenu && !dom.sortMenu.hidden);
}

export function closeSortMenu() {
  if (!dom.sortMenu) return;
  dom.sortMenu.hidden = true;
  dom.btnSortMenu?.setAttribute('aria-expanded', 'false');
}

export function syncSortMenuUI() {
  const arrow = state.sortDir === 'asc' ? '↑' : '↓';
  if (dom.sortMenuLabel) {
    dom.sortMenuLabel.textContent = `${SORT_LABELS[state.sortKey] || '名称'} ${arrow}`;
  }
  dom.sortMenu?.querySelectorAll('[data-sort-option]').forEach(btn => {
    const isActive = btn.dataset.sortOption === state.sortKey;
    btn.classList.toggle('active', isActive);
    const ind = btn.querySelector('.sort-item-indicator');
    if (ind) ind.textContent = isActive ? arrow : '';
  });
}

dom.btnSortMenu?.addEventListener('click', e => {
  e.stopPropagation();
  if (!dom.sortMenu) return;
  const nextOpen = dom.sortMenu.hidden;
  dom.sortMenu.hidden = !nextOpen;
  dom.btnSortMenu.setAttribute('aria-expanded', String(nextOpen));
});

dom.sortMenu?.addEventListener('click', e => {
  const btn = e.target.closest('[data-sort-option]');
  if (!btn) return;
  const nextKey = btn.dataset.sortOption;
  if (state.sortKey === nextKey) {
    state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    state.sortKey = nextKey;
    state.sortDir = (nextKey === 'size' || nextKey === 'date') ? 'desc' : 'asc';
  }
  closeSortMenu();
  renderFileList();
});

document.addEventListener('click', e => {
  if (isSortMenuOpen() && dom.sortMenuWrap && !dom.sortMenuWrap.contains(e.target)) {
    closeSortMenu();
  }
});

let searchDebounceTimer = null;
let serverSearchDebounceTimer = null;
let serverSearchAbortController = null;
let serverSearchSeq = 0;

function resetServerSearchState() {
  if (serverSearchDebounceTimer) {
    clearTimeout(serverSearchDebounceTimer);
    serverSearchDebounceTimer = null;
  }
  if (serverSearchAbortController) {
    try { serverSearchAbortController.abort(); } catch (_) {}
    serverSearchAbortController = null;
  }
  serverSearchSeq++;
  state.serverSearch = { query: '', type: 'all', loading: false, files: null, truncated: false, source: null };
}

export async function triggerServerSearch(rawQuery, typeFilter = state.typeFilter) {
  const trimmed = String(rawQuery || '').trim();
  if (!trimmed) {
    resetServerSearchState();
    return null;
  }
  if (typeof fetch !== 'function') return null;

  if (serverSearchAbortController) {
    try { serverSearchAbortController.abort(); } catch (_) {}
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  serverSearchAbortController = controller;
  const seq = ++serverSearchSeq;
  const reqEpoch = state.authEpoch;

  state.serverSearch = {
    query: trimmed,
    type: typeFilter,
    loading: true,
    files: null,
    truncated: false,
    source: null,
  };

  const params = new URLSearchParams({ q: trimmed });
  if (typeFilter === 'starred') {
    params.set('starred', '1');
  } else if (typeFilter && typeFilter !== 'all') {
    params.set('type', typeFilter);
  }

  try {
    const res = await apiFetch(`${API.files}?${params.toString()}`, {
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (seq !== serverSearchSeq || reqEpoch !== state.authEpoch || dom.app?.hidden || controller?.signal?.aborted) {
      return null;
    }
    if (!res.ok) {
      // 无 DB 降级（503）或临时错误时静默回退到本地检索，不打断输入
      state.serverSearch = { query: trimmed, type: typeFilter, loading: false, files: null, truncated: false, source: null };
      renderFileList();
      return null;
    }
    const data = await res.json().catch(() => null);
    if (
      !data
      || !Array.isArray(data.files)
      || seq !== serverSearchSeq
      || reqEpoch !== state.authEpoch
      || dom.app?.hidden
      || controller?.signal?.aborted
    ) {
      return null;
    }
    if (state.fileMeta instanceof Map) {
      for (const f of data.files) {
        if (!f?.key) continue;
        if (f.starred || f.note) {
          const prev = state.fileMeta.get(f.key);
          state.fileMeta.set(f.key, {
            starred: Boolean(f.starred),
            note: String(f.note || ''),
            updatedAt: prev?.updatedAt || f.uploaded || null,
          });
        }
      }
    }
    state.serverSearch = {
      query: trimmed,
      type: typeFilter,
      loading: false,
      files: data.files,
      truncated: Boolean(data.truncated),
      source: data.source || 'd1',
    };
    renderFileList();
    return data;
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== serverSearchSeq || reqEpoch !== state.authEpoch) {
      return null;
    }
    state.serverSearch = { query: trimmed, type: typeFilter, loading: false, files: null, truncated: false, source: null };
    renderFileList();
    return null;
  } finally {
    if (serverSearchAbortController === controller) {
      serverSearchAbortController = null;
    }
  }
}

export function setTypeFilter(type) {
  if (!TYPE_FILTER_LABELS[type]) type = 'all';
  if (type !== 'all' && type !== 'starred' && !state.isVirtualTree) return;
  state.typeFilter = type;
  state.selectedKeys.clear();
  updateSelectionUI();
  closeDrawer();
  const activeQuery = (state.searchQuery || '').trim();
  if (activeQuery) {
    resetServerSearchState();
    renderFileList();
    triggerServerSearch(activeQuery, state.typeFilter);
    return;
  }
  renderFileList();
}

dom.typeNav?.addEventListener('click', e => {
  const btn = e.target.closest('[data-type]');
  if (!btn || btn.disabled) return;
  setTypeFilter(btn.dataset.type);
});

export function setSearchQuery(query, { immediate = false } = {}) {
  const next = String(query || '');
  state.searchQuery = next;
  if (dom.searchInput && dom.searchInput.value !== next) {
    dom.searchInput.value = next;
  }
  if (dom.btnClearSearch) {
    dom.btnClearSearch.hidden = !next.trim();
  }
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  resetServerSearchState();

  const trimmed = next.trim();
  const apply = () => {
    state.selectedKeys.clear();
    updateSelectionUI();
    renderFileList();
  };
  if (!trimmed) {
    apply();
    return;
  }
  if (immediate) {
    apply();
    triggerServerSearch(trimmed, state.typeFilter);
  } else {
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      apply();
    }, 100);
    serverSearchDebounceTimer = setTimeout(() => {
      serverSearchDebounceTimer = null;
      triggerServerSearch(trimmed, state.typeFilter);
    }, 220);
  }
}

dom.searchInput?.addEventListener('input', e => {
  setSearchQuery(e.target.value || '');
});

dom.btnClearSearch?.addEventListener('click', () => {
  setSearchQuery('', { immediate: true });
  dom.searchInput?.focus();
});

export function clearSearchState() {
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  resetServerSearchState();
  state.searchQuery = '';
  if (dom.searchInput) dom.searchInput.value = '';
  if (dom.btnClearSearch) dom.btnClearSearch.hidden = true;
}

dom.btnClearFilter?.addEventListener('click', () => {
  if (state.searchQuery.trim() || searchDebounceTimer || serverSearchDebounceTimer) {
    clearSearchState();
  }
  setTypeFilter('all');
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('auth:logout', () => {
    resetServerSearchState();
  });
}

// ─── 侧边栏虚拟目录树 ──────────────────────────────────────────────────────────
export function expandAncestors(prefix) {
  state.sidebarExpanded.add('');
  if (!prefix) return;
  const parts = prefix.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += part + '/';
    state.sidebarExpanded.add(cur);
  }
}

function collectSidebarFolderChildren() {
  const childrenMap = new Map();
  childrenMap.set('', new Set());

  const addFolderPrefix = folderPrefix => {
    if (!folderPrefix) return;
    const parts = folderPrefix.split('/').filter(Boolean);
    let parent = '';
    for (const part of parts) {
      const next = parent + part + '/';
      if (!childrenMap.has(parent)) childrenMap.set(parent, new Set());
      childrenMap.get(parent).add(next);
      if (!childrenMap.has(next)) childrenMap.set(next, new Set());
      parent = next;
    }
  };

  if (hasFullVirtualTree(state)) {
    for (const obj of state.allObjects) {
      if (!obj?.key) continue;
      const idx = obj.key.lastIndexOf('/');
      if (idx > 0) addFolderPrefix(obj.key.slice(0, idx + 1));
    }
  } else {
    for (const [pfx, cached] of dirCache.entries()) {
      if (pfx) addFolderPrefix(pfx);
      (cached.folders || []).forEach(f => addFolderPrefix(f.endsWith('/') ? f : f + '/'));
    }
    state.folders.forEach(f => addFolderPrefix(f.endsWith('/') ? f : f + '/'));
  }

  return childrenMap;
}

let lastSidebarTreeSignature = '';

export function renderSidebarTree() {
  if (!dom.sidebarTree) return;
  const childrenMap = collectSidebarFolderChildren();
  const folderListSig = Array.from(childrenMap.keys()).sort().join('\n');
  const expandedSig = Array.from(state.sidebarExpanded).sort().join('|');
  const nextSig = `${state.currentPrefix}\x00${state.typeFilter}\x00${expandedSig}\x00${folderListSig}`;
  if (nextSig === lastSidebarTreeSignature && dom.sidebarTree.childElementCount > 0) {
    return;
  }
  lastSidebarTreeSignature = nextSig;

  const MAX_TREE_DEPTH = 32;
  const renderNodes = (parentPrefix, depth, visited = new Set([''])) => {
    if (depth > MAX_TREE_DEPTH) return '';
    const children = Array.from(childrenMap.get(parentPrefix) || []).sort((a, b) =>
      getFileName(a.slice(0, -1)).localeCompare(getFileName(b.slice(0, -1)))
    );
    if (children.length === 0) return '';

    return children.map(folderPrefix => {
      if (visited.has(folderPrefix)) return '';
      const nextVisited = new Set(visited);
      nextVisited.add(folderPrefix);
      const subChildren = childrenMap.get(folderPrefix);
      const hasChildren = Boolean(subChildren && subChildren.size > 0);
      const expanded = state.sidebarExpanded.has(folderPrefix);
      const isActive = state.typeFilter === 'all' && state.currentPrefix === folderPrefix;
      const label = getFileName(folderPrefix.slice(0, -1));
      const indent = 10 + Math.min(depth, 10) * 14;

      return `
        <div class="tree-node ${hasChildren && expanded ? 'is-expanded' : ''}" data-tree-node="${escapeHtml(folderPrefix)}" role="treeitem"${hasChildren ? ` aria-expanded="${String(expanded)}"` : ''}>
          <div class="tree-row ${isActive ? 'active' : ''}" style="padding-left:${indent}px">
            ${hasChildren
              ? `<button type="button" class="tree-toggle ${expanded ? 'is-expanded' : ''}" data-tree-toggle="${escapeHtml(folderPrefix)}" aria-label="展开或收起目录">
                   <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                 </button>`
              : `<span class="tree-toggle-spacer" aria-hidden="true"></span>`}
            <button type="button" class="tree-label-btn" data-tree-prefix="${escapeHtml(folderPrefix)}" title="${escapeHtml(folderPrefix)}">
              <span class="tree-folder-icon">${renderSvgIcon('folder', 15)}</span>
              <span class="tree-label-text">${escapeHtml(label)}</span>
            </button>
          </div>
          ${hasChildren
            ? `<div class="tree-children" role="group"><div class="tree-children-inner">${renderNodes(folderPrefix, depth + 1, nextVisited)}</div></div>`
            : ''}
        </div>`;
    }).join('');
  };

  const rootChildren = childrenMap.get('');
  const hasRootChildren = Boolean(rootChildren && rootChildren.size > 0);
  const rootExpanded = state.sidebarExpanded.has('');
  const rootActive = state.typeFilter === 'all' && state.currentPrefix === '';

  dom.sidebarTree.innerHTML = `
    <div class="tree-node ${hasRootChildren && rootExpanded ? 'is-expanded' : ''}" data-tree-node="" role="treeitem"${hasRootChildren ? ` aria-expanded="${String(rootExpanded)}"` : ''}>
      <div class="tree-row ${rootActive ? 'active' : ''}" style="padding-left:10px">
        ${hasRootChildren
          ? `<button type="button" class="tree-toggle ${rootExpanded ? 'is-expanded' : ''}" data-tree-toggle="" aria-label="展开或收起根目录">
               <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
             </button>`
          : `<span class="tree-toggle-spacer" aria-hidden="true"></span>`}
        <button type="button" class="tree-label-btn" data-tree-prefix="">
          <span class="tree-folder-icon">${renderSvgIcon('folder', 15)}</span>
          <span class="tree-label-text">根目录</span>
        </button>
      </div>
      ${hasRootChildren
        ? `<div class="tree-children" role="group"><div class="tree-children-inner">${renderNodes('', 1)}</div></div>`
        : ''}
    </div>`;
}

dom.sidebarTree?.addEventListener('click', e => {
  const toggleBtn = e.target.closest('[data-tree-toggle]');
  if (toggleBtn) {
    e.stopPropagation();
    const pfx = toggleBtn.dataset.treeToggle || '';
    const isExpanded = state.sidebarExpanded.has(pfx);
    if (isExpanded) state.sidebarExpanded.delete(pfx);
    else state.sidebarExpanded.add(pfx);
    const nextExpanded = !isExpanded;
    const node = toggleBtn.closest('.tree-node');
    if (node) {
      node.classList.toggle('is-expanded', nextExpanded);
      node.setAttribute('aria-expanded', String(nextExpanded));
    }
    toggleBtn.classList.toggle('is-expanded', nextExpanded);
    lastSidebarTreeSignature = '';
    return;
  }

  const navBtn = e.target.closest('[data-tree-prefix]');
  if (navBtn) {
    const pfx = navBtn.dataset.treePrefix || '';
    closeDrawer();
    itemHandlers.onOpenFolder(pfx);
  }
});

// ─── 顶部标题与面包屑 ──────────────────────────────────────────────────────────
function updateTopbarTitle() {
  if (!dom.topbarTitle) return;
  const query = (state.searchQuery || '').trim();
  if (query) {
    const typeLabel = state.typeFilter !== 'all' ? TYPE_FILTER_LABELS[state.typeFilter] : '';
    dom.topbarTitle.textContent = typeLabel ? `搜索「${typeLabel}」` : '搜索结果';
    return;
  }
  if (state.typeFilter !== 'all') {
    dom.topbarTitle.textContent = TYPE_FILTER_LABELS[state.typeFilter] || '全部文件';
    return;
  }
  if (!state.currentPrefix) {
    dom.topbarTitle.textContent = '全部文件';
    return;
  }
  dom.topbarTitle.textContent = getFileName(state.currentPrefix.slice(0, -1)) || '全部文件';
}

export function renderBreadcrumb(prefix) {
  if (!dom.breadcrumb) return;
  dom.breadcrumb.innerHTML = '';

  const rootBtn = document.createElement('button');
  rootBtn.type = 'button';
  rootBtn.className = 'breadcrumb-item root';
  rootBtn.dataset.prefix = '';
  rootBtn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="bc-icon">
      <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
      <polyline points="9 22 9 12 15 12 15 22"/>
    </svg>根目录`;
  rootBtn.addEventListener('click', () => itemHandlers.onOpenFolder(''));
  dom.breadcrumb.appendChild(rootBtn);

  if (!prefix) {
    rootBtn.classList.add('current');
    return;
  }

  const parts = prefix.split('/').filter(Boolean);
  parts.forEach((part, idx) => {
    const sep = document.createElement('span');
    sep.className = 'breadcrumb-separator';
    sep.textContent = '/';
    dom.breadcrumb.appendChild(sep);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'breadcrumb-item';
    btn.textContent = part;

    const segPrefix = parts.slice(0, idx + 1).join('/') + '/';
    if (idx === parts.length - 1) {
      btn.classList.add('current');
    } else {
      btn.addEventListener('click', () => itemHandlers.onOpenFolder(segPrefix));
    }
    dom.breadcrumb.appendChild(btn);
  });

  requestAnimationFrame(() => {
    const scroller = dom.breadcrumb?.parentElement || dom.breadcrumb;
    if (scroller) scroller.scrollLeft = scroller.scrollWidth;
  });
}

export function getCurrentOrderedFiles() {
  return getSortedItems().sortedFiles;
}

// ─── 选择联动 & 底部毛玻璃浮动操作条 ───────────────────────────────────────────
export function toggleItemSelection(key) {
  if (state.selectedKeys.has(key)) state.selectedKeys.delete(key);
  else state.selectedKeys.add(key);
  updateSelectionUI();
  updateRowsSelectionClass();
}

export function clearSelection() {
  if (state.selectedKeys.size === 0) return;
  state.selectedKeys.clear();
  updateSelectionUI();
  updateRowsSelectionClass();
}

export function updateSelectionUI() {
  const { folders, files } = getDisplayedItems();
  const totalItems = folders.length + files.length;
  const count = state.selectedKeys.size;
  const hasSelection = count > 0;

  if (dom.selectAllCheckbox) {
    dom.selectAllCheckbox.checked = totalItems > 0 && count === totalItems;
    dom.selectAllCheckbox.indeterminate = count > 0 && count < totalItems;
  }

  if (dom.selectionBar) {
    dom.selectionBar.hidden = !hasSelection;
    document.body.classList.toggle('has-selection', hasSelection);
  }
  if (dom.selectionCount) {
    dom.selectionCount.textContent = `已选择 ${count} 项`;
  }

  const useZipDownload = Array.from(state.selectedKeys).some(k => k.endsWith('/')) || count >= 3;
  if (dom.btnBatchDownload) {
    dom.btnBatchDownload.disabled = !hasSelection;
    dom.btnBatchDownload.title = useZipDownload ? '打包为 ZIP 下载' : '下载勾选项';
    if (useZipDownload) {
      dom.textBatchDownload.textContent = count > 1 ? `打包下载 (${count})` : '打包下载';
    } else {
      dom.textBatchDownload.textContent = count > 1 ? `下载 (${count})` : '下载';
    }
  }
  if (dom.btnBatchMove) {
    dom.btnBatchMove.disabled = !hasSelection;
    dom.textBatchMove.textContent = count > 1 ? `移动 (${count})` : '移动';
  }
  if (dom.btnBatchRename) {
    dom.btnBatchRename.hidden = count !== 1;
    dom.btnBatchRename.disabled = count !== 1;
  }
  if (dom.btnBatchDelete) {
    dom.btnBatchDelete.disabled = !hasSelection;
    dom.textBatchDelete.textContent = count > 1 ? `删除 (${count})` : '删除';
  }
}

export function updateRowsSelectionClass() {
  document.querySelectorAll('#file-tbody tr[data-key]').forEach(tr => {
    const key = tr.dataset.key;
    const isChecked = state.selectedKeys.has(key);
    tr.classList.toggle('row-selected', isChecked);
    const cb = tr.querySelector('.item-checkbox');
    if (cb) cb.checked = isChecked;
  });

  document.querySelectorAll('#file-grid .grid-item[data-key]').forEach(card => {
    const key = card.dataset.key;
    const isChecked = state.selectedKeys.has(key);
    card.classList.toggle('card-selected', isChecked);
    const cb = card.querySelector('.item-checkbox');
    if (cb) cb.checked = isChecked;
  });
}

dom.selectAllCheckbox?.addEventListener('change', e => {
  const shouldSelectAll = e.target.checked;
  const { folders, files } = getDisplayedItems();
  state.selectedKeys.clear();
  if (shouldSelectAll) {
    folders.forEach(f => state.selectedKeys.add(f));
    files.forEach(f => state.selectedKeys.add(f.key));
  }
  updateSelectionUI();
  updateRowsSelectionClass();
});

document.querySelectorAll?.('[data-empty-retry]')?.forEach(btn => {
  btn.addEventListener('click', () => itemHandlers.onRetryLoad());
});

// ─── 主视图渲染与统一事件委托 ──────────────────────────────────────────────────
let lastStaggerKey = '';

export function renderFileList() {
  const { sortedFolders, sortedFiles, isFiltered, searchScope, searchSource, searchTruncated, searchLoading } = getSortedItems();
  const totalCount = sortedFolders.length + sortedFiles.length;
  const query = (state.searchQuery || '').trim();

  if (state.selectedKeys.size > 0) {
    const visibleKeys = new Set(sortedFolders);
    for (const f of sortedFiles) visibleKeys.add(f.key);
    for (const k of Array.from(state.selectedKeys)) {
      if (!visibleKeys.has(k)) state.selectedKeys.delete(k);
    }
  }

  renderTypeNav();
  dom.btnFilterStarred?.classList?.toggle('active', state.typeFilter === 'starred');
  renderSidebarTree();
  updateTopbarTitle();
  updateStorageUI();
  syncSortMenuUI();

  if (dom.filterBanner && dom.filterBannerText) {
    dom.filterBanner.hidden = !isFiltered;
    if (isFiltered) {
      const label = TYPE_FILTER_LABELS[state.typeFilter] || '';
      if (query) {
        const typePart = state.typeFilter !== 'all' ? `（分类：${label}）` : '';
        const truncPart = searchTruncated ? '（仅显示前 200 项）' : '';
        if (searchSource === 'd1') {
          dom.filterBannerText.textContent = `D1 全盘深度搜索「${query}」（文件名 + 备注）${typePart} · 命中 ${totalCount} 项${truncPart}`;
        } else if (searchLoading) {
          dom.filterBannerText.textContent = `正在全盘深度搜索「${query}」${typePart}...`;
        } else {
          const scopeLabel = searchScope === 'dir' ? '当前目录搜索' : '全盘搜索';
          dom.filterBannerText.textContent = `正在${scopeLabel}「${query}」${typePart} · 命中 ${totalCount} 项`;
        }
      } else {
        dom.filterBannerText.textContent = `正在全盘筛选「${label}」· 共 ${sortedFiles.length} 个文件`;
      }
    }
  }

  if (dom.fileCount) {
    if (totalCount > 0) {
      const parts = [];
      if (sortedFolders.length > 0) parts.push(`${sortedFolders.length} 文件夹`);
      if (sortedFiles.length > 0) parts.push(`${sortedFiles.length} 文件`);
      let text = parts.join(' · ');
      let currentTotalSize = sortedFiles.reduce((acc, f) => acc + (f.size || 0), 0);
      if (!isFiltered && sortedFolders.length > 0) {
        for (const folderPrefix of sortedFolders) {
          const stat = getFolderStats(folderPrefix);
          if (stat && stat.size > 0) currentTotalSize += stat.size;
        }
      }
      if (currentTotalSize > 0) text += ` (${formatSize(currentTotalSize)})`;
      dom.fileCount.innerHTML = `<span class="count-full">${escapeHtml(text)}</span><span class="count-short">${totalCount} 项</span>`;
    } else {
      dom.fileCount.innerHTML = '';
    }
  }

  renderedItemMap.clear();
  const staggerKey = `${state.currentPrefix}\x00${state.typeFilter}\x00${state.viewMode}`;
  const shouldAnimate = staggerKey !== lastStaggerKey;
  lastStaggerKey = staggerKey;

  if (state.viewMode === 'list') {
    renderListView(sortedFolders, sortedFiles, isFiltered, shouldAnimate, renderedItemMap);
  } else {
    renderGridView(sortedFolders, sortedFiles, isFiltered, shouldAnimate, renderedItemMap);
  }
  updateSelectionUI();
}

dom.fileGrid?.addEventListener('error', e => {
  const img = e.target;
  if (!img || !img.classList?.contains('grid-thumb')) return;
  img.hidden = true;
  const fallback = img.nextElementSibling;
  if (fallback && fallback.classList.contains('grid-thumb-fallback')) {
    fallback.hidden = false;
  }
}, true);

function handleContainerClick(e, rowSelector) {
  const containerEl = e.target.closest(rowSelector);
  if (!containerEl) return;
  const key = containerEl.dataset.key;
  const entry = renderedItemMap.get(key);
  if (!entry) return;

  const cb = e.target.closest('.item-checkbox');
  if (cb) {
    e.stopPropagation();
    toggleItemSelection(key);
    return;
  }

  const cbCell = e.target.closest('.col-checkbox');
  if (cbCell) {
    e.stopPropagation();
    toggleItemSelection(key);
    return;
  }

  const actionBtn = e.target.closest('[data-item-action]');
  if (actionBtn) {
    e.stopPropagation();
    const action = actionBtn.dataset.itemAction;
    if (action === 'sheet') {
      itemHandlers.onOpenRowSheet(entry);
    } else if (action === 'preview') {
      if (entry.isFolder) itemHandlers.onOpenFolder(entry.key);
      else itemHandlers.onOpenPreview(entry.file);
    } else {
      itemHandlers.onItemAction(action, key, entry);
    }
    return;
  }

  if (entry.isFolder) itemHandlers.onOpenFolder(entry.key);
  else itemHandlers.onOpenPreview(entry.file);
}

function handleContainerKeydown(e, rowSelector) {
  if (e.key !== 'Enter') return;
  if (e.target.closest('button, input, a, select, textarea')) return;
  const containerEl = e.target.closest(rowSelector);
  if (!containerEl) return;
  const key = containerEl.dataset.key;
  const entry = renderedItemMap.get(key);
  if (!entry) return;
  e.preventDefault();
  if (entry.isFolder) itemHandlers.onOpenFolder(entry.key);
  else itemHandlers.onOpenPreview(entry.file);
}

dom.fileTbody?.addEventListener('click', e => handleContainerClick(e, 'tr[data-key]'));
dom.fileGrid?.addEventListener('click', e => handleContainerClick(e, '.grid-item[data-key]'));
dom.fileTbody?.addEventListener('keydown', e => handleContainerKeydown(e, 'tr[data-key]'));
dom.fileGrid?.addEventListener('keydown', e => handleContainerKeydown(e, '.grid-item[data-key]'));

export function applyViewMode() {
  const isList = state.viewMode === 'list';
  dom.fileListView.hidden = !isList || state.loading;
  dom.fileGridView.hidden = isList || state.loading;
  dom.btnViewList.classList.toggle('active', isList);
  dom.btnViewGrid.classList.toggle('active', !isList);
  dom.btnViewList?.setAttribute('aria-pressed', String(isList));
  dom.btnViewGrid?.setAttribute('aria-pressed', String(!isList));
  document.body.classList.toggle('view-grid', !isList);
  syncSortMenuUI();
}
