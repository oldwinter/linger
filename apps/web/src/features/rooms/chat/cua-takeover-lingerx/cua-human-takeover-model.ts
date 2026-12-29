import type {
  CuaHumanTakeoverCapsuleOutcome,
  CuaHumanTakeoverHintCapsule,
  CuaHumanTakeoverPreferences,
  CuaHumanTakeoverResumeDelaySeconds,
  CuaHumanTakeoverState,
  CuaTakeoverHintEntry,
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

const MAX_CAPSULE_SUMMARY_CHARS = 120;

/**
 * Collapses control whitespace and bounds the concise workaround summary
 * defensively so the micro-hint strip stays a calm single-line prompt.
 */
export function sanitizeTakeoverCapsuleSummary(
  raw: string | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= MAX_CAPSULE_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_CAPSULE_SUMMARY_CHARS - 1).trimEnd()}\u2026`;
}

export function isTakeoverCapsuleExpired(
  capsule: CuaHumanTakeoverHintCapsule | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!capsule || typeof capsule.expiresAt !== "string" || !capsule.expiresAt) {
    return false;
  }
  const expiresMs = Date.parse(capsule.expiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs <= nowMs;
}

/**
 * Defensively normalizes raw daemon `hints` payloads into valid
 * `CuaTakeoverHintEntry` items: drops `null`, primitives, arrays, duplicate
 * IDs, and entries without a non-empty string `id`, and safely coerces
 * optional/nullable metadata fields.
 */
export function normalizeCuaTakeoverHints(
  raw: unknown,
): readonly CuaTakeoverHintEntry[] {
  if (!Array.isArray(raw)) return [];
  const normalized: CuaTakeoverHintEntry[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string") continue;
    const id = rec.id.trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const appBundleId =
      typeof rec.appBundleId === "string"
        ? rec.appBundleId.trim()
        : typeof rec.bundleId === "string"
          ? rec.bundleId.trim()
          : "";
    const appName =
      typeof rec.appName === "string" && rec.appName.trim().length > 0
        ? rec.appName.trim()
        : undefined;
    const windowTitlePattern =
      typeof rec.windowTitlePattern === "string"
        ? rec.windowTitlePattern.trim()
        : "";
    const conciseHint =
      typeof rec.conciseHint === "string" ? rec.conciseHint.trim() : "";
    const createdAt = typeof rec.createdAt === "string" ? rec.createdAt : "";
    const lastUsedAt = typeof rec.lastUsedAt === "string" ? rec.lastUsedAt : "";
    const useCount =
      typeof rec.useCount === "number" &&
      Number.isFinite(rec.useCount) &&
      rec.useCount > 0
        ? Math.floor(rec.useCount)
        : 0;

    normalized.push({
      id,
      appBundleId,
      ...(appName ? { appName } : {}),
      windowTitlePattern,
      conciseHint,
      createdAt,
      lastUsedAt,
      useCount,
    });
  }
  return normalized;
}

/**
 * Resolves the active post-takeover workaround capsule strictly for `roomId`
 * (or device scope when `roomId` is omitted).
 *
 * Privacy redlines:
 * - Any capsule marked `sensitiveSkipped: true` (or matching a sensitive-skipped
 *   outcome for the same pauseId) returns `null` so sensitive windows render 0 UI.
 * - Cross-room capsules never leak into another room.
 * - Expired, id-less, or empty-summary capsules return `null`.
 */
export function resolvePendingTakeoverCapsule(
  ht: CuaHumanTakeoverState,
  roomId: string | undefined,
  nowMs: number = Date.now(),
): CuaHumanTakeoverHintCapsule | null {
  let candidate: CuaHumanTakeoverHintCapsule | undefined;
  let outcome: CuaHumanTakeoverCapsuleOutcome | undefined;

  if (roomId) {
    const roomState =
      ht.roomStates && typeof ht.roomStates === "object"
        ? ht.roomStates[roomId]
        : undefined;
    if (roomState && typeof roomState === "object") {
      candidate = roomState.pendingCapsule;
      outcome = roomState.lastCapsuleOutcome;
    }
    if (
      !candidate &&
      ht.pendingCapsule &&
      typeof ht.pendingCapsule === "object" &&
      ht.pendingCapsule.roomId === roomId
    ) {
      candidate = ht.pendingCapsule;
    }
    if (
      !outcome &&
      ht.lastCapsuleOutcome &&
      typeof ht.lastCapsuleOutcome === "object" &&
      ht.lastCapsuleOutcome.roomId === roomId
    ) {
      outcome = ht.lastCapsuleOutcome;
    }
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof candidate.roomId === "string" &&
      candidate.roomId &&
      candidate.roomId !== roomId
    ) {
      return null;
    }
  } else {
    candidate = ht.pendingCapsule;
    outcome = ht.lastCapsuleOutcome;
  }

  if (
    !candidate ||
    typeof candidate !== "object" ||
    candidate.sensitiveSkipped
  ) {
    return null;
  }
  if (
    outcome &&
    typeof outcome === "object" &&
    outcome.sensitiveSkipped &&
    typeof candidate.pauseId === "string" &&
    candidate.pauseId &&
    outcome.pauseId === candidate.pauseId
  ) {
    return null;
  }
  if (typeof candidate.capsuleId !== "string" || !candidate.capsuleId.trim()) {
    return null;
  }
  if (!sanitizeTakeoverCapsuleSummary(candidate.summary)) {
    return null;
  }
  if (isTakeoverCapsuleExpired(candidate, nowMs)) {
    return null;
  }
  return candidate;
}

export interface ResolvedRoomHumanTakeoverView {
  readonly status: CuaHumanTakeoverState["status"];
  readonly paused: boolean;
  readonly manualHold: boolean;
  readonly isCountdown: boolean;
  readonly isManual: boolean;
  readonly isRunningListenerFault: boolean;
  readonly isVisible: boolean;
  readonly hasPendingCapsule: boolean;
  readonly pendingCapsule?: CuaHumanTakeoverHintCapsule;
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
  nowMs: number = Date.now(),
): ResolvedRoomHumanTakeoverView {
  const listenerFault = Boolean(
    ht.listenerHealth === "unavailable" || ht.listenerDegraded,
  );
  const pendingCapsule = resolvePendingTakeoverCapsule(ht, roomId, nowMs);
  const capsuleFields = pendingCapsule
    ? { hasPendingCapsule: true, pendingCapsule }
    : { hasPendingCapsule: false };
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
        ...capsuleFields,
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
      ...capsuleFields,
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
    ...capsuleFields,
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
 * Determines whether the live human-takeover banner (or its post-takeover
 * workaround hint capsule) belongs to the currently viewed room. Unrelated
 * rooms and snapshots lacking reliable room ownership never render cross-room
 * controls or capsules.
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
    const view = resolveRoomHumanTakeoverView(ht, undefined);
    return view.isVisible || view.hasPendingCapsule;
  }

  const hasExplicitRoomOwnership = Boolean(
    ht.roomStates ||
    Array.isArray(ht.activeRoomIds) ||
    Array.isArray(ht.pausedRoomIds) ||
    ht.pendingCapsule?.roomId === roomId,
  );
  if (!hasExplicitRoomOwnership && !hasStrictMatchedRoomSession) {
    return false;
  }
  const view = resolveRoomHumanTakeoverView(ht, roomId);
  return view.isVisible || view.hasPendingCapsule;
}
