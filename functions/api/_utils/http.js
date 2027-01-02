/**
 * functions/api/_utils/http.js
 * HTTP 请求体限长读取、路径规范化、ETag/Range 条件头工具、IP 规范化、结构化日志与响应构建
 */

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder('utf-8', { fatal: true });
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * 流式限量读取请求体 UTF-8 文本，防止缺失/伪造 Content-Length 时内存被打爆
 */
export async function readTextWithLimit(request, maxBytes) {
  try {
    if (!request.body || typeof request.body.getReader !== 'function') {
      const text = await request.text();
      if (encoder.encode(text).byteLength > maxBytes) {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, text };
    }
    const reader = request.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return { ok: true, text: fatalDecoder.decode(merged) };
    } catch (_) {
      return { ok: false, reason: 'invalid_utf8' };
    }
  } catch (_) {
    return { ok: false, reason: 'read_error' };
  }
}

/**
 * 确保 ETag 响应头符合 RFC 9110 §8.8.3 带引号格式
 */
export function formatQuotedEtag(etag) {
  const raw = String(etag || '').trim();
  if (!raw) return '';
  if (raw.startsWith('W/"') && raw.endsWith('"')) return raw;
  if (raw.startsWith('"') && raw.endsWith('"')) return raw;
  if (/^W\//i.test(raw)) {
    const inner = raw.slice(2).trim().replace(/^"|"$/g, '');
    return inner ? `W/"${inner}"` : '';
  }
  return `"${raw.replace(/^"|"$/g, '')}"`;
}

/**
 * 严格判定 RFC 9110 §13.1.5 If-Range（仅双方均为强 ETag 或真实合法 IMF-fixdate 秒级精确匹配）
 */
export function isIfRangeSatisfied(ifRangeHeader, currentEtag, uploadedDate) {
  if (ifRangeHeader === null || ifRangeHeader === undefined) return true;
  const val = String(ifRangeHeader).trim();
  if (!val) return false;
  if (val.startsWith('W/') || val.startsWith('"')) {
    if (val.startsWith('W/') || !currentEtag) return false;
    const rawCurrent = String(currentEtag).trim();
    if (/^W\//i.test(rawCurrent)) return false;
    return val === formatQuotedEtag(rawCurrent);
  }
  if (!IMF_FIXDATE_RE.test(val) || !uploadedDate) return false;
  const condMs = Date.parse(val);
  if (Number.isNaN(condMs)) return false;
  if (new Date(condMs).toUTCString() !== val) return false;
  return Math.floor(uploadedDate.getTime() / 1000) === Math.floor(condMs / 1000);
}

/**
 * 校验对象 Key 的 UTF-8 字节长度（Cloudflare R2 上限 1024 字节）
 */
export function isValidKeyByteLength(key, maxBytes = 1024) {
  if (!key || typeof key !== 'string') return false;
  return encoder.encode(key).byteLength <= maxBytes;
}

/**
 * 严格校验并规范化对象 Key（拒绝控制字符、. / .. 路径段与超长 Key）
 */
export function validateAndNormalizeKey(rawKey, options = {}) {
  const {
    allowDir = true,
    requireDir = false,
    allowEmpty = false,
    maxBytes = 1024,
  } = options;

  if (rawKey === null || rawKey === undefined || rawKey === '') {
    return allowEmpty ? { ok: true, key: '' } : { ok: false, error: '缺少有效的 key 参数' };
  }
  if (typeof rawKey !== 'string') {
    return { ok: false, error: 'key 参数类型非法' };
  }
  if (/[\x00-\x1f\x7f]/.test(rawKey)) {
    return { ok: false, error: '路径包含非法控制字符' };
  }

  const trimmed = rawKey.replace(/\\/g, '/').trim();
  if (!trimmed) {
    return allowEmpty ? { ok: true, key: '' } : { ok: false, error: '缺少有效的 key 参数' };
  }

  const trailingSlash = trimmed.endsWith('/');
  const rawSegments = trimmed.split('/');
  const parts = [];
  for (const seg of rawSegments) {
    if (!seg) continue;
    if (seg === '.' || seg === '..') {
      return { ok: false, error: '路径不允许包含 . 或 .. 跳转段' };
    }
    parts.push(seg);
  }

  if (parts.length === 0) {
    return allowEmpty ? { ok: true, key: '' } : { ok: false, error: '缺少有效的 key 参数' };
  }

  let normalized = parts.join('/') + (trailingSlash ? '/' : '');
  if (requireDir && !normalized.endsWith('/')) {
    normalized += '/';
  }
  if (!allowDir && normalized.endsWith('/')) {
    return { ok: false, error: '文件路径不能以 / 结尾' };
  }
  if (!isValidKeyByteLength(normalized, maxBytes)) {
    return { ok: false, error: `路径长度超过 ${maxBytes} 字节上限` };
  }

  return { ok: true, key: normalized };
}

/**
 * 输出单行结构化 JSON 日志，便于在 Cloudflare Logs / Analytics 中检索
 */
export function logStructured(level, event, fields = {}) {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  const fn = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.log);
  fn(JSON.stringify(payload));
}

/**
 * 将 IPv6 归一化为 /64 前缀，防止攻击者轮换接口标识绕过限流或分裂审计指纹
 */
export function normalizeIpForRateLimit(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (!ip) return 'unknown';
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (!ip.includes(':')) return ip;
  const ipv4PortMatch = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (ipv4PortMatch) return ipv4PortMatch[1];
  const lastColon = ip.lastIndexOf(':');
  if (lastColon > 0 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = ip.slice(lastColon + 1);
    const v6Prefix = ip.slice(0, lastColon);
    const prefixParts = v6Prefix.split('::');
    if (prefixParts.length <= 2) {
      const hasDC = prefixParts.length === 2;
      const head = prefixParts[0] ? prefixParts[0].split(':').filter(Boolean) : [];
      const tail = hasDC ? (prefixParts[1] ? prefixParts[1].split(':').filter(Boolean) : []) : [];
      const missing = hasDC ? 6 - head.length - tail.length : 0;
      if (missing >= 0) {
        const six = hasDC ? [...head, ...Array(missing).fill('0'), ...tail] : head;
        if (
          six.length === 6 &&
          six.slice(0, 5).every(h => /^[0-9a-f]{1,4}$/.test(h) && parseInt(h, 16) === 0) &&
          /^[0-9a-f]{1,4}$/.test(six[5]) &&
          parseInt(six[5], 16) === 0xffff
        ) {
          return ipv4Tail;
        }
      }
    }
  }
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return ip;
  const hasDoubleColon = doubleColonParts.length === 2;
  const [headPart = '', tailPart = ''] = doubleColonParts;
  const head = headPart ? headPart.split(':').filter(Boolean) : [];
  const tail = hasDoubleColon ? (tailPart ? tailPart.split(':').filter(Boolean) : []) : [];
  const missing = hasDoubleColon ? 8 - head.length - tail.length : 0;
  if (missing < 0) return ip;
  const full = hasDoubleColon
    ? [...head, ...Array(missing).fill('0'), ...tail]
    : head;
  if (full.length !== 8) return ip;
  if (
    full.slice(0, 5).every(h => /^[0-9a-f]{1,4}$/.test(h) && parseInt(h, 16) === 0) &&
    /^[0-9a-f]{1,4}$/.test(full[5]) &&
    parseInt(full[5], 16) === 0xffff &&
    /^[0-9a-f]{1,4}$/.test(full[6]) &&
    /^[0-9a-f]{1,4}$/.test(full[7])
  ) {
    const hi = parseInt(full[6], 16);
    const lo = parseInt(full[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  const prefix = full.slice(0, 4).map(h => h.padStart(4, '0')).join(':');
  return `${prefix}::/64`;
}

/**
 * 构造 JSON 响应（默认禁止缓存）
 */
export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

/**
 * 克隆 Response 并覆写部分 Header（用于分离内部 Edge Cache 头与客户端私密响应头）
 */
export function withHeaders(response, headerOverrides = {}) {
  const isNoBody = [204, 205, 304].includes(response.status);
  const newRes = new Response(isNoBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
  for (const [k, v] of Object.entries(headerOverrides)) {
    if (v === null || v === undefined) {
      newRes.headers.delete(k);
    } else {
      newRes.headers.set(k, v);
    }
  }
  return newRes;
}

/**
 * 比对 If-None-Match 与 ETag（支持弱校验 W/ 前缀、多值列表与 * 通配符）
 */
export function isEtagMatch(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const normalize = v => v.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
  const target = normalize(etag);
  if (!target) return false;
  return trimmed.split(',').some(part => normalize(part) === target);
}

/**
 * RFC 9110 §13.1.1 强 ETag 比对（专用于 If-Match：拒绝弱标签 W/ 与无引号标签）
 */
export function isStrongEtagMatch(ifMatchHeader, etag) {
  if (!ifMatchHeader || !etag) return false;
  const trimmed = ifMatchHeader.trim();
  if (trimmed === '*') return true;
  const rawTarget = String(etag).trim();
  if (/^W\//i.test(rawTarget)) return false;
  const target = formatQuotedEtag(rawTarget);
  if (!target || target.startsWith('W/')) return false;
  return trimmed.split(',').some(part => {
    const p = part.trim();
    return p.startsWith('"') && p.endsWith('"') && p === target;
  });
}
