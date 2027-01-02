/**
 * public/js/actions/mobile.js
 * 手机端 FAB 快捷菜单与单项 Bottom Sheet 控制
 */

import { formatSize, formatDate, getFileName, getFileType, renderFileBadge } from '../config.js?v=20270102_02';
import {
  state,
  dom,
  syncBodyScrollLock,
  activateFocusTrap,
  deactivateFocusTrap,
} from '../state.js?v=20270102_02';
import { getFolderStats } from '../cache.js?v=20270102_02';
import { formatFolderMeta } from '../ui.js?v=20270102_02';

let mobileHandlers = {
  onOpenMkdir: () => {},
  onItemAction: () => {},
};

export function registerMobileActionHandlers(handlers) {
  mobileHandlers = { ...mobileHandlers, ...handlers };
}

// ─── 手机端 FAB 与快捷菜单 ─────────────────────────────────────────────────────
export function isFabMenuOpen() {
  return Boolean(dom.fabMenu && dom.fabMenu.classList?.contains('is-open'));
}

let fabMenuRafId = 0;
let fabMenuCloseTimer = 0;
let rowSheetRafId = 0;
let rowSheetCloseTimer = 0;

export function openFabMenu() {
  if (!dom.fabMenu || !dom.fabBackdrop) return;
  if (fabMenuCloseTimer) {
    clearTimeout(fabMenuCloseTimer);
    fabMenuCloseTimer = 0;
  }
  if (fabMenuRafId) cancelAnimationFrame(fabMenuRafId);
  dom.fabBackdrop.hidden = false;
  dom.fabMenu.hidden = false;
  fabMenuRafId = requestAnimationFrame(() => {
    fabMenuRafId = 0;
    dom.fabBackdrop.classList.add('is-open');
    dom.fabMenu.classList.add('is-open');
    syncBodyScrollLock();
  });
  dom.fabAdd?.classList.add('is-open');
  dom.fabAdd?.setAttribute('aria-expanded', 'true');
  syncBodyScrollLock();
}

export function closeFabMenu() {
  if (!dom.fabMenu || !dom.fabBackdrop) return;
  if (fabMenuRafId) {
    cancelAnimationFrame(fabMenuRafId);
    fabMenuRafId = 0;
  }
  if (fabMenuCloseTimer) {
    clearTimeout(fabMenuCloseTimer);
    fabMenuCloseTimer = 0;
  }
  dom.fabBackdrop.classList.remove('is-open');
  dom.fabMenu.classList.remove('is-open');
  dom.fabAdd?.classList.remove('is-open');
  dom.fabAdd?.setAttribute('aria-expanded', 'false');
  syncBodyScrollLock();
  fabMenuCloseTimer = setTimeout(() => {
    fabMenuCloseTimer = 0;
    if (!dom.fabMenu.classList.contains('is-open')) {
      dom.fabMenu.hidden = true;
      dom.fabBackdrop.hidden = true;
    }
  }, 200);
}

dom.fabAdd?.addEventListener('click', () => {
  if (isFabMenuOpen()) closeFabMenu();
  else openFabMenu();
});
dom.fabBackdrop?.addEventListener('click', closeFabMenu);
dom.fabBtnUpload?.addEventListener('click', () => {
  closeFabMenu();
  dom.fileInput?.click();
});
dom.fabBtnUploadFolder?.addEventListener('click', () => {
  closeFabMenu();
  dom.folderInput?.click();
});
dom.fabBtnMkdir?.addEventListener('click', () => {
  closeFabMenu();
  mobileHandlers.onOpenMkdir();
});

// ─── 手机端单项 Bottom Sheet ──────────────────────────────────────────────────
export function isRowSheetOpen() {
  return Boolean(dom.rowSheet && dom.rowSheet.classList?.contains('is-open'));
}

export function openRowSheet(entry) {
  if (!dom.rowSheet || !dom.rowSheetBackdrop || !entry) return;
  if (rowSheetCloseTimer) {
    clearTimeout(rowSheetCloseTimer);
    rowSheetCloseTimer = 0;
  }
  if (rowSheetRafId) cancelAnimationFrame(rowSheetRafId);
  state.activeSheetItem = entry;

  const isFolder = entry.isFolder;
  const type = isFolder ? 'folder' : getFileType(entry.key);
  const name = isFolder ? getFileName(entry.key.slice(0, -1)) : getFileName(entry.key);

  if (dom.rowSheetIcon) {
    dom.rowSheetIcon.innerHTML = renderFileBadge(type, 'md');
  }
  if (dom.rowSheetName) {
    dom.rowSheetName.textContent = name;
  }
  if (dom.rowSheetMeta) {
    dom.rowSheetMeta.textContent = isFolder
      ? formatFolderMeta(getFolderStats(entry.key)).listSubText
      : `${formatSize(entry.file?.size)} · ${formatDate(entry.file?.uploaded)}`;
  }
  if (dom.sheetBtnDownload) {
    dom.sheetBtnDownload.hidden = false;
    const dlLabel = dom.sheetBtnDownload.querySelector('span');
    if (dlLabel) {
      dlLabel.textContent = isFolder ? '打包下载 (.zip)' : '下载';
    }
  }
  if (dom.sheetBtnShare) {
    dom.sheetBtnShare.hidden = false;
    const shareLabel = dom.sheetBtnShare.querySelector('span');
    if (shareLabel) {
      shareLabel.textContent = isFolder ? '分享文件夹' : '分享下载链接';
    }
  }
  if (dom.sheetBtnStar) {
    dom.sheetBtnStar.hidden = isFolder;
    const starLabel = dom.sheetBtnStar.querySelector('span');
    if (starLabel) {
      starLabel.textContent = state.fileMeta?.get(entry.key)?.starred ? '取消收藏' : '收藏星标';
    }
  }
  if (dom.sheetBtnNote) {
    dom.sheetBtnNote.hidden = isFolder;
  }
  const previewLabel = dom.sheetBtnPreview?.querySelector('span');
  if (previewLabel) {
    previewLabel.textContent = isFolder ? '打开文件夹' : '预览文件';
  }

  dom.rowSheetBackdrop.hidden = false;
  dom.rowSheet.hidden = false;
  activateFocusTrap(dom.rowSheet);
  rowSheetRafId = requestAnimationFrame(() => {
    rowSheetRafId = 0;
    dom.rowSheetBackdrop.classList.add('is-open');
    dom.rowSheet.classList.add('is-open');
    syncBodyScrollLock();
  });
  syncBodyScrollLock();
}

export function closeRowSheet() {
  if (!dom.rowSheet || !dom.rowSheetBackdrop) return;
  if (rowSheetRafId) {
    cancelAnimationFrame(rowSheetRafId);
    rowSheetRafId = 0;
  }
  if (rowSheetCloseTimer) {
    clearTimeout(rowSheetCloseTimer);
    rowSheetCloseTimer = 0;
  }
  const wasVisible = !dom.rowSheet.hidden;
  dom.rowSheetBackdrop.classList.remove('is-open');
  dom.rowSheet.classList.remove('is-open');
  state.activeSheetItem = null;
  if (wasVisible) {
    deactivateFocusTrap(dom.rowSheet);
  }
  syncBodyScrollLock();
  rowSheetCloseTimer = setTimeout(() => {
    rowSheetCloseTimer = 0;
    if (!dom.rowSheet.classList.contains('is-open')) {
      dom.rowSheet.hidden = true;
      dom.rowSheetBackdrop.hidden = true;
    }
  }, 240);
}

dom.rowSheetBackdrop?.addEventListener('click', closeRowSheet);
dom.btnRowSheetCancel?.addEventListener('click', closeRowSheet);
dom.rowSheet?.addEventListener('click', e => {
  const btn = e.target.closest('[data-sheet-action]');
  if (!btn) return;
  const action = btn.dataset.sheetAction;
  const entry = state.activeSheetItem;
  closeRowSheet();
  if (entry) {
    mobileHandlers.onItemAction(action, entry.key, entry);
  }
});
