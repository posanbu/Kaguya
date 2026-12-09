/**
 * 服务端 Profile Registry 异步管理门面，封装底层文件管理器与串行写锁（`exclusive`），
 * 对外提供安全投影的 Profile 增删改查、选中切换与待应用状态追踪；所有写操作只落盘，不自动切换或重启运行中的宿主。
 */
import type { ConfigurationApplicationStatus } from "./configuration-application.js";
import {
  ConfigError,
  FileUserConfigManager,
  inspectUserConfigProfile,
  withRegistryReadiness,
  type ExistingConfigurationReadiness,
  type ReplaceUserConfigProfileInput,
  type UserConfigProfile,
  loadModuleInstanceConfigs,
  writeModuleInstanceConfig,
  writeCordisModuleEnabled,
} from "@kaguya/config";
import { createFirstPartyModuleConfigDefaults } from "@kaguya/modules";

import {
  defaultNapCatSettings,
  validateNapCatSettings,
  type NapCatSettings,
} from "./napcat-config.js";

export type ConfigurationRegistryStatus =
  | (ExistingConfigurationReadiness & {
      readonly memoryInfrastructure?: MemoryInfrastructureSummary;
    })
  | (Omit<ExistingConfigurationReadiness, "status"> & {
      readonly status: "restart_required";
      readonly memoryInfrastructure?: MemoryInfrastructureSummary;
    });

interface MemoryInfrastructureSummary {
  readonly enabled: boolean;
  readonly databaseMode: "managed" | "external" | "unconfigured";
  readonly engine: "PostgreSQL 17";
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly storageKind: "docker-volume" | "external" | "unconfigured";
  readonly storageLocation?: string;
}

type EditableUserConfigProfile = Omit<UserConfigProfile, "runtime"> & {
  readonly inboundAllowlist: readonly string[];
  readonly outboundAllowlist: readonly string[];
};

type EditableProfileReplacement = Omit<
  ReplaceUserConfigProfileInput,
  "runtime"
> & {
  readonly inboundAllowlist: readonly string[];
  readonly outboundAllowlist: readonly string[];
};

interface ProfileMutationResult {
  readonly profile: EditableUserConfigProfile;
  readonly restartRequired: boolean;
  readonly application?: ConfigurationApplicationStatus;
}

export interface ConfigurationManagement {
  getRegistryStatus(): Promise<ConfigurationRegistryStatus>;
  getProfile(profileId: string): Promise<EditableUserConfigProfile>;
  createProfile(name: string): Promise<ProfileMutationResult>;
  replaceProfile(
    profileId: string,
    replacement: EditableProfileReplacement,
  ): Promise<ProfileMutationResult>;
  selectProfile(profileId: string): Promise<ProfileMutationResult>;
  deleteProfile(profileId: string): Promise<ProfileMutationResult>;
  getNapCatSettings?: () => Promise<NapCatSettings>;
  saveNapCatSettings?: (
    settings: NapCatSettings,
  ) => Promise<
    NapCatSettings & { application?: ConfigurationApplicationStatus }
  >;
}

interface RuntimeConfigurationManagement extends ConfigurationManagement {
  getRuntimeProfile(profileId: string): Promise<UserConfigProfile>;
  exclusive<T>(operation: () => Promise<T>): Promise<T>;
  markApplied(): void;
  setApplicationStatusProvider(
    provider: () => Promise<ConfigurationApplicationStatus>,
  ): void;
}

export async function createConfigurationManagement(
  rootDir: string,
): Promise<RuntimeConfigurationManagement> {
  const readiness = await FileUserConfigManager.inspect({ rootDir });
  const manager =
    readiness.status === "setup_required"
      ? await FileUserConfigManager.bootstrap({ rootDir })
      : await FileUserConfigManager.open({ rootDir });
  let restartRequired = false;
  let applicationStatus:
    (() => Promise<ConfigurationApplicationStatus>) | undefined;
  const withStatus = async <T extends object>(
    result: T,
  ): Promise<T & { application?: ConfigurationApplicationStatus }> => {
    if (!applicationStatus) return result;
    try {
      return { ...result, application: await applicationStatus() };
    } catch {
      // Profile 已落盘；独立模块文件损坏不应把保存成功误报为失败。
      // 缺少快照时 WebUI 转到生效管理，待修复后重新读取。
      return result;
    }
  };
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation, operation);
    tail = result.catch(() => undefined);
    return result;
  };

  const management: RuntimeConfigurationManagement = {
    exclusive,
    setApplicationStatusProvider(provider) {
      applicationStatus = provider;
    },
    markApplied() {
      restartRequired = false;
    },
    async getRegistryStatus() {
      const selectedProfileId = manager.getSelectedProfileId();
      const selectedProfile = await manager.getProfile(selectedProfileId);
      const selectedReadiness = inspectUserConfigProfile(selectedProfile);
      const readiness = withRegistryReadiness(
        manager.listProfiles(),
        selectedProfileId,
        selectedReadiness,
      );
      if (selectedReadiness.status === "ready" && restartRequired) {
        return {
          ...readiness,
          status: "restart_required" as const,
          memoryInfrastructure: projectMemoryInfrastructure(selectedProfile),
        };
      }
      return {
        ...readiness,
        memoryInfrastructure: projectMemoryInfrastructure(selectedProfile),
      };
    },
    async getProfile(profileId) {
      return toEditableProfile(await manager.getProfile(profileId));
    },
    getRuntimeProfile(profileId) {
      return manager.getProfile(profileId);
    },
    async createProfile(name) {
      const selected = await manager.getProfile(manager.getSelectedProfileId());
      let profile = await manager.createProfile(name);
      if (selected.runtime !== undefined) {
        profile = await manager.replaceProfile(profile.id, {
          name: profile.name,
          acknowledgedWarnings: [],
          identity: profile.identity,
          ai: profile.ai,
          runtime: selected.runtime,
        });
      }
      return { profile: toEditableProfile(profile), restartRequired };
    },
    async replaceProfile(profileId, replacement) {
      const current = await manager.getProfile(profileId);
      if (current.runtime === undefined) {
        throw new ConfigError(
          "CONFIG_INCOMPLETE",
          "Profile runtime is required to edit the gateway allowlist",
        );
      }
      const { inboundAllowlist, outboundAllowlist, ...visibleReplacement } =
        replacement;
      const profile = await manager.replaceProfile(profileId, {
        ...visibleReplacement,
        runtime: {
          ...current.runtime,
          inboundAllowlist: [...inboundAllowlist],
          outboundAllowlist: [...outboundAllowlist],
        },
      });
      restartRequired =
        restartRequired || manager.getSelectedProfileId() === profileId;
      return { profile: toEditableProfile(profile), restartRequired };
    },
    async selectProfile(profileId) {
      const selectionChanged = manager.getSelectedProfileId() !== profileId;
      await manager.selectProfile(profileId);
      const profile = await manager.getProfile(profileId);
      restartRequired = restartRequired || selectionChanged;
      return { profile: toEditableProfile(profile), restartRequired };
    },
    async deleteProfile(profileId) {
      const profile = await manager.getProfile(profileId);
      await manager.deleteProfile(profileId);
      return { profile: toEditableProfile(profile), restartRequired };
    },
    getNapCatSettings() {
      return readNapCatModuleSettings(rootDir);
    },
    async saveNapCatSettings(settings) {
      return writeNapCatModuleSettings(rootDir, settings);
    },
  };
  const mutation =
    <Args extends unknown[], Result extends object>(
      operation: (...args: Args) => Promise<Result>,
    ) =>
    (...args: Args) =>
      exclusive(async () => withStatus(await operation(...args)));

  return {
    ...management,
    createProfile: mutation(management.createProfile),
    replaceProfile: mutation(management.replaceProfile),
    selectProfile: mutation(management.selectProfile),
    deleteProfile: mutation(management.deleteProfile),
    saveNapCatSettings: mutation(management.saveNapCatSettings!),
  };
}

function projectMemoryInfrastructure(
  profile: UserConfigProfile,
): MemoryInfrastructureSummary {
  const runtime = profile.runtime;
  if (runtime === undefined)
    return {
      enabled: false,
      databaseMode: "unconfigured",
      engine: "PostgreSQL 17",
      storageKind: "unconfigured",
    };
  const databaseUrl = new URL(runtime.databaseUrl);
  const database = decodeURIComponent(databaseUrl.pathname.replace(/^\//u, ""));
  return {
    enabled: true,
    databaseMode: runtime.databaseMode,
    engine: "PostgreSQL 17",
    host: databaseUrl.hostname,
    port: Number(databaseUrl.port || "5432"),
    ...(database ? { database } : {}),
    storageKind:
      runtime.databaseMode === "managed" ? "docker-volume" : "external",
    storageLocation:
      runtime.databaseMode === "managed"
        ? "kaguya-postgres-17-data"
        : "由外部 PostgreSQL 管理",
  };
}

function toEditableProfile(
  profile: UserConfigProfile,
): EditableUserConfigProfile {
  const { runtime, ...visible } = structuredClone(profile);
  return {
    ...visible,
    inboundAllowlist: [...(runtime?.inboundAllowlist ?? [])],
    outboundAllowlist: [...(runtime?.outboundAllowlist ?? [])],
  };
}

async function readNapCatModuleSettings(
  rootDir: string,
): Promise<NapCatSettings> {
  const configs = await loadModuleInstanceConfigs({
    rootDir,
    defaults: createFirstPartyModuleConfigDefaults(),
    initialize: false,
  });
  const config = configs.find((item) => item.definitionId === "adapter.napcat");
  if (!config) return defaultNapCatSettings;
  return validateNapCatSettings({
    enabled: config.enabled,
    ...config.settings,
  });
}

async function writeNapCatModuleSettings(
  rootDir: string,
  input: NapCatSettings,
): Promise<NapCatSettings> {
  const settings = validateNapCatSettings(input);
  const configs = await loadModuleInstanceConfigs({
    rootDir,
    defaults: createFirstPartyModuleConfigDefaults(),
    initialize: false,
  });
  const current = configs.find(
    (item) => item.definitionId === "adapter.napcat",
  );
  if (!current) throw new Error("NapCat plugin configuration is missing");
  const { enabled, ...rest } = settings;
  const next = { ...current, enabled, settings: rest };
  await writeModuleInstanceConfig(rootDir, next);
  try {
    if (enabled !== current.enabled)
      await writeCordisModuleEnabled(
        rootDir,
        createFirstPartyModuleConfigDefaults(),
        current.instanceId,
        enabled,
      );
  } catch (error) {
    await writeModuleInstanceConfig(rootDir, current);
    throw error;
  }
  return settings;
}
