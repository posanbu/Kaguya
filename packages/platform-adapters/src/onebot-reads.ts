/**
 * OneBot 查询命令、归属校验与响应裁剪。绝不把读到的历史当作新入站消息。
 */
import type { ConversationScope } from "@kaguya/schema";
import type {
  ConversationQuery,
  ConversationMessage,
  ConversationPage,
} from "./conversation.js";
import { normalizeOneBotCaptureContent, senderFor } from "./onebot.js";

type Request = (
  action: string,
  params: Record<string, string | number | boolean>,
) => Promise<unknown>;
function row(x: unknown): Record<string, unknown> {
  if (x === null || typeof x !== "object" || Array.isArray(x))
    throw Error("malformed");
  return x as Record<string, unknown>;
}
function id(x: unknown) {
  if (typeof x === "number" && !Number.isSafeInteger(x))
    throw Error("malformed");
  if (
    (typeof x !== "string" && typeof x !== "number") ||
    !/^-?\d{1,20}$/u.test(String(x))
  )
    throw Error("malformed");
  return String(x);
}
function requireMatch(ok: boolean) {
  if (!ok) throw Error("scope");
}
function projectSender(
  sender: Record<string, unknown>,
  user: string,
  kind: "group" | "private",
) {
  const result = senderFor(sender, user, kind);
  return {
    userId: user,
    ...(result.nickname ? { nickname: result.nickname.slice(0, 100) } : {}),
    ...(kind === "group" && result.card
      ? { card: result.card.slice(0, 100) }
      : {}),
    ...(result.groupRole ? { groupRole: result.groupRole } : {}),
  };
}
function message(
  scope: ConversationScope,
  value: unknown,
  expected?: string,
): ConversationMessage {
  const r = row(value),
    d = scope.destination;
  requireMatch(
    r.message_type === d.kind &&
      (r.self_id === undefined || String(r.self_id) === scope.selfId),
  );
  const sender = row(r.sender);
  const user = id(sender.user_id ?? r.user_id);
  requireMatch(r.user_id === undefined || String(r.user_id) === user);
  if (d.kind === "group") requireMatch(String(r.group_id) === d.groupId);
  else
    requireMatch(
      r.group_id === undefined &&
        ((user === d.userId &&
          (r.target_id === undefined ||
            String(r.target_id) === scope.selfId)) ||
          (user === scope.selfId && String(r.target_id) === d.userId)),
    );
  const platformMessageId = id(r.message_id);
  if (expected !== undefined) requireMatch(expected === platformMessageId);
  const content = normalizeOneBotCaptureContent(r.message);
  if (!content || typeof r.time !== "number" || !Number.isSafeInteger(r.time))
    throw Error("malformed");
  return {
    kind: "message",
    platformMessageId,
    text: content.text.slice(0, 4000),
    ...(content.text.length > 4000 ? { truncated: true } : {}),
    sender: projectSender(sender, user, d.kind),
    occurredAt: new Date(r.time * 1000).toISOString(),
  };
}

function pageSize(limit: number) {
  requireMatch(Number.isSafeInteger(limit) && limit >= 1 && limit <= 20);
}
function sequence(value: unknown) {
  const s = String(value);
  return /^[1-9]\d{0,19}$/u.test(s) &&
    (typeof value === "string" || Number.isSafeInteger(value))
    ? s
    : undefined;
}
async function history(
  scope: ConversationScope,
  query: Extract<ConversationQuery, { kind: "history" }>,
  request: Request,
): Promise<ConversationPage> {
  const d = scope.destination,
    { limit, cursor } = query;
  pageSize(limit);
  requireMatch(cursor === undefined || sequence(cursor) === cursor);
  const response = row(
    await request(
      d.kind === "group" ? "get_group_msg_history" : "get_friend_msg_history",
      {
        ...(d.kind === "group"
          ? { group_id: d.groupId }
          : { user_id: d.userId }),
        ...(cursor ? { message_seq: cursor } : {}),
        count: limit + 1,
        reverse_order: false,
      },
    ),
  );
  if (!Array.isArray(response.messages)) throw Error("malformed");
  const entries = new Map<
    string,
    { item: ConversationMessage; seq: string | undefined }
  >();
  let partial = response.messages.length > limit + 1;
  for (const raw of response.messages.slice(0, limit + 1)) {
    const item = message(scope, raw);
    const seq = sequence(row(raw).message_seq);
    if (!seq || item.truncated) partial = true;
    if (cursor && (!seq || BigInt(seq) >= BigInt(cursor))) {
      if (seq !== cursor) partial = true;
      continue;
    }
    if (entries.has(item.platformMessageId)) partial = true;
    else entries.set(item.platformMessageId, { item, seq });
  }
  const page = [...entries.values()]
    .sort((a, b) =>
      a.seq && b.seq
        ? Number(BigInt(b.seq) - BigInt(a.seq))
        : b.item.occurredAt.localeCompare(a.item.occurredAt),
    )
    .slice(0, limit);
  // 群历史的序号不连续只能证明覆盖有缺口。好友序号无需连续。
  if (
    d.kind === "group" &&
    page.some(({ seq }, i) => {
      const newer = i === 0 ? cursor : page[i - 1]?.seq;
      return newer && seq && BigInt(newer) - BigInt(seq) !== 1n;
    })
  )
    partial = true;
  const next =
    response.messages.length >= limit + 1 ? page.at(-1)?.seq : undefined;
  if (response.messages.length >= limit + 1 && !next) partial = true;
  return {
    status: partial ? "partial" : "ok",
    items: page.map((v) => v.item),
    ...(next ? { next } : {}),
  };
}

async function directory(
  scope: ConversationScope,
  query: Extract<
    ConversationQuery,
    { kind: "conversation" | "member" | "members" }
  >,
  request: Request,
): Promise<ConversationPage> {
  const d = scope.destination;
  if (d.kind !== "group") return { status: "unsupported", items: [] };
  const group_id = d.groupId;
  const verify = (value: unknown) => {
    const r = row(value);
    requireMatch(
      String(r.group_id) === group_id &&
        (r.self_id === undefined || String(r.self_id) === scope.selfId),
    );
    return r;
  };
  if (query.kind === "conversation") {
    const r = verify(await request("get_group_info", { group_id }));
    if (typeof r.group_name !== "string") throw Error("malformed");
    const n = r.member_count;
    return {
      status: "ok",
      items: [
        {
          kind: "conversation",
          name: r.group_name.slice(0, 100),
          ...(typeof n === "number" && Number.isSafeInteger(n) && n > 0
            ? { memberCount: n }
            : {}),
        },
      ],
    };
  }
  if (query.kind === "member") {
    const user_id = id(query.userId);
    const r = verify(
      await request("get_group_member_info", { group_id, user_id }),
    );
    requireMatch(id(r.user_id) === user_id);
    return {
      status: "ok",
      items: [{ kind: "member", sender: projectSender(r, user_id, "group") }],
    };
  }
  pageSize(query.limit);
  const rows = await request("get_group_member_list", { group_id });
  if (!Array.isArray(rows)) throw Error("malformed");
  return {
    status: rows.length > query.limit ? "partial" : "ok",
    items: rows.slice(0, query.limit).map((value) => {
      const r = verify(value);
      return {
        kind: "member",
        sender: projectSender(r, id(r.user_id), "group"),
      };
    }),
  };
}

async function forward(
  parent: unknown,
  limit: number,
  request: Request,
): Promise<ConversationPage> {
  const segments = row(parent).message;
  const ids = Array.isArray(segments)
    ? segments.filter((s) => s?.type === "forward").map((s) => s.data?.id)
    : [];
  const value = ids[0];
  if (
    ids.length !== 1 ||
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 512
  )
    return { status: "unsupported", items: [] };
  const r = row(await request("get_forward_msg", { id: value }));
  const nodes = r.messages ?? r.message;
  if (!Array.isArray(nodes)) throw Error("malformed");
  let partial = nodes.length > limit;
  const items = nodes.slice(0, limit).map((value) => {
    const node = row(value);
    const data = node.type === "node" ? row(node.data) : node;
    const sender = data.sender ? row(data.sender) : {};
    const name = data.name ?? sender.nickname;
    const normalized = normalizeOneBotCaptureContent(
      data.content ?? data.message,
    );
    if (!normalized) throw Error("malformed");
    if (
      normalized.mediaTypes.includes("forward") ||
      normalized.text.length > 4000
    )
      partial = true;
    return {
      kind: "forward" as const,
      name: typeof name === "string" ? name.slice(0, 100) : "",
      text: normalized.text.slice(0, 4000),
    };
  });
  return { status: partial ? "partial" : "ok", items };
}

export async function readOneBotConversation(
  scope: ConversationScope,
  query: ConversationQuery,
  request: Request,
  signal: AbortSignal,
): Promise<ConversationPage> {
  try {
    signal.throwIfAborted();
    if (query.kind === "history") {
      const page = await history(scope, query, request);
      signal.throwIfAborted();
      return page;
    }
    if (
      query.kind === "conversation" ||
      query.kind === "member" ||
      query.kind === "members"
    ) {
      const page = await directory(scope, query, request);
      signal.throwIfAborted();
      return page;
    }
    if (query.kind === "forward") pageSize(query.limit);
    const original = id(query.platformMessageId);
    if (!Number.isSafeInteger(Number(original))) throw Error("malformed");
    const result = await request("get_msg", { message_id: Number(original) });
    signal.throwIfAborted();
    const item = message(scope, result, original);
    if (query.kind === "forward") {
      const page = await forward(result, query.limit, request);
      signal.throwIfAborted();
      return page;
    }
    return { status: item.truncated ? "partial" : "ok", items: [item] };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    return {
      status: signal.aborted
        ? "cancelled"
        : reason === "scope"
          ? "denied"
          : reason === "unsupported"
            ? "unsupported"
            : "failed",
      items: [],
    };
  }
}
