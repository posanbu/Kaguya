/**
 * 平台只接收宿主绑定的会话及已知操作，不接收任意 action 或原始参数。
 * 结果是有界投影。限时和权限由调用者控制，平台仍需验证响应归属。
 */
import type { ConversationScope } from "@kaguya/schema";
import type { PlatformMessageSender } from "./types.js";

export type ConversationQuery =
  | { kind: "message"; platformMessageId: string }
  | { kind: "conversation" }
  | { kind: "member"; userId: string }
  | { kind: "members"; limit: number }
  | { kind: "forward"; platformMessageId: string; limit: number }
  | { kind: "history"; limit: number; cursor?: string };
export type ConversationMessage = {
  kind: "message";
  platformMessageId: string;
  text: string;
  sender: PlatformMessageSender;
  occurredAt: string;
  truncated?: true;
};
export type ConversationItem =
  | ConversationMessage
  | { kind: "member"; sender: PlatformMessageSender }
  | { kind: "conversation"; name: string; memberCount?: number }
  | { kind: "forward"; name: string; text: string };
export type ConversationPage = {
  status: "ok" | "partial" | "unsupported" | "failed" | "denied" | "cancelled";
  items: ConversationItem[];
  next?: string;
};
export interface PlatformConversationReader {
  readConversation(
    scope: ConversationScope,
    query: ConversationQuery,
    signal: AbortSignal,
  ): Promise<ConversationPage>;
}
