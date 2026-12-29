/**
 * 以外部账号、会话和消息号查账本，包括升级前没有幂等槽的输入。
 * 只读取宿主入口签发的事实。撤回在当前视图中优先于所有历史版本。
 */
import {
  legacyHeartbeatScope,
  type ConversationObject,
  type ConversationScope,
} from "@kaguya/schema";
import type { SqlDatabase, SqlTransaction } from "./driver.js";

export class PostgresConversationStore {
  constructor(private readonly sql: SqlDatabase) {}
  /** 同一批的失效判定只读一个数据库快照。 */
  async recalled(scope: ConversationScope, ids: readonly string[]) {
    const rows = await this.sql.query<{ id: string }>(
      `
     SELECT payload->'source'->>'platformMessageId' AS id FROM information_atoms
     WHERE source='runtime:ingress' AND kind='platform.message.recalled.v1'
     AND left(payload->'source'->>'platformMessageId',128)=ANY($1::text[])
     AND payload->'source' @> $2::jsonb`,
      [ids.map((id) => id.slice(0, 128)), JSON.stringify(scope)],
    );
    return new Set(rows.rows.map((r) => r.id).filter((id) => ids.includes(id)));
  }

  /** 本地历史按提交位置倒序，变更从已消费的位置正序读取。游标只能引用当前账号与会话的入站事实。 */
  async page(
    scope: ConversationScope,
    anchor: string,
    mode: "history" | "changes",
    limit: number,
    floor = anchor,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20)
      throw Error("invalid-conversation-page");
    const seek = mode === "history";
    const bind = [legacyHeartbeatScope(scope), JSON.stringify(scope)];
    const eligible = `l.scope_key=$1 AND a.source='runtime:ingress' AND a.payload->'source' @> $2::jsonb
     AND a.kind IN ('core.message.inbound.text','platform.message.recalled.v1')`;
    const cursor = await this.sql.query<{ position: string }>(
      `
     SELECT l.position::text FROM information_lifecycle l JOIN information_atoms a USING(information_id)
     WHERE ${eligible} AND l.information_id=$3 AND l.position >= (SELECT position FROM information_lifecycle WHERE information_id=$4)`,
      [...bind, anchor, floor],
    );
    if (!cursor.rows[0]) return;
    const page = await this.sql.query<{
      id: string;
      object: string;
      kind: string;
      reply: string | null;
    }>(
      `
    SELECT l.information_id AS id, a.kind,a.payload->'source'->>'platformMessageId' AS object,
      CASE WHEN a.kind='platform.message.recalled.v1' THEN (
        SELECT t.payload->'source'->'replyTo'->>'platformMessageId' FROM information_atoms t
        WHERE t.kind='core.message.inbound.text' AND t.source='runtime:ingress'
          AND left(t.payload->'source'->>'platformMessageId',128)=left(a.payload->'source'->>'platformMessageId',128)
          AND t.payload->'source' @> (a.payload->'source') LIMIT 1
      ) ELSE a.payload->'source'->'replyTo'->>'platformMessageId' END AS reply
    FROM information_lifecycle l JOIN information_atoms a USING(information_id)
    WHERE ${eligible} AND l.position ${seek ? "<" : ">"} $3::bigint
      ${seek ? "AND a.kind='core.message.inbound.text'" : ""}
    ORDER BY l.position ${seek ? "DESC" : "ASC"} LIMIT $4`,
      [...bind, cursor.rows[0].position, limit + 1],
    );
    return { items: page.rows.slice(0, limit), more: page.rows.length > limit };
  }

  /** 只读取实际进入本次行动依据的会话工具回执，供宿主在派发前同步复验活动许可。 */
  async readGrants(ids: readonly string[]) {
    if (!ids.length) return [];
    const result = await this.sql.query<{
      scope: ConversationScope;
      proof: unknown;
    }>(
      `
      SELECT jsonb_build_object('platform',a.payload->'source'->'platform','adapterId',a.payload->'source'->'adapterId',
         'selfId',a.payload->'source'->'selfId','destination',a.payload->'source'->'destination') AS scope,
        p.payload AS proof
      FROM information_atoms c JOIN information_atoms p ON p.information_id=c.payload#>>'{outcome,result,evidenceId}'
      JOIN information_references ref ON ref.information_id=p.information_id AND ref.relation='core:caused-by'
      JOIN information_atoms a ON a.information_id=ref.target_information_id
      WHERE c.information_id=ANY($1::text[]) AND c.kind='core.action.result.v1'
        AND c.payload#>>'{intent,providerId}'='core.conversation' AND p.kind='platform.conversation.read.v1'
        AND p.source='runtime:conversation' AND (p.payload->>'count')::integer>0`,
      [ids],
    );
    return result.rows;
  }

  async lookup(source: ConversationObject) {
    const result = await this.sql.query<{
      id: string;
      root: string;
      recalled: boolean;
    }>(
      `
    SELECT a.information_id AS id, r.target_information_id AS root, a.kind='platform.message.recalled.v1' AS recalled
    FROM information_atoms a JOIN information_references r ON r.information_id=a.information_id AND r.relation='core:context'
    JOIN information_lifecycle l ON l.information_id=a.information_id
    WHERE a.source='runtime:ingress'
      AND a.kind IN ('core.message.inbound.text','platform.message.recalled.v1')
      AND left(a.payload->'source'->>'platformMessageId',128)=left($1,128)
      AND a.payload->'source' @> $2::jsonb
    ORDER BY recalled DESC,l.position LIMIT 1`,
      [source.platformMessageId, JSON.stringify(source)],
    );
    return result.rows[0];
  }
}

/**
 * 发出前复核直接依据，以及原生查询回执引用的对象。会话相同但登录账号不同的撤回不相交。
 * 用有上限的关联查询从回执定位来源、从每个对象查撤回，避免按全账本构建哈希表。
 */
export async function invalidConversationSources(
  tx: SqlTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return (
    await tx.query<{ id: string }>(
      `
    SELECT DISTINCT a.information_id AS id FROM information_atoms a
    JOIN information_atoms r ON left(a.payload->'source'->>'platformMessageId',128)=left(r.payload->'source'->>'platformMessageId',128)
      AND a.payload->'source' @> (r.payload->'source')
    WHERE a.information_id=ANY($1::text[]) AND a.kind='core.message.inbound.text' AND a.source='runtime:ingress'
      AND r.kind='platform.message.recalled.v1' AND r.source='runtime:ingress'
    UNION
    SELECT c.information_id AS id FROM information_atoms c
    JOIN information_atoms proof ON proof.information_id=c.payload#>>'{outcome,result,evidenceId}'
    JOIN information_references origin ON origin.information_id=proof.information_id AND origin.relation='core:caused-by'
    JOIN LATERAL (SELECT payload FROM information_atoms WHERE information_id=origin.target_information_id LIMIT 1) a ON true
    WHERE c.information_id=ANY($1::text[]) AND c.kind='core.action.result.v1'
      AND c.payload#>>'{intent,providerId}'='core.conversation'
      AND proof.kind='platform.conversation.read.v1' AND proof.source='runtime:conversation'
      AND (proof.payload->>'count')::integer>0 AND (
        (proof.payload->>'expiresAt')::timestamptz<=clock_timestamp()
        OR EXISTS(
          SELECT 1 FROM jsonb_array_elements_text(proof.payload->'objects') AS observed(message_id)
          JOIN LATERAL (
            SELECT 1 FROM information_atoms r
            WHERE r.kind='platform.message.recalled.v1' AND r.source='runtime:ingress'
              AND left(r.payload->'source'->>'platformMessageId',128)=left(observed.message_id,128)
              AND r.payload->'source'->>'platformMessageId'=observed.message_id
              AND a.payload->'source' @> ((r.payload->'source')-'platformMessageId')
            LIMIT 1
          ) matched ON true
        )
      )`,
      [ids],
    )
  ).rows;
}
