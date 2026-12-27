/**
 * Web 端核心 HTTP 客户端与共享认证传输层，封装 Bearer 鉴权、取消后忽略迟到 401 通知、统一错误处理与 DTO 校验。
 * 承载 Profile Registry、配置应用、Web 私聊、模型指标、持续活动与只读检视接口；其余子领域客户端复用本文件的认证传输。
 */
import {
  modelRequestMetricsSchema,
  type ModelMetricsWindow,
  type ModelRequestMetrics,
  continuityViewSchema,
  personContinuitySchema,
  activitySchema,
  z,
} from "@kaguya/schema";

const continuousViewResponse = z.object({
  view: continuityViewSchema.nullable(),
  scope: z.string(),
  scopes: z.array(z.string()),
});
export async function getPersonContinuity(
  config: GatewayConfig,
  personId: string,
  scope: string,
  signal: AbortSignal,
) {
  const response = await requestAuthenticatedJson(
    config,
    `/api/v1/continuity/people/${encodeURIComponent(personId)}${scope ? `?${new URLSearchParams({ scope })}` : ""}`,
    { method: "GET", signal, cache: "no-store" },
    fetch,
  );
  if (!response.ok)
    throw new GatewayRequestError(
      "人物关系读取失败，请刷新重试",
      "person_continuity_read_failed",
      response.status,
    );
  return personContinuitySchema.parse(await response.json());
}
export async function getContinuousAgent(
  config: GatewayConfig,
  scope: string,
  signal: AbortSignal,
) {
  const response = await requestAuthenticatedJson(
    config,
    `/api/v1/continuity${scope ? `?${new URLSearchParams({ scope })}` : ""}`,
    { method: "GET", signal, cache: "no-store" },
    fetch,
  );
  if (!response.ok)
    throw new GatewayRequestError(
      "活动读取失败，请刷新重试",
      "continuity_read_failed",
      response.status,
    );
  return continuousViewResponse.parse(await readJson(response));
}
export async function controlActivity(
  config: GatewayConfig,
  id: string,
  input: {
    scope: string;
    operationId: string;
    expectedRevision: number;
    action: "pause" | "resume" | "abandon";
  },
) {
  const response = await requestAuthenticatedJson(
    config,
    `/api/v1/continuity/activities/${encodeURIComponent(id)}/control`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
    },
    fetch,
  );
  const body = await readJson(response);
  if (!response.ok)
    throw new GatewayRequestError(
      response.status === 409
        ? "活动已变化，或当前条件不允许此操作。请刷新后核对。"
        : "操作结果暂时未知。请先刷新核对，再重试原操作。",
      "continuity_control_failed",
      response.status,
    );
  return z.object({ activity: activitySchema }).parse(body).activity;
}

export const MAX_MESSAGE_LENGTH = 131_072;
export const GATEWAY_UNAUTHORIZED_EVENT = "kaguya:gateway-unauthorized";

export interface GatewayConfig {
  readonly token: string;
}

interface NapCatStatus {
  readonly revision: string;
  readonly enabled: boolean;
  readonly wsUrl?: string;
  readonly hasAccessToken: boolean;
  readonly selfId?: string;
  readonly reconnectMs: number;
}

interface NapCatSettingsInput {
  readonly revision: string;
  readonly enabled: boolean;
  readonly wsUrl: string;
  readonly accessToken: string;
  readonly selfId: string;
  readonly reconnectMs: number;
}

interface NapCatMutationResult {
  readonly status: NapCatStatus;
  readonly restartRequired: false;
  readonly application?: ConfigurationApplicationStatus;
}

interface SendMessageInput {
  readonly text: string;
  readonly conversationId?: string;
}

export interface ConversationMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly requestId?: string;
}

export interface ConversationCursor {
  readonly inbound?: string;
  readonly outbound?: string;
}

export interface ConversationMessages {
  readonly conversationId: string;
  readonly messages: readonly ConversationMessage[];
  readonly cursor: ConversationCursor;
  readonly hasMore: boolean;
}

interface DiscoverModelsInput {
  readonly baseUrl: string;
  readonly apiKey: string;
}

interface AcceptedMessage {
  readonly status: "accepted";
  readonly requestId: string;
}

export interface ProfileMetadata {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface JsonObject {
  readonly [key: string]: unknown;
}

interface UserConfigProfileProvider {
  readonly id: string;
  readonly type: string;
  readonly enabled: boolean;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly models: readonly string[];
  readonly settings: JsonObject;
}

interface ProfileModelTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly generation?: ModelGenerationOptions;
  readonly recommendedDurationMs?: number;
}

interface ProfileModelTiers {
  readonly light: ProfileModelTarget & { readonly groupModelId?: string };
  readonly heavy: ProfileModelTarget;
}

export interface UserConfigProfile {
  readonly id: string;
  readonly name: string;
  readonly inboundAllowlist: readonly string[];
  readonly outboundAllowlist: readonly string[];
  readonly identity: {
    readonly timeZone: string;
  };
  readonly ai: {
    readonly defaultProviderId?: string;
    readonly modelTiers?: ProfileModelTiers;
    readonly providers: readonly UserConfigProfileProvider[];
  };
  readonly review?: {
    readonly acknowledgedWarnings: readonly string[];
  };
}

interface ModelGenerationOptions {
  readonly timeoutMs?: number;
  readonly reasoning?:
    | "provider-default"
    | "none"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh";
}

export interface ConfigurationIssue {
  readonly id: string;
  readonly path: string;
  readonly message: string;
}

export interface ConfigurationWarning {
  readonly id: string;
  readonly path: string;
  readonly message: string;
}

export interface ConfigurationStatus {
  readonly status: "restart_required" | "ready" | "invalid" | "review_required";
  readonly selectedProfileId: string;
  readonly memoryInfrastructure?: MemoryInfrastructureSummary;
  readonly profiles: readonly ProfileMetadata[];
  readonly issues?: readonly ConfigurationIssue[];
  readonly warnings?: readonly ConfigurationWarning[];
}

export interface MemoryInfrastructureSummary {
  readonly enabled: boolean;
  readonly databaseMode: "managed" | "external" | "unconfigured";
  readonly engine: "PostgreSQL 17";
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly storageKind: "docker-volume" | "external" | "unconfigured";
  readonly storageLocation?: string;
}

export interface ProfileRegistryMetadata {
  readonly selectedProfileId: string;
  readonly profiles: readonly ProfileMetadata[];
}

export interface ProfileReadiness {
  readonly status: string;
  readonly issues?: readonly ConfigurationIssue[];
  readonly warnings?: readonly ConfigurationWarning[];
}
interface ProfileReadResult {
  readonly readiness?: ProfileReadiness;
  readonly profile: UserConfigProfile;
}

interface ProfileMutationResult {
  readonly profile: UserConfigProfile;
  readonly restartRequired: boolean;
  readonly application?: ConfigurationApplicationStatus;
}

interface CreateProfileInput {
  readonly name: string;
}

export interface ReplaceProfileInput {
  readonly name: string;
  readonly inboundAllowlist: readonly string[];
  readonly outboundAllowlist: readonly string[];
  readonly identity: UserConfigProfile["identity"];
  readonly acknowledgedWarnings: readonly string[];
  readonly ai: {
    readonly defaultProviderId: string;
    readonly modelTiers: ProfileModelTiers;
    readonly providers: readonly UserConfigProfileProvider[];
  };
}

export type ProfileReplacementInput = ReplaceProfileInput;

export class GatewayRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly requestId?: string,
    readonly fieldErrors: readonly { path: string; message: string }[] = [],
  ) {
    super(message);
    this.name = "GatewayRequestError";
  }
}

export async function getNapCatStatus(
  config: GatewayConfig,
  fetchImplementation: typeof fetch = fetch,
): Promise<NapCatStatus> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/napcat",
    { method: "GET" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isNapCatStatusResponse(payload)) {
    throw new GatewayRequestError(
      `无法读取 NapCat 配置（HTTP ${response.status}）`,
      "napcat_status_failed",
      response.status,
    );
  }
  return payload.data;
}

export async function saveNapCatSettings(
  config: GatewayConfig,
  input: NapCatSettingsInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<NapCatMutationResult> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/napcat",
    {
      method: "PUT",
      headers: jsonHeaders(requireToken(config)),
      body: JSON.stringify(input),
    },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isNapCatMutationResponse(payload)) {
    throw new GatewayRequestError(
      `无法保存 NapCat 配置（HTTP ${response.status}）`,
      "napcat_save_failed",
      response.status,
    );
  }
  return payload.data;
}

export async function discoverModels(
  config: GatewayConfig,
  input: DiscoverModelsInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<readonly string[]> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/models/discover",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isModelDiscoveryResponse(payload)) {
    const gatewayError = isErrorResponse(payload) ? payload.error : undefined;
    throw new GatewayRequestError(
      gatewayError?.message ?? `获取模型列表失败（HTTP ${response.status}）`,
      gatewayError?.code ?? "model_discovery_failed",
      response.status,
      gatewayError?.requestId,
    );
  }
  return payload.data.models;
}

export async function listProfiles(
  config: GatewayConfig,
  fetchImplementation: typeof fetch = fetch,
): Promise<ConfigurationStatus> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/profiles",
    { method: "GET" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isConfigurationStatusResponse(payload)) {
    throw new GatewayRequestError(
      `无法读取 Profile 集合（HTTP ${response.status}）`,
      "profile_registry_status_failed",
      response.status,
    );
  }
  return payload.data;
}

export async function createProfile(
  config: GatewayConfig,
  input: CreateProfileInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<ProfileMutationResult> {
  const token = requireToken(config);
  const response = await requestJson(
    "/api/v1/profiles",
    {
      method: "POST",
      headers: jsonHeaders(token),
      body: JSON.stringify(input),
    },
    fetchImplementation,
  );
  return readProfileMutationResult(response, "profile_create_failed");
}

export async function getProfile(
  config: GatewayConfig,
  profileId: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<ProfileReadResult> {
  const token = requireToken(config);
  const response = await requestJson(
    `/api/v1/profiles/${encodeURIComponent(profileId)}`,
    {
      method: "GET",
      headers: bearerHeaders(token),
    },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isProfileReadResultResponse(payload)) {
    throw new GatewayRequestError(
      `无法读取 Profile（HTTP ${response.status}）`,
      "profile_read_failed",
      response.status,
    );
  }
  return payload.data;
}

export async function replaceProfile(
  config: GatewayConfig,
  profileId: string,
  replacement: ReplaceProfileInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<ProfileMutationResult> {
  const token = requireToken(config);
  const response = await requestJson(
    `/api/v1/profiles/${encodeURIComponent(profileId)}`,
    {
      method: "PUT",
      headers: jsonHeaders(token),
      body: JSON.stringify(replacement),
    },
    fetchImplementation,
  );
  return readProfileMutationResult(response, "profile_replace_failed");
}

export async function selectProfile(
  config: GatewayConfig,
  profileId: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<ProfileMutationResult> {
  const token = requireToken(config);
  const response = await requestJson(
    "/api/v1/profiles/selection",
    {
      method: "PUT",
      headers: jsonHeaders(token),
      body: JSON.stringify({ selectedProfileId: profileId }),
    },
    fetchImplementation,
  );
  return readProfileMutationResult(response, "profile_select_failed");
}

export async function deleteProfile(
  config: GatewayConfig,
  profileId: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<void> {
  const token = requireToken(config);
  const response = await requestJson(
    `/api/v1/profiles/${encodeURIComponent(profileId)}`,
    {
      method: "DELETE",
      headers: bearerHeaders(token),
    },
    fetchImplementation,
  );
  if (response.status === 204) {
    return;
  }
  const payload = await readJson(response);
  if (!response.ok) {
    const gatewayError = isErrorResponse(payload) ? payload.error : undefined;
    throw new GatewayRequestError(
      gatewayError?.message ?? `删除 Profile 失败（HTTP ${response.status}）`,
      gatewayError?.code ?? "profile_delete_failed",
      response.status,
      gatewayError?.requestId,
    );
  }
  throw new GatewayRequestError(
    "服务返回了无法识别的删除响应",
    "invalid_response",
    response.status,
  );
}

export async function checkGatewayHealth(
  fetchImplementation: typeof fetch = fetch,
): Promise<void> {
  const response = await requestJson(
    "/healthz",
    { method: "GET" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isRecord(payload) || payload.status !== "ok") {
    throw new GatewayRequestError(
      `服务健康检查失败（HTTP ${response.status}）`,
      "health_check_failed",
      response.status,
    );
  }
}

export async function sendMessage(
  config: GatewayConfig,
  input: SendMessageInput,
  fetchImplementation: typeof fetch = fetch,
  options: { readonly signal?: AbortSignal; readonly requestId?: string } = {},
): Promise<AcceptedMessage> {
  const token = requireToken(config);

  if (!input.text.trim()) {
    throw new GatewayRequestError("消息不能为空", "empty_message", 0);
  }
  if ([...input.text].length > MAX_MESSAGE_LENGTH) {
    throw new GatewayRequestError(
      "消息超过服务允许的长度",
      "message_too_long",
      0,
    );
  }

  const response = await requestJson(
    "/api/v1/messages",
    {
      method: "POST",
      headers: {
        ...jsonHeaders(token),
        "x-request-id": options.requestId ?? crypto.randomUUID(),
      },
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify({
        text: input.text,
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
      }),
    },
    fetchImplementation,
  );

  const payload = await readJson(response);
  if (!response.ok) {
    const gatewayError = isErrorResponse(payload) ? payload.error : undefined;
    throw new GatewayRequestError(
      gatewayError?.message ?? `服务请求失败（HTTP ${response.status}）`,
      gatewayError?.code ?? "gateway_error",
      response.status,
      gatewayError?.requestId,
    );
  }
  if (!isAcceptedMessageResponse(payload)) {
    throw new GatewayRequestError(
      "服务返回了无法识别的响应",
      "invalid_response",
      response.status,
    );
  }
  return payload.data;
}

export async function getConversationMessages(
  config: GatewayConfig,
  input: {
    readonly conversationId: string;
    readonly cursor?: ConversationCursor;
  },
  signal: AbortSignal,
  fetchImplementation: typeof fetch = fetch,
): Promise<ConversationMessages> {
  const query = new URLSearchParams({ conversationId: input.conversationId });
  if (input.cursor?.inbound) query.set("afterInbound", input.cursor.inbound);
  if (input.cursor?.outbound) query.set("afterOutbound", input.cursor.outbound);
  const response = await requestAuthenticatedJson(
    config,
    `/api/v1/messages?${query}`,
    { method: "GET", signal, cache: "no-store" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok) {
    const gatewayError = isErrorResponse(payload) ? payload.error : undefined;
    throw new GatewayRequestError(
      gatewayError?.message ?? `无法读取对话（HTTP ${response.status}）`,
      gatewayError?.code ?? "chat_history_failed",
      response.status,
      gatewayError?.requestId,
    );
  }
  if (
    !isRecord(payload) ||
    !isRecord(payload.data) ||
    payload.data.conversationId !== input.conversationId ||
    !Array.isArray(payload.data.messages) ||
    !payload.data.messages.every(isConversationMessage) ||
    !isRecord(payload.data.cursor) ||
    ![payload.data.cursor.inbound, payload.data.cursor.outbound].every(
      (value) =>
        value === undefined || (typeof value === "string" && value.length > 0),
    ) ||
    typeof payload.data.hasMore !== "boolean"
  ) {
    throw new GatewayRequestError(
      "服务返回了无法识别的对话",
      "invalid_response",
      response.status,
    );
  }
  return payload.data as unknown as ConversationMessages;
}

function isConversationMessage(value: unknown): value is ConversationMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.text === "string" &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    (value.requestId === undefined || typeof value.requestId === "string")
  );
}

async function readProfileMutationResult(
  response: Response,
  failureCode: string,
): Promise<ProfileMutationResult> {
  const payload = await readJson(response);
  if (!response.ok || !isProfileMutationResultResponse(payload)) {
    const gatewayError = isErrorResponse(payload) ? payload.error : undefined;
    throw new GatewayRequestError(
      gatewayError?.message ??
        `Profile mutation failed（HTTP ${response.status}）`,
      gatewayError?.code ?? failureCode,
      response.status,
      gatewayError?.requestId,
      readFieldErrors(payload),
    );
  }
  return payload.data;
}

async function requestAuthenticatedJson(
  config: GatewayConfig,
  path: string,
  init: RequestInit,
  fetchImplementation: typeof fetch,
): Promise<Response> {
  return requestJson(
    path,
    withBearer(requireToken(config), init),
    fetchImplementation,
  );
}

export function requestAuthenticated(
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return requestResponse(path, withBearer(token, init, "Authorization"), fetch);
}

function withBearer(
  token: string,
  init: RequestInit,
  header?: string,
): RequestInit {
  return {
    ...init,
    headers: { ...init.headers, ...bearerHeaders(token, header) },
  };
}

async function requestJson(
  path: string,
  init: RequestInit,
  fetchImplementation: typeof fetch,
): Promise<Response> {
  try {
    return await requestResponse(path, init, fetchImplementation);
  } catch (error) {
    throw new GatewayRequestError(
      error instanceof Error && error.name === "AbortError"
        ? "服务请求已取消"
        : "无法连接到 Kaguya 服务",
      "network_error",
      0,
    );
  }
}

async function requestResponse(
  path: string,
  init: RequestInit,
  fetchImplementation: typeof fetch,
): Promise<Response> {
  const response = await fetchImplementation(path, init);
  // An obsolete request can resolve even after its signal has been aborted.
  if (init.signal?.aborted)
    throw new DOMException("Request aborted", "AbortError");
  if (response.status === 401 && hasAuthorizationHeader(init.headers)) {
    globalThis.window?.dispatchEvent(new Event(GATEWAY_UNAUTHORIZED_EVENT));
  }
  return response;
}

export function readErrorCode(payload: unknown): string | undefined {
  return isRecord(payload) &&
    isRecord(payload.error) &&
    typeof payload.error.code === "string"
    ? payload.error.code
    : undefined;
}

function hasAuthorizationHeader(headers: HeadersInit | undefined): boolean {
  return headers !== undefined && new Headers(headers).has("authorization");
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function requireToken(config: GatewayConfig): string {
  const token = config.token.trim();
  if (!token) {
    throw new GatewayRequestError("请输入服务访问令牌", "missing_token", 0);
  }
  return token;
}

function bearerHeaders(
  token: string,
  name = "authorization",
): Record<string, string> {
  return {
    [name]: `Bearer ${token}`,
  };
}

function jsonHeaders(token: string): Record<string, string> {
  return {
    ...bearerHeaders(token),
    "content-type": "application/json",
  };
}

function isAcceptedMessageResponse(
  value: unknown,
): value is { data: AcceptedMessage } {
  if (!isRecord(value) || !isRecord(value.data)) {
    return false;
  }
  return (
    value.data.status === "accepted" && typeof value.data.requestId === "string"
  );
}

function isNapCatStatusResponse(
  value: unknown,
): value is { data: NapCatStatus } {
  return isRecord(value) && isRecord(value.data) && isNapCatStatus(value.data);
}

function isNapCatMutationResponse(
  value: unknown,
): value is { data: NapCatMutationResult } {
  return (
    isRecord(value) &&
    isRecord(value.data) &&
    (value.data.application === undefined ||
      isApplicationStatus(value.data.application)) &&
    value.data.restartRequired === false &&
    isNapCatStatus(value.data.status)
  );
}

function isNapCatStatus(value: unknown): value is NapCatStatus {
  if (!isRecord(value)) return false;
  return (
    typeof value.enabled === "boolean" &&
    typeof value.revision === "string" &&
    typeof value.hasAccessToken === "boolean" &&
    typeof value.reconnectMs === "number" &&
    (value.wsUrl === undefined || typeof value.wsUrl === "string") &&
    (value.selfId === undefined || typeof value.selfId === "string")
  );
}

function isConfigurationStatusResponse(
  value: unknown,
): value is { data: ConfigurationStatus } {
  if (!isRecord(value) || !isRecord(value.data)) {
    return false;
  }
  const status = value.data.status;
  if (
    !["restart_required", "ready", "invalid", "review_required"].includes(
      String(status),
    )
  ) {
    return false;
  }
  return (
    typeof value.data.selectedProfileId === "string" &&
    (value.data.memoryInfrastructure === undefined ||
      isMemoryInfrastructureSummary(value.data.memoryInfrastructure)) &&
    isProfileMetadataArray(value.data.profiles) &&
    isOptionalConfigurationIssueArray(value.data.issues) &&
    isOptionalConfigurationIssueArray(value.data.warnings)
  );
}

function isMemoryInfrastructureSummary(
  value: unknown,
): value is MemoryInfrastructureSummary {
  return (
    isRecord(value) &&
    typeof value.enabled === "boolean" &&
    ["managed", "external", "unconfigured"].includes(
      String(value.databaseMode),
    ) &&
    value.engine === "PostgreSQL 17" &&
    ["docker-volume", "external", "unconfigured"].includes(
      String(value.storageKind),
    ) &&
    (value.host === undefined || typeof value.host === "string") &&
    (value.port === undefined ||
      (typeof value.port === "number" && Number.isInteger(value.port))) &&
    (value.database === undefined || typeof value.database === "string") &&
    (value.storageLocation === undefined ||
      typeof value.storageLocation === "string")
  );
}

function isProfileReadResultResponse(
  value: unknown,
): value is { data: ProfileReadResult } {
  return (
    isRecord(value) &&
    isRecord(value.data) &&
    isUserConfigProfile(value.data.profile) &&
    (value.data.readiness === undefined ||
      (isRecord(value.data.readiness) &&
        typeof value.data.readiness.status === "string" &&
        isOptionalConfigurationIssueArray(value.data.readiness.issues) &&
        isOptionalConfigurationIssueArray(value.data.readiness.warnings)))
  );
}

function isProfileMutationResultResponse(
  value: unknown,
): value is { data: ProfileMutationResult } {
  return (
    isRecord(value) &&
    isRecord(value.data) &&
    isUserConfigProfile(value.data.profile) &&
    (value.data.application === undefined ||
      isApplicationStatus(value.data.application)) &&
    typeof value.data.restartRequired === "boolean"
  );
}

function isProfileMetadataArray(
  value: unknown,
): value is readonly ProfileMetadata[] {
  return Array.isArray(value) && value.every(isProfileMetadata);
}

function isProfileMetadata(value: unknown): value is ProfileMetadata {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isProfileIdentity(
  value: unknown,
): value is UserConfigProfile["identity"] {
  return isRecord(value) && typeof value.timeZone === "string";
}

function isOptionalConfigurationIssueArray(
  value: unknown,
): value is readonly ConfigurationIssue[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every(isConfigurationIssue))
  );
}

function isConfigurationIssue(value: unknown): value is ConfigurationIssue {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.path === "string" &&
    typeof value.message === "string"
  );
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isUserConfigProfile(value: unknown): value is UserConfigProfile {
  return (
    isRecord(value) &&
    !("version" in value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    isProfileIdentity(value.identity) &&
    isStringArray(value.inboundAllowlist) &&
    isStringArray(value.outboundAllowlist) &&
    isProfileAi(value.ai) &&
    !("plugins" in value) &&
    !("runtime" in value) &&
    (value.review === undefined || isProfileReview(value.review))
  );
}

function isProfileAi(value: unknown): value is UserConfigProfile["ai"] {
  return (
    isRecord(value) &&
    isOptionalString(value.defaultProviderId) &&
    isOptionalModelTiers(value.modelTiers) &&
    isProfileProviderArray(value.providers)
  );
}

function isOptionalModelTiers(
  value: unknown,
): value is UserConfigProfile["ai"]["modelTiers"] | undefined {
  return value === undefined || isModelTiers(value);
}

function isModelTiers(value: unknown): boolean {
  return (
    isRecord(value) &&
    isRecord(value.light) &&
    (value.light.groupModelId === undefined ||
      typeof value.light.groupModelId === "string") &&
    isModelTierTarget(value.light) &&
    isModelTierTarget(value.heavy)
  );
}

function isModelTierTarget(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.providerId === "string" &&
    typeof value.modelId === "string" &&
    (value.generation === undefined ||
      isModelGenerationOptions(value.generation)) &&
    (value.recommendedDurationMs === undefined ||
      (typeof value.recommendedDurationMs === "number" &&
        Number.isInteger(value.recommendedDurationMs) &&
        value.recommendedDurationMs > 0))
  );
}

function isModelGenerationOptions(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.timeoutMs === undefined ||
      (typeof value.timeoutMs === "number" &&
        Number.isSafeInteger(value.timeoutMs) &&
        value.timeoutMs >= 1 &&
        value.timeoutMs <= 300_000)) &&
    (value.reasoning === undefined ||
      [
        "provider-default",
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
      ].includes(String(value.reasoning)))
  );
}

function isProfileProviderArray(
  value: unknown,
): value is readonly UserConfigProfileProvider[] {
  return Array.isArray(value) && value.every(isProfileProvider);
}

function isProfileProvider(value: unknown): value is UserConfigProfileProvider {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.type === "string" &&
    typeof value.enabled === "boolean" &&
    isOptionalString(value.baseUrl) &&
    isOptionalString(value.apiKey) &&
    isStringArray(value.models) &&
    isJsonObject(value.settings)
  );
}

function isProfileReview(value: unknown): boolean {
  return (
    isRecord(value) &&
    Array.isArray(value.acknowledgedWarnings) &&
    value.acknowledgedWarnings.every((warning) => typeof warning === "string")
  );
}

function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value) && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function readFieldErrors(
  payload: unknown,
): { path: string; message: string }[] {
  if (
    !isRecord(payload) ||
    !isRecord(payload.error) ||
    !Array.isArray(payload.error.fieldErrors)
  )
    return [];
  return payload.error.fieldErrors
    .slice(0, 40)
    .filter(
      (item): item is { path: string; message: string } =>
        isRecord(item) &&
        typeof item.path === "string" &&
        typeof item.message === "string",
    );
}
function isErrorResponse(value: unknown): value is {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
} {
  if (!isRecord(value) || !isRecord(value.error)) {
    return false;
  }
  return (
    typeof value.error.code === "string" &&
    typeof value.error.message === "string" &&
    typeof value.error.requestId === "string"
  );
}

function isModelDiscoveryResponse(value: unknown): value is {
  data: { models: readonly string[] };
} {
  return (
    isRecord(value) && isRecord(value.data) && isStringArray(value.data.models)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function getAdapterStatus(
  config: GatewayConfig,
  signal: AbortSignal,
  fetchImplementation: typeof fetch = fetch,
): Promise<import("./adapter-status.js").AdapterStatus> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/adapters/status",
    { method: "GET", signal },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isRecord(payload) || !isAdapterHostStatus(payload.data))
    throw new GatewayRequestError(
      "无法读取 Adapter 状态",
      "adapter_status_failed",
      response.status,
    );
  return payload.data;
}

export async function getModelRequestMetrics(
  config: GatewayConfig,
  window: ModelMetricsWindow,
  signal: AbortSignal,
  fetchImplementation: typeof fetch = fetch,
): Promise<ModelRequestMetrics> {
  const response = await requestAuthenticatedJson(
    config,
    `/api/v1/metrics/model-requests?window=${encodeURIComponent(window)}`,
    { method: "GET", signal, cache: "no-store" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok || !isRecord(payload))
    throw new GatewayRequestError(
      response.status === 503 ? "模型调用指标暂不可用" : "无法读取模型调用指标",
      "model_metrics_failed",
      response.status,
    );
  try {
    return modelRequestMetricsSchema.parse(payload.data);
  } catch {
    throw new GatewayRequestError(
      "模型调用指标格式无效",
      "invalid_model_metrics",
      response.status,
    );
  }
}
function isAdapterHostStatus(
  value: unknown,
): value is import("./adapter-status.js").AdapterStatus {
  const lifecycles = [
    "disabled",
    "starting",
    "running",
    "stopping",
    "stopped",
    "failed",
  ];
  const ingress = ["ready", "runtime_unavailable", "stopping"];
  return (
    isRecord(value) &&
    lifecycles.includes(String(value.adapterHostState)) &&
    isRecord(value.runtime) &&
    ingress.includes(String(value.runtime.ingress)) &&
    (value.runtime.reason === undefined ||
      [
        "configuration_not_ready",
        "database_unavailable",
        "runtime_start_failed",
      ].includes(String(value.runtime.reason))) &&
    Array.isArray(value.adapters) &&
    value.adapters.every(
      (a) =>
        isRecord(a) &&
        typeof a.adapterId === "string" &&
        typeof a.type === "string" &&
        typeof a.platform === "string" &&
        typeof a.enabled === "boolean" &&
        lifecycles.includes(String(a.lifecycle)) &&
        ingress.includes(String(a.ingress)) &&
        [
          "not_applicable",
          "connecting",
          "connected",
          "retrying",
          "disconnected",
        ].includes(String(a.connectivity)) &&
        typeof a.updatedAt === "string" &&
        Number.isFinite(Date.parse(a.updatedAt)) &&
        (a.attempt === undefined ||
          (typeof a.attempt === "number" &&
            Number.isInteger(a.attempt) &&
            a.attempt > 0)) &&
        (a.nextRetryAt === undefined ||
          (typeof a.nextRetryAt === "string" &&
            Number.isFinite(Date.parse(a.nextRetryAt)))) &&
        (a.errorType === undefined ||
          [
            "configuration_invalid",
            "connection_failed",
            "start_failed",
            "stop_failed",
          ].includes(String(a.errorType))),
    )
  );
}

/** 开发者只读请求；调用方必须提供 wire schema，禁止未校验 JSON 进入视图。 */
export async function getInspection<T>(
  config: GatewayConfig,
  path: string,
  schema: { parse(value: unknown): T },
  signal: AbortSignal,
  fetchImplementation: typeof fetch = fetch,
): Promise<T> {
  const response = await requestAuthenticatedJson(
    config,
    `/api/v1/inspection/${path}`,
    { method: "GET", signal, cache: "no-store" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok) {
    const error = isErrorResponse(payload) ? payload.error : undefined;
    throw new GatewayRequestError(
      error?.code === "inspection_unavailable"
        ? "Runtime 尚未就绪，暂时无法查看开发者数据"
        : `读取开发者数据失败（HTTP ${response.status}）`,
      error?.code ?? "inspection_failed",
      response.status,
    );
  }
  if (!isRecord(payload))
    throw new GatewayRequestError(
      "开发者数据格式无效",
      "invalid_inspection",
      response.status,
    );
  try {
    return schema.parse(payload.data);
  } catch {
    throw new GatewayRequestError(
      "开发者数据格式无效",
      "invalid_inspection",
      response.status,
    );
  }
}

export interface ConfigurationApplicationStatus {
  readonly state: "ready" | "pending" | "applying" | "degraded";
  readonly selectedProfileId: string;
  readonly selectedRevision: string;
  readonly appliedProfileId: string | null;
  readonly appliedRevision: string | null;
}
export interface ConfigurationApplyResult {
  readonly status: "applied" | "restart_required" | "failed";
  readonly application: ConfigurationApplicationStatus;
  readonly restartFields?: readonly string[];
  readonly errorCode?: string;
}
function isApplicationStatus(
  value: unknown,
): value is ConfigurationApplicationStatus {
  return (
    isRecord(value) &&
    ["ready", "pending", "applying", "degraded"].includes(
      String(value.state),
    ) &&
    typeof value.selectedProfileId === "string" &&
    typeof value.selectedRevision === "string" &&
    /^[a-f0-9]{64}$/u.test(value.selectedRevision) &&
    (value.appliedProfileId === null ||
      typeof value.appliedProfileId === "string") &&
    (value.appliedRevision === null ||
      (typeof value.appliedRevision === "string" &&
        /^[a-f0-9]{64}$/u.test(value.appliedRevision)))
  );
}
export async function getConfigurationApplication(
  config: GatewayConfig,
  fetchImplementation: typeof fetch = fetch,
): Promise<ConfigurationApplicationStatus> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/configuration/status",
    { method: "GET" },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (
    !response.ok ||
    !isRecord(payload) ||
    !isApplicationStatus(payload.data)
  ) {
    throw new GatewayRequestError(
      "无法读取配置生效状态，请检查配置文件后重试。",
      "configuration_status_failed",
      response.status,
    );
  }
  return payload.data;
}
export async function applyConfiguration(
  config: GatewayConfig,
  snapshot: ConfigurationApplicationStatus,
  fetchImplementation: typeof fetch = fetch,
): Promise<ConfigurationApplyResult> {
  const response = await requestAuthenticatedJson(
    config,
    "/api/v1/configuration/apply",
    {
      method: "POST",
      headers: jsonHeaders(requireToken(config)),
      body: JSON.stringify({
        selectedProfileId: snapshot.selectedProfileId,
        revision: snapshot.selectedRevision,
      }),
    },
    fetchImplementation,
  );
  const payload = await readJson(response);
  if (!response.ok)
    throw new GatewayRequestError(
      response.status === 409
        ? "配置已被其他操作修改或正在应用。请检查当前配置后重试。"
        : "无法应用配置，请检查服务状态后重试。",
      "configuration_apply_failed",
      response.status,
    );
  if (
    !isRecord(payload) ||
    !isRecord(payload.data) ||
    !["applied", "restart_required", "failed"].includes(
      String(payload.data.status),
    ) ||
    !isApplicationStatus(payload.data.application) ||
    (payload.data.restartFields !== undefined &&
      !isStringArray(payload.data.restartFields)) ||
    (payload.data.errorCode !== undefined &&
      typeof payload.data.errorCode !== "string")
  ) {
    throw new GatewayRequestError(
      "配置应用响应无效，请重新检查生效状态。",
      "configuration_apply_invalid",
      response.status,
    );
  }
  return payload.data as unknown as ConfigurationApplyResult;
}
export function configurationApplyMessage(
  result: ConfigurationApplyResult,
): string {
  if (result.status === "applied") return "当前配置已生效，无需重启。";
  if (result.status === "restart_required")
    return "进程级配置发生变化，需要重启 Kaguya。";
  if (result.errorCode === "invalid_configuration")
    return "配置已保存但未应用，请检查模型、平台与模块配置；原有运行实例保持不变。";
  if (result.errorCode === "shutdown_failed")
    return "旧实例未能安全关闭，已暂停消息入口。请重启 Kaguya。";
  if (result.application.appliedRevision !== null)
    return "新配置应用失败，已恢复原配置运行。请检查后重试。";
  return "配置已保存，但 Runtime 暂不可用。请检查数据库或服务日志后重试应用。";
}
