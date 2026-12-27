/**
 * 可选 vision 目标同样检查已启用 Provider 与声明模型，模式/图像能力由 Profile schema 校验。
 * 架构说明：本模块只负责把单个 Profile 的健康度判定组合成安全的
 * 配置就绪态输出，不修改 Profile 判定逻辑本身。Registry 元数据与
 * selectedProfileId 通过独立组合帮助器附加，保证现存仓库状态只暴露
 * 可公开的元数据而不泄漏敏感配置正文。
 */
import { ConfigError } from "./errors.js";
import type {
  ProfileId,
  UserConfigProfile,
  UserConfigProfileMetadata,
} from "./model.js";
import { configurationWarningIds } from "./model.js";

export interface ConfigurationGuidanceStep {
  readonly id:
    | "create-profile"
    | "add-enabled-provider"
    | "configure-model-tiers"
    | "select-default-provider";
  readonly message: string;
}

export interface ConfigurationGuidance {
  readonly steps: readonly ConfigurationGuidanceStep[];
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

export type ProfileReadiness =
  | {
      readonly status: "invalid";
      readonly issues: readonly ConfigurationIssue[];
    }
  | {
      readonly status: "review_required";
      readonly warnings: readonly ConfigurationWarning[];
    }
  | { readonly status: "ready" };

export type ExistingConfigurationReadiness = ProfileReadiness & {
  readonly profiles: readonly UserConfigProfileMetadata[];
  readonly selectedProfileId: ProfileId;
};

export type ConfigurationReadiness =
  | {
      readonly status: "setup_required";
      readonly guidance: ConfigurationGuidance;
    }
  | ProfileReadiness
  | ExistingConfigurationReadiness;

export const configurationSetupGuidance: ConfigurationGuidance = Object.freeze({
  steps: Object.freeze([
    Object.freeze({
      id: "create-profile" as const,
      message: "Create your first profile.",
    }),
    Object.freeze({
      id: "add-enabled-provider" as const,
      message: "Add and enable an AI provider.",
    }),
    Object.freeze({
      id: "configure-model-tiers" as const,
      message: "Assign light and heavy model targets.",
    }),
    Object.freeze({
      id: "select-default-provider" as const,
      message: "Select a default provider.",
    }),
  ]),
});

export function inspectUserConfigProfile(
  profile: UserConfigProfile,
): ProfileReadiness {
  const issues = deriveConfigurationIssues(profile);
  if (issues.length > 0) {
    return { status: "invalid", issues };
  }

  const acknowledgedWarnings = new Set(
    profile.review?.acknowledgedWarnings ?? [],
  );
  const warnings = deriveConfigurationWarnings(profile).filter(
    (warning) => !acknowledgedWarnings.has(warning.id),
  );
  if (warnings.length > 0) {
    return { status: "review_required", warnings };
  }

  return { status: "ready" };
}

export function withRegistryReadiness(
  profiles: readonly UserConfigProfileMetadata[],
  selectedProfileId: ProfileId,
  readiness: ProfileReadiness,
): ExistingConfigurationReadiness {
  const profilesSnapshot = profiles.map((profile) => structuredClone(profile));
  return {
    ...readiness,
    profiles: profilesSnapshot,
    selectedProfileId,
  };
}

export function deriveConfigurationWarnings(
  profile: UserConfigProfile,
): readonly ConfigurationWarning[] {
  const warnings: ConfigurationWarning[] = [];
  const warningIds = configurationWarningIds(profile);

  for (const [providerIndex, provider] of profile.ai.providers.entries()) {
    if (!provider.enabled) {
      continue;
    }
    if (warningIds.has(`provider-base-url-missing:${provider.id}`)) {
      warnings.push({
        id: `provider-base-url-missing:${provider.id}`,
        path: `ai.providers.${providerIndex}.baseUrl`,
        message: "An enabled provider is missing its base URL.",
      });
    }
    if (warningIds.has(`provider-api-key-missing:${provider.id}`)) {
      warnings.push({
        id: `provider-api-key-missing:${provider.id}`,
        path: `ai.providers.${providerIndex}.apiKey`,
        message: "An enabled provider is missing its API key.",
      });
    }
  }

  return warnings;
}

function deriveConfigurationIssues(
  profile: UserConfigProfile,
): readonly ConfigurationIssue[] {
  const issues: ConfigurationIssue[] = [];
  const defaultProviderId = profile.ai.defaultProviderId;
  if (defaultProviderId === undefined) {
    issues.push({
      id: "default-provider-missing",
      path: "ai.defaultProviderId",
      message: "A default provider must be selected.",
    });
  } else if (
    !profile.ai.providers.some(
      (provider) => provider.id === defaultProviderId && provider.enabled,
    )
  ) {
    issues.push({
      id: "default-provider-not-enabled",
      path: "ai.defaultProviderId",
      message: "The default provider must be enabled.",
    });
  }

  for (const [providerIndex, provider] of profile.ai.providers.entries()) {
    if (!provider.enabled) {
      continue;
    }
    if (provider.models.length === 0) {
      issues.push({
        id: `enabled-provider-models-empty:${provider.id}`,
        path: `ai.providers.${providerIndex}.models`,
        message: "An enabled provider must include a model.",
      });
    }
  }

  const tiers = profile.ai.modelTiers;
  if (tiers === undefined) {
    issues.push({
      id: "model-tiers-missing",
      path: "ai.modelTiers",
      message: "Light and heavy model tiers must be configured.",
    });
    return issues;
  }

  for (const tier of ["light", "heavy", "vision"] as const) {
    const target = tiers[tier];
    if (!target) continue;
    const provider = profile.ai.providers.find(
      ({ id }) => id === target.providerId,
    );
    if (provider === undefined || !provider.enabled) {
      issues.push({
        id: `model-tier-provider-invalid:${tier}`,
        path: `ai.modelTiers.${tier}.providerId`,
        message: `${tier} must reference an enabled provider.`,
      });
      continue;
    }
    if (!provider.models.includes(target.modelId)) {
      issues.push({
        id: `model-tier-model-invalid:${tier}`,
        path: `ai.modelTiers.${tier}.modelId`,
        message: `${tier} must reference a model declared by its provider.`,
      });
    }
    if (
      tier === "light" &&
      tiers.light.groupModelId !== undefined &&
      !provider.models.includes(tiers.light.groupModelId)
    ) {
      issues.push({
        id: "model-tier-group-model-invalid:light",
        path: "ai.modelTiers.light.groupModelId",
        message:
          "Group decisions must reference a model declared by the Light provider.",
      });
    }
  }

  return issues;
}

export class ConfigSetupRequiredError extends ConfigError {
  readonly guidance: ConfigurationGuidance;

  constructor(guidance: ConfigurationGuidance) {
    super("CONFIG_SETUP_REQUIRED", "Configuration setup is required.");
    this.name = "ConfigSetupRequiredError";
    this.guidance = {
      steps: guidance.steps.map((step) => ({ ...step })),
    };
  }
}

export class ConfigIncompleteError extends ConfigError {
  readonly issues: readonly ConfigurationIssue[];

  constructor(issues: readonly ConfigurationIssue[]) {
    super("CONFIG_INCOMPLETE", "Configuration is incomplete.");
    this.name = "ConfigIncompleteError";
    this.issues = issues.map((issue) => ({ ...issue }));
  }
}

export class ConfigReviewRequiredError extends ConfigError {
  readonly warnings: readonly ConfigurationWarning[];

  constructor(warnings: readonly ConfigurationWarning[]) {
    super("CONFIG_REVIEW_REQUIRED", "Configuration review is required.");
    this.name = "ConfigReviewRequiredError";
    this.warnings = warnings.map((warning) => ({ ...warning }));
  }
}
