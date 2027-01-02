/**
 * functions/api/_d1/common.js
 * D1 数据层公共工具：时间、分块上限、安全副作用执行、LIKE 转义、IP 哈希与路径层级解析
 */

import { logStructured, normalizeIpForRateLimit } from '../_utils.js';

const encoder = new TextEncoder();

export const SQL_CHUNK_SIZE = 50; // 严格低于 D1 单条 SQL 100 绑定参数上限
export const SHARE_PASSCODE_RE = /^[A-Za-z0-9]{4,6}$/;
export const MAX_FILE_NOTE_LENGTH = 500;
export const VFS_BLOB_PREFIX = '__vfs__/blobs/';
export const DEDUP_MAX_BYTES = 50 * 1024 * 1024; // 50 MB 自动 SHA-256 秒传去重上限
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export function escapeSqlLike(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

export function hexFromBytes(bytes) {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export function nextPrefixUpperBound(prefix) {
  if (!prefix) return '';
  if (prefix.endsWith('/')) {
    return `${prefix.slice(0, -1)}0`; // ASCII '/' (0x2F) + 1 = '0' (0x30)，在 SQLite BINARY UTF-8 排序下严格精确
  }
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  if (lastCode < 0x7f) {
    return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
  }
  return `${prefix}\u{10FFFF}`;
}

/**
 * 解析 VFS 逻辑路径的父目录前缀、节点名称及所有上级祖先目录
 * 例：'a/b/c.txt' -> { isDir: false, parentPrefix: 'a/b/', name: 'c.txt', ancestors: ['a/', 'a/b/'] }
 * 例：'a/b/'      -> { isDir: true,  parentPrefix: 'a/',   name: 'b',     ancestors: ['a/'] }
 */
export function parseKeyHierarchy(key) {
  const raw = String(key || '');
  const isDir = raw.endsWith('/');
  const clean = isDir ? raw.slice(0, -1) : raw;
  if (!clean) {
    return { isDir, parentPrefix: '', name: '', ancestors: [] };
  }
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) {
    return { isDir, parentPrefix: '', name: '', ancestors: [] };
  }
  const name = parts[parts.length - 1];
  const parentPrefix = parts.length > 1 ? `${parts.slice(0, -1).join('/')}/` : '';
  const ancestors = [];
  let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc += `${parts[i]}/`;
    ancestors.push(acc);
  }
  return { isDir, parentPrefix, name, ancestors };
}

/**
 * 生成唯一不可变物理 R2 Blob Key，彻底杜绝并发删除与重写同一 Key 的 ABA 竞态
 */
export function generatePhysicalBlobKey(sha256 = null) {
  const uuid = crypto.randomUUID().replace(/-/g, '');
  if (sha256 && SHA256_HEX_RE.test(sha256)) {
    return `${VFS_BLOB_PREFIX}s_${sha256.slice(0, 16)}_${uuid.slice(0, 12)}`;
  }
  return `${VFS_BLOB_PREFIX}u_${uuid}`;
}

/**
 * 统一执行非索引类 D1 副作用，失败时输出结构化 warn 日志而非静默吞错
 */
export async function runD1SideEffect(requestId, label, fn) {
  try {
    return await fn();
  } catch (err) {
    logStructured('warn', 'd1.side_effect_failed', {
      requestId: requestId || '',
      label,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function hashIpOrRateKey(scope, ip, env) {
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`d1-rl-v1:${secret}:${scope}:${ip || 'unknown'}`)
  );
  return hexFromBytes(new Uint8Array(digest).slice(0, 16));
}

export async function hashClientIp(request, env) {
  const cfIp = (request?.headers?.get('CF-Connecting-IP') || '').trim();
  const xff = (request?.headers?.get('X-Forwarded-For') || '').split(',')[0].trim();
  const ip = normalizeIpForRateLimit(cfIp || xff || 'unknown');
  const secret = (env && (env.SESSION_SECRET || env.DRIVE_PASSWORD)) || 'enwaycloud';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`d1-ip-v1:${secret}:${ip}`)
  );
  return hexFromBytes(new Uint8Array(digest).slice(0, 6));
}
