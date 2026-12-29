/**
 * 把受信文本和撤回关联到同一外部对象。既有文本消费者仍只看到入站文本。
 * 当前读取按账号和会话检查权限，从不把查询结果重新投递到消息入口。
 */
import {
  sceneIdentity,
  type ConversationObject,
  type ConversationScope,
} from "@kaguya/schema";
import { actionDigest, type PostgresConversationStore } from "@kaguya/database";
import type { InformationCore } from "@kaguya/engine";
import type {
  PlatformConversationReader,
  PlatformInboundMessage,
  PlatformMessageRecall,
  ConversationQuery,
} from "@kaguya/platform-adapters";
import { inboundTextInformationKind } from "@kaguya/modules";
import { ConversationWatches } from "./conversation-watch.js";
import { randomUUID } from "node:crypto";
import {
  conversationReadSchema,
  planRead,
  type ConversationInput,
  type PageToken,
  type DirectoryEntry,
  type ConversationRead,
  type ConversationResult,
} from "./conversation-read.js";
import {
  conversationReadKind,
  messageRecalledKind,
  runtimeContextInformationKind,
} from "./information-kinds.js";

export function externalObject(
  m: PlatformInboundMessage | PlatformMessageRecall,
): ConversationObject | undefined {
  if (m.platform !== "qq" || !m.selfId || m.target.kind === "web") return;
  return {
    platform: m.platform,
    adapterId: m.adapterId,
    selfId: m.selfId,
    destination: m.target,
    platformMessageId: m.platformMessageId,
  };
}
export function objectKey(m: ConversationObject) {
  const d = m.destination;
  return JSON.stringify([
    m.platform,
    m.adapterId,
    m.selfId,
    d.kind,
    d.kind === "group" ? d.groupId : d.userId,
    m.platformMessageId,
  ]);
}
export const admission = "runtime.inbound.first.v1";
export type ConversationPermission = "read" | "discover" | "watch" | "query";
export interface ConversationAccess extends Partial<PlatformConversationReader> {
  allows(scope: ConversationScope, permission: ConversationPermission): boolean;
  current?(scope: ConversationScope): DirectoryEntry | undefined;
}
export class ConversationObservations {
  constructor(
    private readonly core: InformationCore,
    private readonly store: PostgresConversationStore,
    private readonly access: ConversationAccess | undefined,
    private readonly now: () => Date,
  ) {
    this.watches = new ConversationWatches({
      store,
      now,
      input: (id) => this.input(id),
      generation: (scope) => this.access?.current?.(scope)?.generation,
      valid: (scope, generation) =>
        this.valid(scope, generation, ["read", "watch"]),
      record: (origin, details) =>
        this.evidence(origin, { ...details, generationDigest: null }),
    });
    this.api = Object.freeze({
      read: (
        id: string,
        q: ConversationRead,
        options?: { signal?: AbortSignal; timeoutMs?: number },
      ) => this.read(id, q, options),
      watch: this.watches.watch,
      changes: this.watches.changes,
      release: this.watches.release,
    });
  }
  async begin(source: ConversationObject, occurredAt: string) {
    const previous = await this.store.lookup(source);
    if (previous) return { root: previous.root, previous };
    const root = await this.core.registerOnce(
      "runtime.inbound.context.v1",
      objectKey(source),
      runtimeContextInformationKind,
      { occurredAt, source: "runtime:ingress", payload: {}, references: [] },
    );
    return { root: root.informationId, previous: undefined };
  }
  async recall(event: PlatformMessageRecall) {
    const source = externalObject(event);
    if (!source) throw Error("invalid-message-recall");
    const receivedAt = this.now().toISOString();
    const { previous, root } = await this.begin(source, event.occurredAt);
    if (previous?.recalled) return;
    const registration = {
      occurredAt: event.occurredAt,
      source: "runtime:ingress",
      payload: { source, receivedAt },
      references: [{ relation: "core:context", informationId: root }],
    };
    // 撤回先到时封住新消息提交槽。消息先到则只追加失效事实。
    if (!previous) {
      const winner = await this.core.commitTerminal(
        admission,
        root,
        messageRecalledKind,
        registration,
      );
      if (winner.kind === messageRecalledKind.kind) return;
    }
    await this.core.registerOnce(
      "runtime.inbound.recall.v1",
      objectKey(source),
      messageRecalledKind,
      registration,
    );
  }
  private readonly stopped = new AbortController();
  private readonly cursors = new Map<string, PageToken>();
  private active = 0;
  private readonly watches: ConversationWatches;
  readonly api;
  close() {
    this.stopped.abort();
    this.cursors.clear();
    this.watches.clear();
  }
  private async input(id: string): Promise<ConversationInput | undefined> {
    const atom = await this.core.get(id);
    if (
      atom?.kind !== inboundTextInformationKind.kind ||
      atom.source !== "runtime:ingress"
    )
      return;
    const root = atom.references.find(
      (r) => r.relation === "core:context",
    )?.informationId;
    const source = atom.payload
      .source as unknown as ConversationInput["source"];
    if (
      !root ||
      source.platform !== "qq" ||
      !source.selfId ||
      !["group", "private"].includes(source.destination.kind)
    )
      return;
    const scope: ConversationScope = {
      adapterId: source.adapterId,
      platform: "qq",
      selfId: source.selfId,
      destination: source.destination,
    };
    return {
      id,
      root,
      source,
      scope,
      text: String(atom.payload.text),
      occurredAt: atom.occurredAt,
    };
  }
  async authorized(id: string, sceneId: string) {
    const origin = await this.input(id);
    return (
      !!origin &&
      sceneIdentity(origin.scope) === sceneId &&
      this.access?.allows(origin.scope, "read") === true &&
      !(
        await this.store.recalled(origin.scope, [
          origin.source.platformMessageId,
        ])
      ).size
    );
  }
  async reusable(id: string, evidenceId: string) {
    const origin = await this.input(id);
    const atom = await this.core.get(evidenceId);
    if (
      !origin ||
      atom?.kind !== conversationReadKind.kind ||
      atom.source !== "runtime:conversation" ||
      !atom.references.some(
        (r) => r.relation === "core:caused-by" && r.informationId === id,
      )
    )
      return false;
    const proof = conversationReadKind.payloadSchema.parse(atom.payload);
    const { scope, source } = origin;
    const removed = await this.store.recalled(scope, [
      source.platformMessageId,
      ...proof.objects,
    ]);
    return !removed.size && this.permitted(scope, proof);
  }
  async deliveryCheck(ids: readonly string[]) {
    const grants = await this.store.readGrants(ids);
    return () =>
      grants.every((g) =>
        this.permitted(
          g.scope,
          conversationReadKind.payloadSchema.parse(g.proof),
        ),
      );
  }
  private permitted(
    scope: ConversationScope,
    proof: ReturnType<typeof conversationReadKind.payloadSchema.parse>,
  ) {
    const permissions: ConversationPermission[] = ["read"];
    if (proof.via === "platform") permissions.push("query");
    if (proof.query === "members") permissions.push("discover");
    const generation = this.access?.current?.(scope)?.generation;
    return (
      this.now().getTime() < Date.parse(proof.expiresAt) &&
      proof.generationDigest ===
        (generation ? actionDigest(generation) : null) &&
      this.valid(scope, generation, permissions)
    );
  }
  private async remote(
    scope: ConversationScope,
    query: ConversationQuery,
    signal: AbortSignal,
  ): Promise<ConversationResult> {
    if (!this.access?.readConversation)
      return { status: "unsupported", items: [] };
    if (this.active >= 8) return { status: "busy", items: [] };
    this.active++;
    const stop = Promise.withResolvers<ConversationResult>();
    const onAbort = () => stop.resolve({ status: "cancelled", items: [] });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      const result = await Promise.race([
        stop.promise,
        this.access.readConversation(scope, query, signal),
      ]);
      if (!["ok", "partial"].includes(result.status))
        return { status: result.status, items: [] };
      if (result.items.length > ("limit" in query ? query.limit : 1))
        return { status: "failed", items: [] };
      if (
        query.kind === "message" &&
        result.items.some(
          (i) =>
            i.kind !== "message" ||
            i.platformMessageId !== query.platformMessageId,
        )
      )
        return { status: "denied", items: [] };
      return result;
    } catch {
      return { status: signal.aborted ? "cancelled" : "failed", items: [] };
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.active--;
    }
  }
  private async evidence(
    origin: Pick<ConversationInput, "root" | "id">,
    proof: ReturnType<typeof conversationReadKind.payloadSchema.parse>,
    operationId?: string,
  ) {
    const payload = conversationReadKind.payloadSchema.parse(proof);
    const registration = {
      occurredAt: this.now().toISOString(),
      source: "runtime:conversation",
      payload,
      references: [
        { relation: "core:context", informationId: origin.root },
        { relation: "core:caused-by", informationId: origin.id },
      ],
    } as const;
    const record = operationId
      ? await this.core.registerOnce(
          "runtime.conversation.read.v1",
          operationId,
          conversationReadKind,
          registration,
        )
      : await this.core.register(conversationReadKind, registration);
    return record.informationId;
  }
  private valid(
    scope: ConversationScope,
    generation: string | undefined,
    permissions: ConversationPermission[],
  ) {
    return (
      !this.stopped.signal.aborted &&
      permissions.every((p) => this.access?.allows(scope, p)) &&
      (!this.access?.current ||
        (!!generation && generation === this.access.current(scope)?.generation))
    );
  }
  async read(
    originId: string,
    query: ConversationRead,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
    operationId?: string,
  ): Promise<ConversationResult> {
    const parsed = conversationReadSchema.safeParse(query);
    const timeout = options.timeoutMs ?? 3000;
    if (
      !parsed.success ||
      !Number.isSafeInteger(timeout) ||
      timeout < 1 ||
      timeout > 10000
    )
      return { status: "denied", items: [] };
    if (this.stopped.signal.aborted || options.signal?.aborted)
      return { status: "cancelled", items: [] };
    const signal = AbortSignal.any([
      this.stopped.signal,
      AbortSignal.timeout(timeout),
      ...(options.signal ? [options.signal] : []),
    ]);
    const request = parsed.data;
    const origin = await this.input(originId);
    if (!origin || !this.access?.allows(origin.scope, "read"))
      return { status: "denied", items: [] };
    const { scope, source } = origin;
    const view = this.access.current?.(scope),
      generation = view?.generation;
    const permissions: ConversationPermission[] = ["read"];
    if (request.kind === "members") permissions.push("discover");
    const allowed = () => this.valid(scope, generation, permissions);
    if (!allowed()) return { status: "denied", items: [] };
    const limit = ["members", "history", "forward"].includes(request.kind)
      ? (("limit" in request ? request.limit : undefined) ?? 8)
      : 1;
    const online = request.kind === "history" && !!request.online;
    const token = request.kind === "history" ? request.cursor : undefined;
    const cursor = token ? this.cursors.get(token) : undefined;
    if (
      token &&
      (!cursor ||
        cursor.until <= this.now().getTime() ||
        cursor.generation !== generation ||
        cursor.origin !== originId ||
        cursor.online !== online)
    )
      return { status: "expired", items: [] };
    if ((await this.store.recalled(scope, [source.platformMessageId])).size)
      return { status: "recalled", items: [] };
    const plan = await planRead(
      origin,
      request,
      limit,
      view,
      cursor?.before,
      this.store,
      (id) => this.input(id),
    );
    const via = "query" in plan ? "platform" : "local";
    if (via === "platform") permissions.push("query");
    let result: ConversationResult;
    if (signal.aborted) result = { status: "cancelled", items: [] };
    else if (!allowed()) result = { status: "denied", items: [] };
    else
      result =
        "result" in plan
          ? plan.result
          : await this.remote(scope, plan.query, signal);
    if (
      request.kind === "reply" &&
      via === "platform" &&
      allowed() &&
      !signal.aborted
    ) {
      // 等待平台期间推送可能已入账，已知事实优先。重新规划不会再发请求。
      const local = await planRead(
        origin,
        request,
        limit,
        view,
        undefined,
        this.store,
        (id) => this.input(id),
      );
      if ("result" in local) result = local.result;
    }
    if (
      request.kind === "reply" &&
      source.replyTo?.senderId &&
      result.items.some(
        (i) =>
          i.kind !== "message" || i.sender.userId !== source.replyTo?.senderId,
      )
    ) {
      result = { status: "denied", items: [] };
    }
    const observedAt =
      ("observedAt" in plan && plan.observedAt) || this.now().toISOString();
    const objects = [
      ...new Set([
        ...(plan.object ? [plan.object] : []),
        ...result.items.flatMap((item) =>
          item.kind === "message" ? [item.platformMessageId] : [],
        ),
      ]),
    ];
    const invalidated = await this.store.recalled(scope, [
      source.platformMessageId,
      ...objects,
    ]);
    if (signal.aborted) result = { status: "cancelled", items: [] };
    else if (!allowed()) result = { status: "denied", items: [] };
    else if (
      invalidated.has(source.platformMessageId) ||
      (plan.object && invalidated.has(plan.object))
    )
      result = { status: "recalled", items: [] };
    else if (invalidated.size)
      result = {
        ...result,
        status: "partial",
        items: result.items.filter(
          (i) => i.kind !== "message" || !invalidated.has(i.platformMessageId),
        ),
      };
    const now = this.now().getTime(),
      until = now + 60_000;
    const expiresAt = new Date(until).toISOString();
    const evidenceId = await this.evidence(
      origin,
      {
        query: request.kind,
        status: result.status,
        via,
        observedAt,
        expiresAt,
        more: !!result.next,
        count: result.items.length,
        objects: result.items.length
          ? objects.filter((id) => !invalidated.has(id))
          : objects,
        generationDigest: generation ? actionDigest(generation) : null,
        limit,
      },
      operationId,
    );
    // 凭证提交也是异步边界。任何刚失效的依赖都不能随这一页释放。
    const removed =
      result.items.length &&
      (
        await this.store.recalled(scope, [
          source.platformMessageId,
          ...objects.filter((id) => !invalidated.has(id)),
        ])
      ).size;
    if (signal.aborted) return { status: "cancelled", items: [], evidenceId };
    if (removed) return { status: "recalled", items: [], evidenceId };
    if (!allowed()) return { status: "denied", items: [], evidenceId };
    let next: string | undefined;
    if (result.next && request.kind === "history") {
      for (const [key, t] of this.cursors)
        if (t.until <= now) this.cursors.delete(key);
      while (this.cursors.size >= 256)
        this.cursors.delete(this.cursors.keys().next().value!);
      next = randomUUID();
      this.cursors.set(next, {
        origin: originId,
        generation,
        online,
        before: result.next,
        until,
      });
    }
    return {
      status: result.status,
      items: result.items,
      via,
      observedAt,
      expiresAt,
      evidenceId,
      ...(next ? { next } : {}),
    };
  }
}
