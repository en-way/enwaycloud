/**
 * functions/api/auth.js
 * 会话鉴权接口（完全不调用 R2，0 Class A 消耗）
 *
 * GET    /api/auth  → 轻量登录态探针（经 _middleware.js 校验通过后返回成功）
 * POST   /api/auth  → 校验密码并下发 HttpOnly HMAC-SHA256 会话 Cookie
 * DELETE /api/auth  → 清除会话 Cookie 安全登出
 */

import {
  jsonResponse,
  timingSafeEqualStr,
  signSessionToken,
  buildSessionCookie,
  buildClearSessionCookie,
  readTextWithLimit,
  DEFAULT_SESSION_TTL,
} from './_utils.js';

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
  // 剥离可能存在的 IPv6 zone ID（如 fe80::1%eth0）
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  // IPv4 或带端口 IPv4（如 1.2.3.4:8080）
  if (!ip.includes(':')) return ip;
  const ipv4PortMatch = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (ipv4PortMatch) return ipv4PortMatch[1];
  // IPv4-mapped IPv6 with dotted IPv4 tail (e.g. ::ffff:1.2.3.4 or 0:0:0:0:0:ffff:1.2.3.4)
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
  // IPv4-mapped IPv6 in hex form (e.g. ::ffff:c000:0280 or 0:0:0:0:0:ffff:c000:0280)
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

async function buildRateLimitKey(request, env, ip) {
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    rlEncoder.encode(`auth-rl-v1:${secret}:${ip}`)
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 16))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  // 必须使用当前真实请求 origin（归属 Cloudflare Zone/Pages 域名），否则 caches.default 会静默丢弃
  const u = new URL(request.url);
  u.pathname = `/__internal/rl/${hex}`;
  u.search = '';
  return new Request(u.toString(), { method: 'GET' });
}

async function readFailureState(cache, rlKey) {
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

async function writeFailureState(cache, rlKey, count, resetAt) {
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

async function recordAuthFailure(cache, rlKey, failState, env, emptyPassword = false) {
  const now = Date.now();
  const nextCount = (failState.resetAt > now ? failState.count : 0) + 1;
  const nextResetAt = failState.resetAt > now ? failState.resetAt : (now + AUTH_WINDOW_SECONDS * 1000);
  await writeFailureState(cache, rlKey, nextCount, nextResetAt);

  // 失败渐进延时，拉高暴力破解成本（测试环境可通过 DISABLE_AUTH_DELAY='true' 跳过等待）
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
  if (!env.DRIVE_PASSWORD) {
    if (env.ALLOW_PUBLIC_ACCESS === 'true') {
      return jsonResponse({ ok: true, publicMode: true, message: 'Public mode enabled' }, 200);
    }
    return jsonResponse({ error: 'Service Unavailable', message: '服务端尚未完成访问密码配置' }, 503);
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const rlKey = await buildRateLimitKey(request, env, getClientIp(request));
  const failState = await readFailureState(cache, rlKey);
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
    return await recordAuthFailure(cache, rlKey, failState, env, true);
  }

  const matched = await timingSafeEqualStr(password, env.DRIVE_PASSWORD);
  if (!matched) {
    return await recordAuthFailure(cache, rlKey, failState, env, false);
  }

  if (cache) {
    try {
      await cache.delete(rlKey);
    } catch (_) {}
  }

  const token = await signSessionToken(env, DEFAULT_SESSION_TTL);
  return jsonResponse(
    { ok: true, message: '登录成功' },
    200,
    { 'Set-Cookie': buildSessionCookie(token, request.url, DEFAULT_SESSION_TTL) }
  );
}

export async function onRequestDelete({ request }) {
  return jsonResponse(
    { ok: true, message: '已安全退出登录' },
    200,
    { 'Set-Cookie': buildClearSessionCookie(request.url) }
  );
}
