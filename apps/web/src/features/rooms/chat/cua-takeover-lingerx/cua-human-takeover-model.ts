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

export interface ResolvedRoomHumanTakeoverView {
  readonly status: CuaHumanTakeoverState["status"];
  readonly paused: boolean;
  readonly manualHold: boolean;
  readonly isCountdown: boolean;
  readonly isManual: boolean;
  readonly isRunningListenerFault: boolean;
  readonly isVisible: boolean;
  readonly pauseId?: string;
  readonly faultStopToken?: string;
  readonly remainingMs: number;
  readonly lastInputKind?: CuaHumanTakeoverState["lastInputKind"];
  readonly activeOperations: number;
  readonly monitorGeneration?: number;
}

/**
 * Resolves the effective human-takeover view strictly for roomId (or device
 * scope when roomId is omitted). Uses per-room `roomStates[roomId]` when
 * published by the daemon and falls back cleanly to `pausedRoomIds` /
 * `activeRoomIds` so room A never inherits room B's countdown, manual hold,
 * or pauseId, and an unpaused room A still displays listener-unavailable
 * protection warnings while room B is paused.
 */
export function resolveRoomHumanTakeoverView(
  ht: CuaHumanTakeoverState,
  roomId: string | undefined,
): ResolvedRoomHumanTakeoverView {
  const listenerFault = Boolean(
    ht.listenerHealth === "unavailable" || ht.listenerDegraded,
  );
  if (roomId) {
    const roomState = ht.roomStates?.[roomId];
    if (roomState) {
      const isCountdown = Boolean(
        roomState.paused && roomState.status === "paused_countdown",
      );
      const isManual = Boolean(
        roomState.paused && roomState.status === "paused_manual",
      );
      const isRunningListenerFault = Boolean(
        !roomState.paused && roomState.activeOperations > 0 && listenerFault,
      );
      return {
        status: roomState.status,
        paused: roomState.paused,
        manualHold: roomState.manualHold,
        isCountdown,
        isManual,
        isRunningListenerFault,
        isVisible: isCountdown || isManual || isRunningListenerFault,
        ...(roomState.pauseId ? { pauseId: roomState.pauseId } : {}),
        ...(isRunningListenerFault && roomState.faultStopToken
          ? { faultStopToken: roomState.faultStopToken }
          : {}),
        remainingMs: roomState.remainingMs,
        ...(roomState.lastInputKind
          ? { lastInputKind: roomState.lastInputKind }
          : {}),
        activeOperations: roomState.activeOperations,
        ...(ht.monitorGeneration !== undefined
          ? { monitorGeneration: ht.monitorGeneration }
          : {}),
      };
    }

    const roomPaused = Array.isArray(ht.pausedRoomIds)
      ? ht.pausedRoomIds.includes(roomId)
      : Boolean(
          ht.paused &&
          (!Array.isArray(ht.activeRoomIds) ||
            ht.activeRoomIds.includes(roomId)),
        );
    const roomActive = Array.isArray(ht.activeRoomIds)
      ? ht.activeRoomIds.includes(roomId)
      : ht.activeOperations > 0;
    const roomStatus: CuaHumanTakeoverState["status"] = roomPaused
      ? ht.status === "paused_manual" || ht.manualHold
        ? "paused_manual"
        : "paused_countdown"
      : roomActive
        ? "monitoring"
        : "idle";
    const isCountdown = roomPaused && roomStatus === "paused_countdown";
    const isManual = roomPaused && roomStatus === "paused_manual";
    const isRunningListenerFault = !roomPaused && roomActive && listenerFault;
    const roomPauseId = roomPaused
      ? (ht.roomPauseIds?.[roomId] ?? ht.pauseId)
      : undefined;
    return {
      status: roomStatus,
      paused: roomPaused,
      manualHold: isManual,
      isCountdown,
      isManual,
      isRunningListenerFault,
      isVisible: isCountdown || isManual || isRunningListenerFault,
      ...(roomPauseId ? { pauseId: roomPauseId } : {}),
      remainingMs: isCountdown ? ht.remainingMs : 0,
      ...(roomPaused && ht.lastInputKind
        ? { lastInputKind: ht.lastInputKind }
        : {}),
      activeOperations: roomActive ? Math.max(1, ht.activeOperations) : 0,
      ...(ht.monitorGeneration !== undefined
        ? { monitorGeneration: ht.monitorGeneration }
        : {}),
    };
  }

  const isCountdown = Boolean(ht.paused && ht.status === "paused_countdown");
  const isManual = Boolean(ht.paused && ht.status === "paused_manual");
  const isRunningListenerFault = Boolean(
    !ht.paused && ht.activeOperations > 0 && listenerFault,
  );
  return {
    status: ht.status,
    paused: ht.paused,
    manualHold: ht.manualHold,
    isCountdown,
    isManual,
    isRunningListenerFault,
    isVisible: isCountdown || isManual || isRunningListenerFault,
    ...(ht.paused && ht.pauseId ? { pauseId: ht.pauseId } : {}),
    ...(isRunningListenerFault && ht.faultStopToken
      ? { faultStopToken: ht.faultStopToken }
      : {}),
    remainingMs: isCountdown ? ht.remainingMs : 0,
    ...(ht.paused && ht.lastInputKind
      ? { lastInputKind: ht.lastInputKind }
      : {}),
    activeOperations: ht.activeOperations,
    ...(ht.monitorGeneration !== undefined
      ? { monitorGeneration: ht.monitorGeneration }
      : {}),
  };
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

  if (!roomId) {
    return resolveRoomHumanTakeoverView(ht, undefined).isVisible;
  }

  const hasExplicitRoomOwnership = Boolean(
    ht.roomStates ||
    Array.isArray(ht.activeRoomIds) ||
    Array.isArray(ht.pausedRoomIds),
  );
  if (!hasExplicitRoomOwnership && !hasStrictMatchedRoomSession) {
    return false;
  }
  const view = resolveRoomHumanTakeoverView(ht, roomId);
  return view.isVisible;
}
