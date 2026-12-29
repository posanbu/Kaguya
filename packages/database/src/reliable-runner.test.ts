/**
 * 验证无限重试中的确定性错误只执行一次、临时故障继续恢复，诊断按源/订阅/类别去重且不泄露异常正文。
 * PGlite 与 KAGUYA_TEST_DATABASE_URL 指定的隔离 PostgreSQL schema 共用本套测试。
 * 功能概述：验证可靠执行器的持久恢复、输出后重投、耗尽和停止 fencing。
 * 覆盖慢后台订阅尚未结束时在线多步消费仍独立推进，并约束每订阅单一在途 claim。
 * 主要职责：使用生产数据库，控制 handler 的失败/阻塞来覆盖真实执行窗口；
 * 校验默认 claim 的有效期覆盖 300 秒模型预算，避免延长模型超时后提前 fencing。
 * 代码库关系：Core 注入 Runner 所需原子与事务端口，测试不绕过幂等注册。
 * 输入输出与副作用：各例隔离 PGlite，停止 runner 后关闭数据库；忽略 abort 的 handler 也不能迟到写入。
 */
import { afterEach, expect, it, vi } from "vitest";
import { z } from "@kaguya/schema";
import { defineInformationKind } from "@kaguya/sdk";
import * as engine from "@kaguya/engine";
import {
  createTestingDatabase,
  createPostgresTestingDatabase,
} from "./testing.js";
const waitFor: typeof vi.waitFor = (callback, options) =>
  vi.waitFor(callback, {
    timeout: 8000,
    interval: 20,
    ...(typeof options === "number" ? { timeout: options } : options),
  });
const source = defineInformationKind({
  kind: "test.source",
  displayName: "Test Source",
  description: "Information carried by the test.source kind.",
  payloadSchema: z.object({}).strict(),
  references: {},
  log: { enabled: false },
});
const output = defineInformationKind({
  kind: "test.output",
  displayName: "Test Output",
  description: "Information carried by the test.output kind.",
  payloadSchema: z.object({}).strict(),
  references: {},
  log: { enabled: false },
});
const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close();
});
async function setup() {
  const db = process.env.KAGUYA_TEST_DATABASE_URL
    ? await createPostgresTestingDatabase(process.env.KAGUYA_TEST_DATABASE_URL)
    : await createTestingDatabase();
  clean.push(() => db.close());
  await db.prepareSchema();
  const registry = new engine.InformationKindRegistry();
  registry.register(source);
  registry.register(output);
  let id = 0;
  const core = new engine.InformationCore({
    registry,
    store: db.information,
    nextInformationId: () => `runner-${++id}`,
  });
  await core.start();
  clean.push(() => core.close());
  return { db, core };
}
const input = () => ({
  occurredAt: new Date().toISOString(),
  source: "module:test",
  payload: {},
  references: [],
});
it("replays output-before-ack failure without duplicating output", async () => {
  expect(typeof engine.ReliableInformationRunner).toBe("function");
  const { core, db } = await setup();
  let calls = 0;
  const runner = new engine.ReliableInformationRunner({
    core,
    retryDelayMs: 0,
    pollIntervalMs: 5,
    subscriptions: [
      {
        subscriptionId: "test.consumer",
        kind: source.kind,
        handle: async (atom) => {
          await core.registerOnce(
            "test.output.v1",
            atom.informationId,
            output,
            input(),
          );
          if (++calls === 1) throw new Error("after commit");
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(async () => {
    expect(calls).toBe(2);
    expect((await db.information.reliable.health()).pending).toBe(0);
  });
  expect(
    await db.information.find({ kinds: [output.kind], limit: 10 }),
  ).toHaveLength(1);
});
it("bounds poison retries and persists visible exhaustion", async () => {
  expect(typeof engine.ReliableInformationRunner).toBe("function");
  const { core, db } = await setup();
  let calls = 0;
  const runner = new engine.ReliableInformationRunner({
    core,
    maxAttempts: 2,
    retryDelayMs: 0,
    pollIntervalMs: 5,
    subscriptions: [
      {
        subscriptionId: "test.poison",
        kind: source.kind,
        handle: async () => {
          calls++;
          throw new Error("secret body");
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(async () =>
    expect((await db.information.reliable.health()).exhausted).toBe(1),
  );
  expect(calls).toBe(2);
  const exhausted = await db.information.find({
    kinds: ["execution.exhausted"],
    limit: 10,
  });
  expect(exhausted).toHaveLength(1);
  expect(JSON.stringify(exhausted)).not.toContain("secret body");
});
it.each([false, true])(
  "stops boundedly and fences late output while a replacement resumes pending work (drain=%s)",
  async (drain) => {
    expect(typeof engine.ReliableInformationRunner).toBe("function");
    const { core, db } = await setup();
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let lateRejected = false;
    const first = new engine.ReliableInformationRunner({
      core,
      pollIntervalMs: 5,
      drainTimeoutMs: 50,
      subscriptions: [
        {
          subscriptionId: "test.restart",
          kind: source.kind,
          handle: async (atom) => {
            entered = true;
            await gate;
            try {
              await core.registerOnce(
                "test.output.v1",
                atom.informationId,
                output,
                input(),
              );
            } catch {
              lateRejected = true;
            }
          },
        },
      ],
    });
    clean.push(() => first.stop());
    clean.push(async () => release());
    await first.start();
    await core.register(source, input());
    await waitFor(() => expect(entered).toBe(true));
    await first.stop({ drain });
    release();
    await waitFor(() => expect(lateRejected).toBe(true));
    const second = new engine.ReliableInformationRunner({
      core,
      pollIntervalMs: 5,
      subscriptions: [
        {
          subscriptionId: "test.restart",
          kind: source.kind,
          handle: async (atom) => {
            await core.registerOnce(
              "test.output.v1",
              atom.informationId,
              output,
              input(),
            );
          },
        },
      ],
    });
    clean.push(() => second.stop());
    await second.start();
    await waitFor(async () =>
      expect((await db.information.reliable.health()).pending).toBe(0),
    );
    expect(
      await db.information.find({ kinds: [output.kind], limit: 10 }),
    ).toHaveLength(1);
  },
);

it("exhausts handlers that ignore lease abort without running forever", async () => {
  const { core, db } = await setup();
  let calls = 0;
  const runner = new engine.ReliableInformationRunner({
    core,
    leaseMs: 30,
    maxAttempts: 2,
    pollIntervalMs: 5,
    subscriptions: [
      {
        subscriptionId: "test.expiry",
        kind: source.kind,
        handle: async () => {
          calls++;
          await new Promise<void>(() => {});
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(
    async () =>
      expect((await db.information.reliable.health()).exhausted).toBe(1),
    { timeout: 3000 },
  );
  expect(calls).toBe(2);
});

it("propagates shutdown into a pending exhaustion commit", async () => {
  const { core, db } = await setup();
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const exhaust = core.exhaustClaim.bind(core);
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(core, "exhaustClaim").mockImplementation(async (claim) => {
    entered = true;
    await gate;
    try {
      return await exhaust(claim);
    } finally {
      finish();
    }
  });
  const runner = new engine.ReliableInformationRunner({
    core,
    maxAttempts: 1,
    pollIntervalMs: 5,
    drainTimeoutMs: 20,
    subscriptions: [
      {
        subscriptionId: "test.exhaustabort",
        kind: source.kind,
        handle: async () => {
          throw new Error("poison");
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  clean.push(async () => release());
  await runner.start();
  await core.register(source, input());
  await waitFor(() => expect(entered).toBe(true));
  await runner.stop();
  release();
  await finished;
  expect((await db.information.reliable.health()).exhausted).toBe(0);
  expect(
    await db.information.find({ kinds: ["execution.exhausted"], limit: 10 }),
  ).toHaveLength(0);
});

it("gives the default claim enough time for a 300 second model call and commit", async () => {
  const { core, db } = await setup();
  const claim = vi.spyOn(db.information.reliable, "claim");
  let called = false;
  const runner = new engine.ReliableInformationRunner({
    core,
    subscriptions: [
      {
        subscriptionId: "test.timeout-budget",
        kind: source.kind,
        handle: () => {
          called = true;
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(() => expect(called).toBe(true));
  expect(claim).toHaveBeenCalledWith("test.timeout-budget", 330_000);
});

it("lets an active handler commit during graceful drain without claiming another input", async () => {
  const { core, db } = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handler = vi.fn(async (atom: { informationId: string }) => {
    entered.resolve();
    await release.promise;
    await core.registerOnce(
      "test.drain.output",
      atom.informationId,
      output,
      input(),
    );
  });
  const runner = new engine.ReliableInformationRunner({
    core,
    pollIntervalMs: 5,
    drainTimeoutMs: 1000,
    subscriptions: [
      { subscriptionId: "test.drain", kind: source.kind, handle: handler },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await entered.promise;
  const stopping = runner.stop({ drain: true });
  await core.register(source, input());
  release.resolve();
  await stopping;
  expect(handler).toHaveBeenCalledTimes(1);
  expect(
    await db.information.find({ kinds: [output.kind], limit: 10 }),
  ).toHaveLength(1);
  expect((await db.information.reliable.health()).pending).toBe(1);
});

it("advances other subscriptions while a background provider is still running", async () => {
  const { core } = await setup();
  let slowCalls = 0,
    finished = 0;
  const runner = new engine.ReliableInformationRunner({
    core,
    pollIntervalMs: 5,
    subscriptions: [
      {
        subscriptionId: "test.background",
        kind: source.kind,
        handle: async (_atom, signal) => {
          slowCalls++;
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      },
      {
        subscriptionId: "test.online.first",
        kind: source.kind,
        handle: async (atom) => {
          await core.registerOnce(
            "test.online.first",
            atom.informationId,
            output,
            input(),
          );
        },
      },
      {
        subscriptionId: "test.online.second",
        kind: output.kind,
        handle: async () => {
          finished++;
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(() => expect(finished).toBe(1));
  await core.register(source, input());
  await waitFor(() => expect(finished).toBe(2));
  expect(slowCalls).toBe(1);
});

it("coalesces concurrent scoped registrations and never reopens an old operation", async () => {
  const { core, db } = await setup();
  const scoped = () => ({
    ...input(),
    openScope: { key: "chat", terminalGroup: "test.done" },
  });
  const winners = await Promise.all(
    Array.from({ length: 20 }, (_, n) =>
      core.registerOnce("test.observation", `wake-${n}`, output, scoped()),
    ),
  );
  expect(new Set(winners.map((a) => a.informationId)).size).toBe(1);
  await core.commitTerminal(
    "test.done",
    winners[0]!.informationId,
    source,
    input(),
  );
  const next = await core.registerOnce(
    "test.observation",
    "next",
    output,
    scoped(),
  );
  expect(next.informationId).not.toBe(winners[0]!.informationId);
  const replay = await core.registerOnce(
    "test.observation",
    "wake-1",
    output,
    scoped(),
  );
  expect(replay.informationId).toBe(winners[0]!.informationId);
  expect(
    await db.information.find({
      kinds: [output.kind],
      openOnly: true,
      limit: 10,
    } as any),
  ).toEqual([next]);
});

it("seeks sparse conversation checkpoints on the scope index with the actual find query", async () => {
  const { db } = await setup();
  await db.sql.exec(`
    INSERT INTO information_atoms(information_id,kind,occurred_at,source,payload)
      SELECT 'earlier-'||i, 'test.output','2026-09-01T00:00:00Z','module:test','{}'::jsonb
      FROM generate_series(1,12000) i;
    INSERT INTO information_lifecycle(information_id,kind,scope_key,occurred_at,is_open)
      SELECT 'earlier-'||i,'test.output',CASE WHEN i=1 THEN 'rare' ELSE 'other' END,
        '2026-09-01T00:00:00Z'::timestamptz,false FROM generate_series(1,12000) i ORDER BY i;
    ANALYZE information_lifecycle; ANALYZE information_atoms;
  `);
  const plans: { key: unknown; plan: string }[] = [];
  const transaction = db.sql.transaction.bind(db.sql);
  const spy = vi.spyOn(db.sql, "transaction").mockImplementation((run) =>
    transaction((tx) =>
      run({
        exec: (s) => tx.exec(s),
        query: async (text, values) => {
          if (text.includes("o.scope_key =")) {
            const explain = await tx.query(
              "EXPLAIN (ANALYZE, FORMAT JSON) " + text,
              values,
            );
            plans.push({
              key: values?.[0],
              plan: JSON.stringify(explain.rows),
            });
          }
          return tx.query(text, values);
        },
      }),
    ),
  );
  const query = {
    kinds: [output.kind],
    registrationOrder: true,
    order: "desc" as const,
    throughInformationId: "earlier-12000",
    limit: 1,
  };
  try {
    expect(
      (await db.information.find({ ...query, scopeKey: "rare" })).map(
        (a) => a.informationId,
      ),
    ).toEqual(["earlier-1"]);
    expect(
      await db.information.find({ ...query, scopeKey: "missing" }),
    ).toEqual([]);
  } finally {
    spy.mockRestore();
  }
  expect(plans).toHaveLength(2);
  for (const { key, plan } of plans) {
    // ANY(单元素数组) 不保证 PostgreSQL 能推断索引的首列为常量。
    expect(key).toBe(output.kind);
    expect(plan).toContain("information_lifecycle_scope_position_idx");
  }
  expect(
    await db.information.find({ ...query, scopeKey: "rare", kinds: [] }),
  ).toEqual([]);
  expect(
    await db.information.find({
      ...query,
      scopeKey: "rare",
      kinds: [source.kind, output.kind],
    }),
  ).toHaveLength(1);
}, 30000);

it("reads one open result beyond 2000 historical candidates using the partial scope index", async () => {
  const { core, db } = await setup();
  // 直接批量构造历史投影，避免把 2000 次网络往返误当成在线 Selector 开销。
  await db.sql.exec(`
    INSERT INTO information_atoms(information_id,kind,occurred_at,source,payload)
      SELECT 'history-' || n, 'test.output', '2026-09-01T00:00:00Z', 'module:test', '{"scopeKey":"chat"}'::jsonb
      FROM generate_series(1,2000) n;
    INSERT INTO information_lifecycle(information_id,kind,scope_key,occurred_at,is_open)
      SELECT information_id,kind,'chat',occurred_at::timestamptz,false FROM information_atoms;
  `);
  const current = await core.registerOnce(
    "test.open",
    "current",
    output,
    input(),
  );
  await db.sql.query(
    "UPDATE information_lifecycle SET scope_key='chat' WHERE information_id=$1",
    [current.informationId],
  );
  const found = await db.information.find({
    kinds: [output.kind],
    scopeKey: "chat",
    openOnly: true,
    registrationOrder: true,
    limit: 1,
  });
  expect(found.map((a) => a.informationId)).toEqual([current.informationId]);
  await db.sql.exec("ANALYZE information_lifecycle");
  const plan = await db.sql.query(
    `EXPLAIN (FORMAT JSON) SELECT information_id FROM information_lifecycle WHERE kind='test.output' AND scope_key='chat' AND is_open ORDER BY position DESC LIMIT 1`,
  );
  expect(JSON.stringify(plan.rows)).toContain(
    "information_lifecycle_scope_idx",
  );
  await db.prepareSchema();
  expect(
    await db.information.find({
      kinds: [output.kind],
      openOnly: true,
      limit: 10,
    }),
  ).toHaveLength(1);
});

it("terminates missing-record failures despite retryForever and persists a safe cause", async () => {
  const { core, db } = await setup();
  const handle = vi.fn(async () => {
    throw new Error("private body", {
      cause: new engine.SelectedInformationMissingError(
        "test.selector",
        "private-id",
      ),
    });
  });
  const runner = new engine.ReliableInformationRunner({
    core,
    pollIntervalMs: 5,
    subscriptions: [
      {
        subscriptionId: "test.integrity",
        kind: source.kind,
        retryForever: true,
        handle,
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(async () =>
    expect((await db.information.reliable.health()).exhausted).toBe(1),
  );
  expect(handle).toHaveBeenCalledTimes(1);
  const failures = await db.information.find({
    kinds: ["consumer.failed"],
    limit: 10,
  });
  expect(failures).toHaveLength(1);
  expect(failures[0]!.payload).toMatchObject({
    error: { errorType: "missing-referenced-information" },
  });
  expect(JSON.stringify(failures)).not.toContain("private");
});

it("retries transient failures with one diagnostic and one idempotent output", async () => {
  const { core, db } = await setup();
  let calls = 0;
  const runner = new engine.ReliableInformationRunner({
    core,
    pollIntervalMs: 5,
    retryDelayMs: 0,
    subscriptions: [
      {
        subscriptionId: "test.transient",
        kind: source.kind,
        retryForever: true,
        handle: async (atom) => {
          await core.registerOnce(
            "test.transient.output",
            atom.informationId,
            output,
            input(),
          );
          if (++calls < 3) throw new Error("secret token and body");
        },
      },
    ],
  });
  clean.push(() => runner.stop());
  await runner.start();
  await core.register(source, input());
  await waitFor(async () => {
    expect(calls).toBe(3);
    expect((await db.information.reliable.health()).pending).toBe(0);
  });
  expect(
    await db.information.find({ kinds: [output.kind], limit: 10 }),
  ).toHaveLength(1);
  const failures = await db.information.find({
    kinds: ["consumer.failed"],
    limit: 10,
  });
  expect(failures).toHaveLength(1);
  expect(JSON.stringify(failures)).not.toContain("secret");
  expect((await db.information.reliable.health()).exhausted).toBe(0);
});
