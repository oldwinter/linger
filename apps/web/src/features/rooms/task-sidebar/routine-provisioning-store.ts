import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import {
  collectNonSuccessProvisioningItems,
  type RoutineProvisioningOutcomeItem,
} from "./routine-dialog-helpers";

export interface RoutineProvisioningNotice {
  readonly id: string;
  readonly routineId: string;
  readonly routineName: string;
  readonly items: readonly RoutineProvisioningOutcomeItem[];
}

const MAX_PERSISTENT_NOTICES = 5;

let nextNoticeId = 0;
let notices: readonly RoutineProvisioningNotice[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * Records non-success webhook provisioning targets returned by a routine
 * create/update mutation independently from refreshed routine lists. Notices
 * persist without auto-expiration until explicitly dismissed by the user.
 */
export function recordRoutineProvisioningNotice(
  saved: TeamHubRoutine,
): RoutineProvisioningNotice | null {
  const items = collectNonSuccessProvisioningItems(saved);
  if (items.length === 0) {
    // If a subsequent save of the same routine now succeeded cleanly, clear
    // its stale failure notice; preserve notices for other routines.
    if (notices.some((notice) => notice.routineId === saved.id)) {
      notices = notices.filter((notice) => notice.routineId !== saved.id);
      notify();
    }
    return null;
  }

  const notice: RoutineProvisioningNotice = {
    id: `prov-notice-${++nextNoticeId}`,
    routineId: saved.id,
    routineName: saved.name.trim(),
    items,
  };

  const withoutSameRoutine = notices.filter(
    (existing) => existing.routineId !== saved.id,
  );
  const next = [...withoutSameRoutine, notice];
  notices =
    next.length > MAX_PERSISTENT_NOTICES
      ? next.slice(-MAX_PERSISTENT_NOTICES)
      : next;
  notify();
  return notice;
}

export function dismissRoutineProvisioningNotice(id: string): void {
  if (!notices.some((notice) => notice.id === id)) return;
  notices = notices.filter((notice) => notice.id !== id);
  notify();
}

export function clearRoutineProvisioningNotices(): void {
  if (notices.length === 0) return;
  notices = [];
  notify();
}

export function getRoutineProvisioningNoticesSnapshot(): readonly RoutineProvisioningNotice[] {
  return notices;
}

export function subscribeRoutineProvisioningNotices(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
