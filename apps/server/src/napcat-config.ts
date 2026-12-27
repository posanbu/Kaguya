/**
 * 功能概述：负责 selected Profile 内 NapCat 平台条目的校验和脱敏投影。
 * 主要职责：校验 WebSocket 地址与重连间隔，并构造启动配置。
 * 代码库关系：配置管理层负责 Profile 读写，`config.ts` 从同一 selected Profile
 * 生成启动配置；本模块只保留值对象转换。
 * 输入输出与副作用：本模块只转换内存值；公开状态不泄漏 token。
 * 独立 captureEnabled/captureGroups/captureQueueLimit 在启动、状态及管理保存间一致传递。
 */
import type { NapCatConfig } from "./config.js";
import {
  readCaptureSettings,
  type NapCatCaptureSettings,
} from "./napcat-capture-config.js";

export interface NapCatSettings extends NapCatCaptureSettings {
  readonly enabled: boolean;
  readonly wsUrl?: string;
  readonly accessToken?: string;
  readonly selfId?: string;
  readonly reconnectMs: number;
}

interface NapCatStatus extends NapCatCaptureSettings {
  readonly enabled: boolean;
  readonly wsUrl?: string;
  readonly hasAccessToken: boolean;
  readonly selfId?: string;
  readonly reconnectMs: number;
}

export const NAPCAT_RECONNECT_MIN_MS = 100;
export const NAPCAT_RECONNECT_MAX_MS = 3_600_000;
export const NAPCAT_RECONNECT_DEFAULT_MS = 3000;

export function isNapCatReconnectInterval(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= NAPCAT_RECONNECT_MIN_MS &&
    value <= NAPCAT_RECONNECT_MAX_MS
  );
}

export const defaultNapCatSettings: NapCatSettings = Object.freeze({
  enabled: false,
  reconnectMs: NAPCAT_RECONNECT_DEFAULT_MS,
});

export function toNapCatStatus(settings: NapCatSettings): NapCatStatus {
  return {
    ...publicNapCatSettings(settings),
    hasAccessToken: settings.accessToken !== undefined,
  };
}

export function toNapCatConfig(settings: NapCatSettings): NapCatConfig {
  if (settings.enabled && settings.wsUrl === undefined) {
    throw new Error("WebSocket URL is required when NapCat is enabled");
  }
  return {
    ...publicNapCatSettings(settings),
    adapterId: "napcat.qq.main",
    ...(settings.accessToken === undefined
      ? {}
      : { accessToken: settings.accessToken }),
  };
}

function publicNapCatSettings(
  settings: NapCatSettings,
): Omit<NapCatSettings, "accessToken"> {
  const { enabled, wsUrl, selfId, reconnectMs } = settings;
  return {
    enabled,
    ...(wsUrl === undefined ? {} : { wsUrl }),
    ...(selfId === undefined ? {} : { selfId }),
    reconnectMs,
    ...readCaptureSettings(settings as unknown as Record<string, unknown>),
  };
}

export function validateNapCatSettings(value: unknown): NapCatSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("NapCat configuration must be an object");
  }
  const record = value as Record<string, unknown>;
  const enabled = record.enabled;
  const wsUrl = optionalString(record.wsUrl);
  const accessToken = optionalString(record.accessToken);
  const selfId = optionalString(record.selfId);
  const reconnectMs = record.reconnectMs;
  if (typeof enabled !== "boolean")
    throw new Error("NapCat enabled must be a boolean");
  if (enabled && wsUrl === undefined)
    throw new Error("WebSocket URL is required when NapCat is enabled");
  if (!isNapCatReconnectInterval(reconnectMs)) {
    throw new Error(
      "Reconnect interval must be an integer between 100 and 3600000",
    );
  }
  if (wsUrl !== undefined && !/^wss?:\/\//u.test(wsUrl)) {
    throw new Error("WebSocket URL must start with ws:// or wss://");
  }
  return {
    enabled,
    ...(wsUrl === undefined ? {} : { wsUrl }),
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(selfId === undefined ? {} : { selfId }),
    reconnectMs,
    ...readCaptureSettings(record),
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}
