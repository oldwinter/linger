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

function buildInitialPolicies(
  overrides?: Partial<
    Readonly<Record<HybridTaskKind, Partial<TaskRoutingPolicy>>>
  >,
): Record<HybridTaskKind, TaskRoutingPolicy> {
  const result = {} as Record<HybridTaskKind, TaskRoutingPolicy>;
  for (const kind of HYBRID_TASK_KINDS) {
    const base = DEFAULT_ROUTING_POLICIES[kind];
    const patch = overrides?.[kind];
    result[kind] = patch ? mergePolicy(base, patch) : { ...base };
  }
  return result;
}

function mergePolicy(
  base: TaskRoutingPolicy,
  patch: TaskRoutingPolicyPatch,
): TaskRoutingPolicy {
  const tier = patch.tier ?? base.tier;
  const requireAirlock =
    patch.requirePrivacyAirlockOnCloud ??
    (tier === "cloud_direct" ? false : true);
  return {
    taskKind: base.taskKind,
    tier,
    latencyBudgetMs:
      patch.latencyBudgetMs !== undefined && patch.latencyBudgetMs > 0
        ? Math.round(patch.latencyBudgetMs)
        : base.latencyBudgetMs,
    minConfidence:
      patch.minConfidence !== undefined &&
      Number.isFinite(patch.minConfidence) &&
      patch.minConfidence >= 0 &&
      patch.minConfidence <= 1
        ? patch.minConfidence
        : base.minConfidence,
    maxConsecutiveToolErrors:
      patch.maxConsecutiveToolErrors !== undefined &&
      patch.maxConsecutiveToolErrors >= 0
        ? Math.round(patch.maxConsecutiveToolErrors)
        : base.maxConsecutiveToolErrors,
    maxSchemaRetries:
      patch.maxSchemaRetries !== undefined && patch.maxSchemaRetries >= 0
        ? Math.round(patch.maxSchemaRetries)
        : base.maxSchemaRetries,
    requirePrivacyAirlockOnCloud: requireAirlock,
  };
}

/**
 * Decides per-workload local vs cloud execution target, Privacy Airlock engagement,
 * queue priority, and local-first escalation behavior.
 */
export class HybridTaskRouter {
  #policies: Record<HybridTaskKind, TaskRoutingPolicy>;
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
      policies[kind] = { ...this.#policies[kind] };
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
    return { ...this.#policies[taskKind] };
  }

  /** Updates policy fields for a single workload kind and logs the change. */
  updatePolicy(
    taskKind: HybridTaskKind,
    patch: TaskRoutingPolicyPatch,
  ): TaskRoutingPolicy {
    const updated = mergePolicy(this.#policies[taskKind], patch);
    this.#policies[taskKind] = updated;
    this.#logger.log("info", "hybrid_router.policy_updated", {
      task_kind: taskKind,
      tier: updated.tier,
      latency_budget_ms: updated.latencyBudgetMs,
      min_confidence: updated.minConfidence,
      max_consecutive_tool_errors: updated.maxConsecutiveToolErrors,
    });
    return { ...updated };
  }

  /** Updates runtime availability of the local model pool. */
  setLocalModelAvailable(available: boolean): void {
    this.#localModelAvailable = available;
  }

  /** Updates whether the Privacy Airlock is enabled globally for cloud routes. */
  setPrivacyAirlockEnabled(enabled: boolean): void {
    this.#privacyAirlockEnabled = enabled;
  }

  /** Evaluates the initial execution route for a Linger workload request. */
  route(request: RouteRequest): RouteDecision {
    const policy = this.#policies[request.taskKind];
    const queuePriority =
      request.priority instanceof RunPriority
        ? request.priority.value
        : (request.priority ?? defaultQueuePriorityForTask(request.taskKind));
    const localReady = request.localModelReady ?? this.#localModelAvailable;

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

      case "local_first_escalate":
        if (localReady) {
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "local",
            available: true,
            usePrivacyAirlock: false,
            fallbackAllowed: true,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "policy_local_first",
            policy: { ...policy },
          };
        } else {
          decision = {
            taskKind: request.taskKind,
            tier: policy.tier,
            target: "cloud",
            available: true,
            usePrivacyAirlock:
              this.#privacyAirlockEnabled &&
              policy.requirePrivacyAirlockOnCloud,
            fallbackAllowed: false,
            latencyBudgetMs: policy.latencyBudgetMs,
            queuePriority,
            reason: "local_unavailable_escalated_to_cloud",
            policy: { ...policy },
          };
        }
        break;

      case "cloud_with_airlock":
        decision = {
          taskKind: request.taskKind,
          tier: policy.tier,
          target: "cloud",
          available: true,
          usePrivacyAirlock: this.#privacyAirlockEnabled,
          fallbackAllowed: false,
          latencyBudgetMs: policy.latencyBudgetMs,
          queuePriority,
          reason: "policy_cloud_with_airlock",
          policy: { ...policy },
        };
        break;

      case "cloud_direct":
        decision = {
          taskKind: request.taskKind,
          tier: policy.tier,
          target: "cloud",
          available: true,
          usePrivacyAirlock:
            this.#privacyAirlockEnabled && request.privacySensitive === true,
          fallbackAllowed: false,
          latencyBudgetMs: policy.latencyBudgetMs,
          queuePriority,
          reason:
            request.privacySensitive === true
              ? "policy_cloud_direct_sensitive_airlock"
              : "policy_cloud_direct",
          policy: { ...policy },
        };
        break;
    }

    this.#logger.log("debug", "hybrid_router.routed", {
      task_kind: decision.taskKind,
      tier: decision.tier,
      target: decision.target,
      available: decision.available,
      use_privacy_airlock: decision.usePrivacyAirlock,
      queue_priority: decision.queuePriority,
      reason: decision.reason,
      ...(request.requestId ? { request_id: request.requestId } : {}),
      ...(request.sessionId ? { session_id: request.sessionId } : {}),
    });

    return decision;
  }

  /** Evaluates the result of a local-first attempt to determine if cloud escalation is needed. */
  evaluateLocalOutcome(
    requestKey: string,
    taskKind: HybridTaskKind,
    outcome: LocalAttemptOutcome,
  ): EscalationDecision {
    const policy = this.#policies[taskKind];
    const effectivePolicy: TaskRoutingPolicy = {
      ...policy,
      requirePrivacyAirlockOnCloud:
        this.#privacyAirlockEnabled && policy.requirePrivacyAirlockOnCloud,
    };
    return this.#escalation.evaluateAttempt(
      requestKey,
      effectivePolicy,
      outcome,
    );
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
