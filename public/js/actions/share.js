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

function setShareBusy(busy) {
  if (dom.shareStatus) {
    dom.shareStatus.hidden = !busy;
    dom.shareStatus.textContent = busy ? '正在生成安全分享链接...' : '';
  }
  if (dom.shareResults) {
    dom.shareResults.classList.toggle('is-loading', busy);
  }
  if (dom.btnCopyShareUrl) dom.btnCopyShareUrl.disabled = busy || !dom.sharePageInput?.value;
  if (dom.btnCopyDownloadUrl) dom.btnCopyDownloadUrl.disabled = busy || !dom.shareDownloadInput?.value;
}

async function generateShareLink(file, ttlSeconds) {
  const seq = ++shareRequestSeq;
  if (dom.shareError) {
    dom.shareError.hidden = true;
    dom.shareError.textContent = '';
  }
  setShareBusy(true);

  try {
    const res = await apiFetch(API.share, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: file.key,
        ttlSeconds,
      }),
    });
    if (seq !== shareRequestSeq) return;

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.shareUrl) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }

    const isSafeShareUrl = typeof data.shareUrl === 'string' && (
      data.shareUrl.startsWith('/s/')
      || /^https?:\/\//i.test(data.shareUrl)
    );
    if (!isSafeShareUrl) {
      throw new Error('服务端返回了无效的分享链接格式');
    }

    if (dom.sharePageInput) dom.sharePageInput.value = data.shareUrl;
    if (dom.shareDownloadInput) dom.shareDownloadInput.value = data.downloadUrl || `${data.shareUrl}?dl=1`;
    if (dom.shareOpenLink) {
      dom.shareOpenLink.href = data.shareUrl;
      dom.shareOpenLink.hidden = false;
    }
    if (dom.shareExpiryText) {
      dom.shareExpiryText.textContent = `有效期至 ${formatExpiryLocal(data.expiresAt)}`;
      dom.shareExpiryText.hidden = false;
    }
  } catch (err) {
    if (seq !== shareRequestSeq) return;
    if (dom.sharePageInput) dom.sharePageInput.value = '';
    if (dom.shareDownloadInput) dom.shareDownloadInput.value = '';
    if (dom.shareOpenLink) dom.shareOpenLink.hidden = true;
    if (dom.shareExpiryText) dom.shareExpiryText.hidden = true;
    if (dom.shareError) {
      dom.shareError.textContent = err?.message || '生成分享链接失败，请重试';
      dom.shareError.hidden = false;
    }
  } finally {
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

  if (dom.shareFileIcon) {
    dom.shareFileIcon.innerHTML = renderFileBadge(getFileType(file.key), 'sm');
  }
  if (dom.shareFileName) {
    dom.shareFileName.textContent = getFileName(file.key);
  }
  if (dom.shareFileMeta) {
    dom.shareFileMeta.textContent = formatSize(file.size);
  }
  if (dom.sharePageInput) dom.sharePageInput.value = '';
  if (dom.shareDownloadInput) dom.shareDownloadInput.value = '';
  if (dom.shareOpenLink) dom.shareOpenLink.hidden = true;
  if (dom.shareExpiryText) dom.shareExpiryText.hidden = true;
  if (dom.shareError) dom.shareError.hidden = true;

  syncTtlButtons();
  openOverlayModal(dom.shareModal);
  generateShareLink(file, selectedTtl);
}

export function closeShareModal() {
  shareRequestSeq++;
  activeShareFile = null;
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
