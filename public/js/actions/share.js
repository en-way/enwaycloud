/**
 * public/js/actions/share.js
 * 单文件 D1 托管 HMAC v2 下载直链生成弹窗控制（支持有效期、下载次数限制与可选提取码）
 */

import { API, formatSize, getFileName, getFileType, renderFileBadge } from '../config.js?v=20270102_02';
import { dom, openOverlayModal, closeOverlayModal } from '../state.js?v=20270102_02';
import { apiFetch, showToast } from '../api.js?v=20270102_02';
import {
  validateSameOriginShareUrl,
  copyShareText,
  formatShareTimeLocal,
  adjustShareActiveBadge,
  openShareManagerModal,
} from './share-manager.js?v=20270102_02';
import { getShareDefaults } from './settings.js?v=20270102_02';

export const SHARE_TTL_PRESETS = [
  { seconds: 3600, label: '1 小时' },
  { seconds: 86400, label: '24 小时' },
  { seconds: 604800, label: '7 天' },
  { seconds: 2592000, label: '30 天' },
];

const DEFAULT_SHARE_TTL = 86400;

let activeShareFile = null;
let selectedTtl = DEFAULT_SHARE_TTL;
let selectedMaxDownloads = null; // null = 不限
let lastGeneratedPasscode = '';
let shareRequestSeq = 0;
let activeShareAbortController = null;

function syncTtlButtons() {
  dom.shareTtlGroup?.querySelectorAll('[data-share-ttl]').forEach(btn => {
    const isActive = Number(btn.dataset.shareTtl) === selectedTtl;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
}

function syncMaxDownloadsButtons() {
  dom.shareLimitGroup?.querySelectorAll('[data-share-limit]').forEach(btn => {
    const raw = btn.dataset.shareLimit;
    const val = raw === '' ? null : Number(raw);
    const isActive = val === selectedMaxDownloads;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
}

function clearShareOutputFields(placeholderText = '暂未生成') {
  lastGeneratedPasscode = '';
  if (dom.shareUrlInput) {
    dom.shareUrlInput.value = '';
    dom.shareUrlInput.placeholder = placeholderText;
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

function isActiveShareFolder(file = activeShareFile) {
  return Boolean(file && (file.isDir || String(file.key || '').endsWith('/')));
}

function setShareBusy(busy) {
  if (dom.shareStatus) {
    dom.shareStatus.hidden = !busy;
    dom.shareStatus.textContent = busy
      ? (isActiveShareFolder() ? '正在生成文件夹分享链接...' : '正在生成下载链接...')
      : '';
  }
  if (dom.shareResults) {
    dom.shareResults.classList.toggle('is-loading', busy);
    dom.shareResults.setAttribute('aria-busy', String(busy));
  }
  if (dom.btnCopyShareUrl) {
    dom.btnCopyShareUrl.disabled = busy || !dom.shareUrlInput?.value;
  }
  if (dom.btnRegenerateShare) {
    dom.btnRegenerateShare.disabled = busy;
  }
}

function setShareDirty(dirty) {
  if (dom.shareDirtyHint) {
    dom.shareDirtyHint.hidden = !dirty;
  }
  if (dom.btnRegenerateShare) {
    dom.btnRegenerateShare.classList.toggle('is-dirty', Boolean(dirty));
  }
}

async function generateShareLink(file, ttlSeconds, maxDownloads = selectedMaxDownloads) {
  if (activeShareAbortController) {
    try { activeShareAbortController.abort(); } catch (_) {}
  }
  const abortController = new AbortController();
  activeShareAbortController = abortController;
  const seq = ++shareRequestSeq;

  const passcode = String(dom.sharePasscodeInput?.value || '').trim();
  if (passcode && !/^[A-Za-z0-9]{4,6}$/.test(passcode)) {
    if (dom.shareError) {
      dom.shareError.textContent = '提取码须为 4–6 位字母或数字（留空则无需提取码）';
      dom.shareError.hidden = false;
    }
    return;
  }

  if (dom.shareError) {
    dom.shareError.hidden = true;
    dom.shareError.textContent = '';
  }
  setShareDirty(false);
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
        maxDownloads,
        ...(passcode ? { passcode } : {}),
      }),
    });
    if (seq !== shareRequestSeq || abortController.signal.aborted) return;

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.shareUrl) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }

    const safeShareUrl = validateSameOriginShareUrl(data.shareUrl);
    if (!safeShareUrl) {
      throw new Error('服务端返回了无效的分享链接格式');
    }

    if (!dom.shareUrlInput) {
      throw new Error('页面脚本版本不一致，请刷新页面后重试');
    }
    lastGeneratedPasscode = data.hasPasscode ? passcode : '';
    dom.shareUrlInput.value = safeShareUrl;
    dom.shareUrlInput.placeholder = '暂未生成';
    if (dom.shareOpenLink) {
      dom.shareOpenLink.href = safeShareUrl;
      dom.shareOpenLink.hidden = false;
    }
    if (dom.shareExpiryText) {
      const parts = [];
      if (data.isDir || isActiveShareFolder(file)) parts.push('只读文件夹');
      parts.push(`有效期至 ${formatShareTimeLocal(data.expiresAt)}`);
      if (data.maxDownloads) parts.push(`限下载 ${data.maxDownloads} 次`);
      if (data.hasPasscode) parts.push('需提取码');
      dom.shareExpiryText.textContent = parts.join(' · ');
      dom.shareExpiryText.hidden = false;
    }
    adjustShareActiveBadge(1);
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
  if (!file || !file.key) {
    showToast('无效的分享目标', 'warning');
    return;
  }
  const isDir = Boolean(file.isDir || String(file.key).endsWith('/'));
  activeShareFile = { ...file, isDir };
  const defaults = getShareDefaults();
  selectedTtl = defaults.ttlSeconds || DEFAULT_SHARE_TTL;
  selectedMaxDownloads = defaults.maxDownloads ?? null;
  if (dom.sharePasscodeInput) {
    dom.sharePasscodeInput.value = '';
  }

  const displayName = isDir ? getFileName(String(file.key).slice(0, -1)) : getFileName(file.key);
  if (dom.shareFileIcon) {
    dom.shareFileIcon.innerHTML = renderFileBadge(isDir ? 'folder' : getFileType(file.key), 'sm');
  }
  if (dom.shareFileName) {
    dom.shareFileName.textContent = displayName;
    dom.shareFileName.title = displayName;
  }
  if (dom.shareFileMeta) {
    dom.shareFileMeta.textContent = isDir
      ? (Number(file.size || 0) > 0 ? `只读文件夹分享 · 约 ${formatSize(file.size)}` : '只读文件夹分享')
      : formatSize(file.size);
  }
  setShareDirty(false);
  clearShareOutputFields('生成中...');
  if (dom.shareError) dom.shareError.hidden = true;

  syncTtlButtons();
  syncMaxDownloadsButtons();
  openOverlayModal(dom.shareModal);
  generateShareLink(activeShareFile, selectedTtl, selectedMaxDownloads);
}

export function closeShareModal() {
  shareRequestSeq++;
  if (activeShareAbortController) {
    try { activeShareAbortController.abort(); } catch (_) {}
    activeShareAbortController = null;
  }
  activeShareFile = null;
  lastGeneratedPasscode = '';
  setShareDirty(false);
  setShareBusy(false);
  closeOverlayModal(dom.shareModal);
}

dom.shareTtlGroup?.addEventListener('click', e => {
  const btn = e.target.closest('[data-share-ttl]');
  if (!btn || !activeShareFile) return;
  const nextTtl = Number(btn.dataset.shareTtl);
  if (!Number.isInteger(nextTtl) || nextTtl === selectedTtl) return;
  selectedTtl = nextTtl;
  syncTtlButtons();
  setShareDirty(true);
});

dom.shareLimitGroup?.addEventListener('click', e => {
  const btn = e.target.closest('[data-share-limit]');
  if (!btn || !activeShareFile) return;
  const raw = btn.dataset.shareLimit;
  const nextLimit = raw === '' ? null : Number(raw);
  if (nextLimit !== null && (!Number.isInteger(nextLimit) || nextLimit < 1)) return;
  if (nextLimit === selectedMaxDownloads) return;
  selectedMaxDownloads = nextLimit;
  syncMaxDownloadsButtons();
  setShareDirty(true);
});

dom.sharePasscodeInput?.addEventListener('input', () => {
  if (!activeShareFile) return;
  setShareDirty(true);
});

dom.btnRegenerateShare?.addEventListener('click', () => {
  if (!activeShareFile) return;
  generateShareLink(activeShareFile, selectedTtl, selectedMaxDownloads);
});

dom.btnCopyShareUrl?.addEventListener('click', () => {
  const url = dom.shareUrlInput?.value || '';
  const code = lastGeneratedPasscode;
  const isDir = isActiveShareFolder();
  const label = isDir ? '文件夹分享链接' : '下载链接';
  const payload = code ? `${label}：${url}\n提取码：${code}` : url;
  copyShareText(payload, code ? '已复制链接与提取码' : `已复制${label}`, dom.shareUrlInput);
});

dom.btnOpenShareManagerFromModal?.addEventListener('click', () => {
  closeShareModal();
  openShareManagerModal();
});

dom.btnShareClose?.addEventListener('click', closeShareModal);
dom.btnShareDone?.addEventListener('click', closeShareModal);
dom.shareModal?.addEventListener('click', e => {
  if (e.target === dom.shareModal) closeShareModal();
});
