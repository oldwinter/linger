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
 * Determines whether the live pause banner belongs to the currently viewed
 * room so unrelated chat rooms never render or control another room's paused
 * desktop/browser automation.
 */
export function shouldShowHumanTakeoverBannerForRoom(
  snapshot: OpenKitchenSnapshot | null,
  roomId: string | undefined,
  hasMatchedRoomSession: boolean,
): boolean {
  if (!snapshot || !snapshot.available) return false;
  const ht = snapshot.humanTakeover;
  if (
    !ht ||
    !ht.paused ||
    (ht.status !== "paused_countdown" && ht.status !== "paused_manual")
  ) {
    return false;
  }
  if (!roomId) {
    return true;
  }
  const activeRooms = ht.activeRoomIds;
  if (Array.isArray(activeRooms) && activeRooms.length > 0) {
    return activeRooms.includes(roomId);
  }
  // When activeRoomIds is absent, show only if a room-matched session exists
  // for this room; never surface unscoped global stop controls in unrelated rooms.
  return hasMatchedRoomSession;
}
