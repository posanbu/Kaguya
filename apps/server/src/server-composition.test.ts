/**
 * 验证显式 GUI 模型路由及同 provider/model id 的并发对象隔离，使用合成模型，无外部请求。
 * Web 入站 DAG 同样产生当前会话背景投影，保持 Composition 与 Runtime 的事实集合断言同步。
 * 测试配置分别声明 inboundAllowlist/outboundAllowlist，保持与严格 Profile 或 Runtime 出站策略契约一致。
 * 默认 DAG 验证 eligible turn 先调用 Light，再由 Heavy 生成消息。
 * tier 配置回归同时覆盖 generation.timeoutMs、思考与推荐时长参数传递；
 * 结构化输出仅在对应 Provider 明确声明支持时选择 schema，缺省或 false 均选择 json。
 * 功能概述：验证 Server 作为唯一 composition root 组合 PostgreSQL information
 * database、Runtime、Web/NapCat ingress、HTTP 与启动期选定的全局 Profile。
 * 主要职责：用真实 PGlite 覆盖 Web 到 information DAG，验证 HTTP/Web UI/Vite
 * 组合和启动失败关闭；并区分数据库初始化与模块/Runtime 生命周期失败的固定错误分类，
 * 覆盖未知字母数字类名和抛出型 constructor/name getter；
 * `createRuntimeModelSelectionResolver` 用例保证 selected Profile
 * 在启动时冻结、保留 provider/model 复合身份、light/heavy 共用一个 tier-only resolver，
 * 且模块不能传 `profileId`；同名 model 的跨 provider 并发调用不得串线。
 * 代码库关系：Runtime 业务装配统一来自 @kaguya/composition；直接驱动 `server.ts`、`app.ts`、`web-gateway.ts` 与 `web.ts`；
 * 真实配置 Registry 来自 `@kaguya/config`，信息账本来自 `@kaguya/database/testing`，
 * provider client 创建由 `@ai-sdk/openai-compatible` mock 观察。
 * 输入输出与副作用：每个用例使用独立临时配置目录或内存 PGlite；
 * Web DAG fixture 对入站提交及持久订阅收敛统一使用 8 秒/20 毫秒预算；
 * afterEach 在断言或启动失败后也按 HTTP、Runtime、数据库和 logger 顺序释放资源，避免污染后续用例。
 * 启动错误用人工包含密码的连接异常验证返回值与日志均已脱敏。
 * 默认 Web 因果图包含观察完成和独立进度事实，原有投递、情境与上下文断言仍逐项核对。
 */
import {
  createMessageComposition,
  type RuntimeModelSelectionResolver,
} from "@kaguya/composition";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Writable } from "node:stream";

import {
  KaguyaDatabase,
  UnsupportedDatabaseSchemaError,
} from "@kaguya/database";
import { createTestingDatabase } from "@kaguya/database/testing";
import {
  FileUserConfigManager,
  loadModuleInstanceConfigs,
  writeCordisModuleEnabled,
  writeModuleInstanceConfig,
} from "@kaguya/config";
import { closeLogger, createLogger } from "@kaguya/logger";
import { createRepeatingDeterministicModel } from "@kaguya/llm/testing";
import { createFirstPartyModuleConfigDefaults } from "@kaguya/modules";
import { KaguyaRuntime } from "@kaguya/runtime";
import { type CompiledPrompt, z } from "@kaguya/schema";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import { createHttpApplication } from "./app.js";
import { createInspectionService } from "./inspection.js";
import { situationViewSchema } from "@kaguya/schema";
import type { ServerConfig } from "./config.js";
import {
  createGroupLightModelRoutes,
  createRuntimeModelSelectionResolver,
  formatAccessUrl,
  InformationRuntimeStartupError,
  startKaguyaServer,
} from "./server.js";
import { createWebMessageGateway } from "./web-gateway.js";
import { registerWebUi } from "./web.js";
import { heavySettingsSchema } from "@kaguya/modules";
import {
  ensureDevelopmentPostgres,
  MANAGED_POSTGRES_IMAGE,
  MANAGED_POSTGRES_VOLUME,
} from "./postgres-development.js";

const chatModel = vi.fn((modelId: string) => ({ modelId }));

vi.mock("@ai-sdk/openai-compatible", () => ({
  createOpenAICompatible: vi.fn(() => ({ chatModel })),
}));

const gatewayToken = "test-gateway-token-12345";
const roots: string[] = [];
const durableWait = { timeout: 8_000, interval: 20 };
const runtimeResources: {
  database: Awaited<ReturnType<typeof createTestingDatabase>>;
  runtime?: KaguyaRuntime;
  app?: Awaited<ReturnType<typeof createHttpApplication>>;
  logger?: ReturnType<typeof createLogger>;
}[] = [];

afterEach(async () => {
  try {
    for (const resource of runtimeResources.splice(0).reverse()) {
      try {
        await resource.app?.close();
      } finally {
        try {
          await resource.runtime?.close();
        } finally {
          try {
            await resource.database.close();
          } finally {
            if (resource.logger) await closeLogger(resource.logger);
          }
        }
      }
    }
  } finally {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 15_000);

function tempWorkspaceRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "kaguya-server-composition-"));
  roots.push(root);
  return root;
}

function configurationFiles(rootDir: string): Record<string, string | null> {
  return Object.fromEntries(
    readdirSync(rootDir, { recursive: true, withFileTypes: true }).map(
      (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [
          relative(rootDir, path),
          entry.isDirectory() ? null : readFileSync(path, "utf8"),
        ];
      },
    ),
  );
}

async function bootstrapWithModules(
  rootDir: string,
): Promise<FileUserConfigManager> {
  const manager = await FileUserConfigManager.bootstrap({ rootDir });
  await loadModuleInstanceConfigs({
    rootDir,
    defaults: createFirstPartyModuleConfigDefaults(),
  });
  return manager;
}

async function enableNapCat(
  rootDir: string,
  settings: Record<string, unknown> = {},
): Promise<void> {
  const defaults = createFirstPartyModuleConfigDefaults();
  const configs = await loadModuleInstanceConfigs({ rootDir, defaults });
  const current = configs.find(
    (item) => item.definitionId === "adapter.napcat",
  )!;
  await writeModuleInstanceConfig(rootDir, {
    ...current,
    settings: { reconnectMs: 3000, ...settings },
  });
  await writeCordisModuleEnabled(rootDir, defaults, current.instanceId, true);
}

function config(workspaceRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 3000,
    gatewayToken,
    corsOrigins: [],
    trustProxy: false,
    rateLimitMax: 30,
    rateLimitWindowMs: 60_000,
    databaseUrl: "postgresql://kaguya@database.example:5432/kaguya",
    configRoot: join(workspaceRoot, "config"),
    development: false,
    webDistPath: join(workspaceRoot, "web"),
    logLevel: "silent",
    logFormat: "json",
    inboundAllowlist: [],
    outboundAllowlist: [],
    napcat: {
      enabled: false,
      adapterId: "napcat.qq.main",
      reconnectMs: 3000,
    },
  };
}

describe("unified server composition", () => {
  it("formats loopback access links including IPv6", () => {
    expect(
      formatAccessUrl({ host: "127.0.0.1", port: 3000, gatewayToken: "a b" }),
    ).toBe("Kaguya access URL: http://127.0.0.1:3000/#gatewayToken=a%20b");
    expect(
      formatAccessUrl({ host: "::1", port: 4100, gatewayToken: "token" }),
    ).toBe("Kaguya access URL: http://[::1]:4100/#gatewayToken=token");
  });
  it("sanitizes unknown and throwing Runtime startup error properties", () => {
    class DatabasePassword123 extends Error {}
    const named = new InformationRuntimeStartupError(
      new DatabasePassword123("runtime-password"),
    );
    const reflective = new Error("runtime-message-secret");
    Object.defineProperties(reflective, {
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

    const throwing = new InformationRuntimeStartupError(reflective);

    expect(named).toMatchObject({ failureType: "Error" });
    expect(throwing).toMatchObject({ failureType: "Error" });
    expect(JSON.stringify([named, throwing])).not.toMatch(
      /DatabasePassword123|password|getter-secret|message-secret/u,
    );
  });

  it("ingests Web messages through the shared Runtime as a platform adapter", async () => {
    const workspaceRoot = tempWorkspaceRoot();
    const database = await createTestingDatabase();
    const resources: (typeof runtimeResources)[number] = { database };
    runtimeResources.push(resources);
    const runtime = new KaguyaRuntime({
      database,
      ...createMessageComposition(undefined, {
        moduleConfigs: createFirstPartyModuleConfigDefaults("test"),
      }),
    });
    resources.runtime = runtime;
    runtime.registerTransport({
      adapterId: "web.ui.main",
      platform: "web",
      transport: {
        sendMessage: async (target) => ({
          ok: true,
          adapterId: "web.ui.main",
          platform: "web",
          target,
          platformMessageId: "web-delivery-1",
        }),
      },
    });
    await runtime.start();
    const rootLogger = createLogger({
      service: "kaguya-server-composition-test",
      level: "silent",
    });
    resources.logger = rootLogger;
    const receipts: Awaited<ReturnType<KaguyaRuntime["submit"]>>[] = [];
    const webGateway = createWebMessageGateway({
      adapterId: "web.ui.main",
      ingress: {
        submit: async (message) => {
          const receipt = await runtime.submit(message);
          receipts.push(receipt);
          return receipt;
        },
      },
      logger: rootLogger,
    });
    const app = await createHttpApplication({
      config: config(workspaceRoot),
      webGateway,
      inspection: createInspectionService({
        ledger: database.information,
        database,
        modules: () => runtime.inspectModules(),
        secrets: { gatewayToken },
      }),
    });
    resources.app = app;

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/messages",
      headers: {
        authorization: `Bearer ${gatewayToken}`,
        "x-request-id": "request-server-1",
      },
      payload: {
        text: "Hello from the browser",
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      data: { status: "accepted", requestId: "request-server-1" },
    });
    await vi.waitFor(() => expect(receipts).toHaveLength(1), durableWait);
    await vi.waitFor(
      async () =>
        expect((await database.information.reliable.health()).pending).toBe(0),
      durableWait,
    );
    const graph = await database.information.query({
      informationId: receipts[0]!.rootInformationId,
    });
    const inbound = graph.find(
      ({ kind }) => kind === "core.message.inbound.text",
    );
    expect(inbound).toMatchObject({
      payload: {
        text: "Hello from the browser",
        source: {
          platform: "web",
          adapterId: "web.ui.main",
          platformMessageId: "request-server-1",
          destination: { kind: "web" },
          senderId: "web",
        },
      },
    });
    expect(new Set(graph.map(({ kind }) => kind))).toEqual(
      new Set([
        "agent.attention.arousal.activity",
        "agent.lifecycle.state.recorded",
        "memory.identity.chat.scope.binding",
        "memory.identity.chat.scope.entity",
        "memory.identity.person.context.completed",
        "agent.attention.arousal.completed",
        "agent.attention.arousal.state.recorded",
        "agent.heartbeat.candidate",
        "agent.router.turn.claimed",
        "agent.router.turn.completed",
        "agent.router.turn.context.completed",
        "agent.router.conversation.context.frozen",
        "agent.router.memory.context.frozen",
        "agent.light.decision.completed",
        "agent.router.turn.started",
        "memory.identity.person.resolution",
        "core.message.inbound.text",
        "agent.router.message.intent.requested",
        "core.model.task.requested",
        "core.model.task.completed",
        "core.message.assistant.text",
        "core.message.assistant.authorized",
        "core.delivery.requested",
        "core.delivery.delivered",
        "core.delivery.started",
        "agent.situation.frozen",
        "agent.observation.completed.v1",
        "agent.observation.progress.v1",
      ]),
    );
    expect(
      graph.find(
        ({ kind, payload }) =>
          kind === "core.model.task.requested" &&
          payload.taskId === "agent.heavy.respond",
      )?.payload,
    ).toMatchObject({
      resolvedModel: {
        providerId: "kaguya-deterministic",
        modelId: "deterministic-heavy",
      },
    });
    const situationResponse = await app.inject({
      method: "GET",
      url: "/api/v1/inspection/situation",
      headers: { authorization: `Bearer ${gatewayToken}` },
    });
    expect(situationResponse.statusCode).toBe(200);
    const situation = situationViewSchema.parse(situationResponse.json().data);
    expect(situation.frames).toHaveLength(1);
    expect(
      situation.frames[0]!.current.evidence.map((item) => item.id),
    ).toContain(inbound!.informationId);
    expect(new Set(situation.steps.map((step) => step.tier))).toEqual(
      new Set(["light", "heavy"]),
    );
    for (const step of situation.steps) {
      expect(step).toMatchObject({
        frameId: situation.frames[0]!.id,
        sceneId: situation.frames[0]!.current.sceneId,
        phase: "completed",
        nativeAvailable: true,
      });
      const result = graph.find(
        (atom) =>
          atom.kind === "core.model.task.completed" &&
          atom.references.some(
            (ref) =>
              ref.relation === "core:status-of" &&
              ref.informationId === step.id,
          ),
      );
      expect(result?.payload.native).toMatchObject({ version: 1 });
      const request = graph.find((atom) => atom.informationId === step.id)!;
      if (step.tier === "heavy") {
        expect(
          (request.payload.messages as { role: string; content: string }[]).at(
            -1,
          ),
        ).toEqual({
          role: "user",
          content: (request.payload.prompt as { text: string }).text,
        });
      }
    }
    const frozenBeforeRead = graph.find(
      (atom) => atom.kind === "agent.situation.frozen",
    )!;
    expect(
      await database.information.get(frozenBeforeRead.informationId),
    ).toEqual(frozenBeforeRead);
    expect(JSON.stringify(graph)).not.toMatch(/traceId/u);
    // rawInformationId is a provenance link, not an adapter's raw payload.
    for (const atom of graph) {
      expect(atom.payload).not.toHaveProperty("raw");
      if (atom.payload.source)
        expect(atom.payload.source).not.toHaveProperty("raw");
    }
    // 数据库初始化和两次持久化等待有独立预算；资源清理由 afterEach 覆盖所有失败路径。
  }, 30_000);

  it("serves the Web UI, health, OpenAPI, and SPA fallback on one app", async () => {
    const workspaceRoot = tempWorkspaceRoot();
    const webDistPath = join(workspaceRoot, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya UI</main>");
    writeFileSync(join(webDistPath, "app.js"), "globalThis.kaguya = true;");
    const serverConfig = { ...config(workspaceRoot), webDistPath };
    const app = await createHttpApplication({ config: serverConfig });
    const webUi = await registerWebUi(app, serverConfig);

    const [root, asset, spa, health, openapi, missingApi] = await Promise.all([
      app.inject({ method: "GET", url: "/" }),
      app.inject({ method: "GET", url: "/app.js" }),
      app.inject({
        method: "GET",
        url: "/conversation/one",
        headers: { accept: "text/html" },
      }),
      app.inject({ method: "GET", url: "/healthz" }),
      app.inject({ method: "GET", url: "/api/v1/openapi.json" }),
      app.inject({
        method: "GET",
        url: "/api/missing",
        headers: { accept: "text/html" },
      }),
    ]);

    expect(root.body).toContain("Kaguya UI");
    expect(asset.body).toContain("globalThis.kaguya");
    expect(spa.body).toContain("Kaguya UI");
    expect(health.json()).toEqual({ status: "ok" });
    expect(openapi.statusCode).toBe(200);
    expect(openapi.json().paths).not.toHaveProperty("/api/v1/setup");
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/setup",
          headers: { authorization: `Bearer ${gatewayToken}` },
        })
      ).statusCode,
    ).toBe(404);
    expect(missingApi.statusCode).toBe(404);
    expect(missingApi.json()).toMatchObject({ error: { code: "not_found" } });

    await app.close();
    await webUi.close();
  });

  it("keeps API and health routes ahead of Vite middleware in development", async () => {
    const workspaceRoot = tempWorkspaceRoot();
    const serverConfig = { ...config(workspaceRoot), development: true };
    const app = await createHttpApplication({ config: serverConfig });
    const webUi = await registerWebUi(app, serverConfig);

    const health = await app.inject({ method: "GET", url: "/healthz" });
    const openapi = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
    });
    const root = await app.inject({ method: "GET", url: "/" });

    expect(health.headers["content-type"]).toContain("application/json");
    expect(health.json()).toEqual({ status: "ok" });
    expect(openapi.headers["content-type"]).toContain("application/json");
    expect(openapi.json()).toMatchObject({
      paths: { "/api/v1/messages": expect.any(Object) },
    });
    expect(root.headers["content-type"]).toContain("text/html");
    expect(root.body).toContain("/@vite/client");

    await app.close();
    await webUi.close();
  });

  it("keeps unrecoverable management creation on the startup fatal-and-close path", async () => {
    const workspaceRoot = tempWorkspaceRoot();
    const configRoot = join(workspaceRoot, "config");
    mkdirSync(configRoot, { recursive: true });
    const indexPath = join(configRoot, "index.json");
    const invalidIndex = JSON.stringify({ version: 2 });
    writeFileSync(indexPath, invalidIndex);

    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    const createLoggerSpy = vi
      .spyOn(await import("@kaguya/logger"), "createLogger")
      .mockReturnValue(rootLogger);
    const closeLoggerSpy = vi.spyOn(
      await import("@kaguya/logger"),
      "closeLogger",
    );

    const error = await startKaguyaServer({
      ...config(workspaceRoot),
      configRoot,
      webDistPath: join(workspaceRoot, "web"),
    }).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ code: "CONFIG_CORRUPT_STORE" });
    expect(readFileSync(indexPath, "utf8")).toBe(invalidIndex);
    expect(readdirSync(configRoot)).toEqual(["index.json"]);
    expect(createLoggerSpy).toHaveBeenCalledTimes(1);
    expect(closeLoggerSpy).toHaveBeenCalledWith(rootLogger);
    expect(stream.logs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "server.start.failed",
          level: "fatal",
          phase: "configuration",
          errorType: "ConfigError",
          errorCode: "CONFIG_CORRUPT_STORE",
        }),
        expect.objectContaining({ event: "server.stopping", level: "info" }),
        expect.objectContaining({ event: "server.stopped", level: "info" }),
      ]),
    );

    createLoggerSpy.mockRestore();
    closeLoggerSpy.mockRestore();
    await closeLogger(rootLogger);
  });

  it.each(["empty root", "PostgreSQL-prepared Registry"])(
    "initializes absent module stores after an %s without replacing existing configuration",
    async (initialState) => {
      const workspaceRoot = tempWorkspaceRoot();
      const serverConfig = { ...config(workspaceRoot), port: 0 };
      const rootDir = serverConfig.configRoot;
      mkdirSync(serverConfig.webDistPath, { recursive: true });
      writeFileSync(
        join(serverConfig.webDistPath, "index.html"),
        "<main>Kaguya</main>",
      );
      let profileFiles: Record<string, string | null> | undefined;
      if (initialState === "PostgreSQL-prepared Registry") {
        await ensureDevelopmentPostgres({
          configRoot: rootDir,
          dependencies: {
            runCommand: async (_command, args) => ({
              exitCode: 0,
              stdout:
                args[1] === "inspect"
                  ? [
                      MANAGED_POSTGRES_IMAGE,
                      "17",
                      "running",
                      "127.0.0.1",
                      "5432",
                      MANAGED_POSTGRES_VOLUME,
                    ].join("\t")
                  : "ready",
            }),
            checkDatabase: async () => undefined,
          },
        });
        expect(readdirSync(rootDir).sort()).toEqual(["index.json", "profiles"]);
        profileFiles = configurationFiles(rootDir);
      }
      const connect = vi
        .spyOn(KaguyaDatabase, "connect")
        .mockImplementation(async () => createTestingDatabase());
      const server = await startKaguyaServer(serverConfig);
      try {
        expect((await server.app.inject("/healthz")).statusCode).toBe(200);
        expect(server.adapterHost.status().runtime).toMatchObject({
          ingress: "runtime_unavailable",
          reason: "configuration_not_ready",
        });
      } finally {
        await server.close();
      }
      const defaults = createFirstPartyModuleConfigDefaults();
      const configs = await loadModuleInstanceConfigs({
        rootDir,
        defaults,
        initialize: false,
      });
      expect(configs).toHaveLength(defaults.length);
      if (profileFiles)
        expect(configurationFiles(rootDir)).toMatchObject(profileFiles);

      const expression = configs.find(
        (item) => item.definitionId === "plugin.qq-expression",
      )!;
      await writeModuleInstanceConfig(rootDir, {
        ...expression,
        settings: { ...expression.settings, cooldownSeconds: 900 },
      });
      await writeCordisModuleEnabled(
        rootDir,
        defaults,
        expression.instanceId,
        true,
      );
      const saved = configurationFiles(rootDir);
      const restarted = await startKaguyaServer(serverConfig);
      try {
        expect((await restarted.app.inject("/healthz")).statusCode).toBe(200);
        expect(configurationFiles(rootDir)).toEqual(saved);
        expect(connect).toHaveBeenCalledTimes(2);
      } finally {
        await restarted.close();
      }
    },
    20_000,
  );

  it.each(["pre-continuity", "pre-lifecycle"])(
    "starts with %s configuration and preserves existing settings across restart",
    async (version) => {
      const workspaceRoot = tempWorkspaceRoot();
      const serverConfig = { ...config(workspaceRoot), port: 0 };
      const rootDir = serverConfig.configRoot;
      await FileUserConfigManager.bootstrap({ rootDir });
      const defaults = createFirstPartyModuleConfigDefaults();
      let previousDefaults = defaults.filter(
        (item) => item.definitionId !== "agent.continuity",
      );
      if (version === "pre-lifecycle") {
        previousDefaults = [
          ...previousDefaults.filter(
            (item) => item.definitionId !== "agent.lifecycle",
          ),
          {
            version: 1,
            instanceId: "attention-arousal.default",
            definitionId: "agent.attention.arousal",
            enabled: true,
            settings: { idleSleepAfterMs: 240000 },
          },
          {
            version: 1,
            instanceId: "heartbeat.default",
            definitionId: "agent.heartbeat.short",
            enabled: true,
            settings: { interruptQuietMs: 1500 },
          },
        ];
      }
      await loadModuleInstanceConfigs({ rootDir, defaults: previousDefaults });
      const saved = configurationFiles(rootDir);
      mkdirSync(serverConfig.webDistPath, { recursive: true });
      writeFileSync(
        join(serverConfig.webDistPath, "index.html"),
        "<main>Kaguya</main>",
      );
      vi.spyOn(KaguyaDatabase, "connect").mockImplementation(async () =>
        createTestingDatabase(),
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const server = await startKaguyaServer(serverConfig);
        try {
          expect((await server.app.inject("/healthz")).statusCode).toBe(200);
          const configs = await loadModuleInstanceConfigs({
            rootDir,
            defaults,
            initialize: false,
          });
          expect(
            configs.find((item) => item.definitionId === "agent.continuity"),
          ).toMatchObject({ enabled: false, settings: {} });
          const current = configurationFiles(rootDir);
          for (const [path, contents] of Object.entries(saved)) {
            if (
              path !== "cordis.yml" &&
              !path.includes("attention-arousal.default") &&
              !path.includes("heartbeat.default")
            )
              expect(current[path]).toEqual(contents);
          }
          if (version === "pre-lifecycle")
            expect(
              configs.find((item) => item.definitionId === "agent.lifecycle")!
                .settings,
            ).toMatchObject({
              sleep: { idleSleepAfterMs: 240000 },
              observation: { interruptQuietMs: 1500 },
            });
        } finally {
          await server.close();
        }
      }
    },
    20_000,
  );

  it.each([
    "missing tree",
    "missing modules",
    "invalid tree",
    "invalid module",
  ])(
    "rejects %s on startup without repairing existing configuration",
    async (damage) => {
      const workspaceRoot = tempWorkspaceRoot();
      const serverConfig = config(workspaceRoot);
      const rootDir = serverConfig.configRoot;
      await bootstrapWithModules(rootDir);
      const treePath = join(rootDir, "cordis.yml");
      if (damage === "missing tree") unlinkSync(treePath);
      else if (damage === "missing modules")
        rmSync(join(rootDir, "modules"), { recursive: true });
      else if (damage === "invalid tree")
        writeFileSync(treePath, "plugins: []\n");
      else
        writeFileSync(
          join(rootDir, "modules", "heavy.default", "config.json"),
          JSON.stringify({ version: 2 }),
        );
      const saved = configurationFiles(rootDir);
      const connect = vi.spyOn(KaguyaDatabase, "connect");

      await expect(startKaguyaServer(serverConfig)).rejects.toMatchObject({
        code: "CONFIG_CORRUPT_STORE",
      });

      expect(configurationFiles(rootDir)).toEqual(saved);
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("connects the information database once and redacts credentials from startup errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-database-startup-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    const selectedProfileId = manager.getSelectedProfileId();
    await manager.replaceProfile(
      selectedProfileId,
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(selectedProfileId, []);
    const databaseUrl =
      "postgresql://ledger:database-password@127.0.0.1:5432/kaguya";
    const connect = vi
      .spyOn(KaguyaDatabase, "connect")
      .mockRejectedValueOnce(new Error(`connection failed: ${databaseUrl}`));
    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    const createLoggerSpy = vi
      .spyOn(await import("@kaguya/logger"), "createLogger")
      .mockReturnValue(rootLogger);

    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
    const server = await startKaguyaServer({
      ...config(join(root, "database")),
      webDistPath,
      configRoot: root,
      databaseUrl,
      port: 0,
    });

    expect(connect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledWith({ connectionString: databaseUrl });
    expect(server.runtime).toBeUndefined();
    expect(server.adapterHost.status().runtime).toEqual({
      ingress: "runtime_unavailable",
      reason: "database_unavailable",
    });
    expect((await server.app.inject("/healthz")).statusCode).toBe(200);
    await server.close();
    const serialized = JSON.stringify(stream.logs());
    expect(serialized).toContain('"reason":"database_unavailable"');
    expect(serialized).toContain('"phase":"database"');
    expect(serialized).not.toContain(databaseUrl);
    expect(serialized).not.toContain("database-password");

    connect.mockRestore();
    createLoggerSpy.mockRestore();
    await closeLogger(rootLogger);
  });

  it("redacts credentials when the first database I/O fails during Runtime startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-database-prepare-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    const selectedProfileId = manager.getSelectedProfileId();
    await manager.replaceProfile(
      selectedProfileId,
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(selectedProfileId, []);
    const databaseUrl =
      "postgresql://ledger:runtime-start-password@127.0.0.1:5432/kaguya";
    const database = await createTestingDatabase();
    const prepareSchema = vi
      .spyOn(database, "prepareSchema")
      .mockRejectedValueOnce(
        new Error(`authentication failed: ${databaseUrl}`),
      );
    const close = vi.spyOn(database, "close");
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    vi.spyOn(await import("@kaguya/logger"), "createLogger").mockReturnValue(
      rootLogger,
    );

    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
    const server = await startKaguyaServer({
      ...config(join(root, "database")),
      webDistPath,
      configRoot: root,
      databaseUrl,
      port: 0,
    });

    expect(prepareSchema).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(server.runtime).toBeUndefined();
    expect(server.adapterHost.status().runtime.reason).toBe(
      "database_unavailable",
    );
    expect((await server.app.inject("/healthz")).statusCode).toBe(200);
    await server.close();
    const serialized = JSON.stringify(stream.logs());
    expect(serialized).toContain('"phase":"database"');
    expect(serialized).not.toContain(databaseUrl);
    expect(serialized).not.toContain("runtime-start-password");

    await closeLogger(rootLogger);
  });

  it("treats an incompatible database schema as fatal before listening", async () => {
    const root = tempWorkspaceRoot();
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      manager.getSelectedProfileId(),
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    const database = await createTestingDatabase();
    vi.spyOn(database, "prepareSchema").mockRejectedValueOnce(
      new UnsupportedDatabaseSchemaError(),
    );
    const close = vi.spyOn(database, "close");
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);

    await expect(
      startKaguyaServer({
        ...config(root),
        configRoot: root,
        port: 0,
      }),
    ).rejects.toBeInstanceOf(UnsupportedDatabaseSchemaError);
    expect(close).toHaveBeenCalledOnce();
  });

  it("classifies non-database Runtime startup failures without leaking their details", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-runtime-startup-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    const selectedProfileId = manager.getSelectedProfileId();
    await manager.replaceProfile(
      selectedProfileId,
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(selectedProfileId, []);
    const database = await createTestingDatabase();
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    const secret = "postgresql://module:module-secret@db.internal/kaguya";
    vi.spyOn(KaguyaRuntime.prototype, "start").mockRejectedValueOnce(
      new Error(`module initialization failed: ${secret}`),
    );
    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    vi.spyOn(await import("@kaguya/logger"), "createLogger").mockReturnValue(
      rootLogger,
    );

    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
    const server = await startKaguyaServer({
      ...config(join(root, "database")),
      webDistPath,
      configRoot: root,
      port: 0,
    });

    expect(server.runtime).toBeUndefined();
    expect(server.adapterHost.status().runtime.reason).toBe(
      "runtime_start_failed",
    );
    expect((await server.app.inject("/healthz")).statusCode).toBe(200);
    await server.close();
    const serialized = JSON.stringify(stream.logs());
    expect(serialized).toContain('"phase":"runtime"');
    expect(serialized).not.toContain("module-secret");
    expect(serialized).not.toContain("postgresql://");
    await closeLogger(rootLogger);
  });

  it("resolves the globally selected profile exactly once during startup", async () => {
    const root = mkdtempSync(
      join(tmpdir(), "kaguya-selected-profile-startup-"),
    );
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    const selectedProfileId = manager.getSelectedProfileId();
    await manager.replaceProfile(
      selectedProfileId,
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(selectedProfileId, []);
    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya UI</main>");
    const database = await createTestingDatabase();
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    const rootLogger = createLogger({
      service: "kaguya-server-composition-test",
      level: "silent",
    });
    vi.spyOn(await import("@kaguya/logger"), "createLogger").mockReturnValue(
      rootLogger,
    );
    const selectedProfileReads = vi.spyOn(
      FileUserConfigManager.prototype,
      "getSelectedProfileId",
    );

    const server = await startKaguyaServer({
      ...config(join(root, "database")),
      configRoot: root,
      webDistPath,
      port: 0,
    });

    expect(selectedProfileReads).toHaveBeenCalledOnce();
    await server.close();
  }, 20_000);

  it.each([
    { databaseFails: false, invalidGroup: false },
    { databaseFails: true, invalidGroup: false },
    { databaseFails: false, invalidGroup: true },
  ])(
    "checks the database independently when AI is incomplete (database failure $databaseFails, invalid group override $invalidGroup)",
    async ({ databaseFails, invalidGroup }) => {
      const root = tempWorkspaceRoot();
      const manager = await bootstrapWithModules(root);
      if (invalidGroup) {
        const settings = readyProfileSettings("light", "heavy");
        const modelTiers = settings.ai.modelTiers;
        const invalid = {
          ...settings,
          ai: {
            ...settings.ai,
            modelTiers: {
              ...modelTiers,
              light: { ...modelTiers.light, groupModelId: "undeclared" },
            },
          },
        };
        await manager.replaceProfile(
          manager.getSelectedProfileId(),
          readyProfileReplacement("default", invalid),
        );
      }
      const webDistPath = join(root, "web");
      mkdirSync(webDistPath, { recursive: true });
      writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
      const database = await createTestingDatabase();
      const prepareSchema = vi.spyOn(database, "prepareSchema");
      if (databaseFails)
        prepareSchema.mockRejectedValueOnce(new Error("database-secret"));
      const connect = vi
        .spyOn(KaguyaDatabase, "connect")
        .mockResolvedValueOnce(database);
      const startRuntime = vi.spyOn(KaguyaRuntime.prototype, "start");
      const { NapCatConnectionSupervisor } = await import("./napcat.js");
      const startAdapter = vi
        .spyOn(NapCatConnectionSupervisor.prototype, "start")
        .mockResolvedValue();
      await enableNapCat(root, { wsUrl: "ws://localhost:3001" });
      const serverConfig = config(root);
      const server = await startKaguyaServer({
        ...serverConfig,
        configRoot: root,
        webDistPath,
        port: 0,
      });
      try {
        expect(connect).toHaveBeenCalledOnce();
        expect(prepareSchema).toHaveBeenCalledOnce();
        expect(startRuntime).not.toHaveBeenCalled();
        expect(startAdapter).toHaveBeenCalledOnce();
        expect(server.adapterHost.status()).toMatchObject({
          adapterHostState: "running",
          runtime: {
            ingress: "runtime_unavailable",
            reason: "configuration_not_ready",
          },
        });
        expect(
          server.adapterHost
            .status()
            .adapters.every((adapter) => adapter.lifecycle === "running"),
        ).toBe(true);
        expect((await server.app.inject("/healthz")).statusCode).toBe(200);
      } finally {
        await server.close();
      }
    },
  );

  it("keeps Runtime and Web running with invalid NapCat configuration and drains after stopping ingress", async () => {
    const root = tempWorkspaceRoot();
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      "default",
      readyProfileReplacement(
        "default",
        readyProfileSettings("light", "heavy"),
      ),
    );
    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
    const database = await createTestingDatabase();
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    await enableNapCat(root);
    const serverConfig = config(root);
    const server = await startKaguyaServer({
      ...serverConfig,
      configRoot: root,
      webDistPath,
      port: 0,
    });
    expect(server.runtime).toBeDefined();
    expect(server.adapterHost.status().adapters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "napcat", lifecycle: "failed" }),
        expect.objectContaining({
          type: "web",
          lifecycle: "running",
          ingress: "ready",
        }),
      ]),
    );
    const order: string[] = [];
    const closeRuntime = server.runtime!.close.bind(server.runtime);
    vi.spyOn(server.runtime!, "close").mockImplementation(async () => {
      expect(server.adapterHost.status().runtime.ingress).toBe("stopping");
      expect(
        server.adapterHost.status().adapters.find((a) => a.type === "web")
          ?.lifecycle,
      ).toBe("stopped");
      order.push("runtime");
      await closeRuntime();
    });
    const closeDatabase = database.close.bind(database);
    vi.spyOn(database, "close").mockImplementation(async () => {
      order.push("database");
      await closeDatabase();
    });
    await server.close();
    expect(order).toEqual(["runtime", "database"]);
  });

  it("retains failed cleanup resources for the final shutdown attempt", async () => {
    const root = tempWorkspaceRoot();
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      "default",
      readyProfileReplacement(
        "default",
        readyProfileSettings("light", "heavy"),
      ),
    );
    const database = await createTestingDatabase();
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    vi.spyOn(KaguyaRuntime.prototype, "start").mockRejectedValueOnce(
      new Error("runtime failed"),
    );
    const runtimeClose = vi
      .spyOn(KaguyaRuntime.prototype, "close")
      .mockRejectedValueOnce(new Error("runtime cleanup failed"));
    const databaseClose = vi
      .spyOn(database, "close")
      .mockRejectedValueOnce(new Error("database cleanup failed"));
    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    vi.spyOn(await import("@kaguya/logger"), "createLogger").mockReturnValue(
      rootLogger,
    );
    // Missing static assets deliberately fail HTTP preparation before any socket binding.
    await expect(
      startKaguyaServer({ ...config(root), configRoot: root, port: 0 }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(runtimeClose).toHaveBeenCalledTimes(2);
    expect(databaseClose).toHaveBeenCalledTimes(2);
    expect(stream.logs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "server.start.failed",
          phase: "web_ui",
          errorCode: "ENOENT",
        }),
      ]),
    );
  });

  it("classifies an occupied HTTP port as a listen failure", async () => {
    const root = tempWorkspaceRoot();
    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
    const blocker = createNetServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const address = blocker.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("Expected a loopback TCP address");
    }
    const database = await createTestingDatabase();
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    vi.spyOn(await import("@kaguya/logger"), "createLogger").mockReturnValue(
      rootLogger,
    );

    try {
      await expect(
        startKaguyaServer({
          ...config(root),
          webDistPath,
          port: address.port,
        }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(stream.logs()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "server.start.failed",
            phase: "listen",
            errorCode: "EADDRINUSE",
          }),
        ]),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        blocker.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("classifies a platform adapter startup failure", async () => {
    const root = tempWorkspaceRoot();
    const webDistPath = join(root, "web");
    mkdirSync(webDistPath, { recursive: true });
    writeFileSync(join(webDistPath, "index.html"), "<main>Kaguya</main>");
    const database = await createTestingDatabase();
    vi.spyOn(KaguyaDatabase, "connect").mockResolvedValueOnce(database);
    const { NapCatConnectionSupervisor } = await import("./napcat.js");
    vi.spyOn(
      NapCatConnectionSupervisor.prototype,
      "start",
    ).mockRejectedValueOnce(
      Object.assign(new Error("adapter-token-secret"), {
        code: "ADAPTER_FAILED",
      }),
    );
    const stream = new LogStream();
    const rootLogger = createLogger({ service: "kaguya-server-test", stream });
    vi.spyOn(await import("@kaguya/logger"), "createLogger").mockReturnValue(
      rootLogger,
    );
    const serverConfig = config(root);
    await enableNapCat(serverConfig.configRoot, {
      wsUrl: "ws://127.0.0.1:3001",
    });

    const server = await startKaguyaServer({
      ...serverConfig,
      webDistPath,
      port: 0,
    });
    expect(server.adapterHost.status().adapters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          adapterId: serverConfig.napcat.adapterId,
          lifecycle: "failed",
          errorType: "start_failed",
        }),
      ]),
    );
    await server.close();
    const serialized = JSON.stringify(stream.logs());
    expect(serialized).toContain('"phase":"adapter_start"');
    expect(serialized).not.toContain("adapter-token-secret");
  });

  it("group override is optional, inherits Light settings and freezes the selected model", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-group-light-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      manager.getSelectedProfileId(),
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    const profile = await selectedProfile(manager);
    expect(createGroupLightModelRoutes(profile)).toEqual([]);
    const light = profile.ai.modelTiers!.light;
    light.generation = { timeoutMs: 7_000, reasoning: "none" };
    light.groupModelId = "group-model";
    profile.ai.providers[0]!.models.push("group-model");
    const [route] = createGroupLightModelRoutes(profile);
    expect(route).toMatchObject({
      definitionId: "agent.router",
      taskId: "agent.light.decide",
      tier: "light",
      routeId: "agent.router.group-light",
    });
    const original = createRuntimeModelSelectionResolver(profile);
    expect(original({ modelTier: "light" }).modelId).toBe("default-light");
    expect(original({ modelTier: "heavy" }).modelId).toBe("default-heavy");
    delete light.groupModelId;
    expect(route!.resolve()).toMatchObject({
      providerId: "provider-1",
      modelId: "group-model",
      model: { modelId: "group-model" },
      generationOptions: original({ modelTier: "light" }).generationOptions,
    });
    expect(createGroupLightModelRoutes(profile)).toEqual([]);
  });

  it("creates a heavy/light resolver from frozen profile configuration", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-profile-resolver-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      manager.getSelectedProfileId(),
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(
      manager.getSelectedProfileId(),
      [],
    );
    await manager.createProfile("incomplete");

    const resolver = createRuntimeModelSelectionResolver(
      await selectedProfile(manager),
    );

    expect(resolver({ modelTier: "light" })).toEqual({
      providerId: "provider-1",
      modelId: "default-light",
      model: { modelId: "default-light" },
      generationOptions: { structuredOutputMode: "json" },
      configuration: {
        adapter: "@ai-sdk/openai-compatible",
        protocol: "chat-completions",
        endpoint: "https://llm.example/v1",
        revision: "1",
      },
    });
    expect(resolver({ modelTier: "heavy" })).toEqual({
      providerId: "provider-1",
      modelId: "default-heavy",
      model: { modelId: "default-heavy" },
      generationOptions: { structuredOutputMode: "json" },
      configuration: {
        adapter: "@ai-sdk/openai-compatible",
        protocol: "chat-completions",
        endpoint: "https://llm.example/v1",
        revision: "1",
      },
    });
    expect(chatModel).toHaveBeenCalledWith("default-light");
    expect(chatModel).toHaveBeenCalledWith("default-heavy");
  });

  it("freezes the selected profile even if the registry selection changes later", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-profile-resolver-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      manager.getSelectedProfileId(),
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(
      manager.getSelectedProfileId(),
      [],
    );
    const selected = await manager.createProfile("selected");
    await manager.replaceProfile(
      selected.id,
      readyProfileReplacement(
        selected.name,
        readyProfileSettings("selected-light", "selected-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(selected.id, []);
    await manager.selectProfile(selected.id);

    const resolver = createRuntimeModelSelectionResolver(
      await selectedProfile(manager),
    );
    await manager.selectProfile("default");

    expect(resolver({ modelTier: "light" })).toEqual({
      providerId: "provider-1",
      modelId: "selected-light",
      model: { modelId: "selected-light" },
      generationOptions: { structuredOutputMode: "json" },
      configuration: {
        adapter: "@ai-sdk/openai-compatible",
        protocol: "chat-completions",
        endpoint: "https://llm.example/v1",
        revision: "1",
      },
    });
    expect(resolver({ modelTier: "heavy" })).toEqual({
      providerId: "provider-1",
      modelId: "selected-heavy",
      model: { modelId: "selected-heavy" },
      generationOptions: { structuredOutputMode: "json" },
      configuration: {
        adapter: "@ai-sdk/openai-compatible",
        protocol: "chat-completions",
        endpoint: "https://llm.example/v1",
        revision: "1",
      },
    });
    expect(chatModel).toHaveBeenCalledWith("selected-light");
    expect(chatModel).toHaveBeenCalledWith("selected-heavy");
  });

  it.each([
    { supportsStructuredOutputs: undefined, structuredOutputMode: "json" },
    { supportsStructuredOutputs: false, structuredOutputMode: "json" },
    { supportsStructuredOutputs: true, structuredOutputMode: "schema" },
  ] as const)(
    "routes structured output with declared support $supportsStructuredOutputs",
    async ({ supportsStructuredOutputs, structuredOutputMode }) => {
      const root = mkdtempSync(join(tmpdir(), "kaguya-profile-resolver-"));
      roots.push(root);
      const manager = await bootstrapWithModules(root);
      await manager.replaceProfile(manager.getSelectedProfileId(), {
        name: "default",
        acknowledgedWarnings: [],
        identity: {
          timeZone: "Asia/Shanghai",
        },
        ai: {
          defaultProviderId: "provider-1",
          modelTiers: {
            light: {
              providerId: "provider-1",
              modelId: "light-model",
              generation: {
                reasoning: "minimal",
                timeoutMs: 120_000,
              },
              recommendedDurationMs: 2_000,
            },
            heavy: {
              providerId: "provider-1",
              modelId: "heavy-model",
              generation: { reasoning: "high" },
              recommendedDurationMs: 8_000,
            },
          },
          providers: [
            {
              id: "provider-1",
              type: "openai-compatible",
              enabled: true,
              apiKey: "provider-key",
              baseUrl: "https://llm.example/v1",
              models: ["light-model", "heavy-model"],
              settings:
                supportsStructuredOutputs === undefined
                  ? {}
                  : { supportsStructuredOutputs },
            },
          ],
        },
      });
      await manager.acknowledgeConfigurationWarnings(
        manager.getSelectedProfileId(),
        [],
      );

      vi.mocked(createOpenAICompatible).mockClear();
      const resolver = createRuntimeModelSelectionResolver(
        await selectedProfile(manager),
      );

      const providerOptions = vi.mocked(createOpenAICompatible).mock
        .calls[0]?.[0];
      expect(providerOptions?.supportsStructuredOutputs).toBe(
        supportsStructuredOutputs,
      );
      if (supportsStructuredOutputs === undefined) {
        expect(providerOptions).not.toHaveProperty("supportsStructuredOutputs");
      }
      expect(resolver({ modelTier: "light" })).toMatchObject({
        generationOptions: {
          structuredOutputMode,
          reasoning: "minimal",
          timeoutMs: 120_000,
          recommendedDurationMs: 2_000,
        },
      });
      expect(resolver({ modelTier: "heavy" })).toMatchObject({
        generationOptions: {
          structuredOutputMode,
          reasoning: "high",
          recommendedDurationMs: 8_000,
        },
      });
    },
  );

  it("uses the selected tier provider capability without inheriting the default provider capability", async () => {
    const root = tempWorkspaceRoot();
    const manager = await bootstrapWithModules(root);
    const settings = readyProfileSettings("light-model", "heavy-model");
    await manager.replaceProfile(manager.getSelectedProfileId(), {
      ...readyProfileReplacement("default", settings),
      ai: {
        ...settings.ai,
        modelTiers: {
          light: settings.ai.modelTiers.light,
          heavy: { providerId: "provider-2", modelId: "heavy-model" },
        },
        providers: [
          {
            ...settings.ai.providers[0]!,
            settings: { supportsStructuredOutputs: true },
          },
          {
            ...settings.ai.providers[0]!,
            id: "provider-2",
            settings: { supportsStructuredOutputs: false },
          },
        ],
      },
    });
    await manager.acknowledgeConfigurationWarnings(
      manager.getSelectedProfileId(),
      [],
    );
    const resolver = createRuntimeModelSelectionResolver(
      await selectedProfile(manager),
    );

    expect(resolver({ modelTier: "light" })).toMatchObject({
      providerId: "provider-1",
      generationOptions: { structuredOutputMode: "schema" },
    });
    expect(resolver({ modelTier: "heavy" })).toMatchObject({
      providerId: "provider-2",
      generationOptions: { structuredOutputMode: "json" },
      configuration: {
        adapter: "@ai-sdk/openai-compatible",
        protocol: "chat-completions",
        endpoint: "https://llm.example/v1",
        revision: "1",
      },
    });
  });

  it("rejects an incomplete selected profile before creating provider clients", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-incomplete-profile-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    vi.mocked(createOpenAICompatible).mockClear();
    const profile = await manager.getProfile(manager.getSelectedProfileId());

    expect(() => createRuntimeModelSelectionResolver(profile)).toThrow(
      "Configuration is incomplete",
    );
    expect(createOpenAICompatible).not.toHaveBeenCalled();
  });

  it("rejects profile overrides at the module boundary and resolver call site", async () => {
    const root = mkdtempSync(join(tmpdir(), "kaguya-profile-resolver-"));
    roots.push(root);
    const manager = await bootstrapWithModules(root);
    await manager.replaceProfile(
      manager.getSelectedProfileId(),
      readyProfileReplacement(
        "default",
        readyProfileSettings("default-light", "default-heavy"),
      ),
    );
    await manager.acknowledgeConfigurationWarnings(
      manager.getSelectedProfileId(),
      [],
    );
    const resolver: RuntimeModelSelectionResolver =
      createRuntimeModelSelectionResolver(await selectedProfile(manager));

    expect(
      heavySettingsSchema.safeParse({
        profileId: "profile-override",
        modelTier: "light",
      }).success,
    ).toBe(false);
    const invalidSelection: Parameters<RuntimeModelSelectionResolver>[0] = {
      // @ts-expect-error Runtime selections are tier-only and cannot carry a profile override.
      profileId: "profile-override",
      modelTier: "light",
    };
    expect(invalidSelection.modelTier).toBe("light");
    expect(resolver({ modelTier: "light" })).toEqual({
      providerId: "provider-1",
      modelId: "default-light",
      model: { modelId: "default-light" },
      generationOptions: { structuredOutputMode: "json" },
      configuration: {
        adapter: "@ai-sdk/openai-compatible",
        protocol: "chat-completions",
        endpoint: "https://llm.example/v1",
        revision: "1",
      },
    });
    expect(chatModel).toHaveBeenCalledWith("default-light");
  });

  it("routes the same model id through its provider identity without losing audit metadata", async () => {
    const models = {
      light: createRepeatingDeterministicModel({ text: "from-provider-one" }),
      heavy: createRepeatingDeterministicModel({ text: "from-provider-two" }),
    };
    const composition = createMessageComposition(
      ({ modelTier }) => ({
        providerId: modelTier === "light" ? "provider-one" : "provider-two",
        modelId: "shared-model",
        model: models[modelTier],
      }),
      { moduleConfigs: createFirstPartyModuleConfigDefaults("test") },
    );
    const prompt: CompiledPrompt = {
      kind: "message",
      text: "hello",
      templateId: "test.message.v1",
      templates: [{ name: "main", content: "hello" }],
      variables: [],
    };
    const outputSchema = z.object({ text: z.string() }).strict();
    let ready = 0;
    let release!: () => void;
    const bothResolved = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = async (tier: "light" | "heavy") => {
      const identity = composition.modelTask.resolveModel({ tier });
      ready += 1;
      if (ready === 2) release();
      await bothResolved;
      const generation = await composition.modelTask.client.generate({
        modelId: identity.modelId,
        prompt,
        outputMode: "object",
        outputSchema,
      });
      return { identity, output: generation.output };
    };

    await expect(Promise.all([run("light"), run("heavy")])).resolves.toEqual([
      {
        identity: { providerId: "provider-one", modelId: "shared-model" },
        output: { text: "from-provider-one" },
      },
      {
        identity: { providerId: "provider-two", modelId: "shared-model" },
        output: { text: "from-provider-two" },
      },
    ]);
  });

  it("freezes one generation snapshot for its digest and dispatch even when the resolver reuses mutable options", async () => {
    const model = createRepeatingDeterministicModel({ text: "done" });
    const dispatch = vi.spyOn(model, "doGenerate");
    const shared = {
      reasoning: "low" as "low" | "high",
      recommendedDurationMs: 1000,
    };
    const composition = createMessageComposition(
      () => ({
        providerId: "same",
        modelId: "same",
        model,
        generationOptions: shared,
        configuration: {
          adapter: "synthetic",
          protocol: "local",
          endpoint: "local",
          revision: "1",
        },
      }),
      { moduleConfigs: createFirstPartyModuleConfigDefaults("test") },
    );
    const first = composition.modelTask.resolveModel({ tier: "heavy" });
    shared.reasoning = "high";
    shared.recommendedDurationMs = 2;
    const result = await composition.modelTask.client.generate({
      modelId: "same",
      outputMode: "text",
      outputSchema: z.string(),
      messages: [{ role: "user", content: "synthetic" }],
    });
    expect((dispatch.mock.calls[0]![0] as any).reasoning).toBe("low");
    expect(result.recommendedDurationMs).toBe(1000);
    expect(
      composition.modelTask.resolveModel({ tier: "heavy" }).configurationDigest,
    ).not.toBe(first.configurationDigest);
  });

  it("keeps concurrent routes with identical provider/model ids bound to their own model objects and configuration", async () => {
    const make = (text: string) => ({
      providerId: "same",
      modelId: "same",
      model: createRepeatingDeterministicModel({ text }),
      configuration: {
        adapter: "synthetic",
        protocol: "local",
        endpoint: "local",
        revision: text,
      },
    });
    const a = make("a"),
      b = make("b");
    const composition = createMessageComposition(() => a, {
      moduleConfigs: createFirstPartyModuleConfigDefaults("test"),
      nativeTaskModels: [a, b].map((model, i) => ({
        definitionId: "agent.heavy",
        taskId: "task",
        routeId: String(i),
        tier: "heavy",
        resolve: () => model,
      })),
    });
    const run = async (routeId: string) => {
      const identity = composition.modelTask.resolveModel({
        tier: "heavy",
        routeId,
      });
      await Promise.resolve();
      const generation = await composition.modelTask.client.generate({
        modelId: identity.modelId,
        messages: [{ role: "user", content: "synthetic" }],
        outputMode: "object",
        outputSchema: z.object({ text: z.string() }),
      });
      return { identity, output: generation.output };
    };
    const results = await Promise.all([run("0"), run("1")]);
    expect(results.map((r) => r.output)).toEqual([
      { text: "a" },
      { text: "b" },
    ]);
    expect(results[0]!.identity.configurationDigest).not.toBe(
      results[1]!.identity.configurationDigest,
    );
  });

  it("isolates an explicitly approved GUI task model from the ordinary Heavy model", async () => {
    const chat = createRepeatingDeterministicModel({ text: "chat" }),
      gui = createRepeatingDeterministicModel({ text: "gui" });
    const composition = createMessageComposition(
      () => ({ providerId: "chat", modelId: "heavy-current", model: chat }),
      {
        moduleConfigs: createFirstPartyModuleConfigDefaults("test"),
        nativeTaskModels: [
          {
            definitionId: "agent.heavy",
            taskId: "agent.gui.inspect",
            routeId: "gui.approved",
            tier: "heavy",
            resolve: () => ({
              providerId: "approved-vision",
              modelId: "gui-specific",
              model: gui,
            }),
          },
        ],
      },
    );
    expect(composition.modelTask.resolveModel({ tier: "heavy" })).toEqual({
      providerId: "chat",
      modelId: "heavy-current",
    });
    expect(
      composition.modelTask.resolveModel({
        tier: "heavy",
        routeId: "gui.approved",
      }),
    ).toEqual({ providerId: "approved-vision", modelId: "gui-specific" });
    expect(composition.modelTask.approvals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: "agent.gui.inspect",
          selectionPolicy: { tier: "heavy", routeId: "gui.approved" },
        }),
      ]),
    );
    expect(() =>
      composition.modelTask.resolveModel({ tier: "heavy", routeId: "missing" }),
    ).toThrow("Unapproved task model route");
    expect(composition.modelTask.resolveModel({ tier: "heavy" })).toEqual({
      providerId: "chat",
      modelId: "heavy-current",
    });
  });
  it("keeps Memory disabled unless composition explicitly enables it", () => {
    expect(
      createMessageComposition(undefined, {
        memoryEnabled: false,
        moduleConfigs: createFirstPartyModuleConfigDefaults("test").map((c) =>
          c.definitionId === "memory.native" ? { ...c, enabled: true } : c,
        ),
      }).memory,
    ).toEqual({ enabled: false, embeddings: [] });
    expect(
      createMessageComposition(undefined, {
        memoryEnabled: true,
        moduleConfigs: createFirstPartyModuleConfigDefaults("test").map((c) =>
          c.definitionId === "memory.native" ? { ...c, enabled: true } : c,
        ),
      }).memory,
    ).toEqual({ enabled: true, embeddings: [] });
  });
});

async function selectedProfile(manager: FileUserConfigManager) {
  return manager.resolveProfileById(manager.getSelectedProfileId());
}

function readyProfileSettings(lightModelId: string, heavyModelId: string) {
  return {
    identity: {
      timeZone: "Asia/Shanghai",
    },
    ai: {
      defaultProviderId: "provider-1",
      modelTiers: {
        light: { providerId: "provider-1", modelId: lightModelId },
        heavy: { providerId: "provider-1", modelId: heavyModelId },
      },
      providers: [
        {
          id: "provider-1",
          type: "openai-compatible" as const,
          enabled: true,
          apiKey: "provider-key",
          baseUrl: "https://llm.example/v1",
          models: [lightModelId, heavyModelId],
          settings: {},
        },
      ],
    },
  };
}

function readyProfileReplacement(
  name: string,
  settings: ReturnType<typeof readyProfileSettings>,
) {
  return {
    name,
    acknowledgedWarnings: [],
    ...settings,
  };
}

class LogStream extends Writable {
  readonly #chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    this.#chunks.push(chunk.toString());
    callback();
  }

  logs(): Record<string, unknown>[] {
    return this.#chunks
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}
