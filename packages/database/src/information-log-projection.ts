/**
 * 将已提交信息原子的 outbox 异步投影到结构化日志 sink，不参与写入事务。
 * 并发触发在进程内串行合并；关闭时 `drainPending` 持续排空，并在遇到失败批次时停止，避免永久坏条目阻塞退出。
 */
import type { InformationAtom } from "@kaguya/schema";

import { InformationRepository } from "./information-repository.js";

export type InformationAtomLogSink = (atom: InformationAtom) => Promise<void>;

export interface InformationLogProjectionFailure {
  readonly informationId: string;
  readonly errorType: "atom_missing" | "sink_failed" | "outbox_failed";
}

export interface InformationLogProjectionBatchResult {
  readonly pending: number;
  readonly processed: number;
  readonly failed: number;
}

export interface InformationLogProjectionRunnerOptions {
  readonly repository: InformationRepository;
  readonly sink: InformationAtomLogSink;
  readonly batchSize?: number;
  /** A bootstrap-only diagnostic path; it must not append an InformationAtom. */
  readonly reportFailure?: (
    failure: InformationLogProjectionFailure,
  ) => void | Promise<void>;
}

export class InformationLogProjectionRunner {
  readonly #repository: InformationRepository;
  readonly #sink: InformationAtomLogSink;
  readonly #batchSize: number;
  readonly #reportFailure:
    | ((failure: InformationLogProjectionFailure) => void | Promise<void>)
    | undefined;
  #batchPromise: Promise<InformationLogProjectionBatchResult> | undefined;
  #drainPromise: Promise<void> | undefined;

  constructor(options: InformationLogProjectionRunnerOptions) {
    this.#repository = options.repository;
    this.#sink = options.sink;
    this.#batchSize = options.batchSize ?? 100;
    this.#reportFailure = options.reportFailure;
  }

  /**
   * Drain one bounded batch. Failed jobs remain pending and are retried by a
   * later call (including after a process restart); atom persistence is never
   * rolled back because this method runs only after commit.
   */
  async projectPending(): Promise<void> {
    await this.runSharedBatch();
  }

  async projectPendingBatch(
    batchSize = this.#batchSize,
  ): Promise<InformationLogProjectionBatchResult> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000)
      throw new Error("Invalid projection batch size");
    // 维护 request 的冻结预算独立执行，不能复用另一个预算的进程内批次。
    return this.runBatch(batchSize);
  }

  drainPending(): Promise<void> {
    if (this.#drainPromise !== undefined) return this.#drainPromise;
    this.#drainPromise = (async () => {
      while (true) {
        const result = await this.runSharedBatch();
        if (result.pending === 0 || result.failed > 0) {
          return;
        }
      }
    })().finally(() => {
      this.#drainPromise = undefined;
    });
    return this.#drainPromise;
  }

  private runSharedBatch(): Promise<InformationLogProjectionBatchResult> {
    if (this.#batchPromise !== undefined) return this.#batchPromise;
    this.#batchPromise = this.runBatch().finally(() => {
      this.#batchPromise = undefined;
    });
    return this.#batchPromise;
  }

  private async runBatch(
    batchSize = this.#batchSize,
  ): Promise<InformationLogProjectionBatchResult> {
    const pending = await this.#repository.listPendingLogProjections(batchSize);
    let failed = 0;
    let processed = 0;
    for (const job of pending) {
      try {
        const atom = await this.#repository.get(job.informationId);
        if (atom === undefined) {
          await this.#repository.recordLogProjectionFailure(
            job.informationId,
            "atom_missing",
          );
          await this.report({
            informationId: job.informationId,
            errorType: "atom_missing",
          });
          failed += 1;
          continue;
        }
        await this.#sink(atom as InformationAtom);
        await this.#repository.markLogProjectionDelivered(job.informationId);
        processed += 1;
      } catch {
        try {
          await this.#repository.recordLogProjectionFailure(
            job.informationId,
            "sink_failed",
          );
        } catch {
          await this.report({
            informationId: job.informationId,
            errorType: "outbox_failed",
          });
          failed += 1;
          continue;
        }
        await this.report({
          informationId: job.informationId,
          errorType: "sink_failed",
        });
        failed += 1;
      }
    }
    return { pending: pending.length, processed, failed };
  }

  private async report(
    failure: InformationLogProjectionFailure,
  ): Promise<void> {
    try {
      await this.#reportFailure?.(failure);
    } catch {
      // Diagnostics are intentionally best-effort and cannot alter ledger facts.
    }
  }
}
