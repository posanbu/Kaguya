/**
 * QQ 表情 learn/select 模板纳入同一 default/local 读取和校验流程。
 * 功能概述：第一方模板的 Node 加载入口，优先读取显式声明的 local 覆盖。
 * 主要职责：loadFirstPartyPromptTemplates 返回消息组、授权消息、Light、人物事实和表达学习模板并预检整组。
 * 代码库关系：资源存储与编译器共用 prompt-declarations；composition 注入运行模块。
 * 输入输出与副作用：只读未渲染模板，保留有效空白；缺失 local 才回退，非法内容直接拒绝。
 */
import type { HeavyPromptTemplates } from "../first-party/heavy/message-prompt.js";
import {
  qqExpressionModulePromptTemplates,
  qqExpressionTemplateDeclarations,
  authorizedMessageTemplateDeclarations,
  heavyModulePromptTemplates,
  messageTemplateDeclarations,
  identityAliasesTemplateDeclaration,
  identityNameTemplateDeclaration,
  identityPersonaTemplateDeclaration,
  lightTemplateDeclaration,
  lightBootstrapPolicyDeclaration,
  lightPlatformPolicyDeclarations,
  nativeMemoryTemplateDeclaration,
  continuityTemplateDeclaration,
} from "../prompt-declarations.js";
import {
  type PromptResource,
  readPromptResources,
  validatePromptResources,
} from "./prompt-template-store.js";
export * from "./prompt-template-store.js";
export type { HeavyPromptTemplates } from "../first-party/heavy/message-prompt.js";
export interface FirstPartyPromptTemplates {
  readonly identityName: string;
  readonly identityAliases: readonly string[];
  readonly identityPersona: string;
  readonly qqExpression: { readonly learn: string; readonly select: string };
  readonly authorizedMessage: {
    readonly automatic: string;
    readonly admin: string;
  };
  readonly heavy: HeavyPromptTemplates;
  readonly nativeMemory: string;
  readonly continuity: string;
  readonly light: string;
  readonly lightBootstrapPolicy: string;
  readonly lightPlatformPolicies: Readonly<
    Record<"default" | "qq" | "web", string>
  >;
}
const lightDeclarations = [
  lightTemplateDeclaration,
  lightBootstrapPolicyDeclaration,
  ...lightPlatformPolicyDeclarations,
];
const identityDeclarations = [
  identityNameTemplateDeclaration,
  identityAliasesTemplateDeclaration,
  identityPersonaTemplateDeclaration,
];
export function loadFirstPartyPromptTemplates(
  options: { readonly root?: URL } = {},
): FirstPartyPromptTemplates {
  const nativeMemory = readPromptResources(
    [nativeMemoryTemplateDeclaration],
    options.root,
  );
  validatePromptResources([nativeMemoryTemplateDeclaration], nativeMemory);
  const continuity = readPromptResources(
    [continuityTemplateDeclaration],
    options.root,
  );
  validatePromptResources([continuityTemplateDeclaration], continuity);
  const messages = readPromptResources(
    heavyModulePromptTemplates,
    options.root,
  );
  const lightResources = readPromptResources(lightDeclarations, options.root);
  const identity = readPromptResources(identityDeclarations, options.root);
  const qqExpression = readPromptResources(
    qqExpressionModulePromptTemplates,
    options.root,
  );
  for (const [declarations, values] of [
    [qqExpressionModulePromptTemplates, qqExpression],
    [heavyModulePromptTemplates, messages],
    [lightDeclarations, lightResources],
    [identityDeclarations, identity],
  ] as const) {
    // 保持启动错误上下文；管理端只公开稳定错误代码。
    for (const value of values)
      if (!value.content.trim())
        throw new Error(`Prompt template is empty: ${value.templateId}`);
    validatePromptResources(declarations, values);
  }
  const identityName = identity[0]!.content.trim();
  const identityAliases = [
    ...new Set(
      identity[1]!.content
        .split(/\r?\n/u)
        .map((alias) => alias.trim())
        .filter(Boolean),
    ),
  ];
  if (!identityName) throw new Error("Agent identity name is empty");
  if (identityAliases.length === 0)
    throw new Error("Agent identity aliases are empty");
  if (identityAliases.includes(identityName))
    throw new Error("Agent identity aliases must differ from the name");
  const content = (resources: readonly PromptResource[], id: string) =>
    resources.find((resource) => resource.templateId === id)!.content;
  return {
    qqExpression: Object.fromEntries(
      qqExpressionTemplateDeclarations.map((d) => [
        d.key,
        content(qqExpression, d.templateId),
      ]),
    ) as unknown as FirstPartyPromptTemplates["qqExpression"],
    nativeMemory: nativeMemory[0]!.content,
    continuity: continuity[0]!.content,
    identityName,
    identityAliases,
    identityPersona: identity[2]!.content,
    authorizedMessage: Object.fromEntries(
      authorizedMessageTemplateDeclarations.map((d) => [
        d.key,
        content(messages, d.templateId),
      ]),
    ) as unknown as FirstPartyPromptTemplates["authorizedMessage"],
    heavy: Object.fromEntries([
      ...messageTemplateDeclarations.map(
        (d) => [d.key, content(messages, d.fileStem)] as const,
      ),
      ["behavior", content(messages, "heavy.behavior")],
      [
        "platformStyles",
        {
          default: content(messages, "heavy.platform-style"),
          qq: content(messages, "heavy.platform-style-qq"),
          web: content(messages, "heavy.platform-style-web"),
        },
      ],
    ]) as unknown as HeavyPromptTemplates,
    light: content(lightResources, lightTemplateDeclaration.templateId),
    lightBootstrapPolicy: content(
      lightResources,
      lightBootstrapPolicyDeclaration.templateId,
    ),
    lightPlatformPolicies: {
      default: content(lightResources, "light.platform-policy"),
      qq: content(lightResources, "light.platform-policy-qq"),
      web: content(lightResources, "light.platform-policy-web"),
    },
  };
}
