/**
 * public/js/preview/docs.js
 * DOCX / Excel / ZIP / 文本 在线预览渲染器
 */

import {
  MAX_RICH_PREVIEW_BYTES,
  VENDOR_URLS,
  formatSize,
  formatDate,
  getFileName,
  getFileType,
  escapeHtml,
  renderSvgIcon,
} from '../config.js?v=20270102_01';
import { dom } from '../state.js?v=20270102_01';
import { apiFetch, downloadFile, showToast } from '../api.js?v=20270102_01';
import { getXlsxCache, setXlsxCache } from '../cache.js?v=20270102_01';
import { loadScript } from '../vendor-loader.js?v=20270102_01';
import {
  MAX_ZIP_EXTRACT_BYTES,
  readZipEntryWithLimit,
  sanitizeDocxZipBlob,
  validateXlsxZipBuffer,
  sanitizeDocxContainer,
} from './security.js?v=20270102_01';
import { setPreviewCleanup, isPreviewSessionActive, renderPreviewFallback } from './session.js?v=20270102_01';

const XLSX_VENDOR_SRC = VENDOR_URLS.xlsx;
const MAX_ZIP_DISPLAY_ENTRIES = 500;

export async function renderDocxPreview(file, mediaUrl, sessionId, signal) {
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
  let docxResizeObserver = null;
  let docxScaleRafId = 0;
  let createdBlobUrls = [];
  setPreviewCleanup(() => {
    if (resizeHandler) window.removeEventListener('resize', resizeHandler);
    if (docxScaleRafId) {
      cancelAnimationFrame(docxScaleRafId);
      docxScaleRafId = 0;
    }
    if (docxResizeObserver) {
      try { docxResizeObserver.disconnect(); } catch (_) {}
      docxResizeObserver = null;
    }
    for (const u of createdBlobUrls) {
      try { URL.revokeObjectURL(u); } catch (_) {}
    }
    createdBlobUrls = [];
  });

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
      const liveHeight = docxWrapper.scrollHeight || stage.scrollHeight || 0;
      if (liveHeight > 0) {
        stage.style.height = `${Math.ceil(liveHeight * currentScale)}px`;
      }
      zoomIndicator.textContent = `${Math.round(currentScale * 100)}%`;
      btnFit.textContent = (fitMode && fitScale < 0.99) ? '100%' : '适应';
    }

    if (docxWrapper && typeof ResizeObserver === 'function') {
      docxResizeObserver = new ResizeObserver(() => {
        if (!isPreviewSessionActive(sessionId) || docxScaleRafId) return;
        docxScaleRafId = requestAnimationFrame(() => {
          docxScaleRafId = 0;
          if (isPreviewSessionActive(sessionId)) applyDocxScale();
        });
      });
      docxResizeObserver.observe(docxWrapper);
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

export async function renderExcelPreview(file, mediaUrl, sessionId, signal) {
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
  setPreviewCleanup(() => {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
  });

  try {
    const fileVer = file.etag || file.uploaded || '';
    let buffer = getXlsxCache(file.key, fileVer);
    if (!buffer) {
      const [, , res] = await Promise.all([
        loadScript(XLSX_VENDOR_SRC),
        loadScript(VENDOR_URLS.jszip),
        apiFetch(mediaUrl, { signal }),
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!isPreviewSessionActive(sessionId)) return;
      if (stageTip) stageTip.textContent = '正在校验并解析工作簿...';
      buffer = await res.arrayBuffer();
      if (!isPreviewSessionActive(sessionId)) return;
      await validateXlsxZipBuffer(buffer, signal);
      if (!isPreviewSessionActive(sessionId)) return;
      setXlsxCache(file.key, buffer, fileVer);
    } else {
      await Promise.all([
        loadScript(XLSX_VENDOR_SRC),
        loadScript(VENDOR_URLS.jszip),
      ]);
      if (!isPreviewSessionActive(sessionId)) return;
    }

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

export async function renderZipPreview(file, mediaUrl, sessionId, signal) {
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
      const dateText = (e.date instanceof Date && !Number.isNaN(e.date.getTime()))
        ? formatDate(e.date.toISOString())
        : '';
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

export function renderTextPreview(text) {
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
      let ta = null;
      try {
        ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        if (typeof ta.setSelectionRange === 'function') {
          ta.setSelectionRange(0, text.length);
        }
        copied = Boolean(document.execCommand('copy'));
      } catch (_) {
      } finally {
        if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
      }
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
