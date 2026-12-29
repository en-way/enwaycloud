/**
 * public/js/vendor-loader.js
 * 本地 /vendor/* 第三方库按需加载与 Promise 缓存（解耦 actions 与 preview）
 */

import { VENDOR_URLS } from './config.js?v=20261229_01';

const scriptPromiseCache = new Map();

export function loadScript(src) {
  if (scriptPromiseCache.has(src)) return scriptPromiseCache.get(src);
  const promise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromiseCache.delete(src);
      reject(new Error('无法加载本地依赖库：' + src));
    };
    document.head.appendChild(s);
  });
  scriptPromiseCache.set(src, promise);
  return promise;
}

const HEIC_TO_SRC = VENDOR_URLS.heicTo;

export function loadHeicToModule() {
  if (scriptPromiseCache.has(HEIC_TO_SRC)) return scriptPromiseCache.get(HEIC_TO_SRC);
  const promise = import(HEIC_TO_SRC).catch(err => {
    scriptPromiseCache.delete(HEIC_TO_SRC);
    throw new Error('无法加载 HEIC 解码模块：' + (err?.message || HEIC_TO_SRC));
  });
  scriptPromiseCache.set(HEIC_TO_SRC, promise);
  return promise;
}
