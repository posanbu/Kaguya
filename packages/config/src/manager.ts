/**
 * 文件型 Profile Registry 管理器（`FileUserConfigManager`），以 `index.json` 与 `profiles/profile_<id>.json`
 * 管理多套配置及唯一选中的 `selectedProfileId`。
 * `inspect` 严格只读（使用 `lstat` 与 `O_NOFOLLOW`，绝不创建目录或改权限）；所有写入串行入队，
 * 遵循“先写 Profile、后发布 index、失败自动回滚”的原子落盘顺序。
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { ConfigError, type ConfigValidationIssue } from "./errors.js";
import {
  emptyUserConfigProfileSettings,
  profileIdSchema,
  type ProfileId,
  type ReplaceUserConfigProfileInput,
  type UserConfigIndex,
  type UserConfigProfile,
  type UserConfigProfileMetadata,
  userConfigIndexSchema,
  userConfigProfileSchema,
  userConfigProfileSettingsSchema,
} from "./model.js";
import {
  assertPathInside,
  ensureSensitiveDirectory,
  normalizeFileError,
  readSensitiveJson,
  removeSensitiveFile,
  writeSensitiveJson,
} from "./secure-files.js";
import {
  configurationSetupGuidance,
  ConfigIncompleteError,
  ConfigReviewRequiredError,
  ConfigSetupRequiredError,
  deriveConfigurationWarnings,
  inspectUserConfigProfile,
  type ConfigurationReadiness,
  type ProfileReadiness,
  withRegistryReadiness,
} from "./readiness.js";

export interface FileUserConfigManagerOptions {
  rootDir: string;
}

export class FileUserConfigManager {
  readonly #rootDir: string;
  readonly #profilesDir: string;
  readonly #indexPath: string;
  #index: UserConfigIndex;
  #writeTail: Promise<void> = Promise.resolve();

  private constructor(rootDir: string, index: UserConfigIndex) {
    this.#rootDir = rootDir;
    this.#profilesDir = join(rootDir, "profiles");
    this.#indexPath = join(rootDir, "index.json");
    this.#index = index;
  }

  static async open(
    options: FileUserConfigManagerOptions,
  ): Promise<FileUserConfigManager> {
    const rootDir = resolve(requireConfigurationRoot(options));
    const profilesDir = join(rootDir, "profiles");
    const indexPath = join(rootDir, "index.json");

    assertPathInside(rootDir, rootDir);
    assertPathInside(rootDir, indexPath);
    try {
      await access(indexPath);
    } catch (error) {
      if (isMissingPath(error)) {
        throw new ConfigSetupRequiredError(configurationSetupGuidance);
      }
      throw error;
    }

    const index = parsePersistedIndex(
      await readSensitiveJson(indexPath),
      indexPath,
    );
    await ensureOpenDirectories(rootDir, profilesDir);

    const manager = new FileUserConfigManager(rootDir, index);
    await validateReferencedProfiles(rootDir, profilesDir, index, (id) =>
      manager.#readProfile(id),
    );
    return manager;
  }

  static async inspect(
    options: FileUserConfigManagerOptions,
  ): Promise<ConfigurationReadiness> {
    const rootDir = resolve(requireConfigurationRoot(options));
    const profilesDir = join(rootDir, "profiles");
    const indexPath = join(rootDir, "index.json");

    assertPathInside(rootDir, rootDir);
    assertPathInside(rootDir, indexPath);
    try {
      await access(indexPath);
    } catch (error) {
      if (isMissingPath(error)) {
        return {
          status: "setup_required",
          guidance: configurationSetupGuidance,
        };
      }
      throw error;
    }

    const index = parsePersistedIndex(
      await readManagedJsonReadOnly(indexPath),
      indexPath,
    );
    await validateManagedDirectoryReadOnly(rootDir);
    await validateManagedDirectoryReadOnly(profilesDir);
    const read = (id: ProfileId) =>
      readProfileFile(rootDir, profilesDir, id, readManagedJsonReadOnly);
    const selectedProfile = await read(index.selectedProfileId);
    await validateReferencedProfiles(rootDir, profilesDir, index, read);
    return withRegistryReadiness(
      index.profiles,
      index.selectedProfileId,
      inspectUserConfigProfile(selectedProfile),
    );
  }

  static async bootstrap(
    options: FileUserConfigManagerOptions,
  ): Promise<FileUserConfigManager> {
    const rootDir = resolve(requireConfigurationRoot(options));
    const profilesDir = join(rootDir, "profiles");
    const indexPath = join(rootDir, "index.json");

    assertPathInside(rootDir, rootDir);
    await assertBootstrapableRoot(rootDir);
    assertPathInside(rootDir, profilesDir);
    assertPathInside(rootDir, indexPath);

    await ensureSensitiveDirectory(rootDir);
    await ensureSensitiveDirectory(profilesDir);

    const createdAt = new Date().toISOString();
    const profile: UserConfigProfile = {
      id: "default",
      name: "default",
      ...emptyUserConfigProfileSettings(),
    };
    const index: UserConfigIndex = {
      version: 1,
      selectedProfileId: "default",
      profiles: [
        {
          id: "default",
          name: "default",
          createdAt,
          updatedAt: createdAt,
        },
      ],
    };
    const profilePath = join(profilesDir, "profile_default.json");
    assertPathInside(rootDir, profilePath);
    await writeSensitiveJson(profilePath, profile);
    try {
      await writeSensitiveJson(indexPath, index);
    } catch (error) {
      try {
        await removeSensitiveFile(profilePath);
      } catch (cleanupError) {
        throw new ConfigError(
          "CONFIG_IO_ERROR",
          `Failed to remove bootstrapped profile after index write failure: ${profilePath}`,
          { cause: cleanupError },
        );
      }
      throw error;
    }

    return new FileUserConfigManager(rootDir, index);
  }

  listProfiles(): readonly UserConfigProfileMetadata[] {
    return structuredClone(this.#index.profiles);
  }

  getSelectedProfileId(): ProfileId {
    return this.#index.selectedProfileId;
  }

  async getProfile(profileId: ProfileId): Promise<UserConfigProfile> {
    await this.#afterPendingWrites();
    return structuredClone(await this.#readProfile(profileId));
  }

  async inspectProfile(profileId: ProfileId): Promise<ProfileReadiness> {
    await this.#afterPendingWrites();
    return structuredClone(
      inspectUserConfigProfile(await this.#readProfile(profileId)),
    );
  }

  async createProfile(name: string): Promise<UserConfigProfile> {
    return this.#enqueue(() => this.#createProfile(name));
  }

  async replaceProfile(
    profileId: ProfileId,
    replacement: ReplaceUserConfigProfileInput,
  ): Promise<UserConfigProfile> {
    return this.#enqueue(() =>
      this.#replaceProfileById(profileId, replacement),
    );
  }

  async acknowledgeConfigurationWarnings(
    profileId: ProfileId,
    warningIds: readonly string[],
  ): Promise<void> {
    return this.#enqueue(() =>
      this.#acknowledgeConfigurationWarnings(profileId, warningIds),
    );
  }

  async selectProfile(profileId: ProfileId): Promise<void> {
    return this.#enqueue(() => this.#selectProfile(profileId));
  }

  async deleteProfile(profileId: ProfileId): Promise<void> {
    return this.#enqueue(() => this.#deleteProfile(profileId));
  }

  async resolveProfileById(profileId: ProfileId): Promise<UserConfigProfile> {
    await this.#afterPendingWrites();
    const profile = await this.#readProfile(profileId);
    const readiness = inspectUserConfigProfile(profile);
    if (readiness.status === "invalid") {
      throw new ConfigIncompleteError(readiness.issues);
    }
    if (readiness.status === "review_required") {
      throw new ConfigReviewRequiredError(readiness.warnings);
    }
    return structuredClone(profile);
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#writeTail.then(operation, operation);
    this.#writeTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #afterPendingWrites(): Promise<void> {
    await this.#writeTail;
  }

  #requireMetadata(profileId: ProfileId): UserConfigProfileMetadata {
    let isValidProfileId = false;
    try {
      isValidProfileId =
        typeof profileId === "string" &&
        profileIdSchema.safeParse(profileId).success;
    } catch {
      // Normalize runtime type mismatches and proxy traps without retaining them.
    }
    if (!isValidProfileId) {
      throw new ConfigError(
        "CONFIG_INVALID_INPUT",
        "Configuration profile ID is invalid",
      );
    }

    const metadata = this.#index.profiles.find(({ id }) => id === profileId);
    if (metadata === undefined) {
      throw new ConfigError(
        "CONFIG_PROFILE_NOT_FOUND",
        `Configuration profile was not found: ${profileId}`,
      );
    }
    return metadata;
  }

  #profilePath(profileId: ProfileId): string {
    return profilePath(this.#rootDir, this.#profilesDir, profileId);
  }

  async #readProfile(profileId: ProfileId): Promise<UserConfigProfile> {
    this.#requireMetadata(profileId);
    return readProfileFile(
      this.#rootDir,
      this.#profilesDir,
      profileId,
      readSensitiveJson,
    );
  }

  async #writeIndex(index: UserConfigIndex): Promise<void> {
    const parsed = userConfigIndexSchema.safeParse(index);
    if (!parsed.success) {
      throw new ConfigError(
        "CONFIG_IO_ERROR",
        "Refused to persist an invalid configuration index",
      );
    }
    assertPathInside(this.#rootDir, this.#indexPath);
    await writeSensitiveJson(this.#indexPath, parsed.data);
  }

  async #createProfile(name: string): Promise<UserConfigProfile> {
    const normalizedName = normalizeProfileName(name);
    if (normalizedName === "default") {
      throw new ConfigError(
        "CONFIG_PROFILE_NAME_CONFLICT",
        "Configuration profile name already exists: default",
      );
    }
    if (
      this.#index.profiles.some(
        ({ name: current }) => current === normalizedName,
      )
    ) {
      throw new ConfigError(
        "CONFIG_PROFILE_NAME_CONFLICT",
        `Configuration profile name already exists: ${normalizedName}`,
      );
    }

    const id = randomUUID();
    const timestamp = new Date().toISOString();
    const profile: UserConfigProfile = {
      id,
      name: normalizedName,
      ...emptyUserConfigProfileSettings(),
    };
    const nextIndex: UserConfigIndex = {
      ...structuredClone(this.#index),
      profiles: [
        ...structuredClone(this.#index.profiles),
        {
          id,
          name: normalizedName,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    };
    const path = this.#profilePath(id);
    await writeSensitiveJson(path, profile);
    try {
      await this.#writeIndex(nextIndex);
    } catch (error) {
      await removeSensitiveFile(path);
      throw error;
    }
    this.#index = nextIndex;
    return structuredClone(profile);
  }

  async #replaceProfileById(
    profileId: ProfileId,
    replacement: ReplaceUserConfigProfileInput,
  ): Promise<UserConfigProfile> {
    const parsedReplacement = parseReplacementInput(replacement);
    const metadata = this.#requireMetadata(profileId);
    const oldProfile = await this.#readProfile(profileId);
    const name =
      profileId === "default"
        ? "default"
        : normalizeProfileName(parsedReplacement.name);
    if (
      this.#index.profiles.some(
        ({ id, name: current }) => id !== profileId && current === name,
      )
    ) {
      throw new ConfigError(
        "CONFIG_PROFILE_NAME_CONFLICT",
        `Configuration profile name already exists: ${name}`,
      );
    }

    const profileWithoutReview: UserConfigProfile = {
      id: profileId,
      name,
      ...parsedReplacement.settings,
    };
    const profile: UserConfigProfile = {
      ...profileWithoutReview,
      ...buildReplacementReview(
        profileWithoutReview,
        parsedReplacement.acknowledgedWarnings,
      ),
    };
    const nextIndex: UserConfigIndex = {
      ...structuredClone(this.#index),
      profiles: this.#index.profiles.map((current) =>
        current.id === profileId
          ? {
              ...current,
              name,
              createdAt: metadata.createdAt,
              updatedAt: new Date().toISOString(),
            }
          : structuredClone(current),
      ),
    };
    await this.#replacePersistedProfile(
      profileId,
      oldProfile,
      profile,
      nextIndex,
    );
    return structuredClone(profile);
  }

  async #acknowledgeConfigurationWarnings(
    profileId: ProfileId,
    warningIds: readonly string[],
  ): Promise<void> {
    const acknowledgements = parseCurrentWarningAcknowledgements(warningIds);
    const oldProfile = await this.#readProfile(profileId);
    const currentWarningIds = new Set(
      deriveConfigurationWarnings(oldProfile).map((warning) => warning.id),
    );
    if (
      acknowledgements.some(
        (acknowledgement) => !currentWarningIds.has(acknowledgement),
      )
    ) {
      throw new ConfigError(
        "CONFIG_INVALID_INPUT",
        "Configuration acknowledgement is invalid",
      );
    }
    const profile: UserConfigProfile = {
      ...oldProfile,
      review: { acknowledgedWarnings: [...acknowledgements].sort() },
    };
    const nextIndex: UserConfigIndex = {
      ...structuredClone(this.#index),
      profiles: this.#index.profiles.map((current) =>
        current.id === profileId
          ? { ...current, updatedAt: new Date().toISOString() }
          : structuredClone(current),
      ),
    };
    await this.#replacePersistedProfile(
      profileId,
      oldProfile,
      profile,
      nextIndex,
    );
  }

  async #replacePersistedProfile(
    profileId: ProfileId,
    oldProfile: UserConfigProfile,
    profile: UserConfigProfile,
    nextIndex: UserConfigIndex,
  ): Promise<void> {
    const path = this.#profilePath(profileId);
    await writeSensitiveJson(path, profile);
    try {
      await this.#writeIndex(nextIndex);
    } catch (indexError) {
      try {
        await writeSensitiveJson(path, oldProfile);
      } catch (rollbackError) {
        throw new ConfigError(
          "CONFIG_IO_ERROR",
          `Failed to restore configuration profile after index write failure: ${path}`,
          { cause: rollbackError },
        );
      }
      throw indexError;
    }
    this.#index = nextIndex;
  }

  async #selectProfile(profileId: ProfileId): Promise<void> {
    this.#requireMetadata(profileId);
    const nextIndex: UserConfigIndex = {
      ...structuredClone(this.#index),
      selectedProfileId: profileId,
    };
    await this.#writeIndex(nextIndex);
    this.#index = nextIndex;
  }

  async #deleteProfile(profileId: ProfileId): Promise<void> {
    this.#requireMetadata(profileId);
    if (profileId === "default") {
      throw new ConfigError(
        "CONFIG_DEFAULT_PROFILE_PROTECTED",
        `The default configuration profile cannot be deleted: ${profileId}`,
      );
    }
    if (profileId === this.#index.selectedProfileId) {
      throw new ConfigError(
        "CONFIG_PROFILE_IN_USE",
        `The selected configuration profile cannot be deleted: ${profileId}`,
      );
    }

    const nextIndex: UserConfigIndex = {
      ...structuredClone(this.#index),
      profiles: this.#index.profiles
        .filter(({ id }) => id !== profileId)
        .map((metadata) => structuredClone(metadata)),
    };
    await this.#writeIndex(nextIndex);
    this.#index = nextIndex;
    await removeSensitiveFile(this.#profilePath(profileId));
  }
}

function isMissingPath(error: unknown): boolean {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error || "cause" in error)
  ) {
    return false;
  }
  if ("code" in error && error.code === "ENOENT") {
    return true;
  }
  return (
    "cause" in error &&
    error.cause !== undefined &&
    error.cause !== error &&
    isMissingPath(error.cause)
  );
}

function parsePersistedIndex(value: unknown, path: string): UserConfigIndex {
  const parsed = userConfigIndexSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      "CONFIG_CORRUPT_STORE",
      `Configuration index failed validation: ${path}`,
    );
  }
  return parsed.data;
}

function parsePersistedProfile(
  value: unknown,
  path: string,
): UserConfigProfile {
  if (value !== null && typeof value === "object" && "version" in value)
    throw new ConfigError(
      "CONFIG_CORRUPT_STORE",
      "Versioned Profiles are unsupported. Create a new configuration root and re-enter Profile, Memory module and NapCat plugin settings; the PostgreSQL database can be reused.",
    );
  const parsed = userConfigProfileSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      "CONFIG_CORRUPT_STORE",
      `Configuration profile failed validation: ${path}`,
      { validationIssues: profileValidationIssues(parsed.error.issues) },
    );
  }
  return parsed.data;
}

function profileValidationIssues(
  issues: readonly {
    readonly code: string;
    readonly path: readonly PropertyKey[];
    readonly message: string;
  }[],
): readonly ConfigValidationIssue[] {
  return issues.map((issue) => {
    const path = issue.path.map(String).join(".") || "profile";
    return {
      code: issue.code,
      path,
      message: issue.message,
      hint: "Correct this field in the selected Profile.",
    };
  });
}

function parseSettings(value: unknown) {
  try {
    const parsed = userConfigProfileSettingsSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Normalize hostile getters and proxy traps without retaining their errors.
  }
  throw new ConfigError(
    "CONFIG_INVALID_INPUT",
    "Configuration profile input failed validation",
  );
}

function buildReplacementReview(
  profile: UserConfigProfile,
  acknowledgedWarnings: readonly string[],
): { review?: { acknowledgedWarnings: string[] } } {
  if (acknowledgedWarnings.length === 0) {
    return {};
  }
  const validWarningIds = new Set(
    deriveConfigurationWarnings(profile).map((warning) => warning.id),
  );
  if (
    acknowledgedWarnings.some((warningId) => !validWarningIds.has(warningId))
  ) {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration acknowledgement is invalid",
    );
  }
  return {
    review: {
      acknowledgedWarnings: [...acknowledgedWarnings].sort(),
    },
  };
}

function parseCurrentWarningAcknowledgements(
  value: unknown,
): readonly string[] {
  try {
    if (!Array.isArray(value)) {
      throw new Error();
    }
    const acknowledgements: string[] = [];
    const seen = new Set<string>();
    for (const acknowledgement of value) {
      if (
        typeof acknowledgement !== "string" ||
        acknowledgement.length === 0 ||
        seen.has(acknowledgement)
      ) {
        throw new Error();
      }
      seen.add(acknowledgement);
      acknowledgements.push(acknowledgement);
    }
    return acknowledgements;
  } catch {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration acknowledgement is invalid",
    );
  }
}

function parseReplacementInput(value: unknown): {
  name: string;
  acknowledgedWarnings: readonly string[];
  settings: ReturnType<typeof parseSettings>;
} {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new ConfigError(
        "CONFIG_INVALID_INPUT",
        "Configuration profile input failed validation",
      );
    }
    const allowedKeys = new Set([
      "acknowledgedWarnings",
      "ai",
      "identity",
      "memory",
      "name",
      "platforms",
      "runtime",
    ]);
    if (
      Reflect.ownKeys(value).some(
        (key) => typeof key !== "string" || !allowedKeys.has(key),
      )
    ) {
      throw new ConfigError(
        "CONFIG_INVALID_INPUT",
        "Configuration profile input failed validation",
      );
    }
    const replacement = value as {
      readonly acknowledgedWarnings?: unknown;
      readonly ai?: unknown;
      readonly identity?: unknown;
      readonly name?: unknown;
      readonly runtime?: unknown;
    };
    return {
      acknowledgedWarnings: parseCurrentWarningAcknowledgements(
        replacement.acknowledgedWarnings,
      ),
      name: normalizeProfileName(replacement.name),
      settings: parseSettings({
        identity: replacement.identity,
        ai: replacement.ai,
        runtime: replacement.runtime,
      }),
    };
  } catch {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration profile input failed validation",
    );
  }
}

function normalizeProfileName(name: unknown): string {
  if (typeof name !== "string") {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration profile name must not be empty",
    );
  }
  const normalized = name.trim();
  if (normalized.length === 0) {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration profile name must not be empty",
    );
  }
  return normalized;
}

function requireConfigurationRoot(options: unknown): string {
  let rootDir: unknown;
  try {
    if (options === null || typeof options !== "object") {
      throw new Error();
    }
    rootDir = (options as { readonly rootDir?: unknown }).rootDir;
  } catch {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration root is invalid",
    );
  }
  if (
    typeof rootDir !== "string" ||
    rootDir.trim().length === 0 ||
    rootDir.includes("\0")
  ) {
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration root is invalid",
    );
  }
  return rootDir;
}

async function ensureOpenDirectories(
  rootDir: string,
  profilesDir: string,
): Promise<void> {
  assertPathInside(rootDir, rootDir);
  assertPathInside(rootDir, profilesDir);
  await ensureSensitiveDirectory(rootDir);
  await ensureSensitiveDirectory(profilesDir);
}

async function validateManagedDirectoryReadOnly(path: string): Promise<void> {
  const stats = await readOnlyLstat(path);
  if (!stats.isDirectory()) {
    throw new ConfigError(
      "CONFIG_UNSAFE_PATH",
      `Managed path has an unexpected type: ${path}`,
    );
  }
}

async function validateManagedFileReadOnly(path: string): Promise<void> {
  const stats = await readOnlyLstat(path);
  if (!stats.isFile()) {
    throw new ConfigError(
      "CONFIG_UNSAFE_PATH",
      `Managed path has an unexpected type: ${path}`,
    );
  }
}

async function readOnlyLstat(path: string) {
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) {
    throw new ConfigError(
      "CONFIG_UNSAFE_PATH",
      `Managed path must not be a symbolic link: ${path}`,
    );
  }
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    stats.uid !== process.getuid()
  ) {
    throw new ConfigError(
      "CONFIG_PERMISSION_ERROR",
      `Managed path is not owned by the current user: ${path}`,
    );
  }
  return stats;
}

async function readManagedJsonReadOnly(path: string): Promise<unknown> {
  await validateManagedFileReadOnly(path);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      path,
      constants.O_RDONLY |
        (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
    );
    return JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }
    if (error instanceof SyntaxError) {
      throw new ConfigError(
        "CONFIG_CORRUPT_STORE",
        `Configuration JSON is invalid: ${path}`,
      );
    }
    throw normalizeFileError("read managed JSON", path, error);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function profilePath(
  rootDir: string,
  profilesDir: string,
  profileId: ProfileId,
) {
  const path = join(profilesDir, `profile_${profileId}.json`);
  assertPathInside(rootDir, path);
  return path;
}

async function readProfileFile(
  rootDir: string,
  profilesDir: string,
  profileId: ProfileId,
  read: typeof readSensitiveJson,
): Promise<UserConfigProfile> {
  const path = profilePath(rootDir, profilesDir, profileId);
  const profile = parsePersistedProfile(await read(path), path);
  if (profile.id !== profileId) {
    throw new ConfigError(
      "CONFIG_CORRUPT_STORE",
      `Configuration profile ID does not match its filename: ${path}`,
    );
  }
  return profile;
}

async function validateReferencedProfiles(
  rootDir: string,
  profilesDir: string,
  index: UserConfigIndex,
  read: (id: ProfileId) => Promise<UserConfigProfile>,
): Promise<void> {
  for (const metadata of index.profiles) {
    let profile: UserConfigProfile;
    try {
      profile = await read(metadata.id);
    } catch (error) {
      if (isMissingPath(error)) {
        throw new ConfigError(
          "CONFIG_CORRUPT_STORE",
          "Configuration index references a missing profile",
        );
      }
      throw error;
    }
    if (profile.name !== metadata.name) {
      const path = profilePath(rootDir, profilesDir, metadata.id);
      throw new ConfigError(
        "CONFIG_CORRUPT_STORE",
        `Configuration profile name does not match the index: ${path}`,
      );
    }
  }
}

async function assertBootstrapableRoot(rootDir: string): Promise<void> {
  try {
    const rootStats = await lstat(rootDir);
    if (!rootStats.isDirectory()) {
      throw new ConfigError(
        "CONFIG_INVALID_INPUT",
        "Configuration root must be absent or an empty directory before bootstrap",
      );
    }

    const entries = await readdir(rootDir);
    if (!entries.includes("index.json") && !entries.includes("profiles")) {
      return;
    }
    throw new ConfigError(
      "CONFIG_INVALID_INPUT",
      "Configuration root must not contain an index or profiles directory before bootstrap",
    );
  } catch (error) {
    if (isMissingPath(error)) {
      return;
    }
    throw error;
  }
}
