import { isDeepStrictEqual } from "node:util";
import { asError } from "@linger/service-kit";
import type { BuiltinAgentFeatures } from "../agent-features/builtin.js";
import type { ContextBootstrap } from "../agent-features/contracts.js";
import {
  nextWaitingSnapshotTick,
  type RunWakeKind,
  type RunWakeSource,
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
  TerminalExecutionContextError,
  type ExecutorServices,
  type PreparationSource,
} from "./context-executor.js";
import {
  decodeExecutionContextKey,
  encodeExecutionContextRef,
  type ContextTargetResidency,
  type ExecutionContextRecord,
  type ExecutionContextRef,
  type ExecutionContextStore,
} from "./context-ref.js";
import type {
  AuthSettlementRetryReason,
  DetachedMaintenanceTimer,
  ExecutorHost,
  UnsettledWaitingBaseline,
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
import type { ProviderPresencePrepareOptions } from "./provider.js";
import {
  ConcurrencyLimiter,
  type ContextPreparationOutcome,
} from "./restart-restore.js";
import {
  convergeUnavailableWaitingWork,
  ReadyWakeGenerationTracker,
  type FailUnavailableWaitingHandler,
  type FailUnavailableWaitingResult,
  type RestoreRetryState,
} from "./restore-readiness.js";
export type { FailUnavailableWaitingResult };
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

interface DeferredContextRestore<TRuntimeSettings> {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly record: ExecutionContextRecord;
  readonly bootstrap: ContextBootstrap;
  readonly runtime: TRuntimeSettings;
  readonly retryAttempt: number;
  readonly retryCategory: string;
  readonly categoryAttempts: ReadonlyMap<string, number>;
  readonly accumulatedWaitMs: number;
  /** Scheduled by a successful unbind cleanup, not by a failed activation. */
  readonly afterUnbind?: boolean;
  /**
   * Scopes an exhausted 503 boundary-read budget to this single recovery
   * attempt so another read_failed immediately re-parks while any non-503
   * outcome leaves a fresh budget for future attempts.
   */
  readonly singleShotReadFailed?: boolean;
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
  readonly retryDelayMs?:
    | number
    | ((failure: ContextRestoreRetryFailure<TRuntimeSettings>) => number);
  readonly classifyRetryCategory?: (
    failure: ContextRestoreFailure<TRuntimeSettings>,
  ) => string;
  readonly readyScopeKey?: (
    runtime: Readonly<TRuntimeSettings>,
  ) => string | undefined;
  readonly isRuntimeReady?: (runtime: Readonly<TRuntimeSettings>) => boolean;
  readonly failUnavailableWaiting?: FailUnavailableWaitingHandler<TRuntimeSettings>;
  readonly unavailableWaitingMinWaitMs?: number;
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
    readonly composeScopeKey?: (
      target: ContextRestoreTarget<TRuntimeSettings>,
    ) => string | undefined;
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
const MAX_AUTH_SETTLEMENT_RETRIES = 3;
const AUTH_SETTLEMENT_RETRY_BASE_DELAY_MS = 1_000;
const CONTEXT_PREPARATION_CONCURRENCY = 5;
const PRESENCE_PREPARATION_CONCURRENCY = 10;
const COMPOSE_PRESENCE_CONCURRENCY = 16;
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
  readonly #pausedUnavailableRestores = new Map<
    string,
    {
      readonly record: ExecutionContextRecord;
      readonly runtime: TRuntimeSettings;
      readonly pausedAtMaxInputSequence?: string;
      readonly pausedAtWaitingInputIds?: ReadonlySet<string>;
      readonly requireReadyTransition?: boolean;
      readonly retryBoundaryProbeOnly?: boolean;
    }
  >();
  readonly #authSettlementRetries = new Map<string, number>();
  readonly #singleShotReadFailedKeys = new Set<string>();
  readonly #queuedRestoreRetryTokens = new Map<string, symbol>();
  readonly #closeAbort = new AbortController();
  readonly #readyTracker = new ReadyWakeGenerationTracker<TRuntimeSettings>();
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
  readonly #composePresenceOperations = new ConcurrencyLimiter(
    COMPOSE_PRESENCE_CONCURRENCY,
    "composePresenceConcurrency",
  );
  // Ref-counted per-scope concurrency-1 limiters for compose-intent presence
  // wakes (e.g. one active wake per Local Computer); entries delete at 0.
  readonly #composeScopeLimiters = new Map<
    string,
    { readonly limiter: ConcurrencyLimiter; pending: number }
  >();
  // Ref-counted Context keys whose compose-intent presence wake has entered
  // runContext. Browse-only presence hints for these keys skip before
  // acquiring #presencePreparationOperations or awaiting runContext so
  // repeated heartbeats for a Room loading a standby model never pin the
  // global browse limiter slots.
  readonly #inFlightComposePresenceCounts = new Map<string, number>();
  readonly #unboundContextKeys = new Set<string>();
  // Ref-counted per-Context unbind generations for in-flight store-sync and
  // preparation turns; entries exist only while at least one turn is active.
  readonly #unbindGenerations = new Map<
    string,
    { generation: number; refs: number }
  >();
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
      this.#releaseIdleContext(context.ref, context, detachedTimers, {
        stopBoundImmediately: false,
      }),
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
      const record = await this.#contextStore.get(context.ref);
      if (record) {
        const scopeKey = this.#scopeKey(context.runtime);
        await this.#scheduleRestoreRetry(
          record,
          "restored",
          context.runtime,
          error,
          1,
          {
            readyGenBefore: this.#readyTracker.inFlightGeneration(
              context.key,
              scopeKey,
            ),
          },
        );
      }
    },
    pauseUnsettledWaitingWork: (context, baseline) =>
      this.#pauseUnsettledWaitingWork(context, baseline),
    retryAuthSettlementLater: (context, reason, error) =>
      this.#retryAuthSettlementLater(context, reason, error),
    canRunMaintenance: (runtime) => this.#canRunMaintenance?.(runtime) === true,
    isSuperseded: (context) => this.#isSuperseded(context),
    takeUpQueuedInputSlow: (context, kind, source, wakeTick) =>
      this.#takeUpQueuedInputSlow(context, kind, source, wakeTick),
  };
  #unsubscribeContextStore: (() => void) | null = null;
  #unsubscribeContextUnbind: (() => void) | null = null;
  #closePromise: Promise<void> | null = null;

  constructor(options: ExecutorRegistryDependencies<TRuntimeSettings>) {
    this.#identityResolver = options.identityResolver;
    this.#executorServices = options.executorServices;
    this.#parseRuntime =
      options.parseRuntime ?? ((value) => value as TRuntimeSettings);
    this.#ghostStore = options.ghostStore;
    this.#contextStore = options.contextStore;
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
      const reason = new Error("Agent configuration is being replaced");
      for (const context of this.#contexts.values()) {
        if (context.ref.agentId !== agentId) continue;
        this.#abortUnusedPresenceWork(context, reason, { permanent: true });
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
              const scopeKey = this.#scopeKey(ghost.runtime);
              this.#readyTracker.retainScope(scopeKey);
              let readyGenBefore: number | undefined;
              try {
                const shouldActivate = await this.#restoreRequiresActivation(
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
                readyGenBefore = this.#readyTracker.current(scopeKey);
                if (shouldActivate) {
                  await this.#readyTracker.track(
                    contextKey,
                    scopeKey,
                    ghost.runtime,
                    () => context.requestActive("restore"),
                  );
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
                    ghost.runtime,
                    error,
                    "rejected",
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
                  {
                    readyGenBefore:
                      this.#readyTracker.inFlightGeneration(contextKey) ??
                      readyGenBefore,
                  },
                );
              } finally {
                this.#readyTracker.releaseScope(scopeKey);
              }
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

  wakeDeferredContextRestores(
    matches: (target: ContextRestoreTarget<TRuntimeSettings>) => boolean,
    readyScopeKeys?: readonly string[],
  ): number {
    if (this.#closePromise) return 0;
    this.#readyTracker.bump(matches, readyScopeKeys);
    const wokenKeys = new Set<string>();
    for (const [key, deferred] of this.#deferredContextRestores) {
      if (
        deferred.retryCategory !== "runtime_admission_unavailable" &&
        deferred.retryCategory !== "computer_offline" &&
        deferred.retryCategory !== "auth_settlement_retry" &&
        deferred.retryCategory !== "default"
      ) {
        continue;
      }
      if (!matches({ ref: deferred.record.ref, runtime: deferred.runtime })) {
        continue;
      }
      clearTimeout(deferred.timer);
      this.#deferredContextRestores.delete(key);
      this.#pausedUnavailableRestores.delete(key);
      this.#launchRestoreRetry(deferred);
      wokenKeys.add(key);
    }
    for (const [key, paused] of this.#pausedUnavailableRestores) {
      if (wokenKeys.has(key)) continue;
      if (!matches({ ref: paused.record.ref, runtime: paused.runtime })) {
        continue;
      }
      this.#pausedUnavailableRestores.delete(key);
      if (this.#deferredContextRestores.has(key)) continue;
      this.#armDeferredRestore(key, 0, {
        record: paused.record,
        bootstrap: "restored",
        runtime: paused.runtime,
        retryAttempt: 0,
        retryCategory: "runtime_admission_unavailable",
        categoryAttempts: new Map(),
        accumulatedWaitMs: 0,
        ...(paused.retryBoundaryProbeOnly
          ? { singleShotReadFailed: true }
          : {}),
      });
      wokenKeys.add(key);
    }
    return wokenKeys.size;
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
    if (options?.warmPrefix !== true && this.#hasInFlightComposePresence(key)) {
      return;
    }
    const queuedAt = Date.now();
    // Bind inside the Context queue: the bind's store-sync callback queues
    // behind this operation, so it cannot release the Context before activation.
    const runPresenceTurn = () =>
      this.#agentLifecycle.runContext(target, async () => {
        if (Date.now() - queuedAt > PRESENCE_PREPARATION_QUEUE_TIMEOUT_MS)
          return;
        if (
          this.#closePromise ||
          this.#deletingAgents.has(target.agentId) ||
          this.#terminalContextKeys.has(key)
        )
          return;
        if (!(await this.#drainPendingUnbind(target))) return;
        // Check eligibility before binding so an offline Computer does not
        // churn bindings, and so a skip never holds a bound Context.
        if (
          this.#closePromise ||
          this.#deletingAgents.has(target.agentId) ||
          this.#terminalContextKeys.has(key)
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
          );
      });
    const operation =
      options?.warmPrefix === true
        ? this.#runComposePresencePreparation(
            target,
            key,
            queuedAt,
            presencePreparation,
            runPresenceTurn,
          )
        : this.#presencePreparationOperations.run(() => {
            if (
              this.#hasInFlightComposePresence(key) ||
              Date.now() - queuedAt > PRESENCE_PREPARATION_QUEUE_TIMEOUT_MS ||
              this.#closePromise ||
              this.#deletingAgents.has(target.agentId) ||
              this.#terminalContextKeys.has(key)
            ) {
              return Promise.resolve();
            }
            return runPresenceTurn();
          });
    this.#trackBackground(
      operation,
      target,
      "binding.presence_preparation_failed",
    );
  }

  async #runComposePresencePreparation(
    target: Readonly<ExecutionContextRef>,
    key: string,
    queuedAt: number,
    presencePreparation: NonNullable<
      ExecutorRegistryDependencies<TRuntimeSettings>["presencePreparation"]
    >,
    runPresenceTurn: () => Promise<void>,
  ): Promise<void> {
    if (
      this.#closePromise ||
      this.#deletingAgents.has(target.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return;
    }
    const ghost = await this.#ghostStore.get(target.agentId);
    if (
      !ghost ||
      this.#closePromise ||
      this.#deletingAgents.has(target.agentId) ||
      this.#terminalContextKeys.has(key) ||
      !presencePreparation.allows({ ref: target, runtime: ghost.runtime })
    ) {
      return;
    }
    const configuredScope = presencePreparation.composeScopeKey?.({
      ref: target,
      runtime: ghost.runtime,
    });
    const scopeKey =
      configuredScope && configuredScope.length > 0
        ? configuredScope
        : target.agentId;
    // Acquire per-scope before the global compose pool so queued hints for one
    // busy Computer never occupy slots meant for unrelated Computers.
    await this.#runInComposePresenceScope(scopeKey, async () => {
      if (
        Date.now() - queuedAt > PRESENCE_PREPARATION_QUEUE_TIMEOUT_MS ||
        this.#closePromise ||
        this.#deletingAgents.has(target.agentId) ||
        this.#terminalContextKeys.has(key)
      ) {
        return;
      }
      await this.#composePresenceOperations.run(async () => {
        if (
          Date.now() - queuedAt > PRESENCE_PREPARATION_QUEUE_TIMEOUT_MS ||
          this.#closePromise ||
          this.#deletingAgents.has(target.agentId) ||
          this.#terminalContextKeys.has(key)
        ) {
          return;
        }
        this.#enterInFlightComposePresence(key);
        try {
          await runPresenceTurn();
        } finally {
          this.#leaveInFlightComposePresence(key);
        }
      });
    });
  }

  async #runInComposePresenceScope<T>(
    scopeKey: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let entry = this.#composeScopeLimiters.get(scopeKey);
    if (!entry) {
      entry = {
        limiter: new ConcurrencyLimiter(1, "composePresenceScopeConcurrency"),
        pending: 0,
      };
      this.#composeScopeLimiters.set(scopeKey, entry);
    }
    entry.pending += 1;
    try {
      return await entry.limiter.run(operation);
    } finally {
      entry.pending -= 1;
      if (
        entry.pending === 0 &&
        this.#composeScopeLimiters.get(scopeKey) === entry
      ) {
        this.#composeScopeLimiters.delete(scopeKey);
      }
    }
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
      const queuedAt = Date.now();
      return this.#agentLifecycle.runContext(target, async () => {
        if (!(await this.#drainPendingUnbind(target))) {
          return { status: "skipped" };
        }
        const record = await claim();
        if (!record) return { status: "skipped" };
        return this.#prepareContext(
          record.ref,
          queuedAt,
          "restart_restore",
          admitsRuntime,
        );
      });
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
    const operation = this.#preparationOperations
      .run(() =>
        this.#agentLifecycle.runContext(target, () =>
          this.#prepareContext(target, queuedAt),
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
    return this.#duringOpen(async () => {
      const key = encodeExecutionContextRef(delivery.target);
      this.#pausedUnavailableRestores.delete(key);
      this.#authSettlementRetries.delete(key);
      const context = await this.#ensureMaterializedContext(
        delivery.target,
        false,
      );
      const runId = await context.acceptTrustedTurn(delivery.messages);
      try {
        await this.#activateWithReadyTracking(context, "trusted_turn");
        if (!this.#deferredContextRestores.get(context.key)?.afterUnbind) {
          this.#cancelDeferredRestore(context.key);
        }
        this.#readyTracker.clearKey(context.key);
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

  async requestCompaction(
    ref: ExecutionContextRef,
    runtimeType: string,
    threshold?: { percent: number; window: number },
  ): Promise<string> {
    return this.#duringOpen(async () => {
      const context = this.#contexts.get(encodeExecutionContextRef(ref));
      if (ref.kind !== "meta") return "unavailable";
      if (!context) return "suspended";
      return context.requestCompaction(runtimeType, threshold);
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
    return this.#duringOpen(() => {
      this.#contexts
        .get(encodeExecutionContextRef(ref))
        ?.abortComposePresenceWake(
          new Error("Execution Context start requested"),
        );
      return this.#agentLifecycle.runContext(ref, async () => {
        if (!(await this.#drainPendingUnbind(ref))) {
          throw new Error(
            `Execution Context ${encodeExecutionContextRef(ref)} unbind cleanup failed`,
          );
        }
        const key = encodeExecutionContextRef(ref);
        this.#pausedUnavailableRestores.delete(key);
        this.#authSettlementRetries.delete(key);
        const context = await this.#ensureMaterializedContext(ref, false);
        await this.#activateWithReadyTracking(context, "start");
        if (!this.#deferredContextRestores.get(context.key)?.afterUnbind) {
          this.#cancelDeferredRestore(context.key);
        }
        this.#readyTracker.clearKey(context.key);
      });
    }, ref);
  }

  async resumeContext(ref: ExecutionContextRef): Promise<void> {
    return this.#duringOpen(() => {
      this.#contexts
        .get(encodeExecutionContextRef(ref))
        ?.abortComposePresenceWake(
          new Error("Execution Context resume requested"),
        );
      return this.#agentLifecycle.runContext(ref, async () => {
        this.#assertAgentAvailable(ref.agentId);
        if (!(await this.#drainPendingUnbind(ref))) {
          throw new Error(
            `Execution Context ${encodeExecutionContextRef(ref)} unbind cleanup failed`,
          );
        }
        const key = encodeExecutionContextRef(ref);
        this.#pausedUnavailableRestores.delete(key);
        this.#authSettlementRetries.delete(key);
        const record = await this.#contextStore.get(ref);
        if (!record) {
          throw new AgentManagerError(
            "binding_not_found",
            `Execution Context ${encodeExecutionContextRef(ref)} is not registered`,
          );
        }
        const context = await this.#materializeCurrentContextRevision(record);
        await this.#activateWithReadyTracking(context, "resume");
        if (!this.#deferredContextRestores.get(context.key)?.afterUnbind) {
          this.#cancelDeferredRestore(context.key);
        }
        this.#readyTracker.clearKey(context.key);
      });
    }, ref);
  }

  async suspendContext(ref: ExecutionContextRef): Promise<void> {
    return this.#duringOpen(() => {
      const key = encodeExecutionContextRef(ref);
      const bound = this.#contexts.get(key);
      const abortedUnusedPreparation =
        bound !== undefined && bound.preparation !== null;
      if (bound) {
        this.#abortUnusedPresenceWork(
          bound,
          new Error("Execution Context suspension requested"),
          { permanent: false },
        );
      }
      return this.#agentLifecycle.runContext(ref, async () => {
        this.#assertAgentAvailable(ref.agentId);
        this.#clearRestoreRetry(ref);
        const context = this.#contexts.get(key);
        if (!context) {
          // Aborting a cold unused presence preparation can let #prepareContext
          // persist suspended residency and release the idle binding before
          // this queued turn runs.
          if (
            abortedUnusedPreparation &&
            bound?.targetResidency === "suspended"
          ) {
            const record = await this.#contextStore.get(ref);
            if (
              record &&
              record.terminalReason === undefined &&
              record.targetResidency === "suspended"
            ) {
              return;
            }
          }
          throw new AgentManagerError(
            "binding_not_found",
            `Execution Context ${key} is not materialized`,
          );
        }
        await context.requestSuspend();
      });
    });
  }

  async stopContext(ref: ExecutionContextRef): Promise<void> {
    return this.#duringOpen(async () => {
      this.#assertAgentAvailable(ref.agentId);
      this.#clearRestoreRetry(ref);
      const key = encodeExecutionContextRef(ref);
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
      this.#preparationContextKeys.delete(key);
      this.#bootstrapHints.delete(key);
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
                await this.#activateWithReadyTracking(context, "agent_update");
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
        this.#activateWithReadyTracking(context, "ensure_binding"),
        "activation.ensure_failed",
      );
    }
    return context;
  }

  async #materializeCurrentContextRevision(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap = "restored",
    preserveRetryToken?: symbol,
  ): Promise<ContextExecutor<TRuntimeSettings>> {
    this.#assertContextMaterializable(record);
    const key = encodeExecutionContextRef(record.ref);
    // Share the whole replacement, including disposal of the old cold executor.
    // The lower-level creation singleflight starts too late to fence disposal.
    let pending = this.#contextRevisionPromises.get(key);
    if (!pending) {
      pending = this.#withConfigTiming(record.ref, "unscoped", () =>
        this.#reconcileMaterializedContextRevision(
          record,
          bootstrap,
          preserveRetryToken,
        ),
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
    }
  }

  async #reconcileMaterializedContextRevision(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
    preserveRetryToken?: symbol,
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
      (context.configurationRevision === ghost.revision &&
        !this.#roomChannelChanged(context)) ||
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
    await this.#disposeLoadedContext(context, preserveRetryToken);
    context = await this.#materializeContext(
      (await this.#contextStore.get(record.ref)) ?? record,
      "restored",
    );
    return context;
  }

  /**
   * A used Context keeps its Runtime across Runs. When its Agent's Runtime,
   * placement or Room channel changed, the idle Context is replaced under the
   * admission boundary so the next Run activates the committed configuration.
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
    preserveRetryToken?: symbol,
  ): Promise<void> {
    this.#clearRestoreRetry(context.ref, preserveRetryToken);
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
    this.#contexts.delete(key);
    this.#bootstrapHints.delete(key);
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
      throw error;
    }
  }

  async #prepareContext(
    ref: Readonly<ExecutionContextRef>,
    queuedAt = Date.now(),
    source: PreparationSource = "room_preparation",
    admitsRuntime?: (runtime: Readonly<TRuntimeSettings>) => boolean,
    presenceOptions?: ProviderPresencePrepareOptions,
  ): Promise<ContextPreparationOutcome> {
    const preparationStartedAt = Date.now();
    const queueWaitMs = preparationStartedAt - queuedAt;
    const key = encodeExecutionContextRef(ref);
    const presence = source === "room_presence";
    const restart = source === "restart_restore";
    if (
      this.#closePromise ||
      this.#deletingAgents.has(ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return { status: "skipped" };
    }
    if (!(await this.#drainPendingUnbind(ref))) {
      return { status: "skipped" };
    }
    const unbindScope = this.#enterUnbindGenerationScope(key);
    try {
      let record = await this.#contextStore.get(ref);
      if (!unbindScope.isCurrent() || this.#unboundContextKeys.has(key)) {
        return { status: "skipped" };
      }
      // A presence hint may also target a used Context, a suspended/cold loaded
      // Context, or one restored as active whose Runtime was deferred; only an
      // already warm, up-to-date Runtime is skipped.
      if (presence) {
        const existing = this.#contexts.get(key);
        if (existing) {
          if (!(await this.#isSuperseded(existing))) {
            if (!unbindScope.isCurrent() || this.#unboundContextKeys.has(key)) {
              return { status: "skipped" };
            }
            if (this.#hasReadyRuntime(key)) {
              this.#renewIdleOnPresence(key);
              if (presenceOptions?.warmPrefix === true) {
                const ready =
                  await existing.prepareReadyRuntimeForComposePresence();
                if (
                  !unbindScope.isCurrent() ||
                  this.#unboundContextKeys.has(key) ||
                  this.#closePromise ||
                  this.#deletingAgents.has(ref.agentId) ||
                  this.#terminalContextKeys.has(key) ||
                  this.#contexts.get(key) !== existing
                ) {
                  return { status: "skipped" };
                }
                if (ready === "ready") {
                  existing.prestartProviderForPresence(presenceOptions);
                  return { status: "skipped" };
                }
                if (ready === "skip") {
                  return { status: "skipped" };
                }
                if (
                  existing.isBusy() ||
                  existing.hasActiveTransitions ||
                  existing.activeRunId() !== null
                ) {
                  return { status: "skipped" };
                }
                const invalidated = await existing.invalidateAdmissionIf(
                  () =>
                    !existing.isBusy() &&
                    !existing.hasActiveTransitions &&
                    existing.activeRunId() === null &&
                    existing.admissionFailure() === null,
                );
                if (!invalidated) return { status: "skipped" };
                await this.#disposeLoadedContext(existing);
                record = await this.#contextStore.get(ref);
              } else {
                // Advisory: the executor decides whether the Provider needs an early start.
                existing.prestartProviderForPresence(presenceOptions);
                return { status: "skipped" };
              }
            }
          } else {
            if (!unbindScope.isCurrent() || this.#unboundContextKeys.has(key)) {
              return { status: "skipped" };
            }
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
              const replaced =
                await this.#replaceSupersededIdleContext(existing);
              if (!replaced) return { status: "skipped" };
            }
            record = await this.#contextStore.get(ref);
          }
        }
      }
      if (restart && this.#hasReadyRuntime(key)) return { status: "skipped" };
      if (!record) return { status: "skipped" };
      const deferredRestore = this.#deferredContextRestores.get(key);
      if (
        (presence || restart) &&
        deferredRestore &&
        !deferredRestore.afterUnbind
      ) {
        return { status: "skipped" };
      }
      // A presence hint was admitted before its bind; a skip releases the idle
      // Context the bind took.
      const ghost = await this.#ghostStore.get(ref.agentId);
      if (
        !unbindScope.isCurrent() ||
        this.#closePromise ||
        this.#deletingAgents.has(ref.agentId) ||
        this.#terminalContextKeys.has(key) ||
        this.#unboundContextKeys.has(key)
      ) {
        return { status: "skipped" };
      }
      if (
        restart &&
        record.terminalReason === undefined &&
        ghost &&
        admitsRuntime &&
        !admitsRuntime(ghost.runtime)
      ) {
        if (record.targetResidency === "suspended") {
          await this.#releaseIdleContext(record.ref);
        }
        return { status: "runtime_unavailable" };
      }
      if (
        record.terminalReason !== undefined ||
        (source === "room_preparation" &&
          record.targetResidency !== "suspended") ||
        !ghost ||
        !(
          presence ||
          (restart
            ? admitsRuntime?.(ghost.runtime)
            : this.#shouldPrepareContext?.({
                ref: record.ref,
                runtime: ghost.runtime,
              }))
        )
      ) {
        if (record.targetResidency === "suspended")
          await this.#releaseIdleContext(record.ref);
        return { status: "skipped" };
      }
      const wasSuspended = record.targetResidency === "suspended";
      const bootstrap = source === "room_preparation" ? "new" : "restored";
      const context = await this.#materializeContext(record, bootstrap);
      if (
        !unbindScope.isCurrent() ||
        this.#unboundContextKeys.has(key) ||
        this.#contexts.get(key) !== context ||
        this.#closePromise ||
        this.#deletingAgents.has(ref.agentId) ||
        this.#terminalContextKeys.has(key) ||
        context.status === "stopped" ||
        (presence || restart
          ? this.#hasReadyRuntime(key) ||
            context.activationInFlight ||
            (this.#deferredContextRestores.has(key) &&
              !this.#deferredContextRestores.get(key)?.afterUnbind)
          : context.targetResidency !== "suspended")
      )
        return { status: "skipped" };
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
      const wakeLocalModel = presence && presenceOptions?.warmPrefix === true;
      try {
        await this.#activateWithReadyTracking(
          context,
          source,
          true,
          wakeLocalModel ? { wakeLocalModel: true } : undefined,
        );
        if (this.#deferredContextRestores.get(key)?.afterUnbind) {
          this.#cancelDeferredRestore(key);
        }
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
        // Real input takes over the active intention synchronously. A background
        // failure must never suspend work that arrived before or during
        // preparation, nor clear an active deferred restore, nor mutate durable
        // residency or leases after unbind, termination, delete, or shutdown.
        const currentContext = this.#contexts.get(key);
        if (
          !unbindScope.isCurrent() ||
          this.#unboundContextKeys.has(key) ||
          this.#closePromise ||
          this.#deletingAgents.has(ref.agentId) ||
          this.#terminalContextKeys.has(key) ||
          currentContext !== context
        ) {
          if (presence || restart) {
            logger.log(
              "info",
              presence
                ? "binding.presence_preparation_abandoned"
                : "binding.restart_restore_abandoned",
              { error },
            );
          }
          return { status: "skipped" };
        }
        if (context.preparation !== null) {
          if (wasSuspended) {
            if (!this.#deferredContextRestores.has(key)) {
              this.#clearRestoreRetry(ref);
            }
            await context.requestSuspend(true, { onlyIfNoWaitingWork: true });
          } else {
            context.usePreparedContext();
          }
          if (presence || restart) {
            logger.log(
              "info",
              presence
                ? "binding.presence_preparation_abandoned"
                : "binding.restart_restore_abandoned",
              { error, wasSuspended, targetResidency: context.targetResidency },
            );
            if (
              wasSuspended &&
              context.targetResidency === "suspended" &&
              !context.activationInFlight &&
              !this.#deferredContextRestores.has(key)
            ) {
              await this.#releaseIdleContext(
                ref,
                context,
                context.survivingIdleTimers(),
              );
            } else if (
              wasSuspended &&
              context.targetResidency === "active" &&
              !this.#deferredContextRestores.has(key)
            ) {
              logger.log(
                "info",
                "binding.preparation_suspend_skipped_waiting_work",
                {
                  source,
                  reason: context.lastSuspendRefusedReason ?? "active",
                },
              );
              if (context.lastSuspendRefusedReason === "has_waiting_work") {
                this.#redeliverWake?.(key, "queued");
              }
            }
            return restart && !isActivationPending(error)
              ? { status: "failed", error }
              : { status: "skipped" };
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
          await this.#activateWithReadyTracking(
            context,
            "preparation_input_recovery",
            false,
          );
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
    } finally {
      unbindScope.release();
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
          await this.#activateWithReadyTracking(context, "materialize");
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

  #retryCategory(failure: ContextRestoreFailure<TRuntimeSettings>): string {
    try {
      return (
        this.#restoreRecovery?.classifyRetryCategory?.(failure) ?? "default"
      );
    } catch {
      return "default";
    }
  }

  #scopeKey(runtime: Readonly<TRuntimeSettings>): string | undefined {
    try {
      return this.#restoreRecovery?.readyScopeKey?.(runtime);
    } catch {
      return undefined;
    }
  }

  #cancelDeferredRestore(key: string, preserveToken?: symbol): boolean {
    if (
      preserveToken === undefined ||
      this.#queuedRestoreRetryTokens.get(key) !== preserveToken
    ) {
      this.#queuedRestoreRetryTokens.delete(key);
    }
    const deferred = this.#deferredContextRestores.get(key);
    if (!deferred) return false;
    clearTimeout(deferred.timer);
    this.#deferredContextRestores.delete(key);
    return true;
  }

  #armDeferredRestore(
    key: string,
    delayMs: number,
    entry: Omit<DeferredContextRestore<TRuntimeSettings>, "timer">,
  ): void {
    // Enforce strict XOR between deferred retry timers and paused states.
    this.#pausedUnavailableRestores.delete(key);
    this.#cancelDeferredRestore(key);
    const timer = setTimeout(() => {
      const deferred = this.#deferredContextRestores.get(key);
      if (!deferred || deferred.timer !== timer) return;
      this.#deferredContextRestores.delete(key);
      this.#launchRestoreRetry(deferred);
    }, delayMs);
    timer.unref();
    this.#deferredContextRestores.set(key, { ...entry, timer });
  }

  #setPausedUnavailableRestore(
    key: string,
    entry: {
      readonly record: ExecutionContextRecord;
      readonly runtime: TRuntimeSettings;
      readonly pausedAtMaxInputSequence?: string;
      readonly pausedAtWaitingInputIds?: ReadonlySet<string>;
      readonly requireReadyTransition?: boolean;
      readonly retryBoundaryProbeOnly?: boolean;
    },
  ): void {
    // Enforce strict XOR: cancel any stale deferred backoff timer before
    // pausing, while preserving afterUnbind protection if unbinding.
    if (this.#deferredContextRestores.get(key)?.afterUnbind) return;
    this.#cancelDeferredRestore(key);
    this.#pausedUnavailableRestores.set(key, entry);
  }

  async #scheduleRestoreRetry(
    record: ExecutionContextRecord,
    bootstrap: ContextBootstrap,
    runtime: TRuntimeSettings,
    error: unknown,
    retryAttempt: number,
    state?: RestoreRetryState & { readonly singleShotReadFailed?: boolean },
  ): Promise<void> {
    const key = encodeExecutionContextRef(record.ref);
    if (
      this.#closePromise ||
      this.#deletingAgents.has(record.ref.agentId) ||
      (record.targetResidency !== "active" &&
        !isActivationPending(error) &&
        !this.#unboundContextKeys.has(key))
    )
      return;
    const failure = { error, ref: record.ref, runtime };
    const retryCategory = this.#retryCategory(failure);
    const categoryAttempts = new Map(state?.categoryAttempts);
    const previousAccumulatedWaitMs = state?.accumulatedWaitMs ?? 0;
    retryAttempt = Math.max(
      retryAttempt,
      this.#unboundStopAttempts.get(key) ?? 0,
    );
    const scopeKey = this.#scopeKey(runtime);
    if (
      retryCategory === "runtime_admission_unavailable" &&
      this.#readyTracker.hasNewer(key, scopeKey, state?.readyGenBefore)
    ) {
      this.#readyTracker.markShortCircuited(key, scopeKey);
      if (!this.#deferredContextRestores.has(key)) {
        this.#armDeferredRestore(key, 0, {
          record,
          bootstrap,
          runtime,
          retryAttempt: Math.max(0, retryAttempt - 1),
          retryCategory,
          categoryAttempts,
          accumulatedWaitMs: previousAccumulatedWaitMs,
          ...(state?.singleShotReadFailed
            ? { singleShotReadFailed: true }
            : {}),
        });
      }
      return;
    }
    if (!this.#hasRestoreRetryBudget(failure, retryAttempt)) {
      await this.#suspendRestoreTarget(
        record,
        runtime,
        error,
        "retry_exhausted",
        {
          accumulatedWaitMs: previousAccumulatedWaitMs,
          readyGenBefore: state?.readyGenBefore,
        },
      );
      return;
    }
    if (this.#deferredContextRestores.has(key)) return;
    categoryAttempts.set(retryCategory, retryAttempt);
    const configuredDelayMs =
      state?.overrideDelayMs ??
      this.#resolveRestoreRetryDelayMs({ ...failure, retryAttempt });
    if (this.#unboundStopAttempts.has(key))
      this.#unboundStopAttempts.set(key, retryAttempt);
    const retryDelayMs = this.#unboundStopAttempts.has(key)
      ? Math.max(
          configuredDelayMs,
          Math.min(
            30_000,
            RESTORE_RETRY_DELAY_MS * 2 ** Math.min(5, retryAttempt - 1),
          ),
        )
      : configuredDelayMs;
    this.#contextLogger(record.ref).log("warn", "activation.restore_deferred", {
      error,
      retryAttempt,
      retryCategory,
      retryDelayMs,
    });
    this.#armDeferredRestore(key, retryDelayMs, {
      record,
      bootstrap,
      runtime,
      retryAttempt,
      retryCategory,
      categoryAttempts,
      accumulatedWaitMs:
        retryCategory === "runtime_admission_unavailable" &&
        state?.overrideDelayMs === undefined
          ? previousAccumulatedWaitMs + retryDelayMs
          : previousAccumulatedWaitMs,
      ...(state?.singleShotReadFailed ? { singleShotReadFailed: true } : {}),
    });
  }

  #launchRestoreRetry(
    deferred: DeferredContextRestore<TRuntimeSettings>,
  ): void {
    const key = encodeExecutionContextRef(deferred.record.ref);
    const token = deferred.afterUnbind ? undefined : Symbol("restore-retry");
    if (token !== undefined) {
      this.#queuedRestoreRetryTokens.set(key, token);
    }
    const isStillValid = () =>
      token === undefined || this.#queuedRestoreRetryTokens.get(key) === token;
    const consumeToken = () => {
      if (
        token !== undefined &&
        this.#queuedRestoreRetryTokens.get(key) === token
      ) {
        this.#queuedRestoreRetryTokens.delete(key);
      }
    };
    const operation = this.#agentLifecycle
      .runContext(deferred.record.ref, async () => {
        if (!isStillValid()) return;
        await this.#restoreOperations.run(async () => {
          if (!isStillValid()) return;
          await this.#retryRestore(
            deferred.record,
            deferred.bootstrap,
            deferred.runtime,
            deferred.retryAttempt,
            deferred.categoryAttempts,
            deferred.accumulatedWaitMs,
            isStillValid,
            consumeToken,
            token,
            deferred.singleShotReadFailed === true,
          );
        });
      })
      .finally(consumeToken);
    this.#trackBackground(
      operation,
      deferred.record.ref,
      "activation.restore_retry_failed",
    );
  }

  #hasRestoreRetryBudget(
    failure: ContextRestoreFailure<TRuntimeSettings>,
    retryAttempt: number,
  ): boolean {
    if (isActivationPending(failure.error)) return true;
    const configured = this.#restoreRecovery?.maxRetryAttempts;
    const maximum =
      typeof configured === "function" ? configured(failure) : configured;
    if (maximum === undefined) return true;
    if (!Number.isSafeInteger(maximum) || maximum < 0) {
      throw new TypeError(
        "restore max retry attempts must be a non-negative safe integer",
      );
    }
    return retryAttempt <= maximum;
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
    _retryAttempt: number,
    categoryAttempts?: ReadonlyMap<string, number>,
    accumulatedWaitMs = 0,
    isStillValid: () => boolean = () => true,
    consumeToken?: () => void,
    retryToken?: symbol,
    singleShotReadFailed = false,
  ): Promise<void> {
    if (
      this.#closePromise ||
      this.#deletingAgents.has(record.ref.agentId) ||
      !isStillValid()
    )
      return;
    const key = encodeExecutionContextRef(record.ref);
    if (this.#unboundContextKeys.has(key) && this.#contexts.has(key)) {
      await this.#stopUnboundContext(record.ref);
      return;
    }
    let trackedScopeKey = this.#scopeKey(runtime);
    this.#readyTracker.retainScope(trackedScopeKey);
    let readyGenBefore = this.#readyTracker.current(trackedScopeKey);
    const switchTrackedScope = (nextRuntime: TRuntimeSettings): void => {
      const nextScopeKey = this.#scopeKey(nextRuntime);
      if (nextScopeKey === trackedScopeKey) return;
      this.#readyTracker.retainScope(nextScopeKey);
      this.#readyTracker.releaseScope(trackedScopeKey);
      trackedScopeKey = nextScopeKey;
      readyGenBefore = this.#readyTracker.current(trackedScopeKey);
    };
    const nextAttemptFor = (err: unknown, rt: TRuntimeSettings) =>
      (categoryAttempts?.get(
        this.#retryCategory({ error: err, ref: record.ref, runtime: rt }),
      ) ?? 0) + 1;
    try {
      let current: ExecutionContextRecord | null;
      try {
        current = await this.#contextStore.get(record.ref);
      } catch (error) {
        if (!isStillValid()) return;
        if (!(error instanceof TeamHubRuntimeStateError) || !error.retryable)
          throw error;
        await this.#scheduleRestoreRetry(
          record,
          bootstrap,
          runtime,
          error,
          nextAttemptFor(error, runtime),
          {
            categoryAttempts,
            accumulatedWaitMs,
            readyGenBefore,
            ...(singleShotReadFailed ? { singleShotReadFailed: true } : {}),
          },
        );
        return;
      }
      if (
        !isStillValid() ||
        !current ||
        current.targetResidency !== record.targetResidency ||
        current.terminalReason !== undefined
      )
        return;
      const owned = (await this.#contextStore.list()).some(
        ({ ref }) => encodeExecutionContextRef(ref) === key,
      );
      if (!isStillValid() || !owned) return;
      let activeRuntime = runtime;
      let activationStarted = false;
      try {
        const context = await this.#materializeCurrentContextRevision(
          current,
          bootstrap,
          retryToken,
        );
        if (!isStillValid()) return;
        activeRuntime = context.runtime;
        switchTrackedScope(activeRuntime);
        const shouldActivate =
          current.targetResidency === "active" &&
          (!this.#lazyRestoreReasons.has(key) ||
            (await this.#restoreRequiresActivation(current, activeRuntime)));
        if (!isStillValid()) return;
        consumeToken?.();
        if (shouldActivate) {
          activationStarted = true;
          if (singleShotReadFailed) {
            this.#singleShotReadFailedKeys.add(key);
          }
          try {
            await this.#readyTracker.track(
              key,
              trackedScopeKey,
              activeRuntime,
              () => context.requestActive("restore_retry"),
            );
          } finally {
            if (singleShotReadFailed) {
              this.#singleShotReadFailedKeys.delete(key);
            }
          }
        }
        if (!this.#deferredContextRestores.get(key)?.afterUnbind) {
          this.#cancelDeferredRestore(key);
        }
        this.#pausedUnavailableRestores.delete(key);
        this.#authSettlementRetries.delete(key);
        this.#readyTracker.clearKey(key);
        this.#contextLogger(record.ref).log(
          "info",
          "activation.restore_recovered",
        );
      } catch (error) {
        if (!activationStarted && !isStillValid()) return;
        if (
          this.#shouldSuspendRestoreFailure(record.ref, activeRuntime, error)
        ) {
          this.#authSettlementRetries.delete(key);
          await this.#suspendRestoreTarget(
            current,
            activeRuntime,
            error,
            "rejected",
          );
          return;
        }
        if (
          !this.#isRecoverableRestoreFailure(record.ref, activeRuntime, error)
        ) {
          if (activationStarted && !this.#deferredContextRestores.has(key)) {
            this.#authSettlementRetries.delete(key);
          }
          throw error;
        }
        if (activationStarted) {
          this.#authSettlementRetries.delete(key);
        }
        await this.#scheduleRestoreRetry(
          current,
          bootstrap,
          activeRuntime,
          error,
          nextAttemptFor(error, activeRuntime),
          {
            categoryAttempts,
            accumulatedWaitMs,
            readyGenBefore,
            ...(!activationStarted && singleShotReadFailed
              ? { singleShotReadFailed: true }
              : {}),
          },
        );
      }
    } finally {
      this.#readyTracker.releaseScope(trackedScopeKey);
    }
  }

  async #suspendRestoreTarget(
    record: ExecutionContextRecord,
    runtime: TRuntimeSettings,
    error: unknown,
    reason: "rejected" | "retry_exhausted",
    state?: Pick<RestoreRetryState, "accumulatedWaitMs" | "readyGenBefore">,
  ): Promise<void> {
    const key = encodeExecutionContextRef(record.ref);
    this.#clearRestoreRetry(record.ref);
    if (
      reason === "retry_exhausted" &&
      this.#restoreRecovery?.failUnavailableWaiting &&
      this.#retryCategory({ error, ref: record.ref, runtime }) ===
        "runtime_admission_unavailable"
    ) {
      await this.#convergeUnavailableWaiting(record, runtime, error, state);
      return;
    }
    const context = this.#contexts.get(key);
    if (context) await context.requestSuspend();
    else if (
      (await this.#contextStore.setTargetResidency(record.ref, "suspended")) ===
      "not_found"
    )
      return;
    this.#contextLogger(record.ref).log(
      "warn",
      "activation.restore_suspended",
      { error, reason },
    );
  }

  async #convergeUnavailableWaiting(
    record: ExecutionContextRecord,
    runtime: TRuntimeSettings,
    error: unknown,
    state?: Pick<RestoreRetryState, "accumulatedWaitMs" | "readyGenBefore">,
  ): Promise<void> {
    const key = encodeExecutionContextRef(record.ref);
    const failUnavailableWaiting =
      this.#restoreRecovery?.failUnavailableWaiting;
    if (
      !failUnavailableWaiting ||
      this.#closeAbort.signal.aborted ||
      this.#deletingAgents.has(record.ref.agentId) ||
      this.#terminalContextKeys.has(key)
    )
      return;
    await convergeUnavailableWaitingWork({
      key,
      ref: record.ref,
      runtime,
      error,
      minWaitMs:
        this.#restoreRecovery?.unavailableWaitingMinWaitMs ??
        Math.max(0, state?.accumulatedWaitMs ?? 0),
      scopeKey: this.#scopeKey(runtime),
      readyGenBefore: state?.readyGenBefore,
      signal: this.#closeAbort.signal,
      readyTracker: this.#readyTracker,
      isRuntimeReady: this.#restoreRecovery?.isRuntimeReady,
      failUnavailableWaiting,
      logger: this.#contextLogger(record.ref),
      hasDeferredRestore: () => this.#deferredContextRestores.has(key),
      onSuspended: async () => {
        this.#pausedUnavailableRestores.delete(key);
        const context = this.#contexts.get(key);
        if (!context || context.isBusy()) return;
        await context.requestSuspend(false);
        if (
          context.targetResidency === "suspended" &&
          !context.activationInFlight
        ) {
          await this.#releaseIdleContext(
            record.ref,
            context,
            context.survivingIdleTimers(),
          );
        }
      },
      onRecheckLater: async (waitMs, minWaitMs, recheckReadyGenBefore) => {
        const cfg = this.#restoreRecovery?.maxRetryAttempts;
        const maxAttempts =
          typeof cfg === "function"
            ? (cfg({ error, ref: record.ref, runtime }) ?? 5)
            : (cfg ?? 5);
        await this.#scheduleRestoreRetry(
          record,
          "restored",
          runtime,
          error,
          maxAttempts,
          {
            categoryAttempts: new Map([
              ["runtime_admission_unavailable", maxAttempts],
            ]),
            accumulatedWaitMs: minWaitMs,
            readyGenBefore: recheckReadyGenBefore,
            overrideDelayMs: waitMs,
          },
        );
      },
      onPauseConvergence: async () => {
        const context = this.#contexts.get(key);
        const persisted = await this.#contextStore
          .get(record.ref)
          .catch(() => null);
        if (persisted?.terminalReason !== undefined) return;
        const effectiveRecord = persisted ?? record;
        let pausedAtMaxInputSequence = context?.observedWaitingInputSequence();
        let observedIds = context?.observedWaitingInputIds();
        if (
          context &&
          pausedAtMaxInputSequence === undefined &&
          observedIds === undefined
        ) {
          const refreshed = await context
            .refreshWaitingInputSnapshot()
            .catch(() => undefined);
          pausedAtMaxInputSequence = refreshed?.maxInputSequence;
          observedIds = refreshed?.waitingInputIds;
        }
        if (
          this.#closeAbort.signal.aborted ||
          this.#deletingAgents.has(record.ref.agentId) ||
          this.#terminalContextKeys.has(key)
        ) {
          return;
        }
        this.#setPausedUnavailableRestore(key, {
          record: effectiveRecord,
          runtime,
          ...(pausedAtMaxInputSequence !== undefined
            ? { pausedAtMaxInputSequence }
            : {}),
          ...(observedIds !== undefined
            ? { pausedAtWaitingInputIds: new Set(observedIds) }
            : {}),
        });
      },
      onRecoveredDuringConvergence: () => {
        this.#pausedUnavailableRestores.delete(key);
        this.#armDeferredRestore(key, 0, {
          record,
          bootstrap: "restored",
          runtime,
          retryAttempt: 0,
          retryCategory: "runtime_admission_unavailable",
          categoryAttempts: new Map(),
          accumulatedWaitMs: 0,
        });
      },
    });
  }

  #clearRestoreRetry(
    ref: ExecutionContextRef,
    preserveRetryToken?: symbol,
  ): void {
    const key = encodeExecutionContextRef(ref);
    this.#readyTracker.clearKey(key);
    this.#pausedUnavailableRestores.delete(key);
    this.#authSettlementRetries.delete(key);
    this.#cancelDeferredRestore(key, preserveRetryToken);
  }

  #clearRestoreRetriesForAgent(agentId: AgentId): number {
    let cleared = 0;
    for (const [key, deferred] of this.#deferredContextRestores) {
      if (deferred.record.ref.agentId !== agentId) continue;
      clearTimeout(deferred.timer);
      this.#deferredContextRestores.delete(key);
      this.#readyTracker.clearKey(key);
      cleared += 1;
    }
    for (const [key, paused] of this.#pausedUnavailableRestores) {
      if (paused.record.ref.agentId !== agentId) continue;
      this.#pausedUnavailableRestores.delete(key);
    }
    for (const key of this.#authSettlementRetries.keys()) {
      try {
        if (decodeExecutionContextKey(key).agentId === agentId) {
          this.#authSettlementRetries.delete(key);
        }
      } catch {
        // Ignore malformed context keys defensively.
      }
    }
    for (const key of this.#queuedRestoreRetryTokens.keys()) {
      try {
        if (decodeExecutionContextKey(key).agentId === agentId) {
          this.#queuedRestoreRetryTokens.delete(key);
        }
      } catch {
        // Ignore malformed context keys defensively.
      }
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
      ((ghost.runtimeRevision ?? ghost.revision) !== context.runtimeRevision ||
        this.#roomChannelChanged(context))
    );
  }

  /**
   * The Runtime's instructions say what the Room's channel can send. They were
   * written when the Context loaded, and pairing can change the channel later.
   */
  #roomChannelChanged(context: ContextExecutor<TRuntimeSettings>): boolean {
    const current = this.#contextStore.cached?.(context.ref);
    return (
      !!current &&
      !isDeepStrictEqual(current.roomChannel, context.record.roomChannel)
    );
  }

  async #activateWithReadyTracking(
    context: ContextExecutor<TRuntimeSettings>,
    reason: string,
    persistTarget = true,
    options?: { readonly wakeLocalModel?: boolean },
  ): Promise<void> {
    const scopeKey = this.#scopeKey(context.runtime);
    this.#readyTracker.retainScope(scopeKey);
    try {
      await this.#readyTracker.track(
        context.key,
        scopeKey,
        context.runtime,
        () => context.requestActive(reason, persistTarget, options),
      );
    } finally {
      this.#readyTracker.releaseScope(scopeKey);
    }
  }

  async #resolveCurrentPersistedRecord(
    context: ContextExecutor<TRuntimeSettings>,
  ): Promise<ExecutionContextRecord | null> {
    try {
      const persisted = await this.#contextStore.get(context.ref);
      if (!persisted || persisted.terminalReason !== undefined) return null;
      return persisted;
    } catch {
      return context.record.terminalReason === undefined
        ? { ...context.record, targetResidency: context.targetResidency }
        : null;
    }
  }

  async #pauseUnsettledWaitingWork(
    context: ContextExecutor<TRuntimeSettings>,
    baseline?: UnsettledWaitingBaseline,
  ): Promise<void> {
    const key = context.key;
    if (
      this.#closeAbort.signal.aborted ||
      this.#deletingAgents.has(context.ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return;
    }
    const effectiveRecord = await this.#resolveCurrentPersistedRecord(context);
    if (
      !effectiveRecord ||
      this.#closeAbort.signal.aborted ||
      this.#deletingAgents.has(context.ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return;
    }
    this.#authSettlementRetries.delete(key);
    if (this.#deferredContextRestores.get(key)?.afterUnbind) return;
    // If a matching ready transition arrived while activation or the 405 RPC
    // was in flight, consume it once and schedule an immediate retry instead
    // of parking behind requireReadyTransition.
    const scopeKey = this.#scopeKey(context.runtime);
    const readyGenBefore = this.#readyTracker.inFlightGeneration(key, scopeKey);
    if (this.#readyTracker.hasNewer(key, scopeKey, readyGenBefore)) {
      this.#readyTracker.markShortCircuited(key, scopeKey);
      this.#armDeferredRestore(key, 0, {
        record: effectiveRecord,
        bootstrap: "restored",
        runtime: context.runtime,
        retryAttempt: 0,
        retryCategory: "runtime_admission_unavailable",
        categoryAttempts: new Map(),
        accumulatedWaitMs: 0,
      });
      return;
    }
    // Pause baseline must stay strictly immutable from the pre-activation
    // snapshot — never copy mutable state that may include concurrent arrivals.
    this.#readyTracker.clearKey(key);
    this.#setPausedUnavailableRestore(key, {
      record: effectiveRecord,
      runtime: context.runtime,
      requireReadyTransition: true,
      ...(baseline?.maxInputSequence !== undefined
        ? { pausedAtMaxInputSequence: baseline.maxInputSequence }
        : {}),
      ...(baseline?.waitingInputIds !== undefined
        ? { pausedAtWaitingInputIds: new Set(baseline.waitingInputIds) }
        : {}),
    });
  }

  async #retryAuthSettlementLater(
    context: ContextExecutor<TRuntimeSettings>,
    reason: AuthSettlementRetryReason,
    error?: unknown,
  ): Promise<void> {
    const key = context.key;
    if (
      this.#closePromise ||
      this.#closeAbort.signal.aborted ||
      this.#deletingAgents.has(context.ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return;
    }
    const effectiveRecord = await this.#resolveCurrentPersistedRecord(context);
    if (
      !effectiveRecord ||
      effectiveRecord.targetResidency !== "active" ||
      this.#closePromise ||
      this.#closeAbort.signal.aborted ||
      this.#deletingAgents.has(context.ref.agentId) ||
      this.#terminalContextKeys.has(key)
    ) {
      return;
    }
    // Preserve afterUnbind protection while replacing any stale ordinary
    // backoff timer (e.g. a 30s admission retry superseded by auth settlement).
    if (this.#deferredContextRestores.get(key)?.afterUnbind) return;
    const previousAttempts =
      reason === "read_failed" && this.#singleShotReadFailedKeys.has(key)
        ? MAX_AUTH_SETTLEMENT_RETRIES
        : (this.#authSettlementRetries.get(key) ?? 0);
    const scopeKey = this.#scopeKey(context.runtime);
    const readyGenBefore = this.#readyTracker.inFlightGeneration(key, scopeKey);
    const recoveredInFlight = this.#readyTracker.hasNewer(
      key,
      scopeKey,
      readyGenBefore,
    );
    if (recoveredInFlight) {
      this.#readyTracker.markShortCircuited(key, scopeKey);
      const keepSingleShot =
        reason === "read_failed" &&
        previousAttempts >= MAX_AUTH_SETTLEMENT_RETRIES;
      if (keepSingleShot) {
        this.#authSettlementRetries.delete(key);
      } else if (previousAttempts > 0) {
        this.#authSettlementRetries.set(key, previousAttempts);
      }
      this.#armDeferredRestore(key, 0, {
        record: effectiveRecord,
        bootstrap: "restored",
        runtime: context.runtime,
        retryAttempt: keepSingleShot ? 0 : previousAttempts,
        retryCategory: "auth_settlement_retry",
        categoryAttempts: new Map([
          ["auth_settlement_retry", keepSingleShot ? 0 : previousAttempts],
        ]),
        accumulatedWaitMs: 0,
        ...(keepSingleShot ? { singleShotReadFailed: true } : {}),
      });
      return;
    }
    const attempts = previousAttempts + 1;
    if (attempts > MAX_AUTH_SETTLEMENT_RETRIES) {
      this.#authSettlementRetries.delete(key);
      this.#readyTracker.clearKey(key);
      this.#contextLogger(context.ref).log(
        "warn",
        "activation.auth_settlement_retry_exhausted",
        { reason, attempts: previousAttempts, ...(error ? { error } : {}) },
      );
      if (reason === "read_failed") {
        // Park in a boundary-probe pause so matching ready or explicit calls
        // wake immediately, while periodic scans probe work-state lightly
        // without triggering fresh 4-activation storms during prolonged 503s.
        this.#setPausedUnavailableRestore(key, {
          record: effectiveRecord,
          runtime: context.runtime,
          requireReadyTransition: true,
          retryBoundaryProbeOnly: true,
        });
      }
      return;
    }
    this.#authSettlementRetries.set(key, attempts);
    const baseDelayMs =
      typeof this.#restoreRetryDelayMs === "number"
        ? Math.min(
            this.#restoreRetryDelayMs,
            AUTH_SETTLEMENT_RETRY_BASE_DELAY_MS,
          )
        : AUTH_SETTLEMENT_RETRY_BASE_DELAY_MS;
    const delayMs =
      reason === "stale_empty_snapshot" ? 0 : baseDelayMs * 2 ** (attempts - 1);
    this.#contextLogger(context.ref).log(
      "warn",
      "activation.auth_settlement_retry_scheduled",
      {
        reason,
        retryAttempt: attempts,
        retryDelayMs: delayMs,
        ...(error ? { error } : {}),
      },
    );
    this.#armDeferredRestore(key, delayMs, {
      record: effectiveRecord,
      bootstrap: "restored",
      runtime: context.runtime,
      retryAttempt: attempts,
      retryCategory: "auth_settlement_retry",
      categoryAttempts: new Map([["auth_settlement_retry", attempts]]),
      accumulatedWaitMs: 0,
    });
  }

  async #takeUpQueuedInputSlow(
    context: ContextExecutor<TRuntimeSettings>,
    kind: RunWakeKind,
    source: RunWakeSource = "event",
    wakeTick = nextWaitingSnapshotTick(),
  ): Promise<void> {
    const record = context.record;
    const ref = record.ref;
    const key = context.key;
    const queuedAt = performance.now();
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
      // the waiting-Run scan covers a restore that stays cold. Yield only an
      // auth-settlement retry timer so a fresh wake/scan can immediately
      // re-freeze and settle once transient work-state reads recover.
      if (deferred) {
        if (
          deferred.retryCategory !== "auth_settlement_retry" ||
          deferred.singleShotReadFailed
        )
          return;
        this.#cancelDeferredRestore(key);
      }
      const paused = this.#pausedUnavailableRestores.get(key);
      if (paused) {
        if (paused.retryBoundaryProbeOnly) {
          // 503 boundary-read retry budget is exhausted: perform one light
          // work-state probe without activating. Stay paused if work-state
          // still fails; only unpause and activate if the exact paused entry
          // was not already taken over (e.g. by a matching ready wake).
          const probed = await context
            .refreshWaitingInputSnapshot()
            .then(() => true)
            .catch(() => false);
          if (!probed || this.#pausedUnavailableRestores.get(key) !== paused) {
            return;
          }
          this.#pausedUnavailableRestores.delete(key);
        } else {
          const readyNow =
            !paused.requireReadyTransition &&
            this.#restoreRecovery?.isRuntimeReady?.(context.runtime) === true;
          let hasNewerInput = false;
          if (!readyNow) {
            const hasBaseline =
              paused.pausedAtWaitingInputIds !== undefined ||
              paused.pausedAtMaxInputSequence !== undefined;
            if (!hasBaseline) {
              // Older TeamHub builds omit waiting snapshot metadata; let live
              // new-input events bypass an empty baseline pause so upgraded
              // servers or newly arrived inputs self-heal while periodic scans
              // stay paused.
              hasNewerInput = source === "event";
            } else {
              const snapshot = await context
                .refreshWaitingInputSnapshot()
                .catch(() => undefined);
              if (
                paused.pausedAtWaitingInputIds !== undefined &&
                snapshot?.waitingInputIds !== undefined
              ) {
                hasNewerInput = snapshot.waitingInputIds.some(
                  (id) => !paused.pausedAtWaitingInputIds!.has(id),
                );
              } else if (
                paused.pausedAtMaxInputSequence !== undefined &&
                snapshot?.maxInputSequence !== undefined
              ) {
                hasNewerInput =
                  BigInt(snapshot.maxInputSequence) >
                  BigInt(paused.pausedAtMaxInputSequence);
              }
            }
          }
          if (
            (!readyNow && !hasNewerInput) ||
            this.#pausedUnavailableRestores.get(key) !== paused
          ) {
            return;
          }
          this.#pausedUnavailableRestores.delete(key);
        }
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
      // Invalidate any cached waiting-input snapshot read before this wake
      // arrived (so cold-loaded [A] never misses coalesced B), while reusing a
      // snapshot proven to have been read after this wake (e.g. fresh early-wake
      // claim initialize or the pause check refresh above).
      current.invalidateWaitingInputSnapshotBefore(wakeTick);
      // TeamHub needs no residency write for a Context that already targets
      // active residency; only a suspended one is recorded as wanted again.
      try {
        await this.#activateWithReadyTracking(
          current,
          "queued_input",
          current.targetResidency !== "active",
        );
      } catch (error) {
        if (!this.#deferredContextRestores.has(key)) {
          this.#authSettlementRetries.delete(key);
        }
        throw error;
      }
      if (!this.#deferredContextRestores.get(key)?.afterUnbind) {
        this.#cancelDeferredRestore(key);
      }
      this.#pausedUnavailableRestores.delete(key);
      this.#authSettlementRetries.delete(key);
      this.#readyTracker.clearKey(key);
      current.notifyQueuedInput(kind);
    });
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
    options?: { readonly stopBoundImmediately?: boolean },
  ): Promise<void> {
    const released = (await this.#contextStore.releaseIfIdle?.(ref)) === true;
    if (!released) return;
    const key = encodeExecutionContextRef(ref);
    this.#pausedUnavailableRestores.delete(key);
    this.#authSettlementRetries.delete(key);
    this.#queuedRestoreRetryTokens.delete(key);
    if (
      options?.stopBoundImmediately !== false &&
      this.#unboundContextKeys.has(key)
    ) {
      const bound = releasingContext ?? this.#contexts.get(key);
      if (bound && this.#contexts.get(key) === bound) {
        await this.#stopUnboundContext(ref, bound);
      }
    }
    if (detachedTimers.length > 0) {
      this.#scheduleDetachedMaintenanceTimers(
        ref,
        releasingContext,
        detachedTimers,
      );
    }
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

  #enterUnbindGenerationScope(key: string): {
    readonly generation: number;
    isCurrent(): boolean;
    release(): void;
  } {
    let entry = this.#unbindGenerations.get(key);
    if (!entry) {
      entry = { generation: 0, refs: 0 };
      this.#unbindGenerations.set(key, entry);
    }
    entry.refs += 1;
    const captured = entry;
    const generation = captured.generation;
    let released = false;
    return {
      generation,
      isCurrent: () =>
        this.#unbindGenerations.get(key) === captured &&
        captured.generation === generation,
      release: () => {
        if (released) return;
        released = true;
        captured.refs -= 1;
        if (
          captured.refs <= 0 &&
          this.#unbindGenerations.get(key) === captured
        ) {
          this.#unbindGenerations.delete(key);
        }
      },
    };
  }

  async #drainPendingUnbind(ref: ExecutionContextRef): Promise<boolean> {
    const key = encodeExecutionContextRef(ref);
    if (this.#unboundContextKeys.has(key) && this.#contexts.has(key)) {
      await this.#stopUnboundContext(ref, undefined, {
        scheduleRestoreOnActive: false,
      });
    }
    return !this.#unboundContextKeys.has(key);
  }

  #startContextStoreSync(): void {
    if (!this.#unsubscribeContextStore && this.#contextStore.subscribe) {
      this.#unsubscribeContextStore = this.#contextStore.subscribe((record) => {
        const key = encodeExecutionContextRef(record.ref);
        const unbindScope =
          record.terminalReason === undefined
            ? this.#enterUnbindGenerationScope(key)
            : null;
        if (record.terminalReason === undefined) {
          // Binding again is not proof that the previous resources were
          // cleaned up. Keep the unbind mark until cleanup succeeds.
          if (!this.#contexts.has(key) && !this.#contextPromises.has(key)) {
            this.#unboundContextKeys.delete(key);
            this.#releaseHeldWakes(record.ref);
          }
        } else {
          this.#terminalContextKeys.add(key);
          const bound = this.#contexts.get(key);
          if (bound) {
            this.#abortUnusedPresenceWork(
              bound,
              new Error(
                `Execution Context terminated (${record.terminalReason})`,
              ),
              { permanent: true },
            );
          }
        }
        // Subscribers are synchronous notifications: enqueue, never await here.
        const operation = this.#agentLifecycle.runContext(
          record.ref,
          async () => {
            try {
              if (unbindScope && !unbindScope.isCurrent()) {
                return;
              }
              if (
                record.terminalReason === undefined &&
                !(await this.#drainPendingUnbind(record.ref))
              ) {
                return;
              }
              if (unbindScope && !unbindScope.isCurrent()) {
                return;
              }
              // The notifying store already holds the latest observed record;
              // any later change publishes again and queues behind this one.
              const current = record.terminalReason
                ? record
                : (this.#contextStore.cached?.(record.ref) ??
                  (await this.#contextStore.get(record.ref)));
              if (current) {
                const hadBinding = this.#contexts.has(key);
                await this.#reconcileStoredContext(
                  current,
                  unbindScope ? () => !unbindScope.isCurrent() : undefined,
                );
                if (
                  current.terminalReason === undefined &&
                  current.targetResidency === "suspended" &&
                  !this.#unboundContextKeys.has(key) &&
                  (!unbindScope || unbindScope.isCurrent())
                ) {
                  if (this.#shouldPrepareContext)
                    this.scheduleContextPreparation(current.ref);
                  else if (
                    !hadBinding &&
                    !this.#deferredContextRestores.has(key)
                  )
                    await this.#releaseIdleContext(current.ref);
                }
              }
            } finally {
              unbindScope?.release();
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
          const tracked = this.#unbindGenerations.get(key);
          if (tracked) {
            tracked.generation += 1;
          }
          const bound = this.#contexts.get(key);
          if (!bound && !this.#contextPromises.has(key)) {
            return;
          }
          this.#unboundContextKeys.add(key);
          if (bound) {
            this.#abortUnusedPresenceWork(
              bound,
              new Error("Execution Context was unbound"),
              { permanent: true },
            );
            const operation = this.#agentLifecycle.runContext(ref, () =>
              this.#stopUnboundContext(ref, bound),
            );
            this.#trackBackground(operation, ref, "binding.unbind_stop_failed");
          }
        },
      );
    }
  }

  async #reconcileStoredContext(
    record: Readonly<ExecutionContextRecord>,
    isStale?: () => boolean,
  ): Promise<void> {
    if (this.#closePromise || this.#deletingAgents.has(record.ref.agentId)) {
      return;
    }
    const key = encodeExecutionContextRef(record.ref);
    if (
      record.terminalReason === undefined &&
      (isStale?.() || this.#unboundContextKeys.has(key))
    ) {
      return;
    }
    if (record.terminalReason !== undefined) {
      this.#terminalContextKeys.add(key);
      this.#unboundStopAttempts.delete(key);
      this.#heldWakes.delete(key);
      this.#lazyRestoreReasons.delete(key);
      this.#preparationContextKeys.delete(key);
      this.#bootstrapHints.delete(key);
      this.#clearRestoreRetry(record.ref);
      this.#clearDetachedMaintenanceTimers(key);
      await this.#stopTerminalContext(record.ref, record.terminalReason);
      return;
    }
    if (this.#terminalContextKeys.has(key)) {
      // TeamHub can rebuild a deleted per-Room Context for a new membership
      // epoch. Only a freshly owned, nonterminal record can retire its tombstone.
      const owned = await this.#contextStore.list();
      if (isStale?.() || this.#unboundContextKeys.has(key)) return;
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
      this.#pausedUnavailableRestores.has(key)
    ) {
      const paused = this.#pausedUnavailableRestores.get(key)!;
      if (
        paused.requireReadyTransition ||
        this.#restoreRecovery?.isRuntimeReady?.(paused.runtime) !== true
      ) {
        return;
      }
      this.#pausedUnavailableRestores.delete(key);
    }
    if (record.targetResidency !== "active") {
      this.#clearRestoreRetry(record.ref);
      this.#lazyRestoreReasons.delete(key);
    }
    const ghost = await this.#ghostStore.get(record.ref.agentId);
    if (!ghost || isStale?.() || this.#unboundContextKeys.has(key)) return;
    const existing = this.#contexts.get(key);
    const wasMaterialized = existing !== undefined;
    const bootstrap = wasMaterialized ? "restored" : "new";
    const context =
      record.targetResidency === "active"
        ? await this.#materializeCurrentContextRevision(record, bootstrap)
        : (existing ?? (await this.#materializeContext(record, bootstrap)));
    if (
      isStale?.() ||
      this.#unboundContextKeys.has(key) ||
      this.#contexts.get(key) !== context
    ) {
      return;
    }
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
        const syncScopeKey = this.#scopeKey(ghost.runtime);
        this.#readyTracker.retainScope(syncScopeKey);
        const readyGenBefore = this.#readyTracker.current(syncScopeKey);
        try {
          // Explicit inputs and management calls may have no deferred retry yet.
          // Preserve the original classification without activating again.
          if (previousFailure) throw previousFailure.error;
          await this.#readyTracker.track(key, syncScopeKey, ghost.runtime, () =>
            context.requestActive("store_sync", false),
          );
        } catch (error) {
          if (error instanceof TerminalExecutionContextError) return;
          if (
            this.#shouldSuspendRestoreFailure(record.ref, ghost.runtime, error)
          ) {
            await this.#suspendRestoreTarget(
              record,
              ghost.runtime,
              error,
              "rejected",
            );
            return;
          }
          if (
            this.#isRecoverableRestoreFailure(record.ref, ghost.runtime, error)
          ) {
            await this.#scheduleRestoreRetry(
              record,
              bootstrap,
              ghost.runtime,
              error,
              1,
              { readyGenBefore },
            );
            return;
          }
          if (!previousFailure) throw error;
        } finally {
          this.#readyTracker.releaseScope(syncScopeKey);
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
    options?: { readonly scheduleRestoreOnActive?: boolean },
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
      if (options?.scheduleRestoreOnActive === false) {
        this.#releaseHeldWakes(ref);
        return;
      }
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
      source,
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
    options?: { readonly onlyIfNoWaitingWork?: boolean },
  ): Promise<"updated" | "has_waiting_work" | "unsupported"> {
    const updated =
      targetResidency === "suspended" &&
      options?.onlyIfNoWaitingWork &&
      this.#contextStore.suspendIfNoWaitingWork
        ? await this.#contextStore.suspendIfNoWaitingWork(ref)
        : await this.#contextStore.setTargetResidency(ref, targetResidency);
    if (updated === "not_found") {
      throw new AgentManagerError(
        "binding_not_found",
        `Execution Context ${encodeExecutionContextRef(ref)} is not persisted`,
      );
    }
    return updated;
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
      abortUnusedPresenceWorkForAgent: (id, reason) => {
        for (const context of this.#contexts.values()) {
          if (context.ref.agentId === id) {
            this.#abortUnusedPresenceWork(context, reason, { permanent: true });
          }
        }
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
    this.#closeAbort.abort(new Error("Executor registry is closing"));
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
    for (const timer of this.#identityRetryTimers.values()) clearTimeout(timer);
    this.#identityRetryTimers.clear();
    for (const deferred of this.#deferredContextRestores.values()) {
      clearTimeout(deferred.timer);
    }
    this.#deferredContextRestores.clear();
    for (const byName of this.#detachedMaintenanceTimers.values()) {
      for (const entry of byName.values()) clearTimeout(entry.timer);
    }
    this.#detachedMaintenanceTimers.clear();
    this.#lazyRestoreReasons.clear();
    const closeReason = new Error("Executor registry is closing");
    for (const context of this.#contexts.values()) {
      context.clearIdleTimer();
      this.#abortUnusedPresenceWork(context, closeReason, { permanent: true });
      requestContextStop(context);
    }

    await Promise.allSettled([...this.#operations]);
    await Promise.allSettled(
      [...this.#contextPromises.values()].map(({ promise }) => promise),
    );
    await Promise.allSettled([...this.#identityPromises.values()]);

    for (const context of this.#contexts.values()) {
      context.clearIdleTimer();
      this.#abortUnusedPresenceWork(context, closeReason, { permanent: true });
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
    this.#composeScopeLimiters.clear();
    this.#inFlightComposePresenceCounts.clear();
    this.#unboundContextKeys.clear();
    this.#unbindGenerations.clear();
    this.#unboundStopAttempts.clear();
    this.#heldWakes.clear();
    this.#terminalContextKeys.clear();
    this.#terminalContextStops.clear();
    this.#readyTracker.clear();
    this.#pausedUnavailableRestores.clear();
    this.#authSettlementRetries.clear();
    this.#singleShotReadFailedKeys.clear();
    this.#queuedRestoreRetryTokens.clear();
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

  #hasInFlightComposePresence(key: string): boolean {
    return (this.#inFlightComposePresenceCounts.get(key) ?? 0) > 0;
  }

  #enterInFlightComposePresence(key: string): void {
    this.#inFlightComposePresenceCounts.set(
      key,
      (this.#inFlightComposePresenceCounts.get(key) ?? 0) + 1,
    );
  }

  #leaveInFlightComposePresence(key: string): void {
    const remaining = (this.#inFlightComposePresenceCounts.get(key) ?? 0) - 1;
    if (remaining <= 0) {
      this.#inFlightComposePresenceCounts.delete(key);
    } else {
      this.#inFlightComposePresenceCounts.set(key, remaining);
    }
  }

  #abortUnusedPresenceWork(
    context: ContextExecutor<TRuntimeSettings>,
    reason: Error,
    options: { readonly permanent: boolean },
  ): void {
    context.abortComposePresenceWake(reason);
    if (options.permanent) {
      if (context.preparation !== null) context.abortActivation(reason);
    } else {
      context.abortUnusedPreparationActivation(reason);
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

const invokeClose = (operation: () => void | Promise<void>): Promise<void> => {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error);
  }
};
