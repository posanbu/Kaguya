/**
 * 功能概述：宿主按观察签发精确消息授权，脚本无需创建路由回合或模型输出。
 * 主要职责：提出、替换、取消与提交一个版本，读取安全回执；交付前重新检查来源与受众。
 * 代码库关系：只写标准 delivery.requested，不持有平台传输。Runtime 与旧路由复用同一执行器。
 * 输入输出与副作用：策略为宿主注入的同步纯检查，默认关闭。跨会话必须额外放行准确正文。
 */
import { randomUUID } from "node:crypto";
import {
  actionDigest,
  observedMessageNamespace,
  observedMessageSource,
  type KaguyaDatabase,
  type MessageGrantProof,
} from "@kaguya/database";
import type { InformationCore } from "@kaguya/engine";
import {
  deliveryRequestedInformationKind,
  inboundTextInformationPayloadSchema,
  messageTargetSchema,
} from "@kaguya/modules";
import { targetKey, type TargetDirectory } from "@kaguya/platform-adapters";
import {
  actionDecisionInformationKind,
  type ActionExecution,
  type ActionOutcome,
} from "@kaguya/sdk";
import { z, type SceneAddress } from "@kaguya/schema";
import type { GatewayAllowlist } from "./gateway-allowlist.js";

const textSchema = z
  .string()
  .min(1)
  .max(8000)
  .refine((text) => !!text.trim());
const draftSchema = z.strictObject({
  observationId: z.string().min(1),
  target: messageTargetSchema,
  text: textSchema,
  operationId: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,80}$/)
    .optional(),
  replaces: z.uuid().optional(),
  expectedRevision: z.int().nonnegative().max(2147483646).default(0),
});
const commitSchema = z.strictObject({ grantId: z.uuid(), text: textSchema });
export interface MessagePermission {
  readonly origin: "host" | "native" | "automatic";
  readonly phase: "instruction" | "message";
  readonly consumerId: string;
  readonly observationId: string;
  readonly operationId: string;
  readonly source: SceneAddress;
  readonly target: SceneAddress;
  readonly selfId: string | undefined;
  readonly contentDigest: string;
  readonly text: string;
}
export interface MessageAuthority {
  readonly version: string;
  allows(input: MessagePermission): boolean;
  /** 跨受众必须由宿主审核具体文字。目录可达与允许发言都不代表可以披露。 */
  release?(input: MessagePermission): boolean;
}
function denied(): never {
  throw new Error("message-authority-denied");
}
function contentDigest(text: string) {
  return actionDigest({ kind: "text", text });
}

export class ObservedMessages {
  constructor(
    private readonly core: InformationCore,
    private readonly db: KaguyaDatabase,
    private readonly authority: MessageAuthority,
    private readonly allowlist: GatewayAllowlist,
    private readonly directory: TargetDirectory | undefined,
    private readonly now: () => Date,
  ) {}

  #closed = false;
  close() {
    this.#closed = true;
  }
  readonly api = Object.freeze({
    propose: (input: z.input<typeof draftSchema>) => this.propose(input),
    commit: (input: z.input<typeof commitSchema>) => this.commit(input),
    cancel: (grantId: string) => this.cancel(grantId),
    status: (grantId: string) => this.status(grantId),
  });
  private permitted(input: MessagePermission, version: string) {
    try {
      return (
        !this.#closed &&
        !!version.trim() &&
        version === this.authority.version &&
        this.authority.allows(structuredClone(input)) === true &&
        (targetKey(input.source) === targetKey(input.target) ||
          this.authority.release?.(structuredClone(input)) === true)
      );
    } catch {
      return false;
    }
  }
  /** 旧路由已有自己的候选与在线检查。在其批准表中绑定相同的受众策略，分别检查说明和最终正文。 */
  async automatic(
    claimId: string,
    anchorId: string,
    target: SceneAddress,
    decisionId: string,
  ) {
    const entry = await this.db.actions.situationForTurn(claimId);
    const o = entry
      ? await this.db.observations.read(entry.observation_id)
      : undefined;
    if (
      !o ||
      !o.complete ||
      o.status === "failed" ||
      o.replacementObservationId ||
      !o.manifest?.sourceInformationIds.includes(anchorId)
    )
      denied();
    const root = await this.core.get(anchorId);
    if (
      root?.kind !== "core.message.inbound.text" ||
      root.source !== "runtime:ingress"
    )
      denied();
    const { source } = inboundTextInformationPayloadSchema.parse(root.payload);
    if (
      targetKey(source) !== targetKey(o.address) ||
      source.adapterId !== target.adapterId ||
      source.platform !== target.platform ||
      !source.selfId
    )
      denied();
    const version = this.authority.version;
    return (phase: MessagePermission["phase"], text: string) =>
      this.permitted(
        {
          phase,
          origin: "automatic",
          source: o.address,
          selfId: source.selfId,
          consumerId: o.consumerId,
          observationId: o.observationId,
          target,
          operationId: `automatic:${decisionId}`,
          text,
          contentDigest: contentDigest(text),
        },
        version,
      );
  }

  #lookups = 0;
  /** 准备阶段可读同一在线连接的有界快照。执行前必须查询，超时的底层请求仍计入并发上限。 */
  private async targets(
    directory: TargetDirectory,
    adapterId: string,
    live: boolean,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snapshot = live ? undefined : directory.peekTargets?.(adapterId);
      if (snapshot) {
        const age = this.now().getTime() - Date.parse(snapshot.observedAt);
        if (
          age >= 0 &&
          age < 300000 &&
          directory.isCurrentGeneration?.(snapshot.generation)
        )
          return snapshot;
      }
      if (this.#lookups >= 8) denied();
      this.#lookups++;
      const query = Promise.resolve()
        .then(() => directory.listTargets(adapterId))
        .finally(() => {
          this.#lookups--;
        });
      return await Promise.race([
        query,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("directory-timeout")),
            3000,
          );
        }),
      ]);
    } catch {
      return denied();
    } finally {
      clearTimeout(timer);
    }
  }

  private async inspect(
    observationId: string,
    target: SceneAddress,
    operationId: string,
    text: string,
    parent?: Pick<MessageGrantProof, "parentIntentId" | "evidenceId">,
    live = false,
  ) {
    const o = await this.db.observations.read(observationId);
    const anchorId = o?.sourceInformationIds.at(-1);
    if (
      !o ||
      !o.complete ||
      o.status === "failed" ||
      o.replacementObservationId ||
      !o.manifest ||
      !anchorId ||
      !(
        o.manifest.proofKind === "ingress" ||
        (o.consumerId === "agent.situation" && !o.manifest.proofKind)
      ) ||
      !o.manifest.sourceInformationIds.includes(anchorId)
    )
      denied();
    const root = await this.core.get(anchorId);
    const contextId = root?.references.find(
      (r) => r.relation === "core:context",
    )?.informationId;
    if (
      !root ||
      root.kind !== "core.message.inbound.text" ||
      root.source !== "runtime:ingress" ||
      !contextId
    )
      denied();
    const context = await this.core.get(contextId);
    if (
      context?.source !== "runtime:ingress" ||
      context.kind !== "core.runtime.context"
    )
      denied();
    const parsed = inboundTextInformationPayloadSchema.safeParse(root.payload);
    if (!parsed.success) denied();
    const source = o.address;
    const { source: actual } = parsed.data;
    const cross = targetKey(source) !== targetKey(target);
    if (
      targetKey(actual) !== targetKey(source) ||
      target.platform !== source.platform ||
      target.adapterId !== source.adapterId ||
      !this.allowlist.allowsDestination(target.platform, target.destination)
    )
      denied();
    const policyVersion = this.authority.version;
    if (!policyVersion.trim() || policyVersion.length > 100) denied();
    const expiresAt = new Date(Date.parse(o.recordedAt) + 300000).toISOString();
    const input: MessagePermission = {
      phase: "message",
      origin: parent?.parentIntentId ? "native" : "host",
      observationId,
      operationId,
      target,
      source,
      consumerId: o.consumerId,
      selfId: actual.selfId,
      contentDigest: contentDigest(text),
      text,
    };
    if (
      this.now().getTime() >= Date.parse(expiresAt) ||
      !this.permitted(input, policyVersion)
    )
      denied();
    let generation: string | undefined;
    if (source.platform === "qq") {
      if (
        !actual.selfId ||
        !this.directory?.isCurrentGeneration ||
        source.destination.kind === "web" ||
        target.destination.kind === "web"
      )
        denied();
      const listing = await this.targets(
        this.directory,
        source.adapterId,
        live,
      );
      if (
        !listing.generation ||
        listing.selfId !== actual.selfId ||
        !listing.candidates.some((c) => targetKey(c) === targetKey(target))
      )
        denied();
      generation = listing.generation;
    } else if (
      source.platform !== "web" ||
      source.destination.kind !== "web" ||
      cross
    )
      denied();
    const current = () => {
      try {
        return (
          this.authority.version === policyVersion &&
          this.now().getTime() < Date.parse(expiresAt) &&
          (!generation ||
            this.directory?.isCurrentGeneration?.(generation) === true) &&
          this.allowlist.allowsDestination(
            target.platform,
            target.destination,
          ) &&
          this.permitted(input, policyVersion)
        );
      } catch {
        return false;
      }
    };
    if (!current()) denied();
    return {
      o,
      current,
      proof: {
        anchorId,
        contextId,
        observationId,
        throughPosition: o.throughPosition,
        operationId,
        ...(parent?.parentIntentId && parent.evidenceId
          ? {
              parentIntentId: parent.parentIntentId,
              evidenceId: parent.evidenceId,
            }
          : {}),
        sourceDigest: actionDigest([source, actual.selfId ?? null]),
        target,
        contentDigest: input.contentDigest,
        generationDigest: actionDigest(generation ?? null),
        policyVersion,
        expiresAt,
      },
    };
  }

  private async propose(
    raw: z.input<typeof draftSchema>,
    parent?: { parentIntentId: string; evidenceId: string },
  ) {
    const parsed = draftSchema.safeParse(raw);
    if (!parsed.success) denied();
    const { observationId, target, text, expectedRevision, replaces } =
      parsed.data;
    if ((expectedRevision !== 0) !== !!replaces) denied();
    const previous = replaces
      ? (await this.db.messageOperations.get(replaces)).proof
      : undefined;
    if (
      previous &&
      (previous.parentIntentId ||
        previous.observationId !== observationId ||
        targetKey(previous.target) !== targetKey(target) ||
        (parsed.data.operationId &&
          previous.operationId !== parsed.data.operationId))
    )
      denied();
    // 模型的每次调用已有持久行动编号。脚本可以提前分配重试编号，
    // 省略时一次新提案就是一次新行动，改稿沿用原编号。
    const operationId = parent
      ? `native:${parent.parentIntentId}`
      : (previous?.operationId ?? parsed.data.operationId ?? randomUUID());
    const { o, current, proof } = await this.inspect(
      observationId,
      target,
      operationId,
      text,
      parent,
    );
    const decision = await this.core.registerOnce(
      "runtime.observed-message.decision.v1",
      actionDigest(proof),
      actionDecisionInformationKind,
      {
        source: observedMessageSource,
        occurredAt: this.now().toISOString(),
        payload: {
          observationId,
          domain: "message" as const,
          reason: "observed-message",
          policyVersion: proof.policyVersion,
        },
        references: [
          ...new Set([
            ...o.sourceInformationIds,
            ...o.contextInformationIds,
            ...(parent ? [parent.evidenceId] : []),
            o.manifest!.runInformationId,
            o.manifest!.frozenInformationId,
          ]),
        ].map((informationId) => ({
          relation: "core:uses-context" as const,
          informationId,
        })),
      },
    );
    if (!current()) denied();
    const decisionInformationId = decision.informationId;
    const grant = await this.db.messageOperations.stage(
      { ...proof, decisionInformationId },
      expectedRevision,
      replaces,
    );
    return {
      ...grant,
      operationId,
      decisionInformationId,
      expiresAt: proof.expiresAt,
    };
  }

  private async validate(proof: MessageGrantProof, text: string, live = false) {
    if (proof.contentDigest !== contentDigest(text)) denied();
    const checked = await this.inspect(
      proof.observationId,
      proof.target,
      proof.operationId,
      text,
      proof,
      live,
    );
    if (
      actionDigest({
        ...checked.proof,
        decisionInformationId: proof.decisionInformationId,
      }) !== actionDigest(proof)
    )
      denied();
    return checked.current;
  }

  private async commit(
    raw: z.input<typeof commitSchema>,
    signal?: AbortSignal,
  ) {
    const parsed = commitSchema.safeParse(raw);
    if (this.#closed || !parsed.success) denied();
    const { grantId, text } = parsed.data;
    const row = await this.db.messageOperations.get(grantId);
    const { proof } = row;
    if (proof.contentDigest !== contentDigest(text)) denied();
    if (row.request_id) return { requestId: row.request_id };
    if (
      row.revision !== row.current_revision ||
      row.cancelled ||
      row.sealed_request
    )
      denied();
    await this.validate(proof, text);
    signal?.throwIfAborted();
    const request = await this.core.registerOnce(
      observedMessageNamespace,
      grantId,
      deliveryRequestedInformationKind,
      {
        occurredAt: this.now().toISOString(),
        source: observedMessageSource,
        payload: {
          ...proof.target,
          turn: null,
          message: { kind: "text", text },
        },
        references: [
          {
            relation: "core:caused-by",
            informationId: proof.decisionInformationId,
          },
          { relation: "core:context", informationId: proof.contextId },
        ],
      },
    );
    return { requestId: request.informationId };
  }
  /** 工具不能指定账号、会话、操作或来源。拒绝借管理确认或跨目标写作流程另开出口。 */
  async submitFromTool(execution: ActionExecution): Promise<ActionOutcome> {
    const { intent, signal } = execution;
    const { observationId, evidenceInformationId: evidenceId } =
      intent.dependencies;
    const text = intent.arguments.text;
    const rejected: ActionOutcome = {
      status: "rejected",
      evidence: "not-executed",
      result: { status: "denied" },
      artifacts: [],
      truncated: false,
    };
    if (
      !evidenceId ||
      typeof text !== "string" ||
      !intent.toolCallId ||
      signal.aborted
    )
      return rejected;
    const saved = await this.db.actions.read(execution.intentId, intent.scope);
    const observed = await this.db.observations.read(observationId);
    const evidence = await this.core.get(evidenceId);
    if (
      saved.state !== "started" ||
      saved.digest !== execution.digest ||
      saved.attemptId !== execution.attemptId ||
      observed?.consumerId !== "agent.situation" ||
      observed.manifest?.runInformationId !== intent.runInformationId ||
      evidence?.kind !== "core.model.task.completed" ||
      evidence.payload.generationKind !== "tool-calls"
    )
      return rejected;
    const origin = await this.core.get(
      String(evidence.payload.sourceInformationId),
    );
    const dest = messageTargetSchema.safeParse(origin?.payload.target);
    if (
      !dest.success ||
      targetKey(dest.data) !== targetKey(observed.address) ||
      origin?.references.some(
        (r) => r.relation === "agent:target-authorization",
      )
    )
      return rejected;
    const grant = await this.propose(
      { observationId, target: dest.data, text },
      { parentIntentId: execution.intentId, evidenceId },
    ).catch(() => undefined);
    if (!grant) return rejected;
    if (signal.aborted) {
      await this.cancel(grant.grantId);
      return rejected;
    }
    const { requestId } = await this.commit(
      { grantId: grant.grantId, text },
      signal,
    );
    return {
      status: "succeeded",
      evidence: "observed",
      result: { status: "submitted", requestId },
      artifacts: [],
      truncated: false,
    };
  }
  private async cancel(grantId: string) {
    if (this.#closed) denied();
    return this.db.messageOperations.cancel(grantId);
  }
  private async status(grantId: string) {
    if (this.#closed) denied();
    return this.db.messageOperations.status(grantId);
  }

  /** 只从持久请求与登记槽复核，返回供调用平台前同步执行的最后检查。 */
  async verify(requestId: string) {
    const row = await this.db.messageOperations.forRequest(requestId);
    const request = await this.core.get(requestId);
    if (
      !row ||
      row.cancelled ||
      row.revision !== row.current_revision ||
      row.sealed_request ||
      request?.kind !== "core.delivery.requested" ||
      request.source !== observedMessageSource ||
      !request.references.some(
        (r) =>
          r.relation === "core:caused-by" &&
          r.informationId === row.proof.decisionInformationId,
      ) ||
      !request.references.some(
        (r) =>
          r.relation === "core:context" &&
          r.informationId === row.proof.contextId,
      )
    )
      denied();
    const parsed = deliveryRequestedInformationKind.payloadSchema.safeParse(
      request.payload,
    );
    if (!parsed.success) denied();
    const { turn, speech, message, ...target } = parsed.data;
    if (
      turn ||
      speech ||
      message.kind !== "text" ||
      actionDigest(target) !== actionDigest(row.proof.target)
    )
      denied();
    return this.validate(row.proof, message.text, true);
  }
}
