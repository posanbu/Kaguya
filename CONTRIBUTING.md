# 贡献指南

Kaguya 的运行期事实以持久化信息原子组成 DAG。修改代码时，优先从一个可观察行为开始：原子是否按预期提交、引用是否正确、消费者失败是否留下事实，以及公共 HTTP/配置边界是否保持一致。代码、测试和公开文档应在同一变更中更新。

## 环境准备

仓库锁定 Node.js 24.18.0 和 pnpm 11.9.0。Node 版本是本地与 CI 的共同基线；开发、测试和服务运行围绕 PostgreSQL information ledger 展开。

使用 nvm：

```bash
nvm install
nvm use
node --version
```

使用 fnm：

```bash
fnm install
fnm use
node --version
```

nvm 读取 `.nvmrc`，fnm 读取 `.node-version`；两者都应显示 `v24.18.0`。然后通过 Corepack 启用仓库声明的 pnpm：

```bash
corepack enable
corepack install --global pnpm@11.9.0
pnpm --version
pnpm install
```

`pnpm --version` 应为 `11.9.0`。依赖版本由根 `pnpm-lock.yaml` 管理，不要改用 npm 或 yarn 安装。

本地开发需要已启动的 Docker Desktop、OrbStack 或其他兼容 Docker CLI 的引擎。`pnpm dev` 和 `pnpm test:postgres` 会创建或复用固定的 PostgreSQL 17 托管实例；不要求手填数据库 URL：

```bash
pnpm postgres:start
pnpm postgres:status
```

托管实例固定使用 `postgres:17-alpine`、`kaguya-postgres-17` 容器和 `kaguya-postgres-17-data` 卷，并只绑定 loopback。首次创建可通过 `pnpm postgres:start -- --port 55432` 选择其他端口；已有实例不会被自动重建。Server 信号退出和测试结束都不会停止或删除容器、卷及开发数据。

## 配置与敏感数据

本地示例使用 `.data/kaguya-config`；生产环境应使用仓库外、仅运行账号可访问的绝对路径。配置根、Registry 索引和全部 Profile JSON 都是敏感文件，因为其中可能含有 API key、平台凭据和插件密钥。

Profile Registry 只有一个显式的 `selectedProfileId`。Server 在启动时读取该 Profile 一次；持久 runtime、数据库、AI、Memory、平台、插件与 review 都以它为真值。模块 settings、平台消息和信息原子都不能指定或覆盖 Profile；选中的 Profile 不可用时也不会回退到别的 Profile、Provider 或模型。应用环境只保留用于定位 Registry 的 `KAGUYA_CONFIG_ROOT`；外部数据库 URL 只写在 Profile JSON 中。

在 POSIX 系统中，目录应为 `0700`、文件应为 `0600`。Windows 部署必须由管理员设置只允许运行身份访问的 NTFS ACL。每个配置根目录任意时刻只能有一个活动 `FileUserConfigManager` 或写入进程；当前实现不协调多个 manager 实例或跨进程写入。

禁止把真实配置复制进测试、日志、Issue、PR 或聊天记录。测试只使用 `test-only-placeholder` 一类无效值。如果密钥进入 Git，应先撤销或轮换密钥，再评估访问记录并按需清理仓库历史；仅添加 `.gitignore` 或删除最新版本不能使已泄漏密钥恢复安全。

## 信息 DAG 与模块边界

`InformationCore.register()` 是唯一的原子写入入口。它生成并校验原子、提交 PostgreSQL 账本，然后才向当前消费者快照并发广播。提交失败时不会广播；没有消费者时原子仍会保留。运行期事实只以 `informationId` 标识，关系由显式引用表达。

模块用 `onInformation` 订阅某个 Information Kind，并通过 handler 的 `context.register()` 注册下一原子。ModuleHost 会补齐模块 source、直接 `core:caused-by` 与继承的 `core:context`。模块 manifest 必须列出订阅和输出的 Kind；额外 relation 必须为非保留 relation，且在目标 Kind definition 的 `references` 中预先声明。

过滤通过时显式注册下一个 Kind，拒绝时只注册 `filter.decision`。消费者抛出或 reject 时，Core 记录 `consumer.failed`；输入不会回滚，其他消费者继续独立执行。LLM 与投递也分别记录完成或失败的原子。live 订阅只接收当前广播；durable 订阅通过持久投递、租约、重试和终态槽恢复未完成工作，新启用的订阅不回填历史。

## 日志与 API 边界

运行时代码使用 `@kaguya/logger`，不要新增 `console.log/error` 或另一套 JSON logger。应用入口创建根 Logger，模块通过 `createModuleLogger()` 创建 child Logger；需要关联运行事实时使用仓库支持的安全上下文，并保留 `informationId`、Kind 与 source 等非敏感字段。

日志对象必须提供稳定 `event` 字段，不把用户消息、Prompt、模型回答、HTTP body/headers、完整 provider URL、数据库 URL、凭据或原始 provider Error 写入普通日志。默认 redaction 和安全 serializer 只是兜底；新增字段时仍须检查敏感性并补充不会泄漏的测试。

`apps/server` 是 HTTP composition root。Web 与 NapCat 的入站只持有窄 `InformationIngress`，包括 `submit()` 与可选的 `recall()`，不能直接访问数据库、Core 或模块。`POST /api/v1/messages` 的 `202 accepted` 仅表示 HTTP Server 已开始异步提交，不表示模型或投递完成；当前没有回复查询或 SSE。Profile 管理路由与错误码的精确定义见 `docs/reference/http-api.md`。

## 开发命令

```bash
pnpm install
pnpm postgres:start
pnpm postgres:status
pnpm postgres:check
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm test:postgres
pnpm prompt:test
pnpm demo
```

- `build` 构建 TypeScript project references 和 Web 产物。
- `typecheck` 检查 TypeScript project references 与 Web；它使用 build mode，可能更新 `dist/` 和增量构建信息。
- `lint` 检查 TypeScript、JavaScript 和 CommonJS 辅助脚本。
- `test` 运行跨平台的 Vitest 单元与集成测试，不要求外部数据库。
- `postgres:start` 创建或恢复托管实例，等待 `pg_isready`，再检查 PostgreSQL 17、migration 和 Runtime Kind。
- `postgres:status` 只读配置模式、容器状态、健康、版本和端口；`postgres:check` 不启动容器，但会执行数据库检查和幂等同步。
- `test:postgres` 本地自动复用托管实例；CI 显式提供 `KAGUYA_TEST_DATABASE_URL` 时绕过 Docker 和 Profile。每个 suite 只创建并清理自己的随机 `kaguya_test_*` schema。
- `prompt:test` 在阻断外部出口的前提下验证 Prompt 结构，不读取 API key。
- `demo` 使用 selected Profile 的数据库运行确定性信息 DAG，并输出根 `informationId` 与 Kind 计数。

格式与文档检查：

```bash
pnpm format
pnpm format:check
pnpm --dir docs --ignore-workspace docs:check
```

`docs/` 是独立 pnpm workspace，不属于根 `pnpm-workspace.yaml` 的 `apps/*`/`packages/*` 范围。

## 测试边界

测试以外部行为与持久化事实为边界，而不是已删除的事件、工作流或执行关联字段。

- **Schema 与 SDK**：校验 Information Atom、Kind definition、payload、引用规则与模块 API。
- **Engine**：验证 Kind Registry、提交先于广播、同 Kind 消费者并发、因果引用，以及 `consumer.failed` 的隔离和递归保护。
- **Modules 与 Runtime**：验证过滤 DAG、LLM requested/completed/failed、assistant、delivery requested/delivered/failed、关闭 drain 与 ingress 生命周期。
- **Database**：普通测试使用 PGlite；`test:postgres` 收集所有读取测试 URL 的真实 PostgreSQL suite，覆盖账本、索引、可靠执行、Memory、one-shot schedule 与 Model Task persistence，并以扫描门禁防止遗漏；不清空应用 schema、容器或数据卷。当前产品与开发测试的兼容边界见 `docs/developers/testing-compatibility.md`。
- **Config、Server 与 Web**：验证全局 `selectedProfileId`、Profile management、认证、HTTP 响应、窄 ingress 和 setup mode。
- **平台适配器与 demo**：验证平台内容正规化、transport receipt 与 PostgreSQL demo。

测试不得访问真实 Provider、网络或 API key。LLM 使用 `ai/test` 确定性模型；配置使用无效占位凭据，并验证错误、日志和返回值不泄漏明文。时间与 information ID 使用可注入时钟和生成器，不通过真实等待制造测试条件。

完成必要构建后，可按目录运行聚焦测试：

```bash
pnpm exec vitest run packages/engine/src
pnpm exec vitest run packages/runtime/src
pnpm exec vitest run packages/database/src
pnpm exec vitest run packages/platform-adapters/src
pnpm exec vitest run apps/server/src
pnpm exec vitest run apps/web/src
```

`prompt:test` 不是普通 Vitest 用例；修改 Prompt 编译器或断言时，应同时运行相应 Vitest 与 `pnpm prompt:test`。

## TDD、数据库与包依赖

功能和修复遵循小步 RED、GREEN、REFACTOR：先写并运行能表达行为的失败测试，再实现最小改动，最后整理命名与重复。修复 bug 时必须先加入回归测试。涉及信息图的测试应断言已提交原子、Kind 和直接引用，而不是只断言内部调用次数。

PostgreSQL 模式迁移位于 `packages/database/src/migrations.ts`，由 `KaguyaDatabase.migrate()` 在数据库事务中执行。迁移必须保持可重复执行，SQL 值使用参数化查询；payload 是 `JSONB`，原子和显式引用由外键保护，且原子、引用和待投影日志 outbox 在同一事务写入。信息原子与引用只能追加；状态变化应注册新原子，不能更新或删除旧记录。不要在应用或其他包中执行临时 DDL，也不要保留 SQLite 兼容写入路径。

包依赖必须保持单向：`schema` 不依赖其他 Kaguya 包；`sdk` 可依赖 `schema`；`engine` 可依赖 `sdk` 和 `schema`；Runtime 负责组合 Engine、Database、LLM、Modules 与 transport；`@kaguya/composition` 集中一方 Catalog、激活与宿主能力装配；`apps/*` 通过这个边界构造 Runtime 并管理各自的外部资源，基础包不得反向导入应用。新增 workspace 包时，同步更新 `package.json`、TypeScript references、根 `tsconfig.json` 和 lockfile。

## 文档与提交前检查

公开 API、Information Kind、模块边界、环境变量、数据库或依赖方向变化时，同一提交更新 README 和相关文档。架构变更更新 `docs/developers/architecture.md`，模块 SDK 变更更新 `docs/developers/information-modules.md`，HTTP/Profile 变更更新 `docs/reference/http-api.md`。文档只陈述当前代码已实现的能力，不把内部设计稿或计划加入公开导航。

Prompt 模板正文由 `docs/developers/prompt-assembly.md` 直接嵌入源码，修改现有 `.hbs` 内容无需复制到文档。新增、删除或重命名模板，或调整 Light/Heavy 的变量来源、装配顺序、追加分支与 Model Task 输出协议时，同一提交更新该页的说明和片段列表，并运行文档检查。

配置校验模块的变更必须同时覆盖正常配置、Registry 读取失败、Profile schema 错误、平台适配器参数错误和敏感字段脱敏。测试日志或错误断言不得包含 API key、access token、数据库 URL 或完整 Profile 正文。

提交前从仓库根目录运行：

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm prompt:test
pnpm build
pnpm exec tsx scripts/information-architecture.test.ts
pnpm --dir docs --ignore-workspace docs:check
git status --short
git diff --check
```

最后确认没有密钥、数据库 URL、个人配置、日志或 `.data/` 产物进入 diff；没有暂存无关文件；新的公共行为同时有测试和文档；提交信息描述用户或开发者可观察到的结果。

# Cadence 与短心跳测试

涉及 durable schedule 的模块应注入时钟并覆盖重复投递、并发 replacement、lease/retry 及重启恢复。heartbeat 只能通过 one-shot capability 写入事实，不得直接调用 LLM、Runtime turn 或平台 transport；新增 kind 必须补齐 schema、因果引用和幂等 terminal 测试。

## 持续观察与积压恢复

Kaguya 是观察式系统。入站信息先经过廉价过滤，再由快模型稀疏观察并选择 `message`、`wait` 或 `silent`；只有决定行动才进入慢模型正文生成。`turn`、`candidate` 和 `claim` 仅表示持久化调度、幂等和并发控制事实，不定义逐条消息或逐批回合。

Heartbeat 在创建阶段防积压：每 scope 通过事务开放槽共享一个 candidate，开放期间的新消息推进账本水位。普通群消息保持稀疏节奏；私聊、@、回复机器人和高显著信号提升当前观察。已经冻结或执行中的模型任务不因新消息重复启动，终态后按最新水位最多安排一次必要的后续观察。

恢复阶段执行一次爬楼：旧积压先合并尚未消费的来源，再冻结一个认领的输入并终结其他 candidate；身份信息迟到时仍复用冻结来源。不得按历史顺序逐个调用模型或发送。冻结上下文记录积压年龄；`staleAfterMs` 是交给 Light 判断语义时效的分类阈值，不是统一丢弃期限。修改 Heartbeat、Router、Light 或 Heavy 时，必须覆盖开放期间来消息、即时唤醒、旧积压与身份屏障恢复、操作重放、迟到结果、快慢模型及最终动作唯一性，并验证在线查询成本不随历史 candidate/claim 数量线性增长。历史规模测试应同时检查结果与查询范围或索引计划，不能仅以少量样本的耗时作为证明。
