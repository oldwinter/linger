import type {
  LocalAiControlAction,
  LocalModelsSnapshot,
  ModelInvoked,
} from "@linger/wire-contracts/runner-gateway/types";
import { isBackgroundModelCall } from "../../model-tasks.js";

export type LocalModelStandbyPolicy = NonNullable<
  LocalModelsSnapshot["standby_policy"]
>;

export type ModelInvokeFailureCode = NonNullable<ModelInvoked["failure_code"]>;

/** Default policy preserves non-disruptive background behavior until the user opts in. */
export const DEFAULT_STANDBY_POLICY: LocalModelStandbyPolicy =
  "skip_when_standby";

/** Shared by every offline ModelCallError, so a failure that only survives as
 * a message can still be recognized. */
export const COMPUTER_OFFLINE_MESSAGE = "The owner's Local Computer is offline";

/** Shared by every standby ModelCallError so callers distinguish standby from offline. */
export const LOCAL_MODEL_STANDBY_MESSAGE =
  "The Local Computer's local model is on standby";

export type StandbyModelCallErrorKind =
  | "computer_offline"
  | "local_model_standby"
  | "runtime_unavailable"
  | "timed_out"
  | "output_limited"
  | "invalid_request"
  | "session_stale"
  | "failed";

export type StandbyRuntimeOutcome =
  | "runtime_unavailable"
  | "auth_required"
  | "runtime_incompatible"
  | "unsupported";

export interface ClassifiedModelInvokeFailure {
  readonly kind: StandbyModelCallErrorKind;
  readonly message: string;
  readonly output?: string;
  readonly runtimeOutcome?: StandbyRuntimeOutcome;
  readonly canceled?: boolean;
  readonly rateLimited?: boolean;
  readonly failureCode?: ModelInvokeFailureCode;
}

export const LOCAL_HEALTH_CONTROL_ACTIONS: readonly LocalAiControlAction[] = [
  "local_health_summary",
  "local_health_overview",
  "local_health_run_checkup",
  "local_health_prepare_apply",
  "local_health_apply_daemon",
  "local_health_finalize_snapshot",
  "local_health_rollback_daemon",
  "local_health_dismiss",
  "local_health_policy_update",
];

const LOCAL_HEALTH_CONTROL_ACTION_SET: ReadonlySet<string> = new Set(
  LOCAL_HEALTH_CONTROL_ACTIONS,
);

export function isLocalHealthControlAction(action: string): boolean {
  return LOCAL_HEALTH_CONTROL_ACTION_SET.has(action);
}

export function isStandbyPolicy(
  value: unknown,
): value is LocalModelStandbyPolicy {
  return (
    value === "skip_when_standby" ||
    value === "wake_on_demand" ||
    value === "fallback_route"
  );
}

export function resolveStandbyPolicy(
  snapshot?: Pick<LocalModelsSnapshot, "standby_policy">,
): LocalModelStandbyPolicy {
  const policy = snapshot?.standby_policy;
  return isStandbyPolicy(policy) ? policy : DEFAULT_STANDBY_POLICY;
}

/**
 * Decides whether a model invocation may wake a standby local model on demand.
 * Interactive work always wakes; background work follows the cached
 * LocalModelsSnapshot.standby_policy (defaulting conservatively to
 * skip_when_standby).
 */
export function shouldWakeLocalModel(
  kind: string,
  snapshot?: Pick<LocalModelsSnapshot, "standby_policy">,
): boolean {
  if (!isBackgroundModelCall(kind)) return true;
  return resolveStandbyPolicy(snapshot) === "wake_on_demand";
}

export const DEFAULT_CONSTRAINED_FOREGROUND_QUIET_MS = 20_000;
export const MAX_FOREGROUND_QUIET_MS = 600_000;

/**
 * Clamps foreground_quiet_ms to [0, 600_000] (max 10 minutes) so pathological
 * values cannot overflow Node's 32-bit setTimeout limit or starve background queues.
 */
export function normalizeForegroundQuietMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_FOREGROUND_QUIET_MS, Math.trunc(value));
}

/**
 * Resolves the active foreground quiet window in milliseconds. When the Daemon
 * reports an explicit foreground_quiet_ms override in LocalModelsSnapshot, it
 * hot-applies immediately (clamped to [0, 600_000], including 0 to disable);
 * otherwise the constrained hardware default is preserved.
 */
export function resolveForegroundQuietMs(
  snapshot: Pick<LocalModelsSnapshot, "foreground_quiet_ms"> | undefined,
  constrained: boolean,
  defaultConstrainedMs = DEFAULT_CONSTRAINED_FOREGROUND_QUIET_MS,
): number {
  const configured = snapshot?.foreground_quiet_ms;
  if (
    typeof configured === "number" &&
    Number.isFinite(configured) &&
    configured >= 0
  ) {
    return normalizeForegroundQuietMs(configured);
  }
  return constrained ? normalizeForegroundQuietMs(defaultConstrainedMs) : 0;
}

/**
 * Classifies a Daemon ModelInvoked reply using structured fields only.
 * Prioritizes `failure_code === "local_model_standby"` so standby rejections
 * are never misclassified as `computer_offline`, while preserving conservative
 * `computer_offline` behavior for legacy Daemons that omit `failure_code`.
 */
export function classifyModelInvokeFailure(
  outcome: Pick<
    ModelInvoked,
    "outcome" | "reason" | "text" | "session_mismatch" | "failure_code"
  >,
): ClassifiedModelInvokeFailure | undefined {
  if (outcome.outcome === "completed") return undefined;
  const reason = outcome.reason ? `: ${outcome.reason}` : "";
  const failureCode = outcome.failure_code;
  const streamed = outcome.text ? { output: outcome.text } : {};
  const withCode = failureCode !== undefined ? { failureCode } : ({} as const);

  if (failureCode === "local_model_standby") {
    return {
      kind: "local_model_standby",
      message: `${LOCAL_MODEL_STANDBY_MESSAGE}${reason}`,
      ...withCode,
    };
  }

  switch (outcome.outcome) {
    case "unavailable":
      return {
        kind: "computer_offline",
        message: `${COMPUTER_OFFLINE_MESSAGE}${reason}`,
        ...withCode,
      };
    case "runtime_unavailable":
    case "auth_required":
    case "runtime_incompatible":
    case "unsupported":
      return {
        kind: "runtime_unavailable",
        message: `The Local Computer Runtime cannot run model calls (${outcome.outcome})${reason}`,
        runtimeOutcome: outcome.outcome,
        ...withCode,
      };
    case "context_too_long":
      return {
        kind: "invalid_request",
        message: `Model invocation prompt exceeded the model context window${reason}`,
        ...withCode,
      };
    case "timed_out":
      return {
        kind: "timed_out",
        message: "The Runtime did not answer in time",
        ...streamed,
        ...withCode,
      };
    case "output_limited":
      return {
        kind: "output_limited",
        message: `The model reply passed its output limit${reason}`,
        ...streamed,
        ...withCode,
      };
    case "canceled":
      return {
        kind: "failed",
        message: `Model invocation canceled${reason}`,
        canceled: true,
        ...withCode,
      };
    case "rate_limited":
      return {
        kind: "failed",
        message: `Model invocation rate limited${reason}`,
        rateLimited: true,
        ...withCode,
      };
    case "failed":
      if (outcome.session_mismatch === true) {
        return {
          kind: "session_stale",
          message: `Resident model session is no longer active${reason}`,
          ...withCode,
        };
      }
      return {
        kind: "failed",
        message: `Model invocation failed${reason}`,
        ...withCode,
      };
  }
}
