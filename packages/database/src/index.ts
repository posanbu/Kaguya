/**
 * PostgreSQL 信息账本总入口，统一组装连接驱动、v2 Schema 准备与各领域仓储
 *（信息账本、记忆图、原生记忆、媒体来源、观察、行动、原生工具与只读检视）。
 * 生产通过 `KaguyaDatabase.connect` 连接 PostgreSQL，测试通过注入 `SqlDatabase`（如 PGlite）复用同一套仓储实现。
 */
import {
  PostgresMediaSourceStore,
  prepareMediaSourceSchema,
} from "./media-source-store.js";
export { PostgresMediaResourceStore } from "./media-resource-store.js";
export { PostgresMediaSourceStore } from "./media-source-store.js";
import { prepareNativeMemoryToolSchema } from "./native-memory-tools.js";
import {
  prepareContinuitySchema,
  PostgresContinuityStore,
} from "./continuity-store.js";
export { PostgresContinuityStore, continuityDay } from "./continuity-store.js";
export {
  NativeMemoryTools,
  nativeMemoryToolSchemas,
} from "./native-memory-tools.js";
import {
  PostgresNativeToolStore,
  prepareNativeToolSchema,
} from "./native-tool-store.js";
export {
  PostgresNativeToolStore,
  type NativeToolRunRow,
  type NativeToolCallRow,
} from "./native-tool-store.js";
import { PostgresObservationStore } from "./observation-store.js";
import { prepareObservationSchema } from "./observation-schema.js";
import { PostgresMessageOperations } from "./message-operations.js";
export {
  observedMessageSource,
  observedMessageNamespace,
  type MessageGrantProof,
} from "./message-operations.js";
import { PostgresActionStore, prepareActionSchema } from "./action-store.js";
export {
  PostgresActionStore,
  actionDigest,
  actionBasisDigest,
  actionExecutionDigest,
  type ActionAuthorization,
  type ActionClaim,
} from "./action-store.js";
import { PgDatabase, type SqlDatabase } from "./driver.js";
export { PgDatabase, type SqlDatabase } from "./driver.js";
import { InformationRepository } from "./information-repository.js";
import { PostgresMemoryGraphStore } from "./memory-graph.js";
import { PostgresRawEventStore } from "./raw-event-store.js";
import { prepareDatabaseSchema } from "./schema.js";
import { ModelRequestMetricsRepository } from "./model-request-metrics.js";
export {
  INFORMATION_PROTOCOL_VERSION,
  POSTGRES_SCHEMA_VERSION,
  UnsupportedDatabaseSchemaError,
} from "./schema.js";

export const SUPPORTED_POSTGRES_MAJOR = 17;

export class UnsupportedPostgresVersionError extends Error {
  constructor(
    readonly expectedMajor: number,
    readonly actualMajor: number,
  ) {
    super("Unsupported PostgreSQL major version");
    this.name = "UnsupportedPostgresVersionError";
  }
}

export async function assertSupportedPostgresVersion(
  database: Pick<SqlDatabase, "query">,
): Promise<void> {
  const result = await database.query<{ server_version_num: string }>(
    "SHOW server_version_num",
  );
  const rawVersion = result.rows[0]?.server_version_num;
  const versionNumber = Number.parseInt(rawVersion ?? "", 10);
  const actualMajor = Math.floor(versionNumber / 10_000);
  if (
    !Number.isInteger(actualMajor) ||
    actualMajor !== SUPPORTED_POSTGRES_MAJOR
  ) {
    throw new UnsupportedPostgresVersionError(
      SUPPORTED_POSTGRES_MAJOR,
      actualMajor,
    );
  }
}

export {
  InformationIdConflictError,
  InformationKindSetMismatchError,
  InformationKindContractConflictError,
  InformationRepository,
  InformationStoreError,
  InvalidInformationReferenceError,
  type PendingInformationLogProjection,
} from "./information-repository.js";
export {
  OneShotScheduleRepository,
  type OneShotScheduleProjectionStore,
  type OpenOneShotArm,
  type OpenOneShotPage,
} from "./one-shot-schedule-repository.js";
export {
  InformationLogProjectionRunner,
  type InformationAtomLogSink,
  type InformationLogProjectionFailure,
  type InformationLogProjectionBatchResult,
  type InformationLogProjectionRunnerOptions,
} from "./information-log-projection.js";
export { PostgresRawEventStore } from "./raw-event-store.js";
export { PostgresMemoryGraphStore } from "./memory-graph.js";
export {
  PostgresNativeMemoryStore,
  NativeMemoryError,
} from "./native-memory.js";

export class KaguyaDatabase {
  readonly continuity: PostgresContinuityStore;
  readonly mediaSources: PostgresMediaSourceStore;
  readonly actions: PostgresActionStore;
  readonly messageOperations: PostgresMessageOperations;
  readonly nativeTools: PostgresNativeToolStore;
  readonly observations: PostgresObservationStore;
  readonly information: InformationRepository;
  readonly memoryGraph: PostgresMemoryGraphStore;
  readonly rawEvents: PostgresRawEventStore;
  readonly modelRequestMetrics: ModelRequestMetricsRepository;

  constructor(readonly sql: SqlDatabase) {
    this.continuity = new PostgresContinuityStore(sql);
    this.mediaSources = new PostgresMediaSourceStore(sql);
    this.actions = new PostgresActionStore(sql);
    this.messageOperations = new PostgresMessageOperations(sql);
    this.nativeTools = new PostgresNativeToolStore(sql);
    this.observations = new PostgresObservationStore(sql);
    this.information = new InformationRepository(sql);
    this.memoryGraph = new PostgresMemoryGraphStore(sql);
    this.rawEvents = new PostgresRawEventStore(sql);
    this.modelRequestMetrics = new ModelRequestMetricsRepository(sql);
  }

  static async connect(options: {
    readonly connectionString: string;
  }): Promise<KaguyaDatabase> {
    const sql = await PgDatabase.connect({
      connectionString: options.connectionString,
    });
    try {
      await assertSupportedPostgresVersion(sql);
      return new KaguyaDatabase(sql);
    } catch (error) {
      try {
        await sql.close();
      } catch {
        // Preserve the compatibility or connection error that blocks startup.
      }
      throw error;
    }
  }

  async prepareSchema(): Promise<void> {
    await prepareDatabaseSchema(this.sql);
    await prepareMediaSourceSchema(this.sql);
    await prepareObservationSchema(this.sql);
    await prepareActionSchema(this.sql);
    await prepareNativeToolSchema(this.sql);
    await prepareNativeMemoryToolSchema(this.sql);
    await prepareContinuitySchema(this.sql);
  }

  async close(): Promise<void> {
    await this.sql.close();
  }
}

export { ModelRequestMetricsRepository } from "./model-request-metrics.js";

export { PostgresNativeVectorRetriever } from "./native-memory-vector.js";

export { PostgresObservationStore } from "./observation-store.js";

export * from "./inspection-reader.js";
