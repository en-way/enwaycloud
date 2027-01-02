/**
 * public/js/ui/filter.js
 * 视图数据过滤、关键词匹配、目录元信息格式化、排序与空态文案同步
 */

import {
  formatSize,
  formatDate,
  getFileName,
  getFileCategory,
  hasFullVirtualTree,
} from '../config.js?v=20270102_02';
import { state } from '../state.js?v=20270102_02';
import { getFolderStats } from '../cache.js?v=20270102_02';

export const TYPE_FILTER_LABELS = {
  all:     '全部文件',
  starred: '我的收藏',
  image:   '图片',
  video:   '视频',
  doc:     '文档',
  archive: '压缩包',
};

export const SORT_LABELS = {
  name: '名称',
  size: '大小',
  date: '时间',
};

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

export function isNoteMatchedByQuery(noteText, rawQuery) {
  const note = String(noteText || '').trim().toLowerCase();
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!note || !q) return false;
  const terms = q.split(/\s+/).filter(Boolean);
  return terms.some(term => note.includes(term));
}

export function filterObjectsByQuery(items, rawQuery, fileMetaMap = state.fileMeta) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return Array.isArray(items) ? items : [];
  const terms = q.split(/\s+/).filter(Boolean);
  const metaMap = fileMetaMap instanceof Map ? fileMetaMap : null;
  return (Array.isArray(items) ? items : []).filter(item => {
    const key = typeof item === 'string' ? item : (item?.key || '');
    if (!key) return false;
    const keyHaystack = key.toLowerCase();
    const noteRaw = typeof item === 'object' && item && typeof item.note === 'string'
      ? item.note
      : (metaMap?.get(key)?.note || '');
    const noteHaystack = String(noteRaw || '').toLowerCase();
    return terms.every(term => keyHaystack.includes(term) || (noteHaystack && noteHaystack.includes(term)));
  });
}

export function getDisplayedItems() {
  const query = (state.searchQuery || '').trim();
  const isStarredView = state.typeFilter === 'starred';
  const hasType = !isStarredView && state.typeFilter !== 'all' && Array.isArray(state.allObjects);
  const canGlobalSearch = hasFullVirtualTree(state);
  const ss = state.serverSearch;
  const hasAuthoritativeServerSearch = Boolean(
    query && ss && ss.query === query && ss.type === state.typeFilter && Array.isArray(ss.files)
  );
  const searchLoading = Boolean(
    query && ss && ss.query === query && ss.type === state.typeFilter && ss.loading
  );

  if (hasAuthoritativeServerSearch) {
    return {
      folders: [],
      files: ss.files,
      isFiltered: true,
      searchScope: 'all',
      searchSource: 'd1',
      searchTruncated: Boolean(ss.truncated),
      searchLoading: false,
    };
  }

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
      searchSource: 'local',
      searchTruncated: false,
      searchLoading,
    };
  }

  if (!query && !hasType) {
    return {
      folders: state.folders,
      files: state.files,
      isFiltered: false,
      searchScope: null,
      searchSource: null,
      searchTruncated: false,
      searchLoading: false,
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
      searchSource: 'local',
      searchTruncated: false,
      searchLoading,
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
    searchSource: query ? 'local' : null,
    searchTruncated: false,
    searchLoading,
  };
}

export function getSortedItems() {
  const { folders, files, isFiltered, searchScope, searchSource, searchTruncated, searchLoading } = getDisplayedItems();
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

  return { sortedFolders, sortedFiles, isFiltered, searchScope, searchSource, searchTruncated, searchLoading };
}

export function syncEmptyHintCopy(hintEl, isFiltered) {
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
