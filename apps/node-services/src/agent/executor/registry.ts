import { isDeepStrictEqual } from "node:util";
import { asError } from "@linger/service-kit";
import type { BuiltinAgentFeatures } from "../agent-features/builtin.js";
import type { ContextBootstrap } from "../agent-features/contracts.js";
import type {
  RunWakeKind,
  RunWakeSource,
} from "../agent-features/inbox-source/types.js";
import {
  createAgentLogger,
  type AgentLogger,
} from "../observability/agent-log.js";
import {
  AgentTeardownCoordinator,
  runAgentDeleteTeardown,
  runAgentSuspendTeardown,
  type AgentTeardownRuntime,
} from "./agent-lifecycle-teardown.js";
import {
  AgentIdentityResolutionError,
  AgentManagerError,
  isActivationPending,
  type AgentDeletionOptions,
  type AgentIdentityResolutionErrorKind,
  type AgentManager as AgentManagerContract,
  type AgentRegistrationIdentityReservation,
  type ExecutionContextMessageDelivery,
} from "./agent-manager-api.js";
import {
  ContextExecutor,
  requeueUnsettledFailureClaimWithState,
  settleDetachedFailureClaimWithState,
  TerminalExecutionContextError,
  type ExecutorServices,
  type PreparationSource,
} from "./context-executor.js";
import {
  encodeExecutionContextRef,
  type ContextTargetResidency,
  type ExecutionContextRecord,
  type ExecutionContextRef,
  type ExecutionContextStore,
  type SetTargetResidencyOptions,
} from "./context-ref.js";
import {
  currentWorkStateObservationSeq,
  isNonRetryableClaimReconcileError,
} from "./context-runtime-state.js";
import type {
  DetachedMaintenanceTimer,
  ExecutorHost,
  FrozenFailureBatch,
  FrozenWorkStateBoundary,
  InlineFailureSweepSession,
  RestoreAttemptObservation,
  UnsettledFailureClaim,
} from "./executor-host.js";
import {
  type AgentUpdate,
  type Ghost,
  type GhostInput,
  type GhostRegistration,
  type GhostStore,
  snapshotGhost,
} from "./ghost.js";
import {
  unavailableRuntimeHistory,
  type RuntimeHistoryInspection,
  type RuntimeHistoryOptions,
} from "./history.js";
import { AgentLifecycleCoordinator } from "./lifecycle-coordinator.js";
import {
  isSupportedLocalRuntimeType,
  type LocalRuntimeType,
  type ProviderPresencePrepareOptions,
  type RuntimeExecutionFailure,
} from "./provider.js";
import { classifiedRunFailure } from "./run-failure-classification.js";
import { isLocalComputerOfflineError } from "../runner-gateway/local-computer-management.js";
import { LocalRuntimeAdmissionUnavailableError } from "../runner-gateway/runner-gateway-errors.js";
import {
  ConcurrencyLimiter,
  type ContextPreparationOutcome,
} from "./restart-restore.js";
import {
  isTeamHubNotFound,
  TeamHubRuntimeStateError,
  withRuntimeConfigTimingContext,
  type RuntimeConfigTimingContext,
} from "./teamhub-runtime-state-client.js";
import type {
  ActorId,
  AgentId,
  AgentIdentityResolver,
  AgentManagerStatus,
  AgentUpdateOptions,
  Message,
  RegisteredAgent,
  ResolvedAgentIdentity,
  RunCancellationStatus,
} from "./types.js";

interface ScheduledDetachedTimer {
  readonly ref: Readonly<ExecutionContextRef>;
  readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_DETACHED_TIMER_DELAY_MS = 2_147_483_647;

interface PendingContext<TRuntimeSettings> {
  readonly agentId: AgentId;
  readonly promise: Promise<ContextExecutor<TRuntimeSettings>>;
}

interface AdmissionCycleAnchor {
  readonly startedMonotonicMs: number;
  readonly startFreshInputRevision: number;
  /**
   * Original head queued Run and its exact pre-exhaustion `initial_input_ids`
   * captured when the admission cycle began (or when advancing to the next
   * pre-existing Run). Never widened for the same `runId` across retries or
   * `exhausted_resnapshot`, so same-Inbox messages coalesced into a queued Run
   * are always detected and requeued.
   */
  frozenHeadRun?: {
    readonly runId: string;
    readonly initialInputIds: ReadonlySet<string>;
  };
  /** Pre-exhaustion pending steer input IDs that belong to this cycle. */
  readonly exhaustedSteerInputIds?: ReadonlySet<string>;
  /**
   * TeamHub server `maxInputCreatedAtMs` of the first Run settled in this
   * exhausted cycle, providing a skew-immune same-server batch reference for
   * draining multiple pre-existing Runs (P2-1).
   */
  firstSettledRunCreatedAtMs?: number;
}

interface PendingClaimReconcile<TRuntimeSettings> {
  readonly key: string;
  readonly ref: Readonly<ExecutionContextRef>;
  readonly runtime: TRuntimeSettings;
  readonly bootstrap: ContextBootstrap;
  readonly configurationRevision: string;
  mode:
    | "fail_and_suspend"
    | "fail_inline"
    | "requeue_only"
    | "await_recovery"
    | "exhausted_resnapshot";
  skipSuspendAfterFinish: boolean;
  externallySuspended: boolean;
  readonly error?: unknown;
  batch: FrozenFailureBatch;
  claim: UnsettledFailureClaim | null;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  pausedReason?: "fatal_error" | "budget_exhausted" | "snapshot_unavailable";
  /** Monotonic token invalidating superseded queued background callbacks. */
  dispatchToken: number;
  /** Token of a queued background reconcile awaiting or running its turn. */
  scheduledToken: number | null;
  /**
   * Non-null ONLY while leaf TeamHub HTTP reconcile operations are actively
   * executing (never while queued behind `runContext`, and never spanning
   * `context.requestSuspend`), preserving strict lock partial order.
   */
  executingPromise: Promise<void> | null;
  /** Incremented on every explicit recovery trigger (runtime-ready or fresh input). */
  wakeGeneration: number;
  /** Admission-cycle metadata carried into `exhausted_resnapshot` & multi-Run drain. */
  cycleAnchor?: AdmissionCycleAnchor;
}

interface InlineSnapshotRetryOrigin {
  readonly failure: RuntimeExecutionFailure;
  readonly configurationRevision: string;
}

interface DeferredContextRestore<TRuntimeSettings> {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly record: ExecutionContextRecord;
  readonly bootstrap: ContextBootstrap;
  readonly runtime: TRuntimeSettings;
  readonly retryAttempt: number;
  /** Consecutive retries spent per bounded failure category. */
  readonly retryCountsByCategory?: ReadonlyMap<string, number>;
  /** Scheduled by a successful unbind cleanup, not by a failed activation. */
  readonly afterUnbind?: boolean;
  /** Backoff timer scheduled after a sweep aborted without a newer external wake. */
  readonly afterAbortedSweep?: boolean;
  /**
   * Provenance of a bounded inline snapshot retry so subsequent transient
   * `getContext` / `active` POST errors continue charging the same 5-attempt
   * budget instead of falling into unbounded restore retries.
   */
  readonly inlineSnapshotOrigin?: InlineSnapshotRetryOrigin;
  /** True when a matching runtime-ready event may short-circuit this timer. */
  readonly wakeOnRuntimeReady?: boolean;
  /** Ready generation that triggered this retry, preventing zero-time reentry. */
  readonly triggeredByReadyGeneration?: number;
  /** Consecutive immediate ready-triggered retries without sleeping on backoff. */
  readonly consecutiveImmediateReadyRetries?: number;
  /** Admission-cycle metadata preserved across bounded admission retries. */
  readonly cycleAnchor?: AdmissionCycleAnchor;
}

interface InFlightRestoreAttempt<TRuntimeSettings> {
  readonly key: string;
  readonly ref: ExecutionContextRef;
  readonly runtime: TRuntimeSettings;
  wokenByReadyGeneration: number;
  readonly readyGenerationAtStart: number;
  readonly consecutiveImmediateReadyRetries: number;
  readonly wasWakeOnRuntimeReady: boolean;
  readonly observedBefore: RestoreAttemptObservation;
  readonly cycleAnchor?: AdmissionCycleAnchor;
}

export interface ContextRestoreFailure<TRuntimeSettings> {
  readonly error: unknown;
  readonly ref: Readonly<ExecutionContextRef>;
  readonly runtime: Readonly<TRuntimeSettings>;
}

export interface ContextRestoreRetryFailure<
  TRuntimeSettings,
> extends ContextRestoreFailure<TRuntimeSettings> {
  readonly retryAttempt: number;
}

export type ContextRestoreTarget<TRuntimeSettings> = Omit<
  ContextRestoreFailure<TRuntimeSettings>,
  "error"
>;

export interface ContextRestoreRecovery<TRuntimeSettings> {
  readonly isRecoverable: (
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ) => boolean;
  readonly shouldSuspend?: (
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ) => boolean;
  readonly maxRetryAttempts?:
    | number
    | ((
        failure: ContextRestoreFailure<TRuntimeSettings>,
      ) => number | undefined);
  /**
   * Classifies bounded retry failures into independent retry-budget categories
   * so one failure class (e.g. transient MCP) cannot consume another class's
   * budget (e.g. Local Runtime admission unavailability).
   */
  readonly retryCategory?: (
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ) => string | undefined;
  /**
   * Whether a runtime-ready transition may short-circuit this failure's
   * backoff timer and in-flight retry deferral. Unrelated failure classes
   * (such as `transient_mcp`) must return `false`.
   */
  readonly canWakeOnRuntimeReady?: (
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ) => boolean;
  readonly retryDelayMs?:
    | number
    | ((failure: ContextRestoreRetryFailure<TRuntimeSettings>) => number);
  /** Structured failure applied to pending queued Runs when retry budget exhausts. */
  readonly exhaustedRunFailure?: (
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ) => RuntimeExecutionFailure | undefined;
  /** Live readiness probe used to abort stale exhaustion sweeps and missed ready races. */
  readonly isRuntimeReady?: (runtime: Readonly<TRuntimeSettings>) => boolean;
  /** Per-runtime readiness generation key (e.g. `${computerId}\0${runtimeType}`). */
  readonly readyScopeKey?: (
    runtime: Readonly<TRuntimeSettings>,
  ) => string | undefined;
  /** Per-computer fallback readiness generation key for legacy 1-arg ready listeners. */
  readonly computerScopeKey?: (
    runtime: Readonly<TRuntimeSettings>,
  ) => string | undefined;
}

export interface ExecutorRegistryDependencies<TRuntimeSettings> {
  readonly identityResolver: AgentIdentityResolver;
  /** The Runtime services every Context executor activates with. */
  readonly executorServices: ExecutorServices<TRuntimeSettings>;
  /**
   * Per-Context composition from the explicitly assembled feature set. The
   * Manager passes its narrow host capabilities for each bound instance;
   * feature factories and shared services are bound at the composition root.
   */
  readonly features: Pick<BuiltinAgentFeatures, "composeContext">;
  readonly parseRuntime?: (value: unknown) => TRuntimeSettings;
  readonly ghostStore: GhostStore<TRuntimeSettings>;
  readonly contextStore: ExecutionContextStore;
  readonly identityNotFoundGracePeriodMs?: number;
  readonly restoreRecovery?: ContextRestoreRecovery<TRuntimeSettings>;
  readonly restoreConcurrency?: number;
  readonly restorePriority?: (
    target: ContextRestoreTarget<TRuntimeSettings>,
  ) => number;
  readonly shouldActivateOnRestore?: (
    target: ContextRestoreTarget<TRuntimeSettings>,
  ) => Promise<boolean>;
  readonly shouldPrepareContext?: (
    target: ContextRestoreTarget<TRuntimeSettings>,
  ) => boolean;
  /**
   * Best-effort activation without input while a Human is in a Room. allows
   * returns true only when the Context may be pre-activated right now; it must
   * never wake a Computer.
   */
  readonly presencePreparation?: {
    allows(target: ContextRestoreTarget<TRuntimeSettings>): boolean;
  };
  /** Reads persisted History for a Context without binding it; absent means materialize. */
  readonly inspectDetachedHistory?: (input: {
    ref: ExecutionContextRef;
    runtime: TRuntimeSettings;
    options: RuntimeHistoryOptions;
  }) => Promise<RuntimeHistoryInspection>;
  /**
   * Whether a suspended Context may be activated now for feature maintenance.
   * Maintenance never waits for or wakes an offline Computer; absent means
   * timer-driven maintenance runs only on already active Contexts.
   */
  readonly canRunMaintenance?: (runtime: Readonly<TRuntimeSettings>) => boolean;
  /**
   * Hands a held Run wake back to the wake router once its Context can take
   * it up, so a queued Message never waits for the periodic waiting-Run scan.
   */
  readonly redeliverWake?: (
    contextKey: string,
    kind: RunWakeKind,
    source?: RunWakeSource,
  ) => void;
}

const IDENTITY_RETRY_INITIAL_DELAY_MS = 250;
const IDENTITY_RETRY_MAX_DELAY_MS = 30_000;
const IDENTITY_NOT_FOUND_GRACE_PERIOD_MS = 2 * 60_000;
const RESTORE_CONCURRENCY = 5;
const RESTORE_RETRY_DELAY_MS = 1_000;
const MAX_PENDING_CLAIM_RECONCILE_ATTEMPTS = 12;
const MAX_INLINE_SNAPSHOT_RETRY_ATTEMPTS = 5;
const MAX_EXHAUSTED_RESNAPSHOT_ATTEMPTS = 4;
const MAX_CONSECUTIVE_IMMEDIATE_READY_RETRIES = 3;
const CONTEXT_PREPARATION_CONCURRENCY = 5;
const PRESENCE_PREPARATION_CONCURRENCY = 10;
const PRESENCE_PREPARATION_QUEUE_TIMEOUT_MS = 30_000;

/**
 * The process's Context executors: Agent identities and Ghosts, one
 * executor per Context instance, restore, preparation, deletion and close.
 * Per-key state that outlives an executor instance lives here.
 */
export class ExecutorRegistry<
  TRuntimeSettings,
> implements AgentManagerContract<TRuntimeSettings> {
  readonly #identityResolver: AgentIdentityResolver;
  readonly #executorServices: ExecutorServices<TRuntimeSettings>;
  readonly #parseRuntime: (value: unknown) => TRuntimeSettings;
  readonly #ghostStore: GhostStore<TRuntimeSettings>;
  readonly #contextStore: ExecutionContextStore;
  readonly #features: Pick<BuiltinAgentFeatures, "composeContext">;
  readonly #identityNotFoundGracePeriodMs: number;
  readonly #contexts = new Map<string, ContextExecutor<TRuntimeSettings>>();
  readonly #inspectDetachedHistory?: ExecutorRegistryDependencies<TRuntimeSettings>["inspectDetachedHistory"];
  readonly #canRunMaintenance?: ExecutorRegistryDependencies<TRuntimeSettings>["canRunMaintenance"];
  readonly #contextPromises = new Map<
    string,
    PendingContext<TRuntimeSettings>
  >();
  readonly #contextRevisionPromises = new Map<
    string,
    Promise<ContextExecutor<TRuntimeSettings>>
  >();
  readonly #terminalContextKeys = new Set<string>();
  readonly #terminalContextStops = new Map<string, Promise<void>>();
  readonly #bootstrapHints = new Map<string, ContextBootstrap>();
  readonly #resolvedIdentities = new Map<AgentId, ResolvedAgentIdentity>();
  readonly #identityPromises = new Map<
    AgentId,
    Promise<ResolvedAgentIdentity>
  >();
  readonly #identityRetryAttempts = new Map<AgentId, number>();
  readonly #identityResolutionStartedAt = new Map<AgentId, number>();
  readonly #identityTerminalFailures = new Map<AgentId, unknown>();
  readonly #identityRetryTimers = new Map<
    AgentId,
    ReturnType<typeof setTimeout>
  >();
  readonly #deletingAgents = new Set<AgentId>();
  readonly #teardownCoordinator = new AgentTeardownCoordinator();
  readonly #agentLifecycle = new AgentLifecycleCoordinator();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #deferredContextRestores = new Map<
    string,
    DeferredContextRestore<TRuntimeSettings>
  >();
  readonly #pendingClaimReconciles = new Map<
    string,
    PendingClaimReconcile<TRuntimeSettings>
  >();
  readonly #inFlightRestoreAttempts = new Map<
    string,
    InFlightRestoreAttempt<TRuntimeSettings>[]
  >();
  readonly #readyWakeGenerations = new Map<string, number>();
  #globalReadyWakeGeneration = 0;
  #nextInputRevision = 0;
  readonly #contextWakeRevisions = new Map<string, number>();
  readonly #contextFreshInputRevisions = new Map<string, number>();
  readonly #inputArrivedAtStoreObservationSeq = new Map<string, number>();
  readonly #inputArrivedAtWorkStateSeq = new Map<string, number>();
  readonly #inlineSnapshotRetryAttempts = new Map<string, number>();
  readonly #activeInputRevisionObservers = new Map<string, number>();
  readonly #pendingScanWakes = new Map<string, number>();
  #restoreInProgress = 0;
  readonly #restoreDemandedContextKeys = new Set<string>();
  readonly #preparationContextKeys = new Set<string>();
  readonly #preparationRequests = new Map<string, { retry: boolean }>();
  readonly #logger = createAgentLogger({ component: "agent-manager" });
  readonly #restoreRecovery?: ContextRestoreRecovery<TRuntimeSettings>;
  readonly #restorePriority?: ExecutorRegistryDependencies<TRuntimeSettings>["restorePriority"];
  readonly #shouldActivateOnRestore:
    | ExecutorRegistryDependencies<TRuntimeSettings>["shouldActivateOnRestore"]
    | undefined;
  readonly #restoreOperations: ConcurrencyLimiter;
  readonly #lazyRestoreReasons = new Map<
    string,
    "restart" | "unused_preparation"
  >();
  readonly #shouldPrepareContext:
    | ExecutorRegistryDependencies<TRuntimeSettings>["shouldPrepareContext"]
    | undefined;
  readonly #preparationOperations = new ConcurrencyLimiter(
    CONTEXT_PREPARATION_CONCURRENCY,
    "contextPreparationConcurrency",
  );
  readonly #presencePreparation?: ExecutorRegistryDependencies<TRuntimeSettings>["presencePreparation"];
  readonly #presencePreparationOperations = new ConcurrencyLimiter(
    PRESENCE_PREPARATION_CONCURRENCY,
    "presencePreparationConcurrency",
  );
  readonly #unboundContextKeys = new Set<string>();
  readonly #unboundStopAttempts = new Map<string, number>();
  // One-shot feature maintenance timers handed off when an idle Context is
  // released from this process, keyed by Context key then timer name.
  readonly #detachedMaintenanceTimers = new Map<
    string,
    Map<string, ScheduledDetachedTimer>
  >();
  // Wakes a Context received while it was stopping for an unbind, replaced,
  // or waiting for a deferred restore. The wake router delivered them once;
  // without this they would wait for the periodic waiting-Run scan.
  readonly #heldWakes = new Map<string, Map<RunWakeKind, RunWakeSource>>();
  readonly #lastExhaustedSuspendAt = new Map<string, number>();
  readonly #redeliverWake?: ExecutorRegistryDependencies<TRuntimeSettings>["redeliverWake"];
  readonly #restoreRetryDelayMs:
    | number
    | ((failure: ContextRestoreRetryFailure<TRuntimeSettings>) => number);
  readonly #host: ExecutorHost<
    ContextExecutor<TRuntimeSettings>,
    TRuntimeSettings
  > = {
    owns: (context) => this.#contexts.get(context.key) === context,
    holds: (context) =>
      this.#contexts.get(context.key) === context &&
      !this.#unboundContextKeys.has(context.key),
    isClosing: () => this.#closePromise !== null,
    isDeletingAgent: (agentId) => this.#deletingAgents.has(agentId),
    isTerminal: (ref) =>
      this.#terminalContextKeys.has(encodeExecutionContextRef(ref)),
    hasLazyRestore: (ref) =>
      this.#lazyRestoreReasons.has(encodeExecutionContextRef(ref)),
    clearLazyRestore: (ref) => {
      this.#lazyRestoreReasons.delete(encodeExecutionContextRef(ref));
    },
    runContext: (ref, operation) =>
      this.#agentLifecycle.runContext(ref, operation),
    duringOpen: (operation) => this.#duringOpen(operation),
    trackBackground: (operation, ref, event, fields) =>
      this.#trackBackground(operation, ref, event, fields),
    withConfigTiming: (ref, phase, operation) =>
      this.#withConfigTiming(ref, phase, operation),
    persistTargetResidency: (ref, targetResidency, options) =>
      this.#persistTargetResidency(ref, targetResidency, options),
    releaseIdleContext: (context, detachedTimers) =>
      this.#releaseIdleContext(context.ref, context, detachedTimers),
    assertAgentAvailable: (agentId) => this.#assertAgentAvailable(agentId),
    assertActivationReady: (agentId, revision) =>
      this.#assertActivationReady(agentId, revision),
    checkActivationOrDefer: (context, pendingFailure) =>
      this.#checkActivationOrDefer(context, pendingFailure),
    isRecoverableRestoreFailure: (ref, runtime, error) =>
      this.#isRecoverableRestoreFailure(ref, runtime, error),
    shouldSuspendRestoreFailure: (ref, runtime, error) =>
      this.#shouldSuspendRestoreFailure(ref, runtime, error),
    retryActivationLater: async (context, error) => {
      if (this.#closePromise || this.#closeAbort.signal.aborted) return;
      const record = await this.#contextStore.get(
        context.ref,
        this.#closeAbort.signal,
      );
      if (record && !this.#closePromise && !this.#closeAbort.signal.aborted)
        await this.#scheduleRestoreRetry(
          record,
          "restored",
          context.runtime,
          error,
          1,
        );
    },
    canRunMaintenance: (runtime) => this.#canRunMaintenance?.(runtime) === true,
    isSuperseded: (context) => this.#isSuperseded(context),
    noteInputArrived: (ref, source) => this.noteInputArrived(ref, source),
    takeUpQueuedInputSlow: (context, kind, source, replayedBeforePublish) =>
      this.#takeUpQueuedInputSlow(context, kind, source, replayedBeforePublish),
    captureAttemptObservation: (ref, runtime) =>
      this.#captureRestoreAttemptObservation(ref, runtime),
    beginInlineFailureSweep: (context, failure, observedBefore) =>
      this.#beginInlineFailureSweep(context, failure, observedBefore),
    reconcilePendingFailureClaimBeforeActivation: (context) =>
      this.#reconcilePendingFailureClaimBeforeActivation(context),
  };
  #unsubscribeContextStore: (() => void) | null = null;
  #unsubscribeContextUnbind: (() => void) | null = null;
  readonly #closeAbort = new AbortController();
  #closePromise: Promise<void> | null = null;

  constructor(options: ExecutorRegistryDependencies<TRuntimeSettings>) {
    this.#identityResolver = options.identityResolver;
    this.#executorServices = options.executorServices;
    this.#parseRuntime =
      options.parseRuntime ?? ((value) => value as TRuntimeSettings);
    this.#ghostStore = options.ghostStore;
    this.#contextStore = options.contextStore;
    this.#contextStore.bindAbortSignal?.(this.#closeAbort.signal);
    this.#features = options.features;
    this.#inspectDetachedHistory = options.inspectDetachedHistory;
    this.#canRunMaintenance = options.canRunMaintenance;
    this.#redeliverWake = options.redeliverWake;
    this.#identityNotFoundGracePeriodMs =
      options.identityNotFoundGracePeriodMs ??
      IDENTITY_NOT_FOUND_GRACE_PERIOD_MS;
    if (
      !Number.isSafeInteger(this.#identityNotFoundGracePeriodMs) ||
      this.#identityNotFoundGracePeriodMs < 0
    ) {
      throw new TypeError(
        "identityNotFoundGracePeriodMs must be a non-negative safe integer",
      );
    }
    this.#restoreRecovery = options.restoreRecovery;
    this.#restorePriority = options.restorePriority;
    this.#shouldActivateOnRestore = options.shouldActivateOnRestore;
    this.#shouldPrepareContext = options.shouldPrepareContext;
    this.#presencePreparation = options.presencePreparation;
    this.#restoreOperations = new ConcurrencyLimiter(
      options.restoreConcurrency ?? RESTORE_CONCURRENCY,
      "restoreConcurrency",
    );
    this.#restoreRetryDelayMs =
      options.restoreRecovery?.retryDelayMs ?? RESTORE_RETRY_DELAY_MS;
    if (
      typeof this.#restoreRetryDelayMs === "number" &&
      (!Number.isSafeInteger(this.#restoreRetryDelayMs) ||
        this.#restoreRetryDelayMs < 1)
    ) {
      throw new TypeError(
        "restore retry delay must be a positive safe integer",
      );
    }
  }

  async registerAgent(
    registration: GhostRegistration<TRuntimeSettings>,
    identity: AgentRegistrationIdentityReservation,
  ): Promise<RegisteredAgent> {
    return this.#duringOpen(async () => {
      const startedAt = Date.now();
      const { agentId } = identity;
      this.#assertAgentAvailable(agentId);
      const ghost = this.#snapshotGhost({ agentId, ...registration });
      const inserted = await this.#ghostStore.insert(ghost);
      if (inserted === "inserted") {
        this.#assertAgentAvailable(agentId);
        this.#logger
          .child({
            agentId,
            agentName: ghost.agent.name,
            tenantId: ghost.tenantId,
          })
          .log("info", "agent.registered", {
            revision: ghost.revision,
            durationMs: elapsedMs(startedAt),
          });
        return { agentId, revision: ghost.revision };
      }

      const existing = await this.#ghostStore.get(agentId);
      if (existing && sameRegistration(existing, ghost)) {
        this.#assertAgentAvailable(agentId);
        return { agentId, revision: ghost.revision };
      }
      throw new AgentManagerError(
        "agent_registration_conflict",
        `Agent identity "${agentId}" has different registration input`,
      );
    });
  }

  async getGhost(
    agentId: AgentId,
  ): Promise<Readonly<Ghost<TRuntimeSettings>> | null> {
    return this.#duringOpen(async () => {
      const ghost = await this.#ghostStore.get(agentId);
      return ghost ? this.#snapshotGhost(ghost) : null;
    });
  }

  async refreshAgent(
    agentId: AgentId,
  ): Promise<Readonly<Ghost<TRuntimeSettings>> | null> {
    return this.#duringOpen(async () => {
      try {
        await this.#ghostStore.refresh?.(agentId);
      } catch (error) {
        // TeamHub serves the configuration of active registrations only.
        if (isTeamHubNotFound(error)) return null;
        throw error;
      }
      const ghost = await this.#ghostStore.get(agentId);
      return ghost ? this.#snapshotGhost(ghost) : null;
    });
  }

  async updateAgent(
    agentId: AgentId,
    update: AgentUpdate<TRuntimeSettings>,
    options: AgentUpdateOptions = {},
  ): Promise<RegisteredAgent> {
    return this.#duringOpen(() => {
      // A preparation carries no input, yet holds the shared lifecycle lock
      // until its activation deadline; the replacement discards its Runtime.
      // Real input clears preparation synchronously, so it is never aborted.
      for (const context of this.#contexts.values()) {
        if (context.ref.agentId === agentId && context.preparation !== null)
          context.abortActivation(
            new Error("Agent configuration is being replaced"),
          );
      }
      return this.#agentLifecycle.run(agentId, async () => {
        const current = await this.#ghostStore.get(agentId);
        if (!current) {
          throw new AgentManagerError(
            "agent_not_registered",
            `Agent "${agentId}" is not registered`,
          );
        }
        const next = this.#snapshotGhost({
          ...current,
          revision: update.revision,
          agent: update.agent,
          runtime: update.runtime,
          resources: update.resources,
        });
        const replacementIsCurrent =
          current.revision === update.revision &&
          isDeepStrictEqual(current, next);
        // A restart can load the reserved revision before its Runner converges.
        // Replays must still validate, dispose and rebind before returning.
        if (
          replacementIsCurrent &&
          !options.beforeReplacement &&
          !options.afterLoadedContextsDisposed
        ) {
          await this.#restoreAgentContexts(agentId);
          return { agentId, revision: current.revision };
        }
        if (
          !replacementIsCurrent &&
          current.revision !== update.expectedRevision &&
          !(await this.#ghostStore.isReplacementCurrent?.(agentId, next))
        ) {
          throw new AgentManagerError(
            "agent_revision_conflict",
            `Agent "${agentId}" configuration revision changed`,
          );
        }
        if (!this.#ghostStore.replace) {
          throw new AgentManagerError(
            "invalid_state",
            "Ghost store does not support configuration updates",
          );
        }

        const contexts = [...this.#contexts.values()].filter(
          (context) => context.ref.agentId === agentId,
        );
        if (this.#agentHasInFlightContextWork(agentId, contexts)) {
          throw new AgentManagerError(
            "agent_busy",
            `Agent "${agentId}" is busy`,
          );
        }
        await options.beforeReplacement?.();
        if (this.#agentHasInFlightContextWork(agentId, contexts)) {
          throw new AgentManagerError(
            "agent_busy",
            `Agent "${agentId}" is busy`,
          );
        }

        for (const context of contexts) {
          await this.#disposeLoadedContext(context);
        }
        await options.afterLoadedContextsDisposed?.();
        const replacement = replacementIsCurrent
          ? "updated"
          : await this.#ghostStore.replace(
              agentId,
              update.expectedRevision,
              next,
            );
        if (replacement === "not_found") {
          throw new AgentManagerError(
            "agent_not_registered",
            `Agent "${agentId}" is not registered`,
          );
        }
        if (replacement === "revision_conflict") {
          throw new AgentManagerError(
            "agent_revision_conflict",
            `Agent "${agentId}" configuration revision changed`,
          );
        }
        await this.#restoreAgentContexts(agentId);
        return { agentId, revision: next.revision };
      });
    });
  }

  async restore(options?: {
    readonly onlyUnmaterialized?: boolean;
  }): Promise<void> {
    this.#assertOpen();
    this.#restoreInProgress += 1;
    const operation = this.#duringOpen(async () => {
      const startedAt = Date.now();
      this.#startContextStoreSync();
      const configurationFailures = new Map<AgentId, unknown>();
      const ghosts = await this.#ghostStore.list(
        undefined,
        (agentId, error) => {
          configurationFailures.set(agentId, error);
        },
      );
      const storedRecords = await this.#contextStore.list();
      for (const record of storedRecords) {
        if (record.terminalReason !== undefined) {
          this.#terminalContextKeys.add(encodeExecutionContextRef(record.ref));
        }
      }
      const records = new Map<
        string,
        {
          readonly bootstrap: ContextBootstrap;
          readonly record: ExecutionContextRecord;
        }
      >(
        storedRecords
          .filter((record) => record.terminalReason === undefined)
          .map((record) => [
            encodeExecutionContextRef(record.ref),
            { bootstrap: "restored", record },
          ]),
      );

      const ghostsByAgentId = new Map(
        ghosts.map((ghost) => [ghost.agentId, ghost] as const),
      );
      let activationCandidateCount = 0;
      let deferredActiveCount = 0;
      const restoreRecords = [...records.values()];
      if (this.#restorePriority || this.#restoreDemandedContextKeys.size > 0) {
        restoreRecords.sort((left, right) => {
          const leftGhost = ghostsByAgentId.get(left.record.ref.agentId);
          const rightGhost = ghostsByAgentId.get(right.record.ref.agentId);
          if (!leftGhost || !rightGhost) return 0;
          return (
            this.#restorePriorityFor(left.record.ref, leftGhost.runtime) -
            this.#restorePriorityFor(right.record.ref, rightGhost.runtime)
          );
        });
      }
      const outcomes = await Promise.allSettled(
        restoreRecords.map(({ bootstrap, record }) =>
          this.#restoreOperations.run(
            async () => {
              const contextKey = encodeExecutionContextRef(record.ref);
              if (options?.onlyUnmaterialized && this.#contexts.has(contextKey))
                return;
              this.#restoreDemandedContextKeys.delete(contextKey);
              // A failed configuration read is not deletion or permission to
              // create a fallback Runtime. Other Agents still restore normally.
              if (configurationFailures.has(record.ref.agentId))
                throw configurationFailures.get(record.ref.agentId);
              const ghost = await this.#ghostStore.get(record.ref.agentId);
              if (!ghost) {
                throw new AgentManagerError(
                  "agent_not_registered",
                  `Execution Context ${encodeExecutionContextRef(record.ref)} has no registered Agent`,
                );
              }
              await this.#withInFlightRestoreAttempt(
                record.ref,
                ghost.runtime,
                async (inFlightAttempt) => {
                  const releaseObserver =
                    this.#beginInputRevisionObserver(contextKey);
                  const observedBefore = this.#captureRestoreAttemptObservation(
                    record.ref,
                    ghost.runtime,
                  );
                  try {
                    const shouldActivate =
                      await this.#restoreRequiresActivation(
                        record,
                        ghost.runtime,
                      );
                    if (record.targetResidency === "active") {
                      if (shouldActivate) {
                        activationCandidateCount += 1;
                      } else {
                        deferredActiveCount += 1;
                        const key = encodeExecutionContextRef(record.ref);
                        if (!this.#lazyRestoreReasons.has(key)) {
                          this.#lazyRestoreReasons.set(key, "restart");
                        }
                      }
                    }
                    if (!ghost.actorId) {
                      this.#scheduleMaterialization(record, bootstrap);
                      return;
                    }
                    const context = await this.#materializeContext(
                      record,
                      bootstrap,
                    );
                    const postMaterializeObservation =
                      observedBefore.workStateBoundary !== undefined
                        ? observedBefore
                        : (() => {
                            const refreshed =
                              this.#captureRestoreAttemptObservation(
                                record.ref,
                                ghost.runtime,
                              );
                            return {
                              ...observedBefore,
                              ...(refreshed.workStateBoundary !== undefined
                                ? {
                                    workStateBoundary:
                                      refreshed.workStateBoundary,
                                  }
                                : {}),
                              workStateAuthorityAvailable:
                                refreshed.workStateAuthorityAvailable,
                            };
                          })();
                    if (shouldActivate) {
                      await context.requestActive("restore", true, {
                        attemptObservation: postMaterializeObservation,
                      });
                    }
                  } catch (error) {
                    if (error instanceof TerminalExecutionContextError) return;
                    if (
                      this.#shouldSuspendRestoreFailure(
                        record.ref,
                        ghost.runtime,
                        error,
                      )
                    ) {
                      await this.#suspendRestoreTarget(
                        record,
                        error,
                        "rejected",
                        ghost.runtime,
                        bootstrap,
                        observedBefore,
                      );
                      return;
                    }
                    if (
                      !this.#isRecoverableRestoreFailure(
                        record.ref,
                        ghost.runtime,
                        error,
                      )
                    ) {
                      throw error;
                    }
                    await this.#scheduleRestoreRetry(
                      record,
                      bootstrap,
                      ghost.runtime,
                      error,
                      1,
                      undefined,
                      inFlightAttempt,
                      observedBefore,
                    );
                  } finally {
                    releaseObserver();
                  }
                },
              );
            },
            () => {
              const ghost = ghostsByAgentId.get(record.ref.agentId);
              return ghost
                ? this.#restorePriorityFor(record.ref, ghost.runtime)
                : 0;
            },
          ),
        ),
      );
      const failures = outcomes.flatMap((outcome, index) => {
        if (outcome.status !== "rejected") return [];
        // Include failures before executor creation (configuration/identity) and
        // keep their Context association before AggregateError loses it.
        this.#contextLogger(restoreRecords[index]!.record.ref).log(
          "error",
          "manager.context_restore_failed",
          { error: outcome.reason, retryScheduled: false },
        );
        return [outcome.reason];
      });
      for (const [agentId, error] of configurationFailures) {
        if (
          !restoreRecords.some(({ record }) => record.ref.agentId === agentId)
        ) {
          this.#logger.log(
            "error",
            "manager.agent_configuration_restore_failed",
            {
              agentId,
              error,
            },
          );
          failures.push(error);
        }
      }
      this.#logger.log(
        failures.length === 0 ? "info" : "warn",
        "manager.restore_completed",
        {
          contextCount: records.size,
          activationCandidateCount,
          deferredActiveCount,
          failureCount: failures.length,
          restoreConcurrency: this.#restoreOperations.limit,
          durationMs: elapsedMs(startedAt),
        },
      );
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `Executor registry failed to restore ${failures.length} Execution Contexts`,
        );
      }
    });
    return operation.finally(() => {
      this.#restoreInProgress -= 1;
      if (this.#restoreInProgress === 0) {
        this.#restoreDemandedContextKeys.clear();
      }
    });
  }

  retainedInputRevisionTrackingSize(): {
    readonly wakeRevisions: number;
    readonly freshInputRevisions: number;
  } {
    return {
      wakeRevisions: this.#contextWakeRevisions.size,
      freshInputRevisions: this.#contextFreshInputRevisions.size,
    };
  }

  retainedExhaustedSuspendTrackingSize(): number {
    return this.#lastExhaustedSuspendAt.size;
  }

  inspectPendingClaimReconcile(ref: Readonly<ExecutionContextRef>): {
    readonly mode: PendingClaimReconcile<TRuntimeSettings>["mode"];
    readonly claimId: string | null;
    readonly runId: string | null;
    readonly possiblyCommitted: boolean;
    readonly scheduledToken: number | null;
    readonly hasExecutingPromise: boolean;
    readonly pausedReason:
      | PendingClaimReconcile<TRuntimeSettings>["pausedReason"]
      | null;
    readonly attempts: number;
    readonly wakeGeneration: number;
  } | null {
    const reconcile = this.#pendingClaimReconciles.get(
      encodeExecutionContextRef(ref),
    );
    if (!reconcile) return null;
    return {
      mode: reconcile.mode,
      claimId: reconcile.claim?.claimId ?? null,
      runId: reconcile.claim?.runId ?? null,
      possiblyCommitted: reconcile.claim?.possiblyCommitted ?? false,
      scheduledToken: reconcile.scheduledToken,
      hasExecutingPromise: reconcile.executingPromise !== null,
      pausedReason: reconcile.pausedReason ?? null,
      attempts: reconcile.attempts,
      wakeGeneration: reconcile.wakeGeneration,
    };
  }

  noteInputArrived(
    ref: Readonly<ExecutionContextRef>,
    source:
      | "queued"
      | "steered"
      | "foreground"
      | "control"
      | "scan" = "foreground",
  ): void {
    const key = encodeExecutionContextRef(ref);
    if (!this.#hasActiveRevisionTracking(key)) return;
    this.#nextInputRevision += 1;
    this.#contextWakeRevisions.set(key, this.#nextInputRevision);
    if (source !== "scan") {
      this.#contextFreshInputRevisions.set(key, this.#nextInputRevision);
      if (source !== "control") {
        const seqObs = this.#contextStore.observedInputSequence?.(ref);
        this.#inputArrivedAtStoreObservationSeq.set(
          key,
          seqObs?.observationSeq ?? 0,
        );
        this.#inputArrivedAtWorkStateSeq.set(
          key,
          currentWorkStateObservationSeq(),
        );
      }
      this.#lastExhaustedSuspendAt.delete(key);
      this.#inlineSnapshotRetryAttempts.delete(key);
      const deferred = this.#deferredContextRestores.get(key);
      if (deferred?.afterAbortedSweep) {
        clearTimeout(deferred.timer);
        this.#deferredContextRestores.delete(key);
      }
      const reconcile = this.#pendingClaimReconciles.get(key);
      if (reconcile) {
        // Continuous new traffic must never abort, reset, or starve an
        // already-exhausted batch waiting for its bounded resnapshot; only
        // runtime recovery (wakeDeferredContextRestores) or explicit control
        // calls abort `exhausted_resnapshot`.
        if (reconcile.mode === "exhausted_resnapshot" && source !== "control") {
          return;
        }
        reconcile.wakeGeneration += 1;
        if (reconcile.timer) {
          clearTimeout(reconcile.timer);
          reconcile.timer = null;
        }
        reconcile.pausedReason = undefined;
        reconcile.attempts = 0;
        if (
          reconcile.scheduledToken === null &&
          reconcile.executingPromise === null
        ) {
          this.#launchPendingClaimReconcile(reconcile);
        }
      }
    }
  }

  wakeDeferredContextRestores(
    matches: (target: ContextRestoreTarget<TRuntimeSettings>) => boolean,
    scopeKeys?: readonly string[],
  ): number {
    if (this.#closePromise) return 0;
    if (scopeKeys !== undefined) {
      for (const scopeKey of scopeKeys) {
        this.#readyWakeGenerations.set(
          scopeKey,
          (this.#readyWakeGenerations.get(scopeKey) ?? 0) + 1,
        );
      }
    } else {
      this.#globalReadyWakeGeneration += 1;
    }
    let wakeCount = 0;
    for (const [key, deferred] of this.#deferredContextRestores) {
      if (
        deferred.wakeOnRuntimeReady === false ||
        !matches({ ref: deferred.record.ref, runtime: deferred.runtime })
      ) {
        continue;
      }
      clearTimeout(deferred.timer);
      this.#deferredContextRestores.delete(key);
      this.#inlineSnapshotRetryAttempts.delete(key);
      const currentGen = this.#readyGenerationForRuntime(deferred.runtime);
      this.#launchRestoreRetry({
        ...deferred,
        triggeredByReadyGeneration: currentGen,
      });
      wakeCount += 1;
    }
    for (const attempts of this.#inFlightRestoreAttempts.values()) {
      for (const inFlight of attempts) {
        if (matches({ ref: inFlight.ref, runtime: inFlight.runtime })) {
          inFlight.wokenByReadyGeneration = this.#readyGenerationForRuntime(
            inFlight.runtime,
          );
        }
      }
    }
    for (const reconcile of this.#pendingClaimReconciles.values()) {
      if (!matches({ ref: reconcile.ref, runtime: reconcile.runtime })) {
        continue;
      }
      this.#inlineSnapshotRetryAttempts.delete(reconcile.key);
      reconcile.wakeGeneration += 1;
      if (reconcile.timer) {
        clearTimeout(reconcile.timer);
        reconcile.timer = null;
      }
      reconcile.pausedReason = undefined;
      reconcile.attempts = 0;
      if (
        reconcile.scheduledToken === null &&
        reconcile.executingPromise === null
      ) {
        this.#launchPendingClaimReconcile(reconcile);
      }
    }
    return wakeCount;
  }

  /**
   * Activates an idle Context without input because a Human is in its Room.
   * Best effort: a request that waited too long behind other preparations is
   * dropped, and a repeated hint for a ready Runtime only renews it.
   */
  prepareContextForPresence(
    ref: Readonly<ExecutionContextRef>,
    claim: () => Promise<ExecutionContextRecord | null>,
    options?: ProviderPresencePrepareOptions,
  ): void {
    this.#assertOpen();
    const presencePreparation = this.#presencePreparation;
    if (!presencePreparation) return;
    const target = Object.freeze({ ...ref }) as Readonly<ExecutionContextRef>;
    const key = encodeExecutionContextRef(target);
    const queuedAt = Date.now();
    const releaseObserver = this.#beginInputRevisionObserver(key);
    const wakeRevisionAtQueue = this.#contextWakeRevisions.get(key) ?? 0;
    // Bind inside the Context queue: the bind's store-sync callback queues
    // behind this operation, so it cannot release the Context before activation.
    const operation = this.#presencePreparationOperations
      .run(() =>
        this.#agentLifecycle.runContext(target, async () => {
          if (Date.now() - queuedAt > PRESENCE_PREPARATION_QUEUE_TIMEOUT_MS)
            return;
          // Check eligibility before binding so an offline Computer does not
          // churn bindings, and so a skip never holds a bound Context.
          if (
            this.#closePromise ||
            this.#deletingAgents.has(target.agentId) ||
            this.#terminalContextKeys.has(key) ||
            this.#deferredContextRestores.has(key) ||
            this.#pendingClaimReconciles.has(key) ||
            (this.#contextWakeRevisions.get(key) ?? 0) !== wakeRevisionAtQueue
          )
            return;
          const ghost = await this.#ghostStore.get(target.agentId);
          if (
            !ghost ||
            !presencePreparation.allows({ ref: target, runtime: ghost.runtime })
          )
            return;
          const record = await claim();
          if (record)
            await this.#prepareContext(
              record.ref,
              queuedAt,
              "room_presence",
              undefined,
              options,
              wakeRevisionAtQueue,
            );
        }),
      )
      .finally(releaseObserver);
    this.#trackBackground(
      operation,
      target,
      "binding.presence_preparation_failed",
    );
  }

  /**
   * Activates a Context that was used before this Agent Service restarted.
   * It only activates: no input is accepted and no Run starts. A Context that
   * is already hot, or whose activation a real message started first, is
   * skipped. The restore runs inside the Context queue and awaits completion.
   */
  restoreContextAfterRestart(
    ref: Readonly<ExecutionContextRef>,
    claim: () => Promise<ExecutionContextRecord | null>,
    admitsRuntime: (runtime: Readonly<TRuntimeSettings>) => boolean,
  ): Promise<ContextPreparationOutcome> {
    return this.#duringOpen(() => {
      const target = Object.freeze({ ...ref }) as Readonly<ExecutionContextRef>;
      const key = encodeExecutionContextRef(target);
      const queuedAt = Date.now();
      const releaseObserver = this.#beginInputRevisionObserver(key);
      const wakeRevisionAtQueue = this.#contextWakeRevisions.get(key) ?? 0;
      return this.#agentLifecycle
        .runContext(target, async () => {
          if (
            this.#deferredContextRestores.has(key) ||
            this.#pendingClaimReconciles.has(key) ||
            this.#hasReadyRuntime(key) ||
            (this.#contextWakeRevisions.get(key) ?? 0) !== wakeRevisionAtQueue
          ) {
            return { status: "skipped" as const };
          }
          const record = await claim();
          if (!record) return { status: "skipped" as const };
          return this.#prepareContext(
            record.ref,
            queuedAt,
            "restart_restore",
            admitsRuntime,
            undefined,
            wakeRevisionAtQueue,
          );
        })
        .finally(releaseObserver);
    }, ref);
  }

  scheduleContextPreparation(ref: Readonly<ExecutionContextRef>): void {
    this.#assertOpen();
    if (!this.#shouldPrepareContext) return;
    const target = Object.freeze({ ...ref }) as Readonly<ExecutionContextRef>;
    const key = encodeExecutionContextRef(target);
    if (this.#preparationContextKeys.has(key)) {
      const pending = this.#preparationRequests.get(key);
      if (pending) pending.retry = true;
      return;
    }
    this.#preparationContextKeys.add(key);
    const request = { retry: false };
    this.#preparationRequests.set(key, request);
    const queuedAt = Date.now();
    const releaseObserver = this.#beginInputRevisionObserver(key);
    const wakeRevisionAtQueue = this.#contextWakeRevisions.get(key) ?? 0;
    const operation = this.#preparationOperations
      .run(() =>
        this.#agentLifecycle.runContext(target, () =>
          this.#prepareContext(
            target,
            queuedAt,
            "room_preparation",
            undefined,
            undefined,
            wakeRevisionAtQueue,
          ),
        ),
      )
      .catch((error: unknown) => {
        if (isActivationPending(error)) {
          this.#preparationContextKeys.delete(key);
          return;
        }
        throw error;
      })
      .finally(() => {
        releaseObserver();
        this.#preparationRequests.delete(key);
        // A publication wake can arrive while the old projection is being
        // checked. Replay that wake after a deferred attempt releases its key.
        if (
          request.retry &&
          !this.#closePromise &&
          !this.#preparationContextKeys.has(key)
        ) {
          this.scheduleContextPreparation(target);
        }
      });
    this.#trackBackground(operation, target, "binding.preparation_failed");
  }

  async ensureBinding(ref: ExecutionContextRef): Promise<void> {
    return this.#duringOpen(async () => {
      this.#prioritizeContextRestore(ref);
      await this.#ensureMaterializedContext(ref);
    }, ref);
  }

  async ensureAgentIdentity(agentId: AgentId): Promise<void> {
    return this.#duringOpen(async () => {
      this.#assertAgentAvailable(agentId);
      if (!(await this.#ghostStore.get(agentId))) {
        throw new AgentManagerError(
          "agent_not_registered",
          `Agent "${agentId}" is not registered`,
        );
      }
      await this.#requestIdentityResolution(agentId);
    });
  }

  async submitTrustedTurn(
    delivery: ExecutionContextMessageDelivery,
  ): Promise<{ readonly agentRunRef: string }> {
    this.noteInputArrived(delivery.target, "foreground");
    return this.#duringOpen(async () => {
      const context = await this.#ensureMaterializedContext(
        delivery.target,
        false,
      );
      const runId = await context.acceptTrustedTurn(delivery.messages);
      try {
        await this.#withInFlightRestoreAttempt(
          delivery.target,
          context.runtime,
          (attempt) =>
            context.requestActive("trusted_turn", true, {
              attemptObservation: attempt.observedBefore,
            }),
        );
      } catch (error) {
        this.#contextLogger(delivery.target).log(
          "warn",
          "activation.after_trusted_turn_failed",
          { error },
        );
        throw error;
      }
      return { agentRunRef: runId };
    }, delivery.target);
  }

  async steerActiveTurn(delivery: {
    readonly target: ExecutionContextRef;
    readonly message: Message;
  }): Promise<{ readonly agentRunRef: string } | null> {
    this.noteInputArrived(delivery.target, "foreground");
    return this.#duringOpen(async () => {
      const context = this.#contexts.get(
        encodeExecutionContextRef(delivery.target),
      );
      if (!context) return null;
      const runId = await context.steerActiveTurn(delivery.message);
      return runId ? { agentRunRef: runId } : null;
    }, delivery.target);
  }

  async cancelTrustedTurn(delivery: ExecutionContextMessageDelivery): Promise<{
    readonly agentRunRef: string;
    readonly cancelStatus: RunCancellationStatus;
  }> {
    return this.#duringOpen(async () => {
      const context = await this.#ensureMaterializedContext(
        delivery.target,
        false,
      );
      const canceled = await context.cancelTrustedTurn(delivery.messages);
      return {
        agentRunRef: canceled.runId,
        cancelStatus: canceled.status,
      };
    });
  }

  async observeTurn(ref: ExecutionContextRef, agentRunRef: string) {
    return this.#duringOpen(async () => {
      const context = await this.#ensureMaterializedContext(ref, false);
      return context.observeTurn(agentRunRef);
    });
  }

  async getContextStatus(
    ref: ExecutionContextRef,
  ): Promise<AgentManagerStatus | null> {
    return this.#duringOpen(
      async () =>
        this.#contexts.get(encodeExecutionContextRef(ref))?.status ?? null,
    );
  }

  async inspectDebugContextHistory(
    ref: ExecutionContextRef,
    options: RuntimeHistoryOptions,
  ) {
    return this.#duringOpen(async () => {
      const notPersisted = unavailableRuntimeHistory(
        "unknown",
        "Execution Context is not persisted",
      );
      const key = encodeExecutionContextRef(ref);
      if (!this.#contexts.has(key) && this.#inspectDetachedHistory) {
        // Reading History must not bind the Context: a binding would hold a
        // notification target and Runtime view nothing releases.
        const persisted = await this.#loadPersistedDebugContext(ref);
        if (!persisted) return notPersisted;
        return this.#inspectDetachedHistory({
          ref,
          runtime: persisted.ghost.runtime,
          options,
        });
      }
      const context = await this.#materializePersistedDebugContext(ref);
      if (!context) return notPersisted;
      return context.inspectRuntimeHistory(options);
    });
  }

  async startContext(ref: ExecutionContextRef): Promise<void> {
    this.noteInputArrived(ref, "control");
    return this.#duringOpen(
      () =>
        this.#agentLifecycle.runContext(ref, async () => {
          const context = await this.#ensureMaterializedContext(ref, false);
          await this.#withInFlightRestoreAttempt(
            ref,
            context.runtime,
            (attempt) =>
              context.requestActive("start", true, {
                attemptObservation: attempt.observedBefore,
              }),
          );
        }),
      ref,
    );
  }

  async resumeContext(ref: ExecutionContextRef): Promise<void> {
    this.noteInputArrived(ref, "control");
    return this.#duringOpen(
      () =>
        this.#agentLifecycle.runContext(ref, async () => {
          this.#assertAgentAvailable(ref.agentId);
          const record = await this.#contextStore.get(ref);
          if (!record) {
            throw new AgentManagerError(
              "binding_not_found",
              `Execution Context ${encodeExecutionContextRef(ref)} is not registered`,
            );
          }
          const context = await this.#materializeCurrentContextRevision(record);
          await this.#withInFlightRestoreAttempt(
            ref,
            context.runtime,
            (attempt) =>
              context.requestActive("resume", true, {
                attemptObservation: attempt.observedBefore,
              }),
          );
        }),
      ref,
    );
  }

  async suspendContext(ref: ExecutionContextRef): Promise<void> {
    return this.#duringOpen(() =>
      this.#agentLifecycle.runContext(ref, async () => {
        this.#assertAgentAvailable(ref.agentId);
        this.#clearRestoreRetry(ref);
        const key = encodeExecutionContextRef(ref);
        const pendingReconcile = this.#pendingClaimReconciles.get(key);
        if (pendingReconcile) {
          // Preserve registry-owned unconfirmed-claim reconciliation across
          // explicit suspend; only suppress redundant post-reconcile suspend.
          pendingReconcile.skipSuspendAfterFinish = true;
          pendingReconcile.externallySuspended = true;
        }
        const context = this.#requireContext(ref);
        await context.requestSuspend();
      }),
    );
  }

  async stopContext(ref: ExecutionContextRef): Promise<void> {
    return this.#duringOpen(async () => {
      this.#assertAgentAvailable(ref.agentId);
      this.#clearRestoreRetry(ref);
      const key = encodeExecutionContextRef(ref);
      this.#clearPendingClaimReconcile(key);
      this.#clearDetachedMaintenanceTimers(key);
      const context = this.#requireContext(ref);
      const failures = await context.invalidateAndStop(() =>
        context.requestPermanentStop(),
      );
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `Execution Context ${key} stop cleanup failed`,
        );
      }
      context.stopForwardingTurnTerminals();
      await this.#contextStore.remove(ref);
      this.#contexts.delete(key);
      this.#unboundStopAttempts.delete(key);
      this.#lastExhaustedSuspendAt.delete(key);
      this.#preparationContextKeys.delete(key);
      this.#bootstrapHints.delete(key);
      this.#pruneContextRevisionTracking(key);
    });
  }

  async cancelLocalRun(
    ref: ExecutionContextRef,
    runId: string,
  ): Promise<RunCancellationStatus> {
    return this.#duringOpen(async () => {
      const context = await this.#ensureMaterializedContext(ref, false);
      return context.cancelRun(runId);
    });
  }

  async deleteAgent(
    agentId: AgentId,
    options: AgentDeletionOptions = {},
  ): Promise<"deleted" | "not_found"> {
    return this.#duringOpen(() =>
      this.#teardownCoordinator.deleteAgent(agentId, () =>
        this.#deleteAgent(agentId, options),
      ),
    );
  }

  async deactivateInactiveAgent(
    agentId: AgentId,
    options: AgentDeletionOptions = {},
  ): Promise<"deleted" | "suspended" | "not_found"> {
    return this.#duringOpen(() =>
      this.#teardownCoordinator.deactivateInactiveAgent(
        agentId,
        async () => this.#ghostStore.getDeletionIdentity?.(agentId),
        () => this.#deleteAgent(agentId, options),
        () => this.#suspendAgent(agentId, options),
      ),
    );
  }

  close(options: { readonly runGracePeriodMs?: number } = {}): Promise<void> {
    this.#closePromise ??= this.#performClose(options.runGracePeriodMs ?? 0);
    return this.#closePromise;
  }

  async #restoreAgentContexts(agentId: AgentId): Promise<void> {
    const records = (await this.#contextStore.list()).filter(
      (record) => record.ref.agentId === agentId,
    );
    const ghost = await this.#ghostStore.get(agentId);
    if (!ghost) {
      throw new AgentManagerError(
        "agent_not_registered",
        `Agent "${agentId}" is not registered`,
      );
    }
    await Promise.all(
      records
        .filter((record) => record.terminalReason !== undefined)
        .map((record) => this.#reconcileStoredContext(record)),
    );
    const outcomes = await Promise.allSettled(
      records
        .filter((record) => record.terminalReason === undefined)
        .map((record) =>
          this.#restoreOperations.run(async () => {
            try {
              const context = await this.#materializeContext(
                record,
                "restored",
              );
              if (
                record.targetResidency === "active" &&
                (this.#lazyRestoreReasons.get(
                  encodeExecutionContextRef(record.ref),
                ) !== "unused_preparation" ||
                  (await this.#restoreRequiresActivation(
                    record,
                    context.runtime,
                  )))
              ) {
                await context.requestActive("agent_update");
              }
            } catch (error) {
              // The callback must return before TeamHub can commit active.
              // Materialization/activation already retained a background retry.
              if (
                !(error instanceof TerminalExecutionContextError) &&
                !isActivationPending(error)
              )
                throw error;
            }
          }),
        ),
    );
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Agent "${agentId}" configuration updated but contexts failed to restart`,
      );
    }
  }

  async #ensureMaterializedContext(
    ref: ExecutionContextRef,
    requestStoredTarget = true,
  ): Promise<ContextExecutor<TRuntimeSettings>> {
    this.#assertAgentAvailable(ref.agentId);
    const ghost = await this.#ghostStore.get(ref.agentId);
    if (!ghost) {
      throw new AgentManagerError(
        "agent_not_registered",
        `Agent "${ref.agentId}" is not registered`,
      );
    }
    const ensured = await this.#contextStore.ensure(
      ref,
      requestStoredTarget ? "active" : "suspended",
    );
    const context = await this.#materializeCurrentContextRevision(
      ensured.record,
      ensured.created ? "new" : "restored",
    );
    if (requestStoredTarget && ensured.record.targetResidency === "active") {
      context.trackTransition(
        context.requestActive("ensure_binding"),
        "activation.ensure_failed",
      );
    }
    return context;
  }

  async #materializeCurrentContextRevision(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap = "restored",
  ): Promise<ContextExecutor<TRuntimeSettings>> {
    this.#assertContextMaterializable(record);
    const key = encodeExecutionContextRef(record.ref);
    // Share the whole replacement, including disposal of the old cold executor.
    // The lower-level creation singleflight starts too late to fence disposal.
    let pending = this.#contextRevisionPromises.get(key);
    if (!pending) {
      pending = this.#withConfigTiming(record.ref, "unscoped", () =>
        this.#reconcileMaterializedContextRevision(record, bootstrap),
      );
      this.#contextRevisionPromises.set(key, pending);
    }
    try {
      const context = await pending;
      this.#assertContextMaterializable(record);
      return context;
    } finally {
      if (this.#contextRevisionPromises.get(key) === pending) {
        this.#contextRevisionPromises.delete(key);
      }
      this.#pruneContextRevisionTracking(key);
    }
  }

  async #reconcileMaterializedContextRevision(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
  ): Promise<ContextExecutor<TRuntimeSettings>> {
    const loaded = this.#contexts.get(encodeExecutionContextRef(record.ref));
    const canRefresh =
      loaded !== undefined &&
      loaded.canRefreshConfiguration() &&
      !loaded.hasActiveTransitions;
    if (canRefresh) {
      await this.#ghostStore.refresh?.(record.ref.agentId);
    }
    let context = await this.#materializeContext(record, bootstrap);
    const ghost = await this.#ghostStore.get(record.ref.agentId);
    if (
      !ghost ||
      context.configurationRevision === ghost.revision ||
      !canRefresh ||
      context !== loaded ||
      !context.canRefreshConfiguration() ||
      context.hasActiveTransitions
    ) {
      return context;
    }
    if (context.status === "active") {
      // Input may adopt a prepared Runtime while the authority read waits.
      // Serialize the final unused check with acceptance before invalidating it.
      const invalidated = await context.invalidateAdmissionIf(() =>
        context.canRefreshConfiguration(),
      );
      if (!invalidated) return context;
    }
    // A cold Context may already own queued inputs, so its public session-clear
    // operation correctly reports busy. Stop only its in-process resources;
    // the replacement loads the durable queue and discards a stale Provider
    // session at activation using the authoritative configuration revision.
    await this.#disposeLoadedContext(context);
    context = await this.#materializeContext(
      (await this.#contextStore.get(record.ref)) ?? record,
      "restored",
    );
    return context;
  }

  /**
   * A used Context keeps its Runtime across Runs. When its Agent's Runtime or
   * placement changed, the idle Context is replaced under the admission
   * boundary so the next Run activates the committed configuration.
   */
  async #replaceSupersededIdleContext(
    context: ContextExecutor<TRuntimeSettings>,
  ): Promise<ContextExecutor<TRuntimeSettings> | null> {
    if (context.status !== "active" || !(await this.#isSuperseded(context)))
      return null;
    const invalidated = await context.invalidateAdmissionIf(
      () => !context.isBusy() && context.admissionFailure() === null,
    );
    if (!invalidated) return null;
    const ref = context.ref;
    await this.#disposeLoadedContext(context);
    const stored = await this.#contextStore.get(ref);
    if (!stored) return null;
    return this.#materializeContext(
      { ...stored, targetResidency: "active" },
      "restored",
    );
  }

  async #disposeLoadedContext(
    context: ContextExecutor<TRuntimeSettings>,
  ): Promise<void> {
    this.#clearRestoreRetry(context.ref);
    // Attempt every owned cleanup even when an earlier step fails; suspend
    // must still precede stop to unwind an unused preparation intention.
    const failures: unknown[] = [];
    try {
      await context.releaseFeatures();
    } catch (error) {
      failures.push(error);
    }
    if (context.preparation !== null) {
      // Replacing configuration must not turn unused preparation into an
      // unbounded active intention when the replacement Context is created.
      try {
        await context.requestSuspend();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      await context.requestStop();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Execution Context ${encodeExecutionContextRef(context.ref)} disposal failed`,
      );
    }
    context.stopForwardingTurnTerminals();
    const key = encodeExecutionContextRef(context.ref);
    const pendingReconcile = this.#pendingClaimReconciles.get(key);
    if (pendingReconcile) {
      pendingReconcile.skipSuspendAfterFinish = true;
    }
    this.#contexts.delete(key);
    this.#bootstrapHints.delete(key);
    this.#pruneContextRevisionTracking(key);
  }

  async #materializePersistedDebugContext(
    ref: ExecutionContextRef,
  ): Promise<ContextExecutor<TRuntimeSettings> | null> {
    const current = this.#contexts.get(encodeExecutionContextRef(ref));
    if (current) return current;
    const persisted = await this.#loadPersistedDebugContext(ref);
    if (!persisted) return null;
    return this.#materializeCurrentContextRevision(persisted.record);
  }

  /** Validates a persisted, non-terminal Context for debug reads without binding it. */
  async #loadPersistedDebugContext(ref: ExecutionContextRef): Promise<{
    readonly ghost: Readonly<Ghost<TRuntimeSettings>>;
    readonly record: ExecutionContextRecord;
  } | null> {
    this.#assertAgentAvailable(ref.agentId);
    const ghost = await this.#ghostStore.get(ref.agentId);
    if (!ghost) {
      throw new AgentManagerError(
        "agent_not_registered",
        `Agent "${ref.agentId}" is not registered`,
      );
    }
    const record = await this.#contextStore.get(ref);
    if (!record || record.terminalReason !== undefined) return null;
    return { ghost, record };
  }

  async #materializeContext(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
  ): Promise<ContextExecutor<TRuntimeSettings>> {
    this.#assertAgentAvailable(record.ref.agentId);
    this.#assertContextMaterializable(record);
    const key = encodeExecutionContextRef(record.ref);
    const rememberedBootstrap = this.#bootstrapHints.get(key);
    const effectiveBootstrap =
      rememberedBootstrap === "new" || bootstrap === "new" ? "new" : "restored";
    this.#bootstrapHints.set(key, effectiveBootstrap);
    const current = this.#contexts.get(key);
    if (current) {
      this.#bootstrapHints.delete(key);
      return current;
    }

    let pending = this.#contextPromises.get(key);
    if (!pending) {
      pending = {
        agentId: record.ref.agentId,
        promise: this.#withConfigTiming(record.ref, "create", () =>
          this.#createContext(record, effectiveBootstrap),
        ),
      };
      this.#contextPromises.set(key, pending);
    }
    try {
      const context = await pending.promise;
      this.#assertContextMaterializable(record);
      this.#bootstrapHints.delete(key);
      return context;
    } catch (error) {
      const ghost = await this.#ghostStore.get(record.ref.agentId);
      // A general Agent identity callback can race active -> updating after
      // the pre-materialization check. Recheck before classifying its 404.
      let failure = error;
      if (
        ghost &&
        error instanceof AgentManagerError &&
        (error.code === "identity_unavailable" ||
          error.code === "identity_resolution_failed")
      ) {
        try {
          await this.#assertActivationReady(record.ref.agentId, ghost.revision);
        } catch (readinessError) {
          failure = readinessError;
        }
      }
      if (ghost && isActivationPending(failure)) {
        // Registration waiting owns this retry, not the identity 404 grace timer.
        this.#clearIdentityRetryTimer(record.ref.agentId);
        this.#identityTerminalFailures.delete(record.ref.agentId);
        this.#identityResolutionStartedAt.delete(record.ref.agentId);
        await this.#scheduleRestoreRetry(
          record,
          effectiveBootstrap,
          ghost.runtime,
          failure,
          1,
        );
      }
      throw failure;
    } finally {
      if (this.#contextPromises.get(key) === pending) {
        this.#contextPromises.delete(key);
      }
      this.#pruneContextRevisionTracking(key);
    }
  }

  async #createContext(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
  ): Promise<ContextExecutor<TRuntimeSettings>> {
    const key = encodeExecutionContextRef(record.ref);
    let logger = this.#contextLogger(record.ref);
    const startedAt = Date.now();
    logger.log("info", "binding.create_started");
    // TeamHub may commit a profile while this service is unreachable. Refresh
    // only when creating an executor; active ones retain their accepted work.
    // Reuse only this read; input acceptance and Runtime activation recheck.
    const refreshed = await this.#ghostStore.refresh?.(record.ref.agentId, {
      shareInFlight: true,
    });
    const storedGhost = await this.#ghostStore.get(record.ref.agentId);
    if (storedGhost)
      await this.#assertActivationReady(
        record.ref.agentId,
        storedGhost.revision,
        refreshed?.revision === storedGhost.revision
          ? refreshed.activationReady
          : undefined,
      );
    const { ghost, identity } = await this.#requireIdentityResolvedGhost(
      record.ref.agentId,
      storedGhost,
    );
    const context = new ContextExecutor<TRuntimeSettings>({
      host: this.#host,
      services: this.#executorServices,
      features: this.#features,
      record,
      bootstrap,
      ghost,
      identity,
      logger,
    });
    logger = logger.child({ tenantId: ghost.tenantId });
    try {
      await context.open();
      await context.bindSources();
      if (this.#closePromise) {
        throw new AgentManagerError(
          "invalid_state",
          `Executor registry closed while creating Execution Context ${key}`,
        );
      }
      this.#clearDetachedMaintenanceTimers(key);
      this.#contexts.set(key, context);
      context.publish();
      if (this.#unboundContextKeys.has(key)) {
        const operation = this.#agentLifecycle.runContext(record.ref, () =>
          this.#stopUnboundContext(record.ref, context),
        );
        this.#trackBackground(
          operation,
          record.ref,
          "binding.unbind_stop_failed",
        );
      } else {
        context.scheduleIdleTimer();
      }
      logger.log("info", "binding.create_completed", {
        revision: ghost.revision,
        status: context.status,
        durationMs: elapsedMs(startedAt),
      });
      return context;
    } catch (error) {
      this.#contexts.delete(key);
      const cleanupErrors = await context.abandon(error);
      logger.log("error", "binding.create_failed", {
        durationMs: elapsedMs(startedAt),
        error,
      });
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [error, ...cleanupErrors],
          `Execution Context ${key} creation and cleanup failed`,
          { cause: error },
        );
      }
      // No Binding resources remain after confirmed cleanup. A later creation
      // checks current authority instead of inheriting this failed attempt's fence.
      this.#unboundContextKeys.delete(key);
      this.#pruneContextRevisionTracking(key);
      throw error;
    }
  }

  async #prepareContext(
    ref: Readonly<ExecutionContextRef>,
    queuedAt = Date.now(),
    source: PreparationSource = "room_preparation",
    admitsRuntime?: (runtime: Readonly<TRuntimeSettings>) => boolean,
    presenceOptions?: ProviderPresencePrepareOptions,
    wakeRevisionAtQueue?: number,
  ): Promise<ContextPreparationOutcome> {
    const key = encodeExecutionContextRef(ref);
    const releaseObserver = this.#beginInputRevisionObserver(key);
    try {
      return await this.#runPrepareContext(
        ref,
        queuedAt,
        source,
        admitsRuntime,
        presenceOptions,
        wakeRevisionAtQueue,
      );
    } finally {
      releaseObserver();
    }
  }

  async #runPrepareContext(
    ref: Readonly<ExecutionContextRef>,
    queuedAt: number,
    source: PreparationSource,
    admitsRuntime?: (runtime: Readonly<TRuntimeSettings>) => boolean,
    presenceOptions?: ProviderPresencePrepareOptions,
    wakeRevisionAtQueue?: number,
  ): Promise<ContextPreparationOutcome> {
    const preparationStartedAt = Date.now();
    const queueWaitMs = preparationStartedAt - queuedAt;
    const key = encodeExecutionContextRef(ref);
    const wakeRevisionBefore =
      wakeRevisionAtQueue ?? this.#contextWakeRevisions.get(key) ?? 0;
    const hasForegroundWake = (): boolean =>
      (this.#contextWakeRevisions.get(key) ?? 0) !== wakeRevisionBefore;
    const presence = source === "room_presence";
    const restart = source === "restart_restore";
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key) ||
      this.#deferredContextRestores.has(key) ||
      this.#pendingClaimReconciles.has(key) ||
      hasForegroundWake()
    ) {
      return { status: "skipped" };
    }
    let record = await this.#contextStore.get(ref);
    // A presence hint may also target a used Context, a suspended/cold loaded
    // Context, or one restored as active whose Runtime was deferred; only an
    // already warm, up-to-date Runtime is skipped.
    if (presence) {
      const existing = this.#contexts.get(key);
      if (existing) {
        if (
          existing.targetResidency === "active" &&
          (existing.isBusy() ||
            existing.activationInFlight ||
            existing.automaticActivationFailure !== null)
        ) {
          return { status: "skipped" };
        }
        if (!(await this.#isSuperseded(existing))) {
          if (this.#hasReadyRuntime(key)) {
            this.#renewIdleOnPresence(key);
            // Advisory: the executor decides whether the Provider needs an early start.
            existing.prestartProviderForPresence(presenceOptions);
            return { status: "skipped" };
          }
        } else {
          if (existing.canRefreshConfiguration()) {
            if (existing.isBusy() || existing.hasActiveTransitions) {
              return { status: "skipped" };
            }
            const invalidated = await existing.invalidateAdmissionIf(
              () =>
                existing.canRefreshConfiguration() &&
                !existing.isBusy() &&
                !existing.hasActiveTransitions &&
                existing.admissionFailure() === null,
            );
            if (!invalidated) return { status: "skipped" };
            await this.#disposeLoadedContext(existing);
          } else {
            const replaced = await this.#replaceSupersededIdleContext(existing);
            if (!replaced) return { status: "skipped" };
          }
          record = await this.#contextStore.get(ref);
        }
      }
    }
    if (restart) {
      if (this.#hasReadyRuntime(key)) return { status: "skipped" };
      const existing = this.#contexts.get(key);
      if (
        existing &&
        (existing.isBusy() ||
          existing.activationInFlight ||
          existing.automaticActivationFailure !== null ||
          (existing.targetResidency === "active" &&
            !this.#lazyRestoreReasons.has(key)))
      ) {
        return { status: "skipped" };
      }
    }
    if (!record) return { status: "skipped" };
    // A presence hint was admitted before its bind; a skip releases the idle
    // Context the bind took unless foreground input already queued behind us.
    const ghost = await this.#ghostStore.get(ref.agentId);
    if (
      record.terminalReason !== undefined ||
      (source === "room_preparation" &&
        record.targetResidency !== "suspended") ||
      !ghost ||
      (!presence &&
        !restart &&
        !this.#shouldPrepareContext?.({
          ref: record.ref,
          runtime: ghost.runtime,
        }))
    ) {
      if (record.targetResidency === "suspended" && !hasForegroundWake())
        await this.#releaseIdleContext(record.ref);
      return { status: "skipped" };
    }
    if (restart && admitsRuntime && !admitsRuntime(ghost.runtime)) {
      if (record.targetResidency === "suspended" && !hasForegroundWake())
        await this.#releaseIdleContext(record.ref);
      return { status: "runtime_unavailable" };
    }
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key) ||
      this.#deferredContextRestores.has(key) ||
      this.#pendingClaimReconciles.has(key) ||
      hasForegroundWake()
    ) {
      return { status: "skipped" };
    }
    const bootstrap = source === "room_preparation" ? "new" : "restored";
    const context = await this.#materializeContext(record, bootstrap);
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key) ||
      this.#deferredContextRestores.has(key) ||
      hasForegroundWake() ||
      context.status === "stopped" ||
      (presence || restart
        ? this.#hasReadyRuntime(key) ||
          context.activationInFlight ||
          context.isBusy() ||
          context.automaticActivationFailure !== null
        : context.targetResidency !== "suspended")
    )
      return { status: "skipped" };
    const wasSuspended =
      record.targetResidency === "suspended" &&
      context.targetResidency === "suspended";
    // Preparation is an ordinary authorized activation. Persist active before
    // resolving MCP, and retain the complete Runtime for the first input.
    context.markPreparation(source);
    const logger = this.#contextLogger(ref);
    const startedAt = Date.now();
    logger.log("info", "binding.preparation_started", {
      bootstrap,
      source,
      queueWaitMs,
      materializationMs: startedAt - preparationStartedAt,
    });
    let preparedRevision: string | undefined;
    let activeWritePersisted = false;
    let activeWriteOwnershipDenied = false;
    // Freeze pre-CAS input revision and authoritative next_input_sequence BEFORE
    // persisting `active`, so any foreground input arriving while the active CAS
    // is blocked is strictly outside this preparation's inline failure boundary.
    const observedBefore = this.#captureRestoreAttemptObservation(
      ref,
      context.runtime,
    );
    try {
      await context.requestActive(source, true, {
        attemptObservation: observedBefore,
        onUpdatedRevision: (revision) => {
          preparedRevision = revision;
        },
        onOwnershipNotAcquired: () => {
          activeWriteOwnershipDenied = true;
        },
        onPersisted: () => {
          activeWritePersisted = true;
        },
      });
      logger.log("info", "binding.preparation_completed", {
        durationMs: elapsedMs(startedAt),
        queueWaitMs,
        materializationMs: startedAt - preparationStartedAt,
        totalDurationMs: elapsedMs(queuedAt),
        bootstrap,
        source,
      });
      if (presence) context.prestartProviderForPresence(presenceOptions);
      return { status: "restored" };
    } catch (error) {
      if (this.#closePromise || this.#closeAbort.signal.aborted) {
        return { status: "skipped" };
      }
      // Real input takes over the active intention synchronously (including a
      // wake queued behind our per-Context lifecycle lock, or an in-flight
      // input that advanced next_input_sequence / triggered a conflict reread
      // before our active write landed). A background failure must never
      // suspend or release work that arrived during preparation, nor clobber a
      // Context that already targeted active residency beforehand.
      const currentContext = this.#contexts.get(key);
      const inputArrivedDuringPreparation =
        activeWriteOwnershipDenied ||
        hasForegroundWake() ||
        context.hasPendingWork();
      if (context.preparation !== null) {
        if (!wasSuspended || inputArrivedDuringPreparation) {
          context.clearPreparation();
          if (inputArrivedDuringPreparation) {
            // Clear the abandoned background preparation's failure so a queued
            // store_sync does not re-throw it into a backoff ahead of the
            // incoming foreground wake.
            context.clearAutomaticActivationFailure();
          }
          if (presence || restart) {
            logger.log(
              "info",
              presence
                ? "binding.presence_preparation_abandoned"
                : "binding.restart_restore_abandoned",
              { error, inputArrivedDuringPreparation },
            );
            return restart &&
              !isActivationPending(error) &&
              !inputArrivedDuringPreparation
              ? { status: "failed", error }
              : { status: "skipped" };
          }
          if (inputArrivedDuringPreparation) {
            return { status: "skipped" };
          }
        } else {
          // Unify preparation rollback onto the same bidirectional Dekker
          // work-state barrier used by exhaustion suspends, while keeping the
          // immutable active-write receipt `expectedRevision` so neither
          // concurrent context.changed cache refreshes nor ordinary Inbox
          // arrivals during `POST suspended` can strand input under suspended.
          const suspendOutcome = await this.#suspendContextWithWorkStateBarrier(
            context,
            context.record,
            {
              persistTarget: activeWritePersisted,
              ...(preparedRevision !== undefined
                ? { expectedRevision: preparedRevision }
                : {}),
              shouldAbort: () =>
                hasForegroundWake() || context.hasPendingWork(),
              signal: this.#closeAbort.signal,
              runtime: context.runtime,
              bootstrap: "restored",
              reason: "rejected",
              error,
              requireEmptyWorkState: true,
              ...(observedBefore.workStateBoundary !== undefined
                ? { baselineWorkState: observedBefore.workStateBoundary }
                : {}),
              emitSuspendLog: false,
              isExternalWake: () => hasForegroundWake(),
              onAbortRecover: (activeRec) => {
                // When a real foreground wake is already queued behind our
                // per-Context lifecycle lock, let it take over cleanly once
                // `#runPrepareContext` returns; when ordinary Inbox B arrived
                // with a lost wake (detected by Dekker pre/post work-state
                // check), schedule immediate activation so B never stalls.
                if (
                  !hasForegroundWake() &&
                  !this.#closePromise &&
                  !this.#deletingAgents.has(ref.agentId) &&
                  !this.#terminalContextKeys.has(key)
                ) {
                  this.#launchRestoreRetry({
                    record: activeRec,
                    bootstrap: "restored",
                    runtime: context.runtime,
                    retryAttempt: 1,
                  });
                }
              },
            },
          );
          const suspendAborted =
            suspendOutcome === "aborted" ||
            context.targetResidency !== "suspended" ||
            hasForegroundWake() ||
            context.hasPendingWork();
          if (suspendAborted) {
            context.clearPreparation();
            context.clearAutomaticActivationFailure();
            if (presence || restart) {
              logger.log(
                "info",
                presence
                  ? "binding.presence_preparation_abandoned"
                  : "binding.restart_restore_abandoned",
                { error, inputArrivedDuringPreparation: true },
              );
            }
            return { status: "skipped" };
          }
          this.#clearRestoreRetry(ref);
          if (presence || restart) {
            logger.log(
              "info",
              presence
                ? "binding.presence_preparation_abandoned"
                : "binding.restart_restore_abandoned",
              { error },
            );
            // The bind took the Context without work; release it unless input
            // arrived while the Runtime was being suspended.
            if (
              context.targetResidency === "suspended" &&
              !context.activationInFlight &&
              !hasForegroundWake() &&
              !context.hasPendingWork()
            )
              await this.#releaseIdleContext(
                ref,
                context,
                context.survivingIdleTimers(),
              );
            return restart && !isActivationPending(error)
              ? { status: "failed", error }
              : { status: "skipped" };
          }
        }
      } else if (
        !isActivationPending(error) &&
        currentContext === context &&
        currentContext.targetResidency === "active" &&
        currentContext.status !== "stopped"
      ) {
        // An accepted foreground input shared the failed preparation attempt.
        // Give that input one ordinary activation attempt after the shared
        // transition settles; authorization is checked again before starting.
        await context.requestActive("preparation_input_recovery", false);
        return { status: "skipped" };
      }
      if (isActivationPending(error)) {
        this.#preparationContextKeys.delete(key);
        logger.log("debug", "binding.preparation_deferred", {
          reason: "agent_configuration_pending",
        });
        return { status: "skipped" };
      }
      throw error;
    }
  }

  /**
   * A presence hint keeps an idle Runtime warm for another idle window, so a
   * person still in the Room does not wait for a cold start. An unused
   * preparation keeps its short window; the Web stops the hints when the
   * person leaves or goes inactive.
   */
  #renewIdleOnPresence(key: string): void {
    this.#contexts.get(key)?.renewIdleWindow();
  }

  #hasReadyRuntime(key: string): boolean {
    const context = this.#contexts.get(key);
    return context?.status === "active" && context.isRuntimeReady();
  }

  #scheduleMaterialization(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
  ): void {
    if (this.#closePromise || this.#deletingAgents.has(record.ref.agentId)) {
      return;
    }
    const key = encodeExecutionContextRef(record.ref);
    if (
      record.terminalReason !== undefined ||
      this.#terminalContextKeys.has(key)
    ) {
      this.#terminalContextKeys.add(key);
      return;
    }
    if (this.#contexts.has(key) || this.#contextPromises.has(key)) return;
    const operation = (async () => {
      try {
        const context = await this.#materializeContext(record, bootstrap);
        if (
          record.targetResidency === "active" &&
          !this.#lazyRestoreReasons.has(key)
        ) {
          await context.requestActive("materialize");
        }
      } catch (error) {
        if (!(error instanceof TerminalExecutionContextError)) throw error;
      }
    })();
    this.#trackBackground(operation, record.ref, "binding.materialize_failed");
  }

  async #restoreRequiresActivation(
    record: Readonly<ExecutionContextRecord>,
    runtime: Readonly<TRuntimeSettings>,
  ): Promise<boolean> {
    if (record.targetResidency !== "active") return false;
    return (
      (await this.#shouldActivateOnRestore?.({ ref: record.ref, runtime })) ??
      true
    );
  }

  #isRecoverableRestoreFailure(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    error: unknown,
  ): boolean {
    if (isActivationPending(error)) return true;
    try {
      return (
        this.#restoreRecovery?.isRecoverable({ error, ref, runtime }) ?? false
      );
    } catch {
      return false;
    }
  }

  #shouldSuspendRestoreFailure(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    error: unknown,
  ): boolean {
    if (isActivationPending(error)) return false;
    if (
      error instanceof AgentManagerError &&
      error.code === "agent_activation_rejected"
    )
      return true;
    try {
      return (
        this.#restoreRecovery?.shouldSuspend?.({ error, ref, runtime }) ?? false
      );
    } catch {
      return false;
    }
  }

  #readyScopeKey(runtime: Readonly<TRuntimeSettings>): string | undefined {
    if (this.#restoreRecovery?.readyScopeKey) {
      return this.#restoreRecovery.readyScopeKey(runtime);
    }
    const computerId = extractLocalComputerId(runtime);
    const runtimeType = extractLocalRuntimeType(runtime);
    return computerId && runtimeType
      ? `${computerId}\0${runtimeType}`
      : undefined;
  }

  #computerScopeKey(runtime: Readonly<TRuntimeSettings>): string | undefined {
    if (this.#restoreRecovery?.computerScopeKey) {
      return this.#restoreRecovery.computerScopeKey(runtime);
    }
    return extractLocalComputerId(runtime);
  }

  #readyGenerationForRuntime(runtime: Readonly<TRuntimeSettings>): number {
    const scopeKey = this.#readyScopeKey(runtime);
    const computerKey = this.#computerScopeKey(runtime);
    return (
      (scopeKey ? (this.#readyWakeGenerations.get(scopeKey) ?? 0) : 0) +
      (computerKey ? (this.#readyWakeGenerations.get(computerKey) ?? 0) : 0) +
      this.#globalReadyWakeGeneration
    );
  }

  #canWakeOnRuntimeReady(
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ): boolean {
    if (this.#restoreRecovery?.canWakeOnRuntimeReady) {
      return this.#restoreRecovery.canWakeOnRuntimeReady(failure);
    }
    const category = this.#resolveRetryCategory(failure);
    return (
      category === "default" || category === "runtime_admission_unavailable"
    );
  }

  #hasActiveRevisionTracking(key: string): boolean {
    return (
      this.#contexts.has(key) ||
      this.#contextPromises.has(key) ||
      this.#deferredContextRestores.has(key) ||
      this.#inFlightRestoreAttempts.has(key) ||
      this.#heldWakes.has(key) ||
      this.#pendingClaimReconciles.has(key) ||
      this.#unboundContextKeys.has(key) ||
      (this.#activeInputRevisionObservers.get(key) ?? 0) > 0
    );
  }

  #beginInputRevisionObserver(key: string): () => void {
    this.#activeInputRevisionObservers.set(
      key,
      (this.#activeInputRevisionObservers.get(key) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.#activeInputRevisionObservers.get(key) ?? 1) - 1;
      if (next <= 0) {
        this.#activeInputRevisionObservers.delete(key);
      } else {
        this.#activeInputRevisionObservers.set(key, next);
      }
      this.#pruneContextRevisionTracking(key);
    };
  }

  #pruneContextRevisionTracking(key: string): void {
    if (this.#hasActiveRevisionTracking(key)) return;
    this.#contextWakeRevisions.delete(key);
    this.#contextFreshInputRevisions.delete(key);
    this.#inputArrivedAtStoreObservationSeq.delete(key);
    this.#inputArrivedAtWorkStateSeq.delete(key);
    this.#inlineSnapshotRetryAttempts.delete(key);
    if ((this.#pendingScanWakes.get(key) ?? 0) === 0) {
      this.#lastExhaustedSuspendAt.delete(key);
    }
  }

  #captureRestoreAttemptObservation(
    ref: Readonly<ExecutionContextRef>,
    runtime: Readonly<TRuntimeSettings>,
    cycleAnchor?: AdmissionCycleAnchor,
  ): RestoreAttemptObservation {
    const key = encodeExecutionContextRef(ref);
    const sequenceAuthorityAvailable =
      typeof this.#contextStore.observedInputSequence === "function";
    const seqObs = sequenceAuthorityAvailable
      ? this.#contextStore.observedInputSequence!(ref)
      : undefined;
    const arrivalStoreSeq = this.#inputArrivedAtStoreObservationSeq.get(key);
    const hasAuthoritativePreAttemptSequence =
      seqObs !== undefined &&
      (arrivalStoreSeq === undefined ||
        seqObs.observationSeq > arrivalStoreSeq);
    const context = this.#contexts.get(key);
    const workStateAuthorityAvailable =
      sequenceAuthorityAvailable || context?.hasWorkStateAuthority() === true;
    const workSnap = context?.peekWorkStateSnapshot();
    const arrivalWorkSeq = this.#inputArrivedAtWorkStateSeq.get(key);
    // Hard invariant: destructive sweeps may ONLY use pre-attempt work-state
    // snapshots proven strictly newer than the latest input arrival on this
    // Context (ordinary Inbox enqueues/steers do not advance
    // context.next_input_sequence until claim). When stale or missing, leave
    // workStateBoundary undefined so the sweep abandons cleanly instead of
    // widening post-start.
    const hasFreshWorkStateBoundary =
      workSnap !== undefined &&
      (arrivalWorkSeq === undefined ||
        workSnap.observationSeq > arrivalWorkSeq);
    let effectiveWorkStateBoundary: FrozenWorkStateBoundary | undefined =
      hasFreshWorkStateBoundary ? workSnap : undefined;
    if (
      effectiveWorkStateBoundary?.nextQueuedRun !== undefined &&
      cycleAnchor?.frozenHeadRun !== undefined &&
      effectiveWorkStateBoundary.nextQueuedRun.runId ===
        cycleAnchor.frozenHeadRun.runId
    ) {
      // Never widen the frozen initialInputIds set for the same queued head Run
      // within an admission cycle so late same-Inbox coalesced inputs are always
      // detected and requeued.
      effectiveWorkStateBoundary = {
        ...effectiveWorkStateBoundary,
        nextQueuedRun: {
          ...effectiveWorkStateBoundary.nextQueuedRun,
          initialInputIds: cycleAnchor.frozenHeadRun.initialInputIds,
        },
      };
    }
    return {
      freshInputRevisionAtStart: this.#contextFreshInputRevisions.get(key) ?? 0,
      readyWakeGenerationAtStart: this.#readyGenerationForRuntime(runtime),
      ...(hasAuthoritativePreAttemptSequence
        ? { maxInputSequence: seqObs.nextInputSequence }
        : {}),
      sequenceAuthorityAvailable,
      ...(effectiveWorkStateBoundary !== undefined
        ? { workStateBoundary: effectiveWorkStateBoundary }
        : {}),
      workStateAuthorityAvailable,
    };
  }

  #createFrozenFailureBatch(
    ref: Readonly<ExecutionContextRef>,
    runtime: Readonly<TRuntimeSettings>,
    failure: RuntimeExecutionFailure,
    observedBefore?: RestoreAttemptObservation,
  ): FrozenFailureBatch {
    const observed =
      observedBefore ?? this.#captureRestoreAttemptObservation(ref, runtime);
    return {
      failure,
      ...(observed.maxInputSequence !== undefined
        ? { maxInputSequence: observed.maxInputSequence }
        : {}),
      sequenceAuthorityAvailable: observed.sequenceAuthorityAvailable,
      ...(observed.workStateBoundary !== undefined
        ? { workStateBoundary: observed.workStateBoundary }
        : {}),
      workStateAuthorityAvailable: observed.workStateAuthorityAvailable,
      freshInputRevisionAtStart: observed.freshInputRevisionAtStart,
      readyWakeGenerationAtStart: observed.readyWakeGenerationAtStart,
      wasRuntimeReadyAtStart:
        this.#restoreRecovery?.isRuntimeReady?.(runtime) === true,
      steerSnapshotTaken: false,
      remainingSteerGroups: new Map(),
      enqueuedSteerRunIds: new Set(),
    };
  }

  #hasNewerExternalWake(
    key: string,
    runtime: Readonly<TRuntimeSettings>,
    batch: FrozenFailureBatch,
  ): boolean {
    return (
      (this.#contextFreshInputRevisions.get(key) ?? 0) !==
        batch.freshInputRevisionAtStart ||
      this.#readyGenerationForRuntime(runtime) !==
        batch.readyWakeGenerationAtStart ||
      (!batch.wasRuntimeReadyAtStart &&
        this.#restoreRecovery?.isRuntimeReady?.(runtime) === true)
    );
  }

  #shouldAbortFailureBatch(
    ref: Readonly<ExecutionContextRef>,
    runtime: Readonly<TRuntimeSettings>,
    batch: FrozenFailureBatch,
  ): boolean {
    const key = encodeExecutionContextRef(ref);
    if (
      this.#closePromise !== null ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return true;
    }
    return this.#hasNewerExternalWake(key, runtime, batch);
  }

  #scheduleAbortedSweepBackoff(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
    runtime: TRuntimeSettings,
    delayMs = RESTORE_RETRY_DELAY_MS,
    options?: {
      readonly inlineSnapshotOrigin?: InlineSnapshotRetryOrigin;
    },
  ): void {
    const key = encodeExecutionContextRef(record.ref);
    if (
      this.#closePromise ||
      this.#deletingAgents.has(record.ref.agentId) ||
      this.#terminalContextKeys.has(key) ||
      this.#deferredContextRestores.has(key)
    ) {
      return;
    }
    const timer = setTimeout(() => {
      const deferred = this.#deferredContextRestores.get(key);
      if (!deferred || deferred.timer !== timer) return;
      this.#deferredContextRestores.delete(key);
      this.#launchRestoreRetry(deferred);
    }, delayMs);
    timer.unref();
    this.#deferredContextRestores.set(key, {
      timer,
      record,
      bootstrap,
      runtime,
      retryAttempt: 1,
      afterAbortedSweep: true,
      wakeOnRuntimeReady: true,
      ...(options?.inlineSnapshotOrigin
        ? { inlineSnapshotOrigin: options.inlineSnapshotOrigin }
        : {}),
    });
  }

  #chargeInlineSnapshotRetryError(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
    runtime: TRuntimeSettings,
    origin: InlineSnapshotRetryOrigin,
    error: unknown,
    observedBefore?: RestoreAttemptObservation,
    inFlightAttempt?: InFlightRestoreAttempt<TRuntimeSettings>,
    wasRuntimeReadyAtStart = false,
  ): void {
    const key = encodeExecutionContextRef(record.ref);
    if (
      this.#closePromise ||
      this.#deletingAgents.has(record.ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      this.#clearPendingClaimReconcile(key);
      return;
    }
    // Check whether a matching runtime-ready event or fresh input arrived while
    // `getContext` or `active` POST was in flight: if so, NEVER discard that
    // sole recovery signal by creating a new `await_recovery` pause entry.
    const currentReadyGen = this.#readyGenerationForRuntime(runtime);
    const wokenInFlight =
      (inFlightAttempt !== undefined &&
        inFlightAttempt.wokenByReadyGeneration >
          inFlightAttempt.readyGenerationAtStart) ||
      (observedBefore !== undefined &&
        (currentReadyGen !== observedBefore.readyWakeGenerationAtStart ||
          (!wasRuntimeReadyAtStart &&
            this.#restoreRecovery?.isRuntimeReady?.(runtime) === true) ||
          (this.#contextFreshInputRevisions.get(key) ?? 0) !==
            observedBefore.freshInputRevisionAtStart));
    if (wokenInFlight) {
      this.#inlineSnapshotRetryAttempts.delete(key);
      this.#clearPendingClaimReconcile(key);
      this.#launchRestoreRetry({
        record,
        bootstrap,
        runtime,
        retryAttempt: 1,
      });
      return;
    }
    const existing = this.#pendingClaimReconciles.get(key);
    const reconcile: PendingClaimReconcile<TRuntimeSettings> = existing ?? {
      key,
      ref: record.ref,
      runtime,
      bootstrap,
      configurationRevision: origin.configurationRevision,
      mode: "fail_inline",
      skipSuspendAfterFinish: true,
      externallySuspended: false,
      error,
      batch: this.#createFrozenFailureBatch(
        record.ref,
        runtime,
        origin.failure,
        observedBefore,
      ),
      claim: null,
      timer: null,
      attempts: 0,
      dispatchToken: 0,
      scheduledToken: null,
      executingPromise: null,
      wakeGeneration: 0,
    };
    this.#handleInlineSnapshotUnavailable(
      reconcile,
      record,
      error,
      "snapshot_error",
    );
  }

  #handleInlineSnapshotUnavailable(
    reconcile: PendingClaimReconcile<TRuntimeSettings>,
    record: ExecutionContextRecord,
    error: unknown,
    reason: "snapshot_error" | "boundary_unknown",
  ): void {
    const { key, ref, runtime, bootstrap } = reconcile;
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      this.#clearPendingClaimReconcile(key);
      return;
    }
    if (isNonRetryableClaimReconcileError(error)) {
      reconcile.batch.steerSnapshotTaken = true;
      reconcile.mode = "await_recovery";
      reconcile.pausedReason = "fatal_error";
      this.#pendingClaimReconciles.set(key, reconcile);
      this.#contextLogger(ref).log(
        "warn",
        "activation.claim_reconcile_paused",
        {
          reason: reconcile.pausedReason,
          attempts: reconcile.attempts,
          error,
        },
      );
      return;
    }
    const attempt = (this.#inlineSnapshotRetryAttempts.get(key) ?? 0) + 1;
    if (attempt <= MAX_INLINE_SNAPSHOT_RETRY_ATTEMPTS) {
      this.#inlineSnapshotRetryAttempts.set(key, attempt);
      // Abandon this uncertain sweep cleanly (never widening its frozen
      // boundary); refresh BOTH the store cache and live work-state snapshot
      // after abandoning when boundary was stale, then re-enter activation on
      // a bounded backoff timer preserving inlineSnapshotOrigin so persistent
      // getContext / active POST 503s charge the same 5-attempt budget.
      this.#clearPendingClaimReconcile(key);
      if (reason === "boundary_unknown") {
        const refreshOps: Promise<unknown>[] = [
          this.#contextStore.get(ref, this.#closeAbort.signal),
        ];
        const liveContext = this.#contexts.get(key);
        if (liveContext && liveContext.status !== "stopped") {
          refreshOps.push(
            liveContext.refreshWorkState(this.#closeAbort.signal),
          );
        }
        this.#trackBackground(
          Promise.allSettled(refreshOps).then(() => undefined),
          ref,
          "activation.inline_boundary_refresh_failed",
        );
      }
      const retryDelayMs = Math.min(
        30_000,
        RESTORE_RETRY_DELAY_MS * 2 ** Math.min(4, attempt - 1),
      );
      this.#contextLogger(ref).log(
        "warn",
        "activation.inline_snapshot_retry_deferred",
        {
          reason,
          retryAttempt: attempt,
          retryDelayMs,
          error,
        },
      );
      this.#scheduleAbortedSweepBackoff(
        record,
        bootstrap,
        runtime,
        retryDelayMs,
        {
          inlineSnapshotOrigin: {
            failure: reconcile.batch.failure,
            configurationRevision: reconcile.configurationRevision,
          },
        },
      );
      return;
    }
    // Bounded retries exhausted (e.g. persistent 503): freeze steers empty and
    // pause awaiting an explicit recovery trigger (runtime ready or fresh
    // input) so periodic waiting scans do not loop indefinitely.
    reconcile.batch.steerSnapshotTaken = true;
    reconcile.mode = "await_recovery";
    reconcile.pausedReason = "snapshot_unavailable";
    reconcile.attempts = attempt - 1;
    this.#pendingClaimReconciles.set(key, reconcile);
    this.#contextLogger(ref).log("warn", "activation.claim_reconcile_paused", {
      reason: reconcile.pausedReason,
      attempts: reconcile.attempts,
      error,
    });
  }

  #scheduleExhaustedResnapshot(
    reconcile: PendingClaimReconcile<TRuntimeSettings>,
    error?: unknown,
    initialDelayMs?: number,
  ): void {
    const { key, ref } = reconcile;
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      this.#clearPendingClaimReconcile(key);
      return;
    }
    this.#pendingClaimReconciles.set(key, reconcile);
    if (reconcile.timer) {
      clearTimeout(reconcile.timer);
      reconcile.timer = null;
    }
    if (error !== undefined && isNonRetryableClaimReconcileError(error)) {
      reconcile.batch.steerSnapshotTaken = true;
      reconcile.mode = "await_recovery";
      reconcile.pausedReason = "fatal_error";
      this.#contextLogger(ref).log(
        "warn",
        "activation.claim_reconcile_paused",
        {
          reason: reconcile.pausedReason,
          attempts: reconcile.attempts,
          error,
        },
      );
      return;
    }
    reconcile.attempts += 1;
    if (reconcile.attempts > MAX_EXHAUSTED_RESNAPSHOT_ATTEMPTS) {
      reconcile.batch.steerSnapshotTaken = true;
      reconcile.mode = "await_recovery";
      reconcile.pausedReason = "budget_exhausted";
      this.#contextLogger(ref).log(
        "warn",
        "activation.claim_reconcile_paused",
        {
          reason: reconcile.pausedReason,
          attempts: reconcile.attempts - 1,
          error,
        },
      );
      return;
    }
    reconcile.mode = "exhausted_resnapshot";
    reconcile.pausedReason = undefined;
    const retryDelayMs =
      reconcile.attempts === 1 && initialDelayMs !== undefined
        ? initialDelayMs
        : RESTORE_RETRY_DELAY_MS * 2 ** Math.max(0, reconcile.attempts - 1);
    const timer = setTimeout(() => {
      if (
        this.#pendingClaimReconciles.get(key) !== reconcile ||
        reconcile.timer !== timer
      ) {
        return;
      }
      reconcile.timer = null;
      this.#launchPendingClaimReconcile(reconcile);
    }, retryDelayMs);
    timer.unref();
    reconcile.timer = timer;
  }

  #beginInlineFailureSweep(
    context: ContextExecutor<TRuntimeSettings>,
    failure: RuntimeExecutionFailure,
    observedBefore?: RestoreAttemptObservation,
  ): InlineFailureSweepSession {
    const key = context.key;
    const releaseObserver = this.#beginInputRevisionObserver(key);
    const existing = this.#pendingClaimReconciles.get(key);
    if (existing) {
      existing.dispatchToken += 1;
      existing.scheduledToken = null;
      if (existing.timer) {
        clearTimeout(existing.timer);
        existing.timer = null;
      }
    }
    let resolveInlineExecution!: () => void;
    const inlineExecutionPromise = new Promise<void>((resolve) => {
      resolveInlineExecution = resolve;
    });
    const reconcile: PendingClaimReconcile<TRuntimeSettings> = {
      key,
      ref: context.ref,
      runtime: context.runtime,
      bootstrap: this.#bootstrapHints.get(key) ?? "restored",
      configurationRevision: context.configurationRevision,
      mode: "fail_inline",
      skipSuspendAfterFinish: true,
      externallySuspended: false,
      batch: this.#createFrozenFailureBatch(
        context.ref,
        context.runtime,
        failure,
        observedBefore,
      ),
      claim: existing?.claim ?? null,
      timer: null,
      attempts: 0,
      dispatchToken: 0,
      scheduledToken: null,
      executingPromise: inlineExecutionPromise,
      wakeGeneration: 0,
    };
    const startWakeGeneration = reconcile.wakeGeneration;
    let inlineExecutionFinished = false;
    const finishInlineExecution = (): void => {
      if (inlineExecutionFinished) return;
      inlineExecutionFinished = true;
      if (reconcile.executingPromise === inlineExecutionPromise) {
        reconcile.executingPromise = null;
      }
      resolveInlineExecution();
    };
    this.#pendingClaimReconciles.set(key, reconcile);
    const activeRecord = (): ExecutionContextRecord => ({
      ...context.record,
      targetResidency: context.targetResidency,
    });
    const resumeAfterAbort = (failedCount = 0): void => {
      if (
        this.#closePromise ||
        this.#deletingAgents.has(context.ref.agentId) ||
        this.#terminalContextKeys.has(key) ||
        this.#deferredContextRestores.has(key)
      ) {
        return;
      }
      const hasExternalWake =
        reconcile.wakeGeneration > startWakeGeneration ||
        this.#hasNewerExternalWake(key, context.runtime, reconcile.batch);
      if (hasExternalWake) {
        this.#inlineSnapshotRetryAttempts.delete(key);
        this.#launchRestoreRetry({
          record: activeRecord(),
          bootstrap: reconcile.bootstrap,
          runtime: context.runtime,
          retryAttempt: 1,
        });
      } else if (failedCount > 0) {
        // Genuine forward progress on a multi-Run queue: refresh work state so
        // the next head Run enters the next frozen boundary cleanly.
        this.#inlineSnapshotRetryAttempts.delete(key);
        if (context.status !== "stopped") {
          this.#trackBackground(
            context.refreshWorkState(this.#closeAbort.signal),
            context.ref,
            "activation.inline_boundary_refresh_failed",
          );
        }
        this.#scheduleAbortedSweepBackoff(
          activeRecord(),
          reconcile.bootstrap,
          context.runtime,
          RESTORE_RETRY_DELAY_MS,
          {
            inlineSnapshotOrigin: {
              failure: reconcile.batch.failure,
              configurationRevision: reconcile.configurationRevision,
            },
          },
        );
      } else {
        // Zero-progress abort without an external wake: charge the bounded
        // exponential inline-snapshot budget (1s..16s -> await_recovery) rather
        // than looping every 1s or hammering /contexts/residency.
        this.#handleInlineSnapshotUnavailable(
          reconcile,
          activeRecord(),
          new Error("Inline failure sweep aborted without progress"),
          "boundary_unknown",
        );
      }
    };
    return {
      batch: reconcile.batch,
      signal: this.#closeAbort.signal,
      shouldAbort: () =>
        reconcile.wakeGeneration > startWakeGeneration ||
        this.#shouldAbortFailureBatch(
          context.ref,
          context.runtime,
          reconcile.batch,
        ),
      getClaim: () => reconcile.claim,
      setClaim: (claim) => {
        reconcile.claim = claim;
      },
      scheduleReconcile: (error) => {
        finishInlineExecution();
        releaseObserver();
        if (
          reconcile.wakeGeneration > startWakeGeneration &&
          !this.#closePromise &&
          this.#pendingClaimReconciles.get(key) === reconcile
        ) {
          reconcile.pausedReason = undefined;
          reconcile.attempts = 0;
          this.#launchPendingClaimReconcile(reconcile);
          return;
        }
        this.#schedulePendingClaimReconcile(reconcile, error);
      },
      onSnapshotUnavailable: (error, reason = "snapshot_error") => {
        finishInlineExecution();
        releaseObserver();
        if (
          reconcile.wakeGeneration > startWakeGeneration ||
          this.#shouldAbortFailureBatch(
            context.ref,
            context.runtime,
            reconcile.batch,
          )
        ) {
          this.#inlineSnapshotRetryAttempts.delete(key);
          if (reconcile.claim === null) {
            this.#clearPendingClaimReconcile(key);
            resumeAfterAbort();
          } else {
            reconcile.mode = "requeue_only";
            reconcile.pausedReason = undefined;
            reconcile.attempts = 0;
            this.#launchPendingClaimReconcile(reconcile);
          }
          return;
        }
        this.#handleInlineSnapshotUnavailable(
          reconcile,
          activeRecord(),
          error,
          reason,
        );
      },
      complete: (outcome, failedCount = 0) => {
        finishInlineExecution();
        releaseObserver();
        if (outcome === "completed") {
          this.#inlineSnapshotRetryAttempts.delete(key);
        }
        if (reconcile.claim === null) {
          this.#clearPendingClaimReconcile(key);
        }
        if (outcome === "aborted" && reconcile.claim === null) {
          resumeAfterAbort(failedCount);
        }
      },
    };
  }

  async #reconcilePendingFailureClaimBeforeActivation(
    context: ContextExecutor<TRuntimeSettings>,
  ): Promise<void> {
    const key = context.key;
    let reconcile = this.#pendingClaimReconciles.get(key);
    if (!reconcile) return;
    if (reconcile.timer) {
      clearTimeout(reconcile.timer);
      reconcile.timer = null;
    }
    // Invalidate any queued background reconcile waiting behind this activation
    // on runContext(key): a caller holding runContext(key) must NEVER await a
    // promise queued behind itself on the same key.
    reconcile.dispatchToken += 1;
    reconcile.scheduledToken = null;
    if (reconcile.executingPromise) {
      // Only non-runContext callers (e.g. submitTrustedTurn) can observe an
      // actively executing leaf HTTP reconcile; waiting here is deadlock-free
      // because executingPromise never acquires runContext or #transitionTail.
      await reconcile.executingPromise;
      reconcile = this.#pendingClaimReconciles.get(key);
      if (!reconcile) return;
      if (reconcile.timer) {
        clearTimeout(reconcile.timer);
        reconcile.timer = null;
      }
      reconcile.dispatchToken += 1;
      reconcile.scheduledToken = null;
    }
    if (reconcile.claim === null) {
      this.#clearPendingClaimReconcile(key);
      return;
    }
    const startWakeGeneration = reconcile.wakeGeneration;
    let shouldRedispatchOnWake = false;
    const activeReconcile = reconcile;
    const inlineOperation = (async () => {
      try {
        await context.requeueUnsettledFailureClaim(
          {
            get: () => activeReconcile.claim,
            set: (claim) => {
              activeReconcile.claim = claim;
            },
          },
          this.#closeAbort.signal,
        );
        this.#clearPendingClaimReconcile(key);
      } catch (error) {
        activeReconcile.mode = "requeue_only";
        if (activeReconcile.wakeGeneration > startWakeGeneration) {
          shouldRedispatchOnWake = true;
        } else {
          activeReconcile.pausedReason = undefined;
          activeReconcile.attempts = 0;
          this.#schedulePendingClaimReconcile(activeReconcile, error);
        }
        throw error;
      }
    })();
    const trackedInline = inlineOperation.then(
      () => undefined,
      () => undefined,
    );
    activeReconcile.executingPromise = trackedInline;
    try {
      await inlineOperation;
    } finally {
      if (activeReconcile.executingPromise === trackedInline) {
        activeReconcile.executingPromise = null;
      }
      if (
        (shouldRedispatchOnWake ||
          activeReconcile.wakeGeneration > startWakeGeneration) &&
        !this.#closePromise &&
        this.#pendingClaimReconciles.get(key) === activeReconcile
      ) {
        activeReconcile.pausedReason = undefined;
        activeReconcile.attempts = 0;
        this.#launchPendingClaimReconcile(activeReconcile);
      }
    }
  }

  #clearPendingClaimReconcile(key: string): void {
    const existing = this.#pendingClaimReconciles.get(key);
    if (!existing) return;
    existing.dispatchToken += 1;
    existing.scheduledToken = null;
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    this.#pendingClaimReconciles.delete(key);
    this.#pruneContextRevisionTracking(key);
  }

  #schedulePendingClaimReconcile(
    reconcile: PendingClaimReconcile<TRuntimeSettings>,
    error: unknown,
  ): void {
    const { key, ref } = reconcile;
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      this.#clearPendingClaimReconcile(key);
      return;
    }
    this.#pendingClaimReconciles.set(key, reconcile);
    if (reconcile.timer) {
      clearTimeout(reconcile.timer);
      reconcile.timer = null;
    }
    if (isNonRetryableClaimReconcileError(error)) {
      reconcile.pausedReason = "fatal_error";
      this.#contextLogger(ref).log(
        "warn",
        "activation.claim_reconcile_paused",
        {
          reason: reconcile.pausedReason,
          attempts: reconcile.attempts,
          claimId: reconcile.claim?.claimId,
          runId: reconcile.claim?.runId,
          error,
        },
      );
      return;
    }
    reconcile.attempts += 1;
    if (reconcile.attempts > MAX_PENDING_CLAIM_RECONCILE_ATTEMPTS) {
      reconcile.pausedReason = "budget_exhausted";
      this.#contextLogger(ref).log(
        "warn",
        "activation.claim_reconcile_paused",
        {
          reason: reconcile.pausedReason,
          attempts: reconcile.attempts - 1,
          claimId: reconcile.claim?.claimId,
          runId: reconcile.claim?.runId,
          error,
        },
      );
      return;
    }
    const retryDelayMs = Math.min(
      30_000,
      RESTORE_RETRY_DELAY_MS *
        2 ** Math.min(5, Math.max(0, reconcile.attempts - 1)),
    );
    this.#contextLogger(ref).log(
      "warn",
      "activation.restore_exhaustion_reconcile_deferred",
      {
        error,
        retryAttempt: reconcile.attempts,
        retryDelayMs,
        claimId: reconcile.claim?.claimId,
        runId: reconcile.claim?.runId,
      },
    );
    const timer = setTimeout(() => {
      if (
        this.#pendingClaimReconciles.get(key) !== reconcile ||
        reconcile.timer !== timer
      ) {
        return;
      }
      reconcile.timer = null;
      this.#launchPendingClaimReconcile(reconcile);
    }, retryDelayMs);
    timer.unref();
    reconcile.timer = timer;
  }

  #launchPendingClaimReconcile(
    reconcile: PendingClaimReconcile<TRuntimeSettings>,
  ): void {
    if (
      reconcile.scheduledToken !== null ||
      reconcile.executingPromise !== null ||
      this.#closePromise
    ) {
      return;
    }
    if (reconcile.timer) {
      clearTimeout(reconcile.timer);
      reconcile.timer = null;
    }
    const token = ++reconcile.dispatchToken;
    reconcile.scheduledToken = token;
    let started = false;
    let startWakeGeneration = reconcile.wakeGeneration;
    const operation = this.#agentLifecycle
      .runContext(reconcile.ref, () => {
        if (
          reconcile.dispatchToken !== token ||
          this.#pendingClaimReconciles.get(reconcile.key) !== reconcile ||
          this.#closePromise
        ) {
          return Promise.resolve();
        }
        return this.#restoreOperations.run(() => {
          if (
            reconcile.dispatchToken !== token ||
            this.#pendingClaimReconciles.get(reconcile.key) !== reconcile ||
            this.#closePromise
          ) {
            return Promise.resolve();
          }
          started = true;
          startWakeGeneration = reconcile.wakeGeneration;
          return this.#runPendingClaimReconcile(
            reconcile,
            token,
            startWakeGeneration,
          );
        });
      })
      .finally(() => {
        if (reconcile.scheduledToken === token) {
          reconcile.scheduledToken = null;
        }
        if (
          started &&
          !this.#closePromise &&
          this.#pendingClaimReconciles.get(reconcile.key) === reconcile &&
          reconcile.dispatchToken === token &&
          reconcile.wakeGeneration > startWakeGeneration
        ) {
          reconcile.pausedReason = undefined;
          reconcile.attempts = 0;
          this.#launchPendingClaimReconcile(reconcile);
        }
        this.#pruneContextRevisionTracking(reconcile.key);
      });
    this.#trackBackground(
      operation,
      reconcile.ref,
      "activation.claim_reconcile_failed",
    );
  }

  async #runReconcileLeafHttp<T>(
    reconcile: PendingClaimReconcile<TRuntimeSettings>,
    operation: () => Promise<T>,
  ): Promise<T> {
    const task = operation();
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    reconcile.executingPromise = settled;
    try {
      return await task;
    } finally {
      if (reconcile.executingPromise === settled) {
        reconcile.executingPromise = null;
      }
    }
  }

  async #runPendingClaimReconcile(
    reconcile: PendingClaimReconcile<TRuntimeSettings>,
    token: number,
    startWakeGeneration: number,
  ): Promise<void> {
    const { key, ref, runtime, bootstrap, batch } = reconcile;
    const isStillActive = (): boolean =>
      !this.#closePromise &&
      !this.#deletingAgents.has(ref.agentId) &&
      !this.#terminalContextKeys.has(key) &&
      this.#pendingClaimReconciles.get(key) === reconcile &&
      reconcile.dispatchToken === token;
    if (!isStillActive()) {
      return;
    }
    const shouldAbort = (): boolean =>
      reconcile.mode === "requeue_only" ||
      this.#shouldAbortFailureBatch(ref, runtime, batch);
    const claimAccessor = {
      get: () => reconcile.claim,
      set: (claim: UnsettledFailureClaim | null) => {
        reconcile.claim = claim;
      },
    };
    const signal = this.#closeAbort.signal;
    const context = this.#contexts.get(key);
    try {
      if (context && context.status !== "stopped") {
        if (reconcile.mode === "exhausted_resnapshot") {
          const runtimeRecovered =
            this.#restoreRecovery?.isRuntimeReady?.(runtime) === true ||
            this.#readyGenerationForRuntime(runtime) !==
              batch.readyWakeGenerationAtStart ||
            reconcile.wakeGeneration > startWakeGeneration;
          if (runtimeRecovered) {
            this.#clearPendingClaimReconcile(key);
            context.clearAutomaticActivationFailure();
            const current = await this.#contextStore
              .get(ref, signal)
              .catch(() => ({
                ...context.record,
                targetResidency: context.targetResidency,
              }));
            if (signal.aborted || this.#closePromise) return;
            if (current && current.terminalReason === undefined) {
              this.#launchRestoreRetry({
                record: current,
                bootstrap,
                runtime,
                retryAttempt: 1,
              });
            }
            return;
          }
          try {
            await this.#runReconcileLeafHttp(reconcile, () =>
              context.refreshWorkState(signal, { includeHeadRunInputs: true }),
            );
          } catch (refreshError) {
            if (!isStillActive()) return;
            if (reconcile.wakeGeneration > startWakeGeneration) return;
            this.#scheduleExhaustedResnapshot(reconcile, refreshError);
            return;
          }
          if (!isStillActive()) return;
          if (
            this.#restoreRecovery?.isRuntimeReady?.(runtime) === true ||
            reconcile.wakeGeneration > startWakeGeneration
          ) {
            this.#clearPendingClaimReconcile(key);
            context.clearAutomaticActivationFailure();
            const current = await this.#contextStore
              .get(ref, signal)
              .catch(() => ({
                ...context.record,
                targetResidency: context.targetResidency,
              }));
            if (signal.aborted || this.#closePromise) return;
            if (current && current.terminalReason === undefined) {
              this.#launchRestoreRetry({
                record: current,
                bootstrap,
                runtime,
                retryAttempt: 1,
              });
            }
            return;
          }
          const freshSnap = context.peekWorkStateSnapshot();
          if (freshSnap !== undefined && !freshSnap.hasPendingWork) {
            this.#clearPendingClaimReconcile(key);
            await this.#suspendContextWithWorkStateBarrier(
              context,
              {
                ...context.record,
                targetResidency: context.targetResidency,
              },
              {
                shouldAbort: () =>
                  this.#closePromise !== null ||
                  this.#deletingAgents.has(ref.agentId) ||
                  this.#terminalContextKeys.has(key) ||
                  this.#restoreRecovery?.isRuntimeReady?.(runtime) === true ||
                  context.activationInFlight,
                signal,
                runtime,
                bootstrap,
                reason: "retry_exhausted",
                error: reconcile.error,
                requireEmptyWorkState: true,
                markExhaustedSuspend: true,
                onAbortRecover: (activeRec, hasExternalWake) => {
                  if (hasExternalWake) {
                    this.#launchRestoreRetry({
                      record: activeRec,
                      bootstrap,
                      runtime,
                      retryAttempt: 1,
                    });
                  } else {
                    this.#scheduleAbortedSweepBackoff(
                      activeRec,
                      bootstrap,
                      runtime,
                    );
                  }
                },
              },
            );
            return;
          }
          const cycleAnchor = reconcile.cycleAnchor;
          // Construct the resnapshotted work-state boundary strictly without
          // widening:
          // 1. If the head queued Run matches our frozen pre-exhaustion head
          //    Run, keep its original `initialInputIds` (never absorbing newly
          //    coalesced same-Inbox inputs).
          // 2. If the original frozen head Run is already gone and the current
          //    head is a newer Run (not pre-existing), stop exhausted_resnapshot
          //    and let a fresh admission cycle handle the newer Run.
          // 3. Filter steers to ONLY pre-exhaustion / mature steers so newly
          //    arrived steers (e.g. during final getContext) are never killed.
          let scopedSnap: FrozenWorkStateBoundary | undefined = freshSnap;
          if (freshSnap !== undefined) {
            let scopedHead = freshSnap.nextQueuedRun;
            if (scopedHead !== undefined && cycleAnchor?.frozenHeadRun) {
              if (scopedHead.runId === cycleAnchor.frozenHeadRun.runId) {
                scopedHead = {
                  ...scopedHead,
                  initialInputIds: cycleAnchor.frozenHeadRun.initialInputIds,
                };
              } else {
                // Original exhausted head Run already finished/disappeared.
                scopedHead = undefined;
              }
            }
            const allowedSteerIds = new Set<string>();
            for (const steerId of freshSnap.steerInputIds) {
              const steerCreatedAtMs = freshSnap.steerCreatedAtMs?.get(steerId);
              if (
                cycleAnchor === undefined ||
                cycleAnchor.exhaustedSteerInputIds?.has(steerId) ||
                isPreExistingMatureTimestamp(
                  steerCreatedAtMs,
                  cycleAnchor,
                  (this.#contextFreshInputRevisions.get(key) ?? 0) ===
                    cycleAnchor.startFreshInputRevision,
                )
              ) {
                allowedSteerIds.add(steerId);
              }
            }
            scopedSnap = {
              ...freshSnap,
              ...(scopedHead !== undefined
                ? { nextQueuedRun: scopedHead }
                : { nextQueuedRun: undefined }),
              steerInputIds: allowedSteerIds,
            };
          }
          if (
            scopedSnap !== undefined &&
            scopedSnap.nextQueuedRun === undefined &&
            scopedSnap.steerInputIds.size === 0 &&
            reconcile.claim === null
          ) {
            // All pre-exhaustion items are already gone; remaining pending work
            // is strictly newer and gets a fresh admission cycle.
            this.#clearPendingClaimReconcile(key);
            context.clearAutomaticActivationFailure();
            if (
              !this.#closePromise &&
              !this.#deletingAgents.has(ref.agentId) &&
              !this.#terminalContextKeys.has(key)
            ) {
              this.#scheduleAbortedSweepBackoff(
                { ...context.record, targetResidency: "active" },
                bootstrap,
                runtime,
              );
            }
            return;
          }
          const freshReadyGen = this.#readyGenerationForRuntime(runtime);
          const freshBatch: FrozenFailureBatch = {
            failure: batch.failure,
            ...(batch.maxInputSequence !== undefined
              ? { maxInputSequence: batch.maxInputSequence }
              : {}),
            sequenceAuthorityAvailable: batch.sequenceAuthorityAvailable,
            ...(scopedSnap !== undefined
              ? { workStateBoundary: scopedSnap }
              : {}),
            workStateAuthorityAvailable: context.hasWorkStateAuthority(),
            freshInputRevisionAtStart:
              this.#contextFreshInputRevisions.get(key) ?? 0,
            readyWakeGenerationAtStart: freshReadyGen,
            wasRuntimeReadyAtStart: false,
            steerSnapshotTaken: false,
            remainingSteerGroups: new Map(),
            enqueuedSteerRunIds: new Set(),
          };
          reconcile.batch = freshBatch;
          // Only runtime recovery or lifecycle termination aborts an already
          // exhausted batch's resnapshotted settlement of the earliest head
          // Run; newer separate Runs and coalesced same-Inbox inputs stay
          // protected by `scopedSnap` (`initialInputIds` + `steerInputIds`)
          // and are never killed.
          const shouldAbortExhaustedSweep = (): boolean =>
            this.#closePromise !== null ||
            this.#deletingAgents.has(ref.agentId) ||
            this.#terminalContextKeys.has(key) ||
            reconcile.mode === "requeue_only" ||
            this.#restoreRecovery?.isRuntimeReady?.(runtime) === true ||
            this.#readyGenerationForRuntime(runtime) !== freshReadyGen;
          let resnapResult: Awaited<ReturnType<typeof context.failPendingRuns>>;
          try {
            resnapResult = await this.#runReconcileLeafHttp(reconcile, () =>
              context.failPendingRuns(freshBatch.failure, {
                batch: freshBatch,
                claimAccessor,
                shouldAbort: shouldAbortExhaustedSweep,
                signal,
              }),
            );
          } catch (failError) {
            if (!isStillActive()) return;
            if (
              reconcile.claim !== null ||
              freshBatch.remainingSteerGroups.size > 0 ||
              freshBatch.enqueuedSteerRunIds.size > 0
            ) {
              reconcile.mode = "fail_and_suspend";
              reconcile.attempts = 0;
              if (reconcile.wakeGeneration > startWakeGeneration) return;
              this.#schedulePendingClaimReconcile(reconcile, failError);
            } else {
              if (reconcile.wakeGeneration > startWakeGeneration) return;
              this.#scheduleExhaustedResnapshot(reconcile, failError);
            }
            return;
          }
          if (!isStillActive()) return;
          if (
            cycleAnchor !== undefined &&
            cycleAnchor.firstSettledRunCreatedAtMs === undefined &&
            freshBatch.firstSettledRunCreatedAtMs !== undefined
          ) {
            cycleAnchor.firstSettledRunCreatedAtMs =
              freshBatch.firstSettledRunCreatedAtMs;
          }
          if (resnapResult.status === "snapshot_unavailable") {
            this.#scheduleExhaustedResnapshot(
              reconcile,
              new Error("Exhausted resnapshot work-state unavailable"),
            );
            return;
          }
          if (
            resnapResult.status === "aborted" ||
            shouldAbortExhaustedSweep()
          ) {
            if (reconcile.claim !== null) {
              await this.#runReconcileLeafHttp(reconcile, () =>
                context.requeueUnsettledFailureClaim(claimAccessor, signal),
              );
              if (!isStillActive()) return;
            }
            const runtimeRecoveredNow =
              this.#restoreRecovery?.isRuntimeReady?.(runtime) === true ||
              this.#readyGenerationForRuntime(runtime) !== freshReadyGen ||
              reconcile.wakeGeneration > startWakeGeneration;
            // P2-1: When resnapshot settled an already-exhausted head Run
            // (failedCount > 0) and hit the next pre-existing queued Run from
            // before startup while runtime is still down, advance immediately
            // via short-backoff `exhausted_resnapshot` instead of restarting a
            // full 750s cycle for every pre-existing Run.
            if (
              !runtimeRecoveredNow &&
              !this.#closePromise &&
              !this.#deletingAgents.has(ref.agentId) &&
              !this.#terminalContextKeys.has(key) &&
              resnapResult.status === "aborted" &&
              (resnapResult.failedCount ?? 0) > 0 &&
              resnapResult.abortedReason === "post_boundary_run" &&
              resnapResult.requeuedRun !== undefined &&
              cycleAnchor !== undefined &&
              isPreExistingMatureTimestamp(
                resnapResult.requeuedRun.maxInputCreatedAtMs,
                cycleAnchor,
                (this.#contextFreshInputRevisions.get(key) ?? 0) ===
                  cycleAnchor.startFreshInputRevision,
              )
            ) {
              cycleAnchor.frozenHeadRun =
                resnapResult.requeuedRun.initialInputIds !== undefined
                  ? {
                      runId: resnapResult.requeuedRun.runId,
                      initialInputIds: new Set(
                        resnapResult.requeuedRun.initialInputIds,
                      ),
                    }
                  : undefined;
              reconcile.attempts = 0;
              this.#scheduleExhaustedResnapshot(
                reconcile,
                undefined,
                RESTORE_RETRY_DELAY_MS,
              );
              return;
            }
            // P1-1: If a newly arrived same-Inbox input coalesced into the
            // head Run (`coalesced_unobserved_input`), abandon exhausted_resnapshot
            // and give the coalesced Run a fresh admission cycle so the new
            // input is never killed 1s later.
            this.#clearPendingClaimReconcile(key);
            context.clearAutomaticActivationFailure();
            if (
              !this.#closePromise &&
              !this.#deletingAgents.has(ref.agentId) &&
              !this.#terminalContextKeys.has(key)
            ) {
              const current = await this.#contextStore
                .get(ref, signal)
                .catch(() => ({
                  ...context.record,
                  targetResidency: context.targetResidency,
                }));
              if (signal.aborted || this.#closePromise) return;
              if (current && current.terminalReason === undefined) {
                const runtimeReadyNow =
                  this.#restoreRecovery?.isRuntimeReady?.(runtime) === true;
                if (runtimeReadyNow) {
                  this.#launchRestoreRetry({
                    record: current,
                    bootstrap,
                    runtime,
                    retryAttempt: 1,
                  });
                } else {
                  this.#scheduleAbortedSweepBackoff(
                    current,
                    bootstrap,
                    runtime,
                  );
                }
              }
            }
            return;
          }
          this.#clearPendingClaimReconcile(key);
          this.#inlineSnapshotRetryAttempts.delete(key);
          if (
            !reconcile.skipSuspendAfterFinish &&
            !context.activationInFlight
          ) {
            const suspendMaxSeq = maxSequenceOf(
              freshBatch.maxInputSequence,
              freshBatch.maxSettledInputSequence,
            );
            await this.#suspendContextWithWorkStateBarrier(
              context,
              {
                ...context.record,
                targetResidency: context.targetResidency,
              },
              {
                shouldAbort: () =>
                  shouldAbortExhaustedSweep() || context.activationInFlight,
                ...(suspendMaxSeq !== undefined
                  ? { maxInputSequence: suspendMaxSeq }
                  : {}),
                signal,
                runtime,
                bootstrap,
                reason: "retry_exhausted",
                error: reconcile.error,
                requireEmptyWorkState: true,
                markExhaustedSuspend: true,
                onAbortRecover: (activeRec, hasExternalWake) => {
                  if (hasExternalWake) {
                    this.#launchRestoreRetry({
                      record: activeRec,
                      bootstrap,
                      runtime,
                      retryAttempt: 1,
                    });
                  } else {
                    this.#scheduleAbortedSweepBackoff(
                      activeRec,
                      bootstrap,
                      runtime,
                    );
                  }
                },
              },
            );
          }
          return;
        }
        if (reconcile.mode === "await_recovery" && !shouldAbort()) {
          reconcile.pausedReason =
            reconcile.pausedReason ?? "snapshot_unavailable";
          return;
        }
        if (shouldAbort()) {
          if (reconcile.claim !== null) {
            await this.#runReconcileLeafHttp(reconcile, () =>
              context.requeueUnsettledFailureClaim(claimAccessor, signal),
            );
            if (!isStillActive()) return;
          }
          this.#clearPendingClaimReconcile(key);
          context.clearAutomaticActivationFailure();
          if (
            !this.#closePromise &&
            !this.#deletingAgents.has(ref.agentId) &&
            !this.#terminalContextKeys.has(key)
          ) {
            const runtimeReady =
              this.#restoreRecovery?.isRuntimeReady?.(runtime) === true;
            const newInputArrived =
              (this.#contextFreshInputRevisions.get(key) ?? 0) !==
              batch.freshInputRevisionAtStart;
            const hasExternalWake =
              reconcile.wakeGeneration > startWakeGeneration ||
              this.#hasNewerExternalWake(key, runtime, batch);
            this.#contextLogger(ref).log(
              "info",
              "activation.restore_exhaustion_aborted",
              {
                runtimeReady,
                newInputArrived,
              },
            );
            const current = await this.#contextStore
              .get(ref, signal)
              .catch(() => ({
                ...context.record,
                targetResidency: context.targetResidency,
              }));
            if (signal.aborted || this.#closePromise) return;
            if (current && current.terminalReason === undefined) {
              if (
                current.targetResidency === "active" ||
                !reconcile.skipSuspendAfterFinish
              ) {
                if (hasExternalWake) {
                  this.#launchRestoreRetry({
                    record: current,
                    bootstrap,
                    runtime,
                    retryAttempt: 1,
                  });
                } else {
                  this.#scheduleAbortedSweepBackoff(
                    current,
                    bootstrap,
                    runtime,
                  );
                }
              } else if (
                !reconcile.externallySuspended &&
                (runtimeReady || newInputArrived)
              ) {
                this.#redeliverWake?.(key, "queued");
              }
            }
          }
          return;
        }
        const result = await this.#runReconcileLeafHttp(reconcile, () =>
          context.failPendingRuns(batch.failure, {
            batch,
            claimAccessor,
            shouldAbort,
            signal,
          }),
        );
        if (!isStillActive()) return;
        if (result.status === "snapshot_unavailable") {
          if (reconcile.wakeGeneration > startWakeGeneration || shouldAbort()) {
            if (reconcile.claim !== null) {
              await this.#runReconcileLeafHttp(reconcile, () =>
                context.requeueUnsettledFailureClaim(claimAccessor, signal),
              );
              if (!isStillActive()) return;
            }
            this.#clearPendingClaimReconcile(key);
            context.clearAutomaticActivationFailure();
            const current = await this.#contextStore
              .get(ref, signal)
              .catch(() => ({
                ...context.record,
                targetResidency: context.targetResidency,
              }));
            if (signal.aborted || this.#closePromise) return;
            if (current && current.terminalReason === undefined) {
              this.#launchRestoreRetry({
                record: current,
                bootstrap,
                runtime,
                retryAttempt: 1,
              });
            }
            return;
          }
          this.#handleInlineSnapshotUnavailable(
            reconcile,
            {
              ...context.record,
              targetResidency: context.targetResidency,
            },
            reconcile.error ??
              new Error("Failure sweep snapshot unavailable during reconcile"),
            batch.maxInputSequence === undefined
              ? "boundary_unknown"
              : "snapshot_error",
          );
          return;
        }
        if (result.status === "aborted" || shouldAbort()) {
          if (reconcile.claim !== null) {
            await this.#runReconcileLeafHttp(reconcile, () =>
              context.requeueUnsettledFailureClaim(claimAccessor, signal),
            );
            if (!isStillActive()) return;
          }
          this.#clearPendingClaimReconcile(key);
          context.clearAutomaticActivationFailure();
          if (
            !this.#closePromise &&
            !this.#deletingAgents.has(ref.agentId) &&
            !this.#terminalContextKeys.has(key)
          ) {
            const runtimeReady =
              this.#restoreRecovery?.isRuntimeReady?.(runtime) === true;
            const newInputArrived =
              (this.#contextFreshInputRevisions.get(key) ?? 0) !==
              batch.freshInputRevisionAtStart;
            const hasExternalWake =
              reconcile.wakeGeneration > startWakeGeneration ||
              this.#hasNewerExternalWake(key, runtime, batch);
            this.#contextLogger(ref).log(
              "info",
              "activation.restore_exhaustion_aborted",
              {
                runtimeReady,
                newInputArrived,
              },
            );
            const current = await this.#contextStore
              .get(ref, signal)
              .catch(() => ({
                ...context.record,
                targetResidency: context.targetResidency,
              }));
            if (signal.aborted || this.#closePromise) return;
            if (current && current.terminalReason === undefined) {
              if (
                current.targetResidency === "active" ||
                !reconcile.skipSuspendAfterFinish
              ) {
                if (hasExternalWake) {
                  this.#launchRestoreRetry({
                    record: current,
                    bootstrap,
                    runtime,
                    retryAttempt: 1,
                  });
                } else {
                  this.#scheduleAbortedSweepBackoff(
                    current,
                    bootstrap,
                    runtime,
                  );
                }
              } else if (
                !reconcile.externallySuspended &&
                (runtimeReady || newInputArrived)
              ) {
                this.#redeliverWake?.(key, "queued");
              }
            }
          }
          return;
        }
        this.#clearPendingClaimReconcile(key);
        this.#inlineSnapshotRetryAttempts.delete(key);
        if (
          reconcile.mode === "fail_and_suspend" &&
          !reconcile.skipSuspendAfterFinish &&
          !context.activationInFlight
        ) {
          const suspendMaxSeq = maxSequenceOf(
            batch.maxInputSequence,
            batch.maxSettledInputSequence,
          );
          await this.#suspendContextWithWorkStateBarrier(
            context,
            {
              ...context.record,
              targetResidency: context.targetResidency,
            },
            {
              shouldAbort: () => shouldAbort() || context.activationInFlight,
              ...(suspendMaxSeq !== undefined
                ? { maxInputSequence: suspendMaxSeq }
                : {}),
              signal,
              runtime,
              bootstrap,
              reason: "retry_exhausted",
              error: reconcile.error,
              requireEmptyWorkState: true,
              markExhaustedSuspend: true,
              isExternalWake: () =>
                reconcile.wakeGeneration > startWakeGeneration ||
                this.#hasNewerExternalWake(key, runtime, batch),
              onAbortRecover: (activeRec, hasExternalWake) => {
                if (hasExternalWake) {
                  this.#launchRestoreRetry({
                    record: activeRec,
                    bootstrap,
                    runtime,
                    retryAttempt: 1,
                  });
                } else {
                  this.#scheduleAbortedSweepBackoff(
                    activeRec,
                    bootstrap,
                    runtime,
                  );
                }
              },
            },
          );
        }
        return;
      }

      // Context was suspended, unbound, or disposed while an unconfirmed claim
      // (or fatal/snapshot-paused inline failure) was still outstanding.
      // Reconcile directly with the preserved claim_id against a short-lived
      // TeamHub state port so the Run never strands in `running`.
      if (reconcile.mode === "await_recovery" && !shouldAbort()) {
        reconcile.pausedReason = "snapshot_unavailable";
        return;
      }
      let detachedOutcome: "completed" | "aborted" = shouldAbort()
        ? "aborted"
        : "completed";
      const hadUnsettledClaim = reconcile.claim !== null;
      if (hadUnsettledClaim) {
        detachedOutcome = await this.#runReconcileLeafHttp(
          reconcile,
          async () => {
            if (signal.aborted) return "aborted";
            const detachedState = await this.#executorServices.stateFactory({
              ref,
              configurationRevision: reconcile.configurationRevision,
              runtime,
              signal,
            });
            const closeDetachedOnAbort = () => {
              void Promise.resolve(detachedState.close()).catch(
                () => undefined,
              );
            };
            signal.addEventListener("abort", closeDetachedOnAbort, {
              once: true,
            });
            try {
              if (signal.aborted) return "aborted";
              if (shouldAbort()) {
                await requeueUnsettledFailureClaimWithState(
                  detachedState,
                  claimAccessor,
                  signal,
                );
                return "aborted";
              }
              return await settleDetachedFailureClaimWithState(
                detachedState,
                batch,
                claimAccessor,
                shouldAbort,
                signal,
              );
            } finally {
              signal.removeEventListener("abort", closeDetachedOnAbort);
              await Promise.resolve(detachedState.close()).catch(
                () => undefined,
              );
            }
          },
        );
        if (!isStillActive()) return;
      }
      this.#clearPendingClaimReconcile(key);
      if (
        detachedOutcome === "aborted" &&
        !reconcile.externallySuspended &&
        !this.#closePromise &&
        !this.#deletingAgents.has(ref.agentId) &&
        !this.#terminalContextKeys.has(key)
      ) {
        const runtimeReady =
          this.#restoreRecovery?.isRuntimeReady?.(runtime) === true;
        const newInputArrived =
          (this.#contextFreshInputRevisions.get(key) ?? 0) !==
          batch.freshInputRevisionAtStart;
        if (runtimeReady || newInputArrived) {
          this.#redeliverWake?.(key, "queued");
        }
      }
    } catch (error) {
      if (
        this.#closePromise ||
        this.#pendingClaimReconciles.get(key) !== reconcile ||
        reconcile.dispatchToken !== token
      ) {
        return;
      }
      // If an explicit recovery trigger (runtime-ready or fresh input) arrived
      // while this request was in flight, do not pause or sleep on a stale
      // 403/503 failure: outer finally immediately re-dispatches a fresh pass.
      if (reconcile.wakeGeneration > startWakeGeneration) {
        return;
      }
      this.#schedulePendingClaimReconcile(reconcile, error);
    }
  }

  #beginInFlightRestoreAttempt(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    options?: {
      readonly readyGenerationAtStart?: number;
      readonly consecutiveImmediateReadyRetries?: number;
      readonly wasWakeOnRuntimeReady?: boolean;
      readonly cycleAnchor?: AdmissionCycleAnchor;
    },
  ): {
    readonly attempt: InFlightRestoreAttempt<TRuntimeSettings>;
    readonly release: () => void;
  } {
    const key = encodeExecutionContextRef(ref);
    const currentGen = this.#readyGenerationForRuntime(runtime);
    const readyGenerationAtStart = Math.max(
      currentGen,
      options?.readyGenerationAtStart ?? currentGen,
    );
    const attempt: InFlightRestoreAttempt<TRuntimeSettings> = {
      key,
      ref,
      runtime,
      wokenByReadyGeneration: 0,
      readyGenerationAtStart,
      consecutiveImmediateReadyRetries:
        options?.consecutiveImmediateReadyRetries ?? 0,
      wasWakeOnRuntimeReady: options?.wasWakeOnRuntimeReady === true,
      observedBefore: this.#captureRestoreAttemptObservation(
        ref,
        runtime,
        options?.cycleAnchor,
      ),
      ...(options?.cycleAnchor ? { cycleAnchor: options.cycleAnchor } : {}),
    };
    let attempts = this.#inFlightRestoreAttempts.get(key);
    if (!attempts) {
      attempts = [];
      this.#inFlightRestoreAttempts.set(key, attempts);
    }
    attempts.push(attempt);
    let released = false;
    return {
      attempt,
      release: () => {
        if (released) return;
        released = true;
        const list = this.#inFlightRestoreAttempts.get(key);
        if (!list) return;
        const index = list.indexOf(attempt);
        if (index !== -1) list.splice(index, 1);
        if (list.length === 0) {
          this.#inFlightRestoreAttempts.delete(key);
        }
        this.#pruneContextRevisionTracking(key);
      },
    };
  }

  async #withInFlightRestoreAttempt<T>(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    operation: (
      attempt: InFlightRestoreAttempt<TRuntimeSettings>,
    ) => Promise<T>,
  ): Promise<T> {
    const { attempt, release } = this.#beginInFlightRestoreAttempt(
      ref,
      runtime,
    );
    try {
      return await operation(attempt);
    } finally {
      release();
    }
  }

  async #scheduleRestoreRetry(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
    runtime: TRuntimeSettings,
    error: unknown,
    retryAttempt: number,
    previousRetryCountsByCategory?: ReadonlyMap<string, number>,
    inFlightAttempt?: InFlightRestoreAttempt<TRuntimeSettings>,
    observedBefore?: RestoreAttemptObservation,
  ): Promise<void> {
    const key = encodeExecutionContextRef(record.ref);
    if (
      this.#closePromise ||
      this.#deletingAgents.has(record.ref.agentId) ||
      (record.targetResidency !== "active" &&
        !isActivationPending(error) &&
        !this.#unboundContextKeys.has(key))
    ) {
      return;
    }
    const failure = { error, ref: record.ref, runtime };
    const activeAttempts = this.#inFlightRestoreAttempts.get(key);
    const currentAttempt =
      inFlightAttempt ?? activeAttempts?.[activeAttempts.length - 1];
    // Preserve ready-wake eligibility across transient authority read errors
    // (e.g. getContext 503) during a runtime-readiness retry, while never
    // letting unrelated activation failure classes (such as transient_mcp)
    // short-circuit on runtime-ready events.
    const wakeOnRuntimeReady =
      this.#canWakeOnRuntimeReady(failure) ||
      (currentAttempt?.wasWakeOnRuntimeReady === true &&
        error instanceof TeamHubRuntimeStateError &&
        error.retryable);
    // If a matching runtime-ready event arrived while this attempt was in
    // flight (between reading state / failing activation and writing back to
    // #deferredContextRestores), retry immediately ONLY for runtime-readiness
    // failures and ONLY when a strictly newer ready generation arrived than
    // the one that started this attempt.
    const currentReadyGen = this.#readyGenerationForRuntime(runtime);
    const readyWakeArrivedInFlight =
      wakeOnRuntimeReady &&
      currentAttempt !== undefined &&
      !this.#unboundStopAttempts.has(key) &&
      currentAttempt.consecutiveImmediateReadyRetries <
        MAX_CONSECUTIVE_IMMEDIATE_READY_RETRIES &&
      (currentAttempt.wokenByReadyGeneration >
        currentAttempt.readyGenerationAtStart ||
        (currentReadyGen > currentAttempt.readyGenerationAtStart &&
          this.#restoreRecovery?.isRuntimeReady?.(runtime) === true));
    if (readyWakeArrivedInFlight && currentAttempt) {
      const nextTriggeredGen = Math.max(
        currentReadyGen,
        currentAttempt.wokenByReadyGeneration,
      );
      currentAttempt.wokenByReadyGeneration = 0;
      if (!this.#deferredContextRestores.has(key)) {
        this.#contextLogger(record.ref).log(
          "info",
          "activation.restore_immediate_retry_on_ready",
          { retryAttempt },
        );
        this.#launchRestoreRetry({
          record,
          bootstrap,
          runtime,
          retryAttempt,
          ...(previousRetryCountsByCategory
            ? { retryCountsByCategory: previousRetryCountsByCategory }
            : {}),
          wakeOnRuntimeReady,
          triggeredByReadyGeneration: nextTriggeredGen,
          consecutiveImmediateReadyRetries:
            currentAttempt.consecutiveImmediateReadyRetries + 1,
          ...(currentAttempt.cycleAnchor
            ? { cycleAnchor: currentAttempt.cycleAnchor }
            : {}),
        });
      }
      return;
    }
    const maxRetryAttempts = this.#configuredMaxRetryAttempts(failure);
    const retryCategory =
      maxRetryAttempts === undefined
        ? undefined
        : this.#resolveRetryCategory(failure);
    const categoryRetryAttempt =
      retryCategory === undefined
        ? 0
        : (previousRetryCountsByCategory?.get(retryCategory) ?? 0) + 1;
    const nextRetryCountsByCategory =
      retryCategory === undefined
        ? previousRetryCountsByCategory
        : new Map(previousRetryCountsByCategory ?? undefined).set(
            retryCategory,
            categoryRetryAttempt,
          );
    if (
      maxRetryAttempts !== undefined &&
      retryCategory !== undefined &&
      !this.#unboundStopAttempts.has(key)
    ) {
      retryAttempt = categoryRetryAttempt;
    }
    retryAttempt = Math.max(
      retryAttempt,
      this.#unboundStopAttempts.get(key) ?? 0,
    );
    const effectiveObservedBefore =
      observedBefore ?? currentAttempt?.observedBefore;
    let cycleAnchor = currentAttempt?.cycleAnchor;
    if (
      maxRetryAttempts !== undefined &&
      retryCategory !== undefined &&
      !this.#unboundStopAttempts.has(key)
    ) {
      const liveContext = this.#contexts.get(key);
      if (
        liveContext &&
        liveContext.status !== "stopped" &&
        liveContext.hasWorkStateAuthority() &&
        cycleAnchor?.frozenHeadRun === undefined
      ) {
        // Capture exact `initial_input_ids` for the queued head Run strictly on
        // the failure-retry path (ZERO happy-path RPCs) so subsequent same-Inbox
        // coalesced inputs are always detected and requeued even on missed wakes.
        await liveContext
          .captureHeadRunInputIds(this.#closeAbort.signal)
          .catch(() => undefined);
        if (this.#closePromise || this.#closeAbort.signal.aborted) return;
      }
      const headSnap = liveContext?.peekWorkStateSnapshot();
      const headRun = headSnap?.nextQueuedRun;
      if (!cycleAnchor) {
        cycleAnchor = {
          startedMonotonicMs: performance.now(),
          startFreshInputRevision:
            effectiveObservedBefore?.freshInputRevisionAtStart ??
            this.#contextFreshInputRevisions.get(key) ??
            0,
          ...(headRun?.initialInputIds !== undefined
            ? {
                frozenHeadRun: {
                  runId: headRun.runId,
                  initialInputIds: headRun.initialInputIds,
                },
              }
            : {}),
          ...(headSnap && headSnap.steerInputIds.size > 0
            ? { exhaustedSteerInputIds: new Set(headSnap.steerInputIds) }
            : {}),
        };
      } else if (
        cycleAnchor.frozenHeadRun === undefined &&
        headRun?.initialInputIds !== undefined
      ) {
        cycleAnchor.frozenHeadRun = {
          runId: headRun.runId,
          initialInputIds: headRun.initialInputIds,
        };
      }
    }
    if (
      maxRetryAttempts !== undefined &&
      categoryRetryAttempt > maxRetryAttempts
    ) {
      // Keep suspension inside the caller's lifecycle operation: store sync must
      // re-read the persisted suspended state before it can reconcile again.
      await this.#suspendRestoreTarget(
        record,
        error,
        "retry_exhausted",
        runtime,
        bootstrap,
        effectiveObservedBefore,
        cycleAnchor,
      );
      return;
    }
    if (this.#deferredContextRestores.has(key)) return;
    const configuredRetryDelayMs = this.#resolveRestoreRetryDelayMs({
      ...failure,
      retryAttempt,
    });
    if (this.#unboundStopAttempts.has(key))
      this.#unboundStopAttempts.set(key, retryAttempt);
    const retryDelayMs = this.#unboundStopAttempts.has(key)
      ? Math.max(
          configuredRetryDelayMs,
          Math.min(
            30_000,
            RESTORE_RETRY_DELAY_MS * 2 ** Math.min(5, retryAttempt - 1),
          ),
        )
      : configuredRetryDelayMs;
    this.#contextLogger(record.ref).log("warn", "activation.restore_deferred", {
      error,
      retryAttempt,
      retryDelayMs,
    });
    const timer = setTimeout(() => {
      const deferred = this.#deferredContextRestores.get(key);
      if (!deferred || deferred.timer !== timer) return;
      this.#deferredContextRestores.delete(key);
      this.#launchRestoreRetry(deferred);
    }, retryDelayMs);
    timer.unref();
    this.#deferredContextRestores.set(key, {
      timer,
      record,
      bootstrap,
      runtime,
      retryAttempt,
      wakeOnRuntimeReady,
      ...(nextRetryCountsByCategory
        ? { retryCountsByCategory: nextRetryCountsByCategory }
        : {}),
      ...(cycleAnchor ? { cycleAnchor } : {}),
    });
  }

  #launchRestoreRetry(
    deferred: Omit<DeferredContextRestore<TRuntimeSettings>, "timer">,
  ): void {
    // Register in-flight synchronously before queueing runContext so there is
    // zero gap between deleting from #deferredContextRestores and writing back
    // if a ready callback arrives in flight.
    const { attempt, release } = this.#beginInFlightRestoreAttempt(
      deferred.record.ref,
      deferred.runtime,
      {
        ...(deferred.triggeredByReadyGeneration !== undefined
          ? { readyGenerationAtStart: deferred.triggeredByReadyGeneration }
          : {}),
        ...(deferred.consecutiveImmediateReadyRetries !== undefined
          ? {
              consecutiveImmediateReadyRetries:
                deferred.consecutiveImmediateReadyRetries,
            }
          : {}),
        wasWakeOnRuntimeReady: deferred.wakeOnRuntimeReady === true,
        ...(deferred.cycleAnchor ? { cycleAnchor: deferred.cycleAnchor } : {}),
      },
    );
    const operation = this.#agentLifecycle
      .runContext(deferred.record.ref, () =>
        this.#restoreOperations.run(() =>
          this.#retryRestore(
            deferred.record,
            deferred.bootstrap,
            deferred.runtime,
            deferred.retryAttempt,
            deferred.retryCountsByCategory,
            attempt,
            deferred.inlineSnapshotOrigin,
          ),
        ),
      )
      .finally(release);
    this.#trackBackground(
      operation,
      deferred.record.ref,
      "activation.restore_retry_failed",
    );
  }

  #resolveRetryCategory(
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ): string {
    if (this.#restoreRecovery?.retryCategory) {
      return this.#restoreRecovery.retryCategory(failure) ?? "default";
    }
    if (unwrapRuntimeAdmissionUnavailableError(failure.error) !== undefined) {
      return "runtime_admission_unavailable";
    }
    return "default";
  }

  #configuredMaxRetryAttempts(
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ): number | undefined {
    // Waiting for the registration saga is not a failed Provider attempt.
    if (isActivationPending(failure.error)) return undefined;
    const configured = this.#restoreRecovery?.maxRetryAttempts;
    const maximum =
      typeof configured === "function" ? configured(failure) : configured;
    if (maximum === undefined) return undefined;
    if (!Number.isSafeInteger(maximum) || maximum < 0) {
      throw new TypeError(
        "restore max retry attempts must be a non-negative safe integer",
      );
    }
    return maximum;
  }

  #resolveExhaustedRunFailure(
    ref: ExecutionContextRef,
    runtime: TRuntimeSettings,
    error: unknown,
  ): RuntimeExecutionFailure | undefined {
    if (this.#restoreRecovery?.exhaustedRunFailure) {
      return this.#restoreRecovery.exhaustedRunFailure({ ref, runtime, error });
    }
    const admissionError = unwrapRuntimeAdmissionUnavailableError(error);
    if (!admissionError) return undefined;
    return classifiedRunFailure(
      admissionError,
      extractLocalRuntimeType(runtime),
    );
  }

  #resolveRestoreRetryDelayMs(
    failure: ContextRestoreRetryFailure<TRuntimeSettings>,
  ): number {
    const retryDelayMs =
      typeof this.#restoreRetryDelayMs === "function"
        ? this.#restoreRetryDelayMs(failure)
        : this.#restoreRetryDelayMs;
    if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 1) {
      throw new TypeError(
        "restore retry delay must be a positive safe integer",
      );
    }
    return retryDelayMs;
  }

  async #retryRestore(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
    runtime: TRuntimeSettings,
    retryAttempt: number,
    retryCountsByCategory?: ReadonlyMap<string, number>,
    inFlightAttempt?: InFlightRestoreAttempt<TRuntimeSettings>,
    inlineSnapshotOrigin?: InlineSnapshotRetryOrigin,
  ): Promise<void> {
    if (this.#closePromise || this.#deletingAgents.has(record.ref.agentId)) {
      return;
    }
    const key = encodeExecutionContextRef(record.ref);
    if (this.#unboundContextKeys.has(key) && this.#contexts.has(key)) {
      await this.#stopUnboundContext(record.ref);
      return;
    }
    const releaseObserver = this.#beginInputRevisionObserver(key);
    const wasRuntimeReadyAtStart =
      this.#restoreRecovery?.isRuntimeReady?.(runtime) === true;
    const observedBefore = this.#captureRestoreAttemptObservation(
      record.ref,
      runtime,
      inFlightAttempt?.cycleAnchor,
    );
    try {
      let current: ExecutionContextRecord | null;
      try {
        current = await this.#contextStore.get(
          record.ref,
          this.#closeAbort.signal,
        );
      } catch (error) {
        if (this.#closePromise || this.#closeAbort.signal.aborted) return;
        // Preserve inline-snapshot retry provenance across getContext errors
        // so persistent 503s charge the shared 5-attempt budget and pause in
        // await_recovery instead of falling into unbounded ordinary restore,
        // while honoring any in-flight `ready` signal that arrived before the
        // error response returned.
        if (inlineSnapshotOrigin !== undefined) {
          this.#chargeInlineSnapshotRetryError(
            record,
            bootstrap,
            runtime,
            inlineSnapshotOrigin,
            error,
            observedBefore,
            inFlightAttempt,
            wasRuntimeReadyAtStart,
          );
          return;
        }
        // A failed authority read is not permission to activate, nor evidence
        // that the retained recovery intent disappeared. Retry only transient
        // transport failures; the next attempt must re-read current residency
        // and fencing.
        if (!(error instanceof TeamHubRuntimeStateError) || !error.retryable)
          throw error;
        await this.#scheduleRestoreRetry(
          record,
          bootstrap,
          runtime,
          error,
          retryAttempt + 1,
          retryCountsByCategory,
          inFlightAttempt,
          observedBefore,
        );
        return;
      }
      if (this.#closePromise || this.#closeAbort.signal.aborted) return;
      if (
        !current ||
        current.targetResidency !== record.targetResidency ||
        current.terminalReason !== undefined
      )
        return;
      // get() refreshes the record. list() exposes only the Contexts this
      // process holds; a readable unheld Context cannot authorize
      // rematerialization after an unbind.
      if (
        !(await this.#contextStore.list()).some(
          ({ ref }) => encodeExecutionContextRef(ref) === key,
        )
      )
        return;
      try {
        const context = await this.#materializeCurrentContextRevision(
          current,
          bootstrap,
        );
        if (
          current.targetResidency === "active" &&
          (!this.#lazyRestoreReasons.has(
            encodeExecutionContextRef(current.ref),
          ) ||
            (await this.#restoreRequiresActivation(current, context.runtime)))
        ) {
          await context.requestActive("restore_retry", true, {
            attemptObservation: observedBefore,
          });
        }
        this.#inlineSnapshotRetryAttempts.delete(key);
        this.#contextLogger(record.ref).log(
          "info",
          "activation.restore_recovered",
        );
      } catch (error) {
        if (this.#closePromise || this.#closeAbort.signal.aborted) return;
        // Keep genuine Local Computer offline errors on unbounded reconnect,
        // while charging persistent TeamHub transport/residency errors during
        // an inline snapshot retry to the same 5-attempt bounded budget.
        if (
          inlineSnapshotOrigin !== undefined &&
          error instanceof TeamHubRuntimeStateError &&
          !isLocalComputerOfflineError(error) &&
          !isActivationPending(error) &&
          unwrapRuntimeAdmissionUnavailableError(error) === undefined &&
          !this.#shouldSuspendRestoreFailure(record.ref, runtime, error)
        ) {
          this.#chargeInlineSnapshotRetryError(
            current,
            bootstrap,
            runtime,
            inlineSnapshotOrigin,
            error,
            observedBefore,
            inFlightAttempt,
            wasRuntimeReadyAtStart,
          );
          return;
        }
        if (this.#shouldSuspendRestoreFailure(record.ref, runtime, error)) {
          await this.#suspendRestoreTarget(
            current,
            error,
            "rejected",
            runtime,
            bootstrap,
            observedBefore,
            inFlightAttempt?.cycleAnchor,
          );
          return;
        }
        if (!this.#isRecoverableRestoreFailure(record.ref, runtime, error)) {
          throw error;
        }
        await this.#scheduleRestoreRetry(
          current,
          bootstrap,
          runtime,
          error,
          retryAttempt + 1,
          retryCountsByCategory,
          inFlightAttempt,
          observedBefore,
        );
      }
    } finally {
      releaseObserver();
    }
  }

  /**
   * Unified bidirectional Dekker work-state barrier shared by EVERY suspend
   * path (exhaustion suspend, transient MCP exhaustion suspend, and background
   * preparation rollback). Because ordinary Inbox enqueues and steers advance
   * neither `context.next_input_sequence` nor `context.state_revision`, this:
   *  1. checks `getWorkState` AFTER the pre-suspend GET (with pinned revision)
   *     and strictly BEFORE sending `POST suspended`,
   *  2. tracks `suspendPostCommitted` explicitly via `onPersisted`,
   *  3. whenever `POST suspended` committed on TeamHub and either a concurrent
   *     wake (`ready`/input) fired in flight OR the post-write `getWorkState`
   *     check observes new work OR fails (fail-closed on transient 503),
   *     immediately compensates back to `"active"` and schedules recovery so
   *     no ordinary Inbox input can ever strand under `"suspended"`.
   */
  async #suspendContextWithWorkStateBarrier(
    context: ContextExecutor<TRuntimeSettings>,
    record: ExecutionContextRecord,
    options: {
      readonly persistTarget?: boolean;
      readonly expectedRevision?: string;
      readonly shouldAbort: () => boolean;
      readonly maxInputSequence?: string;
      readonly signal: AbortSignal;
      readonly runtime?: TRuntimeSettings;
      readonly bootstrap: ContextBootstrap;
      readonly reason: "rejected" | "retry_exhausted";
      readonly error: unknown;
      readonly requireEmptyWorkState: boolean;
      readonly baselineWorkState?: FrozenWorkStateBoundary;
      readonly markExhaustedSuspend?: boolean;
      readonly emitSuspendLog?: boolean;
      readonly isExternalWake?: () => boolean;
      readonly onAbortRecover: (
        activeRecord: ExecutionContextRecord,
        hasExternalWake: boolean,
      ) => void;
    },
  ): Promise<"suspended" | "aborted"> {
    const key = encodeExecutionContextRef(record.ref);
    const persistTarget = options.persistTarget ?? true;
    const { signal, shouldAbort, requireEmptyWorkState } = options;
    const baseline =
      options.baselineWorkState ?? context.peekWorkStateSnapshot();
    const hasWorkStateAuthority = context.hasWorkStateAuthority();
    const storeSupportsBeforeWrite =
      typeof this.#contextStore.observedInputSequence === "function";
    if (options.markExhaustedSuspend) {
      this.#lastExhaustedSuspendAt.set(key, performance.now());
    }
    const checkWorkStateForNewWork = async (
      opSignal: AbortSignal | undefined,
    ): Promise<"clear" | "new_work" | "aborted"> => {
      if (opSignal?.aborted || this.#closePromise) return "aborted";
      if (shouldAbort()) return "new_work";
      if (!hasWorkStateAuthority) return "clear";
      try {
        const refreshed = await context.refreshWorkState(opSignal);
        if (opSignal?.aborted || this.#closePromise) return "aborted";
        if (shouldAbort()) return "new_work";
        if (!refreshed) return "clear";
        const latest = context.peekWorkStateSnapshot();
        if (
          latest !== undefined &&
          hasNewWorkForSuspend(baseline, latest, requireEmptyWorkState)
        ) {
          return "new_work";
        }
        return "clear";
      } catch {
        if (opSignal?.aborted || this.#closePromise) return "aborted";
        // Fail closed when work-state cannot be confirmed before suspend so an
        // unseen ordinary Inbox Run is never stranded under `suspended`.
        return "new_work";
      }
    };
    if (!storeSupportsBeforeWrite && hasWorkStateAuthority && persistTarget) {
      const preCheck = await checkWorkStateForNewWork(signal);
      if (preCheck === "aborted") return "aborted";
      if (preCheck === "new_work") {
        if (options.markExhaustedSuspend) {
          this.#lastExhaustedSuspendAt.delete(key);
        }
        options.onAbortRecover(
          { ...record, targetResidency: "active" },
          options.isExternalWake?.() === true,
        );
        return "aborted";
      }
    }
    let suspendPostCommitted = false;
    await context.requestSuspend(persistTarget, {
      shouldAbort,
      ...(options.expectedRevision !== undefined
        ? { expectedRevision: options.expectedRevision }
        : {}),
      ...(options.maxInputSequence !== undefined
        ? { maxInputSequence: options.maxInputSequence }
        : {}),
      signal,
      onPersisted: () => {
        suspendPostCommitted = true;
      },
      ...(storeSupportsBeforeWrite && hasWorkStateAuthority && persistTarget
        ? {
            beforeWrite: async (opSignal?: AbortSignal) =>
              (await checkWorkStateForNewWork(opSignal)) === "clear",
          }
        : {}),
    });
    if (signal.aborted || this.#closePromise) return "aborted";
    const abortedLocally =
      context.targetResidency !== "suspended" || shouldAbort();
    if (!suspendPostCommitted) {
      if (abortedLocally) {
        if (options.markExhaustedSuspend) {
          this.#lastExhaustedSuspendAt.delete(key);
        }
        options.onAbortRecover(
          { ...record, targetResidency: "active" },
          options.isExternalWake?.() === true,
        );
        return "aborted";
      }
      if (options.emitSuspendLog !== false) {
        this.#contextLogger(record.ref).log(
          "warn",
          "activation.restore_suspended",
          {
            error: options.error,
            reason: options.reason,
          },
        );
      }
      return "suspended";
    }
    // `POST suspended` committed 200 OK on TeamHub! NEVER skip compensation if
    // a concurrent `ready` or input wake flipped `shouldAbort()` in flight, AND
    // fail closed if the post-write `getWorkState` check throws (e.g. 503).
    let needsActiveCompensation = abortedLocally;
    if (!needsActiveCompensation && hasWorkStateAuthority) {
      try {
        const refreshed = await context.refreshWorkState(signal);
        if (signal.aborted || this.#closePromise) return "aborted";
        if (shouldAbort()) {
          needsActiveCompensation = true;
        } else if (refreshed) {
          const postSnap = context.peekWorkStateSnapshot();
          if (
            postSnap !== undefined &&
            hasNewWorkForSuspend(baseline, postSnap, requireEmptyWorkState)
          ) {
            needsActiveCompensation = true;
          }
        }
      } catch {
        if (signal.aborted || this.#closePromise) return "aborted";
        // Fail closed: post-write work-state verification failed (e.g. single
        // 503), so we cannot prove no ordinary Inbox input committed during
        // `POST suspended`. Compensate back to `active` immediately.
        needsActiveCompensation = true;
      }
    }
    if (needsActiveCompensation) {
      if (options.markExhaustedSuspend) {
        this.#lastExhaustedSuspendAt.delete(key);
      }
      const restored = await this.#persistTargetResidency(
        record.ref,
        "active",
        { signal },
      ).catch(() => "aborted" as const);
      if (signal.aborted || this.#closePromise) return "aborted";
      const externalOrReady =
        options.isExternalWake?.() === true ||
        (options.runtime !== undefined &&
          this.#restoreRecovery?.isRuntimeReady?.(options.runtime) === true);
      if (restored === "updated") {
        options.onAbortRecover(
          { ...record, targetResidency: "active" },
          externalOrReady,
        );
      } else {
        this.#redeliverWake?.(key, "queued");
      }
      return "aborted";
    }
    if (options.emitSuspendLog !== false) {
      this.#contextLogger(record.ref).log(
        "warn",
        "activation.restore_suspended",
        {
          error: options.error,
          reason: options.reason,
        },
      );
    }
    return "suspended";
  }

  async #suspendRestoreTarget(
    record: ExecutionContextRecord,
    error: unknown,
    reason: "rejected" | "retry_exhausted",
    runtime?: TRuntimeSettings,
    bootstrap: ContextBootstrap = "restored",
    observedBefore?: RestoreAttemptObservation,
    cycleAnchor?: AdmissionCycleAnchor,
  ): Promise<void> {
    this.#clearRestoreRetry(record.ref);
    const key = encodeExecutionContextRef(record.ref);
    const releaseObserver = this.#beginInputRevisionObserver(key);
    try {
      const context = this.#contexts.get(key);
      const resolvedRuntime = runtime ?? context?.runtime;
      const freshInputRevisionAtStart =
        observedBefore?.freshInputRevisionAtStart ??
        this.#contextFreshInputRevisions.get(key) ??
        0;
      const readyWakeGenerationAtStart =
        observedBefore?.readyWakeGenerationAtStart ??
        (resolvedRuntime
          ? this.#readyGenerationForRuntime(resolvedRuntime)
          : 0);
      const shouldAbortSuspend = (): boolean => {
        if (
          this.#closePromise !== null ||
          this.#deletingAgents.has(record.ref.agentId) ||
          this.#terminalContextKeys.has(key)
        ) {
          return true;
        }
        if (
          (this.#contextFreshInputRevisions.get(key) ?? 0) !==
          freshInputRevisionAtStart
        ) {
          return true;
        }
        if (
          resolvedRuntime &&
          this.#readyGenerationForRuntime(resolvedRuntime) !==
            readyWakeGenerationAtStart
        ) {
          return true;
        }
        return false;
      };
      if (context) {
        if (
          reason === "rejected" &&
          resolvedRuntime &&
          (context.automaticActivationFailure === null || shouldAbortSuspend())
        ) {
          if (
            !this.#closePromise &&
            !this.#deletingAgents.has(record.ref.agentId) &&
            !this.#terminalContextKeys.has(key)
          ) {
            this.#launchRestoreRetry({
              record,
              bootstrap,
              runtime: resolvedRuntime,
              retryAttempt: 1,
            });
          }
          return;
        }
        if (reason === "retry_exhausted" && resolvedRuntime) {
          const failure = this.#resolveExhaustedRunFailure(
            record.ref,
            resolvedRuntime,
            error,
          );
          if (failure) {
            const existingReconcile = this.#pendingClaimReconciles.get(key);
            if (existingReconcile) {
              existingReconcile.dispatchToken += 1;
              existingReconcile.scheduledToken = null;
              if (existingReconcile.timer) {
                clearTimeout(existingReconcile.timer);
                existingReconcile.timer = null;
              }
            }
            const batch = this.#createFrozenFailureBatch(
              record.ref,
              resolvedRuntime,
              failure,
              observedBefore,
            );
            const shouldAbortBatch = (): boolean =>
              this.#shouldAbortFailureBatch(record.ref, resolvedRuntime, batch);
            const effectiveCycleAnchor: AdmissionCycleAnchor = cycleAnchor ?? {
              startedMonotonicMs: performance.now(),
              startFreshInputRevision: freshInputRevisionAtStart,
              ...(observedBefore?.workStateBoundary?.nextQueuedRun
                ?.initialInputIds !== undefined
                ? {
                    frozenHeadRun: {
                      runId:
                        observedBefore.workStateBoundary.nextQueuedRun.runId,
                      initialInputIds:
                        observedBefore.workStateBoundary.nextQueuedRun
                          .initialInputIds,
                    },
                  }
                : {}),
              ...(observedBefore?.workStateBoundary &&
              observedBefore.workStateBoundary.steerInputIds.size > 0
                ? {
                    exhaustedSteerInputIds: new Set(
                      observedBefore.workStateBoundary.steerInputIds,
                    ),
                  }
                : {}),
            };
            const reconcile: PendingClaimReconcile<TRuntimeSettings> = {
              key,
              ref: record.ref,
              runtime: resolvedRuntime,
              bootstrap,
              configurationRevision: context.configurationRevision,
              mode: "fail_and_suspend",
              skipSuspendAfterFinish: false,
              externallySuspended: false,
              error,
              batch,
              claim: existingReconcile?.claim ?? null,
              timer: null,
              attempts: 0,
              dispatchToken: 0,
              scheduledToken: null,
              executingPromise: null,
              wakeGeneration: 0,
              cycleAnchor: effectiveCycleAnchor,
            };
            const claimAccessor = {
              get: () => reconcile.claim,
              set: (claim: UnsettledFailureClaim | null) => {
                reconcile.claim = claim;
              },
            };
            if (shouldAbortBatch()) {
              if (reconcile.claim !== null) {
                this.#pendingClaimReconciles.set(key, reconcile);
                const startWakeGen = reconcile.wakeGeneration;
                try {
                  await this.#runReconcileLeafHttp(reconcile, () =>
                    context.requeueUnsettledFailureClaim(
                      claimAccessor,
                      this.#closeAbort.signal,
                    ),
                  );
                } catch (requeueError) {
                  reconcile.mode = "requeue_only";
                  if (
                    reconcile.wakeGeneration > startWakeGen &&
                    !this.#closePromise &&
                    this.#pendingClaimReconciles.get(key) === reconcile
                  ) {
                    reconcile.pausedReason = undefined;
                    reconcile.attempts = 0;
                    this.#launchPendingClaimReconcile(reconcile);
                  } else {
                    this.#schedulePendingClaimReconcile(
                      reconcile,
                      requeueError,
                    );
                  }
                  return;
                }
              }
              if (
                this.#closePromise !== null ||
                this.#deletingAgents.has(record.ref.agentId) ||
                this.#terminalContextKeys.has(key)
              ) {
                this.#clearPendingClaimReconcile(key);
                return;
              }
              const runtimeReadyOrEdge =
                this.#restoreRecovery?.isRuntimeReady?.(resolvedRuntime) ===
                  true ||
                this.#readyGenerationForRuntime(resolvedRuntime) !==
                  reconcile.batch.readyWakeGenerationAtStart;
              this.#contextLogger(record.ref).log(
                "info",
                "activation.restore_exhaustion_aborted",
                {
                  runtimeReady:
                    this.#restoreRecovery?.isRuntimeReady?.(resolvedRuntime) ===
                    true,
                  newInputArrived:
                    (this.#contextFreshInputRevisions.get(key) ?? 0) !==
                    reconcile.batch.freshInputRevisionAtStart,
                },
              );
              if (runtimeReadyOrEdge) {
                this.#clearPendingClaimReconcile(key);
                this.#launchRestoreRetry({
                  record,
                  bootstrap,
                  runtime: resolvedRuntime,
                  retryAttempt: 1,
                });
              } else {
                // P1-2: Aborted before sweep ONLY because a new input arrived
                // during the final GET while the runtime is STILL unavailable.
                // NEVER reset the 750s admission budget back to 1 (which would
                // starve earliest A indefinitely under continuous traffic):
                // transition into bounded short `exhausted_resnapshot` (1s) so
                // A settles promptly if runtime stays down, while runtime
                // recovery still cancels immediately before the 1s timer fires.
                reconcile.attempts = 0;
                this.#scheduleExhaustedResnapshot(
                  reconcile,
                  undefined,
                  RESTORE_RETRY_DELAY_MS,
                );
              }
              return;
            }
            this.#pendingClaimReconciles.set(key, reconcile);
            const sweepStartWakeGen = reconcile.wakeGeneration;
            let result: Awaited<ReturnType<typeof context.failPendingRuns>>;
            try {
              result = await this.#runReconcileLeafHttp(reconcile, () =>
                context.failPendingRuns(failure, {
                  batch: reconcile.batch,
                  claimAccessor,
                  shouldAbort: shouldAbortBatch,
                  signal: this.#closeAbort.signal,
                }),
              );
            } catch (failError) {
              // Never swallow an unconfirmed claim/finish error and suspend:
              // keep reconciling with the same claim_id until settled. If an
              // explicit recovery wake arrived mid-flight, re-dispatch at once
              // instead of pausing on a stale failure.
              if (
                reconcile.wakeGeneration > sweepStartWakeGen &&
                !this.#closePromise &&
                this.#pendingClaimReconciles.get(key) === reconcile
              ) {
                reconcile.pausedReason = undefined;
                reconcile.attempts = 0;
                this.#launchPendingClaimReconcile(reconcile);
              } else {
                this.#schedulePendingClaimReconcile(reconcile, failError);
              }
              return;
            }
            if (
              effectiveCycleAnchor.firstSettledRunCreatedAtMs === undefined &&
              reconcile.batch.firstSettledRunCreatedAtMs !== undefined
            ) {
              effectiveCycleAnchor.firstSettledRunCreatedAtMs =
                reconcile.batch.firstSettledRunCreatedAtMs;
            }
            if (result.status === "snapshot_unavailable") {
              // Pre-attempt work-state boundary was stale or unreadable (e.g.
              // periodic traffic arrived during the retry window): NEVER reset
              // the exhausted admission budget back to 1 (which would starve
              // earliest input A under continuous 240s traffic). Abort only if
              // runtime recovered; otherwise transition into bounded short
              // `exhausted_resnapshot` (1s/2s/4s/8s) to capture a fresh
              // pre-sweep snapshot and deterministically settle earliest A.
              const runtimeReadyOrEdge =
                this.#restoreRecovery?.isRuntimeReady?.(resolvedRuntime) ===
                  true ||
                this.#readyGenerationForRuntime(resolvedRuntime) !==
                  reconcile.batch.readyWakeGenerationAtStart;
              if (runtimeReadyOrEdge) {
                this.#clearPendingClaimReconcile(key);
                if (
                  !this.#closePromise &&
                  !this.#deletingAgents.has(record.ref.agentId) &&
                  !this.#terminalContextKeys.has(key)
                ) {
                  this.#launchRestoreRetry({
                    record,
                    bootstrap,
                    runtime: resolvedRuntime,
                    retryAttempt: 1,
                  });
                }
                return;
              }
              this.#contextLogger(record.ref).log(
                "warn",
                "activation.restore_exhaustion_snapshot_unavailable",
                { error },
              );
              reconcile.attempts = 0;
              const initialResnapshotDelayMs =
                result.reason === "snapshot_error"
                  ? this.#resolveRestoreRetryDelayMs({
                      error,
                      ref: record.ref,
                      runtime: resolvedRuntime,
                      retryAttempt: 1,
                    })
                  : RESTORE_RETRY_DELAY_MS;
              this.#scheduleExhaustedResnapshot(
                reconcile,
                undefined,
                initialResnapshotDelayMs,
              );
              return;
            }
            if (result.status === "aborted" || shouldAbortBatch()) {
              if (reconcile.claim !== null) {
                const requeueStartWakeGen = reconcile.wakeGeneration;
                try {
                  await this.#runReconcileLeafHttp(reconcile, () =>
                    context.requeueUnsettledFailureClaim(
                      claimAccessor,
                      this.#closeAbort.signal,
                    ),
                  );
                } catch (requeueError) {
                  reconcile.mode = "requeue_only";
                  if (
                    reconcile.wakeGeneration > requeueStartWakeGen &&
                    !this.#closePromise &&
                    this.#pendingClaimReconciles.get(key) === reconcile
                  ) {
                    reconcile.pausedReason = undefined;
                    reconcile.attempts = 0;
                    this.#launchPendingClaimReconcile(reconcile);
                  } else {
                    this.#schedulePendingClaimReconcile(
                      reconcile,
                      requeueError,
                    );
                  }
                  return;
                }
              }
              if (
                this.#closePromise !== null ||
                this.#deletingAgents.has(record.ref.agentId) ||
                this.#terminalContextKeys.has(key)
              ) {
                this.#clearPendingClaimReconcile(key);
                return;
              }
              const runtimeReadyOrEdge =
                this.#restoreRecovery?.isRuntimeReady?.(resolvedRuntime) ===
                  true ||
                this.#readyGenerationForRuntime(resolvedRuntime) !==
                  reconcile.batch.readyWakeGenerationAtStart;
              const newInputArrived =
                (this.#contextFreshInputRevisions.get(key) ?? 0) !==
                reconcile.batch.freshInputRevisionAtStart;
              const abortedReason =
                result.status === "aborted" ? result.abortedReason : undefined;
              const requeuedRun =
                result.status === "aborted" ? result.requeuedRun : undefined;
              const failedCount = result.failedCount ?? 0;
              // P2-1: Sweep made real progress settling an already-exhausted
              // head Run and hit the next pre-existing queued Run from before
              // startup while runtime is still down -> continue immediately via
              // bounded `exhausted_resnapshot` instead of restarting 750s.
              if (
                !runtimeReadyOrEdge &&
                failedCount > 0 &&
                abortedReason === "post_boundary_run" &&
                requeuedRun !== undefined &&
                isPreExistingMatureTimestamp(
                  requeuedRun.maxInputCreatedAtMs,
                  effectiveCycleAnchor,
                  (this.#contextFreshInputRevisions.get(key) ?? 0) ===
                    effectiveCycleAnchor.startFreshInputRevision,
                )
              ) {
                effectiveCycleAnchor.frozenHeadRun =
                  requeuedRun.initialInputIds !== undefined
                    ? {
                        runId: requeuedRun.runId,
                        initialInputIds: new Set(requeuedRun.initialInputIds),
                      }
                    : undefined;
                reconcile.attempts = 0;
                this.#scheduleExhaustedResnapshot(
                  reconcile,
                  undefined,
                  RESTORE_RETRY_DELAY_MS,
                );
                return;
              }
              // P1-2: Sweep aborted BEFORE settling A ONLY because a separate
              // new input woke during `claimRun` while runtime is STILL down
              // (NOT a coalesced input inside A itself!). Preserve A's
              // exhausted budget in `exhausted_resnapshot` (1s) instead of
              // restarting 750s from attempt 1.
              if (
                !runtimeReadyOrEdge &&
                failedCount === 0 &&
                abortedReason !== "coalesced_unobserved_input" &&
                newInputArrived
              ) {
                this.#contextLogger(record.ref).log(
                  "info",
                  "activation.restore_exhaustion_aborted",
                  {
                    runtimeReady: false,
                    newInputArrived: true,
                  },
                );
                reconcile.attempts = 0;
                this.#scheduleExhaustedResnapshot(
                  reconcile,
                  undefined,
                  RESTORE_RETRY_DELAY_MS,
                );
                return;
              }
              this.#clearPendingClaimReconcile(key);
              const hasExternalWake =
                runtimeReadyOrEdge ||
                this.#hasNewerExternalWake(
                  key,
                  resolvedRuntime,
                  reconcile.batch,
                );
              this.#contextLogger(record.ref).log(
                "info",
                "activation.restore_exhaustion_aborted",
                {
                  runtimeReady:
                    this.#restoreRecovery?.isRuntimeReady?.(resolvedRuntime) ===
                    true,
                  newInputArrived,
                },
              );
              if (
                hasExternalWake &&
                abortedReason !== "coalesced_unobserved_input"
              ) {
                this.#launchRestoreRetry({
                  record,
                  bootstrap,
                  runtime: resolvedRuntime,
                  retryAttempt: 1,
                });
              } else {
                this.#scheduleAbortedSweepBackoff(
                  record,
                  bootstrap,
                  resolvedRuntime,
                );
              }
              return;
            }
            this.#clearPendingClaimReconcile(key);
            this.#inlineSnapshotRetryAttempts.delete(key);
            const suspendMaxSeq = maxSequenceOf(
              reconcile.batch.maxInputSequence,
              reconcile.batch.maxSettledInputSequence,
            );
            await this.#suspendContextWithWorkStateBarrier(context, record, {
              shouldAbort: shouldAbortBatch,
              ...(suspendMaxSeq !== undefined
                ? { maxInputSequence: suspendMaxSeq }
                : {}),
              signal: this.#closeAbort.signal,
              runtime: resolvedRuntime,
              bootstrap,
              reason,
              error,
              requireEmptyWorkState: true,
              markExhaustedSuspend: true,
              isExternalWake: () =>
                reconcile.wakeGeneration > sweepStartWakeGen ||
                this.#hasNewerExternalWake(
                  key,
                  resolvedRuntime,
                  reconcile.batch,
                ),
              onAbortRecover: (activeRec, hasExternalWake) => {
                if (hasExternalWake) {
                  this.#launchRestoreRetry({
                    record: activeRec,
                    bootstrap,
                    runtime: resolvedRuntime,
                    retryAttempt: 1,
                  });
                } else {
                  this.#scheduleAbortedSweepBackoff(
                    activeRec,
                    bootstrap,
                    resolvedRuntime,
                  );
                }
              },
            });
            return;
          }
        }
        await this.#suspendContextWithWorkStateBarrier(context, record, {
          shouldAbort: shouldAbortSuspend,
          ...(observedBefore?.maxInputSequence !== undefined
            ? { maxInputSequence: observedBefore.maxInputSequence }
            : {}),
          signal: this.#closeAbort.signal,
          ...(resolvedRuntime ? { runtime: resolvedRuntime } : {}),
          bootstrap,
          reason,
          error,
          requireEmptyWorkState: false,
          ...(observedBefore?.workStateBoundary !== undefined
            ? { baselineWorkState: observedBefore.workStateBoundary }
            : {}),
          isExternalWake: () =>
            (this.#contextFreshInputRevisions.get(key) ?? 0) !==
              freshInputRevisionAtStart ||
            (resolvedRuntime !== undefined &&
              this.#readyGenerationForRuntime(resolvedRuntime) !==
                readyWakeGenerationAtStart),
          onAbortRecover: (activeRec, hasExternalWake) => {
            if (
              resolvedRuntime &&
              !this.#closePromise &&
              !this.#deletingAgents.has(record.ref.agentId) &&
              !this.#terminalContextKeys.has(key)
            ) {
              if (hasExternalWake) {
                this.#launchRestoreRetry({
                  record: activeRec,
                  bootstrap,
                  runtime: resolvedRuntime,
                  retryAttempt: 1,
                });
              } else {
                this.#scheduleAbortedSweepBackoff(
                  activeRec,
                  bootstrap,
                  resolvedRuntime,
                );
              }
            }
          },
        });
        return;
      } else {
        const updated = await this.#contextStore.setTargetResidency(
          record.ref,
          "suspended",
          {
            shouldAbort: shouldAbortSuspend,
            ...(observedBefore?.maxInputSequence !== undefined
              ? { maxInputSequence: observedBefore.maxInputSequence }
              : {}),
            signal: this.#closeAbort.signal,
          },
        );
        if (updated === "not_found" || updated === "aborted") return;
      }
      this.#contextLogger(record.ref).log(
        "warn",
        "activation.restore_suspended",
        {
          error,
          reason,
        },
      );
    } finally {
      releaseObserver();
    }
  }

  #clearRestoreRetry(ref: ExecutionContextRef): void {
    const key = encodeExecutionContextRef(ref);
    const deferred = this.#deferredContextRestores.get(key);
    if (!deferred) return;
    clearTimeout(deferred.timer);
    this.#deferredContextRestores.delete(key);
    this.#pruneContextRevisionTracking(key);
  }

  #clearRestoreRetriesForAgent(agentId: AgentId): number {
    let cleared = 0;
    for (const [key, deferred] of this.#deferredContextRestores) {
      if (deferred.record.ref.agentId !== agentId) continue;
      clearTimeout(deferred.timer);
      this.#deferredContextRestores.delete(key);
      this.#pruneContextRevisionTracking(key);
      cleared += 1;
    }
    return cleared;
  }

  #agentHasInFlightContextWork(
    agentId: AgentId,
    contexts: readonly ContextExecutor<TRuntimeSettings>[],
  ): boolean {
    if (contexts.some((context) => context.isBusy())) {
      return true;
    }
    for (const pending of this.#contextPromises.values()) {
      if (pending.agentId === agentId) return true;
    }
    return false;
  }

  async #assertActivationReady(
    agentId: AgentId,
    revision: string,
    refreshedReadiness?: boolean,
  ): Promise<void> {
    if (refreshedReadiness === undefined) {
      const check = this.#ghostStore.isActivationReady;
      if (!check) return; // Explicit in-memory/demo backends have no registration saga.
      refreshedReadiness = await check.call(
        this.#ghostStore,
        agentId,
        revision,
      );
    }
    if (refreshedReadiness) return;
    throw new AgentManagerError(
      "agent_activation_pending",
      "Agent registration must be active at the Context configuration revision before activation",
    );
  }

  async #isSuperseded(
    context: ContextExecutor<TRuntimeSettings>,
  ): Promise<boolean> {
    // TeamHub commits an Agent update or move in its registration row, and
    // the registration change already refreshed the cached Ghost. A Runtime
    // created before a Runtime or placement change would run the queued
    // input on the old placement, so it is replaced first. A profile-only
    // change keeps the Runtime: its next claim delivers the profile update.
    // The Ghost is cached, so this adds no TeamHub request to the hot path;
    // a revoked Agent is left to deletion.
    const ghost = await this.#ghostStore.get(context.ref.agentId);
    return (
      ghost !== null &&
      (ghost.runtimeRevision ?? ghost.revision) !== context.runtimeRevision
    );
  }

  async #takeUpQueuedInputSlow(
    context: ContextExecutor<TRuntimeSettings>,
    kind: RunWakeKind,
    source: RunWakeSource = "event",
    replayedBeforePublish = false,
  ): Promise<void> {
    const record = context.record;
    const ref = record.ref;
    const key = context.key;
    if (!replayedBeforePublish) {
      this.noteInputArrived(ref, source === "scan" ? "scan" : kind);
    }
    const queuedAt = performance.now();
    if (source === "scan") {
      this.#pendingScanWakes.set(
        key,
        (this.#pendingScanWakes.get(key) ?? 0) + 1,
      );
    }
    try {
      await this.#agentLifecycle.runContext(ref, async () => {
        if (
          this.#closePromise ||
          this.#deletingAgents.has(ref.agentId) ||
          this.#terminalContextKeys.has(key)
        )
          return;
        const deferred = this.#deferredContextRestores.get(key);
        if (
          this.#contexts.get(key) !== context ||
          this.#unboundContextKeys.has(key) ||
          deferred?.afterUnbind
        ) {
          this.#holdWake(ref, kind, source);
          return;
        }
        // A failure backoff stands; the restored Runtime reads its work, and
        // the waiting-Run scan covers a restore that stays cold.
        if (deferred) return;
        const pendingReconcile = this.#pendingClaimReconciles.get(key);
        if (
          pendingReconcile?.mode === "exhausted_resnapshot" ||
          ((source === "scan" || replayedBeforePublish) &&
            pendingReconcile !== undefined)
        ) {
          return;
        }
        // Drop a fallback waiting-Run scan wake that queued before a retry
        // exhaustion already failed pending Runs and suspended this Context.
        const exhaustedAt = this.#lastExhaustedSuspendAt.get(key);
        if (
          source === "scan" &&
          exhaustedAt !== undefined &&
          queuedAt <= exhaustedAt
        ) {
          return;
        }
        this.#contextLogger(ref).log("info", "activation.requested", {
          reason: "queued_input",
          kind,
          lifecycleWaitMs: Math.round(performance.now() - queuedAt),
        });
        // A cold Context whose profile was superseded is replaced first, so
        // the queued Run executes with the current configuration.
        const current = context.canRefreshConfiguration()
          ? await this.#materializeCurrentContextRevision({
              ...record,
              targetResidency: "active",
            })
          : ((await this.#replaceSupersededIdleContext(context)) ?? context);
        // TeamHub needs no residency write for a Context that already targets
        // active residency; only a suspended one is recorded as wanted again.
        // Always propagate the pre-CAS attemptObservation into requestActive
        // even when persisting `active`, so concurrent input arriving while the
        // `active` CAS is blocked is never swept by an inline failure.
        const needsPersistActive = current.targetResidency !== "active";
        await this.#withInFlightRestoreAttempt(
          ref,
          current.runtime,
          (attempt) =>
            current.requestActive("queued_input", needsPersistActive, {
              attemptObservation: attempt.observedBefore,
            }),
        );
        this.#inlineSnapshotRetryAttempts.delete(key);
        current.notifyQueuedInput(kind);
      });
    } finally {
      if (source === "scan") {
        const remaining = (this.#pendingScanWakes.get(key) ?? 1) - 1;
        if (remaining <= 0) {
          this.#pendingScanWakes.delete(key);
          this.#lastExhaustedSuspendAt.delete(key);
          this.#pruneContextRevisionTracking(key);
        } else {
          this.#pendingScanWakes.set(key, remaining);
        }
      }
    }
  }

  async #checkActivationOrDefer(
    context: ContextExecutor<TRuntimeSettings>,
    pendingFailure?: unknown,
  ): Promise<void> {
    try {
      if (pendingFailure !== undefined) throw asError(pendingFailure);
      await this.#withConfigTiming(context.ref, "activation", () =>
        this.#assertActivationReady(
          context.ref.agentId,
          context.configurationRevision,
        ),
      );
    } catch (error) {
      if (isActivationPending(error)) {
        const record = await this.#contextStore.get(context.ref);
        if (record)
          await this.#scheduleRestoreRetry(
            record,
            "restored",
            context.runtime,
            error,
            1,
          );
      }
      throw error;
    }
  }

  async #releaseIdleContext(
    ref: Readonly<ExecutionContextRef>,
    releasingContext?: ContextExecutor<TRuntimeSettings>,
    detachedTimers: readonly DetachedMaintenanceTimer[] = [],
  ): Promise<void> {
    const released = (await this.#contextStore.releaseIfIdle?.(ref)) === true;
    if (released && detachedTimers.length > 0) {
      this.#scheduleDetachedMaintenanceTimers(
        ref,
        releasingContext,
        detachedTimers,
      );
    }
    this.#pruneContextRevisionTracking(encodeExecutionContextRef(ref));
  }

  #scheduleDetachedMaintenanceTimers(
    ref: Readonly<ExecutionContextRef>,
    releasingContext: ContextExecutor<TRuntimeSettings> | undefined,
    timers: readonly DetachedMaintenanceTimer[],
  ): void {
    const key = encodeExecutionContextRef(ref);
    const current = this.#contexts.get(key);
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key) ||
      this.#contextPromises.has(key) ||
      (current !== undefined && current !== releasingContext)
    ) {
      return;
    }
    const target = Object.freeze({ ...ref }) as Readonly<ExecutionContextRef>;
    let byName = this.#detachedMaintenanceTimers.get(key);
    if (!byName) {
      byName = new Map();
      this.#detachedMaintenanceTimers.set(key, byName);
    }
    for (const { name, dueAtMs } of timers) {
      const existing = byName.get(name);
      if (existing) clearTimeout(existing.timer);
      const arm = () => {
        const delayMs = Math.min(
          Math.max(0, dueAtMs - Date.now()),
          MAX_DETACHED_TIMER_DELAY_MS,
        );
        const timer = setTimeout(() => {
          const entries = this.#detachedMaintenanceTimers.get(key);
          if (entries?.get(name)?.timer !== timer) return;
          if (
            this.#closePromise ||
            this.#deletingAgents.has(ref.agentId) ||
            this.#terminalContextKeys.has(key)
          ) {
            entries.delete(name);
            if (entries.size === 0) {
              this.#detachedMaintenanceTimers.delete(key);
            }
            return;
          }
          // Monotonic timers can wake slightly ahead of wall-clock dueAtMs (or
          // after capping above 24.8 days); wait for the remaining wall-clock
          // window so the feature does not treat the wake as premature.
          if (dueAtMs > Date.now()) {
            arm();
            return;
          }
          entries.delete(name);
          if (entries.size === 0) {
            this.#detachedMaintenanceTimers.delete(key);
          }
          const operation = this.#runDetachedMaintenanceTimer(target, name);
          this.#trackBackground(
            operation,
            target,
            "maintenance.detached_timer_failed",
            { timerName: name },
          );
        }, delayMs);
        timer.unref?.();
        byName.set(name, { ref: target, timer });
      };
      arm();
    }
  }

  #clearDetachedMaintenanceTimers(key: string): void {
    const byName = this.#detachedMaintenanceTimers.get(key);
    if (!byName) return;
    for (const entry of byName.values()) clearTimeout(entry.timer);
    this.#detachedMaintenanceTimers.delete(key);
  }

  #clearDetachedMaintenanceTimersForAgent(agentId: AgentId): void {
    for (const [key, byName] of this.#detachedMaintenanceTimers) {
      const first = byName.values().next().value;
      if (first?.ref.agentId !== agentId) continue;
      for (const entry of byName.values()) clearTimeout(entry.timer);
      this.#detachedMaintenanceTimers.delete(key);
    }
  }

  /**
   * One-shot maintenance wake for a Context released on idle suspend. Checks
   * Computer/Runtime readiness before re-binding, and never retries on offline
   * or missing parked process so restarts and idle pools never churn.
   */
  #runDetachedMaintenanceTimer(
    ref: Readonly<ExecutionContextRef>,
    timerName: string,
  ): Promise<void> {
    const key = encodeExecutionContextRef(ref);
    return this.#agentLifecycle.runContext(ref, async () => {
      if (
        this.#closePromise ||
        this.#deletingAgents.has(ref.agentId) ||
        this.#terminalContextKeys.has(key) ||
        this.#contexts.has(key) ||
        this.#contextPromises.has(key)
      ) {
        return;
      }
      const ghost = await this.#ghostStore.get(ref.agentId);
      if (!ghost || !this.#canRunMaintenance?.(ghost.runtime)) return;
      const record = this.#contextStore.bind
        ? await this.#contextStore.bind(ref)
        : await this.#contextStore.get(ref);
      if (
        !record ||
        record.terminalReason !== undefined ||
        record.targetResidency !== "suspended" ||
        this.#closePromise ||
        this.#deletingAgents.has(ref.agentId) ||
        this.#terminalContextKeys.has(key) ||
        this.#contexts.has(key)
      ) {
        if (
          record &&
          record.terminalReason === undefined &&
          record.targetResidency === "suspended" &&
          !this.#closePromise &&
          !this.#contexts.has(key)
        ) {
          await this.#releaseIdleContext(record.ref);
        }
        return;
      }
      let context: ContextExecutor<TRuntimeSettings> | undefined;
      try {
        context = await this.#materializeContext(record, "restored");
        if (
          this.#contexts.get(key) !== context ||
          context.status === "stopped" ||
          context.targetResidency !== "suspended" ||
          context.isBusy()
        ) {
          return;
        }
        context.features.onTimer(timerName);
        await context.runMaintenanceSerialized({
          kind: "timer",
          name: timerName,
        });
      } finally {
        if (
          !this.#closePromise &&
          ((context !== undefined &&
            this.#contexts.get(key) === context &&
            context.targetResidency === "suspended" &&
            !context.isBusy() &&
            !context.activationInFlight) ||
            (context === undefined && !this.#contexts.has(key)))
        ) {
          await this.#releaseIdleContext(
            ref,
            context,
            context?.survivingIdleTimers(),
          );
        }
      }
    });
  }

  #startContextStoreSync(): void {
    if (!this.#unsubscribeContextStore && this.#contextStore.subscribe) {
      this.#unsubscribeContextStore = this.#contextStore.subscribe((record) => {
        const key = encodeExecutionContextRef(record.ref);
        if (record.terminalReason === undefined) {
          // Binding again is not proof that the previous resources were
          // cleaned up. Keep the unbind mark until cleanup succeeds.
          if (!this.#contexts.has(key)) {
            this.#unboundContextKeys.delete(key);
            this.#releaseHeldWakes(record.ref);
            this.#pruneContextRevisionTracking(key);
          }
        }
        // Subscribers are synchronous notifications: enqueue, never await here.
        const operation = this.#agentLifecycle.runContext(
          record.ref,
          async () => {
            // The notifying store already holds the latest observed record;
            // any later change publishes again and queues behind this one.
            const current = record.terminalReason
              ? record
              : (this.#contextStore.cached?.(record.ref) ??
                (await this.#contextStore.get(record.ref)));
            if (current) {
              const hadBinding = this.#contexts.has(key);
              await this.#reconcileStoredContext(current);
              if (
                current.terminalReason === undefined &&
                current.targetResidency === "suspended" &&
                !this.#unboundContextKeys.has(key)
              ) {
                if (this.#shouldPrepareContext)
                  this.scheduleContextPreparation(current.ref);
                else if (!hadBinding && !this.#deferredContextRestores.has(key))
                  await this.#releaseIdleContext(current.ref);
              }
            }
          },
        );
        this.#trackBackground(
          operation,
          record.ref,
          "binding.store_sync_failed",
        );
      });
    }
    if (!this.#unsubscribeContextUnbind && this.#contextStore.subscribeUnbind) {
      this.#unsubscribeContextUnbind = this.#contextStore.subscribeUnbind(
        (ref) => {
          if (this.#deletingAgents.has(ref.agentId)) return;
          const key = encodeExecutionContextRef(ref);
          this.#unboundContextKeys.add(key);
          const operation = this.#agentLifecycle.runContext(ref, () =>
            this.#stopUnboundContext(ref),
          );
          this.#trackBackground(operation, ref, "binding.unbind_stop_failed");
        },
      );
    }
  }

  async #reconcileStoredContext(
    record: Readonly<ExecutionContextRecord>,
  ): Promise<void> {
    if (this.#closePromise || this.#deletingAgents.has(record.ref.agentId)) {
      return;
    }
    const key = encodeExecutionContextRef(record.ref);
    if (
      record.terminalReason === undefined &&
      this.#unboundContextKeys.has(key)
    ) {
      return;
    }
    if (record.terminalReason !== undefined) {
      this.#terminalContextKeys.add(key);
      this.#unboundStopAttempts.delete(key);
      this.#heldWakes.delete(key);
      this.#lastExhaustedSuspendAt.delete(key);
      this.#lazyRestoreReasons.delete(key);
      this.#preparationContextKeys.delete(key);
      this.#bootstrapHints.delete(key);
      this.#clearRestoreRetry(record.ref);
      this.#clearPendingClaimReconcile(key);
      this.#clearDetachedMaintenanceTimers(key);
      await this.#stopTerminalContext(record.ref, record.terminalReason);
      this.#pruneContextRevisionTracking(key);
      return;
    }
    if (this.#terminalContextKeys.has(key)) {
      // TeamHub can rebuild a deleted per-Room Context for a new membership
      // epoch. Only a freshly owned, nonterminal record can retire its tombstone.
      const owned = await this.#contextStore.list();
      if (
        !owned.some((current) => encodeExecutionContextRef(current.ref) === key)
      )
        return;
      this.#terminalContextKeys.delete(key);
    }
    if (
      this.#deferredContextRestores.get(key)?.record.targetResidency ===
      record.targetResidency
    ) {
      return;
    }
    if (
      record.targetResidency === "active" &&
      this.#pendingClaimReconciles.has(key)
    ) {
      return;
    }
    if (record.targetResidency !== "active") {
      this.#clearRestoreRetry(record.ref);
      this.#lazyRestoreReasons.delete(key);
      const pendingReconcile = this.#pendingClaimReconciles.get(key);
      if (pendingReconcile) {
        pendingReconcile.skipSuspendAfterFinish = true;
      }
    }
    const ghost = await this.#ghostStore.get(record.ref.agentId);
    if (!ghost) return;
    const existing = this.#contexts.get(key);
    const wasMaterialized = existing !== undefined;
    const bootstrap = wasMaterialized ? "restored" : "new";
    const context =
      record.targetResidency === "active"
        ? await this.#materializeCurrentContextRevision(record, bootstrap)
        : (existing ?? (await this.#materializeContext(record, bootstrap)));
    if (record.targetResidency === "active") {
      if (
        this.#lazyRestoreReasons.has(key) &&
        !(await this.#restoreRequiresActivation(record, ghost.runtime))
      ) {
        return;
      }
      const runtimeReady = context.isRuntimeReady();
      if (runtimeReady) context.clearAutomaticActivationFailure();
      if (
        !wasMaterialized ||
        context.targetResidency !== "active" ||
        !runtimeReady
      ) {
        const previousFailure = context.automaticActivationFailure;
        const releaseObserver = this.#beginInputRevisionObserver(key);
        const observedBefore = this.#captureRestoreAttemptObservation(
          record.ref,
          ghost.runtime,
        );
        try {
          await this.#withInFlightRestoreAttempt(
            record.ref,
            ghost.runtime,
            async (inFlightAttempt) => {
              try {
                // Explicit inputs and management calls may have no deferred retry yet.
                // Preserve the original classification without activating again.
                if (previousFailure) throw previousFailure.error;
                await context.requestActive("store_sync", false, {
                  attemptObservation: observedBefore,
                });
              } catch (error) {
                if (error instanceof TerminalExecutionContextError) return;
                if (
                  this.#shouldSuspendRestoreFailure(
                    record.ref,
                    ghost.runtime,
                    error,
                  )
                ) {
                  await this.#suspendRestoreTarget(
                    record,
                    error,
                    "rejected",
                    ghost.runtime,
                    bootstrap,
                    observedBefore,
                  );
                  return;
                }
                if (
                  this.#isRecoverableRestoreFailure(
                    record.ref,
                    ghost.runtime,
                    error,
                  )
                ) {
                  await this.#scheduleRestoreRetry(
                    record,
                    bootstrap,
                    ghost.runtime,
                    error,
                    1,
                    undefined,
                    inFlightAttempt,
                    observedBefore,
                  );
                  return;
                }
                if (!previousFailure) throw error;
              }
            },
          );
        } finally {
          releaseObserver();
        }
      } else {
        await context.notifyStoredWork();
      }
      return;
    }
    if (context.targetResidency === record.targetResidency) return;
    const failures = await context.invalidateAndStop(() =>
      context.requestStop(),
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Execution Context ${key} residency-change cleanup failed`,
      );
    }
    context.stopForwardingTurnTerminals();
    if (this.#contexts.get(key) === context) {
      this.#contexts.delete(key);
      await this.#releaseIdleContext(record.ref);
    }
    this.#pruneContextRevisionTracking(key);
  }

  async #stopTerminalContext(
    ref: ExecutionContextRef,
    terminalReason: NonNullable<ExecutionContextRecord["terminalReason"]>,
  ): Promise<void> {
    const key = encodeExecutionContextRef(ref);
    const current = this.#terminalContextStops.get(key);
    if (current) return current;
    const operation = (async () => {
      const pending = this.#contextPromises.get(key)?.promise;
      const created = pending ? await pending.catch(() => null) : null;
      const context = this.#contexts.get(key) ?? created;
      if (!context) return;
      const failures = await context.invalidateAndStop(() =>
        context.requestStop(),
      );
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `Execution Context ${key} terminal cleanup failed`,
        );
      }
      context.stopForwardingTurnTerminals();
      if (this.#contexts.get(key) === context) this.#contexts.delete(key);
      this.#pruneContextRevisionTracking(key);
      this.#contextLogger(ref).log("info", "binding.terminated", {
        terminalReason,
      });
    })();
    this.#terminalContextStops.set(key, operation);
    try {
      await operation;
    } finally {
      if (this.#terminalContextStops.get(key) === operation) {
        this.#terminalContextStops.delete(key);
      }
    }
  }

  /**
   * Stop resources of a Context this process stopped holding, or that
   * TeamHub rebound to a new Room membership, without deleting durable
   * Context state. A later bind publishes a normal store event and rebuilds
   * the binding through #reconcileStoredContext.
   */
  async #stopUnboundContext(
    ref: ExecutionContextRef,
    expected?: ContextExecutor<TRuntimeSettings>,
  ): Promise<void> {
    if (this.#closePromise || this.#deletingAgents.has(ref.agentId)) return;
    const key = encodeExecutionContextRef(ref);
    const context = this.#contexts.get(key);
    if (!context || (expected !== undefined && context !== expected)) return;
    // Binding replacement is not evidence of recovery. Preserve consecutive
    // cleanup failures until the Context restores.
    const retryAttempt = (this.#unboundStopAttempts.get(key) ?? 0) + 1;
    this.#unboundStopAttempts.set(key, retryAttempt);

    if (context.preparation !== null) {
      // An unbound Context cannot change residency. After it binds again, keep
      // this unused Runtime cold until queued work or explicit input arrives.
      this.#lazyRestoreReasons.set(key, "unused_preparation");
    }

    const failures = await context.invalidateAndStop(() =>
      context.requestStop(),
    );
    this.#clearRestoreRetry(ref);
    const pendingReconcile = this.#pendingClaimReconciles.get(key);
    if (pendingReconcile) {
      pendingReconcile.skipSuspendAfterFinish = true;
    }
    this.#contextLogger(ref).log(
      failures.length === 0 ? "info" : "warn",
      "binding.unbound",
      {
        ...(failures.length === 0 ? {} : { cleanupFailures: failures }),
        contextKey: key,
      },
    );
    if (failures.length === 0) {
      context.stopForwardingTurnTerminals();
      if (this.#contexts.get(key) === context) this.#contexts.delete(key);
      this.#unboundContextKeys.delete(key);
      this.#pruneContextRevisionTracking(key);
    } else {
      this.#unboundContextKeys.add(key);
    }
    try {
      const record = await this.#contextStore.get(ref);
      const ghost = await this.#ghostStore.get(ref.agentId);
      const held = (await this.#contextStore.list()).some(
        ({ ref: currentRef }) => encodeExecutionContextRef(currentRef) === key,
      );
      if (
        record &&
        ghost &&
        record.terminalReason === undefined &&
        (failures.length > 0 || (record.targetResidency === "active" && held))
      ) {
        await this.#scheduleRestoreRetry(
          record,
          this.#bootstrapHints.get(key) ?? "restored",
          ghost.runtime,
          failures[0] ?? new Error("Execution Context was unbound"),
          retryAttempt,
        );
      }
    } catch (error) {
      if (error instanceof TeamHubRuntimeStateError && error.retryable) {
        await this.#scheduleRestoreRetry(
          { ref, targetResidency: context.targetResidency },
          this.#bootstrapHints.get(key) ?? "restored",
          context.runtime,
          error,
          retryAttempt,
        );
      }
      this.#contextLogger(ref).log("warn", "binding.unbind_restore_failed", {
        error,
        contextKey: key,
      });
    }
    if (failures.length === 0) {
      const deferred = this.#deferredContextRestores.get(key);
      if (deferred)
        this.#deferredContextRestores.set(key, {
          ...deferred,
          afterUnbind: true,
        });
      this.#releaseHeldWakes(ref);
      this.#pruneContextRevisionTracking(key);
    }
  }

  #holdWake(
    ref: Readonly<ExecutionContextRef>,
    kind: RunWakeKind,
    source: RunWakeSource = "event",
  ): void {
    const key = encodeExecutionContextRef(ref);
    const kinds =
      this.#heldWakes.get(key) ?? new Map<RunWakeKind, RunWakeSource>();
    if (kinds.get(kind) !== "event") {
      kinds.set(kind, source);
    }
    this.#heldWakes.set(key, kinds);
    this.#contextLogger(ref).log("info", "activation.wake_held", {
      kind,
      reason: this.#unboundContextKeys.has(key) ? "unbinding" : "replaced",
    });
    this.#releaseHeldWakes(ref);
  }

  /**
   * Hands held wakes back to the wake router, which delivers them to the
   * Context's current binding or claims the Context when none holds it. An
   * unbind still stopping keeps them until its cleanup succeeds. That
   * cleanup's own restore is not a failure backoff, so it starts at once.
   */
  #releaseHeldWakes(ref: Readonly<ExecutionContextRef>): void {
    const key = encodeExecutionContextRef(ref);
    const kinds = this.#heldWakes.get(key);
    if (!kinds || this.#closePromise || this.#unboundContextKeys.has(key))
      return;
    this.#heldWakes.delete(key);
    this.#pruneContextRevisionTracking(key);
    const deferred = this.#deferredContextRestores.get(key);
    // A failure backoff stands: the restored Runtime reads its work.
    if (deferred && !deferred.afterUnbind) return;
    this.#contextLogger(ref).log("info", "activation.wake_released", {
      kinds: [...kinds.keys()],
      restoreStarted: deferred !== undefined,
    });
    if (deferred) {
      // The restored binding registers for wakes and receives these.
      clearTimeout(deferred.timer);
      this.#deferredContextRestores.delete(key);
      this.#launchRestoreRetry(deferred);
    }
    for (const [kind, source] of kinds) {
      if (source === "scan") this.#redeliverWake?.(key, kind, "scan");
      else this.#redeliverWake?.(key, kind);
    }
  }

  async #persistTargetResidency(
    ref: ExecutionContextRef,
    targetResidency: ContextTargetResidency,
    options?: SetTargetResidencyOptions,
  ): Promise<"updated" | "aborted"> {
    if (
      this.#closePromise ||
      this.#closeAbort.signal.aborted ||
      options?.shouldAbort?.()
    ) {
      return "aborted";
    }
    const hasStoreOptions =
      options !== undefined &&
      (options.shouldAbort !== undefined ||
        options.expectedRevision !== undefined ||
        options.onUpdatedRevision !== undefined ||
        options.onOwnershipNotAcquired !== undefined ||
        options.maxInputSequence !== undefined ||
        options.beforeWrite !== undefined ||
        options.signal !== undefined);
    const storeOptions: SetTargetResidencyOptions | undefined = hasStoreOptions
      ? {
          ...(options.shouldAbort ? { shouldAbort: options.shouldAbort } : {}),
          ...(options.expectedRevision !== undefined
            ? { expectedRevision: options.expectedRevision }
            : {}),
          ...(options.onUpdatedRevision
            ? { onUpdatedRevision: options.onUpdatedRevision }
            : {}),
          ...(options.onOwnershipNotAcquired
            ? { onOwnershipNotAcquired: options.onOwnershipNotAcquired }
            : {}),
          ...(options.maxInputSequence !== undefined
            ? { maxInputSequence: options.maxInputSequence }
            : {}),
          ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }
      : undefined;
    const updated =
      storeOptions !== undefined
        ? await this.#contextStore.setTargetResidency(
            ref,
            targetResidency,
            storeOptions,
          )
        : await this.#contextStore.setTargetResidency(ref, targetResidency);
    if (
      updated === "aborted" ||
      this.#closePromise ||
      this.#closeAbort.signal.aborted
    ) {
      return "aborted";
    }
    if (updated === "not_found") {
      throw new AgentManagerError(
        "binding_not_found",
        `Execution Context ${encodeExecutionContextRef(ref)} is not persisted`,
      );
    }
    options?.onPersisted?.();
    return "updated";
  }

  #deleteAgent(
    agentId: AgentId,
    options: AgentDeletionOptions,
  ): Promise<"deleted" | "not_found"> {
    return runAgentDeleteTeardown(this.#teardownRuntime(), agentId, options);
  }

  #suspendAgent(
    agentId: AgentId,
    options: AgentDeletionOptions,
  ): Promise<"suspended" | "not_found"> {
    return runAgentSuspendTeardown(this.#teardownRuntime(), agentId, options);
  }

  #teardownRuntime(): AgentTeardownRuntime<TRuntimeSettings> {
    return {
      deletingAgents: this.#deletingAgents,
      ghostStore: this.#ghostStore,
      contextStore: this.#contextStore,
      contextPromises: this.#contextPromises,
      contexts: this.#contexts,
      unboundContextKeys: this.#unboundContextKeys,
      unboundStopAttempts: this.#unboundStopAttempts,
      heldWakes: this.#heldWakes,
      bootstrapHints: this.#bootstrapHints,
      lazyRestoreReasons: this.#lazyRestoreReasons,
      preparationContextKeys: this.#preparationContextKeys,
      terminalContextKeys: this.#terminalContextKeys,
      terminalContextStops: this.#terminalContextStops,
      identityPromises: this.#identityPromises,
      resolvedIdentities: this.#resolvedIdentities,
      identityRetryAttempts: this.#identityRetryAttempts,
      identityResolutionStartedAt: this.#identityResolutionStartedAt,
      identityTerminalFailures: this.#identityTerminalFailures,
      clearIdentityRetryTimer: (id) => this.#clearIdentityRetryTimer(id),
      clearDetachedMaintenanceTimers: (id) =>
        this.#clearDetachedMaintenanceTimersForAgent(id),
      clearRestoreRetry: (ref) => this.#clearRestoreRetry(ref),
      clearRestoreRetriesForAgent: (id) =>
        this.#clearRestoreRetriesForAgent(id),
      clearPendingClaimReconcile: (key) =>
        this.#clearPendingClaimReconcile(key),
      clearContextRevisionTracking: (key) => {
        this.#contextWakeRevisions.delete(key);
        this.#contextFreshInputRevisions.delete(key);
        this.#inputArrivedAtStoreObservationSeq.delete(key);
        this.#inputArrivedAtWorkStateSeq.delete(key);
        this.#inlineSnapshotRetryAttempts.delete(key);
        this.#lastExhaustedSuspendAt.delete(key);
      },
    };
  }

  async #requireIdentityResolvedGhost(
    agentId: AgentId,
    ghost: Readonly<Ghost<TRuntimeSettings>> | null,
  ): Promise<{
    readonly ghost: Readonly<Ghost<TRuntimeSettings>> & { actorId: ActorId };
    readonly identity: ResolvedAgentIdentity;
  }> {
    if (!ghost) {
      throw new AgentManagerError(
        "agent_not_registered",
        `Agent "${agentId}" is not registered`,
      );
    }
    const snapshot = this.#snapshotGhost(ghost);
    try {
      const identity = await this.#requestIdentityResolution(agentId);
      return {
        ghost: this.#snapshotGhost({
          ...snapshot,
          actorId: identity.actorId,
        }) as Readonly<Ghost<TRuntimeSettings>> & { actorId: ActorId },
        identity,
      };
    } catch (error) {
      const terminalFailure = this.#identityTerminalFailures.get(agentId);
      if (this.#identityTerminalFailures.has(agentId)) {
        throw new AgentManagerError(
          "identity_resolution_failed",
          `Agent "${agentId}" identity resolution failed: ${unknownErrorMessage(terminalFailure)}`,
        );
      }
      throw new AgentManagerError(
        "identity_unavailable",
        `Agent "${agentId}" identity is unavailable: ${unknownErrorMessage(error)}`,
      );
    }
  }

  #requestIdentityResolution(agentId: AgentId): Promise<ResolvedAgentIdentity> {
    this.#clearIdentityRetryTimer(agentId);
    const resolved = this.#resolvedIdentities.get(agentId);
    if (resolved) return Promise.resolve(resolved);
    const terminalFailure = this.#identityTerminalFailures.get(agentId);
    if (this.#identityTerminalFailures.has(agentId)) {
      return Promise.reject(terminalFailure);
    }
    const current = this.#identityPromises.get(agentId);
    if (current) return current;

    this.#identityResolutionStartedAt.set(
      agentId,
      this.#identityResolutionStartedAt.get(agentId) ?? Date.now(),
    );
    const startedAt = Date.now();
    const logger = this.#logger.child({ agentId });
    logger.log("info", "agent.identity_resolution.started");
    const pending = (async () => {
      const identity = await this.#identityResolver.resolveIdentity(agentId);
      if (!identity.actorId) {
        throw new TypeError("Resolved Actor ID must not be empty");
      }
      if (!identity.sponsor.actorId || !identity.sponsor.displayName.trim()) {
        throw new TypeError("Resolved Agent sponsor identity is invalid");
      }
      const storedGhost = await this.#ghostStore.get(agentId);
      if (!storedGhost) {
        throw new AgentManagerError(
          "agent_not_registered",
          `Agent "${agentId}" is not registered`,
        );
      }
      if (storedGhost.actorId && storedGhost.actorId !== identity.actorId) {
        throw new TypeError(
          `Resolved Actor ID does not match Agent "${agentId}" persisted identity`,
        );
      }
      if (
        !storedGhost.actorId &&
        (await this.#ghostStore.setActorId(agentId, identity.actorId)) ===
          "not_found"
      ) {
        throw new AgentManagerError(
          "agent_not_registered",
          `Agent "${agentId}" is not registered`,
        );
      }
      return identity;
    })();
    this.#identityPromises.set(agentId, pending);
    void pending.then(
      (identity) => {
        if (this.#identityPromises.get(agentId) === pending) {
          this.#identityPromises.delete(agentId);
        }
        this.#resolvedIdentities.set(agentId, identity);
        this.#identityRetryAttempts.delete(agentId);
        this.#identityResolutionStartedAt.delete(agentId);
        this.#identityTerminalFailures.delete(agentId);
        logger.log("info", "agent.identity_resolution.completed", {
          actorId: identity.actorId,
          sponsorActorId: identity.sponsor.actorId,
          durationMs: elapsedMs(startedAt),
        });
        this.#scheduleAgentMaterialization(agentId);
      },
      (error) => {
        if (this.#identityPromises.get(agentId) === pending) {
          this.#identityPromises.delete(agentId);
        }
        const resolutionStartedAt =
          this.#identityResolutionStartedAt.get(agentId) ?? startedAt;
        const resolutionElapsedMs = elapsedMs(resolutionStartedAt);
        const failureKind = identityResolutionFailureKind(error);
        const retryable =
          failureKind === "transient" ||
          (failureKind === "not_found" &&
            resolutionElapsedMs < this.#identityNotFoundGracePeriodMs);
        if (retryable) {
          logger.log("warn", "agent.identity_resolution.failed", {
            failureKind,
            retryable,
            durationMs: elapsedMs(startedAt),
            resolutionElapsedMs,
            error,
          });
          this.#scheduleIdentityResolutionRetry(agentId);
          return;
        }
        this.#identityRetryAttempts.delete(agentId);
        this.#identityResolutionStartedAt.delete(agentId);
        this.#clearIdentityRetryTimer(agentId);
        this.#identityTerminalFailures.set(agentId, error);
        logger.log("error", "agent.identity_resolution.terminal_failed", {
          failureKind,
          retryable,
          durationMs: elapsedMs(startedAt),
          resolutionElapsedMs,
          error,
        });
      },
    );
    return pending;
  }

  #scheduleAgentMaterialization(agentId: AgentId): void {
    if (this.#closePromise || this.#deletingAgents.has(agentId)) return;
    const operation = (async () => {
      const records = (await this.#contextStore.list()).filter(
        (record) => record.ref.agentId === agentId,
      );
      for (const record of records) {
        if (!this.#bootstrapHints.has(encodeExecutionContextRef(record.ref))) {
          continue;
        }
        this.#scheduleMaterialization(record, "restored");
      }
    })();
    this.#trackBackground(operation, agentId, "binding.repair_failed");
  }

  #scheduleIdentityResolutionRetry(agentId: AgentId): void {
    if (this.#closePromise || this.#deletingAgents.has(agentId)) return;
    const retryAttempt = (this.#identityRetryAttempts.get(agentId) ?? 0) + 1;
    this.#identityRetryAttempts.set(agentId, retryAttempt);
    const delayMs = Math.min(
      IDENTITY_RETRY_INITIAL_DELAY_MS * 2 ** (retryAttempt - 1),
      IDENTITY_RETRY_MAX_DELAY_MS,
    );
    const timer = setTimeout(() => {
      this.#identityRetryTimers.delete(agentId);
      if (!this.#closePromise && !this.#deletingAgents.has(agentId)) {
        void this.#requestIdentityResolution(agentId);
      }
    }, delayMs);
    this.#identityRetryTimers.set(agentId, timer);
  }

  #clearIdentityRetryTimer(agentId: AgentId): void {
    const timer = this.#identityRetryTimers.get(agentId);
    if (!timer) return;
    clearTimeout(timer);
    this.#identityRetryTimers.delete(agentId);
  }

  #requireContext(ref: ExecutionContextRef): ContextExecutor<TRuntimeSettings> {
    const context = this.#contexts.get(encodeExecutionContextRef(ref));
    if (!context) {
      throw new AgentManagerError(
        "binding_not_found",
        `Execution Context ${encodeExecutionContextRef(ref)} is not materialized`,
      );
    }
    return context;
  }

  #restorePriorityFor(
    ref: ExecutionContextRef,
    runtime: Readonly<TRuntimeSettings>,
  ): number {
    if (this.#restoreDemandedContextKeys.has(encodeExecutionContextRef(ref))) {
      return Number.MIN_SAFE_INTEGER;
    }
    return this.#restorePriority?.({ ref, runtime }) ?? 0;
  }

  #prioritizeContextRestore(ref: ExecutionContextRef): void {
    if (this.#restoreInProgress > 0) {
      this.#restoreDemandedContextKeys.add(encodeExecutionContextRef(ref));
    }
  }

  #assertContextMaterializable(record: Readonly<ExecutionContextRecord>): void {
    const key = encodeExecutionContextRef(record.ref);
    if (record.terminalReason !== undefined) {
      this.#terminalContextKeys.add(key);
    }
    if (this.#terminalContextKeys.has(key)) {
      throw new TerminalExecutionContextError(record.ref);
    }
  }

  #assertAgentAvailable(agentId: AgentId): void {
    if (this.#deletingAgents.has(agentId)) {
      throw new AgentManagerError(
        "agent_deleting",
        `Agent "${agentId}" is being deleted`,
      );
    }
  }

  #snapshotGhost(
    ghost: GhostInput<TRuntimeSettings>,
  ): Readonly<Ghost<TRuntimeSettings>> {
    let runtime: TRuntimeSettings;
    try {
      runtime = this.#parseRuntime(ghost.runtime);
    } catch (error) {
      throw new AgentManagerError(
        "invalid_runtime",
        `Invalid Agent runtime: ${unknownErrorMessage(error)}`,
      );
    }
    return snapshotGhost({ ...ghost, runtime });
  }

  #trackBackground(
    operation: Promise<unknown>,
    target: ExecutionContextRef | AgentId,
    event: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): void {
    const tracked = operation.catch((error: unknown) => {
      const logger =
        typeof target === "string"
          ? this.#logger.child({ agentId: target })
          : this.#contextLogger(target);
      logger.log("warn", event, { ...fields, error });
    });
    this.#operations.add(tracked);
    void tracked.finally(() => this.#operations.delete(tracked));
  }

  async #performClose(runGracePeriodMs: number): Promise<void> {
    const runGraceDeadline = Date.now() + runGracePeriodMs;
    const failures: unknown[] = [];
    this.#unsubscribeContextStore?.();
    this.#unsubscribeContextStore = null;
    this.#unsubscribeContextUnbind?.();
    this.#unsubscribeContextUnbind = null;
    const stoppingContexts = new Set<ContextExecutor<TRuntimeSettings>>();
    const stops: Promise<void>[] = [];
    const observeStop = (operation: Promise<unknown>): void => {
      // Attach rejection handling before waiting for any other lifecycle work.
      // A late allSettled leaves a window for Node's unhandled rejection exit.
      stops.push(
        operation.then(
          () => undefined,
          (error: unknown) => {
            failures.push(error);
          },
        ),
      );
    };
    const requestContextStop = (
      context: ContextExecutor<TRuntimeSettings>,
    ): void => {
      if (stoppingContexts.has(context)) return;
      stoppingContexts.add(context);
      // The serialized invalidation converges before either cleanup starts so
      // source.stop observes the invalidated signal; a failed invalidation
      // must never skip the mandatory cleanup.
      const invalidation = invokeClose(() => context.invalidateAdmission());
      observeStop(invalidation);
      const afterInvalidation = (operation: () => void | Promise<void>) =>
        invalidation.then(
          () => invokeClose(operation),
          () => invokeClose(operation),
        );
      observeStop(afterInvalidation(() => context.features.release()));
      observeStop(
        context.stopForShutdown(afterInvalidation, () =>
          Math.max(0, runGraceDeadline - Date.now()),
        ),
      );
    };
    this.#closeAbort.abort(new Error("Executor registry closed"));
    for (const timer of this.#identityRetryTimers.values()) clearTimeout(timer);
    this.#identityRetryTimers.clear();
    for (const deferred of this.#deferredContextRestores.values()) {
      clearTimeout(deferred.timer);
    }
    this.#deferredContextRestores.clear();
    for (const reconcile of this.#pendingClaimReconciles.values()) {
      reconcile.dispatchToken += 1;
      reconcile.scheduledToken = null;
      if (reconcile.timer) clearTimeout(reconcile.timer);
    }
    this.#pendingClaimReconciles.clear();
    this.#inFlightRestoreAttempts.clear();
    this.#readyWakeGenerations.clear();
    this.#contextWakeRevisions.clear();
    this.#contextFreshInputRevisions.clear();
    this.#inputArrivedAtStoreObservationSeq.clear();
    this.#inputArrivedAtWorkStateSeq.clear();
    this.#inlineSnapshotRetryAttempts.clear();
    this.#activeInputRevisionObservers.clear();
    this.#pendingScanWakes.clear();
    for (const byName of this.#detachedMaintenanceTimers.values()) {
      for (const entry of byName.values()) clearTimeout(entry.timer);
    }
    this.#detachedMaintenanceTimers.clear();
    this.#lazyRestoreReasons.clear();
    for (const context of this.#contexts.values()) {
      context.clearIdleTimer();
      requestContextStop(context);
    }

    await Promise.allSettled([...this.#operations]);
    await Promise.allSettled(
      [...this.#contextPromises.values()].map(({ promise }) => promise),
    );
    await Promise.allSettled([...this.#identityPromises.values()]);

    for (const context of this.#contexts.values()) {
      context.clearIdleTimer();
      requestContextStop(context);
    }

    await Promise.all(stops);
    for (const context of stoppingContexts) {
      context.stopForwardingTurnTerminals();
    }
    await Promise.allSettled(
      [...stoppingContexts].map((context) =>
        invokeClose(() => context.features.flush()),
      ),
    );
    await Promise.allSettled([...this.#operations]);

    const storesClosed = await Promise.allSettled([
      this.#contextStore.close(),
      this.#ghostStore.close(),
    ]);
    for (const result of storesClosed) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    this.#bootstrapHints.clear();
    this.#preparationContextKeys.clear();
    this.#unboundContextKeys.clear();
    this.#unboundStopAttempts.clear();
    this.#heldWakes.clear();
    this.#lastExhaustedSuspendAt.clear();
    this.#terminalContextKeys.clear();
    this.#terminalContextStops.clear();
    if (failures.length > 0) {
      throw new AggregateError(failures, "Executor registry close failed");
    }
  }

  async #duringOpen<T>(
    operation: () => Promise<T>,
    timingRef?: ExecutionContextRef,
  ): Promise<T> {
    this.#assertOpen();
    const pending = timingRef
      ? this.#withConfigTiming(timingRef, "unscoped", operation, true)
      : operation();
    this.#operations.add(pending);
    try {
      return await pending;
    } finally {
      this.#operations.delete(pending);
    }
  }

  #assertOpen(): void {
    if (this.#closePromise) {
      throw new AgentManagerError(
        "manager_closed",
        "Executor registry is closed",
      );
    }
  }

  #contextLogger(ref: ExecutionContextRef): AgentLogger {
    return this.#logger.child({
      agentId: ref.agentId,
      contextKey: encodeExecutionContextRef(ref),
      contextKind: ref.kind,
    });
  }

  #withConfigTiming<T>(
    ref: ExecutionContextRef,
    phase: RuntimeConfigTimingContext["phase"],
    operation: () => T,
    newTrace = false,
  ): T {
    return withRuntimeConfigTimingContext(
      {
        agentId: ref.agentId,
        contextKey: encodeExecutionContextRef(ref),
        contextKind: ref.kind,
        phase,
      },
      operation,
      newTrace,
    );
  }
}

const elapsedMs = (startedAt: number): number => Date.now() - startedAt;

const maxSequenceOf = (
  a: string | undefined,
  b: string | undefined,
): string | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return BigInt(a) >= BigInt(b) ? a : b;
};

/**
 * Determines whether a queued Run or steer predated the start of an exhausted
 * admission cycle (used to drain multiple pre-existing startup Runs promptly
 * without restarting 750s per Run, while strictly protecting newer inputs).
 * Compares against both TeamHub's own same-server `firstSettledRunCreatedAtMs`
 * (immune to arbitrary client/server clock skew) and the cycle's monotonic
 * elapsed duration with a 10s skew margin.
 */
const EXHAUSTION_MATURITY_SKEW_MARGIN_MS = 10_000;

const isPreExistingMatureTimestamp = (
  createdAtMs: number | undefined,
  cycleAnchor: AdmissionCycleAnchor,
  noNewWakesSinceCycleStart: boolean,
): boolean => {
  if (createdAtMs === undefined) {
    return noNewWakesSinceCycleStart;
  }
  if (
    cycleAnchor.firstSettledRunCreatedAtMs !== undefined &&
    createdAtMs <=
      cycleAnchor.firstSettledRunCreatedAtMs +
        EXHAUSTION_MATURITY_SKEW_MARGIN_MS
  ) {
    return true;
  }
  const cycleElapsedMs = performance.now() - cycleAnchor.startedMonotonicMs;
  if (cycleElapsedMs <= 0) return false;
  const requiredAgeMs =
    cycleElapsedMs >= EXHAUSTION_MATURITY_SKEW_MARGIN_MS * 2
      ? cycleElapsedMs - EXHAUSTION_MATURITY_SKEW_MARGIN_MS
      : cycleElapsedMs * 0.5;
  return Date.now() - createdAtMs >= requiredAgeMs;
};

const hasNewWorkForSuspend = (
  baseline: FrozenWorkStateBoundary | undefined,
  current: FrozenWorkStateBoundary,
  requireEmptyWorkState: boolean,
): boolean => {
  if (requireEmptyWorkState || baseline === undefined) {
    return (
      current.hasPendingWork ||
      current.hasQueuedRuns ||
      current.nextQueuedRun !== undefined ||
      current.steerInputIds.size > 0
    );
  }
  if (!baseline.hasPendingWork && current.hasPendingWork) return true;
  if (!baseline.hasQueuedRuns && current.hasQueuedRuns) return true;
  if (current.nextQueuedRun !== undefined) {
    if (baseline.nextQueuedRun === undefined) return true;
    if (current.nextQueuedRun.runId !== baseline.nextQueuedRun.runId) {
      return true;
    }
    for (const sourceId of current.nextQueuedRun.sourceInboxIds) {
      if (!baseline.nextQueuedRun.sourceInboxIds.has(sourceId)) return true;
    }
  }
  for (const inputId of current.steerInputIds) {
    if (!baseline.steerInputIds.has(inputId)) return true;
  }
  return false;
};

const sameRegistration = <TRuntimeSettings>(
  existing: Readonly<Ghost<TRuntimeSettings>>,
  expected: Readonly<Ghost<TRuntimeSettings>>,
): boolean => {
  // permissionReview is TeamHub's deployment fact, not part of a registration.
  const {
    actorId: _existingActorId,
    permissionReview: _existingPermissionReview,
    ...existingRegistration
  } = existing;
  const {
    actorId: _expectedActorId,
    permissionReview: _expectedPermissionReview,
    ...expectedRegistration
  } = expected;
  return isDeepStrictEqual(existingRegistration, expectedRegistration);
};

const unknownErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const identityResolutionFailureKind = (
  error: unknown,
): AgentIdentityResolutionErrorKind =>
  error instanceof AgentIdentityResolutionError ? error.kind : "permanent";

const unwrapRuntimeAdmissionUnavailableError = (
  error: unknown,
): LocalRuntimeAdmissionUnavailableError | undefined => {
  if (error instanceof LocalRuntimeAdmissionUnavailableError) {
    return error;
  }
  if (error instanceof AggregateError && error.errors.length > 0) {
    let first: LocalRuntimeAdmissionUnavailableError | undefined;
    for (const inner of error.errors) {
      const candidate = unwrapRuntimeAdmissionUnavailableError(inner);
      if (!candidate) return undefined;
      first ??= candidate;
    }
    return first;
  }
  return undefined;
};

const extractLocalComputerId = (runtime: unknown): string | undefined => {
  if (typeof runtime !== "object" || runtime === null) return undefined;
  const placement = (runtime as { readonly placement?: unknown }).placement;
  if (typeof placement !== "object" || placement === null) return undefined;
  const computerId = (placement as { readonly computerId?: unknown })
    .computerId;
  return typeof computerId === "string" && computerId.length > 0
    ? computerId
    : undefined;
};

const extractLocalRuntimeType = (
  runtime: unknown,
): LocalRuntimeType | undefined => {
  if (typeof runtime !== "object" || runtime === null) return undefined;
  const placement = (runtime as { readonly placement?: unknown }).placement;
  if (typeof placement !== "object" || placement === null) return undefined;
  const runtimeType = (placement as { readonly runtimeType?: unknown })
    .runtimeType;
  return isSupportedLocalRuntimeType(runtimeType) ? runtimeType : undefined;
};

const invokeClose = (operation: () => void | Promise<void>): Promise<void> => {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error);
  }
};
