import type {
  ModelInvoked,
  RuntimeDiagnostic,
} from "@linger/wire-contracts/runner-gateway/types";
import type { LocalRuntimeType } from "./runtime-model-call-teamhub.js";
import { COMPUTER_OFFLINE_MESSAGE } from "./agent/runner-gateway/standby-policy.js";

export type ModelCallErrorKind =
  /** Offline, updating or draining: retry once the Computer is back. */
  | "computer_offline"
  /** Target local model is currently unloaded on standby (distinct from offline). */
  | "local_model_standby"
  /** No supported, ready Runtime on the Computer. */
  | "runtime_unavailable"
  /** No owner given and not exactly one Another Me, or the owner or Another
   * Me has no placement. */
  | "owner_unresolved"
  | "timed_out"
  /** The reply streamed past its maxOutputChars and was stopped. */
  | "output_limited"
  | "invalid_output"
  /** The prompt exceeds what one invocation carries. */
  | "invalid_request"
  /** Background work still queued or running when the caller stopped
   * waiting; the same request later joins it or receives its result. */
  | "pending"
  /** Swapped out for interactive work; the attempt runs again once admitted
   * and does not count as one. */
  | "yielded"
  /** The caller required an active resident session instance that is no longer
   * present on the Computer and must re-seed with full conversation history. */
  | "session_stale"
  /** Speculative session warm-up skipped because a single-slot endpoint is busy or cooling down. */
  | "warmup_skipped"
  | "failed";

export type ModelCallRuntimeOutcome =
  | "context_too_long"
  | "runtime_unavailable"
  | "auth_required"
  | "runtime_incompatible"
  | "unsupported";

export class ModelCallError extends Error {
  override readonly name = "ModelCallError";
  /** The model's text when it did not match the schema, for a correction,
   * or what it streamed before it timed out or passed its output cap. */
  readonly output?: string;
  /** The model identifier reported by the Runtime when output was produced. */
  readonly model?: string;
  /** Whether the Runtime kept resident session state for this attempt. */
  readonly statefulSession?: boolean;
  /** Live retained resident session instance ID when statefulSession is true. */
  readonly sessionInstanceId?: string;
  /** The Daemon's structured outcome when the error kind alone is ambiguous. */
  readonly runtimeOutcome?: ModelCallRuntimeOutcome;
  /** Structured Daemon failure classification (e.g. `local_model_standby`). */
  readonly failureCode?: ModelInvoked["failure_code"];
  /** The Daemon stopped the call because its connection closed, it began
   * shutting down, or the caller cancelled it; the Runtime did not fail. */
  readonly canceled?: boolean;
  /** The Runtime reported structured rate-limit / quota exhaustion. */
  readonly rateLimited?: boolean;
  /** Pre-dispatch deferral while a connected Computer's initial Runtime
   * diagnostics are still backfilling (zero model frames dispatched). */
  readonly diagnosticsPending?: boolean;

  constructor(
    readonly kind: ModelCallErrorKind,
    message: string,
    options?: ErrorOptions & {
      readonly output?: string;
      readonly model?: string;
      readonly statefulSession?: boolean;
      readonly sessionInstanceId?: string;
      readonly runtimeOutcome?: ModelCallRuntimeOutcome;
      readonly failureCode?: ModelInvoked["failure_code"];
      readonly canceled?: boolean;
      readonly rateLimited?: boolean;
      readonly diagnosticsPending?: boolean;
    },
  ) {
    super(message, options);
    this.output = options?.output;
    this.model = options?.model;
    this.statefulSession = options?.statefulSession;
    this.sessionInstanceId = options?.sessionInstanceId;
    this.runtimeOutcome = options?.runtimeOutcome;
    this.failureCode = options?.failureCode;
    if (options?.canceled) this.canceled = true;
    if (options?.rateLimited) this.rateLimited = true;
    if (options?.diagnosticsPending) this.diagnosticsPending = true;
  }
}

/** A readiness check blocked the entire route, before a model ran.
 * A single failed invocation with runtime_unavailable is not such a check. */
export class ModelInvokeBlockedError extends ModelCallError {
  readonly computerId?: string;
  readonly runtimeType?: LocalRuntimeType;

  constructor(
    message: string,
    runtimeOutcome: ModelCallRuntimeOutcome = "runtime_unavailable",
    options?: {
      readonly diagnosticsPending?: boolean;
      readonly computerId?: string;
      readonly runtimeType?: LocalRuntimeType;
    },
  ) {
    super("runtime_unavailable", message, {
      runtimeOutcome,
      ...(options?.diagnosticsPending ? { diagnosticsPending: true } : {}),
    });
    if (options?.computerId !== undefined) this.computerId = options.computerId;
    if (options?.runtimeType !== undefined)
      this.runtimeType = options.runtimeType;
  }
}

/** Internal readiness snapshot. Do not propagate diagnostic text or credentials. */
export type ModelInvokeAvailability =
  | {
      readonly status:
        | RuntimeDiagnostic["status"]
        | "offline"
        | "reconciling"
        | "diagnostics_pending"
        | "unsupported"
        | "unknown";
    }
  | { readonly status: "upgrade_required"; readonly minimumVersion: string };

/** Whether a model call failed only because the owner's Computer is offline. */
export function isComputerOffline(error: unknown): boolean {
  return error instanceof ModelCallError
    ? error.kind === "computer_offline"
    : error instanceof Error &&
        error.message.startsWith(COMPUTER_OFFLINE_MESSAGE);
}

/** Whether a model call was deferred pre-dispatch while initial Runtime
 * diagnostics are still backfilling on a connected Local Computer. */
export function isInitialRuntimeDiagnosticsPending(
  error: unknown,
): error is ModelInvokeBlockedError & { readonly diagnosticsPending: true } {
  return (
    error instanceof ModelInvokeBlockedError &&
    error.diagnosticsPending === true
  );
}

/** Strips pre-dispatch diagnostics-pending classification once an earlier
 * attempt in the same operation already dispatched work to a runner. */
export function clearInitialRuntimeDiagnosticsPending(
  error: ModelInvokeBlockedError,
): ModelInvokeBlockedError {
  return new ModelInvokeBlockedError(error.message, error.runtimeOutcome, {
    ...(error.computerId !== undefined ? { computerId: error.computerId } : {}),
    ...(error.runtimeType !== undefined
      ? { runtimeType: error.runtimeType }
      : {}),
  });
}

/** Use the same safe guidance at preflight and when readiness changes in the queue. */
export function modelInvokeFailure(
  runtimeType: LocalRuntimeType,
  availability: ModelInvokeAvailability,
  options?: { readonly computerId?: string },
): ModelCallError | undefined {
  const runtime = runtimeType === "pi" ? "Pi" : `Runtime "${runtimeType}"`;
  switch (availability.status) {
    case "ready":
      return;
    case "offline":
    case "reconciling":
      return new ModelCallError(
        "computer_offline",
        availability.status === "offline"
          ? COMPUTER_OFFLINE_MESSAGE
          : `${COMPUTER_OFFLINE_MESSAGE}: reconnecting. Retry when it is ready.`,
      );
    case "diagnostics_pending":
      return new ModelInvokeBlockedError(
        `${runtime} initial diagnostics are still pending on the Local Computer. Retry once diagnostics finish.`,
        "runtime_unavailable",
        {
          diagnosticsPending: true,
          ...(options?.computerId !== undefined
            ? { computerId: options.computerId }
            : {}),
          runtimeType,
        },
      );
    case "upgrade_required":
      return new ModelInvokeBlockedError(
        `Update the Local Computer to ${availability.minimumVersion} or later for background calls on ${runtime}, or select a compatible Runtime.`,
        "unsupported",
      );
    case "unsupported":
      return new ModelInvokeBlockedError(
        `${runtime} does not support background model calls. Select a compatible Runtime.`,
        "unsupported",
      );
    case "authentication_required":
      return new ModelInvokeBlockedError(
        `Sign in to ${runtime} on the Local Computer to enable background calls.`,
        "auth_required",
      );
    case "incompatible":
      return new ModelInvokeBlockedError(
        `Update ${runtime} on the Local Computer or select a compatible Runtime.`,
        "runtime_incompatible",
      );
    case "not_installed":
      return new ModelInvokeBlockedError(
        `Install ${runtime} on the Local Computer or select another Runtime.`,
      );
    case "error":
      return new ModelInvokeBlockedError(
        `Check ${runtime} diagnostics on the Local Computer before retrying background calls.`,
      );
    case "unknown":
      return new ModelInvokeBlockedError(
        `${runtime} readiness is unknown. Check the Local Computer or select a ready Runtime.`,
      );
  }
}
