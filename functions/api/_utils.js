/**
 * functions/api/_utils.js
 * 共享安全工具模块：路径清洗、JSON 响应、常量时间比对、HMAC-SHA256 会话令牌与 Cookie 工具
 */

const SESSION_COOKIE_NAME = 'r2_session';
const DEFAULT_SESSION_TTL = 7 * 24 * 60 * 60; // 7 天

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fatalDecoder = new TextDecoder('utf-8', { fatal: true });
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * 流式限量读取请求体 UTF-8 文本，防止缺失/伪造 Content-Length 时内存被打爆
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, text: string } | { ok: false, reason: 'too_large' | 'invalid_utf8' | 'read_error' }>}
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
 * @param {string|null|undefined} etag
 * @returns {string}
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
 * @param {string|null|undefined} ifRangeHeader
 * @param {string|null|undefined} currentEtag
 * @param {Date|null|undefined} uploadedDate
 * @returns {boolean}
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
  // 校验真实日历日期（拒绝 31 Feb 等 V8 自动顺延日期）
  if (new Date(condMs).toUTCString() !== val) return false;
  return Math.floor(uploadedDate.getTime() / 1000) === Math.floor(condMs / 1000);
}

/**
 * 严格校验并规范化 R2 对象 Key（拒绝控制字符、. / .. 路径段与超长 Key）
 * @param {unknown} rawKey
 * @param {{ allowDir?: boolean, requireDir?: boolean, allowEmpty?: boolean, maxBytes?: number }} [options]
 * @returns {{ ok: true, key: string } | { ok: false, error: string }}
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
 * 校验对象 Key 的 UTF-8 字节长度（Cloudflare R2 上限 1024 字节）
 * @param {string} key
 * @param {number} maxBytes
 * @returns {boolean}
 */
export function isValidKeyByteLength(key, maxBytes = 1024) {
  if (!key || typeof key !== 'string') return false;
  return encoder.encode(key).byteLength <= maxBytes;
}

/**
 * 输出单行结构化 JSON 日志，便于在 Cloudflare Logs / Analytics 中检索
 * @param {'log'|'warn'|'error'} level
 * @param {string} event
 * @param {Record<string, unknown>} [fields]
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
 * @param {string} rawIp
 * @returns {string}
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
 * @param {object} data
 * @param {number} status
 * @param {Record<string, string>} extraHeaders
 * @returns {Response}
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
 * @param {Response} response
 * @param {Record<string, string>} headerOverrides
 * @returns {Response}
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
 * 基于 SHA-256 摘要的常量时间字符串比对，防止时序侧信道攻击
 * @param {string} a
 * @param {string} b
 * @returns {Promise<boolean>}
 */
export async function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(viewA, viewB);
  }
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

export function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
export const SHARE_MAX_TOKEN_LENGTH = 4096;

export function fromBase64Url(str) {
  if (typeof str !== 'string' || !str || !BASE64URL_RE.test(str) || str.length % 4 === 1) {
    throw new Error('Invalid base64url string');
  }
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export const SHARE_DEFAULT_TTL_SECONDS = 24 * 60 * 60;
export const SHARE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;

async function getHmacKey(env) {
  const sessionSecret = (env && typeof env.SESSION_SECRET === 'string') ? env.SESSION_SECRET : '';
  const drivePassword = (env && typeof env.DRIVE_PASSWORD === 'string') ? env.DRIVE_PASSWORD : '';
  if (!sessionSecret && !drivePassword) {
    throw new Error('Missing SESSION_SECRET or DRIVE_PASSWORD');
  }
  const keyMaterial = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`enwaycloud-session-v2:${sessionSecret}:${drivePassword}`)
  );
  return crypto.subtle.importKey(
    'raw',
    keyMaterial,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function getShareHmacKey(env) {
  const sessionSecret = (env && typeof env.SESSION_SECRET === 'string') ? env.SESSION_SECRET : '';
  const drivePassword = (env && typeof env.DRIVE_PASSWORD === 'string') ? env.DRIVE_PASSWORD : '';
  if (!sessionSecret && !drivePassword) {
    throw new Error('Missing SESSION_SECRET or DRIVE_PASSWORD');
  }
  const keyMaterial = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`enwaycloud-share-v1:${sessionSecret}:${drivePassword}`)
  );
  return crypto.subtle.importKey(
    'raw',
    keyMaterial,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function normalizeShareEtag(etag) {
  return String(etag || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

/**
 * 严格比对两个单个 ETag（禁用 * 通配符与逗号列表，用于分享链接版本绑定校验）
 * @param {string|null} expectedEtag
 * @param {string|null} currentEtag
 * @returns {boolean}
 */
export function isExactEtagMatch(expectedEtag, currentEtag) {
  if (typeof expectedEtag !== 'string' || typeof currentEtag !== 'string') return false;
  const rawExpected = expectedEtag.trim();
  const rawCurrent = currentEtag.trim();
  if (!rawExpected || !rawCurrent || rawExpected === '*' || rawCurrent === '*') return false;
  if (rawExpected.includes(',') || rawCurrent.includes(',')) return false;
  const normExpected = normalizeShareEtag(rawExpected);
  const normCurrent = normalizeShareEtag(rawCurrent);
  return Boolean(normExpected && normCurrent && normExpected === normCurrent);
}

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const SHARE_HASH_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * 计算 (object_key, normalizedEtag) 的 128-bit SHA-256 绑定摘要（用于 v3 隐私分享令牌，URL 不暴露明文目录路径）
 * @param {string} key
 * @param {string} etag
 * @returns {Promise<string>}
 */
export async function computeShareKeyHash(key, etag) {
  const normalizedEtag = normalizeShareEtag(etag);
  if (!key || !normalizedEtag) return '';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`share-bind-v3:${key}\0${normalizedEtag}`)
  );
  return toBase64Url(new Uint8Array(digest).slice(0, 16));
}

/**
 * 签发带过期时间、随机 jti 与 (key, ETag) 哈希绑定的单文件 v3 隐私分享令牌（与登录会话域隔离，URL 不含明文路径）
 * @param {{ key: string, etag: string, jti?: string }} target
 * @param {object} env
 * @param {number} ttlSeconds
 * @returns {Promise<{ token: string, exp: number, id: string }>}
 */
export async function signShareToken({ key, etag, jti }, env, ttlSeconds = SHARE_DEFAULT_TTL_SECONDS) {
  const numTtl = (ttlSeconds === undefined || ttlSeconds === null)
    ? SHARE_DEFAULT_TTL_SECONDS
    : Number(ttlSeconds);
  const clampedTtl = Math.max(60, Math.min(SHARE_MAX_TTL_SECONDS, Math.floor(Number.isFinite(numTtl) ? numTtl : SHARE_DEFAULT_TTL_SECONDS)));
  const exp = Math.floor(Date.now() / 1000) + clampedTtl;
  const normalizedEtag = normalizeShareEtag(etag);
  if (!normalizedEtag || normalizedEtag === '*' || normalizedEtag.includes(',')) {
    const err = new Error('无效的文件版本标识 (ETag)');
    err.status = 400;
    throw err;
  }
  const id = jti !== undefined && jti !== null
    ? String(jti)
    : toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  if (!SHARE_ID_RE.test(id)) {
    const err = new Error('无效的分享链接标识 (jti)');
    err.status = 400;
    throw err;
  }
  const keyHash = await computeShareKeyHash(key, normalizedEtag);
  if (!keyHash) {
    const err = new Error('无效的分享对象路径');
    err.status = 400;
    throw err;
  }
  const payload = JSON.stringify({
    v: 3,
    p: 'share',
    j: id,
    h: keyHash,
    exp,
  });
  const payloadB64 = toBase64Url(encoder.encode(payload));
  const hmacKey = await getShareHmacKey(env);
  const sigBuffer = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
  const token = `${payloadB64}.${sigB64}`;
  if (token.length > SHARE_MAX_TOKEN_LENGTH) {
    const err = new Error('文件路径过长，生成的分享令牌超出最大长度限制');
    err.status = 400;
    throw err;
  }
  return { token, exp, id };
}

/**
 * 严格校验单文件分享令牌（支持 v3 隐私令牌与向后兼容 v2 令牌；拒绝旧版无状态 v1）
 * @param {string} token
 * @param {object} env
 * @returns {Promise<{ ok: true, payload: { version: 2|3, id: string, key?: string, etag?: string, keyHash?: string, exp: number } } | { ok: false, reason: 'invalid' | 'expired' | 'config' }>}
 */
export async function verifyShareToken(token, env) {
  if (!token || typeof token !== 'string' || token.length > SHARE_MAX_TOKEN_LENGTH) {
    return { ok: false, reason: 'invalid' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'invalid' };
  const [payloadB64, sigB64] = parts;
  if (
    !payloadB64
    || !sigB64
    || !BASE64URL_RE.test(payloadB64)
    || !BASE64URL_RE.test(sigB64)
    || sigB64.length !== 43
  ) {
    return { ok: false, reason: 'invalid' };
  }

  let hmacKey;
  try {
    hmacKey = await getShareHmacKey(env);
  } catch (_) {
    return { ok: false, reason: 'config' };
  }

  try {
    const sigBytes = fromBase64Url(sigB64);
    if (sigBytes.length !== 32 || toBase64Url(sigBytes) !== sigB64) {
      return { ok: false, reason: 'invalid' };
    }
    const valid = await crypto.subtle.verify(
      'HMAC',
      hmacKey,
      sigBytes,
      encoder.encode(payloadB64)
    );
    if (!valid) return { ok: false, reason: 'invalid' };

    const payloadBytes = fromBase64Url(payloadB64);
    if (toBase64Url(payloadBytes) !== payloadB64) {
      return { ok: false, reason: 'invalid' };
    }
    const payload = JSON.parse(decoder.decode(payloadBytes));
    if (
      !payload
      || payload.p !== 'share'
      || typeof payload.j !== 'string'
      || !SHARE_ID_RE.test(payload.j)
      || typeof payload.exp !== 'number'
      || !Number.isFinite(payload.exp)
    ) {
      return { ok: false, reason: 'invalid' };
    }

    if (payload.v === 3) {
      if (typeof payload.h !== 'string' || !SHARE_HASH_RE.test(payload.h)) {
        return { ok: false, reason: 'invalid' };
      }
      if (payload.exp <= Math.floor(Date.now() / 1000)) {
        return { ok: false, reason: 'expired' };
      }
      return {
        ok: true,
        payload: {
          version: 3,
          id: payload.j,
          keyHash: payload.h,
          exp: payload.exp,
        },
      };
    }

    if (payload.v === 2) {
      if (
        typeof payload.k !== 'string'
        || typeof payload.e !== 'string'
        || !payload.e
        || payload.e === '*'
        || payload.e.includes(',')
      ) {
        return { ok: false, reason: 'invalid' };
      }
      const keyCheck = validateAndNormalizeKey(payload.k, { allowDir: false });
      if (!keyCheck.ok || keyCheck.key !== payload.k) {
        return { ok: false, reason: 'invalid' };
      }
      if (payload.exp <= Math.floor(Date.now() / 1000)) {
        return { ok: false, reason: 'expired' };
      }
      return {
        ok: true,
        payload: {
          version: 2,
          id: payload.j,
          key: keyCheck.key,
          etag: payload.e,
          exp: payload.exp,
        },
      };
    }

    return { ok: false, reason: 'invalid' };
  } catch (_) {
    return { ok: false, reason: 'invalid' };
  }
}

/**
 * 使用独立分享域密钥与每链接随机盐计算提取码 HMAC-SHA256 摘要（<0.1ms CPU，适配 Workers Free 10ms 限制）
 * @param {string} passcode
 * @param {string} saltHex
 * @param {object} env
 * @returns {Promise<string>}
 */
export async function hashSharePasscode(passcode, saltHex, env) {
  const hmacKey = await getShareHmacKey(env);
  const sig = await crypto.subtle.sign(
    'HMAC',
    hmacKey,
    encoder.encode(`passcode-v1:${saltHex}:${passcode}`)
  );
  return Array.from(new Uint8Array(sig))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * 签发带过期时间、随机 jti 与 session_version 的 HMAC-SHA256 v2 会话令牌（并返回结构化元数据）
 * @param {object} env
 * @param {number} ttlSeconds
 * @param {number} sessionVersion
 * @returns {Promise<{ token: string, jti: string, ver: number, exp: number }>}
 */
export async function signSessionTokenWithDetails(env, ttlSeconds = DEFAULT_SESSION_TTL, sessionVersion = 1) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const jti = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const ver = Number.isInteger(sessionVersion) && sessionVersion >= 1 ? sessionVersion : 1;
  const payload = JSON.stringify({ v: 2, p: 'session', j: jti, ver, exp });
  const payloadB64 = toBase64Url(encoder.encode(payload));
  const key = await getHmacKey(env);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
  return { token: `${payloadB64}.${sigB64}`, jti, ver, exp };
}

/**
 * 签发带过期时间、随机 jti 与 session_version 的 HMAC-SHA256 v2 会话令牌
 * @param {object} env
 * @param {number} ttlSeconds
 * @param {number} sessionVersion
 * @returns {Promise<string>}
 */
export async function signSessionToken(env, ttlSeconds = DEFAULT_SESSION_TTL, sessionVersion = 1) {
  const { token } = await signSessionTokenWithDetails(env, ttlSeconds, sessionVersion);
  return token;
}

/**
 * 校验 HMAC-SHA256 v2 会话令牌并返回结构化载荷（供 _middleware.js 与 DELETE /api/auth 做 D1 撤销校验）
 * @param {string} token
 * @param {object} env
 * @returns {Promise<{ ok: true, jti: string, ver: number, exp: number } | { ok: false }>}
 */
export async function verifySessionTokenDetails(token, env) {
  if (!token || typeof token !== 'string' || token.length > 512) return { ok: false };
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false };
  const [payloadB64, sigB64] = parts;
  if (
    !payloadB64
    || !sigB64
    || !BASE64URL_RE.test(payloadB64)
    || !BASE64URL_RE.test(sigB64)
    || sigB64.length !== 43
  ) {
    return { ok: false };
  }

  try {
    const key = await getHmacKey(env);
    const sigBytes = fromBase64Url(sigB64);
    if (sigBytes.length !== 32 || toBase64Url(sigBytes) !== sigB64) return { ok: false };
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      encoder.encode(payloadB64)
    );
    if (!valid) return { ok: false };

    const payloadBytes = fromBase64Url(payloadB64);
    if (toBase64Url(payloadBytes) !== payloadB64) return { ok: false };
    const payload = JSON.parse(decoder.decode(payloadBytes));
    if (
      !payload
      || payload.v !== 2
      || payload.p !== 'session'
      || typeof payload.j !== 'string'
      || !SHARE_ID_RE.test(payload.j)
      || !Number.isInteger(payload.ver)
      || payload.ver < 1
      || typeof payload.exp !== 'number'
      || !Number.isFinite(payload.exp)
    ) {
      return { ok: false };
    }
    if (payload.exp <= Math.floor(Date.now() / 1000)) return { ok: false };
    return { ok: true, jti: payload.j, ver: payload.ver, exp: payload.exp };
  } catch (_) {
    return { ok: false };
  }
}

/**
 * 校验 HMAC-SHA256 v2 会话令牌（布尔快捷封装）
 * @param {string} token
 * @param {object} env
 * @returns {Promise<boolean>}
 */
export async function verifySessionToken(token, env) {
  const details = await verifySessionTokenDetails(token, env);
  return details.ok;
}

/**
 * 解析请求中的指定 Cookie
 * @param {Request} request
 * @param {string} name
 * @returns {string}
 */
export function parseCookie(request, name = SESSION_COOKIE_NAME) {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return '';
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const k = pair.slice(0, eqIdx).trim();
    if (k === name) {
      const rawVal = pair.slice(eqIdx + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch (_) {
        return rawVal;
      }
    }
  }
  return '';
}

/**
 * 构造 HttpOnly 会话 Cookie 字符串
 */
export function buildSessionCookie(token, requestUrl, maxAge = DEFAULT_SESSION_TTL) {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/api',
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 构造清除会话 Cookie 字符串
 */
export function buildClearSessionCookie(requestUrl) {
  return buildSessionCookie('', requestUrl, 0);
}

/**
 * 比对 If-None-Match 与 ETag（支持弱校验 W/ 前缀、多值列表与 * 通配符）
 * @param {string|null} ifNoneMatch
 * @param {string|null} etag
 * @returns {boolean}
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
 * @param {string|null} ifMatchHeader
 * @param {string|null} etag
 * @returns {boolean}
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

export { SESSION_COOKIE_NAME, DEFAULT_SESSION_TTL };
