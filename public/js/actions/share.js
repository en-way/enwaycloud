/**
 * public/js/actions/share.js
 * 单文件免数据库 HMAC 分享下载链接生成弹窗控制（支持多档有效期切换、防竞态与一键复制）
 */

import { API, formatSize, getFileName, getFileType, renderFileBadge } from '../config.js';
import { dom, openOverlayModal, closeOverlayModal } from '../state.js';
import { apiFetch, showToast } from '../api.js';

export const SHARE_TTL_PRESETS = [
  { seconds: 3600, label: '1 小时' },
  { seconds: 86400, label: '24 小时' },
  { seconds: 604800, label: '7 天' },
  { seconds: 2592000, label: '30 天' },
];

const DEFAULT_SHARE_TTL = 86400;

let activeShareFile = null;
let selectedTtl = DEFAULT_SHARE_TTL;
let shareRequestSeq = 0;
let activeShareAbortController = null;

function validateSameOriginShareUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl, location.origin);
    if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/s/')) return '';
    return parsed.toString();
  } catch (_) {
    return '';
  }
}

async function copyText(text, okMessage = '已复制到剪贴板') {
  if (!text) return;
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
    showToast(okMessage, 'success', 2000);
  } else {
    showToast('复制失败，请手动选中复制', 'warning');
  }
}

function formatExpiryLocal(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function syncTtlButtons() {
  dom.shareTtlGroup?.querySelectorAll('[data-share-ttl]').forEach(btn => {
    const isActive = Number(btn.dataset.shareTtl) === selectedTtl;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
}

function clearShareOutputFields(placeholderText = '暂未生成') {
  if (dom.sharePageInput) {
    dom.sharePageInput.value = '';
    dom.sharePageInput.placeholder = placeholderText;
  }
  if (dom.shareDownloadInput) {
    dom.shareDownloadInput.value = '';
    dom.shareDownloadInput.placeholder = placeholderText;
  }
  if (dom.shareOpenLink) {
    dom.shareOpenLink.href = '#';
    dom.shareOpenLink.hidden = true;
  }
  if (dom.shareExpiryText) {
    dom.shareExpiryText.textContent = '';
    dom.shareExpiryText.hidden = true;
  }
}

function setShareBusy(busy) {
  if (dom.shareStatus) {
    dom.shareStatus.hidden = !busy;
    dom.shareStatus.textContent = busy ? '正在生成安全分享链接...' : '';
  }
  if (dom.shareResults) {
    dom.shareResults.classList.toggle('is-loading', busy);
    dom.shareResults.setAttribute('aria-busy', String(busy));
  }
  if (dom.btnCopyShareUrl) dom.btnCopyShareUrl.disabled = busy || !dom.sharePageInput?.value;
  if (dom.btnCopyDownloadUrl) dom.btnCopyDownloadUrl.disabled = busy || !dom.shareDownloadInput?.value;
}

async function generateShareLink(file, ttlSeconds) {
  if (activeShareAbortController) {
    try { activeShareAbortController.abort(); } catch (_) {}
  }
  const abortController = new AbortController();
  activeShareAbortController = abortController;
  const seq = ++shareRequestSeq;

  if (dom.shareError) {
    dom.shareError.hidden = true;
    dom.shareError.textContent = '';
  }
  clearShareOutputFields('生成中...');
  setShareBusy(true);

  try {
    const res = await apiFetch(API.share, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: abortController.signal,
      body: JSON.stringify({
        key: file.key,
        ttlSeconds,
      }),
    });
    if (seq !== shareRequestSeq || abortController.signal.aborted) return;

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.shareUrl) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }

    const safeShareUrl = validateSameOriginShareUrl(data.shareUrl);
    const safeDownloadUrl = validateSameOriginShareUrl(data.downloadUrl || `${data.shareUrl}?dl=1`);
    if (!safeShareUrl || !safeDownloadUrl) {
      throw new Error('服务端返回了无效的分享链接格式');
    }

    if (dom.sharePageInput) {
      dom.sharePageInput.value = safeShareUrl;
      dom.sharePageInput.placeholder = '暂未生成';
    }
    if (dom.shareDownloadInput) {
      dom.shareDownloadInput.value = safeDownloadUrl;
      dom.shareDownloadInput.placeholder = '暂未生成';
    }
    if (dom.shareOpenLink) {
      dom.shareOpenLink.href = safeShareUrl;
      dom.shareOpenLink.hidden = false;
    }
    if (dom.shareExpiryText) {
      dom.shareExpiryText.textContent = `有效期至 ${formatExpiryLocal(data.expiresAt)}`;
      dom.shareExpiryText.hidden = false;
    }
  } catch (err) {
    if (seq !== shareRequestSeq || err?.name === 'AbortError') return;
    clearShareOutputFields('暂未生成');
    if (dom.shareError) {
      dom.shareError.textContent = err?.message || '生成分享链接失败，请重试';
      dom.shareError.hidden = false;
    }
  } finally {
    if (activeShareAbortController === abortController) {
      activeShareAbortController = null;
    }
    if (seq === shareRequestSeq) {
      setShareBusy(false);
    }
  }
}

export function openShareModal(file) {
  if (!file || !file.key || file.key.endsWith('/')) {
    showToast('暂仅支持单个文件分享', 'warning');
    return;
  }
  activeShareFile = file;
  selectedTtl = DEFAULT_SHARE_TTL;

  const fileName = getFileName(file.key);
  if (dom.shareFileIcon) {
    dom.shareFileIcon.innerHTML = renderFileBadge(getFileType(file.key), 'sm');
  }
  if (dom.shareFileName) {
    dom.shareFileName.textContent = fileName;
    dom.shareFileName.title = fileName;
  }
  if (dom.shareFileMeta) {
    dom.shareFileMeta.textContent = formatSize(file.size);
  }
  clearShareOutputFields('生成中...');
  if (dom.shareError) dom.shareError.hidden = true;

  syncTtlButtons();
  openOverlayModal(dom.shareModal);
  generateShareLink(file, selectedTtl);
}

export function closeShareModal() {
  shareRequestSeq++;
  if (activeShareAbortController) {
    try { activeShareAbortController.abort(); } catch (_) {}
    activeShareAbortController = null;
  }
  activeShareFile = null;
  setShareBusy(false);
  closeOverlayModal(dom.shareModal);
}

dom.shareTtlGroup?.addEventListener('click', e => {
  const btn = e.target.closest('[data-share-ttl]');
  if (!btn || !activeShareFile) return;
  const nextTtl = Number(btn.dataset.shareTtl);
  const hasError = Boolean(dom.shareError && !dom.shareError.hidden);
  if (!Number.isInteger(nextTtl) || (nextTtl === selectedTtl && !hasError)) return;
  selectedTtl = nextTtl;
  syncTtlButtons();
  generateShareLink(activeShareFile, selectedTtl);
});

dom.btnCopyShareUrl?.addEventListener('click', () => {
  copyText(dom.sharePageInput?.value || '', '已复制分享页链接');
});

dom.btnCopyDownloadUrl?.addEventListener('click', () => {
  copyText(dom.shareDownloadInput?.value || '', '已复制下载直链');
});

dom.btnShareClose?.addEventListener('click', closeShareModal);
dom.btnShareDone?.addEventListener('click', closeShareModal);
dom.shareModal?.addEventListener('click', e => {
  if (e.target === dom.shareModal) closeShareModal();
});
