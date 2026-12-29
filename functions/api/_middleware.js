/**
 * functions/api/_middleware.js
 * 全局 API 鉴权与安全响应中间件，拦截所有 /api/* 请求
 *
 * 安全策略：
 *   1. Fail-Closed：未配置 DRIVE_PASSWORD 且未显式开启 ALLOW_PUBLIC_ACCESS='true' 时返回 503
 *   2. 会话校验：优先校验 HttpOnly HMAC-SHA256 Cookie (r2_session)；Authorization: Bearer 默认关闭，仅当 ENABLE_BEARER_AUTH='true' 时按需放行
 *   3. 彻底废除 URL ?auth= 查询参数传递明文密码
 *   4. 收窄 CORS：默认仅同源访问，仅当配置 env.ALLOWED_ORIGIN 且精确匹配时放行跨域
 *   5. 全量 API 出口统一附加安全响应头（弥补 Pages _headers 不覆盖 Functions 的边界）
 */

import {
  jsonResponse,
  withHeaders,
  timingSafeEqualStr,
  verifySessionTokenDetails,
  parseCookie,
  logStructured,
  SESSION_COOKIE_NAME,
} from './_utils.js';
import {
  getSessionCheck,
  upsertActiveSession,
  touchActiveSession,
  SESSION_TOUCH_INTERVAL_SECONDS,
} from './_d1.js';

function normalizeOrigin(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function getCorsHeaders(request, env) {
  const allowedOrigin = normalizeOrigin(env.ALLOWED_ORIGIN);
  const origin = request.headers.get('Origin');
  if (!allowedOrigin || !origin || origin !== allowedOrigin) {
    return {};
  }
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range, If-None-Match, If-Modified-Since, If-Match, If-Unmodified-Since, If-Range',
    'Access-Control-Expose-Headers': 'Content-Range, ETag, Content-Length, Content-Disposition, X-Request-Id, Retry-After',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function getRequestId(request) {
  const cfRay = (request.headers.get('CF-Ray') || '').trim();
  if (cfRay) return cfRay;
  const reqId = (request.headers.get('X-Request-Id') || '').trim();
  if (reqId) return reqId.slice(0, 64);
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '';
}

function applyFinalHeaders(response, corsHeaders, requestId = '') {
  const hasCors = Boolean(corsHeaders && Object.keys(corsHeaders).length > 0);
  const overrides = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cross-Origin-Resource-Policy': hasCors ? 'cross-origin' : 'same-origin',
    ...(requestId ? { 'X-Request-Id': requestId } : {}),
    ...(!response.headers.get('Content-Security-Policy')
      ? { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" }
      : {}),
    ...(hasCors ? corsHeaders : {}),
  };
  return withHeaders(response, overrides);
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const corsHeaders = getCorsHeaders(request, env);
  const requestId = getRequestId(request);
  if (context.data && typeof context.data === 'object') {
    context.data.requestId = requestId;
  } else {
    context.data = { requestId };
  }
  const method = request.method.toUpperCase();
  const url = new URL(request.url);

  // 处理 CORS 预检请求
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        ...(requestId ? { 'X-Request-Id': requestId } : {}),
        ...corsHeaders,
      },
    });
  }

  // 0. 同源 CSRF 纵深校验（保护所有修改型方法）
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    const origin = request.headers.get('Origin');
    const allowedOrigin = normalizeOrigin(env.ALLOWED_ORIGIN);
    if (origin) {
      if (origin !== url.origin && (!allowedOrigin || origin !== allowedOrigin)) {
        return applyFinalHeaders(
          jsonResponse({ error: 'Forbidden', message: '拒绝跨源修改请求' }, 403),
          corsHeaders,
          requestId
        );
      }
    } else {
      const secFetchSite = request.headers.get('Sec-Fetch-Site');
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return applyFinalHeaders(
          jsonResponse({ error: 'Forbidden', message: '拒绝跨站修改请求' }, 403),
          corsHeaders,
          requestId
        );
      }
    }
  }

  // 1. Fail-Closed 检查：未设置密码且未显式允许公开访问，拒绝服务
  if (!env.DRIVE_PASSWORD) {
    if (env.ALLOW_PUBLIC_ACCESS === 'true') {
      const response = await next();
      return applyFinalHeaders(response, corsHeaders, requestId);
    }
    return applyFinalHeaders(
      jsonResponse({ error: 'Service Unavailable', message: '服务端尚未完成访问密码配置' }, 503),
      corsHeaders,
      requestId
    );
  }

  // 2. 登录 (POST /api/auth) 与登出 (DELETE /api/auth) 端点直接交由 auth.js 处理；
  //    但 POST /api/auth?action=revokeAll（踢出全部设备）必须通过鉴权校验！
  const isRevokeAll = url.pathname === '/api/auth' && method === 'POST' && url.searchParams.get('action') === 'revokeAll';
  if (url.pathname === '/api/auth' && ((method === 'POST' && !isRevokeAll) || method === 'DELETE')) {
    const response = await next();
    return applyFinalHeaders(response, corsHeaders, requestId);
  }

  // 3. 校验 HttpOnly v2 会话 Cookie + D1 强一致撤销/版本校验
  let isAuthenticated = false;
  let sessionDetails = null;

  const sessionToken = parseCookie(request, SESSION_COOKIE_NAME);
  if (sessionToken) {
    const details = await verifySessionTokenDetails(sessionToken, env);
    if (details.ok) {
      if (env.DB) {
        try {
          const check = await getSessionCheck(env.DB, details.jti);
          if (!check.revoked && details.ver === check.sessionVersion) {
            isAuthenticated = true;
            sessionDetails = details;
            const nowSec = Math.floor(Date.now() / 1000);
            let bgTask = null;
            if (!check.hasSessionRow) {
              bgTask = upsertActiveSession(env.DB, {
                jti: details.jti,
                sessionVersion: details.ver,
                expiresAt: details.exp,
                request,
                ignoreConflict: true,
              }).catch(() => {});
            } else if (check.lastSeenAt === null || (nowSec - check.lastSeenAt) >= SESSION_TOUCH_INTERVAL_SECONDS) {
              bgTask = touchActiveSession(env.DB, details.jti, request).catch(() => {});
            }
            if (bgTask && typeof context.waitUntil === 'function') {
              context.waitUntil(bgTask);
            }
          }
        } catch (err) {
          logStructured('error', 'auth.session_check_failed', {
            requestId,
            error: err instanceof Error ? err.message : String(err),
          });
          return applyFinalHeaders(
            jsonResponse({ error: 'Service Unavailable', message: '会话状态校验暂时不可用，请稍后重试' }, 503),
            corsHeaders,
            requestId
          );
        }
      } else {
        isAuthenticated = true;
        sessionDetails = details;
      }
    }
  }

  if (!isAuthenticated && env.ENABLE_BEARER_AUTH === 'true') {
    const authHeader = request.headers.get('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const bearerPwd = authHeader.slice(7).trim();
      if (bearerPwd) {
        isAuthenticated = await timingSafeEqualStr(bearerPwd, env.DRIVE_PASSWORD);
      }
    }
  }

  if (!isAuthenticated) {
    return applyFinalHeaders(
      jsonResponse({ error: 'Unauthorized', message: '未登录或会话已过期，请重新验证' }, 401),
      corsHeaders,
      requestId
    );
  }

  if (sessionDetails) {
    context.data.session = sessionDetails;
  }

  // 4. 鉴权通过，放行下游 Handler 并统一附加安全响应头
  const response = await next();
  return applyFinalHeaders(response, corsHeaders, requestId);
}
