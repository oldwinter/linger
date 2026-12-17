import { useEffect, useState } from "react";

import { evolutionAtlasMessages } from "@/features/evolution-atlas/evolution-atlas.messages";
import { workspaceSection } from "@/features/library/library-section";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { radioControls as worldRadio } from "@/features/world-radio/world-radio-controls.messages";
import { wrappedLingerxMessages } from "@/features/wrapped-lingerx/wrapped.messages";
import type { Translate } from "@/i18n/language";

import { agentInfoMessages } from "./members/agent-info.messages";
import { navigationMessages } from "./room-navigation.messages";
import { roomSurfaceMessages } from "./room-surface.messages";

const DISPLAY_LIMIT = 99;

function roomDisplayName(room: TeamHubRoomListItem): string {
  return room.kind === "direct" && room.direct_peer?.display_name
    ? room.direct_peer.display_name
    : room.name;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Resolves the active Room name or section label for the current shell route
 * so the window/tab title reflects what the user is viewing.
 */
export function resolveShellPageTitle({
  activeRoomId,
  pathname,
  rooms,
  t,
}: {
  activeRoomId?: string;
  pathname: string;
  rooms?: readonly TeamHubRoomListItem[];
  t: Translate;
}): string | null {
  const rest = pathname.match(/^\/t\/[^/]+(?:\/(.*))?$/u)?.[1] ?? "";
  const segments = rest.split("/").filter(Boolean);
  const section = segments[0];

  if (!section) return null;

  if (section === "rooms") {
    if (segments[1] === "catch-up") {
      return t(roomSurfaceMessages.routeCatchUp);
    }
    const roomId =
      activeRoomId ??
      (segments[1] ? safeDecodeSegment(segments[1]) : undefined);
    if (roomId) {
      const activeRoom = rooms?.find((room) => room.id === roomId);
      const roomName = activeRoom ? roomDisplayName(activeRoom).trim() : "";
      if (roomName) return roomName;
    }
    return t(navigationMessages.messages);
  }

  if (section === "agents" && segments[1] && segments[2] === "can-do") {
    return t(agentInfoMessages.skillsAndCapabilities);
  }

  if (section === "wiki-preview") {
    return t(navigationMessages.wiki);
  }

  if (section === "library") {
    return workspaceSection(pathname) === "wiki"
      ? t(navigationMessages.wiki)
      : t(navigationMessages.library);
  }

  if (section === "documents") {
    return t(roomSurfaceMessages.routeDocument);
  }

  if (section === "moments") return t(navigationMessages.moments);
  if (section === "ideas") return t(navigationMessages.ideas);
  if (section === "goals") return t(navigationMessages.goals);
  if (section === "dashboard") return t(navigationMessages.dashboard);
  if (section === "automations" || section === "routines") {
    return t(navigationMessages.routines);
  }
  if (section === "work-items") return t(roomSurfaceMessages.routeWorkItem);
  if (section === "apps") return t(navigationMessages.connectors);
  if (section === "settings") return t(roomSurfaceMessages.routeSettings);
  if (section === "briefing") return t(navigationMessages.briefing);
  if (section === "radio") return t(worldRadio.brandName);
  if (section === "studio") return t(navigationMessages.studio);
  if (section === "evolution") return t(evolutionAtlasMessages.pageTitle);
  if (section === "wrapped") return t(wrappedLingerxMessages.entryTitle);
  if (section === "computers") {
    return t(roomSurfaceMessages.routeLocalComputers);
  }
  if (section === "jump") return t(roomSurfaceMessages.routeJump);
  if (section === "awake") return t(roomSurfaceMessages.routeWhoIsAwake);
  if (section === "surprise") return t(roomSurfaceMessages.routeSurpriseMe);
  if (section === "voices") return t(roomSurfaceMessages.routeWhoIsSpeaking);
  if (section === "hearing") return t(roomSurfaceMessages.routeRightNow);

  return null;
}

/** Composes "{Page} · {Space}" when a page title is known, else "{Space}". */
export function composeWindowTitle(
  pageTitle: string | null | undefined,
  spaceTitle: string,
): string {
  const trimmedPage = pageTitle?.trim();
  const trimmedSpace = spaceTitle.trim();
  if (!trimmedPage) return trimmedSpace;
  if (!trimmedSpace || trimmedPage === trimmedSpace) return trimmedPage;
  return `${trimmedPage} · ${trimmedSpace}`;
}

/**
 * The compact count a window title shows for unread activity, or null when
 * nothing is unread. A Thread is a reply the parent Room already counts, and a
 * mention is an unread Message too, so mentions only fill in when no Room
 * counts their Messages.
 */
export function unreadTitleLabel(
  rooms: readonly TeamHubRoomListItem[],
): string | null {
  let messages = 0;
  let mentions = 0;
  for (const room of rooms) {
    if (room.kind === "thread" || room.archived_at) continue;
    messages += room.unread_message_count;
    mentions += room.unread_mention_count;
  }
  const count = messages > 0 ? messages : mentions;
  if (count === 0) return null;
  return `(${count > DISPLAY_LIMIT ? `${DISPLAY_LIMIT}+` : count})`;
}

/** The window title for a Room list: the base title, prefixed when unread. */
export function roomWindowTitle(
  baseTitle: string,
  rooms: readonly TeamHubRoomListItem[],
): string {
  const label = unreadTitleLabel(rooms);
  return label ? `${label} ${baseTitle}` : baseTitle;
}

/**
 * Keeps the window title on the active route/Room plus the caller's space
 * title and unread activity. The document's title at mount is restored on
 * unmount, so leaving the shell does not leave a count behind.
 */
export function useRoomWindowTitle({
  baseTitle,
  pageTitle,
  rooms,
}: {
  baseTitle: string;
  pageTitle?: string | null;
  rooms: readonly TeamHubRoomListItem[] | undefined;
}): void {
  const [originalTitle] = useState(() => document.title);
  const fullTitle = composeWindowTitle(pageTitle, baseTitle);

  useEffect(() => {
    document.title = rooms ? roomWindowTitle(fullTitle, rooms) : fullTitle;
  }, [fullTitle, rooms]);

  useEffect(
    () => () => {
      document.title = originalTitle;
    },
    [originalTitle],
  );
}
