# ☁️ enwaycloud — 基于 Cloudflare Pages + R2 + D1 的轻量级网页云盘

一个运行在 Cloudflare 免费套餐上的个人网页云盘：无需独立服务器，前端采用零构建原生 ES Modules，并将文档与图片解码库全部自托管在 `public/vendor/` 下，配合全盘虚拟树、规范化 Edge Cache 与分片直传机制尽量压低 R2 操作额度消耗，并通过单个免费 Cloudflare D1 数据库（`enwaycloud-db`）托管可撤销、可统计的分享下载链接。

## ✨ 功能特性

- 📂 **目录浏览与虚拟树** — 面包屑导航、侧边栏目录树、零额外 Class A 消耗的文件夹递归统计（≤ 1,000 对象全盘模式）
- 📤 **文件夹上传、剪贴板粘贴与分片直传** — 工具栏「上传」下拉菜单与移动端 FAB 均支持选择文件夹（`webkitdirectory`）并完整保留相对路径；支持**递归拖拽整个目录**（自动循环读取 Chrome `readEntries` 每批 100 项）与 **`Ctrl+V` / `Cmd+V` 剪贴板粘贴即传**（无名截图自动按时间戳命名）；多文件并发队列（`MAX_CONCURRENT_FILES = 3`），文件 ≥ `20 MB` 自动启用 R2 Multipart 上传（`10 MB` 分块），支持中途取消与自动 `abortMultipart`
- 🔗 **D1 分享链接管理（严格模式 + 隐私令牌 + 次数上限 + 提取码）** — 签发带随机 `jti` 与 SHA-256 目标哈希的 `v: 3` HMAC-SHA256 隐私限时下载直链（URL 不含明文目录路径，100% 向后兼容旧版 `v: 2` 链接）并写入 D1 `share_links`；支持最大下载次数（`1` 阅后即焚 / `5` / `10` / 不限，同步原子防并发超发）与可选提取码（4–6 位盐值 HMAC 哈希 + 无脚本 `POST` 验证页 + 全局限流）；删除/覆盖/移动原文件时自动联动撤销旧分享并记录原因
- 🗄️ **D1 文件索引、收藏与操作日志** — `objects` 元数据索引突破 R2 1,000 对象上限（列表/搜索 0 Class A 消耗，首次空库自动回填，支持「同步 R2」处理控制台直传）；独立 `file_meta` 星标与备注（移动/重命名自动跟随）；`audit_logs` 自动保留最近 30 天 / 500 条关键操作记录
- 👁️ **多格式在线预览** — 图片相册（缩放/拖拽/旋转 + `heic-to` 本地解码与预取）、视频/音频 Range 流式播放、文本/代码阅读器（≤ `2 MB`）、PDF 按需流式预览（≤ `3 MB` 直取缓存，> `3 MB` 按 `512 KB` Range 切片，带高 DPR 像素上限）、Word（`.docx` 离线 Shadow DOM 净化、真实 `DOMParser` XML 校验、内联 CSS/转义清洗与全条目 ZIP 防炸弹）、Excel（`.xlsx`/`.xls` ZIP 防炸弹预检 + 工作表切换与检索）、ZIP 目录浏览与流式限额单文件提取（非 `.zip` 归档直接提示下载）
- 📦 **批量操作与文件夹打包** — 勾选多选支持移动、重命名（防覆盖与交叉互换校验）、递归原子删除（单次最多 1,000 项，支持非空文件夹）、以及浏览器端 `JSZip` STORE 模式打包下载（> `100 MB` 或 > `200` 文件弹窗确认，硬上限 `300 MB`）
- 🔐 **纵深安全防护** — Fail-Closed 默认拒绝（未设密码且未显式开启公开访问返回 `503`）、`HttpOnly + SameSite=Strict + Secure` 的 `v: 2` HMAC-SHA256 会话 Cookie（含 `jti` 与 `session_version`）、D1 **全网强一致登录与 Bearer 限流**、单事务原子化一键下线、SHA-256 常量时间比对、同源 CSRF 校验、严格路径校验、危险 MIME 强制 `attachment` + `sandbox; frame-ancestors 'none'` CSP、全站 `COOP: same-origin` / `frame-src 'none'` / HSTS / `nosniff` / `X-Frame-Options: DENY` / `X-Request-Id`
- 📱 **响应式体验与无障碍** — 桌面端列表/网格双视图与悬停快捷栏，移动端抽屉导航、FAB 与 Bottom Sheet 操作面板；WCAG 2.1 AA 对比度、全站弹窗焦点陷阱与焦点恢复、键盘全链路导航与失败内联重试

---

## 📁 目录结构

```text
.
├── public/                        # Cloudflare Pages 静态输出目录
│   ├── _headers                   # 静态资源安全响应头与缓存策略（注意：不覆盖 Functions 响应）
│   ├── index.html                 # 页面主体结构（零内联脚本）
│   ├── style.css                  # 原生 CSS 样式表（支持 prefers-reduced-motion）
│   ├── app.js                     # 前端入口协调、会话流、目录加载与快捷键
│   ├── js/
│   │   ├── config.js              # 全局常量、VENDOR_URLS、扩展名映射与工具函数
│   │   ├── state.js               # 全局状态、DOM 引用、弹窗滚动锁
│   │   ├── api.js                 # 同源 Cookie fetch、下载、Toast 与确认弹窗
│   │   ├── cache.js               # localStorage 虚拟树/目录缓存、版本化预览 LRU、乐观更新
│   │   ├── ui.js                  # 侧边栏、分类筛选、排序菜单、列表/网格渲染
│   │   ├── upload.js              # 上传队列、普通上传与 10 MB 并发分块上传（含断点续传）
│   │   ├── vendor-loader.js       # 自托管第三方库按需动态加载器
│   │   ├── actions.js             # 新建目录、批量删除、移动/重命名与移动弹窗
│   │   ├── actions/               # mobile.js / settings.js / share.js / share-manager.js / workspace.js / zip.js
│   │   ├── preview.js             # 预览弹窗主协调器
│   │   └── preview/               # docs.js / image.js / pdf.js / security.js / session.js
│   └── vendor/                    # 自托管第三方前端库（配 1 年 immutable 缓存，统一带 ?v=）
│       ├── docx-preview.min.js
│       ├── heic-to.min.js         # WASM HEIC 解码器
│       ├── jszip.min.js           # v3.10.1
│       ├── xlsx.full.min.js       # SheetJS v0.20.3
│       └── pdfjs/                 # PDF.js v3.11.174 (pdf.min.js + pdf.worker.min.js)
├── functions/
│   ├── s/
│   │   └── [token].js             # 公开只读单文件直链下载端点（严格 D1 校验、提取码 POST 验证、原子次数限额）
│   └── api/
│       ├── _middleware.js         # 全局 D1 会话撤销校验、活跃设备节流追踪、Fail-Closed、CSRF、CORS 与安全响应头
│       ├── _d1.js                 # D1 统一数据访问层（会话/活跃设备/全局限流/对象索引/星标备注/审计日志/分享联动）
│       ├── _utils.js              # 严格 Key 校验、域隔离 HMAC v2 会话/分享/提取码签名、Cookie、ETag 与结构化日志
│       ├── auth.js                # GET/POST/DELETE /api/auth（D1 全局限流、真登出、revokeAll 一键下线）
│       ├── files.js               # GET /api/files（D1 索引优先 0 Class A + ?q= 搜索 + 空库回填/降级 R2）
│       ├── file.js                # /api/file CRUD、Range 缓存与 D1 索引/分享联动
│       ├── meta.js                # /api/meta（已登录设备、审计日志、文件星标/备注、索引状态与分页同步 R2）
│       ├── share.js               # GET/POST/DELETE /api/share（D1 索引快路径签发、次数上限、提取码、撤销与清理）
│       └── _file/                 # batch.js / common.js / mime.js / multipart.js
├── migrations/
│   ├── 0001_shares.sql            # Cloudflare D1 share_links 表结构与索引
│   ├── 0002_d1_suite.sql          # PR #11 D1 扩展表（app_meta/revoked_sessions/auth_attempts/objects/file_meta/audit_logs）
│   └── 0003_active_sessions.sql   # PR #12 已登录设备/浏览器会话表（active_sessions，仅存掩码 IP 与地区）
├── tests/
│   ├── backend-api.test.mjs       # 零依赖 node:test 后端单元/安全测试
│   ├── d1-suite.test.mjs          # 零依赖 node:test D1 全套件测试（会话/限流/提取码/索引/收藏/日志）
│   ├── frontend-logic.test.mjs    # 零依赖 node:test 前端配置、上传、缓存、分享与空间管理测试
│   └── share-links.test.mjs       # 零依赖 node:test D1 严格模式分享链接与下载统计测试
├── wrangler.toml                  # Pages + R2 + D1 绑定配置（预览桶已隔离为 enwaycloud-preview）
└── README.md
```

---

## ⚙️ 环境变量与绑定配置

在 Cloudflare Dashboard → **Pages → Settings → Environment variables**（敏感项建议勾选 Encrypt / Secret）中配置以下变量：

| 名称 | 类型 | 必填 | 默认行为 | 说明 |
| --- | --- | :---: | --- | --- |
| `R2_BUCKET` | R2 绑定 | 是 | — | 存储桶绑定名称（生产：`enwaycloud`；预览：`enwaycloud-preview`） |
| `DB` | D1 绑定 | 是 | — | D1 数据库绑定（生产：`enwaycloud-db`；预览默认留空保持隔离）。承载会话撤销、全局限流、分享链接、对象索引、星标备注与操作审计日志 |
| `DRIVE_PASSWORD` | Secret | 否* | 空（触发 `503`） | 访问密码。*若未设置且 `ALLOW_PUBLIC_ACCESS !== 'true'`，所有 `/api/*` 返回 `503 Fail-Closed`；轮换会同步失效所有会话与已签发分享链接 |
| `SESSION_SECRET` | Secret | 推荐 | 仅用密码派生 | 独立高熵随机串，与 `DRIVE_PASSWORD` 共同域隔离派生登录会话与分享链接 HMAC-SHA256 密钥；轮换会全局失效现有会话与分享链接 |
| `ALLOW_PUBLIC_ACCESS` | Var | 否 | 关闭 | 仅当 `DRIVE_PASSWORD` 为空且显式设为 `'true'` 时才允许公开免密访问（该模式下禁用全部 `/api/share` 管理接口并返回 `403`） |
| `ALLOWED_ORIGIN` | Var | 否 | 仅同源 | 跨域白名单 Origin（仅支持单一精确 Origin，如 `https://drive.example.com`） |
| `ENABLE_BEARER_AUTH` | Var | 否 | 关闭 | 设为 `'true'` 时按需允许 `Authorization: Bearer <DRIVE_PASSWORD>`（供脚本/CLI 使用，同样受 D1 全局限流与审计保护） |
| `DISABLE_AUTH_DELAY` | Var | 否 | 关闭 | 仅用于自动化测试环境，设为 `'true'` 时跳过登录失败渐进延时（**生产环境严禁开启**） |

---

## 🚀 快速开始（本地开发与测试）

### 前置条件

- Node.js 22+（运行零依赖 `node --test` 单测）
- Cloudflare 账号，并已创建生产桶 `enwaycloud` 与独立预览桶 `enwaycloud-preview`

### 运行本地单元测试

```bash
node --test tests/*.test.mjs
```

### 启动本地 Pages 预览服务器

1. 在项目根目录创建 `.dev.vars`（已被 `.gitignore` 忽略，**切勿提交**）：
   ```dotenv
   DRIVE_PASSWORD="your-local-password"
   SESSION_SECRET="your-random-secret"
   ```
2. 启动开发服务器（`wrangler.toml` 默认预览绑定已指向 `enwaycloud-preview`，不会污染生产数据）：
   ```bash
   npx wrangler pages dev --r2=R2_BUCKET
   ```
3. 浏览器打开 `http://localhost:8788`

---

## ☁️ 部署与生产加固清单

1. **创建 Pages 项目**：连接 Git 仓库，Framework preset 选 `None`，Build command 留空，Build output directory 填 `public`。
2. **创建并隔离预览 R2 桶**：在 **R2** 控制台创建 `enwaycloud-preview`，确保 Preview Deployment 与生产桶 `enwaycloud` 完全隔离。
3. **初始化 D1 数据库并执行迁移**：绑定 `DB`（`enwaycloud-db`），依次执行 `migrations/0001_shares.sql`、`migrations/0002_d1_suite.sql` 与 `migrations/0003_active_sessions.sql`。
4. **配置 Secret**：在 Pages 环境变量中设置 `DRIVE_PASSWORD` 与独立随机 `SESSION_SECRET`。
5. **配置平台级防爆破与限流（建议叠加）**：应用层已升级为 D1 原子前置强一致限流（D1 异常 Fail-Closed 返回 `503`；未绑定 D1 时降级为单机房 `caches.default`）。仍建议在 **Cloudflare Dashboard → Security → WAF → Rate limiting rules** 为 `POST /api/auth` 与 `POST /s/*` 叠加边缘限流规则，拦截恶意流量在进入 Worker 之前。
6. **收紧 R2 未完成分块回收规则**：Cloudflare R2 存储桶**默认会在 7 天后自动过期未完成的 Multipart 上传**。建议在 **R2 → 存储桶 → Settings → Object lifecycle rules** 添加 `Abort incomplete multipart uploads` = **1 day**，更快释放被中断分块占用的 10 GB 免费额度。

---

## 📡 API 接口说明

> 所有接口默认使用 `POST /api/auth` 下发的 HttpOnly Cookie `r2_session` 鉴权（**不支持 `?auth=` 查询参数**）。所有路径参数均拒绝控制字符、`.` / `..` 跳转段以及超过 `1024` 字节的 UTF-8 Key。

### 鉴权 `/api/auth`

| 方法 | 说明 |
| --- | --- |
| `GET /api/auth` | 会话探针（校验 `v: 2` HMAC 签名、D1 全局 `session_version` 与 `jti` 撤销表，返回 `{ ok: true, publicMode }`） |
| `POST /api/auth` | Body: `{ password: string }`，D1 原子前置限流防爆破（D1 异常 Fail-Closed `503`），校验通过下发含 `jti` 与 `ver` 的 `v: 2` `HttpOnly; SameSite=Strict; Path=/api` 会话 Cookie |
| `POST /api/auth?action=revokeAll` | 需登录 Cookie；原子递增 D1 `session_version` 并清空 `revoked_sessions` 与 `active_sessions`，强制下线全部已登录设备（含当前会话） |
| `DELETE /api/auth` | 将当前会话 `jti` 写入 D1 `revoked_sessions` 实现真正服务端登出，并清除本机 `r2_session` Cookie |

### 列表与搜索 `GET /api/files`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `all` | `1` | 优先从 D1 `objects` 索引返回全盘对象（0 R2 Class A，单次上限 5,000 对象并返回 `totalCount` / `truncated`）；首次空库（≤ 1,000 对象）自动从 R2 回填 |
| `q` | string | 服务端跨目录关键词搜索（D1 `LIKE` 索引检索，单次最多返回 `200` 条，含 `files`、`totalCount`、`truncated` 与 `indexComplete`） |
| `prefix` | string | 目录前缀，如 `photos/2024/`（默认根目录；D1 索引走区分大小写的 B-tree 主键范围查询，后代超 5,000 行自动回退 R2 `delimiter` 查询） |
| `recursive` | `1` | 降级模式下按需递归展开目录文件（最多扫描 3 页 / 3,000 对象） |
| `cursor` | string | 分页游标 |
| `limit` | number | 单页条数，默认 `1000`，范围 `1–1000` |
| `refresh` | `1` | 强制穿透 Edge Cache 刷新列表 |

### 文件操作 `/api/file`

| 方法 | 路由 / 参数 | 说明 |
| --- | --- | --- |
| `GET` | `?key=xxx[&download=1][&v=etag]` | 预览/下载文件，支持 `If-None-Match` 304、`If-Match` 强校验 `412`、`Range` 206 与 `If-Range` 降级 `200`（< `15 MB` 写入 Edge Cache，含 `Range` 边缘切片命中与条件头优先校验） |
| `PUT` | `?key=xxx` | 普通上传（≤ `100 MB`，同步 D1 `objects`、自动撤销该文件旧分享 `overwritten`、记录审计日志） |
| `PUT` | `?key=xxx&action=mkdir` | 新建文件夹（0 字节占位对象，同步 D1 `objects` 并记录审计日志） |
| `POST` | `?key=xxx&action=createMultipart` | 创建 Multipart 上传任务，返回 `{ key, uploadId }` |
| `PUT` | `?key=xxx&action=uploadPart&uploadId=xxx&partNumber=N` | 上传分块（`partNumber` 为 `1–10000` 整数） |
| `POST` | `?key=xxx&action=completeMultipart` | 合并分块（同步 D1 `objects`、撤销旧分享 `overwritten`、记录审计日志） |
| `DELETE` | `?key=xxx&action=abortMultipart&uploadId=xxx` | 中止分块上传并释放已传分块 |
| `DELETE` | `?key=xxx` | 删除单个文件或空文件夹（同步清理 D1 `objects`、`file_meta` 并撤销关联分享 `deleted`） |
| `POST` | `?action=batchDelete` | Body: `{ keys: string[], expandFolders?: boolean }`，原子批量删除（最多 `1000` 项，同步清理 D1 索引/星标备注并撤销关联分享） |
| `POST` | `?action=move` | Body: `{ items: [{ from, to, expandFolder? }], overwrite?: boolean }`，移动/重命名（写入最新 R2 ETag 至 D1 `objects`、迁移 `file_meta`、撤销旧路径分享 `moved` 及覆盖目标分享 `overwritten`） |

### 空间管理扩展 `/api/meta`

| 方法 | 路由 / 参数 | 说明 |
| --- | --- | --- |
| `GET` | `/api/meta?action=audit[&limit=100]` | 获取操作审计日志（自动裁剪 30 天 / 500 条，IP 已加盐哈希脱敏） |
| `DELETE` | `/api/meta?action=audit` | 清空操作审计日志并记录 `audit.cleared` |
| `GET` | `/api/meta?action=stars` | 获取全部已收藏或含备注的文件元数据列表及 `starredCount` |
| `PUT` | `/api/meta?action=star` | Body: `{ key, starred: boolean }`，切换文件星标收藏 |
| `PUT` | `/api/meta?action=note` | Body: `{ key, note: string }`，设置或清除文件备注（≤ `500` 字符） |
| `GET` | `/api/meta?action=indexStatus` | 查询 D1 `objects` 索引完整性、同步时间、对象数与总大小 |
| `POST` | `/api/meta?action=syncR2` | Body: `{ cursor?, syncToken? }`，分页将 R2 全量对象同步至 D1（每批最多 5 页 / 5,000 对象；携带 `cursor` 时必须搭配合法 `syncToken`），结束后按 `syncToken` 安全清理孤儿记录 |
| `GET` | `/api/meta?action=sessions` | 获取当前活跃设备/浏览器列表（最多 50 台；仅含掩码 IP、CF 地区与 5 分钟节流活跃时间） |
| `DELETE` | `/api/meta?action=session&jti=<jti>` | 踢出指定设备（若踢出当前会话则同步清除 `r2_session` Cookie） |
| `POST` | `/api/meta?action=revokeOthers` | 原子递增 D1 `session_version` 彻底作废其他所有设备（含未入库旧会话），同时为当前浏览器无缝换发新版本 `r2_session` Cookie |

### 分享下载链接 `/api/share` 与 `/s/<token>`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/share` | 需登录 Cookie；返回最近 `200` 条分享记录（含状态 `active`/`expired`/`exhausted`/`revoked`、`revokeReason`、`maxDownloads`、`hasPasscode`、下载次数）与全局统计；免密公开模式返回 `403` |
| `POST` | `/api/share` | 需登录 Cookie；Body: `{ key: string, ttlSeconds?: number, maxDownloads?: number \| null, passcode?: string }`（D1 索引完整时优先直读 `etag`/`size` 跳过 R2 `head` 往返；可选 `1`/`5`/`10` 次上限与 4–6 位提取码）；免密公开模式返回 `403` |
| `DELETE` | `/api/share?id=<id>` | 需登录 Cookie；将指定记录标记为已撤销（`revoked_at` + `revoke_reason='manual'`），之后访问返回 `410`；免密公开模式返回 `403` |
| `DELETE` | `/api/share?action=cleanup` | 需登录 Cookie；一键清除所有已撤销、已过期或已达下载上限的历史记录，返回 `{ deletedCount }`；免密公开模式返回 `403` |
| `GET` / `HEAD` / `POST` | `/s/<token>` | 严格模式公开只读直链下载（拒绝 `v: 1` 与未入库记录并返回 `403`；撤销/过期/达上限/经本系统删除或覆盖均返回 `410`，仅绕过本系统在 R2 控制台直删对象时返回 `404`）。带提取码链接在 `GET` 返回无脚本毛玻璃输入页（`HEAD` 返回 `401`），提交同源 `application/x-www-form-urlencoded` `POST`（受 D1 原子限流保护）后直接流式下载；设定 `maxDownloads` 时返回 `Accept-Ranges: none` 禁用 Range 并同步原子校验 `download_count < max_downloads` 防并发/Range 绕过 |

---

## ❓ 常见问题

**Q：部署后访问接口一直返回 `503 Service Unavailable`？**  
A：这是 Fail-Closed 安全保护：尚未配置 `DRIVE_PASSWORD` 环境变量。请在 Cloudflare Pages 设置密码并重新部署；如确实需要公开免密访问，请显式添加 `ALLOW_PUBLIC_ACCESS = "true"`。

**Q：单文件最大能上传多大？**  
A：R2 单次 `PUT` 上限 `5 GiB`（受 Cloudflare Free 域名请求体限制为 `100 MB`），Multipart 最多 `10,000` 块（上限 `4.995 TiB`）。按当前前端 `CHUNK_SIZE = 10 MB` 计算，理论上限约 **100 GB**；如需调整可修改 `public/js/config.js` 中的 `CHUNK_SIZE` 与 `MULTIPART_THRESHOLD`。

**Q：删除非空文件夹提示什么？**  
A：通过网页多选或行内删除按钮会调用 `POST /api/file?action=batchDelete`，支持一次性原子递归删除非空文件夹（单次上限 `1,000` 对象）；直接调用 `DELETE /api/file?key=dir/` 仅允许删除空文件夹。

**Q：为什么大桶（> 1,000 对象）在升级后也能秒开全盘检索？**  
A：已启用 D1 `objects` 元数据索引：当索引标记为完整（`index_complete = '1'`）时，列表与 `?q=` 搜索直接读取 D1（0 次 R2 Class A 消耗）。若曾在 Cloudflare R2 控制台直接上传或删除文件，可在「设置 → 存储与索引」中点击「立即同步 R2」执行增量校准与孤儿清理。

---

## 📄 License

MIT License
