/**
 * 功能概述：验证 AdapterHost 生命周期、日志、入站过滤与 HTTP 状态接口。
 * 主要职责：fixture/adapter 创建隔离宿主和假连接；校验拒绝消息不调用 Runtime.submit。
 * 代码库关系：使用真实 AdapterHost、Logger 和 app，外部 transport 与 Runtime 用 spy 替代。
 * 输入输出与副作用：仅写测试日志并关闭宿主，不连接 QQ；配置样例明确分开入站和出站权限。
 */
import { Writable } from "node:stream";
import { createLogger, closeLogger } from "@kaguya/logger";
import {
  AdapterIngressUnavailableError,
  type HostedAdapter,
  type AdapterConnectionStatus,
  type PlatformInboundMessage,
  type TargetDirectorySnapshot,
} from "@kaguya/platform-adapters";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterHost } from "./adapter-host.js";
import { createHttpApplication } from "./app.js";
import type { ServerConfig } from "./config.js";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
function fixture() {
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    service: "host-test",
    level: "debug",
    stream: new Writable({
      write(chunk, _encoding, callback) {
        logs.push(JSON.parse(String(chunk)));
        callback();
      },
    }),
  });
  const host = new AdapterHost(logger, ["qq:private:allowed"]);
  cleanup.push(() => closeLogger(logger));
  return { host, logs };
}
function adapter(
  adapterId: string,
  overrides: Partial<HostedAdapter> = {},
): HostedAdapter {
  return {
    adapterId,
    type: "napcat",
    platform: "qq",
    enabled: true,
    start: async () => {},
    stop: async () => {},
    ...overrides,
  };
}
const message: PlatformInboundMessage = {
  adapterId: "qq",
  platform: "qq",
  platformMessageId: "external",
  occurredAt: "2026-09-09T00:00:00.000Z",
  text: "完整正文\nsecond line",
  mentions: [],
  target: { kind: "private", userId: "allowed" },
  sender: { userId: "allowed" },
  raw: { token: "raw-secret", url: "ws://private" },
};
it("starts independently, isolates failures and disabled/invalid adapters, sorts and clones snapshots", async () => {
  const { host } = fixture();
  const failedStop = vi.fn(async () => {});
  host.register(adapter("z"));
  host.register(
    adapter("b", {
      start: async () => {
        throw new Error("credential-secret");
      },
      stop: failedStop,
    }),
  );
  const start = vi.fn(async () => {});
  host.register(adapter("a", { enabled: false, start }));
  host.register(
    adapter("c", { configurationError: "configuration_invalid", start }),
  );
  host.finalizeRuntime(undefined, "database_unavailable");
  await host.start();
  const status = host.status();
  expect(status.adapterHostState).toBe("running");
  expect(status.adapters.map((a) => [a.adapterId, a.lifecycle])).toEqual([
    ["a", "disabled"],
    ["b", "failed"],
    ["c", "failed"],
    ["z", "running"],
  ]);
  expect(start).not.toHaveBeenCalled();
  expect(failedStop).toHaveBeenCalledOnce();
  expect(JSON.stringify(status)).not.toContain("credential-secret");
  Object.assign(status.adapters[0]!, { lifecycle: "running" });
  expect(host.status().adapters[0]?.lifecycle).toBe("disabled");
  await host.stop();
});
it("独立预热各连接的本地目录，未返回的其他账号不阻塞读取和在线复核", async () => {
  const { host } = fixture();
  const pending = Promise.withResolvers<never>();
  const snapshot = {
    generation: "open:bot",
    selfId: "bot",
    candidates: [
      {
        adapterId: "qq",
        platform: "qq",
        destination: { kind: "group" as const, groupId: "1" },
        name: "本群",
      },
    ],
  };
  const lookup = vi.fn(async () => snapshot);
  for (const id of ["slow", "qq"])
    host.register(
      adapter(id, {
        start: async (report) => report({ connectivity: "connected" }),
        targetDirectory: {
          listTargets: id === "qq" ? lookup : () => pending.promise,
          isCurrentGeneration: (generation) =>
            generation === snapshot.generation,
        },
      }),
    );
  host.finalizeRuntime({ submit: vi.fn() });
  try {
    await host.start();
    expect(lookup).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(host.peekTargets("qq")).toBeDefined());
    const observed = host.peekTargets("qq")!;
    expect(observed).toMatchObject({
      candidates: snapshot.candidates,
      selfId: "bot",
      observedAt: expect.any(String),
    });
    expect(host.peekTargets("slow")).toBeUndefined();
    expect(host.isCurrentGeneration(observed.generation)).toBe(true);
    expect(lookup).toHaveBeenCalledOnce();
    expect(await host.listTargets("qq")).toMatchObject({
      generation: observed.generation,
      candidates: snapshot.candidates,
    });
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    await host.stop();
    pending.reject(new Error("test-stop"));
    await pending.promise.catch(() => {});
  }
  expect(host.peekTargets("qq")).toBeUndefined();
});
it("刷新挂起时旧目录最多可读五分钟，不因读操作重复查询，停止后忽略迟到响应", async () => {
  vi.useFakeTimers();
  const { host } = fixture();
  const delayed = Promise.withResolvers<TargetDirectorySnapshot>();
  const snapshot = { generation: "open", selfId: "bot", candidates: [] };
  const listTargets = vi
    .fn(() => delayed.promise)
    .mockResolvedValueOnce(snapshot);
  host.register(
    adapter("qq", {
      start: async (report) => report({ connectivity: "connected" }),
      targetDirectory: { listTargets, isCurrentGeneration: () => true },
    }),
  );
  host.finalizeRuntime({ submit: vi.fn() });
  try {
    await host.start();
    await vi.advanceTimersByTimeAsync(0);
    const initial = host.peekTargets("qq");
    expect(initial?.selfId).toBe("bot");
    await vi.advanceTimersByTimeAsync(299_999);
    expect(listTargets).toHaveBeenCalledTimes(2);
    expect(host.peekTargets("qq")).toEqual(initial);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.peekTargets("qq")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(listTargets).toHaveBeenCalledTimes(2);
    await host.stop();
    delayed.resolve(snapshot);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(host.peekTargets("qq")).toBeUndefined();
    expect(listTargets).toHaveBeenCalledTimes(2);
  } finally {
    await host.stop();
    vi.useRealTimers();
  }
});
it("重连会使迟到结果失效，暂停与停止清空快照，失败的刷新不会被当成空目录", async () => {
  vi.useFakeTimers();
  const { host } = fixture();
  const delayed = Promise.withResolvers<TargetDirectorySnapshot>();
  const fresh = { generation: "new", selfId: "new-bot", candidates: [] };
  let report!: (state: AdapterConnectionStatus) => void;
  const listTargets = vi
    .fn(async (): Promise<TargetDirectorySnapshot> => fresh)
    .mockImplementationOnce(() => delayed.promise);
  host.register(
    adapter("qq", {
      start: async (notify) => {
        report = notify;
        notify({ connectivity: "connected" });
      },
      targetDirectory: { listTargets, isCurrentGeneration: () => true },
    }),
  );
  host.finalizeRuntime({ submit: vi.fn() });
  try {
    await host.start();
    expect(host.peekTargets("qq")).toBeUndefined();
    report({ connectivity: "disconnected" });
    report({ connectivity: "connected" });
    await vi.advanceTimersByTimeAsync(0);
    const view = host.peekTargets("qq");
    expect(view).toMatchObject({ selfId: "new-bot", candidates: [] });
    delayed.resolve({ generation: "old", selfId: "old-bot", candidates: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.peekTargets("qq")).toEqual(view);
    listTargets.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(240_000);
    expect(listTargets).toHaveBeenCalledTimes(3);
    expect(host.peekTargets("qq")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.peekTargets("qq")?.selfId).toBe("new-bot");
    host.pauseIngress();
    expect(host.peekTargets("qq")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500_000);
    expect(listTargets).toHaveBeenCalledTimes(4);
    host.resumeIngress();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.peekTargets("qq")?.selfId).toBe("new-bot");
    await host.stop();
    await vi.advanceTimersByTimeAsync(500_000);
    expect(listTargets).toHaveBeenCalledTimes(5);
    expect(host.peekTargets("qq")).toBeUndefined();
  } finally {
    await host.stop();
    vi.useRealTimers();
  }
});

it("updates connection snapshots before logging and clears stale retry fields", async () => {
  const { host, logs } = fixture();
  let report: (status: AdapterConnectionStatus) => void = () => {};
  host.register(
    adapter("qq", {
      start: async (callback) => {
        report = callback;
      },
    }),
  );
  await host.start();
  report({
    connectivity: "retrying",
    attempt: 1,
    nextRetryAt: "2026-09-09T00:00:01.000Z",
    errorType: "connection_failed",
  });
  expect(logs.at(-1)).toMatchObject(host.status().adapters[0]!);
  report({ connectivity: "connected", attempt: 2 });
  expect(host.status().adapters[0]).not.toHaveProperty("nextRetryAt");
  expect(host.status().adapters[0]).not.toHaveProperty("errorType");
  await host.stop();
  report({ connectivity: "connected" });
  expect(host.status().adapters[0]?.lifecycle).toBe("stopped");
});
it("logs full normalized inbound text, filters before submission and records the receipt", async () => {
  const { host, logs } = fixture();
  host.register(adapter("qq"));
  const submit = vi.fn(async () => ({
    rootInformationId: "root-1",
    deliveries: [],
  }));
  host.finalizeRuntime({ submit });
  const filtered = {
    ...message,
    target: { kind: "private" as const, userId: "denied" },
  };
  expect(host.acceptInbound(filtered)).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  expect(host.acceptInbound(message)).toBe(true);
  await host.ingress.submit(message);
  expect(logs.map((l) => l.event)).toEqual([
    "napcat.inbound.filtered",
    "napcat.inbound.submitted",
  ]);
  expect(logs[0]?.messageText).toBe(message.text);
  expect(logs.at(-1)).toMatchObject({
    rootInformationId: "root-1",
    messageText: message.text,
    target: "[REDACTED]",
    occurredAt: message.occurredAt,
  });
  expect(JSON.stringify(logs)).not.toMatch(/raw-secret|ws:\/\/private/);
});
it("rejects unavailable ingress without queueing, keeps Web synchronous and freezes binding", async () => {
  const { host, logs } = fixture();
  host.register(adapter("qq"));
  host.finalizeRuntime(undefined, "runtime_start_failed");
  host.acceptInbound(message);
  await expect(host.ingress.submit(message)).rejects.toMatchObject({
    code: "runtime_unavailable",
    reason: "runtime_start_failed",
  });
  expect(() =>
    host.webGateway.ingest({ text: message.text, requestId: "web" }),
  ).toThrow(AdapterIngressUnavailableError);
  expect(logs.map((l) => l.event)).toEqual([
    "napcat.inbound.failed",
    "web.inbound.failed",
  ]);
  expect(() =>
    host.finalizeRuntime({
      submit: async () => ({ rootInformationId: "late", deliveries: [] }),
    }),
  ).toThrow("immutable");
});
it("returns immediately for Web while observing async receipt/failure", async () => {
  const { host, logs } = fixture();
  let finish: (value: {
    rootInformationId: string;
    deliveries: [];
  }) => void = () => {};
  host.finalizeRuntime({
    submit: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  host.webGateway.ingest({ text: message.text, requestId: "web" });
  expect(logs).toEqual([]);
  finish({ rootInformationId: "web-root", deliveries: [] });
  await vi.waitFor(() =>
    expect(logs.at(-1)?.event).toBe("web.inbound.submitted"),
  );
});
it("marks all ingress stopping before stops, continues on failure and is idempotent", async () => {
  const { host } = fixture();
  const stop = vi.fn(async () => {
    expect(host.status().adapters.every((a) => a.ingress === "stopping")).toBe(
      true,
    );
    expect(() =>
      host.webGateway.ingest({ text: "late", requestId: "late" }),
    ).toThrow(AdapterIngressUnavailableError);
  });
  host.register(
    adapter("a", {
      stop: async () => {
        await stop();
        throw new Error("secret");
      },
    }),
  );
  host.register(adapter("b", { stop }));
  host.finalizeRuntime({
    submit: async () => ({ rootInformationId: "x", deliveries: [] }),
  });
  await host.start();
  const stopping = host.stop();
  expect(host.stop()).toBe(stopping);
  await expect(stopping).rejects.toThrow("Adapter shutdown failed");
  expect(stop).toHaveBeenCalledTimes(2);
  expect(host.status().adapters.map((a) => a.lifecycle)).toEqual([
    "failed",
    "stopped",
  ]);
});
it("protects the status endpoint with management scope and keeps health live while degraded", async () => {
  const { host } = fixture();
  host.register(adapter("qq"));
  host.finalizeRuntime(undefined, "database_unavailable");
  await host.start();
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    gatewayToken: "management-token",
    corsOrigins: [],
    trustProxy: false,
    rateLimitMax: 1,
    rateLimitWindowMs: 60000,
    databaseUrl: "postgresql://private",
    configRoot: "/tmp/unused",
    development: false,
    webDistPath: "/tmp/unused",
    logLevel: "silent",
    logFormat: "json",
    inboundAllowlist: [],
    outboundAllowlist: [],
    napcat: { enabled: false, adapterId: "qq", reconnectMs: 3000 },
  };
  const app = await createHttpApplication({
    config,
    adapterHost: {
      status: () => ({
        ...host.status(),
        connectionUrl: "ws://hidden",
        adapters: host.status().adapters.map((snapshot) => ({
          ...snapshot,
          accessToken: "private-secret",
        })),
      }),
    },
    webGateway: host.webGateway,
  });
  cleanup.push(() => app.close());
  expect((await app.inject("/api/v1/adapters/status")).statusCode).toBe(401);
  const response = await app.inject({
    url: "/api/v1/adapters/status",
    headers: { authorization: "Bearer management-token" },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().data).toEqual(host.status());
  expect(response.body).not.toMatch(
    /postgresql|management-token|wsUrl|accessToken|private-secret|ws:\/\/hidden/,
  );
  for (let index = 0; index < 35; index++) {
    expect(
      (
        await app.inject({
          url: "/api/v1/adapters/status",
          headers: { authorization: "Bearer management-token" },
        })
      ).statusCode,
    ).toBe(200);
  }
  const unavailable = await app.inject({
    method: "POST",
    url: "/api/v1/messages",
    headers: { authorization: "Bearer management-token" },
    payload: { text: "hello" },
  });
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.json().error.code).toBe("runtime_unavailable");
  expect((await app.inject("/healthz")).statusCode).toBe(200);
  await host.stop();
});

it("registers only usable outbound transports without coupling adapter start to Runtime", async () => {
  const { host } = fixture();
  const outboundTransport = {
    sendMessage: vi.fn(
      async (
        target: import("@kaguya/platform-adapters").PlatformMessageTarget,
      ) => ({ ok: true, adapterId: "qq", platform: "qq" as const, target }),
    ),
  };
  const start = vi.fn(async () => {});
  host.register(adapter("qq", { outboundTransport, start }));
  host.register(adapter("disabled", { outboundTransport, enabled: false }));
  host.register(
    adapter("invalid", {
      outboundTransport,
      configurationError: "configuration_invalid",
    }),
  );
  const registerTransport = vi.fn();
  host.registerTransports({
    registerTransport,
    submit: async () => ({ rootInformationId: "root", deliveries: [] }),
  });
  expect(start).not.toHaveBeenCalled();
  expect(registerTransport).toHaveBeenCalledTimes(3);
  expect(registerTransport).toHaveBeenCalledWith(
    expect.objectContaining({
      adapterId: "qq",
      platform: "qq",
      transport: expect.any(Object),
    }),
  );
  await host.start();
  expect(start).toHaveBeenCalledOnce();
  await host.stop();
});
it("reports asynchronous submission failure as one safe terminal log", async () => {
  const { host, logs } = fixture();
  host.register(adapter("qq"));
  host.finalizeRuntime({
    submit: async () => {
      throw new Error("ws://secret?token=credential");
    },
  });
  host.acceptInbound(message);
  await expect(host.ingress.submit(message)).rejects.toThrow(
    "Adapter submission failed",
  );
  expect(logs.map((log) => log.event)).toEqual(["napcat.inbound.failed"]);
  expect(logs.at(-1)?.errorType).toBe("submission_failed");
  expect(JSON.stringify(logs)).not.toMatch(/ws:\/\/secret|credential/);
});

it("enforces inbound policy at submission even when the adapter skips its filter", async () => {
  const { host } = fixture();
  const submit = vi.fn(async () => ({
    rootInformationId: "root",
    deliveries: [],
  }));
  host.finalizeRuntime({ submit });
  await expect(
    host.ingress.submit({
      ...message,
      target: { kind: "private", userId: "denied" },
    }),
  ).rejects.toThrow("source-not-allowed");
  expect(submit).not.toHaveBeenCalled();
});

it("binds reads and recalls to a granted source and discards a late response after reconnect", async () => {
  const { host, logs } = fixture();
  const recall = vi.fn(async () => {});
  const delivered = Promise.withResolvers<void>();
  const readConversation = vi.fn(async () => {
    await delivered.promise;
    return {
      status: "ok" as const,
      items: [{ kind: "conversation" as const, name: "private name" }],
    };
  });
  let notify!: (status: AdapterConnectionStatus) => void;
  const destination = { kind: "private", userId: "allowed" } as const;
  const scope = {
    platform: "qq",
    adapterId: "qq",
    selfId: "100",
    destination,
  } as const;
  host.register(
    adapter("qq", {
      conversationReader: { readConversation },
      start: async (fn) => {
        notify = fn;
        fn({ connectivity: "connected" });
      },
      targetDirectory: {
        listTargets: async () => ({
          selfId: "100",
          generation: "one",
          candidates: [{ ...scope, name: "here" }],
        }),
        isCurrentGeneration: () => true,
      },
    }),
  );
  host.finalizeRuntime({ submit: vi.fn(), recall });
  await host.start();
  await vi.waitFor(() => expect(host.peekTargets("qq")).toBeDefined());
  const access = host.conversationAccess(["read", "query"]);
  expect(access.allows(scope, "read")).toBe(true);
  expect(access.allows({ ...scope, selfId: "101" }, "read")).toBe(false);
  expect(
    access.allows(
      { ...scope, destination: { kind: "private", userId: "x" } },
      "read",
    ),
  ).toBe(false);
  expect(access.allows(scope, "discover")).toBe(false);
  expect(access.allows(scope, "watch")).toBe(false);
  const event = {
    ...scope,
    target: scope.destination,
    platformMessageId: "123",
    occurredAt: message.occurredAt,
  };
  await host.ingress.recall!(event);
  await expect(
    host.ingress.recall!({ ...event, adapterId: "other" }),
  ).rejects.toThrow("source-not-allowed");
  expect(recall).toHaveBeenCalledTimes(1);
  const result = access.readConversation!(
    scope,
    { kind: "conversation" },
    new AbortController().signal,
  );
  expect(readConversation).toHaveBeenCalledOnce();
  notify({ connectivity: "disconnected" });
  notify({ connectivity: "connected" });
  delivered.resolve();
  expect(await result).toEqual({ status: "denied", items: [] });
  expect(JSON.stringify(logs)).not.toContain("private name");
  await host.stop();
});
