/**
 * Profile 表单与完整替换请求之间的纯函数转换层，负责双向白名单、模型配置与秒/毫秒超时的表单映射。
 * 生成替换体时深拷贝并原样保留表单未展示的 provider、凭据及隐藏字段，不原地修改输入对象。
 */
import type { ReplaceProfileInput, UserConfigProfile } from "./api.js";

const DEFAULT_PROVIDER_ID = "default-provider";
const OPENAI_COMPATIBLE_PROVIDER_TYPE = "openai-compatible";

interface MutableProfile {
  name: string;
  identity: {
    timeZone: string;
  };
  inboundAllowlist: string[];
  outboundAllowlist: string[];
  ai: {
    defaultProviderId?: string;
    modelTiers?: {
      light: {
        providerId: string;
        modelId: string;
        groupModelId?: string;
        generation?: MutableGenerationOptions;
        recommendedDurationMs?: number;
      };
      heavy: {
        providerId: string;
        modelId: string;
        generation?: MutableGenerationOptions;
        recommendedDurationMs?: number;
      };
    };
    providers: MutableProvider[];
  };
  review?: {
    acknowledgedWarnings: string[];
  };
}

interface MutableGenerationOptions {
  timeoutMs?: number;
  reasoning?:
    | "provider-default"
    | "none"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh";
}

interface MutableProvider {
  id: string;
  type: string;
  enabled: boolean;
  baseUrl?: string;
  apiKey?: string;
  models: string[];
  settings: Record<string, unknown>;
}

export interface ProfileEditorFields {
  readonly name: string;
  readonly agentTimeZone: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly lightModel: string;
  readonly groupLightModel: string;
  readonly lightTimeoutSeconds: string;
  readonly heavyTimeoutSeconds: string;
  readonly heavyModel: string;
  readonly lightThinkingEnabled: boolean;
  readonly lightReasoningEffort: string;
  readonly lightRecommendedDurationMs: string;
  readonly heavyThinkingEnabled: boolean;
  readonly heavyReasoningEffort: string;
  readonly heavyRecommendedDurationMs: string;
  readonly inboundAllowlistText: string;
  readonly outboundAllowlistText: string;
}

export function profileToEditorFields(
  profile: UserConfigProfile,
): ProfileEditorFields {
  const provider = findEditableProvider(profile);
  return {
    name: profile.name,
    agentTimeZone: profile.identity.timeZone,
    baseUrl: provider?.baseUrl ?? "",
    apiKey: provider?.apiKey ?? "",
    lightModel:
      profile.ai.modelTiers?.light.modelId ?? provider?.models[0] ?? "",
    groupLightModel: profile.ai.modelTiers?.light.groupModelId ?? "",
    heavyModel:
      profile.ai.modelTiers?.heavy.modelId ??
      provider?.models[1] ??
      provider?.models[0] ??
      "",
    lightTimeoutSeconds: String(
      (profile.ai.modelTiers?.light.generation?.timeoutMs ?? 300_000) / 1000,
    ),
    heavyTimeoutSeconds: String(
      (profile.ai.modelTiers?.heavy.generation?.timeoutMs ?? 300_000) / 1000,
    ),
    lightThinkingEnabled:
      profile.ai.modelTiers?.light.generation?.reasoning !== "none",
    lightReasoningEffort: reasoningEffort(
      profile.ai.modelTiers?.light.generation?.reasoning,
    ),
    lightRecommendedDurationMs: optionalNumberText(
      profile.ai.modelTiers?.light.recommendedDurationMs ?? 2_000,
    ),
    heavyThinkingEnabled:
      profile.ai.modelTiers?.heavy.generation?.reasoning !== "none",
    heavyReasoningEffort: reasoningEffort(
      profile.ai.modelTiers?.heavy.generation?.reasoning,
    ),
    heavyRecommendedDurationMs: optionalNumberText(
      profile.ai.modelTiers?.heavy.recommendedDurationMs ?? 5_000,
    ),
    inboundAllowlistText: profile.inboundAllowlist.join("\n"),
    outboundAllowlistText: profile.outboundAllowlist.join("\n"),
  };
}

export function mergeProfileEditorFields(
  profile: UserConfigProfile,
  fields: ProfileEditorFields,
): ReplaceProfileInput {
  const next = structuredClone(profile) as unknown as MutableProfile;
  const provider = ensureEditableProvider(next, fields);

  next.name = fields.name;
  next.identity = {
    timeZone: fields.agentTimeZone.trim(),
  };
  next.inboundAllowlist = fields.inboundAllowlistText
    .split(/\r?\n/u)
    .map((rule) => rule.trim())
    .filter(Boolean);
  next.outboundAllowlist = fields.outboundAllowlistText
    .split(/\r?\n/u)
    .map((rule) => rule.trim())
    .filter(Boolean);
  provider.baseUrl = fields.baseUrl;
  provider.apiKey = fields.apiKey;
  provider.models = [fields.lightModel, fields.heavyModel];
  const groupModelId = fields.groupLightModel.trim();
  if (groupModelId && !provider.models.includes(groupModelId))
    provider.models.push(groupModelId);
  next.ai.defaultProviderId = provider.id;
  next.ai.modelTiers = {
    light: {
      providerId: provider.id,
      modelId: fields.lightModel,
      ...(groupModelId ? { groupModelId } : {}),
      ...tierOptions(fields, "light"),
    },
    heavy: {
      providerId: provider.id,
      modelId: fields.heavyModel,
      ...tierOptions(fields, "heavy"),
    },
  };

  return {
    name: next.name,
    inboundAllowlist: next.inboundAllowlist,
    outboundAllowlist: next.outboundAllowlist,
    identity: next.identity,
    acknowledgedWarnings: computeAcknowledgedWarnings(next),
    ai: next.ai as ReplaceProfileInput["ai"],
  };
}

function optionalNumberText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

function optionalPositiveInteger(value: string): number | undefined {
  const normalized = value.trim();
  if (normalized.length === 0) return undefined;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function reasoningEffort(value: string | undefined): string {
  return value === undefined || value === "none" ? "provider-default" : value;
}

function tierOptions(
  fields: ProfileEditorFields,
  tier: "light" | "heavy",
): Partial<
  Pick<
    NonNullable<MutableProfile["ai"]["modelTiers"]>["light"],
    "generation" | "recommendedDurationMs"
  >
> {
  const prefix = tier === "light" ? "light" : "heavy";
  const thinkingEnabled = fields[`${prefix}ThinkingEnabled`];
  const reasoningEffort = fields[`${prefix}ReasoningEffort`];
  const recommendedDurationMs = optionalPositiveInteger(
    fields[`${prefix}RecommendedDurationMs`],
  );
  const timeoutText = fields[`${prefix}TimeoutSeconds`].trim();
  const timeoutMs =
    timeoutText === "" ? undefined : Math.round(Number(timeoutText) * 1000);
  if (
    timeoutMs !== undefined &&
    (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/u.test(timeoutText) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 300_000)
  ) {
    throw new Error("模型超时必须在 0.001–300 秒之间，最多保留三位小数。");
  }
  const generation: MutableGenerationOptions = {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(!thinkingEnabled
      ? { reasoning: "none" as const }
      : reasoningEffort !== "provider-default" && isReasoning(reasoningEffort)
        ? { reasoning: reasoningEffort }
        : {}),
  };
  return {
    ...(Object.keys(generation).length === 0 ? {} : { generation }),
    ...(recommendedDurationMs === undefined ? {} : { recommendedDurationMs }),
  };
}

function isReasoning(
  value: string,
): value is NonNullable<MutableGenerationOptions["reasoning"]> {
  return [
    "provider-default",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ].includes(value);
}

function findEditableProvider(profile: UserConfigProfile) {
  const preferredId = profile.ai.defaultProviderId;
  const preferredProvider = profile.ai.providers.find(
    (provider) =>
      provider.id === preferredId &&
      provider.type === OPENAI_COMPATIBLE_PROVIDER_TYPE,
  );
  if (preferredProvider !== undefined) {
    return preferredProvider;
  }
  return profile.ai.providers.find(
    (provider) => provider.type === OPENAI_COMPATIBLE_PROVIDER_TYPE,
  );
}

function ensureEditableProvider(
  profile: MutableProfile,
  fields: ProfileEditorFields,
) {
  const preferredIndex = profile.ai.providers.findIndex(
    (provider) =>
      provider.id === profile.ai.defaultProviderId &&
      provider.type === OPENAI_COMPATIBLE_PROVIDER_TYPE,
  );
  if (preferredIndex >= 0) {
    return profile.ai.providers[preferredIndex]!;
  }

  const fallbackIndex = profile.ai.providers.findIndex(
    (provider) => provider.type === OPENAI_COMPATIBLE_PROVIDER_TYPE,
  );
  if (fallbackIndex >= 0) {
    return profile.ai.providers[fallbackIndex]!;
  }

  const provider: MutableProvider = {
    id: DEFAULT_PROVIDER_ID,
    type: OPENAI_COMPATIBLE_PROVIDER_TYPE,
    enabled: true,
    baseUrl: fields.baseUrl,
    apiKey: fields.apiKey,
    models: [fields.lightModel, fields.heavyModel],
    settings: {},
  };
  profile.ai.providers.push(structuredClone(provider));
  return profile.ai.providers[profile.ai.providers.length - 1]!;
}

function computeAcknowledgedWarnings(profile: MutableProfile): string[] {
  const currentWarnings = deriveWarningIds(profile);
  const warnings = new Set<string>();
  for (const warningId of profile.review?.acknowledgedWarnings ?? []) {
    if (!currentWarnings.has(warningId)) {
      continue;
    }
    warnings.add(warningId);
  }
  return [...warnings];
}

function deriveWarningIds(profile: MutableProfile): Set<string> {
  const warnings = new Set<string>();
  for (const provider of profile.ai.providers) {
    if (!provider.enabled) {
      continue;
    }
    if (isMissingString(provider.baseUrl)) {
      warnings.add(`provider-base-url-missing:${provider.id}`);
    }
    if (isMissingString(provider.apiKey)) {
      warnings.add(`provider-api-key-missing:${provider.id}`);
    }
  }
  return warnings;
}

function isMissingString(value: string | undefined): boolean {
  return value === undefined || value.trim().length === 0;
}
