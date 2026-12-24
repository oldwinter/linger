import type {
  LocalAiControlAction,
  LocalModelsSnapshot,
  ModelInvoked,
} from "@linger/wire-contracts/runner-gateway/types";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import {
  isBackgroundModelCall,
  isOfflineBatchModelCall,
  isRealtimeStandbyFallbackCall,
  isStandbyManagedCall,
} from "../../model-tasks.js";

export type LocalModelStandbyPolicy = NonNullable<
  LocalModelsSnapshot["standby_policy"]
>;

export type ModelInvokeFailureCode = NonNullable<ModelInvoked["failure_code"]>;

/**
 * Default policy avoids waking idle local models while routing background work
 * to another loaded local model or ready runtime when available.
 */
export const DEFAULT_STANDBY_POLICY: LocalModelStandbyPolicy = "fallback_route";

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
  | "context_too_long"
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
 * Returns true when the addressed local Pi model (or at least one downloaded
 * local model when unnamed/aliased) is in healthy wakeable standby (`idle` or
 * `loading`, not `loaded`, `failed`, `absent`, or `downloading`).
 */
export function isLocalPiModelWakeableStandby(
  snapshot: Partial<LocalModelsSnapshot> | undefined,
  model?: string,
): boolean {
  if (!snapshot?.available || !Array.isArray(snapshot.models)) return false;
  const normalized = model ? normalizeLocalPiModel(model) : "";
  if (normalized && normalized !== "localmodels/localmodels-agent") {
    const target = snapshot.models.find(
      (entry) =>
        entry.pi_model !== undefined &&
        normalizeLocalPiModel(entry.pi_model) === normalized,
    );
    return (
      target !== undefined &&
      (target.state === "idle" || target.state === "loading")
    );
  }
  if (snapshot.models.some((entry) => entry.state === "loaded")) {
    return false;
  }
  return snapshot.models.some(
    (entry) =>
      Boolean(entry.pi_model) &&
      (entry.state === "idle" || entry.state === "loading"),
  );
}

/**
 * Decides whether a model invocation may wake a standby local model on demand.
 * - Interactive work (`approval`, `voice_live`, `voice_ask`, `meeting_notes`)
 *   always wakes if dispatched directly to Pi (note: under `fallback_route`,
 *   `RuntimeModelCall` still proactively reroutes `approval` to a ready
 *   fallback first so permission checks stay low-latency whenever a fallback
 *   exists, while waking Pi when Pi is the sole/forced target).
 * - Explicit `wake_on_demand` wakes all calls; `skip_when_standby` never wakes
 *   background calls.
 * - Under default `fallback_route`, real-time background `triage` stays
 *   non-waking so it never cold-loads a local model for pre-filtering, while
 *   offline async batch work (`agent_memory`, `memory`, `wiki`, `profile`,
 *   `insight`) wakes a healthy standby (`idle`/`loading`) local model on demand
 *   when no other local model is already loaded.
 */
export function shouldWakeLocalModel(
  kind: string,
  snapshot?: Partial<LocalModelsSnapshot>,
  model?: string,
): boolean {
  if (!isBackgroundModelCall(kind)) return true;
  const policy = resolveStandbyPolicy(snapshot);
  if (policy === "wake_on_demand") return true;
  if (policy === "skip_when_standby") return false;
  if (isRealtimeStandbyFallbackCall(kind)) {
    return false;
  }
  if (
    isOfflineBatchModelCall(kind) &&
    isLocalPiModelWakeableStandby(snapshot, model) &&
    loadedLocalPiModels(snapshot).length === 0
  ) {
    return true;
  }
  return false;
}

/**
 * Decides whether a call targeting a standby local Pi model may reroute to
 * another loaded local model or ready runtime on the same Computer.
 * Voice/meeting interactive work always wakes its own target; real-time
 * `approval` aligns with `triage` under `fallback_route` so permission checks
 * never block on cold local model loads. Explicit `skip_when_standby` and
 * `wake_on_demand` policies disable automatic fallback rerouting.
 */
export function shouldFallbackWhenStandby(
  kind: string,
  snapshot?: Pick<LocalModelsSnapshot, "standby_policy">,
): boolean {
  if (!isStandbyManagedCall(kind)) return false;
  return resolveStandbyPolicy(snapshot) === "fallback_route";
}

/**
 * Returns true when the Computer's local models snapshot confirms that the
 * addressed Pi local model (or any local model when unnamed/aliased) is not
 * currently loaded (e.g. idle on standby). BYOK/cloud models on Pi are absent
 * from snapshot.models and return false.
 */
export function isLocalPiModelOnStandby(
  snapshot: LocalModelsSnapshot | undefined,
  model?: string,
): boolean {
  if (!snapshot?.available) return false;
  const normalized = model ? normalizeLocalPiModel(model) : "";
  if (normalized && normalized !== "localmodels/localmodels-agent") {
    const target = snapshot.models.find(
      (entry) =>
        entry.pi_model !== undefined &&
        normalizeLocalPiModel(entry.pi_model) === normalized,
    );
    return target !== undefined && target.state !== "loaded";
  }
  return (
    snapshot.models.some((entry) => Boolean(entry.pi_model)) &&
    !snapshot.models.some((entry) => entry.state === "loaded")
  );
}

/**
 * Returns Pi model IDs of local models currently reported as loaded in the
 * Computer's snapshot, preserving snapshot order.
 */
export function loadedLocalPiModels(
  snapshot: Partial<LocalModelsSnapshot> | undefined,
): readonly string[] {
  if (!snapshot?.available || !Array.isArray(snapshot.models)) return [];
  const loaded: string[] = [];
  for (const entry of snapshot.models) {
    if (entry.state === "loaded" && entry.pi_model) {
      loaded.push(entry.pi_model);
    }
  }
  return loaded;
}

/**
 * Captures the standby state and active standby_policy for a Pi target so
 * background backoff resets immediately when a local model loads or policy changes.
 */
export function localStandbyFingerprint(
  snapshot: LocalModelsSnapshot | undefined,
  runtimeType: string,
  model?: string,
): string {
  if (runtimeType !== "pi" || !snapshot?.available) return "";
  const policy = resolveStandbyPolicy(snapshot);
  const standby = isLocalPiModelOnStandby(snapshot, model) ? "1" : "0";
  const loaded = loadedLocalPiModels(snapshot)
    .map((id) => normalizeLocalPiModel(id))
    .sort()
    .join(",");
  return `${policy}|${standby}|${loaded}`;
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
        runtimeOutcome: outcome.outcome,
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
