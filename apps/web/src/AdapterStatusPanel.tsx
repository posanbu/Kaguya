/**
 * 功能概述：轮询并展示当前 AdapterHost/Runtime 的真实连接与入站状态。
 * 展示层复用工作台 Button/FieldMessage/StatusBadge，不改变轮询、取消或状态映射。
 * 主要职责：挂载时启动可取消轮询、卸载时停止；通过状态标签区分热应用暂停与平台断线。
 * 代码库关系：复用 api 与 adapter-status；Server 动态状态门面确保切换后不显示旧实例。
 * 输入输出与副作用：仅 GET 安全状态 DTO，修复配置后引导重新应用，不要求普通配置重启。
 */
import type { AdapterStatus } from "./adapter-status.js";

const labels: Record<string, string> = {
  disabled: "已禁用",
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  stopped: "已停止",
  failed: "失败",
  not_applicable: "无需连接",
  connecting: "连接中",
  connected: "已连接",
  retrying: "等待重连",
  disconnected: "已断开",
  ready: "可提交消息",
  runtime_unavailable: "无法提交消息",
  configuration_not_ready: "AI 配置未就绪",
  database_unavailable: "数据库不可用",
  runtime_start_failed: "Runtime 启动失败",
  configuration_invalid: "配置无效",
  connection_failed: "连接失败",
  start_failed: "启动失败",
  stop_failed: "停止失败",
};
const label = (value: string) => labels[value] ?? value;
type StatusTone = "neutral" | "success" | "warning" | "error";
export function adapterStatusValues(
  adapter: AdapterStatus["adapters"][number],
): { label: string; tone: StatusTone }[] {
  const tone = (value: string): StatusTone => {
    if (
      [
        "failed",
        "disconnected",
        "runtime_unavailable",
        "configuration_invalid",
        "connection_failed",
        "start_failed",
        "stop_failed",
      ].includes(value)
    )
      return "error";
    if (["starting", "stopping", "connecting", "retrying"].includes(value))
      return "warning";
    if (["running", "connected", "ready"].includes(value)) return "success";
    return "neutral";
  };
  const values: { label: string; tone: StatusTone }[] = [
    {
      label: adapter.enabled ? "已启用" : "已禁用",
      tone: adapter.enabled ? "success" : "neutral",
    },
    { label: label(adapter.lifecycle), tone: tone(adapter.lifecycle) },
    { label: label(adapter.connectivity), tone: tone(adapter.connectivity) },
    { label: label(adapter.ingress), tone: tone(adapter.ingress) },
  ];
  if (adapter.errorType)
    values.push({ label: label(adapter.errorType), tone: "error" });
  return values;
}
