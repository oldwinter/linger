import { useEffect, useRef } from "react";

import { desktopPlatform, focusDesktopWindow } from "@/app/desktop-shell";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";

import { displayRoomLatestMessage } from "./cards/agent-opening";

import { useAnotherMeQuiet } from "./another-me-quiet";
import {
  isDesktopNotificationPaused,
  useDesktopNotificationPause,
} from "./desktop-notification-pause";

const BODY_LIMIT = 160;

export interface AnotherMeNotice {
  messageId: string;
  title: string;
  body: string;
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
): AnotherMeNotice | undefined {
  const message = room?.latest_message;
  if (!message || !agentActorId || seenMessageId === undefined) return;
  if (message.id === seenMessageId || message.author.id !== agentActorId)
    return;
  const text = markdownPlainText(displayRoomLatestMessage(room, t)).trim();
  if (!text) return;
  return {
    messageId: message.id,
    title: actorDisplayName(message.author, t),
    body: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
  };
}

/**
 * Shows a system notification when the Another Me posts in its Chat while this
 * window is not in front, such as a proactive reminder. Clicking it brings the
 * window back on that Chat. Nothing is shown until the Human allowed
 * notifications; the desktop app allows them for its own server. A pause holds
 * the notice back without losing it: the first reading still records where to
 * start, and the Message shows once the pause ends.
 */
export function useAnotherMeNotifications({
  accountId,
  rooms,
  roomId,
  agentActorId,
  open,
}: {
  accountId?: string;
  rooms: readonly TeamHubRoomListItem[] | undefined;
  roomId: string | undefined;
  agentActorId: string | undefined;
  open: (roomId: string) => void;
}) {
  // undefined until the first reading; null when the Chat had no Message yet.
  const seen = useRef<string | null | undefined>(undefined);
  const paused = isDesktopNotificationPaused(
    useDesktopNotificationPause(accountId),
    new Date(),
  );
  const quiet = useAnotherMeQuiet(accountId);
  const held = paused || quiet.until !== undefined;
  const room = roomId ? rooms?.find((item) => item.id === roomId) : undefined;

  useEffect(() => {
    if (!rooms || !roomId) return;
    if (held && seen.current !== undefined) return;
    const notice = anotherMeNotice(room, agentActorId, seen.current);
    seen.current = room?.latest_message?.id ?? null;
    if (held) return;
    if (
      !notice ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      document.hasFocus()
    )
      return;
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
      open(roomId);
      // Defer close to a macrotask turn rather than the click callback's
      // microtask checkpoint so the notification is not torn down while the
      // native click stack is still unwinding.
      setTimeout(() => notification.close(), 0);
    };
  }, [agentActorId, held, open, room, roomId, rooms]);
}
