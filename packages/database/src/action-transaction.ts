/**
 * 功能概述：行动、工具调用和消息版本在同一事务锁下裁决，按相同规则计算稳定摘要。
 * 代码库关系：只依赖 SQL 驱动接口，不反向引入任一行动存储或平台执行器。
 * 输入输出与副作用：事务内使用 READ COMMITTED，禁止在持锁时进行平台 I/O。
 */
import { createHash } from "node:crypto";
import type { SqlDatabase, SqlTransaction } from "./driver.js";

export function withActionLock<T>(
  db: SqlDatabase,
  run: (tx: SqlTransaction) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await tx.query("SELECT pg_advisory_xact_lock(7149321)");
    return run(tx);
  });
}

export function actionDigest(value: unknown): string {
  const canonical = (v: any): any =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  return createHash("sha256")
    .update("kaguya-action-canonical-json-v1\n")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
