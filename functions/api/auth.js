/**
 * functions/api/auth.js
 * 会话鉴权接口（0 R2 开销；启用 D1 全网强一致限流、真登出与一键下线全部设备）
 *
 * GET    /api/auth                  → 轻量登录态探针
 * POST   /api/auth                  → 校验密码并下发 HttpOnly HMAC-SHA256 v2 会话 Cookie
 * POST   /api/auth?action=revokeAll → 递增全局 session_version，立即踢下线全部已登录设备
 * DELETE /api/auth                  → 撤销当前会话 jti 并清除会话 Cookie
 */

import {
  jsonResponse,
  timingSafeEqualStr,
  signSessionTokenWithDetails,
  verifySessionTokenDetails,
  parseCookie,
  buildSessionCookie,
  buildClearSessionCookie,
  readTextWithLimit,
  DEFAULT_SESSION_TTL,
  SESSION_COOKIE_NAME,
} from './_utils.js';
import {
  getCurrentSessionVersion,
  bumpSessionVersion,
  revokeSessionJti,
  upsertActiveSession,
  hashIpOrRateKey,
  readRateLimit,
  incrementRateLimit,
  clearRateLimit,
  recordAuditLog,
} from './_d1.js';

const MAX_AUTH_FAILURES = 8;
const AUTH_WINDOW_SECONDS = 300; // 5 分钟滑动锁定窗口
const MAX_AUTH_BODY_BYTES = 4096; // 登录 JSON 请求体硬上限 4 KB，防未鉴权内存/CPU DoS
const rlEncoder = new TextEncoder();

/**
 * 将 IPv6 归一化为 /64 前缀，防止攻击者轮换接口标识绕过限流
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

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp && cfIp.trim()) return normalizeIpForRateLimit(cfIp);
  const xff = request.headers.get('X-Forwarded-For');
  if (xff && xff.trim()) return normalizeIpForRateLimit(xff.split(',')[0]);
  return 'unknown';
}

async function buildCacheRateLimitKey(request, env, ip) {
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    rlEncoder.encode(`auth-rl-v1:${secret}:${ip}`)
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 16))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  const u = new URL(request.url);
  u.pathname = `/__internal/rl/${hex}`;
  u.search = '';
  return new Request(u.toString(), { method: 'GET' });
}

async function readCacheFailureState(cache, rlKey) {
  if (!cache) return { count: 0, resetAt: 0 };
  try {
    const cached = await cache.match(rlKey);
    if (!cached) return { count: 0, resetAt: 0 };
    const data = await cached.json();
    if (data && Number.isInteger(data.count) && typeof data.resetAt === 'number' && data.resetAt > Date.now()) {
      return { count: data.count, resetAt: data.resetAt };
    }
  } catch (_) {}
  return { count: 0, resetAt: 0 };
}

async function writeCacheFailureState(cache, rlKey, count, resetAt) {
  if (!cache) return;
  try {
    const remainingSec = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
    await cache.put(
      rlKey,
      new Response(JSON.stringify({ count, resetAt }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${remainingSec}`,
        },
      })
    );
  } catch (_) {}
}

export async function onRequestGet({ env }) {
  const publicMode = !env.DRIVE_PASSWORD && env.ALLOW_PUBLIC_ACCESS === 'true';
  return jsonResponse({ ok: true, publicMode, message: 'Authenticated' }, 200);
}

async function recordAuthFailure(context, request, env, cache, rlCacheKey, d1RateKey, failState, emptyPassword = false) {
  let nextCount;
  let nextResetAt;
  if (env.DB) {
    const updated = await incrementRateLimit(env.DB, d1RateKey, AUTH_WINDOW_SECONDS).catch(() => null);
    if (updated) {
      nextCount = updated.count;
      nextResetAt = updated.resetAt;
    }
  }
  if (nextCount === undefined) {
    const now = Date.now();
    nextCount = (failState.resetAt > now ? failState.count : 0) + 1;
    nextResetAt = failState.resetAt > now ? failState.resetAt : (now + AUTH_WINDOW_SECONDS * 1000);
    await writeCacheFailureState(cache, rlCacheKey, nextCount, nextResetAt);
  }

  recordAuditLog(context, env, request, {
    action: 'auth.login_fail',
    detail: emptyPassword ? '空密码' : `失败次数 ${nextCount}/${MAX_AUTH_FAILURES}`,
  });

  if (env.DISABLE_AUTH_DELAY !== 'true') {
    const delayMs = Math.min(1200, nextCount * 150);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }

  if (nextCount >= MAX_AUTH_FAILURES) {
    const retryAfter = Math.max(1, Math.ceil((nextResetAt - Date.now()) / 1000));
    const mins = Math.max(1, Math.ceil(retryAfter / 60));
    return jsonResponse(
      {
        error: 'Too Many Requests',
        message: `登录失败次数过多，请 ${mins} 分钟后再试`,
        retryAfter,
      },
      429,
      { 'Retry-After': String(retryAfter) }
    );
  }

  return jsonResponse(
    { error: 'Unauthorized', message: emptyPassword ? '请输入访问密码' : '密码错误，请重新输入' },
    401
  );
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  // 一键下线全部设备（已经过 _middleware.js 会话鉴权保护）
  if (url.searchParams.get('action') === 'revokeAll') {
    if (!env.DB) {
      return jsonResponse({ error: 'D1 数据库绑定 (DB) 未配置' }, 503);
    }
    try {
      const nextVer = await bumpSessionVersion(env.DB);
      recordAuditLog(context, env, request, {
        action: 'auth.revoke_all',
        detail: `会话版本升至 v${nextVer}`,
      });
      return jsonResponse(
        { ok: true, sessionVersion: nextVer, message: '已下线全部设备，请重新登录' },
        200,
        { 'Set-Cookie': buildClearSessionCookie(request.url) }
      );
    } catch (_) {
      return jsonResponse({ error: '操作失败，请稍后重试' }, 500);
    }
  }

  if (!env.DRIVE_PASSWORD) {
    if (env.ALLOW_PUBLIC_ACCESS === 'true') {
      return jsonResponse({ ok: true, publicMode: true, message: 'Public mode enabled' }, 200);
    }
    return jsonResponse({ error: 'Service Unavailable', message: '服务端尚未完成访问密码配置' }, 503);
  }

  const clientIp = getClientIp(request);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const rlCacheKey = env.DB ? null : await buildCacheRateLimitKey(request, env, clientIp);
  const d1RateKey = env.DB ? await hashIpOrRateKey('auth', clientIp, env) : null;

  let failState = { count: 0, resetAt: 0 };
  if (env.DB) {
    failState = await readRateLimit(env.DB, d1RateKey).catch(() => ({ count: 0, resetAt: 0 }));
  } else {
    failState = await readCacheFailureState(cache, rlCacheKey);
  }

  if (failState.count >= MAX_AUTH_FAILURES && failState.resetAt > Date.now()) {
    const retryAfter = Math.max(1, Math.ceil((failState.resetAt - Date.now()) / 1000));
    const mins = Math.max(1, Math.ceil(retryAfter / 60));
    return jsonResponse(
      {
        error: 'Too Many Requests',
        message: `登录失败次数过多，请 ${mins} 分钟后再试`,
        retryAfter,
      },
      429,
      { 'Retry-After': String(retryAfter) }
    );
  }

  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_AUTH_BODY_BYTES) {
    return jsonResponse({ error: 'Payload Too Large', message: '登录请求体过大' }, 413);
  }

  const bodyRead = await readTextWithLimit(request, MAX_AUTH_BODY_BYTES);
  if (!bodyRead.ok) {
    if (bodyRead.reason === 'too_large') {
      return jsonResponse({ error: 'Payload Too Large', message: '登录请求体过大' }, 413);
    }
    return jsonResponse({
      error: 'Bad Request',
      message: bodyRead.reason === 'invalid_utf8' ? '请求体不是有效的 UTF-8 编码' : '读取请求体失败',
    }, 400);
  }

  let body = null;
  try {
    body = JSON.parse(bodyRead.text);
  } catch (_) {
    return jsonResponse({ error: 'Bad Request', message: '请求体必须为有效 JSON' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Bad Request', message: '请求体必须为 JSON 对象' }, 400);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  if (!password) {
    return await recordAuthFailure(context, request, env, cache, rlCacheKey, d1RateKey, failState, true);
  }

  const matched = await timingSafeEqualStr(password, env.DRIVE_PASSWORD);
  if (!matched) {
    return await recordAuthFailure(context, request, env, cache, rlCacheKey, d1RateKey, failState, false);
  }

  if (env.DB) {
    await clearRateLimit(env.DB, d1RateKey).catch(() => {});
  } else if (cache) {
    try { await cache.delete(rlCacheKey); } catch (_) {}
  }

  const sessionVersion = env.DB ? await getCurrentSessionVersion(env.DB).catch(() => 1) : 1;
  const { token, jti, ver, exp } = await signSessionTokenWithDetails(env, DEFAULT_SESSION_TTL, sessionVersion);
  if (env.DB) {
    await upsertActiveSession(env.DB, {
      jti,
      sessionVersion: ver,
      expiresAt: exp,
      request,
    }).catch(() => {});
  }
  recordAuditLog(context, env, request, { action: 'auth.login_ok', detail: '密码登录成功' });
  return jsonResponse(
    { ok: true, message: '登录成功' },
    200,
    { 'Set-Cookie': buildSessionCookie(token, request.url, DEFAULT_SESSION_TTL) }
  );
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  if (env.DB) {
    const sessionToken = parseCookie(request, SESSION_COOKIE_NAME);
    if (sessionToken) {
      const details = await verifySessionTokenDetails(sessionToken, env);
      if (details.ok) {
        await revokeSessionJti(env.DB, details.jti, details.exp).catch(() => {});
        recordAuditLog(context, env, request, { action: 'auth.logout', detail: '主动登出并撤销会话' });
      }
    }
  }
  return jsonResponse(
    { ok: true, message: '已安全退出登录' },
    200,
    { 'Set-Cookie': buildClearSessionCookie(request.url) }
  );
}
