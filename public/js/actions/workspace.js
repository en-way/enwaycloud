/**
 * public/js/actions/workspace.js
 * D1 空间管理扩展：文件星标/备注、操作审计日志弹窗、分页同步 R2 索引与一键下线全部设备
 */

import {
  API,
  getFileName,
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

let workspaceHandlers = {
  onBeforeOpen: () => {},
  onMetaChanged: () => {},
  onIndexSynced: () => {},
  onRevokedAll: () => {},
  onToggleStarredFilter: () => {},
};

export function registerWorkspaceHandlers(handlers) {
  workspaceHandlers = { ...workspaceHandlers, ...handlers };
}

const AUDIT_ACTION_LABELS = {
  'auth.login_ok':       '登录成功',
  'auth.login_fail':     '登录失败',
  'auth.bearer_fail':    'Bearer 失败',
  'auth.logout':         '退出登录',
  'auth.session_kicked': '下线设备',
  'auth.revoke_others':  '下线他端',
  'auth.revoke_all':     '下线全端',
  'file.upload':         '上传文件',
  'file.instant_upload': '秒传去重',
  'folder.mkdir':        '新建目录',
  'file.delete':         '删除项目',
  'file.batch_delete':   '批量删除',
  'file.move':           '移动/改名',
  'share.created':       '创建分享',
  'share.revoked':       '撤销分享',
  'share.cleanup':       '清理分享',
  'index.synced':        '同步索引',
  'vfs.health_check':    'VFS 巡检',
  'vfs.orphan_cleanup':  '孤儿清理',
  'vfs.legacy_adopted':  '纳管文件',
  'audit.cleared':       '清空日志',
};

let metaRequestSeq = 0;
let auditRequestSeq = 0;
let noteRequestSeq = 0;
let activeNoteKey = null;
let isSyncingIndex = false;
let isRevokingAll = false;
let pendingSyncState = null;
const starRequestSeqMap = new Map();

function formatLocalTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function getFileMeta(key) {
  if (!key || !state.fileMeta) return null;
  return state.fileMeta.get(key) || null;
}

export function isFileStarred(key) {
  return Boolean(getFileMeta(key)?.starred);
}

export function getFileNote(key) {
  return getFileMeta(key)?.note || '';
}

export function syncStarredBadge() {
  if (!dom.starredBadge) return;
  let count = 0;
  if (state.fileMeta instanceof Map) {
    for (const meta of state.fileMeta.values()) {
      if (meta?.starred) count++;
    }
  }
  if (count <= 0) {
    dom.starredBadge.textContent = '0';
    dom.starredBadge.hidden = true;
  } else {
    dom.starredBadge.textContent = count > 99 ? '99+' : String(count);
    dom.starredBadge.hidden = false;
  }
}

export async function loadFileMetaMap() {
  const seq = ++metaRequestSeq;
  const epoch = state.authEpoch;
  try {
    const res = await apiFetch(`${API.meta}?action=stars`);
    if (seq !== metaRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return;
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.items) || seq !== metaRequestSeq || epoch !== state.authEpoch) return;
    const map = new Map();
    for (const item of data.items) {
      if (item?.key && (item.starred || item.note)) {
        map.set(item.key, {
          starred: Boolean(item.starred),
          note: String(item.note || ''),
          updatedAt: item.updatedAt || null,
        });
      }
    }
    state.fileMeta = map;
    syncStarredBadge();
    workspaceHandlers.onMetaChanged?.();
  } catch (_) {}
}

export async function toggleFileStar(key) {
  if (!key || key.endsWith('/')) return;
  const prev = getFileMeta(key);
  const nextStarred = !Boolean(prev?.starred);
  const reqEpoch = state.authEpoch;
  const starSeq = (starRequestSeqMap.get(key) || 0) + 1;
  starRequestSeqMap.set(key, starSeq);

  // 乐观更新
  if (!state.fileMeta) state.fileMeta = new Map();
  if (nextStarred || prev?.note) {
    state.fileMeta.set(key, { starred: nextStarred, note: prev?.note || '', updatedAt: new Date().toISOString() });
  } else {
    state.fileMeta.delete(key);
  }
  syncStarredBadge();
  workspaceHandlers.onMetaChanged?.();

  try {
    const res = await apiFetch(`${API.meta}?action=star`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, starred: nextStarred }),
    });
    if (starRequestSeqMap.get(key) !== starSeq || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.starred || data.note) {
      state.fileMeta.set(key, { starred: Boolean(data.starred), note: data.note || '', updatedAt: new Date().toISOString() });
    } else {
      state.fileMeta.delete(key);
    }
    syncStarredBadge();
    workspaceHandlers.onMetaChanged?.();
    showToast(nextStarred ? '已加入收藏' : '已取消收藏', 'success', 1800);
  } catch (err) {
    if (starRequestSeqMap.get(key) !== starSeq || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (prev) state.fileMeta.set(key, prev);
    else state.fileMeta.delete(key);
    syncStarredBadge();
    workspaceHandlers.onMetaChanged?.();
    showToast(err?.message || '更新收藏状态失败', 'error');
  }
}

export function moveFileMetaEntries(mappings) {
  if (!state.fileMeta || !Array.isArray(mappings)) return;
  for (const { from, to, exactOnly } of mappings) {
    if (!from || !to || from === to) continue;
    if (from.endsWith('/') && !exactOnly) {
      for (const [k, v] of Array.from(state.fileMeta.entries())) {
        if (k.startsWith(from)) {
          state.fileMeta.delete(k);
          state.fileMeta.set(to + k.slice(from.length), v);
        }
      }
    } else if (state.fileMeta.has(from)) {
      const val = state.fileMeta.get(from);
      state.fileMeta.delete(from);
      state.fileMeta.set(to, val);
    }
  }
  syncStarredBadge();
}

export function removeFileMetaEntries(keys) {
  if (!state.fileMeta || !Array.isArray(keys)) return;
  for (const k of keys) {
    if (k.endsWith('/')) {
      for (const mk of Array.from(state.fileMeta.keys())) {
        if (mk.startsWith(k)) state.fileMeta.delete(mk);
      }
    } else {
      state.fileMeta.delete(k);
    }
  }
  syncStarredBadge();
}

// ─── 文件备注 Modal ────────────────────────────────────────────────────────────
export function openNoteModal(key) {
  if (!key || key.endsWith('/')) return;
  noteRequestSeq++;
  activeNoteKey = key;
  if (dom.btnNoteSubmit) dom.btnNoteSubmit.disabled = false;
  if (dom.noteFileName) {
    dom.noteFileName.textContent = getFileName(key);
    dom.noteFileName.title = key;
  }
  if (dom.noteInput) {
    dom.noteInput.value = getFileNote(key);
  }
  if (dom.noteError) {
    dom.noteError.hidden = true;
    dom.noteError.textContent = '';
  }
  openOverlayModal(dom.noteModal);
  setTimeout(() => dom.noteInput?.focus(), 60);
}

export function closeNoteModal() {
  noteRequestSeq++;
  activeNoteKey = null;
  if (dom.btnNoteSubmit) dom.btnNoteSubmit.disabled = false;
  closeOverlayModal(dom.noteModal);
}

async function submitNoteForm(e) {
  e?.preventDefault();
  if (!activeNoteKey) return;
  const key = activeNoteKey;
  const note = String(dom.noteInput?.value || '').trim();
  if (note.length > 500) {
    if (dom.noteError) {
      dom.noteError.textContent = '备注不能超过 500 个字符';
      dom.noteError.hidden = false;
    }
    return;
  }
  const seq = ++noteRequestSeq;
  const reqEpoch = state.authEpoch;
  if (dom.btnNoteSubmit) dom.btnNoteSubmit.disabled = true;
  try {
    const res = await apiFetch(`${API.meta}?action=note`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, note }),
    });
    if (seq !== noteRequestSeq || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (!state.fileMeta) state.fileMeta = new Map();
    if (data.starred || data.note) {
      state.fileMeta.set(key, {
        starred: Boolean(data.starred),
        note: data.note || '',
        updatedAt: new Date().toISOString(),
      });
    } else {
      state.fileMeta.delete(key);
    }
    syncStarredBadge();
    workspaceHandlers.onMetaChanged?.();
    closeNoteModal();
    showToast(note ? '备注已保存' : '备注已清除', 'success', 1800);
  } catch (err) {
    if (seq !== noteRequestSeq || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (dom.noteError) {
      dom.noteError.textContent = err?.message || '保存备注失败';
      dom.noteError.hidden = false;
    }
  } finally {
    if (seq === noteRequestSeq && dom.btnNoteSubmit) {
      dom.btnNoteSubmit.disabled = false;
    }
  }
}

// ─── 操作审计日志（内嵌于设置中心） ─────────────────────────────────────────────
export function buildAuditRowHtml(log) {
  const label = AUDIT_ACTION_LABELS[log.action] || log.action || '操作';
  const isDanger = log.action === 'auth.login_fail'
    || log.action === 'auth.bearer_fail'
    || log.action === 'file.delete'
    || log.action === 'file.batch_delete'
    || log.action === 'auth.revoke_all';
  return `
    <div class="audit-row ${isDanger ? 'is-danger' : ''}">
      <span class="audit-action-pill">${escapeHtml(label)}</span>
      <div class="audit-row-body">
        <div class="audit-row-main">
          ${log.targetKey ? `<span class="audit-target" title="${escapeHtml(log.targetKey)}">${escapeHtml(log.targetKey)}</span>` : ''}
          ${log.detail ? `<span class="audit-detail">${escapeHtml(log.detail)}</span>` : ''}
        </div>
        <div class="audit-row-meta">
          <span>${escapeHtml(formatLocalTime(log.createdAt))}</span>
          ${log.ipHash ? `<span>· IP #${escapeHtml(log.ipHash)}</span>` : ''}
        </div>
      </div>
    </div>`;
}

export function cancelAuditRequests() {
  auditRequestSeq++;
  if (dom.auditStatus) dom.auditStatus.hidden = true;
}

export async function loadAuditLogs() {
  const seq = ++auditRequestSeq;
  const epoch = state.authEpoch;
  if (dom.auditStatus) {
    dom.auditStatus.hidden = false;
    dom.auditStatus.textContent = '正在加载操作日志...';
  }
  if (dom.auditError) dom.auditError.hidden = true;
  try {
    const res = await apiFetch(`${API.meta}?action=audit&limit=100`);
    if (seq !== auditRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return false;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const logs = Array.isArray(data.logs) ? data.logs : [];
    if (dom.auditList) {
      dom.auditList.innerHTML = logs.length === 0
        ? '<div class="share-manager-empty"><p class="share-manager-empty-title">暂无操作记录</p><p class="share-manager-empty-sub">后续登录、上传、删除、移动与分享操作将自动记录于此</p></div>'
        : logs.map(buildAuditRowHtml).join('');
    }
    if (dom.btnAuditClear) dom.btnAuditClear.disabled = logs.length === 0;
    return true;
  } catch (err) {
    if (seq !== auditRequestSeq || epoch !== state.authEpoch || dom.app?.hidden) return false;
    if (dom.auditError) {
      dom.auditError.textContent = err?.message || '读取操作日志失败';
      dom.auditError.hidden = false;
    }
    return false;
  } finally {
    if (seq === auditRequestSeq && dom.auditStatus) {
      dom.auditStatus.hidden = true;
    }
  }
}

export async function handleClearAuditLogs() {
  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm(
    '清空操作日志？',
    '将永久删除当前保存的所有操作审计记录，此操作不可撤销。',
    { okText: '确认清空', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;
  try {
    const res = await apiFetch(`${API.meta}?action=audit`, { method: 'DELETE' });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    showToast('已清空操作日志', 'success');
    if (isModalVisible(dom.settingsModal)) {
      loadAuditLogs();
    }
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(err?.message || '清空操作日志失败', 'error');
  }
}

// ─── 分页同步 R2 → D1 索引（支持超 20 轮断点续传） ────────────────────────────
export async function triggerSyncR2Index() {
  if (isSyncingIndex) return;
  isSyncingIndex = true;
  if (dom.btnSyncR2Index) dom.btnSyncR2Index.disabled = true;
  const reqEpoch = state.authEpoch;
  const resuming = Boolean(pendingSyncState?.cursor && pendingSyncState?.syncToken);
  showToast(resuming ? '继续同步剩余 R2 文件索引至 D1...' : '正在从 R2 同步文件索引至 D1...', 'info', 2500);
  try {
    let cursor = resuming ? pendingSyncState.cursor : null;
    let syncToken = resuming ? pendingSyncState.syncToken : null;
    let totalScanned = resuming ? Number(pendingSyncState.totalScanned || 0) : 0;
    let done = false;
    let rounds = 0;
    let lastData = {};
    while (!done && rounds < 20) {
      rounds++;
      const res = await apiFetch(`${API.meta}?action=syncR2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cursor, syncToken }),
      });
      if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 400) pendingSyncState = null;
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      totalScanned += Number(data.scannedCount || 0);
      syncToken = data.syncToken || syncToken;
      cursor = data.cursor || null;
      done = Boolean(data.done);
      lastData = data;
      pendingSyncState = (!done && cursor && syncToken)
        ? { cursor, syncToken, totalScanned }
        : null;
    }
    showToast(
      done
        ? `R2 索引同步完成：共 ${lastData.objectCount ?? totalScanned} 项（清理 ${lastData.removedCount ?? 0} 条孤儿）`
        : `已累计同步 ${totalScanned} 项，请再次点击继续同步剩余对象`,
      done ? 'success' : 'warning',
      3500
    );
    workspaceHandlers.onIndexSynced?.({ done });
  } catch (err) {
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return;
    showToast(`同步失败：${err?.message || '请稍后重试'}`, 'error');
  } finally {
    isSyncingIndex = false;
    if (dom.btnSyncR2Index) dom.btnSyncR2Index.disabled = false;
  }
}

// ─── VFS 健康巡检、孤儿 Blob 回收与控制台文件零拷贝纳管 ─────────────────────────
export async function runVfsHealthScan() {
  const reqEpoch = state.authEpoch;
  let cursor = null;
  let done = false;
  let rounds = 0;
  let totalScanned = 0;
  let totalTracked = 0;
  let totalInFlight = 0;
  let orphanTotalBytes = 0;
  const orphanBlobs = [];
  const unmanagedLegacy = [];
  let repairedRefCount = 0;
  let zeroRefDbBlobs = 0;
  let expiredMultipartsCleared = 0;
  let lastStats = null;

  while (!done && rounds < 20) {
    rounds++;
    const res = await apiFetch(`${API.meta}?action=vfsHealthCheck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'scan', cursor }),
    });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    totalScanned += Number(data.scannedCount || 0);
    totalTracked += Number(data.trackedCount || 0);
    totalInFlight += Number(data.inFlightCount || 0);
    orphanTotalBytes += Number(data.orphanTotalBytes || 0);
    if (Array.isArray(data.orphanBlobs)) orphanBlobs.push(...data.orphanBlobs);
    if (Array.isArray(data.unmanagedLegacy)) unmanagedLegacy.push(...data.unmanagedLegacy);
    repairedRefCount = Number(data.repairedRefCount || 0);
    zeroRefDbBlobs = Number(data.zeroRefDbBlobs || 0);
    expiredMultipartsCleared = Number(data.expiredMultipartsCleared || 0);
    if (data.stats) lastStats = data.stats;
    cursor = data.cursor || null;
    done = Boolean(data.done);
  }

  return {
    done,
    totalScanned,
    totalTracked,
    totalInFlight,
    orphanTotalBytes,
    orphanBlobs,
    unmanagedLegacy,
    repairedRefCount,
    zeroRefDbBlobs,
    expiredMultipartsCleared,
    stats: lastStats,
  };
}

export async function runVfsCleanupOrphans(orphanKeys = []) {
  const reqEpoch = state.authEpoch;
  let totalDeleted = 0;
  let totalSkipped = 0;
  const uniqueKeys = Array.from(new Set(orphanKeys.filter(Boolean)));
  const batches = uniqueKeys.length > 0 ? [] : [[]];
  for (let i = 0; i < uniqueKeys.length; i += 500) {
    batches.push(uniqueKeys.slice(i, i + 500));
  }
  for (const keys of batches) {
    const res = await apiFetch(`${API.meta}?action=vfsHealthCheck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'cleanupOrphans', keys }),
    });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    totalDeleted += Number(data.deletedCount || 0);
    totalSkipped += Number(data.skippedProtected || 0);
  }
  return { deletedCount: totalDeleted, skippedProtected: totalSkipped };
}

export async function runVfsAdoptLegacy(legacyKeys = []) {
  const reqEpoch = state.authEpoch;
  const uniqueKeys = Array.from(new Set(legacyKeys.filter(Boolean)));
  let totalAdopted = 0;
  let totalSkipped = 0;
  for (let i = 0; i < uniqueKeys.length; i += 25) {
    const keys = uniqueKeys.slice(i, i + 25);
    const res = await apiFetch(`${API.meta}?action=vfsHealthCheck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'adoptLegacy', keys }),
    });
    if (reqEpoch !== state.authEpoch || dom.app?.hidden) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    totalAdopted += Number(data.adoptedCount || 0);
    totalSkipped += Number(data.skippedCount || 0);
  }
  if (totalAdopted > 0) {
    workspaceHandlers.onIndexSynced?.({ done: true });
  }
  return { adoptedCount: totalAdopted, skippedCount: totalSkipped };
}

// ─── 一键下线全部设备 ──────────────────────────────────────────────────────────
export async function triggerRevokeAllSessions() {
  if (isRevokingAll) return;
  const reqEpoch = state.authEpoch;
  const confirmed = await showConfirm(
    '下线全部已登录设备？',
    '将立即作废所有设备（包括当前浏览器）的登录状态，无需修改密码。之后需重新输入密码登录。',
    { okText: '下线全部设备', variant: 'danger' }
  );
  if (!confirmed || reqEpoch !== state.authEpoch || dom.app?.hidden) return;

  isRevokingAll = true;
  if (dom.btnRevokeAllSessions) dom.btnRevokeAllSessions.disabled = true;
  try {
    const res = await apiFetch(`${API.auth}?action=revokeAll`, { method: 'POST' });
    if (reqEpoch !== state.authEpoch) return;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    showToast('已下线全部设备，请重新登录', 'success');
    workspaceHandlers.onRevokedAll?.();
  } catch (err) {
    if (reqEpoch !== state.authEpoch) return;
    showToast(err?.message || '操作失败，请稍后重试', 'error');
  } finally {
    isRevokingAll = false;
    if (dom.btnRevokeAllSessions) dom.btnRevokeAllSessions.disabled = false;
  }
}

dom.btnFilterStarred?.addEventListener('click', () => {
  workspaceHandlers.onBeforeOpen?.();
  workspaceHandlers.onToggleStarredFilter?.();
});

dom.noteForm?.addEventListener('submit', submitNoteForm);
dom.btnNoteCancel?.addEventListener('click', closeNoteModal);
dom.btnNoteClose?.addEventListener('click', closeNoteModal);
dom.noteModal?.addEventListener('click', e => {
  if (e.target === dom.noteModal) closeNoteModal();
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('auth:logout', () => {
    metaRequestSeq++;
    auditRequestSeq++;
    noteRequestSeq++;
    starRequestSeqMap.clear();
    pendingSyncState = null;
    isSyncingIndex = false;
    isRevokingAll = false;
    state.fileMeta = new Map();
    syncStarredBadge();
    if (dom.auditList) dom.auditList.innerHTML = '';
  });
}
