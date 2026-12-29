---
title: 项目状态与路线图
description: Kaguya 当前已实现能力、明确边界和后续演进方向。
---

# 项目状态与路线图

本页只把有代码和测试支持的行为作为当前事实。后续方向可能在 Issue 与 PR 中调整，不应被当作已交付接口。

## 持续 Agent 故事的实现状态

项目以“持续感知、自然互动”为统一故事：相关 Information 到达可以唤醒 Agent，但 tick 不自动等于 turn；模块的订阅单位也不自动等于完整语义输入。完整约束见[持续 Agent 设计原则](../developers/continuous-agent)。

**已经对齐** — InformationAtom 保存不可变证据。`agent.lifecycle` 统一节拍、活动、睡眠唤醒和观察调度，保留的 candidate 只携带通知与水位。Router 在 `observe` 后冻结多条输入，Light 支持 `message | wait | silent`。`memory.native` 统一维护人物、会话、自身、经历和表达记忆，并独立推进形成批次。

**部分对齐** — 当前 `agent.router.turn.*` 同时承载调度、观察和决策生命周期，名称仍容易被理解成逐消息问答；Router 的多输入 turn context 接近 observation，但协议尚未采用这套领域术语。输入与输出按各自节奏推进目前是设计哲学，不是统一并发协议。

**领域设计已形成、实现待完成** — [持续情境契约](../developers/continuous/)承接 #241–#244，提出 scene 映射、冻结快照、独立消费进度、可修订经历与按能力划分的行动生命周期。设计方向已经人工确认，三个专题已给出共同契约、当前协议映射、取舍与验收时序，已由 [PR #251](https://github.com/posanbu/Kaguya/pull/251) 合入；#251 只增加设计文档，没有新增 Kind、数据库结构或运行行为。经历分段策略、协议字段和迁移细节由后续实现任务验证；不宣称已有统一取消、全双工语音或跨 tick 经历形成能力。

## 当前已实现

**情境—行动模型的库级入口** — 新增[独立模型说明](../developers/situation-model/)、版本化 Schema、共同样例和纯装配函数。默认 Router 尚未接入 Agent 级行动账本与检查点。独立 DSH 实现和本项目分别验收，不能把插件的测试结果视为 Kaguya 默认运行链的完成状态。

::: timeline 统一运行入口

- `apps/server` 在同一 Fastify 实例提供 Web UI、HTTP API 与可选 NapCat。
- 开发模式内嵌 Vite middleware，生产模式提供构建后的静态资源。
- Server 只从全局 selected Profile 读取 PostgreSQL 17 与全部持久 runtime 配置；开发命令可管理固定的本地实例。
  :::

::: timeline 持久化信息 DAG

- Core 以 `informationId` 作为运行事实的唯一身份。账本写入同时为已启用的持久订阅登记交付任务；在线广播与持久消费分别运行。
- 入站、过滤、消息意图、LLM、assistant、投递与结果均以显式 Information Kind 和因果引用组成 DAG。
- 过滤通过注册下一 Kind；过滤拒绝只记录 `filter.decision`。
- 消费者、LLM 和投递失败都会保留为失败事实，已提交输入与其他消费者结果不会回滚。
  :::

::: timeline 配置、模型与审计

- 多 Profile Registry 支持创建、完整替换、显式全局选择和受限删除。
- Server 每次启动生成新的 Gateway Token，并在成功监听后打印带 fragment 的完整 Web UI 访问链接。
- Vercel AI SDK Core 统一模型调用、结构化输出和错误分类。
- PostgreSQL 17 信息账本与结构化日志记录持久运行事实。
  :::

::: timeline 信息原子与异步账本

- InformationAtom、显式引用与可封锁 Kind Registry 已实现。
- InformationLedger 提供异步 append、get、getMany 与反向引用 query。
- PostgreSQL 17 生产仓储以追加式事务维护原子、引用和 Kind 集合；PGlite 仅用于普通测试。
- 持久 outbox 将日志作为提交后的单向投影，失败任务保留待重试。
  :::

## 当前能力的边界

**持久订阅与历史回填** — 已启用的 durable subscription 有持久队列，进程重启后可继续领取未完成交付。后来新注册的订阅不会自动回填注册前的全部原子；独立消费者的历史扫描与待处理范围仍需由模块明确建立。

**持续观察端口** — Runtime 提供 `agent:observation` v1，默认 Lifecycle 与 Situation/Router 已接入场景映射、有界冻结、独立进度、defer 到期和启动恢复。清单保存实际读取的 frame、Memory revision 与稳定 run 引用；后台发布仍由 native Memory 自己确认。实现及迁移见[情境与观察](../developers/continuous/observation)。

**可靠任务与外部副作用** — 持久任务已有租约、失败重试和重试耗尽记录，唯一提交槽约束重复结果。它们不等于任意平台、工具或设备的副作用恰好发生一次；请求已发出但回执丢失时的核对、取消和补偿属于后续行动契约。

**模块热更新与沙箱** — 模块是受信任的同进程代码。

**隐式对话分组** — Core 不按用户、群聊、来源或 HTTP 字段建立 session。

**Web 回复读取通道** — `POST /api/v1/messages` 的 `202 accepted` 仅表示已接收；`GET /api/v1/messages` 按 `conversationId` 与游标读取持久消息和成功投递的回复。尚未成功投递的生成文本不会作为已送达回复展示；协议见 [HTTP API](../reference/http-api#公共路由)。

**旧数据自动迁移** — 旧 SQLite 与旧配置索引会被拒绝，不会自动删除或转换。当前数据库内部仍有受限的 Web Memory 约束调整和 lifecycle 投影回填；支持边界与现状见[测试与兼容边界](../developers/testing-compatibility)。

## 后续实施顺序

### 已完成：#38 信息原子与 Kind Registry

定义只依赖 `informationId` 的不可变信息原子，通过 Kind 注册和校验不同载荷，并允许信息 ID 之间建立显式类型引用。

### 已完成：#39 异步账本、PostgreSQL 与日志投影

InformationLedger 已改为异步端口；PostgreSQL 17 实现追加式存储、引用约束和持久日志 outbox。日志从已提交原子单向投影，失败不回滚事实，Server 主链已经使用该账本。

**旧 SQLite 数据自动迁移** — 旧 SQLite 文件与旧配置索引不会自动读取、转换、合并或删除。

## 后续方向

### OneBot 与实时文本双工（分阶段实施）

[设计与验收方案](../developers/onebot-duplex)由[里程碑 #9](https://github.com/posanbu/Kaguya/milestone/9) 和[设计总纲 #346](https://github.com/posanbu/Kaguya/issues/346) 跟踪。核心约束是保留同一个主体对不同会话的连续认识。宿主管理信息来源、可见范围与实际操作结果，主体选择是否开口、何时追问或改变计划。

**已有实现** — [会话背景与目标授权](../developers/architecture#跨会话目标授权) 分开。普通接话使用冻结输入与本地快照，跨会话发送仍有独立复核。可通过[运行观测](../developers/observability#逐段定位接话等待)区分入站登记、背景准备和模型调用。

**规划中** — [主动补查和撤回事件 #348](https://github.com/posanbu/Kaguya/issues/348) 与[通用行动依据 #349](https://github.com/posanbu/Kaguya/issues/349) 分别扩展读取和操作边界。[双工调度 #350](https://github.com/posanbu/Kaguya/issues/350) 验证长考时的插话、资源隔离与未发内容修订。[设置诊断 #351](https://github.com/posanbu/Kaguya/issues/351) 用实际生效配置和瓶颈提示设置者。[真人评估 #352](https://github.com/posanbu/Kaguya/issues/352) 复用既有的发言时点、人物关系与表达习惯，比较回复是否及时、有用，以及额外成本。目标耗时用于验收，不构成对模型服务和平台的承诺。

### 通用媒体与可切换识图（规划中）

[Issue #272](https://github.com/posanbu/Kaguya/issues/272) 和[设计文档](../developers/media-understanding)记录已确认方向，尚未实现。图片、静态表情和动图将共用媒体证据、情境、模型请求与投递链。旧表情模块作为废稿，不作为新方案的实现或兼容基线。

识图采用 `off / native / external` 三档。原生模式仅 Heavy 看图，外挂模式在 Heavy 启动后按需调用。Heavy 在同一次主回复请求中决定文字、纯表情或图文混排，不增加专属表情选择步骤。

Light 继续依据文字和媒体元信息判断参与，可能错过仅存在于图片中的回复意图。本次文档变更不修改运行代码、配置、数据库或模型调用行为。

### 启动恢复与回复时效性（规划中）

启动恢复未完成任务时，旧回复可能在话题结束后继续发送。后续实现需要在恢复处理和实际发送前核对回复是否仍然适用。本项尚未实现，由 [#249](https://github.com/posanbu/Kaguya/issues/249) 跟踪。[#247](https://github.com/posanbu/Kaguya/issues/247) 的观察进度与恢复不能代替回复时效验收。

**判断依据** — 保留原始消息、生成结果和计划发送时间，不因重启重置回复年龄。结合经过时间、后续消息、话题变化、明确撤回及已完成的交流判断是否继续。闲聊接话与仍未解决的明确请求应分别处理，不对全部回复使用同一过期规则。具体时间阈值和重新判断方式在该 PR 中确定。

**处理范围** — 覆盖旧模型结果、待发正文、延迟发送和接续段的恢复路径。过时内容应留下可追溯的取消或过期原因，并结束对应待处理状态。确有必要继续的请求应结合当前情境重新判断，避免直接补发旧正文。已发送但回执不明的情况先核对投递状态，避免重复发送。

**验收场景** — 长时间停机后的闲聊回复不补发。短暂停机后仍有效的请求可以继续。后续消息已解决、改变或取消原请求时不发送旧正文。接续段不在话题失效后突然续说。重复重启不重置时效，也不重复投递。测试同时检查终态、消费进度和检查界面的原因展示。

### Memory 底座与后续分层

原始消息由事件账本与 Raw 投影保存。身份模块维护实体与账号绑定，`memory.native` 统一维护人物关系、经历、会话、自身和表达记忆。在线回合读取固定摘要并执行混合召回。具体边界见 [Memory 模块文档](../developers/memory.md)。

### PostgreSQL 运维演进

当前本地开发以固定 Docker-compatible PostgreSQL 17 实例验收，外部数据库由 Profile 文件显式配置。后续运维能力仍需保持不隐式删除容器、数据卷或用户 schema 的边界。

## 文档状态

当前静态站按 UI 设计、用户文档和开发者架构三层组织，并用根 README、`CONTRIBUTING.md`、Server/Runtime 代码、schema 与 package README 核对事实。历史文档、日期化方案、实施记录和旧站资源已整体移至[冻结归档](https://github.com/posanbu/Kaguya/tree/3622c77bc3d3b9a947bb76082164095284cf6edb)，仅供审计，不描述当前行为。主分支与文档站只维护当前内容，旧 URL 不提供兼容跳转。

后续代码 PR 如果改变公开行为，应在同一 PR 更新对应页面，避免静态站再次与实现脱节。

## 参与方式

先通过 GitHub Issue 确认范围，在独立分支进行小步修改，并运行受影响测试与根质量检查。开发细节见[参与贡献](../developers/contributing)。
