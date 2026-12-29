/**
 * public/js/preview/session.js
 * 预览弹窗会话生命周期、并发取消控制与统一降级卡片渲染
 */

import { escapeHtml, renderSvgIcon } from '../config.js?v=20261229_05';
import { dom, isModalVisible } from '../state.js?v=20261229_05';
import { downloadFile } from '../api.js?v=20261229_05';

export const previewSession = {
  id: 0,
  gallerySlideToken: 0,
  cleanup: null,
  abort: null,
  prefetchTimer: null,
  prefetchAbort: null,
};

export function setPreviewCleanup(fn) {
  previewSession.cleanup = fn;
}

export function runPreviewCleanup() {
  if (previewSession.cleanup) {
    try { previewSession.cleanup(); } catch (_) {}
    previewSession.cleanup = null;
  }
}

export function cancelHeicPrefetch() {
  if (previewSession.prefetchTimer) {
    clearTimeout(previewSession.prefetchTimer);
    previewSession.prefetchTimer = null;
  }
  if (previewSession.prefetchAbort) {
    try { previewSession.prefetchAbort.abort(); } catch (_) {}
    previewSession.prefetchAbort = null;
  }
}

export function isPreviewSessionActive(sessionId) {
  return sessionId === previewSession.id && isModalVisible(dom.previewModal);
}

export function hasHigherModalOpen() {
  return (
    isModalVisible(dom.confirmModal) ||
    isModalVisible(dom.shareModal) ||
    isModalVisible(dom.shareManagerModal) ||
    isModalVisible(dom.settingsModal) ||
    isModalVisible(dom.noteModal) ||
    isModalVisible(dom.renameModal) ||
    isModalVisible(dom.moveModal) ||
    isModalVisible(dom.mkdirModal)
  );
}

export function renderPreviewFallback(file, iconType, title, desc, isError = false) {
  dom.previewBody.classList.remove('is-doc-mode');
  dom.previewBody.innerHTML = `
    <div class="preview-fallback-card">
      <div class="preview-fallback-icon">${renderSvgIcon(iconType, 56)}</div>
      <p class="preview-fallback-title ${isError ? 'is-error' : ''}">${escapeHtml(title)}</p>
      <p class="preview-fallback-desc">${escapeHtml(desc)}</p>
      <button class="btn btn-primary" id="btn-modal-dl" type="button">立即下载该文件</button>
    </div>`;
  dom.previewBody.querySelector('#btn-modal-dl')?.addEventListener('click', () => downloadFile(file.key));
}
