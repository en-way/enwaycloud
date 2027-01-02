/**
 * functions/api/_utils/session.js
 * 登录会话令牌签发/验签与 HttpOnly Cookie 解析/构建工具
 */

import {
  BASE64URL_RE,
  SHARE_ID_RE,
  toBase64Url,
  fromBase64Url,
  getHmacKey,
} from './crypto.js';

export const SESSION_COOKIE_NAME = 'r2_session';
export const DEFAULT_SESSION_TTL = 7 * 24 * 60 * 60; // 7 天

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * 签发带过期时间、随机 jti 与 session_version 的 HMAC-SHA256 v2 会话令牌（并返回结构化元数据）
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
 */
export async function signSessionToken(env, ttlSeconds = DEFAULT_SESSION_TTL, sessionVersion = 1) {
  const { token } = await signSessionTokenWithDetails(env, ttlSeconds, sessionVersion);
  return token;
}

/**
 * 校验 HMAC-SHA256 v2 会话令牌并返回结构化载荷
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
 */
export async function verifySessionToken(token, env) {
  const details = await verifySessionTokenDetails(token, env);
  return details.ok;
}

/**
 * 解析请求中的指定 Cookie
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
