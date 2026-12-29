/**
 * functions/api/meta.js
 * D1 空间管理扩展 API（受 _middleware.js 会话鉴权与同源 CSRF 保护）
 *
 * GET    /api/meta?action=audit[&limit=100]  → 操作审计日志（最多 500 条 / 30 天）
 * DELETE /api/meta?action=audit              → 清空操作审计日志
 * GET    /api/meta?action=stars              → 文件星标与备注列表
 * PUT    /api/meta?action=star               → Body: { key, starred: boolean }
 * PUT    /api/meta?action=note               → Body: { key, note: string }
 * GET    /api/meta?action=indexStatus        → D1 对象索引状态
 * POST   /api/meta?action=syncR2             → Body: { cursor?, syncToken?, reset? } 分页同步 R2 → D1
 * GET    /api/meta?action=sessions           → 已登录设备/浏览器列表（掩码 IP + 地区 + 活跃时间）
 * DELETE /api/meta?action=session&jti=<jti>  → 踢出指定设备（踢出自己时同时清 Cookie）
 * POST   /api/meta?action=revokeOthers       → 下线除当前设备外的全部活跃会话
 */

import {
  validateAndNormalizeKey,
  jsonResponse,
  readTextWithLimit,
  logStructured,
  toBase64Url,
  signSessionTokenWithDetails,
  buildSessionCookie,
  buildClearSessionCookie,
  DEFAULT_SESSION_TTL,
} from './_utils.js';
import {
  listAuditLogs,
  clearAuditLogs,
  recordAuditLog,
  listFileMeta,
  setFileStar,
  setFileNote,
  getObjectIndexMeta,
  upsertIndexedObjectsBatch,
  deleteOrphanIndexedObjects,
  markObjectIndexState,
  setIndexSyncStartedAt,
  getIndexSyncStartedAt,
  getCurrentSessionVersion,
  listActiveSessions,
  upsertActiveSession,
  revokeSingleActiveSession,
  bumpSessionVersionAtomic,
  SESSION_JTI_RE,
  MAX_FILE_NOTE_LENGTH,
} from './_d1.js';

const MAX_JSON_BODY_BYTES = 16 * 1024;
const SYNC_MAX_PAGES_PER_CALL = 5; // 每轮最多 5 次 R2 list（5,000 对象），严守 Workers Free 50 子请求上限

async function readJsonBody(request) {
  const cl = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(cl) && cl > MAX_JSON_BODY_BYTES) {
    return { ok: false, status: 413, error: '请求体过大' };
  }
  const readRes = await readTextWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!readRes.ok) {
    return { ok: false, status: readRes.reason === 'too_large' ? 413 : 400, error: '请求体读取失败' };
  }
  if (!readRes.text.trim()) {
    return { ok: true, body: {} };
  }
  try {
    const parsed = JSON.parse(readRes.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: '请求体必须为 JSON 对象' };
    }
    return { ok: true, body: parsed };
  } catch (_) {
    return { ok: false, status: 400, error: '请求体必须为有效 JSON' };
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const requestId = context?.data?.requestId || '';
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const action = (url.searchParams.get('action') || '').trim();

  if (!env.DB) {
    return jsonResponse({ error: 'D1 数据库绑定 (DB) 未配置' }, 503);
  }

  try {
    // 1. 操作审计日志
    if (action === 'audit') {
      if (method === 'GET') {
        const limit = parseInt(url.searchParams.get('limit') || '100', 10) || 100;
        const logs = await listAuditLogs(env.DB, limit);
        return jsonResponse({ logs, count: logs.length });
      }
      if (method === 'DELETE') {
        const deletedCount = await clearAuditLogs(env.DB);
        recordAuditLog(context, env, request, { action: 'audit.cleared', detail: `清空日志 ${deletedCount} 条` });
        return jsonResponse({ success: true, deletedCount });
      }
      return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'GET, DELETE' });
    }

    // 2. 文件星标与备注列表
    if (action === 'stars') {
      if (method !== 'GET') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'GET' });
      }
      const items = await listFileMeta(env.DB);
      const starredCount = items.filter(i => i.starred).length;
      return jsonResponse({ items, starredCount });
    }

    // 3. 切换星标
    if (action === 'star') {
      if (method !== 'PUT') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'PUT' });
      }
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const keyCheck = validateAndNormalizeKey(parsed.body.key, { allowDir: false });
      if (!keyCheck.ok) return jsonResponse({ error: keyCheck.error }, 400);
      const starred = Boolean(parsed.body.starred);
      const result = await setFileStar(env.DB, keyCheck.key, starred);
      return jsonResponse({ success: true, key: keyCheck.key, ...result });
    }

    // 4. 编辑文件备注
    if (action === 'note') {
      if (method !== 'PUT') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'PUT' });
      }
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const keyCheck = validateAndNormalizeKey(parsed.body.key, { allowDir: false });
      if (!keyCheck.ok) return jsonResponse({ error: keyCheck.error }, 400);
      if (parsed.body.note !== undefined && parsed.body.note !== null && typeof parsed.body.note !== 'string') {
        return jsonResponse({ error: '备注必须为字符串' }, 400);
      }
      const noteText = String(parsed.body.note || '').trim();
      if (noteText.length > MAX_FILE_NOTE_LENGTH) {
        return jsonResponse({ error: `备注长度不能超过 ${MAX_FILE_NOTE_LENGTH} 个字符` }, 400);
      }
      const result = await setFileNote(env.DB, keyCheck.key, noteText);
      return jsonResponse({ success: true, key: keyCheck.key, ...result });
    }

    // 5. D1 索引状态查询
    if (action === 'indexStatus') {
      if (method !== 'GET') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'GET' });
      }
      const status = await getObjectIndexMeta(env.DB);
      return jsonResponse(status);
    }

    // 6. 分页同步 R2 → D1 objects 索引（使用 syncToken 标记法，完成后再删除不存在的孤儿行，防止中途闪空）
    if (action === 'syncR2') {
      if (method !== 'POST') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'POST' });
      }
      if (!env.R2_BUCKET) {
        return jsonResponse({ error: 'R2_BUCKET 绑定未配置' }, 500);
      }
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const rawCursor = parsed.body.cursor;
      if (rawCursor !== undefined && rawCursor !== null && (typeof rawCursor !== 'string' || rawCursor.length > 1024)) {
        return jsonResponse({ error: '无效的分页游标' }, 400);
      }
      const cursorIn = (typeof rawCursor === 'string' && rawCursor) ? rawCursor : undefined;
      const hasValidSyncToken = typeof parsed.body.syncToken === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(parsed.body.syncToken);
      if (cursorIn && !hasValidSyncToken) {
        return jsonResponse({ error: '分页同步缺少有效的 syncToken' }, 400);
      }
      const syncToken = hasValidSyncToken
        ? parsed.body.syncToken
        : toBase64Url(crypto.getRandomValues(new Uint8Array(12)));

      if (!cursorIn) {
        await setIndexSyncStartedAt(env.DB, Math.floor(Date.now() / 1000) - 60);
      }

      let cursor = cursorIn;
      let scannedCount = 0;
      let truncated = false;
      for (let page = 0; page < SYNC_MAX_PAGES_PER_CALL; page++) {
        const listed = await env.R2_BUCKET.list({ cursor, limit: 1000 });
        const objs = listed.objects || [];
        if (objs.length > 0) {
          await upsertIndexedObjectsBatch(env.DB, objs, syncToken);
          scannedCount += objs.length;
        }
        if (listed.truncated && listed.cursor) {
          cursor = listed.cursor;
          truncated = true;
        } else {
          truncated = false;
          cursor = null;
          break;
        }
      }

      let removedCount = 0;
      if (!truncated) {
        const nowSec = Math.floor(Date.now() / 1000);
        const startedAt = await getIndexSyncStartedAt(env.DB).catch(() => 0);
        const safeBeforeIso = new Date(((startedAt > 0 ? startedAt : (nowSec - 60))) * 1000).toISOString();
        removedCount = await deleteOrphanIndexedObjects(env.DB, syncToken, safeBeforeIso);
        await markObjectIndexState(env.DB, { complete: true, syncedAt: nowSec });
        recordAuditLog(context, env, request, {
          action: 'index.synced',
          detail: `同步完成（本批 ${scannedCount}，清理孤儿 ${removedCount}）`,
        });
      }

      const meta = await getObjectIndexMeta(env.DB);
      return jsonResponse({
        success: true,
        done: !truncated,
        syncToken,
        cursor: truncated ? cursor : null,
        scannedCount,
        removedCount,
        objectCount: meta.objectCount,
        totalSize: meta.totalSize,
      });
    }

    // 7. 已登录设备/浏览器会话列表
    if (action === 'sessions') {
      if (method !== 'GET') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'GET' });
      }
      const currentJti = context?.data?.session?.jti || '';
      const sessionVersion = context?.data?.session?.ver || await getCurrentSessionVersion(env.DB);
      const sessions = await listActiveSessions(env.DB, currentJti, sessionVersion, 50);
      return jsonResponse({ sessions, count: sessions.length, sessionVersion });
    }

    // 8. 踢出单台指定设备
    if (action === 'session') {
      if (method !== 'DELETE') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'DELETE' });
      }
      const targetJti = (url.searchParams.get('jti') || '').trim();
      if (!SESSION_JTI_RE.test(targetJti)) {
        return jsonResponse({ error: '无效的会话标识' }, 400);
      }
      const result = await revokeSingleActiveSession(env.DB, targetJti);
      if (!result.found) {
        return jsonResponse({ error: '未找到该设备会话记录或已过期' }, 404);
      }
      const currentJti = context?.data?.session?.jti || '';
      const isCurrent = Boolean(currentJti && targetJti === currentJti);
      recordAuditLog(context, env, request, {
        action: 'auth.session_kicked',
        detail: isCurrent ? '踢出当前设备会话' : `下线设备 ${targetJti.slice(0, 8)}`,
      });
      return jsonResponse(
        { success: true, jti: targetJti, isCurrent, alreadyRevoked: Boolean(result.alreadyRevoked) },
        200,
        isCurrent ? { 'Set-Cookie': buildClearSessionCookie(request.url) } : {}
      );
    }

    // 9. 下线除当前设备外的全部活跃会话（原子递增 session_version + 为当前设备无缝换发新 Cookie）
    if (action === 'revokeOthers') {
      if (method !== 'POST') {
        return jsonResponse({ error: `不支持的请求方法: ${method}` }, 405, { Allow: 'POST' });
      }
      const currentJti = context?.data?.session?.jti || '';
      if (!currentJti) {
        return jsonResponse({ error: '当前会话不支持保留，请使用下线全部设备' }, 400);
      }
      const { sessionVersion: nextVer, revokedCount, currentCreatedAt } = await bumpSessionVersionAtomic(env.DB, currentJti);
      const nextSession = await signSessionTokenWithDetails(env, DEFAULT_SESSION_TTL, nextVer);
      await upsertActiveSession(env.DB, {
        jti: nextSession.jti,
        sessionVersion: nextSession.ver,
        expiresAt: nextSession.exp,
        request,
        createdAt: currentCreatedAt,
      });
      recordAuditLog(context, env, request, {
        action: 'auth.revoke_others',
        detail: `下线其他设备 ${revokedCount} 台（会话版本升至 v${nextVer}）`,
      });
      return jsonResponse(
        { success: true, revokedCount, sessionVersion: nextVer },
        200,
        { 'Set-Cookie': buildSessionCookie(nextSession.token, request.url, DEFAULT_SESSION_TTL) }
      );
    }

    return jsonResponse({ error: `未知的 action: ${action}` }, 400);
  } catch (err) {
    logStructured('error', 'meta.request_failed', {
      requestId,
      action,
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse({ error: '空间管理操作失败，请稍后重试' }, 500);
  }
}
