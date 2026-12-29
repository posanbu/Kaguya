---
title: 运行时架构
description: Kaguya 统一 Server、持久化信息 DAG、模块与数据边界。
---

# 运行时架构

Kaguya 的正式服务使用一个长期运行进程。`apps/server` 读取配置根的 `cordis.yml`，用 Cordis 插件树装配配置、日志、Catalog、数据库、Adapter、Runtime、HTTP 和 Web UI；Server 与 `apps/demo` 共用 `@kaguya/composition` 的装配器与 Runtime 业务工厂。`@kaguya/runtime` 负责唯一的 `InformationIngress`、信息 DAG、LLM 生命周期和投递结果。

Core 中每项运行事实都是不可变 `InformationAtom`，且只以 `informationId` 作为身份。外部平台消息 ID、HTTP request ID、用户与群组 ID 仍可作为领域数据，但它们不构成 Core 身份，也不建立 session 或隐式上下文隔离。

在项目的持续 Agent 语义中，相关 Information 到达可以形成一次 wake tick：它提醒系统某个场景发生了变化，但不自动构成 turn、回复或长期记忆。`InformationAtom` 是证据与触发载体，模块订阅的原子也不自动等于模块需要理解的完整业务输入。术语和模块检查项见[持续 Agent 设计原则](./continuous-agent)。

行动仓储在 Memory 发布锁与 action 行锁内裁决开始资格，事务提交后由 Runtime 调用 provider。授权绑定完整执行规格，回执保留原 intent/attempt；运行中的恢复扫描将过期且未确认的 attempt 记为 `unknown`。实际送入后继模型提示的 Memory 补充证据也参与发送前检查，见[持久执行接口](./continuous/action-lifecycle#持久执行接口)。

## 运行形态

```mermaid
flowchart LR
  Browser[浏览器 / Web UI] --> Server[apps/server / Fastify]
  NapCat[NapCat / OneBot] --> Adapter[平台适配器]
  Server --> WebAdapter[Web 平台适配器]
  WebAdapter --> Runtime[KaguyaRuntime]
  Adapter --> Runtime
  Runtime --> DB[(PostgreSQL 17)]
  Runtime --> Core[InformationCore]
  Core --> Host[ModuleHost]
  Host --> Modules[Heartbeat / Arousal / Router / Heavy / 自定义模块]
  Modules --> LLM[LLM execution port]
  Modules --> Outbound[message.outbound.requested]
  Outbound --> Runtime
  Runtime --> Transport[Outbound transport registry]
```

开发模式把 Vite middleware 与 HMR 挂在 Fastify 内；生产模式由同一实例提供 `apps/web/dist`。Web 消息也先规范化为平台 `web`、adapter `web.ui.main` 的入站消息，再异步交给 Runtime。NapCat 是可选 ingress 与 transport，连接失败不会停止 HTTP 服务或改变 `/healthz`。

Linux 工具环境由独立 `kaguya-tools` UID 下的 rootless Podman broker 管理。Runtime 通过 `LinuxEnvironmentClient` 将公开环境身份与临时凭据接入 ActionProvider；broker journal 保存执行物理事实，业务事实仍进入 Information 账本。安装与镜像验收边界见 [Linux 隔离工具环境](./continuous/action-lifecycle#linux-隔离工具环境)。

## Runtime Composition 边界

`packages/composition` 是 Server 与 Demo 共用的正式组装入口。`createMessageCatalog` 提供内置声明；`loadModulePlugins` 从配置根导入显式安装的外部包，合并模块清单并生成冻结的 Kind Registry。数据库预检与 Runtime 接收同一个 Registry 实例，处理器尚未创建时就完成所有 Kind 的冲突和持久契约检查。

`createMessageComposition` 根据实例设置与插件的模型档位申请构造受控能力。插件自行提供模块定义、settings schema、输入输出 Kind、版本与处理器；普通新插件不会引入应用或数据库中的模块 ID 分支。基础包不反向依赖应用，插件申请未提供的宿主能力会在模块创建前失败。

`CordisAssembly` 将宿主资源注册成 Context 服务，并为每个启用模块创建真实 fiber。ModuleHost 仍负责能力图预检、拓扑启动、订阅、可靠执行与有界排空；fiber 拥有对应实例的创建与停止回调。卸载会撤销订阅和能力、取消 signal 并等待在途工作；宿主按逆序逐项等待释放完成，随后才关闭数据库。Cordis 实时事件不替代持久总线或账本。

Server 在启动及显式配置应用时冻结插件树、设置和已导入包。重载暂停入站并切换 Runtime/Adapter 子树，保留 HTTP、认证与数据库；失败使用旧声明快照恢复。历史 Kind 元数据独立于当前激活集合保存，兼容读取只产生投影，不修改 Atom。Demo 使用内存默认树与确定性模型，入口命令保持不变。

## 持久化优先的信息流

`InformationCore.register()` 是唯一的原子写入入口。它生成信息原子并完成 Kind、payload 与引用校验，提交 PostgreSQL 账本；提交成功后，Core 取得该 Kind 的当前消费者快照并并发执行消费者。

```mermaid
flowchart LR
  External[Web 或平台输入] --> Normalize[Gateway / adapter 正规化]
  Normalize --> Ingress[InformationIngress.submit]
  Ingress --> Context[core.runtime.context]
  Context --> Inbound[core.message.inbound.text]
  Inbound --> Persist[校验并提交 PostgreSQL]
  Persist --> Broadcast[当前消费者并发广播]
  Broadcast --> Identity[Identity terminal]
  Broadcast --> Heartbeat[Durable heartbeat]
  Heartbeat --> Candidate[Wake opportunity / turn candidate]
  Candidate --> Situation[情境运行: 装配并冻结]
  Identity --> Situation
  Situation --> Arousal[注意模块: observe / defer]
  Arousal -->|observe| Router[Router: Light 判断]
  Router -->|message| Intent[agent.router.message.intent.requested]
  Router -->|wait| Wait[agent.router.wait.requested]
  Router -->|silent| Silent[agent.router.turn.silent]
  Intent --> Heavy[Heavy: 正文生成]
  Heavy --> LLM[Model Task / assistant / delivery]
  Broadcast -->|消费者失败| Failed[consumer.failed]
```

提交失败时不会广播；提交成功后，即使没有消费者，原子也保留。广播只面向注册瞬间的消费者快照，多个消费者独立并发执行，不存在优先级、拦截器、短路或定向派发。后来注册的消费者不会收到历史原子。

Web HTTP 请求只允许文本和 requestId。Web adapter 会补齐平台、sender 与 target 等规范字段；其他平台入站还包含经过 schema 校验的 adapter、平台消息 ID、self ID、destination、sender 和 mentions。adapter 原始 payload 不进入事件或持久化 metadata。

HTTP `202 accepted` 在 Web gateway 接收消息后立即返回；Runtime dispatch 在后台继续。该状态不证明事件链、模型调用或投递已经完成。

当前协议保留 `agent.heartbeat.candidate`、`agent.router.turn.*` 和 `agent.light.decision.completed` 的持久身份。新增 `agent.situation` 承接证据边界、冻结、Focus、行动和终态。`agent.router` 只保留冻结后的 Light 判断。配置装配自动为每个 Router 派生对应的情境运行实例。

默认在线链如下：

```text
证据入账 -> Heartbeat candidate -> claim -> 身份就绪
  -> turn.context.completed -> 原始证据冻结 -> agent.situation.frozen
  -> 注意模块读取元信息
     -> defer: 保留未读范围，等待新观察
     -> observe: Router 调用 Light
        -> message: Heavy 使用同一冻结输入
           -> 保存原生返回 -> 行动决定 -> delivery.requested
           -> delivery.started -> delivered / failed / unknown
        -> wait: 保存等待期限
        -> silent: 保存沉默决定
        -> 模型失败或取消: turn.failed
```

从证据入账开始读。冻结发生在注意模块之前。注意模块不读取正文。Light 只判断回应、等待或沉默。Heavy 才解释情境并决定普通回应内容或沉默。Light 与 Heavy 逐字共用冻结的原始证据，Heavy 另接入原生模型历史和已记录的实际结果。

同一 scope 的 claim 带单调 generation。新 candidate 在旧 Light 决策前到达时，可以将旧分支标为 `superseded`。取消或被替代的迟到结果不能派生当前行动。重试复用持久化请求，新观察才形成新快照。

观察水位、模型完成和执行结果分别记录。`defer` 不推进观察水位。`observe` 只表示本批输入进入观察，不能据此推断已回复或投递成功。模型失败不生成沉默事实，也不立即反复处理同一失败输入。

发送前先持久化 `core.delivery.started`。进程恢复后，已有发送标记却没有回执的请求记为 `unknown`，不自动重发。旧版本没有发送标记时，已领取过的投递同样按未知处理。明确失败只来自实际失败回执或发送前的确定性拒绝。

旧订阅身份继续承接已持久化的队列。原候选注意入口只负责兼容排空，新冻结钩子使用独立订阅 ID。原 Router 的情境和行动订阅保留持久 ID，防止切换模块后重复处理外部动作。

每条派生边都带有直接输入的 `core:caused-by` 引用，并继承唯一的 `core:context`。跨入站合并时，模块只能把 context 重定位到当前 handler 通过声明式 Selector 选出的 `core.runtime.context`。Model Task、消费者重试耗尽和投递失败都是账本事实；平台发送成功后注册 `core.delivery.delivered`，并由情境运行模块写入唯一 turn terminal。

## 消费者失败不会回滚已提交事实

Server 启动时打开 Profile Registry 与显式模块实例文件，检查全局 selected Profile，并先验证数据库连接、PostgreSQL 17、严格数据库 schema v2、`router-light-heavy.v2` 协议标记与 Runtime Kind。随后才为 light/heavy target 创建模型客户端。Provider key 只存在于权限保护的 Profile JSON、配置管理器和 provider factory，不进入模块 settings、信息原子、Prompt 或日志。AI 与数据库连接检查独立执行；schema 不兼容则在任何监听前退出。完整流程见[配置生命周期](./configuration-lifecycle)。

`consumer.failed` 的消费者若再次失败，或失败事实无法提交，Core 只交给 bootstrap 诊断边界，不递归生成失败原子。Core 不自动重试该失败通知，也没有内建工作队列。

## 配置、模型与数据边界

selected Profile 的 `runtime.databaseUrl` 是 PostgreSQL 连接真值，必填的 `databaseMode` 区分开发工具可管理的本地实例与完全外部的实例。Server 通过 `KaguyaDatabase.connect()` 建立连接并拒绝非 PostgreSQL 17；Runtime 启动时在一个数据库事务中执行可重复的迁移。`information_atoms.payload` 使用 `JSONB`，Kind、原子和显式引用由外键保护；原子、引用与日志投影 outbox 在同一事务写入，随后才由 outbox runner 投影日志。原子与引用由数据库触发器保持 append-only。

Profile Registry 维护一个全局 `selectedProfileId`。Server 在启动时只读取该 Profile 并构造共享 light/heavy 模型解析器；模块 settings、入站 payload 和信息原子不携带 `profileId`，也没有回退到其他 Profile、Provider 或模型的路径。

同一 Profile 还提供 host、port、Web 路径、CORS、可信代理、限流、日志、allowlist、Memory、平台与插件。应用环境只定位 `KAGUYA_CONFIG_ROOT`。Gateway Token 是每次启动生成的临时 capability，不写入 Profile。NapCat UI/API 只读写 selected Profile 的平台条目。

### 结构化模型输出

Light、Heavy 等结构化 Model Task 需要符合业务 schema 的结果。Server 按每个 tier 实际选中的 Provider 解析输出能力：只有 `settings.supportsStructuredOutputs === true` 才把 `generationOptions.structuredOutputMode` 设为 `schema`；缺省或为 `false` 时设为 `json`。能力选择与同一 tier 的思考参数、硬超时和推荐时长一起传给 LLM client，不跨 Provider 继承。

`json` 模式通过 `Output.json()` 请求 JSON，再由 LLM client 使用任务输入 schema 本地校验；`schema` 模式通过 `Output.object({ schema })` 请求服务端 JSON Schema 约束。Chat Completions 接受 JSON 格式并不证明服务端支持 JSON Schema，系统不会因此把 Provider 的支持标志改为 `true`。当前 OpenAI-compatible 路径仍使用 Chat Completions，不新增 Responses API 能力。

JSON 模式首次出现空输出、JSON 解析失败、schema 不匹配或截断时，至多重试一次；schema 模式只进行一次结构化尝试。重试共用该逻辑调用的硬超时和取消信号，并累计已知 token usage，不能重置预算或产生第二组 Runtime 任务生命周期。格式恢复失败后，`core.model.task.failed` 和日志通过 `structuredOutputFailure` 区分 `empty`、`invalid-json`、`schema-mismatch` 与 `truncated`，并记录 `attemptCount`；诊断不持久化模型原始响应或 Provider 响应体。

客户端的输入校验器由任务的 JSON Schema 重建；完整任务 schema 的自定义 refinement 与 transform 仍由 Model Task 执行，冻结索引和目标授权继续由业务模块检查。这些上层检查失败仍安全闭合，不属于格式重试范围。

## 启动与关闭顺序

启动先读取基础配置并创建 AdapterHost，再独立检查 AI 与数据库。两者就绪时由 Host 注册 transport 并启动 Runtime；成功后一次性开放 ingress。随后启动 HTTP，再并发启动各 Adapter。下游失败仅使服务降级，Profile 不可读、基础配置无效或 HTTP 无法监听仍终止启动。

正常关闭先停止 ingress，等待 Runtime 在途 dispatch，停止 ModuleHost，再关闭数据库、Web 资源和 Logger。这个顺序避免新消息进入已经开始释放的基础设施。

## AdapterHost

HostedAdapter 定义身份、平台、可选 outbound transport、只读 targetDirectory、start/stop 和状态上报回调。Server 的 AdapterHost 统一负责生命周期、allowlist、入站日志、提交和内存快照。单个 Adapter failed 不改变 Host 的 running 状态。状态采用 lifecycle、connectivity、ingress 三个正交维度；connected 不代表可以处理消息，Web connectivity 固定为 not_applicable。

Runtime 绑定在启动时固定，修复后重启，不支持热绑定、缓存或重放。为兼容 Runtime 的既有约束，transport 在 Runtime start 前注册，ingress 在 start 成功后才开放。

## 独立 Memory 后台链

独立的记忆图由 `KaguyaDatabase.memoryGraph` 保存到 PostgreSQL 的 `memory_nodes` 与 `memory_edges`。节点只有 ID、metadata 和正文三列，边保留方向与关系类型。工作台 `/memory` 通过受管理认证保护的 HTTP 接口检视和手动维护；该路径不调用模型或启动自动提取。节点与边在单条 SQL 快照中一起读取，删除节点由外键清理其关联。存储与接口契约见 [Memory 文档](./memory.md#节点与关联存储)。

Memory 开启时，composition 自动加入原始写回模块；配置相应 provider 后才加入索引与认知模块。三者均属于 `@kaguya/modules`，使用 Reliable Runner、版本化 Memory capability 和唯一终态。Runtime 只创建仓储、检索策略、宿主 capability 与生命周期，不编写提取或演化规则。Reliable Runner 按订阅保持至多一个在途任务，空闲订阅独立领取下一条，慢后台 provider 不阻塞在线链后续步骤。

原始消息、可重建 pgvector 投影和外部认知结果分层。回填使用有界 keyset page 与显式 continuation；认知只接收同范围的已持久化文档快照。在线 Router 仅消费此前已完成且带直接证据的快照。详细配置与限制见 [Memory 认知层](./memory.md)。

## 跨会话目标授权

### 被动背景与在线查询

**消息入站** — OneBot 适配器正规化发言人、群内角色、提及和回复关系。Router 与 Heavy 通过独立的 `kaguya:conversation-context` 能力读取同一份 `agent.router.conversation.context.frozen`。投影只接收冻结输入、已有历史和同步的 `peekTargets`。目录缺失时保留本轮输入，Web 不读 QQ 目录。复用持久化投影不会自动恢复跨会话权限。

**目录更新** — AdapterHost 在连接、Runtime 与入站都就绪时按 adapter 预热。每次完整查询成功四分钟后再刷新，失败清空并在三十秒后重试。刷新尚未返回时旧快照最多可用五分钟。暂停、停止与断线移除快照和计时器。旧连接的迟到结果不能写回。目录视图带登录账号、连接代次和观察时间，来源账号缺失或不一致时跳过补充。只提供 `listTargets` 的实现仍可用于管理端在线查询。

**投影边界** — 先区分账号与平台，再按目标去重。当前来源可补充群名和规模，额外目标默认按出站白名单过滤。被隐藏的同名目标参与歧义检查，既不展示也不占候选额度。已有事实中的群名核实时间取自目录的观察时间。无快照与已成功读取空目录分别表现为 `unavailable` 和 `available`。

### 行动与最终裁决

Server 将生效的 GatewayAllowlist 和 AdapterHost 目录注入 Runtime。自动跨会话路由和管理端两阶段批准复用 MessageTargetService。运行中的 `kaguya:message-authorization` 提供路由、正文准备和暂存。私有授权记录绑定具体 intent、assistant、目标、连接代次及有效期，重启后失效。

来自快照的候选只有不透明引用。自动跨会话路由对原 adapter 在线复核登录账号、连接代次、出站权限和目标。按名称选择时还会核对名称及其唯一性。其他账号的目录超时不会阻塞这次复核。管理端的全局查询继续要求所有参与目录返回完整结果。普通当前会话回复沿用现有出站检查。

管理端批准的说明保存在 `agent.router.message.target.authorized`，作为独立冻结上下文。跨会话 intent 沿用 target/turn/memoryInformationIds 契约，引用该上下文及独立 candidate/claim；candidate 保留原观察触发溯源并标记 managementAuthorizationId，Router 不为它重复规划。正文确认产生 `agent.heavy.message.content.confirmed`，唤醒 Heavy 共用的 release 函数创建原有 delivery 请求。

最终目的地检查覆盖错误模块输出、重放及配置显式应用后的恢复领取；拒绝使用不含目标 ID 的失败 payload。成功投递的跨会话 assistant 可通过确认因果链进入目标会话历史。接口见 [HTTP API](../reference/http-api.md)，操作见[跨会话消息](../guide/message-targets.md)。

## 从观察到消息投递

宿主选择是否安装 `messageAuthority`。[按观察提交消息](./continuous/action-lifecycle#从入站观察提交消息)和已启用的原生 `message.submit` 工具复用现有 delivery 与 ActionStore。执行器从登记槽、观察与决策重建发送依据。即使请求复制了合法决策的引用，登记槽不匹配也会拒绝。旧模型路径仍可读取原有决策和回合。旧请求只保存回合编号时，若同一回合的观察已被替换，延迟到达的请求仍按原观察检查并拒绝执行。新版本需要单独授权。

一次观察可以产生任意多次独立发送。每次工具调用沿用已登记的行动编号，脚本可以保存自己的 `operationId`。正文路径按产生该条消息的模型结果登记授权输出，多实例重复处理同一个结果时保留各自的草稿，只登记一次授权输出。每个投递请求独立记录执行状态和回执。这个边界允许模型先回应、稍后补充，也允许它自行停止。

数据库增量建立 `information_message_operations` 和 `information_message_grants`。前者按入站锚点、实际目标和操作标识串行比较版本并登记唯一执行权。后者保存每个版本的观察依据、目标、内容摘要、有效期和策略版本。最终检查与取消使用同一行动锁，平台调用在事务外进行。跨受众额外核准具体文字。没有完整观察的历史请求保留原兼容语义。

**查找历史位置** — 情境快照按会话和登录身份分开。查找单类事件时，存储层用事件类型与范围的等值条件定位上一次快照，再按登记位置补读新增结果。缺少该范围快照时仍须检查已有模型历史，首次接入或升级后重建的成本应单独测量。

## 观察式调度与创建阶段防积压

系统在入站通知注册时直接为所属 scope 产生非语义观察机会，不把每条消息定义为必须回复的回合。Arousal 不调用模型、不读取正文，维护初始为 `awake` 的持久化唤醒状态，并按通知、Focus、周期复查和 one-shot 时间事实决定 `observe | defer`。observe 后 Light 才独占相关性、话题选择、参与价值及 `message | wait | silent`。正文生成仍只发生在获准 message 后。`turn`、`candidate`、`claim` 是持久化调度、幂等与并发控制事实，不保证逐条回复。

Heartbeat 以 `openScope` 和成功观察水位聚合同 scope 通知，不为普通入站安排 timer。Arousal awake 时普通机会直接 observe；asleep 时 defer，消息继续积攒且不推进水位。全局活动更新最近消息和空闲 deadline，但不会自行唤醒 asleep；夜间边界和五分钟周期唤醒各有独立 one-shot，周期到期为仍有积压的会话创建 recheck。私聊、Web 输入、@机器人、回复机器人、全体提及和有效 Focus 可重新唤醒；回复归属优先使用平台 senderId，缺失时核对同目标的已投递消息标识。Light 的 wait 继续使用独立预算。

观察后的 Light 将完整输入、同范围历史、核验后的引用正文和可选记忆放在一起判断。记忆查询分摊最近八条不同输入的 512 字预算，通过原文稀疏检索和可选认知快照提供有来源的背景。兴趣只作为已召回的来源证据，不进入 Arousal，也不作为自动发言开关。没有相应证据时，模型不能凭空补造兴趣。

`agent.light.decide` 使用本轮收紧的输出 schema：焦点索引必须落在冻结输入范围内，等待耗尽时只接受 message 或 silent。模型结构修复仍最多一次，失败或取消记录为失败终态，不生成沉默决定。话题理解、自然参与及是否等待仍由 Light 决定，宿主只约束结构和预算。旧协议账本不会由新版重放。

候选注册携带 `openScope`，数据库在同 scope 的 head 行锁内竞争。并发通知或到期信号只得到一个开放 candidate；每个信号的操作别名仍指向原赢家，所以旧信号重放不会开启新一轮。等待 schedule 记录前驱 candidate，避免旧等待到期信号在后续观察完成后重新启动模型。指定 `agent.router.turn.terminal` 终态释放槽，平台投递和授权边界保持原有职责。

开放期间入站账本保存待观察集合，普通和即时唤醒分别按 candidate 去重。Candidate 只冻结上次成功观察之后的排他下界、本次机会的包含上界、未读数量和平台信号，不冻结正文集合。情境运行模块先按候选边界冻结 turn context，最多读取 1000 条。Arousal 之后决定是否 observe。只有获得 observe 的 context 才以 `observedThroughInformationId` 推进成功观察水位。defer、重复 delivery、调度失败或进程重启都不单独推进水位。上界之前进入当前 turn，上界之后留给下一次观察。水位按持久化位置而非消息时间戳推进，因此相同或迟到时间戳不能越界。

## 恢复阶段一次爬楼

重启或竞争遗留开放 candidate 时，情境运行模块继续使用候选冻结的上下水位，并在身份屏障就绪后保存同一有界证据集合。冻结记录保留 claim 的 `core:uses-context` 来源。Arousal defer 时保留已冻结记录，只有 observe 才进入 Light。身份结果迟到时仍复用原边界。Light 决策提交和最终发送继续由既有操作槽、终态槽与执行租约保护；迟到结果在派发前重新检查当前终态。

在线 Selector 从 `information_lifecycle` 的开放集合读取 candidate，并按 scope 的注册位置索引读取最近 claim。该投影和 `information_scope_heads` 可变，业务原子和引用保持只追加。数据库启动时首次建立并回填投影，后续启动不重复扫描历史；写入原子、关闭投影和可靠执行意图同事务提交。历史规模与恢复测试分别验证开放索引查询和合并动作唯一性。

## 持续自我、状态与活动

`agent.continuity` 使用单一 `self:kaguya` Memory。角色种子、内部选择、实际经历和能力证据各有来源类型。活动执行与约定履约由独立存储端口拥有，Memory 只保留认识和经历引用。数据库在同一事务追加 Information 并更新活动、状态、预算及资源投影。

宿主提供能力配置、时间、权限、执行事实和预算。模型只提出主观评价及候选选择。评价保存后，活动选择冻结新输入。Router 冻结同一组事实供 Light 和 Heavy 使用。主活动位置与需要主行动工具的聊天共用，旧意图和回执跨重启复用。未知写入先核对原操作，失效环境回执不能作为已核对资源或能力证据。

本模块默认关闭，自主运行另行启用。完整职责、启停、迁移及回退说明见[自我、状态、活动与关系](./continuous/self-activity)。模型质量与真实平台验收边界见[验收记录](https://github.com/posanbu/Kaguya/blob/codex/continuous-agent/promptfoo/RESULTS-CONTINUITY-20261113.md)。
