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
  DEFAULT_SESSION_TTL,
} from './_utils.js';

const MAX_AUTH_FAILURES = 8;
const AUTH_WINDOW_SECONDS = 300; // 5 分钟滑动锁定窗口

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff && xff.trim()) return xff.split(',')[0].trim() || 'unknown';
  return 'unknown';
}

function buildRateLimitKey(ip) {
  return new Request(`https://rate-limit.internal/auth-fail/${encodeURIComponent(ip)}`, {
    method: 'GET',
  });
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

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DRIVE_PASSWORD) {
    if (env.ALLOW_PUBLIC_ACCESS === 'true') {
      return jsonResponse({ ok: true, publicMode: true, message: 'Public mode enabled' }, 200);
    }
    return jsonResponse({ error: 'Service Unavailable', message: '服务端尚未完成访问密码配置' }, 503);
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const rlKey = buildRateLimitKey(getClientIp(request));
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

  let body = null;
  try {
    body = await request.json();
  } catch (_) {
    return jsonResponse({ error: 'Bad Request', message: '请求体必须为有效 JSON' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Bad Request', message: '请求体必须为 JSON 对象' }, 400);
  }

  const password = typeof body.password === 'string' ? body.password : '';
  if (!password) {
    return jsonResponse({ error: 'Unauthorized', message: '请输入访问密码' }, 401);
  }

  const matched = await timingSafeEqualStr(password, env.DRIVE_PASSWORD);
  if (!matched) {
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

    return jsonResponse({ error: 'Unauthorized', message: '密码错误，请重新输入' }, 401);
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
