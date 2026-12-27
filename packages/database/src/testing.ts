/**
 * 为集成测试提供两类隔离的 `KaguyaDatabase`：内存 PGlite，以及真实 PostgreSQL 的独立临时 schema。
 * 每个临时 schema 拥有专属连接池、固定 `search_path` 和独立 advisory lock 空间，避免并行测试互相阻塞。
 */
import { randomUUID } from "node:crypto";

import { Pool } from "pg";

import {
  PgDatabase,
  type SqlDatabase,
  type SqlResult,
  type SqlTransaction,
} from "./driver.js";
import { KaguyaDatabase } from "./index.js";
import { PGliteDatabase } from "./pglite-driver.js";

export async function createTestingDatabase(
  options: { vector?: boolean } = {},
): Promise<KaguyaDatabase> {
  const sql = await PGliteDatabase.create(options);
  return new KaguyaDatabase(sql);
}

export async function createPostgresTestingDatabase(
  connectionString: string,
): Promise<KaguyaDatabase> {
  const scope = await createPostgresTestingDatabaseScope(connectionString);
  try {
    const database = await scope.connect();
    return new KaguyaDatabase(
      new ScopeFinalizingPostgresDatabase(database.sql, scope),
    );
  } catch (cause) {
    try {
      await scope.close();
    } catch {
      // Preserve the connection failure that made this factory unusable.
    }
    throw new Error(
      "Unable to create an isolated PostgreSQL testing database",
      { cause },
    );
  }
}

export interface PostgresTestingDatabaseScope {
  /** Opens the first pool attached to this isolated schema. */
  connect(): Promise<KaguyaDatabase>;
  /** Opens a replacement pool after the prior connection has been closed. */
  reconnect(): Promise<KaguyaDatabase>;
  /** Closes any active pool and drops the isolated schema exactly once. */
  close(): Promise<void>;
}

export async function createPostgresTestingDatabaseScope(
  connectionString: string,
): Promise<PostgresTestingDatabaseScope> {
  const schema = `kaguya_test_${randomUUID().replaceAll("-", "")}`;
  let management: Pool | undefined;

  try {
    management = new Pool({ connectionString });
    await management.query(`CREATE SCHEMA ${schema}`);
    // 测试 schema 与锁使用相同隔离边界。显式调用 pg_catalog，避免包装函数递归。
    await management.query(`
      CREATE FUNCTION ${schema}.pg_advisory_xact_lock(key bigint)
      RETURNS void LANGUAGE sql VOLATILE AS $$
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended('${schema}:' || key::text, 0))
      $$;
      CREATE FUNCTION ${schema}.pg_try_advisory_xact_lock(key bigint)
      RETURNS boolean LANGUAGE sql VOLATILE AS $$
        SELECT pg_catalog.pg_try_advisory_xact_lock(
          pg_catalog.hashtextextended('${schema}:' || key::text, 0))
      $$;
    `);
    return new SchemaIsolatedPostgresTestingScope(
      connectionString,
      management,
      schema,
    );
  } catch (cause) {
    await closePartiallyCreatedPostgresDatabase({
      management,
      schema,
    });
    throw new Error(
      "Unable to create an isolated PostgreSQL testing database",
      {
        cause,
      },
    );
  }
}

class SchemaIsolatedPostgresTestingScope implements PostgresTestingDatabaseScope {
  #closed = false;
  #connection: SchemaIsolatedPostgresConnection | undefined;
  #opening: Promise<KaguyaDatabase> | undefined;

  constructor(
    private readonly connectionString: string,
    private readonly management: Pool,
    private readonly schema: string,
  ) {}

  connect(): Promise<KaguyaDatabase> {
    return this.openConnection();
  }

  reconnect(): Promise<KaguyaDatabase> {
    return this.openConnection();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    let failure: unknown;
    try {
      await this.#opening?.catch(() => undefined);
      await this.#connection?.close();
    } catch (cause) {
      failure = cause;
    }
    try {
      await this.management.query(
        `DROP SCHEMA IF EXISTS ${this.schema} CASCADE`,
      );
    } catch (cause) {
      failure ??= cause;
    }
    try {
      await this.management.end();
    } catch (cause) {
      failure ??= cause;
    }
    if (failure !== undefined) throw failure;
  }

  async release(connection: SchemaIsolatedPostgresConnection): Promise<void> {
    if (this.#connection === connection) {
      this.#connection = undefined;
    }
  }

  private openConnection(): Promise<KaguyaDatabase> {
    if (this.#closed) {
      return Promise.reject(
        new Error("PostgreSQL testing scope is already closed"),
      );
    }
    if (this.#connection !== undefined || this.#opening !== undefined) {
      return Promise.reject(
        new Error(
          "PostgreSQL testing scope must close its current connection before reconnecting",
        ),
      );
    }

    const opening = this.createConnection();
    this.#opening = opening;
    return opening.finally(() => {
      if (this.#opening === opening) {
        this.#opening = undefined;
      }
    });
  }

  private async createConnection(): Promise<KaguyaDatabase> {
    const testing = await PgDatabase.connect({
      connectionString: this.connectionString,
      // pg_catalog 显式放在末尾，单键锁优先解析到本测试 schema 的包装函数。
      startupOptions: `-c search_path=${this.schema},pg_catalog`,
    });
    const connection = new SchemaIsolatedPostgresConnection(testing, this);
    if (this.#closed) {
      await connection.close();
      throw new Error("PostgreSQL testing scope is already closed");
    }
    this.#connection = connection;
    try {
      await testing.query("SELECT 1");
      if (this.#closed) {
        await connection.close();
        throw new Error("PostgreSQL testing scope is already closed");
      }
      return new KaguyaDatabase(connection);
    } catch (cause) {
      await connection.close();
      throw cause;
    }
  }
}

abstract class ForwardingPostgresDatabase implements SqlDatabase {
  constructor(protected readonly database: SqlDatabase) {}
  query<Row extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlResult<Row>> {
    return this.database.query(text, values);
  }

  exec(sql: string): Promise<void> {
    return this.database.exec(sql);
  }

  transaction<Result>(
    run: (tx: SqlTransaction) => Promise<Result>,
  ): Promise<Result> {
    return this.database.transaction(run);
  }

  abstract close(): Promise<void>;
}

class SchemaIsolatedPostgresConnection extends ForwardingPostgresDatabase {
  #closed = false;

  constructor(
    database: PgDatabase,
    private readonly scope: SchemaIsolatedPostgresTestingScope,
  ) {
    super(database);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.database.close();
    } finally {
      await this.scope.release(this);
    }
  }
}

class ScopeFinalizingPostgresDatabase extends ForwardingPostgresDatabase {
  constructor(
    database: SqlDatabase,
    private readonly scope: PostgresTestingDatabaseScope,
  ) {
    super(database);
  }

  close(): Promise<void> {
    return this.scope.close();
  }
}

async function closePartiallyCreatedPostgresDatabase(options: {
  readonly management: Pool | undefined;
  readonly schema: string;
}): Promise<void> {
  let failure: unknown;
  try {
    await options.management?.query(
      `DROP SCHEMA IF EXISTS ${options.schema} CASCADE`,
    );
  } catch (cause) {
    failure ??= cause;
  }
  try {
    await options.management?.end();
  } catch (cause) {
    failure ??= cause;
  }
  if (failure !== undefined) throw failure;
}
