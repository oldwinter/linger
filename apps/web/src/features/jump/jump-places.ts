import { meetingPath } from "@/features/memory/meeting-routes";
import {
  formatMeetingWhen,
  meetingWhen,
} from "@/features/memory/meetings-calendar";
import {
  channelDisplayName,
  normalizeChannelProvider,
} from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubMemoryEntry,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { wikiCollections } from "@/features/wiki/wiki-display-state";
import {
  sourceTranslation,
  type Translate,
  formatLocale,
  translate,
} from "@/i18n/language";

import { jumpMessages as m } from "./jump.messages";

const WIKI_COLLECTION_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  projects: ["projects", "\u9879\u76ee"],
  topics: ["topics", "\u4e3b\u9898"],
  contacts: ["contacts", "people", "\u4eba\u7269", "\u8054\u7cfb\u4eba"],
  clients: ["clients", "companies", "\u516c\u53f8", "\u7ec4\u7ec7"],
};

export interface JumpPlace {
  detail: string;
  id: string;
  keywords?: readonly string[];
  path: string;
  title: string;
}

function tenantPath(tenantId: string, suffix: string) {
  return `/t/${encodeURIComponent(tenantId)}${suffix}`;
}

function safeTrim(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function roomTitle(
  room: TeamHubRoomListItem,
  anotherMeRoomId?: string,
  t: Translate = translate,
): { keywords?: readonly string[]; title: string } {
  if (room.id === anotherMeRoomId) return { title: "Another Me" };
  const name = safeTrim(room.name);
  const provider = normalizeChannelProvider(room.channel);
  if (provider) {
    const sourceName = channelDisplayName(provider, sourceTranslation.t);
    const localizedChannel = channelDisplayName(provider, t);
    if (
      !name ||
      name === sourceName ||
      (provider === "feishu" && name === "Feishu / Lark")
    ) {
      return {
        keywords: name && localizedChannel !== name ? [name] : undefined,
        title: localizedChannel,
      };
    }
    return { title: name };
  }
  const directPeerName = safeTrim(room.direct_peer?.display_name);
  if (directPeerName) {
    const title = actorDisplayName(room.direct_peer, t);
    return {
      keywords: title !== directPeerName ? [directPeerName] : undefined,
      title,
    };
  }
  return { title: name };
}

/** Recorded meetings formatted as navigable places, newest first. */
export function buildMeetingJumpPlaces(
  meetings: readonly TeamHubMemoryEntry[],
  tenantId: string,
  t: Translate = translate,
  locale: string = formatLocale(),
): JumpPlace[] {
  return meetings
    .flatMap((entry) => {
      const when = meetingWhen(entry.path);
      if (!entry.meeting || !when) return [];
      return [
        {
          date: `${when.date}T${when.time}`,
          place: {
            detail: entry.meeting.recording_filename,
            id: `meeting-${entry.id}`,
            path: meetingPath(tenantId, entry.id),
            title: formatMeetingWhen(when.date, when.time, t, locale),
          },
        },
      ];
    })
    .sort((left, right) => right.date.localeCompare(left.date))
    .map((item) => item.place);
}

/** Core product surfaces shared by Jump and Global Search. */
export function buildCoreProductPlaces(
  tenantId: string,
  t: Translate = translate,
): JumpPlace[] {
  return [
    {
      detail: t(m.placeDashboardDetail),
      id: "dashboard",
      keywords: [
        "dashboard",
        "tasks",
        "work items",
        "\u4efb\u52a1",
        "\u4eea\u8868\u76d8",
        "\u5de5\u4f5c\u9879",
        "\u770b\u677f",
      ],
      path: tenantPath(tenantId, "/dashboard"),
      title: t(m.placeDashboardTitle),
    },
    {
      detail: t(m.placeAutomationsDetail),
      id: "routines",
      keywords: [
        "automations",
        "automation",
        "routines",
        "routine",
        "schedules",
        "cron",
        "\u81ea\u52a8\u5316",
        "\u5b9a\u65f6",
        "\u5b9a\u65f6\u8ba1\u5212",
      ],
      path: tenantPath(tenantId, "/automations"),
      title: t(navigationMessages.routines),
    },
    {
      detail: t(m.placeLibraryDetail),
      id: "library",
      keywords: [
        "library",
        "files",
        "documents",
        "\u8d44\u6599\u5e93",
        "\u6587\u4ef6",
        "\u6587\u6863",
      ],
      path: tenantPath(tenantId, "/library"),
      title: t(m.placeLibraryTitle),
    },
    {
      detail: t(m.placeMomentsDetail),
      id: "moments",
      keywords: [
        "moments",
        "pulse",
        "edition",
        "feed",
        "\u52a8\u6001",
        "\u8109\u640f",
        "\u65e5\u62a5",
      ],
      path: tenantPath(tenantId, "/moments"),
      title: t(navigationMessages.moments),
    },
    {
      detail: t(m.placeIdeasDetail),
      id: "ideas",
      keywords: [
        "ideas",
        "sparks",
        "brainstorm",
        "notes",
        "\u70b9\u5b50",
        "\u7075\u611f",
        "\u60f3\u6cd5",
        "\u521b\u610f",
      ],
      path: tenantPath(tenantId, "/ideas"),
      title: t(navigationMessages.ideas),
    },
    {
      detail: t(m.placeGoalsDetail),
      id: "goals",
      keywords: [
        "goals",
        "objectives",
        "checkpoints",
        "contracts",
        "\u76ee\u6807",
        "\u8ba1\u5212",
        "\u91cc\u7a0b\u7891",
      ],
      path: tenantPath(tenantId, "/goals"),
      title: t(navigationMessages.goals),
    },
    {
      detail: t(m.placeMeetingsDetail),
      id: "meetings",
      keywords: [
        "meetings",
        "recordings",
        "transcripts",
        "\u4f1a\u8bae",
        "\u5f55\u97f3",
        "\u8f6c\u5199",
      ],
      path: tenantPath(tenantId, "/library?tab=meetings"),
      title: t(m.placeMeetingsTitle),
    },
    {
      detail: t(m.placeWikiDetail),
      id: "wiki",
      keywords: [
        "wiki",
        "personal knowledge",
        "memory",
        "knowledge",
        "\u77e5\u8bc6\u5e93",
        "\u4e2a\u4eba\u77e5\u8bc6",
        "\u8bb0\u5fc6",
      ],
      path: tenantPath(tenantId, "/library/wiki"),
      title: t(m.placeWikiTitle),
    },
    ...Object.entries(wikiCollections).map(([id, words]) => ({
      detail: t(m.placeWikiTitle),
      id: `wiki-${id}`,
      keywords: WIKI_COLLECTION_KEYWORDS[id] ?? [id],
      path: tenantPath(tenantId, `/library/wiki/${id}`),
      title: t(words.label),
    })),
    {
      detail: t(m.placeBriefingDetail),
      id: "briefing",
      keywords: [
        "briefing",
        "bot fm",
        "radio",
        "podcast",
        "audio",
        "morning",
        "\u7b80\u62a5",
        "\u65e9\u62a5",
        "\u7535\u53f0",
        "\u64ad\u5ba2",
      ],
      path: tenantPath(tenantId, "/briefing"),
      title: t(navigationMessages.briefing),
    },
    {
      detail: t(m.placeWorldRadioDetail),
      id: "radio",
      keywords: [
        "world radio",
        "radio",
        "globe",
        "3d",
        "shortwave",
        "break",
        "bot fm",
        "\u8fdc\u65b9\u7535\u6ce2",
        "\u5730\u7403",
        "3d \u5730\u7403",
        "\u5730\u7403\u7535\u53f0",
        "\u4e16\u754c\u5e7f\u64ad",
        "\u53bb\u8fdc\u65b9\u505c",
      ],
      path: tenantPath(tenantId, "/radio"),
      title: t(m.placeWorldRadioTitle),
    },
    {
      detail: t(m.placeStudioDetail),
      id: "studio",
      keywords: [
        "studio",
        "live studio",
        "office",
        "micro-office",
        "timelapse",
        "\u5de5\u4f5c\u5ba4",
        "\u5fae\u7f29\u5de5\u4f5c\u5ba4",
        "\u5ef6\u65f6\u56de\u653e",
      ],
      path: tenantPath(tenantId, "/studio"),
      title: t(navigationMessages.studio),
    },
    {
      detail: t(m.placeConnectorsDetail),
      id: "connectors",
      keywords: [
        "apps",
        "connectors",
        "integrations",
        "\u8fde\u63a5\u5668",
        "\u5e94\u7528",
        "\u96c6\u6210",
      ],
      path: tenantPath(tenantId, "/apps"),
      title: t(m.placeConnectorsTitle),
    },
    {
      detail: t(m.placeMessagesDetail),
      id: "messages",
      keywords: [
        "messages",
        "chats",
        "rooms",
        "\u6d88\u606f",
        "\u5bf9\u8bdd",
        "\u804a\u5929",
      ],
      path: tenantPath(tenantId, "/rooms"),
      title: t(m.placeMessagesTitle),
    },
    {
      detail: t(m.placeSettingsDetail),
      id: "settings",
      keywords: [
        "settings",
        "general",
        "account",
        "profile",
        "security",
        "password",
        "sessions",
        "preferences",
        "language",
        "\u8bbe\u7f6e",
        "\u901a\u7528",
        "\u8d26\u53f7",
        "\u504f\u597d",
        "\u4e2a\u4eba\u8d44\u6599",
        "\u5b89\u5168",
        "\u5bc6\u7801",
        "\u8bed\u8a00",
      ],
      path: tenantPath(tenantId, "/settings/general"),
      title: t(m.placeSettingsTitle),
    },
    {
      detail: t(m.placeSettingsTitle),
      id: "data-migration",
      keywords: [
        "data",
        "migration",
        "backup",
        "export",
        "import",
        "transfer",
        "agent",
        "\u6570\u636e\u4e0e\u8fc1\u79fb",
        "\u5bfc\u5165",
        "\u5bfc\u51fa",
        "\u5907\u4efd",
        "\u6362\u673a",
        "\u8fc1\u79fb",
      ],
      path: tenantPath(tenantId, "/settings/data"),
      title: t(m.placeDataMigrationTitle),
    },
    {
      detail: t(m.placeSettingsTitle),
      id: "computers",
      keywords: [
        "local",
        "devices",
        "computers",
        "\u7535\u8111",
        "\u672c\u5730\u7535\u8111",
        "\u8bbe\u5907",
        "\u8bbe\u7f6e",
      ],
      path: tenantPath(tenantId, "/settings/computers"),
      title: t(m.placeComputersTitle),
    },
    {
      detail: t(m.placeResourcesDetail),
      id: "resources",
      keywords: [
        "resources",
        "resource manager",
        "memory",
        "ram",
        "processes",
        "cleanup",
        "orphans",
        "\u8d44\u6e90",
        "\u5185\u5b58",
        "\u8fdb\u7a0b",
        "\u6e05\u7406",
        "\u51cf\u538b",
      ],
      path: tenantPath(tenantId, "/settings/system?tab=resources"),
      title: t(m.placeResourcesTitle),
    },
    {
      detail: t(m.placeSettingsTitle),
      id: "models",
      keywords: [
        "local",
        "byok",
        "models",
        "llm",
        "providers",
        "\u6a21\u578b",
        "\u5927\u6a21\u578b",
        "\u672c\u5730\u6a21\u578b",
        "\u8bbe\u7f6e",
      ],
      path: tenantPath(tenantId, "/settings/models"),
      title: t(m.placeModelsTitle),
    },
    {
      detail: t(m.placeRecoveryDetail),
      id: "recovery",
      keywords: [
        "vault",
        "mirror",
        "recovery",
        "snapshot",
        "snapshots",
        "backup",
        "rollback",
        "time machine",
        "obsidian",
        "soul",
        "memory",
        "\u672c\u5730\u955c\u50cf",
        "\u65f6\u5149\u673a",
        "\u5feb\u7167",
        "\u56de\u6eda",
        "\u5907\u4efd",
      ],
      path: tenantPath(tenantId, "/settings/recovery"),
      title: t(m.placeRecoveryTitle),
    },
  ];
}

/**
 * Places you can open, not a search of message text. Threads stay out: a
 * thread is a message inside a room, and Search already opens those.
 */
export function buildJumpPlaces({
  anotherMeRoomId,
  locale = formatLocale(),
  meetings,
  rooms,
  t = translate,
  tenantId,
}: {
  anotherMeRoomId?: string;
  locale?: string;
  meetings: readonly TeamHubMemoryEntry[];
  rooms: readonly TeamHubRoomListItem[];
  t?: Translate;
  tenantId: string;
}): JumpPlace[] {
  const roomPlaces = (Array.isArray(rooms) ? rooms : [])
    .filter(
      (room): room is TeamHubRoomListItem =>
        Boolean(room) &&
        typeof room === "object" &&
        room.kind !== "thread" &&
        !room.archived_at &&
        !room.direct_peer_archived &&
        !(room.kind === "direct" && room.direct_peer_active === false),
    )
    .map((room) => {
      const { keywords, title } = roomTitle(room, anotherMeRoomId, t);
      return {
        detail:
          room.id === anotherMeRoomId
            ? t(m.placeAnotherMeDetail)
            : t(m.placeRoomDetail),
        id: `room-${room.id}`,
        keywords,
        path: tenantPath(
          tenantId,
          `/rooms/${encodeURIComponent(room.id)}/chat`,
        ),
        title,
      };
    })
    .sort((left, right) => {
      if (left.title === "Another Me") return -1;
      if (right.title === "Another Me") return 1;
      return (left.title ?? "").localeCompare(right.title ?? "", locale);
    });
  return [
    ...roomPlaces,
    ...buildMeetingJumpPlaces(meetings, tenantId, t, locale),
    ...buildCoreProductPlaces(tenantId, t),
  ];
}

export function filterJumpPlaces(places: readonly JumpPlace[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...places];
  return places.filter((place) =>
    [place.title, place.detail, ...(place.keywords ?? [])]
      .join(" ")
      .toLocaleLowerCase()
      .includes(needle),
  );
}
