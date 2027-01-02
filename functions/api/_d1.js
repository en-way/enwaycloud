/**
 * functions/api/_d1.js
 * Cloudflare D1 (enwaycloud-db) 统一数据访问聚合入口（拆分自原 798 行单文件，保持 100% 向后兼容导出）
 */

export {
  SQL_CHUNK_SIZE,
  SHARE_PASSCODE_RE,
  MAX_FILE_NOTE_LENGTH,
  VFS_BLOB_PREFIX,
  DEDUP_MAX_BYTES,
  SHA256_HEX_RE,
  nowSec,
  escapeSqlLike,
  hexFromBytes,
  nextPrefixUpperBound,
  parseKeyHierarchy,
  generatePhysicalBlobKey,
  runD1SideEffect,
  hashIpOrRateKey,
  hashClientIp,
} from './_d1/common.js';

export {
  SESSION_JTI_RE,
  SESSION_TOUCH_INTERVAL_SECONDS,
  parseUserAgentInfo,
  maskClientIp,
  getClientLocation,
  getCurrentSessionVersion,
  getSessionCheck,
  upsertActiveSession,
  touchActiveSession,
  listActiveSessions,
  revokeSessionJti,
  revokeSingleActiveSession,
  bumpSessionVersionAtomic,
  bumpSessionVersion,
  readRateLimit,
  incrementRateLimit,
  clearRateLimit,
} from './_d1/sessions.js';

export {
  revokeSharesByKeys,
  revokeSharesByPrefixes,
  listFileMeta,
  setFileStar,
  setFileNote,
  moveFileMeta,
  deleteFileMeta,
  recordAuditLog,
  listAuditLogs,
  clearAuditLogs,
} from './_d1/meta.js';

export {
  markObjectIndexState,
  runD1IndexWrite,
  getObjectIndexMeta,
  getIndexedObjectForShare,
  upsertIndexedObject,
  upsertIndexedObjectsBatch,
  setIndexSyncStartedAt,
  getIndexSyncStartedAt,
  deleteOrphanIndexedObjects,
  deleteIndexedObjects,
  moveIndexedObjects,
  queryAllIndexedObjects,
  queryIndexedDir,
  normalizeSearchTypeFilter,
  searchIndexedObjects,
} from './_d1/objects.js';

export {
  isVfsReady,
  buildAncestorDirStatements,
  resolveVfsObject,
  gcUnreferencedBlobs,
  vfsInstantUpload,
  vfsCommitFile,
  vfsMkdir,
  vfsIsDirEmpty,
  vfsDeleteNodes,
  vfsMoveNodes,
  vfsListDir,
  vfsListAll,
  vfsListRecursive,
  vfsRegisterMultipart,
  vfsLookupMultipart,
  vfsDeleteMultipart,
  vfsCleanupExpiredMultiparts,
  vfsReconcileRefCounts,
  vfsGetActiveBlobR2Keys,
  vfsGetActiveMultipartR2Keys,
  vfsPurgeZeroRefBlobs,
  vfsAdoptLegacyObjects,
} from './_d1/vfs.js';
