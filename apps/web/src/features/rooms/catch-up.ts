import { isRecord } from "@linger/service-kit";

import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";

import { isRoomArchivedOrInactiveDirectPeer } from "./action-center/action-center-summary";
import { roomActionsMessages as m } from "./room-actions.messages";
import { roomLastActivityMs } from "./room-deck/room-deck-reasons";
import type { TenantRunningTask } from "./use-room-activity";

const previewLimit = 160;
const storagePrefix = "linger.catch-up.";

export type CatchUpSortMode = "priority" | "list";
export type CatchUpScopeFilter = "all" | "mentions" | "direct" | "groups";

/** One chat frozen when a catch-up walk starts. */
export interface CatchUpRoom {
  id: string;
  name: string;
  preview: string;
  unreadMentions: number;
  unreadMessages: number;
}

/** The walk, including a finished one whose index sits past the last chat. */
export interface CatchUpWalk {
  index: number;
  rooms: CatchUpRoom[];
}

export interface CatchUpQueueEntry {
  readonly frozen: CatchUpRoom;
  readonly live?: TeamHubRoomListItem;
  readonly waitingApproval: boolean;
  readonly running: boolean;
  readonly lastActivityMs: number;
  readonly cleared: boolean;
}

/** Chats with new messages or mentions, in list order. Thread, archived/inactive direct-peer, and left rooms stay out. */
export function beginCatchUp(
  rooms: readonly TeamHubRoomListItem[] | null | undefined,
): CatchUpWalk {
  const safeRooms = Array.isArray(rooms) ? rooms : [];
  return {
    index: 0,
    rooms: safeRooms.flatMap((room) => {
      if (
        !room?.id ||
        room.kind === "thread" ||
        isRoomArchivedOrInactiveDirectPeer(room) ||
        room.participation === "left"
      ) {
        return [];
      }
      const unreadMessages = room.unread_message_count ?? 0;
      const unreadMentions = room.unread_mention_count ?? 0;
      if (unreadMessages === 0 && unreadMentions === 0) {
        return [];
      }
      const rawMessage = room.latest_message?.raw_message;
      const preview =
        typeof rawMessage === "string"
          ? markdownPlainText(rawMessage).trim()
          : "";
      const directPeerName =
        typeof room.direct_peer?.display_name === "string"
          ? room.direct_peer.display_name
          : "";
      const roomName = typeof room.name === "string" ? room.name : "";
      return [
        {
          id: room.id,
          name: directPeerName || roomName || room.id,
          preview:
            preview.length > previewLimit
              ? `${preview.slice(0, previewLimit)}…`
              : preview,
          unreadMentions,
          unreadMessages,
        },
      ];
    }),
  };
}

export function buildCatchUpEntries(
  walkRooms: readonly CatchUpRoom[],
  liveRoomsById: ReadonlyMap<string, TeamHubRoomListItem>,
  runningRoomIds: ReadonlySet<string>,
  runningTasksByRoom: ReadonlyMap<string, readonly TenantRunningTask[]>,
  clearedIds: ReadonlySet<string>,
): CatchUpQueueEntry[] {
  return walkRooms.map((frozen) => {
    const live = liveRoomsById.get(frozen.id);
    const tasks = runningTasksByRoom.get(frozen.id) ?? [];
    const waitingApproval = tasks.some(
      (task) => task.status === "waiting_for_approval",
    );
    const running = runningRoomIds.has(frozen.id) || tasks.length > 0;
    const lastActivityMs = live ? roomLastActivityMs(live) : 0;
    const cleared =
      clearedIds.has(frozen.id) ||
      Boolean(
        live &&
        live.unread_message_count === 0 &&
        live.unread_mention_count === 0,
      );
    return {
      cleared,
      frozen,
      lastActivityMs,
      live,
      running,
      waitingApproval,
    };
  });
}

export function sortCatchUpEntries(
  entries: readonly CatchUpQueueEntry[],
  sortMode: CatchUpSortMode,
): CatchUpQueueEntry[] {
  if (sortMode === "list") return [...entries];
  return entries
    .map((entry, originalIndex) => ({ entry, originalIndex }))
    .sort((left, right) => {
      const leftUrgent =
        (left.entry.waitingApproval ? 2 : 0) +
        (left.entry.frozen.unreadMentions > 0 ? 1 : 0);
      const rightUrgent =
        (right.entry.waitingApproval ? 2 : 0) +
        (right.entry.frozen.unreadMentions > 0 ? 1 : 0);
      if (leftUrgent !== rightUrgent) return rightUrgent - leftUrgent;
      if (left.entry.lastActivityMs !== right.entry.lastActivityMs) {
        return right.entry.lastActivityMs - left.entry.lastActivityMs;
      }
      return left.originalIndex - right.originalIndex;
    })
    .map(({ entry }) => entry);
}

export function filterCatchUpEntries(
  entries: readonly CatchUpQueueEntry[],
  scope: CatchUpScopeFilter,
): CatchUpQueueEntry[] {
  switch (scope) {
    case "all":
      return [...entries];
    case "mentions":
      return entries.filter(
        (entry) =>
          entry.frozen.unreadMentions > 0 ||
          (entry.live?.unread_mention_count ?? 0) > 0,
      );
    case "direct":
      return entries.filter((entry) => entry.live?.kind === "direct");
    case "groups":
      return entries.filter((entry) => entry.live?.kind === "room");
  }
}

export function countCatchUpScopes(
  entries: readonly CatchUpQueueEntry[],
): Record<CatchUpScopeFilter, number> {
  return {
    all: entries.length,
    direct: filterCatchUpEntries(entries, "direct").length,
    groups: filterCatchUpEntries(entries, "groups").length,
    mentions: filterCatchUpEntries(entries, "mentions").length,
  };
}

/** The frozen counts, as a sentence. */
export function catchUpAttention(
  room: CatchUpRoom,
  t: Translate = translate,
): string {
  if (room.unreadMentions === 0) {
    return t(m.catchUpMessagesWhenStarted, { count: room.unreadMessages });
  }
  if (room.unreadMessages === 0) {
    return t(m.catchUpMentionsWhenStarted, { count: room.unreadMentions });
  }
  return t(m.catchUpMessagesAndMentionsWhenStarted, {
    messages: t(m.catchUpNewMessages, { count: room.unreadMessages }),
    mentions: t(m.catchUpMentions, { count: room.unreadMentions }),
  });
}

function storageKey(accountId: string, tenantId: string) {
  return `${storagePrefix}${encodeURIComponent(accountId)}.${encodeURIComponent(tenantId)}`;
}

function isCatchUpRoom(value: unknown): value is CatchUpRoom {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.preview === "string" &&
    typeof value.unreadMentions === "number" &&
    typeof value.unreadMessages === "number"
  );
}

/**
 * The finished walk as one Pocket Note block: the chats, then each last line.
 * An empty walk has nothing to keep.
 */
export function catchUpNote(
  rooms: readonly CatchUpRoom[],
  t: Translate = translate,
): string {
  if (rooms.length === 0) return "";
  const lines = rooms.map((room) => {
    const preview = (typeof room.preview === "string" ? room.preview : "")
      .replace(/\s+/gu, " ")
      .trim();
    return preview ? `- ${room.name}: ${preview}` : `- ${room.name}`;
  });
  return [t(m.catchUpNoteHeading), "", ...lines].join("\n");
}

/**
 * The walk for this account on this computer's tab. Opening a chat clears
 * its live badge; the stored walk keeps the rest of the list.
 */
export function readCatchUpWalk(
  accountId: string,
  tenantId: string,
): CatchUpWalk | undefined {
  try {
    const stored = globalThis.sessionStorage?.getItem(
      storageKey(accountId, tenantId),
    );
    if (!stored) return;
    const parsed: unknown = JSON.parse(stored);
    if (
      !isRecord(parsed) ||
      typeof parsed.index !== "number" ||
      !Array.isArray(parsed.rooms) ||
      !parsed.rooms.every(isCatchUpRoom)
    ) {
      return;
    }
    return { index: parsed.index, rooms: parsed.rooms };
  } catch {
    return;
  }
}

export function writeCatchUpWalk(
  accountId: string,
  tenantId: string,
  walk: CatchUpWalk,
) {
  try {
    globalThis.sessionStorage?.setItem(
      storageKey(accountId, tenantId),
      JSON.stringify(walk),
    );
  } catch {
    // The walk still advances in memory when the tab cannot store it.
  }
}

export function clearCatchUpWalk(accountId: string, tenantId: string) {
  try {
    globalThis.sessionStorage?.removeItem(storageKey(accountId, tenantId));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
