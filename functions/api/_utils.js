/**
 * functions/api/_utils.js
 * 共享安全工具聚合导出入口（拆分自原 794 行单文件，保持 100% 向后兼容导出）
 */

export {
  readTextWithLimit,
  formatQuotedEtag,
  isIfRangeSatisfied,
  validateAndNormalizeKey,
  isValidKeyByteLength,
  logStructured,
  normalizeIpForRateLimit,
  jsonResponse,
  withHeaders,
  isEtagMatch,
  isStrongEtagMatch,
} from './_utils/http.js';

export {
  timingSafeEqualStr,
  toBase64Url,
  fromBase64Url,
  isExactEtagMatch,
  computeShareKeyHash,
  signShareToken,
  verifyShareToken,
  hashSharePasscode,
  SHARE_AUTH_COOKIE_NAME,
  SHARE_AUTH_COOKIE_MAX_TTL,
  signShareAuthCookie,
  verifyShareAuthCookie,
  buildShareAuthCookie,
  SHARE_MAX_TOKEN_LENGTH,
  SHARE_DEFAULT_TTL_SECONDS,
  SHARE_MAX_TTL_SECONDS,
  SHARE_ID_RE,
  SHARE_HASH_RE,
} from './_utils/crypto.js';

export {
  SESSION_COOKIE_NAME,
  DEFAULT_SESSION_TTL,
  signSessionTokenWithDetails,
  signSessionToken,
  verifySessionTokenDetails,
  verifySessionToken,
  parseCookie,
  buildSessionCookie,
  buildClearSessionCookie,
} from './_utils/session.js';
