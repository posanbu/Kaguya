/**
 * WebUI 顶层应用入口，负责从 URL fragment 读取内存态 Gateway Token、响应全局 401 锁屏，
 * 并在概览、消息聊天、Profile 配置工作区、配置应用/重启引导、记忆图与开发者控制台之间协调路由与未保存草稿保护。
 */
import { AppShell, useWorkbenchRouter } from "./components/AppShell.js";
import {
  ProfileWorkspace,
  ProfileSwitcher,
  useProfileWorkspace,
} from "./ProfileWorkspace.js";
import { Overview } from "./Overview.js";
import { SituationPage } from "./SituationPage.js";
import { WebChat } from "./WebChat.js";
import { Button, Dialog, FieldMessage, PageHeader } from "./components/ui.js";
import { useProfileDraft } from "./use-profile-draft.js";
import {
  ProfileFeedback,
  ProfileField,
  ProfileProblemSummary,
  ProfileSectionIssues,
  modelTimingHint,
  validateProfileFields,
  mapProfileProblem,
  type ProfileProblem,
  type Field,
} from "./profile-feedback.js";

import { DeveloperConsole, developerPage } from "./DeveloperConsole.js";

import { IdentityPersonaEditor } from "./IdentityPersonaEditor.js";

import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  LoaderCircle,
  LockKeyhole,
  PencilLine,
  RefreshCw,
  Save,
  Settings2,
  Trash2,
} from "lucide-react";
import {
  FormEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
  lazy,
  Suspense,
  type ReactNode,
} from "react";

const COMMON_TIME_ZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Europe/London",
  "America/New_York",
  "America/Los_Angeles",
] as const;
const COMMON_TIME_ZONE_SET = new Set<string>(COMMON_TIME_ZONES);

const TIME_ZONE_OPTIONS = (() => {
  let supported: readonly string[] = [];
  try {
    supported = Intl.supportedValuesOf("timeZone");
  } catch {
    supported = [
      "Asia/Shanghai",
      "Asia/Tokyo",
      "Europe/London",
      "America/New_York",
    ];
  }
  return [...new Set(supported)]
    .filter((timeZone) => !COMMON_TIME_ZONE_SET.has(timeZone))
    .sort((left, right) => left.localeCompare(right));
})();

import { ConfigurationApplicationScreen } from "./ConfigurationApplicationScreen.js";
import {
  deleteProfile,
  discoverModels,
  GatewayConfig,
  GatewayRequestError,
  GATEWAY_UNAUTHORIZED_EVENT,
  getNapCatStatus,
  getProfile,
  listProfiles,
  replaceProfile,
  saveNapCatSettings,
  selectProfile,
  type ConfigurationStatus,
  type ProfileRegistryMetadata,
  type ProfileReadiness,
  type UserConfigProfile,
} from "./api.js";
import {
  mergeProfileEditorFields,
  profileToEditorFields,
  type ProfileEditorFields,
} from "./profile-editor.js";

type ConfigurationView =
  "locked" | "checking" | "profiles" | "napcat" | "restart" | "chat" | "error";

const MemoryGraphPage = lazy(() =>
  import("./MemoryGraph.js").then(({ MemoryGraph }) => ({
    default: MemoryGraph,
  })),
);

interface ClearedLoadedProfileStateSnapshot {
  readonly requestSequence: number;
  readonly loadingProfile: boolean;
  readonly loadedProfile: UserConfigProfile | undefined;
  readonly editorFields: ProfileEditorFields | undefined;
  readonly showApiKey: boolean;
}

export function App() {
  const [token] = useState(() => readGatewayToken());
  const { path: location, navigate, register } = useWorkbenchRouter();
  const path = location.split("?")[0]!;
  const [configurationView, setConfigurationView] = useState<ConfigurationView>(
    () => (token === "" ? "locked" : "checking"),
  );
  const [invalidAccessLink, setInvalidAccessLink] = useState(false);
  const [configurationStatus, setConfigurationStatus] =
    useState<ConfigurationStatus>();
  const [configurationError, setConfigurationError] = useState<string>();
  const [chatDraft, setChatDraft] = useState("");
  const loadConfigurationStatus = async (options?: {
    readonly keepProfilesOpen?: boolean;
  }) => {
    const status = await listProfiles({ token });
    setConfigurationStatus(status);
    setConfigurationView((current) =>
      deriveConfigurationView(
        status,
        current,
        options?.keepProfilesOpen ?? false,
      ),
    );
    return status;
  };

  useEffect(() => {
    if (token === "") {
      return;
    }
    let active = true;
    void listProfiles({ token }).then(
      (status) => {
        if (!active) {
          return;
        }
        setConfigurationStatus(status);
        setConfigurationView(
          deriveConfigurationView(status, "checking", false),
        );
      },
      (error) => {
        if (!active) {
          return;
        }
        if (isUnauthorized(error)) {
          setInvalidAccessLink(true);
          setConfigurationView("locked");
        } else {
          setConfigurationError(errorMessage(error));
          setConfigurationView("error");
        }
      },
    );
    return () => {
      active = false;
    };
  }, [token]);

  useEffect(() => {
    const lock = () => {
      setInvalidAccessLink(true);
      setConfigurationView("locked");
    };
    window.addEventListener(GATEWAY_UNAUTHORIZED_EVENT, lock);
    return () => window.removeEventListener(GATEWAY_UNAUTHORIZED_EVENT, lock);
  }, []);

  if (configurationView === "locked") {
    return <AccessLinkRequired invalid={invalidAccessLink} />;
  }

  const isOverview =
    path === "/" || path === "/overview" || path === "/adapters";
  if (!isOverview && configurationView === "checking")
    return <ConfigurationLoading />;
  if (path === "/messages" && configurationView === "error")
    return <ConfigurationStatusError message={configurationError} />;

  const renderPage = () => {
    if (path === "/situation")
      return <SituationPage token={token} location={location} />;
    if (path === "/memory")
      return (
        <Suspense fallback={<FieldMessage>正在加载记忆工作台…</FieldMessage>}>
          <MemoryGraphPage token={token} location={location} />
        </Suspense>
      );
    if (isOverview)
      return (
        <AdapterManagementSection token={token}>
          {(openNapCatConfiguration, napCatWsUrl, napCatEndpointState) => (
            <Overview
              token={token}
              memoryInfrastructure={configurationStatus?.memoryInfrastructure}
              onRefreshConfiguration={() => void loadConfigurationStatus()}
              navigate={navigate}
              focusAdapters={path === "/adapters"}
              onConfigureNapCat={openNapCatConfiguration}
              napCatWsUrl={napCatWsUrl}
              napCatEndpointState={napCatEndpointState}
            />
          )}
        </AdapterManagementSection>
      );
    const inspectionPage = developerPage(path);
    if (inspectionPage !== undefined)
      return (
        <DeveloperConsole
          token={token}
          page={inspectionPage}
          path={path}
          location={location}
          navigate={(next) => {
            void navigate(next);
          }}
        />
      );
    if (path === "/profiles") {
      return (
        <ProfileManagementScreen
          token={token}
          initialStatus={configurationStatus}
          onStatusChange={(status) => {
            setConfigurationStatus(status);
          }}
          onReloadStatus={(options) => loadConfigurationStatus(options)}
          onClose={() => {
            void navigate("/messages");
          }}
          onRestartRequired={() => {
            void navigate("/configuration/application");
          }}
        />
      );
    }

    if (path === "/configuration/application") {
      return (
        <ConfigurationApplicationScreen
          token={token}
          onApplied={() => loadConfigurationStatus()}
          onEdit={() => void navigate("/profiles")}
        />
      );
    }

    return (
      <WebChat token={token} draft={chatDraft} onDraftChange={setChatDraft} />
    );
  };
  return (
    <ProfileWorkspace
      token={token}
      status={configurationStatus!}
      reload={() => loadConfigurationStatus({ keepProfilesOpen: true })}
    >
      <AppShell
        currentPath={path}
        onNavigate={navigate}
        registerNavigationGuard={register}
      >
        {renderPage()}
      </AppShell>
    </ProfileWorkspace>
  );
}

function ProfileManagementScreen({
  token,
  initialStatus,
  onStatusChange,
  onReloadStatus,
  onClose,
  onRestartRequired,
}: {
  readonly token: string;
  readonly initialStatus: ConfigurationStatus | undefined;
  readonly onStatusChange: (status: ConfigurationStatus) => void;
  readonly onReloadStatus: (options?: {
    readonly keepProfilesOpen?: boolean;
  }) => Promise<ConfigurationStatus>;
  readonly onClose: () => void;
  readonly onRestartRequired: () => void;
}) {
  const [registry, setRegistry] = useState<ProfileRegistryMetadata | undefined>(
    () => readRegistryMetadata(initialStatus),
  );
  const workspace = useProfileWorkspace();
  const {
    editingId: openedProfileId,
    setEditingId: setOpenedProfileId,
    mutating,
    setMutating,
  } = workspace;
  const [loadedProfile, setLoadedProfile] = useState<UserConfigProfile>();
  const [editorFields, setEditorFields] = useState<ProfileEditorFields>();
  const [showApiKey, setShowApiKey] = useState(false);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [panelError, setPanelError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [readiness, setReadiness] = useState<ProfileReadiness>();
  const [serverIssues, setServerIssues] = useState<ProfileProblem[]>([]);
  const [touched, setTouched] = useState<ReadonlySet<Field>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [editingProfileName, setEditingProfileName] = useState(false);
  const profileNameInputRef = useRef<HTMLInputElement>(null);
  const savedFields = loadedProfile
    ? profileToEditorFields(loadedProfile)
    : undefined;
  const dirty =
    editorFields !== undefined &&
    savedFields !== undefined &&
    JSON.stringify(editorFields) !== JSON.stringify(savedFields);
  const localIssues = editorFields ? validateProfileFields(editorFields) : [];
  const savedIssues = loadedProfile
    ? [
        ...(readiness?.issues ?? []).map((issue) =>
          mapProfileProblem(issue, loadedProfile),
        ),
        ...(readiness?.warnings ?? []).map((issue) =>
          mapProfileProblem(issue, loadedProfile, true),
        ),
      ].filter(
        (issue) =>
          !issue.field ||
          savedFields?.[issue.field] === editorFields?.[issue.field],
      )
    : [];
  const issues = [
    ...localIssues.filter(
      (issue) => submitted || (issue.field && touched.has(issue.field)),
    ),
    ...savedIssues,
    ...serverIssues,
  ];
  const draftProtection = useProfileDraft({
    dirty,
    busy: mutating || workspace.applying,
    save: handleSaveProfile,
    register: workspace.registerEditGuard,
  });
  const requestSequence = useRef(0);
  const modelDiscoverySequence = useRef(0);
  const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>(
    [],
  );
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [modelDiscoveryStatus, setModelDiscoveryStatus] = useState<{
    readonly kind: "success" | "error";
    readonly message: string;
  }>();

  const config: GatewayConfig = useMemo(() => ({ token }), [token]);

  useEffect(() => {
    const nextRegistry = readRegistryMetadata(initialStatus);
    setRegistry(nextRegistry);
  }, [initialStatus]);

  useEffect(() => {
    clearLoadedProfileState();
  }, [token]);

  useEffect(() => {
    setEditingProfileName(false);
  }, [openedProfileId]);

  useEffect(() => {
    if (!editingProfileName) return;
    profileNameInputRef.current?.focus();
    profileNameInputRef.current?.select();
  }, [editingProfileName]);

  useEffect(() => {
    if (!openedProfileId || token.trim().length === 0) {
      return;
    }
    clearLoadedProfileState();
    const currentSequence = requestSequence.current + 1;
    requestSequence.current = currentSequence;
    setLoadingProfile(true);
    setPanelError(undefined);
    setNotice(undefined);
    void getProfile(config, openedProfileId).then(
      ({ profile, readiness }) => {
        if (requestSequence.current !== currentSequence) {
          return;
        }
        setLoadedProfile(profile);
        setReadiness(readiness);
        setServerIssues([]);
        setTouched(new Set());
        setSubmitted(false);
        setEditorFields(profileToEditorFields(profile));
        setLoadingProfile(false);
      },
      (error) => {
        if (requestSequence.current !== currentSequence) {
          return;
        }
        clearLoadedProfileState();
        setPanelError(errorMessage(error));
        setLoadingProfile(false);
      },
    );
  }, [config, openedProfileId, token]);

  useEffect(() => {
    if (token.trim().length === 0) {
      return;
    }
    void refreshRegistry();
  }, [token]);

  if (registry === undefined) {
    return <ConfigurationLoading />;
  }

  const selectedProfileId = registry.selectedProfileId;
  const deleteDisabled =
    openedProfileId === undefined ||
    openedProfileId === "default" ||
    openedProfileId === selectedProfileId;
  const saveDisabled =
    mutating ||
    workspace.applying ||
    loadingProfile ||
    loadedProfile === undefined ||
    editorFields === undefined;

  function clearLoadedProfileState() {
    const snapshot = clearLoadedProfileStateSnapshot({
      requestSequence: requestSequence.current,
      loadingProfile,
      showApiKey,
    });
    requestSequence.current = snapshot.requestSequence;
    setLoadingProfile(snapshot.loadingProfile);
    setLoadedProfile(snapshot.loadedProfile);
    setEditorFields(snapshot.editorFields);
    setShowApiKey(snapshot.showApiKey);
    clearModelDiscoveryState();
  }

  function clearModelDiscoveryState() {
    modelDiscoverySequence.current += 1;
    setDiscoveredModels([]);
    setDiscoveringModels(false);
    setModelDiscoveryStatus(undefined);
  }

  async function refreshRegistry() {
    const nextRegistry = await listProfiles(config);
    setRegistry(nextRegistry);
    return nextRegistry;
  }

  async function refreshStatusAfterMutation() {
    const status = await onReloadStatus({ keepProfilesOpen: true });
    onStatusChange(status);
    return status;
  }

  async function handleSaveProfile(): Promise<boolean> {
    if (
      loadedProfile === undefined ||
      editorFields === undefined ||
      mutating ||
      workspace.applying
    )
      return false;
    setSubmitted(true);
    if (validateProfileFields(editorFields).some((issue) => !issue.warning))
      return false;
    setServerIssues([]);
    setMutating(true);
    setPanelError(undefined);
    setNotice(undefined);
    try {
      const replacement = mergeProfileEditorFields(loadedProfile, editorFields);
      const result = await replaceProfile(
        config,
        loadedProfile.id,
        replacement,
      );
      setLoadedProfile(result.profile);
      setEditorFields(profileToEditorFields(result.profile));
      setReadiness(undefined);
      try {
        await refreshRegistry();
        await refreshStatusAfterMutation();
        const refreshed = await getProfile(config, result.profile.id);
        setReadiness(refreshed.readiness);
      } catch {
        setPanelError("配置已保存，但检查状态刷新失败，请重新进入配置页读取。");
      }
      setSubmitted(false);
      setTouched(new Set());
      setNotice(
        result.restartRequired
          ? "配置已保存，点击“应用当前配置”后生效。"
          : "Profile 已保存，选为当前配置并手动应用后生效。",
      );
      return true;
    } catch (error) {
      const fields =
        error instanceof GatewayRequestError ? error.fieldErrors : [];
      setServerIssues(
        error instanceof GatewayRequestError &&
          error.code === "profile_name_conflict"
          ? [
              {
                field: "name",
                section: "profile",
                message: "Profile 名称已存在，请换一个名称。",
              },
            ]
          : fields.map((issue) => mapProfileProblem(issue, loadedProfile)),
      );
      setPanelError(
        "保存失败，草稿已保留。" +
          (fields.length ? "请检查标记字段。" : errorMessage(error)),
      );
      return false;
    } finally {
      setMutating(false);
    }
  }

  const handleSelectProfile = async () => {
    if (openedProfileId === undefined || !(await draftProtection.request()))
      return;
    setMutating(true);
    setPanelError(undefined);
    setNotice(undefined);
    try {
      const result = await selectProfile(config, openedProfileId);
      setLoadedProfile(result.profile);
      setEditorFields(profileToEditorFields(result.profile));
      const nextRegistry = await refreshRegistry();
      const status = await refreshStatusAfterMutation();
      setRegistry(nextRegistry);
      setNotice(
        status.status === "ready"
          ? "当前选择已保存。"
          : "当前选择已保存，请检查配置后手动应用。",
      );
    } catch (error) {
      setPanelError(errorMessage(error));
    } finally {
      setMutating(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (
      openedProfileId === undefined ||
      deleteDisabled ||
      !(await draftProtection.request())
    )
      return;
    setMutating(true);
    setPanelError(undefined);
    setNotice(undefined);
    try {
      await deleteProfile(config, openedProfileId);
      clearLoadedProfileState();
      const nextRegistry = await refreshRegistry();
      await refreshStatusAfterMutation();
      setRegistry(nextRegistry);
      setOpenedProfileId(nextRegistry.selectedProfileId);
      setNotice("Profile deleted.");
    } catch (error) {
      setPanelError(errorMessage(error));
    } finally {
      setMutating(false);
    }
  };

  const handleDiscoverModels = async () => {
    if (editorFields === undefined) return;
    if (
      editorFields.baseUrl.trim().length === 0 ||
      editorFields.apiKey.trim().length === 0
    ) {
      setModelDiscoveryStatus({
        kind: "error",
        message: "请先填写模型服务地址和 API Key。",
      });
      return;
    }
    const sequence = modelDiscoverySequence.current + 1;
    modelDiscoverySequence.current = sequence;
    setDiscoveringModels(true);
    setModelDiscoveryStatus(undefined);
    try {
      const models = await discoverModels(config, {
        baseUrl: editorFields.baseUrl,
        apiKey: editorFields.apiKey,
      });
      if (modelDiscoverySequence.current !== sequence) return;
      setDiscoveredModels(models);
      setModelDiscoveryStatus({
        kind: "success",
        message:
          models.length === 0
            ? "Provider 返回了空模型列表，仍可手动填写模型 ID。"
            : `已获取 ${models.length} 个模型，可搜索选择或继续手动填写。`,
      });
    } catch (error) {
      if (modelDiscoverySequence.current !== sequence) return;
      setDiscoveredModels([]);
      setModelDiscoveryStatus({ kind: "error", message: errorMessage(error) });
    } finally {
      if (modelDiscoverySequence.current === sequence) {
        setDiscoveringModels(false);
      }
    }
  };

  return (
    <ProfileFeedback
      value={{
        issues,
        touch: (field) => setTouched((current) => new Set([...current, field])),
      }}
    >
      {draftProtection.dialog}
      <div className="setup-shell profile-settings">
        <PageHeader
          title="配置"
          titleAside={
            loadedProfile !== undefined && editorFields !== undefined ? (
              <div className="profile-title-editor">
                {editingProfileName ? (
                  <ProfileField name="name">
                    <input
                      ref={profileNameInputRef}
                      className="profile-title-input"
                      value={editorFields.name}
                      maxLength={100}
                      autoComplete="off"
                      aria-label="Profile 名称"
                      placeholder="输入 Profile 名称"
                      onChange={(event) => {
                        setServerIssues([]);
                        setEditorFields((current) =>
                          current === undefined
                            ? current
                            : { ...current, name: event.target.value },
                        );
                      }}
                      onBlur={() => setEditingProfileName(false)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          setEditingProfileName(false);
                        }
                        if (event.key === "Escape") {
                          setEditorFields((current) =>
                            current === undefined
                              ? current
                              : { ...current, name: loadedProfile.name },
                          );
                          setEditingProfileName(false);
                        }
                      }}
                    />
                  </ProfileField>
                ) : (
                  <strong className="profile-title-name">
                    {editorFields.name || "未命名 Profile"}
                  </strong>
                )}
                <button
                  type="button"
                  className="profile-title-edit"
                  disabled={
                    loadedProfile.id === "default" ||
                    mutating ||
                    workspace.applying
                  }
                  aria-label={
                    loadedProfile.id === "default"
                      ? "默认 Profile 名称不可修改"
                      : editingProfileName
                        ? "完成编辑 Profile 名称"
                        : "编辑 Profile 名称"
                  }
                  title={
                    loadedProfile.id === "default"
                      ? "默认 Profile 名称固定为 default"
                      : editingProfileName
                        ? "完成编辑"
                        : "编辑 Profile 名称"
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setEditingProfileName((current) => !current)}
                >
                  {editingProfileName ? (
                    <Check size={17} aria-hidden="true" />
                  ) : (
                    <PencilLine size={17} aria-hidden="true" />
                  )}
                </button>
              </div>
            ) : undefined
          }
          actions={
            <>
              <ProfileSwitcher />
              <button
                type="button"
                className="secondary-button"
                onClick={onClose}
              >
                返回消息
              </button>
            </>
          }
        />
        <main className="setup-main profile-main">
          <div className="profile-workspace profile-single-column">
            <section
              className="profile-editor-card"
              aria-labelledby="profile-editor-title"
            >
              <div className="panel-heading">
                <div>
                  <p className="eyebrow">第二步</p>
                  <h2 id="profile-editor-title">
                    {openedProfileId === undefined
                      ? "请选择配置"
                      : "填写模型信息"}
                  </h2>
                </div>
                <div className="editor-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={
                      openedProfileId === undefined ||
                      mutating ||
                      workspace.applying
                    }
                    onClick={() => void handleSelectProfile()}
                  >
                    选为当前配置
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={mutating}
                    onClick={onRestartRequired}
                  >
                    配置生效管理
                  </button>
                  <button
                    type="button"
                    className="danger-button"
                    disabled={deleteDisabled || mutating || workspace.applying}
                    onClick={() => void handleDeleteProfile()}
                  >
                    <Trash2 size={16} />
                    <span>删除</span>
                  </button>
                </div>
              </div>

              <ProfileProblemSummary
                name={loadedProfile?.name ?? openedProfileId ?? "Profile"}
              />
              <ProfileSectionIssues section="profile" />
              {panelError ? (
                <div className="error-banner" role="alert">
                  <AlertCircle size={17} />
                  <span>{panelError}</span>
                </div>
              ) : null}
              {notice ? (
                <div className="setup-success" role="status">
                  <CheckCircle2 size={17} />
                  <span>{notice}</span>
                </div>
              ) : null}

              {loadingProfile ? (
                <div className="profile-loading" role="status">
                  <LoaderCircle className="spin" size={18} />
                  <span>Loading profile</span>
                </div>
              ) : null}

              {openedProfileId !== undefined &&
              loadedProfile === undefined &&
              !loadingProfile ? (
                <div className="profile-placeholder">
                  <p>Select a profile again if loading failed.</p>
                </div>
              ) : null}

              {loadedProfile !== undefined && editorFields !== undefined ? (
                <form
                  className="setup-form profile-editor-form"
                  noValidate
                  onChange={() => setServerIssues([])}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSaveProfile();
                  }}
                >
                  <fieldset
                    className="profile-form-lock"
                    disabled={mutating || workspace.applying}
                  >
                    <fieldset className="identity-fields">
                      <legend>Agent 身份</legend>
                      <ProfileSectionIssues section="identity" />
                      <IdentityPersonaEditor
                        token={config.token}
                        timeZoneEditor={
                          <label className="field compact-field identity-resource identity-resource-timezone">
                            <span>Agent 时区</span>
                            <ProfileField name="agentTimeZone">
                              <select
                                value={editorFields.agentTimeZone}
                                onChange={(event) =>
                                  setEditorFields((current) =>
                                    current === undefined
                                      ? current
                                      : {
                                          ...current,
                                          agentTimeZone: event.target.value,
                                        },
                                  )
                                }
                                required
                              >
                                {!TIME_ZONE_OPTIONS.includes(
                                  editorFields.agentTimeZone,
                                ) &&
                                !COMMON_TIME_ZONE_SET.has(
                                  editorFields.agentTimeZone,
                                ) ? (
                                  <option value={editorFields.agentTimeZone}>
                                    {editorFields.agentTimeZone}
                                  </option>
                                ) : null}
                                <optgroup label="常用时区">
                                  {COMMON_TIME_ZONES.map((timeZone) => (
                                    <option key={timeZone} value={timeZone}>
                                      {timeZone}
                                    </option>
                                  ))}
                                </optgroup>
                                <optgroup label="全部时区">
                                  {TIME_ZONE_OPTIONS.map((timeZone) => (
                                    <option key={timeZone} value={timeZone}>
                                      {timeZone}
                                    </option>
                                  ))}
                                </optgroup>
                              </select>
                            </ProfileField>
                          </label>
                        }
                      />
                    </fieldset>
                    <fieldset className="identity-fields">
                      <legend>模型服务</legend>
                      <ProfileSectionIssues section="models" />
                      <div className="profile-field-grid">
                        <label className="field compact-field">
                          <span>模型服务地址</span>
                          <ProfileField name="baseUrl">
                            <input
                              type="url"
                              value={editorFields.baseUrl}
                              onChange={(event) => {
                                clearModelDiscoveryState();
                                setEditorFields((current) =>
                                  current === undefined
                                    ? current
                                    : {
                                        ...current,
                                        baseUrl: event.target.value,
                                      },
                                );
                              }}
                              autoComplete="url"
                              placeholder="例如 https://api.openai.com/v1"
                            />
                          </ProfileField>
                        </label>
                        <label className="field compact-field">
                          <span>模型服务 API Key</span>
                          <div className="password-field">
                            <ProfileField name="apiKey">
                              <input
                                type={showApiKey ? "text" : "password"}
                                value={editorFields.apiKey}
                                onChange={(event) => {
                                  clearModelDiscoveryState();
                                  setEditorFields((current) =>
                                    current === undefined
                                      ? current
                                      : {
                                          ...current,
                                          apiKey: event.target.value,
                                        },
                                  );
                                }}
                                autoComplete="new-password"
                                placeholder="输入服务商 API Key"
                              />
                            </ProfileField>
                            <button
                              type="button"
                              className="icon-button"
                              onClick={() =>
                                setShowApiKey((current) => !current)
                              }
                              aria-label={
                                showApiKey ? "Hide API key" : "Show API key"
                              }
                              title={
                                showApiKey ? "Hide API key" : "Show API key"
                              }
                            >
                              {showApiKey ? (
                                <EyeOff size={18} />
                              ) : (
                                <Eye size={18} />
                              )}
                            </button>
                          </div>
                        </label>
                      </div>
                      <div className="model-discovery-actions">
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={discoveringModels}
                          onClick={() => void handleDiscoverModels()}
                        >
                          <RefreshCw
                            className={discoveringModels ? "spin" : undefined}
                            size={16}
                          />
                          <span>
                            {discoveringModels ? "正在获取" : "获取模型列表"}
                          </span>
                        </button>
                        {modelDiscoveryStatus ? (
                          <span
                            className={`model-discovery-status ${modelDiscoveryStatus.kind}`}
                            role={
                              modelDiscoveryStatus.kind === "error"
                                ? "alert"
                                : "status"
                            }
                            aria-live="polite"
                          >
                            {modelDiscoveryStatus.message}
                          </span>
                        ) : null}
                      </div>
                      {discoveredModels.length > 0 ? (
                        <datalist id="discovered-models">
                          {discoveredModels.map((modelId) => (
                            <option key={modelId} value={modelId} />
                          ))}
                        </datalist>
                      ) : null}
                      <div className="setup-model-grid">
                        {(["light", "heavy"] as const).map((tier) => (
                          <ModelTierEditor
                            key={tier}
                            tier={tier}
                            fields={editorFields}
                            modelListId={
                              discoveredModels.length > 0
                                ? "discovered-models"
                                : undefined
                            }
                            onChange={(patch) =>
                              setEditorFields((current) =>
                                current === undefined
                                  ? current
                                  : { ...current, ...patch },
                              )
                            }
                          />
                        ))}
                      </div>
                    </fieldset>
                    <fieldset className="identity-fields">
                      <legend>消息白名单</legend>
                      <ProfileSectionIssues section="allowlist" />
                      <div className="profile-allowlist-grid">
                        <label className="field compact-field">
                          <span>入站白名单</span>
                          <ProfileField name="inboundAllowlistText">
                            <textarea
                              className="rule-editor"
                              value={editorFields.inboundAllowlistText}
                              onChange={(event) =>
                                setEditorFields((current) =>
                                  current === undefined
                                    ? current
                                    : {
                                        ...current,
                                        inboundAllowlistText:
                                          event.target.value,
                                      },
                                )
                              }
                              rows={4}
                              spellCheck={false}
                              autoComplete="off"
                              title="决定哪些平台消息可以进入 Runtime；每行一条 platform:group|private:ID，支持 *。"
                              placeholder={
                                "每行一条 platform:group|private:ID，支持 *\n例如 qq:group:123456"
                              }
                            />
                          </ProfileField>
                        </label>
                        <label className="field compact-field">
                          <span>出站白名单</span>
                          <ProfileField name="outboundAllowlistText">
                            <textarea
                              className="rule-editor"
                              value={editorFields.outboundAllowlistText}
                              onChange={(event) =>
                                setEditorFields((current) =>
                                  current === undefined
                                    ? current
                                    : {
                                        ...current,
                                        outboundAllowlistText:
                                          event.target.value,
                                      },
                                )
                              }
                              rows={4}
                              spellCheck={false}
                              autoComplete="off"
                              title="决定机器人可以向哪些群或用户投递；每行一条 platform:group|private:ID，支持 *。"
                              placeholder={
                                "每行一条 platform:group|private:ID，支持 *\n例如 qq:private:123456"
                              }
                            />
                          </ProfileField>
                        </label>
                      </div>
                    </fieldset>
                    <button
                      className="setup-button"
                      type="submit"
                      disabled={saveDisabled}
                    >
                      {mutating ? (
                        <LoaderCircle className="spin" size={18} />
                      ) : (
                        <Save size={18} />
                      )}
                      <span>{mutating ? "正在保存" : "保存配置"}</span>
                    </button>
                  </fieldset>
                </form>
              ) : null}
            </section>
          </div>
        </main>
      </div>
    </ProfileFeedback>
  );
}

function ModelTierEditor({
  tier,
  fields,
  modelListId,
  onChange,
}: {
  readonly tier: "light" | "heavy";
  readonly fields: ProfileEditorFields;
  readonly modelListId?: string | undefined;
  readonly onChange: (patch: Partial<ProfileEditorFields>) => void;
}) {
  const light = tier === "light";
  const label = light ? "轻量模型" : "重量模型";
  const thinkingEnabled = fields[`${tier}ThinkingEnabled`];
  const timingHintId = `model-timing-hint-${tier}`;
  return (
    <fieldset className="identity-fields model-tier-fields">
      <legend>{label}</legend>
      <label className="field">
        <span>模型 ID</span>
        <ProfileField name={`${tier}Model`}>
          <input
            value={fields[`${tier}Model`]}
            list={modelListId}
            onChange={(event) =>
              onChange({ [`${tier}Model`]: event.target.value })
            }
            autoComplete="off"
            placeholder={light ? "gpt-4o-mini" : "gpt-4o"}
          />
        </ProfileField>
      </label>
      {light ? (
        <label className="field">
          <span>群聊判断模型 ID（可选）</span>
          <ProfileField name="groupLightModel">
            <input
              value={fields.groupLightModel}
              list={modelListId}
              onChange={(event) =>
                onChange({ groupLightModel: event.target.value })
              }
              autoComplete="off"
              placeholder="留空沿用轻量模型"
            />
          </ProfileField>
          <small>
            只影响群聊接话判断，沿用轻量模型的服务商和生成设置。私聊和回复正文保持原配置。
          </small>
        </label>
      ) : null}
      <label
        className="setup-check thinking-toggle"
        title="关闭时向 AI SDK 传递 reasoning: none。"
      >
        <ProfileField name={`${tier}ThinkingEnabled`}>
          <input
            type="checkbox"
            checked={thinkingEnabled}
            onChange={(event) =>
              onChange({ [`${tier}ThinkingEnabled`]: event.target.checked })
            }
          />
        </ProfileField>
        <span>启用思考模式</span>
        <span className="wb-sr-only">
          关闭时向 AI SDK 传递 reasoning: none。
        </span>
      </label>
      <div className="model-tier-compact-grid">
        <label className="field">
          <span>Reasoning effort</span>
          <ProfileField name={`${tier}ReasoningEffort`}>
            <select
              value={fields[`${tier}ReasoningEffort`]}
              disabled={!thinkingEnabled}
              onChange={(event) =>
                onChange({ [`${tier}ReasoningEffort`]: event.target.value })
              }
            >
              <option value="provider-default">Provider 默认</option>
              <option value="minimal">Minimal</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="xhigh">XHigh</option>
            </select>
          </ProfileField>
        </label>
        <label className="field">
          <span>模型调用超时（秒）</span>
          <ProfileField name={`${tier}TimeoutSeconds`}>
            <input
              type="number"
              aria-describedby={timingHintId}
              min="0.001"
              max="300"
              step="0.001"
              value={fields[`${tier}TimeoutSeconds`]}
              onChange={(event) =>
                onChange({ [`${tier}TimeoutSeconds`]: event.target.value })
              }
              placeholder="留空使用 300 秒"
            />
          </ProfileField>
        </label>
        <label className="field">
          <span>单次耗时参考（毫秒）</span>
          <ProfileField name={`${tier}RecommendedDurationMs`}>
            <input
              type="number"
              aria-describedby={timingHintId}
              min="1"
              max="300000"
              step="1"
              value={fields[`${tier}RecommendedDurationMs`]}
              onChange={(event) =>
                onChange({
                  [`${tier}RecommendedDurationMs`]: event.target.value,
                })
              }
              placeholder={light ? "例如 2000" : "例如 5000"}
            />
          </ProfileField>
        </label>
      </div>
      <p className="model-timing-hint" id={timingHintId} role="status">
        {modelTimingHint(fields, tier)}
      </p>
    </fieldset>
  );
}

function AdapterManagementSection({
  token,
  children,
}: {
  readonly token: string;
  readonly children: (
    openNapCatConfiguration: () => void,
    napCatWsUrl: string | undefined,
    napCatEndpointState: "loading" | "ready" | "error",
  ) => ReactNode;
}) {
  const config = useMemo(() => ({ token }), [token]);
  const [enabled, setEnabled] = useState(false);
  const [revision, setRevision] = useState("");
  const [wsUrl, setWsUrl] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [selfId, setSelfId] = useState("");
  const [reconnectMs, setReconnectMs] = useState("3000");
  const [hasAccessToken, setHasAccessToken] = useState(false);
  const [showAccessToken, setShowAccessToken] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [endpointState, setEndpointState] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [configurationOpen, setConfigurationOpen] = useState(false);

  useEffect(() => {
    void getNapCatStatus(config).then(
      (status) => {
        setRevision(status.revision);
        setEnabled(status.enabled);
        setWsUrl(status.wsUrl ?? "");
        setSelfId(status.selfId ?? "");
        setReconnectMs(String(status.reconnectMs));
        setHasAccessToken(status.hasAccessToken);
        setEndpointState("ready");
        setLoading(false);
      },
      (reason) => {
        setError(errorMessage(reason));
        setEndpointState("error");
        setLoading(false);
      },
    );
  }, [config]);
  useEffect(() => {
    const refresh = () => {
      void getNapCatStatus(config).then(
        (status) => {
          setRevision(status.revision);
          setEnabled(status.enabled);
          if (!configurationOpen) {
            setWsUrl(status.wsUrl ?? "");
            setSelfId(status.selfId ?? "");
            setReconnectMs(String(status.reconnectMs));
            setHasAccessToken(status.hasAccessToken);
          }
        },
        () => undefined,
      );
    };
    window.addEventListener("kaguya:features-changed", refresh);
    return () => window.removeEventListener("kaguya:features-changed", refresh);
  }, [config, configurationOpen]);

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const result = await saveNapCatSettings(config, {
        revision,
        enabled,
        wsUrl,
        accessToken,
        selfId,
        reconnectMs: Number(reconnectMs),
      });
      setHasAccessToken(result.status.hasAccessToken);
      setRevision(result.status.revision);
      setEndpointState("ready");
      setConfigurationOpen(false);
      window.dispatchEvent(new Event("kaguya:features-changed"));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {children(
        () => setConfigurationOpen(true),
        wsUrl || undefined,
        endpointState,
      )}
      <Dialog.Root
        open={configurationOpen}
        onOpenChange={(open) => {
          if (!saving) setConfigurationOpen(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="wb-overlay" />
          <Dialog.Content className="wb-dialog napcat-dialog">
            <Dialog.Title>配置 NapCat</Dialog.Title>
            <Dialog.Description>
              填写 NapCat OneBot 正向 WebSocket（服务器）参数。保存后重启
              Kaguya，适配器才会使用新设置。
            </Dialog.Description>
            {error ? <FieldMessage tone="error">{error}</FieldMessage> : null}
            {loading ? (
              <div className="profile-loading" role="status">
                <LoaderCircle className="spin" size={18} />
                <span>正在读取 NapCat 配置</span>
              </div>
            ) : null}
            {!loading ? (
              <form
                className="setup-form"
                onSubmit={(event) => void handleSave(event)}
              >
                <label className="field">
                  <span>正向 WebSocket 服务器地址</span>
                  <input
                    type="url"
                    value={wsUrl}
                    onChange={(event) => setWsUrl(event.target.value)}
                    placeholder="ws://127.0.0.1:3001"
                  />
                </label>
                <label className="field">
                  <span>
                    Access Token{" "}
                    {hasAccessToken ? "（已保存，留空则保留）" : "（可选）"}
                  </span>
                  <div className="password-field">
                    <input
                      type={showAccessToken ? "text" : "password"}
                      value={accessToken}
                      onChange={(event) => setAccessToken(event.target.value)}
                      autoComplete="new-password"
                      placeholder={
                        hasAccessToken
                          ? "留空以保留当前 token"
                          : "NapCat access token"
                      }
                    />
                    <Button
                      type="button"
                      className="icon-button"
                      onClick={() => setShowAccessToken((current) => !current)}
                      aria-label={
                        showAccessToken
                          ? "隐藏 Access Token"
                          : "显示 Access Token"
                      }
                    >
                      {showAccessToken ? (
                        <EyeOff size={18} />
                      ) : (
                        <Eye size={18} />
                      )}
                    </Button>
                  </div>
                </label>
                <label className="field">
                  <span>机器人 QQ 号（可选）</span>
                  <input
                    value={selfId}
                    onChange={(event) => setSelfId(event.target.value)}
                    placeholder="例如 123456789"
                  />
                </label>
                <label className="field">
                  <span>断线重连间隔（毫秒）</span>
                  <input
                    type="number"
                    min={100}
                    max={3600000}
                    step={100}
                    value={reconnectMs}
                    onChange={(event) => setReconnectMs(event.target.value)}
                  />
                </label>
                <div className="editor-actions napcat-dialog-actions">
                  <Button
                    className="setup-button"
                    type="submit"
                    disabled={saving}
                  >
                    {saving ? "正在保存" : "保存配置"}
                  </Button>
                  <Dialog.Close asChild>
                    <Button disabled={saving}>取消</Button>
                  </Dialog.Close>
                </div>
              </form>
            ) : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

function ConfigurationLoading() {
  return (
    <div className="setup-shell">
      <SetupHeader subtitle="配置引导" />
      <div className="setup-status" role="status">
        <LoaderCircle className="spin" size={20} />
        <span>正在读取配置状态</span>
      </div>
    </div>
  );
}

function ConfigurationStatusError({
  message,
}: {
  readonly message: string | undefined;
}) {
  return (
    <div className="setup-shell">
      <SetupHeader subtitle="配置引导" />
      <section className="setup-card setup-status-card" role="alert">
        <Settings2 size={22} />
        <h1>无法读取配置状态</h1>
        <p>{message ?? "请确认 Kaguya 服务正在运行"}</p>
        <button
          type="button"
          className="setup-button"
          onClick={() => window.location.reload()}
        >
          重新检查
        </button>
      </section>
    </div>
  );
}

function AccessLinkRequired({ invalid }: { readonly invalid: boolean }) {
  return (
    <div className="setup-shell">
      <SetupHeader subtitle="访问受限" />
      <section className="setup-card setup-status-card" role="alert">
        <LockKeyhole size={22} />
        <h1>{invalid ? "访问链接已失效" : "需要启动访问链接"}</h1>
        <p>
          {invalid
            ? "Server 每次重启都会生成新链接。请回到当前 Kaguya Server 的终端，重新打开完整链接。"
            : "请回到 Kaguya Server 的终端，打开其中显示的完整 Kaguya access URL。"}
        </p>
        <code className="access-link-example">
          Kaguya access URL: …/#gatewayToken=…
        </code>
      </section>
    </div>
  );
}

function SetupHeader({ subtitle }: { readonly subtitle: string }) {
  return (
    <header className="topbar">
      <BrandIdentity subtitle={subtitle} />
    </header>
  );
}

function BrandIdentity({ subtitle }: { readonly subtitle: string }) {
  return (
    <div className="brand-identity">
      <img className="brand-logo" src="/kaguya-logo.png" alt="" />
      <div>
        <h1>Kaguya</h1>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}

export function readGatewayToken(
  hash = typeof location === "undefined" ? "" : location.hash,
): string {
  const match = /^#gatewayToken=([^&]*)$/u.exec(hash);
  if (match === null) {
    return "";
  }
  try {
    return decodeURIComponent(match[1] ?? "");
  } catch {
    return "";
  }
}

export function deriveConfigurationView(
  status: ConfigurationStatus,
  current: ConfigurationView,
  keepProfilesOpen: boolean,
): ConfigurationView {
  if (status.status === "invalid" || status.status === "review_required") {
    return "profiles";
  }
  if (status.status === "restart_required") {
    return "restart";
  }
  if (keepProfilesOpen && current === "profiles") {
    return "profiles";
  }
  return "chat";
}

export function clearLoadedProfileStateSnapshot(input: {
  readonly requestSequence: number;
  readonly loadingProfile: boolean;
  readonly showApiKey: boolean;
}): ClearedLoadedProfileStateSnapshot {
  return {
    requestSequence: input.requestSequence + 1,
    loadingProfile: false,
    loadedProfile: undefined,
    editorFields: undefined,
    showApiKey: false,
  };
}

export function readRegistryMetadata(
  status: ConfigurationStatus | undefined,
): ProfileRegistryMetadata | undefined {
  if (status === undefined) {
    return undefined;
  }
  if (
    typeof status.selectedProfileId !== "string" ||
    !Array.isArray(status.profiles)
  ) {
    throw new Error(
      "Configuration status is missing profile registry metadata",
    );
  }
  return {
    selectedProfileId: status.selectedProfileId,
    profiles: status.profiles,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof GatewayRequestError) {
    if (error.code === "core_unavailable") {
      return "核心消息入口尚未接入";
    }
    if (error.code === "unauthorized") {
      return "服务令牌无效";
    }
    if (error.code === "rate_limited") {
      return "请求过于频繁，请稍后再试";
    }
    if (error.code === "configuration_unavailable") {
      return "配置仓库当前不可用";
    }
    if (error.code === "profile_name_conflict") {
      return "Profile 名称已存在";
    }
    if (error.code === "profile_not_found") {
      return "Profile 不存在";
    }
    if (error.code === "profile_protected") {
      return "default Profile 不可修改或删除";
    }
    if (error.code === "profile_in_use") {
      return "当前选中的 Profile 不能删除";
    }
    if (error.code === "profile_invalid") {
      return "Profile 内容不完整或无效";
    }
    return error.message;
  }
  return "发送消息时发生未知错误";
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof GatewayRequestError && error.status === 401;
}
