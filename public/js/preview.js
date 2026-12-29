/**
 * public/js/preview.js
 * 全端多格式在线预览入口路由与弹窗控制（分发至 ./preview/* 子模块）
 */

import {
  API,
  MAX_TEXT_PREVIEW_BYTES,
  formatSize,
  formatDate,
  getFileName,
  getExt,
  getFileType,
  escapeHtml,
  renderSvgIcon,
  renderFileBadge,
} from './config.js?v=20261229_05';
import { state, dom, closeOverlayModal, openOverlayModal, isModalVisible } from './state.js?v=20261229_05';
import { apiFetch, buildMediaUrl, downloadFile, showToast, showConfirm } from './api.js?v=20261229_05';
import { getTextCache, setTextCache, optimisticRemoveItems } from './cache.js?v=20261229_05';
import { removeFileMetaEntries } from './actions/workspace.js?v=20261229_05';
import { loadScript, loadHeicToModule } from './vendor-loader.js?v=20261229_05';
import { readZipEntryWithLimit, sanitizeDocxContainer } from './preview/security.js?v=20261229_05';
import {
  previewSession,
  runPreviewCleanup,
  cancelHeicPrefetch,
  isPreviewSessionActive,
  renderPreviewFallback,
} from './preview/session.js?v=20261229_05';
import { renderPdfPreview } from './preview/pdf.js?v=20261229_05';
import { renderImageGallery } from './preview/image.js?v=20261229_05';
import {
  renderDocxPreview,
  renderExcelPreview,
  renderZipPreview,
  renderTextPreview,
} from './preview/docs.js?v=20261229_05';

export { loadScript, loadHeicToModule, readZipEntryWithLimit, sanitizeDocxContainer };

export async function openPreview(file) {
  cancelHeicPrefetch();
  if (previewSession.abort) {
    try { previewSession.abort.abort(); } catch (_) {}
  }
  runPreviewCleanup();

  const sessionId = ++previewSession.id;
  const abortController = new AbortController();
  previewSession.abort = abortController;

  state.previewItem = file;
  const name = getFileName(file.key);
  const type = getFileType(file.key);
  const ext = getExt(file.key);

  dom.previewIcon.innerHTML = renderFileBadge(type, 'sm');
  dom.previewFilename.textContent = name;
  dom.previewMeta.textContent = `${formatSize(file.size)}${file.uploaded ? ' · ' + formatDate(file.uploaded) : ''}`;
  const isDocMode = type === 'pdf' || type === 'word' || type === 'excel' || type === 'zip' || type === 'text' || type === 'code';
  dom.previewBody.classList.toggle('is-doc-mode', isDocMode);
  dom.previewBody.innerHTML = '';

  openOverlayModal(dom.previewModal);

  const mediaUrl = buildMediaUrl(file.key, file.etag || file.uploaded);

  if (type === 'image') {
    await renderImageGallery(file, mediaUrl, sessionId, abortController.signal, nextFile => openPreview(nextFile));
  } else if (type === 'video') {
    const video = document.createElement('video');
    video.controls = true;
    video.autoplay = false;
    video.preload = 'metadata';
    video.src = mediaUrl;
    dom.previewBody.appendChild(video);
  } else if (type === 'audio') {
    const wrap = document.createElement('div');
    wrap.className = 'preview-fallback-card';
    wrap.innerHTML = `<div class="preview-fallback-icon">${renderSvgIcon('audio', 64)}</div><p class="preview-fallback-title">${escapeHtml(name)}</p>`;
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = mediaUrl;
    audio.style.width = 'min(440px, 82vw)';
    wrap.appendChild(audio);
    dom.previewBody.appendChild(wrap);
  } else if (type === 'text' || type === 'code') {
    const fileVer = file.etag || file.uploaded || '';
    const cachedText = getTextCache(file.key, fileVer);
    if (file.size > MAX_TEXT_PREVIEW_BYTES) {
      renderPreviewFallback(
        file,
        type,
        `文本文件较大 (${formatSize(file.size)})`,
        '为保障浏览器响应流畅度，超过 2 MB 的大文本暂不直接渲染全文，请下载后在本地查看。'
      );
    } else if (cachedText !== null) {
      renderTextPreview(cachedText);
    } else {
      dom.previewBody.innerHTML = '<div class="preview-loading-tip"><div class="spinner-modern"></div><p>正在加载文本内容...</p></div>';
      try {
        const res = await apiFetch(mediaUrl, { signal: abortController.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const text = await res.text();
        if (!isPreviewSessionActive(sessionId)) return;
        setTextCache(file.key, text, fileVer);
        renderTextPreview(text);
      } catch (err) {
        if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId)) return;
        renderPreviewFallback(file, type, '文本加载失败', err.message, true);
      }
    }
  } else if (type === 'pdf') {
    await renderPdfPreview(file, mediaUrl, sessionId);
  } else if (type === 'word') {
    if (ext === 'docx') {
      await renderDocxPreview(file, mediaUrl, sessionId, abortController.signal);
    } else {
      renderPreviewFallback(
        file,
        'word',
        '旧版 Word (.doc) 格式暂不支持在线直接预览',
        '.doc 属于早期复合二进制格式，建议另存为新版 .docx 格式上传预览，或直接下载在本地查看。'
      );
    }
  } else if (type === 'excel') {
    await renderExcelPreview(file, mediaUrl, sessionId, abortController.signal);
  } else if (type === 'zip') {
    if (ext === 'zip') {
      await renderZipPreview(file, mediaUrl, sessionId, abortController.signal);
    } else {
      renderPreviewFallback(
        file,
        'zip',
        `暂不支持在线预览 .${ext} 压缩包`,
        '目前仅支持在线浏览 .zip 格式压缩包内容，其他归档格式请下载后在本地解压查看。'
      );
    }
  } else {
    renderPreviewFallback(file, type, '此文件暂不支持在线直接预览', name);
  }
}

export function closePreview() {
  previewSession.id++;
  previewSession.gallerySlideToken++;
  cancelHeicPrefetch();
  if (previewSession.abort) {
    try { previewSession.abort.abort(); } catch (_) {}
    previewSession.abort = null;
  }
  runPreviewCleanup();
  dom.previewBody.querySelectorAll('video, audio').forEach(el => {
    el.pause();
    el.src = '';
  });
  state.previewItem = null;
  closeOverlayModal(dom.previewModal, () => {
    if (!isModalVisible(dom.previewModal)) {
      dom.previewBody.classList.remove('is-doc-mode');
      dom.previewBody.innerHTML = '';
    }
  });
}

dom.btnPreviewClose?.addEventListener('click', closePreview);
dom.previewModal?.addEventListener('click', e => {
  if (e.target === dom.previewModal) closePreview();
});

let previewShareHandler = () => {};

export function registerPreviewShareHandler(handler) {
  previewShareHandler = typeof handler === 'function' ? handler : () => {};
}

dom.btnPreviewDl?.addEventListener('click', () => {
  if (state.previewItem) downloadFile(state.previewItem.key);
});

dom.btnPreviewShare?.addEventListener('click', () => {
  if (state.previewItem) previewShareHandler(state.previewItem);
});

let isDeletingPreviewItem = false;
dom.btnPreviewDel?.addEventListener('click', async () => {
  if (!state.previewItem || isDeletingPreviewItem) return;
  const key = state.previewItem.key;
  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm('确认删除', `确定要删除 "${getFileName(key)}" 吗？`);
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  isDeletingPreviewItem = true;
  dom.btnPreviewDel.disabled = true;
  try {
    const res = await apiFetch(`${API.file}?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (res.ok) {
      showToast('文件已彻底删除', 'success');
      closePreview();
      removeFileMetaEntries([key]);
      optimisticRemoveItems([key]);
    } else {
      const data = await res.json().catch(() => ({}));
      showToast(data.error || '删除失败', 'error');
    }
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast('网络错误：' + err.message, 'error');
  } finally {
    isDeletingPreviewItem = false;
    dom.btnPreviewDel.disabled = false;
  }
});
