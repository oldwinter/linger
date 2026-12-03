import { useEffect, useRef } from "react";

import { desktopPlatform, type DesktopPlatform } from "@/app/desktop-shell";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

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
): AnotherMeNotice | undefined {
  const message = room?.latest_message;
  if (!message || !agentActorId || seenMessageId === undefined) return;
  if (message.id === seenMessageId || message.author.id !== agentActorId)
    return;
  const text = markdownPlainText(message.raw_message).trim();
  if (!text) return;
  return {
    messageId: message.id,
    title: message.author.display_name,
    body: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
  };
}

/**
 * The options for the notice's system notification. Its Message id is the tag,
 * so two windows of the same browser show one notification for a Message.
 * The Linux desktop app shows it without a tag: Electron hands a tag to
 * libnotify as the id of an existing notification to replace, and a fresh tag
 * names none. Plasma then logs "Trying to replace notification with id …
 * which doesn't exist", and the made-up id can match another notification on
 * screen, which this one would then replace (#1068). The desktop app has one
 * window, so the tag deduplicates nothing there.
 */
export function anotherMeNotificationOptions(
  notice: AnotherMeNotice,
  platform: DesktopPlatform | undefined,
): NotificationOptions {
  if (platform === "linux") return { body: notice.body };
  return { body: notice.body, tag: notice.messageId };
}

/**
 * Shows a system notification when the Another Me posts in its Chat while this
 * window is not in front, such as a proactive reminder. Clicking it brings the
 * window back on that Chat. Nothing is shown until the Human allowed
 * notifications; the desktop app allows them for its own server.
 */
export function useAnotherMeNotifications({
  rooms,
  roomId,
  agentActorId,
  open,
}: {
  rooms: readonly TeamHubRoomListItem[] | undefined;
  roomId: string | undefined;
  agentActorId: string | undefined;
  open: (roomId: string) => void;
}) {
  // undefined until the first reading; null when the Chat had no Message yet.
  const seen = useRef<string | null | undefined>(undefined);
  const room = roomId ? rooms?.find((item) => item.id === roomId) : undefined;

  useEffect(() => {
    if (!rooms || !roomId) return;
    const notice = anotherMeNotice(room, agentActorId, seen.current);
    seen.current = room?.latest_message?.id ?? null;
    if (
      !notice ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      document.hasFocus()
    )
      return;
    const notification = new Notification(
      notice.title,
      anotherMeNotificationOptions(notice, desktopPlatform()),
    );
    notification.onclick = () => {
      window.focus();
      open(roomId);
      notification.close();
    };
  }, [agentActorId, open, room, roomId, rooms]);
}
