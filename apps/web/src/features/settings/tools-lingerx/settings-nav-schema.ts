import {
  Activity01Icon,
  AiBrain01Icon,
  AiChipIcon,
  ApiGatewayIcon,
  BeakerIcon,
  BubbleChatIcon,
  Building03Icon,
  Clock01Icon,
  CloudIcon,
  DatabaseSync01Icon,
  Idea01Icon,
  InformationCircleIcon,
  KeyboardIcon,
  LaptopIcon,
  Mic01Icon,
  PlugSocketIcon,
  Shield01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  UserGroupIcon,
  UserIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";

import type { IconSvgElement } from "@/components/ui/icon";
import { unifiedGatewayMessages } from "@/features/unified-gateway/unified-gateway.messages";
import type { Message } from "@/i18n/messages";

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
}

export interface SettingsNavGroupSchema {
  readonly id:
    | "core"
    | "extensions"
    | "devices"
    | "preferences"
    | "system"
    | "enterprise";
  /** Omit for the ungrouped top core block. */
  readonly label?: Message<string>;
  readonly items: readonly SettingsNavItemSchema[];
}

/**
 * Declarative flat-section schema for the Settings primary sidebar.
 *
 * Adding a new top-level settings destination (such as a future standalone
 * Point & Chat or Unified Gateway page) requires only appending one entry in
 * the appropriate group below.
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
          "language",
          "notifications",
          "sub-session",
          "\u4e2a\u4eba\u8d44\u6599",
          "\u5916\u89c2",
          "\u4e3b\u9898",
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
          "local models",
          "byok",
          "subscription",
          "magpie",
          "gateway",
          "\u672c\u5730\u6a21\u578b",
          "\u7f51\u5173",
        ],
      },
      {
        icon: AiBrain01Icon,
        label: settingsMessages.systemModels,
        to: "system-models",
        keywords: [
          "default models",
          "routing",
          "background",
          "\u9ed8\u8ba4\u6a21\u578b",
          "\u540e\u53f0\u6a21\u578b",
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
      {
        icon: ApiGatewayIcon,
        label: unifiedGatewayMessages.navLabel,
        to: "gateway",
        keywords: [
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
          "\u7edf\u4e00\u7f51\u5173",
          "\u7f51\u5173",
          "\u63a5\u53e3",
          "\u5c40\u57df\u7f51",
        ],
      },
    ],
  },
  {
    id: "extensions",
    label: tm.groupExtensions,
    items: [
      {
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
    label: tm.groupDevicesAndChannels,
    items: [
      {
        icon: LaptopIcon,
        label: settingsMessages.computers,
        to: "computers",
        keywords: ["local computer", "daemon", "runtime", "\u7535\u8111"],
      },
      {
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
          "\u6e20\u9053",
          "\u5fae\u4fe1",
          "\u98de\u4e66",
          "\u9489\u9489",
        ],
      },
      {
        icon: CloudIcon,
        label: settingsMessages.companion,
        to: "companion",
      },
      {
        icon: UserGroupIcon,
        label: settingsMessages.trustNetwork,
        to: "trust-network",
      },
    ],
  },
  {
    id: "preferences",
    label: tm.groupPreferencesAndPrivacy,
    items: [
      {
        icon: KeyboardIcon,
        label: settingsMessages.shortcuts,
        to: "shortcuts",
        keywords: ["hotkeys", "keyboard", "\u5feb\u6377\u952e", "\u70ed\u952e"],
      },
      {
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
        icon: Idea01Icon,
        label: settingsMessages.myRules,
        to: "my-rules",
        keywords: ["rules", "proactive", "quiet", "\u89c4\u5219"],
      },
      {
        icon: Shield01Icon,
        label: settingsMessages.privacyRouter,
        to: "privacy-router",
        keywords: ["privacy", "airlock", "pii", "\u9690\u79c1", "\u6c14\u95f8"],
      },
      {
        icon: Layers01Icon,
        label: settingsMessages.modules,
        to: "modules",
        keywords: ["core modules", "\u6838\u5fc3\u6a21\u5757"],
      },
      {
        icon: BeakerIcon,
        label: settingsMessages.labs,
        to: "labs",
        keywords: ["labs", "experimental", "preview", "\u5b9e\u9a8c"],
      },
    ],
  },
  {
    id: "system",
    label: tm.groupSystemAndData,
    items: [
      {
        icon: Activity01Icon,
        label: settingsMessages.system,
        to: "system",
        keywords: [
          "hardware",
          "resources",
          "usage",
          "network",
          "\u7cfb\u7edf",
          "\u786c\u4ef6",
          "\u8d44\u6e90",
        ],
      },
      {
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
        icon: Building03Icon,
        label: settingsMessages.teamBots,
        to: "team-bots",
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

export const SETTINGS_ENTERPRISE_ITEM_SCHEMA: SettingsNavItemSchema = {
  icon: Building03Icon,
  label: settingsMessages.enterprise,
  to: "enterprise",
  keywords: ["enterprise", "organization", "rbac", "policy", "\u4f01\u4e1a"],
};
