import type { RuntimeConfigTimingContext } from "./teamhub-runtime-state-client.js";
import type {
  ContextTargetResidency,
  ExecutionContextRef,
  SetTargetResidencyOptions,
} from "./context-ref.js";
import type {
  RunWakeKind,
  RunWakeSource,
} from "../agent-features/inbox-source/types.js";
import type { RuntimeExecutionFailure } from "./provider.js";
import type { AgentId, Message } from "./types.js";

/** A one-shot maintenance timer handed off to the registry on idle release. */
export interface DetachedMaintenanceTimer {
  readonly name: string;
  readonly dueAtMs: number;
}

/**
 * Unconfirmed or in-flight failure-sweep claim whose ownership survives
 * Context suspension, unbinding, or executor recreation inside ExecutorRegistry.
 */
export interface UnsettledFailureClaim {
  readonly claimId: string;
  possiblyCommitted: boolean;
  runId?: string;
  maxInputSequence?: string;
  aborted?: boolean;
}

/**
 * Pre-attempt TeamHub work-state boundary frozen before an activation or
 * failure sweep begins. Because ordinary Inbox enqueues and steers do not
 * advance `agent_execution_contexts.next_input_sequence` until `claim`, this
 * snapshot proves which queued Run and pending steers genuinely existed before
 * the attempt started.
 */
export interface FrozenWorkStateBoundary {
  readonly observationSeq: number;
  readonly hasQueuedRuns: boolean;
  readonly hasPendingWork: boolean;
  readonly nextQueuedRun?: {
    readonly runId: string;
    readonly sourceInboxIds: ReadonlySet<string>;
    readonly initialInputIds?: ReadonlySet<string>;
  };
  readonly steerInputIds: ReadonlySet<string>;
  readonly steerGroupIds: ReadonlySet<string>;
  readonly steerCreatedAtMs?: ReadonlyMap<string, number>;
}

/**
 * Snapshot of input revision, runtime readiness generation, and pre-attempt
 * work-state / sequence boundaries captured at the start of a restore or
 * activation attempt (before any async authority reads), so concurrent
 * arrivals during blocked reads are never swept into an exhausted or failed
 * batch — independent of cross-machine wall-clock skew and ordinary Inbox
 * semantics.
 */
export interface RestoreAttemptObservation {
  readonly freshInputRevisionAtStart: number;
  readonly readyWakeGenerationAtStart: number;
  /**
   * Authoritative TeamHub `next_input_sequence` (int64 decimal string) proven
   * BEFORE the attempt started. Auxiliary upper bound for trusted-turn and
   * document inputs; ordinary Inbox inputs rely on `workStateBoundary`.
   */
  readonly maxInputSequence?: string;
  /** True when the backing Context store supports authoritative TeamHub input sequences. */
  readonly sequenceAuthorityAvailable: boolean;
  /**
   * Pre-attempt work-state snapshot proven strictly newer than the last input
   * arrival on this Context. Undefined when stale or absent — destructive
   * sweeps MUST abandon (`boundary_unknown`) rather than widening post-start.
   */
  readonly workStateBoundary?: FrozenWorkStateBoundary;
  /** True when the Context's runtime state port supports work-state snapshots. */
  readonly workStateAuthorityAvailable: boolean;
}

/** Frozen steer group captured once at the start of a failure sweep. */
export interface FrozenSteerGroup {
  readonly groupId: string;
  readonly isRuntimeResponse: boolean;
  readonly targetRunId?: string;
  readonly inputIds: readonly string[];
  readonly maxSequence?: string;
  readonly messages: readonly Message[];
}

/**
 * Immutable boundary for one failure sweep (both inline activation failures and
 * retry-exhaustion sweeps). Reused across reconciliation retries so newly
 * arrived Runs and steers are never pulled into an old failure batch.
 */
export interface FrozenFailureBatch {
  readonly failure: RuntimeExecutionFailure;
  /**
   * Immutable authoritative TeamHub `next_input_sequence` upper bound (int64
   * decimal string) proven BEFORE the attempt started (auxiliary bound for
   * trusted-turn/document batches).
   */
  readonly maxInputSequence?: string;
  /**
   * Highest TeamHub `input.sequence` claimed and settled by this sweep itself
   * (since TeamHub's `claimRun` advances `context.next_input_sequence` for
   * ordinary Inbox Runs). Used with `maxInputSequence` as the upper bound for
   * the post-sweep conditional suspend CAS.
   */
  maxSettledInputSequence?: string;
  /**
   * TeamHub server `maxInputCreatedAtMs` of the first Run settled by this
   * exhausted batch (same-server clock reference for P2-1 multi-Run drain).
   */
  firstSettledRunCreatedAtMs?: number;
  /** True when the backing Context store supports authoritative TeamHub input sequences. */
  readonly sequenceAuthorityAvailable: boolean;
  /**
   * Immutable pre-attempt TeamHub work-state snapshot proving which queued head
   * Run and pending steers existed BEFORE the attempt started (even for
   * ordinary Inbox inputs that do not advance `context.next_input_sequence`).
   */
  readonly workStateBoundary?: FrozenWorkStateBoundary;
  /** True when work-state boundary authority is required before destructive sweeps. */
  readonly workStateAuthorityAvailable: boolean;
  readonly freshInputRevisionAtStart: number;
  readonly readyWakeGenerationAtStart: number;
  readonly wasRuntimeReadyAtStart: boolean;
  steerSnapshotTaken: boolean;
  readonly remainingSteerGroups: Map<string, FrozenSteerGroup>;
  readonly enqueuedSteerRunIds: Set<string>;
}

/**
 * Registry-backed handle for an inline activation failure sweep (such as
 * `authentication_required`, `model_not_offered`, or `cleanup_unconfirmed`),
 * unifying batch freezing and cross-instance claim reconciliation with the
 * retry-exhaustion path.
 */
export interface InlineFailureSweepSession {
  readonly batch: FrozenFailureBatch;
  readonly signal: AbortSignal;
  readonly shouldAbort: () => boolean;
  getClaim(): UnsettledFailureClaim | null;
  setClaim(claim: UnsettledFailureClaim | null): void;
  scheduleReconcile(error: unknown): void;
  onSnapshotUnavailable(
    error: unknown,
    reason?: "snapshot_error" | "boundary_unknown",
  ): void;
  complete(outcome: "completed" | "aborted", failedCount?: number): void;
}

/**
 * The registry state a Context executor consults. Everything kept per
 * Context key across executor instances (ownership, unbind and terminal
 * marks, lazy restores, restore retries, pending claim reconciles, the
 * lifecycle queue) stays in the registry; an executor only reaches it through
 * this port, so the registry imports the executor and never the reverse.
 * `TExecutor` is the executor class, kept generic so this port imports nothing
 * from it.
 */
export interface ExecutorHost<TExecutor, TRuntimeSettings> {
  /** The executor is the published instance of its Context key. */
  owns(executor: TExecutor): boolean;
  /** Published and still bound: not unbound by the Context store. */
  holds(executor: TExecutor): boolean;
  isClosing(): boolean;
  isDeletingAgent(agentId: AgentId): boolean;
  isTerminal(ref: ExecutionContextRef): boolean;
  hasLazyRestore(ref: ExecutionContextRef): boolean;
  clearLazyRestore(ref: ExecutionContextRef): void;
  /** Runs an operation in the Context's lifecycle queue. */
  runContext<T>(
    ref: ExecutionContextRef,
    operation: () => Promise<T>,
  ): Promise<T>;
  /** Runs an operation while the registry is open and tracks it for close. */
  duringOpen<T>(operation: () => Promise<T>): Promise<T>;
  trackBackground(
    operation: Promise<unknown>,
    ref: ExecutionContextRef,
    event: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void;
  withConfigTiming<T>(
    ref: ExecutionContextRef,
    phase: RuntimeConfigTimingContext["phase"],
    operation: () => T,
  ): T;
  persistTargetResidency(
    ref: ExecutionContextRef,
    targetResidency: ContextTargetResidency,
    options?: SetTargetResidencyOptions & { readonly onPersisted?: () => void },
  ): Promise<"updated" | "aborted">;
  releaseIdleContext(
    executor: TExecutor,
    detachedTimers?: readonly DetachedMaintenanceTimer[],
  ): Promise<void>;
  assertAgentAvailable(agentId: AgentId): void;
  assertActivationReady(agentId: AgentId, revision: string): Promise<void>;
  /**
   * Checks the Agent registration before an activation. A pending
   * registration schedules a restore retry and rethrows.
   */
  checkActivationOrDefer(
    executor: TExecutor,
    pendingFailure?: unknown,
  ): Promise<void>;
  isRecoverableRestoreFailure(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    error: unknown,
  ): boolean;
  shouldSuspendRestoreFailure(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    error: unknown,
  ): boolean;
  /** Schedules a restore retry for an input whose activation failed recoverably. */
  retryActivationLater(executor: TExecutor, error: unknown): Promise<void>;
  /** Whether a suspended Context may be activated now for maintenance. */
  canRunMaintenance(runtime: Readonly<TRuntimeSettings>): boolean;
  /** The Agent's Runtime or placement changed after this executor was created. */
  isSuperseded(executor: TExecutor): Promise<boolean>;
  /**
   * Synchronously records foreground input arrival before awaiting per-Context
   * lifecycle locks, so in-flight background preparation or failure sweeps
   * never roll back or kill newly arrived work.
   */
  noteInputArrived(
    ref: ExecutionContextRef,
    source?: "queued" | "steered" | "foreground" | "control" | "scan",
  ): void;
  /**
   * Queued input that the executor cannot take up directly: activation and
   * any Runtime replacement go through the Context's lifecycle queue.
   */
  takeUpQueuedInputSlow(
    executor: TExecutor,
    kind: RunWakeKind,
    source?: RunWakeSource,
    replayedBeforePublish?: boolean,
  ): Promise<void>;
  /**
   * Captures the attempt-start input revision, runtime-ready generation, and
   * wall-clock cutoff before async activation work starts.
   */
  captureAttemptObservation?(
    ref: ExecutionContextRef,
    runtime: Readonly<TRuntimeSettings>,
  ): RestoreAttemptObservation;
  /**
   * Starts a frozen, registry-tracked inline failure sweep so activation
   * failures (`authentication_required`, `model_not_offered`,
   * `cleanup_unconfirmed`) share batch boundaries and unconfirmed-claim
   * reconciliation with retry-exhaustion sweeps.
   */
  beginInlineFailureSweep?(
    executor: TExecutor,
    failure: RuntimeExecutionFailure,
    observedBefore?: RestoreAttemptObservation,
  ): InlineFailureSweepSession;
  /**
   * Requeues any pending unconfirmed failure-sweep claim under its original
   * `claim_id` before a newly activated RunLoop starts claiming Runs.
   */
  reconcilePendingFailureClaimBeforeActivation?(
    executor: TExecutor,
  ): Promise<void>;
}
