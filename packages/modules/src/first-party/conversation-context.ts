/**
 * 功能概述：定义与发送授权独立的会话背景读取能力，保留既有冻结事实的契约。
 * 主要职责：由宿主把本轮人物、来源和有界候选投影到可追溯的上下文。
 * 代码库关系：Router 与 Heavy 可按需使用，读取者无需取得路由、确认或投递能力。
 * 输入输出与副作用：只声明类型与事实。候选引用不能自行证明授权。
 */
import { contextReference } from "./kinds/shared.js";
import { z, type DeepReadonly, type InformationAtom } from "@kaguya/schema";
import { defineInformationKind, defineModuleCapability } from "@kaguya/sdk";

export interface ConversationContextReader {
  conversation(
    turn: DeepReadonly<InformationAtom>,
  ): Promise<DeepReadonly<InformationAtom>>;
}
export const conversationContextCapability =
  defineModuleCapability<ConversationContextReader>(
    "kaguya:conversation-context",
    1,
  );

const groupSizeSchema = z
  .object({
    memberCount: z.number().int().positive(),
    maxMemberCount: z.number().int().positive().exactOptional(),
  })
  .strict();
export const conversationContextInformationKind = defineInformationKind({
  kind: "agent.router.conversation.context.frozen",
  displayName: "冻结会话上下文",
  description:
    "保存当前回合最小化的会话与人物背景及不透明目标路由引用；该事实本身不能授予发送权限。",
  payloadSchema: z
    .object({
      background: z
        .object({
          scope: z.enum(["group", "private", "web"]),
          name: z.string(),
          currentGroup: z
            .object({
              size: groupSizeSchema.exactOptional(),
              roles: z.array(
                z
                  .object({
                    label: z.string(),
                    role: z.enum(["owner", "admin", "member"]),
                  })
                  .strict(),
              ),
            })
            .strict()
            .exactOptional(),
          sourceConversations: z
            .array(
              z
                .object({
                  sourceInformationIds: z.array(z.string()),
                  name: z.string().nullable(),
                  verifiedAt: z.string().nullable(),
                })
                .strict(),
            )
            .default([]),
          participants: z.array(
            z
              .object({
                label: z.string(),
                accountId: z.string(),
                ownerId: z.string().nullable(),
                sourceIds: z.array(z.string()),
                nickname: z.string().nullable(),
                card: z.string().nullable(),
                name: z.string(),
                identityStatus: z.string(),
                relation: z.enum([
                  "speaker",
                  "participant",
                  "mentioned",
                  "replied-to",
                ]),
              })
              .strict(),
          ),
        })
        .strict(),
      resolution: z
        .object({
          status: z.enum(["available", "unavailable"]),
          targets: z.array(
            z
              .object({
                kind: z.enum(["group", "private"]),
                name: z.string(),
                groupSize: groupSizeSchema.exactOptional(),
                relation: z.enum([
                  "current",
                  "speaker",
                  "mentioned",
                  "available",
                ]),
                status: z.enum([
                  "resolved",
                  "ambiguous",
                  "unauthorized",
                  "unrecognized",
                ]),
                reference: z.string().nullable(),
              })
              .strict(),
          ),
        })
        .strict(),
    })
    .strict(),
  references: {
    "core:context": contextReference,
    "core:uses-context": {
      required: true,
      multiple: false,
      targetKinds: ["agent.router.turn.context.completed"],
    },
  },
  log: {
    enabled: true,
    level: "info",
    project: ({ payload }) => ({
      event: "conversation.context",
      status: payload.resolution.status,
    }),
  },
});
