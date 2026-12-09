import { meetingPath } from "@/features/memory/meeting-routes";
import {
  formatMeetingWhen,
  meetingWhen,
} from "@/features/memory/meetings-calendar";
import type {
  TeamHubMemoryEntry,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { wikiCollections } from "@/features/wiki/wiki-display-state";
import { type Translate, formatLocale, translate } from "@/i18n/language";

import { jumpMessages as m } from "./jump.messages";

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

function roomTitle(room: TeamHubRoomListItem, anotherMeRoomId?: string) {
  if (room.id === anotherMeRoomId) return "Another Me";
  return room.direct_peer?.display_name ?? room.name;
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
      keywords: ["dashboard", "tasks", "work items"],
      path: tenantPath(tenantId, "/dashboard"),
      title: t(m.placeDashboardTitle),
    },
    {
      detail: t(m.placeLibraryDetail),
      id: "library",
      keywords: ["library", "files", "documents"],
      path: tenantPath(tenantId, "/library"),
      title: t(m.placeLibraryTitle),
    },
    {
      detail: t(m.placeMeetingsDetail),
      id: "meetings",
      keywords: ["meetings", "recordings", "transcripts"],
      path: tenantPath(tenantId, "/library?tab=meetings"),
      title: t(m.placeMeetingsTitle),
    },
    {
      detail: t(m.placeWikiDetail),
      id: "wiki",
      keywords: ["wiki", "personal knowledge"],
      path: tenantPath(tenantId, "/library/wiki"),
      title: t(m.placeWikiTitle),
    },
    ...Object.entries(wikiCollections).map(([id, words]) => ({
      detail: t(m.placeWikiTitle),
      id: `wiki-${id}`,
      keywords: [id],
      path: tenantPath(tenantId, `/library/wiki/${id}`),
      title: t(words.label),
    })),
    {
      detail: t(m.placeConnectorsDetail),
      id: "connectors",
      keywords: ["apps", "connectors", "integrations"],
      path: tenantPath(tenantId, "/apps"),
      title: t(m.placeConnectorsTitle),
    },
    {
      detail: t(m.placeMessagesDetail),
      id: "messages",
      keywords: ["messages", "chats"],
      path: tenantPath(tenantId, "/rooms"),
      title: t(m.placeMessagesTitle),
    },
    {
      detail: t(m.placeSettingsDetail),
      id: "settings",
      keywords: ["settings", "account", "preferences"],
      path: tenantPath(tenantId, "/settings/account"),
      title: t(m.placeSettingsTitle),
    },
    {
      detail: t(m.placeSettingsTitle),
      id: "computers",
      keywords: ["local", "devices", "computers"],
      path: tenantPath(tenantId, "/settings/computers"),
      title: t(m.placeComputersTitle),
    },
    {
      detail: t(m.placeSettingsTitle),
      id: "models",
      keywords: ["local", "byok", "models"],
      path: tenantPath(tenantId, "/settings/models"),
      title: t(m.placeModelsTitle),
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
  const roomPlaces = rooms
    .filter((room) => room.kind !== "thread")
    .map((room) => ({
      detail:
        room.id === anotherMeRoomId
          ? t(m.placeAnotherMeDetail)
          : t(m.placeRoomDetail),
      id: `room-${room.id}`,
      path: tenantPath(tenantId, `/rooms/${encodeURIComponent(room.id)}/chat`),
      title: roomTitle(room, anotherMeRoomId),
    }))
    .sort((left, right) => {
      if (left.title === "Another Me") return -1;
      if (right.title === "Another Me") return 1;
      return left.title.localeCompare(right.title);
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
