import { useEffect, useRef } from "react";

import { focusDesktopWindow } from "@/app/desktop-shell";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import {
  isDesktopNotificationPaused,
  useDesktopNotificationPause,
} from "./desktop-notification-pause";
import {
  quietRoomIds,
  useRoomMentionMute,
  useRoomMentionSnooze,
} from "./room-mention-snooze";

const BODY_LIMIT = 160;

const NO_QUIET_ROOMS: ReadonlySet<string> = new Set();

export interface RoomMentionNotice {
  /** The Message that announced the mention; absent for a Room-level notice. */
  messageId?: string;
  roomId: string;
  title: string;
  body: string;
}

export interface NeedsYouNotice {
  readonly kind: "decision" | "herdr_terminal";
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly roomId?: string;
  readonly messageId?: string;
}

/**
 * The latest Message each Room's mentions were accounted through, or null for a
 * Room that had none yet. A Room outside the map has not been read.
 */
export type RoomMentionMessages = ReadonlyMap<string, string | null>;

/** Where the next reading starts for every Room in this one. */
export function roomMentionMessages(
  rooms: readonly TeamHubRoomListItem[],
): Map<string, string | null> {
  const messages = new Map<string, string | null>();
  for (const room of rooms) {
    messages.set(room.id, room.latest_message?.id ?? null);
  }
  return messages;
}

/**
 * The unread mentions to announce from one reading of the Room list. A Room
 * read for the first time is only recorded, as on the app's first reading, so
 * joining a Room or learning about Threads never replays old mentions. Threads,
 * the Room already on screen, and Rooms whose mentions are quiet have their
 * own place in the UI.
 */
export function roomMentionNotices(
  rooms: readonly TeamHubRoomListItem[],
  activeRoomId: string | undefined,
  seen: RoomMentionMessages | undefined,
  quietRooms: ReadonlySet<string> = NO_QUIET_ROOMS,
): RoomMentionNotice[] {
  if (!seen) return [];
  return rooms.flatMap((room) => {
    const message = room.latest_message;
    if (
      !message ||
      room.kind === "thread" ||
      room.id === activeRoomId ||
      quietRooms.has(room.id) ||
      room.unread_mention_count === 0 ||
      !seen.has(room.id) ||
      seen.get(room.id) === message.id
    )
      return [];
    const text = markdownPlainText(message.raw_message).trim();
    if (!text) return [];
    return [
      {
        body: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
        messageId: message.id,
        roomId: room.id,
        title: room.name,
      },
    ];
  });
}

function truncateNoticeBody(text: string): string {
  const normalized = markdownPlainText(text).replace(/\s+/gu, " ").trim();
  return normalized.length > BODY_LIMIT
    ? `${normalized.slice(0, BODY_LIMIT)}…`
    : normalized;
}

/** Keys of currently active (unsnoozed) pending decisions and blocked terminals. */
export function needsYouNoticeKeys(inbox: TeamHubNeedsYouInbox): Set<string> {
  const keys = new Set<string>();
  for (const item of inbox.decisions) {
    if (!item.snoozed && item.card.status === "pending") {
      keys.add(`decision:${item.decision_id}`);
    }
  }
  for (const terminal of inbox.herdr_terminals) {
    if (!terminal.snoozed) {
      keys.add(`terminal:${terminal.id}`);
    }
  }
  return keys;
}

/**
 * Newly arrived unsnoozed pending decisions and blocked terminals compared to
 * the previously seen baseline. Returns nothing until a baseline exists so app
 * startup never replays older items.
 */
export function needsYouNotices(
  inbox: TeamHubNeedsYouInbox | undefined,
  seen: ReadonlySet<string> | undefined,
): NeedsYouNotice[] {
  if (!inbox || !inbox.generated_at || !seen) return [];
  const notices: NeedsYouNotice[] = [];
  for (const item of inbox.decisions) {
    if (item.snoozed || item.card.status !== "pending") continue;
    const key = `decision:${item.decision_id}`;
    if (seen.has(key)) continue;
    const body = truncateNoticeBody(item.card.title);
    if (!body) continue;
    notices.push({
      body,
      key,
      kind: "decision",
      messageId: item.message_id,
      roomId: item.parent_room_id ?? item.room_id,
      title: item.room_name || item.card.requester.display_name,
    });
  }
  for (const terminal of inbox.herdr_terminals) {
    if (terminal.snoozed) continue;
    const key = `terminal:${terminal.id}`;
    if (seen.has(key)) continue;
    const rawBody =
      terminal.block_reason ||
      terminal.tail ||
      terminal.room_name ||
      terminal.address;
    const body = truncateNoticeBody(rawBody);
    if (!body) continue;
    notices.push({
      body,
      key,
      kind: "herdr_terminal",
      roomId: terminal.room_id,
      title: terminal.name || terminal.title || terminal.computer_name,
    });
  }
  return notices;
}

interface DesktopBadge {
  setBadgeCount(count: number): Promise<void>;
}

function desktopBadge(): DesktopBadge | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { notifications?: DesktopBadge } })
        .lingerDesktop?.notifications;
}

/**
 * Announces a new unread mention or blocking Needs You item (pending Decision
 * Card or blocked terminal) while this window is not in front, and keeps the
 * app icon's badge on the total unread mentions plus Needs You count. Clicking
 * a notification raises and focuses the Desktop window (even when hidden to
 * the tray) before opening its Room or Action Center.
 */
export function useRoomMentionNotifications({
  accountId,
  needsYouInbox,
  open,
  openActionCenter,
  roomId,
  rooms,
}: {
  accountId?: string;
  needsYouInbox?: TeamHubNeedsYouInbox;
  open: (roomId: string, messageId?: string) => void;
  openActionCenter?: () => void;
  roomId: string | undefined;
  rooms: readonly TeamHubRoomListItem[] | undefined;
}) {
  // undefined until the first reading, which is the baseline.
  const seen = useRef<RoomMentionMessages | undefined>(undefined);
  const seenNeedsYou = useRef<Set<string> | undefined>(undefined);
  const badge = useRef<number | null>(null);
  const snooze = useRoomMentionSnooze(accountId);
  const mute = useRoomMentionMute(accountId);
  const paused = isDesktopNotificationPaused(
    useDesktopNotificationPause(accountId),
    new Date(),
  );

  useEffect(() => {
    if (!rooms) return;
    // A pause holds notices back without losing them: the first reading still
    // records where to start, and later readings wait for the pause to end.
    if (paused && seen.current !== undefined) return;
    const notices = roomMentionNotices(
      rooms,
      roomId,
      seen.current,
      quietRoomIds(snooze, mute, new Date()),
    );
    seen.current = roomMentionMessages(rooms);
    if (paused) return;
    if (
      notices.length === 0 ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      document.hasFocus()
    )
      return;
    for (const notice of notices) {
      const notification = new Notification(notice.title, {
        body: notice.body,
        tag: notice.messageId,
      });
      notification.onclick = () => {
        focusDesktopWindow();
        open(notice.roomId, notice.messageId);
        notification.close();
      };
    }
  }, [mute, open, paused, roomId, rooms, snooze]);

  useEffect(() => {
    if (!needsYouInbox || !needsYouInbox.generated_at) return;
    if (paused && seenNeedsYou.current !== undefined) return;
    const notices = needsYouNotices(needsYouInbox, seenNeedsYou.current);
    seenNeedsYou.current = needsYouNoticeKeys(needsYouInbox);
    if (paused) return;
    if (
      notices.length === 0 ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      document.hasFocus()
    )
      return;
    for (const notice of notices) {
      const notification = new Notification(notice.title, {
        body: notice.body,
        tag: notice.key,
      });
      notification.onclick = () => {
        focusDesktopWindow();
        if (notice.roomId) {
          open(notice.roomId, notice.messageId);
        } else {
          openActionCenter?.();
        }
        notification.close();
      };
    }
  }, [needsYouInbox, open, openActionCenter, paused]);

  const needsYouCount = needsYouInbox?.counts.needs_you ?? 0;

  useEffect(() => {
    if (!rooms && !needsYouInbox?.generated_at) return;
    const quiet = quietRoomIds(snooze, mute, new Date());
    const mentionTotal = (rooms ?? []).reduce(
      (sum, room) =>
        quiet.has(room.id) ? sum : sum + room.unread_mention_count,
      0,
    );
    const total = paused ? 0 : mentionTotal + Math.max(0, needsYouCount);
    // The Room list updates on every Message; the badge only changes when a
    // mention or Needs You item arrives, clears, or its Room turns quiet.
    if (badge.current === total) return;
    badge.current = total;
    void desktopBadge()?.setBadgeCount(total);
  }, [mute, needsYouCount, needsYouInbox?.generated_at, paused, rooms, snooze]);
}
