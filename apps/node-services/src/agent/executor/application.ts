import {
  type AgentResourcesResolver,
  type McpContextResolver,
  TeamHubMcpContextResolverError,
} from "./teamhub-context-resolvers.js";
import type { OpaqueObject } from "@linger/wire-contracts/runner-gateway/types";
import {
  unavailableRuntimeHistory,
  type RuntimeHistoryPage,
} from "./history.js";
import {
  createBuiltinAgentFeatures,
  type BuiltinFeatureServices,
} from "../agent-features/builtin.js";
import type { AgentContextHost } from "./workspace.js";
import {
  createContextRuntimeActivator,
  type ContextViewSessions,
} from "./activation.js";
import {
  createLocalContextRuntimeBackend,
  type LocalContextRuntimeGateway,
} from "./local-backend.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
  decodeExecutionContextKey,
  type ExecutionContextStore,
} from "./context-ref.js";
import { createAgentLogger } from "../observability/agent-log.js";
import { AgentRunnerDesiredStateError } from "../runner-gateway/agent-runner-desired-state.js";
import {
  LocalAgentRunnerReadinessError,
  LocalComputerOfflineError,
  LocalRuntimeAdmissionUnavailableError,
  isLocalComputerOfflineError,
  type LocalRuntimeType,
} from "../runner-gateway/local-computer-management.js";
import type { LocalMcpRelayRegistrar } from "../runner-gateway/local-mcp-relay.js";
import { mapLocalRuntimeHistory } from "../runner-gateway/local-runtime-history.js";
import {
  RunnerGatewayError,
  RunnerGatewayProtocolError,
  RunnerOperationError,
} from "../runner-gateway/runner-operation.js";
import {
  parseRuntimeSettings,
  type LocalRuntimeSettings,
} from "../runtime-settings.js";
import type { RuntimeStatusPublisher } from "./runtime-status.js";
import type {
  ContextRuntimeStateFactory,
  RuntimeHistoryInspectionRequest,
} from "./context-executor.js";
import {
  createAgentMemoryServices,
  createMemoryClient,
  type AgentMemoryFileStore,
  type AgentMemoryMaintenance,
  type MemoryTidyResult,
  type MemoryTurnGuard,
} from "../agent-features/agent-memory/index.js";
import { createUserMemoryTracker } from "../agent-features/user-memory/index.js";
import type { Flashback } from "../../flashback.js";
import type { FlashbackSettings } from "../agent-features/flashback/index.js";
import {
  RunWakeDispatcher,
  type RunWakeKind,
} from "../agent-features/inbox-source/index.js";
import {
  createTeamHubContextRuntimeState,
  readRuntimeSessionCheckpoint,
} from "./context-runtime-state.js";
import {
  TeamHubExecutionContextStore,
  toWireCompactionState,
} from "./context-store.js";
import { createTeamHubGhostStore } from "./ghost-store.js";
import {
  TeamHubRuntimeStateError,
  type TeamHubRuntimeStateClient,
} from "./teamhub-runtime-state-client.js";
import {
  ProviderSessionInspectionError,
  type ProviderPresencePrepareOptions,
  type RuntimeExecutionFailure,
} from "./provider.js";
import { classifiedRunFailure } from "./run-failure-classification.js";
import {
  type AgentManager as AgentManagerContract,
  AgentManagerError,
} from "./agent-manager-api.js";
import type { AgentIdentityResolver } from "./types.js";
import type { GhostStore } from "./ghost.js";
import { ExecutorRegistry } from "./registry.js";
import { restoreRecentlyUsedContexts } from "./restart-restore.js";

/** Per-Context latest Runtime Session revision tracker scoped to Meta Contexts. */
export interface SessionRevisionTracker {
  read(ref: Readonly<ExecutionContextRef>): string | undefined;
  bindOwner(ref: Readonly<ExecutionContextRef>): {
    readonly update: (revision: string) => void;
    readonly release: () => void;
  };
  clear(): void;
}

/**
 * Tracks Runtime Session revisions for Meta Contexts only, ensuring an older
 * closing state instance cannot evict a newer instance bound to the same key.
 */
export function createSessionRevisionTracker(): SessionRevisionTracker {
  const revisions = new Map<
    string,
    { readonly owner: symbol; readonly revision: string }
  >();
  return {
    read: (ref) =>
      ref.kind === "meta"
        ? revisions.get(encodeExecutionContextRef(ref))?.revision
        : undefined,
    bindOwner: (ref) => {
      if (ref.kind !== "meta") {
        return { update: () => {}, release: () => {} };
      }
      const key = encodeExecutionContextRef(ref);
      const owner = Symbol(key);
      return {
        update: (revision) => {
          revisions.set(key, { owner, revision });
        },
        release: () => {
          if (revisions.get(key)?.owner === owner) {
            revisions.delete(key);
          }
        },
      };
    },
    clear: () => {
      revisions.clear();
    },
  };
}

/**
 * Reads the persisted native History of a Local placement without a live
 * Context View, through the Runner Gateway when it supports detached reads.
 */
export function createPersistedHistoryInspector(
  gateway?: Pick<LocalContextRuntimeGateway, "inspectDetachedLocalHistory">,
): (
  request: RuntimeHistoryInspectionRequest<LocalRuntimeSettings>,
) => Promise<RuntimeHistoryPage> {
  const inspectDetachedLocalHistory =
    gateway?.inspectDetachedLocalHistory?.bind(gateway);
  const inspectLocalHistory = inspectDetachedLocalHistory
    ? createDetachedLocalHistoryInspector(inspectDetachedLocalHistory)
    : undefined;
  return (request) => {
    if (request.options.signal?.aborted)
      return Promise.reject(request.options.signal.reason);
    if (inspectLocalHistory) return inspectLocalHistory(request);
    return Promise.resolve(
      unavailableRuntimeHistory(
        request.runtime.placement.runtimeType,
        "Detached Local Runtime history inspection is unsupported",
        "unsupported",
      ),
    );
  };
}

// Local placements read persisted native History through the Runner Gateway
// without a live Context View; the registry dispatches by Runtime type.
const createDetachedLocalHistoryInspector = (
  inspectDetachedLocalHistory: NonNullable<
    LocalContextRuntimeGateway["inspectDetachedLocalHistory"]
  >,
): ((
  request: RuntimeHistoryInspectionRequest<LocalRuntimeSettings>,
) => Promise<RuntimeHistoryPage>) => {
  return async (request) => {
    const contextKey = encodeExecutionContextRef(request.ref);
    const providerKind = request.runtime.placement.runtimeType;
    const unavailable = (reason: string): RuntimeHistoryPage =>
      unavailableRuntimeHistory(providerKind, reason);
    let result: Awaited<ReturnType<typeof inspectDetachedLocalHistory>>;
    try {
      result = await inspectDetachedLocalHistory({
        placement: request.runtime.placement,
        agentId: request.ref.agentId,
        executionContextKey: contextKey,
        runtimeInstanceId: contextKey,
        request: {
          runtime: {
            type: request.runtime.placement.runtimeType,
            ...(request.runtime.model ? { model: request.runtime.model } : {}),
            ...(request.runtime.reasoningEffort
              ? { reasoning_effort: request.runtime.reasoningEffort }
              : {}),
          },
          session: request.session as OpaqueObject,
          ...(request.options.cursor ? { cursor: request.options.cursor } : {}),
          ...(request.options.limit ? { limit: request.options.limit } : {}),
        },
        signal: request.options.signal,
      });
    } catch (error) {
      // Offline, not yet reconciled, a Computer without detached_history, or an
      // Agent Runner this Agent Service has not made ready: History is
      // unavailable, not a failed request. Protocol and programming errors
      // still propagate.
      if (
        error instanceof LocalComputerOfflineError ||
        error instanceof AgentRunnerDesiredStateError ||
        (error instanceof RunnerGatewayError &&
          !(error instanceof RunnerGatewayProtocolError))
      ) {
        return unavailable(error.message);
      }
      throw error;
    }
    return mapLocalRuntimeHistory(result);
  };
};

export const supportsRoomContextPreparation = (
  runtime: Readonly<LocalRuntimeSettings>,
  gateway?: Pick<LocalContextRuntimeGateway, "supportsDurableCodexSession">,
): boolean =>
  runtime.placement.runtimeType === "codex" &&
  gateway?.supportsDurableCodexSession?.(runtime.placement.computerId) === true;

/** True only while the Local Computer's target Runtime can execute right now; never wakes it. */
export const isLocalRuntimeExecutionReady = (
  runtime: Readonly<LocalRuntimeSettings>,
  gateway?: Pick<
    NonNullable<AgentManagerApplicationOptions["runnerGateway"]>,
    "isLocalComputerExecutionReady" | "isLocalRuntimeExecutionReady"
  >,
): boolean => {
  if (!gateway) return false;
  if (gateway.isLocalRuntimeExecutionReady) {
    return (
      gateway.isLocalRuntimeExecutionReady(
        runtime.placement.computerId,
        runtime.placement.runtimeType,
      ) === true
    );
  }
  return (
    gateway.isLocalComputerExecutionReady(runtime.placement.computerId) === true
  );
};

/**
 * Whether a presence hint may activate this Context without input now. Only
 * Meta Contexts qualify, and the Local Computer's target Runtime must be
 * execution ready, so an offline Computer or unavailable Runtime is never
 * woken for a hint. Activation never starts a Provider: every Runtime defers
 * its session to the first run.start.
 */
export const allowsPresencePreparation = (
  target: {
    readonly ref: Readonly<ExecutionContextRef>;
    readonly runtime: Readonly<LocalRuntimeSettings>;
  },
  gateway?: Pick<
    NonNullable<AgentManagerApplicationOptions["runnerGateway"]>,
    "isLocalComputerExecutionReady" | "isLocalRuntimeExecutionReady"
  >,
): boolean =>
  target.ref.kind === "meta" &&
  isLocalRuntimeExecutionReady(target.runtime, gateway);

export type AgentManagerApplicationStateBackend =
  | {
      readonly kind: "teamhub";
      readonly client: TeamHubRuntimeStateClient;
    }
  | {
      readonly kind: "test";
      readonly ghostStore: GhostStore<LocalRuntimeSettings>;
      readonly contextStore: ExecutionContextStore;
      readonly runtimeStateFactory: ContextRuntimeStateFactory<LocalRuntimeSettings>;
    };

export interface AgentManagerApplicationOptions {
  readonly identityResolver: AgentIdentityResolver;
  readonly stateBackend: AgentManagerApplicationStateBackend;
  readonly contextHost: AgentContextHost;
  readonly runnerGateway?: LocalContextRuntimeGateway & {
    readonly isLocalComputerExecutionReady: (computerId: string) => boolean;
    readonly isLocalRuntimeExecutionReady?: (
      computerId: string,
      runtimeType: LocalRuntimeType,
    ) => boolean;
    readonly canReadDetachedHistory?: (
      computerId: string,
      runtimeType:
        | "codex"
        | "claude"
        | "pi"
        | "antigravity"
        | "gemini"
        | "cursor"
        | "opencode"
        | "hermes"
        | "dsh",
    ) => boolean;
    readonly supportsSessionCompaction?: (
      computerId: string,
      runtimeType:
        | "codex"
        | "claude"
        | "pi"
        | "antigravity"
        | "gemini"
        | "cursor"
        | "opencode"
        | "hermes"
        | "dsh",
    ) => boolean;
    readonly subscribeLocalComputerReady?: (
      listener: (
        computerId: string,
        readyRuntimeTypes?: readonly LocalRuntimeType[],
      ) => void,
    ) => () => void;
  };
  readonly contextViewSessions: ContextViewSessions;
  readonly teamhubFiles?: import("./local-backend.js").TeamHubCliConfigurationSource;
  readonly localMcpRelay?: LocalMcpRelayRegistrar;
  readonly mcpContextResolver?: McpContextResolver;
  readonly agentResourcesResolver?: AgentResourcesResolver;
  readonly runtimeStatusPublisher?: RuntimeStatusPublisher;
  /** Idle timeout (ms) before aborting a silent `waiting_background` Run. */
  readonly waitingBackgroundIdleTimeoutMs?: number;
  /** Another Me flashback in this process + settings; off when absent. */
  readonly flashback?: {
    readonly client: Flashback;
    readonly settings?: FlashbackSettings;
  };
  /** Another Me proactive review; off when absent. */
  readonly proactive?: BuiltinFeatureServices["proactive"];
  /** Meta Task progress reminders; off when absent. */
  readonly taskProgress?: BuiltinFeatureServices["taskProgress"];
  /** Another Me reply rhythm; off when absent. */
  readonly replyRhythm?: BuiltinFeatureServices["replyRhythm"];
  /** Agent Memory maintenance through stateless model calls; off when absent. */
  readonly agentMemoryMaintenance?: AgentMemoryMaintenance;
  /** Optional turn-level memory guardrail override; created automatically when Agent Memory is active. */
  readonly agentMemoryTurnGuard?: MemoryTurnGuard;
  /** Optional mutable workspace MEMORY.md store reconciled on each run terminal. */
  readonly agentMemoryFileStore?: AgentMemoryFileStore;
}

export interface ContextAgentManagerApplication {
  readonly agentManager: AgentManagerContract<LocalRuntimeSettings>;
  /** Routes TeamHub's queued-input hints; present with TeamHub state. */
  readonly runWakes?: RunWakeDispatcher;
  /** Active turn-level Agent Memory guardrail when Agent Memory services are enabled. */
  readonly agentMemoryTurnGuard?: MemoryTurnGuard;
  /** Manually triggers one Ops-Diff memory consolidation pass for an Agent. */
  readonly tidyAgentMemory?: (agentId: string) => MemoryTidyResult;
  closeRuntimeHosts(): Promise<void>;
  refreshRuntimeState(
    retryKeys?: readonly string[],
  ): Promise<readonly string[]>;
  /**
   * Applies a Context change hint: a held Context refreshes; an unheld one
   * binds only when it is a Room Meta Context that never ran.
   */
  refreshRuntimeContext(
    contextKey: string,
    stateRevision?: string,
  ): Promise<boolean>;
  /** Queues a best-effort presence activation; never waits for it. */
  prepareRuntimeContextForPresence(
    contextKey: string,
    options?: ProviderPresencePrepareOptions,
  ): void;
  /** Activates recently used Contexts after restart; resolves when no more work is pending. */
  restoreRecentlyUsedRuntimeContexts(signal: AbortSignal): Promise<void>;
  startRuntimeState(signal?: AbortSignal): Promise<void>;
}

const RUNTIME_PROCESS_IDENTITY_UNAVAILABLE =
  "Unable to establish Runtime process identity";

export const isRuntimeProcessIdentityUnavailable = (error: unknown): boolean =>
  error instanceof Error &&
  !(
    error instanceof RunnerOperationError &&
    error.code === "CONTEXT_RECOVERY_REQUIRED"
  ) &&
  error.message === RUNTIME_PROCESS_IDENTITY_UNAVAILABLE;

const isTransientMcpContextResolverFailure = (error: unknown): boolean =>
  (error instanceof TeamHubMcpContextResolverError &&
    (error.code === "resolver_unavailable" ||
      (error.upstream?.status === 409 &&
        error.code === "context_identity_invalid"))) ||
  (error instanceof AggregateError &&
    error.errors.some(isTransientMcpContextResolverFailure));

export const isRecoverableLocalContextRestoreFailure = (
  error: unknown,
): boolean => {
  if (error instanceof AggregateError) {
    return (
      error.errors.length > 0 &&
      error.errors.every(isRecoverableLocalContextRestoreFailure)
    );
  }
  if (
    error instanceof LocalComputerOfflineError ||
    isRuntimeProcessIdentityUnavailable(error) ||
    isTransientMcpContextResolverFailure(error) ||
    (error instanceof TeamHubRuntimeStateError && error.retryable) ||
    (error instanceof TeamHubRuntimeStateError &&
      error.status === 404 &&
      error.code === "NOT_FOUND") ||
    (error instanceof TeamHubRuntimeStateError &&
      error.status === 409 &&
      error.code === "AGENT_RUNTIME_CONFLICT") ||
    (error instanceof RunnerOperationError &&
      (error.code === "stale_connection_epoch" ||
        (error.code === "CONTEXT_VIEW_FAILED" && error.retryable)))
  ) {
    return true;
  }
  return false;
};

export const isRecoverableContextRestoreFailure = (input: {
  readonly error: unknown;
}): boolean =>
  isRecoverableIdentityRestoreFailure(input.error) ||
  isRecoverableLocalContextRestoreFailure(input.error);

const TRANSIENT_RUNNER_READINESS_MESSAGES = new Set([
  "Local Computer disconnected",
  "Local Agent Runner was superseded",
]);

/**
 * True when restart restore raced a connected Local Computer whose target
 * Runtime has not yet reported ready diagnostics (or disconnected/reloaded
 * mid-handshake). Retried across the startup grace window rather than failing
 * after a single 5s retry.
 */
export const isRestartRestoreRuntimeUnavailableFailure = (
  error: unknown,
): boolean => {
  if (error instanceof AggregateError) {
    return (
      error.errors.length > 0 &&
      error.errors.every(isRestartRestoreRuntimeUnavailableFailure)
    );
  }
  return (
    isLocalComputerOfflineError(error) ||
    (error instanceof LocalAgentRunnerReadinessError &&
      TRANSIENT_RUNNER_READINESS_MESSAGES.has(error.message))
  );
};

/**
 * True when TeamHub permanently rejected activating a Context during restart
 * restore (for example HTTP 409 after SetContextResidency already confirmed
 * state_revision did not advance for a terminated Task).
 */
export const isIneligibleRestartRestoreFailure = (error: unknown): boolean => {
  if (error instanceof AggregateError) {
    return (
      error.errors.length > 0 &&
      error.errors.every(isIneligibleRestartRestoreFailure)
    );
  }
  return (
    error instanceof TeamHubRuntimeStateError &&
    error.status === 409 &&
    (error.code === undefined || error.code === "AGENT_RUNTIME_CONFLICT")
  );
};

export const shouldSuspendContextRestoreFailure = (input: {
  readonly error: unknown;
}): boolean => {
  if (
    input.error instanceof RunnerOperationError &&
    input.error.code === "CONTEXT_VIEW_FAILED" &&
    !input.error.retryable
  ) {
    return true;
  }
  if (
    input.error instanceof TeamHubMcpContextResolverError &&
    input.error.code === "context_identity_invalid" &&
    input.error.upstream?.status !== 409
  ) {
    return true;
  }
  return (
    input.error instanceof AggregateError &&
    input.error.errors.some((error) =>
      shouldSuspendContextRestoreFailure({ error }),
    )
  );
};

const RUNTIME_ADMISSION_UNAVAILABLE_MAX_RETRY_ATTEMPTS = 5;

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

// Offline is a wait for a Computer, not a failed Provider retry budget.
// Keep the active intent so ready events and restart recovery can resume pending work.
// When the Computer is online but the target Runtime stays unavailable
// (for example empty_catalog or not_installed), bound retries (~12.5m across
// 30s+60s+120s+240s+300s) so persistent unavailability converges cleanly while
// ready events still short-circuit the timer on earlier recovery.
export const resolveContextRestoreMaxRetryAttempts = (input: {
  readonly error: unknown;
}): number | undefined => {
  if (isTransientMcpContextResolverFailure(input.error)) return 6;
  if (unwrapRuntimeAdmissionUnavailableError(input.error) !== undefined) {
    return RUNTIME_ADMISSION_UNAVAILABLE_MAX_RETRY_ATTEMPTS;
  }
  return undefined;
};

export const resolveContextRestoreRetryCategory = (input: {
  readonly error: unknown;
}): "transient_mcp" | "runtime_admission_unavailable" | undefined => {
  if (isTransientMcpContextResolverFailure(input.error)) return "transient_mcp";
  if (unwrapRuntimeAdmissionUnavailableError(input.error) !== undefined) {
    return "runtime_admission_unavailable";
  }
  return undefined;
};

export const resolveContextRestoreExhaustedRunFailure = (input: {
  readonly error: unknown;
  readonly runtime: Readonly<LocalRuntimeSettings>;
}): RuntimeExecutionFailure | undefined => {
  const admissionError = unwrapRuntimeAdmissionUnavailableError(input.error);
  if (!admissionError) return undefined;
  return classifiedRunFailure(
    admissionError,
    input.runtime.placement.runtimeType,
  );
};

const RECOVERABLE_RESTORE_IDENTITY_CODES = new Set([
  "identity_unavailable",
  "identity_resolution_failed",
]);

export const isRecoverableIdentityRestoreFailure = (
  error: unknown,
): boolean => {
  if (
    error instanceof AgentManagerError &&
    RECOVERABLE_RESTORE_IDENTITY_CODES.has(error.code)
  ) {
    return true;
  }
  return (
    error instanceof AggregateError &&
    error.errors.length > 0 &&
    error.errors.every(isRecoverableIdentityRestoreFailure)
  );
};

const MAX_RESTORE_RETRY_DELAY_MS = 300_000;
const LOCAL_OFFLINE_RESTORE_RETRY_BASE_DELAY_MS = 30_000;

export const resolveContextRestoreRetryDelayMs = (input: {
  readonly error: unknown;
  readonly ref: Readonly<ExecutionContextRef>;
  readonly retryAttempt?: number;
}): number => {
  if (
    input.error instanceof AgentManagerError &&
    input.error.code === "agent_activation_pending"
  )
    return 1_000;
  const retryAttempt = Math.max(1, input.retryAttempt ?? 1);
  const multiplier = 2 ** Math.min(retryAttempt - 1, 5);
  if (isLocalComputerOfflineError(input.error)) {
    return Math.min(
      MAX_RESTORE_RETRY_DELAY_MS,
      LOCAL_OFFLINE_RESTORE_RETRY_BASE_DELAY_MS * multiplier,
    );
  }
  return 1_000 * multiplier;
};

export const createAgentManagerApplication = (
  options: AgentManagerApplicationOptions,
): ContextAgentManagerApplication => {
  const stateBackend = options.stateBackend;
  const runtimeStateContextStore =
    stateBackend.kind === "teamhub"
      ? new TeamHubExecutionContextStore({
          client: stateBackend.client,
        })
      : undefined;
  // Binds a Context; the store publishes the record, and the bound Context
  // then takes up its wake.
  const bindRuntimeContext = async (
    contextKey: string,
    mode: "work" | "changed",
    stateRevision?: string,
  ): Promise<boolean> => {
    const record = await runtimeStateContextStore?.claimByKey(
      contextKey,
      mode === "changed",
      mode,
      stateRevision,
    );
    if (!record) return false;
    // Unused-Room preparation applies only to change hints; a work wake
    // carries queued input and must not queue preparation ahead of its claim.
    if (mode === "changed") {
      agentManager.scheduleContextPreparation(record.ref);
    }
    return true;
  };
  const refreshRuntimeContext = (contextKey: string, stateRevision?: string) =>
    bindRuntimeContext(contextKey, "changed", stateRevision);
  const runWakes =
    stateBackend.kind === "teamhub"
      ? new RunWakeDispatcher({
          claimContext: (contextKey) => bindRuntimeContext(contextKey, "work"),
          onEarlyWake: (contextKey, kind, source) => {
            try {
              agentManager.noteInputArrived(
                decodeExecutionContextKey(contextKey),
                source === "scan" ? "scan" : kind,
              );
            } catch {
              // Invalid context keys are rejected by the store call in claimContext.
            }
          },
          listWaitingContexts: (signal) =>
            stateBackend.client.listWaitingContexts(signal),
          logger: createAgentLogger({ component: "run-wake" }),
        })
      : undefined;
  const sessionRevisions = createSessionRevisionTracker();
  const runtimeStateFactory: ContextRuntimeStateFactory<LocalRuntimeSettings> =
    stateBackend.kind === "teamhub"
      ? async (
          input: Parameters<
            ContextRuntimeStateFactory<LocalRuntimeSettings>
          >[0],
        ) => {
          const revisionBinding = sessionRevisions.bindOwner(input.ref);
          return createTeamHubContextRuntimeState({
            client: stateBackend.client,
            ref: input.ref,
            configurationRevision: input.configurationRevision,
            providerKind: input.runtime.type,
            nativeProviderType: input.runtime.placement.runtimeType,
            // The acceptance already returned the state it committed.
            onInputCommitted: (state) =>
              runtimeStateContextStore!.observeCommittedState(input.ref, state),
            trackOwnRevisionAdvance: () =>
              runtimeStateContextStore!.trackOwnRevisionAdvance(input.ref),
            onSessionCleared: () =>
              runtimeStateContextStore!.observeCompactionState(
                input.ref,
                undefined,
              ),
            ...(input.ref.kind === "meta"
              ? {
                  onSessionRevisionChanged: revisionBinding.update,
                  onClose: revisionBinding.release,
                }
              : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          });
        }
      : stateBackend.runtimeStateFactory;
  const memoryClient =
    stateBackend.kind === "teamhub" && options.teamhubFiles
      ? createMemoryClient(options.teamhubFiles)
      : undefined;
  // Shared maintenance Coordinator + activation projection, created once for
  // the process; the host (the registry) binds at start() below.
  const agentMemoryServices =
    memoryClient && stateBackend.kind === "teamhub"
      ? createAgentMemoryServices({
          memory: memoryClient,
          runtimeState: stateBackend.client,
          logger: createAgentLogger({ component: "agent-memory" }),
          ...(options.agentMemoryMaintenance
            ? { maintenance: options.agentMemoryMaintenance }
            : {}),
          ...(options.agentMemoryTurnGuard
            ? { memoryTurnGuard: options.agentMemoryTurnGuard }
            : {}),
          ...(options.agentMemoryFileStore
            ? { memoryFileStore: options.agentMemoryFileStore }
            : {}),
          ...(options.runnerGateway?.canReadDetachedHistory
            ? {
                canReadHistory: (computerId, runtimeType) =>
                  options.runnerGateway!.canReadDetachedHistory!(
                    computerId,
                    runtimeType,
                  ),
              }
            : {}),
        })
      : undefined;
  const userMemories = createUserMemoryTracker();
  // One explicit builtin assembly for the whole process: shared clients,
  // Coordinators, and budgets are bound here, never per Context.
  const features = createBuiltinAgentFeatures({
    services: {
      logger: createAgentLogger({ component: "agent-features" }),
      ...(runWakes ? { runWakes } : {}),
      ...(options.flashback ? { flashback: options.flashback } : {}),
      ...(options.proactive ? { proactive: options.proactive } : {}),
      ...(options.taskProgress ? { taskProgress: options.taskProgress } : {}),
      ...(options.replyRhythm ? { replyRhythm: options.replyRhythm } : {}),
      ...(stateBackend.kind === "teamhub"
        ? {
            roomReplyGuard: {
              readReplyStatus: async (contextKey, runId, signal) => {
                const status = await stateBackend.client.getRunReplyStatus(
                  contextKey,
                  runId,
                  signal,
                );
                return {
                  replied: status.replied,
                  ...(status.replied_inbox_ids
                    ? { repliedInboxIds: status.replied_inbox_ids }
                    : {}),
                };
              },
            },
          }
        : {}),
      ...(agentMemoryServices
        ? { agentMemory: agentMemoryServices.featureDeps }
        : {}),
      // Compaction drops detail from the native context; only a deployment
      // that keeps extracting memory may compact.
      ...(agentMemoryServices && options.agentMemoryMaintenance
        ? {
            contextRestart:
              stateBackend.kind === "teamhub"
                ? {
                    readSessionRevision: (ref) => sessionRevisions.read(ref),
                    persistState: async (
                      ref,
                      state,
                      expectedSessionRevision,
                    ) => {
                      const compactionState = toWireCompactionState(state);
                      await stateBackend.client.setContextCompactionState({
                        context_key: encodeExecutionContextRef(ref),
                        epoch: stateBackend.client.epoch,
                        ...(expectedSessionRevision !== undefined
                          ? {
                              expected_session_revision:
                                expectedSessionRevision,
                            }
                          : {}),
                        ...(compactionState
                          ? { compaction_state: compactionState }
                          : {}),
                      });
                      runtimeStateContextStore?.observeCompactionState(
                        ref,
                        state,
                      );
                    },
                  }
                : {},
          }
        : {}),
      userMemories,
      resolveUserMemory: async (agentId) =>
        (await options.identityResolver.resolveIdentity(agentId))
          .representedHuman?.memory,
    },
  });
  const contextViewContent = options.runnerGateway?.contextViewContent;
  const localBackend =
    options.runnerGateway && contextViewContent && options.localMcpRelay
      ? createLocalContextRuntimeBackend({
          gateway: options.runnerGateway,
          contextViewContent,
          mcpRelay: options.localMcpRelay,
          teamhubFiles: options.teamhubFiles,
        })
      : undefined;
  const runtimeActivator = createContextRuntimeActivator<LocalRuntimeSettings>({
    contextHost: options.contextHost,
    features,
    viewSessions: options.contextViewSessions,
    resolveBackend() {
      if (localBackend) return localBackend;
      throw new Error("Local Context Runtime services are unavailable");
    },
    ...(options.mcpContextResolver
      ? { mcpContextResolver: options.mcpContextResolver }
      : {}),
    agentResourcesResolver: options.agentResourcesResolver,
    logger: createAgentLogger({ component: "context-runtime" }),
  });
  const inspectHistory = createPersistedHistoryInspector(options.runnerGateway);
  const ghostStore =
    stateBackend.kind === "teamhub"
      ? createTeamHubGhostStore({
          client: stateBackend.client,
          listAgentIds: async () =>
            (await runtimeStateContextStore!.list()).map(
              (context) => context.ref.agentId,
            ),
          parseRuntime: parseRuntimeSettings,
        })
      : stateBackend.ghostStore;
  const contextStore =
    stateBackend.kind === "teamhub"
      ? runtimeStateContextStore!
      : stateBackend.contextStore;

  const agentManager = new ExecutorRegistry<LocalRuntimeSettings>({
    features,
    ...(runWakes
      ? {
          redeliverWake: (
            contextKey: string,
            kind: RunWakeKind,
            source?: "event" | "scan",
          ) => runWakes.wake(contextKey, kind, source),
        }
      : {}),
    identityResolver: options.identityResolver,
    ghostStore,
    contextStore,
    ...(stateBackend.kind === "teamhub"
      ? {
          inspectDetachedHistory: async ({ ref, runtime, options }) => {
            const result = await stateBackend.client.getSession(
              encodeExecutionContextRef(ref),
              options.signal,
            );
            const nativeSession =
              result.available && result.session
                ? readRuntimeSessionCheckpoint(result.session).nativeSession
                : null;
            if (!nativeSession) {
              return unavailableRuntimeHistory(
                runtime.placement.runtimeType,
                "Runtime session is unavailable",
              );
            }
            try {
              return await inspectHistory({
                ref,
                runtime,
                session: nativeSession,
                options,
              });
            } catch (error) {
              if (options.signal?.aborted) throw error;
              if (error instanceof ProviderSessionInspectionError) {
                return unavailableRuntimeHistory(
                  runtime.placement.runtimeType,
                  error.message,
                  error.status,
                );
              }
              throw error;
            }
          },
        }
      : {}),
    restoreRecovery: {
      isRecoverable: isRecoverableContextRestoreFailure,
      shouldSuspend: shouldSuspendContextRestoreFailure,
      maxRetryAttempts: resolveContextRestoreMaxRetryAttempts,
      retryCategory: resolveContextRestoreRetryCategory,
      canWakeOnRuntimeReady: ({ error }) => isLocalComputerOfflineError(error),
      retryDelayMs: resolveContextRestoreRetryDelayMs,
      exhaustedRunFailure: resolveContextRestoreExhaustedRunFailure,
      isRuntimeReady: (runtime) =>
        isLocalRuntimeExecutionReady(runtime, options.runnerGateway),
      readyScopeKey: (runtime) =>
        `${runtime.placement.computerId}\0${runtime.placement.runtimeType}`,
      computerScopeKey: (runtime) => runtime.placement.computerId,
    },
    shouldActivateOnRestore: async ({ ref }) =>
      stateBackend.kind === "teamhub"
        ? (
            await stateBackend.client.getWorkState(
              encodeExecutionContextRef(ref),
            )
          ).has_pending_work
        : true,
    restoreConcurrency: 10,
    parseRuntime: parseRuntimeSettings,
    executorServices: {
      activator: runtimeActivator,
      stateFactory: runtimeStateFactory,
      ...(options.runtimeStatusPublisher
        ? { statusPublisher: options.runtimeStatusPublisher }
        : {}),
      ...(options.waitingBackgroundIdleTimeoutMs === undefined
        ? {}
        : {
            waitingBackgroundIdleTimeoutMs:
              options.waitingBackgroundIdleTimeoutMs,
          }),
      inspectPersistedHistory: inspectHistory,
    },
    // Maintenance wakes a suspended Context only on a ready Computer whose
    // Runtime can compact its native session right now.
    ...(options.runnerGateway?.supportsSessionCompaction
      ? {
          canRunMaintenance: (runtime: Readonly<LocalRuntimeSettings>) =>
            options.runnerGateway!.supportsSessionCompaction!(
              runtime.placement.computerId,
              runtime.placement.runtimeType,
            ),
        }
      : {}),
    // New Room preparation retains a fully authorized Runtime. Unused prepared
    // Contexts use the Manager's bounded idle policy.
    presencePreparation: {
      allows: (target) =>
        allowsPresencePreparation(target, options.runnerGateway),
    },
    shouldPrepareContext: ({ ref, runtime }) =>
      ref.kind === "meta" &&
      runtimeStateContextStore?.isUnusedContext(ref) === true &&
      supportsRoomContextPreparation(runtime, options.runnerGateway),
  });
  // Bind the late host and start shared Memory maintenance. Before this call
  // the featureDeps wake closure fails loudly; after close() it resolves
  // quietly, so a Context terminal during shutdown never observes a TDZ.
  agentMemoryServices?.start(agentManager);
  let unsubscribeLocalComputerReady =
    options.runnerGateway?.subscribeLocalComputerReady?.(
      (computerId, readyRuntimeTypes) => {
        const readySet = readyRuntimeTypes
          ? new Set(readyRuntimeTypes)
          : undefined;
        agentManager.wakeDeferredContextRestores(
          ({ runtime }) =>
            runtime.placement.computerId === computerId &&
            (readySet !== undefined
              ? readySet.has(runtime.placement.runtimeType)
              : isLocalRuntimeExecutionReady(runtime, options.runnerGateway)),
          readyRuntimeTypes !== undefined
            ? readyRuntimeTypes.map(
                (runtimeType) => `${computerId}\0${runtimeType}`,
              )
            : [computerId],
        );
      },
    );
  runWakes?.start();
  return {
    agentManager,
    closeRuntimeHosts: async () => {
      runWakes?.close();
      // Shared Memory maintenance drains in-flight work before the runtime
      // lifecycle bindings come down; a terminal forwarded during close still
      // resolves through the stopped-wake semantics.
      await agentMemoryServices?.close();
      unsubscribeLocalComputerReady?.();
      unsubscribeLocalComputerReady = undefined;
      sessionRevisions.clear();
    },
    refreshRuntimeContext,
    prepareRuntimeContextForPresence: (contextKey, prepareOptions) => {
      const store = runtimeStateContextStore;
      if (!store) return;
      agentManager.prepareContextForPresence(
        decodeExecutionContextKey(contextKey),
        () => store.claimByKey(contextKey, true, "ensure"),
        prepareOptions,
      );
    },
    restoreRecentlyUsedRuntimeContexts: (signal) => {
      const store = runtimeStateContextStore;
      if (!store || stateBackend.kind !== "teamhub") return Promise.resolve();
      const client = stateBackend.client;
      const gateway = options.runnerGateway;
      return restoreRecentlyUsedContexts({
        listRecentlyUsed: (signal) => client.listRecentlyUsedContexts(signal),
        restore: (ref) =>
          agentManager.restoreContextAfterRestart(
            ref,
            () =>
              store.claimByKey(encodeExecutionContextRef(ref), true, "ensure"),
            (runtime) => isLocalRuntimeExecutionReady(runtime, gateway),
          ),
        admit: async (ref) => {
          const runtime = (await ghostStore.get(ref.agentId))?.runtime;
          if (!runtime || !gateway) return { status: "ineligible" };
          if (isLocalRuntimeExecutionReady(runtime, gateway)) {
            return {
              status: "eligible",
              computerId: runtime.placement.computerId,
            };
          }
          return {
            status: "offline",
            computerId: runtime.placement.computerId,
            reason: gateway.isLocalComputerExecutionReady(
              runtime.placement.computerId,
            )
              ? "runtime_unavailable"
              : "computer_offline",
          };
        },
        isRecoverableFailure: (error) =>
          isRecoverableContextRestoreFailure({ error }),
        isRuntimeUnavailableFailure: isRestartRestoreRuntimeUnavailableFailure,
        isIneligibleFailure: isIneligibleRestartRestoreFailure,
        subscribeLocalComputerReady: (listener) =>
          gateway?.subscribeLocalComputerReady?.(listener) ?? (() => {}),
        logger: createAgentLogger({ component: "agent-manager" }),
        signal,
      });
    },
    refreshRuntimeState: async (retryKeys) => {
      if (!runtimeStateContextStore) return [];
      const { refreshed, failedKeys } =
        await runtimeStateContextStore.refreshAvailableContexts(retryKeys);
      for (const record of refreshed) {
        agentManager.scheduleContextPreparation(record.ref);
      }
      return failedKeys;
    },
    startRuntimeState: async (signal) => {
      const startup = await runtimeStateContextStore?.start(signal);
      if (!startup) return;
      createAgentLogger({ component: "runtime-state" }).log(
        "info",
        "contexts.reconciled",
        { ...startup.reconciliation },
      );
      // Queued work of the previous epoch is taken up like a fresh hint.
      for (const contextKey of startup.waitingContextKeys)
        runWakes?.wake(contextKey, "queued");
    },
    ...(runWakes ? { runWakes } : {}),
    ...(agentMemoryServices
      ? {
          agentMemoryTurnGuard: agentMemoryServices.memoryTurnGuard,
          tidyAgentMemory: (agentId: string) =>
            agentMemoryServices.tidy(agentId),
        }
      : {}),
  };
};
