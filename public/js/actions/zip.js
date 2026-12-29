/**
 * public/js/actions/zip.js
 * 文件夹与多文件选区浏览器端 ZIP 打包下载（复用本地 JSZip · STORE 极速打包）
 */

import {
  API,
  ZIP_CONFIRM_BYTES,
  ZIP_CONFIRM_FILES,
  ZIP_HARD_LIMIT_BYTES,
  ZIP_FETCH_CONCURRENCY,
  VENDOR_URLS,
  formatSize,
  getFileName,
} from '../config.js?v=20261229_05';
import { state, dom } from '../state.js?v=20261229_05';
import { apiFetch, buildMediaUrl, showToast, showConfirm } from '../api.js?v=20261229_05';
import { loadScript } from '../vendor-loader.js?v=20261229_05';

const JSZIP_VENDOR_SRC = VENDOR_URLS.jszip;

let activeZipTask = null;

function sanitizeArchiveName(name) {
  const cleaned = String(name || '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim();
  return cleaned || 'folder';
}

function formatArchiveTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * 去除被父文件夹覆盖的子勾选项，防止打包重复文件或冗余递归扫描
 * @param {string[]} keys
 * @returns {string[]}
 */
export function deduplicateSelectedKeys(keys) {
  const unique = Array.from(new Set((keys || []).filter(Boolean)));
  const folders = unique.filter(k => k.endsWith('/')).sort((a, b) => a.length - b.length);
  return unique.filter(k => {
    for (const f of folders) {
      if (k !== f && k.startsWith(f)) return false;
    }
    return true;
  });
}

/**
 * 规划 ZIP 打包文件名、包内相对路径（保留层级）、空子目录与总字节数
 * @param {string[]} selectedKeys
 * @param {Array<{key:string,size?:number,uploaded?:string|null,etag?:string|null}>} sourceObjects
 * @param {string} currentPrefix
 */
export function planZipDownloadTargets(selectedKeys, sourceObjects, currentPrefix = '') {
  const effectiveSelected = deduplicateSelectedKeys(selectedKeys);
  const isSingleFolder = effectiveSelected.length === 1 && effectiveSelected[0].endsWith('/');

  let stripPrefix = '';
  if (isSingleFolder) {
    const folderKey = effectiveSelected[0];
    const parentEnd = folderKey.lastIndexOf('/', folderKey.length - 2);
    stripPrefix = parentEnd >= 0 ? folderKey.slice(0, parentEnd + 1) : '';
  } else if (currentPrefix && effectiveSelected.every(k => k.startsWith(currentPrefix))) {
    stripPrefix = currentPrefix;
  }

  const toRelPath = fullKey => {
    const raw = stripPrefix && fullKey.startsWith(stripPrefix)
      ? fullKey.slice(stripPrefix.length)
      : fullKey;
    return raw.replace(/^\/+/, '');
  };

  const fileMap = new Map();
  const emptyDirSet = new Set();
  const objList = Array.isArray(sourceObjects) ? sourceObjects : [];

  for (const sel of effectiveSelected) {
    if (sel.endsWith('/')) {
      for (const obj of objList) {
        if (!obj?.key || !obj.key.startsWith(sel)) continue;
        const isDirPlaceholder = obj.key.endsWith('/') && (Number(obj.size) || 0) === 0;
        const rel = toRelPath(obj.key);
        if (!rel) continue;
        if (isDirPlaceholder) {
          emptyDirSet.add(rel);
        } else if (!fileMap.has(obj.key)) {
          fileMap.set(obj.key, {
            key: obj.key,
            relPath: rel,
            size: Math.max(0, Number(obj.size) || 0),
            uploaded: obj.uploaded || null,
            etag: obj.etag || null,
          });
        }
      }
    } else {
      const matched = objList.find(o => o && o.key === sel);
      const rel = toRelPath(sel);
      if (rel && !fileMap.has(sel)) {
        fileMap.set(sel, {
          key: sel,
          relPath: rel,
          size: Math.max(0, Number(matched?.size) || 0),
          uploaded: matched?.uploaded || null,
          etag: matched?.etag || null,
        });
      }
    }
  }

  const files = Array.from(fileMap.values());
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const zipFileName = isSingleFolder
    ? `${sanitizeArchiveName(getFileName(effectiveSelected[0].slice(0, -1)))}.zip`
    : `R2云盘_打包下载_${formatArchiveTimestamp()}.zip`;

  return {
    zipFileName,
    files,
    emptyDirs: Array.from(emptyDirSet),
    totalBytes,
  };
}

function showZipPanel(title, totalFiles) {
  if (!dom.zipPanel) return;
  dom.zipPanel.hidden = false;
  if (dom.zipPanelTitle) dom.zipPanelTitle.textContent = title;
  if (dom.zipPanelBadge) dom.zipPanelBadge.textContent = `0/${totalFiles}`;
  if (dom.zipPanelStatus) dom.zipPanelStatus.textContent = '准备中...';
  if (dom.zipPanelPercent) dom.zipPanelPercent.textContent = '0%';
  if (dom.zipProgressFill) dom.zipProgressFill.style.width = '0%';
}

function updateZipPanel({ doneFiles, totalFiles, status, percent }) {
  if (!dom.zipPanel || dom.zipPanel.hidden) return;
  if (doneFiles != null && totalFiles != null && dom.zipPanelBadge) {
    dom.zipPanelBadge.textContent = `${doneFiles}/${totalFiles}`;
  }
  if (status != null && dom.zipPanelStatus) {
    dom.zipPanelStatus.textContent = status;
  }
  if (percent != null) {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (dom.zipPanelPercent) dom.zipPanelPercent.textContent = `${clamped}%`;
    if (dom.zipProgressFill) dom.zipProgressFill.style.width = `${clamped}%`;
  }
}

function hideZipPanel() {
  if (dom.zipPanel) dom.zipPanel.hidden = true;
}

export function abortActiveZipDownload(notify = false) {
  if (!activeZipTask) return;
  const task = activeZipTask;
  task.cancelled = true;
  activeZipTask = null;
  try {
    task.controller.abort();
  } catch (_) {}
  hideZipPanel();
  if (notify) {
    showToast('已取消打包下载', 'info');
  }
}

dom.btnZipCancel?.addEventListener('click', () => abortActiveZipDownload(true));

async function resolveObjectsForZip(selectedKeys, signal) {
  if (state.isVirtualTree && Array.isArray(state.allObjects)) {
    return { objects: state.allObjects, truncated: false };
  }

  const effectiveSelected = deduplicateSelectedKeys(selectedKeys);
  const objects = [...state.files];
  let truncated = false;

  for (const key of effectiveSelected) {
    if (!key.endsWith('/')) continue;
    const res = await apiFetch(`${API.files}?prefix=${encodeURIComponent(key)}&recursive=1`, { signal });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `扫描文件夹「${getFileName(key.slice(0, -1))}」失败`);
    }
    const data = await res.json();
    if (Array.isArray(data.files)) {
      objects.push(...data.files);
    }
    if (Array.isArray(data.emptyDirs)) {
      for (const dirKey of data.emptyDirs) {
        objects.push({ key: dirKey, size: 0, uploaded: null, etag: null });
      }
    }
    if (data.truncated) truncated = true;
  }

  return { objects, truncated };
}

async function fetchFileBytesWithProgress(file, signal, onBytesDelta) {
  const url = buildMediaUrl(file.key, file.etag || file.uploaded);
  const res = await fetch(url, { credentials: 'same-origin', signal });
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    throw new Error('会话已过期，请重新登录');
  }
  if (!res.ok) {
    throw new Error(`下载「${getFileName(file.key)}」失败 (HTTP ${res.status})`);
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > 0) onBytesDelta(buf.byteLength);
    return new Uint8Array(buf);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let totalLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      totalLength += value.byteLength;
      onBytesDelta(value.byteLength);
    }
  }

  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function triggerBlobDownload(blob, fileName) {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    try { URL.revokeObjectURL(blobUrl); } catch (_) {}
  }, 60000);
}

export async function downloadSelectionAsZip(selectedKeys) {
  if (activeZipTask) {
    showToast('已有打包下载任务进行中，请等待完成或先取消', 'warning');
    return;
  }

  const controller = new AbortController();
  const task = { controller, cancelled: false };
  activeZipTask = task;

  try {
    if (!state.isVirtualTree || !Array.isArray(state.allObjects)) {
      showZipPanel('正在扫描目录...', 0);
      updateZipPanel({ status: '正在递归获取子文件列表...', percent: 0 });
    }

    const { objects, truncated } = await resolveObjectsForZip(selectedKeys, controller.signal);
    if (task.cancelled || controller.signal.aborted) return;

    const plan = planZipDownloadTargets(selectedKeys, objects, state.currentPrefix);
    if (plan.files.length === 0) {
      showToast('所选文件夹为空，没有可下载的文件', 'warning');
      return;
    }

    if (plan.totalBytes > ZIP_HARD_LIMIT_BYTES) {
      showToast(
        `待打包内容共 ${formatSize(plan.totalBytes)}，超过浏览器单次打包上限（${formatSize(ZIP_HARD_LIMIT_BYTES)}），请进入子目录分批或单文件下载`,
        'error',
        5000
      );
      return;
    }

    if (plan.totalBytes > ZIP_CONFIRM_BYTES || plan.files.length > ZIP_CONFIRM_FILES) {
      if (activeZipTask === task) hideZipPanel();
      const ok = await showConfirm(
        '确认打包下载',
        `即将打包 ${plan.files.length} 个文件（共 ${formatSize(plan.totalBytes)}）为「${plan.zipFileName}」。打包过程会在浏览器内存中缓存文件并依次拉取，确定继续吗？`,
        { okText: '继续打包', variant: 'primary' }
      );
      if (!ok || task.cancelled || controller.signal.aborted) return;
    }

    if (truncated) {
      showToast('目录文件数超过单次扫描上限，本次将打包已扫描到的文件', 'warning', 4500);
    }

    showZipPanel(`打包 ${plan.zipFileName}`, plan.files.length);
    updateZipPanel({ doneFiles: 0, totalFiles: plan.files.length, status: '正在加载打包引擎...', percent: 0 });

    if (!window.JSZip) {
      await loadScript(JSZIP_VENDOR_SRC);
    }
    if (task.cancelled || controller.signal.aborted) return;
    if (!window.JSZip) {
      throw new Error('本地 JSZip 打包库加载失败');
    }

    const zip = new window.JSZip();
    for (const dirRel of plan.emptyDirs) {
      zip.folder(dirRel);
    }

    const totalFiles = plan.files.length;
    const totalBytes = Math.max(1, plan.totalBytes);
    let completedFiles = 0;
    let loadedBytes = 0;
    let nextIdx = 0;
    let lastUiUpdate = 0;

    const flushProgress = (currentFileName, force = false) => {
      if (activeZipTask !== task) return;
      const now = Date.now();
      if (!force && now - lastUiUpdate < 80) return;
      lastUiUpdate = now;
      const fetchPct = plan.totalBytes > 0
        ? (loadedBytes / totalBytes) * 90
        : (completedFiles / totalFiles) * 90;
      updateZipPanel({
        doneFiles: completedFiles,
        totalFiles,
        status: `正在拉取 ${currentFileName}（${formatSize(loadedBytes)} / ${formatSize(plan.totalBytes)}）`,
        percent: Math.min(90, fetchPct),
      });
    };

    const worker = async () => {
      while (nextIdx < totalFiles) {
        if (task.cancelled || controller.signal.aborted) return;
        const idx = nextIdx++;
        const file = plan.files[idx];
        const displayName = getFileName(file.key);
        flushProgress(displayName, completedFiles === 0);

        const bytes = await fetchFileBytesWithProgress(file, controller.signal, delta => {
          loadedBytes += delta;
          flushProgress(displayName, false);
        });
        if (task.cancelled || controller.signal.aborted) return;

        const fileDate = file.uploaded ? new Date(file.uploaded) : new Date();
        zip.file(file.relPath, bytes, {
          binary: true,
          date: Number.isNaN(fileDate.getTime()) ? new Date() : fileDate,
        });
        completedFiles++;
        flushProgress(displayName, true);
      }
    };

    const workerCount = Math.min(ZIP_FETCH_CONCURRENCY, totalFiles);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (task.cancelled || controller.signal.aborted) return;

    updateZipPanel({
      doneFiles: totalFiles,
      totalFiles,
      status: '正在生成 ZIP 压缩包...',
      percent: 92,
    });

    const zipBlob = await zip.generateAsync(
      { type: 'blob', compression: 'STORE' },
      meta => {
        if (task.cancelled || controller.signal.aborted || activeZipTask !== task) return;
        const pct = 90 + (meta.percent || 0) * 0.1;
        updateZipPanel({
          doneFiles: totalFiles,
          totalFiles,
          status: '正在生成 ZIP 压缩包...',
          percent: pct,
        });
      }
    );

    if (task.cancelled || controller.signal.aborted) return;

    updateZipPanel({
      doneFiles: totalFiles,
      totalFiles,
      status: '打包完成，已开始下载',
      percent: 100,
    });

    triggerBlobDownload(zipBlob, plan.zipFileName);
    showToast(`已生成 ${plan.zipFileName}（${totalFiles} 个文件，${formatSize(plan.totalBytes)}）`, 'success', 4000);
  } catch (err) {
    // 任一文件拉取异常时立即中止其余兄弟并发请求，防止后台泄漏流量与读取额度
    try { controller.abort(); } catch (_) {}
    if (task.cancelled || err?.name === 'AbortError') {
      return;
    }
    showToast('打包下载失败：' + (err?.message || '未知错误'), 'error', 4500);
  } finally {
    try { controller.abort(); } catch (_) {}
    // 仅在仍为当前活跃任务时收尾隐藏面板，避免旧任务异步结束误关新启动的任务进度卡
    if (activeZipTask === task) {
      activeZipTask = null;
      hideZipPanel();
    }
  }
}
