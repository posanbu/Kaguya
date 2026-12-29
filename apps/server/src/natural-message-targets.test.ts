/**
 * 功能概述：以正式 Composition、Runtime、PGlite 和受控 HTTP provider 验证自然语言跨会话链路。
 * fixture 仅替换模型响应、在线目录与 transport，仍执行身份识别、Light、Heavy、授权和 durable 去重。
 * projection 只提取模板中人物/会话上下文的单行 JSON，避免把 Provider 追加的 Schema 提示当成业务数据；
 * choose 从该投影读取已解析的不透明目标引用，仍由正式授权服务执行范围和投递校验；授权正文模板保留背景和发送说明的原始账本来源。
 * 覆盖双投影的范围隔离、私聊用简称/描述选择群、目录边界、歧义与撤销后的失败关闭；
 * Light 仅获得同 adapter 群名候选与相关私聊，Heavy 不接收候选目录；所有账号、正文和凭据均为合成数据。
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  createMessageComposition,
  GROUP_LIGHT_ROUTE,
} from "@kaguya/composition";
import { createTestingDatabase } from "@kaguya/database/testing";
import { createFirstPartyModuleConfigDefaults } from "@kaguya/modules";
import {
  KaguyaRuntime,
  GatewayAllowlist,
  type RuntimeCapabilityContext,
} from "@kaguya/runtime";
import type { PlatformInboundMessage } from "@kaguya/platform-adapters";
import type { CompiledPrompt } from "@kaguya/schema";
import { afterEach, expect, it, vi } from "vitest";

const cleanups: (() => Promise<void>)[] = [];
// 两次顺序持久化等待各保留 8 秒；外层还需容纳 PGlite/Runtime 初始化与提交。
// 仅供包含重复 route 或故障重放阶段的用例使用，不改变全局超时或业务 deadline。
const sequentialWaitTestTimeoutMs = 25_000;
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const speak = {
  action: "message",
  reason: "respond",
};
const silent = { action: "silent", reason: "no-response-needed" };

async function fixture(
  outputs: unknown[],
  options: {
    memory?: boolean;
    script?: boolean;
    authority?: import("@kaguya/runtime").MessageAuthority;
    groupLight?: boolean;
    unavailable?: boolean;
    beforeOnlineLookup?: (adapterId?: string) => Promise<void>;
    duplicate?: boolean;
    composer?: () => void;
  } = {},
) {
  let generation = "test-generation";
  const candidates = [
    {
      adapterId: "test",
      platform: "qq",
      destination: { kind: "group" as const, groupId: "source-group" },
      name: "当前研究群",
      groupSize: { memberCount: 43, maxMemberCount: 100 },
    },
    {
      adapterId: "test",
      platform: "qq",
      destination: { kind: "group" as const, groupId: "other-group" },
      name: "协作群",
      groupSize: { memberCount: 17, maxMemberCount: 200 },
    },
    {
      adapterId: "test",
      platform: "qq",
      destination: { kind: "private" as const, userId: "speaker-account" },
      name: "小明",
    },
    {
      adapterId: "test",
      platform: "qq",
      destination: { kind: "private" as const, userId: "colleague-account" },
      name: "小红",
    },
    {
      adapterId: "test",
      platform: "qq",
      destination: { kind: "group" as const, groupId: "unrelated-private-id" },
      name: "无关会话",
    },
    {
      adapterId: "test",
      platform: "qq",
      destination: { kind: "private" as const, userId: "unrelated-friend" },
      name: "无关好友",
    },
    {
      adapterId: "other-adapter",
      platform: "qq",
      destination: { kind: "group" as const, groupId: "other-account-group" },
      name: "其他账号的群",
    },
  ];
  if (options.duplicate)
    candidates.push({
      ...candidates[1]!,
      destination: { kind: "group", groupId: "duplicate-group" },
    });
  const policy = new GatewayAllowlist(["qq:private:*", "qq:group:*"]);

  const database = await createTestingDatabase();
  let now = Date.parse("2026-09-12T12:00:00.000Z");
  const requests: Record<string, any>[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    requests.push(request);
    const light =
      request.model === "deepseek-light" ||
      request.model === "deepseek-group-light";
    const pending = light
      ? (outputs.shift() ?? silent)
      : request.response_format?.type === "json_object"
        ? { action: "message", text: "reply-body" }
        : "reply-body";
    const output =
      typeof pending === "function" ? await pending(request) : pending;
    if (!light) options.composer?.();
    if (output === "HTTP_FAILURE")
      return new Response("synthetic-provider-error", { status: 400 });
    return new Response(
      JSON.stringify({
        id: "mock-completion",
        model: request.model,
        object: "chat.completion",
        created: 1,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content:
                typeof output === "string" ? output : JSON.stringify(output),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const provider = createOpenAICompatible({
    name: "deepseek",
    baseURL: "https://deepseek.invalid/v1",
    apiKey: "synthetic",
    fetch,
  });
  const compose = (groupLight: boolean) =>
    createMessageComposition(
      ({ modelTier }) => ({
        providerId: "deepseek",
        modelId: `deepseek-${modelTier}`,
        model: provider.chatModel(`deepseek-${modelTier}`),
      }),
      {
        memoryEnabled: options.memory ?? false,
        nativeTaskModels: groupLight
          ? [
              {
                ...GROUP_LIGHT_ROUTE,
                resolve: () => ({
                  providerId: "deepseek",
                  modelId: "deepseek-group-light",
                  model: provider.chatModel("deepseek-group-light"),
                }),
              },
            ]
          : [],
        moduleConfigs: createFirstPartyModuleConfigDefaults("test").map((c) =>
          c.definitionId === "memory.native" && options.memory
            ? { ...c, enabled: true }
            : c,
        ),
      },
    );
  const delivered = vi.fn(async (target: PlatformInboundMessage["target"]) => ({
    ok: true as const,
    adapterId: "test",
    platform: "qq" as const,
    target,
    raw: {},
    platformMessageId: `out-${requests.length}`,
  }));
  let core: RuntimeCapabilityContext["core"];
  const start = async (groupLight = options.groupLight ?? false) => {
    const composition = compose(groupLight);
    const runtime = new KaguyaRuntime({
      ...composition,
      outboundAllowlist: policy,
      ...(options.script
        ? { messageAuthority: { version: "test", allows: () => true } }
        : {}),
      ...(options.authority ? { messageAuthority: options.authority } : {}),
      targetDirectory: {
        peekTargets: () =>
          options.unavailable
            ? undefined
            : {
                generation,
                selfId: "bot",
                observedAt: new Date(now).toISOString(),
                candidates,
              },
        listTargets: async (adapterId) => {
          await options.beforeOnlineLookup?.(adapterId);
          if (options.unavailable)
            throw new Error("synthetic-directory-failure");
          return { generation, selfId: "bot", candidates };
        },
        isCurrentGeneration: (value) => value === generation,
      },
      database,
      now: () => new Date(now),
      capabilities: (context) => {
        core = context.core;
        return composition.capabilities(context);
      },
    });
    runtime.registerTransport({
      adapterId: "test",
      platform: "qq",
      transport: { sendMessage: delivered },
    });
    await runtime.start();
    return runtime;
  };
  let runtime = await start();
  cleanups.push(async () => {
    await runtime.close();
    await database.close();
  });
  const atoms = () =>
    database.information.find({
      occurredAfter: "2020-01-01T00:00:00.000Z",
      order: "asc",
      limit: 1000,
    });
  const settle = async () => {
    await vi.waitFor(
      async () =>
        expect((await database.information.reliable.health()).pending).toBe(0),
      { timeout: 8000, interval: 20 },
    );
  };
  const message = (
    id = "m1",
    extra: Partial<PlatformInboundMessage> = {},
  ): PlatformInboundMessage => ({
    adapterId: "test",
    platform: "qq",
    platformMessageId: id,
    occurredAt: new Date(now).toISOString(),
    text: "Kaguya 请发到协作群：会议三点开始",
    selfId: "bot",
    mentions: [{ kind: "user", id: "bot" }],
    target: { kind: "group", groupId: "source-group" },
    sender: { userId: "speaker-account", nickname: "小明" },
    raw: {},
    ...extra,
  });
  return {
    database,
    requests,
    delivered,
    atoms,
    settle,
    message,
    policy,
    candidates,
    reconnect: () => {
      generation = "new-generation";
    },
    service: () => runtime.messageTargets!,
    actions: () => runtime.messageActions!,
    core: () => core,
    submit: (m: PlatformInboundMessage) => runtime.submit(m),
    restart: async (groupLight?: boolean) => {
      await runtime.close();
      runtime = await start(groupLight);
    },
    setTime: (ms: number) => {
      now += ms;
    },
  };
}

function projection(request: Record<string, any>) {
  const text = request.messages.map((m: any) => m.content).join("\n");
  const prefix = "结构化人物/会话上下文：";
  const line = text.split("\n").find((line: string) => line.startsWith(prefix));
  expect(
    line,
    "Light Prompt must include the frozen conversation projection",
  ).toBeDefined();
  return JSON.parse(line!.slice(prefix.length));
}
function choose(kind: "group" | "private", relation: string) {
  return (request: Record<string, any>) => {
    const c = projection(request).resolution.targets.find(
      (t: any) =>
        t.kind === kind && t.relation === relation && t.status === "resolved",
    );
    return {
      ...speak,
      target: {
        kind,
        reference: c?.reference ?? "missing-reference",
        instruction: "会议三点开始",
      },
    };
  };
}
it.each([
  {
    source: "group",
    text: "私聊我：会议三点开始",
    decision: choose("private", "speaker"),
    expected: "deepseek-group-light",
    destination: "private",
  },
  {
    source: "private",
    text: "发到协作群：会议三点开始",
    decision: choose("group", "mentioned"),
    expected: "deepseek-light",
    destination: "group",
  },
])(
  "group override selects by $source source even when sending to $destination",
  async ({ source, text, decision, expected, destination }) => {
    const f = await fixture([decision], { groupLight: true });
    await f.submit(
      f.message("source-route", {
        text,
        ...(source === "private"
          ? {
              target: { kind: "private", userId: "speaker-account" },
              mentions: [],
            }
          : {}),
      }),
    );
    await f.settle();
    expect(f.requests.map((r) => r.model)).toEqual([
      expected,
      "deepseek-heavy",
    ]);
    expect(f.delivered).toHaveBeenCalledTimes(1);
    expect(f.delivered.mock.calls[0]![0].kind).toBe(destination);
    const plan = (await f.atoms()).find(
      (a) =>
        a.kind === "core.model.task.requested" &&
        a.payload.taskId === "agent.light.decide",
    );
    expect(plan?.payload.selectionPolicy).toEqual(
      source === "group"
        ? { tier: "light", routeId: "agent.router.group-light" }
        : { tier: "light" },
    );
    expect(plan?.payload.resolvedModel).toMatchObject({ modelId: expected });
  },
);

it("group override provider errors do not fall back to a second model", async () => {
  const f = await fixture(["HTTP_FAILURE"], { groupLight: true });
  await f.submit(f.message("no-fallback", { text: "普通问候", mentions: [] }));
  await f.settle();
  expect(f.requests.map((r) => r.model)).toEqual(["deepseek-group-light"]);
  expect(f.delivered).not.toHaveBeenCalled();
});

it(
  "group override leaves scheduled memory formation on the original Light model",
  async () => {
    const f = await fixture([silent, { nodes: [], edges: [] }], {
      groupLight: true,
      memory: true,
    });
    await f.submit(f.message("remember", { text: "上次说的活动定在周五" }));
    await f.settle();
    f.setTime(61_000);
    await f.restart();
    await vi.waitFor(
      async () => {
        const memory = (await f.atoms()).find(
          (a) =>
            a.kind === "core.model.task.requested" &&
            a.payload.taskId === "memory.native.form",
        );
        expect(memory?.payload.selectionPolicy).toEqual({ tier: "light" });
        expect(memory?.payload.resolvedModel).toMatchObject({
          modelId: "deepseek-light",
        });
      },
      { timeout: 8000, interval: 50 },
    );
    await f.settle();
    expect(f.requests.map((r) => r.model)).toEqual([
      "deepseek-group-light",
      "deepseek-light",
    ]);
  },
  sequentialWaitTestTimeoutMs,
);

it.each([false, true])(
  "group override replays a completed Light call once across restart (previously enabled %s)",
  async (groupLight) => {
    const f = await fixture([speak], { groupLight });
    const core = f.core();
    const commit = core.commitTerminal.bind(core);
    let interrupted = false;
    const hook = vi
      .spyOn(core, "commitTerminal")
      .mockImplementation((...args) => {
        if (args[2].kind === "agent.light.decision.completed" && !interrupted) {
          interrupted = true;
          return Promise.reject(
            new Error("synthetic decision write interruption"),
          );
        }
        return commit(...args);
      });
    try {
      await f.submit(f.message("restart", { text: "普通问候" }));
      await vi.waitFor(() => expect(interrupted).toBe(true), {
        timeout: 8000,
        interval: 20,
      });
      f.setTime(10_000);
      await f.restart(true);
      await f.settle();
      expect(f.requests.map((r) => r.model)).toEqual([
        groupLight ? "deepseek-group-light" : "deepseek-light",
        "deepseek-heavy",
      ]);
      expect(f.delivered).toHaveBeenCalledTimes(1);
    } finally {
      hook.mockRestore();
    }
  },
  sequentialWaitTestTimeoutMs,
);

it.each([
  ["当前群回复", speak, "source-group", "普通问候"],
  [
    "跨群",
    choose("group", "mentioned"),
    "other-group",
    "发到协作群：会议三点开始",
  ],
  [
    "私聊我",
    choose("private", "speaker"),
    "speaker-account",
    "私聊我：会议三点开始",
  ],
  [
    "告诉某人",
    choose("private", "mentioned"),
    "colleague-account",
    "告诉小红：会议三点开始",
  ],
])(
  "%s 自动形成唯一意图与投递",
  async (_label, output, destination, text) => {
    const f = await fixture([output]);
    const message = f.message("once", {
      text: String(text),
      sender: {
        userId: "speaker-account",
        nickname: "小明",
        groupRole: "admin",
      },
    });
    await Promise.all([f.submit(message), f.submit(message)]);
    await f.settle();
    expect(f.delivered).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.delivered.mock.calls[0])).toContain(destination);
    const graph = await f.atoms();
    const intents = graph.filter(
      (a) => a.kind === "agent.router.message.intent.requested",
    );
    expect(intents).toHaveLength(1);
    expect(intents[0]!.payload).not.toHaveProperty("composition");
    expect(
      graph.filter((a) => a.kind === "agent.router.turn.completed"),
    ).toHaveLength(1);
    const plan = f.requests.find((r) => r.model === "deepseek-light")!;
    const p = projection(plan);
    expect(p.background.name).toBe("当前研究群");
    expect(p.background.currentGroup).toEqual({
      size: { memberCount: 43, maxMemberCount: 100 },
      roles: [{ label: "person-1", role: "admin" }],
    });
    expect(p.background.participants).toContainEqual(
      expect.objectContaining({
        name: "小明",
        ownerId: expect.stringMatching(/^person:/),
        nickname: "小明",
        sourceIds: expect.any(Array),
        identityStatus: "complete",
        relation: "speaker",
      }),
    );
    expect(JSON.stringify(p)).not.toContain("source-group");
    expect(JSON.stringify(p)).not.toContain("unrelated-private-id");
    expect(p.resolution.targets).toContainEqual(
      expect.objectContaining({
        name: "无关会话",
        relation: "available",
      }),
    );
    expect(JSON.stringify(p)).not.toContain("无关好友");
    expect(JSON.stringify(p)).not.toContain("其他账号的群");
    const composed = graph.find(
      (a) =>
        a.kind === "core.model.task.requested" &&
        a.payload.taskId === "agent.heavy.respond",
    )!;
    expect(composed.payload).toMatchObject(
      destination === "source-group"
        ? { outputMode: "object" }
        : { outputMode: "text" },
    );
    if (destination === "source-group") {
      expect(JSON.stringify(composed.payload.prompt)).toContain("当前研究群");
      expect(JSON.stringify(composed.payload.prompt)).toContain("小明");
    } else {
      expect(JSON.stringify(composed.payload.prompt)).not.toMatch(
        /当前研究群|小明/,
      );
    }
    expect(JSON.stringify(composed.payload.prompt)).not.toContain("无关会话");
    expect(JSON.stringify(composed.payload.prompt)).not.toContain(
      "other-group",
    );
    if (destination === "source-group") {
      const prompt = composed.payload.prompt as unknown as CompiledPrompt;
      const context = prompt.variables.find(
        (v) => v.name === "conversation_background",
      );
      expect(JSON.parse(context!.content).currentGroup).toEqual(
        p.background.currentGroup,
      );
    } else {
      expect(JSON.stringify(composed.payload.prompt)).not.toContain(
        "speaker-account",
      );
      const prompt = composed.payload.prompt as unknown as CompiledPrompt;
      expect(prompt.templateId).toBe("authorized-message-v1");
      expect(prompt.variables.map((variable) => variable.name)).toEqual([
        "background",
        "instruction",
      ]);
      const background = prompt.variables[0]!;
      expect(background.informationIds).toHaveLength(1);
      const conversation = graph.find(
        (atom) => atom.informationId === background.informationIds[0],
      )!;
      expect(conversation.kind).toBe(
        "agent.router.conversation.context.frozen",
      );
      expect(JSON.parse(background.content)).toEqual({
        scope: destination === "other-group" ? "group" : "private",
        ...(destination === "other-group"
          ? {
              targetGroup: {
                name: "协作群",
                size: { memberCount: 17, maxMemberCount: 200 },
              },
            }
          : {}),
      });
      expect(prompt.variables[1]).toEqual({
        name: "instruction",
        content: "会议三点开始",
        informationIds: [
          graph.find(
            (atom) => atom.kind === "agent.router.message.target.authorized",
          )!.informationId,
        ],
      });
      const turn = graph.find(
        (a) => a.kind === "agent.router.turn.context.completed",
      )!;
      const decision = graph.find(
        (a) => a.kind === "agent.light.decision.completed",
      )!;
      await Promise.all([
        f.service().route(turn, decision),
        f.service().route(turn, decision),
      ]);
      await f.settle();
      expect(f.delivered).toHaveBeenCalledTimes(1);
    }
  },
  sequentialWaitTestTimeoutMs,
);
it.each([
  "去项目群里问一下：会议三点开始吗？",
  "去讨论科研项目的那个群问一下：会议三点开始吗？",
])("私聊根据简称或描述选择群：%s", async (text) => {
  const groupName = "科研项目协作讨论群";
  const f = await fixture([
    (request: Record<string, any>) => {
      const p = projection(request);
      expect(p.background.scope).toBe("private");
      expect(p.background).not.toHaveProperty("currentGroup");
      const target = p.resolution.targets.find(
        (t: any) => t.name === groupName,
      );
      expect(target).toMatchObject({
        kind: "group",
        status: "resolved",
        relation: "available",
        reference: expect.any(String),
        groupSize: { memberCount: 17, maxMemberCount: 200 },
      });
      expect(p.resolution.targets).toContainEqual(
        expect.objectContaining({ name: "科研设备采购群" }),
      );
      return {
        ...speak,
        target: {
          kind: "group",
          reference: target.reference,
          instruction: "问一下会议是否三点开始",
        },
      };
    },
  ]);
  f.candidates[1]!.name = groupName;
  f.candidates[4]!.name = "科研设备采购群";
  expect(text).not.toContain(groupName);
  await f.submit(
    f.message("private-request", {
      text,
      target: { kind: "private", userId: "speaker-account" },
      mentions: [],
    }),
  );
  await f.settle();
  expect(f.delivered).toHaveBeenCalledTimes(1);
  expect(f.delivered.mock.calls[0]![0]).toEqual({
    kind: "group",
    groupId: "other-group",
  });
  expect(f.requests.map((r) => r.model)).toEqual([
    "deepseek-light",
    "deepseek-heavy",
  ]);
  const heavy = JSON.stringify(f.requests[1]);
  expect(heavy).toContain("问一下会议是否三点开始");
  expect(heavy).toContain(groupName);
  expect(heavy).toContain("targetGroup");
  expect(heavy).not.toContain("other-group");
  expect(heavy).not.toContain("科研设备采购群");
});

it.each(["允许", "撤销"])(
  "私聊指定群时，即使普通派发先消费决策也不回退私聊，复核结果为%s",
  async (mode) => {
    const f = await fixture([choose("group", "mentioned")]);
    const service = f.service();
    const route = service.route.bind(service);
    const release = Promise.withResolvers<void>();
    const held = vi
      .spyOn(service, "route")
      .mockImplementation(async (...args) => {
        await release.promise;
        return route(...args);
      });
    try {
      await f.submit(
        f.message("delayed-group-route", {
          target: { kind: "private", userId: "speaker-account" },
          mentions: [],
        }),
      );
      // 等待普通订阅确认消费，精确复现目标目录复核较慢的顺序。
      await vi.waitFor(
        async () => {
          expect(held).toHaveBeenCalledOnce();
          const decision = held.mock.calls[0]![1];
          const receipt = await f.database.sql.query<{ state: string }>(
            "SELECT state FROM information_deliveries WHERE information_id=$1 AND subscription_id LIKE '%:agent.router.dispatch-light'",
            [decision.informationId],
          );
          expect(receipt.rows).toEqual([{ state: "acked" }]);
        },
        { timeout: 8000, interval: 20 },
      );
      expect(
        (await f.atoms()).filter(
          (a) => a.kind === "agent.router.message.intent.requested",
        ),
      ).toHaveLength(0);
      expect(f.requests).toHaveLength(1);
      if (mode === "撤销") f.reconnect();
    } finally {
      release.resolve();
      held.mockRestore();
    }
    await f.settle();
    const graph = await f.atoms();
    const intents = graph.filter(
      (a) => a.kind === "agent.router.message.intent.requested",
    );
    if (mode === "撤销") {
      expect(intents).toHaveLength(0);
      expect(f.requests).toHaveLength(1);
      expect(f.delivered).not.toHaveBeenCalled();
      expect(
        graph.find((a) => a.kind === "agent.router.turn.failed")?.payload
          .reason,
      ).toBe("target-unavailable");
      return;
    }
    expect(intents).toHaveLength(1);
    const authorization = graph.find(
      (a) => a.kind === "agent.router.message.target.authorized",
    )!;
    expect(intents[0]!.references).toContainEqual({
      relation: "agent:target-authorization",
      informationId: authorization.informationId,
    });
    expect(f.delivered.mock.calls.map(([target]) => target)).toEqual([
      { kind: "group", groupId: "other-group" },
    ]);
  },
  sequentialWaitTestTimeoutMs,
);

it("候选在容量检查前按权限过滤，额外群名不进入冻结背景或提示词", async () => {
  const f = await fixture([
    { ...speak, target: { kind: "unresolved", reason: "unauthorized" } },
  ]);
  vi.spyOn(f.policy, "allowsDestination").mockImplementation(
    (_platform, destination) => destination.kind === "private",
  );
  for (let i = 0; i < 101; ++i)
    f.candidates.push({
      ...f.candidates[1]!,
      name: "隐藏目录",
      destination: { kind: "group", groupId: "deny-" + i },
    });
  await f.submit(
    f.message("denied-private-request", {
      text: "去合作的群问一下会议时间",
      target: { kind: "private", userId: "speaker-account" },
      mentions: [],
    }),
  );
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
  expect(f.requests).toHaveLength(1);
  expect(projection(f.requests[0]!).resolution).toMatchObject({
    status: "available",
    targets: [{ kind: "private", status: "resolved" }],
  });
  const frozen = (await f.atoms()).find(
    (a) => a.kind === "agent.router.conversation.context.frozen",
  );
  expect(frozen).toBeDefined();
  for (const value of [frozen!.payload, f.requests[0]]) {
    expect(JSON.stringify(value)).not.toMatch(
      /协作群|当前研究群|无关会话|隐藏目录/u,
    );
  }
  expect(
    (await f.atoms()).find((a) => a.kind === "agent.router.turn.failed")
      ?.payload.reason,
  ).toBe("target-unauthorized");
});

it("简称同时符合多个不同群名时可以拒绝选择", async () => {
  const f = await fixture([
    (request: Record<string, any>) => {
      const groups = projection(request).resolution.targets.filter(
        (t: any) => t.kind === "group" && t.name.includes("项目"),
      );
      expect(groups).toHaveLength(2);
      expect(
        groups.every(
          (t: any) => t.status === "resolved" && t.relation === "available",
        ),
      ).toBe(true);
      return {
        ...speak,
        target: { kind: "unresolved", reason: "ambiguous" },
      };
    },
  ]);
  f.candidates[1]!.name = "科研项目协作讨论群";
  f.candidates[4]!.name = "教学项目协作讨论群";
  await f.submit(
    f.message("ambiguous-private-request", {
      text: "去项目群问一下会议时间",
      target: { kind: "private", userId: "speaker-account" },
      mentions: [],
    }),
  );
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
  expect(f.requests).toHaveLength(1);
  expect(
    (await f.atoms()).find((a) => a.kind === "agent.router.turn.failed")
      ?.payload.reason,
  ).toBe("target-ambiguous");
});

it.each([96, 97])("群目录增加 %i 个候选时遵守完整快照上限", async (extra) => {
  const f = await fixture([
    (request: Record<string, any>) => {
      const p = projection(request);
      if (extra === 97) {
        expect(p.resolution).toEqual({ status: "unavailable", targets: [] });
        return {
          ...speak,
          target: { kind: "unresolved", reason: "unreachable" },
        };
      }
      expect(p.resolution.status).toBe("available");
      expect(p.resolution.targets).toHaveLength(100);
      return choose("group", "mentioned")(request);
    },
  ]);
  for (let i = 0; i < extra; i++)
    f.candidates.push({
      adapterId: "test",
      platform: "qq",
      destination: { kind: "group", groupId: `extra-${i}` },
      name: `其他群 ${i}`,
    });
  await f.submit(f.message());
  await f.settle();
  expect(f.delivered).toHaveBeenCalledTimes(extra === 96 ? 1 : 0);
  if (extra === 96)
    expect(f.delivered.mock.calls[0]![0]).toEqual({
      kind: "group",
      groupId: "other-group",
    });
  else
    expect(
      (await f.atoms()).find((a) => a.kind === "agent.router.turn.failed")
        ?.payload.reason,
    ).toBe("target-unreachable");
});

it("无法解析目标时关闭且不回退当前群", async () => {
  const reason = "unreachable";
  const f = await fixture([
    { ...speak, target: { kind: "unresolved", reason } },
  ]);
  await f.submit(f.message());
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
  expect(
    (await f.atoms()).find((a) => a.kind === "agent.router.turn.failed")
      ?.payload.reason,
  ).toBe(`target-${reason}`);
  expect(f.requests).toHaveLength(1);
});
it("隐藏的同名群不会使可见群变成唯一匹配", async () => {
  const f = await fixture(
    [{ ...speak, target: { kind: "unresolved", reason: "ambiguous" } }],
    { duplicate: true },
  );
  vi.spyOn(f.policy, "allowsDestination").mockImplementation(
    (_platform, target) =>
      target.kind !== "group" || target.groupId !== "duplicate-group",
  );
  await f.submit(f.message());
  await f.settle();
  expect(
    projection(f.requests[0]!).resolution.targets.filter(
      (target: { name: string }) => target.name === "协作群",
    ),
  ).toEqual([
    expect.objectContaining({ status: "ambiguous", reference: null }),
  ]);
  expect(f.delivered).not.toHaveBeenCalled();
});
it("同名群不暴露可选择引用", async () => {
  const f = await fixture(
    [
      (request: Record<string, any>) => {
        const targets = projection(request).resolution.targets.filter(
          (t: any) => t.name === "协作群",
        );
        expect(targets).toHaveLength(2);
        expect(
          targets.every(
            (t: any) => t.status === "ambiguous" && t.reference === null,
          ),
        ).toBe(true);
        return {
          ...speak,
          target: { kind: "unresolved", reason: "ambiguous" },
        };
      },
    ],
    { duplicate: true },
  );
  await f.submit(f.message());
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
});
it("在线目录悬挂时普通接话不等查询，角色、称呼与引用仍可读", async () => {
  const hold = Promise.withResolvers<void>();
  const online = vi.fn(() => hold.promise);
  const f = await fixture([speak], {
    beforeOnlineLookup: online,
    unavailable: true,
  });
  try {
    await f.submit(
      f.message("same-group", {
        text: "今天下午有空吗",
        sender: {
          userId: "speaker-account",
          nickname: "小明",
          card: "组长",
          groupRole: "admin",
        },
        replyTo: {
          platformMessageId: "earlier",
          senderId: "colleague-account",
        },
      }),
    );
    await vi.waitFor(
      () => {
        expect(
          online.mock.calls.length + f.delivered.mock.calls.length,
        ).toBeGreaterThan(0);
      },
      { timeout: 8000 },
    );
    expect(online).not.toHaveBeenCalled();
    await f.settle();
    const { background, resolution } = projection(f.requests[0]!);
    expect(resolution).toEqual({ status: "unavailable", targets: [] });
    expect(background.currentGroup.roles).toEqual([
      { label: "person-1", role: "admin" },
    ]);
    expect(background.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "组长",
          relation: "speaker",
          identityStatus: "complete",
        }),
        expect.objectContaining({ relation: "replied-to" }),
      ]),
    );
    expect(f.delivered.mock.calls.map(([target]) => target)).toEqual([
      { kind: "group", groupId: "source-group" },
    ]);
    expect(online).not.toHaveBeenCalled();
  } finally {
    hold.resolve();
  }
});
it("登录账号不匹配时隐藏目录，保持本地会话可用", async () => {
  const online = vi.fn(async () => {});
  const f = await fixture([speak], { beforeOnlineLookup: online });
  await f.submit(
    f.message("different-account", {
      selfId: "other-bot",
      mentions: [{ kind: "user", id: "other-bot" }],
      text: "今天下午有空吗",
    }),
  );
  await f.settle();
  const view = projection(f.requests[0]!);
  expect(view.resolution).toEqual({ status: "unavailable", targets: [] });
  expect(view.background.name).toBe("当前群聊");
  expect(JSON.stringify(view)).not.toMatch(/当前研究群|协作群|无关会话/);
  expect(online).not.toHaveBeenCalled();
  expect(f.delivered).toHaveBeenCalledOnce();
});
it("目录不可用仍为普通对话提供本轮人物背景", async () => {
  const f = await fixture([speak], { unavailable: true });
  await f.submit(f.message());
  await f.settle();
  expect(JSON.stringify(f.requests[0]!.messages)).toContain(
    "resolution.status=unavailable",
  );
  expect(projection(f.requests[0]!).resolution).toEqual({
    status: "unavailable",
    targets: [],
  });
  expect(
    JSON.stringify(f.requests.find((r) => r.model === "deepseek-heavy")),
  ).toContain("小明");
  expect(f.delivered).toHaveBeenCalledTimes(1);
});
it.each([
  "撤销白名单",
  "移除目标",
  "重连",
  "原群改名",
  "新增同名群",
  "同一群名冲突",
])("正文生成期间%s，最终校验禁止投递", async (mode) => {
  let invalidate = () => {};
  const f = await fixture([choose("group", "mentioned")], {
    composer: () => invalidate(),
  });
  invalidate = () => {
    if (mode === "撤销白名单")
      vi.spyOn(f.policy, "allowsDestination").mockReturnValue(false);
    else if (mode === "移除目标") f.candidates.splice(1, 1);
    else if (mode === "原群改名") f.candidates[1]!.name = "会话已更名";
    else if (mode === "新增同名群")
      f.candidates[4]!.name = f.candidates[1]!.name;
    else if (mode === "同一群名冲突")
      f.candidates.push({ ...f.candidates[1]!, name: "另一份目录名称" });
    else f.reconnect();
  };
  await f.submit(f.message());
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
  expect((await f.atoms()).some((a) => a.kind === "core.delivery.failed")).toBe(
    true,
  );
  expect(
    (await f.atoms()).some((a) => a.kind === "agent.router.turn.failed"),
  ).toBe(true);
});
it("自动跨群只复核原连接，缓存命中不能代替在线验证", async () => {
  const lookup = vi.fn(async (id?: string) => {
    if (id !== "test") throw new Error("other-adapter-offline");
  });
  const f = await fixture([choose("group", "mentioned")], {
    beforeOnlineLookup: lookup,
  });
  await f.submit(f.message());
  await f.settle();
  expect(lookup).toHaveBeenCalledWith("test");
  expect(f.delivered.mock.calls.map(([target]) => target)).toEqual([
    { kind: "group", groupId: "other-group" },
  ]);
});
it("伪造目标引用被拒绝", async () => {
  const f = await fixture([
    {
      ...speak,
      target: {
        kind: "private",
        reference: "invented",
        instruction: "会议三点开始",
      },
    },
  ]);
  await f.submit(f.message());
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
  expect(
    (await f.atoms()).find((a) => a.kind === "agent.router.turn.failed")
      ?.payload.reason,
  ).toBe("target-not-found");
});

it(
  "意图写入失败后重放原 Light 决策，不重复模型或投递",
  async () => {
    const f = await fixture([choose("group", "mentioned")]);
    const register = f.core().registerOnce.bind(f.core());
    let interrupted = false;
    const hook = vi
      .spyOn(f.core(), "registerOnce")
      .mockImplementation((...args) => {
        if (
          args[2].kind === "agent.router.message.intent.requested" &&
          !interrupted
        ) {
          interrupted = true;
          return Promise.reject(
            new Error("synthetic intent write interruption"),
          );
        }
        return register(...args);
      });
    try {
      await f.submit(f.message());
      await vi.waitFor(() => expect(interrupted).toBe(true), {
        timeout: 8000,
        interval: 20,
      });
      f.setTime(10000);
      await f.settle();
      expect(f.requests.map((r) => r.model)).toEqual([
        "deepseek-light",
        "deepseek-heavy",
      ]);
      expect(f.delivered).toHaveBeenCalledTimes(1);
      expect(f.delivered.mock.calls[0]![0]).toEqual({
        kind: "group",
        groupId: "other-group",
      });
      const graph = await f.atoms();
      const intents = graph.filter(
        (a) => a.kind === "agent.router.message.intent.requested",
      );
      expect(intents).toHaveLength(1);
      expect(intents[0]!.references).toContainEqual({
        relation: "agent:target-authorization",
        informationId: graph.find(
          (a) => a.kind === "agent.router.message.target.authorized",
        )!.informationId,
      });
    } finally {
      hook.mockRestore();
    }
  },
  sequentialWaitTestTimeoutMs,
);
it("跨会话不能复用重启前的冻结引用", async () => {
  const f = await fixture([choose("group", "mentioned")]);
  await f.submit(f.message());
  await f.settle();
  const graph = await f.atoms();
  const turn = graph.find(
    (a) => a.kind === "agent.router.turn.context.completed",
  )!;
  const decision = graph.find(
    (a) => a.kind === "agent.light.decision.completed",
  )!;
  await f.restart();
  const result = await f.service().route(turn, decision);
  expect(result.status).toBe("failed");
  expect(f.delivered).toHaveBeenCalledTimes(1);
});

it("仅入站获准不会暴露其他会话的候选或引用", async () => {
  const f = await fixture([
    (request: Record<string, any>) => {
      const group = projection(request).resolution.targets.find(
        (t: any) => t.name === "协作群",
      );
      expect(group).toBeUndefined();
      expect(projection(request).resolution.targets).toEqual([
        expect.objectContaining({ name: "当前研究群", relation: "current" }),
      ]);
      return {
        ...speak,
        target: { kind: "unresolved", reason: "unauthorized" },
      };
    },
  ]);
  vi.spyOn(f.policy, "allowsDestination").mockImplementation(
    (_platform, destination) =>
      destination.kind === "group" && destination.groupId === "source-group",
  );
  await f.submit(f.message());
  await f.settle();
  expect(f.delivered).not.toHaveBeenCalled();
  expect(
    (await f.atoms()).find((a) => a.kind === "agent.router.turn.failed")
      ?.payload.reason,
  ).toBe("target-unauthorized");
});

it(
  "injects people seen only in frozen history into Light, Heavy and person cards",
  async () => {
    const f = await fixture([silent, speak], { memory: true });
    await f.submit(
      f.message("earlier", {
        text: "Kaguya 早上好",
        sender: { userId: "earlier-person", nickname: "背景人物" },
      }),
    );
    await f.settle();
    const first = (await f.atoms()).find(
      (a) => a.kind === "agent.situation.frozen",
    )!;
    const firstMemory = (first.payload.frame as any).memory;
    const person = firstMemory.participants.find(
      (p: any) => p.accountId === "earlier-person",
    );
    expect(person.ownerId).toMatch(/^person:/);
    const basic = firstMemory.fixed.find(
      (n: any) => n.metadata.ownerId === person.ownerId,
    );
    expect(basic).toBeDefined();
    await f.database.memoryGraph.native.publish({
      operationId: "background-person-summary",
      actor: "manual",
      nodes: [
        {
          expectedRevision: basic.metadata.revision,
          node: {
            id: basic.id,
            content: "此前在本群见过其发言，尚无相互介绍的记录。",
            metadata: {
              system: "native-v1",
              kind: "person",
              ownerId: person.ownerId,
              scope: firstMemory.scope,
              level: 0,
              revision: basic.metadata.revision + 1,
              status: "active",
              locked: false,
              sourceIds: [],
              aliases: [],
              tags: [],
              occurredAt: firstMemory.frozenAt,
            },
          },
        },
      ],
    });
    f.setTime(2000);
    await f.submit(f.message("current", { text: "Kaguya 月相是怎么形成的？" }));
    await f.settle();
    const plan = f.requests.filter((r) => r.model === "deepseek-light").at(-1)!;
    expect(projection(plan).background.participants).toContainEqual(
      expect.objectContaining({
        name: "背景人物",
        ownerId: person.ownerId,
        relation: "participant",
      }),
    );
    const graph = await f.atoms();
    const prompts = graph
      .filter((a) => a.kind === "core.model.task.requested")
      .map((a) => a.payload.prompt as unknown as CompiledPrompt)
      .filter((p) => p?.variables?.some((v) => v.name === "native_memory"))
      .map((p) => ({
        kind: p.kind,
        memory: JSON.parse(
          p.variables.find((v) => v.name === "native_memory")!.content,
        ),
      }))
      .filter((p) =>
        p.memory.fixed.some(
          (n: any) =>
            n.metadata.ownerId === person.ownerId &&
            n.metadata.revision === basic.metadata.revision + 1,
        ),
      );
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(prompts.map((p) => p.kind)).size).toBeGreaterThanOrEqual(2);
    expect(
      prompts.every((p) =>
        p.memory.fixed.some(
          (n: any) =>
            n.metadata.ownerId === person.ownerId &&
            n.content.includes("尚无相互介绍"),
        ),
      ),
    ).toBe(true);
    expect((first.payload.frame as any).memory.fixed).toContainEqual(basic);
    expect(basic.content).not.toContain("尚无相互介绍");
  },
  sequentialWaitTestTimeoutMs,
);

it.each(["script", "automatic"])(
  "delivers independent script and router actions when %s submits first",
  async (first) => {
    let submitScript: () => Promise<{ requestId: string }>;
    let scriptRequest: string | undefined;
    const f = await fixture(
      [
        async () => {
          if (first === "script")
            scriptRequest = (await submitScript()).requestId;
          return speak;
        },
      ],
      { script: true },
    );
    submitScript = async () => {
      const [input] = await f.database.information.find({
        kinds: ["core.message.inbound.text"],
        limit: 1,
      });
      const address = {
        platform: "qq",
        adapterId: "test",
        destination: { kind: "group" as const, groupId: "source-group" },
      };
      const observed = await f.database.observations.freezeNext({
        consumerId: "script",
        policyVersion: "v1",
        address,
        kinds: ["core.message.inbound.text"],
        resultKind: "agent.action.decision.v1",
        capture: "ingress",
        throughInformationId: input!.informationId,
      });
      const draft = {
        observationId: observed!.observationId,
        target: address,
        operationId: "reply",
        text: "script-output",
      };
      const grant = await f.actions().propose(draft);
      return f.actions().commit({ grantId: grant.grantId, text: draft.text });
    };
    await f.submit(f.message("shared", { text: "ordinary-input" }));
    await f.settle();
    if (first === "automatic") {
      scriptRequest = (await submitScript()).requestId;
      await f.settle();
    }
    expect(f.requests.map((r) => r.model)).toEqual([
      "deepseek-light",
      "deepseek-heavy",
    ]);
    const expected =
      first === "script"
        ? ["script-output", "reply-body"]
        : ["reply-body", "script-output"];
    expect(f.delivered).toHaveBeenCalledTimes(2);
    for (const [index, text] of expected.entries()) {
      expect(f.delivered).toHaveBeenNthCalledWith(
        index + 1,
        { kind: "group", groupId: "source-group" },
        expect.objectContaining({ text }),
        expect.anything(),
      );
    }
    const atoms = await f.atoms();
    const receipts = atoms.filter((a) => a.kind === "core.delivery.delivered");
    expect(receipts).toHaveLength(2);
    expect(
      receipts.filter((a) =>
        a.references.some((r) => r.informationId === scriptRequest),
      ),
    ).toHaveLength(1);
    expect(atoms.filter((a) => a.kind === "core.delivery.failed")).toHaveLength(
      0,
    );
  },
  sequentialWaitTestTimeoutMs,
);

it.each([
  [false, true],
  [true, true],
  [false, false],
] as const)(
  "keeps private events outside the group model input (memory %s, sent %s)",
  async (memory, sent) => {
    const f = await fixture([choose("group", "mentioned"), speak], { memory });
    if (!sent) f.delivered.mockRejectedValueOnce(new Error("missing-receipt"));
    await f.submit(
      f.message("private-marker", {
        target: { kind: "private", userId: "speaker-account" },
        text: "去协作群说会议三点开始。PRIVATE_NOTE_849",
        mentions: [],
        sender: { userId: "speaker-account", nickname: "PRIVATE_ALIAS_049" },
      }),
    );
    await f.settle();
    expect(f.requests.map((r) => r.model)).toEqual([
      "deepseek-light",
      "deepseek-heavy",
    ]);
    expect(JSON.stringify(f.requests[0])).toContain("PRIVATE_NOTE_849");
    expect(JSON.stringify(f.requests[1])).toContain("会议三点开始");
    expect(JSON.stringify(f.requests[1])).not.toMatch(
      /PRIVATE_NOTE_849|PRIVATE_ALIAS_049|speaker-account/,
    );
    await f.submit(
      f.message("public-marker", {
        target: { kind: "group", groupId: "other-group" },
        text: "PUBLIC_MARKER_923",
        sender: { userId: "other", nickname: "Visitor" },
      }),
    );
    await f.settle();
    expect(f.requests.slice(2).map((r) => r.model)).toEqual([
      "deepseek-light",
      "deepseek-heavy",
    ]);
    for (const request of f.requests.slice(2)) {
      expect(JSON.stringify(request)).toContain("PUBLIC_MARKER_923");
      expect(JSON.stringify(request).includes("reply-body")).toBe(sent);
      expect(JSON.stringify(request)).not.toMatch(
        /PRIVATE_NOTE_849|PRIVATE_ALIAS_049|speaker-account/,
      );
    }
    expect(f.delivered).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.delivered.mock.calls)).not.toMatch(
      /PRIVATE_NOTE_849|PRIVATE_ALIAS_049|speaker-account/,
    );
  },
  sequentialWaitTestTimeoutMs,
);

it.each(["instruction", "message", "released"])(
  "binds legacy automatic cross-audience release at %s",
  async (stop) => {
    const exposures: string[] = [];
    const operations = new Set<string>();
    const f = await fixture([choose("group", "mentioned")], {
      authority: {
        version: "v-1",
        allows: () => true,
        release: (input) => {
          exposures.push(input.phase);
          operations.add(input.operationId);
          return (
            input.origin === "automatic" &&
            input.source.destination.kind === "private" &&
            input.target.destination.kind === "group" &&
            input.phase !== stop &&
            input.text ===
              (input.phase === "instruction" ? "会议三点开始" : "reply-body")
          );
        },
      },
    });
    await f.submit(
      f.message("release-private", {
        target: { kind: "private", userId: "speaker-account" },
        text: "去协作群告知会议三点开始",
        mentions: [],
      }),
    );
    await f.settle();
    expect(exposures).toContain("instruction");
    const choice = (await f.atoms()).find(
      (a) => a.kind === "agent.light.decision.completed",
    )!;
    expect([...operations]).toEqual([`automatic:${choice.informationId}`]);
    if (stop !== "instruction") expect(exposures).toContain("message");
    expect(f.requests).toHaveLength(stop === "instruction" ? 1 : 2);
    expect(f.delivered).toHaveBeenCalledTimes(stop === "released" ? 1 : 0);
  },
  sequentialWaitTestTimeoutMs,
);

it(
  "retains same-audience native history across turns and uses the last scoped freeze as its scan boundary",
  async () => {
    const f = await fixture([speak, speak, speak]);
    await f.submit(f.message("anchor-a", { text: "first-local-marker" }));
    await f.settle();
    const first = (await f.atoms()).find(
      (a) => a.kind === "agent.router.turn.context.completed",
    )!;
    const find = vi.spyOn(f.database.information, "find");
    try {
      await f.submit(f.message("anchor-b", { text: "second-local-marker" }));
      await f.settle();
      const reads = find.mock.calls
        .map(([q]) => q)
        .filter(
          (q) =>
            q.kinds?.includes("core.model.task.completed") &&
            q.payloadContains?.taskId === "agent.heavy.respond" &&
            q.registrationOrder &&
            !q.informationIds,
        );
      expect(reads.length).toBeGreaterThan(0);
      expect(
        reads.every((q) => q.afterInformationId === first.informationId),
      ).toBe(true);
    } finally {
      find.mockRestore();
    }
    await f.restart();
    await f.submit(f.message("anchor-c", { text: "third-local-marker" }));
    await f.settle();
    const heavy = f.requests.filter((r) => r.model === "deepseek-heavy");
    expect(heavy).toHaveLength(3);
    expect(JSON.stringify(heavy[2])).toContain("first-local-marker");
    expect(JSON.stringify(heavy[2])).toContain("second-local-marker");
    expect(
      heavy[2]!.messages.filter((m: any) => m.role === "assistant"),
    ).toHaveLength(2);
  },
  sequentialWaitTestTimeoutMs,
);
