/**
 * 兼容 CQ/数组的 face、mface 和表情图片，保留可复用素材；出站显式编码表情段，普通文本不解析为动作。
 * 功能概述：在 OneBot wire event/action 与 Kaguya 平台消息契约之间做双向转换，
 * adapter 层只保留外部身份和内容，不产生 Core identity。
 * 主要职责：`normalizeOneBotMessageEvent` 校验 message event、过滤机器人自身、
 * 正规化 text/mention/sender/target/occurredAt 并保留 `platformMessageId`；
 * `buildOneBotSendAction` 将文本、语音及已解析图片按顺序编码为私聊/群聊 action。
 * 入站 contentSegments 在原消息位置保留文字与图片、表情的未授权来源句柄；不会下载或创建素材 ID。
 * normalizeOneBotCaptureContent 仅投影文本、寻址关系及媒体类型，供独立采集保留自身消息和空正文；不保存媒体 URL。
 * 代码库关系：NapCat adapter 复用入站正规化器与出站 action builder；
 * 输出 `PlatformInboundMessage` 随后由 `InformationIngress` 提交给 Runtime。
 * 输入输出与副作用：转换函数无 I/O；非法/空白/不支持事件返回 `undefined`，
 * 缺失外部时间时才调用注入的 `now`，raw 仅留在边界值中。
 */
import {
  z,
  qqExpressionSchema,
  type QqExpression,
  type OutboundMessageContent,
  type OutboundExpression,
} from "@kaguya/schema";

import type {
  PlatformInboundMessage,
  PlatformInboundContentSegment,
  PlatformMessageMention,
  PlatformMessageSender,
  PlatformMessageTarget,
  PlatformOutboundMetadata,
} from "./types.js";

export interface NormalizeOneBotOptions {
  readonly adapterId: string;
  readonly now: () => Date;
}

export interface OneBotActionRequest {
  readonly action: "send_private_msg" | "send_group_msg";
  readonly params:
    | {
        readonly user_id: number;
        readonly message: readonly OneBotMessageSegment[];
      }
    | {
        readonly group_id: number;
        readonly message: readonly OneBotMessageSegment[];
      };
  readonly echo: string;
}

export type OneBotMessageSegment = {
  readonly type: string;
  readonly data?: Record<string, unknown>;
};

type ParsedOneBotMessageSegment = {
  readonly type: string;
  readonly data?: Record<string, unknown> | undefined;
};

const segmentSchema = z
  .object({
    type: z.string().min(1),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const eventSchema = z
  .object({
    post_type: z.string().optional(),
    message_type: z.string().optional(),
    self_id: z.union([z.string(), z.number()]).optional(),
    message_id: z.union([z.string(), z.number()]),
    user_id: z.union([z.string(), z.number()]),
    group_id: z.union([z.string(), z.number()]).optional(),
    time: z.number().optional(),
    sender: z.record(z.string(), z.unknown()).optional(),
    message: z.union([z.string(), z.array(segmentSchema)]),
  })
  .passthrough();

export function normalizeOneBotCaptureContent(input: unknown):
  | {
      text: string;
      mentions: readonly PlatformMessageMention[];
      replyTo?: { readonly platformMessageId: string };
      mediaTypes: string[];
    }
  | undefined {
  const parsed = z.union([z.string(), z.array(segmentSchema)]).safeParse(input);
  if (!parsed.success) return undefined;
  const segments =
    typeof parsed.data === "string"
      ? parseCqSegments(parsed.data)
      : parsed.data;
  const { text, mentions, replyTo } = normalizeMessage(segments);
  return {
    text,
    mentions,
    ...(replyTo ? { replyTo } : {}),
    mediaTypes: [
      ...new Set(
        segments
          .map((s) => s.type)
          .filter((type) => !["text", "at", "reply"].includes(type)),
      ),
    ],
  };
}

const noticeId = z
  .union([
    z
      .string()
      .trim()
      .regex(/^[1-9][0-9]*$/u),
    z.number().int().positive(),
  ])
  .transform(String);
const recallSchema = z
  .object({
    post_type: z.literal("notice"),
    self_id: noticeId,
    message_id: z
      .union([
        z
          .string()
          .trim()
          .regex(/^-?[0-9]+$/u),
        z.number().int(),
      ])
      .transform(String),
    time: z.number().int().nonnegative().max(8640000000000).optional(),
  })
  .and(
    z.discriminatedUnion("notice_type", [
      z.object({ notice_type: z.literal("group_recall"), group_id: noticeId }),
      z.object({ notice_type: z.literal("friend_recall"), user_id: noticeId }),
    ]),
  );

export function normalizeOneBotRecall(
  input: unknown,
  options: NormalizeOneBotOptions,
): import("./types.js").PlatformMessageRecall | undefined {
  const parsed = recallSchema.safeParse(input);
  if (!parsed.success) return;
  const event = parsed.data;
  return {
    platform: "qq",
    adapterId: options.adapterId,
    selfId: event.self_id,
    target:
      event.notice_type === "group_recall"
        ? { kind: "group", groupId: event.group_id }
        : { kind: "private", userId: event.user_id },
    platformMessageId: event.message_id,
    occurredAt: (event.time === undefined
      ? options.now()
      : new Date(event.time * 1000)
    ).toISOString(),
  };
}

export function normalizeOneBotMessageEvent(
  input: unknown,
  options: NormalizeOneBotOptions,
): PlatformInboundMessage | undefined {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success || parsed.data.post_type !== "message") return undefined;

  const event = parsed.data;
  const messageType = event.message_type;
  if (messageType !== "private" && messageType !== "group") return undefined;

  const platformMessageId = normalizeRequiredId(event.message_id);
  const userId = normalizeRequiredId(event.user_id);
  const selfId = normalizeOptionalId(event.self_id);
  if (selfId !== undefined && userId === selfId) return undefined;

  const normalizedMessage = normalizeMessage(event.message);
  const text = normalizedMessage.text;
  if (!platformMessageId || !userId || !text.trim()) return undefined;

  const target = targetFor(messageType, event.group_id, userId);
  if (target === undefined) return undefined;

  return {
    platform: "qq",
    adapterId: options.adapterId,
    ...(selfId === undefined ? {} : { selfId }),
    platformMessageId,
    occurredAt:
      event.time === undefined
        ? options.now().toISOString()
        : new Date(event.time * 1000).toISOString(),
    text,
    mentions: normalizedMessage.mentions,
    ...(normalizedMessage.contentSegments.some(
      (segment) => segment.kind === "media",
    )
      ? { contentSegments: normalizedMessage.contentSegments }
      : {}),
    ...(normalizedMessage.expressions.length
      ? { expressions: normalizedMessage.expressions }
      : {}),
    ...(normalizedMessage.replyTo
      ? { replyTo: normalizedMessage.replyTo }
      : {}),
    target,
    sender: senderFor(event.sender, userId, messageType),
    raw: input as Record<string, unknown>,
  };
}

export function buildOneBotSendAction(
  target: PlatformMessageTarget,
  content: string | OutboundMessageContent,
  echo: string,
  metadata?: PlatformOutboundMetadata,
): OneBotActionRequest {
  const normalized: OutboundMessageContent =
    typeof content === "string"
      ? ({ kind: "text", text: content } as const)
      : content;
  const message: readonly OneBotMessageSegment[] =
    normalized.kind === "content"
      ? [
          ...normalized.segments.map((segment): OneBotMessageSegment => {
            if (segment.kind === "text")
              return { type: "text", data: { text: segment.text } };
            const matches =
              metadata?.images?.filter(
                (image) => image.mediaId === segment.mediaId,
              ) ?? [];
            const image = matches[0];
            if (
              matches.length !== 1 ||
              !image ||
              !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
                image.mimeType,
              ) ||
              image.bytes.byteLength === 0
            )
              throw new Error(
                "Image delivery requires one resolved media resource",
              );
            return {
              type: "image",
              data: {
                file: `base64://${Buffer.from(image.bytes).toString("base64")}`,
              },
            };
          }),
          ...(normalized.expression
            ? [encodeExpression(normalized.expression)]
            : []),
        ]
      : normalized.kind === "audio"
        ? [
            {
              type: "record",
              data: {
                file: `base64://${Buffer.from(requireAudioMedia(normalized, metadata).bytes).toString("base64")}`,
              },
            },
          ]
        : [
            ...(normalized.kind === "reply"
              ? [
                  {
                    type: "reply",
                    data: { id: normalized.replyToPlatformMessageId },
                  },
                ]
              : []),
            { type: "text", data: { text: normalized.text } },
            ...(normalized.kind === "text" && normalized.expression
              ? [encodeExpression(normalized.expression)]
              : []),
          ];
  if (target.kind === "private") {
    return {
      action: "send_private_msg",
      params: { user_id: Number(target.userId), message },
      echo,
    };
  }
  if (target.kind === "group") {
    return {
      action: "send_group_msg",
      params: { group_id: Number(target.groupId), message },
      echo,
    };
  }
  throw new Error("OneBot cannot send messages to web destinations");
}

function encodeExpression(
  expression: OutboundExpression,
): OneBotMessageSegment {
  if (expression.kind === "mface")
    return {
      type: "mface",
      data: {
        emoji_id: expression.id,
        emoji_package_id: Number(expression.packageId),
        summary: "[表情]",
        key: expression.key,
      },
    };
  if (expression.kind === "face")
    return { type: "face", data: { id: expression.id } };
  return { type: "image", data: { file: expression.file, sub_type: 1 } };
}

function requireAudioMedia(
  content: Extract<OutboundMessageContent, { kind: "audio" }>,
  metadata: PlatformOutboundMetadata | undefined,
) {
  const media = metadata?.media;
  if (
    !media ||
    media.mimeType !== content.mimeType ||
    media.sha256 !== content.sha256 ||
    media.bytes.byteLength !== content.byteLength
  )
    throw new Error(
      "Audio delivery requires a matching resolved media resource",
    );
  return media;
}

function targetFor(
  messageType: "private" | "group",
  groupIdValue: string | number | undefined,
  userId: string,
): PlatformMessageTarget | undefined {
  if (messageType === "private") return { kind: "private", userId };
  const groupId = normalizeOptionalId(groupIdValue);
  return groupId === undefined ? undefined : { kind: "group", groupId };
}

function normalizeMessage(
  message: string | readonly ParsedOneBotMessageSegment[],
): {
  readonly text: string;
  readonly expressions: readonly QqExpression[];
  readonly contentSegments: readonly PlatformInboundContentSegment[];
  readonly mentions: readonly PlatformMessageMention[];
  readonly replyTo?: { readonly platformMessageId: string };
} {
  const mentions: PlatformMessageMention[] = [];
  // CQ 字符串先按 wire 结构分段；转义只解一次，正文中的转义 CQ 不会成为媒体。
  if (typeof message === "string") message = parseCqSegments(message);
  const contentSegments: PlatformInboundContentSegment[] = [];
  message.forEach((segment, position) => {
    if (
      segment.type === "image" ||
      segment.type === "face" ||
      segment.type === "mface"
    ) {
      const data = segment.data ?? {};
      const source: Record<string, string> = {};
      for (const key of [
        "file",
        "file_id",
        "file_unique",
        "url",
        "id",
        "emoji_id",
        "emoji_package_id",
        "key",
        "sub_type",
      ]) {
        const value = data[key];
        if (
          (typeof value === "string" || typeof value === "number") &&
          String(value).length > 0
        )
          source[key] = String(value);
      }
      contentSegments.push({
        kind: "media",
        position,
        mediaType: segment.type,
        source,
      });
      return;
    }
    // 使用单独的 mention 容器，避免与兼容文本路径重复记录提及。
    const text = segmentToText(segment, []);
    if (text) contentSegments.push({ kind: "text", text });
  });
  const expressions = message
    .flatMap((segment): QqExpression[] => {
      const data = segment.data ?? {};
      const candidate =
        segment.type === "mface"
          ? {
              kind: "mface",
              id: String(data.emoji_id ?? ""),
              packageId: String(data.emoji_package_id ?? ""),
              key: data.key,
            }
          : segment.type === "face"
            ? { kind: "face", id: String(data.id ?? "") }
            : segment.type === "image" &&
                (String(data.sub_type) === "1" || data.file === "marketface")
              ? {
                  kind: "sticker",
                  id: String(
                    data.file_unique ||
                      (data.file !== "marketface" ? data.file : "") ||
                      data.file_id ||
                      data.url ||
                      "",
                  ),
                  url: data.url,
                }
              : undefined;
      const parsed = qqExpressionSchema.safeParse(candidate);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, 8);
  const reply =
    typeof message === "string"
      ? undefined
      : message.find((segment) => segment.type === "reply");
  const replyTo =
    reply === undefined ? undefined : normalizeOptionalText(reply.data?.id);
  const text =
    typeof message === "string"
      ? normalizeStringMessage(message, mentions)
      : message.map((segment) => segmentToText(segment, mentions)).join("");
  return {
    text,
    mentions,
    expressions,
    contentSegments,
    ...(replyTo ? { replyTo: { platformMessageId: replyTo } } : {}),
  };
}

function segmentToText(
  segment: ParsedOneBotMessageSegment,
  mentions: PlatformMessageMention[],
): string {
  if (segment.type === "text") {
    const text = segment.data?.text;
    if (typeof text !== "string" && typeof text !== "number") {
      return "";
    }
    return String(text);
  }
  if (segment.type === "at") {
    const target = normalizeMention(segment.data?.qq);
    if (target === undefined) return "@unknown";
    mentions.push(target);
    return target.kind === "all" ? "@all" : `@${target.id}`;
  }
  if (segment.type === "reply")
    return `[reply:${normalizeOptionalText(segment.data?.id) ?? "unknown"}]`;
  if (segment.type === "image") return "[image]";
  if (segment.type === "face")
    return `[face:${normalizeOptionalText(segment.data?.id) ?? "unknown"}]`;
  return `[${segment.type}]`;
}

function normalizeStringMessage(
  message: string,
  mentions: PlatformMessageMention[],
): string {
  return message.replace(
    /\[CQ:at,qq=([^,\]]+)(?:,[^\]]*)?\]/g,
    (_segment, rawTarget: string) => {
      const target = normalizeMention(rawTarget);
      if (target === undefined) return "@unknown";
      mentions.push(target);
      return target.kind === "all" ? "@all" : `@${target.id}`;
    },
  );
}

function normalizeMention(value: unknown): PlatformMessageMention | undefined {
  const normalized = normalizeOptionalId(value);
  if (normalized === undefined) return undefined;
  return normalized === "all"
    ? { kind: "all" }
    : { kind: "user", id: normalized };
}

export function senderFor(
  sender: Record<string, unknown> | undefined,
  eventUserId: string,
  messageType: "private" | "group",
): PlatformMessageSender {
  // 群消息只采信当前发言人的元数据。转发和引用段不参与身份解析。
  if (
    messageType === "group" &&
    sender?.user_id !== undefined &&
    normalizeOptionalText(sender.user_id) !== eventUserId
  )
    return { userId: eventUserId };
  const role = messageType === "group" ? sender?.role : undefined;
  const nickname = normalizeOptionalText(sender?.nickname);
  const card = normalizeOptionalText(sender?.card);
  return {
    userId: normalizeOptionalId(sender?.user_id) ?? eventUserId,
    ...(nickname === undefined ? {} : { nickname }),
    ...(card === undefined ? {} : { card }),
    ...(role === "owner" || role === "admin" || role === "member"
      ? { groupRole: role }
      : {}),
  };
}

function normalizeRequiredId(value: string | number): string {
  return String(value).trim();
}

function normalizeOptionalId(value: unknown): string | undefined {
  if (value === undefined || value === null || typeof value === "boolean")
    return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

/** OneBot CQ 数组/字符串使用同一正规化入口，拒绝将转义文字作为动作执行。 */
function parseCqSegments(message: string): ParsedOneBotMessageSegment[] {
  const decode = (s: string) =>
    s
      .replace(/&#44;/gu, ",")
      .replace(/&#91;/gu, "[")
      .replace(/&#93;/gu, "]")
      .replace(/&amp;/gu, "&");
  const segments: ParsedOneBotMessageSegment[] = [];
  let cursor = 0;
  for (const match of message.matchAll(/\[CQ:([a-z_]+)((?:,[^\]]*)?)\]/gu)) {
    if (match.index > cursor)
      segments.push({
        type: "text",
        data: { text: decode(message.slice(cursor, match.index)) },
      });
    const data: Record<string, unknown> = {};
    for (const field of match[2]!.split(",").slice(1)) {
      const split = field.indexOf("=");
      if (split > 0)
        data[field.slice(0, split)] = decode(field.slice(split + 1));
    }
    segments.push({ type: match[1]!, data });
    cursor = match.index + match[0].length;
  }
  if (cursor < message.length)
    segments.push({
      type: "text",
      data: { text: decode(message.slice(cursor)) },
    });
  return segments;
}
