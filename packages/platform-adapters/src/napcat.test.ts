/**
 * 功能概述：验证 NapCat 的 action client 、OneBot 入站 adapter 与共享 JSON
 * transport 的边界，特别保证 adapter 只依赖窄 `InformationIngress`。
 * 目录用例覆盖完整查询、字符串大 ID、非法数值、超时和断线，确保不把部分结果当作可达全集。
 * 主要职责：覆盖 action 回执/超时/断线、共享 transport、入站提交、
 * self ID 过滤、错误上下文与 stop 排空 in-flight 提交。
 * 代码库关系：直接测试 `napcat.ts`，其入站消息由 `onebot.ts`正规化，
 * 服务端 supervisor 只需向 adapter 传入同一 ingress，不传数据库或模块宿主。
 * 输入输出与副作用：`FakeTransport` 在内存中触发 frame 与 close；
 * adapter 异步提交并在停止时等待已接收的消息，不产生 Core ID。
 */
import type {
  InboundReceipt,
  InformationIngress,
  PlatformInboundMessage,
} from "./types.js";
import { describe, expect, it, vi } from "vitest";

import {
  NapCatActionClient,
  NapCatOneBotAdapter,
  type JsonMessageTransport,
} from "./napcat.js";

class FakeTransport implements JsonMessageTransport {
  readonly sent: unknown[] = [];
  private messageHandler: ((message: unknown) => void) | undefined;
  private readonly closeHandlers = new Set<(error?: Error) => void>();

  sendJson(message: unknown): void {
    this.sent.push(message);
  }

  onJsonMessage(handler: (message: unknown) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandlers.add(handler);
  }

  close(): void {
    this.disconnect();
  }

  receive(message: unknown): void {
    this.messageHandler?.(message);
  }

  disconnect(error?: Error): void {
    for (const handler of this.closeHandlers) {
      handler(error);
    }
  }
}

describe("NapCatActionClient", () => {
  it("sends a private action and resolves the matching echo response", async () => {
    const transport = new FakeTransport();
    const client = new NapCatActionClient({
      adapterId: "napcat.qq.main",
      transport,
      nextEcho: () => "echo-1",
      timeoutMs: 1000,
    });

    const promise = client.sendMessage(
      { kind: "private", userId: "112233" },
      { kind: "text", text: "hi" },
    );

    expect(transport.sent).toEqual([
      {
        action: "send_private_msg",
        params: {
          user_id: 112233,
          message: [{ type: "text", data: { text: "hi" } }],
        },
        echo: "echo-1",
      },
    ]);

    transport.receive({
      status: "ok",
      retcode: 0,
      data: { message_id: 24680 },
      echo: "echo-1",
    });

    await expect(promise).resolves.toMatchObject({
      ok: true,
      adapterId: "napcat.qq.main",
      platform: "qq",
      target: { kind: "private", userId: "112233" },
      platformMessageId: "24680",
    });
  });

  it("returns failed receipts for matching failed action responses", async () => {
    const transport = new FakeTransport();
    const client = new NapCatActionClient({
      adapterId: "napcat.qq.main",
      transport,
      nextEcho: () => "echo-2",
      timeoutMs: 1000,
    });

    const promise = client.sendMessage(
      { kind: "group", groupId: "778899" },
      { kind: "text", text: "nope" },
    );
    transport.receive({
      status: "failed",
      retcode: 1404,
      wording: "group not found",
      echo: "echo-2",
    });

    await expect(promise).resolves.toMatchObject({
      ok: false,
      error: "group not found",
      target: { kind: "group", groupId: "778899" },
    });
  });
});

it("submits normalized inbound messages through the ingress only", async () => {
  const transport = new FakeTransport();
  const inboundMessages: PlatformInboundMessage[] = [];
  const ingress = ingressWith(async (message) => {
    inboundMessages.push(message);
    return receipt;
  });
  const adapter = new NapCatOneBotAdapter({
    adapterId: "napcat.qq.main",
    transport,
    now: () => new Date("2026-07-28T01:02:03.000Z"),
    ingress,
  });

  await adapter.start();
  transport.receive({ status: "ok", echo: "echo-ignored" });
  transport.receive({
    post_type: "message",
    message_type: "private",
    message_id: 123,
    user_id: 456,
    message: "hello",
  });

  await Promise.resolve();

  expect(inboundMessages).toHaveLength(1);
  expect(inboundMessages[0]).toMatchObject({
    platformMessageId: "123",
    text: "hello",
  });
  expect(inboundMessages[0]).not.toHaveProperty("traceId");
  expect(inboundMessages[0]).not.toHaveProperty("informationId");
});

it("supports an action client and adapter sharing one transport", async () => {
  const transport = new FakeTransport();
  const inboundMessages: unknown[] = [];
  const client = new NapCatActionClient({
    adapterId: "napcat.qq.main",
    transport,
    nextEcho: () => "echo-shared",
    timeoutMs: 1000,
  });
  const adapter = new NapCatOneBotAdapter({
    adapterId: "napcat.qq.main",
    transport,
    now: () => new Date("2026-07-28T01:02:03.000Z"),
    ingress: ingressWith(async (message) => {
      inboundMessages.push(message);
      return receipt;
    }),
  });

  await adapter.start();
  const receiptPromise = client.sendMessage(
    { kind: "private", userId: "112233" },
    { kind: "text", text: "hi" },
  );
  transport.receive({
    post_type: "message",
    message_type: "private",
    message_id: 123,
    user_id: 456,
    message: "hello",
  });
  transport.receive({
    status: "ok",
    data: { message_id: 24680 },
    echo: "echo-shared",
  });

  await expect(receiptPromise).resolves.toMatchObject({
    ok: true,
    platformMessageId: "24680",
  });
  await Promise.resolve();
  expect(inboundMessages).toHaveLength(1);
  expect(inboundMessages[0]).toMatchObject({
    text: "hello",
  });
  await adapter.stop();
});

it("returns an unknown receipt when a NapCat action times out", async () => {
  const transport = new FakeTransport();
  const client = new NapCatActionClient({
    adapterId: "napcat.qq.main",
    transport,
    nextEcho: () => "echo-timeout",
    timeoutMs: 10,
  });

  await expect(
    client.sendMessage(
      { kind: "group", groupId: "778899" },
      { kind: "text", text: "later" },
    ),
  ).resolves.toMatchObject({
    ok: false,
    adapterId: "napcat.qq.main",
    target: { kind: "group", groupId: "778899" },
    outcome: "unknown",
    error: "NapCat action timed out",
  });
});

it("returns unknown receipts when the NapCat transport closes", async () => {
  const transport = new FakeTransport();
  const client = new NapCatActionClient({
    adapterId: "napcat.qq.main",
    transport,
    nextEcho: () => "echo-close",
    timeoutMs: 1000,
  });

  const receiptPromise = client.sendMessage(
    { kind: "private", userId: "112233" },
    { kind: "text", text: "during-close" },
  );
  transport.close();

  await expect(receiptPromise).resolves.toMatchObject({
    ok: false,
    target: { kind: "private", userId: "112233" },
    outcome: "unknown",
    error: "NapCat connection closed",
  });
});

it("surfaces rejected inbound submissions with external message context", async () => {
  const transport = new FakeTransport();
  const dispatchError = new Error("workflow failed");
  const failures: Array<{
    error: unknown;
    context: { adapterId: string; platformMessageId: string };
  }> = [];
  const adapter = new NapCatOneBotAdapter({
    adapterId: "napcat.qq.main",
    transport,
    now: () => new Date("2026-07-28T01:02:03.000Z"),
    ingress: ingressWith(async () => Promise.reject(dispatchError)),
    onInboundError: (error, context) => {
      failures.push({ error, context });
    },
  });

  await adapter.start();
  transport.receive({
    post_type: "message",
    message_type: "private",
    self_id: 998877,
    message_id: 12345,
    user_id: 112233,
    message: "message body must not enter error context",
  });
  await adapter.stop();

  expect(failures).toEqual([
    {
      error: dispatchError,
      context: {
        adapterId: "napcat.qq.main",
        platformMessageId: "12345",
      },
    },
  ]);
});

it("stops accepting frames and drains in-flight dispatches before stopping", async () => {
  const transport = new FakeTransport();
  let finishDispatch: (() => void) | undefined;
  const dispatchGate = new Promise<void>((resolve) => {
    finishDispatch = resolve;
  });
  const dispatchedIds: string[] = [];
  const adapter = new NapCatOneBotAdapter({
    adapterId: "napcat.qq.main",
    transport,
    now: () => new Date("2026-07-28T01:02:03.000Z"),
    ingress: ingressWith(async (message) => {
      dispatchedIds.push(message.platformMessageId);
      await dispatchGate;
      return receipt;
    }),
  });

  await adapter.start();
  transport.receive({
    post_type: "message",
    message_type: "private",
    message_id: 1,
    user_id: 112233,
    message: "first",
  });

  let stopped = false;
  const stopPromise = adapter.stop().then(() => {
    stopped = true;
  });
  transport.receive({
    post_type: "message",
    message_type: "private",
    message_id: 2,
    user_id: 112233,
    message: "second",
  });
  await Promise.resolve();

  expect(dispatchedIds).toEqual(["1"]);
  expect(stopped).toBe(false);

  finishDispatch?.();
  await stopPromise;
  expect(stopped).toBe(true);
});

it("ignores inbound events for a different configured bot account", async () => {
  const transport = new FakeTransport();
  const dispatchedIds: string[] = [];
  const adapter = new NapCatOneBotAdapter({
    adapterId: "napcat.qq.main",
    expectedSelfId: "998877",
    transport,
    now: () => new Date("2026-07-28T01:02:03.000Z"),
    ingress: ingressWith(async (message) => {
      dispatchedIds.push(message.platformMessageId);
      return receipt;
    }),
  });

  await adapter.start();
  for (const [selfId, messageId] of [
    [998876, 1],
    [undefined, 2],
    [998877, 3],
  ] as const) {
    transport.receive({
      post_type: "message",
      message_type: "private",
      ...(selfId === undefined ? {} : { self_id: selfId }),
      message_id: messageId,
      user_id: 112233,
      message: "hello",
    });
  }
  await adapter.stop();

  expect(dispatchedIds).toEqual(["3"]);
});

const receipt: InboundReceipt = {
  rootInformationId: "information-1",
  deliveries: [],
};

function ingressWith(submit: InformationIngress["submit"]): InformationIngress {
  return { submit };
}

describe("NapCat reachable directory", () => {
  function directoryClient() {
    const transport = new FakeTransport();
    let echo = 0;
    const client = new NapCatActionClient({
      adapterId: "test",
      transport,
      nextEcho: () => String(++echo),
      timeoutMs: 30,
    });
    return {
      client,
      transport,
      respond: (data: unknown[]) =>
        transport.sent.forEach((request, index) => {
          transport.receive({
            echo: (request as { echo: string }).echo,
            status: "ok",
            retcode: 0,
            data: data[index],
          });
        }),
    };
  }
  it("normalizes complete account/group/friend results and preserves large string IDs", async () => {
    const f = directoryClient();
    const pending = f.client.listTargets();
    f.respond([
      { user_id: "1" },
      [{ group_id: "9007199254740993", group_name: "Group" }],
      [{ user_id: 2, nickname: "Friend" }],
    ]);
    const snapshot = await pending;
    expect(snapshot.candidates.map((c) => c.destination)).toEqual([
      { kind: "group", groupId: "9007199254740993" },
      { kind: "private", userId: "2" },
    ]);
    expect(snapshot.generation).toMatch(/:1$/u);
    expect(snapshot.selfId).toBe("1");
  });
  it("uses only consistent group counts from the existing directory response", async () => {
    const f = directoryClient();
    const pending = f.client.listTargets();
    f.respond([
      { user_id: 1 },
      [
        {
          group_id: 2,
          group_name: "A",
          member_count: 31,
          max_member_count: 200,
        },
        {
          group_id: 3,
          group_name: "B",
          member_count: 12,
          max_member_count: 10,
        },
        { group_id: 4, group_name: "C", member_count: "not a number" },
        { group_id: 5, group_name: "D", member_count: 2.5 },
        { group_id: 6, group_name: "E", member_count: -1 },
      ],
      [{ user_id: 7, nickname: "Friend", member_count: 1 }],
    ]);
    const snapshot = await pending;
    expect(snapshot.candidates.map((c) => c.groupSize)).toEqual([
      { memberCount: 31, maxMemberCount: 200 },
      { memberCount: 12 },
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(f.transport.sent).toHaveLength(3);
  });
  it("rejects incomplete and unsafe numeric responses", async () => {
    const f = directoryClient();
    const pending = f.client.listTargets();
    f.respond([
      { user_id: 1 },
      [{ group_id: 9007199254740992, group_name: "bad" }],
      [],
    ]);
    await expect(pending).rejects.toThrow("directory-unavailable");
  });
  it("fails closed on timeout or disconnect", async () => {
    const f = directoryClient();
    await expect(f.client.listTargets()).rejects.toThrow(
      "directory-unavailable",
    );
    const pending = f.client.listTargets();
    f.transport.disconnect();
    await expect(pending).rejects.toThrow("directory-unavailable");
  });
});

it("delivers group and friend recalls separately from message input, binding the signed-in account", async () => {
  const transport = new FakeTransport();
  const notices: unknown[] = [];
  const adapter = new NapCatOneBotAdapter({
    adapterId: "qq",
    expectedSelfId: "32",
    transport,
    now: () => new Date(0),
    ingress: {
      submit: async () => {
        notices.push("unexpected");
        throw Error("not text");
      },
      recall: async (event) => {
        notices.push(event);
      },
    },
  });
  await adapter.start();
  const event = {
    post_type: "notice",
    notice_type: "group_recall",
    self_id: 32,
    group_id: 48,
    user_id: 7,
    operator_id: 12,
    message_id: -115,
    time: 1,
  };
  for (const row of [
    event,
    { ...event, notice_type: "friend_recall", group_id: undefined },
    { ...event, self_id: 31 },
    { ...event, group_id: undefined },
    { ...event, echo: "response" },
    { ...event, message_id: undefined },
    { ...event, time: 1e80 },
  ])
    transport.receive(row);
  await adapter.stop();
  const shared = {
    platform: "qq",
    adapterId: "qq",
    selfId: "32",
    platformMessageId: "-115",
    occurredAt: "1970-01-01T00:00:01.000Z",
  };
  expect(notices).toEqual([
    { ...shared, target: { kind: "group", groupId: "48" } },
    { ...shared, target: { kind: "private", userId: "7" } },
  ]);
});

function reads() {
  const transport = new FakeTransport();
  let seq = 0;
  const client = new NapCatActionClient({
    adapterId: "qq",
    transport,
    nextEcho: () => String(++seq),
    timeoutMs: 1000,
  });
  const address = {
    platform: "qq",
    adapterId: "qq",
    selfId: "32",
    destination: { kind: "group", groupId: "48" },
  } as const;
  const signal = new AbortController();
  function reply(data: unknown) {
    const { echo } = transport.sent.at(-1) as { echo: string };
    transport.receive({ echo, status: "ok", retcode: 0, data });
  }
  return { transport, client, address, signal, reply };
}
it("checks returned message scope, removes transport fields and never treats an active read as text", async () => {
  const { transport, client, address, signal, reply } = reads();
  const read = () =>
    client.readConversation(
      address,
      { kind: "message", platformMessageId: "-18" },
      signal.signal,
    );
  const first = read();
  expect(transport.sent.at(-1)).toMatchObject({
    action: "get_msg",
    params: { message_id: -18 },
  });
  const row = {
    message_type: "group",
    self_id: 32,
    group_id: 48,
    message_id: -18,
    user_id: 7,
    sender: { user_id: 7, card: "M", role: "admin", area: "private" },
    time: 1,
    message: [
      { type: "text", data: { text: "ok" } },
      { type: "image", data: { url: "private" } },
    ],
    raw_message: "private",
  };
  reply(row);
  const r = await first;
  expect(r).toMatchObject({
    status: "ok",
    items: [
      {
        kind: "message",
        platformMessageId: "-18",
        text: "ok[image]",
        sender: { card: "M", groupRole: "admin" },
      },
    ],
  });
  expect(JSON.stringify(r)).not.toContain("private");
  for (const other of [
    { group_id: 49 },
    { self_id: 34 },
    { message_id: -19 },
    { group_id: undefined },
    { message_type: "private" },
  ]) {
    const pending = read();
    reply({ ...row, ...other });
    expect(await pending).toMatchObject({ status: "denied", items: [] });
  }
  const long = read();
  reply({ ...row, message: "x".repeat(4001) });
  const clipped = await long;
  expect(clipped).toMatchObject({
    status: "partial",
    items: [{ text: "x".repeat(4000) }],
  });
  const cancelled = read();
  signal.abort();
  expect(await cancelled).toMatchObject({ status: "cancelled", items: [] });
  reply(row);
  expect(transport.sent).toHaveLength(8);
});

it("paginates history within one account, counts gaps, distinguishes missing support and rejects cross-peer rows", async () => {
  const { transport, client, address, signal, reply } = reads();
  const row = {
    message_type: "group",
    self_id: 32,
    group_id: 48,
    user_id: 7,
    sender: { user_id: 7 },
    time: 10,
    message: "hi",
  };
  const group = client.readConversation(
    address,
    { kind: "history", limit: 2, cursor: "20" },
    signal.signal,
  );
  expect(transport.sent.at(-1)).toMatchObject({
    action: "get_group_msg_history",
    params: { message_seq: "20", count: 3, group_id: "48" },
  });
  reply({
    messages: [
      { ...row, message_id: 1, message_seq: 18 },
      { ...row, message_id: 2, message_seq: 19 },
      { ...row, message_id: 3, message_seq: 20 },
    ],
  });
  expect(await group).toMatchObject({
    status: "ok",
    next: "18",
    items: [{ platformMessageId: "2" }, { platformMessageId: "1" }],
  });
  const friend = {
    ...address,
    destination: { kind: "private", userId: "7" },
  } as const;
  const pm = () =>
    client.readConversation(
      friend,
      { kind: "history", limit: 3 },
      signal.signal,
    );
  const wrong = pm();
  expect(transport.sent.at(-1)).toMatchObject({
    action: "get_friend_msg_history",
    params: { user_id: "7", count: 4 },
  });
  reply({
    messages: [
      {
        ...row,
        group_id: undefined,
        message_type: "private",
        message_id: 5,
        target_id: 68,
      },
    ],
  });
  expect((await wrong).status).toBe("denied");
  const empty = pm();
  reply({ messages: [] });
  expect(await empty).toEqual({ status: "ok", items: [] });
  const unavailable = pm();
  transport.receive({
    echo: (transport.sent.at(-1) as { echo: string }).echo,
    retcode: 1404,
    status: "failed",
  });
  expect((await unavailable).status).toBe("unsupported");
  const missing = pm();
  reply({
    messages: [
      { ...row, group_id: undefined, message_type: "private", message_id: 9 },
    ],
  });
  expect(await missing).toMatchObject({
    status: "partial",
    items: [{ text: "hi" }],
  });
  await expect(
    client.readConversation(
      address,
      { kind: "history", limit: 500 },
      signal.signal,
    ),
  ).resolves.toMatchObject({ status: "denied" });
  expect(transport.sent.length).toBe(5);
});

it("bounds directories and expands only a forward referenced by a verified parent", async () => {
  const { client, address, transport, signal, reply } = reads();
  const read = (q: import("./conversation.js").ConversationQuery) =>
    client.readConversation(address, q, signal.signal);
  const member = read({ kind: "member", userId: "7" });
  expect(transport.sent.at(-1)).toMatchObject({
    action: "get_group_member_info",
    params: { group_id: "48", user_id: "7" },
  });
  const card = {
    group_id: 48,
    user_id: 7,
    card: "M",
    nickname: "K",
    role: "owner",
    age: 19,
  };
  reply(card);
  expect(await member).toEqual({
    status: "ok",
    items: [
      {
        kind: "member",
        sender: { userId: "7", card: "M", nickname: "K", groupRole: "owner" },
      },
    ],
  });
  const wrong = read({ kind: "member", userId: "9" });
  reply(card);
  expect((await wrong).status).toBe("denied");
  const group = read({ kind: "conversation" });
  reply({ group_id: 48, group_name: "G", member_count: 20, secret: "no" });
  expect(await group).toEqual({
    status: "ok",
    items: [{ kind: "conversation", name: "G", memberCount: 20 }],
  });
  const members = read({ kind: "members", limit: 1 });
  reply([card, { ...card, user_id: 8 }]);
  expect(await members).toMatchObject({
    status: "partial",
    items: [{ kind: "member" }],
  });
  const open = () =>
    read({ kind: "forward", platformMessageId: "31", limit: 1 });
  const row = {
    message_id: 31,
    group_id: 48,
    message_type: "group",
    user_id: 7,
    sender: { user_id: 7 },
    time: 1,
    message: [{ type: "forward", data: { id: "abc" } }],
  };
  const blocked = open();
  reply({ ...row, group_id: 49 });
  expect((await blocked).status).toBe("denied");
  const thread = open();
  reply(row);
  await vi.waitFor(() =>
    expect(transport.sent.at(-1)).toMatchObject({
      action: "get_forward_msg",
      params: { id: "abc" },
    }),
  );
  reply({
    message: [
      {
        type: "node",
        data: {
          name: "M",
          content: [{ type: "text", data: { text: "short" } }],
        },
      },
      { type: "node", data: { name: "K", content: "next" } },
    ],
  });
  expect(await thread).toEqual({
    status: "partial",
    items: [{ kind: "forward", name: "M", text: "short" }],
  });
  expect(transport.sent.length).toBe(7);
});
