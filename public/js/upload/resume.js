/**
 * public/js/upload/resume.js
 * Multipart 分块断点续传指纹与 localStorage 持久化管理
 */

import { STORAGE_MULTIPART_KEY } from '../config.js?v=20270102_02';

const RESUME_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000; // 6 天（略小于 R2 默认 7 天未完成分块过期）
const RESUME_MAX_ENTRIES = 30;

export function buildResumeFingerprint(key, file) {
  const size = Number(file?.size) || 0;
  const lastMod = Number(file?.lastModified) || 0;
  return `${key}|${size}|${lastMod}`;
}

export function pruneMultipartResumeMap(map, now = Date.now()) {
  if (!map || typeof map !== 'object') return {};
  const entries = Object.entries(map).filter(([, entry]) => {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.uploadId !== 'string' || !entry.uploadId.trim()) return false;
    if (!Array.isArray(entry.parts)) return false;
    const updatedAt = Number(entry.updatedAt) || 0;
    return updatedAt > 0 && (now - updatedAt) < RESUME_MAX_AGE_MS;
  });
  entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0));
  const pruned = {};
  for (const [k, v] of entries.slice(0, RESUME_MAX_ENTRIES)) {
    pruned[k] = v;
  }
  return pruned;
}

export function loadMultipartResumeMap() {
  try {
    const raw = localStorage.getItem(STORAGE_MULTIPART_KEY);
    if (!raw) return {};
    return pruneMultipartResumeMap(JSON.parse(raw));
  } catch (_) {
    return {};
  }
}

function writeMultipartResumeMap(map) {
  try {
    const pruned = pruneMultipartResumeMap(map);
    if (Object.keys(pruned).length === 0) {
      localStorage.removeItem(STORAGE_MULTIPART_KEY);
    } else {
      localStorage.setItem(STORAGE_MULTIPART_KEY, JSON.stringify(pruned));
    }
  } catch (_) {}
}

export function saveMultipartResumeEntry(fingerprint, entry) {
  const map = loadMultipartResumeMap();
  map[fingerprint] = { ...entry, updatedAt: Date.now() };
  writeMultipartResumeMap(map);
}

export function removeMultipartResumeEntry(fingerprint) {
  const map = loadMultipartResumeMap();
  if (!(fingerprint in map)) return;
  delete map[fingerprint];
  writeMultipartResumeMap(map);
}
