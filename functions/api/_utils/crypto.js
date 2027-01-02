/**
 * functions/api/_utils/crypto.js
 * 密码学与分享令牌工具：常量时间比对、Base64Url、HMAC 密钥派生、分享令牌签发/验签与提取码哈希
 */

import { validateAndNormalizeKey } from './http.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
export const SHARE_MAX_TOKEN_LENGTH = 4096;
export const SHARE_DEFAULT_TTL_SECONDS = 24 * 60 * 60;
export const SHARE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const SHARE_HASH_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * 基于 SHA-256 摘要的常量时间字符串比对，防止时序侧信道攻击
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

export async function getHmacKey(env) {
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

export async function getShareHmacKey(env) {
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

/**
 * 计算 (object_key, normalizedEtag) 的 128-bit SHA-256 绑定摘要（用于 v3 隐私分享令牌）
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
 * 签发带过期时间、随机 jti 与 (key, ETag) 哈希绑定的 v3 隐私分享令牌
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
 * 严格校验分享令牌（支持 v3 隐私令牌与向后兼容 v2 令牌；拒绝旧版无状态 v1）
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
 * 使用独立分享域密钥与每链接随机盐计算提取码 HMAC-SHA256 摘要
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

export const SHARE_AUTH_COOKIE_NAME = 'r2_share_auth';
export const SHARE_AUTH_COOKIE_MAX_TTL = 3600; // 最长 1 小时

/**
 * 签发绑定单个 shareId 的文件夹分享提取码短效验证令牌（独立域 share-auth-v1）
 */
export async function signShareAuthCookie(shareId, env, ttlSeconds = SHARE_AUTH_COOKIE_MAX_TTL) {
  if (!SHARE_ID_RE.test(String(shareId || ''))) {
    throw new Error('Invalid shareId for share auth cookie');
  }
  const safeTtl = Math.max(60, Math.min(SHARE_AUTH_COOKIE_MAX_TTL, Math.floor(Number(ttlSeconds) || SHARE_AUTH_COOKIE_MAX_TTL)));
  const exp = Math.floor(Date.now() / 1000) + safeTtl;
  const payload = JSON.stringify({ v: 1, p: 'share_auth', j: shareId, exp });
  const payloadB64 = toBase64Url(encoder.encode(payload));
  const hmacKey = await getShareHmacKey(env);
  const sigBuffer = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(`share-auth-v1:${payloadB64}`));
  const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
  return { cookieValue: `${payloadB64}.${sigB64}`, exp, maxAge: safeTtl };
}

/**
 * 严格校验文件夹分享提取码验证 Cookie（强制比对 expectedShareId，防跨链接复用）
 */
export async function verifyShareAuthCookie(cookieValue, expectedShareId, env) {
  if (!cookieValue || typeof cookieValue !== 'string' || cookieValue.length > 512) return false;
  if (!expectedShareId || !SHARE_ID_RE.test(String(expectedShareId))) return false;
  const parts = cookieValue.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64 || !BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64) || sigB64.length !== 43) {
    return false;
  }
  try {
    const hmacKey = await getShareHmacKey(env);
    const sigBytes = fromBase64Url(sigB64);
    if (sigBytes.length !== 32 || toBase64Url(sigBytes) !== sigB64) return false;
    const valid = await crypto.subtle.verify('HMAC', hmacKey, sigBytes, encoder.encode(`share-auth-v1:${payloadB64}`));
    if (!valid) return false;
    const payloadBytes = fromBase64Url(payloadB64);
    if (toBase64Url(payloadBytes) !== payloadB64) return false;
    const payload = JSON.parse(decoder.decode(payloadBytes));
    if (
      !payload
      || payload.v !== 1
      || payload.p !== 'share_auth'
      || payload.j !== expectedShareId
      || typeof payload.exp !== 'number'
      || !Number.isFinite(payload.exp)
    ) {
      return false;
    }
    return payload.exp > Math.floor(Date.now() / 1000);
  } catch (_) {
    return false;
  }
}

/**
 * 构造严格绑定 Path=/s/<token> 的 HttpOnly SameSite=Lax 提取码验证 Cookie
 */
export function buildShareAuthCookie(cookieValue, rawToken, requestUrl, maxAge = SHARE_AUTH_COOKIE_MAX_TTL) {
  const isHttps = new URL(requestUrl).protocol === 'https:';
  const safeToken = String(rawToken || '').replace(/[^A-Za-z0-9._-]/g, '');
  const parts = [
    `${SHARE_AUTH_COOKIE_NAME}=${encodeURIComponent(cookieValue)}`,
    `Path=/s/${safeToken}`,
    `Max-Age=${Math.max(0, Math.floor(Number(maxAge) || 0))}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

