import {
  AiChipIcon,
  BubbleChatIcon,
  Building03Icon,
  Idea01Icon,
  InformationCircleIcon,
  KeyboardIcon,
  Mic01Icon,
  Shield01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import type { Message } from "@/i18n/messages";

import { settingsIaMessages as ia } from "../settings-ia-lingerx.messages";
import { settingsMessages } from "../settings.messages";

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

export interface SettingsSiblingTabDescriptor {
  readonly active: boolean;
  readonly label: Message<string>;
  readonly to: string;
}

/**
 * Resolves the compact sibling switcher shown in Engineering mode when viewing
 * any multi-page converged destination so every folded route stays 1 click away.
 */
export function resolveEngineeringSiblingTabs(
  sectionSegment: string | undefined,
  options: {
    readonly companionMeshEnabled: boolean;
    readonly desktopShell: boolean;
  },
): readonly SettingsSiblingTabDescriptor[] {
  if (!sectionSegment) return [];
  if (sectionSegment === "computers" || sectionSegment === "phones") {
    if (!options.companionMeshEnabled) return [];
    return [
      {
        active: sectionSegment === "computers",
        label: ia.siblingTabOverview,
        to: "computers",
      },
      {
        active: sectionSegment === "phones",
        label: settingsMessages.phones,
        to: "phones",
      },
    ];
  }
  if (sectionSegment === "channels" || sectionSegment === "trust-network") {
    return [
      {
        active: sectionSegment === "channels",
        label: ia.siblingTabOverview,
        to: "channels",
      },
      {
        active: sectionSegment === "trust-network",
        label: settingsMessages.trustNetwork,
        to: "trust-network",
      },
    ];
  }
  if (sectionSegment === "my-rules" || sectionSegment === "privacy-router") {
    return [
      {
        active: sectionSegment === "my-rules",
        label: ia.siblingTabOverview,
        to: "my-rules",
      },
      {
        active: sectionSegment === "privacy-router",
        label: settingsMessages.privacyRouter,
        to: "privacy-router",
      },
    ];
  }
  if (
    options.desktopShell &&
    (sectionSegment === "shortcuts" || sectionSegment === "point-chat")
  ) {
    return [
      {
        active: sectionSegment === "shortcuts",
        label: ia.siblingTabOverview,
        to: "shortcuts",
      },
      {
        active: sectionSegment === "point-chat",
        label: settingsMessages.pointChat,
        to: "point-chat",
      },
    ];
  }
  if (
    sectionSegment === "system" ||
    sectionSegment === "resources" ||
    sectionSegment === "data" ||
    sectionSegment === "recovery" ||
    sectionSegment === "modules" ||
    sectionSegment === "labs"
  ) {
    return [
      {
        active: sectionSegment === "system" || sectionSegment === "resources",
        label: ia.siblingTabOverview,
        to: "system",
      },
      {
        active: sectionSegment === "data",
        label: settingsMessages.dataMigration,
        to: "data",
      },
      {
        active: sectionSegment === "recovery",
        label: settingsMessages.recovery,
        to: "recovery",
      },
      {
        active: sectionSegment === "modules",
        label: settingsMessages.modules,
        to: "modules",
      },
      {
        active: sectionSegment === "labs",
        label: settingsMessages.labs,
        to: "labs",
      },
    ];
  }
  return [];
}

export const SETTINGS_EVERYDAY_NAV_GROUPS: readonly {
  readonly id: string;
  readonly label: Message<string>;
  readonly items: readonly SettingsNavItemSchema[];
}[] = [
  {
    id: "everyday-appearance",
    label: lm.settingsGroupAppearanceAndHabits,
    items: [
      {
        icon: UserIcon,
        keywords: [
          "general",
          "profile",
          "account",
          "appearance",
          "theme",
          "language",
          "layout",
          "\u901a\u7528",
          "\u5916\u89c2",
          "\u4e3b\u9898",
          "\u8bed\u8a00",
          "\u754c\u9762\u5e03\u5c40",
        ],
        label: settingsMessages.general,
        to: "general",
      },
      {
        icon: KeyboardIcon,
        keywords: [
          "shortcuts",
          "hotkeys",
          "keyboard",
          "\u5feb\u6377\u952e",
          "\u70ed\u952e",
          "\u952e\u76d8",
        ],
        label: settingsMessages.shortcuts,
        to: "shortcuts",
      },
    ],
  },
  {
    id: "everyday-ai-voice",
    label: lm.settingsGroupAiAndVoice,
    items: [
      {
        icon: AiChipIcon,
        keywords: [
          "models",
          "local models",
          "byok",
          "subscription",
          "ai",
          "\u6a21\u578b",
          "\u672c\u5730\u6a21\u578b",
        ],
        label: settingsMessages.models,
        to: "models",
      },
      {
        icon: Mic01Icon,
        keywords: [
          "voice",
          "speech",
          "read aloud",
          "dictation",
          "microphone",
          "tts",
          "asr",
          "\u8bed\u97f3",
          "\u6717\u8bfb",
          "\u542c\u5199",
          "\u9ea6\u514b\u98ce",
        ],
        label: lm.settingsItemVoiceAndSpeech,
        to: "voice",
      },
      {
        icon: Idea01Icon,
        keywords: [
          "rules",
          "my rules",
          "proactive",
          "quiet",
          "\u89c4\u5219",
          "\u6211\u7684\u89c4\u5219",
        ],
        label: settingsMessages.myRules,
        to: "my-rules",
      },
    ],
  },
  {
    id: "everyday-devices-privacy",
    label: lm.settingsGroupDevicesFilesPrivacy,
    items: [
      {
        icon: BubbleChatIcon,
        keywords: [
          "phone",
          "phones",
          "mobile",
          "pairing",
          "channels",
          "wechat",
          "feishu",
          "lark",
          "slack",
          "telegram",
          "discord",
          "\u624b\u673a",
          "\u914d\u5bf9",
          "\u6d88\u606f\u6e20\u9053",
          "\u6e20\u9053",
          "\u5fae\u4fe1",
          "\u98de\u4e66",
        ],
        label: lm.settingsItemPhoneAndChannels,
        to: "channels",
      },
      {
        icon: Shield01Icon,
        keywords: [
          "privacy",
          "storage",
          "cleanup",
          "folders",
          "working folder",
          "airlock",
          "local",
          "\u9690\u79c1",
          "\u5b58\u50a8",
          "\u6e05\u7406",
          "\u5de5\u4f5c\u6587\u4ef6\u5939",
          "\u8131\u654f",
          "\u7eaf\u672c\u5730",
        ],
        label: lm.settingsItemPrivacyAndStorage,
        to: "system",
      },
      {
        icon: InformationCircleIcon,
        keywords: [
          "about",
          "updates",
          "update",
          "version",
          "changelog",
          "\u5173\u4e8e",
          "\u66f4\u65b0",
          "\u7248\u672c",
        ],
        label: lm.settingsItemAboutAndUpdates,
        to: "about",
      },
    ],
  },
];

export const SETTINGS_ENTERPRISE_ITEM_SCHEMA: SettingsNavItemSchema = {
  icon: Building03Icon,
  label: settingsMessages.enterprise,
  to: "enterprise",
  keywords: [
    "enterprise",
    "organization",
    "rbac",
    "policy",
    "team bots",
    "\u4f01\u4e1a",
    "\u56e2\u961f\u673a\u5668\u4eba",
  ],
};
