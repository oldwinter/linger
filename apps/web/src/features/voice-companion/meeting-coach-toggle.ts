import { useSyncExternalStore } from "react";

export const BRIEFING_MEETING_COACH_STORAGE_KEY =
  "linger.briefing.meeting_coach";

const listeners = new Set<() => void>();

function readStoredEnabled(): boolean {
  try {
    return localStorage.getItem(BRIEFING_MEETING_COACH_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let enabled = readStoredEnabled();

function emitChange(): void {
  for (const listener of listeners) listener();
}

export function getMeetingCoachEnabled(): boolean {
  return enabled;
}

export function setMeetingCoachEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  try {
    if (next) {
      localStorage.setItem(BRIEFING_MEETING_COACH_STORAGE_KEY, "1");
    } else {
      localStorage.removeItem(BRIEFING_MEETING_COACH_STORAGE_KEY);
    }
  } catch {
    // Keep the toggle in memory when browser storage is unavailable.
  }
  emitChange();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMeetingCoachEnabled(): boolean {
  return useSyncExternalStore(
    subscribe,
    getMeetingCoachEnabled,
    getMeetingCoachEnabled,
  );
}

/** Resets Live Meeting Coach toggle state between unit tests. */
export function resetMeetingCoachEnabledForTest(): void {
  enabled = readStoredEnabled();
  emitChange();
}
