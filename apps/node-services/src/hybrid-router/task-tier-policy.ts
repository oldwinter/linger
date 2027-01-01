import { isRecord } from "@linger/service-kit";

import {
  isModelCallKind,
  type ModelCallKind,
  type RunKind,
} from "../model-tasks.js";
import {
  isPrivacyAirlockRoutingMode,
  type PrivacyAirlockRoutingMode,
} from "./availability-events.js";
import {
  hasAsciiControlChars,
  isDangerousKey,
  normalizeHybridReasoningEffort,
  resolveHybridTaskKind,
  type HybridReasoningEffort,
  type HybridTaskKind,
} from "./types.js";

export const TASK_TIERS = [
  "trivial_background",
  "standard_background",
  "interactive_reasoning",
] as const;

export type TaskTier = (typeof TASK_TIERS)[number];

export const TRIVIAL_BACKGROUND_TASKS = [
  "title_generation",
  "summary_compact",
  "classification",
  "tagging",
  "embedding_prep",
  "heartbeat_digest",
] as const;

export type TrivialBackgroundTaskKind =
  (typeof TRIVIAL_BACKGROUND_TASKS)[number];

export type RoutableTaskKind =
  | TrivialBackgroundTaskKind
  | HybridTaskKind
  | ModelCallKind
  | RunKind
  | "title"
  | "session_compact"
  | "look_around"
  | "profile_insight"
  | "wiki_lint"
  | "routine_default";

const TASK_GROUP_SPECS: readonly (readonly [
  TaskTier,
  HybridTaskKind,
  string,
])[] = [
  ["trivial_background", "title_generation", "title_generation title"],
  [
    "trivial_background",
    "background_memory",
    "summary_compact session_compact voice_live_summary classification triage tagging embedding_prep",
  ],
  ["trivial_background", "proactive_shadow", "heartbeat_digest look_around"],
  [
    "standard_background",
    "background_memory",
    "background_memory memory agent_memory profile insight profile_insight personal_pulse",
  ],
  ["standard_background", "wiki_refresh", "wiki_refresh wiki wiki_lint"],
  [
    "standard_background",
    "proactive_shadow",
    "proactive_shadow proactive routine routine_default follow_up",
  ],
  ["interactive_reasoning", "meeting_notes", "meeting_notes voice_ask"],
  ["interactive_reasoning", "tool_review", "tool_review approval"],
  [
    "interactive_reasoning",
    "interactive_chat",
    "interactive_chat chat agent_message voice_live",
  ],
  ["interactive_reasoning", "deep_coding", "deep_coding"],
  [
    "interactive_reasoning",
    "task_delegation",
    "task_delegation task task_callback document",
  ],
];

export const TASK_CALLER_POLICIES = [
  "auto",
  "prefer_local",
  "force_local",
  "force_cloud",
] as const;

export type TaskCallerPolicy = (typeof TASK_CALLER_POLICIES)[number];

export type TaskTierExecutionTarget = "local" | "cloud" | "blocked";

const PRIVACY_SCOPE_REASONS = {
  airgap: [
    "airgap_forbids_forced_cloud",
    "airgap_local_enforced",
    "airgap_fail_closed_arbiter_yielded",
    "airgap_fail_closed_local_unavailable",
  ],
  strict: [
    "privacy_airlock_strict_forbids_forced_cloud",
    "privacy_airlock_strict_local_enforced",
    "privacy_airlock_strict_fail_closed_arbiter_yielded",
    "privacy_airlock_strict_fail_closed_local_unavailable",
  ],
  private: [
    "private_task_forbids_forced_cloud",
    "private_task_local_enforced",
    "private_task_fail_closed_arbiter_yielded",
    "private_task_fail_closed_local_unavailable",
  ],
} as const;

type PrivacyScopeReason =
  (typeof PRIVACY_SCOPE_REASONS)[keyof typeof PRIVACY_SCOPE_REASONS][number];

export type TaskTierDecisionReason =
  | PrivacyScopeReason
  | "trivial_tier_local_offload"
  | "background_tier_local_offload"
  | "interactive_reasoning_cloud_primary"
  | "caller_preferred_local"
  | "caller_forced_local"
  | "caller_forced_local_arbiter_yielded"
  | "caller_forced_local_unavailable"
  | "caller_forced_cloud"
  | "memory_arbiter_yielded_cloud_fallback"
  | "local_unavailable_cloud_fallback";

export const MAX_TASK_TIER_DECIDE_BODY_BYTES = 8 * 1024;

const RUN_KINDS = new Set(
  "chat agent_message task task_callback routine proactive follow_up document".split(
    " ",
  ),
);
const DECIDE_BOOL_KEYS = [
  "isTitleGeneration",
  "isDeepCoding",
  "privacyAirlockEnabled",
  "airGapped",
  "containsPrivateData",
] as const;
const ALLOWED_DECIDE_KEYS = new Set([
  ..."task modelCallKind runKind effort callerPolicy privacyAirlockMode".split(
    " ",
  ),
  ...DECIDE_BOOL_KEYS,
]);
const TASK_CATALOG = new Map<
  string,
  { readonly tier: TaskTier; readonly hybridTaskKind: HybridTaskKind }
>(
  TASK_GROUP_SPECS.flatMap(([tier, hybridTaskKind, spec]) =>
    spec.split(" ").map((task) => [task, { tier, hybridTaskKind }] as const),
  ),
);

export const ROUTABLE_TASK_KINDS: readonly RoutableTaskKind[] = [
  ...TASK_CATALOG.keys(),
].filter((key): key is RoutableTaskKind => TASK_CATALOG.has(key));

export interface TaskTierClassificationInput {
  readonly task?: RoutableTaskKind;
  readonly modelCallKind?: ModelCallKind;
  readonly runKind?: RunKind;
  readonly effort?: HybridReasoningEffort;
  readonly isTitleGeneration?: boolean;
  readonly isDeepCoding?: boolean;
}

export interface TaskTierPolicyRequestInput extends TaskTierClassificationInput {
  readonly callerPolicy?: TaskCallerPolicy;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
  readonly airGapped?: boolean;
  readonly containsPrivateData?: boolean;
}

export interface TaskTierPolicyInput extends TaskTierPolicyRequestInput {
  readonly localModelAvailable: boolean;
  readonly memoryArbiterYielded: boolean;
  readonly activeLocalModelId?: string | null;
}

export interface TaskTierRoutingDecision {
  readonly task: RoutableTaskKind;
  readonly hybridTaskKind: HybridTaskKind;
  readonly tier: TaskTier;
  readonly selectedTarget: TaskTierExecutionTarget;
  readonly reason: TaskTierDecisionReason;
  readonly memoryArbiterYielded: boolean;
  readonly localModelAvailable: boolean;
  readonly effectiveLocalAvailable: boolean;
  readonly cloudForbidden: boolean;
  readonly selectedLocalModelId: string | null;
}

export interface TaskTierClassification {
  readonly task: RoutableTaskKind;
  readonly hybridTaskKind: HybridTaskKind;
  readonly tier: TaskTier;
}

export function isRoutableTaskKind(value: unknown): value is RoutableTaskKind {
  return typeof value === "string" && TASK_CATALOG.has(value);
}

export function isTaskCallerPolicy(value: unknown): value is TaskCallerPolicy {
  return (
    typeof value === "string" &&
    (TASK_CALLER_POLICIES as readonly string[]).includes(value)
  );
}

const isRunKind = (value: unknown): value is RunKind =>
  typeof value === "string" && RUN_KINDS.has(value);

const makeClass = (
  task: RoutableTaskKind,
  tier: TaskTier,
  hybridTaskKind: HybridTaskKind,
): TaskTierClassification => ({ task, tier, hybridTaskKind });

/** Maps task, ModelCallKind, RunKind, and effort into a TaskTier and HybridTaskKind. */
export function classifyTaskTier(
  input: TaskTierClassificationInput,
): TaskTierClassification {
  if (input.isDeepCoding) {
    return makeClass("deep_coding", "interactive_reasoning", "deep_coding");
  }
  if (input.isTitleGeneration) {
    return makeClass(
      "title_generation",
      "trivial_background",
      "title_generation",
    );
  }
  const fallback = input.effort === "high" ? "deep_coding" : "interactive_chat";
  if (input.task !== undefined) {
    const entry = TASK_CATALOG.get(input.task);
    if (!entry) {
      return makeClass(fallback, "interactive_reasoning", fallback);
    }
    const promoteDeep =
      input.effort === "high" &&
      entry.tier === "interactive_reasoning" &&
      entry.hybridTaskKind !== "meeting_notes" &&
      entry.hybridTaskKind !== "tool_review";
    return makeClass(
      input.task,
      entry.tier,
      promoteDeep ? "deep_coding" : entry.hybridTaskKind,
    );
  }
  if (input.modelCallKind !== undefined) {
    const entry = TASK_CATALOG.get(input.modelCallKind);
    if (!entry) {
      return makeClass(fallback, "interactive_reasoning", fallback);
    }
    return makeClass(input.modelCallKind, entry.tier, entry.hybridTaskKind);
  }
  if (input.runKind !== undefined) {
    const entry = TASK_CATALOG.get(input.runKind);
    if (!entry) {
      return makeClass(fallback, "interactive_reasoning", fallback);
    }
    const hybrid = resolveHybridTaskKind({
      runKind: input.runKind,
      ...(input.effort ? { effort: input.effort } : {}),
    });
    return makeClass(
      input.runKind,
      input.effort === "high" ? "interactive_reasoning" : entry.tier,
      hybrid,
    );
  }
  return makeClass(fallback, "interactive_reasoning", fallback);
}

/** Pure, deterministic task-tier routing policy with fail-closed Privacy Airlock/Airgap enforcement. */
export function evaluateTaskTierPolicy(
  input: TaskTierPolicyInput,
): TaskTierRoutingDecision {
  const classified = classifyTaskTier(input);
  const localModelAvailable = Boolean(input.localModelAvailable);
  const memoryArbiterYielded = Boolean(input.memoryArbiterYielded);
  const effectiveLocalAvailable = localModelAvailable && !memoryArbiterYielded;
  const callerPolicy: TaskCallerPolicy = input.callerPolicy ?? "auto";
  const effectivePrivacyAirlockMode: PrivacyAirlockRoutingMode | undefined =
    input.privacyAirlockMode === undefined
      ? undefined
      : isPrivacyAirlockRoutingMode(input.privacyAirlockMode)
        ? input.privacyAirlockMode
        : "strict";
  const privacyScope = input.airGapped
    ? "airgap"
    : effectivePrivacyAirlockMode === "strict"
      ? "strict"
      : input.containsPrivateData
        ? "private"
        : null;
  const cloudForbidden = privacyScope !== null;

  const decide = (
    selectedTarget: TaskTierExecutionTarget,
    reason: TaskTierDecisionReason,
  ): TaskTierRoutingDecision => ({
    ...classified,
    selectedTarget,
    reason,
    memoryArbiterYielded,
    localModelAvailable,
    effectiveLocalAvailable,
    cloudForbidden,
    selectedLocalModelId:
      selectedTarget === "local" ? (input.activeLocalModelId ?? null) : null,
  });

  if (privacyScope !== null) {
    const [forcedCloud, localEnforced, yielded, unavailable] =
      PRIVACY_SCOPE_REASONS[privacyScope];
    if (callerPolicy === "force_cloud") return decide("blocked", forcedCloud);
    if (effectiveLocalAvailable) return decide("local", localEnforced);
    return decide("blocked", memoryArbiterYielded ? yielded : unavailable);
  }

  if (callerPolicy === "force_cloud")
    return decide("cloud", "caller_forced_cloud");
  if (callerPolicy === "force_local") {
    if (effectiveLocalAvailable) return decide("local", "caller_forced_local");
    return decide(
      "blocked",
      memoryArbiterYielded
        ? "caller_forced_local_arbiter_yielded"
        : "caller_forced_local_unavailable",
    );
  }
  const fallbackReason: TaskTierDecisionReason = memoryArbiterYielded
    ? "memory_arbiter_yielded_cloud_fallback"
    : "local_unavailable_cloud_fallback";

  if (
    classified.tier === "trivial_background" ||
    classified.tier === "standard_background"
  ) {
    if (!effectiveLocalAvailable) return decide("cloud", fallbackReason);
    return decide(
      "local",
      classified.tier === "trivial_background"
        ? "trivial_tier_local_offload"
        : "background_tier_local_offload",
    );
  }
  if (callerPolicy === "prefer_local") {
    return effectiveLocalAvailable
      ? decide("local", "caller_preferred_local")
      : decide("cloud", fallbackReason);
  }
  return decide("cloud", "interactive_reasoning_cloud_primary");
}

type ParseDecisionOutcome =
  | { readonly ok: true; readonly input: TaskTierPolicyRequestInput }
  | { readonly ok: false; readonly message: string };

const badReq = (message: string): ParseDecisionOutcome => ({
  ok: false,
  message,
});

/** Validates an untrusted JSON request body for `POST /task-tier/decide`. */
export function parseTaskTierDecisionRequest(
  raw: unknown,
): ParseDecisionOutcome {
  if (!isRecord(raw)) return badReq("Request body must be a JSON object");
  const keys = Object.keys(raw);
  if (
    keys.length === 0 ||
    keys.length > ALLOWED_DECIDE_KEYS.size ||
    keys.some((key) => isDangerousKey(key) || !ALLOWED_DECIDE_KEYS.has(key))
  ) {
    return badReq("Unsupported or invalid task-tier decision fields");
  }
  if (raw.task !== undefined && !isRoutableTaskKind(raw.task)) {
    return badReq("task must be a supported task kind");
  }
  if (raw.modelCallKind !== undefined && !isModelCallKind(raw.modelCallKind)) {
    return badReq("modelCallKind must be a supported ModelCallKind");
  }
  if (raw.runKind !== undefined && !isRunKind(raw.runKind)) {
    return badReq("runKind must be a supported RunKind");
  }
  const effort =
    raw.effort === undefined
      ? undefined
      : typeof raw.effort === "string" && !hasAsciiControlChars(raw.effort)
        ? normalizeHybridReasoningEffort(raw.effort)
        : null;
  if (effort === null || (raw.effort !== undefined && effort === undefined)) {
    return badReq("effort must be a valid reasoning effort");
  }
  const badBool = DECIDE_BOOL_KEYS.find(
    (k) => raw[k] !== undefined && typeof raw[k] !== "boolean",
  );
  if (badBool) return badReq(`${badBool} must be a boolean`);
  if (raw.callerPolicy !== undefined && !isTaskCallerPolicy(raw.callerPolicy)) {
    return badReq("callerPolicy must be a supported caller policy");
  }
  if (
    raw.privacyAirlockMode !== undefined &&
    !isPrivacyAirlockRoutingMode(raw.privacyAirlockMode)
  ) {
    return badReq("privacyAirlockMode must be off, standard, or strict");
  }
  if (
    raw.privacyAirlockEnabled === false &&
    raw.privacyAirlockMode !== undefined &&
    raw.privacyAirlockMode !== "off"
  ) {
    return badReq(
      "privacyAirlockEnabled=false conflicts with privacyAirlockMode",
    );
  }
  const hasSelector =
    raw.task !== undefined ||
    raw.modelCallKind !== undefined ||
    raw.runKind !== undefined ||
    raw.isTitleGeneration !== undefined ||
    raw.isDeepCoding !== undefined;
  if (!hasSelector) return badReq("A task selector field is required");
  const input: {
    -readonly [K in keyof TaskTierPolicyRequestInput]?: TaskTierPolicyRequestInput[K];
  } = {};
  if (raw.task !== undefined) input.task = raw.task;
  if (raw.modelCallKind !== undefined) input.modelCallKind = raw.modelCallKind;
  if (raw.runKind !== undefined) input.runKind = raw.runKind;
  if (effort !== undefined) input.effort = effort;
  if (raw.callerPolicy !== undefined) input.callerPolicy = raw.callerPolicy;
  if (raw.privacyAirlockMode !== undefined) {
    input.privacyAirlockMode = raw.privacyAirlockMode;
  }
  for (const k of DECIDE_BOOL_KEYS) {
    if (typeof raw[k] === "boolean") input[k] = raw[k];
  }
  return { ok: true, input };
}
