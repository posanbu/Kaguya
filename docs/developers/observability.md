---
title: Runtime 与 Information 可观测性
description: 阅读模块启动、模块诊断与持久 Information DAG 日志。
---

# Runtime 与 Information 可观测性

Kaguya 将可观测性分成三个命名空间，避免把生命周期、临时诊断和持久事实混成同一种日志：

- `runtime:modules` 是 Host 观察到的权威装配与启动状态，包括拓扑顺序、逐实例 starting/started、失败阶段和安全错误类型。
- `runtime:module:<definitionId>` 是模块声明的 best-effort 运行诊断。它不持久化，也不能作为业务事实。
- `runtime:information` 是已提交 Information Atom 经 log outbox 生成的持久事实投影。

## 从账本读取模型指标

工作台的“模型调用”不是另一套埋点。Server 在读取时扫描所选窗口内的 `core.model.task.requested`，再用反向引用索引查找 `core:status-of` 终态。因此请求事实仍是调用频率的唯一基准，一次结构化输出任务即使在 Provider 内部重试，也只占一次调用。

24 小时、7 天和 30 天窗口分别按 1 小时、6 小时和 1 天分桶。归属由请求发生时间决定，终态可以晚于请求。延迟来自所有已有终态；token 仅来自携带 usage 的终态，并同时公开缺失数量。旧的 `promptTokens` / `completionTokens` 字段继续可读，缺少总量时由完整的输入与输出相加。

查询使用 Information Kind/时间索引与 `core:status-of` 反向引用索引，不新增统计表，也不回写账本。返回结果只有 light/heavy 聚合值，不含 Prompt、生成正文、模型凭据或平台消息。当前账本没有可靠的单价快照，费用保持“暂不可用”；未来若提供费用，应在调用终态固化当时价格，避免后来修改配置改变历史含义。

## 逐段定位接话等待

在 info 级别按 `contextInformationId` 关联登记和背景准备，再沿 `informationId` 与事实引用查看模型请求。时间段使用进程内单调时钟，单位为毫秒。

- **runtime.ingress.registered** — `appliedRevision` 在 Runtime 开始接收消息时读取，对应同一服务进程中[配置生效管理](./configuration-lifecycle)的已应用版本。只保存草稿不会改变它。切换中无法确认或宿主未提供时记为 `null`。同一配置跨进程重启后标识可能改变。`durationMs` 从 Runtime 开始处理输入到入站登记返回，包含上下文登记、媒体接入 `mediaMs` 和消息登记 `registerMs`。登记返回可能晚于持久提交。
- **runtime.conversation.prepared** — 首次准备背景时分别记录读取 `readMs`、本地投影 `projectMs`、登记 `registerMs`、候选数 `targetCount` 和目录状态 `resolution`。复用已冻结背景不会再次计入准备时间。
- **model.task.lifecycle** — `requested` 记录中的 `promptBytes` 是已编译提示词文本的 UTF-8 字节数。完整模型请求还可能包含工具、消息、媒体和输出约束。

这些时间只覆盖各自的处理阶段。它们之间可能有排队和主动等待，不能相加当作用户等到第一句话的时间。模型调用耗时、平台回执和真人判断的首句是否有用也应分别报告。

## 阅读终端日志

Pretty 将时间缩短为本地 `HH:mm:ss`，保留明确的日志级别，并用中文模块标题与摘要突出当前发生的事情。模块输入、领域输出和记忆事件使用独立边框，框内把正文与业务字段分区，事件码／DAG 溯源放在框后。它参考的是 MaiBot 在统一 logger 之外使用的 Rich Panel：让一次模块执行的输入或结果有清楚的阅读边界。普通启动、连接状态和未知插件事件仍按日志行展示；调用方的具体描述与额外字段保留。

边框按模块主题着色，正文保持普通颜色，并按终端宽度换行。耗时按毫秒或秒展示，状态区分“已生成”“已送达”“无结果”和“失败”。重定向到管道时，以及设置 `NO_COLOR` 或 `TERM=dumb` 时，保留边框与文字，不产生 ANSI 颜色码。正文中的终端控制字符会转义，避免控制序列改变终端显示。

面板只渲染当前记录，不从账本补读正文，也不把并发请求合成一次调用。JSON 保留机器字段名、完整 ID 和引用；下述新增的 debug 查询文本与记忆正文投影也会出现在 JSON 中。Pretty 格式化本身不改变字段、日志级别或已有脱敏规则。

可在仓库根目录运行以下虚构样例，无需启动服务、读取 Profile 或连接数据库。预览固定使用 debug，覆盖 Light 输入输出、回复、原始记忆写入终态、人物事实、表达习惯及模型失败；长中文和 emoji 用于查看边框换行与截断：

::: code-group

```bash [终端预览 ~vscode-icons:file-type-shell~]
pnpm logs:preview
```

```bash [JSON 对照 ~vscode-icons:file-type-shell~]
pnpm logs:preview --json
```

:::

## 模块输入、输出与记忆框

**Light 与回复** — `model.task.prompt` 的 debug detail 显示完整输入 Prompt 与变量来源；`turn.plan` 显示实际投影出的动作和原因；`message.assistant` 显示生成的正文预览。模型任务失败另有红色结果框，保留失败阶段、错误分类和尝试次数。生成正文不代表平台已经送达，投递结果仍由 delivery 事件说明。

**记忆运行** — `memory.native` 的运行检查集中显示形成、整理、发布、索引和冻结状态。失败批次保留原因与重试记录。Raw 事件投影独立保存原始证据。

**记忆来源与版本** — 人物事实和表达习惯共用记忆节点与发布记录。检查来源、预期版本及实际发布结果，不从模型响应推断成功。

所有框按对应事件的现有日志级别出现，不使用 MaiBot 的 `show_maisaka_thinking` 开关。查询与记忆正文是新增的 debug 内容投影，先脱敏，再截取最多 168 个 Unicode 码点；`contentLength` 记录原始长度，`contentTruncated` 标明是否截断。

## 按级别展开 DAG

默认 `info` 显示业务终态、`attention.observation` 观察结果与 `turn.plan` 规划摘要；`debug` 显示排障所需的主要内部节点；完整 DAG 的机械节点使用 `trace`。Pretty 输出把完整 ID 缩成 8 个字符，并把引用显示成 `relation:短ID`；JSON 始终保留完整 `informationId` 与完整 `references`。

```dotenv
KAGUYA_LOG_LEVEL=info
KAGUYA_LOG_LEVELS=runtime:information=trace
```

这不是交互式折叠。开启 debug 后，每个带 detail policy 的 Atom 先输出原有摘要，再紧邻输出同一 `informationId` 的 `detail: true` 记录。

## Prompt 显示

`core.model.task.requested` 的 info 摘要包含 taskId、activation、tier、实际 provider/model、Prompt 字符数和 variable 数。除 `agent.light.decide` 外，其他任务还包含最多 168 个 Unicode 字符的 `promptPreview`；Light 的输入内容在 debug 展开。debug detail 额外包含完整 Prompt 以及按模块声明顺序排列的 variable provenance、informationIds 与 digest。Pretty 把它们放入输入框的 Prompt 与来源分区；JSON 把相同数据保存在 `promptFull` 和 `promptVariables` 字段。

```dotenv
# 只展开 Information DAG 和完整 Prompt
KAGUYA_LOG_LEVELS=runtime:information=debug

# 只展开一个模块的临时诊断
KAGUYA_LOG_LEVELS=runtime:module:agent.heavy=debug
```

::: warning 内容留存
非 Light 的 Prompt preview、入站内容和 assistant 预览在 info 可见；完整 Prompt 只在 debug 可见。debug 还包含查询文本、记忆正文、人物事实预览和表达习惯。已识别的凭据赋值、连接 URL 和私钥块仍会被替换。debug 内容会进入终端或 JSON destination，生产启用前必须确认访问权限、留存周期和下游采集策略。
:::

## 模块诊断边界

模块用 `defineModuleDiagnostic()` 声明固定 event、消息、级别、严格 payload schema、主投影与可选 debug detail，再把 definition 列入 manifest 的 `diagnostics`。create、start 和 handler 都可调用 `context.report(definition, payload)`。Host 自动添加 definitionId、instanceId；handler 还会添加 source 与 runtime context informationId。

未声明 definition、schema 错误、投影错误或 observer 错误只生成脱敏的 `module.diagnostic.rejected`，不得使模块启动或业务 handler 失败。已经形成 Atom 的成功结果应由 kind log policy 投影，避免再发一条临时成功诊断。

Qwen TTS 插件以 `agent.tts.requested.v1`、`started.v1`、`completed.v1`、`failed.v1`、`cancelled.v1` 和 `fallback.v1` 分别记录请求、执行、产物、失败、回合失效取消和文字回退。Inspection 提供对应只读视图。日志只包含耗时、字节数、失败类别、取消及回退原因，不包含 API Key、供应商响应正文、音频字节或临时下载 URL。完成事实表示持久资源已准备完成；最终是否发送成功仍以 `core.delivery.delivered` 或 `core.delivery.failed` 为准。

模块可实现 `describeStartup()`，在 `start()` 成功后返回一句状态和少量安全 JSON 字段。描述无效或抛错不会否定 Host 的 `module.started`，只会追加 `module.status.failed`。

## 按观察提交消息的检视范围

**查看结果** — 从[入站观察与发言](./continuous/action-lifecycle#从入站观察提交消息)的请求编号追到投递结果。脚本查询返回状态和可用的编号。行动检视保留调用、执行状态与回执关联。原生工具返回 `submitted` 后仍需看最终投递结果。

**隐藏参数** — 账本列表与详情对 `runtime:observed-message` 的投递请求只显示平台和消息类型。管理检视隐藏消息行动的目标、范围和参数、QQ 送达回执内的目标，以及 `message.submit` 工具原始和解析后的参数。共享执行器的旧消息行动也使用这一展示规则。原始授权、提交和回执仍存于受控数据库。现有的聊天记录、入站日志和 Prompt 调试仍可能包含正文，应继续限制访问和留存。

## Gateway / Adapter

Host 先提交内存快照，再记录状态。`server.started` 包含 `runtimeReady`、`adapterHostState` 和 `degradationReasons`。`GET /api/v1/adapters/status` 使用 management token，按 adapterId 排序返回安全状态；`/healthz` 在降级时仍返回 200。

NapCat 的 starting、真实 WebSocket open 后的 connected、disconnected、stopped、disabled 为 info；connecting、reconnect scheduled、stopping 为 debug；连接失败及安全错误类别为 warn。attempt、nextRetryAt 等失效字段随状态转换清除。

每条入站消息只记录一个 Adapter 终态：`napcat.inbound.submitted`、`napcat.inbound.filtered` 或 `napcat.inbound.failed`，Web 同理。终态在 info 输出完整 `messageText` 与来源元数据；submitted 在收到 Runtime 回执时携带 `rootInformationId`。对应的 `core.message.inbound.text` Atom 仅在 `trace` 输出。raw frame、连接 URL、token 和凭据不作为诊断字段输出；消息不可提交时不缓存或重放。

::: warning 完整正文留存
info 日志包含完整用户消息，可能含个人资料或用户主动发送的敏感内容。应限制日志访问并设置适当保留期限；删除数据库消息不会自动删除日志、备份或转发副本。debug 还可能展开现有 Runtime Prompt 详情。
:::

本地 selected `default` Profile 使用 debug / pretty；完整 Information DAG 需要显式启用 `runtime:information=trace`。该修改不改变全局默认日志级别。
