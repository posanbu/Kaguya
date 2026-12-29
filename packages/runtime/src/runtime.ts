/**
 * Kaguya 通用运行时（`KaguyaRuntime`），将数据库账本、InformationCore、ModuleHost、出站白名单、
 * 模型任务、原生工具/媒体与平台适配器组装为完整运行实例。
 * `start()` 先校验 Kind 契约并启动模块再开放入站；`submit()` 持久化入站事实后由可靠订阅异步推进；
 * `close({ drain })` 用于停机与热切换时的有界排空和逆序释放，不关闭外部注入的数据库连接。
 */
import {
  nativeToolInformationKinds,
  actionDecisionInformationKind,
  continuityCapability,
} from "@kaguya/sdk";
import { z } from "@kaguya/schema";
import { createContinuityTools } from "./continuity-tools.js";
import {
  MessageTargetService,
  type AuthorizedMessagePromptRenderer,
} from "./message-targets.js";
import type { TargetDirectory } from "@kaguya/platform-adapters";
import { GatewayAllowlist } from "./gateway-allowlist.js";
import { mediaResourceRetentionGuard } from "./media-resource-retention.js";
import { resolveOutboundImages } from "./media-output.js";
import { randomUUID } from "node:crypto";

import {
  InformationLogProjectionRunner,
  KaguyaDatabase,
  PostgresNativeVectorRetriever,
  PostgresContinuityStore,
  actionDigest,
  UnsupportedDatabaseSchemaError,
} from "@kaguya/database";
import {
  InformationCore,
  InformationKindRegistry,
  ModuleHost,
  consumerFailedInformationKind,
  executionExhaustedInformationKind,
  type InformationRetrievalStrategy,
  type ModuleHostObservation,
} from "@kaguya/engine";
import {
  createInformationAtomLogSink,
  createModuleLogger,
  type KaguyaLogger,
} from "@kaguya/logger";
import {
  rawContextCapability,
  nativeMemoryCapability,
  memoryFormationCapability,
  createNativeMemoryAccess,
  type NativeEmbeddingSource,
  type NativeMemoryAccess,
} from "@kaguya/memory";
import {
  deliveryRequestedInformationKind,
  conversationContextCapability,
  messageAuthorizationCapability,
  inboundTextInformationKind,
} from "@kaguya/modules";
import {
  CadenceCoordinator,
  cadenceInformationKinds,
  installProjectionReconciliationConsumers,
  type CadenceDefinitionInput,
  DurableOneShotScheduler,
  OneShotScheduleClient,
  oneShotInformationKinds,
  type OneShotScheduleCapability,
} from "@kaguya/scheduler";
import type {
  InboundReceipt,
  InformationIngress,
  PlatformDeliveryReceipt,
  PlatformInboundMessage,
  PlatformOutboundTransport,
} from "@kaguya/platform-adapters";
import type {
  DeepReadonly,
  InformationAtom,
  InformationId,
  JsonObject,
  JsonValue,
  OutboundMessageContent,
  PlatformDestination,
} from "@kaguya/schema";
import { outboundMessageContentSchema } from "@kaguya/schema";
import { createNativeMemoryTools } from "./native-memory-tools.js";
import {
  NativeToolLoop,
  type NativeToolLoopOptions,
} from "./native-tool-loop.js";
import { ActionExecutor, type ActionExecutorOptions } from "./action.js";
import {
  actionCapability,
  actionRunValidityCapability,
  type ActionProvider,
  type ActionOutcome,
} from "@kaguya/sdk";
import { defineInformationSelector, observationCapability } from "@kaguya/sdk";
import type {
  InformationKindDefinition,
  InformationModuleActivation,
  InformationModuleDefinition,
  InformationModuleCatalog,
  ModuleCapabilityImplementation,
  ModuleActivationProvenance,
  MediaResourceStore,
} from "@kaguya/sdk";
import { mediaResourceStoreCapability } from "@kaguya/sdk";
import {
  ModelTaskClient,
  modelTaskCapability,
  type ModelTaskClientOptions,
  type ModelTaskRequest,
} from "./model-task.js";

import {
  builtInInformationKinds,
  deliveryDeliveredInformationKind,
  deliveryFailedInformationKind,
  deliveryStartedInformationKind,
  runtimeContextInformationKind,
  modelTaskSelectionPolicySchema,
  modelTaskInformationKinds,
} from "./information-kinds.js";

import {
  createMediaVisionObserver,
  type MediaVisionTaskOptions,
} from "./media-vision.js";
import {
  ingestMediaContent,
  prepareHeavyMedia,
  selectedMedia,
  type MediaInputOptions,
} from "./media-input.js";
import { sceneIdentity, platformDestinationSchema } from "@kaguya/schema";
import { GuiTaskService } from "./gui-tasks.js";
import { ObservedMessages, type MessageAuthority } from "./observed-message.js";
import { nativeMessageTool } from "./native-message-tool.js";
import { observedMessageSource } from "@kaguya/database";
const hostNativeLoops = new WeakMap<ModelTaskClient, NativeToolLoop>();

export interface RuntimeModelTaskApproval {
  readonly activation: ModuleActivationProvenance;
  readonly selectionPolicy: ModelTaskRequest<unknown>["selectionPolicy"];
  readonly taskId?: string;
}
export type RuntimeModelTaskOptions = Pick<
  ModelTaskClientOptions,
  "client" | "resolveModel" | "renderStructuredOutputPrompt"
> & {
  readonly approvals: readonly RuntimeModelTaskApproval[];
};

export interface RuntimeCapabilityContext {
  readonly core: InformationCore;
  readonly now: () => Date;
  readonly oneShotSchedule: OneShotScheduleCapability;
}
export type RuntimeCapabilities =
  | readonly ModuleCapabilityImplementation[]
  | ((
      context: RuntimeCapabilityContext,
    ) => readonly ModuleCapabilityImplementation[]);

export interface RuntimeTransportRegistration {
  readonly adapterId: string;
  readonly platform: string;
  readonly transport: PlatformOutboundTransport;
}

export type InformationIdGenerator = () => string;

export interface RuntimeMemoryOptions {
  readonly embeddings?: readonly NativeEmbeddingSource[];
  readonly enabled: boolean;
}

const MEMORY_FEATURE_IDS = new Set(["memory.native"]);
function isMemoryFeature(definitionId: string): boolean {
  return MEMORY_FEATURE_IDS.has(definitionId);
}
function isMemoryCapability(id: string): boolean {
  return id.startsWith("memory:");
}

type KaguyaRuntimeBaseOptions = {
  /** 媒体接入与识图由宿主配置；Light 只读元信息。 */
  readonly mediaInput?: MediaInputOptions;
  /** external 仅使用已批准的模型端口，复用持久 ModelTask。 */
  readonly mediaVisionTask?: MediaVisionTaskOptions;
  readonly nativeTools?: NativeToolLoopOptions;
  readonly actionProviders?: readonly ActionProvider[];
  readonly actionEnvironment?: Pick<
    ActionExecutorOptions,
    "resolveLeaseCredential" | "validateEnvironment"
  >;
  /** 由 composition 注入已选择 default/local 的授权消息渲染器。 */
  readonly authorizedMessagePromptRenderer?: AuthorizedMessagePromptRenderer;
  /** 宿主脚本的精确消息授权。未注入时不开放发言入口。 */
  readonly messageAuthority?: MessageAuthority;
  /** 当前生效的出站策略；未注入时非 Web 默认拒绝。 */
  readonly outboundAllowlist?: GatewayAllowlist;
  readonly targetDirectory?: TargetDirectory;
  /** 每个关闭阶段等待未完成工作的上限，默认 5000 毫秒。 */
  readonly drainTimeoutMs?: number;
  readonly logger?: KaguyaLogger;
  /** 只读宿主已生效的 64 位十六进制版本标识。切换期间无法确认时返回 null。 */
  readonly readAppliedRevision?: () => string | null;
  readonly now?: () => Date;
  readonly informationIdGenerator?: InformationIdGenerator;
  readonly kindRegistry?: InformationKindRegistry;
  readonly moduleLifecycle?: import("@kaguya/engine").ModuleHostLifecycle;
  readonly catalog: InformationModuleCatalog;
  readonly activations: readonly InformationModuleActivation[];
  readonly capabilities?: RuntimeCapabilities;
  /** 宿主控制的持久媒体存储；模块和最终投递共享同一个实例。 */
  readonly mediaResources?: MediaResourceStore;
  /** 媒体在最后写入七天后可清理；历史 Atom 仍保留元数据并明确投递失败。 */
  readonly mediaRetentionMs?: number;
  readonly retrievalStrategies?: readonly InformationRetrievalStrategy[];
  /** 可选长期原文索引默认关闭；原始事件投影始终运行。 */
  readonly memory?: RuntimeMemoryOptions;
  readonly memoryFeatureState?: {
    enabled: boolean;
  };
  readonly modelTask?: RuntimeModelTaskOptions;
  readonly cadence?: {
    readonly definitions: readonly CadenceDefinitionInput[];
    readonly pollIntervalMs?: number;
    readonly reconciliationBatchSize?: number;
  };
};

export type KaguyaRuntimeOptions = KaguyaRuntimeBaseOptions &
  (
    | {
        readonly databaseUrl: string;
        readonly database?: never;
      }
    | {
        readonly database: KaguyaDatabase;
        readonly databaseUrl?: never;
      }
  );

/**
 * Returns the complete kind set a Runtime using this catalog will install.
 * Development readiness checks use the same pure composition path as the
 * Runtime so schema validation cannot drift from actual startup.
 */
export function runtimeInformationKindNames(
  catalog: InformationModuleCatalog,
): readonly string[] {
  return Object.freeze(
    createRuntimeKindRegistry(catalog)
      .definitions()
      .map(({ kind }) => kind)
      .sort(),
  );
}

/** 预检与 Runtime 共用同一个完整、冻结的 Registry；包括未激活处理器的已安装声明。 */
export function createRuntimeKindRegistry(
  catalog: InformationModuleCatalog,
  additional: readonly InformationKindDefinition<string, any>[] = [],
): InformationKindRegistry {
  const registry = createRegistry(catalog.definitions);
  for (const definition of [
    consumerFailedInformationKind,
    executionExhaustedInformationKind,
    ...oneShotInformationKinds,
  ]) {
    if (registry.has(definition.kind)) registry.assertRegistered(definition);
    else registry.registerBuiltin(definition);
  }
  for (const definition of additional) {
    if (registry.has(definition.kind)) registry.assertRegistered(definition);
    else registry.register(definition);
  }
  registry.seal();
  return registry;
}

export class RuntimeUnavailableError extends Error {
  constructor(message = "Kaguya runtime is not accepting information") {
    super(message);
    this.name = "RuntimeUnavailableError";
  }
}

export class RuntimeDatabaseInitializationError extends Error {
  readonly failureType: string;

  constructor(error: unknown) {
    super("Runtime database initialization failed");
    this.name = "RuntimeDatabaseInitializationError";
    this.failureType = safeErrorType(error);
  }
}

export class OutboundTransportNotFoundError extends Error {
  constructor(
    readonly adapterId: string,
    readonly platform: string,
  ) {
    super(`Outbound transport is not registered: ${adapterId} (${platform})`);
    this.name = "OutboundTransportNotFoundError";
  }
}

export class OutboundTransportError extends Error {
  override readonly cause: unknown;

  constructor(
    readonly adapterId: string,
    readonly platform: string,
    cause: unknown,
  ) {
    super(`Outbound transport failed: ${adapterId} (${platform})`, { cause });
    this.name = "OutboundTransportError";
    this.cause = cause;
  }
}

type RuntimeState = "new" | "starting" | "started" | "closing" | "closed";

type DeliveryRequestedAtom = DeepReadonly<
  InformationAtom<
    "core.delivery.requested",
    {
      adapterId: string;
      platform: string;
      destination: PlatformDestination;
      message: OutboundMessageContent;
      turn?: {
        claimInformationId: string;
        candidateInformationId: string;
        contextInformationId: string;
      } | null;
    }
  >
>;

export class KaguyaRuntime implements InformationIngress {
  readonly #now: () => Date;
  readonly #nextInformationId: InformationIdGenerator;
  readonly #transports = new Map<string, RuntimeTransportRegistration>();
  readonly #inFlight = new Set<Promise<InboundReceipt>>();
  readonly #deliveriesByContext = new Map<
    InformationId,
    PlatformDeliveryReceipt[]
  >();
  readonly #runtimeLogger: KaguyaLogger | undefined;
  readonly #modulesLogger: KaguyaLogger | undefined;
  readonly #informationLogger: KaguyaLogger | undefined;
  readonly #moduleLoggers = new Map<string, KaguyaLogger>();
  readonly #oneShotRecoveryGate: Promise<void> | undefined;

  #messageTargets: MessageTargetService | undefined;
  get messageTargets(): MessageTargetService | undefined {
    return this.#state === "started" ? this.#messageTargets : undefined;
  }

  #state: RuntimeState = "new";
  #startPromise: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;
  #cleanupPromise: Promise<unknown[]> | undefined;
  #database: KaguyaDatabase | undefined;
  #ownsDatabase = false;
  #core: InformationCore | undefined;
  #moduleHost: ModuleHost | undefined;
  readonly #memoryHosts = new Map<
    string,
    { host: ModuleHost; activation: InformationModuleActivation }
  >();
  #hostCapabilities: readonly ModuleCapabilityImplementation[] = [];
  #memoryOptions: RuntimeMemoryOptions = { enabled: false };
  #nativeAccess: NativeMemoryAccess | undefined;
  #messageActions: ObservedMessages | undefined;
  get messageActions() {
    return this.#state === "started" ? this.#messageActions?.api : undefined;
  }
  #guiTasks: GuiTaskService | undefined;
  get guiTasks(): GuiTaskService | undefined {
    return this.#state === "started" ? this.#guiTasks : undefined;
  }
  #actionExecutor: ActionExecutor | undefined;
  get actions(): ActionExecutor {
    return required(this.#actionExecutor, "action executor");
  }
  #nativeFacade(access: NativeMemoryAccess): NativeMemoryAccess {
    this.#nativeAccess = access;
    return new Proxy(access, {
      get: (_target, key) => Reflect.get(this.#nativeAccess!, key),
    });
  }
  #cadence: CadenceCoordinator | undefined;
  #cadenceUnsubscribe: readonly (() => void)[] = [];
  #oneShotSchedule: OneShotScheduleCapability | undefined;
  #oneShotScheduler: DurableOneShotScheduler | undefined;
  #oneShotRecoveryPromise: Promise<void> | undefined;
  #oneShotSchedulerReady = false;
  #rawProjectionTimer: ReturnType<typeof setInterval> | undefined;
  #rawProjectionInFlight = false;
  #rawProjectionPromise: Promise<void> | undefined;
  readonly #oneShotPendingRefresh = new Set<InformationId>();

  constructor(private readonly options: KaguyaRuntimeOptions) {
    if (
      !Number.isFinite(options.drainTimeoutMs ?? 5000) ||
      (options.drainTimeoutMs ?? 5000) < 0
    ) {
      throw new Error("Runtime drain timeout must be finite and non-negative");
    }
    this.#now = options.now ?? (() => new Date());
    this.#nextInformationId = options.informationIdGenerator ?? randomUUID;
    this.#oneShotRecoveryGate = (
      options as { oneShotRecoveryGate?: Promise<void> }
    ).oneShotRecoveryGate;
    this.#runtimeLogger =
      options.logger === undefined
        ? undefined
        : createModuleLogger(options.logger, "runtime");
    this.#modulesLogger =
      options.logger === undefined
        ? undefined
        : createModuleLogger(options.logger, "runtime:modules");
    this.#informationLogger =
      options.logger === undefined
        ? undefined
        : createModuleLogger(options.logger, "runtime:information");
  }

  /** 返回 ModuleHost 的安全 Manifest/activation 投影，不开放模块实例和 settings。 */
  inspectModules() {
    if (this.#state !== "started" || this.#moduleHost === undefined)
      throw new RuntimeUnavailableError("Runtime inspection is unavailable");
    const main = this.#moduleHost.inspect();
    const auxiliary = [...this.#memoryHosts.values()].flatMap(({ host }) =>
      host.inspect(),
    );
    return main.map((definition) => {
      const active = auxiliary.find(
        (item) =>
          item.definitionId === definition.definitionId &&
          item.bindings.length > 0,
      );
      return active ? { ...definition, bindings: active.bindings } : definition;
    });
  }

  registerTransport(registration: RuntimeTransportRegistration): void {
    if (this.#state !== "new") {
      throw new RuntimeUnavailableError(
        "Outbound transports can only be registered before runtime start",
      );
    }
    const key = transportKey(registration.adapterId, registration.platform);
    if (this.#transports.has(key)) {
      throw new Error(`Duplicate outbound transport: ${key}`);
    }
    this.#transports.set(key, registration);
  }

  /** Replace only Memory workers and retrieval; the online host and Web ingress stay live. */
  async replaceMemoryFeatures(input: {
    memory: RuntimeMemoryOptions;
    activations: readonly InformationModuleActivation[];
    capabilities?: RuntimeCapabilities;
  }): Promise<void> {
    if (
      this.#state !== "started" ||
      !this.#core ||
      !this.#database ||
      !this.#oneShotSchedule
    )
      throw new RuntimeUnavailableError(
        "Memory switching requires a running Runtime",
      );
    const core = this.#core;
    const database = this.#database;
    const desired = input.activations.filter((item) =>
      isMemoryFeature(item.definitionId),
    );
    if (!input.memory.enabled && desired.length)
      throw new Error("Memory dependents require native Memory");
    const supplied =
      typeof input.capabilities === "function"
        ? input.capabilities({
            core,
            now: this.#now,
            oneShotSchedule: this.#oneShotSchedule,
          })
        : (input.capabilities ?? []);
    const capabilities: ModuleCapabilityImplementation[] = [
      ...this.#hostCapabilities.filter(
        ({ capability }) => !isMemoryCapability(capability.id),
      ),
      { capability: rawContextCapability, value: database.rawEvents },
      {
        capability: nativeMemoryCapability,
        value: createNativeMemoryAccess({
          enabled: input.memory.enabled,
          store: database.memoryGraph.native,
          retrievers: (input.memory.embeddings ?? []).map(
            (s) => new PostgresNativeVectorRetriever(database.sql, s),
          ),
        }),
      },
      {
        capability: memoryFormationCapability,
        value: database.memoryGraph.native,
      },
      ...supplied.filter(({ capability }) => isMemoryCapability(capability.id)),
    ];
    const previous = new Map(this.#memoryHosts);
    const oldCapabilities = this.#hostCapabilities;
    const state = this.options.memoryFeatureState;
    if (!input.memory.enabled && state) state.enabled = false;
    try {
      for (const [id, active] of [...this.#memoryHosts].reverse()) {
        const next = desired.find((item) => item.definitionId === id);
        if (next && JSON.stringify(next) === JSON.stringify(active.activation))
          continue;
        await active.host.stop();
        this.#memoryHosts.delete(id);
      }
      for (const activation of desired) {
        if (this.#memoryHosts.has(activation.definitionId)) continue;
        const host = this.#createMemoryHost(capabilities);
        await host.start([activation]);
        this.#memoryHosts.set(activation.definitionId, { host, activation });
      }
      core.replaceRetrievalStrategies(this.options.retrievalStrategies ?? []);
      this.#hostCapabilities = capabilities;
      this.#nativeAccess = capabilities.find(
        (c) => c.capability.id === nativeMemoryCapability.id,
      )!.value as NativeMemoryAccess;
      this.#memoryOptions = input.memory;
      if (state) state.enabled = input.memory.enabled;
    } catch (error) {
      const recoveryFailures: unknown[] = [];
      for (const [id, active] of [...this.#memoryHosts].reverse()) {
        if (previous.get(id)?.host === active.host) continue;
        try {
          await active.host.stop();
        } catch (failure) {
          recoveryFailures.push(failure);
        }
        this.#memoryHosts.delete(id);
      }
      for (const [id, old] of previous) {
        if (this.#memoryHosts.has(id)) continue;
        try {
          const host = this.#createMemoryHost(oldCapabilities);
          await host.start([old.activation]);
          this.#memoryHosts.set(id, { host, activation: old.activation });
        } catch (failure) {
          recoveryFailures.push(failure);
        }
      }
      if (state) state.enabled = this.#memoryOptions.enabled;
      if (recoveryFailures.length)
        throw new AggregateError(
          [error, ...recoveryFailures],
          "Memory switch and recovery failed",
        );
      throw error;
    }
  }

  #createMemoryHost(
    capabilities: readonly ModuleCapabilityImplementation[],
  ): ModuleHost {
    return new ModuleHost({
      core: this.#core!,
      catalog: this.options.catalog,
      ...(this.options.moduleLifecycle
        ? { lifecycle: this.options.moduleLifecycle }
        : {}),
      capabilities,
      now: this.#now,
      drainTimeoutMs: this.options.drainTimeoutMs ?? 5000,
      manageReliableDelivery: false,
      observer: (observation) => this.#observeModule(observation),
    });
  }

  start(): Promise<void> {
    if (this.#state === "starting") {
      return required(this.#startPromise, "runtime start");
    }
    if (this.#state === "started") return Promise.resolve();
    if (this.#state !== "new") {
      return Promise.reject(
        new RuntimeUnavailableError("Kaguya runtime cannot be restarted"),
      );
    }

    this.#state = "starting";
    this.#startPromise = this.#startRuntime();
    return this.#startPromise;
  }

  async #startRuntime(): Promise<void> {
    try {
      const database =
        this.options.database ??
        (await KaguyaDatabase.connect({
          connectionString: this.options.databaseUrl,
        }));
      this.#database = database;
      this.#ownsDatabase = this.options.database === undefined;
      this.#assertStarting();
      try {
        await database.prepareSchema();
      } catch (error) {
        if (error instanceof UnsupportedDatabaseSchemaError) throw error;
        throw new RuntimeDatabaseInitializationError(error);
      }
      this.#assertStarting();
      const definitions = this.options.catalog.definitions;
      const registry =
        this.options.kindRegistry ??
        createRuntimeKindRegistry(this.options.catalog);
      for (const definition of collectDefinitions(definitions))
        registry.assertRegistered(definition);
      const allDefinitions = registry.definitions();
      const logProjectionRunner = new InformationLogProjectionRunner({
        repository: database.information,
        sink:
          this.options.logger === undefined
            ? async () => undefined
            : createInformationAtomLogSink({
                logger: required(this.#informationLogger, "information logger"),
                definitions: allDefinitions,
                emergencyReporter: (failure) => {
                  this.#runtimeLogger?.error(
                    {
                      event: "information.log.failed",
                      errorType: failure.errorType,
                      kind: failure.kind,
                    },
                    "Information log projection failed",
                  );
                },
              }),
        reportFailure: (failure) => {
          this.#runtimeLogger?.error(
            {
              event: "information.log.outbox.failed",
              errorType: failure.errorType,
            },
            "Information log outbox failed",
          );
        },
      });
      const memoryEnabled = this.options.memory?.enabled ?? false;
      const baseRetrievalStrategies = this.options.retrievalStrategies ?? [];
      const core = new InformationCore({
        drainTimeoutMs: this.options.drainTimeoutMs ?? 5000,
        registry,
        store: database.information,
        nextInformationId: this.#nextInformationId,
        now: this.#now,
        retrievalStrategies: baseRetrievalStrategies,
        bootstrapReporter: (error) => {
          this.#runtimeLogger?.error(
            {
              event: "information.bootstrap.failed",
              errorType: safeErrorType(error),
            },
            "Information bootstrap operation failed",
          );
        },
        logProjectionRunner,
      });
      this.#core = core;
      this.#messageTargets = new MessageTargetService(
        core,
        this.options.targetDirectory,
        this.options.outboundAllowlist ?? new GatewayAllowlist(),
        this.#now,
        (event) =>
          this.#runtimeLogger?.info(
            { event: "message.target.resolved", ...event },
            "Target resolution completed",
          ),
        this.options.authorizedMessagePromptRenderer,
        (metrics) =>
          this.#runtimeLogger?.info(
            { event: "runtime.conversation.prepared", ...metrics },
            "Conversation background prepared",
          ),
        this.options.messageAuthority
          ? (claim, anchor, target, decision) =>
              this.#messageActions!.automatic(claim, anchor, target, decision)
          : undefined,
      );
      if (this.options.messageAuthority)
        this.#messageActions = new ObservedMessages(
          core,
          database,
          this.options.messageAuthority,
          this.options.outboundAllowlist ?? new GatewayAllowlist(),
          this.options.targetDirectory,
          this.#now,
        );
      await core.start();
      this.#assertStarting();
      if (this.options.cadence !== undefined) {
        this.#cadenceUnsubscribe = installProjectionReconciliationConsumers(
          core,
          logProjectionRunner,
          this.options.cadence.reconciliationBatchSize,
        );
      }
      const scheduler = new DurableOneShotScheduler({
        store: database.information.oneShotSchedules,
        clock: {
          now: this.#now,
          setTimeout: globalThis.setTimeout.bind(globalThis),
          clearTimeout: globalThis.clearTimeout.bind(globalThis),
        },
        nextInformationId: this.#nextInformationId,
        drainTimeoutMs: this.options.drainTimeoutMs ?? 5000,
      });
      this.#oneShotScheduler = scheduler;
      const client = new OneShotScheduleClient(core);
      const oneShotSchedule: OneShotScheduleCapability = {
        schedule: async (input) => {
          const receipt = await client.schedule(input);
          if (this.#oneShotSchedulerReady) {
            await scheduler.refresh(receipt.scheduleInformationId);
          } else this.#oneShotPendingRefresh.add(receipt.scheduleInformationId);
          return receipt;
        },
        replace: async (input) => {
          const receipt = await client.replace(input);
          if (this.#oneShotSchedulerReady) {
            await scheduler.refresh(receipt.scheduleInformationId);
          } else this.#oneShotPendingRefresh.add(receipt.scheduleInformationId);
          return receipt;
        },
        finish: (input) => client.finish(input),
      };
      this.#oneShotSchedule = oneShotSchedule;
      const suppliedCapabilities =
        typeof this.options.capabilities === "function"
          ? this.options.capabilities({
              core,
              now: this.#now,
              oneShotSchedule,
            })
          : this.options.capabilities;
      const enabledSuppliedCapabilities = suppliedCapabilities ?? [];
      if (
        !this.options.activations.some(
          (a) => a.enabled !== false && a.definitionId === "agent.continuity",
        )
      ) {
        const previous = await database.continuity.read("kaguya", "shared");
        if (previous?.policy.enabled)
          await database.continuity.configure({
            agentId: "kaguya",
            operationId: `runtime-disable:${previous.policyInformationId}`,
            expectedRevision: previous.revision,
            policy: { ...previous.policy, enabled: false },
            basis: [previous.policyInformationId],
          });
      }
      await database.actions.recoverExpired();
      if (
        this.options.actionProviders?.some((p) =>
          ["core.native-memory", "core.continuity"].includes(p.id),
        ) ||
        this.options.nativeTools?.registrations.some((t) =>
          ["core.native-memory", "core.continuity"].includes(t.providerId),
        )
      )
        throw new Error("Reserved native Memory provider");
      const memoryTools =
        this.options.nativeTools?.memory && memoryEnabled
          ? createNativeMemoryTools(database)
          : undefined;
      let nativeOptions =
        this.options.nativeTools && memoryTools
          ? {
              ...this.options,
              nativeTools: {
                ...this.options.nativeTools,
                registrations: [
                  ...this.options.nativeTools.registrations,
                  ...memoryTools.registrations,
                ],
              },
            }
          : this.options;
      if (
        this.options.activations.some(
          (a) =>
            a.enabled !== false &&
            a.definitionId === "agent.continuity" &&
            z
              .object({ autonomous: z.literal(true) })
              .passthrough()
              .safeParse(a.settings).success,
        ) &&
        (!memoryEnabled ||
          !nativeOptions.nativeTools?.tasks.some(
            (t) =>
              t.definitionId === "agent.continuity" &&
              t.taskId === "agent.continuity.execute" &&
              t.toolIds.length > 0,
          ))
      )
        throw new Error(
          "Autonomous activity requires native Memory and configured execution tools",
        );
      if (
        this.options.actionProviders?.some(
          (p) => p.id === "core.observed-message",
        ) ||
        nativeOptions.nativeTools?.registrations.some(
          (t) =>
            t.providerId === "core.observed-message" ||
            t.id === "message.submit",
        )
      )
        throw new Error("reserved-message-provider");
      const submitTool =
        nativeOptions.nativeTools?.tasks.some((t) =>
          t.toolIds.includes("message.submit"),
        ) &&
        this.#messageActions &&
        this.options.messageAuthority
          ? nativeMessageTool(
              this.#messageActions,
              this.options.messageAuthority.version,
            )
          : undefined;
      if (submitTool && nativeOptions.nativeTools)
        nativeOptions = {
          ...nativeOptions,
          nativeTools: {
            ...nativeOptions.nativeTools,
            registrations: [
              ...nativeOptions.nativeTools.registrations,
              submitTool.registration,
            ],
          },
        };
      const continuityTools =
        memoryEnabled &&
        this.options.activations.some(
          (a) => a.enabled !== false && a.definitionId === "agent.continuity",
        )
          ? createContinuityTools(database, core, {
              actions: () => this.actions,
              registration: (id) =>
                nativeOptions.nativeTools?.registrations.find(
                  (r) => r.id === id,
                ),
            })
          : undefined;
      if (continuityTools && nativeOptions.nativeTools)
        nativeOptions = {
          ...nativeOptions,
          nativeTools: {
            ...nativeOptions.nativeTools,
            registrations: [
              ...nativeOptions.nativeTools.registrations,
              ...continuityTools.registrations,
            ],
            tasks: nativeOptions.nativeTools.tasks.map((task) =>
              task.definitionId === "agent.continuity" &&
              task.taskId === "agent.continuity.execute"
                ? {
                    ...task,
                    toolIds: [
                      ...new Set([
                        ...task.toolIds,
                        ...continuityTools.registrations.map((t) => t.id),
                      ]),
                    ],
                  }
                : task,
            ),
          },
        };
      this.#actionExecutor = new ActionExecutor({
        store: database.actions,
        providers: [
          ...(this.options.actionProviders ?? []),
          ...(memoryTools ? [memoryTools.provider] : []),
          ...(continuityTools ? [continuityTools.provider] : []),
          ...(submitTool ? [submitTool.provider] : []),
        ],
        core,
        ...this.options.actionEnvironment,
        onRecoveryError: () =>
          this.#runtimeLogger?.error(
            { event: "action.recovery.failed" },
            "Action recovery failed; the next bounded scan will retry",
          ),
      });
      this.#actionExecutor.startRecovery();
      await database.continuity.recoverCoordination();
      const capabilities = [
        {
          capability: continuityCapability,
          value: new PostgresContinuityStore(database.sql, this.#now, () => {
            const approved =
              nativeOptions.nativeTools?.tasks.find(
                (t) =>
                  t.definitionId === "agent.continuity" &&
                  t.taskId === "agent.continuity.execute",
              )?.toolIds ?? [];
            const tools = (nativeOptions.nativeTools?.registrations ?? [])
              .filter((t) => approved.includes(t.id))
              .map((t) => ({
                id: t.id,
                version: t.version,
                providerId: t.providerId,
                providerVersion: t.providerVersion,
                policyVersion: t.policyVersion,
                readonly: t.readonly,
                independent: t.independent,
              }));
            return { version: actionDigest(tools), tools };
          }),
        },
        { capability: actionCapability, value: this.#actionExecutor },
        { capability: actionRunValidityCapability, value: database.actions },
        { capability: observationCapability, value: database.observations },
        { capability: rawContextCapability, value: database.rawEvents },
        {
          capability: nativeMemoryCapability,
          value: this.#nativeFacade(
            createNativeMemoryAccess({
              enabled: memoryEnabled,
              store: database.memoryGraph.native,
              retrievers: (this.options.memory?.embeddings ?? []).map(
                (s) => new PostgresNativeVectorRetriever(database.sql, s),
              ),
            }),
          ),
        },
        {
          capability: memoryFormationCapability,
          value: database.memoryGraph.native,
        },
        {
          capability: conversationContextCapability,
          value: Object.freeze({
            conversation: (turn: DeepReadonly<InformationAtom>) =>
              this.#messageTargets!.conversation(turn),
          }),
        },
        {
          capability: messageAuthorizationCapability,
          value: Object.freeze({
            route: (
              turn: DeepReadonly<InformationAtom>,
              decision: DeepReadonly<InformationAtom>,
            ) => this.#messageTargets!.route(turn, decision),
            prepare: (intent: DeepReadonly<InformationAtom>) =>
              this.#messageTargets!.prepare(intent),
            stage: (assistant: DeepReadonly<InformationAtom>) =>
              this.#messageTargets!.stage(assistant),
          }),
        },
        ...(this.options.mediaResources
          ? [
              {
                capability: mediaResourceStoreCapability,
                value: this.options.mediaResources,
              },
            ]
          : []),
        ...composeModelTaskCapabilities(
          nativeOptions,
          { core, now: this.#now, oneShotSchedule },
          enabledSuppliedCapabilities,
          { db: database, actions: this.#actionExecutor },
        ),
      ];

      this.#hostCapabilities = capabilities;
      const modelClient = capabilities.find(
        (c) => c.capability.id === modelTaskCapability.id,
      )?.value;
      const nativeLoop =
        modelClient instanceof ModelTaskClient
          ? hostNativeLoops.get(modelClient)
          : undefined;
      if (nativeLoop)
        this.#guiTasks = new GuiTaskService({
          db: database,
          core,
          loop: nativeLoop,
          host: nativeOptions.nativeTools?.guiTasks,
          activations: this.options.activations,
        });
      if (this.options.mediaResources) {
        const retentionMs =
          this.options.mediaRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
        if (!Number.isSafeInteger(retentionMs) || retentionMs < 60_000)
          throw new Error("Invalid media retention period");
        await this.options.mediaResources.cleanupExpired(
          new Date(this.#now().getTime() - retentionMs),
          mediaResourceRetentionGuard(database.sql),
        );
      }
      this.#memoryOptions = this.options.memory ?? { enabled: false };
      const moduleHost = new ModuleHost({
        drainTimeoutMs: this.options.drainTimeoutMs ?? 5000,
        core,
        catalog: this.options.catalog,
        ...(this.options.moduleLifecycle
          ? { lifecycle: this.options.moduleLifecycle }
          : {}),
        capabilities,
        now: this.#now,
        observer: (observation) => this.#observeModule(observation),
      });
      this.#moduleHost = moduleHost;
      core.onDurable(
        "kaguya.runtime.delivery",
        deliveryRequestedInformationKind,
        (request) => this.#deliver(request),
      );
      await moduleHost.start(
        this.options.activations.filter(
          (activation) => !isMemoryFeature(activation.definitionId),
        ),
      );
      const projectRaw = () => {
        if (
          this.#rawProjectionInFlight ||
          this.#state === "closing" ||
          this.#state === "closed"
        )
          return;
        this.#rawProjectionInFlight = true;
        this.#rawProjectionPromise = database.rawEvents
          .projectLatest()
          .then(() => undefined)
          .catch((error) => {
            this.#runtimeLogger?.error(
              {
                event: "raw.events.projection.failed",
                errorType: safeErrorType(error),
              },
              "Raw Memory event projection failed",
            );
          })
          .finally(() => {
            this.#rawProjectionInFlight = false;
            this.#rawProjectionPromise = undefined;
          });
      };
      this.#rawProjectionTimer = setInterval(projectRaw, 1_000);
      this.#rawProjectionTimer.unref?.();
      projectRaw();
      for (const activation of this.options.activations.filter((item) =>
        isMemoryFeature(item.definitionId),
      )) {
        const host = this.#createMemoryHost(capabilities);
        await host.start([activation]);
        this.#memoryHosts.set(activation.definitionId, { host, activation });
      }
      this.#assertStarting();
      if (this.options.cadence !== undefined) {
        this.#cadence = new CadenceCoordinator({
          core,
          definitions: this.options.cadence.definitions,
          now: this.#now,
          ...(this.options.cadence.pollIntervalMs === undefined
            ? {}
            : { pollIntervalMs: this.options.cadence.pollIntervalMs }),
          onError: (error) => {
            this.#runtimeLogger?.error(
              {
                event: "scheduler.cadence.failed",
                errorType: safeErrorType(error),
              },
              "Cadence coordinator failed",
            );
          },
        });
        await this.#cadence.start();
      }
      this.#oneShotRecoveryPromise = this.#oneShotRecoveryGate;
      await scheduler.start();
      await this.#oneShotRecoveryPromise;
      this.#oneShotSchedulerReady = true;
      for (const scheduleInformationId of this.#oneShotPendingRefresh) {
        await scheduler.refresh(scheduleInformationId);
      }
      this.#oneShotPendingRefresh.clear();
      this.#state = "started";
      this.#runtimeLogger?.info(
        {
          event: "runtime.started",
          transportCount: this.#transports.size,
        },
        "Kaguya runtime started",
      );
    } catch (error) {
      if (this.#state !== "closing") {
        this.#state = "closing";
        await this.#cleanupResources();
        this.#state = "closed";
      }
      if (this.#state === "closing")
        throw new RuntimeUnavailableError("Kaguya runtime start was cancelled");
      throw error;
    }
  }

  submit(input: PlatformInboundMessage): Promise<InboundReceipt> {
    if (this.#state !== "started") {
      return Promise.reject(new RuntimeUnavailableError());
    }
    const operation = this.#submit(input);
    this.#inFlight.add(operation);
    void operation.then(
      () => this.#inFlight.delete(operation),
      () => this.#inFlight.delete(operation),
    );
    return operation;
  }

  close(options: { drain?: boolean } = {}): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    if (this.#state === "closed") return Promise.resolve();

    const starting =
      this.#state === "starting" ? this.#startPromise : undefined;
    this.#state = "closing";
    this.#closePromise = (async () => {
      await this.#actionExecutor?.close();
      // scheduler 必须先停止，随后再让 ModuleHost abort 正在等待的启动或 handler。
      await this.#oneShotScheduler?.stop().catch(() => undefined);
      if (options.drain) {
        await this.#cadence?.stop().catch(() => undefined);
        await this.#core?.stopReliableDelivery({ drain: true });
      }
      await this.#moduleHost?.stop().catch(() => undefined);
      await Promise.allSettled(
        [...this.#memoryHosts.values()].map(({ host }) => host.stop()),
      );
      await starting?.catch(() => undefined);
      await drainRuntimeOperations(
        [...this.#inFlight],
        this.options.drainTimeoutMs ?? 5000,
      );
      const failures = await this.#cleanupResources();
      this.#state = "closed";
      this.#runtimeLogger?.info(
        { event: "runtime.stopped", failureCount: failures.length },
        "Kaguya runtime stopped",
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, "Kaguya runtime shutdown failed");
      }
    })();
    return this.#closePromise;
  }

  #cleanupResources(): Promise<unknown[]> {
    if (this.#cleanupPromise !== undefined) return this.#cleanupPromise;
    this.#cleanupPromise = (async () => {
      const failures: unknown[] = [];
      try {
        await this.#actionExecutor?.close();
      } catch (error) {
        failures.push(error);
      }
      if (this.#rawProjectionTimer) clearInterval(this.#rawProjectionTimer);
      this.#rawProjectionTimer = undefined;
      if (this.#rawProjectionPromise)
        await drainRuntimeOperations(
          [this.#rawProjectionPromise],
          this.options.drainTimeoutMs ?? 5_000,
        );
      try {
        await this.#oneShotScheduler?.stop();
      } catch (error) {
        failures.push(error);
      }
      try {
        await this.#cadence?.stop();
      } catch (error) {
        failures.push(error);
      }
      for (const unsubscribe of this.#cadenceUnsubscribe) unsubscribe();
      this.#cadenceUnsubscribe = [];
      this.#cadence = undefined;
      try {
        for (const { host } of [...this.#memoryHosts.values()].reverse())
          await host.stop();
        this.#memoryHosts.clear();
        await this.#moduleHost?.stop();
      } catch (error) {
        failures.push(error);
      }
      try {
        await this.#core?.close();
      } catch (error) {
        failures.push(error);
      }
      if (this.#ownsDatabase) {
        try {
          await this.#database?.close();
        } catch (error) {
          failures.push(error);
        }
      }
      this.#database = undefined;
      this.#messageTargets?.close();
      this.#messageTargets = undefined;
      this.#messageActions?.close();
      this.#messageActions = undefined;
      this.#core = undefined;
      this.#moduleHost = undefined;
      this.#oneShotSchedule = undefined;
      this.#oneShotScheduler = undefined;
      this.#oneShotRecoveryPromise = undefined;
      this.#oneShotSchedulerReady = false;
      this.#oneShotPendingRefresh.clear();
      this.#ownsDatabase = false;
      return failures;
    })();
    return this.#cleanupPromise;
  }

  #assertStarting(): void {
    if (this.#state !== "starting") {
      throw new RuntimeUnavailableError("Kaguya runtime start was cancelled");
    }
  }

  #observeModule(observation: ModuleHostObservation): void {
    if (observation.category !== "diagnostic") {
      this.#modulesLogger?.[observation.level](
        {
          ...(observation.fields ?? {}),
          event: observation.event,
          ...(observation.definitionId === undefined
            ? {}
            : { definitionId: observation.definitionId }),
          ...(observation.instanceId === undefined
            ? {}
            : { instanceId: observation.instanceId }),
        },
        observation.message,
      );
      return;
    }
    const diagnostic = required(
      observation.diagnostic,
      "module diagnostic definition",
    );
    const logger = this.#moduleLogger(
      required(observation.definitionId, "module diagnostic definition id"),
    );
    if (logger === undefined) return;
    const projection = checkedLogProjection(
      diagnostic.definition.project(diagnostic.payload),
    );
    const identity = {
      event: observation.event,
      definitionId: observation.definitionId,
      instanceId: observation.instanceId,
      ...(observation.sourceInformationId === undefined
        ? {}
        : { sourceInformationId: observation.sourceInformationId }),
      ...(observation.contextInformationId === undefined
        ? {}
        : { contextInformationId: observation.contextInformationId }),
    };
    logger[observation.level](
      { ...projection, ...identity },
      observation.message,
    );
    const detail = diagnostic.definition.detail;
    if (detail === undefined || !logger.isLevelEnabled("debug")) return;
    logger.debug(
      {
        ...checkedLogProjection(detail.project(diagnostic.payload)),
        ...identity,
        detail: true,
        sensitivity: detail.sensitivity,
      },
      observation.message,
    );
  }

  #moduleLogger(definitionId: string): KaguyaLogger | undefined {
    if (this.options.logger === undefined) return undefined;
    const cached = this.#moduleLoggers.get(definitionId);
    if (cached !== undefined) return cached;
    const logger = createModuleLogger(
      this.options.logger,
      `runtime:module:${definitionId}`,
    );
    this.#moduleLoggers.set(definitionId, logger);
    return logger;
  }

  #readAppliedRevision(): string | null {
    if (!this.#runtimeLogger) return null;
    try {
      const revision = this.options.readAppliedRevision?.();
      return typeof revision === "string" && /^[a-f0-9]{64}$/u.test(revision)
        ? revision
        : null;
    } catch {
      // 诊断提供方异常不能阻断入站，也不能把错误内容写入日志。
      return null;
    }
  }

  async #submit(input: PlatformInboundMessage): Promise<InboundReceipt> {
    const startedAt = performance.now();
    const appliedRevision = this.#readAppliedRevision();
    const core = required(this.#core, "information core");
    const context = await core.register(runtimeContextInformationKind, {
      occurredAt: input.occurredAt,
      source: "runtime:ingress",
      payload: {},
      references: [],
    });
    const receipts: PlatformDeliveryReceipt[] = [];
    this.#deliveriesByContext.set(context.informationId, receipts);
    try {
      const contextAt = performance.now();
      const contentSegments = await ingestMediaContent(
        input,
        required(this.#database, "database").mediaSources,
        this.options.mediaResources,
        this.options.mediaInput,
      );
      const mediaAt = performance.now();
      const inbound = await core.register(inboundTextInformationKind, {
        occurredAt: input.occurredAt,
        source: "runtime:ingress",
        payload: {
          text: input.text,
          ...(contentSegments ? { contentSegments } : {}),
          source: {
            adapterId: input.adapterId,
            platform: input.platform,
            platformMessageId: input.platformMessageId,
            destination: input.target,
            senderId: input.sender.userId,
            sender: {
              userId: input.sender.userId,
              ...(input.sender.nickname
                ? { nickname: input.sender.nickname }
                : {}),
              ...(input.sender.card ? { card: input.sender.card } : {}),
              ...(input.platform === "qq" &&
              input.target.kind === "group" &&
              input.sender.groupRole
                ? { groupRole: input.sender.groupRole }
                : {}),
              ...(input.selfId
                ? { isSelf: input.sender.userId === input.selfId }
                : {}),
            },
            ...(input.selfId ? { selfId: input.selfId } : {}),
            mentions: [...input.mentions],
            ...(input.expressions?.length
              ? { expressions: [...input.expressions] }
              : {}),
            ...(input.replyTo ? { replyTo: { ...input.replyTo } } : {}),
          },
        },
        references: [
          {
            relation: "core:context",
            informationId: context.informationId,
          },
        ],
      });
      const registeredAt = performance.now();
      this.#runtimeLogger?.info(
        {
          event: "runtime.ingress.registered",
          appliedRevision,
          contextInformationId: context.informationId,
          informationId: inbound.informationId,
          scope: input.target.kind,
          durationMs: registeredAt - startedAt,
          mediaMs: mediaAt - contextAt,
          registerMs: registeredAt - mediaAt,
        },
        "Inbound registration completed",
      );
      const deliveries = Object.freeze([...receipts]);
      return {
        rootInformationId: context.informationId,
        deliveries,
      };
    } finally {
      this.#deliveriesByContext.delete(context.informationId);
    }
  }

  async #deliver(request: DeliveryRequestedAtom): Promise<void> {
    const core = required(this.#core, "information core");
    if (
      (await core.select(deliveryTerminalSelector, request.informationId))
        .length > 0
    )
      return;
    const context = uniqueContextReference(request);
    const durableOutcome = await required(
      this.#database,
      "database",
    ).actions.deliveryResult(request.informationId);
    if (durableOutcome) {
      if (durableOutcome.status === "succeeded")
        await core.commitTerminal(
          "kaguya.delivery.result.v1",
          request.informationId,
          deliveryDeliveredInformationKind,
          {
            ...this.#deliveryResultEnvelope(
              request.informationId,
              context.informationId,
            ),
            payload: deliveryDeliveredInformationKind.payloadSchema.parse(
              durableOutcome.result,
            ),
          },
        );
      else
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Recovered durable action result",
          durableOutcome.evidence === "not-executed" ? "failed" : "unknown",
        );
      return;
    }
    // Old versions had no started marker. A recovered delivery may already have
    // reached the platform, so an earlier lease is evidence of an unknown result.
    const attempts = await required(this.#database, "database").sql.query<{
      attempts: number;
      decision_cause: boolean;
    }>(
      `SELECT attempts,EXISTS(
          SELECT 1 FROM information_references r JOIN information_atoms c ON c.information_id=r.target_information_id
          WHERE r.information_id=$2 AND r.relation='core:caused-by' AND c.kind='agent.action.decision.v1'
       ) AS decision_cause FROM information_deliveries WHERE subscription_id = $1 AND information_id = $2`,
      ["kaguya.runtime.delivery", request.informationId],
    );
    if (
      (attempts.rows[0]?.attempts ?? 0) > 1 ||
      (await core.select(deliveryStartedSelector, request.informationId)).length
    ) {
      await this.#registerDeliveryFailure(
        request,
        context.informationId,
        "Delivery result is unknown after recovery",
        "unknown",
      );
      return;
    }
    const continuityDelivery = await required(
      this.#database,
      "database",
    ).continuity.deliveryAuthorization(request.informationId);
    // 不能通过换一个 source 把引用通用决策的请求降级到旧 Web 入口。
    const observed =
      request.source === observedMessageSource ||
      attempts.rows[0]?.decision_cause === true;
    const currentGrant = observed
      ? await this.#messageActions
          ?.verify(request.informationId)
          .catch(() => undefined)
      : undefined;
    const targetAuthorized = observed
      ? !!currentGrant
      : continuityDelivery
        ? continuityDelivery.valid
        : request.payload.platform === "web" ||
          (await this.#messageTargets!.validateDelivery(request));
    if (
      !(
        this.options.outboundAllowlist ?? new GatewayAllowlist()
      ).allowsDestination(
        request.payload.platform,
        request.payload.destination,
      ) ||
      !targetAuthorized
    ) {
      await core.commitTerminal(
        "kaguya.delivery.result.v1",
        request.informationId,
        deliveryFailedInformationKind,
        {
          ...this.#deliveryResultEnvelope(
            request.informationId,
            context.informationId,
          ),
          payload: {
            ok: false,
            adapterId: request.payload.adapterId,
            platform: request.payload.platform,
            targetKind: request.payload.destination.kind,
            error: !(
              this.options.outboundAllowlist ?? new GatewayAllowlist()
            ).allowsDestination(
              request.payload.platform,
              request.payload.destination,
            )
              ? "destination-not-allowed"
              : "target-authorization-required",
          },
        },
      );
      return;
    }

    const registration = this.#transports.get(
      transportKey(request.payload.adapterId, request.payload.platform),
    );
    if (registration === undefined) {
      const error = new OutboundTransportNotFoundError(
        request.payload.adapterId,
        request.payload.platform,
      );
      await this.#registerDeliveryFailure(
        request,
        context.informationId,
        "Outbound transport is not registered",
      );
      throw error;
    }

    const actionStore = required(this.#database, "database").actions;
    const action = await actionStore.prepareDelivery(
      request.informationId,
      core.executionClaim,
    );
    const admission = await actionStore.admit(
      action.intentId,
      action.intent.scope,
      300000,
      core.executionClaim,
    );
    if (!admission.claim) {
      if (
        admission.view.state === "rejected" ||
        admission.view.state === "cancelled" ||
        admission.view.state === "superseded"
      ) {
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Action admission rejected",
        );
      } else {
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Action result is unknown after recovery",
          "unknown",
        );
      }
      return;
    }
    const actionClaim = admission.claim;
    const finish = (
      outcome: Pick<ActionOutcome, "status" | "evidence" | "result">,
    ) =>
      actionStore.finish(
        actionClaim,
        action.intent.scope,
        { ...outcome, artifacts: [], truncated: false },
        false,
        core.executionClaim,
      );
    try {
      const attemptId = actionClaim.attemptId;
      const started = await core.registerOnce(
        "kaguya.delivery.started.v1",
        request.informationId,
        deliveryStartedInformationKind,
        {
          occurredAt: this.#now().toISOString(),
          source: "runtime:delivery",
          payload: { attemptId },
          references: [
            {
              relation: "core:caused-by",
              informationId: request.informationId,
            },
            { relation: "core:context", informationId: context.informationId },
          ],
        },
      );
      if (started.payload.attemptId !== attemptId) {
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Delivery result is unknown after recovery",
          "unknown",
        );
        return;
      }
      let media:
        | Awaited<ReturnType<KaguyaRuntime["resolveAudioForDelivery"]>>
        | undefined;
      let images: Awaited<ReturnType<typeof resolveOutboundImages>> | undefined;
      try {
        media =
          request.payload.message.kind === "audio"
            ? await this.resolveAudioForDelivery(request.payload.message)
            : undefined;
        if (request.payload.message.kind === "content") {
          const db = required(this.#database, "database");
          images = await resolveOutboundImages({
            message: request.payload.message,
            delivery: request,
            contextId: context.informationId,
            target: {
              platform: request.payload.platform,
              adapterId: request.payload.adapterId,
              destination: request.payload.destination,
            },
            read: (id) => core.get(id),
            readSnapshot: async (key, scope) =>
              (
                await db.sql.query<{ snapshot: JsonValue }>(
                  "SELECT snapshot FROM media_input_snapshots WHERE request_key=$1 AND scope=$2",
                  [key, scope],
                )
              ).rows[0]?.snapshot,
            readSource: (id, scope) => db.mediaSources.read(id, scope),
            resources: this.options.mediaResources,
            signal: core.executionSignal,
          });
        }
      } catch {
        await finish({
          status: "rejected",
          evidence: "not-executed",
          result: {
            reason:
              request.payload.message.kind === "content"
                ? "media-resource-invalid"
                : "audio-resource-invalid",
          },
        });
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          request.payload.message.kind === "content"
            ? "Media source or resource missing or invalid"
            : "Audio resource missing or invalid",
        );
        return;
      }
      let receipt: PlatformDeliveryReceipt;
      const turnClosed =
        request.payload.turn != null &&
        (
          await core.find({
            kinds: [
              "agent.router.turn.failed",
              "agent.router.turn.superseded",
              "agent.router.turn.silent",
              "agent.router.turn.waiting",
              "agent.router.turn.interrupted",
            ],
            payloadContains: {
              claimInformationId: request.payload.turn.claimInformationId,
            },
            limit: 1,
          })
        ).length > 0;
      const allowed = await actionStore.canInvoke(
        actionClaim,
        action.intent.scope,
      );
      if (
        !allowed ||
        turnClosed ||
        this.#state === "closing" ||
        this.#state === "closed" ||
        !(
          this.options.outboundAllowlist ?? new GatewayAllowlist()
        ).allowsDestination(
          request.payload.platform,
          request.payload.destination,
        ) ||
        (observed
          ? !currentGrant?.()
          : !this.#messageTargets!.deliveryStillCurrent(request.informationId))
      ) {
        await finish({
          status: "cancelled",
          evidence: "not-executed",
          result: { reason: "delivery-authority-changed" },
        });
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Delivery authority changed before transport",
        );
        return;
      }
      core.executionSignal?.throwIfAborted();
      try {
        receipt = await registration.transport.sendMessage(
          request.payload.destination,
          outboundMessageContentSchema.parse(request.payload.message),
          {
            rootInformationId: context.informationId,
            ...(media ? { media } : {}),
            ...(images ? { images } : {}),
          },
        );
      } catch (cause) {
        await finish({
          status: "unknown",
          evidence: "unconfirmed",
          result: { reason: "transport-unconfirmed" },
        });
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Platform transport result is unknown",
          "unknown",
        );
        throw new OutboundTransportError(
          request.payload.adapterId,
          request.payload.platform,
          cause,
        );
      }

      // 适配器可能已经做了外部操作。无法证明回执归属于当前提交时，保留未知且不改投其他会话。
      const returnedTarget = platformDestinationSchema.safeParse(
        receipt?.target,
      );
      if (
        !returnedTarget.success ||
        typeof receipt.ok !== "boolean" ||
        receipt.adapterId !== request.payload.adapterId ||
        receipt.platform !== request.payload.platform ||
        sceneIdentity({
          ...request.payload,
          destination: returnedTarget.data,
        }) !== sceneIdentity(request.payload) ||
        (receipt.ok &&
          receipt.outcome !== undefined &&
          receipt.outcome !== "delivered")
      ) {
        await finish({
          status: "unknown",
          evidence: "unconfirmed",
          result: { reason: "transport-receipt-mismatch" },
        });
        await this.#registerDeliveryFailure(
          request,
          context.informationId,
          "Platform transport result is unknown",
          "unknown",
        );
        return;
      }
      await finish({
        status: receipt.ok
          ? "succeeded"
          : receipt.outcome === "rejected-before-effect"
            ? "rejected"
            : "unknown",
        evidence: receipt.ok
          ? "effect-verified"
          : receipt.outcome === "rejected-before-effect"
            ? "not-executed"
            : "unconfirmed",
        result: receipt.ok
          ? safeDeliveredPayload(receipt)
          : safeFailedDeliveryPayload(receipt),
      });
      await actionStore.acknowledge(action.intentId, action.intent.scope);
      if (receipt.ok) {
        await core.commitTerminal(
          "kaguya.delivery.result.v1",
          request.informationId,
          deliveryDeliveredInformationKind,
          {
            ...this.#deliveryResultEnvelope(
              request.informationId,
              context.informationId,
            ),
            payload: safeDeliveredPayload(receipt),
          },
        );
      } else {
        await core.commitTerminal(
          "kaguya.delivery.result.v1",
          request.informationId,
          deliveryFailedInformationKind,
          {
            ...this.#deliveryResultEnvelope(
              request.informationId,
              context.informationId,
            ),
            payload: safeFailedDeliveryPayload(receipt),
          },
        );
      }
      this.#deliveriesByContext
        .get(context.informationId)
        ?.push(safeRuntimeReceipt(receipt));
    } finally {
      await actionStore.release(actionClaim, action.intent.scope);
    }
  }

  private async resolveAudioForDelivery(
    message: Extract<OutboundMessageContent, { kind: "audio" }>,
  ) {
    const resource = await this.options.mediaResources?.get(message.resourceId);
    if (
      !resource ||
      resource.mimeType !== message.mimeType ||
      resource.sha256 !== message.sha256 ||
      resource.bytes.byteLength !== message.byteLength
    )
      throw new Error("Audio resource is missing or no longer valid");
    return {
      bytes: resource.bytes,
      mimeType: resource.mimeType,
      sha256: resource.sha256,
    };
  }

  #deliveryResultEnvelope(requestId: InformationId, contextId: InformationId) {
    return {
      occurredAt: this.#now().toISOString(),
      source: "runtime:delivery",
      references: deliveryResultReferences(requestId, contextId),
    };
  }

  async #registerDeliveryFailure(
    request: DeliveryRequestedAtom,
    contextInformationId: InformationId,
    error: string,
    outcome: "failed" | "unknown" = "failed",
  ): Promise<void> {
    await required(this.#core, "information core").commitTerminal(
      "kaguya.delivery.result.v1",
      request.informationId,
      deliveryFailedInformationKind,
      {
        ...this.#deliveryResultEnvelope(
          request.informationId,
          contextInformationId,
        ),
        payload: {
          ok: false,
          adapterId: request.payload.adapterId,
          platform: request.payload.platform,
          target: request.payload.destination,
          error,
          ...(outcome === "unknown" ? { outcome } : {}),
        },
      },
    );
  }
}

class ApprovedModelTaskClient extends ModelTaskClient {
  readonly #approvals: readonly RuntimeModelTaskApproval[];
  readonly #loop?: NativeToolLoop;
  constructor(
    options: ModelTaskClientOptions,
    approvals: readonly RuntimeModelTaskApproval[],
    native?: {
      db: KaguyaDatabase;
      actions: ActionExecutor;
      options: NativeToolLoopOptions;
    },
  ) {
    super(options);
    if (native)
      this.#loop = new NativeToolLoop({
        ...native,
        core: options.core,
        resolveModel: (request) => {
          if (!this.approved(request))
            throw new Error("Unapproved native model route");
          return options.resolveModel(request.selectionPolicy);
        },
        model: {
          execute: (request) => super.execute(request),
          cancel: (request) => super.cancel(request),
        },
      });
    if (this.#loop) hostNativeLoops.set(this, this.#loop);
    this.#approvals = approvals.map(
      ({ activation, selectionPolicy, taskId }) => ({
        ...(taskId ? { taskId } : {}),
        activation: Object.freeze({ ...activation }),
        selectionPolicy: Object.freeze(
          modelTaskSelectionPolicySchema.parse(selectionPolicy),
        ),
      }),
    );
  }

  override cancel(request: import("./model-task.js").ModelTaskCancellation) {
    return this.#loop
      ? this.#loop.cancelRequest(request)
      : super.cancel(request);
  }
  private approved(request: ModelTaskRequest<unknown>) {
    return this.#approvals.some(
      ({ activation, selectionPolicy, taskId }) =>
        activation.instanceId === request.activation.instanceId &&
        activation.definitionId === request.activation.definitionId &&
        selectionPolicy.tier === request.selectionPolicy.tier &&
        selectionPolicy.routeId === request.selectionPolicy.routeId &&
        (!selectionPolicy.routeId || taskId === request.task.taskId) &&
        (!taskId || taskId === request.task.taskId),
    );
  }
  override async execute<TOutput>(request: ModelTaskRequest<TOutput>) {
    if (request.task?.taskId === "agent.gui.execute")
      throw new Error("GUI tasks require the host management entry");
    if (request.nativeStep || request.nativeModelBinding)
      throw new Error("Native step fields are reserved for the host");
    // 恢复必须先查稳定原点；关闭 native 或删除路由不会降级成普通新请求。
    if (
      request.task?.taskId &&
      request.sourceInformationId &&
      (await this.#loop?.existing(request))
    )
      return this.#loop!.execute(request);
    if (!this.approved(request))
      throw new Error("Model task activation or policy is not approved");
    return this.#loop?.enabled(request)
      ? this.#loop.execute(request)
      : super.execute(request);
  }
}

function composeModelTaskCapabilities(
  options: KaguyaRuntimeOptions,
  context: RuntimeCapabilityContext,
  supplied: readonly ModuleCapabilityImplementation[],
  native?: { db: KaguyaDatabase; actions: ActionExecutor },
): readonly ModuleCapabilityImplementation[] {
  const capabilities = [...supplied];
  const modelActivations = options.activations.filter(
    (activation) =>
      activation.enabled !== false &&
      options.catalog.definitions
        .find((d) => d.manifest.definitionId === activation.definitionId)
        ?.manifest.requires.some((c) => c.id === modelTaskCapability.id),
  );
  if (options.modelTask) {
    const approvals = options.modelTask.approvals.filter(({ activation }) =>
      options.activations.some(
        (a) =>
          a.enabled !== false &&
          a.instanceId === activation.instanceId &&
          a.definitionId === activation.definitionId,
      ),
    );
    for (const activation of modelActivations) {
      if (
        !approvals.some(
          (a) =>
            a.activation.instanceId === activation.instanceId &&
            a.activation.definitionId === activation.definitionId,
        )
      )
        throw new Error("Missing model task capability approval");
    }
    capabilities.push({
      capability: modelTaskCapability,
      value: new ApprovedModelTaskClient(
        {
          ...options.modelTask,
          ...context,
          ...(native
            ? {
                beforeAttempt: async (
                  requestedId: string,
                  activation: ModuleActivationProvenance,
                  taskId: string,
                  attempt: number,
                  invocationId: string,
                ) => {
                  if (activation.definitionId !== "agent.continuity") return;
                  const charge = await native.db.continuity.charge({
                    agentId: "kaguya",
                    operationId: `model:${requestedId}:${invocationId}:${attempt}`,
                    purpose:
                      attempt > 1
                        ? "retry"
                        : taskId.endsWith("appraise")
                          ? "appraisal"
                          : taskId.endsWith("choose")
                            ? "choice"
                            : "execution",
                    basis: [requestedId],
                  });
                  if (!charge.allowed)
                    throw new Error("autonomous-budget-exhausted");
                },
              }
            : {}),
          ...(options.nativeTools?.readArtifact
            ? { readNativeArtifact: options.nativeTools.readArtifact }
            : {}),
          ...(native
            ? {
                prepareMedia: async (key, request, model) => {
                  const refs = selectedMedia(request.contextAtoms);
                  if (!refs.length) return [];
                  const source = request.contextAtoms.find(
                    (a) => a.informationId === request.sourceInformationId,
                  );
                  const target = source?.payload.target as
                    | {
                        platform?: string;
                        adapterId?: string;
                        destination?: unknown;
                      }
                    | undefined;
                  const destination = platformDestinationSchema.safeParse(
                    target?.destination,
                  );
                  const scope =
                    destination.success && target?.platform && target.adapterId
                      ? sceneIdentity({
                          platform: target.platform,
                          adapterId: target.adapterId,
                          destination: destination.data,
                        })
                      : "unresolved-media-scope";
                  const mediaOptions =
                    options.mediaInput &&
                    options.mediaInput.mode === "external" &&
                    options.mediaVisionTask
                      ? {
                          ...options.mediaInput,
                          observe: createMediaVisionObserver(
                            context.core,
                            native.db.mediaSources,
                            scope,
                            options.mediaVisionTask,
                            request,
                          ),
                        }
                      : options.mediaInput;
                  return prepareHeavyMedia({
                    key: request.nativeStep
                      ? `media-run:${request.nativeStep.runInformationId}`
                      : key,
                    scope,
                    refs,
                    model,
                    sources: native.db.mediaSources,
                    resources: options.mediaResources,
                    ...(mediaOptions ? { options: mediaOptions } : {}),
                  });
                },
                admitNativeDispatch: (id, step) =>
                  native.db.nativeTools.admitModel(
                    step.runInformationId,
                    step.stepIndex,
                    id,
                    context.core.executionClaim,
                  ),
              }
            : {}),
        },
        approvals,
        native
          ? {
              ...native,
              options: options.nativeTools ?? { registrations: [], tasks: [] },
            }
          : undefined,
      ),
    });
  }
  for (const implementation of capabilities) {
    if (implementation.capability.id !== modelTaskCapability.id) continue;
    if (
      implementation.capability.apiVersion !== modelTaskCapability.apiVersion ||
      !(implementation.value instanceof ModelTaskClient)
    )
      throw new Error("Invalid host model task capability");
  }
  if (
    modelActivations.length &&
    !capabilities.some((c) => c.capability.id === modelTaskCapability.id)
  )
    throw new Error("Missing host model task capability");
  return capabilities;
}

const deliveryStartedSelector = defineInformationSelector({
  selectorId: "runtime.delivery.started",
  select: async ({ sourceAtom, ledger }) =>
    (
      await ledger.related({
        from: [sourceAtom.informationId],
        relation: "core:caused-by",
        direction: "incoming",
        limit: 100,
      })
    )
      .filter((atom) => atom.kind === deliveryStartedInformationKind.kind)
      .map((atom) => atom.informationId),
});

const deliveryTerminalSelector = defineInformationSelector({
  selectorId: "runtime.delivery.terminal",
  select: async ({ sourceAtom, ledger }) =>
    (
      await ledger.related({
        from: [sourceAtom.informationId],
        relation: "core:status-of",
        direction: "incoming",
        limit: 2,
      })
    )
      .filter(
        (atom) =>
          atom.kind === deliveryDeliveredInformationKind.kind ||
          atom.kind === deliveryFailedInformationKind.kind,
      )
      .map((atom) => atom.informationId),
});

const runtimeKinds = [
  ...builtInInformationKinds,
  ...modelTaskInformationKinds,
  ...nativeToolInformationKinds,
  actionDecisionInformationKind,
  ...cadenceInformationKinds,
];

function createRegistry(
  moduleDefinitions: readonly InformationModuleDefinition[],
): InformationKindRegistry {
  const registry = new InformationKindRegistry();
  const registered = new Map<string, InformationKindDefinition<string, any>>(
    [...oneShotInformationKinds, executionExhaustedInformationKind].map(
      (definition) => [definition.kind, definition],
    ),
  );
  for (const definition of runtimeKinds) {
    registered.set(definition.kind, definition);
    if (definition === consumerFailedInformationKind) continue;
    if (definition.kind.startsWith("core."))
      registry.registerBuiltin(definition);
    else registry.register(definition);
  }
  for (const module of moduleDefinitions) {
    for (const definition of [
      ...module.manifest.consumes,
      ...module.manifest.produces,
    ]) {
      const existing = registered.get(definition.kind);
      if (existing !== undefined) {
        if (existing !== definition) {
          throw new Error(
            `Information kind definition mismatch: ${definition.kind}`,
          );
        }
        continue;
      }
      if (definition.kind.startsWith("core."))
        registry.registerBuiltin(definition);
      else registry.register(definition);
      registered.set(definition.kind, definition);
    }
  }
  return registry;
}

function collectDefinitions(
  moduleDefinitions: readonly InformationModuleDefinition[],
): readonly InformationKindDefinition<string, any>[] {
  const definitions = new Map<string, InformationKindDefinition<string, any>>(
    [
      ...runtimeKinds,
      ...oneShotInformationKinds,
      executionExhaustedInformationKind,
    ].map((definition) => [definition.kind, definition]),
  );
  for (const module of moduleDefinitions) {
    for (const definition of [
      ...module.manifest.consumes,
      ...module.manifest.produces,
    ]) {
      definitions.set(definition.kind, definition);
    }
  }
  return [...definitions.values()];
}

function uniqueContextReference(atom: DeepReadonly<InformationAtom>): {
  readonly relation: "core:context";
  readonly informationId: InformationId;
} {
  const contexts = atom.references.filter(
    ({ relation }) => relation === "core:context",
  );
  if (contexts.length !== 1) {
    throw new Error(`Information atom must have one context: ${atom.kind}`);
  }
  return {
    relation: "core:context",
    informationId: contexts[0]!.informationId,
  };
}

function deliveryResultReferences(
  requestInformationId: InformationId,
  contextInformationId: InformationId,
) {
  return [
    { relation: "core:caused-by", informationId: requestInformationId },
    { relation: "core:status-of", informationId: requestInformationId },
    { relation: "core:context", informationId: contextInformationId },
  ];
}

function safeDeliveredPayload(receipt: PlatformDeliveryReceipt) {
  return {
    ok: true as const,
    adapterId: receipt.adapterId,
    platform: receipt.platform,
    target: receipt.target,
    ...(receipt.platformMessageId === undefined
      ? {}
      : { platformMessageId: receipt.platformMessageId }),
  };
}

function safeFailedDeliveryPayload(receipt: PlatformDeliveryReceipt) {
  return {
    ok: false as const,
    adapterId: receipt.adapterId,
    platform: receipt.platform,
    target: receipt.target,
    error: "Platform delivery failed",
    ...(receipt.outcome === "rejected-before-effect"
      ? {}
      : { outcome: "unknown" as const }),
  };
}

function safeRuntimeReceipt(
  receipt: PlatformDeliveryReceipt,
): PlatformDeliveryReceipt {
  return {
    ok: receipt.ok,
    ...(receipt.outcome ? { outcome: receipt.outcome } : {}),
    adapterId: receipt.adapterId,
    platform: receipt.platform,
    target: receipt.target,
    ...(receipt.platformMessageId === undefined
      ? {}
      : { platformMessageId: receipt.platformMessageId }),
    ...(receipt.error === undefined ? {} : { error: receipt.error }),
  };
}

function transportKey(adapterId: string, platform: string): string {
  return `${platform}:${adapterId}`;
}

function safeErrorType(error: unknown): string {
  try {
    return error instanceof Error ? "Error" : "UnknownError";
  } catch {
    return "UnknownError";
  }
}

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new RuntimeUnavailableError(`${label} is not initialized`);
  }
  return value;
}

const FORBIDDEN_MODULE_DIAGNOSTIC_KEYS = new Set([
  "credentials",
  "headers",
  "prompt",
  "raw",
  "settings",
  "target",
]);

function checkedLogProjection(value: JsonObject): JsonObject {
  const clone = cloneDiagnosticObject(value);
  if (clone === undefined)
    throw new Error("Invalid module diagnostic projection");
  return clone;
}

function cloneDiagnosticObject(value: unknown): JsonObject | undefined {
  if (
    !z.util.isObject(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return undefined;
  const clone: JsonObject = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || FORBIDDEN_MODULE_DIAGNOSTIC_KEYS.has(key))
      return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    )
      return undefined;
    const child = cloneDiagnosticValue(descriptor.value);
    if (child === undefined) return undefined;
    clone[key] = child;
  }
  return clone;
}

function cloneDiagnosticValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const clone: JsonValue[] = [];
    for (const item of value) {
      const child = cloneDiagnosticValue(item);
      if (child === undefined) return undefined;
      clone.push(child);
    }
    return clone;
  }
  return cloneDiagnosticObject(value);
}

// 入站观察者可能忽略取消；超时后继续清理 Core 与数据库，避免退出被永久阻塞。
async function drainRuntimeOperations(
  pending: readonly Promise<unknown>[],
  timeout: number,
): Promise<void> {
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeout);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
