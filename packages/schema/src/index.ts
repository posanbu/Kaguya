/**
 * `@kaguya/schema` 公共出口，汇总跨包共享的不可变信息原子、场景身份、平台消息与媒体、
 * 开发者只读检视、记忆图、模块设置/模板与 LLM 错误分类 Schema。所有 Schema 均为同步纯校验。
 */
export * from "./inspection.js";
export * from "./situation-context.js";
export * from "./situation-contract.js";
export * from "./model-metrics.js";

import {
  outboundContentSegmentsSchema,
  type OutboundContentSegment,
} from "./media-content.js";
import { z } from "zod";

import { informationIdSchema } from "./information.js";
import { webConversationIdSchema } from "./web-chat.js";

export * from "./web-chat.js";

export { z };

export {
  freezeInformationAtom,
  informationAtomSchema,
  informationIdSchema,
  informationPayloadSchema,
  informationReferenceSchema,
  jsonObjectSchema,
  jsonValueSchema,
  parseInformationAtom,
} from "./information.js";
export type {
  DeepReadonly,
  InformationAtom,
  InformationId,
  InformationReference,
  JsonObject,
  JsonPrimitive,
  JsonValue,
} from "./information.js";

export type PlatformDestination =
  | { kind: "private"; userId: string }
  | { kind: "group"; groupId: string }
  | { kind: "web"; conversationId?: string };

export const platformDestinationSchema = z
  .discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("private"), userId: z.string().min(1) })
      .strict(),
    z.object({ kind: z.literal("group"), groupId: z.string().min(1) }).strict(),
    z
      .object({
        kind: z.literal("web"),
        conversationId: webConversationIdSchema.optional(),
      })
      .strict(),
  ])
  .transform((destination): PlatformDestination => {
    if (destination.kind !== "web") return destination;
    return destination.conversationId === undefined
      ? { kind: "web" }
      : { kind: "web", conversationId: destination.conversationId };
  });

/** QQ 素材仅传输结构，不承诺图片语义；持久化图片由插件保存为受限 base64。 */
const marketFaceSchema = z
  .object({
    kind: z.literal("mface"),
    id: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/u)
      .max(128),
    packageId: z.string().regex(/^\d{1,15}$/u),
    key: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/u)
      .max(128),
  })
  .strict();
export const qqExpressionSchema = z.discriminatedUnion("kind", [
  marketFaceSchema,
  z
    .object({ kind: z.literal("face"), id: z.string().regex(/^\d{1,6}$/u) })
    .strict(),
  z
    .object({
      kind: z.literal("sticker"),
      id: z.string().min(1).max(256),
      url: z.url().max(4096),
    })
    .strict(),
]);
export type QqExpression = z.infer<typeof qqExpressionSchema>;
export const outboundExpressionSchema = z.discriminatedUnion("kind", [
  marketFaceSchema,
  z
    .object({ kind: z.literal("face"), id: z.string().regex(/^\d{1,6}$/u) })
    .strict(),
  z
    .object({
      kind: z.literal("sticker"),
      file: z
        .string()
        .regex(/^base64:\/\/[A-Za-z0-9+/]+=*$/u)
        .max(1400000),
    })
    .strict(),
]);
export type OutboundExpression = z.infer<typeof outboundExpressionSchema>;

export const outboundMessageContentSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("content"),
      text: z.string(),
      segments: outboundContentSegmentsSchema,
      requestInformationId: z.string().trim().min(1),
      expression: outboundExpressionSchema.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.text ===
        value.segments
          .filter((part) => part.kind === "text")
          .map((part) => part.text)
          .join(""),
      "Content text must match ordered text segments",
    ),
  z
    .object({
      kind: z.literal("text"),
      text: z.string().min(1),
      expression: outboundExpressionSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reply"),
      replyToPlatformMessageId: z.string().min(1),
      text: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("audio"),
      resourceId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
      mimeType: z.enum(["audio/wav", "audio/mpeg", "audio/ogg"]),
      byteLength: z
        .number()
        .int()
        .positive()
        .max(16 * 1024 * 1024),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      text: z.string().min(1),
    })
    .strict(),
]) as z.ZodType<OutboundMessageContent>;

export type OutboundMessageContent =
  | {
      kind: "content";
      text: string;
      segments: OutboundContentSegment[];
      requestInformationId: string;
      expression?: OutboundExpression;
    }
  | { kind: "text"; text: string; expression?: OutboundExpression }
  | { kind: "reply"; text: string; replyToPlatformMessageId: string }
  | {
      kind: "audio";
      resourceId: string;
      mimeType: "audio/wav" | "audio/mpeg" | "audio/ogg";
      byteLength: number;
      sha256: string;
      /** 已授权正文，也是历史查询与无障碍展示使用的文本回退。 */
      text: string;
    };

export const promptVariableSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/u),
  content: z.string(),
  informationIds: z.array(informationIdSchema),
});

export type PromptVariable = z.infer<typeof promptVariableSchema>;

export const promptTemplateSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/u),
  content: z.string().min(1),
});

export type PromptTemplate = z.infer<typeof promptTemplateSchema>;

export const promptKindSchema = z.enum(["route", "message", "state", "memory"]);

export const compiledPromptSchema = z.object({
  kind: promptKindSchema,
  text: z.string(),
  templateId: z.string().min(1),
  templates: z.array(promptTemplateSchema).min(1),
  variables: z.array(promptVariableSchema),
});

export type CompiledPrompt = z.infer<typeof compiledPromptSchema>;

export const llmErrorKindSchema = z.enum([
  "retryable",
  "non-retryable",
  "cancelled",
]);

export type LlmErrorKind = z.infer<typeof llmErrorKindSchema>;

export * from "./module-settings.js";

export * from "./module-templates.js";

export * from "./memory-graph.js";
export * from "./situation-view.js";
export * from "./native-continuation.js";
export {
  activitySpanSchema,
  lifecycleSnapshotSchema,
  type ActivitySpan,
  type LifecycleSnapshot,
} from "./lifecycle.js";

export * from "./scene.js";
export * from "./media-content.js";

export * from "./inspection-domain.js";

export * from "./continuity.js";
