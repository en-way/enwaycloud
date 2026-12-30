/**
 * public/js/preview/image.js
 * 图片相册级预览（普通图片 + heic-to 解码 / 缩放旋转拖拽 / 左右切换 / 后台预解码）
 */

import { getFileName, getExt, getFileType, renderSvgIcon } from '../config.js?v=20261230_01';
import { dom } from '../state.js?v=20261230_01';
import { apiFetch, buildMediaUrl, downloadFile } from '../api.js?v=20261230_01';
import { getHeicCache, setHeicCache } from '../cache.js?v=20261230_01';
import { getCurrentOrderedFiles } from '../ui.js?v=20261230_01';
import { loadHeicToModule } from '../vendor-loader.js?v=20261230_01';
import {
  previewSession,
  setPreviewCleanup,
  cancelHeicPrefetch,
  isPreviewSessionActive,
  hasHigherModalOpen,
  renderPreviewFallback,
} from './session.js?v=20261230_01';

function scheduleNextHeicPrefetch(gallery, currentIndex, sessionId, slideToken) {
  cancelHeicPrefetch();
  if (!Array.isArray(gallery) || currentIndex + 1 >= gallery.length) return;
  const nextFile = gallery[currentIndex + 1];
  const nextExt = getExt(nextFile.key);
  if (nextExt !== 'heic' && nextExt !== 'heif') return;
  const nextVer = nextFile.etag || nextFile.uploaded || '';
  if (getHeicCache(nextFile.key, nextVer)) return;
  if (typeof navigator !== 'undefined' && navigator.connection?.saveData) return;
  if (/^((?!chrome|android).)*safari/i.test(navigator.userAgent)) return;

  previewSession.prefetchTimer = setTimeout(async () => {
    previewSession.prefetchTimer = null;
    if (!isPreviewSessionActive(sessionId) || slideToken !== previewSession.gallerySlideToken) return;
    if (getHeicCache(nextFile.key, nextVer)) return;

    const ac = new AbortController();
    previewSession.prefetchAbort = ac;
    try {
      const nextUrl = buildMediaUrl(nextFile.key, nextFile.etag || nextFile.uploaded);
      const [mod, res] = await Promise.all([
        loadHeicToModule(),
        apiFetch(nextUrl, { signal: ac.signal }),
      ]);
      if (!res.ok) return;
      const blob = await res.blob();
      if (!isPreviewSessionActive(sessionId) || slideToken !== previewSession.gallerySlideToken) return;

      const outBlob = await mod.heicTo({ blob, type: 'image/jpeg', quality: 0.75 });
      if (!isPreviewSessionActive(sessionId) || slideToken !== previewSession.gallerySlideToken) return;

      const resultBlob = Array.isArray(outBlob) ? outBlob[0] : outBlob;
      if (resultBlob) {
        setHeicCache(nextFile.key, URL.createObjectURL(resultBlob), nextVer);
      }
    } catch (_) {
      // 后台预解码静默失败，不影响当前主视图
    } finally {
      if (previewSession.prefetchAbort === ac) previewSession.prefetchAbort = null;
    }
  }, 300);
}

export async function renderImageGallery(file, mediaUrl, sessionId, signal, onNavigatePreview) {
  cancelHeicPrefetch();
  const mySlideToken = ++previewSession.gallerySlideToken;

  const allImages = getCurrentOrderedFiles().filter(f => getFileType(f.key) === 'image');
  let gallery = allImages.length > 0 ? allImages : [file];
  let currentIndex = gallery.findIndex(f => f.key === file.key);
  if (currentIndex < 0) {
    gallery = [file];
    currentIndex = 0;
  }

  const total = gallery.length;
  const hasMultiple = total > 1;
  const ext = getExt(file.key);
  const isHeic = ext === 'heic' || ext === 'heif';

  dom.previewBody.innerHTML = `
    <div class="preview-image-stage">
      ${hasMultiple ? `
        <button type="button" class="preview-nav-btn is-prev" id="btn-gallery-prev" title="上一张 (←)" aria-label="上一张" ${currentIndex <= 0 ? 'disabled' : ''}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
        </button>` : ''}
      <div class="preview-image-viewport" id="preview-image-viewport">
        <div class="preview-loading-tip">
          <div class="spinner-modern"></div>
          <p>${isHeic ? '正在加载解码组件与图片...' : '正在加载图片...'}</p>
        </div>
      </div>
      ${hasMultiple ? `
        <button type="button" class="preview-nav-btn is-next" id="btn-gallery-next" title="下一张 (→)" aria-label="下一张" ${currentIndex >= total - 1 ? 'disabled' : ''}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
        </button>` : ''}
      <div class="image-controls-pill" id="image-controls-pill">
        <button type="button" class="btn-icon" id="btn-img-zoom-out" title="缩小" aria-label="缩小">-</button>
        <button type="button" class="btn-icon" id="btn-img-zoom-in" title="放大" aria-label="放大">+</button>
        <button type="button" class="btn-icon" id="btn-img-rotate" title="旋转 90°" aria-label="旋转 90°">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
        </button>
        <button type="button" class="btn-icon" id="btn-img-reset" title="复位" aria-label="复位原始大小" style="font-size:11px;width:auto;padding:0 6px">1:1</button>
        <div class="pdf-divider"></div>
        <span class="image-gallery-counter">${currentIndex + 1} / ${total}</span>
      </div>
    </div>`;

  const viewport = dom.previewBody.querySelector('#preview-image-viewport');
  const btnPrev = dom.previewBody.querySelector('#btn-gallery-prev');
  const btnNext = dom.previewBody.querySelector('#btn-gallery-next');
  const btnZoomOut = dom.previewBody.querySelector('#btn-img-zoom-out');
  const btnZoomIn = dom.previewBody.querySelector('#btn-img-zoom-in');
  const btnRotate = dom.previewBody.querySelector('#btn-img-rotate');
  const btnReset = dom.previewBody.querySelector('#btn-img-reset');

  let scale = 1;
  let rotation = 0;
  let panX = 0;
  let panY = 0;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let activeImg = null;

  function applyTransform() {
    if (!activeImg) return;
    if (scale <= 1) {
      panX = 0;
      panY = 0;
    }
    activeImg.style.transform = `translate(${panX}px, ${panY}px) scale(${scale}) rotate(${rotation}deg)`;
    activeImg.style.cursor = scale > 1.05 ? (isDragging ? 'grabbing' : 'grab') : 'zoom-in';
    if (viewport) {
      viewport.style.touchAction = scale > 1.05 ? 'none' : 'pan-y';
    }
  }

  function goPrev() {
    if (currentIndex > 0) onNavigatePreview?.(gallery[currentIndex - 1]);
  }

  function goNext() {
    if (currentIndex < total - 1) onNavigatePreview?.(gallery[currentIndex + 1]);
  }

  btnPrev?.addEventListener('click', goPrev);
  btnNext?.addEventListener('click', goNext);
  btnZoomIn?.addEventListener('click', () => {
    scale = Math.min(3, +(scale + 0.25).toFixed(2));
    applyTransform();
  });
  btnZoomOut?.addEventListener('click', () => {
    scale = Math.max(0.5, +(scale - 0.25).toFixed(2));
    applyTransform();
  });
  btnRotate?.addEventListener('click', () => {
    rotation = (rotation + 90) % 360;
    applyTransform();
  });
  btnReset?.addEventListener('click', () => {
    scale = 1;
    rotation = 0;
    panX = 0;
    panY = 0;
    applyTransform();
  });

  const onKeydown = e => {
    if (!isPreviewSessionActive(sessionId)) return;
    if (hasHigherModalOpen()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
    if (e.key === 'ArrowLeft') goPrev();
    else if (e.key === 'ArrowRight') goNext();
  };
  window.addEventListener('keydown', onKeydown);

  // 放大态鼠标/单指拖拽平移查看边缘细节
  const onPointerDown = e => {
    if (scale <= 1.05 || !activeImg) return;
    if (e.button !== undefined && e.button !== 0) return;
    isDragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    panStartX = panX;
    panStartY = panY;
    activeImg.classList.add('is-dragging');
    try { viewport?.setPointerCapture?.(e.pointerId); } catch (_) {}
    applyTransform();
  };
  const onPointerMove = e => {
    if (!isDragging || !activeImg) return;
    const maxOffset = Math.max(240, Math.round(scale * 420));
    panX = Math.max(-maxOffset, Math.min(maxOffset, panStartX + (e.clientX - dragStartX)));
    panY = Math.max(-maxOffset, Math.min(maxOffset, panStartY + (e.clientY - dragStartY)));
    activeImg.style.transform = `translate(${panX}px, ${panY}px) scale(${scale}) rotate(${rotation}deg)`;
  };
  const onPointerUp = e => {
    if (!isDragging) return;
    isDragging = false;
    activeImg?.classList.remove('is-dragging');
    try { viewport?.releasePointerCapture?.(e.pointerId); } catch (_) {}
    applyTransform();
  };

  let touchStartX = 0;
  let touchStartY = 0;
  const onTouchStart = e => {
    if (e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  };
  const onTouchEnd = e => {
    if (!hasMultiple || scale > 1.05 || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (dx > 0) goPrev();
      else goNext();
    }
  };
  viewport?.addEventListener('pointerdown', onPointerDown);
  viewport?.addEventListener('pointermove', onPointerMove);
  viewport?.addEventListener('pointerup', onPointerUp);
  viewport?.addEventListener('pointercancel', onPointerUp);
  viewport?.addEventListener('touchstart', onTouchStart, { passive: true });
  viewport?.addEventListener('touchend', onTouchEnd, { passive: true });

  setPreviewCleanup(() => {
    cancelHeicPrefetch();
    window.removeEventListener('keydown', onKeydown);
    viewport?.removeEventListener('pointerdown', onPointerDown);
    viewport?.removeEventListener('pointermove', onPointerMove);
    viewport?.removeEventListener('pointerup', onPointerUp);
    viewport?.removeEventListener('pointercancel', onPointerUp);
    viewport?.removeEventListener('touchstart', onTouchStart);
    viewport?.removeEventListener('touchend', onTouchEnd);
  });

  function mountImageElement(srcUrl) {
    if (!isPreviewSessionActive(sessionId) || mySlideToken !== previewSession.gallerySlideToken) return;
    const img = document.createElement('img');
    img.className = 'preview-stage-img';
    img.alt = getFileName(file.key);
    img.src = srcUrl;
    img.style.opacity = '0';
    img.onload = () => {
      if (!isPreviewSessionActive(sessionId) || mySlideToken !== previewSession.gallerySlideToken) return;
      img.style.opacity = '1';
      scheduleNextHeicPrefetch(gallery, currentIndex, sessionId, mySlideToken);
    };
    img.onerror = () => {
      if (!isPreviewSessionActive(sessionId) || mySlideToken !== previewSession.gallerySlideToken) return;
      viewport.innerHTML = `
        <div class="preview-fallback-card">
          <div class="preview-fallback-icon">${renderSvgIcon('image', 56)}</div>
          <p class="preview-fallback-title is-error">图片加载失败</p>
          <p class="preview-fallback-desc">无法显示该图片，请尝试下载查看</p>
          <button class="btn btn-primary" id="btn-modal-dl" type="button">立即下载该文件</button>
        </div>`;
      viewport.querySelector('#btn-modal-dl')?.addEventListener('click', () => downloadFile(file.key));
    };
    img.draggable = false;
    img.addEventListener('dblclick', () => {
      scale = scale === 1 ? 2 : 1;
      if (scale === 1) {
        panX = 0;
        panY = 0;
      }
      applyTransform();
    });
    activeImg = img;
    viewport.innerHTML = '';
    viewport.appendChild(img);
    applyTransform();
  }

  if (!isHeic) {
    mountImageElement(mediaUrl);
    return;
  }

  const fileVer = file.etag || file.uploaded || '';
  const cachedUrl = getHeicCache(file.key, fileVer);
  if (cachedUrl) {
    mountImageElement(cachedUrl);
    return;
  }

  const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
  if (isSafari) {
    mountImageElement(mediaUrl);
    return;
  }

  try {
    const statusEl = viewport.querySelector('.preview-loading-tip p');
    const [mod, res] = await Promise.all([
      loadHeicToModule(),
      apiFetch(mediaUrl, { signal }),
    ]);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (!isPreviewSessionActive(sessionId) || mySlideToken !== previewSession.gallerySlideToken) return;

    if (statusEl) statusEl.textContent = '正在解码 HEIC 图像...';
    const conversionResult = await mod.heicTo({
      blob,
      type: 'image/jpeg',
      quality: 0.75,
    });
    if (!isPreviewSessionActive(sessionId) || mySlideToken !== previewSession.gallerySlideToken) return;

    const resultBlob = Array.isArray(conversionResult) ? conversionResult[0] : conversionResult;
    const objectUrl = URL.createObjectURL(resultBlob);
    setHeicCache(file.key, objectUrl, fileVer);
    mountImageElement(objectUrl);
  } catch (err) {
    if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId) || mySlideToken !== previewSession.gallerySlideToken) return;
    renderPreviewFallback(
      file,
      'image',
      'HEIC 图像解码失败',
      err?.message || '解码异常，建议直接下载后查看',
      true
    );
  }
}
