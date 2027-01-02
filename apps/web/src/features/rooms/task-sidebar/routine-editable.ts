import type {
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";

const EDITABLE_CADENCE_KINDS: Readonly<Record<string, true>> = {
  cron: true,
  daily: true,
  event_listener: true,
  every_n_hours: true,
  every_n_minutes: true,
  once: true,
  once_wait: true,
  rrule: true,
  weekly: true,
};

export function isScheduled(
  routine: TeamHubRoutine,
): routine is TeamHubScheduledRoutine {
  return (
    routine != null &&
    routine.cadence != null &&
    typeof routine.cadence === "object" &&
    typeof routine.cadence.kind === "string" &&
    routine.cadence.kind.length > 0
  );
}

/**
 * Every known scheduled Automation type is editable through RoutineDialog,
 * except system-managed `quota_reset` waits (which TeamHub forbids editing)
 * and unknown future cadence kinds.
 */
export function isEditableRoutine(routine: TeamHubScheduledRoutine): boolean {
  const kind = routine?.cadence?.kind;
  if (
    typeof kind !== "string" ||
    !Object.hasOwn(EDITABLE_CADENCE_KINDS, kind)
  ) {
    return false;
  }
  if (
    kind === "once_wait" &&
    routine.cadence.wait_event_source === "quota_reset"
  ) {
    return false;
  }
  return true;
}
