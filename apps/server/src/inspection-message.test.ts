/**
 * 功能概述：验证受限发言的诊断投影，保留追踪编号而不重复展示发送内容。
 * 代码库关系：从真实登记的脚本观察到隔离传输，读取与管理界面相同的账本和行动接口。
 * 输入输出与副作用：仅使用临时数据库、合成标记和内存日志，不访问真实账号。
 */
import { Writable } from "node:stream";
import { it, expect, vi } from "vitest";
import { createTestingDatabase } from "@kaguya/database/testing";
import { createLogger, closeLogger } from "@kaguya/logger";
import { defineInformationModuleCatalog } from "@kaguya/sdk";
import {
  KaguyaRuntime,
  GatewayAllowlist,
  nativeToolWireName,
} from "@kaguya/runtime";
import { createInspectionService } from "./inspection.js";
import { createInspectionRedactor } from "./inspection-redaction.js";

it("keeps an observed delivery traceable without echoing its body or destination in inspection and logs", async () => {
  const database = await createTestingDatabase();
  const logs: string[] = [];
  const logger = createLogger({
    service: "test",
    level: "trace",
    stream: new Writable({
      write(chunk, _, cb) {
        logs.push(String(chunk));
        cb();
      },
    }),
  });
  const source = {
    adapterId: "test-qq",
    platform: "qq",
    destination: { kind: "private", userId: "in-person" },
  } as const;
  const target = {
    ...source,
    destination: { kind: "group", groupId: "group-sensitive-449" },
  } as const;
  const text = "message-sensitive-447";
  const shouldHide = /message-sensitive-447|group-sensitive-449/;
  const runtime = new KaguyaRuntime({
    database,
    logger,
    catalog: defineInformationModuleCatalog(),
    activations: [],
    outboundAllowlist: new GatewayAllowlist(["qq:group:*"]),
    targetDirectory: {
      listTargets: async () => ({
        generation: "one",
        selfId: "test-self",
        candidates: [{ ...target, name: "target" }],
      }),
      isCurrentGeneration: (s) => s === "one",
    },
    messageAuthority: {
      version: "test",
      allows: (m) => m.consumerId === "script",
      release: (m) => m.text === text,
    },
  });
  runtime.registerTransport({
    ...source,
    transport: {
      sendMessage: async (destination) => ({
        ok: true,
        platform: "qq",
        adapterId: source.adapterId,
        target: destination,
        platformMessageId: "out",
        raw: {},
      }),
    },
  });
  try {
    await runtime.start();
    const k = "core.message.inbound.text";
    await runtime.submit({
      platform: source.platform,
      adapterId: source.adapterId,
      platformMessageId: "in",
      selfId: "test-self",
      target: source.destination,
      sender: { userId: "in-person" },
      mentions: [],
      raw: {},
      occurredAt: new Date().toISOString(),
      text: "hello",
    });
    const [root] = await database.information.find({ kinds: [k], limit: 1 });
    const page = await database.observations.freezeNext({
      consumerId: "script",
      address: source,
      policyVersion: "v1",
      kinds: [k],
      throughInformationId: root!.informationId,
      resultKind: "agent.action.decision.v1",
      capture: "ingress",
    });
    const a = runtime.messageActions!;
    const grant = await a.propose({
      observationId: page!.observationId,
      target,
      text,
    });
    const { requestId } = await a.commit({ grantId: grant.grantId, text });
    await vi.waitFor(
      async () =>
        expect((await a.status(grant.grantId)).status).toBe("delivered"),
      { timeout: 8000, interval: 20 },
    );
    const inspector = createInspectionService({
      database,
      ledger: database.information,
      modules: () => runtime.inspectModules(),
      secrets: {},
    });
    const entries = await database.information.find({
      kinds: [
        "core.action.authorized.v1",
        "core.action.intent.v1",
        "core.action.result.v1",
        "core.delivery.requested",
      ],
      limit: 20,
    });
    const intent = entries.find((e) => e.kind === "core.action.intent.v1")!;
    expect(intent.payload.providerId).toBe("runtime.message");
    const action = await inspector.domains.action(intent.informationId, {
      scope: String(intent.payload.scope),
    });
    expect(action.action.state).toBe("succeeded");
    expect(JSON.stringify(action)).not.toMatch(shouldHide);
    expect(
      JSON.stringify(
        await inspector.atoms({ kind: "core.delivery.requested" }),
      ),
    ).not.toMatch(shouldHide);
    for (const entry of entries)
      expect(
        JSON.stringify(await inspector.detail(entry.informationId)),
        entry.kind,
      ).not.toMatch(shouldHide);
    const detail = await inspector.detail(requestId);
    expect(detail.atom.informationId).toBe(requestId);
    expect(JSON.stringify(await database.information.get(requestId))).toContain(
      text,
    );
  } finally {
    await runtime.close();
    await database.close();
    await closeLogger(logger);
  }
  expect(logs.join("")).toContain("delivery.requested");
  expect(logs.join("")).not.toMatch(shouldHide);
}, 20000);

it("omits raw and parsed message.submit arguments in nested native tool records only", () => {
  const redact = createInspectionRedactor({});
  const name = nativeToolWireName("message.submit", "1");
  const rawInput = JSON.stringify({ text: "marker-raw" });
  const record = {
    toolCalls: [
      { toolName: name, rawInput, input: { text: "marker-parsed" } },
      { toolName: "other", input: { text: "ordinary" } },
    ],
    native: {
      providerOptions: {
        openaiCompatible: { function: { name, arguments: rawInput } },
      },
    },
    intent: {
      providerId: "core.observed-message",
      toolName: "message.submit",
      scope: "marker-scope",
      target: { scope: "marker-target" },
      arguments: { text: "marker-send" },
    },
  };
  expect(JSON.stringify(redact(record))).not.toMatch(/marker-/);
  expect(JSON.stringify(redact(record))).toContain("ordinary");
  expect(record.toolCalls[0]?.input.text).toBe("marker-parsed");
});
