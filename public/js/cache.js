/**
 * public/js/cache.js
 * localStorage 目录/虚拟树持久化缓存、预览内存池、容量状态同步与本地乐观更新
 */

import {
  DIR_CACHE_TTL,
  STORAGE_CACHE_KEY,
  STORAGE_TREE_KEY,
  STORAGE_USAGE_KEY,
  TOTAL_CAPACITY_BYTES,
  MAX_HEIC_CACHE_ITEMS,
  MAX_TEXT_CACHE_ITEMS,
  MAX_TEXT_CACHE_BYTES,
  MAX_XLSX_CACHE_ITEMS,
  MAX_XLSX_CACHE_BYTES,
  formatSize,
  getFileCategory,
  escapeHtml,
} from './config.js?v=20270102_02';
import { state, dom, saveVirtualTreeToStorage } from './state.js?v=20270102_02';

const STORAGE_CATEGORIES = [
  { key: 'image',   label: '图片',   color: '#34C759' },
  { key: 'video',   label: '视频',   color: '#AF52DE' },
  { key: 'doc',     label: '文档',   color: '#007AFF' },
  { key: 'archive', label: '压缩包', color: '#FF9500' },
  { key: 'other',   label: '其他',   color: '#AEAEB2' },
];

let uiCallbacks = {
  renderFileList: () => {},
  updateSelectionUI: () => {},
};

export function registerCacheUiCallbacks(callbacks) {
  uiCallbacks = { ...uiCallbacks, ...callbacks };
}

function loadDirCacheFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_CACHE_KEY);
    if (!raw) return new Map();
    const data = JSON.parse(raw);
    const map = new Map();
    const now = Date.now();
    for (const [k, v] of Object.entries(data)) {
      if (now - v.timestamp < DIR_CACHE_TTL) {
        map.set(k, v);
      }
    }
    return map;
  } catch (_) {
    return new Map();
  }
}

export const dirCache = loadDirCacheFromStorage();

export function saveDirCacheToStorage() {
  try {
    const obj = Object.fromEntries(dirCache);
    localStorage.setItem(STORAGE_CACHE_KEY, JSON.stringify(obj));
  } catch (_) {}
}

const STORAGE_PDF_PROGRESS_KEY = 'r2_pdf_progress_v1';
const MAX_PDF_PROGRESS_ITEMS = 50;

export const textPreviewCache = new Map(); // key -> { value: string, bytes: number, version: string }
export const heicPreviewCache = new Map(); // key -> { url: string, version: string }
export const xlsxPreviewCache = new Map(); // key -> { value: ArrayBuffer, bytes: number, version: string }

let textPreviewCacheBytes = 0;
let xlsxPreviewCacheBytes = 0;

export function getTextCache(key, version = '') {
  if (!textPreviewCache.has(key)) return null;
  const entry = textPreviewCache.get(key);
  const entryVer = (entry && typeof entry === 'object') ? (entry.version || '') : '';
  if (version && entryVer !== version) {
    deleteTextCache(key);
    return null;
  }
  textPreviewCache.delete(key);
  textPreviewCache.set(key, entry);
  return typeof entry === 'string' ? entry : entry.value;
}

export function setTextCache(key, text, version = '') {
  if (typeof text !== 'string') return;
  const bytes = text.length * 2;
  if (bytes > MAX_TEXT_CACHE_BYTES) return;
  deleteTextCache(key);
  textPreviewCache.set(key, { value: text, bytes, version: version || '' });
  textPreviewCacheBytes += bytes;
  while (textPreviewCache.size > MAX_TEXT_CACHE_ITEMS || textPreviewCacheBytes > MAX_TEXT_CACHE_BYTES) {
    const oldestKey = textPreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteTextCache(oldestKey);
  }
}

export function deleteTextCache(key) {
  if (!textPreviewCache.has(key)) return;
  const entry = textPreviewCache.get(key);
  textPreviewCacheBytes = Math.max(0, textPreviewCacheBytes - (entry?.bytes || 0));
  textPreviewCache.delete(key);
}

export function clearTextCache() {
  textPreviewCache.clear();
  textPreviewCacheBytes = 0;
}

export function getXlsxCache(key, version = '') {
  if (!xlsxPreviewCache.has(key)) return null;
  const entry = xlsxPreviewCache.get(key);
  const entryVer = (entry && !(entry instanceof ArrayBuffer)) ? (entry.version || '') : '';
  if (version && entryVer !== version) {
    deleteXlsxCache(key);
    return null;
  }
  xlsxPreviewCache.delete(key);
  xlsxPreviewCache.set(key, entry);
  return entry instanceof ArrayBuffer ? entry : entry.value;
}

export function setXlsxCache(key, buffer, version = '') {
  if (!(buffer instanceof ArrayBuffer)) return;
  const bytes = buffer.byteLength || 0;
  if (bytes > MAX_XLSX_CACHE_BYTES) return;
  deleteXlsxCache(key);
  xlsxPreviewCache.set(key, { value: buffer, bytes, version: version || '' });
  xlsxPreviewCacheBytes += bytes;
  while (xlsxPreviewCache.size > MAX_XLSX_CACHE_ITEMS || xlsxPreviewCacheBytes > MAX_XLSX_CACHE_BYTES) {
    const oldestKey = xlsxPreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteXlsxCache(oldestKey);
  }
}

export function deleteXlsxCache(key) {
  if (!xlsxPreviewCache.has(key)) return;
  const entry = xlsxPreviewCache.get(key);
  xlsxPreviewCacheBytes = Math.max(0, xlsxPreviewCacheBytes - (entry?.bytes || 0));
  xlsxPreviewCache.delete(key);
}

export function clearXlsxCache() {
  xlsxPreviewCache.clear();
  xlsxPreviewCacheBytes = 0;
}

function loadPdfProgressMap() {
  try {
    const raw = localStorage.getItem(STORAGE_PDF_PROGRESS_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' ? Object.entries(parsed) : []);
    const map = new Map();
    for (const [k, v] of entries) {
      if (typeof k === 'string' && Number.isInteger(v) && v >= 1) {
        map.set(k, v);
      }
    }
    return map;
  } catch (_) {
    return new Map();
  }
}

export function getPdfProgress(key) {
  if (!key || typeof key !== 'string') return null;
  const map = loadPdfProgressMap();
  const page = map.get(key);
  if (!Number.isInteger(page) || page < 1) return null;
  // 命中后刷新 LRU 顺序
  map.delete(key);
  map.set(key, page);
  try {
    localStorage.setItem(STORAGE_PDF_PROGRESS_KEY, JSON.stringify(Array.from(map.entries())));
  } catch (_) {}
  return page;
}

export function setPdfProgress(key, pageNum) {
  if (!key || typeof key !== 'string') return;
  const page = Number(pageNum);
  if (!Number.isInteger(page) || page < 1) return;
  const map = loadPdfProgressMap();
  map.delete(key);
  map.set(key, page);
  while (map.size > MAX_PDF_PROGRESS_ITEMS) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  try {
    localStorage.setItem(STORAGE_PDF_PROGRESS_KEY, JSON.stringify(Array.from(map.entries())));
  } catch (_) {}
}

export function getHeicCache(key, version = '') {
  if (!heicPreviewCache.has(key)) return null;
  const entry = heicPreviewCache.get(key);
  const url = typeof entry === 'string' ? entry : entry?.url;
  const entryVer = typeof entry === 'string' ? '' : (entry?.version || '');
  if (!url || (version && entryVer !== version)) {
    revokeHeicCacheKey(key);
    return null;
  }
  // 命中后移至队尾维持 LRU 顺序
  heicPreviewCache.delete(key);
  heicPreviewCache.set(key, entry);
  return url;
}

export function setHeicCache(key, objectUrl, version = '') {
  if (!objectUrl) return;
  if (heicPreviewCache.has(key)) {
    const oldEntry = heicPreviewCache.get(key);
    const oldUrl = typeof oldEntry === 'string' ? oldEntry : oldEntry?.url;
    if (oldUrl && oldUrl !== objectUrl) {
      try { URL.revokeObjectURL(oldUrl); } catch (_) {}
    }
    heicPreviewCache.delete(key);
  }
  heicPreviewCache.set(key, { url: objectUrl, version: version || '' });
  while (heicPreviewCache.size > MAX_HEIC_CACHE_ITEMS) {
    const oldestKey = heicPreviewCache.keys().next().value;
    revokeHeicCacheKey(oldestKey);
  }
}

export function revokeHeicCacheKey(key) {
  const entry = heicPreviewCache.get(key);
  const url = typeof entry === 'string' ? entry : entry?.url;
  if (url) {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }
  heicPreviewCache.delete(key);
}

export function clearHeicCache() {
  for (const entry of heicPreviewCache.values()) {
    const url = typeof entry === 'string' ? entry : entry?.url;
    if (url) {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }
  }
  heicPreviewCache.clear();
}

let lastStorageSignature = '';
let virtualTreeVersion = 0;
let cachedFolderStatsVersion = -1;
let cachedFolderStatsMap = null;

export function bumpVirtualTreeVersion() {
  virtualTreeVersion++;
  cachedFolderStatsVersion = -1;
  cachedFolderStatsMap = null;
}

/**
 * 基于全盘虚拟树一次性 O(N * depth) 聚合所有文件夹的递归大小、文件数、直接子目录数与最新修改时间
 * @param {Array<{key:string,size?:number,uploaded?:string|null}>} allObjects
 * @returns {Map<string, {size:number,fileCount:number,subfolderCount:number,latestUploaded:string|null,latestTs:number}>}
 */
export function computeFolderStatsMap(allObjects) {
  const rawMap = new Map();

  const ensureEntry = pfx => {
    let entry = rawMap.get(pfx);
    if (!entry) {
      entry = {
        size: 0,
        fileCount: 0,
        subfolders: new Set(),
        latestUploaded: null,
        latestTs: 0,
      };
      rawMap.set(pfx, entry);
    }
    return entry;
  };

  if (Array.isArray(allObjects)) {
    for (const obj of allObjects) {
      if (!obj || typeof obj.key !== 'string' || !obj.key) continue;
      const isDirPlaceholder = obj.key.endsWith('/') && (Number(obj.size) || 0) === 0;
      const ts = obj.uploaded ? Date.parse(obj.uploaded) : NaN;
      const hasValidTs = Number.isFinite(ts) && ts > 0;

      if (isDirPlaceholder) {
        const parts = obj.key.slice(0, -1).split('/').filter(Boolean);
        let cur = '';
        for (let i = 0; i < parts.length; i++) {
          const parent = cur;
          cur += parts[i] + '/';
          const entry = ensureEntry(cur);
          if (parent) {
            ensureEntry(parent).subfolders.add(cur);
          }
          if (hasValidTs && ts > entry.latestTs) {
            entry.latestTs = ts;
            entry.latestUploaded = obj.uploaded;
          }
        }
        continue;
      }

      const parts = obj.key.split('/').filter(Boolean);
      const dirDepth = parts.length - 1;
      if (dirDepth <= 0) continue;

      const fileSize = Math.max(0, Number(obj.size) || 0);
      let cur = '';
      for (let i = 0; i < dirDepth; i++) {
        const parent = cur;
        cur += parts[i] + '/';
        const entry = ensureEntry(cur);
        if (parent) {
          ensureEntry(parent).subfolders.add(cur);
        }
        entry.size += fileSize;
        entry.fileCount += 1;
        if (hasValidTs && ts > entry.latestTs) {
          entry.latestTs = ts;
          entry.latestUploaded = obj.uploaded;
        }
      }
    }
  }

  const result = new Map();
  for (const [pfx, entry] of rawMap.entries()) {
    result.set(pfx, {
      size: entry.size,
      fileCount: entry.fileCount,
      subfolderCount: entry.subfolders.size,
      latestUploaded: entry.latestUploaded,
      latestTs: entry.latestTs,
    });
  }
  return result;
}

/**
 * 获取全盘文件夹聚合统计缓存（降级模式返回 null，确保 0 额外请求与额度）
 */
export function getFolderStatsMap() {
  if (!state.isVirtualTree || !Array.isArray(state.allObjects)) return null;
  if (cachedFolderStatsVersion === virtualTreeVersion && cachedFolderStatsMap) {
    return cachedFolderStatsMap;
  }
  cachedFolderStatsMap = computeFolderStatsMap(state.allObjects);
  cachedFolderStatsVersion = virtualTreeVersion;
  return cachedFolderStatsMap;
}

/**
 * 获取单个文件夹的递归统计（降级模式返回 null）
 * @param {string} folderPrefix
 */
export function getFolderStats(folderPrefix) {
  const map = getFolderStatsMap();
  if (!map) return null;
  return map.get(folderPrefix) || {
    size: 0,
    fileCount: 0,
    subfolderCount: 0,
    latestUploaded: null,
    latestTs: 0,
  };
}

export function updateStorageUI(usedBytes) {
  if (usedBytes != null) {
    state.totalUsedBytes = Math.max(0, usedBytes);
    try {
      localStorage.setItem(STORAGE_USAGE_KEY, String(state.totalUsedBytes));
    } catch (_) {}
  }
  if (!dom.storageBadge) return;
  const objsLen = Array.isArray(state.allObjects) ? state.allObjects.length : -1;
  const sig = `${virtualTreeVersion}|${state.totalUsedBytes}|${objsLen}|${state.allObjects?.[0]?.key || ''}|${state.allObjects?.[objsLen - 1]?.key || ''}`;
  if (sig === lastStorageSignature && !dom.storageBadge.hidden) {
    return;
  }
  lastStorageSignature = sig;
  dom.storageBadge.hidden = false;
  const pct = Math.min(100, Math.max(0, (state.totalUsedBytes / TOTAL_CAPACITY_BYTES) * 100));
  if (dom.storageBarFill) {
    dom.storageBarFill.style.width = pct.toFixed(1) + '%';
    dom.storageBarFill.classList.toggle('warning', pct >= 80 && pct < 95);
    dom.storageBarFill.classList.toggle('danger', pct >= 95);
  }
  if (dom.storageText) {
    dom.storageText.textContent = `${formatSize(state.totalUsedBytes)} / 10 GB`;
  }

  // 基于本地虚拟树计算分类容量分段，零新增接口请求
  if (dom.storageBarSegments && dom.storageLegend) {
    if (Array.isArray(state.allObjects) && state.totalUsedBytes > 0) {
      const counts = { image: 0, video: 0, doc: 0, archive: 0, other: 0 };
      let accounted = 0;
      for (const obj of state.allObjects) {
        if (!obj || !obj.key || obj.key.endsWith('/')) continue;
        const size = Number(obj.size) || 0;
        if (size <= 0) continue;
        const cat = getFileCategory(obj.key);
        counts[cat] = (counts[cat] || 0) + size;
        accounted += size;
      }
      if (accounted > 0) {
        dom.storageBarSegments.hidden = false;
        if (dom.storageBarFill) dom.storageBarFill.hidden = true;
        dom.storageBarSegments.innerHTML = STORAGE_CATEGORIES
          .filter(c => counts[c.key] > 0)
          .map(c => {
            const segPct = Math.min(100, (counts[c.key] / TOTAL_CAPACITY_BYTES) * 100);
            const title = `${c.label}: ${formatSize(counts[c.key])}`;
            return `<span class="storage-bar-seg" style="width:${segPct.toFixed(3)}%;background:${c.color}" title="${escapeHtml(title)}"></span>`;
          }).join('');
        dom.storageLegend.innerHTML = STORAGE_CATEGORIES
          .filter(c => counts[c.key] > 0)
          .map(c => `<span class="storage-legend-item"><i class="storage-dot" style="background:${c.color}"></i><span>${c.label} ${escapeHtml(formatSize(counts[c.key]))}</span></span>`)
          .join('');
        return;
      }
    }
    dom.storageBarSegments.hidden = true;
    dom.storageBarSegments.innerHTML = '';
    if (dom.storageBarFill) dom.storageBarFill.hidden = false;
    dom.storageLegend.innerHTML = '';
  }
}

export function clearDirCache({ clearProgress = false } = {}) {
  dirCache.clear();
  clearTextCache();
  clearHeicCache();
  clearXlsxCache();
  lastStorageSignature = '';
  try {
    localStorage.removeItem(STORAGE_CACHE_KEY);
    localStorage.removeItem(STORAGE_TREE_KEY);
    localStorage.removeItem(STORAGE_USAGE_KEY);
    if (clearProgress) {
      localStorage.removeItem(STORAGE_PDF_PROGRESS_KEY);
    }
    // 顺手清理旧版 sessionStorage 残留
    sessionStorage.removeItem(STORAGE_CACHE_KEY);
    sessionStorage.removeItem(STORAGE_TREE_KEY);
    sessionStorage.removeItem(STORAGE_USAGE_KEY);
  } catch (_) {}
  state.allObjects = null;
  state.isVirtualTree = false;
  bumpVirtualTreeVersion();
  state.totalUsedBytes = 0;
  state.typeFilter = 'all';
  state.sidebarExpanded = new Set(['']);
  updateStorageUI(0);
}

export function extractVirtualDir(prefix) {
  if (!state.allObjects) return null;
  const prefixLen = prefix.length;
  const folderSet = new Set();
  const files = [];

  for (const obj of state.allObjects) {
    if (!obj.key.startsWith(prefix)) continue;
    if (obj.key === prefix) continue;

    const rest = obj.key.slice(prefixLen);
    const slashIndex = rest.indexOf('/');

    if (slashIndex !== -1) {
      const folderName = rest.slice(0, slashIndex + 1);
      folderSet.add(prefix + folderName);
    } else if (!obj.key.endsWith('/') || obj.size > 0) {
      files.push(obj);
    }
  }

  return {
    folders: Array.from(folderSet).sort(),
    files,
  };
}

export function optimisticRemoveItems(keys) {
  const set = new Set(keys);
  const isRemoved = k => {
    if (set.has(k)) return true;
    for (const item of keys) {
      if (item.endsWith('/') && k.startsWith(item)) return true;
    }
    return false;
  };

  let deletedBytes = 0;
  const removedSet = new Set();
  state.files.forEach(f => {
    if (isRemoved(f.key) && !removedSet.has(f.key)) {
      removedSet.add(f.key);
      deletedBytes += (f.size || 0);
    }
  });
  if (state.allObjects) {
    state.allObjects.forEach(o => {
      if (isRemoved(o.key) && !removedSet.has(o.key)) {
        removedSet.add(o.key);
        deletedBytes += (o.size || 0);
      }
    });
  }

  for (const k of removedSet) {
    deleteTextCache(k);
    revokeHeicCacheKey(k);
    deleteXlsxCache(k);
  }
  keys.forEach(k => {
    deleteTextCache(k);
    revokeHeicCacheKey(k);
    deleteXlsxCache(k);
  });

  state.files = state.files.filter(f => !isRemoved(f.key));
  state.folders = state.folders.filter(f => !isRemoved(f));
  if (Array.isArray(state.serverSearch?.files)) {
    state.serverSearch.files = state.serverSearch.files.filter(f => !isRemoved(f.key));
  }

  if (state.allObjects) {
    state.allObjects = state.allObjects.filter(o => !isRemoved(o.key));
    bumpVirtualTreeVersion();
    saveVirtualTreeToStorage();
    const vData = extractVirtualDir(state.currentPrefix);
    if (vData) {
      state.folders = vData.folders;
      state.files = vData.files;
    }
  }

  for (const [pfx, cached] of dirCache.entries()) {
    if (isRemoved(pfx)) {
      dirCache.delete(pfx);
    } else {
      cached.files = cached.files.filter(f => !isRemoved(f.key));
      cached.folders = cached.folders.filter(f => !isRemoved(f));
    }
  }
  saveDirCacheToStorage();

  state.totalUsedBytes = Math.max(0, state.totalUsedBytes - deletedBytes);
  updateStorageUI(state.totalUsedBytes);

  state.selectedKeys.clear();
  uiCallbacks.updateSelectionUI();
  uiCallbacks.renderFileList();
}

export function optimisticAddFolder(folderKey) {
  if (state.allObjects) {
    const exists = state.allObjects.some(o => o.key === folderKey);
    if (!exists) {
      state.allObjects.push({
        key: folderKey,
        size: 0,
        uploaded: new Date().toISOString(),
        etag: null,
      });
      bumpVirtualTreeVersion();
      saveVirtualTreeToStorage();
    }
  }

  if (!state.folders.includes(folderKey)) {
    state.folders.push(folderKey);
    state.folders.sort();
  }

  const cached = dirCache.get(state.currentPrefix);
  if (cached && !cached.folders.includes(folderKey)) {
    cached.folders.push(folderKey);
    cached.folders.sort();
  }
  saveDirCacheToStorage();
  uiCallbacks.renderFileList();
}

export function optimisticAddFile(key, size, mimeType, etag = null) {
  deleteTextCache(key);
  revokeHeicCacheKey(key);
  deleteXlsxCache(key);

  const filePrefix = key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : '';
  const oldFile = (state.allObjects && state.allObjects.find(o => o.key === key))
    || (filePrefix === state.currentPrefix ? state.files.find(f => f.key === key) : null);
  const diff = size - (oldFile ? (oldFile.size || 0) : 0);

  const newFile = {
    key,
    size,
    uploaded: new Date().toISOString(),
    etag: etag || null,
  };

  if (state.allObjects) {
    state.allObjects = state.allObjects.filter(o => o.key !== key);
    state.allObjects.push(newFile);
    bumpVirtualTreeVersion();
    saveVirtualTreeToStorage();
    const vData = extractVirtualDir(state.currentPrefix);
    if (vData) {
      state.folders = vData.folders;
      state.files = vData.files;
    }
  } else if (filePrefix === state.currentPrefix) {
    state.files = state.files.filter(f => f.key !== key);
    state.files.push(newFile);
  } else if (filePrefix.startsWith(state.currentPrefix)) {
    const rest = filePrefix.slice(state.currentPrefix.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0) {
      const directFolder = state.currentPrefix + rest.slice(0, slashIdx + 1);
      if (!state.folders.includes(directFolder)) {
        state.folders.push(directFolder);
        state.folders.sort();
      }
    }
  }

  const cached = dirCache.get(filePrefix);
  if (cached) {
    cached.files = cached.files.filter(f => f.key !== key);
    cached.files.push(newFile);
  }
  // 同步刷新已缓存祖先目录的直接子文件夹列表（如拖拽上传子文件夹时）
  if (filePrefix) {
    for (const [pfx, entry] of dirCache.entries()) {
      if (pfx === filePrefix || !filePrefix.startsWith(pfx)) continue;
      const rest = filePrefix.slice(pfx.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        const childFolder = pfx + rest.slice(0, slashIdx + 1);
        if (Array.isArray(entry.folders) && !entry.folders.includes(childFolder)) {
          entry.folders.push(childFolder);
          entry.folders.sort();
        }
      }
    }
  }
  saveDirCacheToStorage();

  state.totalUsedBytes = Math.max(0, state.totalUsedBytes + diff);
  updateStorageUI(state.totalUsedBytes);

  uiCallbacks.renderFileList();
}

export function optimisticMoveItems(mappings) {
  for (const m of mappings) {
    deleteTextCache(m.from);
    revokeHeicCacheKey(m.from);
    deleteXlsxCache(m.from);

    if (m.isFolder && !m.exactOnly) {
      if (state.allObjects) {
        state.allObjects.forEach(obj => {
          if (obj.key.startsWith(m.from)) {
            deleteTextCache(obj.key);
            revokeHeicCacheKey(obj.key);
            deleteXlsxCache(obj.key);
            obj.key = m.to + obj.key.slice(m.from.length);
          }
        });
      }
    } else if (state.allObjects) {
      const target = state.allObjects.find(o => o.key === m.from);
      if (target) {
        target.key = m.to;
      }
    }
    if (Array.isArray(state.serverSearch?.files)) {
      if (m.isFolder && !m.exactOnly) {
        state.serverSearch.files.forEach(obj => {
          if (obj?.key && obj.key.startsWith(m.from)) {
            obj.key = m.to + obj.key.slice(m.from.length);
          }
        });
      } else {
        const hit = state.serverSearch.files.find(o => o?.key === m.from);
        if (hit) hit.key = m.to;
      }
    }
  }

  bumpVirtualTreeVersion();
  saveVirtualTreeToStorage();
  dirCache.clear();
  try { localStorage.removeItem(STORAGE_CACHE_KEY); } catch (_) {}

  if (state.isVirtualTree && state.allObjects) {
    const vData = extractVirtualDir(state.currentPrefix);
    if (vData) {
      state.folders = vData.folders;
      state.files = vData.files;
    }
  } else {
    for (const m of mappings) {
      const toPrefix = m.isFolder
        ? m.to.slice(0, m.to.lastIndexOf('/', m.to.length - 2) + 1)
        : (m.to.includes('/') ? m.to.slice(0, m.to.lastIndexOf('/') + 1) : '');
      if (toPrefix === state.currentPrefix) {
        if (m.isFolder) {
          state.folders = state.folders.map(f => f === m.from ? m.to : f).sort();
        } else {
          const fObj = state.files.find(f => f.key === m.from);
          if (fObj) fObj.key = m.to;
        }
      } else if (m.isFolder) {
        state.folders = state.folders.filter(f => f !== m.from);
      } else {
        state.files = state.files.filter(f => f.key !== m.from);
      }
    }
  }

  state.selectedKeys.clear();
  uiCallbacks.updateSelectionUI();
  uiCallbacks.renderFileList();
}
