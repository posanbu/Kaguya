/**
 * 会话读取契约。调用者只能选择来源消息、它的引用、发言人或提及位置。
 * 原始账号、消息号、平台游标和任意协议参数均由宿主绑定。
 */
import {
  z,
  type ConversationObject,
  type ConversationScope,
} from "@kaguya/schema";
import type {
  ConversationItem,
  ConversationMessage,
  ConversationPage,
  ConversationQuery,
  PlatformMessageSender,
  PlatformMessageReplyTo,
  PlatformMessageMention,
} from "@kaguya/platform-adapters";
import type { PostgresConversationStore } from "@kaguya/database";

const limit = z.number().int().min(1).max(20).optional();
export const conversationReadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("message") }),
  z.strictObject({ kind: z.literal("reply") }),
  z.strictObject({
    kind: z.literal("conversation"),
    refresh: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("member"),
    mention: z.number().int().min(0).max(99).optional(),
    refresh: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("members"), limit }),
  z.strictObject({
    kind: z.literal("forward"),
    reply: z.boolean().optional(),
    limit,
  }),
  z.strictObject({
    kind: z.literal("history"),
    online: z.boolean().optional(),
    cursor: z.string().uuid().optional(),
    limit,
  }),
]);
export type ConversationRead = z.infer<typeof conversationReadSchema>;
export interface ConversationResult {
  status:
    ConversationPage["status"] | "missing" | "expired" | "recalled" | "busy";
  items: ConversationItem[];
  via?: "local" | "platform";
  observedAt?: string;
  expiresAt?: string;
  evidenceId?: string;
  next?: string;
}
export type ConversationInput = {
  id: string;
  root: string;
  scope: ConversationScope;
  source: ConversationObject & {
    sender?: PlatformMessageSender;
    senderId: string;
    replyTo?: PlatformMessageReplyTo;
    mentions?: readonly PlatformMessageMention[];
  };
  text: string;
  occurredAt: string;
};
export type DirectoryEntry = {
  generation: string;
  observedAt: string;
  name: string;
  memberCount?: number;
};
export type PageToken = {
  origin: string;
  generation: string | undefined;
  online: boolean;
  before: string;
  until: number;
};
type Plan =
  | { result: ConversationResult; observedAt?: string; object?: string }
  | { query: ConversationQuery; object?: string };
function localMessage(input: ConversationInput): ConversationMessage {
  const { sender, senderId, platformMessageId } = input.source;
  return {
    kind: "message",
    platformMessageId,
    text: input.text.slice(0, 4000),
    occurredAt: input.occurredAt,
    sender: sender
      ? {
          userId: sender.userId,
          ...(sender.card ? { card: sender.card.slice(0, 100) } : {}),
          ...(sender.nickname
            ? { nickname: sender.nickname.slice(0, 100) }
            : {}),
          ...(sender.groupRole ? { groupRole: sender.groupRole } : {}),
        }
      : { userId: senderId },
  };
}

export async function planRead(
  origin: ConversationInput,
  request: ConversationRead,
  limit: number,
  current: DirectoryEntry | undefined,
  cursor: string | undefined,
  store: PostgresConversationStore,
  input: (id: string) => Promise<ConversationInput | undefined>,
): Promise<Plan> {
  const { source, scope } = origin;
  const missing: Plan = { result: { status: "missing", items: [] } };
  switch (request.kind) {
    case "member": {
      if (scope.destination.kind !== "group")
        return { result: { status: "unsupported", items: [] } };
      const mention =
        request.mention === undefined
          ? undefined
          : source.mentions?.[request.mention];
      const userId =
        request.mention === undefined
          ? source.senderId
          : mention?.kind === "user"
            ? mention.id
            : undefined;
      if (!userId) return missing;
      const sender = localMessage(origin).sender;
      if (
        !request.refresh &&
        userId === sender.userId &&
        (sender.card || sender.nickname || sender.groupRole)
      )
        return {
          result: { status: "ok", items: [{ kind: "member", sender }] },
          observedAt: origin.occurredAt,
        };
      return { query: { kind: "member", userId } };
    }
    case "members":
      return { query: { kind: "members", limit } };
    case "conversation": {
      if (current && !request.refresh) {
        const { name, memberCount, observedAt } = current;
        return {
          result: {
            status: "ok",
            items: [
              {
                kind: "conversation",
                name: name.slice(0, 100),
                ...(memberCount === undefined ? {} : { memberCount }),
              },
            ],
          },
          observedAt,
        };
      }
      return { query: { kind: "conversation" } };
    }
    case "history": {
      if (request.online)
        return {
          query: { kind: "history", limit, ...(cursor ? { cursor } : {}) },
        };
      const page = await store.page(
        scope,
        cursor ?? origin.id,
        "history",
        limit,
      );
      if (!page) return { result: { status: "expired", items: [] } };
      const facts = await Promise.all(page.items.map((i) => input(i.id)));
      const items = facts.flatMap((f) => (f ? [localMessage(f)] : []));
      // 本地只知道实际收到的消息，读到末页也不保证平台历史连续。
      return {
        result: {
          status: "partial",
          items,
          ...(page.more ? { next: page.items.at(-1)!.id } : {}),
        },
      };
    }
    default: {
      const object =
        request.kind === "reply" ||
        (request.kind === "forward" && request.reply)
          ? source.replyTo?.platformMessageId
          : source.platformMessageId;
      if (!object) return missing;
      const entry = await store.lookup({ ...scope, platformMessageId: object });
      if (entry?.recalled)
        return { object, result: { status: "recalled", items: [] } };
      if (request.kind === "forward")
        return {
          object,
          query: { kind: "forward", platformMessageId: object, limit },
        };
      if (!entry)
        return {
          object,
          query: { kind: "message", platformMessageId: object },
        };
      const fact = entry.id === origin.id ? origin : await input(entry.id);
      if (!fact) return missing;
      return {
        object,
        result: {
          status: fact.text.length > 4000 ? "partial" : "ok",
          items: [localMessage(fact)],
        },
      };
    }
  }
}
