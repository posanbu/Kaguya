/**
 * 关注只保存限时筛选条件。按同会话提交位置拉取变更，没有后台循环、模型唤醒或全局已读标记。
 * 消费者保存最后处理成功的 after，重连后重新授权并从该事实继续。
 */
import { randomUUID } from "node:crypto";
import type { ConversationScope } from "@kaguya/schema";
import type { PostgresConversationStore } from "@kaguya/database";
import type { ConversationInput } from "./conversation-read.js";

type Watch = {
  id: string;
  root: string;
  scope: ConversationScope;
  message: string;
  generation: string | undefined;
  until: number;
  replies: boolean;
};
type Item = {
  kind: "message" | "recall";
  informationId: string;
  available: boolean;
};
export interface WatchGrant {
  status: "ok" | "denied" | "busy" | "expired";
  handle?: string;
  expiresAt?: string;
  evidenceId?: string;
}
export interface ConversationChanges {
  status: "ok" | "partial" | "expired" | "denied";
  items: Item[];
  after?: string;
  expiresAt?: string;
  evidenceId?: string;
}
interface Options {
  store: PostgresConversationStore;
  input(id: string): Promise<ConversationInput | undefined>;
  now(): Date;
  generation(scope: ConversationScope): string | undefined;
  valid(scope: ConversationScope, generation: string | undefined): boolean;
  record(
    origin: Pick<Watch, "id" | "root">,
    details: {
      query: "watch" | "changes";
      status: "ok" | "partial";
      objects: string[];
      limit: number;
      observedAt: string;
      expiresAt: string;
      via: "local";
      count: number;
      more: boolean;
    },
  ): Promise<string>;
}
export class ConversationWatches {
  private readonly active = new Map<string, Watch>();
  constructor(private readonly opts: Options) {}
  clear() {
    this.active.clear();
  }
  readonly release = (handle: string) => {
    this.active.delete(handle);
  };
  private live(handle: string, watch: Watch) {
    return (
      this.active.get(handle) === watch &&
      this.opts.now().getTime() < watch.until
    );
  }
  readonly watch = async (
    id: string,
    options: { ttlMs?: number; replies?: boolean } = {},
  ): Promise<WatchGrant> => {
    const ttl = options.ttlMs ?? 60_000;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 300_000)
      return { status: "denied" };
    const origin = await this.opts.input(id);
    if (!origin) return { status: "denied" };
    const { scope, root, source } = origin;
    const generation = this.opts.generation(scope);
    if (!this.opts.valid(scope, generation)) return { status: "denied" };
    const now = this.opts.now();
    for (const [key, w] of this.active)
      if (w.until <= now.getTime()) this.release(key);
    if (this.active.size >= 128) return { status: "busy" };
    const handle = randomUUID(),
      until = now.getTime() + ttl,
      expiresAt = new Date(until).toISOString();
    const watch: Watch = {
      id,
      root,
      scope,
      message: source.platformMessageId,
      generation,
      until,
      replies: options.replies === true,
    };
    this.active.set(handle, watch);
    try {
      const evidenceId = await this.opts.record(watch, {
        query: "watch",
        status: "ok",
        via: "local",
        objects: watch.replies ? [watch.message] : [],
        limit: 20,
        observedAt: now.toISOString(),
        expiresAt,
        more: false,
        count: 0,
      });
      if (!this.live(handle, watch) || !this.opts.valid(scope, generation)) {
        this.release(handle);
        return { status: "expired" };
      }
      return { status: "ok", handle, expiresAt, evidenceId };
    } catch (error) {
      this.release(handle);
      throw error;
    }
  };
  readonly changes = async (
    handle: string,
    options: { after?: string; limit?: number } = {},
  ): Promise<ConversationChanges> => {
    const watch = this.active.get(handle);
    if (!watch || !this.live(handle, watch))
      return { status: "expired", items: [] };
    const { scope, generation, until, id } = watch;
    const limit = options.limit ?? 8;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 20 ||
      !this.opts.valid(scope, generation)
    )
      return { status: "denied", items: [] };
    const anchor = options.after ?? id;
    const page = await this.opts.store.page(
      scope,
      anchor,
      "changes",
      limit,
      id,
    );
    if (!page || !this.live(handle, watch))
      return { status: "expired", items: [] };
    const selected = page.items.filter(
      (r) =>
        !watch.replies ||
        r.reply === watch.message ||
        r.object === watch.message,
    );
    const objects = selected.map((r) => r.object);
    const removed = await this.opts.store.recalled(scope, objects);
    const items = selected.map((r): Item =>
      r.kind === "core.message.inbound.text"
        ? {
            kind: "message",
            informationId: r.id,
            available: !removed.has(r.object),
          }
        : { kind: "recall", informationId: r.id, available: false },
    );
    const status = page.more ? "partial" : "ok";
    const expiresAt = new Date(until).toISOString();
    const evidenceId = await this.opts.record(watch, {
      query: "changes",
      status,
      via: "local",
      objects,
      limit,
      observedAt: this.opts.now().toISOString(),
      expiresAt,
      more: page.more,
      count: items.length,
    });
    if (!this.live(handle, watch)) return { status: "expired", items: [] };
    if (!this.opts.valid(scope, generation))
      return { status: "denied", items: [] };
    return {
      status,
      items,
      after: page.items.at(-1)?.id ?? anchor,
      expiresAt,
      evidenceId,
    };
  };
}
