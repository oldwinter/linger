import { useEffect, useRef } from "react";

import { desktopPlatform, focusDesktopWindow } from "@/app/desktop-shell";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";

import { displayRoomLatestMessage } from "./cards/agent-opening";

import { useAnotherMeQuiet } from "./another-me-quiet";
import {
  isDesktopNotificationPaused,
  useDesktopNotificationPause,
} from "./desktop-notification-pause";
import {
  classifyRoomNotificationEventKind,
  filterSubsessionActivityNotices,
  normalizeSubsessionOrigin,
  type SubsessionOrigin,
} from "./subsession-notification-policy";
import type { TenantRunningTask } from "./use-room-activity";

const BODY_LIMIT = 160;

export interface AnotherMeNotice {
  messageId: string;
  title: string;
  body: string;
}

export interface AnotherMeSideChatNotice extends AnotherMeNotice {
  readonly roomId: string;
}

export interface AnotherMeNotificationPolicyOptions {
  readonly failedRoomIds?: readonly string[];
  readonly needsYouInbox?: TeamHubNeedsYouInbox | null;
  readonly runningTasks?: readonly TenantRunningTask[];
  readonly subsessionCompletionNotifications?: boolean;
  readonly subsessionOriginsByRoomId?: ReadonlyMap<string, SubsessionOrigin>;
}

/**
 * The system notice for the Another Me Chat's latest Message, when it is a new
 * one from the Another Me itself. The first reading only records the latest
 * Message, so loading the app never replays an old one.
 */
export function anotherMeNotice(
  room: TeamHubRoomListItem | undefined,
  agentActorId: string | undefined,
  seenMessageId: string | null | undefined,
  t: Translate = translate,
  options?: AnotherMeNotificationPolicyOptions,
): AnotherMeNotice | undefined {
  const message = room?.latest_message;
  if (!message || !agentActorId || seenMessageId === undefined) return;
  if (message.id === seenMessageId || message.author.id !== agentActorId)
    return;
  const text = markdownPlainText(displayRoomLatestMessage(room, t)).trim();
  if (!text) return;

  const candidate = {
    body: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
    eventKind: classifyRoomNotificationEventKind({
      failedRoomIds: options?.failedRoomIds,
      messageId: message.id,
      needsYouInbox: options?.needsYouInbox,
      roomId: room.id,
      runningTasks: options?.runningTasks,
    }),
    messageId: message.id,
    origin:
      options?.subsessionOriginsByRoomId?.get(room.id) ?? "user_initiated",
    title: actorDisplayName(message.author, t),
  };

  const [allowed] = filterSubsessionActivityNotices(
    [candidate],
    Boolean(options?.subsessionCompletionNotifications),
  );
  if (!allowed) return undefined;

  return {
    messageId: allowed.messageId,
    title: allowed.title,
    body: allowed.body,
  };
}

/** Baseline message IDs for each active Side Chat so app startup never replays old notices. */
export function anotherMeSideChatMessages(
  sideChats: readonly TeamHubSideChatSummary[],
): Map<string, string | null> {
  const messages = new Map<string, string | null>();
  for (const sideChat of sideChats) {
    if (!sideChat?.id) continue;
    messages.set(sideChat.id, sideChat.latest_message?.id ?? null);
  }
  return messages;
}

/**
 * Computes OS notification notices for Another Me's Side Chats through the
 * unified cross-channel sub-session policy:
 * - `agent_spawned` ordinary completions/failures stay quiet when
 *   `subsessionCompletionNotifications` is off (default), and notify when on.
 * - Pending approvals, question cards, blocked terminals, and
 *   `waiting_for_approval` tasks ALWAYS bypass quiet mode.
 * - `user_initiated` and missing/`unknown` origins fail open and notify.
 */
export function anotherMeSideChatNotices(
  sideChats: readonly TeamHubSideChatSummary[],
  parentRoomId: string | undefined,
  activeRoomId: string | undefined,
  seen: ReadonlyMap<string, string | null> | undefined,
  options?: AnotherMeNotificationPolicyOptions,
): AnotherMeSideChatNotice[] {
  if (!parentRoomId || !seen) return [];
  const candidates = sideChats.flatMap((sideChat) => {
    const message = sideChat.latest_message;
    if (
      !sideChat.id ||
      sideChat.side_chat_of_room_id !== parentRoomId ||
      sideChat.id === activeRoomId ||
      sideChat.archived_at ||
      sideChat.ephemeral ||
      sideChat.mute_notifications ||
      !message ||
      message.author.kind !== "agent" ||
      !seen.has(sideChat.id) ||
      seen.get(sideChat.id) === message.id
    ) {
      return [];
    }
    const text = markdownPlainText(message.raw_message).trim();
    if (!text) return [];
    const origin: SubsessionOrigin =
      options?.subsessionOriginsByRoomId?.get(sideChat.id) ??
      normalizeSubsessionOrigin(sideChat.subsession_origin);
    const eventKind = classifyRoomNotificationEventKind({
      failedRoomIds: options?.failedRoomIds,
      messageId: message.id,
      needsYouInbox: options?.needsYouInbox,
      roomId: sideChat.id,
      runningTasks: options?.runningTasks,
    });
    return [
      {
        body: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
        eventKind,
        messageId: message.id,
        origin,
        roomId: sideChat.id,
        title: sideChat.title,
      },
    ];
  });

  return filterSubsessionActivityNotices(
    candidates,
    Boolean(options?.subsessionCompletionNotifications),
  ).map(({ body, messageId, roomId, title }) => ({
    body,
    messageId,
    roomId,
    title,
  }));
}

function showDesktopNotice(notice: AnotherMeNotice, onClick: () => void): void {
  // Electron on Linux maps a non-empty tag to libnotify's replaces_id via a
  // GQuark, causing Plasma "Trying to replace notification with id ... which
  // doesn't exist" errors and potential GQuark ID collisions. Outside Linux
  // desktop, keeping tag preserves cross-tab deduplication in multi-tab web
  // browsers.
  const notificationOptions: NotificationOptions = {
    body: notice.body,
    ...(desktopPlatform() === "linux" ? {} : { tag: notice.messageId }),
  };
  const notification = new Notification(notice.title, notificationOptions);
  notification.onclick = () => {
    focusDesktopWindow();
    onClick();
    // Defer close to a macrotask turn rather than the click callback's
    // microtask checkpoint so the notification is not torn down while the
    // native click stack is still unwinding.
    setTimeout(() => notification.close(), 0);
  };
}

/**
 * Shows a system notification when the Another Me posts in its Chat or an
 * eligible Side Chat while this window is not in front, such as a proactive
 * reminder. Clicking it brings the window back on that Chat. Nothing is shown
 * until the Human allowed notifications; the desktop app allows them for its
 * own server. A pause holds the notice back without losing it: the first
 * reading still records where to start, and the Message shows once the pause
 * ends.
 */
export function useAnotherMeNotifications({
  accountId,
  activeRoomId,
  failedRoomIds,
  needsYouInbox,
  rooms,
  roomId,
  runningTasks,
  sideChats,
  subsessionCompletionNotifications = false,
  subsessionOriginsByRoomId,
  agentActorId,
  open,
}: {
  accountId?: string;
  activeRoomId?: string;
  failedRoomIds?: readonly string[];
  needsYouInbox?: TeamHubNeedsYouInbox;
  rooms: readonly TeamHubRoomListItem[] | undefined;
  roomId: string | undefined;
  runningTasks?: readonly TenantRunningTask[];
  sideChats?: readonly TeamHubSideChatSummary[];
  subsessionCompletionNotifications?: boolean;
  subsessionOriginsByRoomId?: ReadonlyMap<string, SubsessionOrigin>;
  agentActorId: string | undefined;
  open: (roomId: string) => void;
}) {
  // undefined until the first reading; null when the Chat had no Message yet.
  const seen = useRef<string | null | undefined>(undefined);
  const seenSideChats = useRef<ReadonlyMap<string, string | null> | undefined>(
    undefined,
  );
  const paused = isDesktopNotificationPaused(
    useDesktopNotificationPause(accountId),
    new Date(),
  );
  const quiet = useAnotherMeQuiet(accountId);
  const held = paused || quiet.until !== undefined;
  const room = roomId ? rooms?.find((item) => item.id === roomId) : undefined;

  useEffect(() => {
    if (!rooms || !roomId || !room) return;
    if (held && seen.current !== undefined) return;
    const notice = anotherMeNotice(
      room,
      agentActorId,
      seen.current,
      undefined,
      {
        failedRoomIds,
        needsYouInbox,
        runningTasks,
        subsessionCompletionNotifications,
        subsessionOriginsByRoomId,
      },
    );
    seen.current = room.latest_message?.id ?? null;
    if (held) return;
    if (
      !notice ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      document.hasFocus()
    )
      return;
    showDesktopNotice(notice, () => open(roomId));
  }, [
    agentActorId,
    failedRoomIds,
    held,
    needsYouInbox,
    open,
    room,
    roomId,
    rooms,
    runningTasks,
    subsessionCompletionNotifications,
    subsessionOriginsByRoomId,
  ]);

  useEffect(() => {
    if (!sideChats || !roomId) return;
    if (held && seenSideChats.current !== undefined) return;
    const notices = anotherMeSideChatNotices(
      sideChats,
      roomId,
      activeRoomId,
      seenSideChats.current,
      {
        failedRoomIds,
        needsYouInbox,
        runningTasks,
        subsessionCompletionNotifications,
        subsessionOriginsByRoomId,
      },
    );
    seenSideChats.current = anotherMeSideChatMessages(sideChats);
    if (held) return;
    if (
      notices.length === 0 ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      document.hasFocus()
    )
      return;
    for (const notice of notices) {
      showDesktopNotice(notice, () => open(notice.roomId));
    }
  }, [
    activeRoomId,
    failedRoomIds,
    held,
    needsYouInbox,
    open,
    roomId,
    runningTasks,
    sideChats,
    subsessionCompletionNotifications,
    subsessionOriginsByRoomId,
  ]);
}
