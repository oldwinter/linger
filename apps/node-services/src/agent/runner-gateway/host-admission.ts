import { INTERACTIVE_PRIORITY } from "../../model-tasks.js";

export type HostMemoryPressureTier = "normal" | "warning" | "critical";

export interface HostMemoryHeartbeatSample {
  readonly pressure?: HostMemoryPressureTier;
  readonly swapUsedBytes?: number;
  readonly ramTotalBytes?: number;
  readonly ramAvailableBytes?: number;
}

export interface HostLoadSnapshot {
  readonly active: number;
  readonly suspended: number;
  readonly activeInteractive: number;
}

export interface HostAdmissionWork {
  readonly kind: string;
  readonly priority: number;
  readonly isResume: boolean;
}

export type HostAdmissionDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "host_memory_pressure";
      readonly tier: "warning" | "critical";
    };

export interface HostAdmissionTransition {
  readonly previousTier: HostMemoryPressureTier;
  readonly tier: HostMemoryPressureTier;
  readonly relaxed: boolean;
}

export interface HostAdmissionGate {
  effectiveTier(computerId: string, now?: number): HostMemoryPressureTier;
  stalenessExpiryAt(computerId: string, now?: number): number;
  canAdmit(
    computerId: string,
    work: HostAdmissionWork,
    load: HostLoadSnapshot,
    now?: number,
  ): HostAdmissionDecision;
}

export interface HostAdmissionOptions {
  readonly stalenessMs?: number;
  readonly warningMaxBackgroundInFlight?: number;
  readonly normalExitConsecutiveBeats?: number;
}

const GIB = 1024 ** 3;

export const DEFAULT_HOST_MEMORY_STALENESS_MS = 60_000;
export const HOST_SWAP_WARNING_BYTES = 4 * GIB;
export const HOST_SWAP_NORMAL_EXIT_BYTES = 3 * GIB;
export const HOST_SWAP_CRITICAL_BYTES = 8 * GIB;
export const HOST_SWAP_CRITICAL_EXIT_BYTES = 6 * GIB;
export const HOST_AVAIL_PCT_WARNING = 15;
export const HOST_AVAIL_PCT_NORMAL_EXIT = 20;
export const HOST_AVAIL_PCT_CRITICAL = 8;
export const HOST_AVAIL_PCT_CRITICAL_EXIT = 12;
export const DEFAULT_WARNING_MAX_BACKGROUND_IN_FLIGHT = 2;
export const DEFAULT_NORMAL_EXIT_CONSECUTIVE_BEATS = 2;

const TIER_RANK: Readonly<Record<HostMemoryPressureTier, number>> = {
  normal: 0,
  warning: 1,
  critical: 2,
};

interface HostMemoryState {
  tier: HostMemoryPressureTier;
  updatedAt: number;
  consecutiveNormalExitBeats: number;
  lastSample: HostMemoryHeartbeatSample;
}

/**
 * Classifies foreground interactive work (user chat, permission approvals, and
 * live voice) that must keep a guaranteed priority lane under host memory
 * pressure so user conversations never stall behind background work.
 */
export function isForegroundInteractiveWork(
  work: Pick<HostAdmissionWork, "kind" | "priority">,
): boolean {
  return (
    work.kind === "chat" ||
    work.kind === "approval" ||
    work.kind === "voice_live" ||
    work.kind === "voice_ask" ||
    work.kind === "meeting_notes" ||
    work.priority < INTERACTIVE_PRIORITY
  );
}

function computeAvailablePct(
  sample: HostMemoryHeartbeatSample,
): number | undefined {
  if (
    sample.ramTotalBytes === undefined ||
    sample.ramAvailableBytes === undefined ||
    !Number.isFinite(sample.ramTotalBytes) ||
    !Number.isFinite(sample.ramAvailableBytes) ||
    sample.ramTotalBytes <= 0
  ) {
    return undefined;
  }
  const pct = (sample.ramAvailableBytes / sample.ramTotalBytes) * 100;
  return Math.max(0, Math.min(100, pct));
}

function rawTierFromSample(
  sample: HostMemoryHeartbeatSample,
): HostMemoryPressureTier {
  const availPct = computeAvailablePct(sample);
  const swap =
    sample.swapUsedBytes !== undefined && Number.isFinite(sample.swapUsedBytes)
      ? Math.max(0, sample.swapUsedBytes)
      : undefined;

  if (
    sample.pressure === "critical" ||
    (swap !== undefined && swap >= HOST_SWAP_CRITICAL_BYTES) ||
    (availPct !== undefined && availPct < HOST_AVAIL_PCT_CRITICAL)
  ) {
    return "critical";
  }
  if (
    sample.pressure === "warning" ||
    (swap !== undefined && swap >= HOST_SWAP_WARNING_BYTES) ||
    (availPct !== undefined && availPct < HOST_AVAIL_PCT_WARNING)
  ) {
    return "warning";
  }
  return "normal";
}

function meetsNormalExitHysteresis(sample: HostMemoryHeartbeatSample): boolean {
  if (sample.pressure === "warning" || sample.pressure === "critical") {
    return false;
  }
  if (
    sample.swapUsedBytes !== undefined &&
    Number.isFinite(sample.swapUsedBytes) &&
    sample.swapUsedBytes >= HOST_SWAP_NORMAL_EXIT_BYTES
  ) {
    return false;
  }
  const availPct = computeAvailablePct(sample);
  if (availPct !== undefined && availPct < HOST_AVAIL_PCT_NORMAL_EXIT) {
    return false;
  }
  return true;
}

function meetsCriticalExitHysteresis(
  sample: HostMemoryHeartbeatSample,
): boolean {
  if (sample.pressure === "critical") {
    return false;
  }
  if (
    sample.swapUsedBytes !== undefined &&
    Number.isFinite(sample.swapUsedBytes) &&
    sample.swapUsedBytes >= HOST_SWAP_CRITICAL_EXIT_BYTES
  ) {
    return false;
  }
  const availPct = computeAvailablePct(sample);
  if (availPct !== undefined && availPct < HOST_AVAIL_PCT_CRITICAL_EXIT) {
    return false;
  }
  return true;
}

/**
 * Adaptive per-Computer host memory backpressure controller.
 *
 * - Normal pressure: completely pass-through with zero fixed concurrency cap.
 * - Warning pressure: blocks suspended waiting_background slots from admitting
 *   additional background tasks, caps total background in-flight work, and
 *   guarantees an independent foreground lane for chat / approval.
 * - Critical pressure: pauses all new background task admission while keeping
 *   running work intact and reserving at least 1 foreground interactive lane
 *   (plus unconditional approval / resume progress).
 */
export class HostAdmissionController implements HostAdmissionGate {
  readonly #hosts = new Map<string, HostMemoryState>();
  readonly #stalenessMs: number;
  readonly #warningMaxBackgroundInFlight: number;
  readonly #normalExitConsecutiveBeats: number;

  constructor(
    private readonly now: () => number = Date.now,
    options?: HostAdmissionOptions,
  ) {
    this.#stalenessMs = Math.max(
      1_000,
      options?.stalenessMs ?? DEFAULT_HOST_MEMORY_STALENESS_MS,
    );
    this.#warningMaxBackgroundInFlight = Math.max(
      1,
      options?.warningMaxBackgroundInFlight ??
        DEFAULT_WARNING_MAX_BACKGROUND_IN_FLIGHT,
    );
    this.#normalExitConsecutiveBeats = Math.max(
      1,
      options?.normalExitConsecutiveBeats ??
        DEFAULT_NORMAL_EXIT_CONSECUTIVE_BEATS,
    );
  }

  observeHeartbeat(
    computerId: string,
    sample: HostMemoryHeartbeatSample,
    now: number = this.now(),
  ): HostAdmissionTransition {
    const existing = this.#hosts.get(computerId);
    const previousTier =
      existing && now - existing.updatedAt <= this.#stalenessMs
        ? existing.tier
        : "normal";
    const raw = rawTierFromSample(sample);

    let nextTier: HostMemoryPressureTier = previousTier;
    let consecutiveNormal = existing?.consecutiveNormalExitBeats ?? 0;

    if (TIER_RANK[raw] >= TIER_RANK[previousTier]) {
      // Escalate immediately; keep pressure latched while raw stays at/above tier.
      nextTier = raw;
      consecutiveNormal = 0;
    } else if (previousTier === "critical") {
      if (meetsCriticalExitHysteresis(sample)) {
        nextTier = "warning";
        consecutiveNormal = meetsNormalExitHysteresis(sample) ? 1 : 0;
        if (
          consecutiveNormal >= this.#normalExitConsecutiveBeats &&
          meetsNormalExitHysteresis(sample)
        ) {
          nextTier = "normal";
          consecutiveNormal = 0;
        }
      } else {
        nextTier = "critical";
        consecutiveNormal = 0;
      }
    } else if (previousTier === "warning") {
      if (meetsNormalExitHysteresis(sample)) {
        consecutiveNormal += 1;
        if (consecutiveNormal >= this.#normalExitConsecutiveBeats) {
          nextTier = "normal";
          consecutiveNormal = 0;
        } else {
          nextTier = "warning";
        }
      } else {
        nextTier = "warning";
        consecutiveNormal = 0;
      }
    }

    this.#hosts.set(computerId, {
      tier: nextTier,
      updatedAt: now,
      consecutiveNormalExitBeats: consecutiveNormal,
      lastSample: sample,
    });

    return {
      previousTier,
      tier: nextTier,
      relaxed: TIER_RANK[nextTier] < TIER_RANK[previousTier],
    };
  }

  clearComputer(computerId: string): void {
    this.#hosts.delete(computerId);
  }

  effectiveTier(
    computerId: string,
    now: number = this.now(),
  ): HostMemoryPressureTier {
    const state = this.#hosts.get(computerId);
    if (!state) return "normal";
    if (now - state.updatedAt > this.#stalenessMs) {
      this.#hosts.delete(computerId);
      return "normal";
    }
    return state.tier;
  }

  stalenessExpiryAt(computerId: string, now: number = this.now()): number {
    const state = this.#hosts.get(computerId);
    if (!state || state.tier === "normal") return Infinity;
    if (now - state.updatedAt > this.#stalenessMs) {
      this.#hosts.delete(computerId);
      return Infinity;
    }
    return state.updatedAt + this.#stalenessMs + 1;
  }

  canAdmit(
    computerId: string,
    work: HostAdmissionWork,
    load: HostLoadSnapshot,
    now: number = this.now(),
  ): HostAdmissionDecision {
    const tier = this.effectiveTier(computerId, now);
    if (tier === "normal") {
      return { allowed: true };
    }

    // Resuming a suspended Operation and answering permission approvals must
    // always pass to guarantee forward progress and prevent deadlocks.
    if (work.isResume || work.kind === "approval") {
      return { allowed: true };
    }

    const interactive = isForegroundInteractiveWork(work);

    if (tier === "warning") {
      if (interactive) {
        return { allowed: true };
      }
      // Under warning pressure, suspended waiting_background Operations no
      // longer free capacity for new background tasks, and total in-flight
      // work is gently throttled so memory pressure can subside smoothly.
      const totalInFlight = load.active + load.suspended;
      if (
        load.suspended > 0 ||
        totalInFlight >= this.#warningMaxBackgroundInFlight
      ) {
        return {
          allowed: false,
          reason: "host_memory_pressure",
          tier: "warning",
        };
      }
      return { allowed: true };
    }

    // Critical pressure: reserve 1 guaranteed foreground interactive lane and
    // pause all new background task admissions until pressure relaxes.
    if (interactive && load.activeInteractive < 1) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: "host_memory_pressure",
      tier: "critical",
    };
  }
}
