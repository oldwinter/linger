import type { ActivityEntry } from "../activity-group-model";

const ACTIVE_STATUS_GLYPHS: ReadonlySet<string> = new Set([
  "planned",
  "in_progress",
  "waiting",
]);

const TERMINAL_WORK_ITEM_STATUS_KINDS: ReadonlySet<string> = new Set([
  "completed",
  "done",
  "resolved",
  "failed",
  "canceled",
  "cancelled",
]);

/**
 * Checks whether all entries in an activity group have settled (no running or
 * waiting background tasks or open/in-progress/waiting work items).
 */
export function isActivityGroupSettled(
  entries: readonly ActivityEntry[],
  roomWorking = false,
): boolean {
  if (entries.length < 2) return false;
  if (roomWorking) return false;
  for (const entry of entries) {
    if (entry.kind === "background_task") {
      if (ACTIVE_STATUS_GLYPHS.has(entry.statusGlyph)) {
        return false;
      }
    } else if (entry.kind === "work_item") {
      if (
        !TERMINAL_WORK_ITEM_STATUS_KINDS.has(entry.statusKind) ||
        ACTIVE_STATUS_GLYPHS.has(entry.statusGlyph)
      ) {
        return false;
      }
    }
  }
  return true;
}
