/**
 * 功能概述：把一次表达的草稿版本与实际的投递尝试分开持久化。
 * 主要职责：同一入站锚点、目标和表达共享一个提交权。重写、取消和提交都比较当前版本。
 * 代码库关系：Runtime 只能提交正文摘要匹配的版本。ActionStore 在最后一次依赖检查的事务内封口。
 * 输入输出与副作用：宿主私有表保存授权依据和目标，正文留在 delivery.requested。封口后不因丢回执重开。
 */
import { randomUUID } from "node:crypto";
import type { SceneAddress } from "@kaguya/schema";
import type { ActionIntent } from "@kaguya/sdk";
import { actionDigest, withActionLock } from "./action-transaction.js";
import type { SqlDatabase, SqlTransaction } from "./driver.js";

export const observedMessageSource = "runtime:observed-message";
export const observedMessageNamespace = "runtime.observed-message.request.v1";
export interface MessageGrantProof {
  observationId: string;
  throughPosition: string;
  anchorId: string;
  contextId: string;
  decisionInformationId: string;
  /** 仅原生工具路径携带原始模型依据，用于重做补查和记忆依赖检查。 */
  parentIntentId?: string;
  evidenceId?: string;
  sourceDigest: string;
  target: SceneAddress;
  contentDigest: string;
  generationDigest: string;
  policyVersion: string;
  operationId: string;
  expiresAt: string;
}

export async function prepareMessageOperations(tx: SqlTransaction) {
  await tx.exec(`CREATE TABLE IF NOT EXISTS information_message_operations (
    logical_key text PRIMARY KEY, revision integer NOT NULL, cancelled boolean NOT NULL DEFAULT false,
    sealed_request text REFERENCES information_atoms(information_id));
    CREATE INDEX IF NOT EXISTS information_message_request_idx ON information_commit_slots(information_id,key)
      WHERE slot_type='operation' AND namespace='${observedMessageNamespace}';
    CREATE TABLE IF NOT EXISTS information_message_grants (
    grant_id text PRIMARY KEY, logical_key text NOT NULL REFERENCES information_message_operations(logical_key),
    revision integer NOT NULL, proof jsonb NOT NULL, UNIQUE(logical_key,revision));`);
}
function logicalKey(anchorId: string, target: unknown, operationId: string) {
  return actionDigest(["message.v1", anchorId, target, operationId]);
}
type GrantRow = {
  grant_id: string;
  revision: number;
  proof: MessageGrantProof;
  current_revision: number;
  cancelled: boolean;
  sealed_request: string | null;
  request_id: string | null;
};
const byGrant = `SELECT g.grant_id,g.revision,g.proof,o.revision current_revision,o.cancelled,o.sealed_request,s.information_id request_id
  FROM information_message_grants g JOIN information_message_operations o USING(logical_key)
  LEFT JOIN information_commit_slots s ON s.slot_type='operation' AND s.namespace='${observedMessageNamespace}' AND s.key=g.grant_id`;

export class PostgresMessageOperations {
  constructor(private readonly db: SqlDatabase) {}
  stage(proof: MessageGrantProof, expectedRevision: number, replaces?: string) {
    const key = logicalKey(proof.anchorId, proof.target, proof.operationId);
    return withActionLock(this.db, async (tx) => {
      await tx.query(
        "INSERT INTO information_message_operations(logical_key,revision) VALUES($1,0) ON CONFLICT DO NOTHING",
        [key],
      );
      const current = (
        await tx.query<{
          revision: number;
          cancelled: boolean;
          sealed_request: string | null;
        }>(
          "SELECT revision,cancelled,sealed_request FROM information_message_operations WHERE logical_key=$1 FOR UPDATE",
          [key],
        )
      ).rows[0]!;
      if (expectedRevision !== 0) {
        const previous = (
          await tx.query(
            `SELECT 1 FROM information_message_grants WHERE logical_key=$1 AND revision=$2 AND grant_id=$3 AND proof->>'observationId'=$4`,
            [key, expectedRevision, replaces ?? null, proof.observationId],
          )
        ).rowCount;
        if (!previous) throw new Error("message-version-conflict");
      }
      const revision = expectedRevision + 1;
      const existing = (
        await tx.query<{ grant_id: string; proof: MessageGrantProof }>(
          "SELECT grant_id,proof FROM information_message_grants WHERE logical_key=$1 AND revision=$2",
          [key, revision],
        )
      ).rows[0];
      if (current.cancelled) throw new Error("message-cancelled");
      if (
        current.revision === revision &&
        existing &&
        actionDigest(existing.proof) === actionDigest(proof)
      )
        return { grantId: existing.grant_id, revision };
      if (current.sealed_request || current.revision !== expectedRevision)
        throw new Error("message-version-conflict");
      const grantId = randomUUID();
      await tx.query(
        "INSERT INTO information_message_grants(grant_id,logical_key,revision,proof) VALUES($1,$2,$3,$4::jsonb)",
        [grantId, key, revision, JSON.stringify(proof)],
      );
      await tx.query(
        "UPDATE information_message_operations SET revision=$2 WHERE logical_key=$1",
        [key, revision],
      );
      return { grantId, revision };
    });
  }
  async get(grantId: string) {
    const row = (
      await this.db.query<GrantRow>(byGrant + " WHERE g.grant_id=$1", [grantId])
    ).rows[0];
    if (!row) throw new Error("message-grant-missing");
    return row;
  }
  forRequest(requestId: string) {
    return observedMessageRequest(this.db, requestId);
  }
  async cancel(grantId: string) {
    return withActionLock(
      this.db,
      async (tx) =>
        (
          await tx.query(
            `UPDATE information_message_operations o SET cancelled=true FROM information_message_grants g
       WHERE g.grant_id=$1 AND o.logical_key=g.logical_key AND o.revision=g.revision AND o.sealed_request IS NULL`,
            [grantId],
          )
        ).rowCount === 1,
    );
  }
  async status(grantId: string) {
    const row = await this.get(grantId);
    const requestId = row.request_id;
    const stopped =
      row.revision !== row.current_revision
        ? "superseded"
        : row.cancelled
          ? "cancelled"
          : undefined;
    if (requestId) {
      const receipt = (
        await this.db.query<{
          information_id: string;
          kind: string;
          outcome: string | null;
        }>(
          `SELECT t.information_id,t.kind,t.payload->>'outcome' outcome FROM information_commit_slots s
         JOIN information_atoms t USING(information_id) WHERE s.slot_type='terminal' AND s.namespace='kaguya.delivery.result.v1' AND s.key=$1`,
          [requestId],
        )
      ).rows[0];
      if (receipt)
        return {
          requestId,
          receiptId: receipt.information_id,
          status:
            receipt.kind === "core.delivery.delivered"
              ? "delivered"
              : receipt.outcome === "unknown"
                ? "unknown"
                : (stopped ?? "rejected"),
        } as const;
    }
    return {
      requestId,
      status: stopped ?? (requestId ? "pending" : "staged"),
    } as const;
  }
}

/** 仅接受由授权编号占有的登记槽。即使外部代码复制了同名 source，也不能提交另一份请求。 */
export async function observedMessageRequest(
  tx: SqlTransaction,
  requestId: string,
) {
  return (
    await tx.query<GrantRow>(byGrant + " WHERE s.information_id=$1", [
      requestId,
    ])
  ).rows[0];
}

/** 调用方已取得行动锁。旧路由第一条消息与脚本的默认 reply 竞争，后续分段各占一项。 */
export async function sealMessageOperation(
  tx: SqlTransaction,
  input: ActionIntent,
) {
  if (
    input.providerId !== "runtime.message" ||
    input.executor !== "runtime:delivery" ||
    !input.operationId.startsWith("delivery:")
  )
    return true;
  const requestId = input.operationId.slice("delivery:".length);
  const row = (
    await tx.query<{
      anchor: string | null;
      source: string;
      step: number | null;
      proof_kind: string | null;
    }>(
      `SELECT o.source_ids->>-1 anchor,o.manifest->>'proofKind' proof_kind,a.source,
     (a.payload->'speech'->>'stepIndex')::int step FROM information_observations o
     JOIN information_atoms a ON a.information_id=$2 WHERE o.observation_id=$1
     AND o.status<>'failed' AND o.complete AND o.replacement_observation_id IS NULL FOR SHARE OF o`,
      [input.dependencies.observationId, requestId],
    )
  ).rows[0];
  if (!row?.anchor) return false;
  if (row.proof_kind === "continuity") return true;
  const observed = row.source === observedMessageSource;
  const grant = observed
    ? await observedMessageRequest(tx, requestId)
    : undefined;
  if (
    observed &&
    (!grant ||
      grant.proof.observationId !== input.dependencies.observationId ||
      grant.proof.decisionInformationId !== input.decisionInformationId ||
      grant.proof.anchorId !== row.anchor ||
      grant.proof.contentDigest !== actionDigest(input.arguments) ||
      actionDigest(grant.proof.target) !== actionDigest(input.target))
  )
    return false;
  if (grant?.proof.parentIntentId) {
    const parent = await tx.query(
      `SELECT 1 FROM information_action_heads h
       JOIN information_action_authorizations a ON a.id=h.input->>'authorizationId'
       JOIN information_native_tool_calls c ON c.intent_id=h.intent_id
       WHERE h.intent_id=$1 AND (h.state='succeeded' OR (h.state='started' AND h.lease_until>clock_timestamp()))
       AND h.cancellation_id IS NULL AND a.revoked_id IS NULL AND c.completed_id=$2
       AND h.input->'dependencies'->>'observationId'=$3 AND h.input->>'toolName'='message.submit'
       AND h.input->'arguments'->>'text'=$4 AND (h.input->>'deadline')::timestamptz>clock_timestamp()`,
      [
        grant.proof.parentIntentId,
        grant.proof.evidenceId,
        grant.proof.observationId,
        input.arguments.text,
      ],
    );
    if (!parent.rowCount) return false;
  }
  const operation =
    grant?.proof.operationId ?? (row.step ? "speech:" + row.step : "reply");
  const key = logicalKey(row.anchor, input.target, operation);
  if (!observed)
    await tx.query(
      "INSERT INTO information_message_operations(logical_key,revision) VALUES($1,0) ON CONFLICT DO NOTHING",
      [key],
    );
  return (
    (
      await tx.query(
        `UPDATE information_message_operations SET sealed_request=$2
   WHERE logical_key=$1 AND sealed_request IS NULL AND NOT cancelled AND revision=$3`,
        [key, requestId, grant?.revision ?? 0],
      )
    ).rowCount === 1
  );
}
