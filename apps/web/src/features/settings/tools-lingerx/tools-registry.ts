import {
  BookOpen01Icon,
  ComputerTerminal01Icon,
  Cursor02Icon,
  Globe02Icon,
  LayoutGridIcon,
  LockKeyIcon,
  PuzzleIcon,
  Search01Icon,
  WebhookIcon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import type { CoreModuleId } from "@/features/core-modules/core-modules";
import type { Message } from "@/i18n/messages";

import { settingsToolsMessages as tm } from "./settings-tools.messages";

export const SETTINGS_TOOL_IDS = [
  "computer-use",
  "browser",
  "web-search",
  "knowledge-vaults",
  "ui-widgets",
  "connectors",
  "cli-tools",
  "credential-vault",
  "deepseek-extensions",
] as const;

export type SettingsToolId = (typeof SETTINGS_TOOL_IDS)[number];

export const DEFAULT_SETTINGS_TOOL_ID: SettingsToolId = "computer-use";

export interface SettingsToolDefinition {
  readonly id: SettingsToolId;
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
  readonly description: Message<string>;
  /** Optional Core Module that gates visibility and direct-route access. */
  readonly requiredCoreModule?: CoreModuleId;
  /** Bilingual search keywords (ASCII + Pinyin + escaped Unicode for zh-CN). */
  readonly keywords: readonly string[];
}

export const SETTINGS_TOOLS_REGISTRY: readonly SettingsToolDefinition[] = [
  {
    id: "computer-use",
    icon: Cursor02Icon,
    label: tm.toolComputerUse,
    description: tm.toolComputerUseDescription,
    keywords: [
      "computer use",
      "cua",
      "macos",
      "permissions",
      "accessibility",
      "screen recording",
      "desktop apps",
      "point chat",
      "open kitchen",
      "takeover",
      "diannaocaozuo",
      "dncz",
      "\u7535\u8111\u64cd\u4f5c",
      "\u5c4f\u5e55\u5f55\u5236",
      "\u8f85\u52a9\u529f\u80fd",
      "\u5c4f\u5e55\u6307\u804a",
      "\u684c\u9762\u5e94\u7528",
      "\u4eba\u5de5\u63a5\u7ba1",
    ],
  },
  {
    id: "browser",
    icon: Globe02Icon,
    label: tm.toolBrowser,
    description: tm.toolBrowserDescription,
    keywords: [
      "browser",
      "chrome",
      "extension",
      "isolated browser",
      "site authorization",
      "cookies",
      "sign-ins",
      "liulanqi",
      "llq",
      "\u6d4f\u89c8\u5668",
      "\u6269\u5c55",
      "\u9694\u79bb\u6d4f\u89c8\u5668",
      "\u7f51\u7ad9\u6388\u6743",
      "\u767b\u5f55\u6001",
    ],
  },
  {
    id: "web-search",
    icon: Search01Icon,
    label: tm.toolWebSearch,
    description: tm.toolWebSearchDescription,
    keywords: [
      "web search",
      "search",
      "tavily",
      "brave",
      "exa",
      "firecrawl",
      "google",
      "bing",
      "baidu",
      "duckduckgo",
      "local search",
      "wangluosousuo",
      "wlss",
      "sousuo",
      "\u7f51\u7edc\u641c\u7d22",
      "\u641c\u7d22\u5f15\u64ce",
      "\u767e\u5ea6",
      "\u672c\u5730\u641c\u7d22",
      "\u7f51\u9875\u8bfb\u53d6",
    ],
  },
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
    id: "ui-widgets",
    icon: LayoutGridIcon,
    label: tm.toolUiWidgets,
    description: tm.toolUiWidgetsDescription,
    keywords: [
      "interface widgets",
      "ui widgets",
      "live panels",
      "pinned cards",
      "living ui",
      "tear off",
      "hud island",
      "jiemianzujian",
      "huomianban",
      "jmzj",
      "\u754c\u9762\u7ec4\u4ef6",
      "\u6d3b\u9762\u677f",
      "\u7f6e\u9876\u5361\u7247",
      "\u7075\u52a8\u5c9b",
      "\u52a8\u6001\u4fa7\u680f",
    ],
  },
  {
    id: "connectors",
    icon: WebhookIcon,
    label: tm.toolConnectors,
    description: tm.toolConnectorsDescription,
    requiredCoreModule: "external-connectors",
    keywords: [
      "connectors",
      "webhooks",
      "composio",
      "oauth",
      "google",
      "integrations",
      "apps",
      "lianjieqi",
      "ljq",
      "\u8fde\u63a5\u5668",
      "\u7b2c\u4e09\u65b9",
      "\u5e94\u7528\u96c6\u6210",
      "\u5165\u7ad9",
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

export function isSettingsToolId(value: unknown): value is SettingsToolId {
  return typeof value === "string" && TOOL_ID_SET.has(value);
}

export function getSettingsToolDefinition(
  id: SettingsToolId,
): SettingsToolDefinition {
  return TOOL_BY_ID[id];
}
