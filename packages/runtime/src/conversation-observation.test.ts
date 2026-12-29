import { createTestingDatabase } from "@kaguya/database/testing";
import { defineInformationModuleCatalog } from "@kaguya/sdk";
import type { PlatformInboundMessage } from "@kaguya/platform-adapters";
import { afterEach, it, expect, vi } from "vitest";
import type { ConversationAccess } from "./conversation-observation.js";
import { KaguyaRuntime } from "./runtime.js";

const message: PlatformInboundMessage = {
  platform: "qq",
  adapterId: "qq.main",
  selfId: "100",
  platformMessageId: "501",
  target: { kind: "group", groupId: "42" },
  sender: { userId: "9", card: "M", groupRole: "admin" },
  text: "first",
  mentions: [],
  occurredAt: "2026-12-29T05:00:00.000Z",
  raw: {},
};
const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (dispose.length) await dispose.pop()!();
});
async function host(
  conversationAccess: ConversationAccess = { allows: () => true },
) {
  const database = await createTestingDatabase();
  dispose.push(() => database.close());
  const start = async () => {
    const runtime = new KaguyaRuntime({
      database,
      conversationAccess,
      catalog: defineInformationModuleCatalog(),
      activations: [],
    });
    dispose.push(() => runtime.close());
    await runtime.start();
    return runtime;
  };
  return { database, start, runtime: await start() };
}
it("gives concurrent and reconnected QQ reports one reply opportunity per account and conversation", async () => {
  const { runtime, database, start } = await host();
  const [a, b] = await Promise.all([
    runtime.submit(message),
    runtime.submit({ ...message, text: "duplicate" }),
  ]);
  expect(b.rootInformationId).toEqual(a.rootInformationId);
  await runtime.close();
  const next = await start();
  expect((await next.submit(message)).rootInformationId).toBe(
    a.rootInformationId,
  );
  await next.submit({ ...message, selfId: "101" });
  await next.submit({ ...message, target: { kind: "group", groupId: "43" } });
  expect(
    await database.information.find({
      kinds: ["core.message.inbound.text"],
      limit: 10,
    }),
  ).toHaveLength(3);
  expect(
    await database.information.find({
      kinds: ["core.runtime.context"],
      limit: 10,
    }),
  ).toHaveLength(3);
});

const recall = {
  platform: "qq",
  adapterId: "qq.main",
  selfId: "100",
  target: { kind: "group", groupId: "42" },
  platformMessageId: "501",
  occurredAt: message.occurredAt,
} as const;
it("makes a recall permanent for later reads, including recall before push and delayed replays", async () => {
  const { database, runtime, start } = await host();
  const id = async () =>
    (
      await database.information.find({
        kinds: ["core.message.inbound.text"],
        payloadContains: { source: { platformMessageId: "502" } },
        limit: 1,
      })
    )[0]!.informationId;
  await runtime.submit(message);
  await runtime.submit({
    ...message,
    platformMessageId: "502",
    replyTo: { platformMessageId: "501", senderId: "9" },
  });
  const source = await id();
  expect(
    await runtime.conversations!.read(source, { kind: "reply" }),
  ).toMatchObject({
    status: "ok",
    via: "local",
    items: [{ text: "first", sender: { card: "M", groupRole: "admin" } }],
  });
  await runtime.recall(recall);
  await runtime.recall({ ...recall, platformMessageId: "503" });
  await runtime.close();
  const next = await start();
  await next.recall(recall);
  await next.submit(message);
  await next.submit({ ...message, platformMessageId: "503" });
  const result = await next.conversations!.read(source, { kind: "reply" });
  expect(result).toMatchObject({ status: "recalled", items: [] });
  expect(JSON.stringify(result)).not.toContain("first");
  expect(
    await database.information.find({
      kinds: ["core.message.inbound.text"],
      limit: 10,
    }),
  ).toHaveLength(2);
  expect(
    await database.information.find({
      kinds: ["platform.message.recalled.v1"],
      limit: 10,
    }),
  ).toHaveLength(2);
});

async function incoming(
  subject: Awaited<ReturnType<typeof host>>,
  id: string,
  extra: Partial<PlatformInboundMessage> = {},
) {
  await subject.runtime.submit({ ...message, platformMessageId: id, ...extra });
  return (
    await subject.database.information.find({
      kinds: ["core.message.inbound.text"],
      payloadContains: { source: { platformMessageId: id } },
      limit: 1,
    })
  )[0]!.informationId;
}
const past = {
  kind: "message",
  platformMessageId: "500",
  text: "do not resurrect",
  sender: message.sender,
  occurredAt: message.occurredAt,
} as const;
it("keeps ingress live during a missing reply lookup, merges recalls before release and never wakes from queries", async () => {
  const begun = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const s = await host({
    allows: () => true,
    readConversation: async (scope, q) => {
      expect(scope.selfId).toBe("100");
      expect(q).toEqual({ kind: "message", platformMessageId: "500" });
      begun.resolve();
      await finish.promise;
      return { status: "ok", items: [past] };
    },
  });
  const id = await incoming(s, "501", {
    replyTo: { platformMessageId: "500" },
  });
  const pending = s.runtime.conversations!.read(id, { kind: "reply" });
  await Promise.race([
    begun.promise,
    pending.then(() => {
      throw Error("expected a query");
    }),
  ]);
  await incoming(s, "502");
  await s.runtime.recall({ ...recall, platformMessageId: "500" });
  finish.resolve();
  const result = await pending;
  expect(result).toMatchObject({ status: "recalled", items: [] });
  expect(JSON.stringify(result)).not.toContain(past.text);
  await s.runtime.submit({ ...message, platformMessageId: "500" });
  expect(
    await s.database.information.find({
      kinds: ["core.message.inbound.text"],
      limit: 10,
    }),
  ).toHaveLength(2);
  const records = await s.database.information.find({
    kinds: ["platform.conversation.read.v1"],
    limit: 10,
  });
  expect(records).toMatchObject([
    {
      payload: {
        query: "reply",
        via: "platform",
        status: "recalled",
        count: 0,
      },
      references: expect.arrayContaining([
        { relation: "core:caused-by", informationId: id },
      ]),
    },
  ]);
  expect(JSON.stringify(records)).not.toContain(past.text);
});
it("prefers the sender snapshot, bounds remote reads and rechecks permissions and cancellation", async () => {
  let mode: "read" | "all" | "revoked" = "read",
    calls = 0;
  const abort = new AbortController();
  const s = await host({
    allows: (_, p) => mode === "all" || (mode === "read" && p === "read"),
    readConversation: async (_, q, signal) => {
      calls++;
      if (q.kind === "history") {
        mode = "revoked";
        return { status: "ok", items: [past] };
      }
      abort.abort();
      expect(signal.aborted).toBe(true);
      return new Promise(() => {});
    },
  });
  const api = s.runtime.conversations!,
    id = await incoming(s, "501", { replyTo: { platformMessageId: "500" } });
  expect(await api.read(id, { kind: "member" })).toMatchObject({
    status: "ok",
    via: "local",
    items: [{ sender: { card: "M", groupRole: "admin" } }],
  });
  expect((await api.read(id, { kind: "members" })).status).toBe("denied");
  expect((await api.read(id, { kind: "reply" })).status).toBe("denied");
  expect((await api.read(id, { kind: "history", limit: 99 })).status).toBe(
    "denied",
  );
  expect(
    (await api.read(id, { kind: "member", userId: "999" } as never)).status,
  ).toBe("denied");
  expect(calls).toBe(0);
  mode = "all";
  expect(
    await api.read(id, { kind: "reply" }, { signal: abort.signal }),
  ).toMatchObject({ status: "cancelled", items: [] });
  expect(await api.read(id, { kind: "history", online: true })).toMatchObject({
    status: "denied",
    items: [],
  });
  expect(calls).toBe(2);
});

it("resumes scoped changes from an acknowledged event across restart without advancing text progress", async () => {
  const s = await host(),
    api = s.runtime.conversations!;
  const id = await incoming(s, "501");
  const watch = await api.watch(id, { ttlMs: 5000 });
  expect(watch.status).toBe("ok");
  await incoming(s, "502", { selfId: "101" });
  await incoming(s, "503", { target: { kind: "group", groupId: "777" } });
  const second = await incoming(s, "504", {
    replyTo: { platformMessageId: "501" },
  });
  await s.runtime.recall({ ...recall, platformMessageId: "504" });
  const a = await api.changes(watch.handle!, { limit: 1 });
  expect(a).toMatchObject({
    status: "partial",
    items: [{ kind: "message", informationId: second, available: false }],
    after: second,
  });
  expect((await api.changes(watch.handle!, { limit: 1 })).after).toBe(second);
  expect(JSON.stringify(a)).not.toContain("first");
  await s.runtime.close();
  const next = (await s.start()).conversations!;
  expect((await next.changes(watch.handle!)).status).toBe("expired");
  const b = await next.watch(id, { ttlMs: 5000 });
  const restored = await next.changes(b.handle!, { after: a.after! });
  expect(restored).toMatchObject({
    status: "ok",
    items: [{ kind: "recall", available: false }],
  });
  const none = await next.changes(b.handle!, { after: restored.after! });
  expect(none).toMatchObject({ status: "ok", items: [] });
  expect((await next.changes(b.handle!, { after: "unrelated" })).status).toBe(
    "expired",
  );
  next.release(b.handle!);
  expect((await next.changes(b.handle!)).status).toBe("expired");
  expect(
    (
      await s.database.sql.query(
        "select * from information_observation_progress",
      )
    ).rows,
  ).toEqual([]);
});
it("bounds local and platform history and scopes cursors, timeouts and watch grants", async () => {
  let watch = false;
  let requested: string | undefined;
  const s = await host({
    allows: (_, p) => p !== "watch" || watch,
    readConversation: async (_, q) => {
      if (q.kind !== "history") return new Promise(() => {});
      requested = q.cursor;
      return { status: "ok", items: [past], next: "private-platform-offset" };
    },
  });
  const api = s.runtime.conversations!,
    first = await incoming(s, "498");
  await incoming(s, "499");
  const id = await incoming(s, "501", {
    replyTo: { platformMessageId: "797" },
  });
  expect(await api.watch(id)).toMatchObject({ status: "denied" });
  watch = true;
  expect((await api.watch(id, { ttlMs: 300001 })).status).toBe("denied");
  const page = await api.read(id, { kind: "history", limit: 1 });
  expect(page).toMatchObject({
    status: "partial",
    via: "local",
    items: [{ platformMessageId: "499" }],
    next: expect.any(String),
  });
  expect(
    await api.read(id, { kind: "history", cursor: page.next! }),
  ).toMatchObject({ items: [{ platformMessageId: "498" }] });
  const online = await api.read(id, { kind: "history", online: true });
  expect(JSON.stringify(online)).not.toContain("private-platform-offset");
  expect(
    (
      await api.read(first, {
        kind: "history",
        online: true,
        cursor: online.next!,
      })
    ).status,
  ).toBe("expired");
  expect(
    (await api.read(id, { kind: "history", cursor: online.next! })).status,
  ).toBe("expired");
  expect(
    (
      await api.read(id, {
        kind: "history",
        online: true,
        cursor: online.next!,
      })
    ).status,
  ).toBe("ok");
  expect(requested).toBe("private-platform-offset");
  const handle = (await api.watch(id, { ttlMs: 2 })).handle!;
  const pending = await api.read(id, { kind: "reply" }, { timeoutMs: 35 });
  expect(pending.status).toBe("cancelled");
  expect((await api.changes(handle)).status).toBe("expired");
});

it("omits a recalled message from later raw prompt views including unread, while preserving earlier cutoffs", async () => {
  const s = await host();
  const secret = await incoming(s, "501", { text: "old-unread-marker" });
  const options = {
    scope: { platform: "qq", adapterId: "qq.main", destination: recall.target },
    asOf: message.occurredAt,
    unreadInformationIds: [secret],
  };
  const frozen = await s.database.rawEvents.freeze({
    ...options,
    turnInformationId: secret,
  });
  expect(frozen.currentScope.text).toContain("old-unread-marker");
  await s.runtime.recall(recall);
  const next = await incoming(s, "502", { text: "keep-visible" });
  const current = await s.database.rawEvents.freeze({
    ...options,
    turnInformationId: next,
  });
  expect(current.currentScope.text).toContain("keep-visible");
  expect(JSON.stringify(current)).not.toContain("old-unread-marker");
  expect(
    (
      await s.database.rawEvents.freeze({
        ...options,
        turnInformationId: secret,
      })
    ).currentScope.text,
  ).toContain("old-unread-marker");
});

it("includes the withdrawal of a reply in a reply-only watch, but skips unrelated chatter", async () => {
  const s = await host();
  const id = await incoming(s, "501");
  const api = s.runtime.conversations!;
  const watch = await api.watch(id, { replies: true });
  await incoming(s, "502");
  await incoming(s, "503", { replyTo: { platformMessageId: "501" } });
  await s.runtime.recall({ ...recall, platformMessageId: "503" });
  await s.runtime.recall({ ...recall, platformMessageId: "502" });
  const page = await api.changes(watch.handle!);
  expect(page.items).toMatchObject([
    { kind: "message", available: false },
    { kind: "recall" },
  ]);
  expect(
    (await api.changes(watch.handle!, { after: page.after! })).items,
  ).toEqual([]);
});

it("checks again if a recall arrives while the read evidence is being recorded", async () => {
  const s = await host();
  const id = await incoming(s, "501");
  const ledger = s.database.information;
  const append = ledger.append.bind(ledger);
  const hook = vi
    .spyOn(ledger, "append")
    .mockImplementation(async (atom, r, options) => {
      await append(atom, r, options);
      if (atom.kind === "platform.conversation.read.v1")
        await s.runtime.recall(recall);
    });
  try {
    const r = await s.runtime.conversations!.read(id, { kind: "message" });
    expect(r).toMatchObject({ status: "recalled", items: [] });
  } finally {
    hook.mockRestore();
  }
});
it("rejects a conflicting author on a quoted object even when its platform number matches", async () => {
  const s = await host({
    allows: () => true,
    readConversation: async () => ({ status: "ok", items: [past] }),
  });
  const senderId = "incorrect";
  const quoted = await incoming(s, "501", {
    replyTo: { platformMessageId: "500", senderId },
  });
  const api = s.runtime.conversations!;
  expect(await api.read(quoted, { kind: "reply" })).toMatchObject({
    status: "denied",
    items: [],
  });
  await incoming(s, "500");
  expect(await api.read(quoted, { kind: "reply" })).toMatchObject({
    status: "denied",
    items: [],
  });
});

it("uses the actual inbound fact when a lookup and a first push overlap", async () => {
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const s = await host({
    allows: () => true,
    readConversation: async () => {
      started.resolve();
      await finish.promise;
      return { status: "ok", items: [past] };
    },
  });
  const id = await incoming(s, "501", {
    replyTo: { platformMessageId: "500" },
  });
  const pending = s.runtime.conversations!.read(id, { kind: "reply" });
  await started.promise;
  await incoming(s, "500", { text: "original-push" });
  finish.resolve();
  expect(await pending).toMatchObject({ items: [{ text: "original-push" }] });
  await s.runtime.submit({ ...message, platformMessageId: "500" });
  expect(
    await s.database.information.find({
      kinds: ["core.message.inbound.text"],
      limit: 5,
    }),
  ).toHaveLength(2);
});
