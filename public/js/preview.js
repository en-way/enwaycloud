/**
 * public/js/preview.js
 * 全端多格式在线预览引擎（PDF Range 流式按页 / 图片相册缩放旋转 / Word / HEIC LRU / Excel / ZIP / 文本），带体积护栏与并发取消
 */

import {
  API,
  MAX_TEXT_PREVIEW_BYTES,
  MAX_RICH_PREVIEW_BYTES,
  SMALL_PDF_DIRECT_BYTES,
  PDF_RANGE_CHUNK_BYTES,
  formatSize,
  formatDate,
  getFileName,
  getExt,
  getFileType,
  escapeHtml,
  renderSvgIcon,
  renderFileBadge,
  VENDOR_URLS,
} from './config.js';
import { state, dom, openOverlayModal, closeOverlayModal, isModalVisible } from './state.js';
import { apiFetch, buildMediaUrl, downloadFile, showToast, showConfirm } from './api.js';
import {
  getTextCache,
  setTextCache,
  getHeicCache,
  setHeicCache,
  getXlsxCache,
  setXlsxCache,
  getPdfProgress,
  setPdfProgress,
  optimisticRemoveItems,
} from './cache.js';
import { getCurrentOrderedFiles } from './ui.js';

const scriptPromiseCache = new Map();
export function loadScript(src) {
  if (scriptPromiseCache.has(src)) return scriptPromiseCache.get(src);
  const promise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromiseCache.delete(src);
      reject(new Error('无法加载本地依赖库：' + src));
    };
    document.head.appendChild(s);
  });
  scriptPromiseCache.set(src, promise);
  return promise;
}

const HEIC_TO_SRC = VENDOR_URLS.heicTo;
export function loadHeicToModule() {
  if (scriptPromiseCache.has(HEIC_TO_SRC)) return scriptPromiseCache.get(HEIC_TO_SRC);
  const promise = import(HEIC_TO_SRC).catch(err => {
    scriptPromiseCache.delete(HEIC_TO_SRC);
    throw new Error('无法加载 HEIC 解码模块：' + (err?.message || HEIC_TO_SRC));
  });
  scriptPromiseCache.set(HEIC_TO_SRC, promise);
  return promise;
}

const XLSX_VENDOR_SRC = VENDOR_URLS.xlsx;
const MAX_ZIP_DISPLAY_ENTRIES = 500;
const MAX_ZIP_EXTRACT_BYTES = 100 * 1024 * 1024; // 单文件本地解压上限 100 MB，防 ZIP 炸弹导致 OOM
const MAX_DOCX_XML_FILES = 200;
const MAX_DOCX_SINGLE_XML_BYTES = 8 * 1024 * 1024;  // 单个 XML 解压上限 8 MB
const MAX_DOCX_TOTAL_XML_BYTES = 32 * 1024 * 1024;  // DOCX 全部 XML 解压总上限 32 MB

const DOCX_SAFE_URL_RE = /^(?:https?:|mailto:|blob:|#|data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,)/i;
const DOCX_DANGEROUS_SELECTOR = 'script, iframe, object, embed, meta, base, form, link, applet, frame, frameset, svg, math, foreignObject, animate, set';

/**
 * 基于 JSZip internalStream 逐块统计真实解压字节数，不信任可伪造的中央目录 uncompressedSize
 * @param {any} zipEntry
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
export function readZipEntryWithLimit(zipEntry, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    if (!zipEntry || typeof zipEntry.internalStream !== 'function') {
      reject(new Error('当前压缩库不支持流式解压校验'));
      return;
    }
    if (signal?.aborted) {
      const abortErr = new Error('操作已取消');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    const stream = zipEntry.internalStream('uint8array');
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      try { stream.pause?.(); } catch (_) {}
      reject(err);
    };

    const onAbort = () => {
      const abortErr = new Error('操作已取消');
      abortErr.name = 'AbortError';
      fail(abortErr);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    stream.on('data', chunk => {
      if (settled) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      total += bytes.byteLength;
      if (total > maxBytes) {
        fail(new Error(`解压后体积超过安全上限（${formatSize(maxBytes)}），已中止以防内存溢出`));
        return;
      }
      chunks.push(bytes);
    });
    stream.on('error', err => fail(err || new Error('解压数据流异常')));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      resolve(merged);
    });
    stream.resume();
  });
}

const xmlDecoder = new TextDecoder('utf-8');
const DOCX_XML_ENTRY_RE = /^(?:word\/.*(?:\.xml|\.rels)|\[Content_Types\]\.xml|_rels\/\.rels)$/i;
const DOCX_CSS_URL_TOKEN_RE = /url\(\s*(?:'([^']*)'|"([^"]*)"|([^'")\s]+))\s*\)/gi;

/**
 * 渲染前使用已加载的 JSZip 预清洗 word/*.xml 中异常非十六进制 w:sym/@char，
 * 并基于真实流式解压字节数防御 DOCX ZIP 炸弹（含 .rels 与 [Content_Types].xml）；异常时 Fail-Closed 抛错降级为下载。
 * @param {Blob} blob
 * @param {AbortSignal} [signal]
 * @returns {Promise<Blob>}
 */
async function sanitizeDocxZipBlob(blob, signal) {
  if (!window.JSZip) {
    throw new Error('缺少本地 JSZip 组件，无法安全校验 Word 文档');
  }
  const zip = await window.JSZip.loadAsync(blob);
  let modified = false;
  let totalXmlBytes = 0;
  const xmlFiles = [];
  zip.forEach((relPath, entry) => {
    if (!entry.dir && DOCX_XML_ENTRY_RE.test(relPath)) {
      xmlFiles.push({ relPath, entry });
    }
  });
  if (xmlFiles.length > MAX_DOCX_XML_FILES) {
    throw new Error('Word 文档内部 XML 文件过多，已中止在线预览');
  }
  for (const { relPath, entry } of xmlFiles) {
    const remaining = MAX_DOCX_TOTAL_XML_BYTES - totalXmlBytes;
    if (remaining <= 0) {
      throw new Error('Word 文档解压后体积超出安全上限，建议下载查看');
    }
    const rawBytes = await readZipEntryWithLimit(entry, Math.min(MAX_DOCX_SINGLE_XML_BYTES, remaining), signal);
    totalXmlBytes += rawBytes.byteLength;
    if (!/\.xml$/i.test(relPath) || !relPath.toLowerCase().startsWith('word/')) continue;
    const xml = xmlDecoder.decode(rawBytes);
    if (!xml.includes(':sym') && !xml.includes('<sym')) continue;
    const cleaned = xml.replace(
      /(<(?:\w+:)?sym\b[^>]*?\b(?:\w+:)?char\s*=\s*["'])([^"']*)(["'])/gi,
      (match, pre, val, quote) => {
        const trimmed = val.trim();
        if (/^[0-9a-fA-F]{1,6}$/.test(trimmed)) return match;
        modified = true;
        const hexPrefix = trimmed.match(/^[0-9a-fA-F]{1,6}/);
        return `${pre}${hexPrefix ? hexPrefix[0] : '20'}${quote}`;
      }
    );
    if (cleaned !== xml) {
      zip.file(relPath, cleaned);
    }
  }
  if (!modified) return blob;
  return await zip.generateAsync({ type: 'blob' });
}

function isSafeDocxCssUrl(rawUrl) {
  const compact = String(rawUrl || '').replace(/[\u0000-\u0020]+/g, '');
  if (!compact) return false;
  return /^(?:blob:|data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,)/i.test(compact);
}

/**
 * 净化 docx-preview 渲染后的 ShadowRoot，剥离危险标签/事件/协议/外链 CSS 并收集全部 blob: URL 以便关闭回收
 * @param {ParentNode} root
 * @returns {string[]}
 */
export function sanitizeDocxContainer(root) {
  const blobUrls = new Set();
  if (!root || typeof root.querySelectorAll !== 'function') return [];

  root.querySelectorAll(DOCX_DANGEROUS_SELECTOR).forEach(el => el.remove());

  root.querySelectorAll('style').forEach(styleEl => {
    const cssText = styleEl.textContent || '';
    const blobMatches = cssText.match(/blob:[^\s'")]+/g);
    if (blobMatches) {
      blobMatches.forEach(u => blobUrls.add(u));
    }
    const cleanedCss = cssText
      .replace(/@import[^;]*;?/gi, '')
      .replace(DOCX_CSS_URL_TOKEN_RE, (match, sq, dq, uq) => {
        const val = sq ?? dq ?? uq ?? '';
        return isSafeDocxCssUrl(val) ? match : 'none';
      });
    if (cleanedCss !== cssText) {
      styleEl.textContent = cleanedCss;
    }
  });

  root.querySelectorAll('*').forEach(el => {
    const attrs = Array.from(el.attributes || []);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      const val = attr.value || '';
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'xlink:href' || name === 'src') {
        const compact = val.replace(/[\u0000-\u0020]+/g, '');
        if (compact.startsWith('blob:')) {
          blobUrls.add(compact);
        }
        if (compact && !DOCX_SAFE_URL_RE.test(compact)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (el.tagName && el.tagName.toLowerCase() === 'a' && (name === 'href') && /^https?:/i.test(compact)) {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        }
      }
    }
  });

  return Array.from(blobUrls);
}

let currentPreviewCleanup = null;
let previewSessionId = 0;
let currentPreviewAbort = null;
let gallerySlideToken = 0;
let prefetchTimer = null;
let prefetchAbort = null;

function cancelHeicPrefetch() {
  if (prefetchTimer) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
  if (prefetchAbort) {
    try { prefetchAbort.abort(); } catch (_) {}
    prefetchAbort = null;
  }
}

function isPreviewSessionActive(sessionId) {
  return sessionId === previewSessionId && isModalVisible(dom.previewModal);
}

function renderPreviewFallback(file, iconType, title, desc, isError = false) {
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

// ─── PDF Range 流式按页预览（适应屏宽 / 页码输入跳转 / 记忆进度 / 边缘手势翻页） ─
async function renderPdfPreview(file, mediaUrl, sessionId) {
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

  currentPreviewCleanup = () => {
    if (keydownHandler) window.removeEventListener('keydown', keydownHandler);
    if (cleanupTouch) cleanupTouch();
    try { activeRenderTask?.cancel?.(); } catch (_) {}
    activeRenderTask = null;
    try { loadingTask?.destroy?.(); } catch (_) {}
    try { pdfDoc?.destroy?.(); } catch (_) {}
  };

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
          <button class="btn-icon" id="btn-pdf-prev" type="button" title="上一页" ${currentPageNum <= 1 ? 'disabled' : ''}>◀</button>
          <span class="pdf-page-jump-slot" id="pdf-page-jump-slot">
            <button class="pdf-page-indicator pdf-page-indicator-btn" id="pdf-page-indicator" type="button" title="点击输入页码跳转">${currentPageNum} / ${totalPages}</button>
          </span>
          <button class="btn-icon" id="btn-pdf-next" type="button" title="下一页" ${currentPageNum >= totalPages ? 'disabled' : ''}>▶</button>
          <div class="pdf-divider"></div>
          <button class="btn-icon" id="btn-pdf-zoom-out" type="button" title="缩小">-</button>
          <button class="btn-icon" id="btn-pdf-fit" type="button" title="自适应宽度" style="font-size:11px;width:auto;padding:0 6px">适应</button>
          <button class="btn-icon" id="btn-pdf-zoom-in" type="button" title="放大">+</button>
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

    const MAX_PDF_CANVAS_PIXELS = 16_000_000;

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
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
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
    if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId)) return;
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

// ─── 图片相册级预览（普通图片 + heic-to，支持左右切换 / 缩放 / 旋转 / 预解码） ─────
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

  prefetchTimer = setTimeout(async () => {
    prefetchTimer = null;
    if (!isPreviewSessionActive(sessionId) || slideToken !== gallerySlideToken) return;
    if (getHeicCache(nextFile.key, nextVer)) return;

    const ac = new AbortController();
    prefetchAbort = ac;
    try {
      const nextUrl = buildMediaUrl(nextFile.key, nextFile.etag || nextFile.uploaded);
      const [mod, res] = await Promise.all([
        loadHeicToModule(),
        apiFetch(nextUrl, { signal: ac.signal }),
      ]);
      if (!res.ok) return;
      const blob = await res.blob();
      if (!isPreviewSessionActive(sessionId) || slideToken !== gallerySlideToken) return;

      const outBlob = await mod.heicTo({ blob, type: 'image/jpeg', quality: 0.75 });
      if (!isPreviewSessionActive(sessionId) || slideToken !== gallerySlideToken) return;

      const resultBlob = Array.isArray(outBlob) ? outBlob[0] : outBlob;
      if (resultBlob) {
        setHeicCache(nextFile.key, URL.createObjectURL(resultBlob), nextVer);
      }
    } catch (_) {
      // 后台预解码静默失败，不影响当前主视图
    } finally {
      if (prefetchAbort === ac) prefetchAbort = null;
    }
  }, 300);
}

async function renderImageGallery(file, mediaUrl, sessionId, signal) {
  cancelHeicPrefetch();
  const mySlideToken = ++gallerySlideToken;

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
        <button type="button" class="btn-icon" id="btn-img-reset" title="复位" style="font-size:11px;width:auto;padding:0 6px">1:1</button>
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
    if (currentIndex > 0) openPreview(gallery[currentIndex - 1]);
  }

  function goNext() {
    if (currentIndex < total - 1) openPreview(gallery[currentIndex + 1]);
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

  currentPreviewCleanup = () => {
    cancelHeicPrefetch();
    window.removeEventListener('keydown', onKeydown);
    viewport?.removeEventListener('pointerdown', onPointerDown);
    viewport?.removeEventListener('pointermove', onPointerMove);
    viewport?.removeEventListener('pointerup', onPointerUp);
    viewport?.removeEventListener('pointercancel', onPointerUp);
    viewport?.removeEventListener('touchstart', onTouchStart);
    viewport?.removeEventListener('touchend', onTouchEnd);
  };

  function mountImageElement(srcUrl) {
    if (!isPreviewSessionActive(sessionId) || mySlideToken !== gallerySlideToken) return;
    const img = document.createElement('img');
    img.className = 'preview-stage-img';
    img.alt = getFileName(file.key);
    img.src = srcUrl;
    img.style.opacity = '0';
    img.onload = () => {
      if (!isPreviewSessionActive(sessionId) || mySlideToken !== gallerySlideToken) return;
      img.style.opacity = '1';
      scheduleNextHeicPrefetch(gallery, currentIndex, sessionId, mySlideToken);
    };
    img.onerror = () => {
      if (!isPreviewSessionActive(sessionId) || mySlideToken !== gallerySlideToken) return;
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
    if (!isPreviewSessionActive(sessionId) || mySlideToken !== gallerySlideToken) return;

    if (statusEl) statusEl.textContent = '正在解码 HEIC 图像...';
    const conversionResult = await mod.heicTo({
      blob,
      type: 'image/jpeg',
      quality: 0.75,
    });
    if (!isPreviewSessionActive(sessionId) || mySlideToken !== gallerySlideToken) return;

    const resultBlob = Array.isArray(conversionResult) ? conversionResult[0] : conversionResult;
    const objectUrl = URL.createObjectURL(resultBlob);
    setHeicCache(file.key, objectUrl, fileVer);
    mountImageElement(objectUrl);
  } catch (err) {
    if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId) || mySlideToken !== gallerySlideToken) return;
    renderPreviewFallback(
      file,
      'image',
      'HEIC 图像解码失败',
      err?.message || '解码异常，建议直接下载后查看',
      true
    );
  }
}

// ─── DOCX / Excel / ZIP 预览（并行拉取组件与文件 + 30 MB 内存保护上限） ─────────
async function renderDocxPreview(file, mediaUrl, sessionId, signal) {
  if (file.size > MAX_RICH_PREVIEW_BYTES) {
    renderPreviewFallback(
      file,
      'word',
      `文档较大 (${formatSize(file.size)})`,
      '超过 30 MB 的 Word 文档建议直接下载查看，以避免浏览器内存溢出。'
    );
    return;
  }

  dom.previewBody.innerHTML = `
    <div class="preview-loading-tip">
      <div class="spinner-modern"></div>
      <p id="preview-stage-tip">正在加载文档组件与文件...</p>
    </div>`;
  const stageTip = dom.previewBody.querySelector('#preview-stage-tip');

  let resizeHandler = null;
  let createdBlobUrls = [];
  currentPreviewCleanup = () => {
    if (resizeHandler) window.removeEventListener('resize', resizeHandler);
    for (const u of createdBlobUrls) {
      try { URL.revokeObjectURL(u); } catch (_) {}
    }
    createdBlobUrls = [];
  };

  try {
    const [, res] = await Promise.all([
      loadScript(VENDOR_URLS.jszip),
      apiFetch(mediaUrl, { signal }),
    ]);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (!isPreviewSessionActive(sessionId)) return;

    if (stageTip) stageTip.textContent = '正在排版渲染 Word 文档...';
    const [, blob] = await Promise.all([
      loadScript(VENDOR_URLS.docxPreview),
      res.blob(),
    ]);
    if (!isPreviewSessionActive(sessionId)) return;

    dom.previewBody.innerHTML = `
      <div class="preview-docx-shell">
        <div class="preview-docx-wrap" id="preview-docx-wrap">
          <div class="docx-scale-stage" id="docx-scale-stage"></div>
        </div>
        <div class="pdf-controls-pill docx-controls-pill" id="docx-controls-pill">
          <button class="btn-icon" id="btn-docx-zoom-out" type="button" title="缩小" aria-label="缩小">-</button>
          <span class="pdf-page-indicator" id="docx-zoom-indicator">100%</span>
          <button class="btn-icon" id="btn-docx-zoom-in" type="button" title="放大" aria-label="放大">+</button>
          <div class="pdf-divider"></div>
          <button class="btn-icon" id="btn-docx-fit" type="button" title="切换适应屏宽与 100%" style="font-size:11px;width:auto;padding:0 8px">适应</button>
        </div>
      </div>`;

    const wrap = dom.previewBody.querySelector('#preview-docx-wrap');
    const stage = dom.previewBody.querySelector('#docx-scale-stage');
    const zoomIndicator = dom.previewBody.querySelector('#docx-zoom-indicator');
    const btnZoomOut = dom.previewBody.querySelector('#btn-docx-zoom-out');
    const btnZoomIn = dom.previewBody.querySelector('#btn-docx-zoom-in');
    const btnFit = dom.previewBody.querySelector('#btn-docx-fit');

    // 在离线 Shadow DOM 中完成渲染与净化后再挂载，杜绝未净化节点/样式短暂进入文档树
    const shadowHost = document.createElement('div');
    shadowHost.className = 'docx-shadow-host';
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const shadowStyleBox = document.createElement('div');
    const shadowBodyBox = document.createElement('div');
    shadowRoot.appendChild(shadowStyleBox);
    shadowRoot.appendChild(shadowBodyBox);

    const safeBlob = await sanitizeDocxZipBlob(blob, signal);
    if (!isPreviewSessionActive(sessionId)) return;

    try {
      await window.docx.renderAsync(safeBlob, shadowBodyBox, shadowStyleBox, {
        className: 'docx',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        breakPages: true,
      });
    } catch (renderErr) {
      sanitizeDocxContainer(shadowRoot).forEach(u => {
        try { URL.revokeObjectURL(u); } catch (_) {}
      });
      throw renderErr;
    }
    if (!isPreviewSessionActive(sessionId)) {
      sanitizeDocxContainer(shadowRoot).forEach(u => {
        try { URL.revokeObjectURL(u); } catch (_) {}
      });
      return;
    }

    createdBlobUrls = sanitizeDocxContainer(shadowRoot);

    const paperOverrideStyle = document.createElement('style');
    paperOverrideStyle.textContent = `
      :host { display: block; }
      .docx-wrapper { background: transparent !important; padding: 0 !important; display: block !important; }
      .docx-wrapper > section.docx {
        background: #FFFFFF !important;
        color: #1D1D1F !important;
        box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08) !important;
        margin: 0 auto 20px !important;
        border-radius: 6px;
        max-width: 820px;
        box-sizing: border-box;
      }
    `;
    shadowRoot.appendChild(paperOverrideStyle);
    stage.appendChild(shadowHost);

    const docxWrapper = shadowBodyBox.querySelector('.docx-wrapper');
    const firstSection = shadowBodyBox.querySelector('.docx-wrapper > section.docx');
    const naturalWidth = Math.max(320, firstSection?.offsetWidth || docxWrapper?.scrollWidth || 794);
    const naturalHeight = docxWrapper?.scrollHeight || stage.scrollHeight || 0;

    let fitMode = true;
    let currentScale = 1;

    function getFitScale() {
      const pad = window.innerWidth <= 768 ? 16 : 32;
      const availW = Math.max(240, (wrap.clientWidth || window.innerWidth) - pad);
      return availW < naturalWidth ? Math.max(0.25, +(availW / naturalWidth).toFixed(3)) : 1;
    }

    function applyDocxScale() {
      if (!docxWrapper) return;
      const fitScale = getFitScale();
      if (fitMode) {
        currentScale = fitScale;
      }
      docxWrapper.style.width = `${naturalWidth}px`;
      docxWrapper.style.transformOrigin = 'top left';
      docxWrapper.style.transform = `scale(${currentScale})`;
      stage.style.width = `${Math.ceil(naturalWidth * currentScale)}px`;
      if (naturalHeight > 0) {
        stage.style.height = `${Math.ceil(naturalHeight * currentScale)}px`;
      }
      zoomIndicator.textContent = `${Math.round(currentScale * 100)}%`;
      btnFit.textContent = (fitMode && fitScale < 0.99) ? '100%' : '适应';
    }

    btnZoomOut?.addEventListener('click', () => {
      fitMode = false;
      currentScale = Math.max(0.3, +(currentScale - 0.15).toFixed(2));
      applyDocxScale();
    });

    btnZoomIn?.addEventListener('click', () => {
      fitMode = false;
      currentScale = Math.min(2.0, +(currentScale + 0.15).toFixed(2));
      applyDocxScale();
    });

    btnFit?.addEventListener('click', () => {
      const fitScale = getFitScale();
      if (fitMode && fitScale < 0.99) {
        fitMode = false;
        currentScale = 1;
      } else {
        fitMode = true;
      }
      applyDocxScale();
    });

    resizeHandler = () => {
      if (!isPreviewSessionActive(sessionId)) return;
      if (fitMode) applyDocxScale();
    };
    window.addEventListener('resize', resizeHandler);

    requestAnimationFrame(() => {
      if (isPreviewSessionActive(sessionId)) applyDocxScale();
    });
  } catch (err) {
    if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId)) return;
    renderPreviewFallback(file, 'word', 'Word 文档解析失败', err.message, true);
  }
}

async function renderExcelPreview(file, mediaUrl, sessionId, signal) {
  if (file.size > MAX_RICH_PREVIEW_BYTES) {
    renderPreviewFallback(
      file,
      'excel',
      `表格较大 (${formatSize(file.size)})`,
      '超过 30 MB 的 Excel 表格建议直接下载查看，以避免浏览器卡顿或内存溢出。'
    );
    return;
  }

  dom.previewBody.innerHTML = `
    <div class="preview-loading-tip">
      <div class="spinner-modern"></div>
      <p id="preview-stage-tip">正在加载表格组件与文件...</p>
    </div>`;
  const stageTip = dom.previewBody.querySelector('#preview-stage-tip');

  let searchDebounceTimer = null;
  currentPreviewCleanup = () => {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
  };

  try {
    const fileVer = file.etag || file.uploaded || '';
    let buffer = getXlsxCache(file.key, fileVer);
    if (!buffer) {
      const [, res] = await Promise.all([
        loadScript(XLSX_VENDOR_SRC),
        apiFetch(mediaUrl, { signal }),
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!isPreviewSessionActive(sessionId)) return;
      if (stageTip) stageTip.textContent = '正在解析工作簿...';
      buffer = await res.arrayBuffer();
      setXlsxCache(file.key, buffer, fileVer);
    } else {
      await loadScript(XLSX_VENDOR_SRC);
    }
    if (!isPreviewSessionActive(sessionId)) return;

    const workbook = window.XLSX.read(buffer, { type: 'array' });
    const sheetNames = workbook.SheetNames || [];
    if (sheetNames.length === 0) throw new Error('工作簿中无有效表格');

    dom.previewBody.innerHTML = `
      <div class="preview-xlsx-wrap">
        <div class="xlsx-header-bar">
          <div class="xlsx-sheet-tabs" id="xlsx-sheet-tabs"></div>
          <div class="xlsx-search-wrap">
            <input type="search" id="xlsx-search-input" class="xlsx-search-input" placeholder="筛选当前表格..." aria-label="筛选当前表格" autocomplete="off" spellcheck="false" />
          </div>
        </div>
        <div class="xlsx-table-container" id="xlsx-table-container"></div>
        <div class="xlsx-table-footer" id="xlsx-table-footer"></div>
      </div>`;

    const tabsWrap = dom.previewBody.querySelector('#xlsx-sheet-tabs');
    const searchInput = dom.previewBody.querySelector('#xlsx-search-input');
    const tableWrap = dom.previewBody.querySelector('#xlsx-table-container');
    const footerWrap = dom.previewBody.querySelector('#xlsx-table-footer');

    const sheetRowsCache = new Map();
    let activeSheetName = sheetNames[0];

    function renderActiveSheetRows() {
      const allRows = sheetRowsCache.get(activeSheetName);
      if (!allRows || allRows.length === 0) {
        tableWrap.innerHTML = '<div style="padding:20px;color:#6E6E73">该工作表为空</div>';
        footerWrap.textContent = '共 0 行';
        return;
      }

      const headerRow = allRows[0];
      const dataRows = allRows.slice(1);
      const query = (searchInput.value || '').trim().toLowerCase();
      const maxRows = 500;

      const filteredDataRows = query
        ? dataRows.filter(row => row.some(cell => String(cell != null ? cell : '').toLowerCase().includes(query)))
        : dataRows;

      const displayDataRows = filteredDataRows.slice(0, maxRows);

      let html = '<table class="xlsx-table"><thead><tr>';
      headerRow.forEach(cell => {
        html += `<th>${escapeHtml(String(cell != null ? cell : ''))}</th>`;
      });
      html += '</tr></thead><tbody>';

      if (displayDataRows.length === 0) {
        const colSpan = Math.max(1, headerRow.length);
        html += `<tr><td colspan="${colSpan}" style="text-align:center;color:#6E6E73;padding:24px">${query ? '未找到匹配的数据行' : '暂无数据行'}</td></tr>`;
      } else {
        displayDataRows.forEach(row => {
          html += '<tr>';
          row.forEach(cell => {
            html += `<td>${escapeHtml(String(cell != null ? cell : ''))}</td>`;
          });
          html += '</tr>';
        });
      }
      html += '</tbody></table>';

      tableWrap.innerHTML = html;

      if (query) {
        footerWrap.textContent = filteredDataRows.length > maxRows
          ? `命中 ${filteredDataRows.length} 行（共 ${dataRows.length} 条数据，仅展示前 ${maxRows} 行）`
          : `命中 ${filteredDataRows.length} 行（共 ${dataRows.length} 条数据）`;
      } else {
        footerWrap.textContent = allRows.length > maxRows
          ? `当前展示前 ${maxRows} 行（共 ${allRows.length} 行），可使用上方筛选检索全文`
          : `共 ${allRows.length} 行`;
      }
    }

    function showSheet(name) {
      activeSheetName = name;
      tabsWrap.querySelectorAll('.xlsx-sheet-tab').forEach(t => {
        t.classList.toggle('active', t.dataset.name === name);
      });

      if (!sheetRowsCache.has(name)) {
        const worksheet = workbook.Sheets[name];
        const rows = worksheet ? window.XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' }) : [];
        sheetRowsCache.set(name, rows);
      }

      renderActiveSheetRows();
    }

    sheetNames.forEach((sName, idx) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = `xlsx-sheet-tab ${idx === 0 ? 'active' : ''}`;
      tab.textContent = sName;
      tab.dataset.name = sName;
      tab.addEventListener('click', () => showSheet(sName));
      tabsWrap.appendChild(tab);
    });

    searchInput?.addEventListener('input', () => {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        if (isPreviewSessionActive(sessionId)) renderActiveSheetRows();
      }, 120);
    });
    showSheet(sheetNames[0]);
  } catch (err) {
    if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId)) return;
    renderPreviewFallback(file, 'excel', 'Excel 表格解析失败', err.message, true);
  }
}

async function renderZipPreview(file, mediaUrl, sessionId, signal) {
  if (file.size > MAX_RICH_PREVIEW_BYTES) {
    renderPreviewFallback(
      file,
      'zip',
      `压缩包较大 (${formatSize(file.size)})`,
      '超过 30 MB 的压缩包建议直接下载后在本地解压查看。'
    );
    return;
  }

  dom.previewBody.innerHTML = `
    <div class="preview-loading-tip">
      <div class="spinner-modern"></div>
      <p id="preview-stage-tip">正在加载解压组件与文件...</p>
    </div>`;
  const stageTip = dom.previewBody.querySelector('#preview-stage-tip');

  try {
    const [, res] = await Promise.all([
      loadScript(VENDOR_URLS.jszip),
      apiFetch(mediaUrl, { signal }),
    ]);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (!isPreviewSessionActive(sessionId)) return;

    if (stageTip) stageTip.textContent = '正在解析压缩包目录树...';
    const blob = await res.blob();
    if (!isPreviewSessionActive(sessionId)) return;

    const zip = await window.JSZip.loadAsync(blob);
    if (!isPreviewSessionActive(sessionId)) return;

    const entries = [];
    let totalUncompressed = 0;
    let fileCount = 0;
    let folderCount = 0;

    zip.forEach((relPath, entry) => {
      const isDir = entry.dir || relPath.endsWith('/');
      const size = entry._data ? (entry._data.uncompressedSize || 0) : 0;
      if (isDir) {
        folderCount++;
      } else {
        fileCount++;
        totalUncompressed += size;
      }
      entries.push({
        path: relPath,
        isDir,
        size,
        date: entry.date,
        zipEntry: entry,
      });
    });

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

    dom.previewBody.innerHTML = `
      <div class="preview-zip-wrap">
        <div class="zip-summary-header">
          <span class="zip-summary-badge">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 8v13H3V8"/>
              <path d="M1 3h22v5H1z"/>
              <path d="M10 12h4"/>
            </svg>
            包含 ${fileCount} 个文件，${folderCount} 个目录 · 解压约 ${formatSize(totalUncompressed)}
          </span>
          <button class="btn btn-secondary btn-xs" id="btn-zip-dl" type="button">下载整包</button>
        </div>
        <div class="zip-list-container" id="zip-list-container"></div>
      </div>`;

    dom.previewBody.querySelector('#btn-zip-dl')?.addEventListener('click', () => downloadFile(file.key));

    const listWrap = dom.previewBody.querySelector('#zip-list-container');
    const displayEntries = entries.slice(0, MAX_ZIP_DISPLAY_ENTRIES);
    let listHtml = '';
    displayEntries.forEach((e, idx) => {
      const icon = e.isDir ? renderSvgIcon('folder', 16) : renderSvgIcon(getFileType(e.path), 16);
      const sizeText = e.isDir ? '文件夹' : formatSize(e.size);
      const dateText = e.date ? formatDate(e.date.toISOString()) : '';
      listHtml += `
        <div class="zip-entry-row">
          <div class="zip-entry-left">
            ${icon}
            <span title="${escapeHtml(e.path)}">${escapeHtml(e.path)}</span>
          </div>
          <div class="zip-entry-meta">
            <span>${sizeText}</span>
            ${dateText ? `<span class="zip-entry-date">${dateText}</span>` : ''}
            ${e.isDir ? '' : `<button type="button" class="btn btn-secondary btn-xs zip-entry-dl-btn" data-zip-idx="${idx}" title="提取下载此文件">下载</button>`}
          </div>
        </div>`;
    });
    if (entries.length > MAX_ZIP_DISPLAY_ENTRIES) {
      listHtml += `<div style="padding:14px;text-align:center;font-size:12.5px;color:#6E6E73">仅展示前 ${MAX_ZIP_DISPLAY_ENTRIES} 项（共 ${entries.length} 项），完整内容请点击右上角「下载整包」</div>`;
    }
    listWrap.innerHTML = listHtml;

    listWrap.addEventListener('click', async e => {
      const btn = e.target.closest('[data-zip-idx]');
      if (!btn || btn.disabled) return;
      const entry = displayEntries[Number(btn.dataset.zipIdx)];
      if (!entry || entry.isDir || !entry.zipEntry) return;
      if (entry.size > MAX_ZIP_EXTRACT_BYTES) {
        showToast('单文件解压体积超过 100 MB，请点击「下载整包」在本地解压', 'warning');
        return;
      }
      btn.disabled = true;
      const prevText = btn.textContent;
      btn.textContent = '提取中';
      try {
        const entryBytes = await readZipEntryWithLimit(entry.zipEntry, MAX_ZIP_EXTRACT_BYTES, signal);
        const entryBlob = new Blob([entryBytes]);
        const objUrl = URL.createObjectURL(entryBlob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = getFileName(entry.path) || 'file';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => {
          try { URL.revokeObjectURL(objUrl); } catch (_) {}
        }, 60000);
      } catch (extractErr) {
        if (extractErr?.name === 'AbortError' || signal?.aborted) return;
        showToast('提取失败：' + (extractErr?.message || '未知错误'), 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    });
  } catch (err) {
    if (err.name === 'AbortError' || !isPreviewSessionActive(sessionId)) return;
    renderPreviewFallback(file, 'zip', '压缩包解析失败', err.message, true);
  }
}

function renderTextPreview(text) {
  const wrap = document.createElement('div');
  wrap.className = 'preview-text-wrap';
  wrap.innerHTML = `
    <div class="text-reader-toolbar">
      <div class="text-toolbar-group">
        <button type="button" class="btn btn-secondary btn-xs" id="btn-text-copy">复制全文</button>
        <button type="button" class="btn btn-secondary btn-xs is-active" id="btn-text-wrap" aria-pressed="true">自动换行</button>
      </div>
      <div class="text-toolbar-group">
        <button type="button" class="btn btn-secondary btn-xs" id="btn-text-font-dec" title="减小字号" aria-label="减小字号">A-</button>
        <span class="text-font-indicator" id="text-font-indicator">13px</span>
        <button type="button" class="btn btn-secondary btn-xs" id="btn-text-font-inc" title="增大字号" aria-label="增大字号">A+</button>
      </div>
    </div>
    <div class="text-reader-scroll">
      <pre id="text-reader-pre"><code></code></pre>
    </div>`;

  const pre = wrap.querySelector('#text-reader-pre');
  const code = pre.querySelector('code');
  code.textContent = text;

  const btnCopy = wrap.querySelector('#btn-text-copy');
  const btnWrap = wrap.querySelector('#btn-text-wrap');
  const btnDec = wrap.querySelector('#btn-text-font-dec');
  const btnInc = wrap.querySelector('#btn-text-font-inc');
  const fontIndicator = wrap.querySelector('#text-font-indicator');

  let fontSize = 13;
  let softWrap = true;
  let copyTimer = null;

  btnCopy?.addEventListener('click', async () => {
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (_) {}

    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (_) {}
    }

    if (copied) {
      btnCopy.textContent = '已复制';
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { btnCopy.textContent = '复制全文'; }, 1600);
    } else {
      showToast('复制失败，请手动选中复制', 'warning');
    }
  });

  btnWrap?.addEventListener('click', () => {
    softWrap = !softWrap;
    pre.classList.toggle('is-nowrap', !softWrap);
    btnWrap.classList.toggle('is-active', softWrap);
    btnWrap.setAttribute('aria-pressed', String(softWrap));
  });

  function updateFontSize(nextSize) {
    fontSize = Math.min(18, Math.max(12, nextSize));
    pre.style.fontSize = `${fontSize}px`;
    fontIndicator.textContent = `${fontSize}px`;
  }

  btnDec?.addEventListener('click', () => updateFontSize(fontSize - 1));
  btnInc?.addEventListener('click', () => updateFontSize(fontSize + 1));

  dom.previewBody.innerHTML = '';
  dom.previewBody.appendChild(wrap);
}

// ─── 入口路由 ──────────────────────────────────────────────────────────────────
export async function openPreview(file) {
  cancelHeicPrefetch();
  if (currentPreviewAbort) {
    try { currentPreviewAbort.abort(); } catch (_) {}
  }
  if (currentPreviewCleanup) {
    try { currentPreviewCleanup(); } catch (_) {}
    currentPreviewCleanup = null;
  }

  const sessionId = ++previewSessionId;
  const abortController = new AbortController();
  currentPreviewAbort = abortController;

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
    await renderImageGallery(file, mediaUrl, sessionId, abortController.signal);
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
        setTextCache(file.key, text, fileVer);
        if (!isPreviewSessionActive(sessionId)) return;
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
  previewSessionId++;
  gallerySlideToken++;
  cancelHeicPrefetch();
  if (currentPreviewAbort) {
    try { currentPreviewAbort.abort(); } catch (_) {}
    currentPreviewAbort = null;
  }
  if (currentPreviewCleanup) {
    try { currentPreviewCleanup(); } catch (_) {}
    currentPreviewCleanup = null;
  }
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

dom.btnPreviewClose.addEventListener('click', closePreview);
dom.previewModal.addEventListener('click', e => {
  if (e.target === dom.previewModal) closePreview();
});

dom.btnPreviewDl.addEventListener('click', () => {
  if (state.previewItem) downloadFile(state.previewItem.key);
});

let isDeletingPreviewItem = false;
dom.btnPreviewDel.addEventListener('click', async () => {
  if (!state.previewItem || isDeletingPreviewItem) return;
  const key = state.previewItem.key;
  const confirmed = await showConfirm('确认删除', `确定要删除 "${getFileName(key)}" 吗？`);
  if (!confirmed) return;

  isDeletingPreviewItem = true;
  dom.btnPreviewDel.disabled = true;
  try {
    const res = await apiFetch(`${API.file}?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
    if (res.ok) {
      showToast('文件已彻底删除', 'success');
      closePreview();
      optimisticRemoveItems([key]);
    } else {
      const data = await res.json().catch(() => ({}));
      showToast(data.error || '删除失败', 'error');
    }
  } catch (err) {
    showToast('网络错误：' + err.message, 'error');
  } finally {
    isDeletingPreviewItem = false;
    dom.btnPreviewDel.disabled = false;
  }
});
