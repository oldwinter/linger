import {
  BookOpen01Icon,
  ComputerTerminal01Icon,
  Globe02Icon,
  LockKeyIcon,
  PuzzleIcon,
} from "@hugeicons/core-free-icons";
import type { To } from "react-router";

import type { IconSvgElement } from "@/components/ui/icon";
import type { CoreModuleId } from "@/features/core-modules/core-modules";
import type { Message } from "@/i18n/messages";

import { settingsToolsMessages as tm } from "./settings-tools.messages";

export const SETTINGS_TOOL_IDS = [
  "knowledge-vaults",
  "cli-tools",
  "credential-vault",
  "deepseek-extensions",
] as const;

export type SettingsToolId = (typeof SETTINGS_TOOL_IDS)[number];

export const DEFAULT_SETTINGS_TOOL_ID: SettingsToolId = "knowledge-vaults";

export const RETIRED_SETTINGS_TOOL_IDS = [
  "connectors",
  "web-search",
  "ui-widgets",
  "browser",
  "computer-use",
] as const;

export type RetiredSettingsToolId = (typeof RETIRED_SETTINGS_TOOL_IDS)[number];

/**
 * Canonical replacement destinations for the 5 duplicate tool panels retired
 * from `/settings/tools/*`, preserving every legacy bookmark and deep link.
 */
export const RETIRED_TOOL_REDIRECTS: Readonly<
  Record<RetiredSettingsToolId, (encodedTenant: string) => string>
> = {
  connectors: (encodedTenant) => `/t/${encodedTenant}/apps`,
  "web-search": (encodedTenant) => `/t/${encodedTenant}/apps?tab=web-search`,
  "ui-widgets": (encodedTenant) => `/t/${encodedTenant}/settings/modules`,
  browser: (encodedTenant) =>
    `/t/${encodedTenant}/settings/computers?tab=browser`,
  "computer-use": (encodedTenant) =>
    `/t/${encodedTenant}/settings/computers?tab=computer-use`,
};

export interface SettingsToolDefinition<TId extends string = SettingsToolId> {
  readonly id: TId;
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
  readonly description: Message<string>;
  /** Optional Core Module that gates visibility and direct-route access. */
  readonly requiredCoreModule?: CoreModuleId;
  /** Bilingual search keywords (ASCII + Pinyin + escaped Unicode for zh-CN). */
  readonly keywords: readonly string[];
}

export type VisibleSettingsToolId = SettingsToolId | "web-search";

export const WEB_SEARCH_TOOL_KEYWORDS: readonly string[] = [
  "web search",
  "search",
  "tavily",
  "brave",
  "exa",
  "firecrawl",
  "duckduckgo",
  "you.com",
  "local search",
  "webpage reading",
  "wangluosousuo",
  "wangyesousuo",
  "sousuo",
  "wlss",
  "wyss",
  "ss",
  "\u7f51\u7edc\u641c\u7d22",
  "\u7f51\u9875\u641c\u7d22",
  "\u641c\u7d22",
  "\u641c\u7d22\u5f15\u64ce",
  "\u7f51\u9875\u8bfb\u53d6",
];

/**
 * Fallback Tools entry shown only when the `external-connectors` Core Module
 * is disabled so Web Search remains independently configurable without `/apps`.
 */
export const FALLBACK_WEB_SEARCH_TOOL_DEFINITION: SettingsToolDefinition<"web-search"> =
  {
    id: "web-search",
    icon: Globe02Icon,
    label: tm.toolWebSearch,
    description: tm.toolWebSearchDescription,
    keywords: WEB_SEARCH_TOOL_KEYWORDS,
  };

export function getVisibleSettingsTools(
  isCoreModuleEnabled?: (id: CoreModuleId) => boolean,
): readonly SettingsToolDefinition<VisibleSettingsToolId>[] {
  const externalConnectorsEnabled = isCoreModuleEnabled
    ? isCoreModuleEnabled("external-connectors")
    : true;
  const activeTools: SettingsToolDefinition<VisibleSettingsToolId>[] =
    SETTINGS_TOOLS_REGISTRY.filter(
      (tool) =>
        !tool.requiredCoreModule ||
        (isCoreModuleEnabled
          ? isCoreModuleEnabled(tool.requiredCoreModule)
          : true),
    );
  return externalConnectorsEnabled
    ? activeTools
    : [...activeTools, FALLBACK_WEB_SEARCH_TOOL_DEFINITION];
}

export const SETTINGS_TOOLS_REGISTRY: readonly SettingsToolDefinition[] = [
  {
    id: "knowledge-vaults",
    icon: BookOpen01Icon,
    label: tm.toolKnowledgeVaults,
    description: tm.toolKnowledgeVaultsDescription,
    keywords: [
      "knowledge vaults",
      "vault",
      "obsidian",
      "markdown",
      "document parsing",
      "pdf",
      "office",
      "index",
      "bendizhishiku",
      "zhishiku",
      "zsk",
      "\u672c\u5730\u77e5\u8bc6\u5e93",
      "\u77e5\u8bc6\u5e93",
      "\u6587\u6863\u89e3\u6790",
      "\u7d22\u5f15",
    ],
  },
  {
    id: "cli-tools",
    icon: ComputerTerminal01Icon,
    label: tm.toolCliTools,
    description: tm.toolCliToolsDescription,
    keywords: [
      "cli tools",
      "shared cli tools",
      "command line",
      "gh",
      "github cli",
      "linear",
      "glab",
      "obsidian",
      "opencli",
      "ripgrep",
      "rg",
      "uv",
      "vercel",
      "wrangler",
      "all-cli",
      "homebrew",
      "npm",
      "tongyongminglinghanggongju",
      "minglinghang",
      "gongju",
      "\u901a\u7528\u547d\u4ee4\u884c\u5de5\u5177",
      "\u547d\u4ee4\u884c\u5de5\u5177",
      "\u5168\u5c40\u547d\u4ee4\u884c",
    ],
  },
  {
    id: "credential-vault",
    icon: LockKeyIcon,
    label: tm.toolCredentialVault,
    description: tm.toolCredentialVaultDescription,
    keywords: [
      "credential vault",
      "credentials",
      "keychain",
      "secrets",
      "totp",
      "passwords",
      "pingjujinku",
      "pjjk",
      "\u51ed\u636e\u91d1\u5e93",
      "\u51ed\u636e",
      "\u94a5\u5319\u4e32",
      "\u5bc6\u94a5",
    ],
  },
  {
    id: "deepseek-extensions",
    icon: PuzzleIcon,
    label: tm.toolDeepSeekExtensions,
    description: tm.toolDeepSeekExtensionsDescription,
    keywords: [
      "deepseek",
      "deepseek extensions",
      "deepseek harness",
      "dsh",
      "extensions",
      "connectors",
      "feishu",
      "dingtalk",
      "notion",
      "linear",
      "kuozhan",
      "deepseekkuozhan",
      "\u6269\u5c55\u80fd\u529b",
      "\u5b98\u65b9\u6269\u5c55",
      "\u98de\u4e66",
      "\u9489\u9489",
    ],
  },
];

const TOOL_BY_ID: Readonly<Record<SettingsToolId, SettingsToolDefinition>> =
  Object.fromEntries(
    SETTINGS_TOOLS_REGISTRY.map((entry) => [entry.id, entry]),
  ) as Record<SettingsToolId, SettingsToolDefinition>;

const TOOL_ID_SET = new Set<string>(SETTINGS_TOOL_IDS);
const RETIRED_TOOL_ID_SET = new Set<string>(RETIRED_SETTINGS_TOOL_IDS);

export function isSettingsToolId(value: unknown): value is SettingsToolId {
  return typeof value === "string" && TOOL_ID_SET.has(value);
}

export function isRetiredSettingsToolId(
  value: unknown,
): value is RetiredSettingsToolId {
  return typeof value === "string" && RETIRED_TOOL_ID_SET.has(value);
}

export function resolveRetiredToolRedirect(
  toolId: RetiredSettingsToolId,
  tenantId: string,
  search: string,
  hash: string,
): To {
  const encodedTenant = encodeURIComponent(tenantId);
  const destination = new URL(
    RETIRED_TOOL_REDIRECTS[toolId](encodedTenant),
    "https://lingerx.invalid",
  );
  const mergedParams = new URLSearchParams(search);
  destination.searchParams.forEach((value, key) => {
    mergedParams.set(key, value);
  });
  const nextSearch = mergedParams.toString();
  return {
    pathname: destination.pathname,
    search: nextSearch ? `?${nextSearch}` : "",
    hash,
  };
}

export function getSettingsToolDefinition(
  id: SettingsToolId,
): SettingsToolDefinition {
  return TOOL_BY_ID[id];
}
