import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";

import type { RoomChatConversationState } from "../../chat/use-room-chat-conversation-state";
import type { RoomChatData } from "../../chat/use-room-chat-data";
import type { RoomChatTimelineActions } from "../../chat/use-room-chat-timeline-actions";

const LazyDockedApprovalSlotView = lazy(() => import("./docked-approval-view"));

export interface DockedApprovalAvailability {
  readonly active: boolean;
  readonly decisionKey: string | null;
}

export function hasPendingCardCandidate(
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
 * Tracks the active offscreen approval card reported by the lazy
 * `DockedApprovalSlotView` so the composer single-slot arbiter never imports
 * approval-card UI into the Room Chat static closure and never renders an
 * empty eave strip when the inline card is already visible.
 */
export function useDockedApprovalEaveAvailability(scopeKey: string) {
  const [state, setState] = useState<
    (DockedApprovalAvailability & { readonly scopeKey: string }) | null
  >(null);
  const onAvailabilityChange = useCallback(
    (next: DockedApprovalAvailability) => {
      setState((current) => {
        if (
          current &&
          current.scopeKey === scopeKey &&
          current.active === next.active &&
          current.decisionKey === next.decisionKey
        ) {
          return current;
        }
        return { ...next, scopeKey };
      });
    },
    [scopeKey],
  );
  const reported = state?.scopeKey === scopeKey ? state : null;
  return { onAvailabilityChange, reported };
}

/**
 * Zero-overhead lazy composer-slot gate for Package C's docked keyboard-first
 * approval card. Keeps `room-chat.tsx` static bundle closure lean and guards
 * safely when partial test harnesses omit `state.timeline`.
 */
export function DockedApprovalSlot({
  actions,
  data,
  eaveControls,
  onAvailabilityChange,
  state,
  visible = true,
}: {
  readonly actions: RoomChatTimelineActions;
  readonly data: RoomChatData;
  readonly eaveControls?: ReactNode;
  readonly onAvailabilityChange?: (next: DockedApprovalAvailability) => void;
  readonly state: RoomChatConversationState;
  readonly visible?: boolean;
}) {
  const atBottom = Boolean(state.timeline && !state.timeline.awayFromLatest);
  const eligible = atBottom && hasPendingCardCandidate(state.orderedMessages);

  useLayoutEffect(() => {
    if (!eligible) {
      onAvailabilityChange?.({ active: false, decisionKey: null });
    }
  }, [eligible, onAvailabilityChange]);

  if (!eligible) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <LazyDockedApprovalSlotView
        actions={actions}
        data={data}
        eaveControls={eaveControls}
        onAvailabilityChange={onAvailabilityChange}
        state={state}
        visible={visible}
      />
    </Suspense>
  );
}
