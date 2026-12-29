/**
 * 功能概述：验证 Profile 到 ServerConfig 的读取、校验和随机网关 Token 边界。
 * 主要职责：completeProfile 提供完整配置；覆盖 bootstrap 环境、loopback 限制和 NapCat 设置。
 * 代码库关系：调用 config.ts 的 createServerConfig/readServerBootstrapConfig/assertLoopbackHost。
 * 输入输出与副作用：使用虚构连接数据，不发起外部连接；入站和出站数组分别传入宿主配置。
 */
import { describe, expect, it } from "vitest";

import type { UserConfigProfile } from "@kaguya/config";

import {
  assertLoopbackHost,
  createServerConfig,
  readServerBootstrapConfig,
} from "./config.js";

const databaseUrl = "postgresql://kaguya:secret@db.example:5432/kaguya";

describe("Profile-backed server configuration", () => {
  it("reads only bootstrap location/mode from the environment", () => {
    expect(
      readServerBootstrapConfig({
        NODE_ENV: "development",
        KAGUYA_CONFIG_ROOT: "/tmp/kaguya-config-test",
      }),
    ).toEqual({
      configRoot: "/tmp/kaguya-config-test",
      development: true,
    });
  });

  it("uses selected Profile runtime values and always generates a fresh token", () => {
    const profile = completeProfile();
    const first = createServerConfig(
      profile,
      { configRoot: "/tmp/config", development: true },
      () => "first-process-token-12345",
    );
    const second = createServerConfig(
      profile,
      { configRoot: "/tmp/config", development: true },
      () => "second-process-token-1234",
    );

    expect(first).toMatchObject({
      host: "localhost",
      port: 4100,
      databaseUrl,
      gatewayToken: "first-process-token-12345",
      logLevel: "debug",
      logFormat: "pretty",
      development: true,
      napcat: { enabled: false },
    });
    expect(second.gatewayToken).toBe("second-process-token-1234");
  });

  it("requires a complete Profile runtime without exposing its values", () => {
    const profile = { ...completeProfile(), runtime: undefined };
    expect(() =>
      createServerConfig(profile, {
        configRoot: "/tmp/config",
        development: false,
      }),
    ).toThrow("Selected Profile runtime configuration is invalid");
  });

  it("accepts only explicit loopback hosts", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(() => assertLoopbackHost(host)).not.toThrow();
    }
    for (const host of ["0.0.0.0", "192.168.1.2", "example.com"]) {
      expect(() => assertLoopbackHost(host)).toThrow("must be loopback");
    }
  });

  it("maps the global NapCat plugin configuration", () => {
    const profile = completeProfile();
    expect(
      createServerConfig(
        profile,
        {
          configRoot: "/tmp/config",
          development: false,
        },
        undefined,
        {
          enabled: true,
          adapterId: "napcat.qq.primary",
          wsUrl: "ws://127.0.0.1:3001",
          accessToken: "secret-token",
          selfId: "10001",
          reconnectMs: 500,
        },
      ).napcat,
    ).toEqual({
      enabled: true,
      adapterId: "napcat.qq.primary",
      wsUrl: "ws://127.0.0.1:3001",
      accessToken: "secret-token",
      selfId: "10001",
      reconnectMs: 500,
    });
  });

  it("keeps a plugin configuration error isolated from Profile runtime", () => {
    const profile = completeProfile();
    const result = createServerConfig(
      profile,
      {
        configRoot: "/tmp/config",
        development: false,
      },
      undefined,
      {
        enabled: true,
        adapterId: "napcat.qq.main",
        reconnectMs: 3000,
        configurationError: "configuration_invalid",
      },
    );
    expect(result.napcat).toMatchObject({
      enabled: true,
      configurationError: "configuration_invalid",
    });
    expect(result.host).toBe("localhost");
    expect(JSON.stringify(result.napcat)).not.toContain("secret");
  });

  it("ignores retired runtime variables", () => {
    expect(
      readServerBootstrapConfig({
        KAGUYA_CONFIG_ROOT: "/current/config",
        NODE_ENV: "development",
        KAGUYA_DATABASE_URL: "private-value",
        KAGUYA_HOST: "legacy-host",
        KAGUYA_NAPCAT_ACCESS_TOKEN: "legacy-token",
      }),
    ).toEqual({ configRoot: "/current/config", development: true });
  });
});

function completeProfile(
  overrides: Partial<UserConfigProfile> = {},
): UserConfigProfile {
  return {
    id: "default",
    name: "default",
    identity: {
      timeZone: "Asia/Shanghai",
    },
    ai: { providers: [] },
    runtime: {
      host: "localhost",
      port: 4100,
      databaseMode: "external",
      databaseUrl,
      webDistPath: "apps/web/dist",
      corsOrigins: [],
      trustProxy: false,
      rateLimitMax: 20,
      rateLimitWindowMs: 10_000,
      logLevel: "debug",
      logFormat: "pretty",
      inboundAllowlist: [],
      outboundAllowlist: [],
    },
    ...overrides,
  };
}

it("separates opt-in conversation permissions from inbound and outbound rules", () => {
  expect(readServerBootstrapConfig({}).conversationPermissions).toBeUndefined();
  const boot = readServerBootstrapConfig({
    KAGUYA_CONVERSATION_ACCESS: "read, query,watch",
  });
  expect(
    createServerConfig(completeProfile(), boot).conversationPermissions,
  ).toEqual(["read", "query", "watch"]);
  for (const value of ["read,write", "*", "watch", "query,discover"])
    expect(() =>
      readServerBootstrapConfig({ KAGUYA_CONVERSATION_ACCESS: value }),
    ).toThrow("KAGUYA_CONVERSATION_ACCESS");
});
