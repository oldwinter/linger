import type { ResourceHealth } from "./resource-manager-client";

export const CRITICAL_ENTER_SAMPLES = 2;
export const CRITICAL_EXIT_NON_CRITICAL_SAMPLES = 3;
export const EXTREME_AVAIL_PCT = 5;
export const EXTREME_SWAP_BYTES = 12 * 1024 ** 3;
export const DEFAULT_SNOOZE_MS = 15 * 60_000;

export interface CriticalMemoryAlertState {
  readonly active: boolean;
  readonly consecutiveCriticalSamples: number;
  readonly consecutiveNonCriticalSamples: number;
  readonly snoozedUntilMs: number | null;
  readonly lastSampledAtMs: number | null;
}

export function createInitialCriticalMemoryAlertState(): CriticalMemoryAlertState {
  return {
    active: false,
    consecutiveCriticalSamples: 0,
    consecutiveNonCriticalSamples: 0,
    snoozedUntilMs: null,
    lastSampledAtMs: null,
  };
}

function isFiniteNumber(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function isExtremeCriticalSample(health: ResourceHealth): boolean {
  if (health.hostMemoryPressure !== "critical") {
    return false;
  }
  const hasValidRam =
    isFiniteNumber(health.hostRamTotalBytes) &&
    health.hostRamTotalBytes > 0 &&
    isFiniteNumber(health.hostRamAvailableBytes) &&
    health.hostRamAvailableBytes >= 0;
  const availPctBelowExtreme =
    hasValidRam &&
    (health.hostRamAvailableBytes / health.hostRamTotalBytes) * 100 <
      EXTREME_AVAIL_PCT;
  const swapAboveExtreme =
    isFiniteNumber(health.hostSwapUsedBytes) &&
    health.hostSwapUsedBytes >= EXTREME_SWAP_BYTES;
  return availPctBelowExtreme || swapAboveExtreme;
}

export function advanceCriticalMemoryAlert(
  prev: CriticalMemoryAlertState,
  health: ResourceHealth | null | undefined,
  nowMs: number,
): CriticalMemoryAlertState {
  if (!health) {
    return prev;
  }

  const safeNow = isFiniteNumber(nowMs) ? nowMs : 0;
  const sampledAt = isFiniteNumber(health.sampledAtMs)
    ? health.sampledAtMs
    : null;

  // Deduplicate repeated evaluations carrying the same sampledAtMs so React
  // re-renders never double-count a single poll sample as 2 consecutive frames.
  if (sampledAt !== null && prev.lastSampledAtMs === sampledAt) {
    if (prev.snoozedUntilMs !== null && safeNow >= prev.snoozedUntilMs) {
      return {
        ...prev,
        snoozedUntilMs: null,
      };
    }
    return prev;
  }

  const snoozedUntilMs =
    prev.snoozedUntilMs !== null && safeNow >= prev.snoozedUntilMs
      ? null
      : prev.snoozedUntilMs;

  if (health.hostMemoryPressure === "critical") {
    const consecutiveCriticalSamples = prev.consecutiveCriticalSamples + 1;
    const active =
      prev.active ||
      isExtremeCriticalSample(health) ||
      consecutiveCriticalSamples >= CRITICAL_ENTER_SAMPLES;
    return {
      active,
      consecutiveCriticalSamples,
      consecutiveNonCriticalSamples: 0,
      snoozedUntilMs,
      lastSampledAtMs: sampledAt,
    };
  }

  // Returning to "normal" immediately clears both the alert and any active
  // session snooze so a later brand-new critical episode can resurface cleanly.
  if (health.hostMemoryPressure === "normal") {
    return {
      active: false,
      consecutiveCriticalSamples: 0,
      consecutiveNonCriticalSamples: 0,
      snoozedUntilMs: null,
      lastSampledAtMs: sampledAt,
    };
  }

  // Non-critical, non-normal (e.g. "warning"): keep hysteresis for up to
  // CRITICAL_EXIT_NON_CRITICAL_SAMPLES polls when already active, otherwise stay off.
  const consecutiveNonCriticalSamples = prev.active
    ? prev.consecutiveNonCriticalSamples + 1
    : 0;
  const active =
    prev.active &&
    consecutiveNonCriticalSamples < CRITICAL_EXIT_NON_CRITICAL_SAMPLES;

  return {
    active,
    consecutiveCriticalSamples: 0,
    consecutiveNonCriticalSamples: active ? consecutiveNonCriticalSamples : 0,
    snoozedUntilMs,
    lastSampledAtMs: sampledAt,
  };
}

export function snoozeCriticalMemoryAlert(
  prev: CriticalMemoryAlertState,
  nowMs: number,
  durationMs: number = DEFAULT_SNOOZE_MS,
): CriticalMemoryAlertState {
  if (!isFiniteNumber(nowMs)) {
    return prev;
  }
  const safeDuration =
    isFiniteNumber(durationMs) && durationMs > 0
      ? durationMs
      : DEFAULT_SNOOZE_MS;
  return {
    ...prev,
    snoozedUntilMs: nowMs + safeDuration,
  };
}

export function isCriticalMemoryAlertVisible(
  state: CriticalMemoryAlertState,
  nowMs: number,
): boolean {
  if (!state.active) {
    return false;
  }
  if (state.snoozedUntilMs === null) {
    return true;
  }
  if (!isFiniteNumber(nowMs)) {
    return false;
  }
  return nowMs >= state.snoozedUntilMs;
}
