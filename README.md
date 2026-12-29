# ☁️ enwaycloud — 基于 Cloudflare Pages + R2 + D1 的轻量级网页云盘

一个运行在 Cloudflare 免费套餐上的个人网页云盘：无需独立服务器，前端采用零构建原生 ES Modules，并将文档与图片解码库全部自托管在 `public/vendor/` 下，配合全盘虚拟树、规范化 Edge Cache 与分片直传机制尽量压低 R2 操作额度消耗，并通过单个免费 Cloudflare D1 数据库（`enwaycloud-db`）托管可撤销、可统计的分享下载链接。

## ✨ 功能特性

- 📂 **目录浏览与虚拟树** — 面包屑导航、侧边栏目录树、零额外 Class A 消耗的文件夹递归统计（≤ 1,000 对象全盘模式）
- 📤 **文件夹上传、剪贴板粘贴与分片直传** — 工具栏「上传」下拉菜单与移动端 FAB 均支持选择文件夹（`webkitdirectory`）并完整保留相对路径；支持**递归拖拽整个目录**（自动循环读取 Chrome `readEntries` 每批 100 项）与 **`Ctrl+V` / `Cmd+V` 剪贴板粘贴即传**（无名截图自动按时间戳命名）；多文件并发队列（`MAX_CONCURRENT_FILES = 3`），文件 ≥ `20 MB` 自动启用 R2 Multipart 上传（`10 MB` 分块），支持中途取消与自动 `abortMultipart`
- 🔗 **D1 分享链接管理（严格模式 + 原子统计）** — 签发带随机 `jti` 的 `v: 2` HMAC-SHA256 限时下载直链并写入 D1 `share_links`；侧边栏与分享弹窗内一键进入「分享管理」查看有效/过期/撤销状态、下载次数与最近下载时间，支持单条立即撤销（`410`）与一键清理失效记录
- 👁️ **多格式在线预览** — 图片相册（缩放/拖拽/旋转 + `heic-to` 本地解码与预取）、视频/音频 Range 流式播放、文本/代码阅读器（≤ `2 MB`）、PDF 按需流式预览（≤ `3 MB` 直取缓存，> `3 MB` 按 `512 KB` Range 切片，带高 DPR 像素上限）、Word（`.docx` 离线 Shadow DOM 净化与 XML 防炸弹校验）、Excel（`.xlsx`/`.xls` 工作表切换与检索）、ZIP 目录浏览与流式限额单文件提取（非 `.zip` 归档直接提示下载）
- 📦 **批量操作与文件夹打包** — 勾选多选支持移动、重命名（防覆盖与交叉互换校验）、递归原子删除（单次最多 1,000 项，支持非空文件夹）、以及浏览器端 `JSZip` STORE 模式打包下载（> `100 MB` 或 > `200` 文件弹窗确认，硬上限 `300 MB`）
- 🔐 **纵深安全防护** — Fail-Closed 默认拒绝（未设密码且未显式开启公开访问返回 `503`）、`HttpOnly + SameSite=Strict + Secure` 的 HMAC-SHA256 会话 Cookie（已彻底废除 `?auth=` 明文查询参数）、SHA-256 常量时间比对、同源 CSRF 校验、严格路径校验、危险 MIME 强制 `attachment` + `sandbox` CSP、API 统一附加 HSTS / `nosniff` / `X-Frame-Options: DENY` / `X-Request-Id`
- 📱 **响应式体验** — 桌面端列表/网格双视图与悬停快捷栏，移动端抽屉导航、FAB 与 Bottom Sheet 操作面板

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
│   │   ├── actions/               # mobile.js / share.js / share-manager.js / zip.js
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
│   │   └── [token].js             # 公开只读单文件直链下载端点（严格 D1 校验 + 原子下载统计）
│   └── api/
│       ├── _middleware.js         # 全局鉴权、Fail-Closed、CSRF、CORS、安全响应头与 X-Request-Id
│       ├── _utils.js              # 严格 Key 校验、域隔离 HMAC v2 会话/分享签名、Cookie、ETag 与结构化日志
│       ├── auth.js                # GET/POST/DELETE /api/auth（零 R2 开销，IPv6 /64 限流）
│       ├── files.js               # GET /api/files（全盘虚拟树/递归/单目录 + Edge Cache）
│       ├── file.js                # /api/file CRUD、Range 缓存与主路由分发
│       ├── share.js               # GET/POST/DELETE /api/share（D1 分享链接签发、列表、撤销与清理）
│       └── _file/                 # batch.js / common.js / mime.js / multipart.js
├── migrations/
│   └── 0001_shares.sql            # Cloudflare D1 share_links 表结构与索引
├── tests/
│   ├── backend-api.test.mjs       # 零依赖 node:test 后端单元/安全测试
│   ├── frontend-logic.test.mjs    # 零依赖 node:test 前端配置、上传与缓存测试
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
| `DRIVE_PASSWORD` | Secret | 否* | 空（触发 `503`） | 访问密码。*若未设置且 `ALLOW_PUBLIC_ACCESS !== 'true'`，所有 `/api/*` 返回 `503 Fail-Closed`；轮换会同步失效所有会话与已签发分享链接 |
| `SESSION_SECRET` | Secret | 推荐 | 仅用密码派生 | 独立高熵随机串，与 `DRIVE_PASSWORD` 共同域隔离派生登录会话与分享链接 HMAC-SHA256 密钥；轮换会全局失效现有会话与分享链接 |
| `ALLOW_PUBLIC_ACCESS` | Var | 否 | 关闭 | 仅当 `DRIVE_PASSWORD` 为空且显式设为 `'true'` 时才允许公开免密访问（该模式下禁用 `POST /api/share`） |
| `ALLOWED_ORIGIN` | Var | 否 | 仅同源 | 跨域白名单 Origin（仅支持单一精确 Origin，如 `https://drive.example.com`） |
| `ENABLE_BEARER_AUTH` | Var | 否 | 关闭 | 设为 `'true'` 时按需允许 `Authorization: Bearer <DRIVE_PASSWORD>`（供脚本/CLI 使用） |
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
3. **配置 Secret**：在 Pages 环境变量中设置 `DRIVE_PASSWORD` 与独立随机 `SESSION_SECRET`。
4. **配置平台级防爆破与限流（强烈推荐）**：应用层 `caches.default` 限流仅在单机房（PoP）生效。请在 **Cloudflare Dashboard → Security → WAF → Rate limiting rules** 为 `POST /api/auth`（以及按需为 `POST /api/share` 与公开端点 `GET/HEAD /s/*`）添加边缘限流规则（免费套餐含 1 条规则，可用 `or` 合并表达式）。
5. **收紧 R2 未完成分块回收规则**：Cloudflare R2 存储桶**默认会在 7 天后自动过期未完成的 Multipart 上传**。建议在 **R2 → 存储桶 → Settings → Object lifecycle rules** 添加 `Abort incomplete multipart uploads` = **1 day**，更快释放被中断分块占用的 10 GB 免费额度。

---

## 📡 API 接口说明

> 所有接口默认使用 `POST /api/auth` 下发的 HttpOnly Cookie `r2_session` 鉴权（**不支持 `?auth=` 查询参数**）。所有路径参数均拒绝控制字符、`.` / `..` 跳转段以及超过 `1024` 字节的 UTF-8 Key。

### 鉴权 `/api/auth`

| 方法 | 说明 |
| --- | --- |
| `GET /api/auth` | 会话探针（0 R2 开销，校验通过返回 `{ ok: true, publicMode }`） |
| `POST /api/auth` | Body: `{ password: string }`，校验通过下发 `HttpOnly; SameSite=Strict; Path=/api` 会话 Cookie |
| `DELETE /api/auth` | 清除本机 `r2_session` Cookie（注：无服务端黑名单，若怀疑 Cookie 泄露请轮换 `SESSION_SECRET` 或 `DRIVE_PASSWORD`） |

### 列表查询 `GET /api/files`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `all` | `1` | 全盘轻量虚拟树扫描（整盘 ≤ 1,000 对象时仅消耗 1 次 Class A；超 1,000 返回 `truncated: true` 并自动降级） |
| `prefix` | string | 目录前缀，如 `photos/2024/`（默认根目录） |
| `recursive` | `1` | 降级模式下按需递归展开目录文件（最多扫描 3 页 / 3,000 对象） |
| `cursor` | string | 分页游标 |
| `limit` | number | 单页条数，默认 `1000`，范围 `1–1000` |
| `refresh` | `1` | 强制穿透 Edge Cache 刷新列表 |

### 文件操作 `/api/file`

| 方法 | 路由 / 参数 | 说明 |
| --- | --- | --- |
| `GET` | `?key=xxx[&download=1][&v=etag]` | 预览/下载文件，支持 `If-None-Match` 304、`If-Match` 强校验 `412`、`Range` 206 与 `If-Range` 降级 `200`（< `15 MB` 写入 Edge Cache，含 `Range` 边缘切片命中与条件头优先校验） |
| `PUT` | `?key=xxx` | 普通上传（≤ `100 MB`，前端默认 ≤ `20 MB` 使用此接口） |
| `PUT` | `?key=xxx&action=mkdir` | 新建文件夹（0 字节占位对象） |
| `POST` | `?key=xxx&action=createMultipart` | 创建 Multipart 上传任务，返回 `{ key, uploadId }` |
| `PUT` | `?key=xxx&action=uploadPart&uploadId=xxx&partNumber=N` | 上传分块（`partNumber` 为 `1–10000` 整数） |
| `POST` | `?key=xxx&action=completeMultipart` | 合并分块（Body: `{ uploadId, parts: [{ partNumber, etag }] }`，禁止重复分块号） |
| `DELETE` | `?key=xxx&action=abortMultipart&uploadId=xxx` | 中止分块上传并释放已传分块 |
| `DELETE` | `?key=xxx` | 删除单个文件或空文件夹 |
| `POST` | `?action=batchDelete` | Body: `{ keys: string[], expandFolders?: boolean }`，原子批量删除（最多 `1000` 项，超限返回 `400`/`413`） |
| `POST` | `?action=move` | Body: `{ items: [{ from, to, expandFolder? }], overwrite?: boolean }`，移动/重命名（最多 `500` 项；默认 `onlyIf` 防并发覆盖，拒绝交叉互换覆盖；`expandFolder: true` 单次最多 `1` 页 / `6` 项，超限返回 `400`） |

### 分享下载链接 `/api/share` 与 `/s/<token>`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/share` | 需登录 Cookie；返回最近 `200` 条分享记录（含状态 `active`/`expired`/`revoked`、下载次数、最近下载时间）与全局 `activeCount` / `expiredCount` / `revokedCount` / `totalCount` |
| `POST` | `/api/share` | 需登录 Cookie；Body: `{ key: string, ttlSeconds?: number }`（`60`–`2592000` 秒，默认 `24h`）。签发带随机 `jti` 的 `v: 2` HMAC-SHA256 令牌并写入 D1 `share_links`，绑定当前文件 ETag；免密公开模式返回 `403` |
| `DELETE` | `/api/share?id=<id>` | 需登录 Cookie；将指定记录标记为已撤销（`revoked_at`），不影响原文件，之后访问返回 `410` |
| `DELETE` | `/api/share?action=cleanup` | 需登录 Cookie；一键清除所有已撤销或已过期的历史记录，返回 `{ deletedCount }` |
| `GET` / `HEAD` | `/s/<token>` | 严格模式公开只读直链下载（拒绝旧版无状态 `v: 1` 令牌与未入库记录并返回 `403`；已撤销/过期/文件被覆盖返回 `410`、删除返回 `404`）。`GET` 完整下载或 `Range` 起始字节为 `0` 时在 `waitUntil` 内原子递增 `download_count` 并更新 `last_downloaded_at`（`HEAD` 与后续分片不计次，统计写入失败不阻断下载） |

---

## ❓ 常见问题

**Q：部署后访问接口一直返回 `503 Service Unavailable`？**  
A：这是 Fail-Closed 安全保护：尚未配置 `DRIVE_PASSWORD` 环境变量。请在 Cloudflare Pages 设置密码并重新部署；如确实需要公开免密访问，请显式添加 `ALLOW_PUBLIC_ACCESS = "true"`。

**Q：单文件最大能上传多大？**  
A：R2 单次 `PUT` 上限 `5 GiB`（受 Cloudflare Free 域名请求体限制为 `100 MB`），Multipart 最多 `10,000` 块（上限 `4.995 TiB`）。按当前前端 `CHUNK_SIZE = 10 MB` 计算，理论上限约 **100 GB**；如需调整可修改 `public/js/config.js` 中的 `CHUNK_SIZE` 与 `MULTIPART_THRESHOLD`。

**Q：删除非空文件夹提示什么？**  
A：通过网页多选或行内删除按钮会调用 `POST /api/file?action=batchDelete`，支持一次性原子递归删除非空文件夹（单次上限 `1,000` 对象）；直接调用 `DELETE /api/file?key=dir/` 仅允许删除空文件夹。

**Q：为什么大桶（> 1,000 对象）部分全盘功能会灰掉？**  
A：为严控 R2 免费 Class A 额度，`?all=1` 单次最多扫描 1,000 个对象；超出时自动切换为按目录懒加载降级模式。批量删除文件夹时后端会去重嵌套前缀并限制最多 `16` 次 `list()`（单目录最多 `2` 页、总数 `1,000` 项，超限返回 `413`）；移动/重命名文件夹由前端通过 `?recursive=1` 展开（最多 `5` 轮 × `3` 页）后按每批 `6` 项分片提交，直接调用后端 `expandFolder: true` 最多展开 `1` 页 / `6` 个对象（超限返回 `400`）。

---

## 📄 License

MIT License
