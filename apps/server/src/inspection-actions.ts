/**
 * 只读投影持久化行动及全部有界回执，分别解释当前状态、取消请求、核对结果与迟到 MCP 证据。
 * 回执摘要与迟到证据均经严格校验，不会改写既有的 unknown 或 partial 事实。
 */
import {
  planNativeToolResults,
  linuxGuiObservationSchema,
} from "@kaguya/runtime";
import { createHash } from "node:crypto";
import {
  actionDigest,
  type InspectionFact,
  type InspectionReader,
  type InspectionRow,
} from "@kaguya/database";
import {
  inspectionActionPageSchema,
  inspectionActionDetailSchema,
} from "@kaguya/schema";
import {
  DomainReader,
  denied,
  object,
  list,
  reference,
  hasReference,
  serialMap,
} from "./inspection-domain-common.js";

const actionSummary = (row: InspectionRow, at: string) => ({
  intentId: row.intent_id,
  at,
  state: row.state,
  runInformationId: row.input.runInformationId,
  decisionInformationId: row.input.decisionInformationId,
  observationId: row.input.dependencies.observationId,
  toolName: row.input.toolName,
  attemptId: row.attempt_id,
  receiptId: row.receipt_id,
  cancellationId: row.cancellation_id,
});
export async function verifiedReceipt(
  r: InspectionReader,
  f: InspectionFact,
  row: InspectionRow,
  scope: string,
) {
  const receipt = await r.receipt(f.id, scope);
  if (!receipt || receipt.intentId !== row.intent_id) return false;
  try {
    planNativeToolResults([
      {
        toolCallId: receipt.intent.toolCallId ?? "",
        toolName: receipt.intent.toolName,
        toolId: receipt.intent.toolName,
        intentId: receipt.intentId,
        scope,
        value: receipt.outcome,
      },
    ]);
    const result = object(receipt.outcome.result);
    if (
      ["gui.observe", "gui.verify"].includes(receipt.intent.toolName) &&
      result.image
    ) {
      const observation = linuxGuiObservationSchema.safeParse(
          result.observation,
        ).data,
        environment = receipt.intent.environment;
      if (
        !observation ||
        !environment ||
        observation.environmentId !== environment.environmentId ||
        observation.workflowId !== environment.workflowId ||
        observation.generation !== environment.generation
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

function verifiedLate(f: InspectionFact, row: InspectionRow, scope: string) {
  const p = f.payload,
    e = object(p.envelope),
    s = object(e.source),
    target = object(row.input.target),
    requests = list(e.requests);
  return (
    p.scopeKey === scope &&
    s.scope === scope &&
    s.trust === "untrusted-mcp-data" &&
    typeof s.transportGeneration === "string" &&
    s.transportGeneration.length > 0 &&
    typeof target.connectionId === "string" &&
    typeof target.connectionRevision === "string" &&
    typeof target.definitionRevision === "string" &&
    typeof target.protocol === "string" &&
    e.value !== undefined &&
    s.connectionId === target.connectionId &&
    s.connectionRevision === target.connectionRevision &&
    s.definitionRevision === target.definitionRevision &&
    s.protocol === target.protocol &&
    hasReference(f, row.intent_id, "core:caused-by") &&
    (p.responseDigest === `canonical-json-v1:sha256:${actionDigest(e.value)}` ||
      p.responseDigest ===
        createHash("sha256").update(JSON.stringify(e.value)).digest("hex")) &&
    requests.some(
      (t) =>
        t.method === "tools/call" &&
        ["number", "string"].includes(typeof t.rpcId) &&
        t.intentId === row.intent_id &&
        t.attemptId === row.attempt_id &&
        t.operationId === row.input.operationId &&
        t.modelToolCallId === (row.input.toolCallId ?? null),
    )
  );
}
export function actionInspection(d: DomainReader) {
  return {
    actions: (input: unknown) =>
      d.read(input, "actions", async (r, q, meta, before, paginate) => {
        const facts = await r.facts(
          ["core.action.intent.v1"],
          q.scope,
          before,
          q.limit + 1,
        );
        const { page, nextCursor, truncated } = paginate(
          facts,
          (last) => last.position,
        );
        const items = [];
        for (const f of page) {
          const row = await r.action(f.id, q.scope);
          if (row) items.push(actionSummary(row, f.at));
        }
        return inspectionActionPageSchema.parse({
          ...meta,
          items,
          nextCursor,
          truncated,
        });
      }),
    action: (id: string, input: unknown) =>
      d.read(input, `action:${id}`, async (r, q, meta) => {
        const row = await r.action(id, q.scope),
          root = await r.fact(id);
        if (!row || root?.kind !== "core.action.intent.v1") throw denied();
        const receipts = await r.receipts(id),
          late = await r.related(
            id,
            ["mcp.client.late-result.v1"],
            "core:caused-by",
          );
        const valid: InspectionFact[] = [];
        for (const f of receipts.slice(0, 100))
          if (await verifiedReceipt(r, f, row, q.scope)) valid.push(f);
        const evidence = late
          .slice(0, 100)
          .filter((f) => verifiedLate(f, row, q.scope));
        return inspectionActionDetailSchema.parse({
          ...meta,
          action: actionSummary(row, root.at),
          intent: d.safe(row.input),
          receipts: valid.map((f) => {
            const p = f.payload,
              o = p.outcome;
            return {
              informationId: f.id,
              at: f.at,
              attemptId: p.attemptId ?? null,
              reconcilesReceiptId: p.reconcilesReceiptId ?? null,
              status: o.status,
              evidence: o.evidence,
              providerReceiptId:
                o.providerReceiptId == null
                  ? null
                  : d.safe(o.providerReceiptId).value,
              environmentValidation: o.environmentValidation ?? null,
              resultHash: p.resultHash,
              truncated: o.truncated ?? false,
              content: d.safe(o),
            };
          }),
          receiptsTruncated: receipts.length > 100,
          lateEvidence: evidence.map((f) => ({
            informationId: f.id,
            at: f.at,
            responseDigest: f.payload.responseDigest,
            source: d.safe(f.payload.envelope.source),
            requests: d.safe(f.payload.envelope.requests),
            value: d.safe(f.payload.envelope.value),
          })),
          lateEvidenceTruncated: late.length > 100,
          rejectedEvidenceCount:
            Math.min(receipts.length, 100) -
            valid.length +
            Math.min(late.length, 100) -
            evidence.length,
          references: await serialMap(
            [
              row.input.runInformationId,
              row.input.decisionInformationId,
              row.started_id,
              row.cancellation_id,
            ].filter(Boolean),
            (id) => reference(r, q.scope, id, "action-evidence"),
          ),
        });
      }),
  };
}
