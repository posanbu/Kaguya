/**
 * `@kaguya/runtime` 公共出口，重导出 `KaguyaRuntime`、出站白名单、模型任务、原生工具循环、
 * 媒体处理、Linux 环境客户端与 Runtime Kind 契约。纯静态导出，无运行时 I/O。
 */
export * from "./gateway-allowlist.js";
export * from "./information-kinds.js";
export * from "./model-task.js";
export * from "@kaguya/scheduler";
export * from "./runtime.js";
export * from "./media-input.js";
export * from "./media-resource-store.js";
export { executionExhaustedInformationKind } from "@kaguya/engine";

export * from "./message-targets.js";

export { ActionExecutor, type ActionExecutorOptions } from "./action.js";
export {
  LinuxEnvironmentClient,
  createUnixBrokerTransport,
  type BrokerTransport,
  type ActionEnvironment,
  type EnvironmentControl,
  type HumanOperation,
  type HumanReceipt,
} from "./environment.js";

export * from "./native-tool-loop.js";
export {
  LinuxToolsHost,
  linuxShellSchema,
  linuxToolsConfigurationSchema,
  type LinuxToolsConfiguration,
} from "./linux-tools.js";

export { createNativeMemoryTools } from "./native-memory-tools.js";
export {
  linuxBrowserObservationSchema,
  linuxBrowserObserveSchema,
  linuxBrowserActSchema,
  linuxBrowserVerifySchema,
} from "./linux-browser.js";
export {
  linuxGuiTargetSchema,
  linuxGuiObservationSchema,
  linuxGuiObserveSchema,
  linuxGuiActSchema,
  linuxGuiVerifySchema,
} from "./linux-gui.js";

export {
  GuiTaskService,
  guiTaskInputSchema,
  type GuiTaskHost,
} from "./gui-tasks.js";

export { planNativeToolResults } from "./native-tool-results.js";

export type {
  ConversationAccess,
  ConversationPermission,
  ConversationObservations,
} from "./conversation-observation.js";

export {
  conversationReadSchema,
  type ConversationRead,
  type ConversationResult,
} from "./conversation-read.js";

export type { WatchGrant, ConversationChanges } from "./conversation-watch.js";
