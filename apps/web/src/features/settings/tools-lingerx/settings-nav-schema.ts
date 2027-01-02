import {
  Activity01Icon,
  AiChipIcon,
  BeakerIcon,
  BubbleChatIcon,
  Clock01Icon,
  CloudIcon,
  DatabaseSync01Icon,
  Idea01Icon,
  InformationCircleIcon,
  KeyboardIcon,
  LaptopIcon,
  Mic01Icon,
  Plug01Icon,
  PlugSocketIcon,
  PuzzleIcon,
  Shield01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  UserGroupIcon,
  UserIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";

import type { IconSvgElement } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";

import { settingsIaMessages as ia } from "../settings-ia-lingerx.messages";
import { settingsMessages } from "../settings.messages";
import { settingsToolsMessages as tm } from "./settings-tools.messages";

export interface SettingsNavItemSchema {
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
  readonly to: string;
  /** Optional bilingual keywords to enrich inline Settings search. */
  readonly keywords?: readonly string[];
  /** When true, marks the item active for nested child paths (e.g. `/settings/tools/*`). */
  readonly matchSubpaths?: boolean;
  /** When true, only shown in the sidebar inside the LingerX Desktop shell. */
  readonly desktopOnly?: boolean;
  /**
   * When set, this legacy route stays indexed for search, Cmd+K derivation,
   * and deep links while folding under its converged parent item in the
   * 4-group Settings sidebar.
   */
  readonly foldedInto?: string;
}

export interface SettingsNavGroupSchema {
  readonly id: "core" | "extensions" | "devices" | "system" | "enterprise";
  /** Omit for the ungrouped top core block. */
  readonly label?: Message<string>;
  readonly items: readonly SettingsNavItemSchema[];
}

export function isPrimarySettingsSidebarItem(
  item: SettingsNavItemSchema,
): boolean {
  return item.foldedInto === undefined;
}

/**
 * Converged 4-group schema for the Settings sidebar (`<= 14` visible items in
 * Engineering mode) while retaining every legacy `to` destination for search,
 * Cmd+K derivation, and Desktop/Mobile deep links.
 */
export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroupSchema[] = [
  {
    id: "core",
    items: [
      {
        icon: UserIcon,
        label: settingsMessages.general,
        to: "general",
        keywords: [
          "profile",
          "account",
          "appearance",
          "theme",
          "palette",
          "botanical",
          "language",
          "notifications",
          "sub-session",
          "\u4e2a\u4eba\u8d44\u6599",
          "\u5916\u89c2",
          "\u4e3b\u9898",
          "\u8272\u677f",
          "\u8bed\u8a00",
          "\u901a\u77e5",
          "\u5b50\u4f1a\u8bdd",
        ],
      },
      {
        icon: AiChipIcon,
        label: settingsMessages.models,
        to: "models",
        keywords: [
          "models & routing",
          "local models",
          "byok",
          "subscription",
          "magpie",
          "default models",
          "background models",
          "system models",
          "routing",
          "background",
          "unified gateway",
          "gateway",
          "api",
          "openai",
          "anthropic",
          "responses",
          "claude code",
          "codex",
          "cursor",
          "cherry studio",
          "lan",
          "wangguan",
          "tongyiwangguan",
          "houtaimoxing",
          "moxingyuluyou",
          "\u672c\u5730\u6a21\u578b",
          "\u6a21\u578b\u4e0e\u8def\u7531",
          "\u9ed8\u8ba4\u6a21\u578b",
          "\u540e\u53f0\u6a21\u578b",
          "\u7edf\u4e00\u7f51\u5173",
          "\u7f51\u5173",
          "\u63a5\u53e3",
          "\u5c40\u57df\u7f51",
        ],
      },
      {
        icon: Mic01Icon,
        label: settingsMessages.voice,
        to: "voice",
        keywords: [
          "tts",
          "asr",
          "speech",
          "dictation",
          "microphone",
          "\u6717\u8bfb",
          "\u542c\u5199",
          "\u9ea6\u514b\u98ce",
        ],
      },
    ],
  },
  {
    id: "extensions",
    label: tm.groupExtensions,
    items: [
      {
        icon: PuzzleIcon,
        label: ia.navExtensionsHub,
        to: "extensions",
        matchSubpaths: true,
        keywords: [
          "extensions",
          "extensions hub",
          "enabled",
          "discover",
          "mcp",
          "skills",
          "plugins",
          "tools",
          "connected apps",
          "connectors",
          "marketplace",
          "kuozhan",
          "\u6269\u5c55",
          "\u6269\u5c55\u4e2d\u5fc3",
          "\u63d2\u4ef6",
          "\u6280\u80fd",
          "\u5de5\u5177",
        ],
      },
      {
        foldedInto: "extensions",
        icon: PlugSocketIcon,
        label: tm.navMcp,
        to: "mcp",
        keywords: [
          "mcp",
          "model context protocol",
          "stdio",
          "sse",
          "streamable http",
          "shared mcp",
          "kuozhan",
          "\u6269\u5c55",
          "\u670d\u52a1\u5668",
        ],
      },
      {
        foldedInto: "extensions",
        icon: SparklesIcon,
        label: settingsMessages.skills,
        to: "skills",
        keywords: [
          "skills",
          "skill",
          "slash",
          "jineng",
          "kuozhan",
          "\u6280\u80fd",
          "\u6269\u5c55",
        ],
      },
      {
        foldedInto: "extensions",
        icon: Plug01Icon,
        label: settingsMessages.plugins,
        to: "plugins",
        keywords: [
          "plugins",
          "plugin",
          "acp",
          "extensions",
          "chajian",
          "\u63d2\u4ef6",
          "\u6269\u5c55",
        ],
      },
      {
        foldedInto: "extensions",
        icon: Wrench01Icon,
        label: tm.navTools,
        to: "tools",
        matchSubpaths: true,
        keywords: [
          "tools",
          "extensions",
          "gongju",
          "kuozhan",
          "\u5de5\u5177",
          "\u6269\u5c55",
        ],
      },
    ],
  },
  {
    id: "devices",
    label: ia.groupDevicesAndConnections,
    items: [
      {
        icon: LaptopIcon,
        label: settingsMessages.computers,
        to: "computers",
        keywords: [
          "local computer",
          "daemon",
          "runtime",
          "phones",
          "mobile",
          "pairing",
          "\u7535\u8111",
          "\u624b\u673a",
          "\u914d\u5bf9",
        ],
      },
      {
        foldedInto: "computers",
        icon: SmartPhone01Icon,
        label: settingsMessages.phones,
        to: "phones",
        keywords: [
          "mobile",
          "pairing",
          "qr",
          "relay",
          "\u624b\u673a",
          "\u914d\u5bf9",
        ],
      },
      {
        icon: BubbleChatIcon,
        label: settingsMessages.channels,
        to: "channels",
        keywords: [
          "wechat",
          "feishu",
          "lark",
          "slack",
          "telegram",
          "discord",
          "dingtalk",
          "matrix",
          "mattermost",
          "imessage",
          "trust network",
          "\u6e20\u9053",
          "\u5fae\u4fe1",
          "\u98de\u4e66",
          "\u9489\u9489",
          "\u4fe1\u4efb\u7f51\u7edc",
        ],
      },
      {
        foldedInto: "channels",
        icon: UserGroupIcon,
        label: settingsMessages.trustNetwork,
        to: "trust-network",
      },
      {
        icon: CloudIcon,
        label: settingsMessages.companion,
        to: "companion",
      },
    ],
  },
  {
    id: "system",
    label: ia.groupRulesPrivacyAndSystem,
    items: [
      {
        icon: Idea01Icon,
        label: settingsMessages.myRules,
        to: "my-rules",
        keywords: [
          "rules",
          "proactive",
          "quiet",
          "privacy",
          "airlock",
          "\u89c4\u5219",
          "\u9690\u79c1",
        ],
      },
      {
        foldedInto: "my-rules",
        icon: Shield01Icon,
        label: settingsMessages.privacyRouter,
        to: "privacy-router",
        keywords: ["privacy", "airlock", "pii", "\u9690\u79c1", "\u6c14\u95f8"],
      },
      {
        icon: KeyboardIcon,
        label: settingsMessages.shortcuts,
        to: "shortcuts",
        keywords: [
          "hotkeys",
          "keyboard",
          "point & chat",
          "point-chat",
          "\u5feb\u6377\u952e",
          "\u70ed\u952e",
          "\u6307\u54ea\u95ee\u54ea",
        ],
      },
      {
        foldedInto: "shortcuts",
        icon: SparklesIcon,
        label: settingsMessages.pointChat,
        to: "point-chat",
        desktopOnly: true,
        keywords: [
          "point & chat",
          "point-chat",
          "point chat",
          "compact mode",
          "opacity",
          "quick actions",
          "privacy exclusions",
          "\u6307\u54ea\u95ee\u54ea",
          "\u7d27\u51d1\u6a21\u5f0f",
          "\u900f\u660e\u5ea6",
          "\u5feb\u6377\u52a8\u4f5c",
          "\u9690\u79c1\u6392\u9664",
        ],
      },
      {
        icon: Activity01Icon,
        label: settingsMessages.system,
        to: "system",
        keywords: [
          "hardware",
          "resources",
          "usage",
          "network",
          "data",
          "migration",
          "recovery",
          "modules",
          "labs",
          "\u7cfb\u7edf",
          "\u786c\u4ef6",
          "\u8d44\u6e90",
          "\u6570\u636e",
          "\u8fc1\u79fb",
          "\u6a21\u5757",
          "\u5b9e\u9a8c",
        ],
      },
      {
        foldedInto: "system",
        icon: DatabaseSync01Icon,
        label: settingsMessages.dataMigration,
        to: "data",
        keywords: [
          "data",
          "export",
          "import",
          "migration",
          "backup",
          "transfer",
          "\u6570\u636e",
          "\u8fc1\u79fb",
          "\u5bfc\u51fa",
          "\u5bfc\u5165",
          "\u5907\u4efd",
          "\u6362\u673a",
        ],
      },
      {
        foldedInto: "system",
        icon: Clock01Icon,
        label: settingsMessages.recovery,
        to: "recovery",
        keywords: [
          "mirror",
          "snapshot",
          "rollback",
          "time machine",
          "\u955c\u50cf",
          "\u65f6\u5149\u673a",
        ],
      },
      {
        foldedInto: "system",
        icon: Layers01Icon,
        label: settingsMessages.modules,
        to: "modules",
        keywords: ["core modules", "\u6838\u5fc3\u6a21\u5757"],
      },
      {
        foldedInto: "system",
        icon: BeakerIcon,
        label: settingsMessages.labs,
        to: "labs",
        keywords: ["labs", "experimental", "preview", "\u5b9e\u9a8c"],
      },
      {
        icon: InformationCircleIcon,
        label: settingsMessages.about,
        to: "about",
        keywords: ["version", "updates", "changelog", "\u5173\u4e8e"],
      },
    ],
  },
];

export {
  resolveEngineeringSiblingTabs,
  SETTINGS_ENTERPRISE_ITEM_SCHEMA,
  SETTINGS_EVERYDAY_NAV_GROUPS,
  type SettingsSiblingTabDescriptor,
} from "./settings-nav-modes";
