import type {
  CuaHumanTakeoverPreferences,
  CuaHumanTakeoverResumeDelaySeconds,
  CuaHumanTakeoverState,
  OpenKitchenSnapshot,
} from "@/features/open-kitchen/open-kitchen-types";

export const CUA_HUMAN_TAKEOVER_SESSION_ID = "cua:human-takeover";

export const CUA_HUMAN_TAKEOVER_DELAY_OPTIONS: readonly CuaHumanTakeoverResumeDelaySeconds[] =
  [2, 3, 5, 10, 0] as const;

export const DEFAULT_CUA_HUMAN_TAKEOVER_PREFS: CuaHumanTakeoverPreferences = {
  enabled: true,
  resumeDelaySeconds: 3,
};

export function isValidResumeDelaySeconds(
  value: number,
): value is CuaHumanTakeoverResumeDelaySeconds {
  return (
    value === 0 || value === 2 || value === 3 || value === 5 || value === 10
  );
}

/**
 * Computes smoothly interpolated remaining milliseconds using a monotonic
 * anchor (performance.now()) so the countdown bar stays fluid between daemon
 * broadcasts and never jumps backward if system wall time shifts.
 */
export function computeDisplayRemainingMs(
  baseRemainingMs: number,
  anchorMonoMs: number,
  nowMonoMs: number,
): number {
  if (!Number.isFinite(baseRemainingMs) || baseRemainingMs <= 0) return 0;
  const elapsed = Math.max(0, nowMonoMs - anchorMonoMs);
  return Math.max(0, Math.round(baseRemainingMs - elapsed));
}

export function formatRemainingSeconds(remainingMs: number): string {
  const clamped = Math.max(0, Number.isFinite(remainingMs) ? remainingMs : 0);
  return (clamped / 1000).toFixed(1);
}

export function computeCountdownPercent(
  remainingMs: number,
  totalDelayMs: number,
): number {
  if (
    !Number.isFinite(totalDelayMs) ||
    totalDelayMs <= 0 ||
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0
  ) {
    return 0;
  }
  const ratio = Math.min(1, Math.max(0, remainingMs / totalDelayMs));
  return Math.round(ratio * 1000) / 10;
}

export function resolveEffectiveDelaySeconds(
  state: CuaHumanTakeoverState,
): number {
  if (Number.isFinite(state.resumeDelayMs) && state.resumeDelayMs > 0) {
    return Math.max(1, Math.round(state.resumeDelayMs / 1000));
  }
  return DEFAULT_CUA_HUMAN_TAKEOVER_PREFS.resumeDelaySeconds;
}

/**
 * Determines whether the live human-takeover banner belongs to the currently
 * viewed room — either while paused for human input OR while actively running
 * in this room with input detection unavailable/degraded. Unrelated rooms and
 * snapshots lacking reliable room ownership never render cross-room controls.
 */
export function shouldShowHumanTakeoverBannerForRoom(
  snapshot: OpenKitchenSnapshot | null,
  roomId: string | undefined,
  hasStrictMatchedRoomSession: boolean,
): boolean {
  if (!snapshot || !snapshot.available) return false;
  const ht = snapshot.humanTakeover;
  if (!ht) return false;

  const isPaused = Boolean(
    ht.paused &&
    (ht.status === "paused_countdown" || ht.status === "paused_manual"),
  );
  const isRunningListenerFault = Boolean(
    !ht.paused &&
    ht.activeOperations > 0 &&
    (ht.listenerHealth === "unavailable" || ht.listenerDegraded),
  );
  if (!isPaused && !isRunningListenerFault) {
    return false;
  }
  if (!roomId) {
    return true;
  }
  if (isPaused) {
    if (Array.isArray(ht.pausedRoomIds)) {
      return ht.pausedRoomIds.includes(roomId);
    }
    if (Array.isArray(ht.activeRoomIds)) {
      return ht.activeRoomIds.includes(roomId);
    }
    return hasStrictMatchedRoomSession;
  }
  if (Array.isArray(ht.activeRoomIds)) {
    return ht.activeRoomIds.includes(roomId);
  }
  return hasStrictMatchedRoomSession;
}
