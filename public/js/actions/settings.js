/**
 * public/js/actions/settings.js
 * 统一设置弹窗（#settings-modal）：登录设备管理、操作日志、存储与索引、安全与默认分享配置
 */

import {
  API,
  formatSize,
  escapeHtml,
} from '../config.js?v=20270102_01';
import {
  state,
  dom,
  openOverlayModal,
  closeOverlayModal,
  isModalVisible,
} from '../state.js?v=20270102_01';
import { apiFetch, showToast, showConfirm } from '../api.js?v=20270102_01';
import {
  loadAuditLogs,
  cancelAuditRequests,
  handleClearAuditLogs,
  triggerSyncR2Index,
  triggerRevokeAllSessions,
  runVfsHealthScan,
  runVfsCleanupOrphans,
  runVfsAdoptLegacy,
} from './workspace.js?v=20270102_01';

export const SHARE_DEFAULTS_STORAGE_KEY = 'enwaycloud_share_defaults_v1';
const ALLOWED_SHARE_TTLS = new Set([3600, 86400, 604800, 2592000]);
const ALLOWED_SHARE_LIMITS = new Set([null, 1, 5, 10]);

let settingsHandlers = {
  onBeforeOpen: () => {},
  onCurrentSessionRevoked: () => {},
};

export function registerSettingsHandlers(handlers) {
  settingsHandlers = { ...settingsHandlers, ...handlers };
}

let activeTab = 'devices';
let sessionsRequestSeq = 0;
let indexStatusRequestSeq = 0;
let sessionItems = [];
let isRevokingOthers = false;
let auditLoadedOnce = false;
const kickingJtis = new Set();

export function getShareDefaults() {
  const fallback = { ttlSeconds: 86400, maxDownloads: null };
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(SHARE_DEFAULTS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const ttlSeconds = Number(parsed?.ttlSeconds);
    const maxRaw = parsed?.maxDownloads;
    const maxDownloads = (maxRaw === null || maxRaw === undefined || maxRaw === '') ? null : Number(maxRaw);
    return {
      ttlSeconds: ALLOWED_SHARE_TTLS.has(ttlSeconds) ? ttlSeconds : 86400,
      maxDownloads: ALLOWED_SHARE_LIMITS.has(maxDownloads) ? maxDownloads : null,
    };
  } catch (_) {
    return fallback;
  }
}

export function saveShareDefaults({ ttlSeconds, maxDownloads }) {
  const safeTtl = ALLOWED_SHARE_TTLS.has(Number(ttlSeconds)) ? Number(ttlSeconds) : 86400;
  const normLimit = (maxDownloads === null || maxDownloads === undefined || maxDownloads === '') ? null : Number(maxDownloads);
  const safeLimit = ALLOWED_SHARE_LIMITS.has(normLimit) ? normLimit : null;
  const value = { ttlSeconds: safeTtl, maxDownloads: safeLimit };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SHARE_DEFAULTS_STORAGE_KEY, JSON.stringify(value));
    }
  } catch (_) {}
  return value;
}

function formatSettingsTime(isoStr) {
  if (!isoStr) return '—';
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

function getDeviceIconSvg(deviceLabel) {
  const isMobile = /iPhone|Android 手机/i.test(deviceLabel || '');
  const isTablet = /iPad|Android 平板/i.test(deviceLabel || '');
  if (isMobile) {
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="20" x="5" y="2" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
  }
  if (isTablet) {
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="20" x="4" y="2" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
  }
  return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
}

export function buildSessionRowHtml(session) {
  const isCurrent = Boolean(session.isCurrent);
  const title = `${session.deviceLabel || '未知设备'} · ${session.browser || '未知浏览器'}`;
  const metaParts = [];
  if (session.location) metaParts.push(session.location);
  if (session.ipMasked) metaParts.push(session.ipMasked);
  const loginTime = formatSettingsTime(session.createdAt);
  const seenTime = formatSettingsTime(session.lastSeenAt);

  return `
    <article class="settings-session-item ${isCurrent ? 'is-current' : ''}" data-session-jti="${escapeHtml(session.jti)}">
      <div class="settings-session-main">
        <div class="settings-session-icon" aria-hidden="true">${getDeviceIconSvg(session.deviceLabel)}</div>
        <div class="settings-session-info">
          <div class="settings-session-title-row">
            <span class="settings-session-title">${escapeHtml(title)}</span>
            ${isCurrent ? '<span class="settings-current-badge">当前设备</span>' : ''}
          </div>
          <div class="settings-session-meta">
            ${metaParts.length > 0 ? `<span>${escapeHtml(metaParts.join(' · '))}</span>` : '<span>地区与 IP 未知</span>'}
          </div>
          <div class="settings-session-times">
            <span>最近活跃 ${escapeHtml(seenTime)}</span>
            <span>· 登录于 ${escapeHtml(loginTime)}</span>
          </div>
        </div>
      </div>
      <div class="settings-session-actions">
        <button type="button" class="btn btn-danger-ghost btn-xs" data-session-action="kick" data-session-jti="${escapeHtml(session.jti)}" data-session-current="${isCurrent ? '1' : '0'}">${isCurrent ? '退出本机' : '下线'}</button>
      </div>
    </article>`;
}

function syncRevokeOthersButtons() {
  const otherCount = sessionItems.filter(s => !s.isCurrent).length;
  if (dom.btnSessionsRevokeOthers) {
    dom.btnSessionsRevokeOthers.disabled = isRevokingOthers || otherCount === 0;
  }
  if (dom.btnSecurityRevokeOthers) {
    dom.btnSecurityRevokeOthers.disabled = isRevokingOthers;
  }
}

export async function loadActiveSessions() {
  const seq = ++sessionsRequestSeq;
  const epoch = state.authEpoch;
  if (dom.sessionsStatus) {
    dom.sessionsStatus.hidden = false;
    dom.sessionsStatus.textContent = '正在加载已登录设备...';
  }
  if (dom.sessionsError) dom.sessionsError.hidden = true;
  try {
    const res = await apiFetch(`${API.meta}?action=sessions`);
    if (seq !== sessionsRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    sessionItems = Array.isArray(data.sessions) ? data.sessions : [];
    if (dom.settingsSessionVersion && data.sessionVersion) {
      dom.settingsSessionVersion.textContent = `v${data.sessionVersion}`;
    }
    if (dom.sessionsList) {
      dom.sessionsList.innerHTML = sessionItems.length === 0
        ? '<div class="share-manager-empty"><p class="share-manager-empty-title">暂无活跃设备记录</p><p class="share-manager-empty-sub">当前会话会在下次请求后自动出现在列表中</p></div>'
        : sessionItems.map(buildSessionRowHtml).join('');
    }
    if (dom.sessionsSummary) {
      dom.sessionsSummary.textContent = `共 ${sessionItems.length} 台活跃设备（最多显示最新 50 台）`;
    }
    syncRevokeOthersButtons();
  } catch (err) {
    if (seq !== sessionsRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    if (dom.sessionsError) {
      dom.sessionsError.textContent = err?.message || '读取已登录设备失败';
      dom.sessionsError.hidden = false;
    }
  } finally {
    if (seq === sessionsRequestSeq && dom.sessionsStatus) {
      dom.sessionsStatus.hidden = true;
    }
  }
}

async function handleKickSession(jti, isCurrent) {
  if (!jti || kickingJtis.has(jti)) return;
  const reqEpoch = state.authEpoch;
  const target = sessionItems.find(s => s.jti === jti);
  const label = target ? `${target.deviceLabel} · ${target.browser}` : '该设备';
  const confirmed = await showConfirm(
    isCurrent ? '退出当前设备？' : `下线「${label}」？`,
    isCurrent
      ? '将立即撤销当前浏览器的登录状态并跳转回登录页。'
      : '该设备下次访问任意接口时将立即失效并退回登录页。',
    { okText: isCurrent ? '确认退出' : '确认下线', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden || kickingJtis.has(jti)) return;

  kickingJtis.add(jti);
  try {
    const res = await apiFetch(`${API.meta}?action=session&jti=${encodeURIComponent(jti)}`, {
      method: 'DELETE',
    });
    if (reqEpoch !== state.authEpoch) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.isCurrent || isCurrent) {
      showToast('已退出当前设备', 'success');
      settingsHandlers.onCurrentSessionRevoked?.();
      return;
    }
    auditLoadedOnce = false;
    showToast(`已下线「${label}」`, 'success');
    if (isModalVisible(dom.settingsModal)) {
      loadActiveSessions();
    }
  } catch (err) {
    if (reqEpoch !== state.authEpoch) return;
    showToast(err?.message || '下线失败，请稍后重试', 'error');
  } finally {
    kickingJtis.delete(jti);
  }
}

export async function handleRevokeOtherSessions() {
  if (isRevokingOthers) return;
  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm(
    '下线其他全部设备？',
    '将立即踢下线除当前浏览器之外的所有已登录设备，当前设备保持登录状态。',
    { okText: '下线其他设备', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  isRevokingOthers = true;
  syncRevokeOthersButtons();
  state.sessionRotatingUntil = Date.now() + 4000;
  try {
    const res = await apiFetch(`${API.meta}?action=revokeOthers`, { method: 'POST' });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.sessionVersion && dom.settingsSessionVersion) {
      dom.settingsSessionVersion.textContent = `v${data.sessionVersion}`;
    }
    auditLoadedOnce = false;
    const count = Number(data.revokedCount ?? 0);
    showToast(count > 0 ? `已下线其他 ${count} 台设备` : '已刷新会话版本并作废其他旧会话', 'success');
    if (isModalVisible(dom.settingsModal)) {
      loadActiveSessions();
    }
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err?.message || '操作失败，请稍后重试', 'error');
  } finally {
    isRevokingOthers = false;
    syncRevokeOthersButtons();
  }
}

let lastVfsHealthScan = null;
let isVfsActionBusy = false;

function renderIndexStatusData(data) {
  const vfsEnabled = Boolean(data.vfsEnabled);
  state.vfsEnabled = vfsEnabled;
  if (dom.indexStatusComplete) {
    dom.indexStatusComplete.textContent = vfsEnabled
      ? (data.complete ? 'D1 VFS 已启用（秒传 + 瞬移）' : 'D1 VFS 初始化中')
      : (data.complete ? '经典索引（已启用 0 Class A）' : '未完成（首次扫描自动回填）');
    dom.indexStatusComplete.classList.toggle('is-ok', Boolean(data.complete || vfsEnabled));
  }
  if (dom.indexStatusCount) {
    dom.indexStatusCount.textContent = vfsEnabled
      ? `${Number(data.fileCount || 0)} 文件 · ${Number(data.folderCount || 0)} 目录`
      : `${Number(data.objectCount || 0)} 项`;
  }
  const logicalSize = Number(data.totalSize || 0);
  const physicalSize = Number(data.physicalSize ?? logicalSize);
  const savedBytes = Number(data.savedBytes ?? Math.max(0, logicalSize - physicalSize));
  if (dom.indexStatusSize) dom.indexStatusSize.textContent = formatSize(logicalSize);
  if (dom.indexStatusPhysicalSize) {
    dom.indexStatusPhysicalSize.textContent = vfsEnabled
      ? `${formatSize(physicalSize)}（${Number(data.blobCount || 0)} 块）`
      : formatSize(logicalSize);
  }
  if (dom.indexStatusSaved) {
    if (vfsEnabled && savedBytes > 0 && logicalSize > 0) {
      const pct = ((savedBytes / logicalSize) * 100).toFixed(1);
      dom.indexStatusSaved.textContent = `${formatSize(savedBytes)}（省 ${pct}%）`;
      dom.indexStatusSaved.classList.add('is-ok');
    } else {
      dom.indexStatusSaved.textContent = vfsEnabled ? '0 B（暂无重复块）' : '—';
      dom.indexStatusSaved.classList.remove('is-ok');
    }
  }
  const lastTs = Math.max(Number(data.lastAuditAt || 0), Number(data.syncedAt || 0));
  if (dom.indexStatusSyncedAt) {
    dom.indexStatusSyncedAt.textContent = lastTs > 0
      ? formatSettingsTime(new Date(lastTs * 1000).toISOString())
      : '尚未巡检';
  }
  if (dom.btnVfsHealthScan) dom.btnVfsHealthScan.hidden = !vfsEnabled;
  if (dom.btnSyncR2Index) dom.btnSyncR2Index.hidden = vfsEnabled;
}

function renderVfsHealthResult(scan) {
  lastVfsHealthScan = scan;
  if (!dom.vfsHealthResult || !dom.vfsHealthSummary) return;
  if (!scan) {
    dom.vfsHealthResult.hidden = true;
    return;
  }
  const orphanCount = scan.orphanBlobs.length;
  const legacyCount = scan.unmanagedLegacy.length;
  const parts = [
    `已扫描 R2 共 ${scan.totalScanned} 个对象`,
    `正常引用 ${scan.totalTracked} 项`,
    `孤儿 Blob ${orphanCount} 个${orphanCount > 0 ? `（可回收 ${formatSize(scan.orphanTotalBytes)}）` : ''}`,
    `控制台未纳管 ${legacyCount} 项`,
  ];
  if (scan.repairedRefCount > 0) {
    parts.push(`已自动校准 ${scan.repairedRefCount} 条引用计数`);
  }
  if (scan.expiredMultipartsCleared > 0) {
    parts.push(`已清理 ${scan.expiredMultipartsCleared} 条过期分块记录`);
  }
  if (scan.totalInFlight > 0) {
    parts.push(`${scan.totalInFlight} 项处于 10 分钟上传保护期`);
  }
  dom.vfsHealthSummary.textContent = parts.join(' · ');
  dom.vfsHealthResult.hidden = false;

  const hasOrphans = orphanCount > 0 || scan.zeroRefDbBlobs > 0;
  const hasLegacy = legacyCount > 0;
  if (dom.btnVfsCleanupOrphans) {
    dom.btnVfsCleanupOrphans.hidden = !hasOrphans;
    dom.btnVfsCleanupOrphans.disabled = isVfsActionBusy;
    dom.btnVfsCleanupOrphans.textContent = orphanCount > 0
      ? `清理孤儿 Blob (${orphanCount})`
      : '清理归零记录';
  }
  if (dom.btnVfsAdoptLegacy) {
    dom.btnVfsAdoptLegacy.hidden = !hasLegacy;
    dom.btnVfsAdoptLegacy.disabled = isVfsActionBusy;
    dom.btnVfsAdoptLegacy.textContent = `一键纳管控制台文件 (${legacyCount})`;
  }
  if (dom.vfsHealthActions) {
    dom.vfsHealthActions.hidden = !hasOrphans && !hasLegacy;
  }
}

export async function loadIndexStatus() {
  const seq = ++indexStatusRequestSeq;
  const epoch = state.authEpoch;
  if (dom.indexStatusError) dom.indexStatusError.hidden = true;
  try {
    const res = await apiFetch(`${API.meta}?action=indexStatus`);
    if (seq !== indexStatusRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    renderIndexStatusData(data);
  } catch (err) {
    if (seq !== indexStatusRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    if (dom.indexStatusError) {
      dom.indexStatusError.textContent = err?.message || '读取存储状态失败';
      dom.indexStatusError.hidden = false;
    }
  }
}

async function handleVfsHealthScan() {
  if (isVfsActionBusy) return;
  const reqEpoch = state.authEpoch;
  isVfsActionBusy = true;
  if (dom.btnVfsHealthScan) {
    dom.btnVfsHealthScan.disabled = true;
    dom.btnVfsHealthScan.textContent = '巡检中...';
  }
  if (dom.indexStatusError) dom.indexStatusError.hidden = true;
  try {
    const scan = await runVfsHealthScan();
    if (!scan || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (scan.stats) renderIndexStatusData(scan.stats);
    renderVfsHealthResult(scan);
    auditLoadedOnce = false;
    const issues = scan.orphanBlobs.length + scan.unmanagedLegacy.length;
    showToast(
      issues === 0 ? 'VFS 健康巡检完成：状态完全健康' : `巡检完成：发现 ${scan.orphanBlobs.length} 个孤儿块，${scan.unmanagedLegacy.length} 个未纳管文件`,
      issues === 0 ? 'success' : 'info',
      3200
    );
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (dom.indexStatusError) {
      dom.indexStatusError.textContent = err?.message || 'VFS 健康巡检失败';
      dom.indexStatusError.hidden = false;
    }
    showToast(err?.message || 'VFS 健康巡检失败', 'error');
  } finally {
    isVfsActionBusy = false;
    if (dom.btnVfsHealthScan) {
      dom.btnVfsHealthScan.disabled = false;
      dom.btnVfsHealthScan.textContent = '开始健康巡检';
    }
    if (lastVfsHealthScan) renderVfsHealthResult(lastVfsHealthScan);
  }
}

async function handleVfsCleanupOrphans() {
  if (isVfsActionBusy || !lastVfsHealthScan) return;
  const reqEpoch = state.authEpoch;
  const keys = lastVfsHealthScan.orphanBlobs.map(b => b.key);
  const confirmed = await showConfirm(
    '清理无引用孤儿 Blob？',
    `将从 R2 物理删除 ${keys.length} 个无引用的孤儿 Blob（约 ${formatSize(lastVfsHealthScan.orphanTotalBytes)}），不会影响云盘内任何正常文件。`,
    { okText: '确认清理', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  isVfsActionBusy = true;
  if (dom.btnVfsCleanupOrphans) dom.btnVfsCleanupOrphans.disabled = true;
  try {
    const res = await runVfsCleanupOrphans(keys);
    if (!res || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    auditLoadedOnce = false;
    showToast(`已回收 ${res.deletedCount} 个孤儿 Blob`, 'success');
    renderVfsHealthResult({
      ...lastVfsHealthScan,
      orphanBlobs: [],
      orphanTotalBytes: 0,
      zeroRefDbBlobs: 0,
    });
    loadIndexStatus();
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err?.message || '清理孤儿 Blob 失败', 'error');
  } finally {
    isVfsActionBusy = false;
    if (lastVfsHealthScan) renderVfsHealthResult(lastVfsHealthScan);
  }
}

async function handleVfsAdoptLegacy() {
  if (isVfsActionBusy || !lastVfsHealthScan) return;
  const reqEpoch = state.authEpoch;
  const keys = lastVfsHealthScan.unmanagedLegacy.map(f => f.key);
  if (keys.length === 0) return;

  isVfsActionBusy = true;
  if (dom.btnVfsAdoptLegacy) dom.btnVfsAdoptLegacy.disabled = true;
  try {
    const res = await runVfsAdoptLegacy(keys);
    if (!res || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    auditLoadedOnce = false;
    showToast(`已零拷贝纳管 ${res.adoptedCount} 个文件${res.skippedCount > 0 ? `（跳过同名冲突 ${res.skippedCount} 个）` : ''}`, 'success', 3200);
    renderVfsHealthResult({
      ...lastVfsHealthScan,
      unmanagedLegacy: [],
    });
    loadIndexStatus();
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err?.message || '纳管控制台文件失败', 'error');
  } finally {
    isVfsActionBusy = false;
    if (lastVfsHealthScan) renderVfsHealthResult(lastVfsHealthScan);
  }
}

function syncShareDefaultButtons() {
  const defaults = getShareDefaults();
  dom.defaultShareTtlGroup?.querySelectorAll('[data-default-share-ttl]').forEach(btn => {
    const active = Number(btn.dataset.defaultShareTtl) === defaults.ttlSeconds;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  dom.defaultShareLimitGroup?.querySelectorAll('[data-default-share-limit]').forEach(btn => {
    const raw = btn.dataset.defaultShareLimit;
    const val = raw === '' ? null : Number(raw);
    const active = val === defaults.maxDownloads;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

const SETTINGS_TAB_ORDER = ['devices', 'audit', 'storage', 'security'];

export function switchSettingsTab(tabName, { focusTab = false } = {}) {
  const target = SETTINGS_TAB_ORDER.includes(tabName) ? tabName : 'devices';
  activeTab = target;

  let activeBtn = null;
  dom.settingsTabs?.querySelectorAll('[data-settings-tab]').forEach(btn => {
    const isActive = btn.dataset.settingsTab === target;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
    btn.setAttribute('tabindex', isActive ? '0' : '-1');
    if (isActive) activeBtn = btn;
  });
  if (focusTab && activeBtn && typeof activeBtn.focus === 'function') {
    activeBtn.focus();
  }

  const panelMap = {
    devices: dom.settingsPanelDevices,
    audit: dom.settingsPanelAudit,
    storage: dom.settingsPanelStorage,
    security: dom.settingsPanelSecurity,
  };
  for (const [k, el] of Object.entries(panelMap)) {
    if (el) el.hidden = k !== target;
  }

  if (target === 'devices') {
    loadActiveSessions();
  } else if (target === 'audit') {
    if (!auditLoadedOnce) {
      loadAuditLogs().then(ok => {
        if (ok) auditLoadedOnce = true;
      });
    }
  } else if (target === 'storage') {
    loadIndexStatus();
  } else if (target === 'security') {
    syncShareDefaultButtons();
  }
}

export function openSettingsModal(initialTab = 'devices') {
  settingsHandlers.onBeforeOpen?.();
  auditLoadedOnce = false;
  syncShareDefaultButtons();
  openOverlayModal(dom.settingsModal);
  switchSettingsTab(initialTab);
}

export function closeSettingsModal() {
  sessionsRequestSeq++;
  indexStatusRequestSeq++;
  cancelAuditRequests();
  closeOverlayModal(dom.settingsModal);
}

dom.btnOpenSettingsModal?.addEventListener('click', () => openSettingsModal('devices'));
dom.btnSettingsClose?.addEventListener('click', closeSettingsModal);
dom.btnSettingsDone?.addEventListener('click', closeSettingsModal);
dom.settingsModal?.addEventListener('click', e => {
  if (e.target === dom.settingsModal) closeSettingsModal();
});

dom.settingsTabs?.addEventListener('click', e => {
  const btn = e.target.closest('[data-settings-tab]');
  if (btn?.dataset.settingsTab) switchSettingsTab(btn.dataset.settingsTab);
});

dom.settingsTabs?.addEventListener('keydown', e => {
  const btn = e.target.closest('[data-settings-tab]');
  if (!btn) return;
  const idx = SETTINGS_TAB_ORDER.indexOf(btn.dataset.settingsTab);
  if (idx < 0) return;
  let nextIdx = -1;
  if (e.key === 'ArrowRight') nextIdx = (idx + 1) % SETTINGS_TAB_ORDER.length;
  else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + SETTINGS_TAB_ORDER.length) % SETTINGS_TAB_ORDER.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = SETTINGS_TAB_ORDER.length - 1;
  if (nextIdx >= 0) {
    e.preventDefault();
    switchSettingsTab(SETTINGS_TAB_ORDER[nextIdx], { focusTab: true });
  }
});

dom.btnSessionsRefresh?.addEventListener('click', loadActiveSessions);
dom.btnSessionsRevokeOthers?.addEventListener('click', handleRevokeOtherSessions);
dom.btnSecurityRevokeOthers?.addEventListener('click', handleRevokeOtherSessions);

dom.sessionsList?.addEventListener('click', e => {
  const btn = e.target.closest('[data-session-action="kick"]');
  if (!btn) return;
  handleKickSession(btn.dataset.sessionJti, btn.dataset.sessionCurrent === '1');
});

dom.btnAuditRefresh?.addEventListener('click', () => {
  loadAuditLogs().then(ok => {
    if (ok) auditLoadedOnce = true;
  });
});
dom.btnAuditClear?.addEventListener('click', handleClearAuditLogs);

dom.btnSyncR2Index?.addEventListener('click', async () => {
  await triggerSyncR2Index();
  auditLoadedOnce = false;
  if (activeTab === 'storage' && isModalVisible(dom.settingsModal)) {
    loadIndexStatus();
  }
});
dom.btnVfsHealthScan?.addEventListener('click', handleVfsHealthScan);
dom.btnVfsCleanupOrphans?.addEventListener('click', handleVfsCleanupOrphans);
dom.btnVfsAdoptLegacy?.addEventListener('click', handleVfsAdoptLegacy);
dom.btnIndexStatusRefresh?.addEventListener('click', loadIndexStatus);

dom.btnRevokeAllSessions?.addEventListener('click', triggerRevokeAllSessions);

dom.defaultShareTtlGroup?.addEventListener('click', e => {
  const btn = e.target.closest('[data-default-share-ttl]');
  if (!btn) return;
  const ttlSeconds = Number(btn.dataset.defaultShareTtl);
  const current = getShareDefaults();
  saveShareDefaults({ ttlSeconds, maxDownloads: current.maxDownloads });
  syncShareDefaultButtons();
  showToast('已更新默认分享有效期', 'success', 1600);
});

dom.defaultShareLimitGroup?.addEventListener('click', e => {
  const btn = e.target.closest('[data-default-share-limit]');
  if (!btn) return;
  const raw = btn.dataset.defaultShareLimit;
  const maxDownloads = raw === '' ? null : Number(raw);
  const current = getShareDefaults();
  saveShareDefaults({ ttlSeconds: current.ttlSeconds, maxDownloads });
  syncShareDefaultButtons();
  showToast('已更新默认下载次数限制', 'success', 1600);
});

dom.btnResetShareDefaults?.addEventListener('click', () => {
  saveShareDefaults({ ttlSeconds: 86400, maxDownloads: null });
  syncShareDefaultButtons();
  showToast('已恢复默认分享配置', 'success', 1600);
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('auth:logout', () => {
    sessionsRequestSeq++;
    indexStatusRequestSeq++;
    cancelAuditRequests();
    sessionItems = [];
    auditLoadedOnce = false;
    isRevokingOthers = false;
    isVfsActionBusy = false;
    lastVfsHealthScan = null;
    state.vfsEnabled = false;
    kickingJtis.clear();
    if (dom.sessionsList) dom.sessionsList.innerHTML = '';
    if (dom.settingsSessionVersion) dom.settingsSessionVersion.textContent = '—';
    if (dom.vfsHealthResult) dom.vfsHealthResult.hidden = true;
  });
}
