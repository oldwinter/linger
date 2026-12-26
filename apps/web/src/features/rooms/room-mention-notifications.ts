import { useEffect, useRef } from "react";

import { focusDesktopWindow } from "@/app/desktop-shell";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { needsYouInboxCount } from "./action-center/normalize-needs-you-inbox";
import {
  isDesktopNotificationPaused,
  useDesktopNotificationPause,
} from "./desktop-notification-pause";
import {
  quietRoomIds,
  useRoomMentionMute,
  useRoomMentionSnooze,
} from "./room-mention-snooze";
import {
  evaluateSubsessionNotification,
  type SubsessionNotificationEventKind,
  type SubsessionOrigin,
} from "./subsession-notification-policy";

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
  options?: {
    readonly subsessionCompletionNotifications?: boolean;
    readonly subsessionOriginsByRoomId?: ReadonlyMap<string, SubsessionOrigin>;
  },
): RoomMentionNotice[] {
  if (!seen) return [];
  const subsessionEnabled = Boolean(options?.subsessionCompletionNotifications);
  const originsByRoomId = options?.subsessionOriginsByRoomId;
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
    const subsessionOrigin = originsByRoomId?.get(room.id);
    if (subsessionOrigin !== undefined) {
      const verdict = evaluateSubsessionNotification(
        subsessionOrigin,
        "completion",
        subsessionEnabled,
      );
      if (verdict.suppress) return [];
    }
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

export interface SubsessionActivityNoticeInput {
  readonly eventKind: SubsessionNotificationEventKind;
  readonly id: string;
  readonly origin: SubsessionOrigin;
  readonly roomId?: string;
  readonly title: string;
  readonly body: string;
}

/**
 * Filters background sub-session activity notices through the same cross-channel
 * policy used by TeamHub mobile push and proactive dispatch: approvals,
 * Needs You items, and Question Cards always bypass; user-initiated and unknown
 * origins fail open; agent-spawned completions/failures stay quiet by default.
 */
export function filterSubsessionActivityNotices(
  candidates: readonly SubsessionActivityNoticeInput[],
  subsessionCompletionNotifications: boolean,
): SubsessionActivityNoticeInput[] {
  return candidates.filter((candidate) => {
    const verdict = evaluateSubsessionNotification(
      candidate.origin,
      candidate.eventKind,
      subsessionCompletionNotifications,
    );
    return verdict.notify;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export { needsYouInboxCount };

function truncateNoticeBody(text: string): string {
  const normalized = markdownPlainText(text).replace(/\s+/gu, " ").trim();
  return normalized.length > BODY_LIMIT
    ? `${normalized.slice(0, BODY_LIMIT)}…`
    : normalized;
}

/** Keys of currently active (unsnoozed) pending decisions and blocked terminals. */
export function needsYouNoticeKeys(
  inbox: TeamHubNeedsYouInbox | null | undefined,
): Set<string> {
  const keys = new Set<string>();
  if (!isRecord(inbox)) return keys;
  const decisions = Array.isArray(inbox.decisions) ? inbox.decisions : [];
  for (const item of decisions) {
    if (!isRecord(item) || item.snoozed) continue;
    const card = isRecord(item.card) ? item.card : undefined;
    const decisionId = nonEmptyString(item.decision_id);
    if (card?.status === "pending" && decisionId) {
      keys.add(`decision:${decisionId}`);
    }
  }
  const terminals = Array.isArray(inbox.herdr_terminals)
    ? inbox.herdr_terminals
    : [];
  for (const terminal of terminals) {
    if (!isRecord(terminal) || terminal.snoozed) continue;
    const terminalId = nonEmptyString(terminal.id);
    if (terminalId) {
      keys.add(`terminal:${terminalId}`);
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
  inbox: TeamHubNeedsYouInbox | null | undefined,
  seen: ReadonlySet<string> | undefined,
): NeedsYouNotice[] {
  if (!isRecord(inbox) || !nonEmptyString(inbox.generated_at) || !seen) {
    return [];
  }
  const notices: NeedsYouNotice[] = [];
  const emittedKeys = new Set<string>();
  const decisions = Array.isArray(inbox.decisions) ? inbox.decisions : [];
  for (const item of decisions) {
    if (!isRecord(item) || item.snoozed) continue;
    const card = isRecord(item.card) ? item.card : undefined;
    const decisionId = nonEmptyString(item.decision_id);
    if (!card || card.status !== "pending" || !decisionId) continue;
    const key = `decision:${decisionId}`;
    if (seen.has(key) || emittedKeys.has(key)) continue;
    const cardTitle = nonEmptyString(card.title);
    const body = cardTitle ? truncateNoticeBody(cardTitle) : "";
    if (!body) continue;
    emittedKeys.add(key);
    const requester = isRecord(card.requester) ? card.requester : undefined;
    notices.push({
      body,
      key,
      kind: "decision",
      messageId: nonEmptyString(item.message_id),
      roomId:
        nonEmptyString(item.parent_room_id) ?? nonEmptyString(item.room_id),
      title:
        nonEmptyString(item.room_name) ??
        nonEmptyString(requester?.display_name) ??
        "",
    });
  }
  const terminals = Array.isArray(inbox.herdr_terminals)
    ? inbox.herdr_terminals
    : [];
  for (const terminal of terminals) {
    if (!isRecord(terminal) || terminal.snoozed) continue;
    const terminalId = nonEmptyString(terminal.id);
    if (!terminalId) continue;
    const key = `terminal:${terminalId}`;
    if (seen.has(key) || emittedKeys.has(key)) continue;
    const rawBody =
      nonEmptyString(terminal.block_reason) ??
      nonEmptyString(terminal.tail) ??
      nonEmptyString(terminal.room_name) ??
      nonEmptyString(terminal.address);
    const body = rawBody ? truncateNoticeBody(rawBody) : "";
    if (!body) continue;
    emittedKeys.add(key);
    notices.push({
      body,
      key,
      kind: "herdr_terminal",
      roomId: nonEmptyString(terminal.room_id),
      title:
        nonEmptyString(terminal.name) ??
        nonEmptyString(terminal.title) ??
        nonEmptyString(terminal.computer_name) ??
        "",
    });
  }
  return notices;
}

interface DesktopBadge {
  setBadgeCount?(count: number): Promise<void> | void;
}

function desktopBadge(): DesktopBadge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { notifications?: DesktopBadge } }
  ).lingerDesktop?.notifications;
  return typeof candidate?.setBadgeCount === "function" ? candidate : undefined;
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
  subsessionCompletionNotifications = false,
  subsessionOriginsByRoomId,
}: {
  accountId?: string;
  needsYouInbox?: TeamHubNeedsYouInbox;
  open: (roomId: string, messageId?: string) => void;
  openActionCenter?: () => void;
  roomId: string | undefined;
  rooms: readonly TeamHubRoomListItem[] | undefined;
  subsessionCompletionNotifications?: boolean;
  subsessionOriginsByRoomId?: ReadonlyMap<string, SubsessionOrigin>;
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
      {
        subsessionCompletionNotifications,
        subsessionOriginsByRoomId,
      },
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
  }, [
    mute,
    open,
    paused,
    roomId,
    rooms,
    snooze,
    subsessionCompletionNotifications,
    subsessionOriginsByRoomId,
  ]);

  const needsYouGeneratedAt = isRecord(needsYouInbox)
    ? nonEmptyString(needsYouInbox.generated_at)
    : undefined;

  useEffect(() => {
    if (!needsYouInbox || !needsYouGeneratedAt) return;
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
  }, [needsYouGeneratedAt, needsYouInbox, open, openActionCenter, paused]);

  const needsYouCount = needsYouInboxCount(needsYouInbox);

  useEffect(() => {
    if (!rooms && !needsYouGeneratedAt) return;
    const quiet = quietRoomIds(snooze, mute, new Date());
    const mentionTotal = (rooms ?? []).reduce(
      (sum, room) =>
        quiet.has(room.id) ? sum : sum + room.unread_mention_count,
      0,
    );
    const total = paused ? 0 : mentionTotal + needsYouCount;
    // The Room list updates on every Message; the badge only changes when a
    // mention or Needs You item arrives, clears, or its Room turns quiet.
    if (badge.current === total) return;
    badge.current = total;
    const badgeApi = desktopBadge();
    if (typeof badgeApi?.setBadgeCount === "function") {
      void Promise.resolve(badgeApi.setBadgeCount(total)).catch(
        () => undefined,
      );
    }
  }, [mute, needsYouCount, needsYouGeneratedAt, paused, rooms, snooze]);
}
