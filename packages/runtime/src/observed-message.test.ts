/**
 * 功能概述：用 Runtime 真实入站、独立消费者、模拟传输和持久回执检验脚本发言。
 * 代码库关系：覆盖不装载路由模块的 Web 与 QQ 宿主，复用生产观察与行动存储。
 * 输入输出与副作用：仅写隔离数据库，不调用模型，不连接 QQ。
 */
import { describe, expect, it, vi } from "vitest";
import {
  createTestingDatabase,
  createPostgresTestingDatabaseScope,
} from "@kaguya/database/testing";
import { defineInformationModuleCatalog } from "@kaguya/sdk";
import type { PlatformOutboundTransport } from "@kaguya/platform-adapters";
import { GatewayAllowlist } from "./gateway-allowlist.js";
import { KaguyaRuntime, type RuntimeCapabilityContext } from "./runtime.js";
import { deliveryRequestedInformationKind } from "@kaguya/modules";

const url = process.env.KAGUYA_TEST_DATABASE_URL;
if (process.env.KAGUYA_REQUIRE_POSTGRES_TESTS === "1" && !url)
  throw new Error("PostgreSQL test URL required");
const web = {
  platform: "web",
  adapterId: "web.ui.main",
  destination: { kind: "web" },
} as const;
const inboundKind = "core.message.inbound.text";
const resultKind = "agent.action.decision.v1";

for (const pg of [false, true]) {
  describe.skipIf(pg && !url)(
    pg ? "PostgreSQL observed messages" : "PGlite observed messages",
    () => {
      it("freezes a registered Web message without inventing a model turn", async () => {
        const scope = pg
          ? await createPostgresTestingDatabaseScope(url!)
          : undefined;
        const database = scope
          ? await scope.connect()
          : await createTestingDatabase();
        let core!: RuntimeCapabilityContext["core"];
        const runtime = new KaguyaRuntime({
          database,
          catalog: defineInformationModuleCatalog(),
          activations: [],
          capabilities: (ctx) => {
            core = ctx.core;
            return [];
          },
          messageAuthority: { version: "policy-1", allows: () => true },
        });
        const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
          async (target) => ({
            ok: true as const,
            adapterId: web.adapterId,
            platform: web.platform,
            target,
            platformMessageId: "sent-1",
            raw: {},
          }),
        );
        runtime.registerTransport({
          adapterId: web.adapterId,
          platform: web.platform,
          transport: { sendMessage },
        });
        try {
          await runtime.start();
          await runtime.submit({
            platform: "web",
            adapterId: web.adapterId,
            platformMessageId: "in-1",
            occurredAt: new Date().toISOString(),
            text: "web-input",
            mentions: [],
            sender: { userId: "visitor" },
            target: web.destination,
            raw: {},
          });
          const [root] = await database.information.find({
            kinds: [inboundKind],
            limit: 1,
          });
          const input = {
            consumerId: "script",
            policyVersion: "v1",
            address: web,
            kinds: [inboundKind],
            resultKind,
            throughInformationId: root!.informationId,
            capture: "ingress" as const,
          };
          const observation = await database.observations.freezeNext(input);
          expect(observation!.manifest).toEqual({
            version: 1,
            proofKind: "ingress",
            runInformationId: root!.informationId,
            frozenInformationId: root!.informationId,
            sourceInformationIds: [root!.informationId],
            knowledgeCutoff: {
              informationId: root!.informationId,
              memoryRevisions: [],
            },
            content: {},
          });
          await expect(
            database.observations.freezeNext({
              ...input,
              manifest: JSON.parse(JSON.stringify(observation!.manifest!)),
            }),
          ).rejects.toThrow();
          await expect(
            database.observations.freezeNext({
              ...input,
              consumerId: "spoof",
              address: { ...web, adapterId: "other" },
            }),
          ).rejects.toThrow();
          const actions = runtime.messageActions!;
          const draft = {
            observationId: observation!.observationId,
            target: web,
            text: "answer",
          };
          const grant = await actions.propose(draft);
          expect(
            await actions.propose({ ...draft, operationId: grant.operationId }),
          ).toEqual(grant);
          await database.observations.finish(
            draft.observationId,
            grant.decisionInformationId,
          );
          // 复制决策引用并伪装成普通 Web 消息也不能跳过宿主登记槽。
          const forged = await core.register(deliveryRequestedInformationKind, {
            source: "test:other-module",
            occurredAt: new Date().toISOString(),
            payload: {
              ...web,
              turn: null,
              message: { kind: "text", text: "forged" },
            },
            references: [
              {
                relation: "core:caused-by",
                informationId: grant.decisionInformationId,
              },
              {
                relation: "core:context",
                informationId: root!.references.find(
                  (r) => r.relation === "core:context",
                )!.informationId,
              },
            ],
          });
          await vi.waitFor(
            async () =>
              expect(
                (await database.information.reliable.health()).pending,
              ).toBe(0),
            { timeout: 8000 },
          );
          expect(sendMessage).not.toHaveBeenCalled();
          expect(
            (
              await database.information.find({
                kinds: ["core.delivery.failed"],
                limit: 2,
              })
            )[0]?.references.some(
              (r) => r.informationId === forged.informationId,
            ),
          ).toBe(true);
          const release = { grantId: grant.grantId, text: draft.text };
          await expect(
            actions.commit({ ...release, text: "edited" }),
          ).rejects.toThrow();
          const [first, second] = await Promise.all([
            actions.commit(release),
            actions.commit(release),
          ]);
          expect(first).toEqual(second);
          await vi.waitFor(
            async () =>
              expect(await actions.status(grant.grantId)).toMatchObject({
                status: "delivered",
                requestId: first.requestId,
                receiptId: expect.any(String),
              }),
            { timeout: 8000, interval: 20 },
          );
          expect(sendMessage).toHaveBeenCalledTimes(1);
          expect(sendMessage).toHaveBeenCalledWith(
            web.destination,
            { kind: "text", text: draft.text },
            expect.any(Object),
          );
          expect(
            await database.information.find({
              kinds: [
                "agent.light.decision.completed",
                "core.model.task.requested",
                "core.message.assistant.text",
              ],
              limit: 10,
            }),
          ).toEqual([]);
          expect(
            await database.information.find({
              kinds: ["core.action.result.v1"],
              limit: 10,
            }),
          ).toHaveLength(1);
        } finally {
          await runtime.close();
          if (scope) await scope.close();
          else await database.close();
        }
      }, 15000);
      it("sends independent identical messages to the same group and deduplicates retries of each", async () => {
        const f = await qqFixture(pg);
        try {
          const a = f.actions();
          const draft = { ...f.draft, target: group, text: "哈哈哈" };
          f.control.released = draft.text;
          const [first, second] = await Promise.all([
            a.propose(draft),
            a.propose(draft),
          ]);
          expect(first.grantId).not.toBe(second.grantId);
          expect(first.operationId).not.toBe(second.operationId);
          const requests = await Promise.all(
            [first, second].map(async (grant) => {
              const retry = await a.propose({
                ...draft,
                operationId: grant.operationId,
              });
              expect(retry).toEqual(grant);
              const release = { grantId: grant.grantId, text: draft.text };
              const [one, two] = await Promise.all([
                a.commit(release),
                a.commit(release),
              ]);
              expect(two).toEqual(one);
              await f.expectState(grant.grantId, "delivered");
              return one.requestId;
            }),
          );
          expect(new Set(requests).size).toBe(2);
          await f.restart();
          for (const [i, grant] of [first, second].entries()) {
            expect(
              await f.actions().commit({
                grantId: grant.grantId,
                text: draft.text,
              }),
            ).toEqual({ requestId: requests[i] });
          }
          expect(f.sendMessage).toHaveBeenCalledTimes(2);
          for (const [target, message] of f.sendMessage.mock.calls) {
            expect(target).toEqual(group.destination);
            expect(message).toEqual({ kind: "text", text: draft.text });
          }
        } finally {
          await f.close();
        }
      }, 20000);
      it("binds one caller-supplied action ID to its original target and body, even after restart", async () => {
        const f = await qqFixture(pg);
        try {
          const draft = { ...f.draft, operationId: "script-1" };
          const [one, retry] = await Promise.all([
            f.actions().propose(draft),
            f.actions().propose(draft),
          ]);
          expect(retry).toEqual(one);
          expect(one.operationId).toBe(draft.operationId);
          f.control.released = draft.text;
          const retargeted = { ...draft, target: group };
          await expect(f.actions().propose(retargeted)).rejects.toThrow();
          await expect(
            f.actions().propose({
              ...retargeted,
              replaces: one.grantId,
              expectedRevision: one.revision,
            }),
          ).rejects.toThrow();
          await f.actions().commit({ grantId: one.grantId, text: draft.text });
          await f.expectState(one.grantId, "delivered");
          await f.restart();
          expect(await f.actions().propose(draft)).toEqual(one);
          await expect(
            f.actions().propose({ ...draft, text: "other" }),
          ).rejects.toThrow();
          await expect(f.actions().propose(retargeted)).rejects.toThrow();
          expect(f.sendMessage).toHaveBeenCalledTimes(1);
        } finally {
          await f.close();
        }
      }, 20000);
      it("binds QQ account and exact audience release, and never retries unknown after reconnection", async () => {
        const f = await qqFixture(pg);
        try {
          const { draft, control, sendMessage } = f;
          const a = f.actions();
          await expect(a.propose({ ...draft, target: group })).rejects.toThrow(
            "message-authority-denied",
          );
          await expect(
            a.propose({ ...draft, source: group } as typeof draft),
          ).rejects.toThrow();
          await expect(
            a.propose({ ...draft, target: { ...group, adapterId: "other" } }),
          ).rejects.toThrow();
          await expect(
            a.propose({ ...draft, observationId: "fake" }),
          ).rejects.toThrow();
          await expect(
            a.propose({
              ...draft,
              target: {
                ...group,
                destination: { kind: "group", groupId: "missing" },
              },
            }),
          ).rejects.toThrow();
          const here = await a.propose(draft);
          const publicText = "approved-public-text";
          control.released = publicText;
          await expect(
            a.propose({ ...draft, target: group, text: "private-marker" }),
          ).rejects.toThrow();
          await a.commit({ grantId: here.grantId, text: draft.text });
          await f.expectState(here.grantId, "delivered");
          expect(await a.cancel(here.grantId)).toBe(false);
          const there = await a.propose({
            ...draft,
            target: group,
            text: publicText,
          });
          control.selfId = "other-bot";
          await expect(
            a.commit({ grantId: there.grantId, text: publicText }),
          ).rejects.toThrow();
          control.selfId = "bot";
          control.released = "";
          await expect(
            a.commit({ grantId: there.grantId, text: publicText }),
          ).rejects.toThrow();
          control.released = publicText;
          await a.commit({ grantId: there.grantId, text: publicText });
          await f.expectState(there.grantId, "delivered");
          expect(
            sendMessage.mock.calls.map(([target, message]) => [
              target,
              message,
            ]),
          ).toEqual([
            [privateChat.destination, { kind: "text", text: draft.text }],
            [group.destination, { kind: "text", text: publicText }],
          ]);
          expect(JSON.stringify(await a.status(there.grantId))).not.toMatch(
            /private-marker|approved-public-text|user-A|group-B|bot/,
          );
          const uncertain = await a.propose({
            ...draft,
            operationId: "second",
          });
          sendMessage.mockRejectedValueOnce(new Error("lost-receipt"));
          const release = { grantId: uncertain.grantId, text: draft.text };
          const result = await a.commit(release);
          await f.expectState(uncertain.grantId, "unknown");
          expect(await a.cancel(uncertain.grantId)).toBe(false);
          await f.restart();
          await expect(a.commit(release)).rejects.toThrow();
          await expect(a.cancel(uncertain.grantId)).rejects.toThrow();
          expect(await f.actions().commit(release)).toEqual(result);
          await f.expectState(uncertain.grantId, "unknown");
          expect(sendMessage).toHaveBeenCalledTimes(3);
        } finally {
          await f.close();
        }
      }, 30000);
      it("compares replacements and cancels drafts even when the request has already entered the queue", async () => {
        const f = await qqFixture(pg);
        try {
          const { draft, db, sendMessage } = f;
          const a = f.actions();
          const first = await a.propose(draft);
          await expect(
            a.propose({
              ...draft,
              operationId: first.operationId,
              text: "changed",
            }),
          ).rejects.toThrow("version-conflict");
          await expect(
            a.propose({
              ...draft,
              text: "changed",
              expectedRevision: first.revision,
            }),
          ).rejects.toThrow();
          await expect(
            a.propose({
              ...draft,
              text: "changed",
              expectedRevision: first.revision,
              replaces: "33333333-3333-4333-8333-333333333333",
            }),
          ).rejects.toThrow();
          const replace = {
            ...draft,
            expectedRevision: first.revision,
            replaces: first.grantId,
          };
          await expect(
            a.propose({ ...replace, operationId: "unrelated-action" }),
          ).rejects.toThrow();
          const outcomes = await Promise.allSettled([
            a.propose({ ...replace, text: "changed" }),
            a.propose({ ...replace, text: "other" }),
          ]);
          const revised = outcomes.find((x) => x.status === "fulfilled");
          expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(
            1,
          );
          expect(revised!.value.revision).toBe(2);
          expect(revised!.value.operationId).toBe(first.operationId);
          expect((await a.status(first.grantId)).status).toBe("superseded");
          expect(await a.cancel(first.grantId)).toBe(false);
          await expect(
            a.commit({ grantId: first.grantId, text: draft.text }),
          ).rejects.toThrow();
          const newId = revised!.value.grantId;
          expect(await a.cancel(newId)).toBe(true);
          await expect(
            a.commit({
              grantId: newId,
              text: outcomes[0]!.status === "fulfilled" ? "changed" : "other",
            }),
          ).rejects.toThrow();
          const queued = await a.propose(draft);
          expect(queued.operationId).not.toBe(first.operationId);
          const invoke = db.actions.canInvoke.bind(db.actions);
          const cancelled = vi.fn();
          vi.spyOn(db.actions, "canInvoke").mockImplementationOnce(
            async (...args) => {
              cancelled(await a.cancel(queued.grantId));
              return invoke(...args);
            },
          );
          const release = { grantId: queued.grantId, text: draft.text };
          await a.commit(release);
          await vi.waitFor(
            async () =>
              expect(await a.status(queued.grantId)).toMatchObject({
                receiptId: expect.any(String),
              }),
            { timeout: 8000 },
          );
          expect(cancelled).toHaveBeenCalledWith(true);
          expect((await a.status(queued.grantId)).status).toBe("cancelled");
          expect(sendMessage).not.toHaveBeenCalled();
        } finally {
          await f.close();
        }
      }, 20000);
      it("uses only the new version when a queued draft is replaced before the final claim", async () => {
        const f = await qqFixture(pg);
        try {
          const a = f.actions();
          const { db, draft, sendMessage } = f;
          const prior = await a.propose(draft);
          const invoke = db.actions.canInvoke.bind(db.actions);
          let replacement: string | undefined;
          vi.spyOn(db.actions, "canInvoke").mockImplementationOnce(
            async (...args) => {
              const next = await a.propose({
                ...draft,
                text: "corrected",
                replaces: prior.grantId,
                expectedRevision: prior.revision,
              });
              replacement = next.grantId;
              await a.commit({ grantId: next.grantId, text: "corrected" });
              return invoke(...args);
            },
          );
          await a.commit({ grantId: prior.grantId, text: draft.text });
          await vi.waitFor(
            async () =>
              expect(await a.status(prior.grantId)).toMatchObject({
                status: "superseded",
                receiptId: expect.any(String),
              }),
            { timeout: 8000 },
          );
          expect(replacement).toBeTruthy();
          await f.expectState(replacement!, "delivered");
          expect(sendMessage).toHaveBeenCalledTimes(1);
          expect(sendMessage.mock.calls[0]?.[1]).toEqual({
            kind: "text",
            text: "corrected",
          });
        } finally {
          await f.close();
        }
      }, 20000);
      it("blocks an invalidated observation after admission and before the send", async () => {
        const f = await qqFixture(pg);
        try {
          const a = f.actions(),
            { db, draft, sendMessage } = f;
          expect(Object.keys(a).sort()).toEqual([
            "cancel",
            "commit",
            "propose",
            "status",
          ]);
          const grant = await a.propose(draft);
          const invoke = db.actions.canInvoke.bind(db.actions);
          vi.spyOn(db.actions, "canInvoke").mockImplementationOnce(
            async (...args) => {
              await db.observations.fail(
                draft.observationId,
                "input-withdrawn",
              );
              return invoke(...args);
            },
          );
          await a.commit({ grantId: grant.grantId, text: draft.text });
          await vi.waitFor(
            async () =>
              expect(await a.status(grant.grantId)).toMatchObject({
                receiptId: expect.any(String),
              }),
            { timeout: 8000 },
          );
          expect(sendMessage).not.toHaveBeenCalled();
          await f.expectState(grant.grantId, "rejected");
        } finally {
          await f.close();
        }
      }, 15000);
      it("accepts only an acknowledgment for the bound audience and confirmed result", async () => {
        const f = await qqFixture(pg);
        try {
          const { draft, sendMessage } = f;
          const a = f.actions();
          for (const [i, bad] of [
            { target: group.destination },
            { adapterId: "wrong" },
            { ok: true, outcome: "unknown" as const },
          ].entries()) {
            const grant = await a.propose({
              ...draft,
              operationId: "test-" + i,
            });
            sendMessage.mockResolvedValueOnce({
              ok: true,
              target: privateChat.destination,
              platform: "qq",
              adapterId: "test",
              ...bad,
            });
            const release = { grantId: grant.grantId, text: draft.text };
            const result = await a.commit(release);
            await vi.waitFor(
              async () =>
                expect(await a.status(grant.grantId)).toMatchObject({
                  receiptId: expect.any(String),
                }),
              { timeout: 8000 },
            );
            expect((await a.status(grant.grantId)).status).toBe("unknown");
            expect(await a.commit(release)).toEqual(result);
          }
          expect(sendMessage).toHaveBeenCalledTimes(3);
          expect(
            await f.db.information.find({
              kinds: ["core.delivery.delivered"],
              limit: 10,
            }),
          ).toEqual([]);
        } finally {
          await f.close();
        }
      }, 20000);
      it("only dispatches a replacement chosen after admission", async () => {
        const f = await qqFixture(pg);
        try {
          const a = f.actions(),
            { draft, db, sendMessage } = f;
          const prior = await a.propose(draft);
          const revised = {
            ...draft,
            replaces: prior.grantId,
            expectedRevision: 1,
            text: "final",
          };
          const invoke = db.actions.canInvoke.bind(db.actions);
          vi.spyOn(db.actions, "canInvoke").mockImplementationOnce(
            async (...args) => {
              await a.propose(revised);
              return invoke(...args);
            },
          );
          await a.commit({ grantId: prior.grantId, text: draft.text });
          await vi.waitFor(
            async () =>
              expect(await a.status(prior.grantId)).toMatchObject({
                receiptId: expect.any(String),
              }),
            { timeout: 8000 },
          );
          expect(sendMessage).not.toHaveBeenCalled();
          const current = await a.propose(revised);
          await a.commit({ grantId: current.grantId, text: revised.text });
          await f.expectState(current.grantId, "delivered");
          expect(sendMessage).toHaveBeenCalledTimes(1);
          expect(sendMessage.mock.calls[0]![1]).toEqual({
            kind: "text",
            text: "final",
          });
        } finally {
          await f.close();
        }
      }, 20000);
      it("uses the passive directory for preparation, keeps receiving, and bounds the one live lookup before sending", async () => {
        const f = await qqFixture(pg);
        const release = Promise.withResolvers<void>();
        try {
          const { control, draft, actions, lookup, sendMessage } = f;
          control.passive = true;
          const a = actions();
          const grant = await a.propose(draft);
          control.block = release.promise;
          expect(lookup).not.toHaveBeenCalled();
          await a.commit({ grantId: grant.grantId, text: draft.text });
          await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1), {
            timeout: 3000,
          });
          await f.receive();
          expect(
            await f.db.information.find({ kinds: [inboundKind], limit: 3 }),
          ).toHaveLength(2);
          await vi.waitFor(
            async () =>
              expect((await a.status(grant.grantId)).status).toBe("rejected"),
            { timeout: 5000 },
          );
          expect(sendMessage).not.toHaveBeenCalled();
        } finally {
          release.resolve();
          await f.close();
        }
      }, 20000);
      it("rechecks revocation, generation, expiry and policy at the transport boundary", async () => {
        const f = await qqFixture(pg);
        try {
          const { draft, db, control, sendMessage } = f;
          const a = f.actions();
          const invoke = db.actions.canInvoke.bind(db.actions);
          for (const key of [
            "allowed",
            "generation",
            "policy",
            "time",
          ] as const) {
            const g = await a.propose({ ...draft, operationId: key });
            vi.spyOn(db.actions, "canInvoke").mockImplementationOnce(
              async (...args) => {
                const valid = await invoke(...args);
                if (key === "allowed") control.allowed = false;
                if (key === "generation") control.generation = "new";
                if (key === "policy") control.policy = "new";
                if (key === "time") control.delta = 301000;
                return valid;
              },
            );
            await a.commit({ grantId: g.grantId, text: draft.text });
            await f.expectState(g.grantId, "rejected");
            expect(sendMessage).not.toHaveBeenCalled();
            control.allowed = true;
            control.generation = "connection";
            control.policy = "policy-1";
            control.delta = 0;
          }
          control.delta = 301000;
          await expect(a.propose(draft)).rejects.toThrow();
        } finally {
          await f.close();
        }
      }, 30000);
    },
  );
}

const privateChat = {
  platform: "qq",
  adapterId: "test",
  destination: { kind: "private", userId: "user-A" },
} as const;
const group = {
  ...privateChat,
  destination: { kind: "group", groupId: "group-B" },
} as const;
async function qqFixture(pg: boolean) {
  const scope = pg ? await createPostgresTestingDatabaseScope(url!) : undefined;
  let db = scope ? await scope.connect() : await createTestingDatabase();
  const control = {
    generation: "connection",
    selfId: "bot",
    allowed: true,
    released: "",
    policy: "policy-1",
    delta: 0,
    passive: false,
    block: undefined as Promise<void> | undefined,
  };
  const targets = () => ({
    generation: control.generation,
    selfId: control.selfId,
    candidates: [
      { ...privateChat, name: "A" },
      { ...group, name: "B" },
    ],
  });
  const lookup = vi.fn(async () => {
    await control.block;
    return targets();
  });
  const sendMessage = vi.fn<PlatformOutboundTransport["sendMessage"]>(
    async (target) => ({
      ok: true,
      adapterId: "test",
      platform: "qq",
      target,
      platformMessageId: "test-platform-id",
      raw: {},
    }),
  );
  const create = async () => {
    const runtime = new KaguyaRuntime({
      database: db,
      catalog: defineInformationModuleCatalog(),
      activations: [],
      outboundAllowlist: new GatewayAllowlist([
        "qq:private:*",
        "qq:group:group-B",
      ]),
      now: () => new Date(Date.now() + control.delta),
      targetDirectory: {
        listTargets: lookup,
        peekTargets: () =>
          control.passive
            ? { ...targets(), observedAt: new Date().toISOString() }
            : undefined,
        isCurrentGeneration: (token) => control.generation === token,
      },
      messageAuthority: {
        get version() {
          return control.policy;
        },
        allows: (input) =>
          control.allowed &&
          input.consumerId === "script" &&
          input.selfId === "bot",
        release: (input) =>
          input.text === control.released &&
          input.target.destination.kind === "group",
      },
    });
    runtime.registerTransport({
      adapterId: "test",
      platform: "qq",
      transport: { sendMessage },
    });
    await runtime.start();
    return runtime;
  };
  let runtime = await create();
  await runtime.submit({
    platform: "qq",
    adapterId: "test",
    platformMessageId: "in",
    selfId: "bot",
    occurredAt: new Date().toISOString(),
    text: "private-marker",
    target: privateChat.destination,
    mentions: [],
    sender: { userId: "user-A" },
    raw: {},
  });
  const [root] = await db.information.find({ kinds: [inboundKind], limit: 1 });
  const page = await db.observations.freezeNext({
    consumerId: "script",
    policyVersion: "v1",
    address: privateChat,
    kinds: [inboundKind],
    resultKind,
    throughInformationId: root!.informationId,
    capture: "ingress",
  });
  return {
    db,
    control,
    sendMessage,
    lookup,
    actions: () => runtime.messageActions!,
    receive: () =>
      runtime.submit({
        platform: "qq",
        adapterId: "test",
        platformMessageId: "in-2",
        selfId: "bot",
        occurredAt: new Date().toISOString(),
        text: "later",
        target: privateChat.destination,
        mentions: [],
        sender: { userId: "user-A" },
        raw: {},
      }),
    draft: {
      observationId: page!.observationId,
      target: privateChat,
      text: "private-response",
    },
    expectState: (id: string, status: string) =>
      vi.waitFor(
        async () =>
          expect((await runtime.messageActions!.status(id)).status).toBe(
            status,
          ),
        { timeout: 8000, interval: 20 },
      ),
    async restart() {
      await runtime.close();
      if (scope) {
        await db.close();
        db = await scope.reconnect();
      }
      runtime = await create();
    },
    async close() {
      await runtime.close();
      if (scope) await scope.close();
      else await db.close();
    },
  };
}
