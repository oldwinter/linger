import { errorMessage } from "@linger/service-kit";
import { useEffect, useMemo, useRef } from "react";

import {
  createVoiceCompanionClient,
  type VoiceCompanionClient,
} from "@/features/voice-companion/api";
import { MeetingCoachSidebar } from "@/features/voice-companion/meeting-coach-sidebar";
import {
  useMeetingCoachState,
  usePinCoachCardMutation,
  useResetMeetingCoachMutation,
  useToggleCoachQuietModeMutation,
} from "@/features/voice-companion/queries";
import type { MeetingCoachStateSnapshot } from "@/features/voice-companion/types";

const EMPTY_COACH_STATE: MeetingCoachStateSnapshot = {
  privacy: {
    localOnly: true,
    cloudUploadBlocked: true,
    asrEndpointHost: "127.0.0.1",
    llmEndpointHost: null,
  },
  quietMode: false,
  pinnedCardIds: [],
  windowChunkCount: 0,
  cards: [],
};

function formatCoachError(error: unknown): string | null {
  if (!error) return null;
  return errorMessage(error) || null;
}

export interface RecordingMeetingCoachProps {
  /** Whether the Coach tab is currently visible in the Recording window. */
  readonly active: boolean;
  /** Active capture identifier so coach state resets cleanly across recordings. */
  readonly captureId: string;
  /** Optional Voice Companion client override (used in tests). */
  readonly client?: VoiceCompanionClient;
}

/**
 * Live Meeting Coach panel embedded inside the Recording window so users see
 * real-time local-only hints during an active meeting without leaving the
 * recording surface or enabling experimental flags.
 */
export function RecordingMeetingCoach({
  active,
  captureId,
  client,
}: RecordingMeetingCoachProps) {
  const resolvedClient = useMemo(
    () => client ?? createVoiceCompanionClient(),
    [client],
  );
  const scope = `recording:${captureId}`;
  const coachQuery = useMeetingCoachState(resolvedClient, scope, active);
  const toggleQuietMode = useToggleCoachQuietModeMutation(
    resolvedClient,
    scope,
  );
  const pinCoachCard = usePinCoachCardMutation(resolvedClient, scope);
  const resetCoach = useResetMeetingCoachMutation(resolvedClient, scope);

  const hasActivatedRef = useRef(Boolean(client));
  const previousCaptureIdRef = useRef<string | undefined>(undefined);
  const resetMutateRef = useRef(resetCoach.mutateAsync);

  useEffect(() => {
    resetMutateRef.current = resetCoach.mutateAsync;
  }, [resetCoach.mutateAsync]);

  useEffect(() => {
    if (active) {
      hasActivatedRef.current = true;
    }
  }, [active]);

  // When a new recording replaces a previous capture while the coach has been
  // active, clear residual backend cards so previous meeting state cannot leak.
  useEffect(() => {
    const previous = previousCaptureIdRef.current;
    previousCaptureIdRef.current = captureId;
    if (previous && previous !== captureId && hasActivatedRef.current) {
      void resetMutateRef.current().catch(() => undefined);
    }
  }, [captureId]);

  async function handleToggleQuietMode(quietMode: boolean) {
    try {
      await toggleQuietMode.mutateAsync(quietMode);
    } catch {
      // Surfaced via toggleQuietMode.error.
    }
  }

  async function handleTogglePinCard(cardId: string, pinned: boolean) {
    try {
      await pinCoachCard.mutateAsync({ cardId, pinned });
    } catch {
      // Surfaced via pinCoachCard.error.
    }
  }

  async function handleReset() {
    try {
      await resetCoach.mutateAsync();
    } catch {
      // Surfaced via resetCoach.error.
    }
  }

  return (
    <MeetingCoachSidebar
      compact
      errorMessage={
        formatCoachError(toggleQuietMode.error) ??
        formatCoachError(pinCoachCard.error) ??
        formatCoachError(resetCoach.error) ??
        formatCoachError(coachQuery.error)
      }
      isUpdating={
        toggleQuietMode.isPending ||
        pinCoachCard.isPending ||
        resetCoach.isPending
      }
      onReset={handleReset}
      onTogglePinCard={handleTogglePinCard}
      onToggleQuietMode={handleToggleQuietMode}
      state={coachQuery.data ?? EMPTY_COACH_STATE}
    />
  );
}
