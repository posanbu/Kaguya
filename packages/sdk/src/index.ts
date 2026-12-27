/**
 * `@kaguya/sdk` 公共出口，为模块与插件作者提供 Kind 定义、模块清单与订阅、受限 Selector 查询、
 * 观察能力、行动执行与原生工具契约。纯静态导出，无运行时副作用。
 */
export {
  defineInformationKind,
  type DefineInformationKindInput,
  type InformationKindDefinition,
  type InformationLogDisabledPolicy,
  type InformationLogEnabledPolicy,
  type InformationLogLevel,
  type InformationLogPolicy,
  type InformationLogProjection,
  type InformationReferenceRule,
  type InformationRegistrationInput,
} from "./information-kind.js";
export {
  defineInformationSelector,
  readAllOutgoingInformation,
  InformationIntegrityError,
  informationIntegrityFailure,
  type InformationFindQuery,
  type InformationRelatedQuery,
  type InformationRetrievalQuery,
  type InformationSelectorContext,
  type InformationSelectorDefinition,
  type InformationSelectorLedger,
} from "./information-selector.js";
export * from "./modules.js";
export * from "./module-plugin.js";

export * from "./observation.js";

export * from "./action.js";
export * from "./native-tools.js";
export * from "./media-resources.js";
export * from "./continuity.js";
