# quote-workbench · 外贸报价工作台 v0.25.1

一个面向外贸团队的自托管报价与客户沟通工作台：从产品底价、多币种核算、装柜估算、正式报价与不可变 PI，到客户跟进、企业云盘、消息中心、AI 助手与 WhatsApp Business Cloud API 官方通道，覆盖售前业务的主要环节。

> 单 Node.js 进程 + SQLite + 本地文件存储，零外部托管依赖，适合团队自部署与二次开发。

## 功能概览（截至 v0.25.1）

- **报价与财务**
  - 产品库、阶梯采购底价、多币种报价、多外销主体与多银行账户
  - 百分比 / 固定加价 / 直接定价三种定价方式，成本加成率与毛利率核算
  - 第三币种成本缺汇率保护：不按 1:1 估算，详情隐藏成本利润，审批与签发版本返回 `409 PROFIT_UNAVAILABLE`
  - 汇率 6 位小数、毛利率 4 位小数精度；换币时手工定价按旧/新汇率换算
- **算柜与包装**
  - 纸箱装、多箱装、托盘堆叠、卷材长度四种包装模型；报价与暂存栏实时估算柜数、体积、毛重与利用率
  - 混装箱型按最大单箱保守步进，输入顺序无关；产品包装人工核对标记与修改自动重置
- **正式单据与打印**
  - 报价版本快照、不可变形式发票（PI）、打印 / PDF 同源 HTML
  - 多套报价模板、PI 冻结模板与快照、历史单据不受模板后续修改影响
- **CRM 与供应链**
  - 客户 360、联系人多位维护、跟进看板、查重提醒、客户 CSV 导出（公式注入防护）
  - 客户专属私密文档（私有存储、客户数据范围鉴权、真实文件类型校验）
  - 供货工厂与物流货代档案、企业云盘与受控分享短链
- **团队与安全**
  - 多部门、自定义角色、功能权限 + 三级数据范围（全公司 / 本部门 / 仅本人）
  - 服务端会话：单账号最多 3 台活跃设备、改密踢出其他设备、管理员重置全部下线、当前设备管理
  - 个人商务名片、报价经办人快照
  - 审计日志、AES-256-GCM 字段级凭据加密与脱敏回显
- **消息中心与独立站**
  - 独立站询盘表单、多站点 Token / 域名白名单 / 连通探测、Spam 审阅队列
  - 公海认领、回复附件、快捷模板、置顶 / 星标 / 标签 / 退回公海、汇率换算小工具
  - SSE 实时事件流（会话与消息刷新，数据范围隔离与零隐私负载）
- **AI 能力**
  - 多引擎池（OpenAI 兼容 / DeepSeek / Gemini / Anthropic，文本与语音转写协议）
  - 会话 Copilot 助手、入站与草稿翻译、写作润色、需求提取、语音转写
  - 失败自动回滚未配对提问、停止生成保留部分输出且不重试
- **WhatsApp Business Cloud API 官方通道（v0.25.0 起）**
  - 配置中心：直连 Webhook / 中继拉取模式、四类凭证与代理 URL 加密保存、连通性测试、模板同步
  - Webhook 原始请求体 HMAC-SHA256 验签、`wamid` 幂等去重、公海归并、投递状态回执
  - 24 小时服务窗口倒计时与超窗拦截、审核模板变量强校验与超窗重触达
  - 入站 / 出站文本、图片、PDF 文档、音频、视频私有媒体；发送结果未知标记 `unknown` 且绝不自动重试
  - 可选中继拉取模式与出站代理配置位；心跳巡检纳入 WhatsApp 轻量探活
- **运维与备份**
  - 定时心跳巡检（AI 引擎轻量模型列表、系统 SMTP、独立站、WhatsApp）与异常 / 恢复邮件通知
  - SQLite 在线备份、增量上传目录快照、可选每周备份邮件脚本

## 技术栈

- **前端**：React 19、TypeScript、Vite、Tailwind CSS、lucide-react、React Router
- **后端**：Node.js 22+、TypeScript、Hono、Drizzle ORM、better-sqlite3、Zod
- **核心计算**：`@qw/core` 纯函数计价与装柜引擎（decimal.js）
- **打印 / PDF**：同源 HTML 模板 + playwright-core 驱动本机 Chrome / Edge
- **测试**：Vitest（纯本地单测）与可选 Playwright 端到端冒烟

## 目录结构

```text
quote-workbench/
├─ apps/
│  ├─ server/          # Hono API、SQLite 迁移、AI / WhatsApp / 文档服务
│  └─ web/             # React + Vite 管理界面
├─ packages/
│  └─ core/            # 计价与包装 / 装柜纯函数引擎
├─ scripts/            # 备份、备份邮件、E2E 冒烟
├─ data/               # 本地 SQLite 与上传文件（运行时生成，不提交）
├─ .env.example        # 环境变量模板
└─ README.md
```

## 快速开始

### 环境要求

- Node.js **>= 22**（建议 22 LTS 或更高）
- npm
- 本机已安装 Chrome 或 Edge（用于报价单 / PI PDF 导出；可用 `QW_CHROME_PATH` 指定路径）

### 启动开发环境

```bash
npm install
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
# 按需编辑 .env，然后启动
npm run dev
```

启动后访问：

- 前端：`http://localhost:5173`
- API 健康检查：`http://localhost:3001/api/health`
- SQLite 默认位于 `data/app.db`，首次启动自动执行迁移并写入默认柜型与种子数据

### 演示账号（仅用于本地体验）

当 `QW_SEED_DEMO` 开启且用户表为空时，首次启动会写入演示数据：

| 角色 | 登录账号 | 密码 |
| --- | --- | --- |
| 管理员 | `admin@demo.local` | `admin123` |
| 销售（只读报价） | `sales@demo.local` | `sales123` |

> 演示数据仅用于本地体验。生产部署请设置 `QW_SEED_DEMO=0`，通过 `QW_ADMIN_EMAIL` / `QW_ADMIN_PASSWORD` 初始化管理员，并在首次登录后立即修改密码。

### 生产模式冷启动

```bash
# 在 .env 中设置 QW_SEED_DEMO=0 并配置 QW_ADMIN_* 后：
QW_SEED_DEMO=0 npm run dev:server
```

生产环境首次建库（或升级）时建议显式执行：

```bash
QW_SEED_DEMO=0 npm run db:migrate
```

`QW_SEED_DEMO=0` 时迁移只创建表结构、默认柜型与 RBAC 基础角色/部门，不会写入 `admin@demo.local` 等演示账号或示例业务数据。

干净数据库默认不包含任何业务数据与外部集成凭证；未配置 WhatsApp、AI、SMTP 时相关接口返回结构化 `409` 或安全空态，不会阻塞其余功能。

## 环境变量

完整模板见 [`.env.example`](./.env.example)。支持的主要变量：

| 变量 | 说明 | 默认 / 建议 |
| --- | --- | --- |
| `PORT` | API 监听端口 | `3001` |
| `QW_HOST` | API 监听地址 | `127.0.0.1` |
| `QW_DB_PATH` | SQLite 数据库文件路径 | `./data/app.db` |
| `QW_UPLOAD_DIR` | 私有 / 公共上传根目录 | `./data/uploads` |
| `QW_MAX_UPLOAD_MB` | 云盘单文件上限（1–1024） | `200` |
| `QW_TIMEZONE` | 业务时区 | `Asia/Shanghai` |
| `QW_SEED_DEMO` | 空库是否写入演示数据 | 本地 `1`；生产 `0` |
| `QW_SESSION_SECRET` | 会话签名与凭据加密派生密钥 | 生产必须设为长随机值 |
| `QW_SMTP_ALLOW_INSECURE_TLS` | SMTP 是否跳过 TLS 证书校验 | 生产保持 `0`；仅可信自签名中继可设 `1` |
| `QW_TRUST_PROXY` | 是否采信反向代理的 `X-Forwarded-For` | 仅可信反代后设 `1`；默认 `0` |
| `QW_ALLOW_PRIVATE_OUTBOUND` | 是否允许出站请求访问本机 / 内网地址 | 生产保持 `0`；仅本地 Mock / E2E 设 `1` |
| `QW_ADMIN_NAME` / `QW_ADMIN_EMAIL` / `QW_ADMIN_PASSWORD` | 生产空库首次初始化管理员 | 仅 `QW_SEED_DEMO=0` 且无用户时使用 |
| `QW_CHROME_PATH` | 指定用于 PDF 的 Chrome / Edge 路径 | 留空自动探测 |
| `QW_BACKUP_DIR` / `QW_BACKUP_KEEP` | 备份目录与保留份数 | `./data/backups` / `14` |
| `QW_BACKUP_EMAIL_TO` / `QW_BACKUP_EMAIL_MAX_MB` | 备份邮件收件人与附件上限 | 由系统邮箱配置；上限 `18` |
| `QW_BASE` / `QW_E2E_EMAIL` / `QW_E2E_PASSWORD` / `QW_SHOTS_DIR` | E2E 冒烟脚本可选覆盖项 | 仅测试使用 |

> 注意：`QW_SESSION_SECRET` 同时用于会话 Cookie 签名与 SMTP / AI / WhatsApp 凭据加密。更换该值会使既有登录态失效，且已保存的集成凭据需要重新填写。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 同时启动 API（3001）与前端（5173） |
| `npm run dev:server` | 构建 `@qw/core` 后启动 API 开发模式 |
| `npm run dev:web` | 启动 Vite 前端 |
| `npm run typecheck` | 先构建 `@qw/core`，再对全 workspace 做 TypeScript 检查（新克隆无需手动先 build） |
| `npm test` | 运行 `@qw/core` 与 `@qw/server` 全量 Vitest 单测（全本地、零外网） |
| `npm run build` | 依次构建 core → server → web |
| `npm run db:migrate` | 手动执行数据库迁移 |
| `npm run db:generate` | 修改 schema 后生成新的 Drizzle 迁移 |
| `npm run backup` | 使用 SQLite 在线备份与上传目录增量快照生成备份 |

备份邮件脚本可单独执行：

```bash
node scripts/backup-email.mjs
```

### 端到端冒烟（可选）

先启动 API 与前端，准备本地 Playwright，然后运行：

```bash
node scripts/e2e-smoke.cjs
```

脚本会创建并清理临时业务数据，覆盖登录、报价、PI、分享短链、客户、RBAC、审批流、AI 与 WhatsApp 相关核心链路；需要本机已安装 Playwright 与浏览器。

## 测试与质量基线

- `npm run typecheck`：TypeScript 三 workspace 全量检查
- `npm test`：纯本地 Vitest；AI、SMTP、Meta Graph API 均使用本地 Mock Server，不访问外网
- `npm run build`：生产构建（core / server / web）
- `scripts/e2e-smoke.cjs`：演示库与 `QW_SEED_DEMO=0` 干净库双模式回归

## 安全说明

- **凭据加密**：SMTP 授权码、AI API Key、WhatsApp accessToken / appSecret / verifyToken / relaySecret 与含认证的代理 URL 使用 AES-256-GCM 加密存入本地 SQLite；接口只返回 `has*` 与掩码，不回显明文。
- **飞书凭据**：Webhook 地址与签名密钥同样使用域隔离的 AES-256-GCM 加密存入 SQLite，GET 仅返回 `hasWebhookUrl` / `hasSecret` 与末 4 位掩码；留空保存保留原值，支持显式清空，并兼容读取历史明文配置。
- **账号与 API Key 权限边界**：非 `super_admin` 不得修改、停用、重置密码或分配高于自身功能权限与数据范围的角色；API Key 只能绑定本人或权限与数据范围均不高于自身的启用员工，轮换时同样校验原归属。
- **出站 SSRF 防护**：个人/系统 SMTP 主机、独立站探测 URL、AI base URL、WhatsApp Graph/中继/媒体下载与飞书 Webhook 仅允许 `http(s)`，拒绝回环、私网、链路本地与云元数据地址，并校验 DNS 解析结果与重定向目标；生产不要设置 `QW_ALLOW_PRIVATE_OUTBOUND=1`。
- **限流与输入上限**：登录按账号 + 客户端 IP 做失败滑窗限流，短链密码解锁按短链 + IP 限流；仅 `QW_TRUST_PROXY=1` 时采信 `X-Forwarded-For`；WhatsApp Webhook POST 请求体硬上限 1 MB（超限 `413`）。
- **会话密钥与生产冷启动**：`QW_SESSION_SECRET` 拒绝 `CHANGE_ME*` 等公开占位串、短于 32 位的弱值及明显重复串；`QW_SEED_DEMO=0` 迁移不写演示账号；`scripts/backup-email.mjs` 缺少收件人时明确失败，不再回退占位邮箱。
- **SMTP TLS 与邮件头**：默认严格校验 SMTP TLS 证书，仅当显式设置 `QW_SMTP_ALLOW_INSECURE_TLS=1` 时放宽；`fromName` 会移除 CR/LF 与引号，避免邮件头注入。
- **公开分享页**：对单号、版本标签等元数据做 HTML 转义，文件下载校验 `path.basename`，公开页返回合理 CSP、`Referrer-Policy: no-referrer` 与 `X-Content-Type-Options: nosniff`。
- **权限隔离**：`sales` 角色不返回成本、底价与利润字段；客户、报价、短链、私密文档与消息会话按数据范围过滤；客户专属文档不会出现在公开静态路径或公开短链中。
- **Webhook 安全**：WhatsApp Webhook POST 使用原始请求体字节计算 `X-Hub-Signature-256` HMAC 并恒定时间比较；中继拉取模式下本地 Webhook 一律拒绝；验签失败仅记录原因码审计，不记录请求正文。
- **媒体安全**：上传与入站 / 出站媒体执行类型上限与魔数校验，私有目录文件通过登录会话鉴权下载并返回 `Cache-Control: private, no-store` 与 `nosniff`。
- **防重复投递**：发送结果未知（超时 / 连接中断）标记为 `unknown`，不会自动重试；仅明确的失败消息可人工重发。
- **数据文件**：`.gitignore` 已忽略 `_docs/`、`data/`、`.env*`（保留 `.env.example`）、数据库文件、私钥与日志，请勿取消忽略后提交。

## 部署建议

1. 使用 `npm run build` 构建，由进程管理器（如 systemd）运行 `apps/server/dist/index.js`，静态前端由 Nginx / Caddy 托管并反向代理 `/api` 与 `/s`。
2. 生产环境设置 `QW_SEED_DEMO=0`、`QW_HOST=127.0.0.1`、强随机 `QW_SESSION_SECRET`、管理员初始密码与独立数据 / 上传目录。
3. 反向代理需支持流式响应：为 `/api/v1/events/stream`（或 `/api/*`）关闭响应缓冲（Caddy 示例：`flush_interval -1`），否则 SSE 实时事件会被缓冲。
4. 定期执行 `npm run backup` 并把备份与 `QW_UPLOAD_DIR` 纳入异地备份；如需备份邮件，先在系统设置配置系统 SMTP 后再运行 `scripts/backup-email.mjs`。
5. 如需接入 WhatsApp 官方通道：在设置中填写 Meta Cloud API 凭证，启用直连或中继模式，并在 Meta 开发者后台按页面给出的回调地址与 Verify Token 完成订阅。

安全漏洞报告方式与生产加固清单见 [SECURITY.md](./SECURITY.md)。

## 中文使用说明

完整中文操作手册位于 [`docs/user-manual/`](./docs/user-manual/)：
- **总览与管理员 5 步上线配置**：[`docs/user-manual/README.md`](./docs/user-manual/README.md)
- **分章阅读**：涵盖快速上手、消息中心与 WhatsApp、AI 助手与翻译、产品变体与规格书、配单报价审批与 PI、客户云盘与短链、管理员配置与运维排障（`01`～`09` 章）
- **单文件合订本**：[`docs/user-manual/QUOTE-WORKBENCH-USER-MANUAL-v0.25.md`](./docs/user-manual/QUOTE-WORKBENCH-USER-MANUAL-v0.25.md)

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
