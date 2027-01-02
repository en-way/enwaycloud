/**
 * public/js/actions/share-manager.js
 * D1 分享链接管理弹窗：活跃数角标、状态筛选统计、复制、测试打开、单条撤销与一键清理失效记录
 */

import {
  API,
  formatSize,
  getFileName,
  getFileType,
  renderFileBadge,
  escapeHtml,
} from '../config.js?v=20270102_02';
import {
  state,
  dom,
  openOverlayModal,
  closeOverlayModal,
} from '../state.js?v=20270102_02';
import { apiFetch, showToast, showConfirm } from '../api.js?v=20270102_02';

let shareManagerHandlers = {
  onBeforeOpen: () => {},
};

export function registerShareManagerHandlers(handlers) {
  shareManagerHandlers = { ...shareManagerHandlers, ...handlers };
}

let shareItems = [];
let activeCount = 0;
let expiredCount = 0;
let revokedCount = 0;
let exhaustedCount = 0;
let totalCount = 0;
let listRequestSeq = 0;
let badgeRequestSeq = 0;
let isCleaningUp = false;
const revokingShareIds = new Set();

const REVOKE_REASON_LABELS = {
  manual: '手动撤销',
  deleted: '文件已删除',
  overwritten: '文件已覆盖',
  moved: '文件已移动',
};

export function validateSameOriginShareUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl, location.origin);
    if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/s/')) return '';
    return parsed.toString();
  } catch (_) {
    return '';
  }
}

export async function copyShareText(text, okMessage = '已复制到剪贴板', fallbackInputEl = null) {
  if (!text) return false;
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
    if (fallbackInputEl && fallbackInputEl.value) {
      try {
        fallbackInputEl.focus();
        fallbackInputEl.select();
        if (typeof fallbackInputEl.setSelectionRange === 'function') {
          fallbackInputEl.setSelectionRange(0, fallbackInputEl.value.length);
        }
      } catch (_) {}
    }
    showToast('复制失败，请手动选中复制', 'warning');
  }
  return copied;
}

export function formatShareTimeLocal(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getShareDirPath(key, isDir = false) {
  const normalized = isDir && String(key || '').endsWith('/') ? String(key).slice(0, -1) : String(key || '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx + 1) : '';
}

function getStatusMeta(status) {
  if (status === 'revoked') {
    return { label: '已撤销', className: 'is-revoked' };
  }
  if (status === 'expired') {
    return { label: '已过期', className: 'is-expired' };
  }
  if (status === 'exhausted') {
    return { label: '已达上限', className: 'is-expired' };
  }
  return { label: '有效中', className: 'is-active' };
}

export function setShareActiveBadge(count) {
  const normalized = Math.max(0, Number.isFinite(Number(count)) ? Math.floor(Number(count)) : 0);
  activeCount = normalized;
  if (!dom.shareActiveBadge) return;
  if (normalized <= 0) {
    dom.shareActiveBadge.textContent = '0';
    dom.shareActiveBadge.hidden = true;
  } else {
    dom.shareActiveBadge.textContent = normalized > 99 ? '99+' : String(normalized);
    dom.shareActiveBadge.hidden = false;
  }
}

export function adjustShareActiveBadge(delta) {
  setShareActiveBadge(activeCount + (Number(delta) || 0));
}

function syncManagerSummary() {
  if (dom.shareManagerSummary) {
    const staleCount = expiredCount + revokedCount + exhaustedCount;
    dom.shareManagerSummary.innerHTML =
      `<span class="share-stat-pill is-active">有效 <strong>${activeCount}</strong></span>` +
      `<span class="share-stat-pill is-expired">失效/达上限 <strong>${expiredCount + exhaustedCount}</strong></span>` +
      `<span class="share-stat-pill is-revoked">已撤销 <strong>${revokedCount}</strong></span>` +
      (totalCount > shareItems.length
        ? `<span class="share-stat-note">共 ${totalCount} 条（显示最新 ${shareItems.length} 条）</span>`
        : '');
    if (dom.btnShareManagerCleanup) {
      dom.btnShareManagerCleanup.disabled = isCleaningUp || staleCount === 0;
    }
  }
}

export function buildShareManagerRowHtml(item) {
  const isDir = Boolean(item.isDir || String(item.key || '').endsWith('/'));
  const fileName = isDir ? getFileName(String(item.key).slice(0, -1)) : getFileName(item.key);
  const dirPath = getShareDirPath(item.key, isDir);
  const statusMeta = getStatusMeta(item.status);
  const isActive = item.status === 'active';
  const safeUrl = isActive ? validateSameOriginShareUrl(item.shareUrl) : '';
  const dlCount = Number(item.downloadCount ?? 0);
  const maxDl = (item.maxDownloads !== null && item.maxDownloads !== undefined) ? Number(item.maxDownloads) : null;
  const dlLabel = maxDl !== null ? `下载 ${dlCount}/${maxDl} 次` : `下载 ${dlCount} 次`;
  const expiryText = formatShareTimeLocal(item.expiresAt);
  const lastDlText = item.lastDownloadedAt ? formatShareTimeLocal(item.lastDownloadedAt) : '';
  const revokeLabel = item.status === 'revoked'
    ? (REVOKE_REASON_LABELS[item.revokeReason] || '已撤销')
    : (item.status === 'exhausted' ? '已达上限（410）' : '已过期（410）');

  return `
    <article class="share-manager-item ${statusMeta.className}" data-share-id="${escapeHtml(item.id)}">
      <div class="share-manager-item-main">
        <div class="share-manager-file-icon">${renderFileBadge(isDir ? 'folder' : getFileType(item.key), 'sm')}</div>
        <div class="share-manager-item-info">
          <div class="share-manager-item-title-row">
            <span class="share-manager-file-name" title="${escapeHtml(item.key)}">${escapeHtml(fileName)}</span>
            ${isDir ? '<span class="share-dir-pill" title="只读文件夹分享">📁 文件夹</span>' : ''}
            <span class="share-status-badge ${statusMeta.className}">${escapeHtml(statusMeta.label)}</span>
            ${item.hasPasscode ? '<span class="share-lock-pill" title="已设置提取码">🔒 提取码</span>' : ''}
          </div>
          <div class="share-manager-item-sub">
            ${dirPath ? `<span class="share-manager-dir" title="${escapeHtml(dirPath)}">${escapeHtml(dirPath)}</span>` : ''}
            <span>${escapeHtml(formatSize(item.size))}</span>
            <span>·</span>
            <span>${escapeHtml(dlLabel)}</span>
          </div>
          <div class="share-manager-item-times">
            <span>到期 ${escapeHtml(expiryText || '—')}</span>
            ${lastDlText ? `<span>· 最近下载 ${escapeHtml(lastDlText)}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="share-manager-item-actions">
        ${isActive && safeUrl ? `
          <button type="button" class="btn btn-secondary btn-xs" data-share-action="copy" data-share-id="${escapeHtml(item.id)}">复制</button>
          <a class="btn btn-secondary btn-xs share-manager-open-btn" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">打开 ↗</a>
          <button type="button" class="btn btn-danger-ghost btn-xs" data-share-action="revoke" data-share-id="${escapeHtml(item.id)}">撤销</button>
        ` : `
          <span class="share-manager-inactive-tip">${escapeHtml(revokeLabel)}</span>
        `}
      </div>
    </article>`;
}

function renderShareManagerList() {
  syncManagerSummary();
  if (!dom.shareManagerList) return;
  if (shareItems.length === 0) {
    dom.shareManagerList.innerHTML =
      `<div class="share-manager-empty">
        <p class="share-manager-empty-title">暂无分享链接</p>
        <p class="share-manager-empty-sub">在任意文件或文件夹菜单中选择「分享」即可生成</p>
      </div>`;
    return;
  }
  dom.shareManagerList.innerHTML = shareItems.map(buildShareManagerRowHtml).join('');
}

function setManagerLoading(loading) {
  if (dom.shareManagerStatus) {
    dom.shareManagerStatus.hidden = !loading;
    dom.shareManagerStatus.textContent = loading ? '正在加载分享记录...' : '';
  }
  if (dom.btnShareManagerRefresh) {
    dom.btnShareManagerRefresh.disabled = loading;
  }
}

export async function refreshShareBadge() {
  const seq = ++badgeRequestSeq;
  const epoch = state.authEpoch;
  try {
    const res = await apiFetch(API.share);
    if (seq !== badgeRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return null;
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || seq !== badgeRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return null;
    if (typeof data.activeCount === 'number') {
      setShareActiveBadge(data.activeCount);
    }
    return data;
  } catch (_) {
    return null;
  }
}

export async function loadShareManagerList() {
  const seq = ++listRequestSeq;
  const epoch = state.authEpoch;
  if (dom.shareManagerError) {
    dom.shareManagerError.hidden = true;
    dom.shareManagerError.textContent = '';
  }
  setManagerLoading(true);
  try {
    const res = await apiFetch(API.share);
    if (seq !== listRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }
    shareItems = Array.isArray(data.shares) ? data.shares : [];
    activeCount = Number(data.activeCount ?? shareItems.filter(i => i.status === 'active').length);
    expiredCount = Number(data.expiredCount ?? shareItems.filter(i => i.status === 'expired').length);
    revokedCount = Number(data.revokedCount ?? shareItems.filter(i => i.status === 'revoked').length);
    exhaustedCount = Number(data.exhaustedCount ?? shareItems.filter(i => i.status === 'exhausted').length);
    totalCount = Number(data.totalCount ?? shareItems.length);
    setShareActiveBadge(activeCount);
    renderShareManagerList();
  } catch (err) {
    if (seq !== listRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    if (dom.shareManagerError) {
      dom.shareManagerError.textContent = err?.message || '读取分享记录失败，请稍后重试';
      dom.shareManagerError.hidden = false;
    }
    renderShareManagerList();
  } finally {
    if (seq === listRequestSeq) {
      setManagerLoading(false);
    }
  }
}

async function handleRevokeShare(id) {
  if (revokingShareIds.has(id)) return;
  const item = shareItems.find(s => s.id === id);
  if (!item || item.status === 'revoked') return;
  const isDir = Boolean(item.isDir || String(item.key || '').endsWith('/'));
  const fileName = isDir ? getFileName(String(item.key).slice(0, -1)) : getFileName(item.key);
  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm(
    '撤销分享链接？',
    `撤销后「${fileName}」的该分享链接将立即失效（HTTP 410），不会影响云盘中的原${isDir ? '文件夹' : '文件'}。`,
    { okText: '确认撤销', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden || revokingShareIds.has(id)) return;

  revokingShareIds.add(id);
  try {
    const res = await apiFetch(`${API.share}?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }
    const currentItem = shareItems.find(s => s.id === id);
    if (currentItem) {
      const prevStatus = currentItem.status;
      currentItem.status = 'revoked';
      currentItem.revokedAt = data.revokedAt || new Date().toISOString();
      currentItem.revokeReason = data.revokeReason || 'manual';
      if (!data.alreadyRevoked && prevStatus !== 'revoked') {
        if (prevStatus === 'active') activeCount = Math.max(0, activeCount - 1);
        else if (prevStatus === 'expired') expiredCount = Math.max(0, expiredCount - 1);
        else if (prevStatus === 'exhausted') exhaustedCount = Math.max(0, exhaustedCount - 1);
        revokedCount += 1;
      }
      setShareActiveBadge(activeCount);
      renderShareManagerList();
    } else {
      loadShareManagerList();
    }
    showToast('分享链接已撤销', 'success');
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err?.message || '撤销分享链接失败', 'error');
  } finally {
    revokingShareIds.delete(id);
  }
}

async function handleCleanupShares() {
  const staleCount = expiredCount + revokedCount + exhaustedCount;
  if (isCleaningUp || staleCount === 0) return;
  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm(
    '清理失效记录？',
    `将永久清理 ${staleCount} 条已过期、已达上限或已撤销的分享记录，不会影响有效链接与云盘原文件。`,
    { okText: '立即清理', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  isCleaningUp = true;
  syncManagerSummary();
  try {
    const res = await apiFetch(`${API.share}?action=cleanup`, { method: 'DELETE' });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || data.message || `HTTP ${res.status}`);
    }
    showToast(`已清理 ${Number(data.deletedCount ?? 0)} 条失效记录`, 'success');
    await loadShareManagerList();
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err?.message || '清理失效记录失败', 'error');
  } finally {
    isCleaningUp = false;
    syncManagerSummary();
  }
}

export function openShareManagerModal() {
  shareManagerHandlers.onBeforeOpen?.();
  openOverlayModal(dom.shareManagerModal);
  loadShareManagerList();
}

export function closeShareManagerModal() {
  listRequestSeq++;
  setManagerLoading(false);
  closeOverlayModal(dom.shareManagerModal);
}

dom.btnOpenShareManager?.addEventListener('click', openShareManagerModal);
dom.btnShareManagerClose?.addEventListener('click', closeShareManagerModal);
dom.btnShareManagerDone?.addEventListener('click', closeShareManagerModal);
dom.btnShareManagerRefresh?.addEventListener('click', loadShareManagerList);
dom.btnShareManagerCleanup?.addEventListener('click', handleCleanupShares);
dom.shareManagerModal?.addEventListener('click', e => {
  if (e.target === dom.shareManagerModal) closeShareManagerModal();
});
dom.shareManagerList?.addEventListener('click', e => {
  const btn = e.target.closest('[data-share-action]');
  if (!btn) return;
  const action = btn.dataset.shareAction;
  const id = btn.dataset.shareId;
  if (!id) return;
  if (action === 'copy') {
    const item = shareItems.find(s => s.id === id);
    const safeUrl = item && item.status === 'active' ? validateSameOriginShareUrl(item.shareUrl) : '';
    if (safeUrl) copyShareText(safeUrl, '已复制下载链接');
    return;
  }
  if (action === 'revoke') {
    handleRevokeShare(id);
  }
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('auth:logout', () => {
    listRequestSeq++;
    badgeRequestSeq++;
    revokingShareIds.clear();
    isCleaningUp = false;
    shareItems = [];
    activeCount = 0;
    expiredCount = 0;
    revokedCount = 0;
    exhaustedCount = 0;
    totalCount = 0;
    setShareActiveBadge(0);
    if (dom.shareManagerList) dom.shareManagerList.innerHTML = '';
  });
}
