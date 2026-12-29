/**
 * 音频回归覆盖资源坏损、读取期间取消、unknown回执先提交后丢投影；重启不得重发或转发文字。
 * 普通模块入口拒绝 nativeStep/nativeModelBinding，内部循环使用宿主私有调用路径。
 * 测试夹具显式装配 QQ 表情模板，验证新增模块契约与既有流程兼容。
 * 测试配置分别声明 inboundAllowlist/outboundAllowlist，保持与严格 Profile 或 Runtime 出站策略契约一致。
 * Light 普通日志仅保留元数据，不能泄漏 Prompt 预览或模型输出。
 * fixture 显式批准合成 QQ 目标，生产 Runtime 默认为空出站白名单。
 * 测试显式注入统一文件模板，避免 Light 或 Expression 绕过 default/local 选择。
 * 功能概述：用真实 PGlite、Core 和 ModuleHost 验证 `KaguyaRuntime` 的完整信息 DAG。
 * 数据库收敛、日志落地和模型任务前置等待共用 8 秒持久化预算；超时附带队列元数据，内存取消与关闭 deadline 单独验证。
 * Light v2 拒绝耗尽后的 wait；持续非法响应经一次修复后以 light-unavailable 静默闭合。
 * Light 使用独立 object Model Task，测试分别定位 plan 与 compose，确保故障静默与唯一分派。
 * 主要职责：覆盖 Web 入站到投递成功的直接因果链、生成失败不会继续 assistant/outbound/delivery、
 * 三类 transport 失败、无订阅持久化、同 kind 消费并发与多 message composer activation 共享模型任务后
 * 各自按 intent target 投递纯文本，默认 OneBot action 仅含 text 段、start/close 确定性交错、
 * in-flight 关闭、关闭后 ingress 拒绝、数据库初始化错误固定分类及抛出型反射属性，
 * 以及消费者失败与其他结果并存；默认 message Prompt 必须带原子 provenance 和有序
 * uses-context 引用。
 * Memory 集成用例推进宿主时钟越过数据库实际入库时刻，分别验证未来入库证据被排除与后续正常召回。
 * 代码库关系：测试直接消费 Runtime 的 `InformationIngress.submit` 和注入数据库选项；默认业务
 * 模块来自 `@kaguya/modules`，自定义 fixture 只用于隔离并发和消费者故障语义。
 * 输入输出与副作用：每个用例创建隔离的内存 PGlite 数据库，Runtime 只写 information
 * ledger；所有创建 PGlite 的用例共享 15 秒跨平台超时，测试结束显式关闭注入数据库，
 * 并检查持久化 payload 不包含 raw/provider secret。
 * Memory 重挂载测试通过真实 native 模块验证能力唯一性及重挂载后的观察；清理汇总错误并释放所有数据库。
 * 受控 gate 的前置等待有界；finally 释放阻塞并等待已启动任务收敛，断言失败也不会阻塞资源清理。
 * 观察 DAG 明确包含 completed/progress 两种事实，保留完整因果链和上下文引用断言。
 */
import { createHash } from "node:crypto";
import type { MediaResourceStore } from "@kaguya/sdk";
import { deliveryRequestedInformationKind } from "@kaguya/modules";
import {
  lifecycleStartupCapability,
  lifecycleStartedInformationKind,
} from "@kaguya/modules";

import { loadFirstPartyPromptTemplates } from "@kaguya/modules/prompt-templates/node";
import { rawContextCapability } from "@kaguya/memory";
const testPrompts = loadFirstPartyPromptTemplates();
import {
  KaguyaLlmClient,
  type KaguyaLlmModelResolver,
} from "@kaguya/llm/client";
import { createStructuredOutputPromptRenderer } from "@kaguya/llm";
import {
  createFirstPartyModuleCatalog,
  createFirstPartyModuleActivations,
  createFirstPartyModuleConfigDefaults,
  type ModuleModelSelection,
} from "@kaguya/modules";
import {
  ModelTaskClient,
  modelTaskCapability,
  type ModelTaskCapability,
} from "./model-task.js";
import {
  runtimeContextInformationKind,
  deliveryDeliveredInformationKind,
  deliveryFailedInformationKind,
  modelTaskFailedInformationKind,
  modelTaskCancelledInformationKind,
  modelTaskCompletedInformationKind,
  modelTaskRequestedInformationKind,
} from "./information-kinds.js";
import { executionExhaustedInformationKind } from "@kaguya/engine";
import { defineInformationModuleCatalog } from "@kaguya/sdk";
import { KaguyaDatabase } from "@kaguya/database";
import { createLogger, type KaguyaLogger } from "@kaguya/logger";
import { createTestingDatabase } from "@kaguya/database/testing";
import { oneShotScheduleCapability } from "@kaguya/scheduler";
import {
  createDeferredDeterministicModel,
  createRepeatingDeterministicModel,
  createPlanningDeterministicModel,
} from "@kaguya/llm/testing";
import {
  inboundTextInformationKind,
  attentionArousalCompletedInformationKind,
} from "@kaguya/modules";
import { buildOneBotSendAction } from "@kaguya/platform-adapters";
import type {
  PlatformDeliveryReceipt,
  PlatformInboundMessage,
  PlatformOutboundTransport,
} from "@kaguya/platform-adapters";
import {
  z,
  freezeInformationAtom,
  informationAtomSchema,
} from "@kaguya/schema";
import {
  defineInformationKind,
  defineInformationModule,
  onInformation,
  type InformationModuleActivation,
} from "@kaguya/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

const testIdentity = {
  name: "Kaguya",
  aliases: ["辉夜"],
  persona: "test",
  timeZone: "Asia/Shanghai",
};
const testMessageTemplates = {
  ...testPrompts.heavy,
  main: "{{scene}}{{global_context}}{{scope_context}}{{memory}}",
  historyInbound: "{{content}}",
  historyAssistant: "{{content}}",
  memory: "{{#each items}}{{> memory-item}}{{/each}}",
  memoryItem: "{{content}}",
};

import { ActionExecutor } from "./action.js";
import { GatewayAllowlist } from "./gateway-allowlist.js";
import {
  KaguyaRuntime,
  OutboundTransportError,
  OutboundTransportNotFoundError,
  RuntimeUnavailableError,
  type RuntimeCapabilityContext,
} from "./runtime.js";

const TEST_TIMEOUT = 15_000;
const PERSISTENCE_WAIT = { timeout: 8000, interval: 20 } as const;
const renderStructuredOutputPrompt = createStructuredOutputPromptRenderer(
  "JSON schema: {{json_schema}}",
);
const resources: Array<{
  runtime?: KaguyaRuntime;
  database: Awaited<ReturnType<typeof createTestingDatabase>>;
}> = [];

class GatedSchemaDatabase extends KaguyaDatabase {
  readonly schemaPreparationStarted: Promise<void>;
  prepareSchemaCalls = 0;
  readonly #markSchemaPreparationStarted: () => void;
  readonly #schemaPreparationGate: Promise<void>;
  readonly #releaseSchemaPreparation: () => void;

  constructor(sql: ConstructorParameters<typeof KaguyaDatabase>[0]) {
    super(sql);
    let markSchemaPreparationStarted!: () => void;
    let releaseSchemaPreparation!: () => void;
    this.schemaPreparationStarted = new Promise<void>((resolve) => {
      markSchemaPreparationStarted = resolve;
    });
    this.#schemaPreparationGate = new Promise<void>((resolve) => {
      releaseSchemaPreparation = resolve;
    });
    this.#markSchemaPreparationStarted = markSchemaPreparationStarted;
    this.#releaseSchemaPreparation = releaseSchemaPreparation;
  }

  override async prepareSchema(): Promise<void> {
    this.prepareSchemaCalls += 1;
    this.#markSchemaPreparationStarted();
    await this.#schemaPreparationGate;
    await super.prepareSchema();
  }

  releaseSchemaPreparation(): void {
    this.#releaseSchemaPreparation();
  }
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const resource of resources.splice(0)) {
    for (const close of [
      () => resource.runtime?.close(),
      () => resource.database.close(),
    ]) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length)
    throw new AggregateError(failures, "Runtime fixture cleanup failed");
});

function webMessage(text = "hello"): PlatformInboundMessage {
  return {
    platform: "web",
    adapterId: "web.ui.main",
    platformMessageId: "request-1",
    occurredAt: "2026-09-04T00:00:00.000Z",
    text,
    mentions: [],
    target: { kind: "web" },
    sender: { userId: "web" },
    raw: { credential: "raw-must-not-enter-ledger" },
  };
}

function platformMessage(adapterId = "napcat.qq.main"): PlatformInboundMessage {
  return {
    platform: "qq",
    adapterId,
    selfId: "998877",
    platformMessageId: "message-1",
    occurredAt: "2026-09-04T00:00:00.000Z",
    text: "hello from qq",
    mentions: [{ kind: "user", id: "998877" }],
    target: { kind: "group", groupId: "778899" },
    sender: { userId: "112233", nickname: "Ada" },
    raw: { credential: "raw-must-not-enter-ledger" },
  };
}

async function createRuntime(
  overrides: Partial<{
    drainTimeoutMs: number;
    now: NonNullable<ConstructorParameters<typeof KaguyaRuntime>[0]["now"]>;
    informationIdGenerator: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["informationIdGenerator"]
    >;
    resolveModelSelection: NonNullable<RuntimeModelSelectionResolver>;
    modelTask: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["modelTask"]
    >;
    capabilities: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["capabilities"]
    >;
    catalog: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["catalog"]
    >;
    activations: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["activations"]
    >;
    memory: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["memory"]
    >;
    retrievalStrategies: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["retrievalStrategies"]
    >;
    mediaResources: NonNullable<
      ConstructorParameters<typeof KaguyaRuntime>[0]["mediaResources"]
    >;
    logger: KaguyaLogger;
    readAppliedRevision: () => string | null;
  }> = {},
) {
  const database = await createTestingDatabase();
  const resource: (typeof resources)[number] = { database };
  resources.push(resource);
  let id = 0;
  const memoryEnabled = overrides.memory?.enabled === true;
  const activations = memoryEnabled
    ? createFirstPartyModuleActivations(
        createMessageComposition().catalog,
        createFirstPartyModuleConfigDefaults("test").map((config) =>
          config.definitionId === "memory.native"
            ? { ...config, enabled: true }
            : config,
        ),
      )
    : overrides.activations;
  const composition = createMessageComposition(
    overrides.resolveModelSelection,
    activations,
  );
  const runtime = new KaguyaRuntime({
    ...composition,
    outboundAllowlist: new GatewayAllowlist(["qq:group:*", "qq:private:*"]),
    database,
    now: () => new Date("2026-09-04T00:00:01.000Z"),
    informationIdGenerator: () => `runtime-atom-${++id}`,
    ...overrides,
  });
  resource.runtime = runtime;
  return { runtime, database };
}

async function settleDeliveries(database: KaguyaDatabase): Promise<void> {
  try {
    await vi.waitFor(async () => {
      const health = await database.information.reliable.health();
      expect(health.pending, JSON.stringify(health)).toBe(0);
    }, PERSISTENCE_WAIT);
  } catch (cause) {
    const pending = await database.sql.query(
      "SELECT subscription_id, state, attempts FROM information_deliveries WHERE state IN ('pending', 'claimed') ORDER BY subscription_id LIMIT 20",
    );
    throw new Error(
      `Runtime delivery queue did not settle: ${JSON.stringify(pending.rows)}`,
      { cause },
    );
  }
}

async function createGatedRuntime() {
  const base = await createTestingDatabase();
  const resource: (typeof resources)[number] = { database: base };
  resources.push(resource);
  const database = new GatedSchemaDatabase(base.sql);
  resource.database = database;
  const runtime = new KaguyaRuntime({
    ...createMessageComposition(),
    database,
    catalog: defineInformationModuleCatalog(...[]),
    activations: [],
  });
  resource.runtime = runtime;
  return { runtime, database };
}

async function waitForTestSignal(signal: Promise<void>): Promise<void> {
  let settled = false;
  void signal.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.waitFor(() => expect(settled).toBe(true), PERSISTENCE_WAIT);
  await signal;
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

function parentId(
  atom: {
    readonly references: readonly { relation: string; informationId: string }[];
  },
  relation = "core:caused-by",
): string | undefined {
  return atom.references.find((reference) => reference.relation === relation)
    ?.informationId;
}

describe("KaguyaRuntime", () => {
  it("keeps main module bindings visible beside the native Memory host", async () => {
    const { runtime } = await createRuntime({ memory: { enabled: true } });
    await runtime.start();
    const modules = runtime.inspectModules();
    for (const id of ["memory.identity", "memory.native"]) {
      expect(
        modules.find((module) => module.definitionId === id)?.bindings,
      ).toHaveLength(1);
    }
  });

  it(
    "logs module startup and expands the persisted Information DAG at debug",
    async () => {
      const lines: string[] = [];
      const logger = createLogger({
        service: "runtime-observability-test",
        level: "info",
        namespaceLevels: {
          "runtime:information": "trace",
          "runtime:modules": "debug",
          "runtime:module:agent.heavy": "debug",
        },
        stream: {
          write: (line) => {
            lines.push(line);
          },
        },
      });
      const originalRevision = "a".repeat(64);
      let appliedRevision = originalRevision;
      const { runtime, database } = await createRuntime({
        logger,
        readAppliedRevision: () => appliedRevision,
      });
      await runtime.start();

      const pending = runtime.submit(webMessage("hello observable moon"));
      appliedRevision = "b".repeat(64);
      const receipt = await pending;
      await settleDeliveries(database);
      await vi.waitFor(
        () =>
          expect(lines.some((line) => line.includes('"detail":true'))).toBe(
            true,
          ),
        PERSISTENCE_WAIT,
      );
      const logs = lines.flatMap((chunk) =>
        chunk
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      );

      expect(
        logs
          .filter(
            (entry) =>
              entry.module === "runtime:modules" &&
              entry.event === "module.started",
          )
          .map((entry) => entry.definitionId),
      ).toEqual([
        "agent.message-output.text",
        "agent.heavy",
        "agent.lifecycle",
        "memory.identity",
        "agent.router",
        "agent.situation",
      ]);
      expect(logs).toContainEqual(
        expect.objectContaining({
          module: "runtime:module:agent.heavy",
          event: "heavy.model.dispatching",
          taskId: "agent.heavy.respond",
          tier: "heavy",
        }),
      );
      const plannerSummary = logs.find(
        (entry) =>
          entry.kind === "core.model.task.requested" &&
          entry.taskId === "agent.light.decide" &&
          entry.detail !== true,
      );
      expect(plannerSummary).toMatchObject({
        tier: "light",
        outputMode: "object",
        promptBytes: expect.any(Number),
      });
      const ingress = logs.find(
        (l) => l.event === "runtime.ingress.registered",
      );
      expect(ingress).toMatchObject({
        contextInformationId: receipt.rootInformationId,
        appliedRevision: originalRevision,
        scope: "web",
        durationMs: expect.any(Number),
        mediaMs: expect.any(Number),
        registerMs: expect.any(Number),
      });
      expect(JSON.stringify(ingress)).not.toMatch(
        /hello observable moon|raw-must-not|request-1|senderId|accountId|groupId|userId/,
      );
      expect(plannerSummary).not.toHaveProperty("promptPreview");
      expect(plannerSummary).not.toHaveProperty("promptFull");
      expect(plannerSummary).not.toHaveProperty("output");
      const requestSummary = logs.find(
        (entry) =>
          entry.module === "runtime:information" &&
          entry.kind === "core.model.task.requested" &&
          entry.taskId === "agent.heavy.respond" &&
          entry.detail !== true,
      );
      const requestDetail = logs.find(
        (entry) =>
          entry.module === "runtime:information" &&
          entry.kind === "core.model.task.requested" &&
          entry.taskId === "agent.heavy.respond" &&
          entry.detail === true,
      );
      expect(requestSummary).toMatchObject({
        event: "model.task.lifecycle",
        taskId: "agent.heavy.respond",
        tier: "heavy",
        providerId: "test",
        modelId: "deterministic-heavy",
        promptVariableCount: 6,
      });
      expect(requestSummary?.promptPreview).toContain("当前是私聊");
      expect(requestSummary?.references).toEqual(expect.any(Array));
      expect(requestDetail).toMatchObject({
        informationId: requestSummary?.informationId,
        detail: true,
        sensitivity: "content",
      });
      expect(requestDetail?.promptFull).toContain("hello observable moon");
      expect(requestSummary?.promptBytes).toBe(
        Buffer.byteLength(requestDetail?.promptFull as string, "utf8"),
      );
      expect(requestDetail?.promptVariables).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            informationIds: expect.any(Array),
            contentDigest: expect.any(String),
          }),
        ]),
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "诊断版本读取失败或格式无效时保留入站，不记录原始值",
    async () => {
      const lines: string[] = [];
      const logger = createLogger({
        service: "runtime-revision-test",
        level: "info",
        stream: {
          write: (line) => {
            lines.push(line);
          },
        },
      });
      const readAppliedRevision = vi
        .fn(() => "invalid-private-value")
        .mockImplementationOnce(() => {
          throw new Error("invalid-private-error");
        });
      const { runtime } = await createRuntime({ logger, readAppliedRevision });
      await runtime.start();
      await runtime.submit(webMessage("first"));
      await runtime.submit(webMessage("second"));
      const ingress = lines
        .flatMap((chunk) => chunk.trim().split("\n"))
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.event === "runtime.ingress.registered");
      expect(ingress.map((entry) => entry.appliedRevision)).toEqual([
        null,
        null,
      ]);
      expect(lines.join("")).not.toContain("invalid-private-");
    },
    TEST_TIMEOUT,
  );

  it("starts with the prepared generic completion subscription already persisted", async () => {
    const { runtime, database } = await createRuntime();
    await database.prepareSchema();
    await database.information.synchronizeKinds(["core.model.task.completed"]);
    await database.information.reliable.configureSubscriptions([
      {
        subscriptionId: "heavy.default:kaguya.heavy.model-task-completed",
        kind: "core.model.task.completed",
      },
    ]);
    await expect(runtime.start()).resolves.toBeUndefined();
  });
  it.each(["missing", "invalid-value", "invalid-version"] as const)(
    "rejects %s model capability before module create",
    async (mode) => {
      const base = createMessageComposition().catalog.definitions.find(
        (d) => d.manifest.definitionId === "agent.heavy",
      )!;
      const create = vi.fn(base.create);
      const definition = defineInformationModule({ ...base, create });
      const database = await createTestingDatabase();
      const runtime = new KaguyaRuntime({
        database,
        catalog: defineInformationModuleCatalog(definition),
        activations: [createMessageComposition().activations[0]!],
        capabilities:
          mode === "missing"
            ? []
            : [
                {
                  capability:
                    mode === "invalid-version"
                      ? { ...modelTaskCapability, apiVersion: 2 }
                      : modelTaskCapability,
                  value: { execute: vi.fn(), cancel: vi.fn() },
                },
              ],
      });
      resources.push({ runtime, database });
      await expect(runtime.start()).rejects.toThrow(/capability/i);
      expect(create).not.toHaveBeenCalled();
      await expect(runtime.actions.execute("unused", "unused")).rejects.toThrow(
        "action-executor-closed",
      );
    },
  );

  it("provides only an approved ModelTaskClient and activation, hiding host internals", async () => {
    let value: ModelTaskCapability | undefined;
    let activation: unknown;
    let exposed: string[] = [];
    const base = createMessageComposition().catalog.definitions.find(
      (d) => d.manifest.definitionId === "agent.heavy",
    )!;
    const definition = defineInformationModule({
      ...base,
      manifest: { ...base.manifest, requires: [modelTaskCapability] },
      create: (options, context) => {
        value = context.use(modelTaskCapability);
        activation = options.activation;
        exposed = [
          ...Object.keys(options),
          ...Object.keys(context),
          ...Object.keys(value),
        ];
        return { subscriptions: [], provisions: [] };
      },
    });
    const { runtime } = await createRuntime({
      catalog: defineInformationModuleCatalog(definition),
      activations: [createMessageComposition().activations[0]!],
    });
    await runtime.start();
    expect(value).toBeInstanceOf(ModelTaskClient);
    expect(activation).toEqual({
      instanceId: "heavy.default",
      definitionId: "agent.heavy",
    });
    expect(exposed).not.toEqual(expect.arrayContaining(["core"]));
    for (const forbidden of [
      "client",
      "provider",
      "model",
      "resolveModel",
      "secret",
      "options",
    ])
      expect(exposed).not.toContain(forbidden);
    expect(Object.keys(value!)).toEqual([]);
    for (const request of [
      {
        activation: {
          instanceId: "forged",
          definitionId: "agent.heavy",
        },
        selectionPolicy: { tier: "heavy" as const },
      },
      {
        activation: {
          instanceId: "heavy.default",
          definitionId: "agent.heavy",
        },
        selectionPolicy: { tier: "light" as const },
      },
    ]) {
      await expect(
        value!.execute({
          ...request,
          task: {
            taskId: "agent.heavy.respond",
            outputMode: "object",
            allowedTiers: ["light", "heavy"],
            outputSchema: z.object({ text: z.string() }).strict(),
          },
          sourceInformationId: "source",
          contextInformationId: "context",
          contextAtoms: [],
          prompt: {
            kind: "message",
            text: "prompt",
            templateId: "test.message.v1",
            templates: [{ name: "main", content: "prompt" }],
            variables: [],
          },
        }),
      ).rejects.toThrow(/not approved/);
    }
    for (const field of ["nativeStep", "nativeModelBinding"])
      await expect(value!.execute({ [field]: {} } as any)).rejects.toThrow(
        "reserved for the host",
      );
  });

  it(
    "traces the default message prompt to frozen turn inputs",
    async () => {
      const customRetrieve = vi.fn(async () => []);
      const { runtime, database } = await createRuntime({
        retrievalStrategies: [
          {
            strategyId: "memory.sparse",
            retrieve: customRetrieve,
          },
        ],
      });
      await runtime.start();

      const result = await runtime.submit(webMessage("hello"));
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });
      const reply = graph.find(
        ({ kind }) => kind === "agent.router.message.intent.requested",
      )!;
      const requested = graph.find(
        ({ kind, payload }) =>
          kind === "core.model.task.requested" &&
          payload.taskId === "agent.heavy.respond",
      )!;

      const context = graph.find(
        ({ kind }) => kind === "agent.router.turn.context.completed",
      )!;
      const inbound = graph.find(
        ({ kind }) => kind === "core.message.inbound.text",
      )!;
      expect(
        requested.references
          .filter(({ relation }) => relation === "core:uses-context")
          .map(({ informationId }) => informationId),
      ).toEqual(
        expect.arrayContaining([
          reply.informationId,
          context.informationId,
          inbound.informationId,
        ]),
      );
      const requestedPayload =
        modelTaskRequestedInformationKind.payloadSchema.parse(
          requested.payload,
        );
      expect(requestedPayload).toMatchObject({
        taskId: "agent.heavy.respond",
        outputMode: "object",
        sourceInformationId: reply.informationId,
        activation: {
          instanceId: "heavy.default",
          definitionId: "agent.heavy",
        },
        selectionPolicy: { tier: "heavy" },
        resolvedModel: { providerId: "test", modelId: "deterministic-heavy" },
      });
      expect(graph.some((a) => a.kind.startsWith("core.llm."))).toBe(false);
      expect(requestedPayload.prompt.provenance).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            variableName: "scope_context",
            informationIds: [
              graph.find(
                (atom) => atom.kind === "agent.router.memory.context.frozen",
              )!.informationId,
            ],
          }),
        ]),
      );
      expect(customRetrieve).not.toHaveBeenCalled();
    },
    TEST_TIMEOUT,
  );

  it(
    "classifies schema preparation failures without retaining database details",
    async () => {
      const database = await createTestingDatabase();
      const secret = "postgresql://ledger:runtime-secret@db.internal/kaguya";
      vi.spyOn(database, "prepareSchema").mockRejectedValueOnce(
        new Error(`authentication failed: ${secret}`),
      );
      const runtime = new KaguyaRuntime({
        ...createMessageComposition(),
        database,
      });
      resources.push({ runtime, database });

      const error = await runtime.start().catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({
        name: "RuntimeDatabaseInitializationError",
        message: "Runtime database initialization failed",
        failureType: "Error",
      });
      expect(error).not.toHaveProperty("cause");
      expect(`${String(error)}\n${JSON.stringify(error)}`).not.toContain(
        "runtime-secret",
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "does not preserve an unknown alphanumeric schema error class",
    async () => {
      class DatabasePassword123 extends Error {}
      const database = await createTestingDatabase();
      vi.spyOn(database, "prepareSchema").mockRejectedValueOnce(
        new DatabasePassword123("database-secret"),
      );
      const runtime = new KaguyaRuntime({
        ...createMessageComposition(),
        database,
      });
      resources.push({ runtime, database });

      const error = await runtime.start().catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({
        name: "RuntimeDatabaseInitializationError",
        failureType: "Error",
      });
      expect(JSON.stringify(error)).not.toContain("DatabasePassword123");
      expect(JSON.stringify(error)).not.toContain("database-secret");
    },
    TEST_TIMEOUT,
  );

  it(
    "classifies schema errors whose reflective properties throw",
    async () => {
      const database = await createTestingDatabase();
      const malicious = new Error("database-message-secret");
      Object.defineProperties(malicious, {
        constructor: {
          get() {
            throw new Error("constructor-getter-secret");
          },
        },
        name: {
          get() {
            throw new Error("name-getter-secret");
          },
        },
      });
      vi.spyOn(database, "prepareSchema").mockRejectedValueOnce(malicious);
      const runtime = new KaguyaRuntime({
        ...createMessageComposition(),
        database,
      });
      resources.push({ runtime, database });

      const error = await runtime.start().catch((thrown: unknown) => thrown);

      expect(error).toMatchObject({
        name: "RuntimeDatabaseInitializationError",
        message: "Runtime database initialization failed",
        failureType: "Error",
      });
      expect(JSON.stringify(error)).not.toMatch(
        /getter-secret|message-secret/u,
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "shares one setup promise across concurrent start calls",
    async () => {
      const { runtime, database } = await createGatedRuntime();

      const firstStart = runtime.start();
      const starts = [firstStart];
      void firstStart.catch(() => undefined);
      try {
        await waitForTestSignal(database.schemaPreparationStarted);
        const secondStart = runtime.start();
        starts.push(secondStart);
        expect(secondStart).toBe(firstStart);
        expect(database.prepareSchemaCalls).toBe(1);
      } finally {
        database.releaseSchemaPreparation();
        await Promise.allSettled(starts);
      }
      await Promise.all(starts);
      expect(database.prepareSchemaCalls).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    "rejects transport registration as soon as start begins",
    async () => {
      const { runtime, database } = await createGatedRuntime();
      const starting = runtime.start();
      void starting.catch(() => undefined);
      try {
        await waitForTestSignal(database.schemaPreparationStarted);
        expect(() =>
          runtime.registerTransport({
            adapterId: "late.web",
            platform: "web",
            transport: {
              sendMessage: async (target) => ({
                ok: true,
                adapterId: "late.web",
                platform: "web",
                target,
              }),
            },
          }),
        ).toThrow(RuntimeUnavailableError);
      } finally {
        database.releaseSchemaPreparation();
        await Promise.allSettled([starting]);
      }
      await starting;
    },
    TEST_TIMEOUT,
  );

  it("propagates close abort to an in-progress module create", async () => {
    let markCreating!: () => void,
      release!: () => void,
      aborted = false;
    const creating = new Promise<void>((resolve) => {
      markCreating = resolve;
    });
    const fallback = new Promise<void>((resolve) => {
      release = resolve;
    });
    const module = defineInformationModule({
      manifest: {
        protocolVersion: 1,
        summary: "Test information module.",
        moduleVersion: "1.0.0",
        definitionId: "test.abort",
        displayName: "Abort",
        description: "Defines the Abort information module.",
        settingsSchema: z.object({}),
        consumes: [],
        produces: [],
        selectors: [],
        promptRenderers: [],
        requires: [],
        provides: [],
      },
      create: async (_options, context) => {
        markCreating();
        await Promise.race([
          fallback,
          new Promise<void>((resolve) =>
            context.signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            ),
          ),
        ]);
        return { subscriptions: [], provisions: [] };
      },
    });
    const { runtime } = await createRuntime({
      catalog: defineInformationModuleCatalog(module),
      activations: [
        {
          instanceId: "abort.main",
          definitionId: module.manifest.definitionId,
          settings: {},
        },
      ],
    });
    const starting = runtime.start();
    void starting.catch(() => undefined);
    let closing: Promise<void> | undefined;
    try {
      await waitForTestSignal(creating);
      closing = runtime.close();
      await vi.waitFor(() => expect(aborted).toBe(true));
    } finally {
      release();
      await Promise.allSettled([starting, closing]);
    }
    await closing;
    await expect(runtime.actions.execute("unused", "unused")).rejects.toThrow(
      "action-executor-closed",
    );
  });

  it(
    "waits for starting work before closing resources exactly once",
    async () => {
      let markCreating!: () => void;
      let releaseCreation!: () => void;
      const creating = new Promise<void>((resolve) => {
        markCreating = resolve;
      });
      const creationGate = new Promise<void>((resolve) => {
        releaseCreation = resolve;
      });
      let disposeCalls = 0;
      const gatedModule = defineInformationModule({
        manifest: {
          protocolVersion: 1,
          summary: "Test information module.",
          moduleVersion: "1.0.0",
          selectors: [],
          promptRenderers: [],
          requires: [],
          provides: [],
          definitionId: "test.lifecycle.gated",
          displayName: "Gated lifecycle module",
          description: "Defines the Gated lifecycle module information module.",
          settingsSchema: z.object({}).strict(),
          consumes: [],
          produces: [],
        },
        create: async () => {
          markCreating();
          await creationGate;
          return {
            provisions: [],
            subscriptions: [],
            dispose: () => {
              disposeCalls += 1;
            },
          };
        },
      });
      const { runtime } = await createRuntime({
        catalog: defineInformationModuleCatalog(...[gatedModule]),
        activations: [
          {
            instanceId: "gated.one",
            definitionId: "test.lifecycle.gated",
            settings: {},
          },
        ],
      });

      const starting = runtime.start();
      void starting.catch(() => undefined);
      let closeSettled = false;
      let closing: Promise<void> | undefined;
      try {
        await waitForTestSignal(creating);
        closing = runtime.close().then(() => {
          closeSettled = true;
        });
        await flushMicrotasks();
        expect(closeSettled).toBe(false);
      } finally {
        releaseCreation();
        await Promise.allSettled([starting, closing]);
      }
      await expect(starting).rejects.toBeInstanceOf(RuntimeUnavailableError);
      await closing;
      expect(disposeCalls).toBe(1);
      await expect(runtime.submit(webMessage())).rejects.toBeInstanceOf(
        RuntimeUnavailableError,
      );
      await expect(runtime.start()).rejects.toBeInstanceOf(
        RuntimeUnavailableError,
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "persists the complete default intent-target Web delivery DAG",
    async () => {
      const { runtime, database } = await createRuntime();
      const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
        async (target) => ({
          ok: true,
          adapterId: "web.ui.main",
          platform: "web",
          target,
          platformMessageId: "sent-1",
          raw: { credential: "receipt-raw-must-not-enter-ledger" },
        }),
      );
      runtime.registerTransport({
        adapterId: "web.ui.main",
        platform: "web",
        transport: { sendMessage },
      });
      await runtime.start();

      const result = await runtime.submit(webMessage("hello"));
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });
      expect(new Set(graph.map(({ kind }) => kind))).toEqual(
        new Set([
          "core.message.inbound.text",
          "agent.router.message.intent.requested",
          "core.model.task.requested",
          "core.model.task.completed",
          "core.message.assistant.text",
          "core.message.assistant.authorized",
          "core.delivery.requested",
          "memory.identity.chat.scope.entity",
          "memory.identity.chat.scope.binding",
          "memory.identity.person.resolution",
          "memory.identity.person.context.completed",
          "agent.attention.arousal.activity",
          "agent.lifecycle.state.recorded",
          "agent.attention.arousal.completed",
          "agent.attention.arousal.state.recorded",
          "agent.heartbeat.candidate",
          "agent.router.turn.claimed",
          "agent.router.turn.started",
          "agent.router.turn.context.completed",
          "agent.router.memory.context.frozen",
          "agent.light.decision.completed",
          "agent.router.turn.completed",
          "core.delivery.delivered",
          "core.delivery.started",
          "agent.situation.frozen",
          "agent.observation.completed.v1",
          "agent.observation.progress.v1",
        ]),
      );
      expect(result.deliveries).toEqual([]);
      expect(result).not.toHaveProperty("delivery");
      expect(sendMessage).toHaveBeenCalledWith(
        { kind: "web" },
        { kind: "text", text: "It is a lovely night for watching the moon." },
        { rootInformationId: result.rootInformationId },
      );

      const byKind = new Map(graph.map((atom) => [atom.kind, atom]));
      const chain = [
        ["agent.attention.arousal.completed", "agent.situation.frozen"],
        ["agent.light.decision.completed", "agent.attention.arousal.completed"],
        [
          "agent.router.message.intent.requested",
          "agent.light.decision.completed",
        ],
        ["core.model.task.requested", "agent.router.message.intent.requested"],
        ["core.model.task.completed", "core.model.task.requested"],
        ["core.message.assistant.text", "core.model.task.completed"],
        ["core.message.assistant.authorized", "core.message.assistant.text"],
        ["core.delivery.requested", "core.message.assistant.text"],
        ["core.delivery.delivered", "core.delivery.requested"],
      ] as const;
      for (const [childKind, parentKind] of chain) {
        expect(parentId(byKind.get(childKind)!)).toBe(
          byKind.get(parentKind)?.informationId,
        );
      }
      for (const atom of graph) {
        expect(
          atom.references.filter(({ relation }) => relation === "core:context"),
        ).toEqual([
          { relation: "core:context", informationId: result.rootInformationId },
        ]);
      }
      expect(JSON.stringify(graph)).not.toMatch(
        /raw-must-not-enter-ledger|receipt-raw-must-not-enter-ledger/,
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "observes an ordinary group event while awake without treating another mention as a wake signal",
    async () => {
      const { runtime, database } = await createRuntime();
      await runtime.start();

      const result = await runtime.submit({
        ...platformMessage(),
        text: "@445566 你好",
        mentions: [{ kind: "user", id: "445566" }],
      });
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });
      const arousal = graph.find(
        ({ kind }) => kind === "agent.attention.arousal.completed",
      );

      expect(arousal?.payload).toMatchObject({
        outcome: "observe",
        arousalState: "awake",
        wakeSignal: false,
        signals: ["passive"],
        unreadCount: 1,
        reasonCodes: ["arousal-awake"],
        policyVersion: "attention-observation.v1",
      });
      expect(graph.map(({ kind }) => kind)).toContain(
        "agent.attention.arousal.state.recorded",
      );
      expect(graph.map(({ kind }) => kind)).toContain(
        "agent.router.turn.context.completed",
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "does not derive assistant or delivery facts when generation fails",
    async () => {
      const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
        async (target) => ({
          ok: true,
          adapterId: "web.ui.main",
          platform: "web",
          target,
        }),
      );
      const { runtime, database } = await createRuntime({
        resolveModelSelection: () => ({
          providerId: "test",
          modelId: "invalid-output-model",
          model: createRepeatingDeterministicModel({ text: "" }),
        }),
      });
      runtime.registerTransport({
        adapterId: "web.ui.main",
        platform: "web",
        transport: { sendMessage },
      });
      await runtime.start();

      const result = await runtime.submit(webMessage());
      await settleDeliveries(database);
      const kinds = (
        await database.information.query({
          informationId: result.rootInformationId,
        })
      ).map(({ kind }) => kind);

      expect(kinds).toEqual(
        expect.arrayContaining([
          "core.model.task.requested",
          "core.model.task.failed",
          "agent.router.turn.failed",
        ]),
      );
      for (const forbiddenKind of [
        "core.message.assistant.text",
        "core.delivery.requested",
        "core.delivery.delivered",
        "core.delivery.failed",
      ]) {
        expect(kinds).not.toContain(forbiddenKind);
      }
      expect(sendMessage).not.toHaveBeenCalled();
      expect(result.deliveries).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "keeps both composer drafts but materializes a shared model decision once",
    async () => {
      const { runtime, database } = await createRuntime({
        activations: [
          ...createMessageComposition().activations.filter(
            (a) => a.definitionId !== "agent.heavy",
          ),
          ...["heavy.one", "heavy.two"].map((instanceId) => ({
            instanceId,
            definitionId: "agent.heavy",
            settings: {},
          })),
        ],
      });
      const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
        async (target) => ({
          ok: true,
          adapterId: "web.ui.main",
          platform: "web",
          target,
        }),
      );
      runtime.registerTransport({
        adapterId: "web.ui.main",
        platform: "web",
        transport: { sendMessage },
      });
      await runtime.start();

      const result = await runtime.submit(webMessage());
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });
      const count = (kind: string) =>
        graph.filter((atom) => atom.kind === kind).length;

      expect(count("core.model.task.completed")).toBe(2);
      expect(
        graph
          .filter((atom) => atom.kind === "core.model.task.completed")
          .map((atom) => atom.payload.taskId)
          .sort(),
      ).toEqual(["agent.heavy.respond", "agent.light.decide"]);
      expect(count("core.message.assistant.text")).toBe(2);
      const completion = graph.find(
        (a) =>
          a.kind === "core.model.task.completed" &&
          a.payload.taskId === "agent.heavy.respond",
      )!;
      expect(
        graph
          .filter((a) => a.kind === "core.message.assistant.text")
          .map((a) => a.payload.messageActionId),
      ).toEqual([completion.informationId, completion.informationId]);
      expect(count("core.message.assistant.authorized")).toBe(1);
      expect(count("core.delivery.requested")).toBe(1);
      expect(
        graph
          .filter((a) => a.kind === "core.delivery.requested")
          .map((a) => a.payload.destination),
      ).toEqual([{ kind: "web" }]);
      expect(count("core.delivery.delivered")).toBe(1);
      expect(count("core.delivery.failed")).toBe(0);
      expect(count("consumer.failed")).toBe(0);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0]?.[0]).toEqual({ kind: "web" });
      expect(
        graph
          .filter((atom) => atom.kind === "core.message.assistant.text")
          .map(({ payload }) => payload.originatingModuleInstanceId)
          .sort(),
      ).toEqual(["heavy.one", "heavy.two"]);
    },
    TEST_TIMEOUT,
  );

  it(
    "encodes the default QQ composer delivery as a text-only OneBot action",
    async () => {
      const { runtime, database } = await createRuntime();
      const actions: ReturnType<typeof buildOneBotSendAction>[] = [];
      runtime.registerTransport({
        adapterId: "napcat.qq.main",
        platform: "qq",
        transport: {
          sendMessage: async (target, content) => {
            actions.push(buildOneBotSendAction(target, content, "test-echo"));
            return {
              ok: true,
              adapterId: "napcat.qq.main",
              platform: "qq",
              target,
            };
          },
        },
      });
      await runtime.start();
      await runtime.submit(platformMessage());
      await settleDeliveries(database);
      expect(actions).toEqual([
        {
          action: "send_group_msg",
          echo: "test-echo",
          params: {
            group_id: 778899,
            message: [
              {
                type: "text",
                data: { text: "It is a lovely night for watching the moon." },
              },
            ],
          },
        },
      ]);
    },
    TEST_TIMEOUT,
  );

  it(
    "records a missing transport as a durable delivery failure",
    async () => {
      const { runtime, database } = await createRuntime();
      await runtime.start();

      const result = await runtime.submit(platformMessage("missing.qq"));
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });

      expect(result.deliveries).toEqual([]);
      expect(graph.map(({ kind }) => kind)).toContain("core.delivery.failed");
      expect(graph.map(({ kind }) => kind)).toContain(
        "agent.router.turn.failed",
      );
      expect(graph.map(({ kind }) => kind)).not.toContain("consumer.failed");
      const failed = graph.find(({ kind }) => kind === "core.delivery.failed")!;
      const requested = graph.find(
        ({ kind }) => kind === "core.delivery.requested",
      )!;
      expect(failed.payload).toMatchObject({
        ok: false,
        error: "Outbound transport is not registered",
      });
      expect(parentId(failed)).toBe(requested.informationId);
      expect(parentId(failed, "core:status-of")).toBe(requested.informationId);
      expect(new OutboundTransportNotFoundError("a", "qq").message).toContain(
        "not registered",
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "records a rejected transport without persisting provider details",
    async () => {
      const { runtime, database } = await createRuntime();
      runtime.registerTransport({
        adapterId: "napcat.qq.main",
        platform: "qq",
        transport: {
          sendMessage: () =>
            Promise.reject(new Error("provider-token-must-not-enter-ledger")),
        },
      });
      await runtime.start();

      const result = await runtime.submit(platformMessage());
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });

      expect(result.deliveries).toEqual([]);
      expect(graph.map(({ kind }) => kind)).toContain("core.delivery.failed");
      expect(graph.map(({ kind }) => kind)).toContain(
        "agent.router.turn.failed",
      );
      expect(graph.map(({ kind }) => kind)).not.toContain("consumer.failed");
      expect(JSON.stringify(graph)).not.toContain(
        "provider-token-must-not-enter-ledger",
      );
      expect(
        new OutboundTransportError("adapter", "qq", new Error()).message,
      ).toContain("Outbound transport failed");
    },
    TEST_TIMEOUT,
  );

  it(
    "records a platform failure after returning an acceptance receipt",
    async () => {
      const receipt: PlatformDeliveryReceipt = {
        ok: false,
        adapterId: "napcat.qq.main",
        platform: "qq",
        target: { kind: "group", groupId: "778899" },
        error: "provider-specific failure",
        raw: { credential: "failed-receipt-raw" },
      };
      const { runtime, database } = await createRuntime();
      runtime.registerTransport({
        adapterId: "napcat.qq.main",
        platform: "qq",
        transport: { sendMessage: () => Promise.resolve(receipt) },
      });
      await runtime.start();

      const result = await runtime.submit(platformMessage());
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });

      expect(result.deliveries).toEqual([]);
      expect(graph.map(({ kind }) => kind)).toContain("core.delivery.failed");
      expect(graph.map(({ kind }) => kind)).toContain(
        "agent.router.turn.failed",
      );
      expect(graph.map(({ kind }) => kind)).not.toContain("consumer.failed");
      expect(JSON.stringify(graph)).not.toMatch(
        /provider-specific failure|failed-receipt-raw/,
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "keeps an inbound atom when its kind has no subscribers",
    async () => {
      const { runtime, database } = await createRuntime({
        catalog: defineInformationModuleCatalog(...[]),
        activations: [],
      });
      await runtime.start();

      const result = await runtime.submit(webMessage());
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });

      expect(graph.map(({ kind }) => kind)).toEqual([
        "core.message.inbound.text",
      ]);
      expect(result.deliveries).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "starts two reply consumers concurrently",
    async () => {
      let starts = 0;
      let markBothStarted!: () => void;
      let release!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        markBothStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const observer = defineInformationModule({
        manifest: {
          protocolVersion: 1,
          summary: "Test information module.",
          moduleVersion: "1.0.0",
          selectors: [],
          promptRenderers: [],
          requires: [],
          provides: [],
          definitionId: "test.reply.observer",
          displayName: "Concurrent reply observer",
          description:
            "Defines the Concurrent reply observer information module.",
          settingsSchema: z.object({}).strict(),
          consumes: [attentionArousalCompletedInformationKind],
          produces: [attentionArousalCompletedInformationKind],
        },
        create: () => ({
          provisions: [],
          subscriptions: [
            onInformation(
              attentionArousalCompletedInformationKind,
              {
                subscriptionId: "handle-replyrequestedinformationkind",
                delivery: "live",
              },
              async () => {
                starts += 1;
                if (starts === 2) markBothStarted();
                await gate;
              },
            ),
          ],
        }),
      });
      const { runtime } = await createRuntime({
        catalog: defineInformationModuleCatalog(
          ...createMessageComposition().catalog.definitions,
          observer,
        ),
        activations: [
          ...createMessageComposition().activations.filter(
            (a) => a.definitionId !== "agent.heavy",
          ),
          {
            instanceId: "observer.one",
            definitionId: "test.reply.observer",
            settings: {},
          },
          {
            instanceId: "observer.two",
            definitionId: "test.reply.observer",
            settings: {},
          },
        ],
      });
      await runtime.start();

      const submission = runtime.submit(webMessage());
      void submission.catch(() => undefined);
      try {
        await waitForTestSignal(bothStarted);
        expect(starts).toBe(2);
      } finally {
        release();
        await Promise.allSettled([submission]);
      }
      await submission;
    },
    TEST_TIMEOUT,
  );

  it(
    "waits for in-flight ingress and rejects new ingress while closing",
    async () => {
      const deferred = createDeferredDeterministicModel({ text: "done" });
      const { runtime, database } = await createRuntime({
        resolveModelSelection: ({ modelTier }) => ({
          providerId: "test",
          modelId: `deferred-${modelTier}`,
          model: deferred.model,
        }),
      });
      await runtime.start();
      const submission = runtime.submit(platformMessage());
      void submission.catch(() => undefined);
      let closed = false;
      let close: Promise<void> | undefined;
      try {
        await waitForTestSignal(deferred.started);
        close = runtime.close().then(() => {
          closed = true;
        });
        await expect(runtime.submit(platformMessage())).rejects.toBeInstanceOf(
          RuntimeUnavailableError,
        );
        await Promise.resolve();
        expect(closed).toBe(false);
      } finally {
        deferred.release();
        await Promise.allSettled([submission, close]);
      }
      const result = await submission;
      await close;

      expect(
        (
          await database.information.query({
            informationId: result.rootInformationId,
          })
        ).map(({ kind }) => kind),
      ).not.toContain("core.model.task.completed");
      expect(
        (await database.information.reliable.health()).pending,
      ).toBeGreaterThan(0);
      await expect(runtime.submit(webMessage())).rejects.toBeInstanceOf(
        RuntimeUnavailableError,
      );
    },
    TEST_TIMEOUT,
  );

  it(
    "keeps another consumer result when one consumer fails",
    async () => {
      const outcomeKind = defineInformationKind({
        kind: "test.inbound.observed",
        displayName: "Test Inbound Observed",
        description: "Information carried by the test.inbound.observed kind.",
        payloadSchema: z.object({ observed: z.literal(true) }).strict(),
        references: {
          "core:caused-by": {
            required: true,
            multiple: false,
            targetKinds: [inboundTextInformationKind.kind],
          },
          "core:context": {
            required: true,
            multiple: false,
            targetKinds: ["core.runtime.context"],
          },
        },
        log: { enabled: false },
      });
      const failing = defineInformationModule({
        manifest: {
          protocolVersion: 1,
          summary: "Test information module.",
          moduleVersion: "1.0.0",
          selectors: [],
          promptRenderers: [],
          requires: [],
          provides: [],
          definitionId: "test.inbound.failing",
          displayName: "Failing inbound consumer",
          description:
            "Defines the Failing inbound consumer information module.",
          settingsSchema: z.object({}).strict(),
          consumes: [inboundTextInformationKind],
          produces: [inboundTextInformationKind],
        },
        create: () => ({
          provisions: [],
          subscriptions: [
            onInformation(
              inboundTextInformationKind,
              {
                subscriptionId: "handle-inboundtextinformationkind",
                delivery: "live",
              },
              () => {
                throw new TypeError("credential-must-not-enter-ledger");
              },
            ),
          ],
        }),
      });
      const successful = defineInformationModule({
        manifest: {
          protocolVersion: 1,
          summary: "Test information module.",
          moduleVersion: "1.0.0",
          selectors: [],
          promptRenderers: [],
          requires: [],
          provides: [],
          definitionId: "test.inbound.successful",
          displayName: "Successful inbound consumer",
          description:
            "Defines the Successful inbound consumer information module.",
          settingsSchema: z.object({}).strict(),
          consumes: [inboundTextInformationKind, outcomeKind],
          produces: [inboundTextInformationKind, outcomeKind],
        },
        create: () => ({
          provisions: [],
          subscriptions: [
            onInformation(
              inboundTextInformationKind,
              {
                subscriptionId: "handle-inboundtextinformationkind",
                delivery: "live",
              },
              async (_atom, context) => {
                await context.register(outcomeKind, {
                  payload: { observed: true },
                });
              },
            ),
          ],
        }),
      });
      const { runtime, database } = await createRuntime({
        catalog: defineInformationModuleCatalog(...[failing, successful]),
        activations: [
          {
            instanceId: "failure.one",
            definitionId: "test.inbound.failing",
            settings: {},
          },
          {
            instanceId: "success.one",
            definitionId: "test.inbound.successful",
            settings: {},
          },
        ],
      });
      await runtime.start();

      const result = await runtime.submit(webMessage());
      await settleDeliveries(database);
      const graph = await database.information.query({
        informationId: result.rootInformationId,
      });

      expect(graph.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining([
          "core.message.inbound.text",
          "test.inbound.observed",
          "consumer.failed",
        ]),
      );
      expect(
        graph.find(({ kind }) => kind === "consumer.failed")?.payload,
      ).toMatchObject({
        consumer: {
          consumerId: "module:failure.one:handle-inboundtextinformationkind",
          definitionId: "test.inbound.failing",
          instanceId: "failure.one",
        },
        error: { errorType: "Error", message: "Consumer handler failed" },
      });
      expect(JSON.stringify(graph)).not.toContain(
        "credential-must-not-enter-ledger",
      );
    },
    TEST_TIMEOUT,
  );
});

type RuntimeModelSelectionResolver = (selection: ModuleModelSelection) => {
  readonly providerId: string;
  readonly modelId: string;
  readonly model: ReturnType<KaguyaLlmModelResolver>;
};
function createDeterministicModelSelectionResolver(): RuntimeModelSelectionResolver {
  const lightModel = createPlanningDeterministicModel(
    "It is a lovely night for watching the moon.",
  );
  const heavyModel = createRepeatingDeterministicModel({
    action: "message",
    text: "It is a lovely night for watching the moon.",
  });
  return ({ modelTier }) => ({
    providerId: "test",
    modelId: `deterministic-${modelTier}`,
    model: modelTier === "light" ? lightModel : heavyModel,
  });
}
function createMessageComposition(
  resolveModelSelection: RuntimeModelSelectionResolver = createDeterministicModelSelectionResolver(),
  providedActivations?: readonly InformationModuleActivation[],
) {
  const catalog = createFirstPartyModuleCatalog({
    rawContextCapability,
    modelTaskCapability,
    modelTaskCompletedInformationKind,
    modelTaskFailedInformationKind,
    modelTaskCancelledInformationKind,
    deliveryDeliveredInformationKind,
    deliveryFailedInformationKind,
    executionExhaustedInformationKind,
    promptTemplates: testMessageTemplates,
    lightTemplate: testPrompts.light,
    lightBootstrapPolicy: testPrompts.lightBootstrapPolicy,

    nativeMemoryTemplate: testPrompts.nativeMemory,
    qqExpressionTemplates: testPrompts.qqExpression,
    agentIdentity: testIdentity,
  });
  const activations =
    providedActivations ??
    createFirstPartyModuleActivations(
      catalog,
      createFirstPartyModuleConfigDefaults("test"),
    );
  const models = new Map<string, ReturnType<KaguyaLlmModelResolver>>();
  return {
    catalog,
    activations,
    capabilities: ({
      oneShotSchedule,
      core,
      now,
    }: RuntimeCapabilityContext) => [
      { capability: oneShotScheduleCapability, value: oneShotSchedule },
      {
        capability: lifecycleStartupCapability,
        value: {
          start: async (instanceId: string) => {
            await core.register(lifecycleStartedInformationKind, {
              occurredAt: now().toISOString(),
              source: `module:${instanceId}`,
              payload: { instanceId, at: now().toISOString() },
              references: [],
            });
          },
        },
      },
    ],
    modelTask: {
      renderStructuredOutputPrompt,
      approvals: activations
        .filter((a) =>
          [
            "agent.heavy",
            "agent.router",
            "agent.situation",
            "memory.native",
          ].includes(a.definitionId),
        )
        .map((a) => ({
          activation: {
            instanceId: a.instanceId,
            definitionId: a.definitionId,
          },
          selectionPolicy: {
            tier: (a.definitionId === "agent.heavy" ? "heavy" : "light") as
              "light" | "heavy",
          },
        })),
      client: new KaguyaLlmClient({
        resolveModel: ({ modelId }) => {
          const model = models.get(modelId);
          if (!model) throw new Error("Unapproved model");
          return model;
        },
      }),
      resolveModel: ({ tier }: { tier: "light" | "heavy" }) => {
        const resolved = resolveModelSelection({ modelTier: tier });
        models.set(resolved.modelId, resolved.model);
        return {
          providerId: resolved.providerId,
          modelId: resolved.modelId,
        };
      },
    },
  };
}

it(
  "bounds shutdown while a live ingress observer ignores cancellation",
  async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const observer = defineInformationModule({
      manifest: {
        protocolVersion: 1,
        summary: "Test information module.",
        moduleVersion: "1.0.0",
        definitionId: "test.hanging-ingress",
        displayName: "Hanging ingress",
        description: "Defines the Hanging ingress information module.",
        settingsSchema: z.object({}),
        consumes: [inboundTextInformationKind],
        produces: [],
        selectors: [],
        promptRenderers: [],
        requires: [],
        provides: [],
      },
      create: () => ({
        provisions: [],
        subscriptions: [
          onInformation(
            inboundTextInformationKind,
            { subscriptionId: "observe", delivery: "live" },
            async () => {
              entered();
              await gate;
            },
          ),
        ],
      }),
    });
    const { runtime } = await createRuntime({
      catalog: defineInformationModuleCatalog(observer),
      activations: [
        {
          instanceId: "observer",
          definitionId: "test.hanging-ingress",
          settings: {},
        },
      ],
      drainTimeoutMs: 20,
    });
    await runtime.start();
    const submitting = runtime.submit(webMessage());
    void submitting.catch(() => undefined);
    let closed = false;
    let closing: Promise<void> | undefined;
    try {
      await waitForTestSignal(started);
      closing = runtime.close().then(() => {
        closed = true;
      });
      await vi.waitFor(() => expect(closed).toBe(true), {
        timeout: 400,
        interval: 10,
      });
      await expect(runtime.submit(webMessage())).rejects.toThrow(
        RuntimeUnavailableError,
      );
    } finally {
      release();
      await Promise.allSettled([submitting, closing]);
    }
    await Promise.all([submitting, closing]);
  },
  TEST_TIMEOUT,
);

it.each([
  [
    "private",
    {
      ...platformMessage(),
      target: { kind: "private" as const, userId: "112233" },
      mentions: [],
    },
  ],
  ["mention", platformMessage()],
  [
    "reply",
    {
      ...platformMessage(),
      mentions: [],
      replyTo: { platformMessageId: "bot-message", senderId: "998877" },
    },
  ],
])(
  "allows Light silence for QQ %s without Heavy or delivery",
  async (_name, input) => {
    const model = createPlanningDeterministicModel("must not be composed", {
      action: "silent",
      reason: "no-response-needed",
    });
    const { runtime, database } = await createRuntime({
      resolveModelSelection: () => ({
        providerId: "test",
        modelId: "silent-planner",
        model,
      }),
    });
    await runtime.start();
    const result = await runtime.submit(input);
    await settleDeliveries(database);
    const graph = await database.information.query({
      informationId: result.rootInformationId,
    });
    expect(
      graph.find((atom) => atom.kind === "agent.attention.arousal.completed")
        ?.payload.outcome,
    ).toBe("observe");
    expect(
      graph.find((atom) => atom.kind === "agent.router.turn.silent")?.payload
        .reasonCodes,
    ).toEqual(["no-response-needed"]);
    expect(
      graph
        .filter((atom) => atom.kind === "core.model.task.requested")
        .map((atom) => atom.payload.taskId),
    ).toEqual(["agent.light.decide"]);
    expect(
      graph.some((atom) =>
        [
          "core.message.assistant.text",
          "core.delivery.requested",
          "agent.router.turn.failed",
        ].includes(atom.kind),
      ),
    ).toBe(false);
    expect(model.doGenerateCalls).toHaveLength(1);
  },
  TEST_TIMEOUT,
);

it("recovers Light waits after restart, merges new input and exhausts the shared budget", async () => {
  const model = createPlanningDeterministicModel("must not be composed", {
    action: "wait",
    reason: "await-more-context",
    waitSeconds: 5,
  });
  const resolver: RuntimeModelSelectionResolver = () => ({
    providerId: "test",
    modelId: "wait-planner",
    model,
  });
  let currentTime = new Date("2026-09-04T00:00:01.000Z");
  const { runtime: firstRuntime, database } = await createRuntime({
    resolveModelSelection: resolver,
    now: () => currentTime,
  });
  let runtime = firstRuntime;
  await runtime.start();
  await runtime.submit(webMessage("FIRST_WAIT_INPUT"));
  await settleDeliveries(database);
  const all = () =>
    database.information.find({
      occurredAfter: "2026-09-03T00:00:00.000Z",
      order: "asc",
      limit: 1000,
    });
  expect(
    (await all()).find((atom) => atom.kind === "agent.router.wait.requested")
      ?.payload,
  ).toMatchObject({ attempt: 1, wakeOnMessage: true });
  await runtime.close();
  currentTime = new Date("2026-09-04T00:00:02.000Z");
  let sequence = 0;
  runtime = new KaguyaRuntime({
    ...createMessageComposition(resolver),
    database,
    now: () => currentTime,
    informationIdGenerator: () => `restarted-planner-${++sequence}`,
  });
  resources.find((resource) => resource.runtime === firstRuntime)!.runtime =
    runtime;
  await runtime.start();
  await runtime.submit({
    ...webMessage("MERGED_WAIT_INPUT"),
    platformMessageId: "merged",
    occurredAt: currentTime.toISOString(),
  });
  await settleDeliveries(database);
  expect(
    (await all())
      .filter((atom) => atom.kind === "agent.router.wait.requested")
      .map((atom) => atom.payload.attempt),
  ).toEqual([1, 2]);
  const latestTurn = (await all())
    .filter((atom) => atom.kind === "agent.router.turn.context.completed")
    .at(-1)!;
  expect(
    (latestTurn.payload.inputs as any[]).map((input) => input.text),
  ).toEqual(["FIRST_WAIT_INPUT", "MERGED_WAIT_INPUT"]);
  // 跨越持久化 dueAt 后重建 Runtime，验证恢复器推进而非测试手工发布 candidate。
  for (const timestamp of [
    "2026-09-04T00:00:08.000Z",
    "2026-09-04T00:00:14.000Z",
  ]) {
    await runtime.close();
    currentTime = new Date(timestamp);
    const previous = runtime;
    runtime = new KaguyaRuntime({
      ...createMessageComposition(resolver),
      database,
      now: () => currentTime,
      informationIdGenerator: () => `restarted-planner-${++sequence}`,
    });
    resources.find((resource) => resource.runtime === previous)!.runtime =
      runtime;
    await runtime.start();
    await settleDeliveries(database);
  }
  const graph = await all();
  expect(
    graph
      .filter((atom) => atom.kind === "agent.router.wait.requested")
      .map((atom) => atom.payload.attempt),
  ).toEqual([1, 2, 3]);
  expect(
    graph.find((atom) => atom.kind === "agent.router.turn.failed")?.payload
      .reason,
  ).toEqual("model-task-failed");
  expect(
    graph.some((atom) =>
      [
        "core.message.assistant.text",
        "core.delivery.requested",
        "agent.router.turn.silent",
      ].includes(atom.kind),
    ),
  ).toBe(false);
  expect(model.doGenerateCalls).toHaveLength(5);
  expect(
    graph.filter((atom) => atom.kind === "core.model.task.failed"),
  ).toHaveLength(1);
}, 30000);

it.each(["finish", "acknowledge", "live-lease"] as const)(
  "recovers the action ledger when delivery crashes before %s",
  async (crashPoint) => {
    let core!: RuntimeCapabilityContext["core"];
    const composition = createMessageComposition();
    const { runtime: first, database } = await createRuntime({
      capabilities: (context) => {
        core = context.core;
        return composition.capabilities(context);
      },
    });
    const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
      async (target) => ({
        ok: true,
        adapterId: "web.ui.main",
        platform: "web",
        target,
      }),
    );
    first.registerTransport({
      adapterId: "web.ui.main",
      platform: "web",
      transport: { sendMessage },
    });
    await first.start();
    const failure = vi
      .spyOn(
        database.actions,
        crashPoint === "live-lease" ? "finish" : crashPoint,
      )
      .mockRejectedValue(new Error("synthetic process loss"));
    const recoveryFailure = vi
      .spyOn(database.actions, "recoverExpired")
      .mockResolvedValue(undefined);
    const commit = core.commitTerminal.bind(core);
    const projectionFailure = vi
      .spyOn(core, "commitTerminal")
      .mockImplementation((...args) =>
        args[0] === "kaguya.delivery.result.v1"
          ? Promise.reject(new Error("synthetic projection loss"))
          : commit(...args),
      );
    await first.submit(webMessage());
    await vi.waitFor(async () => {
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(failure).toHaveBeenCalled();
      const rows = await database.sql.query<{ live: boolean }>(
        "SELECT lease_until>clock_timestamp() live FROM information_action_heads",
      );
      expect(rows.rows).toEqual([{ live: false }]);
    }, PERSISTENCE_WAIT);
    await first.close();
    const stopped = (
      await database.sql.query<{ state: string; receipt_id: string | null }>(
        "SELECT state,receipt_id FROM information_action_heads",
      )
    ).rows[0]!;
    expect(stopped.state).toBe(
      crashPoint === "acknowledge" ? "succeeded" : "started",
    );
    expect(Boolean(stopped.receipt_id)).toBe(crashPoint === "acknowledge");
    expect(
      await database.information.find({
        kinds: ["core.delivery.failed", "core.delivery.delivered"],
        limit: 10,
      }),
    ).toHaveLength(0);
    failure.mockRestore();
    recoveryFailure.mockRestore();
    projectionFailure.mockRestore();
    if (crashPoint === "live-lease")
      await database.sql.query(
        "UPDATE information_action_heads SET lease_until=clock_timestamp()+interval '10 seconds'",
      );
    const restored = new KaguyaRuntime({
      ...createMessageComposition(),
      database,
    });
    resources.find((r) => r.runtime === first)!.runtime = restored;
    restored.registerTransport({
      adapterId: "web.ui.main",
      platform: "web",
      transport: { sendMessage },
    });
    await restored.start();
    if (crashPoint === "live-lease") {
      expect(
        (
          await database.sql.query(
            "SELECT state,receipt_id FROM information_action_heads",
          )
        ).rows,
      ).toEqual([{ state: "started", receipt_id: null }]);
      await vi.waitFor(
        async () =>
          expect(
            (
              await database.sql.query(
                "SELECT state FROM information_action_heads",
              )
            ).rows,
          ).toEqual([{ state: "unknown" }]),
        { timeout: 15000, interval: 20 },
      );
    }
    await settleDeliveries(database);
    const head = (
      await database.sql.query<{
        intent_id: string;
        input: any;
        receipt_id: string;
      }>("SELECT intent_id,input,receipt_id FROM information_action_heads")
    ).rows[0]!;
    const view = await database.actions.read(head.intent_id, head.input.scope);
    expect(view.state).toBe(
      crashPoint !== "acknowledge" ? "unknown" : "succeeded",
    );
    const receipt = await database.actions.readReceipt(
      head.receipt_id,
      head.input.scope,
      head.input.authorizationId,
    );
    expect(receipt.outcome.status).toBe(view.state);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    if (crashPoint !== "acknowledge") {
      const executor = new ActionExecutor({
        store: database.actions,
        providers: [
          {
            id: "runtime.message",
            version: "1",
            capabilities: {
              cancellation: "none",
              idempotency: "none",
              reconciliation: true,
              successEvidence: "effect-verified",
              fencing: "none",
            },
            execute: async () => {
              throw new Error("must not replay");
            },
            reconcile: async () => ({
              status: "succeeded",
              evidence: "effect-verified",
              result: { journal: "synthetic-sent" },
              artifacts: [],
              truncated: false,
            }),
          },
        ],
      });
      const reconciled = await executor.reconcile(
        head.intent_id,
        head.input.scope,
        head.input.authorizationId,
      );
      expect(reconciled.state).toBe("succeeded");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(
        (
          await database.actions.readReceipt(
            head.receipt_id,
            head.input.scope,
            head.input.authorizationId,
          )
        ).outcome.status,
      ).toBe("unknown");
    }
  },
  45000, // 8s 首次效果 + 15s 无输入到期 + 8s 清空，另留两次启动和关闭余量。
);

it.each([true, false])(
  "does not resend a recovered delivery (started marker: %s)",
  async (hasMarker) => {
    const { runtime: first, database } = await createRuntime();
    const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
      async (target) => ({
        ok: true,
        adapterId: "web.ui.main",
        platform: "web",
        target,
      }),
    );
    first.registerTransport({
      adapterId: "web.ui.main",
      platform: "web",
      transport: { sendMessage },
    });
    await first.start();
    const submitted = await first.submit(webMessage());
    await settleDeliveries(database);
    const graph = await database.information.query({
      informationId: submitted.rootInformationId,
    });
    const original = graph.find((a) => a.kind === "core.delivery.requested")!;
    await first.close();
    const append = async (atom: typeof original) =>
      database.information.append(
        freezeInformationAtom(informationAtomSchema.parse(atom)),
        [...new Set(atom.references.map((r) => r.relation))].map(
          (relation) => ({ relation, required: false, multiple: true }),
        ),
      );
    const pending = { ...original, informationId: "recover:delivery" };
    await append(pending);
    if (hasMarker)
      await append({
        ...original,
        informationId: "recover:started",
        kind: "core.delivery.started",
        payload: { attemptId: "previous-process" },
        references: [
          { relation: "core:caused-by", informationId: pending.informationId },
          {
            relation: "core:context",
            informationId: submitted.rootInformationId,
          },
        ],
      });
    // Simulate an interrupted lease from either the current or legacy runtime.
    await database.sql.query(
      "UPDATE information_deliveries SET state = 'pending', attempts = $1 WHERE subscription_id = 'kaguya.runtime.delivery' AND information_id = $2",
      [hasMarker ? 0 : 1, pending.informationId],
    );
    let sequence = 0;
    const restored = new KaguyaRuntime({
      ...createMessageComposition(),
      database,
      informationIdGenerator: () => `recover:result:${++sequence}`,
    });
    resources.find((r) => r.runtime === first)!.runtime = restored;
    restored.registerTransport({
      adapterId: "web.ui.main",
      platform: "web",
      transport: { sendMessage },
    });
    await restored.start();
    await settleDeliveries(database);
    const terminal = (
      await database.information.query({
        informationId: submitted.rootInformationId,
      })
    ).find(
      (a) =>
        a.kind === "core.delivery.failed" &&
        a.references.some(
          (r) =>
            r.relation === "core:status-of" &&
            r.informationId === pending.informationId,
        ),
    );
    expect(terminal?.payload.outcome).toBe("unknown");
    expect(sendMessage).toHaveBeenCalledTimes(1);
  },
  TEST_TIMEOUT,
);

it(
  "starts against the existing attention and Router durable subscription identities",
  async () => {
    const { runtime, database } = await createRuntime();
    await runtime.start();
    await runtime.close();
    await database.information.reliable.configureSubscriptions([
      {
        subscriptionId: "attention-arousal.default:attention-arousal.observe",
        kind: "agent.heartbeat.candidate",
      },
      {
        subscriptionId:
          "router.default:agent.router.observe.agent.router.turn.context.completed",
        kind: "agent.router.turn.context.completed",
      },
    ]);
    const restored = new KaguyaRuntime({
      ...createMessageComposition(),
      database,
    });
    resources.find((r) => r.runtime === runtime)!.runtime = restored;
    await restored.start();
    await restored.submit(webMessage());
    await settleDeliveries(database);
    expect(
      (
        await database.information.find({
          kinds: ["agent.situation.frozen"],
          limit: 10,
        })
      ).length,
    ).toBe(1);
  },
  TEST_TIMEOUT,
);

it("reuses the permanent v1 Memory formation subscription on startup", async () => {
  const { runtime, database } = await createRuntime({
    memory: { enabled: true },
  });
  await database.prepareSchema();
  await database.information.synchronizeKinds([
    "memory.native.formation.requested.v1",
  ]);
  await database.information.reliable.setSubscription(
    {
      subscriptionId: "memory.native.default:memory.native.form",
      kind: "memory.native.formation.requested.v1",
    },
    false,
  );
  await expect(runtime.start()).resolves.toBeUndefined();
  const subscriptions = await database.sql.query<{
    subscription_id: string;
    kind: string;
    enabled: boolean;
  }>(
    "SELECT subscription_id,kind,enabled FROM information_subscriptions WHERE kind LIKE 'memory.native.formation.requested.%'",
  );
  expect(subscriptions.rows).toEqual([
    {
      subscription_id: "memory.native.default:memory.native.form",
      kind: "memory.native.formation.requested.v1",
      enabled: true,
    },
  ]);
});

it(
  "remounts native Memory repeatedly while retaining the observation provider",
  async () => {
    const { runtime, database } = await createRuntime({
      memory: { enabled: true },
    });
    const catalog = createMessageComposition().catalog;
    const memoryActivations = createFirstPartyModuleActivations(
      catalog,
      createFirstPartyModuleConfigDefaults("test").map((config) =>
        config.definitionId === "memory.native"
          ? { ...config, enabled: true }
          : config,
      ),
    ).filter((a) => a.definitionId === "memory.native");
    expect(memoryActivations).toHaveLength(1);
    await runtime.start();
    await settleDeliveries(database);
    for (let i = 0; i < 2; i++) {
      await runtime.replaceMemoryFeatures({
        memory: { enabled: true },
        activations: [],
      });
      await runtime.replaceMemoryFeatures({
        memory: { enabled: true },
        activations: memoryActivations,
      });
      expect(
        runtime
          .inspectModules()
          .some(
            (m) => m.definitionId === "memory.native" && m.bindings.length > 0,
          ),
      ).toBe(true);
    }
    await runtime.submit(webMessage("after Memory remount"));
    await settleDeliveries(database);
    const inbound = (
      await database.information.find({
        kinds: ["core.message.inbound.text"],
        registrationOrder: true,
        order: "desc",
        limit: 1,
      })
    )[0]!;
    expect(
      (
        await database.observations.progress({
          consumerId: "agent.situation",
          policyVersion: "observation.v1",
          address: {
            platform: "web",
            adapterId: "web.ui.main",
            destination: { kind: "web" },
          },
          kinds: ["core.message.inbound.text"],
          resultKind: "agent.observation.completed.v1",
        })
      )?.throughInformationId,
    ).toBe(inbound.informationId);
  },
  TEST_TIMEOUT,
);

/** 合成存储只替换资源读取；投递、W3准入、终态与恢复使用真实Runtime和隔离PGlite。 */
async function audioDeliveryFixture() {
  const bytes = Buffer.from("synthetic audio bytes");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const resource = {
    resourceId: `sha256:${sha256}`,
    bytes,
    mimeType: "audio/wav",
    sha256,
  };
  const get = vi.fn<MediaResourceStore["get"]>(async () => resource);
  const mediaResources: MediaResourceStore = {
    get,
    put: async () => {},
    delete: async () => {},
    cleanupExpired: async () => 0,
  };
  let core!: RuntimeCapabilityContext["core"];
  const capabilities = (context: RuntimeCapabilityContext) => {
    core = context.core;
    return [];
  };
  const initial = await createRuntime({
    activations: [],
    capabilities,
    mediaResources,
  });
  let runtime = initial.runtime;
  const database = initial.database;
  const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
    async (target) => ({
      ok: true,
      adapterId: "web.ui.main",
      platform: "web",
      target,
    }),
  );
  const connectTransport = () =>
    runtime.registerTransport({
      adapterId: "web.ui.main",
      platform: "web",
      transport: { sendMessage },
    });
  connectTransport();
  await runtime.start();
  const context = await core.register(runtimeContextInformationKind, {
    source: "test:audio",
    occurredAt: new Date().toISOString(),
    payload: {},
    references: [],
  });
  // 只准备已存在的旧assistant输入；所有请求和执行结果均由正式writer产生，不预填成功结果。
  const assistantId = "test:audio-assistant";
  await database.information.append(
    freezeInformationAtom(
      informationAtomSchema.parse({
        informationId: assistantId,
        kind: "core.message.assistant.text",
        source: "test:audio",
        occurredAt: new Date().toISOString(),
        payload: {
          text: "授权的语音正文",
          source: {
            adapterId: "web.ui.main",
            platform: "web",
            destination: { kind: "web" },
          },
          originatingModuleInstanceId: "heavy.default",
          turn: null,
        },
        references: [
          { relation: "core:context", informationId: context.informationId },
        ],
      }),
    ),
    [{ relation: "core:context", required: true, multiple: false }],
  );
  const terminal = async (requestId: string) =>
    (
      await database.information.find({
        kinds: ["core.delivery.delivered", "core.delivery.failed"],
        limit: 10,
      })
    ).filter((atom) =>
      atom.references.some(
        (ref) =>
          ref.relation === "core:status-of" && ref.informationId === requestId,
      ),
    );
  return {
    database,
    get,
    sendMessage,
    contextId: context.informationId,
    get runtime() {
      return runtime;
    },
    get core() {
      return core;
    },
    submit: () =>
      core.register(deliveryRequestedInformationKind, {
        source: "test:audio",
        occurredAt: new Date().toISOString(),
        payload: {
          adapterId: "web.ui.main",
          platform: "web",
          destination: { kind: "web" },
          turn: null,
          message: {
            kind: "audio",
            resourceId: resource.resourceId,
            sha256,
            mimeType: "audio/wav",
            byteLength: bytes.length,
            text: "授权的语音正文",
          },
        },
        references: [
          { relation: "core:caused-by", informationId: assistantId },
          { relation: "core:context", informationId: context.informationId },
        ],
      }),
    terminal,
    async settle(requestId: string) {
      await vi.waitFor(
        async () => expect(await terminal(requestId)).toHaveLength(1),
        PERSISTENCE_WAIT,
      );
      await settleDeliveries(database);
    },
    async restart() {
      await runtime.close();
      runtime = new KaguyaRuntime({
        ...createMessageComposition(undefined, []),
        database,
        capabilities,
        mediaResources,
      });
      resources.find((entry) => entry.database === database)!.runtime = runtime;
      connectTransport();
      await runtime.start();
    },
  };
}

it.each(["missing", "integrity-error", "metadata-mismatch"] as const)(
  "rejects %s audio before transport and keeps that result after restart",
  async (failure) => {
    const f = await audioDeliveryFixture();
    if (failure === "missing") f.get.mockResolvedValue(undefined);
    else if (failure === "integrity-error")
      f.get.mockRejectedValue(
        new Error("Stored media resource failed integrity validation"),
      );
    else {
      const original = await f.get("unused");
      f.get.mockClear();
      f.get.mockResolvedValue({ ...original!, mimeType: "audio/ogg" });
    }
    const request = await f.submit();
    await f.settle(request.informationId);
    expect(f.sendMessage).not.toHaveBeenCalled();
    expect(
      await f.database.actions.deliveryResult(request.informationId),
    ).toMatchObject({ status: "rejected", evidence: "not-executed" });
    expect(
      (await f.terminal(request.informationId))[0]!.payload,
    ).not.toHaveProperty("outcome", "unknown");
    await f.restart();
    await f.settle(request.informationId);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.sendMessage).not.toHaveBeenCalled();
    expect(
      await f.database.information.find({
        kinds: ["core.delivery.requested"],
        limit: 10,
      }),
    ).toHaveLength(1);
  },
  30000,
);

it("cancels during audio resource reading before any transport invocation", async () => {
  const f = await audioDeliveryFixture();
  const original = await f.get("unused");
  f.get.mockClear();
  const gate = Promise.withResolvers<void>();
  f.get.mockImplementation(async () => {
    await gate.promise;
    return original;
  });
  try {
    const request = await f.submit();
    await vi.waitFor(
      () => expect(f.get).toHaveBeenCalledTimes(1),
      PERSISTENCE_WAIT,
    );
    const head = (
      await f.database.sql.query<{
        intent_id: string;
        input: any;
        state: string;
      }>(
        "SELECT intent_id,input,state FROM information_action_heads WHERE operation_id=$1",
        [`delivery:${request.informationId}`],
      )
    ).rows[0]!;
    expect(head.state).toBe("started");
    await f.runtime.actions.cancel({
      intentId: head.intent_id,
      scope: head.input.scope,
      causeInformationId: f.contextId,
      controlAuthorizationId: head.input.authorizationId,
    });
    gate.resolve();
    await f.settle(request.informationId);
    expect(f.sendMessage).not.toHaveBeenCalled();
    expect(
      await f.database.actions.deliveryResult(request.informationId),
    ).toMatchObject({ status: "cancelled", evidence: "not-executed" });
    await f.restart();
    await f.settle(request.informationId);
    expect(f.sendMessage).not.toHaveBeenCalled();
    expect(f.get).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
  }
}, 40000); // 资源入口、终态及队列均显式等待，另覆盖一次Runtime重连。

it("recovers an audio unknown receipt after projection loss without resending or falling back to text", async () => {
  const f = await audioDeliveryFixture();
  f.sendMessage.mockImplementation(async (target) => ({
    ok: false,
    outcome: "unknown",
    adapterId: "web.ui.main",
    platform: "web",
    target,
    error: "synthetic receipt lost after effect",
  }));
  const commit = f.core.commitTerminal.bind(f.core);
  const projection = vi
    .spyOn(f.core, "commitTerminal")
    .mockImplementation((...args) =>
      args[0] === "kaguya.delivery.result.v1"
        ? Promise.reject(new Error("synthetic projection crash"))
        : commit(...args),
    );
  try {
    const request = await f.submit();
    await vi.waitFor(async () => {
      expect(
        await f.database.actions.deliveryResult(request.informationId),
      ).toMatchObject({ status: "unknown", evidence: "unconfirmed" });
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
      expect(projection).toHaveBeenCalled();
    }, PERSISTENCE_WAIT);
    expect(await f.terminal(request.informationId)).toHaveLength(0);
    await f.runtime.close();
    projection.mockRestore();
    // 模拟进程恢复时领取原pending投递；只调整测试队列的重试时间，不写任何业务结果。
    await f.database.sql.query(
      "UPDATE information_deliveries SET available_at=clock_timestamp() WHERE subscription_id='kaguya.runtime.delivery' AND information_id=$1",
      [request.informationId],
    );
    await f.restart();
    await f.settle(request.informationId);
    expect((await f.terminal(request.informationId))[0]!.payload).toMatchObject(
      { ok: false, outcome: "unknown" },
    );
    expect(
      await f.database.actions.deliveryResult(request.informationId),
    ).toMatchObject({ status: "unknown", evidence: "unconfirmed" });
    expect(f.sendMessage).toHaveBeenCalledTimes(1);
    expect(f.sendMessage.mock.calls[0]![1].kind).toBe("audio");
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(
      await f.database.information.find({
        kinds: ["core.delivery.requested"],
        limit: 10,
      }),
    ).toHaveLength(1);
  } finally {
    projection.mockRestore();
  }
}, 40000); // 持久unknown、两次关闭/启动及恢复投影各有界，不用固定sleep。
