/**
 * public/js/upload/hash.js
 * <= 50 MB 自动 SHA-256 摘要计算与 D1 VFS 秒传握手客户端
 */

import { API } from '../config.js?v=20270102_01';
import { apiFetch } from '../api.js?v=20270102_01';

export const DEDUP_HASH_MAX_BYTES = 50 * 1024 * 1024; // 50 MB 自动去重秒传上限

function hexFromBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * 计算 <= 50 MB 文件的 SHA-256 十六进制摘要；不支持 WebCrypto 或体积超限时安全返回 null
 */
export async function computeFileSha256(file, signal = null) {
  if (!file || typeof file.size !== 'number' || file.size < 0 || file.size > DEDUP_HASH_MAX_BYTES) {
    return null;
  }
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
    return null;
  }
  if (typeof file.arrayBuffer !== 'function') {
    return null;
  }
  if (signal?.aborted) {
    throw new Error('Upload aborted');
  }
  try {
    const buffer = await file.arrayBuffer();
    if (signal?.aborted) {
      throw new Error('Upload aborted');
    }
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    if (signal?.aborted) {
      throw new Error('Upload aborted');
    }
    return hexFromBytes(new Uint8Array(digest));
  } catch (err) {
    if (err?.message === 'Upload aborted' || err?.name === 'AbortError') {
      throw new Error('Upload aborted');
    }
    return null;
  }
}

/**
 * 请求服务端尝试 <= 50 MB 秒传绑定（命中已有物理 Blob 时 0 字节完成）
 */
export async function tryInstantUpload(key, sha256, size, signal = null) {
  if (!key || !sha256 || typeof size !== 'number' || size < 0 || size > DEDUP_HASH_MAX_BYTES) {
    return { hit: false };
  }
  const res = await apiFetch(`${API.file}?action=instantUpload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, sha256, size }),
    signal: signal || undefined,
  });
  if (res.status === 401) {
    const err = new Error('会话已过期，登录后重试');
    err.status = 401;
    throw err;
  }
  if (res.status === 409) {
    const d = await res.json().catch(() => ({}));
    const err = new Error(d.error || '目标路径已存在同名文件夹');
    err.status = 409;
    throw err;
  }
  if (!res.ok) {
    return { hit: false };
  }
  const data = await res.json().catch(() => ({}));
  if (data && data.hit === true) {
    return {
      hit: true,
      key: (typeof data.key === 'string' && data.key) ? data.key : key,
      etag: data.etag || null,
      size: Number(data.size ?? size),
      uploaded: data.uploaded || null,
    };
  }
  return { hit: false };
}
