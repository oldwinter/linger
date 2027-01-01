import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

export function meetingRoutineStorageKey(
  accountId: string,
  tenantId: string,
  roomId: string,
): string {
  return (
    "linger.meeting-routine.v1:" +
    [accountId, tenantId, roomId].map(encodeURIComponent).join(":")
  );
}

export function meetingRoutineDismissKey(
  accountId: string,
  tenantId: string,
  roomId: string,
): string {
  return `${meetingRoutineStorageKey(accountId, tenantId, roomId)}:dismissed`;
}

export function readStoredMeetingRoutineId(
  accountId: string,
  tenantId: string,
  roomId: string,
): string | null {
  try {
    return localStorage.getItem(
      meetingRoutineStorageKey(accountId, tenantId, roomId),
    );
  } catch {
    return null;
  }
}

export function readMeetingRoutineDismissed(
  accountId: string,
  tenantId: string,
  roomId: string,
): boolean {
  try {
    return (
      localStorage.getItem(
        meetingRoutineDismissKey(accountId, tenantId, roomId),
      ) === "1"
    );
  } catch {
    return false;
  }
}

const EDITABLE_SCHEDULED_CADENCE_KINDS: Record<string, true> = {
  daily: true,
  every_n_hours: true,
  every_n_minutes: true,
  once: true,
  rrule: true,
  weekly: true,
};

/**
 * Lightweight scheduled + editable check matching `MeetingRoutine` without
 * pulling `routine-cadence.ts` into the Room Chat static import closure.
 */
export function hasEditableSavedMeetingRoutine(
  items: readonly TeamHubRoutine[] | undefined,
  savedId: string | null,
): boolean {
  if (!savedId || !Array.isArray(items)) return false;
  return items.some(
    (item) =>
      item.id === savedId &&
      item.kind === "scheduled" &&
      Boolean(item.cadence) &&
      Boolean(EDITABLE_SCHEDULED_CADENCE_KINDS[item.cadence.kind]),
  );
}

/**
 * Single shared visibility predicate between `MeetingRoutine` and the composer
 * single-eave arbiter so saved routines (`Manage`) remain visible when
 * `suggest` is false and dismissed/loading states never leave an empty strip.
 */
export function isMeetingRoutineVisible(input: {
  readonly busy: boolean;
  readonly dismissed: boolean;
  readonly editing: boolean;
  readonly hasSavedRoutine: boolean;
  readonly loadingSavedRoutine: boolean;
  readonly suggest: boolean;
}): boolean {
  if (input.editing) return true;
  if (input.busy) return false;
  if (input.loadingSavedRoutine) return false;
  if (input.hasSavedRoutine) return true;
  return input.suggest && !input.dismissed;
}
