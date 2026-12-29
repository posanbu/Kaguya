---
title: 信息模块协议与可靠消费
description: 用显式 Catalog、能力声明与 Information DAG 组合可检查的模块。
---

# 信息模块协议与可靠消费

模块通过不可变 Information Atom 协作。Catalog 声明哪些受信代码可用，activation 决定哪些实例启用以及各自的设置；新增文件不会自动取得执行权限。Server 从 `cordis.yml` 发现明确启用的外部插件，将其声明与内置 Catalog 合并。Server 与 Demo 共用 `@kaguya/composition` 的 `createMessageComposition()`，把 Catalog、activations 与宿主 capabilities 传给 `KaguyaRuntime`；直接嵌入 Runtime 的调用方也可显式合并 Catalog。

模块通过 `agent:action` 引用宿主批准的行动授权，登记固定 intent，并分别执行、取消、核对和读取不可变回执。`agent:action-validity` 提供持久 run 有效性检查；普通新消息不会自动取消旧规划。完整契约与恢复边界见[决策与行动生命周期](./continuous/action-lifecycle#持久执行接口)。

## 唯一模块协议

`defineInformationModule()` 的 manifest 必须包含 `protocolVersion: 1`、稳定 `definitionId`、语义版本 `moduleVersion`、非空 `displayName`、单行 `summary`、完整 `description`、`settingsSchema`，以及 `consumes`、`produces`、`selectors`、`promptRenderers`、`requires`、`provides` 六组声明。可选 `tags` 使用唯一的小写短标签表达管理界面分类，不参与激活或执行；第一方 Memory 域统一声明 `memory`。每个模块目录还必须携带相邻 `README.md`。Runtime 不读取 Markdown。协议只接受当前 v1，其他版本直接失败。

`consumes` 约束订阅输入，`produces` 约束派生输出。Selector 与 renderer 使用稳定 ID，并列入 manifest；`context.select()` 拒绝未声明的 Selector。订阅与声明必须引用同一份 kind definition，不能用结构相似的对象替代。Catalog 合并顺序不会改变创建顺序。

## 触发单位与语义处理单位

模块消费某个 Information Kind，只能证明该原子会触发 handler，不能证明它就是模块的完整业务输入。相关 Information 到达可以作为 wake tick；tick 不自动构成 turn，也不承诺生成回复、外部动作或长期记忆。需要更多上下文的模块应通过已声明 Selector 读取并冻结授权范围，而不是把 handler 参数默认为全部语境。

每个模块相邻的 `README.md` 除了目的、输入输出和可靠性边界，还应说明：

- 哪些 Information 会唤醒模块，以及它们为何与该职责相关；
- 实际处理单条原子、未读水位范围、冻结 context、证据集合还是其他语义单位；
- 哪个终态、水位或幂等操作证明处理已经完成，失败后如何恢复；
- 输出是派生事实、决策、外部副作用还是无动作结果；
- 派生结果如何通过引用回到直接证据。

这项约束不禁止逐条处理。Identity 可以逐条正规化发送者，raw Memory 可以逐条保存消息；但认知、关系或表达习惯模块不能仅因为一条 atom 触发订阅，就未经说明地把它当成完整情境。统一术语见[持续 Agent 设计原则](./continuous-agent)。当前 module protocol v1 不为这些说明增加 manifest 字段，Runtime 也不读取 Markdown。

::: code-group

```ts [显式模块与 Catalog ~vscode-icons:file-type-typescript~]
const filter = defineInformationModule({
  manifest: {
    protocolVersion: 1,
    definitionId: "example.filter",
    moduleVersion: "1.0.0",
    displayName: "Example filter",
    summary: "Filters inbound text before downstream processing.",
    description: "Records an explicit filter decision for inbound text.",
    settingsSchema: z.object({}).strict(),
    consumes: [inboundTextKind],
    produces: [filterDecisionKind],
    selectors: [],
    promptRenderers: [],
    requires: [],
    provides: [],
  },
  create: () => ({
    provisions: [],
    subscriptions: [
      onInformation(
        inboundTextKind,
        { subscriptionId: "example.filter.inbound", delivery: "durable" },
        async (atom, context) => {
          await context.registerOnce(
            "example.filter.decision.v1",
            atom.informationId,
            filterDecisionKind,
            {
              payload: {
                accepted: false,
                reason: "example",
                filterDefinitionId: "example.filter",
              },
            },
          );
        },
      ),
    ],
  }),
});

const catalog = defineInformationModuleCatalog(filter);
const activations = [
  { instanceId: "filter.main", definitionId: "example.filter", settings: {} },
];
```

:::

内置实例的配置位于 `<KAGUYA_CONFIG_ROOT>/modules/<instanceId>/config.json`，只包含 `version: 1`、`instanceId`、`definitionId` 和 `settings`。启停由 `cordis.yml` 的 `disabled` 决定。已有内置目录缺文件或身份不符时仍会报错，不自动修复。附加实例与外部包在插件树中直接声明 `definitionId` 和 `settings`，无需修改固定默认实例列表。

仓库内的一方模块由 `packages/modules/src/first-party/catalog.ts` 提供内置声明源。独立插件包通过下面的公共协议加入 Catalog，无需修改 Server、Runtime、Composition、Database 或一方 Catalog。Runtime 不扫描任意目录，只装载配置中明确选择的包。

## 安装独立模块包

包默认导出 `defineModulePlugin({ id, version, modules, modelTasks?, compatibility? })` 的结果，或接收 `ModulePluginHost` 的声明工厂。工厂通过 `host.kind(name)` 获取宿主 Kind 的同一对象，避免重新定义或捆绑另一份宿主 Kind。包负责 moduleVersion、settingsSchema、Kind、订阅与 requires/provides；需要已有 Model Task 能力时，用 `modelTasks: { "example.module": "light" }` 申请档位，模型、凭据和调用授权仍由宿主负责。

完整示例位于仓库的 `examples/plugins/echo/`，可独立打包。当前 SDK 是工作区包，安装插件时需要把同一版本 SDK 和 schema 作为 peer 链接到插件安装目录。先构建 Kaguya，再在配置根安装示例：

::: code-group

```bash [本地示例包 ~vscode-icons:file-type-shell~]
# KAGUYA_ROOT 指向 Kaguya 仓库，KAGUYA_CONFIG_ROOT 指向已初始化的配置根。
pnpm --dir "$KAGUYA_ROOT" build
pnpm --dir "$KAGUYA_CONFIG_ROOT" --ignore-workspace add \
  "link:$KAGUYA_ROOT/packages/sdk" \
  "link:$KAGUYA_ROOT/packages/schema" \
  "file:$KAGUYA_ROOT/examples/plugins/echo"
```

```yaml [追加到 cordis.yml 的 plugins ~vscode-icons:file-type-yaml~]
- id: module.echo.my-instance
  name: "@kaguya-example/echo"
  disabled: false
  definitionId: example.echo
  settings:
    label: installed
```

:::

`name` 从配置根解析已安装的 npm 包，也接受 `file:./plugins/example/index.mjs`。它不会自动联网安装包。一个包可声明多个模块，也可用不同 `id` 配置同一模块的多个实例。相同包只发现一次；重复插件身份、模块定义、Kind 对象冲突、非法设置与缺失能力都有独立诊断，任何处理器创建前先完成整个启用集合的预检。

仓库还提供 `examples/plugins/qwen-tts/`。它以 `agent:message-output-processor` 接管已授权正文。未启用其他输出处理器时，Composition 自动补入默认文字处理器，因此旧配置不需要新增内置实例文件。启用 TTS 插件后不再补入默认处理器，避免同一正文同时产生文字与语音。两个输出插件同时启用会在 Host 预检阶段因 capability 重复而拒绝启动。

输出插件只能消费 `core.message.assistant.authorized`。这个事实由 Heavy 在目标授权成功后登记。插件可以产生 TTS 领域事实和 `core.delivery.requested`，但平台调用仍由 Runtime 完成。最终发送前继续执行当前白名单、目标授权和回合时效检查。

修改插件树后，使用配置页的显式应用切换 Runtime/Adapter 子树，或重启服务。显式应用先冻结新声明和 Kind Registry、完成数据库契约检查，再暂停入站、排空旧实例并重建模块 fiber；HTTP、认证和数据库连接保持不变。激活失败会撤销新订阅和能力，用旧快照恢复服务。包代码更换采用新的安装路径或包版本；直接覆盖已被 Node 导入的同一路径代码需要进程重启，以免 ESM 缓存继续使用旧代码。

## 持久 Kind 与兼容读取

外部 Kind 使用 `defineVersionedInformationKind({ owner, version, kind, ... })`，其中 owner 等于插件 id，Kind 以 `.v<version>` 结尾。数据库只进行一次通用的 `information_kinds.contract` 扩展，此后新插件和新版本只是新增元数据行。契约保存 owner、版本、JSON Schema 与引用规则；同一个 Kind 的契约必须完全相同，不兼容变更发布新版本。外部 payload schema 必须能表示为 JSON Schema，不接受运行时 transform 作为持久契约。

停用或删除插件条目不会删除 Atom 或历史 Kind 元数据，也不会让当前 Catalog 缩小变成数据库启动错误。停用条目不导入对应包，因此停用后可移除包文件。原始账本读取只验证 Atom 信封和 JSON，始终返回原始 Kind 与 payload；当前没有处理器的历史事实不会被自动交给其他版本。新启用订阅不回填停用期间的事实，重新安装同一实例可以继续已有可靠投递的恢复语义。

需要解释旧版本时，由插件保留旧定义，并在清单的 `compatibility` 中声明 `{ from: oldKind, to: currentKind, convert }`。宿主同时收集旧版本定义并检查持久契约。读取时调用 `readPluginInformation(plugin, atom, targetKind)`；也可用底层的 `readCompatibleInformation` 显式提供读取规则。读取器先验证旧 payload，再转换并校验当前 schema；返回冻结的 payload 投影，不替换 informationId、Kind 或任何账本记录。未声明的旧版本报错。数据库不会根据当前插件代码批量改写历史数据。

`consumes` 与 `produces` 声明模块当前的业务 Kind 接口，插件的 `compatibility` 补充需要解释的历史版本。宿主从这些声明收集定义，只单独注册 Runtime、Engine 与 Scheduler 自身拥有的基础 Kind。不要维护第二份模块 Kind 总表。

## 能力与生命周期

`defineModuleCapability<T>("namespace:name", apiVersion)` 定义带类型的稳定 token。manifest 的 `requires` 与 `provides` 声明能力依赖；宿主或 provider 返回 `{ capability, value }` 实现。`context.use(token)` 只允许读取已声明且版本匹配的能力。业务模块之间仍通过原子推进阶段，能力承载受控基础设施服务。

`kaguya:media-resource-store@1` 是媒体字节的窄宿主能力。插件只能按 `sha256:<hex>` 写入和读取内容寻址资源，不能把任意本地路径交给平台。账本保存资源引用、校验和、类型和大小；Runtime 在 transport 边界读取并校验字节。默认文件存储位于配置根的 `media/`，单个资源最大 16 MiB，启动时清理最后写入超过七天的资源。清理后历史事实仍存在，再次投递会得到明确失败，不能把过期资源解释为发送成功。

Host 在任何 `create()` 前完成全部启用实例的 settings parse、深冻结、kind/Selector/renderer 校验与能力图检查；缺失、重复、版本不匹配或依赖环都立即失败。解析后的设置必须是普通 JSON 对象、数组或标量（可选字段允许 undefined）；Date、Map、Set、自定义实例和循环结构会在 create 前拒绝。随后按确定性拓扑顺序调用 `create(options, context)` 和 `instance.start(context)`，并核对 provisions 与清单精确一致。全部启动成功后安装订阅、启用可靠投递，再按相同顺序调用可选的 `instance.ready(context)`。所有 ready 完成后 Host 才启动成功，Runtime 最后开放 ingress。

需要由当前订阅接收的启动事实，例如首次启用后的历史回填根请求，应在 `ready()` 中登记。`start()` 适合准备资源，此时订阅尚未安装；可靠订阅不会自动补投此前的历史原子。ready 执行期间订阅已经可以处理事实，因此启动任务必须使用幂等键，并通过 Information DAG 表达后续依赖。

`options` 包含只读 settings、instanceId 与 activation 来源身份。create、start、ready、handler 的 context 均有 `AbortSignal`、`now()`、受限 `use()` 和声明式 `report()`；ready 接收 `InformationModuleLifecycleContext`。启动失败（包括 ready 抛错）会关闭订阅与可靠投递，再按逆依赖顺序 stop、dispose，并聚合清理错误。已提交的持久事实保留，供后续恢复；回滚不会撤销账本。正常停止先拒绝新入口和领取，传播 abort、逆序 stop、有界排空 live handlers，再逆序 dispose。迟到 handler 不能在停用后提交输出。`drainTimeoutMs` 控制 Runtime、Core 和 Host 各关闭阶段的等待上限，默认 5000 毫秒；stop/dispose 钩子超时会记录为清理失败，并继续清理剩余模块。创建失败时同样会取消该实例的 signal。生命周期顺序不表示业务 DAG 顺序。

`defineModuleDiagnostic()` 固定 event、消息、级别、严格 payload schema 和安全投影；definition 必须列入当前 manifest，才能传给 `context.report()`。模块还可用 `describeStartup()` 返回一句启动状态和少量安全字段。Host 的 started/failed 是权威生命周期，模块描述和瞬时诊断都是补充信息；详见 [Runtime 与 Information 可观测性](./observability)。

`host.inspect()` 从 Catalog 与实际绑定生成 definition/module/protocol 版本、模块名称与说明、settings schema 的 SHA-256 指纹、输入输出 Kind 的 ID/名称/说明、Selector ID、renderer 的 ID/名称/说明/适用 Kind，以及 capability bindings。它不输出 settings 值、URL、凭据、Prompt、人物或记忆正文。Inspection API 与 WebUI 必须直接使用 Manifest 的展示字段，不能维护模块或 Kind 名称映射。

在线心流与消息组织通过 `inspection.surface` 的 `model-request-browser` 声明逐次模型请求页面，使用 `viewId`、`taskId` 与 `mode` 绑定数据范围。SDK 要求模块声明 `kaguya:model-task@1` 能力，并在视图中声明请求 Kind 及任务、模块归属、触发记录和上下文字段；Light 与 Heavy 的 mode 必须匹配各自任务 ID。模型请求由 Runtime 落账，因此不要求业务模块把该 Kind 列入 `produces`。WebUI 从声明生成列表与独立详情路由，完整 Prompt 仅通过受认证的单次请求检查接口读取，不进入 Manifest 摘要。

## 可靠派生与终态

`delivery: "durable"` 的业务订阅使用持久化 delivery、租约 claim、有限重试和 token fencing。订阅只接收登记后的新事实；输入原子与匹配 delivery intent 同事务提交。相同 activation 与 subscription 身份重启后可恢复未确认工作。普通 `live` 订阅用于即时观察，不提供离线恢复。

可靠订阅默认使用 `<instanceId>:<subscriptionId>` 作为持久身份。模块迁移时可通过可选的 `durableSubscriptionId` 保留旧身份，使已有队列由新处理器继续消费。该字段只允许用于 `delivery: "durable"`，格式与订阅 ID 相同。不同启用订阅不得共用同一个持久身份。

`context.registerOnce(operation, key, definition, input)` 为逻辑输出使用唯一槽，并返回实际赢家。`context.commitTerminal(group, subjectInformationId, definition, input)` 为同一主体竞争一个跨 kind 的终态，因此返回类型允许不同终态 kind。操作键必须来自稳定业务输入；实例 ID 只标识投递接收方。演示回复以输入 ID 与设置哈希区分语义任务，相同设置的重复实例会复用同一结果。

宿主为输出补齐 `module:<instanceId>` source、时间、指向输入的 `core:caused-by` 及继承的 `core:context`。调用方不能覆盖这些保留引用。durable handler 不得用普通 `register()` 绕过去重；其嵌套生命周期写入也受当前 claim 保护。重试耗尽会产生 `execution.exhausted` 可见事实，健康检查只返回 pending、retry、exhausted 与最老 pending 年龄。

Runtime 的 `submit()` 返回已接受输入的根 ID；可靠回复异步推进，返回时 `deliveries` 通常为空。调用方应通过账本观察终态。模型调用在外部返回与账本终态提交之间崩溃时，恢复过程仍可能再次调用模型。平台发送前先登记 `core.delivery.started`；恢复时已有发送标记但缺少回执的请求记为结果未知，不自动重发。

## Durable One-Shot 能力

需要等待、去抖或延迟一次处理的模块可以声明 `kaguya:schedule.one-shot@1`，并把输入身份放在 opaque JSON `input` 中。模块负责决定何时调用 `replace()` 合并输入、如何读取 requested atom，以及在 due consumer 中调用 `finish()`。调度器只负责绝对时间、恢复和唯一终态；它不会启动 Heartbeat、Router、Attention Arousal 或 Model Task，也不会解释模块输入。

## 显式上下文与 Prompt

Selector 通过受限只读账本的 `find()`、`related()`、`retrieve()` 取得候选，只返回有序 informationId。`find()` 支持 JSON payload containment 和确定性的正序/倒序查询。Core 校验 ID、拒绝重复或越权结果，并按顺序重新加载冻结原子。模块不能把未落账 payload 拼成上下文。派生输出通常继承输入的 `core:context`；需要跨入站合并时，可用 `contextInformationId` 重定位，但目标必须是该 handler 已通过声明式 Selector 选出的 `core.runtime.context`。

首次生成的模块配置显式启用 Identity、durable Heartbeat、Router、Attention Arousal 与 Heavy。Arousal 直接用持久化 one-shot 和绝对 deadline 实现两分钟全局空闲休眠、本地 `HH:mm` 夜间边界与五分钟周期唤醒，不使用固定 tick 或心跳计数。旧 30 秒被动复查已删除。Focus 租约时长仍由 Router 的 `focusIdleMs` 管理。Runtime 拥有的 Model Task 失败/取消、delivery terminal 与 `execution.exhausted` definition 由 composition root 注入 Router，Catalog 不复制这些 kind。

每条入站先投影不含正文的全局活动事实，再直接为所属 scope 竞争一个不含正文引用的 `agent.heartbeat.candidate`，记录未读注册水位、数量与平台通知信号。同 scope 已开放或尚未成功冻结的通知继续留在未读水位中。Attention Arousal 读取最新 `agent.attention.arousal.state.recorded`、候选和 Focus 租约，提交唯一的 `observe | defer` 决策。初始状态为 `awake`；直接观察信号会重新确认 `awake`，`awake` 下普通机会默认 observe。`defer` 不创建 turn context、不推进水位；休眠周期 deadline 可产生 recheck。只有 `observe` 后，Router 才以候选的排他下界和包含上界查询最多 1000 条未读，等待这些 inbound 的 identity terminal，再冻结不可变的多输入 `agent.router.turn.context.completed`。随后 Router 内部的 `agent.light.decide` 按 `message | wait | silent` 分派为 message intent、wait 或 silent，并在 delivery、等待、静默、supersession 或耗尽时写入一个 turn terminal。默认 Catalog 不包含 always-reply 或 inbound-to-context 旁路。

`createHeavyModule()` 默认直接消费 Router 产生的 `agent.router.message.intent.requested`，并通过 message intent 的 `core:uses-context` 找到冻结 turn context。Memory 默认由 selected Profile 关闭；此时 Router 的可选检索退化为空，Prompt 仍包含当前冻结输入。可选 Memory 检索不作为 Heavy 的门禁。

显式开启 `memory.enabled` 后，关联检索才以冻结 turn 的全部输入按顺序组成 query 执行全局召回，最多选择 8 条不晚于当前请求、且排除当前 turn 全部输入的结果。身份结果仍写入审计元数据，但不缩小默认召回范围，Web 和 ephemeral 消息同样进入这条链。Runtime 的命名检索策略只返回来源 ID，Core 随后从追加式账本重新加载并授权原始 inbound atom，因此 candidate 和 Prompt provenance 都直接指向不可变消息，而不是临时 Memory atom。

Memory 变量在完整当前 turn 之前，合计最多 4,000 个 Unicode 字符；召回失败会退化为空内容，不阻塞当前回复。message intent、历史 `memory.text` 和原始 inbound 的 renderer 都在 manifest 中声明，每个模板变量保留其 informationIds，LLM requested 使用 `core:uses-context` 引用追溯实际输入。一个原子可同时支持多个变量，一个变量也可聚合多个原子。未知 kind 不会被静默当作文本注入。scope、claim、上下文和终态都由 Information DAG 表达，不引入进程内 Session 或可变对话桶。

生产 Prompt 通过深模块 `@kaguya/prompt` 的显式资源声明、受限 Handlebars 编译、完整性校验和 digest 进入运行时。editable 资源允许被 Git 忽略的 `*.local.hbs`；readonly 资源只接受仓库 default。`pnpm prompt:init` 只为 editable 资源创建缺失副本。资源包括统一名称、别名与 persona、Light 与平台参与策略、消息编写通用行为与平台表达风格、场景和上下文、授权正文、表达学习与选择、人物事实，以及 LLM 层 readonly 的 JSON Schema 输出协议。

Light、Heavy 和 JSON Schema 协议的生产模板原文与装配入口见 [LLM Prompt 装配与原文](./prompt-assembly)；页面在构建时直接读取 `.hbs` 文件，避免复制模板正文后产生偏差。

所有 object Model Task 在写入 `core.model.task.requested` 前渲染结构化输出协议；持久化 Prompt 就是实际发送文本，协议模板、`json_schema` 变量、template digest 和 prompt digest 因而共同进入任务指纹。Provider 支持时仍可额外使用服务端 schema 输出能力。

声明变量可出现零次或多次，实际使用的逻辑变量进入 provenance；未知变量、动态或递归 partial 和非内建 helper 会在启动时失败。替换不做 XML/HTML 逃逸或额外包裹，数据边界由模板作者负责。跨会话授权的渲染器由 composition 装配后注入 Runtime，宿主只提供已授权说明、冻结背景及其来源引用；模板修改不改变目标复核、正文确认或投递权限。

## 会话背景读取

需要背景时单独声明 `conversationContextCapability`，调用 `conversation(turn)` 读取有来源的冻结事实。该能力不提供在线目录、路由、投递或批准操作。Router 可以读取受限候选，普通 Heavy 只把 `background` 写入正文提示词。旧装配仍可通过原有授权实现的可选 `conversation` 方法提供背景，新装配优先使用独立能力。冻结 Kind、引用关系和旧事实的读取方式不变。

## 从实际入站登记观察

可信宿主可用 `ObservationAccess.freezeNext` 的 `capture: "ingress"` 为一个会话冻结 `core.message.inbound.text`，结果种类固定为 `agent.action.decision.v1`。存储层按登记顺序读取实际入站，核对会话和同一登录身份，生成只含依据引用的证明。不能同时传入自备的 `manifest` 或额外上下文。脚本无需构造模型返回。

只有宿主能将观察交给[受限消息入口](./continuous/action-lifecycle#从入站观察提交消息)。不要把数据库、完整账本或策略回调注入第三方模块。普通模块仍通过已声明的能力读取。已获准读取、已完成观察、已批准发送和平台已送达分别留证。

## Message Intent 与 Heavy

观察完成、硬门禁通过且 Light 判定 message 后，Router 为一个冻结 turn 确定性创建一次 `agent.router.message.intent.requested`。其严格 payload 包含 `target: { adapterId, platform, destination }`、`turn: { candidateInformationId, claimInformationId, contextInformationId }` 与 `memoryInformationIds`。`target` 取自冻结 turn 的最新入站来源；意图本身不复制源正文、源平台消息 ID、发送者信息或引用标记。

默认 `agent.heavy` 模块由 `heavy.default` 实例激活，执行 `agent.heavy.respond` Model Task，使用 `message` Prompt kind。Heavy 通过引用重载完整冻结 turn，把其中所有输入作为当前回合共同呈现；最后一条输入没有必须回答的特殊地位。历史与 Memory 分别受预算限制，当前冻结输入不因历史预算被剔除。入站引用只帮助理解上下文，默认出站内容始终为 `kind: "text"`。

旧 reply 信息原子不会迁移或由新模块处理，旧 Prompt kind 和 Model Task ID 不再属于当前协议。旧模块配置须备份后重新初始化，不能仅重命名旧文件来保留旧 outbound 设置。公共 `OutboundMessageContent.kind: "reply"` 与 OneBot 显式引用能力继续保留，供专用模块主动构造。

Light 支持 `message | wait | silent`。宿主按本轮冻结人物/会话背景和目标解析投影；`message.target` 可选择当前会话、可验证的群/私聊引用，或明确的无法解析状态。自然语言跨会话由宿主复核后自动创建统一消息意图，不再依赖管理端确认，仍独立检查出站白名单与最终目标。Light 由现有 Router 实例装配，默认 light tier，无需新增 speech 实例或 Profile/API/WebUI 配置。首次请求冻结 Prompt 与上下文选择，重放复用已持久化任务；wait 为 5–120 秒并复用三次总预算与 durable heartbeat，失败和取消统一以 `light-unavailable` 静默结束。普通日志不记录 Light Prompt 预览或原始模型输出。

每个新建的 `agent.router.turn.context.completed` 都包含版本化 bootstrap 投影。Router 根据冻结输入、身份实体创建来源和本轮获授权的 Memory，确定 `cold-start | warming | established`，并分别记录 Memory、会话与每个输入人物的状态。该判断不调用模型。相关身份实体作为 context 引用保留，因此重放不会受后来消息或 Memory 变化影响。旧协议事实不进入新账本。

Prompt 仍提供 `context_bootstrap`，用于描述 Light 或 Heavy 本次实际可见的历史和 Memory。它会受上下文选择和字符预算影响；版本化 `bootstrap` 则随冻结 turn 固定。两者职责不同，均不能被解释为整个数据库是否为空的结论。

Light 使用独立的 `light.bootstrap-policy` 判断冷启动时是否值得询问必要信息。Heavy 使用独立的 `heavy.bootstrap` 自然表达未知状态。persona 只描述 Agent 自身，不能作为用户、关系、会话历史或世界背景的证据。Expression、Person Fact 与 Memory cognition 只消费带来源引用的事实；证据不足、空结果或失败均保持未知。

## 声明可编辑资源

模块的 `settingsSchema` 是运行时、配置读取和保存共同使用的 Zod schema。可公开字段在 schema 上使用 `.meta({ public: true, title: "中文名", description: "字段用途", default: 默认值 })`，只读字段额外声明 `readOnly: true`。未明确公开的字段不会进入管理响应；当前表单支持字符串、数字、整数、布尔值与字符串数组。无法投影的公开复杂结构会拒绝展示，不能退回原始 settings JSON。

`manifest.promptTemplates` 显式声明模板稳定 ID、内部名称、中文名称、用途、允许变量、允许 partial 和组成关系。第一方声明集中在 `packages/modules/src/prompt-declarations.ts`，运行编译器和 Node 资源加载器复用这份声明。Node 存储只解析注册资源，不扫描文件名推断模块归属；新增模板必须同时接入真实运行时消费链。人物事实模板由对应模块声明，但未加入当前 Catalog 时不会误归属给 Memory 模块。

管理端只写本地覆盖并检查完整模板组，不渲染用户数据。校验使用非缓存编译路径，避免每次编辑都永久保留编译结果。所有已声明模板都必须有对应的 default 文件；Light 使用 `light.decision.*.hbs` 与 `light.bootstrap-policy.*.hbs`，Heavy 使用 `heavy.bootstrap.*.hbs`，不另存代码默认值。

恢复默认会删除对应 local；后续读取直接使用 default，不会自动重建副本。升级默认文件只影响没有 local 覆盖的模板，已有 local 由使用者自行合并或恢复。模块清单、模板存储与运行编译必须保持同一套声明，不能通过目录扫描推断归属，也不能新增只有管理界面可编辑、实际任务却不使用的模板。

### 开放范围与持久化水位

`context.registerOnce(operation, key, kind, input)` 可在 `input.openScope` 指定 `{ key, terminalGroup }`。同 operation 和 scope key 的并发调用共享一个开放原子，只有指定终态组的 `commitTerminal` 释放范围；各 operation key 的重放永久复用原结果。普通 `register` 和 `commitTerminal` 不接受这一创建约束。该能力用于稀疏观察等需要阻止创建阶段积压的场景，不代替动作幂等键或平台授权。

Selector 的 `find` 支持 `openOnly`、`scopeKey`、`registrationOrder`、排他的 `afterInformationId` 和包含式 `throughInformationId`。`openOnly` 读取尚无 `core:status-of` 或 terminal 提交的生命周期投影；注册顺序上下界按持久化位置裁剪，与消息时间戳无关。普通 kind、payload、时间与数量约束仍然有效，查询结果仍经过 Selector 的授权与重新加载验证。scope 来自 payload 的 `scopeKey`、schedule input 的 `scopeKey` 或规范化消息 source；禁止模块直接读取投影表。

恢复超大引用集合时，`related.offset` 按引用顺序分页，每页仍受 `limit` 限制；`find.informationIds` 可在一组已知原子中选取注册水位。在线观察按候选冻结的上下水位读取最多 1000 条；上界之后注册的消息保留到下一次观察，不会靠时间戳越界。

## 关注与表达的独立生命周期

`agent.router` 保存群聊的 opened、renewed、closed、expired。Arousal 在读取正文前冻结当时有效的租约事实；直接通知或有效 Focus 会记录唤醒信号并确认 `awake`。Router 在观察后以真实直接入站 ID 幂等开启 Focus，并将同 scope 的有效租约投影写入 turn context。成功投递续租，silent 或 failed 关闭本轮使用的代际，Light 的 wait 保持租约自然到期。mute、安全、目标和授权检查在 observe 后、Light 或派发前安全闭合，不属于 Arousal 心理状态。

`memory.native` 按作用域收集证据，通过同一模型任务形成和整理分层记忆。Light 和 Heavy 使用同一回合冻结的固定摘要与动态召回。表达习惯属于统一图，不再单独学习和选择。

这两条链均通过 Information 引用可追溯，不复用事实 Memory，不改变 Light 的 message、wait、silent 协议。

## 实现与诊断入口

一方 Kind 的稳定入口仍为 information-kinds.ts，具体 schema 与定义位于 kinds/ 的 message、turn、heartbeat、identity 和 memory-native 文件；重导出保持对象身份。Router 的 state-query.ts 负责账本水合，turn-state.ts 负责纯状态投影，index.ts 负责推进与提交。

检查页的模块信息流直接连接 Manifest 中的 produces 与 consumes，支持聚焦一个模块观察上下游，并区分可用定义与已激活实例。消息流显示已观察阶段计数，并可导出不含 payload 或 Prompt 的紧凑诊断 JSON。零计数不代表失败，截断标记与图外引用必须共同判断。

本协议是破坏式升级：Arousal、candidate、turn context 和 Inspection 只接受新严格 payload，旧数据库和旧模块配置必须重置后启动；仓库不提供旧评分 payload 的双读、展示或迁移分支。retention、容量治理和全量投影修复仍属于后续独立工作。

常用反馈入口先执行增量 TypeScript 构建，避免 workspace dist 过期：

::: code-group

```bash [模块契约 ~vscode-icons:file-type-shell~]
pnpm test:modules
```

```bash [在线回合 ~vscode-icons:file-type-shell~]
pnpm test:flow
```

```bash [持久化 ~vscode-icons:file-type-shell~]
pnpm test:persistence
```

:::

配置装配中的字段验证失败使用 `ModuleConfigurationError`，提供稳定的 `MODULE_SETTINGS_INVALID`、阶段、实例与字段路径，不回显字段值。

### 输出插件保留分段元数据

同一次模型生成的结果可能被多个写作实例处理。Heavy 在各份 `core.message.assistant.text` 草稿中保留该结果的 `messageActionId`，据此只登记一次授权输出。新的生成结果使用新的编号，包括同一会话中重复相同文字的两次发言。处理草稿时要保留已有编号，旧草稿缺少该字段时沿用原登记方式。

接管 `core.message.assistant.authorized` 的输出插件必须将正文中的可选 `speech` 元数据原样写入最终投递请求，文字回退也使用同一元数据。Heavy 根据真实投递成功回执接续生成下一段；合成完成或资源就绪不能代替平台发送结果。插件仍使用原 assistant 的因果来源，并保留正文授权和目标校验。

### 持续状态与活动端口

`continuityCapability` 暴露版本化状态、活动、预算、资源与内部来源。写入携带操作身份和预期版本。相同操作重放复用原结果，过期版本拒绝覆盖。模型不能修改宿主时间、权限、预算和执行结果。内部来源保留真实 Model Task 或行动引用，不能用虚构的入站消息代替。

活动执行复用原生工具循环、环境租约与持久行动。`activity.inspect` 读取本活动的原回执，`activity.reconcile` 只核对旧操作，`activity.deliver` 只向已接受约定的原目标投递。模块不能通过这些工具扩大来源范围。人物 Memory 引用活动，不另存一套可执行待办。新聊天冻结可选的持续状态字段，旧请求缺少该字段时沿用原协议。详见[自我、状态、活动与关系](./continuous/self-activity)。
