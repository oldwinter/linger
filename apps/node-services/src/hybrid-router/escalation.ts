import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import type {
  EscalationDecision,
  EscalationReason,
  LocalAttemptOutcome,
  TaskRoutingPolicy,
} from "./types.js";

export interface EscalationTrackerOptions {
  readonly logger?: JsonLogger;
  /** Maximum tracked request keys before oldest entries are evicted. */
  readonly maxTrackedRequests?: number;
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
}

const DEFAULT_MAX_TRACKED_REQUESTS = 1_000;

/**
 * Tracks local-first execution attempts and decides when a request should retry
 * locally or escalate to cloud (always routed through the Privacy Airlock).
 */
export class EscalationTracker {
  readonly #states = new Map<string, MutableRequestState>();
  readonly #logger: JsonLogger;
  readonly #maxTracked: number;

  constructor(options: EscalationTrackerOptions = {}) {
    this.#logger =
      options.logger ?? createJsonLogger({ service: "hybrid-router" });
    this.#maxTracked = Math.max(
      1,
      options.maxTrackedRequests ?? DEFAULT_MAX_TRACKED_REQUESTS,
    );
  }

  /** Evaluates one local model attempt and returns a structured escalation verdict. */
  evaluateAttempt(
    requestKey: string,
    policy: TaskRoutingPolicy,
    outcome: LocalAttemptOutcome,
  ): EscalationDecision {
    const state = this.#getOrCreate(requestKey);
    state.attemptNumber += 1;
    state.lastLatencyMs = Math.max(0, outcome.latencyMs);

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

    if (outcome.localErrorCode && outcome.localErrorCode.trim().length > 0) {
      reasons.push("local_unavailable");
    }

    if (
      outcome.lowConfidenceMarker === true ||
      (typeof outcome.confidence === "number" &&
        Number.isFinite(outcome.confidence) &&
        outcome.confidence < policy.minConfidence)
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
      policy.maxConsecutiveToolErrors > 0 &&
      state.consecutiveToolErrors >= policy.maxConsecutiveToolErrors
    ) {
      reasons.push("consecutive_tool_errors");
    }

    if (
      policy.latencyBudgetMs > 0 &&
      state.lastLatencyMs > policy.latencyBudgetMs
    ) {
      reasons.push("latency_budget_exceeded");
    }

    const canRetrySchemaLocally =
      outcome.schemaValid === false &&
      state.schemaFailures <= policy.maxSchemaRetries &&
      reasons.length === 0;

    // local_only workloads must never silently leak to cloud.
    if (policy.tier === "local_only") {
      if (reasons.length > 0) {
        this.#logger.log("warn", "hybrid_router.local_only_no_escalation", {
          request_key: requestKey,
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
      const usePrivacyAirlock = policy.requirePrivacyAirlockOnCloud !== false;
      this.#logger.log("info", "hybrid_router.escalated", {
        request_key: requestKey,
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
    const state = this.#states.get(requestKey);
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
    this.#states.delete(requestKey);
  }

  #getOrCreate(requestKey: string): MutableRequestState {
    const existing = this.#states.get(requestKey);
    if (existing) {
      return existing;
    }
    if (this.#states.size >= this.#maxTracked) {
      const oldestKey = this.#states.keys().next().value;
      if (oldestKey !== undefined) {
        this.#states.delete(oldestKey);
      }
    }
    const created: MutableRequestState = {
      attemptNumber: 0,
      consecutiveToolErrors: 0,
      schemaFailures: 0,
      lastLatencyMs: 0,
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
