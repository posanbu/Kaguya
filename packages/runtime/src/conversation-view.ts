/**
 * 功能概述：从冻结输入、历史来源和本地观察生成一次会话投影。
 * 主要职责：关联人物与群内角色，过滤额外候选，生成短期引用及其宿主私有映射。
 * 代码库关系：仅接收同步目录读取能力，不持有在线查询、数据库写入或平台发送能力。
 * 输入输出与副作用：返回可持久化背景和不可持久化的路由映射。引用使用随机 UUID。
 */
import { randomUUID } from "node:crypto";
import {
  nativeMemorySnapshotSchema,
  type z,
  type DeepReadonly,
  type InformationAtom,
} from "@kaguya/schema";
import {
  conversationContextInformationKind,
  messageTargetSchema,
  type MessageTarget,
} from "@kaguya/modules";
import {
  targetKey,
  type ObservedTargetDirectory,
  type ReachableTarget,
} from "@kaguya/platform-adapters";
import type { GatewayAllowlist } from "./gateway-allowlist.js";

export interface FrozenRoutingTurn {
  candidateInformationId: string;
  claimInformationId: string;
  inputs: {
    informationId: string;
    text: string;
    source: MessageTarget & {
      senderId: string;
      replyTo?: { senderId?: string };
      selfId?: string;
      sender?: {
        card?: string;
        nickname?: string;
        groupRole?: "owner" | "admin" | "member";
      };
      mentions?: ({ kind: "all" } | { kind: "user"; id: string })[];
    };
    identity: { status: string; personInformationId?: string };
  }[];
}
export interface Candidate {
  target: ReachableTarget;
  generation: string;
  expires: number;
  /** 来自单连接快照的自动候选按原账号复核。管理目录保留完整查询。 */
  observedSelfId?: string;
  matchedName?: string;
}

type Projection = z.infer<
  typeof conversationContextInformationKind.payloadSchema
>;
type Atom = DeepReadonly<InformationAtom>;

function localSnapshot(
  directory: Partial<ObservedTargetDirectory> | undefined,
  source: FrozenRoutingTurn["inputs"][number]["source"],
) {
  if (source.destination.kind === "web" || !source.selfId) return undefined;
  try {
    const snapshot = directory?.peekTargets?.(source.adapterId);
    return snapshot?.selfId === source.selfId ? snapshot : undefined;
  } catch {
    return undefined;
  }
}

export function projectConversation(
  payload: FrozenRoutingTurn,
  situation: Atom | undefined,
  history: readonly Atom[],
  directory: Partial<ObservedTargetDirectory> | undefined,
  allowlist: GatewayAllowlist,
  now: Date,
) {
  const memory = nativeMemorySnapshotSchema.safeParse(
    (situation?.payload.frame as Record<string, unknown> | undefined)?.memory,
  );
  const bindings = memory.success ? (memory.data.people ?? []) : [];

  const inputs = payload.inputs;
  const latest = inputs.at(-1)!;
  const source = latest.source;
  const ownerFor = (accountId: string) => {
    if (accountId === source.selfId) return "self:kaguya";
    const owners = [
      ...new Set(
        bindings.filter((p) => p.accountId === accountId).map((p) => p.ownerId),
      ),
    ];
    return owners.length === 1 ? owners[0]! : null;
  };

  const background: Projection["background"] = {
    scope: source.destination.kind,
    name: source.destination.kind === "group" ? "当前群聊" : "当前会话",
    participants: [],
    sourceConversations: [],
  };
  const accounts = new Map<string, string>();
  const roles = new Map<string, "owner" | "admin" | "member">();
  for (const input of inputs) {
    const key = input.source.senderId;
    // 已冻结的本轮事件可以给出角色，同一账号以后一次明确上报为准。
    if (
      source.platform === "qq" &&
      source.destination.kind === "group" &&
      targetKey(input.source) === targetKey(source) &&
      input.source.sender?.groupRole
    )
      roles.set(key, input.source.sender.groupRole);
    if (accounts.has(key)) continue;
    const label = `person-${accounts.size + 1}`;
    accounts.set(key, label);
    background.participants.push({
      label,
      accountId: key,
      ownerId: input.identity.personInformationId
        ? `person:${input.identity.personInformationId}`
        : ownerFor(key),
      sourceIds: inputs
        .filter((i) => i.source.senderId === key)
        .map((i) => i.informationId),
      nickname: input.source.sender?.nickname ?? null,
      card: input.source.sender?.card ?? null,
      name: (
        input.source.sender?.card ??
        input.source.sender?.nickname ??
        "未命名参与者"
      ).slice(0, 100),
      identityStatus: input.identity.status,
      relation: key === source.senderId ? "speaker" : "participant",
    });
  }
  if (roles.size)
    background.currentGroup = {
      roles: [...roles].map(([id, role]) => ({
        label: accounts.get(id)!,
        role,
      })),
    };
  for (const input of inputs) {
    const references = [
      ...(input.source.mentions ?? []).flatMap((m) =>
        m.kind === "user"
          ? [{ accountId: m.id, role: "mentioned" as const }]
          : [],
      ),
      ...(input.source.replyTo?.senderId
        ? [
            {
              accountId: input.source.replyTo.senderId,
              role: "replied-to" as const,
            },
          ]
        : []),
    ];
    for (const reference of references) {
      if (accounts.has(reference.accountId)) continue;
      const label = `person-${accounts.size + 1}`;
      accounts.set(reference.accountId, label);
      background.participants.push({
        label,
        accountId: reference.accountId,
        ownerId: ownerFor(reference.accountId),
        sourceIds: [input.informationId],
        nickname: null,
        card: null,
        name: "",
        identityStatus: ownerFor(reference.accountId)
          ? "complete"
          : "unresolved",
        relation: reference.role,
      });
    }
  }
  // Historical participants come only from this turn's persisted snapshot.
  for (const person of memory.success ? memory.data.participants : []) {
    const local =
      person.platform === source.platform &&
      person.adapterId === source.adapterId;
    if (local && accounts.has(person.accountId)) {
      const existing = background.participants.find(
        (p) => p.label === accounts.get(person.accountId),
      )!;
      existing.sourceIds = [
        ...new Set([...existing.sourceIds, ...person.sourceIds]),
      ];
      continue;
    }
    const label = `person-${background.participants.length + 1}`;
    if (local) accounts.set(person.accountId, label);
    background.participants.push({
      label,
      accountId: person.accountId,
      ownerId: person.ownerId,
      sourceIds: person.sourceIds,
      nickname: person.nickname,
      card: person.card,
      name: person.card ?? person.nickname ?? person.accountId,
      identityStatus: person.ownerId ? "complete" : "unresolved",
      relation: person.relation,
    });
  }
  const historicalSources = new Map<
    string,
    { target: MessageTarget; informationIds: string[] }
  >();
  historicalSources.set(targetKey(source), {
    target: {
      adapterId: source.adapterId,
      platform: source.platform,
      destination: source.destination,
    },
    informationIds: inputs.map((input) => input.informationId),
  });
  for (const atom of history) {
    const candidate = messageTargetSchema.safeParse(atom.payload.target);
    if (!candidate.success) continue;
    const key = targetKey(candidate.data);
    const entry = historicalSources.get(key) ?? {
      target: candidate.data,
      informationIds: [],
    };
    entry.informationIds.push(atom.informationId);
    historicalSources.set(key, entry);
  }
  const historicalEntries = [...historicalSources.values()];
  background.sourceConversations = historicalEntries.map((entry) => ({
    sourceInformationIds: entry.informationIds,
    name: null,
    verifiedAt: null,
  }));
  const resolution: Projection["resolution"] = {
    status: "unavailable",
    targets: [],
  };

  const routes = new Map<string, Candidate>();
  const result = { background, resolution, routes };
  const snapshot = localSnapshot(directory, source);
  if (!snapshot) return result;

  const currentKey = targetKey(source);
  const unique = new Map<string, ReachableTarget>();
  const names = new Map<string, number>();
  // 重名检测覆盖同账号隐藏项。隐藏项只参与歧义检测，不进入投影或消耗展示额度。
  for (const c of snapshot.candidates) {
    if (
      c.adapterId !== source.adapterId ||
      c.platform !== source.platform ||
      c.destination.kind === "web"
    )
      continue;
    const key = targetKey(c);
    const prior = unique.get(key);
    if (prior) {
      if (prior.name !== c.name) return result;
      continue;
    }
    unique.set(key, c);
    const byName = JSON.stringify([c.destination.kind, c.name.slice(0, 100)]);
    names.set(byName, (names.get(byName) ?? 0) + 1);
  }
  const visible = (c: ReachableTarget) =>
    targetKey(c) === currentKey ||
    allowlist.allowsDestination(c.platform, c.destination);
  for (const [index, historical] of background.sourceConversations.entries()) {
    const c = unique.get(targetKey(historicalEntries[index]!.target));
    if (c?.name && visible(c)) {
      historical.name = c.name;
      historical.verifiedAt = snapshot.observedAt;
    }
  }
  const currentTarget = unique.get(currentKey);
  if (currentTarget) {
    background.name = currentTarget.name.slice(0, 100);
    if (currentTarget.destination.kind === "group" && currentTarget.groupSize)
      background.currentGroup = {
        roles: background.currentGroup?.roles ?? [],
        size: currentTarget.groupSize,
      };
  }
  resolution.status = "available";
  const texts = inputs.map((i) => i.text).join("\n");
  const mentioned = new Set(
    inputs.flatMap((i) =>
      (i.source.mentions ?? [])
        .filter((m) => m.kind === "user")
        .map((m) => (m.kind === "user" ? m.id : "")),
    ),
  );
  for (const c of unique.values()) {
    if (c.destination.kind === "web" || !visible(c)) continue;
    const current = targetKey(c) === currentKey;
    const speaker =
      c.destination.kind === "private" &&
      c.destination.userId === source.senderId;
    const byMention =
      c.destination.kind === "private" && mentioned.has(c.destination.userId);
    if (
      c.destination.kind !== "group" &&
      !current &&
      !speaker &&
      !byMention &&
      !(c.name.length > 0 && texts.includes(c.name))
    )
      continue;
    if (resolution.targets.length >= 100) {
      resolution.status = "unavailable";
      resolution.targets = [];
      routes.clear();
      break;
    }
    const name = c.name.slice(0, 100);
    if (byMention && c.destination.kind === "private") {
      const accountId = c.destination.userId;
      const person = background.participants.find(
        (p) => p.accountId === accountId,
      );
      if (person && !person.name) person.name = name;
    }
    const byName = !current && !speaker && !byMention;
    const status = !allowlist.allowsDestination(c.platform, c.destination)
      ? "unauthorized"
      : speaker && latest.identity.status !== "complete"
        ? "unrecognized"
        : byName && names.get(JSON.stringify([c.destination.kind, name]))! > 1
          ? "ambiguous"
          : "resolved";
    const reference = randomUUID();
    resolution.targets.push({
      kind: c.destination.kind,
      name,
      ...(status === "resolved" && c.destination.kind === "group" && c.groupSize
        ? { groupSize: c.groupSize }
        : {}),
      relation: current
        ? "current"
        : speaker
          ? "speaker"
          : byMention || (c.name.length > 0 && texts.includes(c.name))
            ? "mentioned"
            : "available",
      status,
      reference: status === "resolved" ? reference : null,
    });
    if (status === "resolved")
      routes.set(reference, {
        target: structuredClone(c),
        generation: snapshot.generation,
        observedSelfId: snapshot.selfId,
        ...(byName ? { matchedName: c.name } : {}),
        expires: now.getTime() + 300000,
      });
  }

  return result;
}
