import { lazy, Suspense } from "react";

import type { RoomChatConversationState } from "../../chat/use-room-chat-conversation-state";
import type { RoomChatData } from "../../chat/use-room-chat-data";
import type { RoomChatTimelineActions } from "../../chat/use-room-chat-timeline-actions";

const LazyDockedApprovalSlotView = lazy(() => import("./docked-approval-view"));

function hasPendingCardCandidate(
  messages: RoomChatConversationState["orderedMessages"] | undefined,
): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  for (const message of messages) {
    const card = message?.card as { status?: unknown } | null | undefined;
    if (card && card.status === "pending") {
      return true;
    }
  }
  return false;
}

/**
 * Zero-overhead lazy composer-slot gate for Package C's docked keyboard-first
 * approval card. Keeps `room-chat.tsx` static bundle closure lean and guards
 * safely when partial test harnesses omit `state.timeline`.
 */
export function DockedApprovalSlot({
  actions,
  data,
  state,
}: {
  readonly actions: RoomChatTimelineActions;
  readonly data: RoomChatData;
  readonly state: RoomChatConversationState;
}) {
  const atBottom = Boolean(state.timeline && !state.timeline.awayFromLatest);
  if (!atBottom || !hasPendingCardCandidate(state.orderedMessages)) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <LazyDockedApprovalSlotView actions={actions} data={data} state={state} />
    </Suspense>
  );
}
