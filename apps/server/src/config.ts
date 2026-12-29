/**
 * KAGUYA_CONVERSATION_ACCESS 按逗号分隔启用只读会话权限，默认不向模型注册。
 * KAGUYA_NATIVE_MEMORY_TOOLS=1 显式启用宿主 Memory 工具；仍要求 Memory 模块启用。
 * createServerConfig 分别读取 inboundAllowlist/outboundAllowlist；不回退旧 gatewayAllowlist 或互相继承。
 * 功能概述：把 selected Profile 的 runtime/platform 配置转换为 Server 唯一启动配置。
 * 主要职责：环境定位 Profile Registry、指定工具许可与开发模式；host、port、PostgreSQL、
 * Web、限流、日志、allowlist 与 NapCat 全部来自 selected Profile。Gateway Token 每次
 * 进程启动随机生成，不持久化。
 * 代码库关系：server.ts 在创建 HTTP、Runtime 或 adapter 前调用本模块；开发 PostgreSQL
 * CLI 也复用相同 runtime schema，但容器生命周期不进入生产 Server。
 * 输入输出与副作用：除安全随机数外无 I/O；错误只包含稳定字段名，不包含 URL 或凭据。
 * 独立采集字段由 napcat-capture-config 校验；启用须明确账号和群，不改变入站/发送 allowlist。
 */
import type { ConversationPermission } from "@kaguya/runtime";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  readCaptureSettings,
  type NapCatCaptureSettings,
} from "./napcat-capture-config.js";

import {
  isNapCatReconnectInterval,
  NAPCAT_RECONNECT_DEFAULT_MS,
} from "./napcat-config.js";

import {
  runtimeConfigSchema,
  type RuntimeConfig,
  type UserConfigProfile,
  type ModuleInstanceConfig,
} from "@kaguya/config";

const defaultConfigRoot = fileURLToPath(
  new URL("../../../.data/kaguya-config", import.meta.url),
);

export interface ServerBootstrapConfig {
  readonly nativeMemoryTools?: boolean;
  readonly conversationPermissions?: readonly ConversationPermission[];
  readonly configRoot: string;
  readonly development: boolean;
}

export interface ServerConfig {
  readonly nativeMemoryTools?: boolean;
  readonly conversationPermissions?: readonly ConversationPermission[];
  readonly host: string;
  readonly port: number;
  readonly gatewayToken: string;
  readonly corsOrigins: readonly string[];
  readonly trustProxy: false | string[];
  readonly rateLimitMax: number;
  readonly rateLimitWindowMs: number;
  readonly databaseUrl: string;
  readonly configRoot: string;
  readonly development: boolean;
  readonly webDistPath: string;
  readonly logLevel: RuntimeConfig["logLevel"];
  readonly logFormat: RuntimeConfig["logFormat"];
  readonly inboundAllowlist: GatewayAllowlistConfig;
  readonly outboundAllowlist: GatewayAllowlistConfig;
  readonly napcat: NapCatConfig;
}

export type GatewayAllowlistConfig = readonly string[];

export interface NapCatConfig extends NapCatCaptureSettings {
  readonly enabled: boolean;
  readonly configurationError?: "configuration_invalid";
  readonly adapterId: string;
  readonly wsUrl?: string;
  readonly accessToken?: string;
  readonly selfId?: string;
  readonly reconnectMs: number;
}

export class ServerRuntimeConfigurationError extends Error {
  readonly code = "SERVER_RUNTIME_CONFIGURATION_INVALID";

  constructor(message = "Selected Profile runtime configuration is invalid") {
    super(message);
    this.name = "ServerRuntimeConfigurationError";
  }
}

export function readServerBootstrapConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ServerBootstrapConfig {
  const grants = optionalText(environment.KAGUYA_CONVERSATION_ACCESS)
    ?.split(",")
    .map((v) => v.trim());
  if (
    grants &&
    (!grants.includes("read") ||
      grants.some((p) => !["read", "query", "discover", "watch"].includes(p)))
  )
    throw new ServerRuntimeConfigurationError(
      "Invalid KAGUYA_CONVERSATION_ACCESS",
    );
  return {
    ...(grants
      ? {
          conversationPermissions: [
            ...new Set(grants),
          ] as ConversationPermission[],
        }
      : {}),
    configRoot:
      optionalText(environment.KAGUYA_CONFIG_ROOT) ?? defaultConfigRoot,
    development: environment.NODE_ENV === "development",
    ...(environment.KAGUYA_NATIVE_MEMORY_TOOLS === "1"
      ? { nativeMemoryTools: true }
      : {}),
  };
}

export function createServerConfig(
  profile: UserConfigProfile,
  bootstrap: ServerBootstrapConfig,
  nextGatewayToken: () => string = () => randomBytes(32).toString("base64url"),
  napcat: NapCatConfig = {
    enabled: false,
    adapterId: "napcat.qq.main",
    reconnectMs: NAPCAT_RECONNECT_DEFAULT_MS,
  },
): ServerConfig {
  const result = runtimeConfigSchema.safeParse(profile.runtime);
  if (!result.success) throw new ServerRuntimeConfigurationError();
  const runtime = result.data;
  assertLoopbackHost(runtime.host);
  return {
    host: runtime.host,
    port: runtime.port,
    gatewayToken: nextGatewayToken(),
    corsOrigins: runtime.corsOrigins,
    trustProxy: runtime.trustProxy,
    rateLimitMax: runtime.rateLimitMax,
    rateLimitWindowMs: runtime.rateLimitWindowMs,
    databaseUrl: runtime.databaseUrl,
    configRoot: bootstrap.configRoot,
    development: bootstrap.development,
    ...(bootstrap.conversationPermissions
      ? { conversationPermissions: bootstrap.conversationPermissions }
      : {}),
    ...(bootstrap.nativeMemoryTools ? { nativeMemoryTools: true } : {}),
    webDistPath: runtime.webDistPath,
    logLevel: runtime.logLevel,
    logFormat: runtime.logFormat,
    inboundAllowlist: runtime.inboundAllowlist,
    outboundAllowlist: runtime.outboundAllowlist,
    napcat,
  };
}

export function assertLoopbackHost(host: string): void {
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new ServerRuntimeConfigurationError(
      "Selected Profile runtime host must be loopback",
    );
  }
}

export function inspectNapCatConfig(
  configs: readonly ModuleInstanceConfig[],
): NapCatConfig {
  try {
    return readNapCatConfig(configs);
  } catch {
    return {
      enabled: true,
      adapterId: "napcat.qq.main",
      reconnectMs: NAPCAT_RECONNECT_DEFAULT_MS,
      configurationError: "configuration_invalid",
    };
  }
}

function readNapCatConfig(
  configs: readonly ModuleInstanceConfig[],
): NapCatConfig {
  const platform = configs.find(
    (item) => item.definitionId === "adapter.napcat",
  );
  if (!platform?.enabled) {
    return {
      enabled: false,
      adapterId: "napcat.qq.main",
      reconnectMs: NAPCAT_RECONNECT_DEFAULT_MS,
    };
  }
  const adapterId = "napcat.qq.main";
  const wsUrl = stringSetting(platform.settings.wsUrl);
  const selfId = stringSetting(platform.settings.selfId);
  const reconnectMs = platform.settings.reconnectMs;
  const accessToken = stringSetting(platform.settings.accessToken);
  const capture = readCaptureSettings(platform.settings);
  if (wsUrl === undefined || !isNapCatReconnectInterval(reconnectMs)) {
    throw new ServerRuntimeConfigurationError(
      "Selected Profile NapCat configuration is invalid",
    );
  }
  try {
    const protocol = new URL(wsUrl).protocol;
    if (protocol !== "ws:" && protocol !== "wss:") throw new Error();
  } catch {
    throw new ServerRuntimeConfigurationError(
      "Selected Profile NapCat WebSocket URL is invalid",
    );
  }
  return {
    enabled: true,
    adapterId,
    wsUrl,
    reconnectMs,
    ...capture,
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(selfId === undefined ? {} : { selfId }),
  };
}

function optionalText(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function stringSetting(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}
