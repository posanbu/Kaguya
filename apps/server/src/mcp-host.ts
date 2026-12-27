/**
 * 在 Server 生命周期内按需装配 MCP 与 Linux 工具宿主，将工具能力接入原生工具循环与行动执行器，
 * 并挂载受管理令牌保护的 MCP/GUI 管理路由；默认关闭，所有连接目标与凭据仅来自敏感配置文件。
 */
import { isDeepStrictEqual } from "node:util";
import { createRuntimeKindRegistry } from "@kaguya/runtime";
import type { FastifyInstance } from "fastify";
import { join } from "node:path";
import {
  McpHost,
  McpError,
  loadMcpConfiguration,
  mcpResourcesCapability,
  mcpPromptsCapability,
  mcpLateResultInformationKind,
  type McpEnvelope,
} from "@kaguya/mcp";
import {
  z,
  freezeInformationAtom,
  informationAtomSchema,
} from "@kaguya/schema";
import { actionDigest, type KaguyaDatabase } from "@kaguya/database";
import type {
  NativeToolLoopOptions,
  RuntimeCapabilities,
  RuntimeCapabilityContext,
} from "@kaguya/runtime";
import {
  requireSimpleManagementToken,
  type GatewayAuthenticator,
} from "./gateway-auth.js";
import { openLinuxTools, mergeLinuxTools } from "./linux-tools-host.js";
import type { LinuxToolsHost } from "@kaguya/runtime";
import type { ActionProvider } from "@kaguya/sdk";
import type { ModuleCapabilityImplementation } from "@kaguya/sdk";
import { registerLinuxEnvironmentRoutes } from "./linux-environment-routes.js";
const linuxHosts = new Map<McpHost, LinuxToolsHost>();

export function createMcpLateResultRecorder(database: KaguyaDatabase) {
  return async (envelope: McpEnvelope, informationId: string) => {
    const trace = envelope.requests.find(
      (request) => request.method === "tools/call",
    );
    if (!trace?.intentId || !trace.attemptId || !trace.operationId)
      throw new McpError("mcp-late-result-unmapped");
    const action = await database.actions.read(
      trace.intentId,
      envelope.source.scope,
    );
    const target = action.intent.target;
    if (
      action.attemptId !== trace.attemptId ||
      action.intent.operationId !== trace.operationId ||
      (action.intent.toolCallId ?? null) !== trace.modelToolCallId ||
      target.connectionId !== envelope.source.connectionId ||
      target.connectionRevision !== envelope.source.connectionRevision ||
      target.definitionRevision !== envelope.source.definitionRevision ||
      target.protocol !== envelope.source.protocol
    )
      throw new McpError("mcp-late-result-unmapped");
    const existing = await database.information.get(informationId);
    const digest =
      existing && /^[a-f0-9]{64}$/.test(String(existing.payload.responseDigest))
        ? String(existing.payload.responseDigest)
        : `canonical-json-v1:sha256:${actionDigest(envelope.value)}`;
    const atom = freezeInformationAtom(
      informationAtomSchema.parse({
        informationId,
        kind: mcpLateResultInformationKind.kind,
        source: "mcp:client",
        occurredAt: envelope.source.observedAt,
        payload: {
          scopeKey: envelope.source.scope,
          responseDigest: digest,
          envelope: JSON.parse(JSON.stringify(envelope)),
        },
        references: [
          { relation: "core:caused-by", informationId: trace.intentId },
        ],
      }),
    );
    if (existing) {
      if (
        existing.kind !== atom.kind ||
        existing.source !== atom.source ||
        existing.occurredAt !== atom.occurredAt ||
        !isDeepStrictEqual(existing.payload, atom.payload) ||
        !isDeepStrictEqual(existing.references, atom.references)
      )
        throw new McpError("mcp-late-result-identity-conflict");
      return;
    }
    await database.information.append(atom, [
      { relation: "core:caused-by", required: true, multiple: false },
    ]);
  };
}
export async function openServerMcp(root: string, database: KaguyaDatabase) {
  await database.information.synchronizeKinds(
    [mcpLateResultInformationKind.kind],
    [mcpLateResultInformationKind],
  );
  const host = await McpHost.open(
    await loadMcpConfiguration(root),
    (reference) => process.env[reference],
    {
      ownershipDirectory: join(root, "mcp-processes"),
      recordLateResult: createMcpLateResultRecorder(database),
    },
  );
  try {
    const linux = await openLinuxTools(root);
    if (linux) linuxHosts.set(host, linux);
    return host;
  } catch (error) {
    await host.close();
    throw error;
  }
}
export async function closeServerMcp(host: McpHost) {
  const linux = linuxHosts.get(host);
  const results = await Promise.allSettled([host.close(), linux?.close()]);
  if (results.some((r) => r.status === "rejected"))
    throw new Error("server-tools-cleanup-unconfirmed");
  linuxHosts.delete(host);
}
function mcpRuntimeOptions(host: McpHost, existing?: NativeToolLoopOptions) {
  const snapshot = host.snapshot();
  if (!snapshot.nativeTools.registrations.length)
    return {
      actionProviders: snapshot.actionProviders,
      ...(existing ? { nativeTools: existing } : {}),
    };
  const tasks = [...(existing?.tasks ?? []), ...snapshot.nativeTools.tasks];
  const combined = new Map<string, (typeof tasks)[number]>();
  for (const task of tasks) {
    const key = JSON.stringify([task.definitionId, task.taskId, task.routeId]);
    const previous = combined.get(key);
    combined.set(key, {
      ...task,
      toolIds: [...new Set([...(previous?.toolIds ?? []), ...task.toolIds])],
    });
  }
  return {
    actionProviders: snapshot.actionProviders,
    nativeTools: {
      ...existing,
      registrations: [
        ...(existing?.registrations ?? []),
        ...snapshot.nativeTools.registrations,
      ],
      tasks: [...combined.values()],
    },
  };
}
/** 宿主批准的 GUI 模型声明，凭据仍由 selected Profile 的 resolver 提供。 */
export function serverGuiModelBindings(host: McpHost) {
  return (
    linuxHosts
      .get(host)
      ?.configuration.bindings.flatMap((b) =>
        b.guiModel ? [b.guiModel] : [],
      ) ?? []
  );
}
export function withServerMcp<
  T extends {
    nativeTools?: NativeToolLoopOptions;
    capabilities?: RuntimeCapabilities;
    actionProviders?: readonly ActionProvider[];
  },
>(host: McpHost, composition: T) {
  return mergeLinuxTools(linuxHosts.get(host), {
    ...composition,
    ...mcpRuntimeOptions(host, composition.nativeTools),
    actionProviders: [
      ...(composition.actionProviders ?? []),
      ...host.snapshot().actionProviders,
    ],
    capabilities: (
      context: RuntimeCapabilityContext,
    ): ModuleCapabilityImplementation[] => [
      ...(typeof composition.capabilities === "function"
        ? composition.capabilities(context)
        : (composition.capabilities ?? [])),
      {
        capability: mcpResourcesCapability,
        value: {
          list: host.listResources.bind(host),
          templates: host.listResourceTemplates.bind(host),
          read: host.readResource.bind(host),
        },
      },
      {
        capability: mcpPromptsCapability,
        value: {
          list: host.listPrompts.bind(host),
          get: host.getPrompt.bind(host),
        },
      },
    ],
  });
}
const requestSchema = z
  .object({
    connectionId: z.string().min(1),
    scope: z.string().min(1),
    kind: z.enum(["resources", "templates", "prompts", "resource", "prompt"]),
    uri: z.string().optional(),
    name: z.string().optional(),
    arguments: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export function registerMcpRoutes(
  app: FastifyInstance,
  getHost: () => McpHost | undefined,
  auth: GatewayAuthenticator,
  getGuiTasks?: () => import("@kaguya/runtime").GuiTaskService | undefined,
) {
  registerLinuxEnvironmentRoutes(
    app,
    () => {
      const host = getHost();
      return host ? linuxHosts.get(host) : undefined;
    },
    auth,
    getGuiTasks,
  );
  app.post(
    "/api/mcp/read",
    {
      onRequest: requireSimpleManagementToken(auth, { noStore: false }),
    },
    async (request, reply) => {
      const parsed = requestSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "mcp-request-invalid" });
      const host = getHost();
      if (!host) return reply.code(409).send({ error: "mcp-unavailable" });
      const input = parsed.data;
      try {
        switch (input.kind) {
          case "resources":
            return await host.listResources(input.connectionId, input.scope);
          case "templates":
            return await host.listResourceTemplates(
              input.connectionId,
              input.scope,
            );
          case "prompts":
            return await host.listPrompts(input.connectionId, input.scope);
          case "resource":
            if (!input.uri) throw new McpError("mcp-uri-required");
            return await host.readResource(
              input.connectionId,
              input.scope,
              input.uri,
            );
          case "prompt":
            if (!input.name) throw new McpError("mcp-prompt-name-required");
            return await host.getPrompt(
              host.selectPrompt({
                connectionId: input.connectionId,
                scope: input.scope,
                name: input.name,
                arguments: input.arguments ?? {},
              }),
            );
        }
      } catch (error) {
        return reply.code(409).send({
          error: error instanceof McpError ? error.code : "mcp-request-failed",
        });
      }
    },
  );
}

/** 沿用已加载模块的所有 Kind 对象，在预检封锁前构建包含宿主 MCP 事实的新 Registry。 */
export function withMcpKindRegistry<
  T extends {
    catalog: Parameters<typeof createRuntimeKindRegistry>[0];
    kindRegistry: ReturnType<typeof createRuntimeKindRegistry>;
  },
>(snapshot: T): T {
  return {
    ...snapshot,
    kindRegistry: createRuntimeKindRegistry(snapshot.catalog, [
      ...snapshot.kindRegistry.definitions(),
      mcpLateResultInformationKind,
    ]),
  };
}

/** Inspection 通过动态闭包读取重挂载后的 host，仅暴露两个只读方法。 */
export function inspectionEnvironmentSource(host: McpHost | undefined) {
  const linux = host ? linuxHosts.get(host) : undefined;
  return linux
    ? {
        inspect: (id: string) => linux.inspect(id),
        queryHuman: (id: string, operationId: string) =>
          linux.queryHuman(id, operationId),
      }
    : undefined;
}
