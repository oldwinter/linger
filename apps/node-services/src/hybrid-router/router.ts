import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  COMPACTION_PRIORITY,
  modelCallPolicies,
  RECORDING_PRIORITY,
  runPriorities,
  RunPriority,
} from "../model-tasks.js";
import {
  createEscalationTracker,
  type EscalationTracker,
} from "./escalation.js";
import {
  HYBRID_TASK_KINDS,
  isHybridTaskKind,
  isRoutingTier,
  sanitizeLogIdentifier,
  type EscalationDecision,
  type HybridRouterConfig,
  type HybridTaskKind,
  type HybridTaskResolutionInput,
  type LocalAttemptOutcome,
  type RouteDecision,
  type RouteRequest,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
} from "./types.js";

/** Default task-granularity policy matrix tuned for Linger's local-first workloads. */
export const DEFAULT_ROUTING_POLICIES: Readonly<
  Record<HybridTaskKind, TaskRoutingPolicy>
> = {
  background_memory: {
    taskKind: "background_memory",
    tier: "local_only",
    latencyBudgetMs: 120_000,
    minConfidence: 0.55,
    maxConsecutiveToolErrors: 3,
    maxSchemaRetries: 2,
    requirePrivacyAirlockOnCloud: true,
  },
  wiki_refresh: {
    taskKind: "wiki_refresh",
    tier: "local_only",
    latencyBudgetMs: 180_000,
    minConfidence: 0.55,
    maxConsecutiveToolErrors: 3,
    maxSchemaRetries: 2,
    requirePrivacyAirlockOnCloud: true,
  },
  proactive_shadow: {
    taskKind: "proactive_shadow",
    tier: "local_only",
    latencyBudgetMs: 60_000,
    minConfidence: 0.6,
    maxConsecutiveToolErrors: 2,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
  title_generation: {
    taskKind: "title_generation",
    tier: "local_only",
    latencyBudgetMs: 8_000,
    minConfidence: 0.5,
    maxConsecutiveToolErrors: 1,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
  meeting_notes: {
    taskKind: "meeting_notes",
    tier: "local_first_escalate",
    latencyBudgetMs: 30_000,
    minConfidence: 0.72,
    maxConsecutiveToolErrors: 2,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
  tool_review: {
    taskKind: "tool_review",
    tier: "local_first_escalate",
    latencyBudgetMs: 8_000,
    minConfidence: 0.8,
    maxConsecutiveToolErrors: 1,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
  interactive_chat: {
    taskKind: "interactive_chat",
    tier: "local_first_escalate",
    latencyBudgetMs: 15_000,
    minConfidence: 0.7,
    maxConsecutiveToolErrors: 2,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
  task_delegation: {
    taskKind: "task_delegation",
    tier: "cloud_with_airlock",
    latencyBudgetMs: 45_000,
    minConfidence: 0.75,
    maxConsecutiveToolErrors: 2,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
  deep_coding: {
    taskKind: "deep_coding",
    tier: "cloud_with_airlock",
    latencyBudgetMs: 60_000,
    minConfidence: 0.8,
    maxConsecutiveToolErrors: 2,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: true,
  },
};

export interface HybridTaskRouterOptions {
  readonly policies?: Partial<
    Readonly<Record<HybridTaskKind, Partial<TaskRoutingPolicy>>>
  >;
  readonly localModelAvailable?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly defaultCloudReferenceModel?: string;
  readonly escalationTracker?: EscalationTracker;
  readonly logger?: JsonLogger;
}

const MAX_LATENCY_BUDGET_MS = 3_600_000;
const MAX_RETRY_OR_ERROR_THRESHOLD = 100;

/**
 * Maps Linger's native ModelCallKind / RunKind identifiers into the corresponding
 * HybridTaskKind used by the task-granularity policy matrix.
 */
export function resolveHybridTaskKind(
  input: HybridTaskResolutionInput,
): HybridTaskKind {
  if (input.isTitleGeneration) {
    return "title_generation";
  }
  if (input.isDeepCoding) {
    return "deep_coding";
  }
  if (input.modelCallKind) {
    switch (input.modelCallKind) {
      case "approval":
        return "tool_review";
      case "meeting_notes":
      case "voice_ask":
        return "meeting_notes";
      case "wiki":
        return "wiki_refresh";
      case "memory":
      case "agent_memory":
      case "profile":
      case "insight":
        return "background_memory";
    }
  }
  if (input.runKind) {
    switch (input.runKind) {
      case "chat":
      case "agent_message":
        return input.effort === "high" ? "deep_coding" : "interactive_chat";
      case "proactive":
      case "routine":
      case "follow_up":
        return "proactive_shadow";
      case "task":
      case "task_callback":
      case "document":
        return input.effort === "high" ? "deep_coding" : "task_delegation";
    }
  }
  return "interactive_chat";
}

/**
 * Returns the default ModelQueue scheduling priority for a HybridTaskKind,
 * aligned with Linger's modelCallPolicies and runPriorities in model-tasks.ts.
 */
export function defaultQueuePriorityForTask(taskKind: HybridTaskKind): number {
  switch (taskKind) {
    case "tool_review":
      return modelCallPolicies.approval.priority;
    case "meeting_notes":
      return RECORDING_PRIORITY;
    case "interactive_chat":
      return runPriorities.chat;
    case "proactive_shadow":
      return runPriorities.proactive;
    case "task_delegation":
    case "deep_coding":
      return runPriorities.task;
    case "title_generation":
      return COMPACTION_PRIORITY;
    case "background_memory":
      return modelCallPolicies.memory.priority;
    case "wiki_refresh":
      return modelCallPolicies.wiki.priority;
  }
}

function assertValidTaskKind(
  taskKind: unknown,
): asserts taskKind is HybridTaskKind {
  if (!isHybridTaskKind(taskKind)) {
    throw new Error("Unsupported hybrid task kind");
  }
}

function buildInitialPolicies(
  overrides?: Partial<
    Readonly<Record<HybridTaskKind, Partial<TaskRoutingPolicy>>>
  >,
): Map<HybridTaskKind, TaskRoutingPolicy> {
  const result = new Map<HybridTaskKind, TaskRoutingPolicy>();
  for (const kind of HYBRID_TASK_KINDS) {
    const base = DEFAULT_ROUTING_POLICIES[kind];
    const patch =
      overrides && Object.hasOwn(overrides, kind) ? overrides[kind] : undefined;
    result.set(kind, patch ? mergePolicy(base, patch) : { ...base });
  }
  return result;
}

function mergePolicy(
  base: TaskRoutingPolicy,
  patch: TaskRoutingPolicyPatch,
): TaskRoutingPolicy {
  const tier =
    patch.tier !== undefined && isRoutingTier(patch.tier)
      ? patch.tier
      : base.tier;
  // Fail-closed: cloud_with_airlock always enforces the Privacy Airlock.
  const requireAirlock =
    tier === "cloud_with_airlock"
      ? true
      : typeof patch.requirePrivacyAirlockOnCloud === "boolean"
        ? patch.requirePrivacyAirlockOnCloud
        : tier === "cloud_direct"
          ? false
          : true;
  return {
    taskKind: base.taskKind,
    tier,
    latencyBudgetMs:
      typeof patch.latencyBudgetMs === "number" &&
      Number.isFinite(patch.latencyBudgetMs) &&
      patch.latencyBudgetMs > 0
        ? Math.min(MAX_LATENCY_BUDGET_MS, Math.round(patch.latencyBudgetMs))
        : base.latencyBudgetMs,
    minConfidence:
      typeof patch.minConfidence === "number" &&
      Number.isFinite(patch.minConfidence) &&
      patch.minConfidence >= 0 &&
      patch.minConfidence <= 1
        ? patch.minConfidence
        : base.minConfidence,
    maxConsecutiveToolErrors:
      typeof patch.maxConsecutiveToolErrors === "number" &&
      Number.isFinite(patch.maxConsecutiveToolErrors) &&
      patch.maxConsecutiveToolErrors >= 0
        ? Math.min(
            MAX_RETRY_OR_ERROR_THRESHOLD,
            Math.round(patch.maxConsecutiveToolErrors),
          )
        : base.maxConsecutiveToolErrors,
    maxSchemaRetries:
      typeof patch.maxSchemaRetries === "number" &&
      Number.isFinite(patch.maxSchemaRetries) &&
      patch.maxSchemaRetries >= 0
        ? Math.min(
            MAX_RETRY_OR_ERROR_THRESHOLD,
            Math.round(patch.maxSchemaRetries),
          )
        : base.maxSchemaRetries,
    requirePrivacyAirlockOnCloud: requireAirlock,
  };
}

/**
 * Decides per-workload local vs cloud execution target, Privacy Airlock engagement,
 * queue priority, and local-first escalation behavior with fail-closed privacy boundaries.
 */
export class HybridTaskRouter {
  readonly #policies: Map<HybridTaskKind, TaskRoutingPolicy>;
  #localModelAvailable: boolean;
  #privacyAirlockEnabled: boolean;
  #defaultCloudReferenceModel: string;
  readonly #escalation: EscalationTracker;
  readonly #logger: JsonLogger;

  constructor(options: HybridTaskRouterOptions = {}) {
    this.#logger =
      options.logger ?? createJsonLogger({ service: "hybrid-router" });
    this.#policies = buildInitialPolicies(options.policies);
    this.#localModelAvailable = options.localModelAvailable ?? true;
    this.#privacyAirlockEnabled = options.privacyAirlockEnabled ?? true;
    this.#defaultCloudReferenceModel =
      options.defaultCloudReferenceModel ?? "claude-sonnet-4-5";
    this.#escalation =
      options.escalationTracker ??
      createEscalationTracker({ logger: this.#logger });
  }

  /** Returns an immutable snapshot of the active router configuration. */
  getConfig(): HybridRouterConfig {
    const policies = {} as Record<HybridTaskKind, TaskRoutingPolicy>;
    for (const kind of HYBRID_TASK_KINDS) {
      policies[kind] = { ...this.#policies.get(kind)! };
    }
    return {
      policies,
      localModelAvailable: this.#localModelAvailable,
      privacyAirlockEnabled: this.#privacyAirlockEnabled,
      defaultCloudReferenceModel: this.#defaultCloudReferenceModel,
    };
  }

  /** Returns the active routing policy for a single task kind. */
  getPolicy(taskKind: HybridTaskKind): TaskRoutingPolicy {
    assertValidTaskKind(taskKind);
    return { ...this.#policies.get(taskKind)! };
  }

  /** Updates policy fields for a single workload kind and logs the change. */
  updatePolicy(
    taskKind: HybridTaskKind,
    patch: TaskRoutingPolicyPatch,
  ): TaskRoutingPolicy {
    assertValidTaskKind(taskKind);
    if (patch.tier !== undefined && !isRoutingTier(patch.tier)) {
      throw new Error("Unsupported routing tier");
    }
    const updated = mergePolicy(this.#policies.get(taskKind)!, patch);
    this.#policies.set(taskKind, updated);
    this.#logger.log("info", "hybrid_router.policy_updated", {
      task_kind: taskKind,
      tier: updated.tier,
      latency_budget_ms: updated.latencyBudgetMs,
      min_confidence: updated.minConfidence,
      max_consecutive_tool_errors: updated.maxConsecutiveToolErrors,
      require_privacy_airlock: updated.requirePrivacyAirlockOnCloud,
    });
    return { ...updated };
  }

  /** Updates runtime availability of the local model pool. */
  setLocalModelAvailable(available: boolean): void {
    this.#localModelAvailable = Boolean(available);
  }

  /** Updates whether the Privacy Airlock is enabled globally for cloud routes. */
  setPrivacyAirlockEnabled(enabled: boolean): void {
    this.#privacyAirlockEnabled = Boolean(enabled);
  }

  /** Evaluates the initial execution route for a Linger workload request. */
  route(request: RouteRequest): RouteDecision {
    assertValidTaskKind(request.taskKind);
    const policy = this.#policies.get(request.taskKind)!;
    const rawPriority =
      request.priority instanceof RunPriority
        ? request.priority.value
        : request.priority;
    const queuePriority =
      typeof rawPriority === "number" && Number.isFinite(rawPriority)
        ? rawPriority
        : defaultQueuePriorityForTask(request.taskKind);
    const localReady = request.localModelReady ?? this.#localModelAvailable;
    const privacySensitive = request.privacySensitive === true;

    let decision: RouteDecision;

    switch (policy.tier) {
      case "local_only":
        decision = {
          taskKind: request.taskKind,
          tier: policy.tier,
          target: "local",
          available: localReady,
          usePrivacyAirlock: false,
          fallbackAllowed: false,
          latencyBudgetMs: policy.latencyBudgetMs,
          queuePriority,
          reason: localReady
            ? "policy_local_only"
            : "local_only_model_unavailable",
          policy: { ...policy },
        };
        break;

      case "local_first_escalate": {
        const needsAirlock =
          policy.requirePrivacyAirlockOnCloud || privacySensitive;
        const canEscalateToCloud = !needsAirlock || this.#privacyAirlockEnabled;
        if (localReady) {
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "local",
            available: true,
            usePrivacyAirlock: false,
            fallbackAllowed: canEscalateToCloud,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "policy_local_first",
            policy: { ...policy },
          };
        } else if (!canEscalateToCloud) {
          // Fail closed: never escalate to cloud unredacted when airlock is required but disabled.
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "local",
            available: false,
            usePrivacyAirlock: false,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "privacy_airlock_required_but_disabled",
            policy: { ...policy },
          };
        } else {
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "cloud",
            available: true,
            usePrivacyAirlock: needsAirlock,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "local_unavailable_escalated_to_cloud",
            policy: { ...policy },
          };
        }
        break;
      }

      case "cloud_with_airlock":
        if (!this.#privacyAirlockEnabled) {
          // Fail closed: cloud_with_airlock must never bypass the airlock to raw cloud.
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "local",
            available: false,
            usePrivacyAirlock: false,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "privacy_airlock_required_but_disabled",
            policy: { ...policy },
          };
        } else {
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "cloud",
            available: true,
            usePrivacyAirlock: true,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "policy_cloud_with_airlock",
            policy: { ...policy },
          };
        }
        break;

      case "cloud_direct":
        if (privacySensitive && !this.#privacyAirlockEnabled) {
          // Fail closed: privacy-sensitive prompts cannot bypass a disabled airlock.
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "local",
            available: false,
            usePrivacyAirlock: false,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "privacy_airlock_required_but_disabled",
            policy: { ...policy },
          };
        } else {
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "cloud",
            available: true,
            usePrivacyAirlock: privacySensitive,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: privacySensitive
              ? "policy_cloud_direct_sensitive_airlock"
              : "policy_cloud_direct",
            policy: { ...policy },
          };
        }
        break;

      default:
        decision = {
          taskKind: request.taskKind,
          tier: "local_only",
          target: "local",
          available: false,
          usePrivacyAirlock: false,
          fallbackAllowed: false,
          latencyBudgetMs: policy.latencyBudgetMs,
          queuePriority,
          reason: "unsupported_routing_tier",
          policy: { ...policy },
        };
        break;
    }

    const safeRequestId = request.requestId
      ? sanitizeLogIdentifier(request.requestId, 128)
      : undefined;
    const safeSessionId = request.sessionId
      ? sanitizeLogIdentifier(request.sessionId, 128)
      : undefined;

    this.#logger.log("debug", "hybrid_router.routed", {
      task_kind: decision.taskKind,
      tier: decision.tier,
      target: decision.target,
      available: decision.available,
      use_privacy_airlock: decision.usePrivacyAirlock,
      queue_priority: decision.queuePriority,
      reason: decision.reason,
      ...(safeRequestId ? { request_id: safeRequestId } : {}),
      ...(safeSessionId ? { session_id: safeSessionId } : {}),
    });

    return decision;
  }

  /** Evaluates the result of a local-first attempt to determine if cloud escalation is needed. */
  evaluateLocalOutcome(
    requestKey: string,
    taskKind: HybridTaskKind,
    outcome: LocalAttemptOutcome,
  ): EscalationDecision {
    assertValidTaskKind(taskKind);
    const policy = this.#policies.get(taskKind)!;
    return this.#escalation.evaluateAttempt(requestKey, policy, outcome, {
      privacyAirlockAvailable: this.#privacyAirlockEnabled,
    });
  }

  /** Clears per-request escalation tracking state after completion or abort. */
  finishRequest(requestKey: string): void {
    this.#escalation.clear(requestKey);
  }
}

export function createHybridTaskRouter(
  options: HybridTaskRouterOptions = {},
): HybridTaskRouter {
  return new HybridTaskRouter(options);
}
