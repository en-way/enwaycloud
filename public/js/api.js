/**
 * public/js/api.js
 * 同源 Cookie 会话网络请求、媒体直链构造、Toast 通知与二次确认弹窗
 */

import { API, escapeHtml, getFileName } from './config.js?v=20270102_02';
import { dom, openOverlayModal, closeOverlayModal } from './state.js?v=20270102_02';

export function buildMediaUrl(key, version) {
  const url = new URL(API.file, location.origin);
  url.searchParams.set('key', key);
  if (version) {
    url.searchParams.set('v', String(version));
  }
  return url.toString();
}

export function buildDownloadUrl(key) {
  const url = new URL(API.file, location.origin);
  url.searchParams.set('key', key);
  url.searchParams.set('download', '1');
  return url.toString();
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    credentials: 'same-origin',
  });
  const urlStr = String(url);
  const isPlainAuthEndpoint = urlStr.startsWith(API.auth) && !urlStr.includes('action=revokeAll');
  if (res.status === 401 && !isPlainAuthEndpoint) {
    window.dispatchEvent(new CustomEvent('auth:unauthorized'));
  }
  return res;
}

export function downloadFile(key) {
  const url = buildDownloadUrl(key);
  const a = document.createElement('a');
  a.href = url;
  a.download = getFileName(key);
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export function showToast(message, type = 'info', duration = 3000) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const iconSvg = type === 'success'
    ? `<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>`
    : type === 'error'
    ? `<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`
    : `<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`;

  toast.innerHTML = `${iconSvg}<span>${escapeHtml(message)}</span>`;
  dom.toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('removing');
    toast.addEventListener('animationend', () => toast.remove());
  }, duration);
}

const CONFIRM_ICONS = {
  danger: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
  primary: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>`,
};

let activeConfirmCancel = null;

export function cancelActiveConfirm() {
  if (typeof activeConfirmCancel === 'function') {
    const fn = activeConfirmCancel;
    activeConfirmCancel = null;
    fn();
  }
}

export function showConfirm(title, message, options = {}) {
  cancelActiveConfirm();
  const variant = options.variant === 'primary' ? 'primary' : 'danger';
  const okText = options.okText || (variant === 'primary' ? '确认' : '确认删除');

  return new Promise(resolve => {
    dom.confirmTitle.textContent = title;
    dom.confirmMessage.textContent = message;
    if (dom.confirmIcon) {
      dom.confirmIcon.classList?.toggle('danger', variant === 'danger');
      dom.confirmIcon.innerHTML = CONFIRM_ICONS[variant];
    }
    if (dom.btnConfirmOk) {
      dom.btnConfirmOk.textContent = okText;
      dom.btnConfirmOk.classList?.toggle('btn-danger', variant === 'danger');
      dom.btnConfirmOk.classList?.toggle('btn-primary', variant === 'primary');
    }
    openOverlayModal(dom.confirmModal);

    const onOk = () => { cleanup(); resolve(true); };
    const onCancel = () => { cleanup(); resolve(false); };
    const onBackdrop = e => {
      if (e.target === dom.confirmModal) onCancel();
    };

    function cleanup() {
      if (activeConfirmCancel === onCancel) activeConfirmCancel = null;
      closeOverlayModal(dom.confirmModal);
      dom.btnConfirmOk.removeEventListener('click', onOk);
      dom.btnConfirmCancel.removeEventListener('click', onCancel);
      dom.confirmModal.removeEventListener('click', onBackdrop);
    }

    activeConfirmCancel = onCancel;
    dom.btnConfirmOk.addEventListener('click', onOk);
    dom.btnConfirmCancel.addEventListener('click', onCancel);
    dom.confirmModal.addEventListener('click', onBackdrop);
  });
}
