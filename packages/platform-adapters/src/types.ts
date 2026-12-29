/**
 * expressions 是旧 QQ 素材元数据；contentSegments 保留入站顺序与未经信任的来源句柄，不包含视觉识别结果。
 * 功能概述：定义平台 adapter 与 Core ingress 之间的最小结构契约，
 * 使 Web、NapCat 和 Runtime 只共享正规化内容、外部平台身份与接收回执。
 * 主要职责：`PlatformInboundMessage` 保留 adapter/platform、外部 message ID、
 * occurredAt、sender、destination、mentions 与 raw；普通文本与可选的撤回通知分开入站；
 * `InboundReceipt` 仅暴露根 information ID 和本次提交观察到的平台投递结果；出站只保留
 * 可表达完整 `OutboundMessageContent` 的 `PlatformOutboundTransport.sendMessage`。
 * 代码库关系：`onebot.ts`/`web.ts` 产生入站结构，`napcat.ts`、Server Web gateway
 * 仅持有 ingress，`KaguyaRuntime` 结构性实现该接口并生成 Core `informationId`。
 * 输入输出与副作用：本文件仅定义类型，无 I/O；`platformMessageId` 是外部数据，
 * 不是 Core identity，且契约中不存在 adapter 自造的跟踪身份。
 * 出站图片字节仅在 transport 调用时随 metadata 传递，不能从模型提供的 URL 或路径读取。
 */
import type {
  QqExpression,
  InformationId,
  OutboundMessageContent,
  PlatformDestination,
} from "@kaguya/schema";

export type PlatformName = "qq" | "web";

export type PlatformMessageTarget = PlatformDestination;

export interface PlatformMessageSender {
  readonly userId: string;
  readonly nickname?: string;
  readonly card?: string;
  /** 仅描述这条 QQ 群消息发出时的群内身份，不能用于授权。 */
  readonly groupRole?: "owner" | "admin" | "member";
}

export type PlatformMessageMention =
  { readonly kind: "user"; readonly id: string } | { readonly kind: "all" };

export interface PlatformMessageReplyTo {
  readonly platformMessageId: string;
  readonly senderId?: string;
}

/** 来源句柄只供授权后的媒体接入层使用，不可作为出站地址或文件路径。 */
export type PlatformInboundContentSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "media";
      readonly position: number;
      readonly mediaType: "image" | "face" | "mface";
      readonly source: Readonly<Record<string, string>>;
    };

export interface PlatformInboundMessage {
  readonly platform: PlatformName;
  readonly adapterId: string;
  readonly selfId?: string;
  readonly platformMessageId: string;
  readonly occurredAt: string;
  readonly text: string;
  /** 平台原始顺序；媒体来源句柄不代表已授权或已持久化素材。 */
  readonly contentSegments?: readonly PlatformInboundContentSegment[];
  /** 可选结构化 QQ 表情素材；非 QQ 平台无需提供。 */
  readonly expressions?: readonly QqExpression[];
  readonly mentions: readonly PlatformMessageMention[];
  readonly replyTo?: PlatformMessageReplyTo;
  readonly target: PlatformMessageTarget;
  readonly sender: PlatformMessageSender;
  readonly raw: Record<string, unknown>;
}

export interface PlatformDeliveryReceipt {
  readonly ok: boolean;
  /** 未声明的失败保守解释为 unknown，不能据此重发。 */
  readonly outcome?: "delivered" | "rejected-before-effect" | "unknown";
  readonly adapterId: string;
  readonly platform: PlatformName;
  readonly target: PlatformMessageTarget;
  readonly platformMessageId?: string;
  readonly error?: string;
  readonly raw?: unknown;
}

export interface InboundReceipt {
  readonly rootInformationId: InformationId;
  readonly deliveries: readonly PlatformDeliveryReceipt[];
}

/** 已核对所属账号与会话的外部消息。撤回只传对象标识和时间，不携带正文。 */
export interface PlatformMessageRecall {
  readonly platform: "qq";
  readonly adapterId: string;
  readonly selfId: string;
  readonly target: Exclude<PlatformMessageTarget, { kind: "web" }>;
  readonly platformMessageId: string;
  readonly occurredAt: string;
}
export interface InformationIngress {
  recall?(input: PlatformMessageRecall): Promise<void>;
  submit(input: PlatformInboundMessage): Promise<InboundReceipt>;
}

export interface PlatformOutboundTransport {
  sendMessage(
    target: PlatformMessageTarget,
    message: OutboundMessageContent,
    metadata?: PlatformOutboundMetadata,
  ): Promise<PlatformDeliveryReceipt>;
}

export interface PlatformOutboundMetadata extends Record<string, unknown> {
  readonly rootInformationId?: InformationId;
  /** 仅在调用 transport 时存在，不进入 Information Ledger。 */
  readonly media?: {
    readonly bytes: Uint8Array;
    readonly mimeType: string;
    readonly sha256: string;
  };
  /** 已由 Runtime 核对来源、场景与内容的图片，段顺序由消息本身决定。 */
  readonly images?: readonly {
    readonly mediaId: string;
    readonly bytes: Uint8Array;
    readonly mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    readonly sha256: string;
  }[];
}
