/**
 * 功能概述：定义 adapter 的只读可达会话目录，供宿主进行目标解析，不授予发送权限。
 * 主要职责：TargetDirectory 返回完整候选快照与账号/连接代次；targetKey 保留字符串 ID 和 adapter 身份。
 * 代码库关系：NapCat action client 获取目录，AdapterHost 检查在线状态，Runtime 授权服务消费候选。
 * 输入输出与副作用：本文件无 I/O；目录失败必须 reject，不能把部分响应当作完整目录。
 */
import type { PlatformDestination } from "@kaguya/schema";
export interface ReachableTarget {
  readonly adapterId: string;
  readonly platform: string;
  readonly destination: PlatformDestination;
  readonly name: string;
  /** 目录快照中的群规模，仅供理解会话背景，不参与目标标识和权限判断。 */
  readonly groupSize?: {
    readonly memberCount: number;
    readonly maxMemberCount?: number;
  };
}
export interface TargetDirectorySnapshot {
  readonly generation: string;
  /** 单一连接核对过的登录账号。聚合管理查询可以不声明。 */
  readonly selfId?: string;
  readonly candidates: readonly ReachableTarget[];
}
export interface ObservedTargetSnapshot extends TargetDirectorySnapshot {
  readonly selfId: string;
  readonly observedAt: string;
}
/** 被动背景仅能同步读本地快照。缺失和空目录具有不同含义。 */
export interface ObservedTargetDirectory {
  peekTargets(adapterId: string): ObservedTargetSnapshot | undefined;
}
export interface TargetDirectory extends Partial<ObservedTargetDirectory> {
  /** 管理查询默认汇总全部账号。复核来自单个连接的候选时只查询该连接。 */
  listTargets(adapterId?: string): Promise<TargetDirectorySnapshot>;
  /** 宿主在 transport 前同步拒绝查询之后的连接切换。 */
  isCurrentGeneration?(generation: string): boolean;
}
export function targetKey(
  target: Pick<ReachableTarget, "adapterId" | "platform" | "destination">,
): string {
  const d = target.destination;
  return JSON.stringify([
    target.adapterId,
    target.platform,
    d.kind,
    d.kind === "group" ? d.groupId : d.kind === "private" ? d.userId : d,
  ]);
}
