/**
 * public/js/state.js
 * 全局应用状态、DOM 引用缓存与全盘虚拟树持久化读写
 */

import { DIR_CACHE_TTL, STORAGE_TREE_KEY, STORAGE_USAGE_KEY } from './config.js?v=20261229_05';

// 清理历史版本遗留在 localStorage 中的明文密码（安全迁移）
try {
  localStorage.removeItem('drive_password');
} catch (_) {}

export function loadVirtualTreeFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_TREE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (Date.now() - data.timestamp < DIR_CACHE_TTL && Array.isArray(data.allObjects)) {
      return data;
    }
  } catch (_) {}
  return null;
}

const initialTree = loadVirtualTreeFromStorage();

function loadInitialUsedBytes() {
  try {
    return parseInt(localStorage.getItem(STORAGE_USAGE_KEY) || '0', 10) || 0;
  } catch (_) {
    return 0;
  }
}

function loadInitialViewMode() {
  try {
    return localStorage.getItem('view_mode') || 'list';
  } catch (_) {
    return 'list';
  }
}

export const state = {
  currentPrefix:       '',
  files:               [],
  folders:             [],
  selectedKeys:        new Set(),
  viewMode:            loadInitialViewMode(),
  sortKey:             'name',
  sortDir:             'asc',
  uploadQueue:         [],
  previewItem:         null,
  loading:             false,
  allObjects:          initialTree ? initialTree.allObjects : null,
  isVirtualTree:       initialTree ? Boolean(initialTree.isVirtualTree) : false,
  totalUsedBytes:      loadInitialUsedBytes(),
  typeFilter:          'all',
  searchQuery:         '',
  sidebarExpanded:     new Set(['']),
  activeSheetItem:     null,
  uploadPanelCollapsed: false,
  authEpoch:           0,
  fileMeta:            new Map(),
};

export function saveVirtualTreeToStorage() {
  try {
    if (state.allObjects) {
      localStorage.setItem(STORAGE_TREE_KEY, JSON.stringify({
        allObjects: state.allObjects,
        isVirtualTree: state.isVirtualTree,
        timestamp: Date.now(),
      }));
    } else {
      localStorage.removeItem(STORAGE_TREE_KEY);
    }
  } catch (_) {}
}

export const inFlightRequests = new Map();

export const $ = id => document.getElementById(id);

export const dom = {
  appLoader:          $('app-loader'),
  loginModal:         $('login-modal'),
  loginForm:          $('login-form'),
  passwordInput:      $('password-input'),
  togglePassword:     $('toggle-password'),
  eyeIcon:            $('eye-icon'),
  loginError:         $('login-error'),
  loginBtnText:       $('login-btn-text'),
  loginSpinner:       $('login-spinner'),

  app:                  $('app'),
  sidebar:              $('sidebar'),
  btnMenu:              $('btn-menu'),
  btnDrawerClose:       $('btn-drawer-close'),
  drawerBackdrop:       $('drawer-backdrop'),
  topbarTitle:          $('topbar-title'),
  typeNav:              $('type-nav'),
  typeNavHint:          $('type-nav-hint'),
  sidebarTree:          $('sidebar-tree'),
  btnFilterStarred:     $('btn-filter-starred'),
  starredBadge:         $('starred-badge'),
  btnOpenShareManager:  $('btn-open-share-manager'),
  shareActiveBadge:     $('share-active-badge'),
  btnOpenSettingsModal: $('btn-open-settings-modal'),
  breadcrumb:           $('breadcrumb'),
  storageBadge:         $('storage-badge'),
  storageBarSegments:   $('storage-bar-segments'),
  storageBarFill:       $('storage-bar-fill'),
  storageText:          $('storage-text'),
  storageLegend:        $('storage-legend'),
  btnLogoutDrawer:      $('btn-logout-drawer'),

  btnViewList:          $('btn-view-list'),
  btnViewGrid:          $('btn-view-grid'),
  sortMenuWrap:         $('sort-menu-wrap'),
  btnSortMenu:          $('btn-sort-menu'),
  sortMenuLabel:        $('sort-menu-label'),
  sortMenu:             $('sort-menu'),
  btnLogout:            $('btn-logout'),

  uploadMenuWrap:       $('upload-menu-wrap'),
  btnUpload:            $('btn-upload'),
  uploadMenu:           $('upload-menu'),
  btnUploadFiles:       $('btn-upload-files'),
  btnUploadFolder:      $('btn-upload-folder'),
  fileInput:            $('file-input'),
  folderInput:          $('folder-input'),
  btnMkdir:             $('btn-mkdir'),
  searchInput:          $('search-input'),
  btnClearSearch:       $('btn-clear-search'),
  filterBanner:         $('filter-banner'),
  filterBannerText:     $('filter-banner-text'),
  btnClearFilter:       $('btn-clear-filter'),

  selectionBar:         $('selection-bar'),
  selectionCount:       $('selection-count'),
  btnSelectionClear:    $('btn-selection-clear'),
  btnBatchRename:       $('btn-batch-rename'),
  textBatchRename:      $('text-batch-rename'),
  btnBatchMove:         $('btn-batch-move'),
  textBatchMove:        $('text-batch-move'),
  btnBatchDownload:     $('btn-batch-download'),
  textBatchDownload:    $('text-batch-download'),
  btnBatchDelete:       $('btn-batch-delete'),
  textBatchDelete:      $('text-batch-delete'),
  btnRefresh:           $('btn-refresh'),
  fileCount:            $('file-count'),

  dropOverlay:          $('drop-overlay'),

  uploadPanel:          $('upload-panel'),
  uploadPanelBadge:     $('upload-panel-badge'),
  btnToggleUploadPanel: $('btn-toggle-upload-panel'),
  uploadList:           $('upload-list'),
  btnClearDone:         $('btn-clear-done'),
  btnClosePanel:        $('btn-close-panel'),

  zipPanel:             $('zip-panel'),
  zipPanelTitle:        $('zip-panel-title'),
  zipPanelBadge:        $('zip-panel-badge'),
  zipPanelStatus:       $('zip-panel-status'),
  zipPanelPercent:      $('zip-panel-percent'),
  zipProgressFill:      $('zip-progress-fill'),
  btnZipCancel:         $('btn-zip-cancel'),

  fabAdd:               $('fab-add'),
  fabBackdrop:          $('fab-backdrop'),
  fabMenu:              $('fab-menu'),
  fabBtnUpload:         $('fab-btn-upload'),
  fabBtnUploadFolder:   $('fab-btn-upload-folder'),
  fabBtnMkdir:          $('fab-btn-mkdir'),

  rowSheetBackdrop:     $('row-sheet-backdrop'),
  rowSheet:             $('row-sheet'),
  rowSheetIcon:         $('row-sheet-icon'),
  rowSheetName:         $('row-sheet-name'),
  rowSheetMeta:         $('row-sheet-meta'),
  sheetBtnPreview:      $('sheet-btn-preview'),
  sheetBtnDownload:     $('sheet-btn-download'),
  sheetBtnShare:        $('sheet-btn-share'),
  sheetBtnStar:         $('sheet-btn-star'),
  sheetBtnNote:         $('sheet-btn-note'),
  sheetBtnRename:       $('sheet-btn-rename'),
  sheetBtnMove:         $('sheet-btn-move'),
  sheetBtnDelete:       $('sheet-btn-delete'),
  btnRowSheetCancel:    $('btn-row-sheet-cancel'),

  fileListView:       $('file-list-view'),
  fileGridView:       $('file-grid-view'),
  selectAllCheckbox:  $('select-all-checkbox'),
  fileTbody:          $('file-tbody'),
  fileGrid:           $('file-grid'),
  emptyHint:          $('empty-hint'),
  emptyHintGrid:      $('empty-hint-grid'),
  loadingHint:        $('loading-hint'),

  previewModal:       $('preview-modal'),
  previewIcon:        $('preview-icon'),
  previewFilename:    $('preview-filename'),
  previewMeta:        $('preview-meta'),
  previewBody:        $('preview-body'),
  btnPreviewDl:       $('btn-preview-download'),
  btnPreviewShare:    $('btn-preview-share'),
  btnPreviewDel:      $('btn-preview-delete'),
  btnPreviewClose:    $('btn-preview-close'),

  mkdirModal:         $('mkdir-modal'),
  mkdirForm:          $('mkdir-form'),
  mkdirInput:         $('mkdir-input'),
  mkdirError:         $('mkdir-error'),
  btnMkdirCancel:     $('btn-mkdir-cancel'),
  btnMkdirSubmit:     $('btn-mkdir-submit'),

  confirmModal:       $('confirm-modal'),
  confirmIcon:        $('confirm-icon'),
  confirmTitle:       $('confirm-title'),
  confirmMessage:     $('confirm-message'),
  btnConfirmCancel:   $('btn-confirm-cancel'),
  btnConfirmOk:       $('btn-confirm-ok'),

  renameModal:        $('rename-modal'),
  renameTitle:        $('rename-title'),
  renameForm:         $('rename-form'),
  renameInput:        $('rename-input'),
  renameError:        $('rename-error'),
  btnRenameCancel:    $('btn-rename-cancel'),
  btnRenameSubmit:    $('btn-rename-submit'),

  moveModal:          $('move-modal'),
  moveTitle:          $('move-title'),
  moveSubtitle:       $('move-subtitle'),
  moveFolderTree:     $('move-folder-tree'),
  moveQuotaTip:       $('move-quota-tip'),
  btnMoveCancel:      $('btn-move-cancel'),
  btnMoveConfirm:     $('btn-move-confirm'),

  shareModal:         $('share-modal'),
  shareFileIcon:      $('share-file-icon'),
  shareFileName:      $('share-file-name'),
  shareFileMeta:      $('share-file-meta'),
  shareTtlGroup:      $('share-ttl-group'),
  shareLimitGroup:    $('share-limit-group'),
  sharePasscodeInput: $('share-passcode-input'),
  btnRegenerateShare: $('btn-regenerate-share'),
  shareDirtyHint:     $('share-dirty-hint'),
  shareStatus:        $('share-status'),
  shareError:         $('share-error'),
  shareResults:       $('share-results'),
  shareUrlInput:      $('share-url-input'),
  btnCopyShareUrl:    $('btn-copy-share-url'),
  shareOpenLink:      $('share-open-link'),
  shareExpiryText:    $('share-expiry-text'),
  btnOpenShareManagerFromModal: $('btn-open-share-manager-from-modal'),
  btnShareClose:      $('btn-share-close'),
  btnShareDone:       $('btn-share-done'),

  shareManagerModal:        $('share-manager-modal'),
  shareManagerSummary:      $('share-manager-summary'),
  shareManagerStatus:       $('share-manager-status'),
  shareManagerError:        $('share-manager-error'),
  shareManagerList:         $('share-manager-list'),
  btnShareManagerRefresh:   $('btn-share-manager-refresh'),
  btnShareManagerCleanup:   $('btn-share-manager-cleanup'),
  btnShareManagerClose:     $('btn-share-manager-close'),
  btnShareManagerDone:      $('btn-share-manager-done'),

  settingsModal:           $('settings-modal'),
  settingsTabs:            $('settings-tabs'),
  settingsPanelDevices:    $('settings-panel-devices'),
  settingsPanelAudit:      $('settings-panel-audit'),
  settingsPanelStorage:    $('settings-panel-storage'),
  settingsPanelSecurity:   $('settings-panel-security'),
  btnSettingsClose:        $('btn-settings-close'),
  btnSettingsDone:         $('btn-settings-done'),
  sessionsSummary:         $('sessions-summary'),
  sessionsStatus:          $('sessions-status'),
  sessionsError:           $('sessions-error'),
  sessionsList:            $('sessions-list'),
  btnSessionsRefresh:      $('btn-sessions-refresh'),
  btnSessionsRevokeOthers: $('btn-sessions-revoke-others'),
  auditStatus:             $('audit-status'),
  auditError:              $('audit-error'),
  auditList:               $('audit-list'),
  btnAuditRefresh:         $('btn-audit-refresh'),
  btnAuditClear:           $('btn-audit-clear'),
  indexStatusComplete:     $('index-status-complete'),
  indexStatusCount:        $('index-status-count'),
  indexStatusSize:         $('index-status-size'),
  indexStatusSyncedAt:     $('index-status-synced-at'),
  indexStatusError:        $('index-status-error'),
  btnIndexStatusRefresh:   $('btn-index-status-refresh'),
  btnSyncR2Index:          $('btn-sync-r2-index'),
  defaultShareTtlGroup:    $('default-share-ttl-group'),
  defaultShareLimitGroup:  $('default-share-limit-group'),
  btnResetShareDefaults:   $('btn-reset-share-defaults'),
  settingsSessionVersion:  $('settings-session-version'),
  btnSecurityRevokeOthers: $('btn-security-revoke-others'),
  btnRevokeAllSessions:    $('btn-revoke-all-sessions'),

  noteModal:          $('note-modal'),
  noteForm:           $('note-form'),
  noteFileName:       $('note-file-name'),
  noteInput:          $('note-input'),
  noteError:          $('note-error'),
  btnNoteCancel:      $('btn-note-cancel'),
  btnNoteClose:       $('btn-note-close'),
  btnNoteSubmit:      $('btn-note-submit'),

  toastContainer:     $('toast-container'),
};

// ─── 统一弹窗显隐动效与无漂移背景滚动锁管理 ───────────────────────────────────
const modalCloseTimers = new WeakMap();

export function isModalVisible(modalEl) {
  return Boolean(modalEl && !modalEl.hidden && !modalEl.classList?.contains('is-closing'));
}

export function syncBodyScrollLock() {
  if (typeof document === 'undefined' || !document.body) return;
  const anyOverlayOpen =
    isModalVisible(dom.previewModal) ||
    isModalVisible(dom.shareModal) ||
    isModalVisible(dom.shareManagerModal) ||
    isModalVisible(dom.settingsModal) ||
    isModalVisible(dom.noteModal) ||
    isModalVisible(dom.confirmModal) ||
    isModalVisible(dom.mkdirModal) ||
    isModalVisible(dom.renameModal) ||
    isModalVisible(dom.moveModal) ||
    Boolean(dom.sidebar && dom.sidebar.classList?.contains('drawer-open')) ||
    Boolean(dom.rowSheet && dom.rowSheet.classList?.contains('is-open')) ||
    Boolean(dom.fabMenu && dom.fabMenu.classList?.contains('is-open'));
  document.body.style.overflow = anyOverlayOpen ? 'hidden' : '';
}

export function openOverlayModal(modalEl) {
  if (!modalEl) return;
  const prevTimer = modalCloseTimers.get(modalEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    modalCloseTimers.delete(modalEl);
  }
  modalEl.classList?.remove('is-closing');
  modalEl.hidden = false;
  syncBodyScrollLock();
}

export function closeOverlayModal(modalEl, onClosed) {
  if (!modalEl) {
    if (typeof onClosed === 'function') onClosed();
    return;
  }
  if (modalEl.hidden) {
    modalEl.classList?.remove('is-closing');
    syncBodyScrollLock();
    if (typeof onClosed === 'function') onClosed();
    return;
  }
  const prevTimer = modalCloseTimers.get(modalEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    modalCloseTimers.delete(modalEl);
  }

  const hasClassList = Boolean(modalEl.classList);
  const reduced = !hasClassList || (typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const duration = reduced ? 0 : 170;

  if (duration === 0) {
    modalEl.classList?.remove('is-closing');
    modalEl.hidden = true;
    syncBodyScrollLock();
    if (typeof onClosed === 'function') onClosed();
    return;
  }

  modalEl.classList.add('is-closing');
  syncBodyScrollLock();
  const timer = setTimeout(() => {
    modalCloseTimers.delete(modalEl);
    if (!modalEl.classList?.contains('is-closing')) return;
    modalEl.classList.remove('is-closing');
    modalEl.hidden = true;
    syncBodyScrollLock();
    if (typeof onClosed === 'function') onClosed();
  }, duration);
  modalCloseTimers.set(modalEl, timer);
}
