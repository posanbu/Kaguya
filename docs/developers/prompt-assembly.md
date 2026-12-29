---
title: LLM Prompt 装配与模板原文
description: 查看 Light、Heavy 与结构化输出协议的生产模板，以及最终请求文本的形成方式。
---

# LLM Prompt 装配与模板原文

本页代码块在文档构建时直接读取仓库里的 `.default.hbs` 文件，显示的是生产模板原文，不另存一份副本。修改现有模板正文后，重新构建文档就会显示新内容。仓库源码也可以从 [模块模板目录](https://github.com/posanbu/Kaguya/tree/main/packages/modules/templates)和 [LLM 协议模板目录](https://github.com/posanbu/Kaguya/tree/main/packages/llm/templates)直接打开。

模板中的双花括号标记在每次请求时填入动态变量；`if`、`each` 块控制条件和循环；静态 partial 插入下方对应的子模板。本地 `*.local.hbs` 覆盖可编辑资源时，运行时使用 local 内容，因此某次请求的最终文本应以请求详情中的持久化 Prompt 为准。

当前模板声明包含 Light、Heavy、身份、统一 Memory 和 QQ 表情任务。人物画像与表达习惯共用 Memory 整理模板。

[情境—行动上下文模型](./situation-model/)的公共契约保持 `1.0.0`。默认链由 `agent.situation` 冻结证据和已有行动结果，再依次触发注意模块、Light 和 Heavy。原生消息使用独立的运行时扩展 `version: 1`。

`bootstrap` 保存建档事实，不表示认识程度。`context_bootstrap` 统计实际装配的历史、固定记忆和动态召回。最终预算裁剪后，记忆计数及人物节点关联同步更新。账号解析成功不证明彼此认识，可见历史为空也不证明第一次见面。

情境人物卡片按所选请求中的 `ownerId` 展示 `native_memory.fixed` 原文，并提供背景和证据变量原文。它不读取当前人物图补写旧请求。

## Light：决定是否交给 Heavy

情境运行模块先等待原始 Memory 写入越过本轮账本上界，再冻结 `global_context` 与 `scope_context`。前者只附上经过受众筛选的自身活动与状态，不再拼接各会话的原始事件。后者包含当前会话近十分钟、窗口前最近三十条语义事件及全部带“未读”标记的本轮入站原文。两块文本及完整来源 ID 持久化在同一个冻结事实中。Light 还读取身份、选中记忆、平台参与策略、当前会话背景和 `decision_state` 中的动作及等待预算。[变量编译位置](https://github.com/posanbu/Kaguya/blob/main/packages/modules/src/first-party/router/light.ts)、[原始 Memory 读取](https://github.com/posanbu/Kaguya/blob/main/packages/database/src/raw-event-store.ts)。

冻结事实生成后，注意模块只读取元信息。允许观察时，独立 Router 调用 Light。`defer` 保留未读范围。当前 Light 任务输出 `message | wait | silent` 和结构化原因码。`message` 只附带必要的目标信息，不传话题、回复动作、焦点、语气或写作建议。Model Task 不再保存版本字段；已完成任务的请求仍保留原始 Prompt。

`conversation.resolution.targets` 来自当前账号最近一次有效的本地目录观察。额外群名与相关私聊按出站白名单过滤。`resolution.status=unavailable` 表示本轮缺少可用候选依据。普通对话仍可使用当前人物和引用，明确的跨会话请求不能改发到来源。

Light 可根据简称、关键词或描述选择群。`relation=available` 表示目录候选，`status=resolved` 表示快照中存在可选引用。两者都不能证明用户意图。宿主在线复核引用、名称、出站白名单与连接代次。候选目录不含目标群正文，也不会传给跨会话正文生成任务。

QQ 群的 `conversation.background.currentGroup` 只在本轮可用。角色取自本轮群消息的 `sender.role`，按参与者标签关联，同一发言人以最后一次有效上报为准。群规模取自现有 `get_group_list` 回包，缺少有效人数时省略。当前群的角色和规模不进入原生历史的会话背景。可选群的 `groupSize` 随不透明引用冻结，角色、人数和群名均不授予权限。

::: code-group

<<< ../../packages/modules/templates/light.decision.default.hbs [Light 主模板 ~~vscode-icons:file-type-handlebars~~]

:::

`bootstrap_policy` 和 `platform_policy` 来自以下模板；平台策略按 QQ、Web 或默认资源选择。

::: code-group

<<< ../../packages/modules/templates/light.bootstrap-policy.default.hbs [冷启动策略 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/light.platform-policy.default.hbs [默认平台 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/light.platform-policy-qq.default.hbs [QQ 平台 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/light.platform-policy-web.default.hbs [Web 平台 ~~vscode-icons:file-type-handlebars~~]

:::

Light 是 `object` Model Task。Runtime 先把任务输出 schema 转为 JSON Schema，将下方协议追加到正文末尾，然后保存 `core.model.task.requested` 并发起模型调用。[协议装配位置](https://github.com/posanbu/Kaguya/blob/main/packages/runtime/src/model-task.ts)。

::: code-group

<<< ../../packages/llm/templates/structured-output-json.default.hbs [JSON Schema 协议 ~~vscode-icons:file-type-handlebars~~]

:::

## Heavy：回复、沉默与按需补查

Light 选择 `message` 后，Heavy 根据消息意图取得同一个原始 Memory 冻结事实，逐字复用 `global_context` 与 `scope_context`。Light 不生成供 Heavy 使用的情境摘要。新的 `native_memory` 区块承载统一记忆快照，旧人物画像和独立表达选择不再进入新请求。场景和 `conversation.background` 继续描述会话。两块事件文本共以 32,000 字为目标预算；三十条历史保底与未读原文不裁剪。[上下文选择](https://github.com/posanbu/Kaguya/blob/main/packages/modules/src/first-party/heavy/message-context.ts)、[变量编译](https://github.com/posanbu/Kaguya/blob/main/packages/modules/src/first-party/heavy/message-prompt.ts)。

以下是 [Heavy 主模板](https://github.com/posanbu/Kaguya/blob/main/packages/modules/templates/heavy.default.hbs)，其中 `behavior_policy`、`platform_style`、`scene`、`bootstrap`、`global_context`、`scope_context`、`memory` 会替换为后续模板渲染结果；`persona`、身份、时间、冻结事实和上下文状态也在请求时填入。新请求没有独立的 `history` 或 `turn` 文本段。

::: code-group

<<< ../../packages/modules/templates/heavy.default.hbs [Heavy 主模板 ~~vscode-icons:file-type-handlebars~~]

:::

### 原生接续与行动结果

Heavy 普通回应任务追加 `action_records`。这些记录来自冻结边界内已保存的模型结果、行动终态和投递回执。装配过程不推断承诺、待办或行动理由。

有序图片回复可包含 `contentSegments`，按原顺序列出文字与 `mediaRef`。每个媒体 ID 必须来自当前宿主冻结的可用媒体输入；`text` 等于全部文字段的拼接，纯图片回复可为空。模型不能提供 URL、文件路径或模型请求 ID。Heavy 保存实际请求身份，Runtime 另行核对生成链、媒体快照、目标场景和字节摘要，再进入既有投递流程。文字回复继续省略 `contentSegments`。

Model Task 在调用前保存实际 `messages`。请求以同一冻结输入重试。完成后保存服务返回的原生消息、推理项与协议元数据。沉默也保存这些内容。取消或已被替代的结果不进入后续接续。Light 与 Heavy 的记录分开。

LLM 客户端接受文本 `prompt` 或结构化 `messages`，两者互斥。Heavy 接续只保留来源回合和实际目标都属于本会话、登录身份一致的兼容模型返回，再附上已记录的执行结果和当前冻结 Prompt。历史索引带有会话范围，读取时仍核对来源。旧请求保留原貌，不能据此推断旧输入已经清理。模型身份改变时，只在工具交互闭合后开始新的请求历史。不可读数据保持原形，不转写成正文。

原始证据窗口仍使用既有 32,000 字目标预算。接续的基础上下文按 UTF-8 JSON 字节检查 128,000 字节上限。冻结媒体另行计量，上限为 30 MiB；最终请求的字节上限为基础预算加已保存的媒体字节数。这是保守容量约束，不是精确 token 计数。先保留未完成行动、等待、未知结果和未配对工具，再选取可容纳的近期闭合片段。必要内容仍超限时记录受阻，不调用摘要模型。原账本记录不删除。

带原生工具的请求在选择历史前先扣除模型名、工具声明和选择方式的 JSON 字节。模型请求发出前仍按同一口径检查总量。正文中的记忆按[记忆预算](./memory)裁剪，嵌套 JSON 的转义也计入字节数。

新建的 Heavy 正文工具运行会核实末尾的 `native_memory` 是否来自当前冻结观察，检查会话范围、冻结时间、发布位置和固定摘要。若核实通过，步骤中未变化的记忆在模型可见文本里用 `{"source":"native_memory"}` 指向已展示的内容，避免把已裁剪的原话再次展开。工具查询得到的新快照和补充证据仍按原协议展示。账本中的 `native_tool_step` 变量保留完整原始步骤，用于重放和行动取证。检查模型实际可见内容时以请求的消息文本为准。已有工具运行继续使用创建时冻结的装配方式。

界面只展示服务实际提供的可读推理。没有内容时显示“未提供”。模型错误单独显示，不转换为沉默。

### 行为、平台与场景

`behavior_policy` 来自通用规则；`platform_style` 选 QQ、Web 或默认资源；`scene` 根据群聊/私聊及积压状态渲染；`bootstrap` 表达冻结的可知状态。

::: code-group

<<< ../../packages/modules/templates/heavy.behavior.default.hbs [通用行为 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.platform-style.default.hbs [默认风格 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.platform-style-qq.default.hbs [QQ 风格 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.platform-style-web.default.hbs [Web 风格 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.scene.default.hbs [场景 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.bootstrap.default.hbs [上下文可靠性 ~~vscode-icons:file-type-handlebars~~]

:::

### 原始事件背景与记忆

事件描述由各 Information Kind 专属包装器在冻结时生成；成功投递与失败尝试有不同状态措辞，入站原生回复关系保留在描述中。没有证据链的事件不显示。请求、草稿和模型任务不作为独立背景事件。显式引用的历史消息使用以下模板排版。统一 Memory 由后述快照段注入。

::: code-group

<<< ../../packages/modules/templates/heavy.memory.default.hbs [记忆列表 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.memory-item.default.hbs [单条记忆 ~~vscode-icons:file-type-handlebars~~]

:::

### 条件追加与授权发送

普通回复在有冻结会话背景时，于主模板后追加 `conversation-background`。Light 与普通 Heavy 请求还由宿主强制追加 `native_memory`，包含固定摘要、动态结果、版本和降级信息。固定摘要不占动态召回额度，表达记忆只影响措辞。已获授权的跨会话发送使用独立的 automatic/admin 模板，输入为已批准的 `instruction` 和可用的冻结背景。[分支位置](https://github.com/posanbu/Kaguya/blob/main/packages/modules/src/first-party/heavy/index.ts)。

自动跨群发送时，宿主用已授权的引用在本轮冻结目录中查找唯一的 `targetGroup`，向正文生成提供群名和可用的规模。这里不附带来源私聊的人物、角色、历史或其他候选。授权说明本身仍可能含有私有信息。配置 `messageAuthority` 后，宿主在生成前检查说明，在投递前另行检查具体正文，跨受众必须两次通过 `release`。

::: code-group

<<< ../../packages/modules/templates/heavy.conversation-background.default.hbs [会话背景 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.authorized-automatic.default.hbs [自动授权 ~~vscode-icons:file-type-handlebars~~]
<<< ../../packages/modules/templates/heavy.authorized-admin.default.hbs [管理员授权 ~~vscode-icons:file-type-handlebars~~]

:::

普通回复的 Heavy 任务为 `object` Model Task，返回 `{"action":"message","text":"..."}` 或 `{"action":"silent"}`。选择 silent 时记录事实并结束回合，不创建 assistant 或投递。已授权的跨会话发送使用 `text` 模式。Runtime 核对变量的来源 ID，保存最终 `prompt.text`、模板和 digest；结构化任务追加 JSON Schema 协议。请求保存了 `messages` 时，LLM client 使用这些消息，包括已追加的冻结媒体；否则使用保存的 `prompt.text`。这条 Model Task 路径不另传 `system` 字段。[持久化与调用](https://github.com/posanbu/Kaguya/blob/main/packages/runtime/src/model-task.ts)、[LLM client](https://github.com/posanbu/Kaguya/blob/main/packages/llm/src/client.ts)。

## 查看某一次请求的完整文本

在开发者控制台打开模块的模型请求，进入“完整 Prompt”。那里展示的是该次 `core.model.task.requested` 保存的已渲染文本，经过秘密脱敏；不会用当前模板重新生成。Light 与 Heavy 分别有请求目录。也可使用[单次请求详情 API](../reference/http-api)。

## 修改时保持同步

模板正文直接由上述代码块读取，改动 `.hbs` 后文档构建会自动更新展示。新增、删除或重命名模板，以及修改变量来源、装配顺序、条件追加、授权分支或 Model Task 协议时，同一变更应更新本页的说明、片段列表和链接，并运行 `pnpm --dir docs --ignore-workspace docs:check`。

## 记忆形成模板

`memory.native.form` 从真实来源及已有记忆版本形成修订。正文来自同一 default/local 资源机制，输出仍由来源、作用域、版本和层级规则校验。

::: code-group

<<< ../../packages/modules/templates/memory.native.form.default.hbs [记忆形成与整理 ~~vscode-icons:file-type-handlebars~~]

:::

情境 FAB 直接显示所选请求保存的 `native_memory.fixed`。人物背景、群聊属性、自我认识和表达习惯使用已有固定条目。没有关键词时这些条目仍注入。动态内容在召回区显示，旧请求缺失记录时不从当前图补写。

## 逐段表达的接续输入

普通 Heavy 输出包含 `continuation`：简短字符串表示还有必要内容未说完，`null` 表示当前消息发送后结束。旧记录没有该字段时按单条结束。模板要求按语气自然分段，避免机械切字、重复和为了连发扩展话题。

独立的回应、解释和追问优先分条，只有一个意思时可以单条结束。承认未知后还要问清时，先保留接续意图，问题发出后再等待回答。模板允许围绕当前话题自然澄清，并禁止用角色背景补造现实日程。这些是模型生成要求，实际分段效果仍需通过真实投递记录验证。

下一段在上一段成功投递后生成。持久化的接续请求复用原始 Prompt，并追加 `speech_continuation` 数据变量。该变量保留未完成意图、新增入站与每段实际发送结果，来源指向对应账本事实。兼容的原生模型返回继续接入，每次调用的输入保持不可变。插话在下一段处理，当前已开始生成的段通常发完。

默认模拟耗时为 200–1200 毫秒，模型生成时间计入其中。等待由持久化 one-shot 调度完成，不阻塞入站处理。流程测试与真实模型自然度评估分别记录，前者不证明聊天效果。

## 人物背景与补查变量

情境冻结前先补齐有实际来源的最小摘要。`native_memory` 同时保存固定摘要、相关人物细节和未确认的人物候选。证据类型及时间随节点进入实际请求。候选不是身份绑定。共享的自我资料和显式记忆有各自的可见性策略。对原始事件的筛选不会清理已保存的记忆或历史请求。

普通 Heavy 的结构化输出增加 `recall(query, candidateIds)`。检索结果保存为独立事实后，宿主追加 `memory_recall` 变量。变量记录本次表达已经使用的结果及剩余额度。原始 `native_memory` 不变。接续段使用上一段的有效 Prompt，并替换 `speech_continuation`，保留补查记录。每次完整表达最多主动补查两次，Light 不使用此动作。

默认形成模板要求区分稳定背景与近期状态，Heavy 行为模板要求按话题使用背景并避免重复追问。模板原文仍直接嵌入本页对应资源。部署时需检查同名 `.local.hbs` 覆盖。自定义模板不会取消宿主的范围、来源与检索次数校验。

## 生命周期与历史来源

`agent.lifecycle` 统一管理 `pulse`、`activity`、`sleep` 和 `observation`。清醒时每 5 秒通过 Scheduler 推进活动，不因节拍直接调用模型。活动状态和目标会话不变时延长当前段，变化时新增段并记录一次内部过渡句。普通节拍不进入长期记忆形成流程。

情境只读接口独立返回最新生命周期快照，即使没有模型请求也能更新。Router 按当前回合的注册水位冻结活动快照，并把合并后的活动类型、时间和是否在本会话的标记放入全局上下文。其他会话的标识和活动描述不会随这条时间线传入。仍在持续的活动保留原始开始时间。后续节拍不修改已经冻结的上下文。

原生模型历史保留回复时间、目标来源和已冻结的会话背景。当前目录可为相关来源补充已核实的群名及核实时间，缺失名称保持未知。历史回复是过去的输出，不是当前活动证据。回答“在干嘛”应依据当前活动。普通跨群话题不自动构成保密信息，受到质疑时应核对来源并撤回无依据的说法。

旧 `agent.attention.arousal.*` 和 `agent.heartbeat.*` 事实及 Router 契约继续保留。新活动事实使用 `agent.lifecycle.*`。模块迁移复用旧持久订阅身份，接受旧实例的存量调度，新调度归属 `lifecycle.default`。

## 持续自我、状态与活动

`agent.continuity.default.hbs` 使用 `phase` 与 `context` 两个变量。评价、选择和执行分别使用生产 light、light、heavy Model Task。`context` 引用已冻结的自我、状态、开放活动、资源及宿主工具配置。评价完成并保存后，选择重新冻结输入。生命周期节拍不调用此模板。

启用模块时，Router 为新请求增加 `continuity_snapshot` 的来源元数据。其正文在共享全局情境中只注入一次，Light 与 Heavy 使用同一冻结事实。Heavy 的新增 `continuity` 决策区分无约定、接受、延后、投递和反馈。旧请求没有该变量时沿用原输出 schema。角色种子进入 native Memory 后，Heavy 从该权威版本读取，不再另行注入可独立演化的人设正文。

模板约束、启停与来源范围见[自我、状态、活动与关系](./continuous/self-activity)。

<<< ../../packages/modules/templates/agent.continuity.default.hbs
