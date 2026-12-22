import { lazy, memo, Suspense, useEffect, useRef } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  setReadAloudInlineBarVisible,
  stopReadAloudIfMessage,
  stopReadAloudIfRoom,
  useMessageReadAloudState,
  useReadAloudSession,
} from "./read-aloud-store";

const LazyReadAloudBar = lazy(async () => ({
  default: (await import("./read-aloud-bar")).ReadAloudBar,
}));

/**
 * Whether an Assistant reply exposes the Read Aloud / Stop Reading actions.
 */
export function canReadAloudMessage(
  message: TeamHubMessage,
  hasCardPayload: boolean,
): boolean {
  if (message.author.kind !== "agent") return false;
  if (message.message_kind !== "conversation") return false;
  if (hasCardPayload || message.card !== undefined) return false;
  return (
    typeof message.raw_message === "string" &&
    message.raw_message.trim().length > 0
  );
}

/**
 * Lightweight slot mounted beneath Assistant conversation replies.
 * Renders nothing (`null`) when idle and lazy-loads `ReadAloudBar` only for
 * the single message currently being read aloud. Automatically stops playback
 * if the active message unmounts and tracks viewport visibility for the
 * optional composer-adjacent sticky dock.
 */
export const MessageReadAloudSlot = memo(function MessageReadAloudSlot({
  messageId,
}: {
  readonly messageId: string;
}) {
  const session = useMessageReadAloudState(messageId);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const isActive = session !== null;

  useEffect(() => {
    if (!isActive) return;
    return () => {
      stopReadAloudIfMessage(messageId);
    };
  }, [isActive, messageId]);

  useEffect(() => {
    if (!isActive) return;
    const node = slotRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setReadAloudInlineBarVisible(messageId, true);
      return;
    }
    const scrollRoot = node.closest(".room-timeline");
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setReadAloudInlineBarVisible(messageId, entry.isIntersecting);
      },
      {
        root: scrollRoot instanceof Element ? scrollRoot : null,
        threshold: 0.1,
      },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      setReadAloudInlineBarVisible(messageId, true);
    };
  }, [isActive, messageId]);

  if (!session) return null;

  return (
    <div className="min-w-0 max-w-full" ref={slotRef}>
      <Suspense fallback={null}>
        <LazyReadAloudBar session={session} variant="inline" />
      </Suspense>
    </div>
  );
});

/**
 * Room-level lifecycle guard and optional sticky playback bar anchored gently
 * above the composer when the actively reading message scrolls out of view.
 * Stops playback automatically when switching Rooms or leaving the Room page.
 */
export const ReadAloudRoomDock = memo(function ReadAloudRoomDock({
  roomId,
  tenantId,
}: {
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const session = useReadAloudSession();

  useEffect(() => {
    return () => {
      stopReadAloudIfRoom(roomId);
    };
  }, [roomId, tenantId]);

  const showDockedBar =
    session.status !== "idle" &&
    session.roomId === roomId &&
    session.tenantId === tenantId &&
    !session.inlineBarVisible;

  if (!showDockedBar) return null;

  const handleJumpToMessage = () => {
    if (!session.messageId || typeof document === "undefined") return;
    const rows = document.querySelectorAll<HTMLElement>("[data-message-id]");
    for (const row of rows) {
      if (row.dataset.messageId === session.messageId) {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        break;
      }
    }
  };

  return (
    <div className="px-4 pb-2 md:px-6">
      <Suspense fallback={null}>
        <LazyReadAloudBar
          onJumpToMessage={handleJumpToMessage}
          session={session}
          variant="dock"
        />
      </Suspense>
    </div>
  );
});
