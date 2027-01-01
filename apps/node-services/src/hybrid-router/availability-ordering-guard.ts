import { saturatingAddSafeInt } from "./hardening-lingerx.js";

export const AVAILABILITY_EVENT_KINDS = [
  "memory_arbiter_yield",
  "memory_arbiter_resume",
  "availability_sync",
] as const;

export type AvailabilityEventKind = (typeof AVAILABILITY_EVENT_KINDS)[number];

export const PRIVACY_AIRLOCK_ROUTING_MODES = [
  "off",
  "standard",
  "strict",
] as const;

export type PrivacyAirlockRoutingMode =
  (typeof PRIVACY_AIRLOCK_ROUTING_MODES)[number];

export interface LocalRuntimeAvailabilityPatch {
  readonly localModelAvailable?: boolean;
  readonly memoryArbiterYielded?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
  readonly airGapped?: boolean;
  readonly activeLocalModelId?: string | null;
  readonly activeLocalModelBytes?: number | null;
}

export interface AvailabilityPushEventInput {
  readonly kind?: AvailabilityEventKind;
  readonly memoryArbiterYielded?: boolean;
  readonly localModelAvailable?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
  readonly airGapped?: boolean;
  readonly activeLocalModelId?: string | null;
  readonly activeLocalModelBytes?: number | null;
  readonly eventSeq?: number;
  readonly updatedAtMs?: number;
  readonly generation?: number;
  readonly ttlMs?: number;
  readonly reason?: string;
}

export interface ValidatedAvailabilityPushEvent extends AvailabilityPushEventInput {
  readonly kind: AvailabilityEventKind;
}

export type AvailabilityStaleReason =
  | "stale_generation"
  | "stale_event_seq"
  | "stale_timestamp"
  | "unsequenced_event"
  | "future_timestamp"
  | "generation_out_of_range"
  | "event_seq_out_of_range";

export const DEFAULT_YIELD_LEASE_TTL_MS = 30_000;
export const MIN_YIELD_LEASE_TTL_MS = 50;
export const MAX_YIELD_LEASE_TTL_MS = 300_000;
export const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Hard ceilings strictly below `Number.MAX_SAFE_INTEGER` and bounded per-step
 * forward jump caps so a single untrusted or malformed event cannot latch the
 * ordering cursors high enough to lock out subsequent legitimate events.
 */
export const MAX_AVAILABILITY_GENERATION = 1_000_000_000;
export const MAX_AVAILABILITY_EVENT_SEQ = 1_000_000_000;
export const MAX_AVAILABILITY_GENERATION_JUMP = 1_024;
export const MAX_AVAILABILITY_EVENT_SEQ_JUMP = 10_000;

export interface AvailabilityOrderingSnapshot {
  readonly generation: number;
  readonly arbiterGeneration: number;
  readonly localModelGeneration: number;
  readonly pushedGeneration: number | null;
  readonly lastEventSeq: number | null;
  readonly lastEventUpdatedAtMs: number | null;
  readonly yieldLeaseExpiresAtMs: number | null;
}

export interface AvailabilityOrderingGuardOptions {
  readonly defaultYieldLeaseTtlMs?: number;
  readonly monotonicNow?: () => number;
}

export interface EvaluatePollParams {
  readonly pollStartedArbiterGeneration: number;
  readonly pollStartedLocalGeneration: number;
  readonly pollStartedAtMs: number;
  readonly nowMs: number;
  readonly pollStartedMonotonicMs?: number;
  readonly monotonicNowMs?: number;
  readonly currentMemoryArbiterYielded: boolean;
  readonly probedLocalModelAvailable: boolean;
  readonly probedMemoryArbiterYielded?: boolean;
}

export interface EvaluatePollResult {
  readonly allowLocalModelUpdate: boolean;
  readonly nextMemoryArbiterYielded?: boolean;
}

function clampNonNegSafeInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
  }
  return fallback;
}

function clampNonNegFinite(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, value);
  }
  return undefined;
}

/**
 * Monotonic ordering and yield-lease guard preventing out-of-order push events,
 * counter-poisoning jumps, wall-clock rollbacks, or older in-flight polls from
 * clobbering or stalling MemoryArbiter transitions.
 */
export class AvailabilityOrderingGuard {
  readonly #defaultYieldLeaseTtlMs: number;
  readonly #monotonicNow: () => number;
  readonly #hasExplicitMonotonicClock: boolean;
  #generation = 0;
  #arbiterGeneration = 0;
  #localModelGeneration = 0;
  #pushedGeneration: number | null = null;
  #lastEventSeq: number | null = null;
  #hasExplicitTimestamp = false;
  #lastEventUpdatedAtMs: number | null = null;
  #lastArbiterEventReceivedAtMs: number | null = null;
  #lastArbiterEventMonoMs: number | null = null;
  #yieldLeaseStartedWallMs: number | null = null;
  #yieldLeaseExpiresAtMs: number | null = null;
  #yieldLeaseExpiresMonoMs: number | null = null;
  #lastMonotonicNowMs = 0;

  constructor(
    defaultYieldLeaseTtlMsOrOptions:
      | number
      | AvailabilityOrderingGuardOptions = DEFAULT_YIELD_LEASE_TTL_MS,
  ) {
    const rawTtl =
      typeof defaultYieldLeaseTtlMsOrOptions === "number"
        ? defaultYieldLeaseTtlMsOrOptions
        : (defaultYieldLeaseTtlMsOrOptions.defaultYieldLeaseTtlMs ??
          DEFAULT_YIELD_LEASE_TTL_MS);
    this.#defaultYieldLeaseTtlMs =
      Number.isSafeInteger(rawTtl) && rawTtl >= MIN_YIELD_LEASE_TTL_MS
        ? Math.min(MAX_YIELD_LEASE_TTL_MS, rawTtl)
        : DEFAULT_YIELD_LEASE_TTL_MS;
    const explicitMono =
      typeof defaultYieldLeaseTtlMsOrOptions === "object"
        ? defaultYieldLeaseTtlMsOrOptions.monotonicNow
        : undefined;
    this.#hasExplicitMonotonicClock = typeof explicitMono === "function";
    this.#monotonicNow = explicitMono ?? (() => performance.now());
  }

  #readMonotonicNowMs(overrideMs?: number): number {
    const raw =
      overrideMs !== undefined
        ? clampNonNegFinite(overrideMs)
        : clampNonNegFinite(this.#monotonicNow());
    const candidate = raw ?? performance.now();
    if (candidate > this.#lastMonotonicNowMs) {
      this.#lastMonotonicNowMs = candidate;
    }
    return this.#lastMonotonicNowMs;
  }

  #clearYieldLease(): void {
    this.#yieldLeaseStartedWallMs = null;
    this.#yieldLeaseExpiresAtMs = null;
    this.#yieldLeaseExpiresMonoMs = null;
  }

  #armYieldLease(wallNowMs: number, monoNowMs: number, ttlMs: number): void {
    this.#yieldLeaseStartedWallMs = wallNowMs;
    this.#yieldLeaseExpiresAtMs = saturatingAddSafeInt(wallNowMs, ttlMs);
    this.#yieldLeaseExpiresMonoMs = monoNowMs + ttlMs;
  }

  getSnapshot(): AvailabilityOrderingSnapshot {
    return {
      generation: this.#generation,
      arbiterGeneration: this.#arbiterGeneration,
      localModelGeneration: this.#localModelGeneration,
      pushedGeneration: this.#pushedGeneration,
      lastEventSeq: this.#lastEventSeq,
      lastEventUpdatedAtMs: this.#lastEventUpdatedAtMs,
      yieldLeaseExpiresAtMs: this.#yieldLeaseExpiresAtMs,
    };
  }

  recordDirectUpdate(patch: LocalRuntimeAvailabilityPatch): void {
    this.#generation += 1;
    if (patch.memoryArbiterYielded !== undefined) {
      this.#arbiterGeneration += 1;
      this.#clearYieldLease();
    }
    if (
      patch.localModelAvailable !== undefined ||
      patch.activeLocalModelId !== undefined ||
      patch.activeLocalModelBytes !== undefined
    ) {
      this.#localModelGeneration += 1;
    }
  }

  acceptEvent(
    event: ValidatedAvailabilityPushEvent,
    nowMs: number,
    monotonicNowMs?: number,
  ):
    | { readonly accept: true }
    | {
        readonly accept: false;
        readonly staleReason: AvailabilityStaleReason;
      } {
    const safeNowMs = clampNonNegSafeInt(nowMs, Date.now());
    const safeMonoNowMs = this.#readMonotonicNowMs(monotonicNowMs);
    const maxAllowedUpdatedAtMs = saturatingAddSafeInt(
      safeNowMs,
      MAX_FUTURE_CLOCK_SKEW_MS,
    );

    if (event.generation !== undefined) {
      if (
        typeof event.generation !== "number" ||
        !Number.isSafeInteger(event.generation) ||
        event.generation < 0
      ) {
        return { accept: false, staleReason: "stale_generation" };
      }
      if (event.generation > MAX_AVAILABILITY_GENERATION) {
        return { accept: false, staleReason: "generation_out_of_range" };
      }
    }
    if (event.eventSeq !== undefined) {
      if (
        typeof event.eventSeq !== "number" ||
        !Number.isSafeInteger(event.eventSeq) ||
        event.eventSeq < 0
      ) {
        return { accept: false, staleReason: "stale_event_seq" };
      }
      if (event.eventSeq > MAX_AVAILABILITY_EVENT_SEQ) {
        return { accept: false, staleReason: "event_seq_out_of_range" };
      }
    }

    if (this.#pushedGeneration !== null) {
      if (event.generation === undefined) {
        return { accept: false, staleReason: "unsequenced_event" };
      }
      if (event.generation < this.#pushedGeneration) {
        return { accept: false, staleReason: "stale_generation" };
      }
      if (
        event.generation - this.#pushedGeneration >
        MAX_AVAILABILITY_GENERATION_JUMP
      ) {
        return { accept: false, staleReason: "generation_out_of_range" };
      }
    }

    if (event.updatedAtMs !== undefined) {
      if (
        typeof event.updatedAtMs !== "number" ||
        Number.isNaN(event.updatedAtMs) ||
        event.updatedAtMs < 0
      ) {
        return { accept: false, staleReason: "stale_timestamp" };
      }
      if (
        !Number.isSafeInteger(event.updatedAtMs) ||
        event.updatedAtMs > maxAllowedUpdatedAtMs
      ) {
        return { accept: false, staleReason: "future_timestamp" };
      }
    }

    const restartedEpoch =
      event.generation !== undefined &&
      (this.#pushedGeneration === null ||
        event.generation > this.#pushedGeneration);

    if (restartedEpoch) {
      if (this.#lastEventSeq !== null && event.eventSeq === undefined) {
        return { accept: false, staleReason: "unsequenced_event" };
      }
      if (
        (this.#pushedGeneration !== null || this.#hasExplicitTimestamp) &&
        event.eventSeq === undefined &&
        event.updatedAtMs === undefined
      ) {
        return { accept: false, staleReason: "unsequenced_event" };
      }
      if (
        this.#lastEventSeq !== null &&
        event.eventSeq !== undefined &&
        event.eventSeq > this.#lastEventSeq &&
        event.eventSeq - this.#lastEventSeq > MAX_AVAILABILITY_EVENT_SEQ_JUMP
      ) {
        return { accept: false, staleReason: "event_seq_out_of_range" };
      }
    } else {
      if (event.eventSeq !== undefined) {
        if (this.#lastEventSeq !== null) {
          if (event.eventSeq <= this.#lastEventSeq) {
            return { accept: false, staleReason: "stale_event_seq" };
          }
          if (
            event.eventSeq - this.#lastEventSeq >
            MAX_AVAILABILITY_EVENT_SEQ_JUMP
          ) {
            return { accept: false, staleReason: "event_seq_out_of_range" };
          }
        }
      } else {
        if (
          event.updatedAtMs !== undefined &&
          this.#lastEventUpdatedAtMs !== null &&
          event.updatedAtMs < this.#lastEventUpdatedAtMs
        ) {
          return { accept: false, staleReason: "stale_timestamp" };
        }
        if (this.#lastEventSeq !== null) {
          return { accept: false, staleReason: "unsequenced_event" };
        }
        if (
          event.updatedAtMs === undefined &&
          (this.#pushedGeneration !== null || this.#hasExplicitTimestamp)
        ) {
          return { accept: false, staleReason: "unsequenced_event" };
        }
      }
    }

    this.#generation += 1;
    if (event.memoryArbiterYielded !== undefined) {
      this.#arbiterGeneration += 1;
      this.#lastArbiterEventReceivedAtMs = safeNowMs;
      this.#lastArbiterEventMonoMs = safeMonoNowMs;
    }
    if (
      event.localModelAvailable !== undefined ||
      event.activeLocalModelId !== undefined ||
      event.activeLocalModelBytes !== undefined
    ) {
      this.#localModelGeneration += 1;
    }
    if (event.generation !== undefined) {
      this.#pushedGeneration = event.generation;
    }
    if (restartedEpoch) {
      this.#lastEventSeq = event.eventSeq ?? null;
      this.#hasExplicitTimestamp = event.updatedAtMs !== undefined;
      this.#lastEventUpdatedAtMs = event.updatedAtMs ?? safeNowMs;
    } else {
      if (event.eventSeq !== undefined) {
        this.#lastEventSeq = event.eventSeq;
      }
      if (event.updatedAtMs !== undefined) {
        this.#hasExplicitTimestamp = true;
      }
      this.#lastEventUpdatedAtMs = Math.max(
        this.#lastEventUpdatedAtMs ?? 0,
        event.updatedAtMs ?? safeNowMs,
      );
    }

    if (event.memoryArbiterYielded === true) {
      const effectiveTtlMs =
        typeof event.ttlMs === "number" &&
        Number.isFinite(event.ttlMs) &&
        event.ttlMs >= MIN_YIELD_LEASE_TTL_MS
          ? Math.min(MAX_YIELD_LEASE_TTL_MS, Math.trunc(event.ttlMs))
          : this.#defaultYieldLeaseTtlMs;
      this.#armYieldLease(safeNowMs, safeMonoNowMs, effectiveTtlMs);
    } else if (event.memoryArbiterYielded === false) {
      this.#clearYieldLease();
    }
    return { accept: true };
  }

  evaluatePoll(params: EvaluatePollParams): EvaluatePollResult {
    const safePollNowMs = clampNonNegSafeInt(params.nowMs, Date.now());
    const safePollStartedAtMs = clampNonNegSafeInt(params.pollStartedAtMs, 0);
    const safeMonoNowMs = this.#readMonotonicNowMs(params.monotonicNowMs);
    const safePollStartedMonoMs = clampNonNegFinite(
      params.pollStartedMonotonicMs,
    );
    const allowLocalModelUpdate =
      params.pollStartedLocalGeneration === this.#localModelGeneration;

    const arbiterChangedMidPoll =
      params.pollStartedArbiterGeneration < this.#arbiterGeneration ||
      (safePollStartedMonoMs !== undefined &&
        this.#lastArbiterEventMonoMs !== null &&
        safePollStartedMonoMs < this.#lastArbiterEventMonoMs) ||
      (safePollStartedMonoMs === undefined &&
        this.#lastArbiterEventReceivedAtMs !== null &&
        safePollStartedAtMs < this.#lastArbiterEventReceivedAtMs &&
        safePollNowMs >= this.#lastArbiterEventReceivedAtMs);
    if (arbiterChangedMidPoll) {
      return { allowLocalModelUpdate };
    }

    const leaseActive = this.#isYieldLeaseActive(
      safePollNowMs,
      safeMonoNowMs,
      params.monotonicNowMs !== undefined,
    );
    if (params.currentMemoryArbiterYielded) {
      if (leaseActive || params.probedMemoryArbiterYielded === true) {
        return { allowLocalModelUpdate };
      }
      if (
        params.probedMemoryArbiterYielded === false ||
        params.probedLocalModelAvailable
      ) {
        this.#clearYieldLease();
        this.#arbiterGeneration += 1;
        return { allowLocalModelUpdate, nextMemoryArbiterYielded: false };
      }
      return { allowLocalModelUpdate };
    }
    if (params.probedMemoryArbiterYielded === true) {
      this.#armYieldLease(
        safePollNowMs,
        safeMonoNowMs,
        this.#defaultYieldLeaseTtlMs,
      );
      this.#arbiterGeneration += 1;
      return { allowLocalModelUpdate, nextMemoryArbiterYielded: true };
    }
    return { allowLocalModelUpdate };
  }

  #isYieldLeaseActive(
    safePollNowMs: number,
    safeMonoNowMs: number,
    hasMonotonicOverride: boolean,
  ): boolean {
    if (
      this.#yieldLeaseExpiresAtMs === null &&
      this.#yieldLeaseExpiresMonoMs === null
    ) {
      return false;
    }
    if (this.#hasExplicitMonotonicClock || hasMonotonicOverride) {
      return (
        this.#yieldLeaseExpiresMonoMs !== null &&
        safeMonoNowMs < this.#yieldLeaseExpiresMonoMs
      );
    }
    if (
      this.#yieldLeaseExpiresMonoMs !== null &&
      safeMonoNowMs >= this.#yieldLeaseExpiresMonoMs
    ) {
      return false;
    }
    // Without an authoritative monotonic clock, a wall-clock rollback makes
    // elapsed time indeterminate; fail open to live probe state rather than
    // stalling expiration for the entire rollback delta plus ttlMs.
    if (
      this.#yieldLeaseStartedWallMs !== null &&
      safePollNowMs < this.#yieldLeaseStartedWallMs
    ) {
      return false;
    }
    return (
      this.#yieldLeaseExpiresAtMs !== null &&
      safePollNowMs < this.#yieldLeaseExpiresAtMs
    );
  }
}
