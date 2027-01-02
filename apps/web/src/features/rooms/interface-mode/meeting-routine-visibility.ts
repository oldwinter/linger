import type {
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";

import {
  isEditableRoutine,
  isScheduled,
} from "../task-sidebar/routine-editable";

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

/**
 * Finds the saved, editable scheduled Routine shared between `MeetingRoutine`
 * and the composer eave arbiter using the single source of truth in
 * `routine-editable.ts` without pulling `routine-cadence.ts` into the Room
 * Chat static closure.
 */
export function findEditableSavedMeetingRoutine(
  items: readonly TeamHubRoutine[] | undefined,
  savedId: string | null,
): TeamHubScheduledRoutine | undefined {
  if (!savedId || !Array.isArray(items)) return undefined;
  const routines: readonly TeamHubRoutine[] = items;
  return routines.find(
    (item): item is TeamHubScheduledRoutine =>
      item.id === savedId && isScheduled(item) && isEditableRoutine(item),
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
