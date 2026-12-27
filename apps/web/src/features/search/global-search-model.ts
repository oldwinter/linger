import {
  Compass01Icon,
  File01Icon,
  HashtagIcon,
  Message01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import {
  buildCoreProductPlaces,
  buildMeetingJumpPlaces,
  type JumpPlace,
} from "@/features/jump/jump-places";
import { jumpMessages } from "@/features/jump/jump.messages";
import {
  documentFileName,
  documentRepresentationFormat,
} from "@/features/library/document-display-name";
import { documentFormatLabel } from "@/features/library/document-format-label";
import { documentSourceLabels } from "@/features/library/document-source-label";
import { documentDetailPath } from "@/features/rooms/files/document-detail-routes";
import type { AgentComputerIdentity } from "@/features/rooms/agent-computer-identity";
export type { AgentComputerIdentity };
import { temporaryChatMessages as temporary } from "@/features/rooms/ephemeral-chat-lingerx/ephemeral-chat-lingerx.messages";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import { roomChatPath } from "@/features/rooms/room-routes";
import { spokenRoomFace } from "@/features/rooms/members/room-spoken-face";
import { airgapCapsuleMessages } from "@/features/airgap/airgap-capsule.messages";
import { settingsMessages } from "@/features/settings/settings.messages";
import { settingsToolsMessages } from "@/features/settings/tools-lingerx/settings-tools.messages";
import {
  DEFAULT_SETTINGS_TOOL_ID,
  SETTINGS_TOOLS_REGISTRY,
} from "@/features/settings/tools-lingerx/tools-registry";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubDocument,
  TeamHubMemoryEntry,
  TeamHubMessageSearchHit,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import {
  actorDisplayName,
  agentDisplayDescription,
  agentDisplayName,
} from "@/features/teamhub/starter-agent-text";
import { type Translate, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { resolveHelperProfile } from "@/features/helpers/profile";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { crewEntryMessages } from "@/features/crew/crew-entry.messages";
import { onboardingLxEntryMessages } from "../onboarding-lx/onboarding-lx-entry.messages";
import { interfaceLayoutMessages } from "@/features/rooms/interface-mode/interface-layout.messages";
import { EVERYDAY_SETTINGS_PRIMARY_SEGMENTS } from "@/features/rooms/interface-mode/layout-policy";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import { searchMessages as m } from "./global-search.messages";
import type {
  SearchCommandAction,
  SearchTarget,
  SearchTargetActor,
} from "./global-search-recent";

export type { SearchCommandAction };

/** "people" is the Members scope: the Agents a Human can open a Direct Room with. */
export type GlobalSearchTab =
  | "all"
  | "docs"
  | "messages"
  | "people"
  | "places"
  | "rooms";

export type GroupTab = Exclude<GlobalSearchTab, "all">;

/** Results read content first, then the navigational lists. */
export const GROUP_ORDER: readonly GroupTab[] = [
  "messages",
  "docs",
  "people",
  "rooms",
  "places",
];

export type ScopeText = Message<string> | string;

/** Words a scope text that may be either a catalog message or a literal string. */
export function scopeText(text: ScopeText, t: Translate = translate) {
  return typeof text === "string" ? text : t(text);
}

/** Each scope's texts are messages (or literals for fork-only scopes), worded when they are shown. */
export const SCOPES = {
  messages: {
    hint: m.messagesHint,
    icon: Message01Icon,
    label: m.messagesLabel,
    placeholder: m.messagesPlaceholder,
  },
  people: {
    hint: m.membersHint,
    icon: UserGroupIcon,
    label: m.membersLabel,
    placeholder: m.membersPlaceholder,
  },
  docs: {
    hint: m.docsHint,
    icon: File01Icon,
    label: m.docsLabel,
    placeholder: m.docsPlaceholder,
  },
  rooms: {
    hint: m.roomsHint,
    icon: HashtagIcon,
    label: m.roomsLabel,
    placeholder: m.roomsPlaceholder,
  },
  places: {
    hint: m.placesHint,
    icon: Compass01Icon,
    label: m.placesLabel,
    placeholder: m.placesPlaceholder,
  },
} satisfies Record<
  GroupTab,
  {
    hint: ScopeText;
    icon: IconSvgElement;
    label: ScopeText;
    placeholder: ScopeText;
  }
>;

export const SCOPE_ORDER: readonly GroupTab[] = [
  "messages",
  "people",
  "docs",
  "rooms",
];

/** Keyword queries below this length only filter the cached lists. */
export const MIN_BACKEND_QUERY_LENGTH = 2;
/** Each group shows this many hits until the person scopes into it. */
export const ALL_TAB_GROUP_LIMIT = 3;
export const BACKEND_PAGE_LIMIT = 20;
/** How long the pointer rests on a row before it becomes the active row. */
export const HOVER_SETTLE_MS = 80;
export const SCROLL_SETTLE_MS = 160;
/** A query joins Recent searches once it has shown results for this long. */
export const QUERY_RECORD_DELAY_MS = 800;
/** Longest keyword forwarded to the Room for highlighting. */
export const HIGHLIGHT_MAX_LENGTH = 200;
/** A message row shows a preview, not the whole Message. */
const MESSAGE_PREVIEW_LENGTH = 300;

export interface SearchCommand {
  action?: SearchCommandAction;
  detail: string;
  /** Optional experimental feature ID gating visibility of this command. */
  experimentalFeatureId?: "voice-companion-bot-fm";
  id: string;
  keywords?: readonly string[];
  path?: string;
  title: string;
}

export type SearchResult =
  | { id: string; kind: "agent"; agent: TeamHubTenantAgent }
  | {
      id: string;
      kind: "command";
      command: SearchCommand;
      /** Surfaced on the empty start view rather than inside a search group. */
      startView?: boolean;
    }
  | { id: string; kind: "document"; document: TeamHubDocument }
  | { id: string; kind: "message"; hit: TeamHubMessageSearchHit }
  | { id: string; kind: "place"; place: JumpPlace }
  | { id: string; kind: "room"; room: TeamHubRoomListItem }
  | { id: string; kind: "query"; text: string }
  | { id: string; kind: "scope"; tab: GroupTab };

const EVERYDAY_SETTINGS_PLACE_IDS: ReadonlySet<string> = new Set([
  "settings",
  ...EVERYDAY_SETTINGS_PRIMARY_SEGMENTS,
  ...EVERYDAY_SETTINGS_PRIMARY_SEGMENTS.map((segment) => `settings-${segment}`),
]);

const EVERYDAY_PRODUCT_PLACE_IDS: ReadonlySet<string> = new Set([
  "messages",
  "library",
  "routines",
  "meetings",
  "wiki",
  "daily-review",
  "catch-up",
  "studio",
  "briefing",
  "dashboard",
  "moments",
]);

/**
 * Canonical Everyday Mode place allowlist aligned with
 * `EVERYDAY_SETTINGS_PRIMARY_SEGMENTS` and Everyday navigation surfaces so
 * Everyday global search and `/jump` never leak Engineering-only settings or
 * developer tools (e.g. Background Models, Privacy Airlock, Labs, Computers,
 * Local Mirror, Unified Gateway, MCP, Skills, Connectors, Tools).
 */
export function isSearchPlaceVisibleInSimpleMode(placeId: string): boolean {
  if (placeId.startsWith("room-") || placeId.startsWith("meeting-")) {
    return true;
  }
  return (
    EVERYDAY_SETTINGS_PLACE_IDS.has(placeId) ||
    EVERYDAY_PRODUCT_PLACE_IDS.has(placeId)
  );
}

/** Navigable product pages, Settings sections, and already-loaded meetings. */
export function buildSearchPlaces(
  tenantId: string,
  meetings: readonly TeamHubMemoryEntry[] = [],
  t: Translate = translate,
): JumpPlace[] {
  const encodedTenant = encodeURIComponent(tenantId);
  const generalSettingsSections: JumpPlace[] = [
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "my-rules",
      keywords: [
        "my rules",
        "rules",
        "dreaming",
        "settings \u203a my rules",
        "\u6211\u7684\u89c4\u5219",
        "\u89c4\u5219",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/my-rules`,
      title: t(m.placeMyRulesTitle),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "shortcuts",
      keywords: [
        "keyboard",
        "keys",
        "shortcuts",
        "hotkeys",
        "settings \u203a shortcuts",
        "\u5feb\u6377\u952e",
        "\u952e\u76d8",
        "\u70ed\u952e",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/shortcuts`,
      title: t(m.placeShortcutsTitle),
    },
  ];
  const extendedSettingsSections: JumpPlace[] = [
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "mcp",
      keywords: [
        "mcp",
        "model context protocol",
        "stdio",
        "sse",
        "shared mcp",
        "kuozhan",
        "settings \u203a mcp",
        "\u6269\u5c55",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/mcp`,
      title: t(settingsToolsMessages.navMcp),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "tools",
      keywords: [
        "tools",
        "extensions",
        "gongju",
        "kuozhan",
        "settings \u203a tools",
        "\u5de5\u5177",
        "\u6269\u5c55",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/tools/${DEFAULT_SETTINGS_TOOL_ID}`,
      title: t(settingsToolsMessages.navTools),
    },
    ...SETTINGS_TOOLS_REGISTRY.map((tool) => ({
      detail: t(jumpMessages.placeSettingsTitle),
      id: `tools-${tool.id}`,
      keywords: [...tool.keywords, "tools", "\u5de5\u5177", "\u8bbe\u7f6e"],
      path: `/t/${encodedTenant}/settings/tools/${tool.id}`,
      title: `${t(settingsToolsMessages.navTools)} \u203a ${t(tool.label)}`,
    })),
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "phones",
      keywords: [
        "phones",
        "mobile",
        "pairing",
        "companion",
        "relay",
        "devices",
        "settings \u203a phones",
        "\u624b\u673a",
        "\u79fb\u52a8\u7aef",
        "\u914d\u5bf9",
        "\u4e2d\u7ee7",
        "\u8bbe\u5907",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/phones`,
      title: t(settingsMessages.phones),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "system-models",
      keywords: [
        "background",
        "background models",
        "system models",
        "routing",
        "models",
        "settings \u203a background models",
        "\u540e\u53f0\u6a21\u578b",
        "\u7cfb\u7edf\u6a21\u578b",
        "\u6a21\u578b",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/system-models`,
      title: t(settingsMessages.systemModels),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "voice",
      keywords: [
        "voice",
        "speech",
        "tts",
        "stt",
        "dictation",
        "read aloud",
        "audio",
        "microphone",
        "settings \u203a voice",
        "\u8bed\u97f3",
        "\u6717\u8bfb",
        "\u542c\u5199",
        "\u97f3\u8272",
        "\u9ea6\u514b\u98ce",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/voice`,
      title: t(settingsMessages.voice),
    },
    {
      detail: t(jumpMessages.placeConnectorsTitle),
      id: "services",
      keywords: [
        "services",
        "composio",
        "api keys",
        "keys",
        "integrations",
        "settings \u203a services",
        "\u670d\u52a1",
        "\u5bc6\u94a5",
        "\u63a5\u53e3",
        "\u8fde\u63a5\u5668",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/apps`,
      title: t(settingsMessages.services),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "system",
      keywords: [
        "system",
        "privacy",
        "storage",
        "cleanup",
        "folders",
        "diagnostics",
        "runtime",
        "health",
        "status",
        "logs",
        "settings \u203a system",
        "settings \u203a privacy & storage",
        "\u9690\u79c1",
        "\u5b58\u50a8",
        "\u9690\u79c1\u4e0e\u5b58\u50a8",
        "\u6e05\u7406",
        "\u7cfb\u7edf",
        "\u8bca\u65ad",
        "\u65e5\u5fd7",
        "\u72b6\u6001",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/system`,
      title: t(settingsMessages.system),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "privacy-router",
      keywords: [
        "privacy",
        "airlock",
        "pii",
        "savings",
        "settings \u203a privacy airlock",
        "\u9690\u79c1",
        "\u6c14\u95f8",
        "\u7701\u94b1",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/privacy-router`,
      title: t(settingsMessages.privacyRouter),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "labs",
      keywords: [
        "labs",
        "experimental",
        "experimental features",
        "beta",
        "preview",
        "flags",
        "settings \u203a experimental features",
        "\u5b9e\u9a8c\u6027\u529f\u80fd",
        "\u5b9e\u9a8c\u5ba4",
        "\u5b9e\u9a8c",
        "\u5f00\u5173",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/labs`,
      title: t(settingsMessages.labs),
    },
    {
      detail: t(jumpMessages.placeSettingsTitle),
      id: "about",
      keywords: [
        "about",
        "version",
        "updates",
        "changelog",
        "license",
        "settings \u203a about",
        "\u5173\u4e8e",
        "\u7248\u672c",
        "\u66f4\u65b0",
        "\u8bbe\u7f6e",
      ],
      path: `/t/${encodedTenant}/settings/about`,
      title: t(settingsMessages.about),
    },
    {
      detail: t(settingsMessages.about),
      id: "evolution-atlas",
      keywords: [
        "evolution",
        "atlas",
        "evolution atlas",
        "changelog",
        "whats new",
        "what's new",
        "features",
        "roadmap",
        "history",
        "milestones",
        "fork",
        "\u8fdb\u5316\u5730\u56fe",
        "\u8fdb\u5316\u661f\u56fe",
        "\u66f4\u65b0\u5730\u56fe",
        "\u65b0\u7279\u6027",
        "\u6f14\u8fdb",
        "\u7248\u672c\u5386\u7a0b",
      ],
      path: `/t/${encodedTenant}/evolution`,
      title: t(m.placeEvolutionAtlasTitle),
    },
    {
      detail: t(settingsMessages.about),
      id: "wrapped",
      keywords: [
        "wrapped",
        "lingerx wrapped",
        "annual",
        "year in review",
        "recap",
        "summary",
        "30 days",
        "wallpaper",
        "\u5e74\u5ea6\u56de\u987e",
        "\u5e74\u5ea6\u603b\u7ed3",
        "\u56de\u987e",
        "\u5e74\u62a5",
        "\u58c1\u7eb8",
      ],
      path: `/t/${encodedTenant}/wrapped`,
      title: t(m.placeWrappedTitle),
    },
  ];
  const quickNavigationExtras: JumpPlace[] = [
    {
      detail: t(m.quickNavDailyReviewDetail),
      id: "daily-review",
      keywords: [
        "day",
        "today",
        "review",
        "pocket",
        "memory",
        "\u6bcf\u65e5\u56de\u987e",
        "\u4eca\u65e5",
        "\u968f\u624b\u8bb0",
        "\u65e5\u62a5",
        "\u8bb0\u5fc6",
      ],
      path: `/t/${encodedTenant}/library/day`,
      title: t(m.quickNavDailyReview),
    },
    {
      detail: t(m.quickNavWhoIsAwakeDetail),
      id: "who-is-awake",
      keywords: [
        "who is awake",
        "awake",
        "active",
        "agents",
        "online",
        "available",
        "\u5728\u7ebf",
        "\u53ef\u7528",
      ],
      path: `/t/${encodedTenant}/awake`,
      title: t(m.quickNavWhoIsAwake),
    },
    {
      detail: t(m.actionJumpCatchUpDetail),
      id: "catch-up",
      keywords: [
        "catch",
        "up",
        "unread",
        "mentions",
        "jump",
        "\u5feb\u901f\u6d4f\u89c8",
        "\u8ddf\u8fdb\u672a\u8bfb",
        "\u8865\u770b",
        "\u672a\u8bfb",
        "\u63d0\u53ca",
      ],
      path: `/t/${encodedTenant}/rooms/catch-up`,
      title: t(m.actionJumpCatchUp),
    },
    {
      detail: t(m.actionSurpriseMeDetail),
      id: "surprise-room",
      keywords: [
        "surprise",
        "random",
        "stroll",
        "spin",
        "serendipity",
        "rooms",
        "\u968f\u673a\u901b\u901b",
        "\u968f\u673a\u770b\u770b",
        "\u62bd\u53d6",
        "\u6f2b\u6e38",
      ],
      path: `/t/${encodedTenant}/surprise`,
      title: t(m.actionSurpriseMe),
    },
  ];
  const corePlaces = buildCoreProductPlaces(tenantId, t).map((place) => {
    if (place.id === "models") {
      return {
        ...place,
        keywords: [...(place.keywords ?? []), "settings \u203a models"],
      };
    }
    if (place.id === "computers") {
      return {
        ...place,
        keywords: [...(place.keywords ?? []), "settings \u203a computers"],
      };
    }
    if (place.id === "moments") {
      const keywords = place.keywords ?? [];
      return keywords.includes("pulse")
        ? place
        : { ...place, keywords: [...keywords, "pulse"] };
    }
    return place;
  });
  const settingsIndex = corePlaces.findIndex(
    (place) => place.id === "settings",
  );
  const orderedProductPlaces =
    settingsIndex >= 0
      ? [
          ...corePlaces.slice(0, settingsIndex + 1),
          ...generalSettingsSections,
          ...corePlaces.slice(settingsIndex + 1),
          ...extendedSettingsSections,
        ]
      : [
          ...corePlaces,
          ...generalSettingsSections,
          ...extendedSettingsSections,
        ];
  return [
    ...orderedProductPlaces,
    ...quickNavigationExtras,
    ...buildMeetingJumpPlaces(meetings, tenantId),
  ];
}

export interface SearchCommandInterfaceContext {
  readonly direct: boolean;
  readonly hasCrewOrganizer?: boolean;
  readonly hasOnboarding?: boolean;
  readonly inChat: boolean;
  readonly preview: boolean;
  readonly simple: boolean;
}

export interface SearchCommandOptions {
  readonly airgapAvailable?: boolean;
  readonly airgapEnabled?: boolean;
  readonly interfaceMode?: SearchCommandInterfaceContext;
}

/** Executable command-palette actions matched during search. */
function temporaryChatCommand(tenant: string, t: Translate): SearchCommand {
  return {
    id: "temporary-chat",
    title: t(temporary.start),
    detail: t(temporary.detail),
    path: `/t/${tenant}/temporary-chat`,
    keywords: ["temporary", "incognito", "private", "chat", "\u65e0\u75d5"],
  };
}

export function buildSearchCommands(
  tenantId: string,
  t: Translate = translate,
  options?: SearchCommandOptions,
): SearchCommand[] {
  const encodedTenant = encodeURIComponent(tenantId);
  const airgapAvailable = options?.airgapAvailable ?? true;
  const airgapEnabled = options?.airgapEnabled ?? false;
  const interfaceMode = options?.interfaceMode;
  const hideSidebarToggle = false;
  const interfaceCommands: SearchCommand[] = [];
  if (interfaceMode) {
    if (interfaceMode.simple) {
      interfaceCommands.push({
        action: "interface-mode-expert",
        detail: t(interfaceLayoutMessages.sectionTitle),
        id: "interface-mode-expert",
        keywords: [
          "engineering",
          "engineering mode",
          "expert",
          "expert mode",
          "interface",
          "layout",
          "mode",
          "workspace",
          "full",
          "\u5de5\u7a0b",
          "\u5de5\u7a0b\u6a21\u5f0f",
          "\u4e13\u5bb6",
          "\u4e13\u5bb6\u6a21\u5f0f",
          "\u754c\u9762\u5e03\u5c40",
          "\u754c\u9762\u6a21\u5f0f",
          "\u6a21\u5f0f",
          "\u5b8c\u6574\u5de5\u4f5c\u53f0",
        ],
        title: t(interfaceLayoutMessages.switchToEngineeringFull),
      });
    } else {
      interfaceCommands.push({
        action: "interface-mode-simple",
        detail: t(interfaceLayoutMessages.sectionTitle),
        id: "interface-mode-simple",
        keywords: [
          "everyday",
          "everyday mode",
          "simple",
          "simple mode",
          "minimal",
          "interface",
          "layout",
          "mode",
          "chat",
          "\u65e5\u5e38",
          "\u65e5\u5e38\u6a21\u5f0f",
          "\u6781\u7b80",
          "\u6781\u7b80\u6a21\u5f0f",
          "\u7b80\u6d01",
          "\u754c\u9762\u5e03\u5c40",
          "\u754c\u9762\u6a21\u5f0f",
          "\u6a21\u5f0f",
        ],
        title: t(interfaceLayoutMessages.switchToEverydayFull),
      });
    }
    if (!interfaceMode.simple && interfaceMode.hasCrewOrganizer) {
      interfaceCommands.push({
        action: "organize-crew",
        detail: t(interfaceLayoutMessages.sectionTitle),
        id: "organize-crew",
        keywords: [
          "crew",
          "organize",
          "agents",
          "helpers",
          "\u6574\u7406\u6211\u7684\u73ed\u5e95",
          "\u73ed\u5e95",
        ],
        title: t(crewEntryMessages.organizeMyCrew),
      });
    }
    if (interfaceMode.hasOnboarding) {
      interfaceCommands.push(
        {
          action: "pair-phone",
          detail: t(interfaceLayoutMessages.sectionTitle),
          id: "pair-phone",
          keywords: [
            "pair",
            "phone",
            "mobile",
            "qr",
            "\u914d\u5bf9\u624b\u673a",
            "\u624b\u673a",
          ],
          title: t(onboardingLxEntryMessages.pairPhoneLabel),
        },
        {
          action: "open-guide",
          detail: t(interfaceLayoutMessages.sectionTitle),
          id: "open-guide",
          keywords: [
            "guide",
            "onboarding",
            "walkthrough",
            "\u65b0\u624b\u4e0a\u624b\u5f15\u5bfc",
            "\u5f15\u5bfc",
          ],
          title: t(onboardingLxEntryMessages.guideLabel),
        },
      );
    }
    if (interfaceMode.inChat) {
      interfaceCommands.push(
        {
          action: "room-tool-routines",
          detail: t(m.quickActions),
          id: "room-tool-routines",
          keywords: [
            "automations",
            "routines",
            "schedule",
            "\u81ea\u52a8\u5316",
            "\u5b9a\u65f6",
          ],
          title: t(modeMessages.routines),
        },
        {
          action: "room-tool-agent-tasks",
          detail: t(m.quickActions),
          id: "room-tool-agent-tasks",
          keywords: ["tasks", "agent tasks", "\u4efb\u52a1"],
          title: t(modeMessages.agentTasks),
        },
      );
      if (!interfaceMode.simple) {
        interfaceCommands.push({
          action: "room-tool-terminals",
          detail: t(m.quickActions),
          id: "room-tool-terminals",
          keywords: ["terminals", "shell", "pty", "console", "\u7ec8\u7aef"],
          title: t(modeMessages.terminals),
        });
        if (!interfaceMode.direct) {
          interfaceCommands.push({
            action: "room-tool-collaboration",
            detail: t(m.quickActions),
            id: "room-tool-collaboration",
            keywords: [
              "collaboration",
              "multi-agent",
              "team",
              "\u591a agent \u534f\u4f5c",
              "\u534f\u4f5c",
            ],
            title: t(modeMessages.collaboration),
          });
        }
      }
    }
  }
  const isEveryday = Boolean(interfaceMode?.simple);
  return [
    ...interfaceCommands,
    temporaryChatCommand(encodedTenant, t),
    {
      action: "new-helper",
      detail: t(helperUiMsg.createHelperTitle),
      id: "new-helper",
      keywords: [
        "new",
        "create",
        "helper",
        "assistant",
        "\u65b0\u5efa",
        "\u52a9\u624b",
        "\u529e\u4e00\u4ef6\u4e8b",
        "\u957f\u671f\u5e2e\u5fd9",
        "\u968f\u65f6\u95ee",
      ],
      title: t(helperUiMsg.newHelper),
    },
    {
      action: "new-room",
      detail: t(m.actionNewRoomDetail),
      id: "new-room",
      keywords: [
        "new",
        "create",
        "room",
        "chat",
        "group",
        "\u65b0\u5efa",
        "\u521b\u5efa",
        "\u7fa4\u804a",
        "\u5bf9\u8bdd",
      ],
      title: t(m.actionNewRoom),
    },
    ...(isEveryday
      ? []
      : [
          {
            detail: t(m.actionNewWorkItemDetail),
            id: "new-work-item",
            keywords: [
              "new",
              "create",
              "issue",
              "task",
              "work item",
              "todo",
              "\u65b0\u5efa\u5de5\u4f5c\u9879",
              "\u65b0\u5efa\u4efb\u52a1",
              "\u5f85\u529e",
            ],
            path: `/t/${encodedTenant}/dashboard?new=1`,
            title: t(m.actionNewWorkItem),
          },
        ]),
    {
      detail: t(m.actionNewDocumentDetail),
      id: "new-document",
      keywords: [
        "new",
        "create",
        "doc",
        "document",
        "page",
        "note",
        "\u65b0\u5efa\u6587\u6863",
        "\u65b0\u5efa\u9875\u9762",
      ],
      path: `/t/${encodedTenant}/library`,
      title: t(m.actionNewDocument),
    },
    ...(isEveryday
      ? []
      : [
          {
            detail: t(m.actionCaptureSparkDetail),
            id: "capture-spark",
            keywords: [
              "spark",
              "idea",
              "capture",
              "jot",
              "\u901f\u8bb0",
              "\u70b9\u5b50",
              "\u7075\u611f",
            ],
            path: `/t/${encodedTenant}/ideas`,
            title: t(m.actionCaptureSpark),
          },
          {
            detail: t(m.actionNewGoalDetail),
            id: "new-goal",
            keywords: [
              "goal",
              "brief",
              "objective",
              "\u521b\u5efa\u76ee\u6807",
              "\u65b0\u5efa\u76ee\u6807",
            ],
            path: `/t/${encodedTenant}/goals`,
            title: t(m.actionNewGoal),
          },
        ]),
    {
      action: "open-action-center",
      detail: t(m.actionOpenActionCenterDetail),
      id: "open-action-center",
      keywords: [
        "action",
        "center",
        "inbox",
        "needs you",
        "approvals",
        "\u5b9e\u65f6\u4e2d\u5fc3",
        "\u5f85\u5904\u7406",
        "\u5ba1\u6279",
      ],
      title: t(m.actionOpenActionCenter),
    },
    ...(hideSidebarToggle
      ? []
      : [
          {
            action: "toggle-sidebar" as const,
            detail: t(m.actionToggleSidebarDetail),
            id: "toggle-sidebar",
            keywords: [
              "sidebar",
              "panel",
              "collapse",
              "expand",
              "toggle",
              "\u5207\u6362\u4fa7\u680f",
              "\u6298\u53e0\u4fa7\u680f",
            ],
            title: t(m.actionToggleSidebar),
          },
        ]),
    {
      action: "cycle-theme",
      detail: t(m.actionToggleAppearanceDetail),
      id: "cycle-theme",
      keywords: [
        "theme",
        "appearance",
        "system",
        "dark",
        "light",
        "black",
        "oled",
        "mode",
        "toggle",
        "switch",
        "color",
        "\u7cfb\u7edf",
        "\u8ddf\u968f\u7cfb\u7edf",
        "\u6df1\u8272",
        "\u6d45\u8272",
        "\u7eaf\u9ed1",
        "\u9ed1\u8272",
        "\u5916\u89c2",
        "\u4e3b\u9898",
        "\u6697\u9ed1",
        "\u591c\u95f4",
        "\u5207\u6362\u5916\u89c2",
      ],
      title: t(m.actionToggleAppearance),
    },
    {
      action: "world-radio-roam",
      detail: t(m.actionWorldRadioRoamDetail),
      experimentalFeatureId: "voice-companion-bot-fm",
      id: "world-radio-roam",
      keywords: [
        "world radio",
        "radio",
        "roam",
        "next station",
        "globe",
        "bot fm",
        "\u8fdc\u65b9\u7535\u6ce2",
        "\u6362\u4e00\u4e2a\u53f0",
        "\u6f2b\u6e38",
      ],
      title: t(m.actionWorldRadioRoam),
    },
    {
      action: "world-radio-toggle",
      detail: t(m.actionWorldRadioToggleDetail),
      experimentalFeatureId: "voice-companion-bot-fm",
      id: "world-radio-toggle",
      keywords: [
        "world radio",
        "radio",
        "play",
        "pause",
        "toggle",
        "bot fm",
        "\u8fdc\u65b9\u7535\u6ce2",
        "\u64ad\u653e",
        "\u6682\u505c",
      ],
      title: t(m.actionWorldRadioToggle),
    },
    {
      detail: t(m.actionWorldRadioBreakDetail),
      experimentalFeatureId: "voice-companion-bot-fm",
      id: "world-radio-break-5m",
      keywords: [
        "world radio",
        "radio",
        "break",
        "5 min",
        "globe",
        "3d",
        "\u5730\u7403",
        "3d \u5730\u7403",
        "\u53bb\u8fdc\u65b9\u505c",
        "\u505c5\u5206\u949f",
        "\u8fdc\u65b9\u7535\u6ce2",
      ],
      path: `/t/${encodedTenant}/radio?break=5`,
      title: t(m.actionWorldRadioBreak),
    },
    ...(airgapAvailable
      ? [
          {
            action: "toggle-airgap" as const,
            detail: t(
              airgapEnabled
                ? airgapCapsuleMessages.commandToggleOffDetail
                : airgapCapsuleMessages.commandToggleOnDetail,
            ),
            id: "toggle-airgap",
            keywords: [
              "airgap",
              "air-gap",
              "airgapped",
              "airplane",
              "flight",
              "offline",
              "local",
              "lock",
              "privacy",
              "\u98de\u884c\u6a21\u5f0f",
              "\u7eaf\u672c\u5730",
              "\u79bb\u7ebf",
              "\u65ad\u7f51",
            ],
            title: t(airgapCapsuleMessages.commandToggleTitle),
          },
        ]
      : []),
    ...(isEveryday
      ? []
      : [
          {
            detail: `${t(settingsMessages.title)} · ${t(settingsMessages.modules)}`,
            id: "core-modules",
            keywords: [
              "modules",
              "core modules",
              "plugins",
              "features",
              "capabilities",
              "disable",
              "enable",
              "\u6a21\u5757",
              "\u6838\u5fc3\u6a21\u5757",
              "\u80fd\u529b\u6a21\u5757",
              "\u63d2\u4ef6",
            ],
            path: `/t/${encodedTenant}/settings/modules`,
            title: t(settingsMessages.modules),
          },
        ]),
  ];
}

/** Curated navigation places and quick actions surfaced on the empty start view. */
export function buildStartViewQuickCommands(
  tenantId: string,
  t: Translate = translate,
  options?: { readonly interfaceMode?: SearchCommandInterfaceContext },
): {
  actions: SearchCommand[];
  navigation: SearchCommand[];
} {
  const encodedTenant = encodeURIComponent(tenantId);
  const interfaceMode = options?.interfaceMode;
  if (interfaceMode?.simple) {
    // Everyday Mode keeps the empty start view calm (<= 8 total options
    // including the 4 scope cards: 2 quick-nav chips + 2 quick actions).
    return {
      actions: [
        temporaryChatCommand(encodedTenant, t),
        {
          action: "cycle-theme",
          detail: t(m.actionToggleAppearanceDetail),
          id: "cycle-theme",
          title: t(m.actionToggleAppearance),
        },
      ],
      navigation: [
        {
          detail: t(jumpMessages.placeLibraryDetail),
          id: "library",
          path: `/t/${encodedTenant}/library`,
          title: t(m.quickNavLibrary),
        },
        {
          detail: t(jumpMessages.placeSettingsTitle),
          id: "models",
          path: `/t/${encodedTenant}/settings/models`,
          title: t(m.quickNavSettingsModels),
        },
      ],
    };
  }
  const modeQuickActions: SearchCommand[] = interfaceMode
    ? [
        {
          action: "interface-mode-simple",
          detail: t(interfaceLayoutMessages.sectionTitle),
          id: "interface-mode-simple",
          title: t(interfaceLayoutMessages.switchToEverydayFull),
        },
      ]
    : [];
  return {
    actions: [
      ...modeQuickActions,
      temporaryChatCommand(encodedTenant, t),
      {
        action: "new-room",
        detail: t(m.actionNewRoomDetail),
        id: "new-room",
        title: t(m.actionNewRoom),
      },
      {
        detail: t(m.actionNewWorkItemDetail),
        id: "new-work-item",
        path: `/t/${encodedTenant}/dashboard?new=1`,
        title: t(m.actionNewWorkItem),
      },
      {
        action: "open-action-center",
        detail: t(m.actionOpenActionCenterDetail),
        id: "open-action-center",
        title: t(m.actionOpenActionCenter),
      },
      {
        action: "cycle-theme",
        detail: t(m.actionToggleAppearanceDetail),
        id: "cycle-theme",
        title: t(m.actionToggleAppearance),
      },
      {
        detail: t(m.actionJumpCatchUpDetail),
        id: "catch-up",
        path: `/t/${encodedTenant}/rooms/catch-up`,
        title: t(m.actionJumpCatchUp),
      },
      {
        detail: t(m.actionSurpriseMeDetail),
        id: "surprise-room",
        path: `/t/${encodedTenant}/surprise`,
        title: t(m.actionSurpriseMe),
      },
    ],
    navigation: [
      {
        detail: t(jumpMessages.placeLibraryDetail),
        id: "library",
        path: `/t/${encodedTenant}/library`,
        title: t(m.quickNavLibrary),
      },
      {
        detail: t(jumpMessages.placeWikiDetail),
        id: "wiki",
        path: `/t/${encodedTenant}/library/wiki`,
        title: t(m.quickNavWiki),
      },
      {
        detail: t(jumpMessages.placeMomentsDetail),
        id: "moments",
        path: `/t/${encodedTenant}/moments`,
        title: t(navigationMessages.moments),
      },
      {
        detail: t(jumpMessages.placeIdeasDetail),
        id: "ideas",
        path: `/t/${encodedTenant}/ideas`,
        title: t(navigationMessages.ideas),
      },
      {
        detail: t(jumpMessages.placeGoalsDetail),
        id: "goals",
        path: `/t/${encodedTenant}/goals`,
        title: t(navigationMessages.goals),
      },
      {
        detail: t(jumpMessages.placeDashboardDetail),
        id: "dashboard",
        path: `/t/${encodedTenant}/dashboard`,
        title: t(m.quickNavDashboard),
      },
      {
        detail: t(jumpMessages.placeBriefingDetail),
        id: "briefing",
        path: `/t/${encodedTenant}/briefing`,
        title: t(navigationMessages.briefing),
      },
      {
        detail: t(jumpMessages.placeWorldRadioDetail),
        experimentalFeatureId: "voice-companion-bot-fm",
        id: "radio",
        path: `/t/${encodedTenant}/radio`,
        title: t(jumpMessages.placeWorldRadioTitle),
      },
      {
        detail: t(jumpMessages.placeStudioDetail),
        id: "studio",
        path: `/t/${encodedTenant}/studio`,
        title: t(navigationMessages.studio),
      },
      {
        detail: t(jumpMessages.placeConnectorsDetail),
        id: "connectors",
        path: `/t/${encodedTenant}/apps`,
        title: t(m.quickNavConnectors),
      },
      {
        detail: t(jumpMessages.placeSettingsTitle),
        id: "models",
        path: `/t/${encodedTenant}/settings/models`,
        title: t(m.quickNavSettingsModels),
      },
      {
        detail: t(jumpMessages.placeSettingsTitle),
        id: "computers",
        path: `/t/${encodedTenant}/settings/computers`,
        title: t(m.quickNavSettingsComputers),
      },
      {
        detail: t(m.quickNavWhoIsAwakeDetail),
        id: "who-is-awake",
        path: `/t/${encodedTenant}/awake`,
        title: t(m.quickNavWhoIsAwake),
      },
    ],
  };
}

type TargetResult = Exclude<SearchResult, { kind: "query" | "scope" }>;

export interface ResultGroup {
  hasMore: boolean;
  items: SearchResult[];
  tab: GroupTab;
}

export interface ResultSection {
  action?: { ariaLabel: string; label: string; onSelect: () => void };
  items: SearchResult[];
  key: string;
  label: string;
  /** Scope cards and quick-navigation chips for the empty field, rows for everything else. */
  layout: "chips" | "rows" | "scopes";
  /** A backend group still on its way: drawn as skeleton rows. */
  loading?: boolean;
  seeAll?: GroupTab;
}

export interface TargetContext {
  /** Resolved host computer identities for Agent search rows when multi-computer applies. */
  agentComputerByActorId?: ReadonlyMap<string, AgentComputerIdentity>;
  /** Peer Actor ids whose Direct Room itself is archived (distinct from helper archive). */
  archivedDirectRoomPeerIds?: ReadonlySet<string>;
  /** Peer Actor ids whose Helper/Agent is archived (`direct_peer_archived`). */
  archivedHelperPeerIds?: ReadonlySet<string>;
  /** Room ids whose direct peer Helper is archived (`direct_peer_archived`). */
  archivedHelperRoomIds?: ReadonlySet<string>;
  /** Direct Room id by peer Actor id: an Agent's row opens that conversation. */
  directRoomIdByPeer: Map<string, string>;
  roomNames: Map<string, string>;
  tenantId: string;
}

/** The scope a row narrows to with Tab: its own group, or the card's scope. */
export function rowScope(row: SearchResult | undefined): GroupTab | undefined {
  switch (row?.kind) {
    case "scope":
      return row.tab;
    case "message":
      return "messages";
    case "document":
      return "docs";
    case "agent":
      return "people";
    case "command":
      return row.startView ? undefined : "places";
    case "place":
      return "places";
    case "room":
      return "rooms";
    default:
      return undefined;
  }
}

export function emptyDetail(
  tab: GlobalSearchTab,
  query: string,
  t: Translate = translate,
) {
  if (query === "") {
    return tab === "messages" ? t(m.emptyMessageHint) : t(m.emptyDocHint);
  }
  if (
    query.length < MIN_BACKEND_QUERY_LENGTH &&
    tab !== "people" &&
    tab !== "places" &&
    tab !== "rooms"
  ) {
    return t(m.emptyTooShort, { min: MIN_BACKEND_QUERY_LENGTH });
  }
  return tab === "all"
    ? t(m.emptyCheckSpelling)
    : t(m.emptyNothingIn, { scope: scopeText(SCOPES[tab].label, t) });
}

export function byName<T>(read: (value: T) => string) {
  return (left: T, right: T) => read(left).localeCompare(read(right));
}

/** 0 when the display name itself contains the query, 1 for a secondary-field match. */
export function matchRank(query: string, name: string) {
  return query && name.toLocaleLowerCase().includes(query) ? 0 : 1;
}

function messageRoomLabel(
  room: TeamHubMessageSearchHit["room"] | null | undefined,
  roomNames: Map<string, string>,
  t: Translate = translate,
) {
  if (!room) return "";
  if (room.kind === "thread") {
    const parentName = room.parent_room_id
      ? roomNames.get(room.parent_room_id)
      : undefined;
    return t(m.threadIn, { name: parentName ?? room.name ?? "" });
  }
  if (room.kind === "direct") return agentDisplayName(room.name ?? "", t);
  return room.name ? `#${room.name}` : "";
}

function documentLocationLabel(
  document: TeamHubDocument,
  t: Translate = translate,
) {
  const from = Array.isArray(document.from) ? document.from : [];
  if (from.length === 0) return t(m.library);
  return documentSourceLabels(
    from,
    t,
    (binding) => `${binding.binding_kind}:${binding.context_id}`,
  ).join(", ");
}

function threadPath(
  tenantId: string,
  parentRoomId: string,
  rootMessageId: string,
  replyMessageId?: string,
) {
  const params = new URLSearchParams({ thread: rootMessageId });
  if (replyMessageId && replyMessageId !== rootMessageId) {
    params.set("message", replyMessageId);
  }
  return `${roomChatPath(tenantId, parentRoomId)}?${params.toString()}`;
}

function actorTarget(
  actor:
    | {
        display_name?: string | null;
        id?: string | null;
        kind?: "agent" | "human" | null;
      }
    | null
    | undefined,
  t: Translate = translate,
): SearchTargetActor {
  const kind = actor?.kind === "agent" ? "agent" : "human";
  return {
    id: actor?.id ?? "",
    kind,
    name: actorDisplayName(
      { display_name: actor?.display_name ?? "", kind },
      t,
    ),
  };
}

/** How a spoken request can name a result: its name, file name, or a message's room and text. */
export function voiceResultName(target: SearchTarget) {
  if (target.kind === "message") return `${target.roomLabel}: ${target.text}`;
  if (target.kind === "document") return target.fileName;
  return target.name;
}

/** The render and navigation form of a live hit. */
export function resultTarget(
  result: TargetResult,
  {
    archivedDirectRoomPeerIds,
    archivedHelperPeerIds,
    archivedHelperRoomIds,
    directRoomIdByPeer,
    roomNames,
    tenantId,
  }: TargetContext,
  t: Translate = translate,
): SearchTarget {
  switch (result.kind) {
    case "message": {
      const { message, room } = result.hit;
      return {
        author: actorTarget(message.author, t),
        createdAt: message.created_at ?? "",
        id: message.id,
        kind: "message",
        path:
          room?.kind === "thread" && room.parent_room_id && room.root_message_id
            ? threadPath(
                tenantId,
                room.parent_room_id,
                room.root_message_id,
                message.id,
              )
            : room?.id
              ? `${roomChatPath(tenantId, room.id)}?message=${encodeURIComponent(message.id)}`
              : `/t/${encodeURIComponent(tenantId)}/rooms`,
        roomLabel: messageRoomLabel(room, roomNames, t),
        text: markdownPlainText(message.raw_message ?? "").slice(
          0,
          MESSAGE_PREVIEW_LENGTH,
        ),
        ...(room?.archived_at ||
        (room?.id && archivedHelperRoomIds?.has(room.id))
          ? { archived: true }
          : {}),
      };
    }
    case "document": {
      const { document } = result;
      return {
        fileName: documentFileName(document),
        formatLabel: documentFormatLabel(
          documentRepresentationFormat(document),
        ),
        id: document.id,
        kind: "document",
        location: documentLocationLabel(document, t),
        ownerName: document.owner?.display_name ?? "",
        path: documentDetailPath({ documentId: document.id, tenantId }),
        updatedAt: document.updated_at,
      };
    }
    case "agent": {
      const { agent } = result;
      const actorId = agent.actor?.id ?? "";
      const directRoomId =
        (actorId ? directRoomIdByPeer.get(actorId) : undefined) ??
        agent.direct_room_id;
      const helperProfile = resolveHelperProfile({ agent });
      const helperArchived =
        helperProfile.archived ||
        Boolean(actorId && archivedHelperPeerIds?.has(actorId));
      const directRoomArchived =
        !helperArchived &&
        Boolean(actorId && archivedDirectRoomPeerIds?.has(actorId));
      const archived = helperArchived || directRoomArchived;
      return {
        agentType: agent.agent_type,
        description: agentDisplayDescription(agent, t),
        id: actorId,
        kind: "agent",
        name: agent.actor ? actorTarget(agent.actor, t).name : "",
        ...(directRoomId ? { path: roomChatPath(tenantId, directRoomId) } : {}),
        ...(agent.avatar_key ? { avatarKey: agent.avatar_key } : {}),
        ...(archived ? { archived: true } : {}),
        ...(helperArchived ? { helperArchived: true } : {}),
        ...(directRoomArchived ? { directRoomArchived: true } : {}),
        ...(helperProfile.purpose
          ? { helperPurpose: helperProfile.purpose }
          : {}),
      };
    }
    case "place":
      return {
        detail: result.place.detail,
        id: result.place.id,
        kind: "place",
        name: result.place.title,
        path: result.place.path,
      };
    case "command":
      return {
        ...(result.command.action ? { action: result.command.action } : {}),
        ...(result.command.path ? { path: result.command.path } : {}),
        detail: result.command.detail,
        id: result.command.id,
        kind: "command",
        name: result.command.title,
      };
    case "room": {
      const { room } = result;
      const isThread =
        room.kind === "thread" && room.parent_room_id && room.root_message_id;
      const parentName = room.parent_room_id
        ? roomNames.get(room.parent_room_id)
        : undefined;
      return {
        id: room.id,
        kind: "room",
        name: room.name,
        path: isThread
          ? threadPath(tenantId, room.parent_room_id!, room.root_message_id!)
          : roomChatPath(tenantId, room.id),
        roomKind: room.kind === "thread" ? "thread" : "room",
        ...(room.archived_at ? { archived: true } : {}),
        ...(room.description ? { description: room.description } : {}),
        ...(parentName ? { parentName } : {}),
        ...(room.member_preview?.length
          ? {
              members: spokenRoomFace(
                room.member_preview,
                room.latest_message?.author,
              ).map((actor) => actorTarget(actor, t)),
            }
          : {}),
      };
    }
  }
}
