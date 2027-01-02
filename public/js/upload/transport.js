/**
 * public/js/upload/transport.js
 * XHR 单文件 PUT 与并发分块直传（支持 SHA-256 端到端校验头与分块去重合并）
 */

import {
  API,
  CHUNK_SIZE,
  MAX_CONCURRENT_CHUNKS,
} from '../config.js?v=20270102_01';
import { apiFetch, showToast } from '../api.js?v=20270102_01';
import {
  buildResumeFingerprint,
  loadMultipartResumeMap,
  saveMultipartResumeEntry,
  removeMultipartResumeEntry,
} from './resume.js?v=20270102_01';

const MAX_CHUNK_RETRIES = 2;

function getEffectiveChunkConcurrency() {
  const lowMem = typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
  const narrowScreen = typeof window !== 'undefined' && window.innerWidth <= 768;
  return (lowMem || narrowScreen) ? Math.min(3, MAX_CONCURRENT_CHUNKS) : MAX_CONCURRENT_CHUNKS;
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Upload aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Upload aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function uploadPartViaXhr(url, chunk, signal, onProgress) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Upload aborted'));
      return;
    }
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      try { xhr.abort(); } catch (_) {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    xhr.open('PUT', url);
    xhr.withCredentials = true;

    xhr.upload.onprogress = e => {
      if (e.lengthComputable && typeof onProgress === 'function') {
        onProgress(e.loaded);
      }
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      if (xhr.status === 401) {
        window.dispatchEvent(new CustomEvent('auth:unauthorized'));
      }
      const err = new Error(data.error || `HTTP ${xhr.status}`);
      err.status = xhr.status;
      if (data.code) err.code = data.code;
      reject(err);
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('网络中断，分块上传失败'));
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Upload aborted'));
    };

    xhr.send(chunk);
  });
}

export async function uploadSimple(item, key, sha256, onUpdateUI) {
  const contentType = item.file.type || 'application/octet-stream';
  return await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let lastProgressTs = 0;
    item.abort = () => {
      xhr.abort();
    };

    xhr.open('PUT', `${API.file}?key=${encodeURIComponent(key)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', contentType);
    if (sha256) {
      xhr.setRequestHeader('X-Content-Sha256', sha256);
    }

    xhr.upload.onprogress = e => {
      if (item.status === 'canceled' || item.status === 'paused') return;
      if (e.lengthComputable && e.total > 0) {
        item.progress = (e.loaded / e.total) * 100;
        const now = Date.now();
        if (now - lastProgressTs >= 100 || e.loaded >= e.total) {
          lastProgressTs = now;
          onUpdateUI(item);
        }
      }
    };

    xhr.onload = () => {
      if (item.status === 'canceled' || item.status === 'paused') return resolve(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        let etag = null;
        let savedKey = key;
        let deduped = false;
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          etag = data.etag || null;
          deduped = Boolean(data.deduped);
          if (typeof data.key === 'string' && data.key) savedKey = data.key;
        } catch (_) {}
        resolve({ key: savedKey, etag, deduped });
      } else {
        if (xhr.status === 401) {
          window.dispatchEvent(new CustomEvent('auth:unauthorized'));
        }
        let errMsg = `HTTP ${xhr.status}`;
        try {
          const d = JSON.parse(xhr.responseText || '{}');
          if (d && d.error) errMsg = d.error;
        } catch (_) {}
        const err = new Error(errMsg);
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => {
      if (item.status === 'canceled' || item.status === 'paused') return resolve(null);
      reject(new Error('网络中断，上传失败'));
    };
    xhr.onabort = () => {
      if (item.status !== 'paused') item.status = 'canceled';
      resolve(null);
    };
    xhr.send(item.file);
  });
}

export async function uploadMultipart(item, key, sha256, { onUpdateUI, hasOtherActiveWithFingerprint }) {
  const abortController = new AbortController();
  item.abort = () => {
    abortController.abort();
  };

  const fingerprint = buildResumeFingerprint(key, item.file);
  const totalChunks = Math.ceil(item.size / CHUNK_SIZE);
  const existingMap = loadMultipartResumeMap();
  const saved = existingMap[fingerprint];

  let uploadId = null;
  const completedPartMap = new Map();

  if (
    saved &&
    saved.key === key &&
    saved.chunkSize === CHUNK_SIZE &&
    saved.size === item.size &&
    typeof saved.uploadId === 'string' &&
    saved.uploadId.trim()
  ) {
    uploadId = saved.uploadId;
    item.uploadId = uploadId;
    for (const p of saved.parts) {
      if (
        p &&
        Number.isInteger(p.partNumber) &&
        p.partNumber >= 1 &&
        p.partNumber <= totalChunks &&
        typeof p.etag === 'string' &&
        p.etag.trim()
      ) {
        completedPartMap.set(p.partNumber, p.etag);
      }
    }
  }

  if (!uploadId) {
    const createRes = await apiFetch(
      `${API.file}?key=${encodeURIComponent(key)}&action=createMultipart`,
      {
        method: 'POST',
        signal: abortController.signal,
      }
    );
    if (!createRes.ok) {
      const d = await createRes.json().catch(() => ({}));
      const err = new Error(d.error || '创建分块上传失败');
      err.status = createRes.status;
      throw err;
    }
    const created = await createRes.json();
    uploadId = created.uploadId;
    item.uploadId = uploadId;
    if (item.status === 'canceled' || item.status === 'paused' || item.explicitCancel || abortController.signal.aborted) {
      if (uploadId) {
        apiFetch(
          `${API.file}?key=${encodeURIComponent(key)}&action=abortMultipart&uploadId=${encodeURIComponent(uploadId)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
      throw new Error('Upload aborted');
    }
    saveMultipartResumeEntry(fingerprint, {
      key,
      uploadId,
      size: item.size,
      lastModified: Number(item.file?.lastModified) || 0,
      chunkSize: CHUNK_SIZE,
      parts: [],
    });
  }

  const persistProgress = () => {
    const partsArr = Array.from(completedPartMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag }));
    saveMultipartResumeEntry(fingerprint, {
      key,
      uploadId,
      size: item.size,
      lastModified: Number(item.file?.lastModified) || 0,
      chunkSize: CHUNK_SIZE,
      parts: partsArr,
    });
  };

  try {
    let uploadedBytes = 0;
    const pendingChunkIndices = [];
    for (let idx = 0; idx < totalChunks; idx++) {
      const partNumber = idx + 1;
      const start = idx * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, item.size);
      if (completedPartMap.has(partNumber)) {
        uploadedBytes += (end - start);
      } else {
        pendingChunkIndices.push(idx);
      }
    }

    if (uploadedBytes > 0) {
      item.progress = Math.min(99, (uploadedBytes / item.size) * 100);
      onUpdateUI(item);
      showToast(`已从 ${Math.round(item.progress)}% 断点续传 ${item.name}`, 'info');
    }

    const activeChunkLoaded = new Map();
    let lastUiUpdateTs = 0;
    const flushProgress = (force = false) => {
      if (item.status !== 'uploading') return;
      const now = Date.now();
      if (!force && now - lastUiUpdateTs < 100) return;
      lastUiUpdateTs = now;
      let inFlightBytes = 0;
      for (const b of activeChunkLoaded.values()) inFlightBytes += b;
      item.progress = Math.min(99.5, ((uploadedBytes + inFlightBytes) / item.size) * 100);
      onUpdateUI(item);
    };

    let nextQueueIdx = 0;
    let firstError = null;

    async function uploadSinglePartWithRetry(chunkIdx) {
      const partNumber = chunkIdx + 1;
      const start = chunkIdx * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, item.size);
      const chunkLen = end - start;
      const chunk = item.file.slice(start, end);
      const partUrl = `${API.file}?key=${encodeURIComponent(key)}&action=uploadPart&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`;

      for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
        if (item.status === 'canceled' || item.status === 'paused' || abortController.signal.aborted) {
          throw new Error('Upload aborted');
        }
        try {
          activeChunkLoaded.set(partNumber, 0);
          const data = await uploadPartViaXhr(partUrl, chunk, abortController.signal, loaded => {
            activeChunkLoaded.set(partNumber, Math.min(chunkLen, loaded));
            flushProgress(false);
          });
          activeChunkLoaded.delete(partNumber);
          if (item.status === 'canceled' || item.status === 'paused' || item.explicitCancel || abortController.signal.aborted) {
            throw new Error('Upload aborted');
          }
          if (!data || typeof data.etag !== 'string' || !data.etag.trim()) {
            throw new Error('分块上传响应缺少有效 ETag');
          }
          uploadedBytes += chunkLen;
          completedPartMap.set(partNumber, data.etag.trim());
          persistProgress();
          flushProgress(true);
          return;
        } catch (err) {
          activeChunkLoaded.delete(partNumber);
          if (item.status === 'canceled' || item.status === 'paused' || abortController.signal.aborted || err.message === 'Upload aborted') {
            throw new Error('Upload aborted');
          }
          if (err.code === 'NO_SUCH_UPLOAD') {
            removeMultipartResumeEntry(fingerprint);
            item.progress = 0;
            throw new Error('分块上传会话已过期，请点击重试重新上传');
          }
          if (err.status >= 400 && err.status < 500) {
            throw err;
          }
          if (attempt >= MAX_CHUNK_RETRIES) throw err;
        }
        await sleepWithAbort(Math.min(2000, 400 * Math.pow(2, attempt)), abortController.signal);
      }
    }

    const concurrency = Math.min(getEffectiveChunkConcurrency(), Math.max(1, pendingChunkIndices.length));
    async function worker() {
      while (!firstError) {
        const pos = nextQueueIdx++;
        if (pos >= pendingChunkIndices.length) break;
        const idx = pendingChunkIndices[pos];
        try {
          await uploadSinglePartWithRetry(idx);
        } catch (err) {
          if (!firstError) {
            firstError = err;
            try { abortController.abort(); } catch (_) {}
          }
          break;
        }
      }
    }

    if (pendingChunkIndices.length > 0) {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    if (firstError) throw firstError;
    if (item.status === 'canceled' || item.status === 'paused' || abortController.signal.aborted) {
      throw new Error('Upload aborted');
    }

    const parts = Array.from(completedPartMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, etag]) => ({ partNumber, etag }));

    const completeBody = { uploadId, parts };
    if (sha256) completeBody.sha256 = sha256;

    const completeRes = await apiFetch(
      `${API.file}?key=${encodeURIComponent(key)}&action=completeMultipart`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(completeBody),
        signal: abortController.signal,
      }
    );
    if (!completeRes.ok) {
      const d = await completeRes.json().catch(() => ({}));
      if (d?.code === 'NO_SUCH_UPLOAD') {
        removeMultipartResumeEntry(fingerprint);
        item.progress = 0;
        throw new Error('分块上传会话已过期，请点击重试重新上传');
      }
      const err = new Error(d.error || '完成分块合并失败');
      err.status = completeRes.status;
      throw err;
    }
    const completeData = await completeRes.json().catch(() => ({}));
    item.uploadId = null;
    removeMultipartResumeEntry(fingerprint);
    return {
      key: (typeof completeData?.key === 'string' && completeData.key) ? completeData.key : key,
      etag: completeData?.etag || null,
      deduped: Boolean(completeData?.deduped),
    };
  } catch (err) {
    if (item.explicitCancel && !hasOtherActiveWithFingerprint(item.id, fingerprint)) {
      removeMultipartResumeEntry(fingerprint);
      apiFetch(
        `${API.file}?key=${encodeURIComponent(key)}&action=abortMultipart&uploadId=${encodeURIComponent(uploadId)}`,
        { method: 'DELETE' }
      ).catch(() => {});
    }
    throw err;
  }
}
