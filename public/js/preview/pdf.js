/**
 * public/js/preview/pdf.js
 * PDF Range 流式按页预览（适应屏宽 / 页码输入跳转 / 记忆进度 / 边缘手势翻页 / DPR 像素保护）
 */

import { SMALL_PDF_DIRECT_BYTES, PDF_RANGE_CHUNK_BYTES, VENDOR_URLS } from '../config.js?v=20261230_01';
import { dom } from '../state.js?v=20261230_01';
import { getPdfProgress, setPdfProgress } from '../cache.js?v=20261230_01';
import { loadScript } from '../vendor-loader.js?v=20261230_01';
import { setPreviewCleanup, isPreviewSessionActive, hasHigherModalOpen, renderPreviewFallback } from './session.js?v=20261230_01';

const MAX_PDF_CANVAS_PIXELS = 16_000_000;

export async function renderPdfPreview(file, mediaUrl, sessionId) {
  dom.previewBody.innerHTML = `
    <div class="preview-loading-tip">
      <div class="spinner-modern"></div>
      <p>正在流式载入 PDF 首页...</p>
    </div>`;

  let loadingTask = null;
  let pdfDoc = null;
  let activeRenderTask = null;
  let keydownHandler = null;
  let cleanupTouch = null;

  setPreviewCleanup(() => {
    if (keydownHandler) window.removeEventListener('keydown', keydownHandler);
    if (cleanupTouch) cleanupTouch();
    try { activeRenderTask?.cancel?.(); } catch (_) {}
    activeRenderTask = null;
    try { loadingTask?.destroy?.(); } catch (_) {}
    try { pdfDoc?.destroy?.(); } catch (_) {}
  });

  try {
    await loadScript(VENDOR_URLS.pdfjs);
    if (!isPreviewSessionActive(sessionId)) return;

    if (window.pdfjsLib) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = VENDOR_URLS.pdfWorker;
    }

    const useDirectFullFetch = typeof file.size === 'number' && file.size > 0 && file.size <= SMALL_PDF_DIRECT_BYTES;
    loadingTask = window.pdfjsLib.getDocument({
      url: mediaUrl,
      withCredentials: true,
      disableRange: useDirectFullFetch,
      disableAutoFetch: !useDirectFullFetch,
      disableStream: false,
      rangeChunkSize: PDF_RANGE_CHUNK_BYTES,
      isEvalSupported: false,
    });
    pdfDoc = await loadingTask.promise;
    if (!isPreviewSessionActive(sessionId)) {
      try { pdfDoc.destroy?.(); } catch (_) {}
      return;
    }

    const totalPages = pdfDoc.numPages;
    const savedPage = getPdfProgress(file.key);
    let currentPageNum = (savedPage && savedPage >= 1 && savedPage <= totalPages) ? savedPage : 1;
    let currentScale = 1.0;
    let isRendering = false;
    let pendingPageNum = null;

    dom.previewBody.innerHTML = `
      <div class="preview-pdf-container">
        <div class="pdf-canvas-wrap" id="pdf-canvas-wrap">
          <canvas id="pdf-canvas"></canvas>
        </div>
        <div class="pdf-controls-pill">
          <button class="btn-icon" id="btn-pdf-prev" type="button" title="上一页" aria-label="上一页" ${currentPageNum <= 1 ? 'disabled' : ''}>◀</button>
          <span class="pdf-page-jump-slot" id="pdf-page-jump-slot">
            <button class="pdf-page-indicator pdf-page-indicator-btn" id="pdf-page-indicator" type="button" title="点击输入页码跳转" aria-label="点击输入页码跳转">${currentPageNum} / ${totalPages}</button>
          </span>
          <button class="btn-icon" id="btn-pdf-next" type="button" title="下一页" aria-label="下一页" ${currentPageNum >= totalPages ? 'disabled' : ''}>▶</button>
          <div class="pdf-divider"></div>
          <button class="btn-icon" id="btn-pdf-zoom-out" type="button" title="缩小" aria-label="缩小">-</button>
          <button class="btn-icon" id="btn-pdf-fit" type="button" title="自适应宽度" aria-label="自适应宽度" style="font-size:11px;width:auto;padding:0 6px">适应</button>
          <button class="btn-icon" id="btn-pdf-zoom-in" type="button" title="放大" aria-label="放大">+</button>
        </div>
      </div>`;

    const canvas = dom.previewBody.querySelector('#pdf-canvas');
    const ctx = canvas.getContext('2d');
    const wrap = dom.previewBody.querySelector('#pdf-canvas-wrap');
    const jumpSlot = dom.previewBody.querySelector('#pdf-page-jump-slot');
    const indicator = dom.previewBody.querySelector('#pdf-page-indicator');
    const btnPrev = dom.previewBody.querySelector('#btn-pdf-prev');
    const btnNext = dom.previewBody.querySelector('#btn-pdf-next');
    const btnZoomOut = dom.previewBody.querySelector('#btn-pdf-zoom-out');
    const btnZoomIn = dom.previewBody.querySelector('#btn-pdf-zoom-in');
    const btnFit = dom.previewBody.querySelector('#btn-pdf-fit');

    async function computeFitWidthScale(pageNum, clampDesktopMax = false) {
      const page = await pdfDoc.getPage(pageNum);
      const vp = page.getViewport({ scale: 1 });
      const pad = window.innerWidth <= 768 ? 36 : 40;
      const availW = Math.max(200, (wrap.clientWidth || window.innerWidth) - pad);
      if (vp.width <= 0) return 1.0;
      const rawScale = availW / vp.width;
      const maxScale = clampDesktopMax && window.innerWidth >= 900 ? 1.5 : 2.5;
      return Math.max(0.4, Math.min(maxScale, +rawScale.toFixed(3)));
    }

    try {
      currentScale = await computeFitWidthScale(currentPageNum, true);
    } catch (_) {}
    if (!isPreviewSessionActive(sessionId)) return;

    async function renderPage(num) {
      if (!isPreviewSessionActive(sessionId)) return;
      isRendering = true;
      try {
        const page = await pdfDoc.getPage(num);
        if (!isPreviewSessionActive(sessionId)) return;

        const baseDpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: currentScale });
        const rawPixels = Math.max(1, viewport.width * viewport.height * baseDpr * baseDpr);
        const dpr = rawPixels > MAX_PDF_CANVAS_PIXELS
          ? Math.max(1, baseDpr * Math.sqrt(MAX_PDF_CANVAS_PIXELS / rawPixels))
          : baseDpr;

        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = Math.floor(viewport.width) + 'px';
        canvas.style.height = Math.floor(viewport.height) + 'px';

        const renderContext = {
          canvasContext: ctx,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
          viewport,
        };

        activeRenderTask = page.render(renderContext);
        await activeRenderTask.promise;
        activeRenderTask = null;
        if (!isPreviewSessionActive(sessionId)) return;

        indicator.textContent = `${num} / ${totalPages}`;
        btnPrev.disabled = num <= 1;
        btnNext.disabled = num >= totalPages;
        setPdfProgress(file.key, num);
      } catch (renderErr) {
        activeRenderTask = null;
        if (renderErr?.status === 401) {
          window.dispatchEvent(new CustomEvent('auth:unauthorized'));
          return;
        }
        if (renderErr?.name === 'RenderingCancelledException') return;
        if (isPreviewSessionActive(sessionId)) {
          console.error('PDF page render error:', renderErr);
        }
      } finally {
        isRendering = false;
        if (pendingPageNum !== null && isPreviewSessionActive(sessionId)) {
          const next = pendingPageNum;
          pendingPageNum = null;
          renderPage(next);
        }
      }
    }

    function queueRenderPage(num) {
      if (isRendering) {
        pendingPageNum = num;
        try { activeRenderTask?.cancel?.(); } catch (_) {}
      } else {
        renderPage(num);
      }
    }

    indicator.addEventListener('click', () => {
      if (jumpSlot.querySelector('.pdf-page-jump-input')) return;
      indicator.hidden = true;
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'pdf-page-jump-input';
      input.min = '1';
      input.max = String(totalPages);
      input.value = String(currentPageNum);
      input.setAttribute('aria-label', '输入跳转页码');
      jumpSlot.appendChild(input);
      input.focus();
      input.select();

      let committed = false;
      const finishJump = apply => {
        if (committed) return;
        committed = true;
        if (apply) {
          const val = Number.parseInt(input.value, 10);
          if (Number.isInteger(val) && val >= 1 && val <= totalPages && val !== currentPageNum) {
            currentPageNum = val;
            wrap.scrollTop = 0;
            queueRenderPage(currentPageNum);
          }
        }
        input.remove();
        indicator.hidden = false;
      };

      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          finishJump(true);
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          finishJump(false);
        }
      });
      input.addEventListener('blur', () => finishJump(true));
    });

    btnPrev.addEventListener('click', () => {
      if (currentPageNum <= 1) return;
      currentPageNum--;
      wrap.scrollTop = 0;
      queueRenderPage(currentPageNum);
    });

    btnNext.addEventListener('click', () => {
      if (currentPageNum >= totalPages) return;
      currentPageNum++;
      wrap.scrollTop = 0;
      queueRenderPage(currentPageNum);
    });

    btnZoomIn.addEventListener('click', () => {
      if (currentScale >= 3.0) return;
      currentScale = Math.min(3.0, +(currentScale + 0.25).toFixed(2));
      queueRenderPage(currentPageNum);
    });

    btnZoomOut.addEventListener('click', () => {
      if (currentScale <= 0.4) return;
      currentScale = Math.max(0.4, +(currentScale - 0.25).toFixed(2));
      queueRenderPage(currentPageNum);
    });

    btnFit.addEventListener('click', async () => {
      try {
        currentScale = await computeFitWidthScale(currentPageNum, false);
        queueRenderPage(currentPageNum);
      } catch (_) {}
    });

    keydownHandler = e => {
      if (!isPreviewSessionActive(sessionId)) return;
      if (hasHigherModalOpen()) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
      if (e.key === 'ArrowLeft') {
        if (currentPageNum > 1) { currentPageNum--; wrap.scrollTop = 0; queueRenderPage(currentPageNum); }
      } else if (e.key === 'ArrowRight') {
        if (currentPageNum < totalPages) { currentPageNum++; wrap.scrollTop = 0; queueRenderPage(currentPageNum); }
      }
    };
    window.addEventListener('keydown', keydownHandler);

    // 移动端边缘感知手势翻页：未横向溢出或已到左/右边缘时触发
    let touchStartX = 0;
    let touchStartY = 0;
    let touchAtLeft = false;
    let touchAtRight = false;
    let touchNoOverflow = true;
    const onTouchStart = e => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchNoOverflow = wrap.scrollWidth <= wrap.clientWidth + 2;
      touchAtLeft = wrap.scrollLeft <= 2;
      touchAtRight = wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 2;
    };
    const onTouchEnd = e => {
      if (e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) <= 52 || Math.abs(dx) <= Math.abs(dy) * 1.35) return;
      if (dx > 0 && (touchNoOverflow || touchAtLeft) && currentPageNum > 1) {
        currentPageNum--;
        wrap.scrollTop = 0;
        queueRenderPage(currentPageNum);
      } else if (dx < 0 && (touchNoOverflow || touchAtRight) && currentPageNum < totalPages) {
        currentPageNum++;
        wrap.scrollTop = 0;
        queueRenderPage(currentPageNum);
      }
    };
    wrap.addEventListener('touchstart', onTouchStart, { passive: true });
    wrap.addEventListener('touchend', onTouchEnd, { passive: true });
    cleanupTouch = () => {
      wrap.removeEventListener('touchstart', onTouchStart);
      wrap.removeEventListener('touchend', onTouchEnd);
    };

    renderPage(currentPageNum);
  } catch (err) {
    if (err?.status === 401) {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
      return;
    }
    if (err?.name === 'AbortError' || !isPreviewSessionActive(sessionId)) return;
    console.error('PDF.js render error:', err);
    renderPreviewFallback(
      file,
      'pdf',
      'PDF 在线预览失败',
      err?.message || '文档流加载异常，建议直接下载后查看',
      true
    );
  }
}
