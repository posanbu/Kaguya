/**
 * Kaguya 服务端 Fastify HTTP 应用装配入口（`createHttpApplication`），统一挂载健康检查、OpenAPI、
 * Profile 与配置管理、Web 私聊入站/历史、只读检视及各领域管理路由。
 * 所有受保护端点在 `onRequest` 阶段通过常量时间 Bearer 令牌鉴权，写入受严格 AJV/Zod Schema 约束且不泄漏凭据。
 */
import { profileFieldErrors } from "./profile-field-errors.js";
import { registerModuleTemplateRoutes } from "./module-template-routes.js";
import { registerMemoryGraphRoutes } from "./memory-graph-routes.js";
import type { ModuleTemplateManagement } from "./module-template-management.js";
import { registerIdentityPersonaRoutes } from "./identity-persona-routes.js";
import type { IdentityPersonaManagement } from "./identity-persona-management.js";
import { registerModuleSettingsRoutes } from "./module-settings-routes.js";
import type { ModuleSettingsManagement } from "./module-settings-management.js";
import {
  FeatureManagementError,
  type FeatureManagement,
} from "./feature-management.js";
import { registerMessageTargetRoutes } from "./message-targets.js";
import type { MessageTargetService } from "@kaguya/runtime";
import {
  registerInspectionRoutes,
  type InspectionService,
} from "./inspection.js";

import {
  ConfigurationApplyConflict,
  type ConfigurationApplicationService,
} from "./configuration-application.js";

import { randomUUID } from "node:crypto";

import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import {
  ConfigError,
  inspectUserConfigProfile,
  aiConfigSchema,
  agentIdentitySchema,
  profileIdSchema,
} from "@kaguya/config";
import { runWithLogContext } from "@kaguya/logger";
import {
  modelMetricsWindowSchema,
  webConversationIdSchema,
  z,
} from "@kaguya/schema";
import type {
  ModelRequestMetricsRepository,
  PostgresMemoryGraphStore,
} from "@kaguya/database";
import {
  InvalidWebChatCursorError,
  type WebChatHistoryReader,
} from "./web-chat.js";
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";

import type { ServerConfig } from "./config.js";
import type { ConfigurationManagement } from "./configuration-management.js";
import {
  createGatewayAuthenticator,
  matchBearerToken,
  safeEqual,
  type GatewayAuthenticator,
  type GatewayScope,
} from "./gateway-auth.js";
import {
  defaultNapCatSettings,
  NAPCAT_RECONNECT_MIN_MS,
  NAPCAT_RECONNECT_MAX_MS,
  toNapCatStatus,
  type NapCatSettings,
} from "./napcat-config.js";
import type { WebMessageGateway } from "./web-gateway.js";

import { AdapterIngressUnavailableError } from "@kaguya/platform-adapters";
import {
  discoverOpenAiCompatibleModels,
  OpenAiCompatibleModelDiscoveryError,
} from "@kaguya/llm/openai-compatible";
import type { AdapterHost } from "./adapter-host.js";
import { adapterStatusResponseSchema } from "./adapter-status-schema.js";

const MAX_MESSAGE_TEXT_LENGTH = 131_072;
const MAX_REQUEST_ID_LENGTH = 128;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;

const messageRequestSchema = z
  .object({
    conversationId: webConversationIdSchema.optional(),
    text: z
      .string()
      .min(1)
      .refine((value) => hasAtMostCodePoints(value, MAX_MESSAGE_TEXT_LENGTH))
      .refine((value) => value.trim().length > 0),
  })
  .strict();

function closedObjectSchema<const Properties extends Record<string, unknown>>(
  properties: Properties,
  required?: readonly (keyof Properties)[],
) {
  return {
    type: "object",
    additionalProperties: false,
    ...(required === undefined ? {} : { required }),
    properties,
  } as const;
}

function dataResponseSchema<const Schema>(data: Schema) {
  return closedObjectSchema({ data }, ["data"]);
}

function errorResponses(...statuses: number[]) {
  return Object.fromEntries(
    statuses.map((status) => [status, errorResponseJsonSchema]),
  );
}

const revisionJsonSchema = {
  type: "string",
  pattern: "^[a-f0-9]{64}$",
} as const;

const stringJsonSchema = { type: "string" } as const;
const nonEmptyStringJsonSchema = { type: "string", minLength: 1 } as const;
const allowlistJsonSchema = { type: "array", items: stringJsonSchema } as const;
const profileNameJsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 100,
} as const;
const profileNameSchema = z.string().trim().min(1).max(100);

const messageBodyJsonSchema = closedObjectSchema(
  {
    conversationId: { type: "string", format: "uuid" },
    text: {
      type: "string",
      minLength: 1,
      maxLength: MAX_MESSAGE_TEXT_LENGTH,
    },
  },
  ["text"],
);

const createProfileRequestSchema = z
  .object({
    name: profileNameSchema,
  })
  .strict();

const selectionRequestSchema = z
  .object({
    selectedProfileId: profileIdSchema,
  })
  .strict();

const replaceProfileRequestSchema = z
  .object({
    name: profileNameSchema,
    inboundAllowlist: z.array(z.string()),
    outboundAllowlist: z.array(z.string()),
    identity: agentIdentitySchema,
    ai: aiConfigSchema,
    acknowledgedWarnings: z.array(z.string().trim().min(1)),
  })
  .strict();

const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/u);

const napCatSettingsRequestSchema = z
  .object({
    revision: revisionSchema,
    enabled: z.boolean(),
    wsUrl: z.string().trim().optional(),
    accessToken: z.string().optional(),
    selfId: z.string().trim().optional(),
    reconnectMs: z
      .number()
      .int()
      .min(NAPCAT_RECONNECT_MIN_MS)
      .max(NAPCAT_RECONNECT_MAX_MS),
    captureEnabled: z.boolean().optional(),
    captureGroups: z
      .array(z.string().regex(/^[1-9][0-9]*$/u))
      .max(100)
      .optional(),
    captureQueueLimit: z.number().int().min(1).max(10000).optional(),
  })
  .strict();

const modelDiscoveryRequestSchema = z
  .object({
    baseUrl: z.url(),
    apiKey: z.string().trim().min(1),
  })
  .strict();

const createProfileRequestJsonSchema = closedObjectSchema(
  {
    name: profileNameJsonSchema,
  },
  ["name"],
);

const modelDiscoveryRequestJsonSchema = closedObjectSchema(
  {
    baseUrl: { type: "string", format: "uri" },
    apiKey: nonEmptyStringJsonSchema,
  },
  ["baseUrl", "apiKey"],
);

const modelDiscoveryResponseJsonSchema = dataResponseSchema(
  closedObjectSchema(
    {
      models: {
        type: "array",
        items: nonEmptyStringJsonSchema,
        maxItems: 10_000,
      },
    },
    ["models"],
  ),
);

const profileIdJsonSchema = {
  anyOf: [{ const: "default" }, { type: "string", format: "uuid" }],
} as const;

const profileMetadataJsonSchema = closedObjectSchema(
  {
    id: profileIdJsonSchema,
    name: nonEmptyStringJsonSchema,
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
  ["id", "name", "createdAt", "updatedAt"],
);

const configurationIssueJsonSchema = closedObjectSchema(
  {
    id: nonEmptyStringJsonSchema,
    path: stringJsonSchema,
    message: nonEmptyStringJsonSchema,
  },
  ["id", "path", "message"],
);

const modelTierTargetJsonSchema = closedObjectSchema(
  {
    providerId: nonEmptyStringJsonSchema,
    modelId: nonEmptyStringJsonSchema,
    generation: closedObjectSchema({
      timeoutMs: { type: "integer", minimum: 1, maximum: 300_000 },
      reasoning: {
        type: "string",
        enum: [
          "provider-default",
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
        ],
      },
    }),
    recommendedDurationMs: {
      type: "integer",
      minimum: 1,
      maximum: 300_000,
    },
  },
  ["providerId", "modelId"],
);

const aiProviderConfigJsonSchema = closedObjectSchema(
  {
    id: nonEmptyStringJsonSchema,
    type: nonEmptyStringJsonSchema,
    enabled: { type: "boolean" },
    baseUrl: { type: "string", format: "uri" },
    apiKey: stringJsonSchema,
    models: {
      type: "array",
      items: nonEmptyStringJsonSchema,
    },
    settings: { type: "object", additionalProperties: true },
  },
  ["id", "type", "enabled", "models", "settings"],
);

const aiConfigJsonSchema = closedObjectSchema(
  {
    defaultProviderId: nonEmptyStringJsonSchema,
    modelTiers: closedObjectSchema(
      {
        light: {
          ...modelTierTargetJsonSchema,
          properties: {
            ...modelTierTargetJsonSchema.properties,
            groupModelId: nonEmptyStringJsonSchema,
          },
        },
        heavy: modelTierTargetJsonSchema,
      },
      ["light", "heavy"],
    ),
    providers: {
      type: "array",
      items: aiProviderConfigJsonSchema,
    },
  },
  ["providers"],
);

const profileReviewJsonSchema = closedObjectSchema(
  {
    acknowledgedWarnings: {
      type: "array",
      items: nonEmptyStringJsonSchema,
    },
  },
  ["acknowledgedWarnings"],
);

const agentIdentityJsonSchema = closedObjectSchema(
  {
    timeZone: nonEmptyStringJsonSchema,
  },
  ["timeZone"],
);

const userConfigProfileJsonSchema = closedObjectSchema(
  {
    id: profileIdJsonSchema,
    name: nonEmptyStringJsonSchema,
    inboundAllowlist: allowlistJsonSchema,
    outboundAllowlist: allowlistJsonSchema,
    identity: agentIdentityJsonSchema,
    ai: aiConfigJsonSchema,
    review: profileReviewJsonSchema,
  },
  ["id", "name", "inboundAllowlist", "outboundAllowlist", "identity", "ai"],
);

const selectionRequestJsonSchema = closedObjectSchema(
  {
    selectedProfileId: profileIdJsonSchema,
  },
  ["selectedProfileId"],
);

const profilePathParamsJsonSchema = closedObjectSchema(
  {
    profileId: profileIdJsonSchema,
  },
  ["profileId"],
);

const replaceProfileRequestJsonSchema = closedObjectSchema(
  {
    name: profileNameJsonSchema,
    inboundAllowlist: allowlistJsonSchema,
    outboundAllowlist: allowlistJsonSchema,
    identity: agentIdentityJsonSchema,
    ai: aiConfigJsonSchema,
    acknowledgedWarnings: {
      type: "array",
      items: nonEmptyStringJsonSchema,
    },
  },
  [
    "name",
    "inboundAllowlist",
    "outboundAllowlist",
    "identity",
    "ai",
    "acknowledgedWarnings",
  ],
);

const readinessIssuesJsonSchema = {
  type: "array",
  items: configurationIssueJsonSchema,
} as const;

const profileRegistryResponseJsonSchema = dataResponseSchema(
  closedObjectSchema(
    {
      status: {
        type: "string",
        enum: ["invalid", "review_required", "restart_required", "ready"],
      },
      selectedProfileId: profileIdJsonSchema,
      memoryInfrastructure: closedObjectSchema(
        {
          enabled: { type: "boolean" },
          databaseMode: {
            type: "string",
            enum: ["managed", "external", "unconfigured"],
          },
          engine: { type: "string", enum: ["PostgreSQL 17"] },
          host: stringJsonSchema,
          port: { type: "integer", minimum: 1, maximum: 65535 },
          database: stringJsonSchema,
          storageKind: {
            type: "string",
            enum: ["docker-volume", "external", "unconfigured"],
          },
          storageLocation: stringJsonSchema,
        },
        ["enabled", "databaseMode", "engine", "storageKind"],
      ),
      profiles: {
        type: "array",
        items: profileMetadataJsonSchema,
      },
      issues: readinessIssuesJsonSchema,
      warnings: readinessIssuesJsonSchema,
    },
    ["status", "selectedProfileId", "memoryInfrastructure", "profiles"],
  ),
);

const profileResponseJsonSchema = dataResponseSchema(
  closedObjectSchema(
    {
      profile: userConfigProfileJsonSchema,
      readiness: {
        type: "object",
        properties: {
          status: stringJsonSchema,
          issues: readinessIssuesJsonSchema,
          warnings: readinessIssuesJsonSchema,
        },
      },
    },
    ["profile"],
  ),
);

const applicationStatusJsonSchema = closedObjectSchema(
  {
    state: {
      type: "string",
      enum: ["ready", "pending", "applying", "degraded"],
    },
    selectedProfileId: stringJsonSchema,
    selectedRevision: stringJsonSchema,
    appliedProfileId: { type: ["string", "null"] },
    appliedRevision: { type: ["string", "null"] },
  },
  [
    "state",
    "selectedProfileId",
    "selectedRevision",
    "appliedProfileId",
    "appliedRevision",
  ],
);

const profileMutationResponseJsonSchema = dataResponseSchema(
  closedObjectSchema(
    {
      profile: userConfigProfileJsonSchema,
      restartRequired: { type: "boolean" },
      application: applicationStatusJsonSchema,
    },
    ["profile", "restartRequired"],
  ),
);

const acceptedMessageResponseJsonSchema = dataResponseSchema(
  closedObjectSchema(
    {
      status: { type: "string", enum: ["accepted"] },
      requestId: stringJsonSchema,
    },
    ["status", "requestId"],
  ),
);

const errorResponseJsonSchema = closedObjectSchema(
  {
    error: closedObjectSchema(
      {
        code: stringJsonSchema,
        message: stringJsonSchema,
        requestId: stringJsonSchema,
        fieldErrors: {
          type: "array",
          maxItems: 40,
          items: closedObjectSchema(
            {
              path: stringJsonSchema,
              message: stringJsonSchema,
            },
            ["path", "message"],
          ),
        },
      },
      ["code", "message", "requestId"],
    ),
  },
  ["error"],
);

interface CreateHttpApplicationOptions {
  config: ServerConfig;
  gatewayAuth?: GatewayAuthenticator;
  webGateway?: WebMessageGateway;
  webChatHistory?: () => WebChatHistoryReader | undefined;
  messageTargets?: () => MessageTargetService | undefined;
  inspection?: InspectionService | (() => InspectionService | undefined);
  modelRequestMetrics?: () =>
    Pick<ModelRequestMetricsRepository, "read"> | undefined;
  configurationApplication?: ConfigurationApplicationService | undefined;
  adapterHost?: Pick<AdapterHost, "status">;
  configuration?: ConfigurationManagement;
  moduleSettings?: ModuleSettingsManagement;
  featureManagement?: FeatureManagement;
  moduleTemplates?: ModuleTemplateManagement;
  identityPersona?: IdentityPersonaManagement;
  memoryGraph?: () => PostgresMemoryGraphStore | undefined;
  logger?: FastifyBaseLogger;
  discoverModels?: typeof discoverOpenAiCompatibleModels;
}

export async function createHttpApplication(
  options: CreateHttpApplicationOptions,
): Promise<FastifyInstance> {
  const app = Fastify({
    ...(options.logger === undefined
      ? { logger: false }
      : { loggerInstance: options.logger }),
    bodyLimit: 256 * 1024,
    requestIdHeader: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (request) =>
      validRequestId(request.headers["x-request-id"]) ?? randomUUID(),
    trustProxy: options.config.trustProxy,
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: false,
      },
    },
  });

  const authenticator =
    options.gatewayAuth ??
    createGatewayAuthenticator(options.config.gatewayToken);
  const requireManagementToken = requireGatewayToken(
    authenticator,
    "management",
  );
  const requireMessagesToken = requireGatewayToken(authenticator, "messages");

  registerModuleTemplateRoutes(
    app,
    requireManagementToken,
    options.moduleTemplates,
  );
  registerIdentityPersonaRoutes(
    app,
    requireManagementToken,
    options.identityPersona,
  );
  registerMemoryGraphRoutes(
    app,
    requireManagementToken,
    options.memoryGraph ?? (() => undefined),
  );
  registerModuleSettingsRoutes(
    app,
    requireManagementToken,
    options.moduleSettings,
  );

  app.addHook("onRequest", (request, _reply, done) => {
    runWithLogContext({ requestId: request.id }, done);
  });

  await app.register(cors, {
    origin:
      options.config.corsOrigins.length === 0
        ? false
        : [...options.config.corsOrigins],
    methods: ["GET", "POST", "PUT", "DELETE"],
    allowedHeaders: ["authorization", "content-type", "x-request-id"],
  });
  await app.register(rateLimit, {
    global: true,
    max: options.config.rateLimitMax,
    timeWindow: options.config.rateLimitWindowMs,
    keyGenerator: (request) =>
      `${hasValidGatewayToken(request, options.config.gatewayToken) ? "authenticated" : "unauthenticated"}:${request.ip}`,
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: "Kaguya Application API",
        version: "1.0.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
          },
        },
      },
    },
  });

  registerMessageTargetRoutes(
    app,
    options.messageTargets ?? (() => undefined),
    requireManagementToken,
  );

  registerInspectionRoutes(app, options.inspection, requireManagementToken);

  app.get(
    "/api/v1/metrics/model-requests",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Metrics"],
        summary: "Read aggregated light and heavy model request metrics",
        security: [{ bearerAuth: [] }],
        querystring: closedObjectSchema(
          {
            window: { type: "string", enum: ["24h", "7d", "30d"] },
          },
          ["window"],
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const metrics = options.modelRequestMetrics?.();
      if (!metrics)
        throw new ApiGatewayError(
          "model_metrics_unavailable",
          "Model request metrics unavailable",
          503,
        );
      const query = z
        .object({ window: modelMetricsWindowSchema })
        .strict()
        .parse(request.query);
      return { data: await metrics.read(query.window) };
    },
  );

  app.get(
    "/healthz",
    {
      config: { rateLimit: false },
      schema: {
        tags: ["System"],
        summary: "Check gateway health",
      },
    },
    async () => ({ status: "ok" }),
  );

  app.get(
    "/api/v1/openapi.json",
    {
      config: { rateLimit: false },
      schema: {
        hide: true,
      },
    },
    async () => app.swagger(),
  );

  app.get(
    "/api/v1/configuration/status",
    {
      onRequest: requireManagementToken,
      schema: { tags: ["Configuration"], security: [{ bearerAuth: [] }] },
    },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!options.configurationApplication)
        throw new ApiGatewayError(
          "configuration_application_unavailable",
          "Configuration application unavailable",
          503,
        );
      try {
        return { data: await options.configurationApplication.status() };
      } catch {
        throw new ApiGatewayError(
          "configuration_invalid",
          "Configuration snapshot could not be read",
          503,
        );
      }
    },
  );
  app.post(
    "/api/v1/configuration/apply",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Configuration"],
        security: [{ bearerAuth: [] }],
        body: closedObjectSchema(
          {
            selectedProfileId: { type: "string", minLength: 1, maxLength: 100 },
            revision: revisionJsonSchema,
          },
          ["selectedProfileId", "revision"],
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!options.configurationApplication)
        throw new ApiGatewayError(
          "configuration_application_unavailable",
          "Configuration application unavailable",
          503,
        );
      const input = z
        .strictObject({
          selectedProfileId: z.string().min(1).max(100),
          revision: revisionSchema,
        })
        .parse(request.body);
      try {
        return { data: await options.configurationApplication.apply(input) };
      } catch (error) {
        if (error instanceof ConfigurationApplyConflict)
          throw new ApiGatewayError(
            error.code,
            error.code,
            error.code === "server_stopping" ? 503 : 409,
          );
        throw new ApiGatewayError(
          "configuration_apply_failed",
          "Configuration application failed",
          500,
        );
      }
    },
  );

  app.get(
    "/api/v1/adapters/status",
    {
      config: {
        rateLimit: {
          max: 120,
          timeWindow: 60_000,
          keyGenerator: (request: FastifyRequest) =>
            `adapter-status:${request.ip}`,
        },
      },
      onRequest: requireManagementToken,
      schema: {
        tags: ["Adapters"],
        security: [{ bearerAuth: [] }],
        response: {
          200: adapterStatusResponseSchema,
          401: errorResponseJsonSchema,
        },
      },
    },
    async () => ({
      data: options.adapterHost?.status() ?? {
        adapterHostState: "stopped",
        runtime: {
          ingress: "runtime_unavailable",
          reason: "configuration_not_ready",
        },
        adapters: [],
      },
    }),
  );

  app.get(
    "/api/v1/features",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Features"],
        summary: "Read independent feature switches",
      },
    },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!options.featureManagement)
        throw new ApiGatewayError(
          "features_unavailable",
          "Feature management unavailable",
          503,
        );
      return { data: await options.featureManagement.get() };
    },
  );
  app.put(
    "/api/v1/features/:featureId",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Features"],
        summary: "Save the desired feature state for the next restart",
        params: {
          type: "object",
          required: ["featureId"],
          properties: { featureId: stringJsonSchema },
        },
        body: closedObjectSchema(
          {
            enabled: { type: "boolean" },
            revision: revisionJsonSchema,
          },
          ["enabled", "revision"],
        ),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!options.featureManagement)
        throw new ApiGatewayError(
          "features_unavailable",
          "Feature management unavailable",
          503,
        );
      const { featureId } = z
        .strictObject({ featureId: z.string() })
        .parse(request.params);
      const input = z
        .strictObject({
          enabled: z.boolean(),
          revision: revisionSchema,
        })
        .parse(request.body);
      const features = options.featureManagement;
      return {
        data: await featureMutation(() =>
          features.toggle(featureId, input.enabled, input.revision),
        ),
      };
    },
  );

  app.get(
    "/api/v1/napcat",
    {
      onRequest: requireManagementToken,
      schema: { tags: ["NapCat"], summary: "Read NapCat configuration status" },
    },
    async () => {
      const settings =
        (await requireManagement(
          options.configuration,
        ).getNapCatSettings?.()) ?? defaultNapCatSettings;
      return {
        data: {
          ...toNapCatStatus(settings),
          revision:
            (await options.featureManagement?.get())?.revision ??
            "0".repeat(64),
        },
      };
    },
  );

  app.put(
    "/api/v1/napcat",
    {
      onRequest: requireManagementToken,
      schema: { tags: ["NapCat"], summary: "Save NapCat configuration" },
    },
    async (request) => {
      const body = napCatSettingsRequestSchema.parse(request.body);
      const management = requireManagement(options.configuration);
      if (!options.featureManagement || !management.getNapCatSettings) {
        throw new Error("NapCat configuration management is unavailable");
      }
      const current = await management.getNapCatSettings();
      const features = options.featureManagement;
      const result = await featureMutation(() =>
        features.updateNapCat(
          mergeNapCatSettings(body, current),
          body.revision,
        ),
      );
      const settings = await management.getNapCatSettings();
      return {
        data: {
          status: { ...toNapCatStatus(settings), revision: result.revision },
          restartRequired: true,
        },
      };
    },
  );

  app.post(
    "/api/v1/models/discover",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Models"],
        summary: "Discover models from an OpenAI-compatible provider",
        security: [{ bearerAuth: [] }],
        body: modelDiscoveryRequestJsonSchema,
        response: {
          200: modelDiscoveryResponseJsonSchema,
          ...errorResponses(400, 401, 429, 502, 504),
        },
      },
    },
    async (request) => {
      const body = modelDiscoveryRequestSchema.parse(request.body);
      try {
        const models = await (
          options.discoverModels ?? discoverOpenAiCompatibleModels
        )({ baseUrl: body.baseUrl, apiKey: body.apiKey });
        return { data: { models } };
      } catch (error) {
        throw mapModelDiscoveryError(error);
      }
    },
  );

  app.get(
    "/api/v1/profiles",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Profiles"],
        summary: "Read profile metadata and selected profile readiness",
        security: [{ bearerAuth: [] }],
        response: {
          200: profileRegistryResponseJsonSchema,
          ...errorResponses(401, 429, 500),
        },
      },
    },
    async () => ({
      data: await requireManagement(options.configuration).getRegistryStatus(),
    }),
  );

  app.post(
    "/api/v1/profiles",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Profiles"],
        summary: "Create a named profile without selecting it",
        security: [{ bearerAuth: [] }],
        body: createProfileRequestJsonSchema,
        response: {
          201: profileMutationResponseJsonSchema,
          ...errorResponses(400, 401, 409, 429, 500),
        },
      },
    },
    async (request, reply) => {
      const body = createProfileRequestSchema.parse(request.body);
      const result = await requireManagement(
        options.configuration,
      ).createProfile(body.name);
      return reply.code(201).send({ data: result });
    },
  );

  app.put(
    "/api/v1/profiles/selection",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Profiles"],
        summary: "Select the global runtime profile",
        security: [{ bearerAuth: [] }],
        body: selectionRequestJsonSchema,
        response: {
          200: profileMutationResponseJsonSchema,
          ...errorResponses(400, 401, 404, 429, 500),
        },
      },
    },
    async (request) => {
      const body = selectionRequestSchema.parse(request.body);
      return {
        data: await requireManagement(options.configuration).selectProfile(
          parseProfileId(body.selectedProfileId),
        ),
      };
    },
  );

  app.get(
    "/api/v1/profiles/:profileId",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Profiles"],
        summary: "Read one profile by explicit profile id",
        security: [{ bearerAuth: [] }],
        params: profilePathParamsJsonSchema,
        response: {
          200: profileResponseJsonSchema,
          ...errorResponses(400, 401, 404, 409, 429, 500),
        },
      },
    },
    async (request) => {
      const params = profilePathParamsSchema.parse(request.params);
      const profile = await requireManagement(options.configuration).getProfile(
        parseProfileId(params.profileId),
      );
      return {
        data: { profile, readiness: inspectUserConfigProfile(profile) },
      };
    },
  );

  app.put(
    "/api/v1/profiles/:profileId",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Profiles"],
        summary: "Replace one profile by explicit profile id",
        security: [{ bearerAuth: [] }],
        params: profilePathParamsJsonSchema,
        body: replaceProfileRequestJsonSchema,
        response: {
          200: profileMutationResponseJsonSchema,
          ...errorResponses(400, 401, 404, 409, 429, 500),
        },
      },
    },
    async (request) => {
      const params = profilePathParamsSchema.parse(request.params);
      const body = replaceProfileRequestSchema.parse(request.body);
      return {
        data: await requireManagement(options.configuration).replaceProfile(
          parseProfileId(params.profileId),
          body,
        ),
      };
    },
  );

  app.delete(
    "/api/v1/profiles/:profileId",
    {
      onRequest: requireManagementToken,
      schema: {
        tags: ["Profiles"],
        summary: "Delete one non-default, non-selected profile",
        security: [{ bearerAuth: [] }],
        params: profilePathParamsJsonSchema,
        response: {
          204: { type: "null" },
          ...errorResponses(400, 401, 404, 409, 429, 500),
        },
      },
    },
    async (request, reply) => {
      const params = profilePathParamsSchema.parse(request.params);
      await requireManagement(options.configuration).deleteProfile(
        parseProfileId(params.profileId),
      );
      return reply.code(204).send();
    },
  );

  app.get(
    "/api/v1/messages",
    {
      onRequest: [
        (_request, reply, done) => {
          reply.header("Cache-Control", "no-store");
          done();
        },
        requireMessagesToken,
      ],
      // 私聊增量同步使用独立预算，避免正常轮询耗尽普通发送/管理请求额度。
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        tags: ["Messages"],
        summary: "Read persisted messages from one Web conversation",
        security: [{ bearerAuth: [] }],
        querystring: closedObjectSchema(
          {
            conversationId: { type: "string", format: "uuid" },
            afterInbound: { type: "string", minLength: 1, maxLength: 128 },
            afterOutbound: { type: "string", minLength: 1, maxLength: 128 },
          },
          ["conversationId"],
        ),
      },
    },
    async (request) => {
      const query = z
        .object({
          conversationId: webConversationIdSchema,
          afterInbound: z.string().min(1).max(128).optional(),
          afterOutbound: z.string().min(1).max(128).optional(),
        })
        .strict()
        .parse(request.query);
      const history = options.webChatHistory?.();
      if (history === undefined) throw coreUnavailableError();
      return {
        data: await history.read({
          conversationId: query.conversationId,
          ...(query.afterInbound === undefined
            ? {}
            : { afterInbound: query.afterInbound }),
          ...(query.afterOutbound === undefined
            ? {}
            : { afterOutbound: query.afterOutbound }),
        }),
      };
    },
  );

  app.post(
    "/api/v1/messages",
    {
      onRequest: requireMessagesToken,
      schema: {
        tags: ["Messages"],
        summary: "Validate and dispatch a message to Kaguya Runtime",
        security: [{ bearerAuth: [] }],
        body: messageBodyJsonSchema,
        response: {
          202: acceptedMessageResponseJsonSchema,
          ...errorResponses(400, 401, 413, 415, 429, 500, 503),
        },
      },
    },
    async (request, reply) => {
      const parsed = messageRequestSchema.parse(request.body);
      const webGateway = options.webGateway;
      if (webGateway === undefined) {
        throw coreUnavailableError();
      }
      reply.header("Cache-Control", "no-store");
      await webGateway.ingest({
        text: parsed.text,
        requestId: request.id,
        ...(parsed.conversationId === undefined
          ? {}
          : { conversationId: parsed.conversationId }),
      });
      request.log.info(
        {
          event: "http.message.accepted",
          requestId: request.id,
        },
        "Message accepted by Web gateway",
      );
      return reply.code(202).send({
        data: {
          status: "accepted",
          requestId: request.id,
        },
      });
    },
  );

  app.setNotFoundHandler(async (request, reply) => {
    if (canServeSpaFallback(request, reply)) {
      return reply.sendFile("index.html");
    }
    return reply
      .code(404)
      .send(errorBody("not_found", "Route not found", request.id));
  });

  app.setErrorHandler(async (error, request, reply) => {
    if (error instanceof InvalidWebChatCursorError) {
      return reply
        .code(400)
        .send(
          errorBody(
            "invalid_chat_cursor",
            "Chat history cursor is invalid",
            request.id,
          ),
        );
    }
    if (
      isValidationError(error) ||
      error instanceof z.ZodError ||
      isMalformedJsonError(error)
    ) {
      return reply.code(400).send({
        error: {
          code: "invalid_request",
          message: "Request validation failed",
          requestId: request.id,
          ...(request.routeOptions.url?.startsWith("/api/v1/profiles")
            ? { fieldErrors: profileFieldErrors(error) }
            : {}),
        },
      });
    }
    if (error instanceof AdapterIngressUnavailableError) {
      return reply
        .code(503)
        .send(
          errorBody(
            error.code,
            error.reason === "stopping"
              ? "Server ingress is stopping"
              : "Runtime ingress is unavailable",
            request.id,
          ),
        );
    }
    if (error instanceof ApiGatewayError) {
      return reply
        .code(error.statusCode)
        .send(errorBody(error.code, error.message, request.id));
    }
    if (error instanceof ConfigError) {
      const mapped = mapConfigError(error);
      if (mapped !== undefined) {
        return reply
          .code(mapped.statusCode)
          .send(errorBody(mapped.code, mapped.message, request.id));
      }
    }
    if (
      isHttpError(error) &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    ) {
      const rateLimited = error.statusCode === 429;
      return reply
        .code(error.statusCode)
        .send(
          errorBody(
            rateLimited ? "rate_limited" : "request_rejected",
            rateLimited ? "Too many requests" : "Request rejected",
            request.id,
          ),
        );
    }

    request.log.error(
      { event: "http.request.failed", err: error },
      "Unhandled Kaguya HTTP error",
    );
    return reply
      .code(500)
      .send(errorBody("internal_error", "Internal server error", request.id));
  });

  return app;
}

const profilePathParamsSchema = z
  .object({
    profileId: z.string(),
  })
  .strict();

function canServeSpaFallback(
  request: FastifyRequest,
  reply: FastifyReply,
): reply is FastifyReply & { sendFile(path: string): FastifyReply } {
  const path = request.url.split(/[?#]/u, 1)[0] ?? "";
  return (
    request.method === "GET" &&
    request.headers.accept?.includes("text/html") === true &&
    path !== "/healthz" &&
    !path.startsWith("/api/") &&
    "sendFile" in reply &&
    typeof reply.sendFile === "function"
  );
}

class ApiGatewayError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "ApiGatewayError";
  }
}

function coreUnavailableError(): ApiGatewayError {
  return new ApiGatewayError(
    "core_unavailable",
    "Core message ingress is not configured",
    503,
  );
}

function mapModelDiscoveryError(error: unknown): ApiGatewayError {
  const kind =
    error instanceof OpenAiCompatibleModelDiscoveryError
      ? error.kind
      : "provider";
  switch (kind) {
    case "configuration":
      return new ApiGatewayError(
        "model_discovery_invalid",
        "Model provider configuration is invalid",
        400,
      );
    case "timeout":
      return new ApiGatewayError(
        "model_discovery_timeout",
        "Model provider request timed out",
        504,
      );
    case "provider":
      return new ApiGatewayError(
        "model_provider_failed",
        "Unable to fetch models from provider",
        502,
      );
    case "invalid-response":
      return new ApiGatewayError(
        "model_response_invalid",
        "Model provider returned an invalid model list",
        502,
      );
  }
}

async function featureMutation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof FeatureManagementError)
      throw new ApiGatewayError(error.code, error.code, error.status);
    throw error;
  }
}

function mergeNapCatSettings(
  body: z.infer<typeof napCatSettingsRequestSchema>,
  current: NapCatSettings,
): NapCatSettings {
  const accessToken = body.accessToken?.trim() || current.accessToken;
  const captureEnabled = body.captureEnabled ?? current.captureEnabled;
  const captureGroups = body.captureGroups ?? current.captureGroups;
  const captureQueueLimit = body.captureQueueLimit ?? current.captureQueueLimit;
  return {
    enabled: body.enabled,
    ...(body.wsUrl ? { wsUrl: body.wsUrl } : {}),
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(body.selfId ? { selfId: body.selfId } : {}),
    reconnectMs: body.reconnectMs,
    ...(captureEnabled === undefined ? {} : { captureEnabled }),
    ...(captureGroups === undefined ? {} : { captureGroups }),
    ...(captureQueueLimit === undefined ? {} : { captureQueueLimit }),
  };
}

function requireGatewayToken(
  authenticator: GatewayAuthenticator,
  scope: GatewayScope,
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const suppliedToken =
      matchBearerToken(request.headers.authorization?.trim())?.trim() ?? "";
    if (!(await authenticator.authorize(suppliedToken, scope))) {
      return reply
        .code(401)
        .send(
          errorBody(
            "unauthorized",
            "A valid gateway Bearer token is required",
            request.id,
          ),
        );
    }
  };
}

function requireManagement(
  configuration: ConfigurationManagement | undefined,
): ConfigurationManagement {
  if (configuration === undefined) {
    throw new ApiGatewayError(
      "configuration_unavailable",
      "Configuration store is unavailable",
      409,
    );
  }
  return configuration;
}

function parseProfileId(profileId: string) {
  const parsed = profileIdSchema.safeParse(profileId);
  if (!parsed.success) {
    throw new ConfigError("CONFIG_INVALID_INPUT", "Profile ID is invalid");
  }
  return parsed.data;
}

function mapConfigError(error: ConfigError) {
  switch (error.code) {
    case "CONFIG_INVALID_INPUT":
      return {
        statusCode: 400,
        code: "profile_invalid",
        message: "Profile input is invalid",
      } as const;
    case "CONFIG_PROFILE_NOT_FOUND":
      return {
        statusCode: 404,
        code: "profile_not_found",
        message: "Profile was not found",
      } as const;
    case "CONFIG_PROFILE_NAME_CONFLICT":
      return {
        statusCode: 409,
        code: "profile_name_conflict",
        message: "Profile name already exists",
      } as const;
    case "CONFIG_DEFAULT_PROFILE_PROTECTED":
      return {
        statusCode: 409,
        code: "profile_protected",
        message: "The default profile is protected",
      } as const;
    case "CONFIG_PROFILE_IN_USE":
      return {
        statusCode: 409,
        code: "profile_in_use",
        message: "The selected profile cannot be deleted",
      } as const;
    case "CONFIG_INCOMPLETE":
      return {
        statusCode: 409,
        code: "profile_runtime_missing",
        message: "Profile runtime is required for this operation",
      } as const;
    default:
      return undefined;
  }
}

function hasValidGatewayToken(
  request: FastifyRequest,
  expectedToken: string,
): boolean {
  const token = matchBearerToken(request.headers.authorization?.trim());
  return token !== undefined && safeEqual(expectedToken, token.trim());
}

function validRequestId(value: string | string[] | undefined) {
  return typeof value === "string" &&
    value.length <= MAX_REQUEST_ID_LENGTH &&
    REQUEST_ID_PATTERN.test(value)
    ? value
    : undefined;
}

function hasAtMostCodePoints(value: string, maximum: number): boolean {
  let length = 0;
  for (const _codePoint of value) {
    length += 1;
    if (length > maximum) {
      return false;
    }
  }
  return true;
}

function errorBody(code: string, message: string, requestId: string) {
  return { error: { code, message, requestId } };
}

function isValidationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "validation" in error &&
    error.validation !== undefined
  );
}

function isMalformedJsonError(error: unknown): boolean {
  return (
    isHttpError(error) &&
    error.statusCode === 400 &&
    "code" in error &&
    error.code === "FST_ERR_CTP_INVALID_JSON_BODY"
  );
}

function isHttpError(error: unknown): error is { statusCode: number } {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    typeof error.statusCode === "number"
  );
}
