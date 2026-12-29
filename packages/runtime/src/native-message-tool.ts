/**
 * 功能概述：按宿主任务白名单把 message.submit 连接到同一个发言入口。
 * 代码库关系：NativeToolLoop 持有原生调用证据，ObservedMessages 绑定真实入站与动作授权。
 * 输入输出与副作用：只接收目标会话内的文字。提交回执仅说明已入队，不宣称已送达。
 */
import { z } from "@kaguya/schema";
import type { ActionProvider } from "@kaguya/sdk";
import type { NativeToolRegistration } from "./native-tool-loop.js";
import type { ObservedMessages } from "./observed-message.js";

export function nativeMessageTool(
  service: ObservedMessages,
  policyVersion: string,
): {
  registration: NativeToolRegistration;
  provider: ActionProvider;
} {
  const providerId = "core.observed-message";
  const id = "message.submit";
  const inputSchema = z.strictObject({ text: z.string().min(1).max(8000) });
  return {
    registration: {
      id,
      version: "1",
      providerId,
      providerVersion: "1",
      policyVersion,
      executor: "host:observed-message",
      readonly: false,
      independent: false,
      inputSchema,
      description:
        "向当前会话提交一条文字消息。每次新调用都会单独发送，之后仍可继续发言。submitted 表示已入队，送达以平台回执为准。不能指定其他会话。",
      bind: async ({ scope, runInformationId, stepInformationId }) => ({
        target: { scope, runInformationId, stepInformationId },
      }),
      authorize: async ({ mode, intent }) =>
        mode !== "cancel" &&
        intent.target.scope === intent.scope &&
        intent.toolName === id &&
        intent.providerId === providerId &&
        !!intent.dependencies.evidenceInformationId &&
        inputSchema.safeParse(intent.arguments).success,
    },
    provider: {
      id: providerId,
      version: "1",
      capabilities: {
        cancellation: "none",
        idempotency: "operation",
        reconciliation: false,
        successEvidence: "observed",
        fencing: "none",
      },
      execute: (execution) => service.submitFromTool(execution),
    },
  };
}
