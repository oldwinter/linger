// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
//
// Velocity-adaptive macOS trackpad haptics engine for LingerX Web.
// Restrained to high-signal tactile interactions (conversation timeline tick
// crossings, settings tier preview, and deliberate confirmations); never called
// on typing, general scrolling, or streaming token updates.

import {
  desktopHaptics,
  invokeBridge,
  subscribeBridge,
  type DesktopHapticsBridge,
  type DesktopHapticsMode,
  type DesktopHapticsStateSnapshot,
} from "@/app/desktop-shell";

export type HapticsMode = DesktopHapticsMode;

export const DEFAULT_HAPTICS_MODE: HapticsMode = "edc";
export const SUBTLE_MIN_INTERVAL_MS = 35;
export const EDC_SATURATION_GUARD_MS = 22;
export const EDC_FAST_THRESHOLD_MS = 45;
export const EDC_MEDIUM_THRESHOLD_MS = 150;

export const HAPTIC_END_STOP_SEQUENCE = "level,40,alignment";
export const HAPTIC_SLOW_CROSSING_SEQUENCE = "alignment,28,level";
export const HAPTIC_MEDIUM_CROSSING_SEQUENCE = "level";
export const HAPTIC_FAST_CROSSING_SEQUENCE = "alignment";

/**
 * Velocity-adaptive ratchet synthesizer mapping pointer crossing interval and
 * end-stop status to an official AppKit NSHapticFeedbackManager pulse sequence.
 */
export function composeEdcCrossing(
  mode: HapticsMode,
  dtMs: number,
  isEndStop: boolean,
): string | null {
  if (mode === "off") return null;
  if (!Number.isFinite(dtMs) || dtMs < 0) return null;

  if (mode === "subtle") {
    return dtMs >= SUBTLE_MIN_INTERVAL_MS
      ? HAPTIC_FAST_CROSSING_SEQUENCE
      : null;
  }

  if (dtMs < EDC_SATURATION_GUARD_MS) {
    return null;
  }
  if (isEndStop) {
    return HAPTIC_END_STOP_SEQUENCE;
  }
  if (dtMs < EDC_FAST_THRESHOLD_MS) {
    return HAPTIC_FAST_CROSSING_SEQUENCE;
  }
  if (dtMs < EDC_MEDIUM_THRESHOLD_MS) {
    return HAPTIC_MEDIUM_CROSSING_SEQUENCE;
  }
  return HAPTIC_SLOW_CROSSING_SEQUENCE;
}

export function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

let boundBridge: DesktopHapticsBridge | undefined;
let boundUnsubscribe: (() => void) | undefined;
let cachedState: DesktopHapticsStateSnapshot | undefined;
let lastCrossingEmittedAtMs: number | null = null;
let stateRevision = 0;

function ensureBoundBridge(): DesktopHapticsBridge | undefined {
  const bridge = desktopHaptics();
  if (!bridge) {
    boundUnsubscribe?.();
    boundUnsubscribe = undefined;
    boundBridge = undefined;
    cachedState = undefined;
    return undefined;
  }

  if (boundBridge !== bridge) {
    boundUnsubscribe?.();
    boundUnsubscribe = undefined;
    boundBridge = bridge;
    cachedState = undefined;
    lastCrossingEmittedAtMs = null;

    stateRevision += 1;
    const reqRev = stateRevision;
    boundUnsubscribe = subscribeBridge(() =>
      bridge.onState?.((next) => {
        if (boundBridge !== bridge || !next || typeof next !== "object") return;
        stateRevision += 1;
        cachedState = next;
      }),
    );
    void invokeBridge(() => bridge.getState())
      .then((initial) => {
        if (
          boundBridge !== bridge ||
          stateRevision !== reqRev ||
          !initial ||
          typeof initial !== "object"
        ) {
          return;
        }
        stateRevision += 1;
        cachedState = initial;
      })
      .catch(() => undefined);
  }

  return bridge;
}

function nowMs(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

function dispatchSequence(
  bridge: DesktopHapticsBridge,
  sequence: string,
): string {
  void invokeBridge(() => bridge.tick(sequence)).catch(() => undefined);
  return sequence;
}

function resolveEffectiveMode(modeOverride?: HapticsMode): HapticsMode | null {
  if (prefersReducedMotion()) return null;
  if (!cachedState || !cachedState.supported) return null;
  const mode = modeOverride ?? cachedState.mode;
  return mode === "off" ? null : mode;
}

/**
 * Lazily binds the desktop haptics bridge and primes persisted mode state so
 * the first hover interaction uses the user's saved preference immediately.
 */
export function primeHaptics(): void {
  ensureBoundBridge();
}

/**
 * Synchronizes the local haptics cache after Settings updates the mode.
 */
export function syncHapticsState(state: DesktopHapticsStateSnapshot): void {
  if (ensureBoundBridge()) {
    stateRevision += 1;
    cachedState = state;
  }
}

/**
 * Resets the pointer-crossing velocity cadence (e.g. when the pointer leaves
 * the history rail so the next entry starts as a deliberate slow crossing).
 */
export function resetHistoryTickCadence(): void {
  lastCrossingEmittedAtMs = null;
}

/**
 * Triggers a velocity-adaptive pulse when the pointer crosses onto a different
 * conversation prompt tick along the desktop history rail.
 */
export function triggerHistoryTick(
  isEndStop: boolean,
  timestampMs?: number,
): string | null {
  const bridge = ensureBoundBridge();
  if (!bridge) return null;
  const mode = resolveEffectiveMode();
  if (!mode) return null;

  const current = timestampMs ?? nowMs();
  const dtMs =
    lastCrossingEmittedAtMs === null
      ? EDC_MEDIUM_THRESHOLD_MS
      : Math.max(0, current - lastCrossingEmittedAtMs);

  const sequence = composeEdcCrossing(mode, dtMs, isEndStop);
  if (!sequence) return null;

  lastCrossingEmittedAtMs = current;
  return dispatchSequence(bridge, sequence);
}

/**
 * Triggers a single restrained preview pulse when the user switches trackpad
 * feedback to a non-off tier in General Settings.
 */
export function triggerTogglePreview(
  modeOverride?: HapticsMode,
): string | null {
  const bridge = ensureBoundBridge();
  if (!bridge) return null;
  const mode = resolveEffectiveMode(modeOverride);
  if (!mode) return null;

  const sequence =
    mode === "subtle"
      ? HAPTIC_FAST_CROSSING_SEQUENCE
      : HAPTIC_SLOW_CROSSING_SEQUENCE;
  return dispatchSequence(bridge, sequence);
}

/**
 * Triggers a single subtle confirmation pulse for deliberate high-signal user
 * actions (such as jumping to a selected prompt).
 */
export function triggerConfirm(): string | null {
  const bridge = ensureBoundBridge();
  if (!bridge) return null;
  const mode = resolveEffectiveMode();
  if (!mode) return null;

  const sequence =
    mode === "subtle"
      ? HAPTIC_FAST_CROSSING_SEQUENCE
      : HAPTIC_MEDIUM_CROSSING_SEQUENCE;
  return dispatchSequence(bridge, sequence);
}

/** Test-only reset to keep Vitest suites isolated across mock bridge swaps. */
export function resetHapticsForTest(): void {
  boundUnsubscribe?.();
  boundUnsubscribe = undefined;
  boundBridge = undefined;
  cachedState = undefined;
  lastCrossingEmittedAtMs = null;
  stateRevision = 0;
}
