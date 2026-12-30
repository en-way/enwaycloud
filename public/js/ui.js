/**
 * public/js/ui.js
 * 侧边栏导航/目录树/抽屉、本地分类筛选、面包屑、双端列表/网格与底部浮动选择栏渲染
 */

import {
  formatSize,
  formatDate,
  getFileName,
  getExt,
  getFileType,
  getFileCategory,
  isThumbnailSupported,
  escapeHtml,
  renderSvgIcon,
  renderFileBadge,
  hasFullVirtualTree,
} from './config.js?v=20261230_01';
import {
  state,
  dom,
  syncBodyScrollLock,
  activateFocusTrap,
  deactivateFocusTrap,
} from './state.js?v=20261230_01';
import { buildMediaUrl } from './api.js?v=20261230_01';
import { dirCache, updateStorageUI, getFolderStats } from './cache.js?v=20261230_01';

export function formatFolderMeta(stats) {
  if (!stats) {
    return {
      sizeText: '—',
      dateText: '—',
      listSubText: '文件夹',
      gridSubText: '文件夹',
    };
  }
  const sizeText = formatSize(stats.size);
  const dateText = formatDate(stats.latestUploaded);
  const hasDate = dateText !== '—';
  if (stats.fileCount === 0) {
    const label = stats.subfolderCount > 0 ? `${stats.subfolderCount} 个子目录` : '空文件夹';
    return {
      sizeText,
      dateText,
      listSubText: hasDate ? `${label} · ${dateText}` : label,
      gridSubText: label,
    };
  }
  const countAndSize = `${stats.fileCount} 个文件 · ${sizeText}`;
  return {
    sizeText,
    dateText,
    listSubText: hasDate ? `${countAndSize} · ${dateText}` : countAndSize,
    gridSubText: countAndSize,
  };
}

const TYPE_FILTER_LABELS = {
  all:     '全部文件',
  starred: '我的收藏',
  image:   '图片',
  video:   '视频',
  doc:     '文档',
  archive: '压缩包',
};

const SORT_LABELS = {
  name: '名称',
  size: '大小',
  date: '时间',
};

const ROW_ACTION_ICONS = {
  preview: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  download: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
  star: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  starFilled: `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
  note: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  share: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>`,
  rename: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`,
  move: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><polyline points="12 11 15 14 12 17"/><line x1="9" x2="15" y1="14" y2="14"/></svg>`,
  delete: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
  more: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="19" r="1.3" fill="currentColor"/></svg>`,
};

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
  if (wasOpen) {
    deactivateFocusTrap(dom.sidebar);
  }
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

// ─── 侧边栏快捷分类（零新增 API + 本地实时文件计数） ───────────────────────────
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

// ─── 顶栏毛玻璃排序菜单（桌面网格视图 & 手机端） ──────────────────────────────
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
    // 大小与修改时间默认降序（先看最大/最新），名称默认升序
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

export function setTypeFilter(type) {
  if (!TYPE_FILTER_LABELS[type]) type = 'all';
  if (type !== 'all' && type !== 'starred' && !state.isVirtualTree) {
    return;
  }
  state.typeFilter = type;
  state.selectedKeys.clear();
  updateSelectionUI();
  closeDrawer();
  renderFileList();
}

dom.typeNav?.addEventListener('click', e => {
  const btn = e.target.closest('[data-type]');
  if (!btn || btn.disabled) return;
  setTypeFilter(btn.dataset.type);
});

export function filterObjectsByQuery(items, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return Array.isArray(items) ? items : [];
  const terms = q.split(/\s+/).filter(Boolean);
  return (Array.isArray(items) ? items : []).filter(item => {
    const key = typeof item === 'string' ? item : (item?.key || '');
    if (!key) return false;
    const haystack = key.toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

let searchDebounceTimer = null;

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
  const apply = () => {
    state.selectedKeys.clear();
    updateSelectionUI();
    renderFileList();
  };
  if (immediate || !next.trim()) {
    apply();
  } else {
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      apply();
    }, 100);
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
  state.searchQuery = '';
  if (dom.searchInput) dom.searchInput.value = '';
  if (dom.btnClearSearch) dom.btnClearSearch.hidden = true;
}

dom.btnClearFilter?.addEventListener('click', () => {
  if (state.searchQuery.trim() || searchDebounceTimer) {
    clearSearchState();
  }
  setTypeFilter('all');
});

// ─── 侧边栏虚拟目录树（纯本地推导） ───────────────────────────────────────────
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
      if (idx > 0) {
        addFolderPrefix(obj.key.slice(0, idx + 1));
      }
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
    if (isExpanded) {
      state.sidebarExpanded.delete(pfx);
    } else {
      state.sidebarExpanded.add(pfx);
    }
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

  // 手机端路径很长时自动滚到最右侧查看当前目录
  requestAnimationFrame(() => {
    const scroller = dom.breadcrumb?.parentElement || dom.breadcrumb;
    if (scroller) {
      scroller.scrollLeft = scroller.scrollWidth;
    }
  });
}

// ─── 视图数据过滤与排序 ────────────────────────────────────────────────────────
function getDisplayedItems() {
  const query = (state.searchQuery || '').trim();
  const isStarredView = state.typeFilter === 'starred';
  const hasType = !isStarredView && state.typeFilter !== 'all' && Array.isArray(state.allObjects);
  const canGlobalSearch = hasFullVirtualTree(state);

  if (isStarredView) {
    const metaMap = state.fileMeta instanceof Map ? state.fileMeta : new Map();
    const byKey = new Map();
    for (const obj of (state.allObjects || [])) {
      if (obj?.key && !obj.key.endsWith('/')) byKey.set(obj.key, obj);
    }
    for (const f of (state.files || [])) {
      if (f?.key && !f.key.endsWith('/')) byKey.set(f.key, f);
    }
    let starredFiles = [];
    for (const [k, m] of metaMap.entries()) {
      if (!m?.starred) continue;
      starredFiles.push(byKey.get(k) || { key: k, size: 0, uploaded: m.updatedAt || null });
    }
    if (query) {
      starredFiles = filterObjectsByQuery(starredFiles, query);
    }
    return {
      folders: [],
      files: starredFiles,
      isFiltered: true,
      searchScope: 'all',
    };
  }

  if (!query && !hasType) {
    return {
      folders: state.folders,
      files: state.files,
      isFiltered: false,
      searchScope: null,
    };
  }

  if (query && !canGlobalSearch) {
    const matchedFolders = hasType ? [] : filterObjectsByQuery(state.folders, query);
    const matchedFiles = filterObjectsByQuery(state.files, query);
    return {
      folders: matchedFolders,
      files: matchedFiles,
      isFiltered: true,
      searchScope: 'dir',
    };
  }

  let matched = (state.allObjects || []).filter(obj => obj?.key && !obj.key.endsWith('/'));
  if (hasType) {
    matched = matched.filter(obj => getFileCategory(obj.key) === state.typeFilter);
  }
  if (query) {
    matched = filterObjectsByQuery(matched, query);
  }
  return {
    folders: [],
    files: matched,
    isFiltered: true,
    searchScope: query ? 'all' : null,
  };
}

function getSortedItems() {
  const { folders, files, isFiltered, searchScope } = getDisplayedItems();
  const { sortKey, sortDir } = state;

  const sortedFolders = [...folders].sort((a, b) => {
    const nameA = getFileName(a).toLowerCase();
    const nameB = getFileName(b).toLowerCase();
    if (sortKey === 'name') {
      return sortDir === 'asc' ? nameA.localeCompare(nameB) : nameB.localeCompare(nameA);
    }
    if (sortKey === 'size') {
      const sa = getFolderStats(a)?.size ?? -1;
      const sb = getFolderStats(b)?.size ?? -1;
      if (sa !== sb) return sortDir === 'asc' ? sa - sb : sb - sa;
      return nameA.localeCompare(nameB);
    }
    if (sortKey === 'date') {
      const da = getFolderStats(a)?.latestTs ?? 0;
      const db = getFolderStats(b)?.latestTs ?? 0;
      if (da !== db) return sortDir === 'asc' ? da - db : db - da;
      return nameA.localeCompare(nameB);
    }
    return 0;
  });

  const sortedFiles = [...files].sort((a, b) => {
    if (sortKey === 'name') {
      const na = getFileName(a.key).toLowerCase();
      const nb = getFileName(b.key).toLowerCase();
      return sortDir === 'asc' ? na.localeCompare(nb) : nb.localeCompare(na);
    }
    if (sortKey === 'size') {
      return sortDir === 'asc' ? (a.size || 0) - (b.size || 0) : (b.size || 0) - (a.size || 0);
    }
    if (sortKey === 'date') {
      const rawA = a.uploaded ? Date.parse(a.uploaded) : NaN;
      const rawB = b.uploaded ? Date.parse(b.uploaded) : NaN;
      const da = Number.isFinite(rawA) ? rawA : 0;
      const db = Number.isFinite(rawB) ? rawB : 0;
      if (da !== db) return sortDir === 'asc' ? da - db : db - da;
      return getFileName(a.key).toLowerCase().localeCompare(getFileName(b.key).toLowerCase());
    }
    return 0;
  });

  return { sortedFolders, sortedFiles, isFiltered, searchScope };
}

export function getCurrentOrderedFiles() {
  return getSortedItems().sortedFiles;
}

// ─── 选择联动 & 底部毛玻璃浮动操作条 ───────────────────────────────────────────
export function toggleItemSelection(key) {
  if (state.selectedKeys.has(key)) {
    state.selectedKeys.delete(key);
  } else {
    state.selectedKeys.add(key);
  }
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

  // 统一安全排序：下载 → 移动 → 重命名 → 删除 | 取消（含文件夹或 >=3 文件自动切换为打包下载）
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

// ─── 列表与网格主渲染 ──────────────────────────────────────────────────────────
function syncEmptyHintCopy(hintEl, isFiltered) {
  if (!hintEl) return;
  const titleEl = hintEl.querySelector('.empty-title');
  const subEl = hintEl.querySelector('.empty-sub');
  const retryBtn = hintEl.querySelector('[data-empty-retry]');
  const loadErr = !state.loading && state.loadError ? String(state.loadError) : '';
  if (loadErr) {
    hintEl.classList?.add('is-error');
    if (titleEl) titleEl.textContent = '加载文件列表失败';
    if (subEl) subEl.textContent = loadErr;
    if (retryBtn) retryBtn.hidden = false;
    return;
  }
  hintEl.classList?.remove('is-error');
  if (retryBtn) retryBtn.hidden = true;
  const query = (state.searchQuery || '').trim();
  if (query) {
    if (titleEl) titleEl.textContent = `未找到匹配「${query}」的文件`;
    if (subEl) subEl.textContent = '可尝试更短的关键词，或按 Esc 清空搜索';
  } else if (isFiltered) {
    const label = TYPE_FILTER_LABELS[state.typeFilter] || '该分类';
    if (titleEl) titleEl.textContent = `暂无「${label}」文件`;
    if (subEl) subEl.textContent = '可切换左侧其他分类，或返回目录浏览全部内容';
  } else {
    if (titleEl) titleEl.textContent = '当前目录为空';
    if (subEl) subEl.textContent = '拖拽文件到此处，或点击上传按钮添加文件';
  }
}

document.querySelectorAll?.('[data-empty-retry]')?.forEach(btn => {
  btn.addEventListener('click', () => itemHandlers.onRetryLoad());
});

let lastStaggerKey = '';

export function renderFileList() {
  const { sortedFolders, sortedFiles, isFiltered, searchScope } = getSortedItems();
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
        const scopeLabel = searchScope === 'dir' ? '当前目录搜索' : '全盘搜索';
        const typePart = state.typeFilter !== 'all' ? `（分类：${label}）` : '';
        dom.filterBannerText.textContent = `正在${scopeLabel}「${query}」${typePart} · 命中 ${totalCount} 项`;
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
          if (stat && stat.size > 0) {
            currentTotalSize += stat.size;
          }
        }
      }
      if (currentTotalSize > 0) {
        text += ` (${formatSize(currentTotalSize)})`;
      }
      dom.fileCount.innerHTML = `<span class="count-full">${escapeHtml(text)}</span><span class="count-short">${totalCount} 项</span>`;
    } else {
      dom.fileCount.innerHTML = '';
    }
  }

  renderedItemMap.clear();

  // 仅在切换目录、切换分类或切换视图模式时播放交错渐入，搜索输入/排序/单文件操作不重播闪烁
  const staggerKey = `${state.currentPrefix}\x00${state.typeFilter}\x00${state.viewMode}`;
  const shouldAnimate = staggerKey !== lastStaggerKey;
  lastStaggerKey = staggerKey;

  if (state.viewMode === 'list') {
    renderListView(sortedFolders, sortedFiles, isFiltered, shouldAnimate);
  } else {
    renderGridView(sortedFolders, sortedFiles, isFiltered, shouldAnimate);
  }
  updateSelectionUI();
}

function buildRowActionsHtml(isFolder, isStarred = false) {
  const previewLabel = isFolder ? '打开文件夹' : '预览';
  const downloadLabel = isFolder ? '打包下载文件夹 (.zip)' : '下载';
  return `
    <div class="row-actions-wrap">
      <div class="row-hover-actions">
        <button type="button" class="row-action-btn" data-item-action="preview" title="${previewLabel}" aria-label="${previewLabel}">${ROW_ACTION_ICONS.preview}</button>
        <button type="button" class="row-action-btn" data-item-action="download" title="${downloadLabel}" aria-label="${downloadLabel}">${ROW_ACTION_ICONS.download}</button>
        ${isFolder ? '' : `<button type="button" class="row-action-btn ${isStarred ? 'is-starred' : ''}" data-item-action="star" title="${isStarred ? '取消收藏' : '收藏星标'}" aria-label="${isStarred ? '取消收藏' : '收藏星标'}">${isStarred ? ROW_ACTION_ICONS.starFilled : ROW_ACTION_ICONS.star}</button>`}
        ${isFolder ? '' : `<button type="button" class="row-action-btn" data-item-action="note" title="编辑备注" aria-label="编辑备注">${ROW_ACTION_ICONS.note}</button>`}
        ${isFolder ? '' : `<button type="button" class="row-action-btn" data-item-action="share" title="分享下载链接" aria-label="分享下载链接">${ROW_ACTION_ICONS.share}</button>`}
        <button type="button" class="row-action-btn" data-item-action="rename" title="重命名" aria-label="重命名">${ROW_ACTION_ICONS.rename}</button>
        <button type="button" class="row-action-btn" data-item-action="move" title="移动" aria-label="移动">${ROW_ACTION_ICONS.move}</button>
        <button type="button" class="row-action-btn is-danger" data-item-action="delete" title="删除" aria-label="删除">${ROW_ACTION_ICONS.delete}</button>
      </div>
      <button type="button" class="btn-row-more" data-item-action="sheet" aria-label="更多操作" title="更多操作">
        ${ROW_ACTION_ICONS.more}
      </button>
    </div>`;
}

function renderListView(folders, files, isFiltered, shouldAnimate = false) {
  dom.fileTbody.innerHTML = '';
  const isEmpty = folders.length === 0 && files.length === 0;
  syncEmptyHintCopy(dom.emptyHint, isFiltered);
  dom.emptyHint.hidden = !isEmpty || state.loading;

  let animIndex = 0;
  const frag = document.createDocumentFragment();

  folders.forEach(folderPrefix => {
    const name = getFileName(folderPrefix) || folderPrefix;
    const isSelected = state.selectedKeys.has(folderPrefix);
    const folderMeta = formatFolderMeta(getFolderStats(folderPrefix));
    renderedItemMap.set(folderPrefix, { isFolder: true, key: folderPrefix, file: null });

    const tr = document.createElement('tr');
    tr.dataset.key = folderPrefix;
    tr.tabIndex = 0;
    if (isSelected) tr.classList.add('row-selected');
    if (shouldAnimate && animIndex < 15) {
      tr.classList.add('stagger-in');
      tr.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    tr.innerHTML = `
      <td class="col-checkbox">
        <input type="checkbox" class="custom-checkbox item-checkbox" data-key="${escapeHtml(folderPrefix)}" ${isSelected ? 'checked' : ''} aria-label="选择文件夹" />
      </td>
      <td class="col-name">
        <div class="file-name-cell">
          ${renderFileBadge('folder', 'md')}
          <div class="file-name-info">
            <div class="file-name-row">
              <span class="file-name-text folder" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            </div>
            <span class="file-meta-sub">${escapeHtml(folderMeta.listSubText)}</span>
          </div>
        </div>
      </td>
      <td class="col-size">${escapeHtml(folderMeta.sizeText)}</td>
      <td class="col-date">${escapeHtml(folderMeta.dateText)}</td>
      <td class="col-actions">${buildRowActionsHtml(true)}</td>`;

    frag.appendChild(tr);
  });

  files.forEach(file => {
    const name = getFileName(file.key);
    const type = getFileType(file.key);
    const isSelected = state.selectedKeys.has(file.key);
    const fMeta = state.fileMeta instanceof Map ? state.fileMeta.get(file.key) : null;
    const isStarred = Boolean(fMeta?.starred);
    const noteText = fMeta?.note || '';
    renderedItemMap.set(file.key, { isFolder: false, key: file.key, file });

    const formattedSize = formatSize(file.size);
    const formattedDate = formatDate(file.uploaded);
    const lastSlash = file.key.lastIndexOf('/');
    const parentDir = lastSlash >= 0 ? file.key.slice(0, lastSlash + 1) : '';
    const subParts = [];
    if (isFiltered && parentDir) subParts.push(escapeHtml(parentDir));
    subParts.push(formattedSize, formattedDate);
    const subLine = subParts.join(' · ');

    const tr = document.createElement('tr');
    tr.dataset.key = file.key;
    tr.tabIndex = 0;
    if (isSelected) tr.classList.add('row-selected');
    if (shouldAnimate && animIndex < 15) {
      tr.classList.add('stagger-in');
      tr.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    tr.innerHTML = `
      <td class="col-checkbox">
        <input type="checkbox" class="custom-checkbox item-checkbox" data-key="${escapeHtml(file.key)}" ${isSelected ? 'checked' : ''} aria-label="选择文件" />
      </td>
      <td class="col-name">
        <div class="file-name-cell">
          ${renderFileBadge(type, 'md')}
          <div class="file-name-info">
            <div class="file-name-row">
              <span class="file-name-text" title="${escapeHtml(file.key)}">${escapeHtml(name)}</span>
              ${isStarred ? '<span class="file-star-dot" title="已收藏" aria-label="已收藏">★</span>' : ''}
            </div>
            ${noteText ? `<span class="file-note-chip" title="${escapeHtml(noteText)}">📝 ${escapeHtml(noteText)}</span>` : ''}
            <span class="file-meta-sub">${subLine}</span>
          </div>
        </div>
      </td>
      <td class="col-size">${formattedSize}</td>
      <td class="col-date">${formattedDate}</td>
      <td class="col-actions">${buildRowActionsHtml(false, isStarred)}</td>`;

    frag.appendChild(tr);
  });

  dom.fileTbody.appendChild(frag);

  document.querySelectorAll('.file-table th[data-sort]').forEach(th => {
    th.classList.remove('sorted-asc', 'sorted-desc');
    const icon = th.querySelector('.sort-icon');
    if (th.dataset.sort === state.sortKey) {
      const isAsc = state.sortDir === 'asc';
      th.classList.add(isAsc ? 'sorted-asc' : 'sorted-desc');
      th.setAttribute('aria-sort', isAsc ? 'ascending' : 'descending');
      if (icon) icon.textContent = isAsc ? '↑' : '↓';
    } else {
      th.setAttribute('aria-sort', 'none');
      if (icon) icon.textContent = '↕';
    }
  });
}

function buildGridActionsHtml(isFolder, isStarred = false) {
  const downloadLabel = isFolder ? '打包下载文件夹 (.zip)' : '下载';
  return `
    <div class="grid-card-actions">
      <div class="grid-hover-actions">
        <button type="button" class="row-action-btn" data-item-action="download" title="${downloadLabel}" aria-label="${downloadLabel}">${ROW_ACTION_ICONS.download}</button>
        ${isFolder ? '' : `<button type="button" class="row-action-btn ${isStarred ? 'is-starred' : ''}" data-item-action="star" title="${isStarred ? '取消收藏' : '收藏星标'}" aria-label="${isStarred ? '取消收藏' : '收藏星标'}">${isStarred ? ROW_ACTION_ICONS.starFilled : ROW_ACTION_ICONS.star}</button>`}
        ${isFolder ? '' : `<button type="button" class="row-action-btn" data-item-action="share" title="分享下载链接" aria-label="分享下载链接">${ROW_ACTION_ICONS.share}</button>`}
        <button type="button" class="row-action-btn" data-item-action="sheet" title="更多操作" aria-label="更多操作">${ROW_ACTION_ICONS.more}</button>
      </div>
      <button type="button" class="grid-more-btn" data-item-action="sheet" aria-label="更多操作" title="更多操作">
        ${ROW_ACTION_ICONS.more}
      </button>
    </div>`;
}

function renderGridView(folders, files, isFiltered, shouldAnimate = false) {
  dom.fileGrid.innerHTML = '';
  const isEmpty = folders.length === 0 && files.length === 0;
  syncEmptyHintCopy(dom.emptyHintGrid, isFiltered);
  dom.emptyHintGrid.hidden = !isEmpty || state.loading;

  let animIndex = 0;
  const frag = document.createDocumentFragment();

  folders.forEach(folderPrefix => {
    const name = getFileName(folderPrefix) || folderPrefix;
    const isSelected = state.selectedKeys.has(folderPrefix);
    const folderMeta = formatFolderMeta(getFolderStats(folderPrefix));
    renderedItemMap.set(folderPrefix, { isFolder: true, key: folderPrefix, file: null });

    const item = document.createElement('div');
    item.className = 'grid-item';
    item.dataset.key = folderPrefix;
    item.tabIndex = 0;
    if (isSelected) item.classList.add('card-selected');
    if (shouldAnimate && animIndex < 15) {
      item.classList.add('stagger-in');
      item.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    item.innerHTML = `
      <input type="checkbox" class="custom-checkbox grid-item-checkbox item-checkbox" data-key="${escapeHtml(folderPrefix)}" ${isSelected ? 'checked' : ''} aria-label="选择文件夹" />
      ${buildGridActionsHtml(true)}
      <div class="grid-media-box">
        <div class="grid-stage-card is-folder">
          ${renderFileBadge('folder', 'lg')}
        </div>
      </div>
      <div class="grid-item-name-row">
        <span class="grid-item-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
      </div>
      <span class="grid-item-sub">${escapeHtml(folderMeta.gridSubText)}</span>`;

    frag.appendChild(item);
  });

  files.forEach(file => {
    const name = getFileName(file.key);
    const type = getFileType(file.key);
    const isSelected = state.selectedKeys.has(file.key);
    const fMeta = state.fileMeta instanceof Map ? state.fileMeta.get(file.key) : null;
    const isStarred = Boolean(fMeta?.starred);
    const noteText = fMeta?.note || '';
    renderedItemMap.set(file.key, { isFolder: false, key: file.key, file });

    const showThumb = isThumbnailSupported(file.key, file.size);
    const rawExt = getExt(file.key);
    const extLabel = rawExt && rawExt.length <= 5 ? rawExt.toUpperCase() : '';
    const mediaHtml = showThumb
      ? `<div class="grid-thumb-wrap">
           <img class="grid-thumb" src="${escapeHtml(buildMediaUrl(file.key, file.etag || file.uploaded))}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" />
           <div class="grid-thumb-fallback" hidden>
             <div class="grid-stage-card is-${type}">
               ${renderFileBadge(type, 'lg')}
               ${extLabel ? `<span class="grid-ext-pill">${escapeHtml(extLabel)}</span>` : ''}
             </div>
           </div>
         </div>`
      : `<div class="grid-stage-card is-${type}">
           ${renderFileBadge(type, 'lg')}
           ${extLabel ? `<span class="grid-ext-pill">${escapeHtml(extLabel)}</span>` : ''}
         </div>`;

    const lastSlash = file.key.lastIndexOf('/');
    const parentDir = lastSlash >= 0 ? file.key.slice(0, lastSlash + 1) : '';
    const subText = isFiltered && parentDir
      ? `${escapeHtml(parentDir)} · ${formatSize(file.size)}`
      : formatSize(file.size);

    const item = document.createElement('div');
    item.className = 'grid-item';
    item.dataset.key = file.key;
    item.tabIndex = 0;
    if (isSelected) item.classList.add('card-selected');
    if (shouldAnimate && animIndex < 15) {
      item.classList.add('stagger-in');
      item.style.setProperty('--stagger-delay', `${animIndex * 15}ms`);
    }
    animIndex++;

    item.innerHTML = `
      <input type="checkbox" class="custom-checkbox grid-item-checkbox item-checkbox" data-key="${escapeHtml(file.key)}" ${isSelected ? 'checked' : ''} aria-label="选择文件" />
      ${buildGridActionsHtml(false, isStarred)}
      <div class="grid-media-box">
        ${mediaHtml}
      </div>
      <div class="grid-item-name-row">
        <span class="grid-item-name" title="${escapeHtml(file.key)}">${escapeHtml(name)}</span>
        ${isStarred ? '<span class="file-star-dot" title="已收藏" aria-label="已收藏">★</span>' : ''}
      </div>
      <span class="grid-item-sub">${subText}</span>
      ${noteText ? `<span class="grid-item-note" title="${escapeHtml(noteText)}">📝 ${escapeHtml(noteText)}</span>` : ''}`;

    frag.appendChild(item);
  });

  dom.fileGrid.appendChild(frag);
}

// 网格缩略图加载失败时无声回退到文件类型彩色徽标（捕获阶段监听 error）
dom.fileGrid?.addEventListener('error', e => {
  const img = e.target;
  if (!img || !img.classList?.contains('grid-thumb')) return;
  img.hidden = true;
  const fallback = img.nextElementSibling;
  if (fallback && fallback.classList.contains('grid-thumb-fallback')) {
    fallback.hidden = false;
  }
}, true);

// 列表与网格统一事件委托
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

  if (entry.isFolder) {
    itemHandlers.onOpenFolder(entry.key);
  } else {
    itemHandlers.onOpenPreview(entry.file);
  }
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
  if (entry.isFolder) {
    itemHandlers.onOpenFolder(entry.key);
  } else {
    itemHandlers.onOpenPreview(entry.file);
  }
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
