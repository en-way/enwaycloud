/**
 * public/app.js — R2 云盘前端入口协调模块 (原生 ES Modules · HttpOnly Cookie 会话版)
 */

import { API, DIR_CACHE_TTL } from './js/config.js?v=20270102_02';
import {
  state,
  dom,
  inFlightRequests,
  saveVirtualTreeToStorage,
  isModalVisible,
  activateFocusTrap,
  deactivateFocusTrap,
} from './js/state.js?v=20270102_02';
import { apiFetch, showToast, cancelActiveConfirm } from './js/api.js?v=20270102_02';
import {
  dirCache,
  saveDirCacheToStorage,
  clearDirCache,
  extractVirtualDir,
  updateStorageUI,
  bumpVirtualTreeVersion,
  registerCacheUiCallbacks,
} from './js/cache.js?v=20270102_02';
import {
  setLoading,
  renderBreadcrumb,
  updateSelectionUI,
  renderFileList,
  applyViewMode,
  registerUiItemHandlers,
  openDrawer,
  closeDrawer,
  isDrawerOpen,
  isSortMenuOpen,
  closeSortMenu,
  clearSelection,
  expandAncestors,
  setSearchQuery,
  clearSearchState,
} from './js/ui.js?v=20270102_02';
import { openPreview, closePreview, registerPreviewShareHandler } from './js/preview.js?v=20270102_02';
import { isUploadMenuOpen, closeUploadMenu } from './js/upload.js?v=20270102_02';
import {
  closeMkdirModal,
  closeRenameModal,
  closeMoveModal,
  openShareModal,
  closeShareModal,
  closeShareManagerModal,
  refreshShareBadge,
  registerShareManagerHandlers,
  loadFileMetaMap,
  closeNoteModal,
  closeSettingsModal,
  registerSettingsHandlers,
  registerWorkspaceHandlers,
  runSingleItemAction,
  openRowSheet,
  closeRowSheet,
  isRowSheetOpen,
  closeFabMenu,
  isFabMenuOpen,
  abortActiveZipDownload,
  registerActionNavHandlers,
} from './js/actions.js?v=20270102_02';

// 注册无环 UI 回调
registerCacheUiCallbacks({ renderFileList, updateSelectionUI });
registerPreviewShareHandler(file => openShareModal(file));
registerShareManagerHandlers({ onBeforeOpen: () => { closeUploadMenu(); closeDrawer(); } });
const forceSignOutToLogin = () => {
  state.authEpoch++;
  loadSeq++;
  inFlightRequests.clear();
  abortActiveZipDownload(false);
  closeAllOverlays();
  window.dispatchEvent(new CustomEvent('auth:logout', { detail: { skipServerAbort: true } }));
  resetClientSessionState();
  showLogin();
};
registerSettingsHandlers({
  onBeforeOpen: () => { closeUploadMenu(); closeDrawer(); },
  onCurrentSessionRevoked: forceSignOutToLogin,
});
registerWorkspaceHandlers({
  onBeforeOpen: () => { closeUploadMenu(); closeDrawer(); },
  onMetaChanged: () => renderFileList(),
  onIndexSynced: () => {
    clearDirCache();
    loadFiles(state.currentPrefix, true);
  },
  onRevokedAll: forceSignOutToLogin,
  onToggleStarredFilter: () => {
    state.typeFilter = state.typeFilter === 'starred' ? 'all' : 'starred';
    clearSearchState();
    clearSelection();
    renderFileList();
  },
});
registerUiItemHandlers({
  onOpenFolder: prefix => loadFiles(prefix),
  onOpenPreview: file => openPreview(file),
  onItemAction: (action, key, entry) => runSingleItemAction(action, key, entry),
  onOpenRowSheet: entry => openRowSheet(entry),
  onRetryLoad: () => loadFiles(state.currentPrefix, true),
});
registerActionNavHandlers({
  onOpenFolder: prefix => loadFiles(prefix),
  onOpenPreview: file => openPreview(file),
});

// ─── 会话鉴权流 (HttpOnly Cookie · 0 Class A 消耗) ────────────────────────────
async function checkSession() {
  try {
    const res = await apiFetch(API.auth);
    if (res.status === 503) {
      return { ok: false, status: 503 };
    }
    return { ok: res.status === 200, status: res.status };
  } catch (_) {
    return { ok: false, status: 0 };
  }
}

async function initAuth() {
  const result = await checkSession();
  hideLoader();
  if (result.ok) {
    showApp();
    return;
  }
  showLogin();
  if (result.status === 503) {
    dom.loginError.textContent = '服务端尚未完成访问密码配置，请联系管理员';
    dom.loginError.hidden = false;
  }
}

function hideLoader() {
  if (dom.appLoader) {
    dom.appLoader.style.opacity = '0';
    setTimeout(() => { dom.appLoader.hidden = true; }, 250);
  }
}

let loadSeq = 0;
let isLoggingOut = false;
let rotationProbePromise = null;

const EYE_ICON_OPEN = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_ICON_CLOSED = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;

function closeAllOverlays() {
  cancelActiveConfirm();
  closeUploadMenu();
  closeSortMenu();
  closeShareModal();
  closeShareManagerModal();
  closeSettingsModal();
  closeNoteModal();
  closePreview();
  closeMkdirModal();
  closeRenameModal();
  closeMoveModal();
  closeDrawer();
  closeFabMenu();
  closeRowSheet();
}

function resetClientSessionState() {
  clearDirCache({ clearProgress: true });
  state.currentPrefix = '';
  state.files = [];
  state.folders = [];
  state.selectedKeys.clear();
  state.typeFilter = 'all';
  state.loading = false;
  state.loadError = null;
  state.sessionRotatingUntil = 0;
  state.fileMeta = new Map();
  setLoading(false);
  clearSearchState();
}

function showLogin() {
  if (dom.passwordInput) {
    dom.passwordInput.type = 'password';
  }
  if (dom.eyeIcon) {
    dom.eyeIcon.innerHTML = EYE_ICON_OPEN;
  }
  dom.loginModal.hidden = false;
  dom.app.hidden = true;
  activateFocusTrap(dom.loginModal);
  setTimeout(() => dom.passwordInput?.focus(), 150);
}

window.addEventListener('auth:unauthorized', async () => {
  if (dom.app.hidden) return;
  if (Date.now() < state.sessionRotatingUntil) {
    try {
      if (!rotationProbePromise) {
        rotationProbePromise = fetch(API.auth, { credentials: 'same-origin' })
          .then(r => r.status === 200)
          .catch(() => false)
          .finally(() => { rotationProbePromise = null; });
      }
      const stillValid = await rotationProbePromise;
      if (stillValid) return;
    } catch (_) {}
  }
  if (!dom.app.hidden) {
    state.authEpoch++;
    loadSeq++;
    inFlightRequests.clear();
    abortActiveZipDownload(false);
    closeAllOverlays();
    resetClientSessionState();
    showLogin();
    showToast('会话已过期，请重新验证', 'warning');
  }
});

function showApp() {
  deactivateFocusTrap(dom.loginModal);
  dom.loginModal.hidden = true;
  dom.app.hidden = false;
  applyViewMode();
  updateStorageUI();
  loadFiles(state.currentPrefix);
  refreshShareBadge();
  loadFileMetaMap();
  window.dispatchEvent(new CustomEvent('auth:authorized'));
}

let isLoggingIn = false;
let pendingLogoutPromise = null;
dom.loginForm.addEventListener('submit', async e => {
  e.preventDefault();
  if (isLoggingIn) return;
  const pwd = dom.passwordInput.value;
  if (!pwd) return;

  isLoggingIn = true;
  const submitBtn = dom.loginForm.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  dom.loginBtnText.textContent = '验证中...';
  dom.loginSpinner.hidden = false;
  dom.loginError.hidden = true;

  try {
    if (pendingLogoutPromise) {
      await pendingLogoutPromise;
    }
    const res = await apiFetch(API.auth, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd }),
    });
    if (res.ok) {
      dom.passwordInput.value = '';
      showApp();
    } else {
      const data = await res.json().catch(() => ({}));
      dom.loginError.textContent = data.message || '密码错误，请重新输入';
      dom.loginError.hidden = false;
      const loginBox = dom.loginModal?.querySelector('.login-box');
      if (loginBox) {
        loginBox.classList.remove('is-shaking');
        void loginBox.offsetWidth;
        loginBox.classList.add('is-shaking');
      }
      dom.passwordInput.select();
    }
  } catch (_) {
    dom.loginError.textContent = '网络连接异常，请重试';
    dom.loginError.hidden = false;
  } finally {
    isLoggingIn = false;
    if (submitBtn) submitBtn.disabled = false;
    dom.loginBtnText.textContent = '解锁进入';
    dom.loginSpinner.hidden = true;
  }
});

dom.togglePassword.addEventListener('click', () => {
  const isText = dom.passwordInput.type === 'text';
  dom.passwordInput.type = isText ? 'password' : 'text';
  dom.eyeIcon.innerHTML = isText ? EYE_ICON_OPEN : EYE_ICON_CLOSED;
});

async function handleLogout() {
  if (isLoggingOut) return;
  isLoggingOut = true;
  state.authEpoch++;
  loadSeq++;
  inFlightRequests.clear();
  abortActiveZipDownload(false);
  closeAllOverlays();
  // 先派发 auth:logout 让 upload.js 能在 Cookie 清除前尽力 abort 活跃/断点分片上传
  window.dispatchEvent(new CustomEvent('auth:logout'));
  const logoutReq = apiFetch(API.auth, { method: 'DELETE' }).catch(() => {});
  pendingLogoutPromise = logoutReq;
  resetClientSessionState();
  showLogin();
  try {
    await logoutReq;
  } finally {
    if (pendingLogoutPromise === logoutReq) {
      pendingLogoutPromise = null;
    }
    isLoggingOut = false;
  }
}

dom.btnLogout?.addEventListener('click', handleLogout);
dom.btnLogoutDrawer?.addEventListener('click', handleLogout);

dom.btnMenu?.addEventListener('click', () => {
  if (isDrawerOpen()) closeDrawer();
  else openDrawer();
});
dom.btnDrawerClose?.addEventListener('click', closeDrawer);
dom.drawerBackdrop?.addEventListener('click', closeDrawer);

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const desktopMq = window.matchMedia('(min-width: 900px)');
  const onDesktopChange = e => {
    if (e.matches && isDrawerOpen()) closeDrawer();
  };
  if (typeof desktopMq.addEventListener === 'function') {
    desktopMq.addEventListener('change', onDesktopChange);
  } else if (typeof desktopMq.addListener === 'function') {
    desktopMq.addListener(onDesktopChange);
  }
}

// ─── 文件数据加载 (全盘轻量虚拟树 + localStorage 持久化 + 请求合并) ───────────────
export async function loadFiles(prefix = '', forceRefresh = false) {
  const seq = ++loadSeq;
  const epoch = state.authEpoch;
  const isSessionAlive = () => epoch === state.authEpoch && !dom.app.hidden;
  const isActiveView = () => isSessionAlive() && seq === loadSeq && state.currentPrefix === prefix;
  const prevPrefix = state.currentPrefix;
  state.loading = true;
  state.loadError = null;
  state.currentPrefix = prefix;
  if (prefix && (prefix !== prevPrefix || forceRefresh)) {
    expandAncestors(prefix);
  }
  state.typeFilter = 'all';
  if (prefix !== prevPrefix || (!forceRefresh && state.searchQuery)) {
    clearSearchState();
  }
  state.selectedKeys.clear();
  updateSelectionUI();
  renderBreadcrumb(prefix);

  // 1. 全盘轻量虚拟树引擎：若已索引整盘且非强制刷新，直接在内存切分目录，0 网络请求，0 Class A
  if (!forceRefresh && state.isVirtualTree && state.allObjects) {
    const vData = extractVirtualDir(prefix);
    if (vData) {
      state.folders = vData.folders;
      state.files = vData.files;
      state.loading = false;
      setLoading(false);
      renderFileList();
      return;
    }
  }

  // 2. 检查 localStorage / 内存缓存 (1 小时保鲜)
  const cached = dirCache.get(prefix);
  if (!forceRefresh && cached && (Date.now() - cached.timestamp < DIR_CACHE_TTL)) {
    state.folders = cached.folders || [];
    state.files = cached.files || [];
    state.loading = false;
    setLoading(false);
    renderFileList();
    return;
  }

  setLoading(true);

  // 3. 构建请求 URL：首次根加载或任意目录强制刷新时均优先尝试 ?all=1 重建全盘虚拟树（超 1000 项自动降级当前目录）
  const shouldTryAll = forceRefresh || (prefix === '' && !state.isVirtualTree);
  const reqUrl = shouldTryAll
    ? `${API.files}?all=1${forceRefresh ? '&refresh=1' : ''}`
    : `${API.files}?prefix=${encodeURIComponent(prefix)}${forceRefresh ? '&refresh=1' : ''}`;

  const inFlightKey = reqUrl;
  if (inFlightRequests.has(inFlightKey)) {
    let joinedResult = null;
    try {
      joinedResult = await inFlightRequests.get(inFlightKey);
    } catch (_) {}
    if (isActiveView()) {
      const vData = (!forceRefresh && state.isVirtualTree && state.allObjects)
        ? extractVirtualDir(prefix)
        : null;
      const joinedCache = dirCache.get(prefix);
      state.loading = false;
      setLoading(false);
      if (vData) {
        state.folders = vData.folders;
        state.files = vData.files;
        renderFileList();
      } else if (joinedCache) {
        state.folders = joinedCache.folders || [];
        state.files = joinedCache.files || [];
        renderFileList();
      } else if (joinedResult && Array.isArray(joinedResult.files)) {
        state.folders = joinedResult.folders || [];
        state.files = joinedResult.files;
        if (joinedResult.isTruncatedDir) {
          showToast('当前目录项超过 1,000 个，降级模式仅显示前 1,000 项', 'warning', 4500);
        }
        renderFileList();
      } else {
        state.folders = [];
        state.files = [];
        state.loadError = '获取文件列表失败，请点击下方按钮重试';
        renderFileList();
      }
    }
    return;
  }

  const fetchPromise = (async () => {
    try {
      const res = await apiFetch(reqUrl);
      if (res.status === 401 || res.status === 503) {
        if (!dom.app.hidden || res.status === 503) {
          state.authEpoch++;
          loadSeq++;
          inFlightRequests.clear();
          abortActiveZipDownload(false);
          closeAllOverlays();
          if (res.status === 503) {
            window.dispatchEvent(new CustomEvent('auth:pause', { detail: { status: 503 } }));
          }
          resetClientSessionState();
          showLogin();
          if (res.status === 503) {
            dom.loginError.textContent = '服务端尚未完成访问密码配置，请联系管理员';
            dom.loginError.hidden = false;
          }
        }
        return null;
      }
      if (!isSessionAlive()) return null;
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const errMsg = data.error || `获取文件列表失败 (HTTP ${res.status})`;
        if (isActiveView()) {
          state.folders = [];
          state.files = [];
          state.loadError = errMsg;
          state.loading = false;
          setLoading(false);
          renderFileList();
          showToast(errMsg, 'error');
        }
        return null;
      }
      const data = await res.json();
      if (!isSessionAlive()) return null;

      let nextFolders = [];
      let nextFiles = [];
      let isTruncatedDir = false;

      if (typeof data.vfs === 'boolean') {
        state.vfsEnabled = data.vfs;
      }

      if (data.all) {
        const fetchedObjects = Array.isArray(data.objects) ? data.objects : [];
        if (data.truncated) {
          // 降级模式（桶对象 > 1000）：不保留半截 allObjects，也不缓存残缺根目录，改为拉取完整单层目录
          state.allObjects = null;
          state.isVirtualTree = false;
          bumpVirtualTreeVersion();
          saveVirtualTreeToStorage();
          dirCache.delete(prefix);
          saveDirCacheToStorage();

          const dirUrl = `${API.files}?prefix=${encodeURIComponent(prefix)}${forceRefresh ? '&refresh=1' : ''}`;
          const dirRes = await apiFetch(dirUrl);
          if (!isSessionAlive()) return null;
          if (!dirRes.ok) {
            const errData = await dirRes.json().catch(() => ({}));
            const errMsg = errData.error || `获取目录列表失败 (HTTP ${dirRes.status})`;
            if (isActiveView()) {
              state.folders = [];
              state.files = [];
              state.loadError = errMsg;
              state.loading = false;
              setLoading(false);
              renderFileList();
              showToast(errMsg, 'error');
            }
            return null;
          }
          const dirData = await dirRes.json();
          if (!isSessionAlive()) return null;
          if (typeof dirData.vfs === 'boolean') {
            state.vfsEnabled = dirData.vfs;
          }
          nextFolders = dirData.folders || [];
          nextFiles = dirData.files || [];
          isTruncatedDir = Boolean(dirData.truncated);
        } else {
          state.allObjects = fetchedObjects;
          state.isVirtualTree = true;
          bumpVirtualTreeVersion();
          saveVirtualTreeToStorage();

          const vData = extractVirtualDir(prefix);
          nextFolders = vData ? vData.folders : [];
          nextFiles = vData ? vData.files : [];

          const total = data.totalSize != null
            ? data.totalSize
            : fetchedObjects.reduce((acc, o) => acc + (o.size || 0), 0);
          updateStorageUI(total);
        }
      } else {
        nextFolders = data.folders || [];
        nextFiles = data.files || [];
        isTruncatedDir = Boolean(data.truncated);
      }

      if (!isSessionAlive()) return null;

      // 只要仍处于同一登录会话，始终写入 dirCache（修复 A -> B -> A 并发合并丢响应回归）
      if (!isTruncatedDir) {
        dirCache.set(prefix, {
          folders: nextFolders,
          files: nextFiles,
          timestamp: Date.now(),
        });
        saveDirCacheToStorage();
      }

      // 仅当前仍停留在目标目录时才更新视图状态与 DOM（先置 loading=false 再渲染，确保空目录提示与降级态正确显示）
      if (isActiveView()) {
        state.loadError = null;
        state.folders = nextFolders;
        state.files = nextFiles;
        state.loading = false;
        setLoading(false);
        if (isTruncatedDir) {
          showToast('当前目录项超过 1,000 个，降级模式仅显示前 1,000 项', 'warning', 4500);
        }
        renderFileList();
      }
      return { folders: nextFolders, files: nextFiles, isTruncatedDir };
    } catch (err) {
      if (isActiveView()) {
        const errMsg = '网络错误：' + (err?.message || '请检查网络连接后重试');
        state.folders = [];
        state.files = [];
        state.loadError = errMsg;
        state.loading = false;
        setLoading(false);
        renderFileList();
        showToast(errMsg, 'error');
      }
      return null;
    } finally {
      if (inFlightRequests.get(inFlightKey) === fetchPromise) {
        inFlightRequests.delete(inFlightKey);
      }
      if (seq === loadSeq && state.loading) {
        state.loading = false;
        setLoading(false);
      }
    }
  })();

  inFlightRequests.set(inFlightKey, fetchPromise);
  await fetchPromise;
}

// ─── 视图切换、排序与防抖刷新 ─────────────────────────────────────────────────
dom.btnViewList.addEventListener('click', () => {
  state.viewMode = 'list';
  try { localStorage.setItem('view_mode', 'list'); } catch (_) {}
  applyViewMode();
  renderFileList();
});

dom.btnViewGrid.addEventListener('click', () => {
  state.viewMode = 'grid';
  try { localStorage.setItem('view_mode', 'grid'); } catch (_) {}
  applyViewMode();
  renderFileList();
});

document.querySelectorAll('.file-table th[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    if (state.sortKey === key) {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      state.sortKey = key;
      state.sortDir = (key === 'size' || key === 'date') ? 'desc' : 'asc';
    }
    renderFileList();
  });
});

let lastRefreshTime = 0;
function triggerManualRefresh() {
  if (state.loading) return;
  const now = Date.now();
  if (now - lastRefreshTime < 1500) {
    showToast('操作过于频繁，请稍候再刷新', 'warning');
    return;
  }
  lastRefreshTime = now;
  clearDirCache();
  loadFiles(state.currentPrefix, true);
}

dom.btnRefresh.addEventListener('click', triggerManualRefresh);

// ─── 键盘快捷键支持 ────────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    // 严格按视觉层级从顶到底响应：二次确认弹窗始终最高优先，杜绝误关底层预览弹窗
    if (isModalVisible(dom.confirmModal))      { dom.btnConfirmCancel?.click(); return; }
    if (isModalVisible(dom.noteModal))         { closeNoteModal(); return; }
    if (isModalVisible(dom.settingsModal))     { closeSettingsModal(); return; }
    if (isModalVisible(dom.shareManagerModal)) { closeShareManagerModal(); return; }
    if (isModalVisible(dom.shareModal))        { closeShareModal(); return; }
    if (isModalVisible(dom.renameModal))       { closeRenameModal(); return; }
    if (isModalVisible(dom.moveModal))         { closeMoveModal(); return; }
    if (isModalVisible(dom.mkdirModal))        { closeMkdirModal(); return; }
    if (isModalVisible(dom.previewModal))      { closePreview(); return; }
    if (isRowSheetOpen())                      { closeRowSheet(); return; }
    if (isFabMenuOpen())                       { closeFabMenu(); return; }
    if (isUploadMenuOpen())                    { closeUploadMenu(); return; }
    if (isSortMenuOpen())                      { closeSortMenu(); return; }
    if (isDrawerOpen())                        { closeDrawer(); return; }
    if (state.searchQuery && state.searchQuery.trim()) {
      setSearchQuery('', { immediate: true });
      dom.searchInput?.blur();
      return;
    }
    if (state.selectedKeys.size > 0)      { clearSelection(); return; }
  }
  const anyModalOpen =
    isModalVisible(dom.previewModal) ||
    isModalVisible(dom.shareModal) ||
    isModalVisible(dom.shareManagerModal) ||
    isModalVisible(dom.settingsModal) ||
    isModalVisible(dom.noteModal) ||
    isModalVisible(dom.confirmModal) ||
    isModalVisible(dom.mkdirModal) ||
    isModalVisible(dom.renameModal) ||
    isModalVisible(dom.moveModal);
  const tag = e.target?.tagName?.toUpperCase() || '';
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(e.target?.isContentEditable);

  if (!dom.app.hidden && !anyModalOpen && (
    ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') ||
    (e.key === '/' && !isTyping && !e.ctrlKey && !e.metaKey && !e.altKey)
  )) {
    e.preventDefault();
    dom.searchInput?.focus();
    dom.searchInput?.select();
    return;
  }
  if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r' && !e.shiftKey)) {
    if (!dom.app.hidden && !anyModalOpen) {
      e.preventDefault();
      triggerManualRefresh();
    }
  }
});

// ─── 启动应用 ──────────────────────────────────────────────────────────────────
initAuth();
