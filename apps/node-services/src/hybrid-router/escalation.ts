import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  isRoutingTier,
  sanitizeLogIdentifier,
  type EscalationDecision,
  type EscalationReason,
  type LocalAttemptOutcome,
  type TaskRoutingPolicy,
} from "./types.js";

export interface EscalationTrackerOptions {
  readonly logger?: JsonLogger;
  /** Maximum tracked request keys before oldest entries are evicted (default 1,000). */
  readonly maxTrackedRequests?: number;
  /** Retention TTL for tracked request keys in ms (default 1 hour). */
  readonly entryTtlMs?: number;
  readonly nowMs?: () => number;
}

export interface EscalationEvaluateOptions {
  /** Whether the Privacy Airlock is currently active and available for cloud hops (default true). */
  readonly privacyAirlockAvailable?: boolean;
}

export interface EscalationRequestState {
  readonly attemptNumber: number;
  readonly consecutiveToolErrors: number;
  readonly schemaFailures: number;
  readonly lastLatencyMs: number;
}

interface MutableRequestState {
  attemptNumber: number;
  consecutiveToolErrors: number;
  schemaFailures: number;
  lastLatencyMs: number;
  touchedAtMs: number;
}

const DEFAULT_MAX_TRACKED_REQUESTS = 1_000;
const MAX_TRACKED_REQUESTS_CAP = 10_000;
const DEFAULT_ENTRY_TTL_MS = 60 * 60 * 1000;

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Tracks local-first execution attempts and decides when a request should retry
 * locally or escalate to cloud (always failing closed if Privacy Airlock is
 * required but disabled, or if policy tier is local_only / unrecognized).
 */
export class EscalationTracker {
  readonly #states = new Map<string, MutableRequestState>();
  readonly #logger: JsonLogger;
  readonly #maxTracked: number;
  readonly #entryTtlMs: number;
  readonly #nowMs: () => number;

  constructor(options: EscalationTrackerOptions = {}) {
    this.#logger =
      options.logger ?? createJsonLogger({ service: "hybrid-router" });
    this.#maxTracked = clampFiniteInt(
      options.maxTrackedRequests,
      DEFAULT_MAX_TRACKED_REQUESTS,
      1,
      MAX_TRACKED_REQUESTS_CAP,
    );
    this.#entryTtlMs = clampFiniteInt(
      options.entryTtlMs,
      DEFAULT_ENTRY_TTL_MS,
      1_000,
      24 * 60 * 60 * 1000,
    );
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Evaluates one local model attempt and returns a structured escalation verdict. */
  evaluateAttempt(
    requestKey: string,
    policy: TaskRoutingPolicy,
    outcome: LocalAttemptOutcome,
    options?: EscalationEvaluateOptions,
  ): EscalationDecision {
    const safeKey = sanitizeLogIdentifier(requestKey, 128) || "unknown_request";
    const state = this.#getOrCreate(safeKey);
    state.attemptNumber += 1;

    const latencyExceededByInfinity =
      outcome.latencyMs === Number.POSITIVE_INFINITY;
    state.lastLatencyMs = Number.isFinite(outcome.latencyMs)
      ? Math.max(0, outcome.latencyMs)
      : 0;

    if (outcome.toolErrorOccurred === true) {
      state.consecutiveToolErrors += 1;
    } else if (outcome.toolErrorOccurred === false) {
      state.consecutiveToolErrors = 0;
    }

    if (outcome.schemaValid === false) {
      state.schemaFailures += 1;
    } else if (outcome.schemaValid === true) {
      state.schemaFailures = 0;
    }

    const reasons: EscalationReason[] = [];

    if (
      typeof outcome.localErrorCode === "string" &&
      outcome.localErrorCode.trim().length > 0
    ) {
      reasons.push("local_unavailable");
    }

    // Fail closed if confidence is explicitly supplied as non-finite (e.g. NaN).
    if (
      outcome.lowConfidenceMarker === true ||
      (outcome.confidence !== undefined &&
        (typeof outcome.confidence !== "number" ||
          !Number.isFinite(outcome.confidence) ||
          outcome.confidence < policy.minConfidence))
    ) {
      reasons.push("low_confidence");
    }

    const schemaExhausted =
      outcome.schemaValid === false &&
      state.schemaFailures > policy.maxSchemaRetries;
    if (schemaExhausted) {
      reasons.push("schema_validation_failed");
    }

    if (
      Number.isFinite(policy.maxConsecutiveToolErrors) &&
      policy.maxConsecutiveToolErrors > 0 &&
      state.consecutiveToolErrors >= policy.maxConsecutiveToolErrors
    ) {
      reasons.push("consecutive_tool_errors");
    }

    if (
      latencyExceededByInfinity ||
      (Number.isFinite(policy.latencyBudgetMs) &&
        policy.latencyBudgetMs > 0 &&
        state.lastLatencyMs > policy.latencyBudgetMs)
    ) {
      reasons.push("latency_budget_exceeded");
    }

    const canRetrySchemaLocally =
      outcome.schemaValid === false &&
      state.schemaFailures <= policy.maxSchemaRetries &&
      reasons.length === 0;

    // local_only (and any unknown tier) must fail closed and never leak to cloud.
    if (!isRoutingTier(policy.tier) || policy.tier === "local_only") {
      if (reasons.length > 0) {
        this.#logger.log("warn", "hybrid_router.local_only_no_escalation", {
          request_key: safeKey,
          task_kind: policy.taskKind,
          attempt: state.attemptNumber,
          reasons,
          latency_ms: state.lastLatencyMs,
        });
      }
      return {
        escalate: false,
        target: "local",
        usePrivacyAirlock: false,
        reasons,
        attemptNumber: state.attemptNumber,
        consecutiveToolErrors: state.consecutiveToolErrors,
        schemaFailures: state.schemaFailures,
        shouldRetryLocal: canRetrySchemaLocally,
        summary:
          reasons.length > 0
            ? `local_only_retained:${reasons.join(",")}`
            : canRetrySchemaLocally
              ? "local_schema_retry"
              : "local_accepted",
      };
    }

    if (reasons.length > 0) {
      const requireAirlock =
        policy.tier === "cloud_with_airlock" ||
        policy.requirePrivacyAirlockOnCloud !== false;
      const airlockAvailable = options?.privacyAirlockAvailable !== false;

      if (requireAirlock && !airlockAvailable) {
        this.#logger.log(
          "warn",
          "hybrid_router.escalation_blocked_airlock_disabled",
          {
            request_key: safeKey,
            task_kind: policy.taskKind,
            attempt: state.attemptNumber,
            reasons,
          },
        );
        return {
          escalate: false,
          target: "local",
          usePrivacyAirlock: false,
          reasons,
          attemptNumber: state.attemptNumber,
          consecutiveToolErrors: state.consecutiveToolErrors,
          schemaFailures: state.schemaFailures,
          shouldRetryLocal: false,
          summary: `escalation_blocked_airlock_disabled:${reasons.join(",")}`,
        };
      }

      const usePrivacyAirlock = requireAirlock;
      this.#logger.log("info", "hybrid_router.escalated", {
        request_key: safeKey,
        task_kind: policy.taskKind,
        attempt: state.attemptNumber,
        reasons,
        consecutive_tool_errors: state.consecutiveToolErrors,
        schema_failures: state.schemaFailures,
        latency_ms: state.lastLatencyMs,
        use_privacy_airlock: usePrivacyAirlock,
      });
      return {
        escalate: true,
        target: "cloud",
        usePrivacyAirlock,
        reasons,
        attemptNumber: state.attemptNumber,
        consecutiveToolErrors: state.consecutiveToolErrors,
        schemaFailures: state.schemaFailures,
        shouldRetryLocal: false,
        summary: `escalated_to_cloud:${reasons.join(",")}`,
      };
    }

    return {
      escalate: false,
      target: "local",
      usePrivacyAirlock: false,
      reasons: [],
      attemptNumber: state.attemptNumber,
      consecutiveToolErrors: state.consecutiveToolErrors,
      schemaFailures: state.schemaFailures,
      shouldRetryLocal: canRetrySchemaLocally,
      summary: canRetrySchemaLocally ? "local_schema_retry" : "local_accepted",
    };
  }

  /** Returns a read-only snapshot of tracked escalation counters for requestKey. */
  getState(requestKey: string): EscalationRequestState | undefined {
    const safeKey = sanitizeLogIdentifier(requestKey, 128) || "unknown_request";
    const now = this.#nowMs();
    this.#pruneExpired(now);
    const state = this.#states.get(safeKey);
    if (!state) return undefined;
    return {
      attemptNumber: state.attemptNumber,
      consecutiveToolErrors: state.consecutiveToolErrors,
      schemaFailures: state.schemaFailures,
      lastLatencyMs: state.lastLatencyMs,
    };
  }

  /** Clears tracked state once a request finishes or cancels. */
  clear(requestKey: string): void {
    const safeKey = sanitizeLogIdentifier(requestKey, 128) || "unknown_request";
    this.#states.delete(safeKey);
  }

  #pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.#states.entries()) {
      if (nowMs - entry.touchedAtMs > this.#entryTtlMs) {
        this.#states.delete(key);
      }
    }
  }

  #getOrCreate(requestKey: string): MutableRequestState {
    const now = this.#nowMs();
    this.#pruneExpired(now);
    const existing = this.#states.get(requestKey);
    if (existing) {
      // Refresh LRU insertion order.
      existing.touchedAtMs = now;
      this.#states.delete(requestKey);
      this.#states.set(requestKey, existing);
      return existing;
    }
    while (this.#states.size >= this.#maxTracked) {
      const oldestKey = this.#states.keys().next().value;
      if (oldestKey === undefined) break;
      this.#states.delete(oldestKey);
    }
    const created: MutableRequestState = {
      attemptNumber: 0,
      consecutiveToolErrors: 0,
      schemaFailures: 0,
      lastLatencyMs: 0,
      touchedAtMs: now,
    };
    this.#states.set(requestKey, created);
    return created;
  }
}

export function createEscalationTracker(
  options: EscalationTrackerOptions = {},
): EscalationTracker {
  return new EscalationTracker(options);
}
