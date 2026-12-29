/**
 * `@kaguya/modules` 公共出口，集中重导出一方业务模块（Identity、Router/Situation、Heavy、Lifecycle、Memory、
 * Continuity、QQ 表情等）、Kind 契约、离线 Kind 清单与默认装配工厂。纯静态导出，导入无运行时副作用。
 */
export { identityModule } from "./first-party/identity/index.js";
export {
  buildSituationFrame,
  assembleSituationContext,
} from "./first-party/situation-model.js";
export {
  displayPersonName,
  type FrozenPersonName,
} from "./first-party/person-name.js";
export {
  createRouterModule,
  createSituationRuntimeModule,
  routerSettingsSchema,
  routerStateSelector,
  lightActionSchema,
  type CreateRouterModuleOptions,
} from "./first-party/router/index.js";
export {
  heartbeatSettingsSchema,
  heartbeatScopeSelector,
  heartbeatDueSelector,
} from "./first-party/heartbeat/index.js";
export {
  attentionArousalSettingsSchema,
  attentionArousalStateSelector,
  attentionArousalTimerSelector,
  decideAttentionArousal,
  isNightSleepTime,
  localTimeOfDay,
  nextLocalTimeOccurrence,
  type CreateAttentionArousalModuleOptions,
  type AttentionArousalOutcome,
  type AttentionArousalSettings,
} from "./first-party/attention-arousal/index.js";
export {
  createHeavyModule,
  messageTaskOutputSchema,
  messageResponseOutputSchema,
  heavySettingsSchema,
  modelTierSchema,
  type CreateHeavyModuleOptions,
  type HeavySettings,
  type ModelTaskCapability,
  type ModelTaskRequest,
  type ModelTaskResult,
  type ModelTaskCompletedInformationPayload,
  type ModelTier,
  type ModuleModelSelection,
  type AgentIdentity,
  type HeavyPromptTemplates,
} from "./first-party/heavy/index.js";
export {
  compileMessagePromptFromInformation,
  currentAcceptedMessageSelector,
  turnMessageContextSelector,
  inboundMemoryPromptRenderer,
} from "./first-party/heavy/message-context.js";
export {
  assistantTextInformationKind,
  authorizedAssistantOutputInformationKind,
  messageOutputProcessorReady,
  deliveryRequestedInformationKind,
  filterDecisionInformationKind,
  inboundTextInformationKind,
  inboundTextInformationPayloadSchema,
  messageTargetSchema,
  type MessageTarget,
  messageIntentRequestedInformationKind,
  heavyResponseSilentInformationKind,
  messageIntentRequestedInformationPayloadSchema,
  chatScopeEntityInformationKind,
  chatScopeBindingInformationKind,
  platformAccountEntityInformationKind,
  platformAccountBindingInformationKind,
  personEntityInformationKind,
  personObservedInformationKind,
  personResolutionInformationKind,
  personContextCompletedInformationKind,
  turnContextCompletedInformationKind,
  turnBootstrapProjectionSchema,
  normalizeTurnBootstrap,
  attentionArousalStateRecordedInformationKind,
  attentionArousalCompletedInformationKind,
  waitRequestedInformationKind,
  attentionArousalActivityInformationKind,
  heartbeatScheduledInformationKind,
  heartbeatFiredInformationKind,
  heartbeatSupersededInformationKind,
  heartbeatFailedInformationKind,
  turnCandidateInformationKind,
  turnClaimedInformationKind,
  turnStartedInformationKind,
  turnDecisionSupersededInformationKind,
  turnCompletedInformationKind,
  turnWaitingInformationKind,
  turnSilentInformationKind,
  turnFailedInformationKind,
  turnSupersededInformationKind,
  type MessageIntentRequestedInformationPayload,
  type TurnBootstrapProjection,
  type NormalizedTurnBootstrapProjection,
  type AttentionArousalState,
} from "./first-party/information-kinds.js";
export {
  createFirstPartyModuleCatalog,
  createFirstPartyModuleActivations,
  createFirstPartyModuleConfigDefaults,
  type FirstPartyModuleInstanceConfig,
} from "./first-party/catalog.js";

export { createNativeMemoryModule } from "./first-party/memory-native/index.js";

export * from "./first-party/message-authorization.js";
export {
  conversationContextCapability,
  type ConversationContextReader,
} from "./first-party/conversation-context.js";
export {
  identityAliasesTemplateDeclaration,
  identityNameTemplateDeclaration,
  identityPersonaTemplateDeclaration,
} from "./prompt-declarations.js";

export { createAuthorizedMessagePromptRenderer } from "./first-party/heavy/authorized-prompt.js";

export { createQqExpressionModule } from "./first-party/qq-expression/index.js";

export {
  createLifecycleModule,
  lifecycleSettingsSchema,
} from "./first-party/lifecycle/index.js";
export {
  lifecycleStartupCapability,
  lifecycleStartedInformationKind,
} from "./first-party/lifecycle/pulse.js";
export { lifecycleStateInformationKind } from "./first-party/lifecycle/activity.js";

export { offlineFirstPartyKinds } from "./offline-kinds.js";
