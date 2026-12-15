import type {
  TeamHubRoutineCadence,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";

import { isEditableRoutine, WEEKDAYS } from "./routine-cadence";

/**
 * Enabled routines that share an identical schedule, target, and Room in the
 * same minute, and the oldest routine that can absorb the rest if the user
 * chooses to merge them.
 */
export interface SameMinuteRoutines {
  drop: TeamHubScheduledRoutine[];
  keep: TeamHubScheduledRoutine;
}

function cadenceMergeSignature(cadence: TeamHubRoutineCadence): string | null {
  switch (cadence.kind) {
    case "once":
      return `once:${cadence.timezone}`;
    case "daily":
      return `daily:${cadence.timezone}:${cadence.hour ?? ""}:${cadence.minute ?? ""}`;
    case "weekly": {
      const days = WEEKDAYS.filter((day) => cadence.weekdays?.includes(day));
      return `weekly:${cadence.timezone}:${cadence.hour ?? ""}:${cadence.minute ?? ""}:${days.join(",")}`;
    }
    case "every_n_hours":
      return `every_n_hours:${cadence.timezone}:${cadence.interval_hours ?? ""}`;
    case "every_n_minutes":
    case "cron":
    case "rrule":
    case "once_wait":
    case "event_listener":
      return null;
  }
}

/**
 * The earliest minute in which more than one enabled editable routine would
 * fire with the same Room, target Agent (or message-only), and cadence.
 * Incompatible routines (different cadence, target, or Room) are never grouped.
 */
export function routinesInTheSameMinute(
  routines: readonly TeamHubScheduledRoutine[],
): SameMinuteRoutines | undefined {
  const buckets = new Map<
    string,
    { minute: number; items: TeamHubScheduledRoutine[] }
  >();
  for (const routine of routines) {
    if (!routine.enabled || !routine.next_run_at || !isEditableRoutine(routine))
      continue;
    const at = Date.parse(routine.next_run_at);
    if (!Number.isFinite(at)) continue;
    const cadenceKey = cadenceMergeSignature(routine.cadence);
    if (!cadenceKey) continue;
    const minute = Math.floor(at / 60_000);
    const key = [
      minute,
      routine.room_id,
      routine.mention_actor_id ?? "",
      cadenceKey,
    ].join("\u0000");
    const bucket = buckets.get(key) ?? { minute, items: [] };
    bucket.items.push(routine);
    buckets.set(key, bucket);
  }
  const crowded = [...buckets.values()]
    .sort((left, right) => left.minute - right.minute)
    .find((bucket) => bucket.items.length > 1)?.items;
  if (!crowded) return undefined;
  const ordered = [...crowded].sort(
    (left, right) =>
      left.created_at.localeCompare(right.created_at) ||
      left.id.localeCompare(right.id),
  );
  const keep = ordered[0];
  const drop = ordered.slice(1);
  if (!keep || drop.length === 0) return undefined;
  return { drop, keep };
}

/** The kept routine's instruction, plus any other work from that minute. */
export function joinedRoutineInstruction(
  keep: TeamHubScheduledRoutine,
  drop: readonly TeamHubScheduledRoutine[],
): string {
  const parts: string[] = [];
  for (const text of [
    keep.instruction,
    ...drop.map((routine) => routine.instruction),
  ]) {
    const trimmed = text.trim();
    if (!trimmed || parts.includes(trimmed)) continue;
    parts.push(trimmed);
  }
  return parts.join("\n\n");
}
