/**
 * 功能概述：管理 NapCat WebSocket 连接、重连及只读目标目录。
 * 主要职责：Supervisor 转发发送和目录查询；查询期间更换连接时拒绝旧结果。
 * 代码库关系：AdapterHost 拥有入站策略，NapCatActionClient 关联 action 回执；connected 要求 socket open。
 * 输入输出与副作用：打开/关闭连接和重连定时器，目录只接受当前连接的完整快照。
 * 独立 NapCatCapture 使用现有 transport 订阅，在入站过滤前采集；启动/停止等待 journal 恢复及排空。
 * 非法 JSON 只形成采集 gap；采集失败记录固定错误类型，不改变重连、入站或发送权限。
 */
import type {
  TargetDirectory,
  TargetDirectorySnapshot,
  PlatformConversationReader,
} from "@kaguya/platform-adapters";
import {
  NapCatActionClient,
  NapCatOneBotAdapter,
  subscribeToJsonMessages,
  type InformationIngress,
  type AdapterConnectionStatus,
  type JsonMessageTransport,
  type PlatformDeliveryReceipt,
  type PlatformInboundMessage,
  type PlatformMessageTarget,
  type PlatformOutboundTransport,
} from "@kaguya/platform-adapters";
import type { OutboundMessageContent } from "@kaguya/schema";
import type { KaguyaLogger } from "@kaguya/logger";

import type { NapCatConfig } from "./config.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { NapCatCapture } from "./napcat-capture.js";

export class WebSocketJsonTransport implements JsonMessageTransport {
  private messageHandler: ((message: unknown) => void) | undefined;
  private readonly closeHandlers = new Set<(error?: Error) => void>();
  private readonly socket: WebSocket;
  private readonly openHandlers = new Set<() => void>();
  private closed = false;

  constructor(url: string, accessToken?: string, onMalformed?: () => void) {
    this.socket = new WebSocket(withAccessToken(url, accessToken));
    this.socket.addEventListener("open", () => {
      if (!this.closed) for (const handler of this.openHandlers) handler();
    });
    this.socket.addEventListener("message", (event) => {
      if (this.closed) return;
      const data = typeof event.data === "string" ? event.data : "";
      if (!data) {
        onMalformed?.();
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data);
      } catch {
        onMalformed?.();
        return;
      }
      this.messageHandler?.(message);
    });
    this.socket.addEventListener("close", () => this.notifyClose());
    this.socket.addEventListener("error", () => {
      this.notifyClose(new Error("NapCat WebSocket error"));
    });
  }

  sendJson(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  onJsonMessage(handler: (message: unknown) => void): void {
    this.messageHandler = handler;
  }

  onOpen(handler: () => void): void {
    this.openHandlers.add(handler);
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandlers.add(handler);
  }

  close(): void {
    this.socket.close();
  }

  private notifyClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) {
      handler(error);
    }
  }
}

interface NapCatManagedAdapter {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface NapCatConnection {
  readonly transport: JsonMessageTransport;
  readonly sender: PlatformOutboundTransport &
    Partial<PlatformConversationReader>;
  readonly adapter: NapCatManagedAdapter;
}

interface NapCatConnectionSupervisorOptions {
  readonly adapterId: string;
  readonly reconnectMs: number;
  readonly createConnection: () => NapCatConnection;
  readonly onConnecting?: (attempt: number) => void;
  readonly onConnected?: () => void;
  readonly onDisconnected?: (error?: Error) => void;
  readonly onReconnectScheduled?: (delayMs: number) => void;
  readonly onConnectionError?: (error: unknown) => void;
  readonly beforeStart?: () => Promise<void>;
  readonly afterStop?: () => Promise<void>;
}

export class NapCatConnectionSupervisor implements PlatformOutboundTransport {
  private connection: NapCatConnection | undefined;
  private directorySnapshot:
    { connection: NapCatConnection; generation: string } | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private readonly retirements = new Map<NapCatConnection, Promise<void>>();
  private stopping = true;
  private attempt = 0;
  private opening: Promise<void> | undefined;
  private shutdown: Promise<void> | undefined;

  constructor(private readonly options: NapCatConnectionSupervisorOptions) {}

  async start(): Promise<void> {
    if (!this.stopping) {
      await this.opening;
      return;
    }
    this.stopping = false;
    this.shutdown = undefined;
    this.opening = this.options.beforeStart?.() ?? Promise.resolve();
    try {
      await this.opening;
    } finally {
      this.opening = undefined;
    }
    await this.connect();
  }

  stop(): Promise<void> {
    this.shutdown ??= this.stopOnce();
    return this.shutdown;
  }

  private async stopOnce(): Promise<void> {
    this.stopping = true;
    await this.opening;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const connection = this.connection;
    this.connection = undefined;
    if (connection !== undefined) {
      void this.retire(connection);
    }
    await Promise.allSettled([...this.retirements.values()]);
    await this.options.afterStop?.();
  }

  readonly readConversation: PlatformConversationReader["readConversation"] =
    async (scope, query, signal) => {
      const connection = this.connection;
      if (this.stopping || !connection) return { status: "denied", items: [] };
      if (!connection.sender.readConversation)
        return { status: "unsupported", items: [] };
      const result = await connection.sender.readConversation(
        scope,
        query,
        signal,
      );
      if (this.stopping || this.connection !== connection)
        return { status: "denied", items: [] };
      return result;
    };

  async listTargets(): Promise<TargetDirectorySnapshot> {
    const connection = this.connection;
    const directory = connection?.sender as
      (PlatformOutboundTransport & Partial<TargetDirectory>) | undefined;
    if (this.stopping || !directory?.listTargets)
      throw new Error("directory-unavailable");
    const result = await directory.listTargets();
    if (this.stopping || this.connection !== connection)
      throw new Error("directory-unavailable");
    this.directorySnapshot = {
      connection: connection!,
      generation: result.generation,
    };
    return result;
  }

  isCurrentGeneration(generation: string): boolean {
    return (
      !this.stopping &&
      this.directorySnapshot?.connection === this.connection &&
      this.directorySnapshot?.generation === generation
    );
  }

  async sendMessage(
    target: PlatformMessageTarget,
    message: OutboundMessageContent,
    metadata?: Record<string, unknown>,
  ): Promise<PlatformDeliveryReceipt> {
    const sender = this.connection?.sender;
    if (sender === undefined) {
      return {
        ok: false,
        adapterId: this.options.adapterId,
        platform: "qq",
        target,
        error: "NapCat connection unavailable",
      };
    }
    return sender.sendMessage(target, message, metadata);
  }

  private async connect(): Promise<void> {
    if (this.stopping) {
      return;
    }
    let connection: NapCatConnection | undefined;
    this.options.onConnecting?.(++this.attempt);
    try {
      const createdConnection = this.options.createConnection();
      connection = createdConnection;
      this.connection = createdConnection;
      createdConnection.transport.onClose((error) => {
        this.handleDisconnect(createdConnection, error);
      });
      createdConnection.transport.onOpen?.(() => {
        if (!this.stopping && this.connection === createdConnection)
          this.options.onConnected?.();
      });
      await createdConnection.adapter.start();
      if (this.stopping || this.connection !== createdConnection) {
        if (this.connection === createdConnection) {
          this.connection = undefined;
        }
        void this.retire(createdConnection);
      }
    } catch (error) {
      if (connection !== undefined && this.connection === connection) {
        this.connection = undefined;
        void this.retire(connection);
      }
      this.reportConnectionError(error);
      this.scheduleReconnect();
    }
  }

  private handleDisconnect(connection: NapCatConnection, error?: Error): void {
    if (this.stopping || this.connection !== connection) {
      return;
    }
    this.connection = undefined;
    void this.retire(connection);
    this.options.onDisconnected?.(error);
    if (error !== undefined) {
      this.reportConnectionError(error);
    }
    this.scheduleReconnect();
  }

  private retire(connection: NapCatConnection): Promise<void> {
    const existing = this.retirements.get(connection);
    if (existing !== undefined) {
      return existing;
    }
    const retirement = connection.adapter
      .stop()
      .catch((error: unknown) => this.reportConnectionError(error))
      .finally(() => this.retirements.delete(connection));
    this.retirements.set(connection, retirement);
    return retirement;
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer !== undefined) {
      return;
    }
    this.options.onReconnectScheduled?.(this.options.reconnectMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, this.options.reconnectMs);
  }

  private reportConnectionError(error: unknown): void {
    try {
      this.options.onConnectionError?.(error);
    } catch {
      // Diagnostics must not interrupt reconnect or shutdown.
    }
  }
}

export function createNapCatSupervisor(options: {
  readonly config: NapCatConfig;
  readonly ingress: InformationIngress;
  readonly logger: KaguyaLogger;
  readonly allowsInbound?: (message: PlatformInboundMessage) => boolean;
  readonly reportStatus?: (status: AdapterConnectionStatus) => void;
  readonly captureRoot?: string;
}): NapCatConnectionSupervisor {
  let attempt = 0;
  const reportCaptureError = () => {
    try {
      options.logger.error(
        { event: "napcat.capture.failed", errorType: "capture_io_failed" },
        "群聊采集未能完成文件操作，请检查私有 journal 和磁盘状态。",
      );
    } catch {
      /* Diagnostics must not stop the adapter. */
    }
  };
  if (
    options.config.captureEnabled &&
    (!options.captureRoot || !options.config.selfId)
  )
    reportCaptureError();
  const capture =
    options.config.captureEnabled &&
    options.captureRoot &&
    options.config.selfId
      ? new NapCatCapture({
          ...options.config,
          selfId: options.config.selfId,
          directory: join(
            options.captureRoot,
            options.config.adapterId,
            options.config.selfId,
          ),
          onError: reportCaptureError,
        })
      : undefined;
  return new NapCatConnectionSupervisor({
    adapterId: options.config.adapterId,
    reconnectMs: options.config.reconnectMs,
    beforeStart: async () => {
      await capture?.start();
    },
    afterStop: async () => {
      try {
        await capture?.stop();
      } catch {
        reportCaptureError();
      }
    },
    createConnection: () => {
      const generation = randomUUID();
      const transport = new WebSocketJsonTransport(
        options.config.wsUrl ?? "",
        options.config.accessToken,
        () => capture?.malformed(generation),
      );
      transport.onOpen?.(() => capture?.connected(generation));
      transport.onClose(() => capture?.disconnected(generation));
      const unsubscribe = subscribeToJsonMessages(transport, (frame) =>
        capture?.receive(frame, generation),
      );
      const sender = new NapCatActionClient({
        adapterId: options.config.adapterId,
        transport,
        nextEcho: createEchoFactory(),
        timeoutMs: 30_000,
      });
      const adapter = new NapCatOneBotAdapter({
        adapterId: options.config.adapterId,
        ...(options.config.selfId === undefined
          ? {}
          : { expectedSelfId: options.config.selfId }),
        transport,
        now: () => new Date(),
        ingress: options.ingress,
        ...(options.allowsInbound
          ? { allowsInbound: options.allowsInbound }
          : {}),
      });
      return {
        transport,
        sender,
        adapter: {
          start: () => adapter.start(),
          stop: async () => {
            capture?.disconnected(generation);
            unsubscribe();
            await adapter.stop();
          },
        },
      };
    },
    onConnecting: (value) => {
      attempt = value;
      options.reportStatus?.({ connectivity: "connecting", attempt });
    },
    onConnected: () =>
      options.reportStatus?.({ connectivity: "connected", attempt }),
    onDisconnected: () =>
      options.reportStatus?.({ connectivity: "disconnected", attempt }),
    onReconnectScheduled: (delayMs) =>
      options.reportStatus?.({
        connectivity: "retrying",
        attempt,
        nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
      }),
    onConnectionError: () =>
      options.reportStatus?.({
        connectivity: "disconnected",
        attempt,
        errorType: "connection_failed",
      }),
  });
}

function withAccessToken(url: string, accessToken?: string): string {
  if (accessToken === undefined) {
    return url;
  }
  const parsed = new URL(url);
  parsed.searchParams.set("access_token", accessToken);
  return parsed.toString();
}

function createEchoFactory(): () => string {
  let sequence = 0;
  return () => `napcat-${Date.now()}-${++sequence}`;
}
