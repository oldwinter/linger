import {
  RunPreparation,
  type PrepareNextRun,
  type ActiveRunObserver,
} from "./run-preparation.js";
import { randomUUID } from "node:crypto";
import { QueuePositionUpdates } from "./queue-position-updates.js";
import {
  activeRunSession,
  automationStartSpecOverrides,
  cloneInputs,
  deferred,
  errorMessage,
  isRecoverableSessionFailure,
  isRetryableLoopFailure,
  isSilentResultsMode,
  resolveAutomationSessionState,
  runtimeSessionIdentity,
  sessionToPersistOnFinish,
  shouldPersistRuntimeSession,
  shouldPersistSessionReplacement,
  type AutomationResultsToMode,
} from "./run-loop-automation.js";
import type { AgentLogger } from "../observability/agent-log.js";
import {
  classifiedRunFailure,
  runFailure,
} from "./run-failure-classification.js";
import { formatStructuredErrorDetail } from "../runner-gateway/remote-run-failure.js";
import {
  mergeRunWorktreeSummary,
  type PreviousRuntimeSession,
  type PreStartStatus,
  type RunEvent,
  type RunWorktreeSummary,
  RuntimeExecutionError,
  succeededRunResult,
  type AgentInput,
  type AgentProvider,
  type AgentRun,
  type GoalState,
  type ProviderCompactOptions,
  type ProviderRunContext,
  type RunResult,
  type RuntimeDirectives,
  type RuntimeExecutionFailure,
  type RuntimeSession,
  ProviderRunAdmissionUnavailableError,
  ProviderRunCleanupError,
  ProviderRunYieldedError,
  ProviderRunInterruptedError,
  ProviderRunStartError,
  requireRuntimeSessionThreadId,
  runtimeSessionAwaitsFirstRun,
  runtimeSessionStartsFresh,
} from "./provider.js";
import type { ExecutionContextRef, TaskSkill } from "./context-ref.js";
import { renderTaskSkillReminder } from "../prompt/environment-knowledge.js";
import type { RunStopHookEvaluation } from "../agent-features/compose.js";
import type {
  PrepareInputContext,
  RunInputDiscardedOutcome,
  RunStopHookInput,
} from "../agent-features/contracts.js";
import {
  awaitedReplyInboxIds,
  awaitsReply,
  ReplyDelivery,
  stopHookInput,
} from "./reply-delivery.js";
import {
  attemptEmptyTurnRecovery,
  createEmptyTurnState,
  emptyTurnStartSpec,
  observeToolActivity,
  requiresMetaReplyDeliveryCheck,
  selectStopHook,
  type EmptyTurnState,
} from "./empty-turn-recovery.js";
import type {
  ProfileUpdate,
  ContextRuntimeStatePort,
  LocalRunTerminal,
  SessionRecoveryReason,
} from "./context-runtime-state.js";
import type {
  Message,
  NonEmptyReadonlyArray,
  LocalTurnTerminal,
  RuntimeInputProvenance,
  ToolRunContext,
} from "./types.js";
import { setTimeout as delay } from "node:timers/promises";
import type {
  RuntimeStatusPublisher,
  RuntimeStatusSession,
  RuntimeStatusUpdate,
} from "./runtime-status.js";
import {
  DEFAULT_MID_TURN_USAGE_THROTTLE_MS,
  normalizeLocalRuntimeType,
  RunTimeline,
  shouldCheckMidTurnUsage,
} from "./run-timeline.js";
export { DEFAULT_MID_TURN_USAGE_THROTTLE_MS, RunTimeline };
import type { RecentContextMessages } from "../prompt/inbox-notification.js";
import {
  buildRunReminder,
  finishShutdownInterruptedRun,
  logRecoverySessionReplacement,
  type RunRecoveryContext,
} from "../restart-resume/recovery-prompt.js";
import { runPriorities, RunPriority } from "../../model-tasks.js";
import { allowsSteerDelivery, runKind } from "./run-kind.js";
import { TeamHubRuntimeStateError } from "./teamhub-runtime-state-client.js";
import {
  DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
  resolveWaitingBackgroundIdleTimeoutMs,
  WaitingBackgroundWatchdog,
  type WaitingBackgroundTimeoutSnapshot,
} from "./waiting-background-watchdog.js";
import {
  batchHasCancelGoal,
  matchesMessageComputer,
  isGoalModeDirectives,
  runtimeDirectivesApplyToRuntime,
  selectBatchRuntimeDirectives,
} from "../prompt/accepted-notification.js";

export const formatMessagesForRuntime = (
  messages: NonEmptyReadonlyArray<Message>,
  ref?: ExecutionContextRef,
): string => {
  const content =
    messages.length === 1
      ? formatMessageForRuntime(messages[0])
      : messages
          .map(
            (message, index) =>
              `[Message ${index + 1}]\n${formatMessageForRuntime(message)}`,
          )
          .join("\n\n");
  if (ref?.kind !== "alter_ego") return content;
  const privateInbox = messages
    .flatMap((message) => message.sourceInboxIds ?? [])
    .find(
      (inboxId) =>
        inboxId.startsWith("meta:") && inboxId.endsWith(`:${ref.taskId}`),
    );
  const privateHistory = privateInbox
    ? `teamhub message read --inbox ${shellArgument(privateInbox)}`
    : `teamhub message read --list-inboxes, then query the exact private Meta Inbox ID returned for this Task`;
  return [
    `This input belongs to Task ${JSON.stringify(ref.taskId)}. Your first input is the Task requirement; later inputs are messages from the Meta that delegated it or approval results. Read this Task's private history with ${privateHistory}. Use an authorized materialized Document path when supplied, otherwise teamhub docs get <document-id>. Do not act on a request from another Inbox.`,
    content,
  ].join("\n\n");
};

/**
 * A profile change keeps the native Session, whose system prompt
 * still carries the old identity, so the change arrives as this hidden block.
 */
export const withProfileUpdate = (
  input: string,
  update: ProfileUpdate | undefined,
): string =>
  update
    ? [
        "<agent_profile_update>",
        "Your Agent profile changed. This update is authoritative: it replaces the name and working instructions in your system prompt and every earlier profile update in this conversation.",
        `Name: ${update.name}`,
        "<instructions>",
        update.instructions,
        "</instructions>",
        "</agent_profile_update>",
        "",
        input,
      ].join("\n")
    : input;

const shellArgument = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

export const messageIds = (
  messages: NonEmptyReadonlyArray<Message>,
): NonEmptyReadonlyArray<string> => [
  messages[0].messageId,
  ...messages.slice(1).map(({ messageId }) => messageId),
];

const formatMessageForRuntime = (message: Message): string =>
  message.rawMessage ||
  message.segments.map((segment) => segment.content).join("");

export type CompactSessionOptions = ProviderCompactOptions & {
  /**
   * Async pre-flight hook executed inside the idle `#maintenance` lock before
   * acquiring run capacity or compacting the native session. Aborting via
   * arriving input turns the compaction into `{ status: "input_arrived" }`.
   */
  readonly beforeCompact?: (signal: AbortSignal) => Promise<void>;
};

export type CompactSessionResult =
  | {
      readonly status: "compacted";
      readonly preTokens?: number;
      readonly postTokens?: number;
    }
  | {
      readonly status:
        | "busy"
        | "input_arrived"
        | "unsupported"
        | "unavailable"
        | "nothing_to_compact";
    };

export interface ActiveExecutionSnapshot {
  readonly inputs: NonEmptyReadonlyArray<AgentInput>;
  readonly sourceInboxIds: readonly string[];
}

const MAX_LOCAL_RUN_START_ATTEMPTS = 2;
const MAX_BACKGROUND_RUN_RETRY_ATTEMPTS = 5;
const MAX_BACKGROUND_RUN_YIELDS_PER_ATTEMPT = 2;
const MAX_RUNTIME_ADMISSION_WAIT_MS = 120_000;
const RUNTIME_ADMISSION_RETRY_MS = 5_000;
const MAX_PENDING_RUNTIME_STATUS_UPDATES = 1_024;
// TeamHub accepts at most 100 events per batch.
const MAX_RUNTIME_STATUS_BATCH = 50;

const LOCAL_RUN_LOOP_RETRY_BASE_MS = 1_000;
const LOCAL_RUN_LOOP_RETRY_MAX_MS = 10_000;

const isBackgroundRunKind = (kind: LocalRunExecution["kind"]): boolean =>
  kind === "routine" || kind === "proactive";

interface ActiveExecution {
  readonly executionAttemptCount: number;
  readonly executionEpoch: ProviderRunContext["executionEpoch"];
  readonly controller: AbortController;
  readonly inputs: AgentInput[];
  readonly run: AgentRun;
  readonly runId: string;
  readonly sourceInboxIds: Set<string>;
  readonly steerOperations: Set<Promise<void>>;
  readonly replyDelivery: ReplyDelivery;
  readonly observedMessages: Message[];
  readonly stopHook: { replyConfirmed: boolean; blocked: boolean };
  readonly onSoftCancelGoal: () => Promise<void>;
  acceptingSteers: boolean;
}

interface ActiveRunIntent {
  readonly controller: AbortController;
  readonly finished: Promise<void>;
  readonly providerReady: Promise<ActiveExecution | null>;
  readonly rejectFinished: (reason: unknown) => void;
  readonly resolveFinished: () => void;
  readonly resolveProviderReady: (execution: ActiveExecution | null) => void;
  readonly runId: string;
  readonly kind: ReturnType<typeof runKind>;
  readonly sourceInboxIds: ReadonlySet<string>;
  /** Rises to the most urgent input steered into this Run. */
  readonly priority: RunPriority;
  /** Aborted when a chat takes the place of this Run before it reaches its
   * Runtime; the Provider then gives the place back. Replaced once a segment
   * activates so a later yield does not inherit a lost preemption race. */
  preemption: AbortController;
  /** The chat steers that preempted this Run, settled before it requeues. */
  readonly preemptingSteers: Set<Promise<void>>;
  /** The next activation of this Run, null once it can no longer start. */
  readonly nextActivation: () => Promise<ActiveExecution | null>;
  readonly resolveActivation: (execution: ActiveExecution | null) => void;
}

interface StartupActivity {
  readonly id: string;
  readonly title: "model_retry" | "context_compaction";
}

/** One claimed Local Run while the Run loop executes it. */
interface LocalRunExecution {
  readonly runId: string;
  readonly attemptCount: number;
  readonly messages: NonEmptyReadonlyArray<Message>;
  readonly intent: ActiveRunIntent;
  readonly controller: AbortController;
  readonly startedAt: number;
  readonly startedAtMonotonic: number;
  readonly provenance: RuntimeInputProvenance;
  /** Initial-input provenance only, matching TeamHub OpenRuntimeStatus initial_source_ids validation even when cross-inbox steers are replayed on recovery. */
  readonly statusProvenance: RuntimeInputProvenance;
  readonly initialMessageIds: ReadonlySet<string>;
  readonly kind: ReturnType<typeof runKind>;
  readonly hasNonBackgroundPriorInput: boolean;
  readonly resumesAttempt: boolean;
  readonly runContext: ProviderRunContext;
  readonly initializesRuntimeSession: boolean;
  readonly preparationFailure: { readonly error: unknown } | undefined;
  readonly acceptedAtMonotonicMs: number | undefined;
  readonly inputReceivedAtMs: number | undefined;
  readonly claimMs: number | undefined;
  readonly cancellationLookupMs: number | undefined;
  readonly continuesContext: boolean | undefined;
  readonly recentMessages: RecentContextMessages | undefined;
  readonly profileUpdate: ProfileUpdate | undefined;
  readonly reasoningEffortOverride: string | undefined;
  readonly modelOverride: string | undefined;
  readonly freshSession: boolean;
  readonly resultsToMode: AutomationResultsToMode;
  readonly ephemeralSession?: RuntimeSession;
  readonly recoveryContext: RunRecoveryContext | undefined;
  readonly startedFreshSession: boolean;
  readonly priorAttemptInterrupted: boolean;
  hadPriorProgress: boolean;
  /** True once this execution accumulated native session progress beyond a single failing initial turn (tool/file activity). */
  hadSessionProgress: boolean;
  run: AgentRun | null;
  runtimeStatus: RuntimeStatusSession | null;
  runtimeStatusOpening: Promise<RuntimeStatusSession | null> | null;
  preStartStatusPublish: Promise<void> | null;
  preStartStatusActive: boolean;
  startupActivity?: StartupActivity;
  runTimeline?: RunTimeline;
  unresolvedStartupCompaction?: {
    readonly id: string;
    readonly cleanStream: boolean;
  };
  runtimeStatusEvents: Promise<void> | null;
  removeAbortListener: (() => void) | undefined;
  upstreamCanceled: boolean;
  providerStarted: boolean;
  providerSucceeded: boolean;
  yieldCount: number;
  inputPrepared: boolean;
  providerStartAttempted: boolean;
  definitelyNotStarted: boolean;
  terminalReported: boolean;
  readonly observedMessages: Message[];
  readonly stopHook: { replyConfirmed: boolean; blocked: boolean };
  readonly emptyTurn: EmptyTurnState;
  runtimeDirectives?: RuntimeDirectives;
  goalState?: GoalState;
  goalStateActivePublished?: boolean;
  worktreeSummary?: RunWorktreeSummary;
}

export class RunLoop {
  readonly #logger: AgentLogger;
  readonly #executionContextRef: ExecutionContextRef | undefined;
  readonly #taskSkillReminder: string | undefined;
  readonly #preparation: RunPreparation;
  readonly #onActivityChanged: (() => void) | undefined;
  readonly #activationFinishedAtMs: (() => number | undefined) | undefined;
  readonly #onRunTerminal:
    | ((
        runId: string,
        terminal: LocalTurnTerminal,
        contextTokens?: number,
      ) => void)
    | undefined;
  readonly #computerId: string | undefined;
  readonly #provider: AgentProvider;
  readonly #runtimeType: RuntimeExecutionFailure["runtime_type"] | undefined;
  readonly #runtimeSession: RuntimeSession;
  readonly #beforeStartRun?: (runId: string) => Promise<void>;
  readonly #runtimeStatusPublisher: RuntimeStatusPublisher | undefined;
  readonly #waitingBackgroundIdleTimeoutMs: number;
  readonly #state: ContextRuntimeStatePort;
  readonly #prepareInput: (
    message: Message,
    context?: PrepareInputContext,
  ) => Message;
  readonly #onRunInputDiscarded:
    | ((
        runId: string,
        messageIds: readonly string[],
        outcome?: RunInputDiscardedOutcome,
      ) => void)
    | undefined;
  readonly #onRunEvent: (event: RunEvent) => readonly RuntimeStatusUpdate[];
  readonly #onRunBeforeStop:
    | ((
        input: RunStopHookInput,
        signal: AbortSignal,
      ) => Promise<RunStopHookEvaluation>)
    | undefined;
  readonly #onRunClaimed:
    | ((runId: string, messages: NonEmptyReadonlyArray<Message>) => void)
    | undefined;
  readonly #onWorkStateRefreshed: (() => void) | undefined;
  readonly #canRecoverSession:
    | ((
        runId: string,
        reason: SessionRecoveryReason,
        hadPriorProgress: boolean,
      ) => boolean)
    | undefined;
  readonly #consumePartialWorkRecovery:
    | ((runId: string) => boolean)
    | undefined;
  readonly #peekRecoveredSteerMessages:
    | ((runId: string) => readonly Message[] | undefined)
    | undefined;
  readonly #clearRecoveredSteerMessages: ((runId: string) => void) | undefined;
  readonly #onSessionRecoveryFailed: ((runId: string) => void) | undefined;
  readonly #onBeforeSessionClear: (() => Promise<void>) | undefined;
  readonly #onSessionRecoveryRequested:
    | ((
        runId: string,
        reason: SessionRecoveryReason,
        hadPriorProgress: boolean,
        recoveredSteerMessages?: readonly Message[],
      ) => void)
    | undefined;
  readonly #recoveryAbortErrors = new Map<string, unknown>();
  #firstSessionRun: boolean;
  #previousSession: PreviousRuntimeSession | undefined;
  #activeExecution: ActiveExecution | null = null;
  #activeRunIntent: ActiveRunIntent | null = null;
  #activeOperations = 0;
  #drainRequested = false;
  #executionPromise: Promise<void> | null = null;
  #executionFailure: { error: unknown } | null = null;
  #loopRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #loopRetryAttempt = 0;
  #workStateRefreshRequested = false;
  readonly #pendingCancellationRunIds = new Set<string>();
  readonly #steerOperations = new Set<Promise<void>>();
  #trustedSteerTail: Promise<void> = Promise.resolve();
  #stopRequested = false;
  /** Why active Runs stop; the first stop decides whether they resume. */
  #stopError: LocalRunStoppedError | undefined;
  /** Runs this process requeued because their start definitely did not
   * happen; their next attempt is not a resumption. */
  readonly #unstartedRequeues = new Set<string>();
  readonly #openedRuntimeStatusSessions = new Map<
    string,
    Promise<RuntimeStatusSession | null>
  >();
  readonly #preStartStatusRunIds = new Set<string>();
  readonly #pendingPreStartStatusSessions = new Map<
    string,
    Promise<RuntimeStatusSession | null>
  >();
  #terminalRecoveryStop = new AbortController();
  #capacityWait = new AbortController();
  #retiredPreparationFailure: { readonly error: unknown } | undefined;
  // Native session compaction; no Run is claimed until it settles.
  #maintenance: AbortController | null = null;

  constructor(options: {
    readonly logger: AgentLogger;
    readonly executionContextRef?: ExecutionContextRef;
    readonly taskSkills?: readonly TaskSkill[];
    readonly provider: AgentProvider;
    /** The activated Runtime, which a public Run failure names. */
    readonly runtimeName?: string;
    readonly computerId?: string;
    readonly runtimeSession: RuntimeSession;
    readonly newSession?: boolean;
    readonly previousSession?: PreviousRuntimeSession;
    readonly prepareNextRun?: PrepareNextRun;
    readonly beforeStartRun?: (runId: string) => Promise<void>;
    readonly runtimeStatusPublisher?: RuntimeStatusPublisher;
    readonly waitingBackgroundIdleTimeoutMs?: number;
    readonly preOpenedStatusSession?: {
      readonly runId: string;
      readonly session:
        | RuntimeStatusSession
        | Promise<RuntimeStatusSession | null>;
    };
    readonly state: ContextRuntimeStatePort;
    readonly onActiveRunContextChanged?: ActiveRunObserver;
    readonly onActivityChanged?: () => void;
    /** Wall-clock time this Context's latest activation finished. */
    readonly activationFinishedAtMs?: () => number | undefined;
    readonly onRunTerminal?: (
      runId: string,
      terminal: LocalTurnTerminal,
      contextTokens?: number,
    ) => void;
    /** Composed Context-feature input contributions. Required. */
    readonly prepareInput: (
      message: Message,
      context?: PrepareInputContext,
    ) => Message;
    /** Notifies features when prepared inputs were discarded before provider delivery or abandoned/steered with an uncertain outcome. */
    readonly onRunInputDiscarded?: (
      runId: string,
      messageIds: readonly string[],
      outcome?: RunInputDiscardedOutcome,
    ) => void;
    /** Composed per-event status projections. Required. */
    readonly onRunEvent: (event: RunEvent) => readonly RuntimeStatusUpdate[];
    /** Composed Runtime stop hooks evaluated before a turn finishes. */
    readonly onRunBeforeStop?: (
      input: RunStopHookInput,
      signal: AbortSignal,
    ) => Promise<RunStopHookEvaluation>;
    /** Observes the inputs of each claimed Run, before it executes. */
    readonly onRunClaimed?: (
      runId: string,
      messages: NonEmptyReadonlyArray<Message>,
    ) => void;
    /** Runs after each work-state read, for example to take up steers. */
    readonly onWorkStateRefreshed?: () => void;
    /** Reports whether this Run may trigger an automatic session restart. */
    readonly canRecoverSession?: (
      runId: string,
      reason: SessionRecoveryReason,
      hadPriorProgress: boolean,
    ) => boolean;
    /** Reports and clears whether an earlier recovered attempt of this Run already ran steps. */
    readonly consumePartialWorkRecovery?: (runId: string) => boolean;
    /** Returns confirmed applied steer messages preserved across a fresh-session recovery without discarding them until the recovered Run actually activates on its provider. */
    readonly peekRecoveredSteerMessages?: (
      runId: string,
    ) => readonly Message[] | undefined;
    /** Clears preserved recovered steer messages once the recovered Run has been admitted to its provider. */
    readonly clearRecoveredSteerMessages?: (runId: string) => void;
    /** Marks a Run whose session clear failed so the next claim terminates cleanly. */
    readonly onSessionRecoveryFailed?: (runId: string) => void;
    /** Flushes pending session-scoped writes before clearing the native Runtime Session. */
    readonly onBeforeSessionClear?: () => Promise<void>;
    /** Requests runtime reactivation in a fresh native session after requeue and session clear. */
    readonly onSessionRecoveryRequested?: (
      runId: string,
      reason: SessionRecoveryReason,
      hadPriorProgress: boolean,
      recoveredSteerMessages?: readonly Message[],
    ) => void;
  }) {
    this.#logger = options.logger;
    this.#executionContextRef = options.executionContextRef;
    if (
      options.executionContextRef?.kind === "alter_ego" &&
      options.taskSkills?.length
    ) {
      this.#taskSkillReminder = renderTaskSkillReminder(options.taskSkills);
    }
    this.#preparation = new RunPreparation(options);
    this.#onActivityChanged = options.onActivityChanged;
    this.#activationFinishedAtMs = options.activationFinishedAtMs;
    this.#onRunTerminal = options.onRunTerminal;
    this.#computerId = options.computerId;
    this.#provider = options.provider;
    this.#runtimeType = normalizeLocalRuntimeType(options.runtimeName);
    this.#runtimeSession = options.runtimeSession;
    this.#firstSessionRun = Boolean(
      options.newSession || runtimeSessionStartsFresh(options.runtimeSession),
    );
    this.#previousSession = options.previousSession;
    this.#beforeStartRun = options.beforeStartRun;
    this.#runtimeStatusPublisher = options.runtimeStatusPublisher;
    this.#waitingBackgroundIdleTimeoutMs =
      options.waitingBackgroundIdleTimeoutMs ??
      DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS;
    if (options.preOpenedStatusSession) {
      const { runId, session } = options.preOpenedStatusSession;
      const opening: Promise<RuntimeStatusSession | null> = Promise.resolve(
        session,
      )
        .catch(() => null)
        .then((resolved) => {
          if (!resolved) {
            if (this.#openedRuntimeStatusSessions.get(runId) === opening) {
              this.#openedRuntimeStatusSessions.delete(runId);
            }
            if (this.#pendingPreStartStatusSessions.get(runId) === opening) {
              this.#pendingPreStartStatusSessions.delete(runId);
            }
            this.#preStartStatusRunIds.delete(runId);
          }
          return resolved;
        });
      this.#openedRuntimeStatusSessions.set(runId, opening);
      this.#preStartStatusRunIds.add(runId);
      this.#pendingPreStartStatusSessions.set(runId, opening);
    }
    this.#state = options.state;
    this.#prepareInput = options.prepareInput;
    this.#onRunInputDiscarded = options.onRunInputDiscarded;
    this.#onRunEvent = options.onRunEvent;
    this.#onRunBeforeStop = options.onRunBeforeStop;
    this.#onRunClaimed = options.onRunClaimed;
    this.#onWorkStateRefreshed = options.onWorkStateRefreshed;
    this.#canRecoverSession = options.canRecoverSession;
    this.#consumePartialWorkRecovery = options.consumePartialWorkRecovery;
    this.#peekRecoveredSteerMessages = options.peekRecoveredSteerMessages;
    this.#clearRecoveredSteerMessages = options.clearRecoveredSteerMessages;
    this.#onSessionRecoveryFailed = options.onSessionRecoveryFailed;
    this.#onBeforeSessionClear = options.onBeforeSessionClear;
    this.#onSessionRecoveryRequested = options.onSessionRecoveryRequested;
  }

  get activeOperations(): number {
    return this.#activeOperations;
  }

  /**
   * Compacts the idle native session. Run claiming waits until it settles,
   * and new work aborts it: interrupted native compaction leaves history
   * unchanged, so the user's input never waits for maintenance. It is not an
   * active operation, so the executor keeps reporting idle and Inbox reception
   * admits input immediately. Like a Run it reserves its Context.
   */
  async compactSession(
    options: CompactSessionOptions,
  ): Promise<CompactSessionResult> {
    if (!this.#provider.compactSession) return { status: "unsupported" };
    if (runtimeSessionAwaitsFirstRun(this.#runtimeSession))
      return { status: "nothing_to_compact" };
    if (
      this.#maintenance ||
      this.#drainRequested ||
      this.#activeOperations > 0 ||
      this.#state.hasPendingWork()
    )
      return { status: "busy" };
    const controller = new AbortController();
    const signal = AbortSignal.any([options.signal, controller.signal]);
    this.#maintenance = controller;
    let releaseCapacity: (() => void) | undefined;
    try {
      // A work-state refresh may still be running; with maintenance set it
      // returns before claiming anything.
      await this.#executionPromise?.catch(() => undefined);
      if (controller.signal.aborted) return { status: "input_arrived" };
      await options.beforeCompact?.(signal);
      if (controller.signal.aborted) return { status: "input_arrived" };
      releaseCapacity = await this.#provider.acquireRunCapacity?.(signal);
      // Capacity acquisition may have yielded to an arriving message.
      if (controller.signal.aborted || this.#state.hasPendingWork())
        return { status: "input_arrived" };
      const result = await this.#provider.compactSession(this.#runtimeSession, {
        ...options,
        signal,
      });
      if (result.status !== "compacted") return result;
      this.#state.onSessionCompacted?.();
      await this.#commitDurably(() =>
        this.#state.setRuntimeSession(this.#runtimeSession),
      );
      return result;
    } catch (error) {
      if (controller.signal.aborted) return { status: "input_arrived" };
      throw error;
    } finally {
      releaseCapacity?.();
      this.#maintenance = null;
      if (this.#workStateRefreshRequested || this.#state.hasQueuedRuns())
        this.#ensureRunning();
    }
  }

  async respondToHumanInteraction(
    response: NonNullable<Message["runtimeResponses"]>[number],
  ): Promise<void> {
    const intent = this.#activeRunIntent;
    const active =
      this.#activeExecution ??
      (intent?.runId === response.execution_run_ref
        ? await intent.providerReady
        : null);
    if (!active || active.runId !== response.execution_run_ref) return;
    if (!active.run.respond)
      throw new Error(
        "Active Runtime cannot receive its native interaction response",
      );
    await active.run.respond(
      response.operation_id,
      response.request_id,
      response.payload,
    );
  }

  activeExecutionSnapshot(): ActiveExecutionSnapshot | null {
    const execution = this.#activeExecution;
    if (!execution) return null;
    return {
      inputs: cloneInputs(execution.inputs),
      sourceInboxIds: Object.freeze([...execution.sourceInboxIds]),
    };
  }

  activeSourceInboxIds(): readonly string[] | null {
    const sourceInboxIds =
      this.#activeExecution?.sourceInboxIds ??
      this.#activeRunIntent?.sourceInboxIds;
    return sourceInboxIds ? Object.freeze([...sourceInboxIds]) : null;
  }

  activeRunId(): string | null {
    return this.#activeExecution?.runId ?? this.#activeRunIntent?.runId ?? null;
  }

  start(options: { readonly workStateAlreadyFresh?: boolean } = {}): void {
    if (
      this.#drainRequested &&
      (this.#executionPromise || this.#steerOperations.size > 0)
    ) {
      throw new Error(
        "Local Run execution cannot start while drain is pending",
      );
    }
    this.#drainRequested = false;
    this.#cancelLoopRetry();
    this.#capacityWait = new AbortController();
    this.#stopRequested = false;
    this.#stopError = undefined;
    if (this.#terminalRecoveryStop.signal.aborted)
      this.#terminalRecoveryStop = new AbortController();
    // Activation has just refreshed durable work state. Preserve a refresh
    // already requested by a notification racing with that read, but do not
    // immediately repeat the same TeamHub request on the normal cold path.
    if (!options.workStateAlreadyFresh) this.#workStateRefreshRequested = true;
    this.#ensureRunning();
    this.#notifyActivityChanged();
  }

  /**
   * Wakes the loop for new durable work. A caller whose committed command
   * already recorded the queued Run in Runtime State passes
   * `workStateAlreadyFresh`, so the loop claims without another read.
   */
  notifyWorkAvailable(
    options: { readonly workStateAlreadyFresh?: boolean } = {},
  ): void {
    if (!options.workStateAlreadyFresh) this.#workStateRefreshRequested = true;
    this.#maintenance?.abort();
    this.#cancelLoopRetry();
    this.#ensureRunning();
    this.#notifyActivityChanged();
  }

  async requestCancellation(
    runId: string,
  ): Promise<
    "cancel_requested" | "canceled" | "already_terminal" | "not_found"
  > {
    const status = await this.#state.cancelLocalRun(runId);
    const active = this.#activeRunIntent;
    if (
      status === "cancel_requested" ||
      (status === "already_terminal" && active?.runId === runId)
    ) {
      this.#pendingCancellationRunIds.add(runId);
      if (active?.runId === runId && !active.controller.signal.aborted) {
        active.controller.abort(new LocalRunCancellationRequestedError());
      }
    }
    if (
      (status === "canceled" || status === "already_terminal") &&
      active?.runId !== runId
    ) {
      this.#unstartedRequeues.delete(runId);
      this.#preparation.settle(runId);
      this.#openedRuntimeStatusSessions.delete(runId);
      this.#preStartStatusRunIds.delete(runId);
      this.#pendingPreStartStatusSessions.delete(runId);
      this.#recoveryAbortErrors.delete(runId);
      this.#pendingCancellationRunIds.delete(runId);
    }
    if (status === "canceled" && !this.#state.hasQueuedRuns())
      this.#capacityWait.abort();
    this.#notifyActivityChanged();
    return status;
  }

  async steer(
    groupId: string,
    messages: NonEmptyReadonlyArray<Message>,
    stopSignal: AbortSignal,
    expectedSourceInboxId?: string,
  ): Promise<void> {
    const intent = this.#activeRunIntent;
    // Provider steering carries text only. A command needs a new run.start
    // so its structured arguments and goal lifecycle survive delivery.
    const steerAllowed =
      matchesMessageComputer(messages, this.#computerId) &&
      allowsSteerDelivery(messages) &&
      !runtimeDirectivesApplyToRuntime(
        selectBatchRuntimeDirectives(messages),
        this.#runtimeType,
      );
    // A chat with explicit steer does not wait for a Meta Run that has not
    // reached its Runtime, first or after a yield: the Run goes back to the
    // queue and the chat is claimed first. A queued conversation message never
    // preempts or raises the active Run's priority.
    // Capture nextActivation synchronously before queuing on #trustedSteerTail
    // so an activation completing before apply() still resolves to it.
    const preempt =
      intent !== null &&
      steerAllowed &&
      this.#isMetaChat(messages) &&
      expectedSourceInboxId !== undefined &&
      intent.priority.value > runPriorities.chat &&
      !this.#activeExecution?.acceptingSteers
        ? { intent, nextActivation: intent.nextActivation() }
        : undefined;
    if (preempt) {
      preempt.intent.preemption.abort(new LocalRunPreemptedError());
    } else if (
      steerAllowed &&
      (expectedSourceInboxId === undefined ||
        intent?.sourceInboxIds.has(expectedSourceInboxId))
    ) {
      // Raised before the steer waits for the Provider, so a Run still
      // waiting for its place waits as what the steer needs.
      intent?.priority.raise(
        runPriorities[runKind(this.#executionContextRef, messages)],
      );
    }
    const apply = () =>
      steerAllowed
        ? this.#applySteer(
            groupId,
            messages,
            stopSignal,
            expectedSourceInboxId,
            preempt,
          )
        : this.#enqueueSteer(groupId, messages);
    const operation =
      expectedSourceInboxId === undefined
        ? apply()
        : this.#trustedSteerTail.catch(() => undefined).then(apply);
    if (expectedSourceInboxId !== undefined) {
      this.#trustedSteerTail = operation;
    }
    if (preempt) preempt.intent.preemptingSteers.add(operation);
    this.#steerOperations.add(operation);
    this.#activeOperations += 1;
    this.#notifyActivityChanged();
    try {
      await operation;
    } finally {
      this.#activeOperations -= 1;
      this.#steerOperations.delete(operation);
      this.#notifyActivityChanged();
    }
  }

  /** Messages a Human waits on in a Meta Context. */
  #isMetaChat(messages: readonly Message[]): boolean {
    return (
      this.#executionContextRef?.kind === "meta" &&
      runKind(this.#executionContextRef, messages) === "chat"
    );
  }

  /** Whether this Run still serves only background work without any non-background input or steer. */
  #isBackgroundOnly(execution: LocalRunExecution): boolean {
    return (
      !execution.hasNonBackgroundPriorInput &&
      isBackgroundRunKind(execution.kind) &&
      isBackgroundRunKind(
        runKind(this.#executionContextRef, execution.observedMessages),
      )
    );
  }

  /** Resumable shutdown delegates any recovery to TeamHub after reporting interruption. */
  requestDrain(options: {
    readonly cancelActive: boolean;
    readonly resumable?: boolean;
  }): void {
    this.#drainRequested = true;
    this.#cancelLoopRetry();
    this.#capacityWait.abort();
    this.#stopRequested ||= options.cancelActive;
    this.#notifyActivityChanged();
    if (options.cancelActive) {
      const stop = (this.#stopError ??= new LocalRunStoppedError(
        options.resumable === true,
      ));
      this.#terminalRecoveryStop.abort(stop);
      const active = this.#activeRunIntent;
      if (active && !active.controller.signal.aborted) {
        active.controller.abort(stop);
      }
    }
  }

  async drain(options: { readonly cancelActive: boolean }): Promise<void> {
    this.requestDrain(options);
    for (;;) {
      const pending = [
        ...(this.#executionPromise ? [this.#executionPromise] : []),
        ...this.#steerOperations,
      ];
      if (pending.length === 0) {
        this.#notifyActivityChanged();
        if (this.#executionFailure) throw this.#executionFailure.error;
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  /** Settle one still-queued input after a confirmed Runtime replacement failed. */
  async failNextRunPreparation(
    error: unknown,
    stopSignal?: AbortSignal,
  ): Promise<void> {
    await this.drain({ cancelActive: false });
    stopSignal?.throwIfAborted();
    this.#retiredPreparationFailure = { error };
    this.#drainRequested = false;
    this.#capacityWait = new AbortController();
    const stop = () => this.requestDrain({ cancelActive: true });
    stopSignal?.addEventListener("abort", stop, { once: true });
    const task = (async () => {
      let retryAttempt = 0;
      while (!this.#drainRequested) {
        this.#workStateRefreshRequested = true;
        try {
          await this.#runLoop();
          return;
        } catch (failure) {
          if (
            !(failure instanceof LocalRunLoopRetryableError) ||
            this.#drainRequested
          )
            throw failure;
          await delay(
            Math.min(
              LOCAL_RUN_LOOP_RETRY_MAX_MS,
              LOCAL_RUN_LOOP_RETRY_BASE_MS * 2 ** retryAttempt++,
            ),
            undefined,
            { signal: stopSignal },
          );
        }
      }
    })();
    this.#executionPromise = task;
    try {
      await task;
    } finally {
      stopSignal?.removeEventListener("abort", stop);
      if (this.#executionPromise === task) this.#executionPromise = null;
      this.#drainRequested = true;
      this.#retiredPreparationFailure = undefined;
    }
  }

  #ensureRunning(): void {
    if (this.#executionPromise || this.#drainRequested || this.#maintenance)
      return;
    if (this.#capacityWait.signal.aborted)
      this.#capacityWait = new AbortController();
    let failed = false;
    let retryableFailure = false;
    const task = this.#runLoop()
      .then(() => {
        this.#executionFailure = null;
        this.#loopRetryAttempt = 0;
      })
      .catch((error: unknown) => {
        failed = true;
        retryableFailure = error instanceof LocalRunLoopRetryableError;
        if (retryableFailure) this.#workStateRefreshRequested = true;
        throw error;
      })
      .finally(() => {
        if (this.#executionPromise === task) this.#executionPromise = null;
        if (!this.#drainRequested) {
          if (retryableFailure) {
            this.#scheduleLoopRetry();
          } else if (
            this.#workStateRefreshRequested ||
            (!failed && this.#state.hasQueuedRuns())
          ) {
            setImmediate(() => this.#ensureRunning());
          }
        }
      });
    this.#executionPromise = task;
    void task.catch((error: unknown) => {
      this.#logger.log("error", "local_run.loop_failed", { error });
    });
  }

  async #runLoop(): Promise<void> {
    try {
      while (!this.#drainRequested) {
        if (this.#workStateRefreshRequested) {
          this.#workStateRefreshRequested = false;
          if (this.#state.refreshWorkState) {
            try {
              await this.#state.refreshWorkState();
            } catch (error) {
              if (!isRetryableLoopFailure(error)) throw error;
              throw new LocalRunLoopRetryableError(error);
            }
            this.#onWorkStateRefreshed?.();
          }
          if (this.#drainRequested) return;
        }
        if (!this.#state.hasQueuedRuns()) {
          // A notification arriving during refresh must not be consumed by an older snapshot.
          if (this.#workStateRefreshRequested) continue;
          if (
            !this.#activeRunIntent &&
            !this.#activeExecution &&
            this.#pendingPreStartStatusSessions.size === 0
          ) {
            this.#unstartedRequeues.clear();
            this.#preparation.clear();
            this.#openedRuntimeStatusSessions.clear();
            this.#preStartStatusRunIds.clear();
            this.#recoveryAbortErrors.clear();
          }
          return;
        }
        // Session compaction owns the native session; it restarts the loop.
        if (this.#maintenance) return;
        let releaseCapacity: (() => void) | undefined;
        try {
          if (
            !this.#retiredPreparationFailure &&
            this.#provider.acquireRunCapacity
          ) {
            releaseCapacity = await this.#provider.acquireRunCapacity(
              this.#capacityWait.signal,
            );
          }
        } catch (error) {
          if (
            this.#drainRequested ||
            this.#capacityWait.signal.aborted ||
            !this.#state.hasQueuedRuns()
          )
            return;
          if (!isRetryableLoopFailure(error)) throw error;
          throw new LocalRunLoopRetryableError(error);
        }
        try {
          if (this.#drainRequested) return;
          let preparationFailure = this.#retiredPreparationFailure;
          let prepareSettled = false;
          let prepareLoadingNotified = false;
          const onLoadingLocalModel = () => {
            if (
              prepareSettled ||
              prepareLoadingNotified ||
              !this.#runtimeStatusPublisher ||
              !this.#executionContextRef ||
              this.#executionContextRef.kind === "document"
            ) {
              return;
            }
            const epoch = this.#state.executionEpoch?.();
            if (!epoch) return;
            prepareLoadingNotified = true;
            void (async () => {
              const queued = await this.#state.peekQueuedRun?.();
              if (
                !queued ||
                prepareSettled ||
                this.#drainRequested ||
                this.#capacityWait.signal.aborted ||
                this.#openedRuntimeStatusSessions.has(queued.runId)
              ) {
                return;
              }
              const opening = this.#openRuntimeStatus(
                queued.runId,
                { sourceInboxIds: queued.sourceInboxIds },
                epoch,
                {
                  initialStatus: {
                    type: "status.changed",
                    status: "queued",
                    stage: "loading_local_model",
                  },
                },
              );
              this.#preStartStatusRunIds.add(queued.runId);
              this.#pendingPreStartStatusSessions.set(queued.runId, opening);
              const session = await opening;
              if (!session) {
                this.#preStartStatusRunIds.delete(queued.runId);
                if (
                  this.#pendingPreStartStatusSessions.get(queued.runId) ===
                  opening
                ) {
                  this.#pendingPreStartStatusSessions.delete(queued.runId);
                }
              }
            })().catch(() => undefined);
          };
          try {
            if (
              !preparationFailure &&
              this.#preparation.prepareNextRun &&
              !(await this.#preparation.prepareNextRun(
                this.#capacityWait.signal,
                {
                  onLoadingLocalModel,
                },
              ))
            ) {
              prepareSettled = true;
              if (this.#pendingPreStartStatusSessions.size > 0) {
                await this.#revertPendingPreStartStatus();
              }
              this.requestDrain({ cancelActive: false });
              return;
            }
          } catch (error) {
            prepareSettled = true;
            if (this.#drainRequested || this.#capacityWait.signal.aborted) {
              if (this.#pendingPreStartStatusSessions.size > 0) {
                await this.#revertPendingPreStartStatus();
              }
              return;
            }
            // Report failed configuration preparation on the durable Run, so it is
            // visible and retryable instead of leaving an unexplained queued input.
            preparationFailure = { error };
          } finally {
            prepareSettled = true;
          }
          if (this.#drainRequested) return;
          let intent: ActiveRunIntent | null = null;
          let claimedInitialMessages:
            | NonEmptyReadonlyArray<Message>
            | undefined;
          let claimed: Awaited<
            ReturnType<ContextRuntimeStatePort["claimLocalRun"]>
          >;
          const claimStartedAt = performance.now();
          try {
            claimed = await this.#commit(async () => {
              const next = await this.#state.claimLocalRun();
              if (next) {
                claimedInitialMessages = next.messages;
                const mergedMessages = this.#mergeRecoveredSteerMessages(
                  next.runId,
                  next.messages,
                  next.appliedSteerMessages,
                );
                const kind = next.servesChat
                  ? "chat"
                  : runKind(this.#executionContextRef, mergedMessages);
                intent = this.#createRunIntent(
                  next.runId,
                  provenanceOf(mergedMessages).sourceInboxIds,
                  kind,
                );
                this.#activeRunIntent = intent;
                return mergedMessages === next.messages
                  ? next
                  : { ...next, messages: mergedMessages };
              }
              return next;
            });
          } catch (error) {
            if (!isRetryableLoopFailure(error)) throw error;
            throw new LocalRunLoopRetryableError(error);
          }
          const claimMs = Math.round(performance.now() - claimStartedAt);
          if (!claimed) return;
          if (!intent)
            throw new Error("Claimed Local Run has no execution intent");
          const executionIntent = intent as ActiveRunIntent;
          let executionEntered = false;
          try {
            this.#pendingPreStartStatusSessions.delete(claimed.runId);
            if (this.#pendingPreStartStatusSessions.size > 0) {
              void this.#revertPendingPreStartStatus(claimed.runId);
            }
            if (this.#retiredPreparationFailure) this.#drainRequested = true;
            try {
              this.#onRunClaimed?.(claimed.runId, claimed.messages);
            } catch (error) {
              this.#logger.log("warn", "local_run.claim_observer_failed", {
                runId: claimed.runId,
                error,
              });
            }
            this.#activeOperations += 1;
            this.#notifyActivityChanged();
            const recoveryAbortError = this.#recoveryAbortErrors.get(
              claimed.runId,
            );
            if (recoveryAbortError !== undefined) {
              this.#recoveryAbortErrors.delete(claimed.runId);
              preparationFailure = { error: recoveryAbortError };
            }
            try {
              executionEntered = true;
              await this.#execute(
                claimed.runId,
                claimed.attemptCount,
                claimed.messages,
                executionIntent,
                claimed.cancellationRequested,
                preparationFailure,
                claimed.acceptedAtMonotonicMs,
                claimed.inputReceivedAtMs,
                claimMs,
                claimed.continuesContext,
                claimed.recentMessages,
                claimed.profileUpdate,
                claimed.reasoningEffortOverride,
                claimed.modelOverride,
                claimed.recoveryContext,
                claimed.freshSession,
                claimed.resultsToMode,
                claimedInitialMessages,
                claimed.backgroundOnly,
              );
            } catch (error) {
              this.#executionFailure = { error };
              executionIntent.rejectFinished(error);
              throw error;
            } finally {
              this.#activeOperations -= 1;
              this.#notifyActivityChanged();
            }
          } finally {
            if (!executionEntered) {
              executionIntent.resolveProviderReady(null);
              executionIntent.resolveActivation(null);
              if (this.#activeRunIntent?.runId === claimed.runId) {
                this.#activeRunIntent = null;
              }
            }
          }
        } finally {
          releaseCapacity?.();
        }
      }
    } finally {
      if (this.#pendingPreStartStatusSessions.size > 0) {
        await this.#revertPendingPreStartStatus();
      }
    }
  }

  async #revertPendingPreStartStatus(excludeRunId?: string): Promise<void> {
    const pending = [...this.#pendingPreStartStatusSessions].filter(
      ([runId]) => runId !== excludeRunId,
    );
    for (const [runId, opening] of pending) {
      this.#pendingPreStartStatusSessions.delete(runId);
      this.#preStartStatusRunIds.delete(runId);
      if (this.#openedRuntimeStatusSessions.get(runId) === opening) {
        this.#openedRuntimeStatusSessions.delete(runId);
      }
    }
    for (const [runId, opening] of pending) {
      const session = await opening.catch(() => null);
      if (
        !session ||
        this.#openedRuntimeStatusSessions.has(runId) ||
        this.#activeExecution?.runId === runId
      ) {
        continue;
      }
      await Promise.resolve(
        session.publish([{ type: "status.changed", status: "queued" }]),
      ).catch(() => undefined);
    }
  }

  async #execute(
    runId: string,
    attemptCount: number,
    messages: NonEmptyReadonlyArray<Message>,
    intent: ActiveRunIntent,
    claimedCancellationRequested?: boolean,
    preparationFailure?: { readonly error: unknown },
    acceptedAtMonotonicMs?: number,
    inputReceivedAtMs?: number,
    claimMs?: number,
    continuesContext?: boolean,
    recentMessages?: RecentContextMessages,
    profileUpdate?: ProfileUpdate,
    reasoningEffortOverride?: string,
    modelOverride?: string,
    recoveryContext?: RunRecoveryContext,
    freshSession?: boolean,
    resultsToMode?: AutomationResultsToMode,
    initialMessagesForStatus?: NonEmptyReadonlyArray<Message>,
    backgroundOnly?: boolean,
  ): Promise<void> {
    const { controller } = intent;
    let execution: LocalRunExecution | undefined;
    try {
      if (claimedCancellationRequested) {
        controller.abort(new LocalRunCancellationRequestedError());
      }
      const startedAt = Date.now();
      const startedAtMonotonic = performance.now();
      const provenance = provenanceOf(messages);
      const initialMessages = initialMessagesForStatus ?? messages;
      const statusProvenance = provenanceOf(initialMessages);
      const initialMessageIds = new Set(
        initialMessages.map(({ messageId }) => messageId),
      );
      const kind = intent.kind;
      // An earlier attempt may have started and done work before it stopped.
      const resumesAttempt =
        attemptCount > 1 && !this.#unstartedRequeues.delete(runId);
      const executionEpoch = this.#state.executionEpoch?.();
      // In-memory adapters may omit this claim field.
      let cancellationRequested = claimedCancellationRequested;
      let cancellationLookupMs: number | undefined;
      let localRun:
        | Awaited<ReturnType<ContextRuntimeStatePort["getLocalRun"]>>
        | undefined;
      if (cancellationRequested === undefined) {
        const lookupStartedAt = performance.now();
        localRun = await this.#state.getLocalRun(runId);
        cancellationRequested = localRun?.cancellationRequested;
        cancellationLookupMs = Math.round(performance.now() - lookupStartedAt);
      }
      // Older TeamHub releases omit background_only on reclaimed Runs; fall back
      // to checking whether the Run already carries recorded steers.
      let hasNonBackgroundPriorInput = backgroundOnly === false;
      if (
        backgroundOnly === undefined &&
        attemptCount > 1 &&
        isBackgroundRunKind(kind)
      ) {
        if (localRun === undefined) {
          try {
            localRun = await this.#state.getLocalRun(runId);
            hasNonBackgroundPriorInput =
              (localRun?.steerMessageIds.length ?? 0) > 0;
          } catch (error) {
            this.#logger.log("warn", "local_run.prior_steer_lookup_failed", {
              runId,
              attemptCount,
              error,
            });
            hasNonBackgroundPriorInput = true;
          }
        } else {
          hasNonBackgroundPriorInput =
            (localRun?.steerMessageIds.length ?? 0) > 0;
        }
      }
      const runContext: ProviderRunContext = Object.freeze({
        executionRunRef: runId,
        executionAttemptCount: attemptCount,
        ...(executionEpoch ? { executionEpoch } : {}),
        cancellationRequested,
        messageIds: invocationMessageIds(messages),
        ...documentReferenceContext(messages),
        sourceInboxIds: Object.freeze([...provenance.sourceInboxIds]),
      });
      this.#preparation.report(toolRunContext(runId, provenance));
      const automationSession = resolveAutomationSessionState({
        baseSession: this.#runtimeSession,
        awaitsFirstRun: runtimeSessionAwaitsFirstRun(this.#runtimeSession),
        firstSessionRun: this.#firstSessionRun,
        continuesContext,
        recentMessages,
        partialWorkInterrupted: Boolean(
          this.#consumePartialWorkRecovery?.(runId),
        ),
        freshSession,
        resultsToMode,
      });
      execution = {
        hasNonBackgroundPriorInput,
        runId,
        attemptCount,
        messages,
        intent,
        controller,
        startedAt,
        startedAtMonotonic,
        provenance,
        statusProvenance,
        initialMessageIds,
        kind,
        resumesAttempt,
        runContext,
        preparationFailure,
        acceptedAtMonotonicMs,
        inputReceivedAtMs,
        claimMs,
        cancellationLookupMs,
        profileUpdate,
        reasoningEffortOverride,
        modelOverride,
        ...automationSession,
        recoveryContext,
        hadPriorProgress: false,
        hadSessionProgress: false,
        run: null,
        runtimeStatus: null,
        runtimeStatusOpening: null,
        preStartStatusPublish: null,
        preStartStatusActive: this.#preStartStatusRunIds.has(runId),
        runtimeStatusEvents: null,
        removeAbortListener: undefined,
        upstreamCanceled: false,
        providerStarted: false,
        providerSucceeded: false,
        yieldCount: 0,
        inputPrepared: false,
        providerStartAttempted: false,
        definitelyNotStarted: false,
        terminalReported: false,
        observedMessages: [...messages],
        stopHook: { replyConfirmed: false, blocked: false },
        emptyTurn: createEmptyTurnState(),
      };
      try {
        await this.#runExecution(execution);
      } catch (error) {
        await this.#failExecution(execution, error);
      }
    } finally {
      if (execution) {
        this.#settleStartupCompaction(execution);
        if (execution.inputPrepared && !execution.terminalReported) {
          if (
            !execution.providerStartAttempted ||
            execution.definitelyNotStarted
          ) {
            this.#reportInputDiscarded(
              runId,
              execution.observedMessages.map((message) => message.messageId),
            );
          } else {
            this.#reportInputDiscarded(
              runId,
              execution.observedMessages.map((message) => message.messageId),
              "abandoned_uncertain",
            );
          }
        }
      }
      if (!this.#unstartedRequeues.has(runId)) {
        this.#preparation.settle(runId);
        this.#openedRuntimeStatusSessions.delete(runId);
        this.#preStartStatusRunIds.delete(runId);
      }
      intent.resolveProviderReady(null);
      intent.resolveActivation(null);
      execution?.removeAbortListener?.();
      this.#pendingCancellationRunIds.delete(runId);
      if (this.#activeExecution?.runId === runId) {
        this.#activeExecution = null;
      }
      if (this.#activeRunIntent?.runId === runId) {
        this.#activeRunIntent = null;
      }
      this.#preparation.report(null);
    }
  }

  async #settleRuntimeStatusEvents(
    execution: LocalRunExecution,
  ): Promise<void> {
    const preStart = execution.preStartStatusPublish;
    if (preStart) {
      try {
        await preStart;
      } catch (error) {
        this.#logger.log("warn", "runtime_status.drain_failed", {
          runId: execution.runId,
          error,
        });
      }
      if (execution.preStartStatusPublish === preStart) {
        execution.preStartStatusPublish = null;
      }
    }
    const events = execution.runtimeStatusEvents;
    if (events) {
      execution.runtimeStatusEvents = null;
      try {
        await events;
      } catch (error) {
        // Runtime status is advisory. It must never turn a durable terminal
        // transition into an execution failure.
        this.#logger.log("warn", "runtime_status.drain_failed", {
          runId: execution.runId,
          error,
        });
      }
    }
    this.#settleStartupCompaction(execution);
  }

  #settleStartupCompaction(execution: LocalRunExecution): void {
    const unresolved = execution.unresolvedStartupCompaction;
    if (!unresolved) return;
    delete execution.unresolvedStartupCompaction;
    if (
      execution.providerSucceeded &&
      unresolved.cleanStream &&
      !execution.upstreamCanceled
    ) {
      this.#notifyStartupCompactionSucceeded(unresolved.id);
      return;
    }
    this.#notifyStartupCompactionUncertain(unresolved.id);
  }

  async #reconcileRevocation(
    execution: LocalRunExecution,
    error: unknown,
  ): Promise<boolean> {
    if (!execution.upstreamCanceled) {
      const terminal = await this.#state.reconcileRevokedLocalRun?.(
        execution.runId,
        error,
      );
      if (terminal) {
        execution.upstreamCanceled = true;
        this.requestDrain({ cancelActive: true });
      }
    }
    return execution.upstreamCanceled;
  }

  #finishRevokedExecution(
    execution: LocalRunExecution,
    definitelyNotStarted = false,
  ): void {
    if (definitelyNotStarted) {
      this.#reportInputDiscarded(
        execution.runId,
        execution.observedMessages.map((message) => message.messageId),
      );
    }
    this.#reportTerminal(execution, { type: "canceled" });
    execution.intent.resolveFinished();
    this.#logger.log("info", "local_run.upstream_canceled", {
      runId: execution.runId,
    });
  }

  /** Prepares, starts, observes and durably finishes one claimed Run. */
  async #runExecution(execution: LocalRunExecution): Promise<void> {
    const { runId, controller } = execution;
    controller.signal.throwIfAborted();
    if (execution.preparationFailure) throw execution.preparationFailure.error;
    if (!matchesMessageComputer(execution.messages, this.#computerId)) {
      throw new Error("The selected computer no longer runs this Agent.");
    }
    execution.inputPrepared = true;
    let input = this.#prepareRunInput(execution);
    try {
      await this.#beforeStartRun?.(runId);
    } catch (error) {
      throw new ProviderRunStartError(
        "definitely_not_started",
        "Agent resource preparation failed",
        { cause: error },
      );
    }
    const replyDelivery = new ReplyDelivery();
    replyDelivery.observeInputs(execution.messages);
    let resumeStartRetries = 0;
    for (;;) {
      controller.signal.throwIfAborted();
      try {
        await this.#runSegment(execution, input, replyDelivery);
        return;
      } catch (error) {
        if (
          execution.yieldCount > 0 &&
          !execution.emptyTurn.attempted &&
          error instanceof ProviderRunStartError &&
          error.effect === "definitely_not_started" &&
          !(error instanceof ProviderRunAdmissionUnavailableError) &&
          ++resumeStartRetries < MAX_LOCAL_RUN_START_ATTEMPTS
        )
          continue;
        if (!(error instanceof ProviderRunYieldedError)) throw error;
        execution.run = null;
        execution.yieldCount += 1;
        resumeStartRetries = 0;
        const active = this.#activeExecution;
        if (active?.runId === runId) {
          active.acceptingSteers = false;
          await this.#settleProviderSteers(active);
        }
        execution.removeAbortListener?.();
        await this.#settleRuntimeStatusEvents(execution);
        controller.signal.throwIfAborted();
        // A fresh Routine resumes its own ephemeral session. The Room may
        // still have a pending native identity that cannot be checkpointed.
        if (!execution.freshSession) {
          await this.#commitDurably(() =>
            this.#state.setRuntimeSession(this.#runtimeSession),
          );
        }
        if (
          this.#isBackgroundOnly(execution) &&
          execution.yieldCount > MAX_BACKGROUND_RUN_YIELDS_PER_ATTEMPT
        ) {
          throw error;
        }
        if (execution.runtimeStatus && !controller.signal.aborted) {
          const session = execution.runtimeStatus;
          const prior = execution.preStartStatusPublish ?? Promise.resolve();
          execution.preStartStatusPublish = prior
            .then(async () => {
              if (controller.signal.aborted) return;
              await session.publish([
                { type: "status.changed", status: "queued", stage: "yielded" },
              ]);
            })
            .catch(() => undefined);
        }
        input = { type: "text", text: "Continue on this task." };
        this.#logger.log("info", "local_run.yielded", {
          runId,
          yieldCount: execution.yieldCount,
        });
      }
    }
  }

  async #runSegment(
    execution: LocalRunExecution,
    input: AgentInput,
    replyDelivery: ReplyDelivery,
  ): Promise<void> {
    const { controller, runId, attemptCount } = execution;
    const openStatusPromise =
      execution.runtimeStatus !== null
        ? Promise.resolve(execution.runtimeStatus)
        : (execution.runtimeStatusOpening ??= this.#openRuntimeStatus(
            runId,
            execution.statusProvenance,
            execution.runContext.executionEpoch,
            {
              initialStatus: {
                type: "status.changed",
                status: "queued",
                ...(execution.goalState
                  ? { goalState: execution.goalState }
                  : {}),
              },
            },
          ).then((session) => {
            execution.runtimeStatus = session;
            if (session && execution.goalState) {
              execution.goalStateActivePublished = true;
            }
            return session;
          }));

    const humanApprovalWaitRelay = createHumanApprovalWaitRelay();
    const sessionBeforeStart = runtimeSessionIdentity(
      activeRunSession(execution, this.#runtimeSession),
    );
    const providerStartAt = performance.now();
    const run = await this.#startProviderRun(
      execution,
      input,
      false,
      humanApprovalWaitRelay.onWaitChange,
    );
    execution.providerStarted = true;
    execution.run = run;
    const providerReadyAt = performance.now();
    this.#logProviderReady(execution, run, providerStartAt, providerReadyAt);
    const sessionReplaced = shouldPersistSessionReplacement(
      execution.freshSession,
      sessionBeforeStart,
      runtimeSessionIdentity(this.#runtimeSession),
    );
    logRecoverySessionReplacement(
      this.#logger,
      runId,
      sessionReplaced,
      execution.recoveryContext,
      Boolean(execution.recentMessages?.messages.length),
    );
    const active = await this.#activateExecution(
      execution,
      run,
      input,
      replyDelivery,
      sessionReplaced,
    );
    controller.signal.throwIfAborted();
    const startupCompactionId =
      execution.startupActivity?.title === "context_compaction"
        ? execution.startupActivity.id
        : undefined;
    if (startupCompactionId) delete execution.startupActivity;
    else this.#finishStartupActivity(execution, "succeeded");
    if (!execution.freshSession) {
      this.#firstSessionRun = false;
      this.#previousSession = undefined;
    }

    const readyStatus = this.#readyRuntimeStatus(execution, openStatusPromise);
    const waitingBackgroundState: {
      timeout: WaitingBackgroundTimeoutSnapshot | null;
    } = { timeout: null };
    const watchdogStop = new AbortController();

    const runTimeline =
      execution.runTimeline ??
      new RunTimeline(this.#logger, runId, attemptCount, {
        runtimeType: this.#runtimeType,
      });
    if (execution.runTimeline) {
      runTimeline.reopenForRecovery();
    }
    execution.runTimeline = runTimeline;
    execution.runtimeStatusEvents = this.#consumeRuntimeStatusEvents(
      runId,
      run.events,
      readyStatus,
      (error) => this.#reconcileRevocation(execution, error),
      runTimeline,
      replyDelivery,
      startupCompactionId,
      () => {
        execution.hadPriorProgress = true;
      },
      execution.emptyTurn,
      (event) => {
        if (
          event.type === "tool.called" ||
          event.type === "tool.returned" ||
          event.type === "file.created" ||
          event.type === "file.updated" ||
          event.type === "file.deleted"
        ) {
          execution.hadSessionProgress = true;
        }
      },
      {
        idleTimeoutMs: resolveWaitingBackgroundIdleTimeoutMs(
          this.#waitingBackgroundIdleTimeoutMs,
          execution.runtimeDirectives,
          this.#runtimeType,
        ),
        humanApprovalWaitRelay,
        signal: AbortSignal.any([controller.signal, watchdogStop.signal]),
        onTimeout: (snapshot) => {
          if (controller.signal.aborted) return;
          waitingBackgroundState.timeout = snapshot;
          this.#logger.log("warn", "local_run.waiting_background_timeout", {
            runId,
            executionAttemptCount: attemptCount,
            ...(this.#runtimeType ? { runtimeType: this.#runtimeType } : {}),
            idleTimeoutMs: snapshot.idleTimeoutMs,
            idleDurationMs: snapshot.idleDurationMs,
            waitingSinceUnixMs: snapshot.waitingSinceUnixMs,
            openActivityCount: snapshot.openActivities.length,
            openActivityIds: snapshot.openActivities.map(
              (item) => item.activityId,
            ),
            openActivities: snapshot.openActivities.map((item) => ({
              activityId: item.activityId,
              kind: item.kind,
              title: item.title,
              ...(item.summary ? { summary: item.summary } : {}),
            })),
          });
          try {
            run.cancel("waiting_background_timeout");
          } catch (error) {
            this.#logger.log("warn", "local_run.cancel_failed", {
              runId,
              reason: "waiting_background_timeout",
              error,
            });
          }
        },
      },
      true,
      (activityId, cleanStream) => {
        execution.unresolvedStartupCompaction = { id: activityId, cleanStream };
      },
    );
    // Settled after run.wait(); suppress premature unhandled rejection if it fails first.
    void execution.runtimeStatusEvents.catch(() => undefined);
    let result: RunResult;
    try {
      result = await run.wait();
    } catch (error) {
      const timedOut = waitingBackgroundState.timeout;
      if (
        timedOut &&
        !(error instanceof ProviderRunCleanupError) &&
        !controller.signal.aborted
      ) {
        throw new RuntimeExecutionError(
          {
            code: "waiting_background_timeout",
            ...(this.#runtimeType ? { runtime_type: this.#runtimeType } : {}),
            detail: timedOut.detail,
          },
          { cause: error },
        );
      }
      throw error;
    } finally {
      watchdogStop.abort();
    }
    const providerCompletedAt = performance.now();
    this.#logger.log("info", "local_run.provider_completed", {
      runId,
      executionAttemptCount: attemptCount,
      observedAtUnixMs: Date.now(),
      providerDurationMs: providerCompletedAt - providerReadyAt,
      ...(execution.yieldCount > 0 ? { yieldCount: execution.yieldCount } : {}),
    });
    active.acceptingSteers = false;
    await this.#settleProviderSteers(active);
    controller.signal.throwIfAborted();
    execution.worktreeSummary = result.worktreeSummary;
    const finalTurn = isSilentResultsMode(execution.resultsToMode)
      ? {
          finalResponse: result.finalResponse,
          completedAt: providerCompletedAt,
        }
      : await attemptEmptyTurnRecovery({
          runId,
          contextRef: this.#executionContextRef,
          runKind: execution.kind,
          finalResponse: result.finalResponse,
          completedAt: providerCompletedAt,
          state: execution.emptyTurn,
          signal: controller.signal,
          replyDelivery,
          observedMessages: execution.observedMessages,
          stopHook: execution.stopHook,
          settleStatusEvents: () => this.#settleRuntimeStatusEvents(execution),
          hasRepliedInTeamHub: () =>
            this.#state.hasLocalRunReplied(
              runId,
              this.#terminalRecoveryStop.signal,
            ),
          runRecoveryTurn: async (recoveryInput) => {
            const recoveryRun = await this.#startProviderRun(
              execution,
              recoveryInput,
              true,
            );
            execution.run = recoveryRun;
            runTimeline.reopenForRecovery();
            execution.runtimeStatusEvents = this.#consumeRuntimeStatusEvents(
              runId,
              recoveryRun.events,
              this.#readyRuntimeStatus(execution, openStatusPromise),
              (error) => this.#reconcileRevocation(execution, error),
              runTimeline,
              replyDelivery,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              true,
            );
            void execution.runtimeStatusEvents.catch(() => undefined);
            const r = await recoveryRun.wait();
            execution.worktreeSummary = mergeRunWorktreeSummary(
              execution.worktreeSummary,
              r.worktreeSummary,
            );
            return r.finalResponse;
          },
          logger: this.#logger,
        });
    execution.providerSucceeded = true;
    await this.#finishSucceededExecution(
      execution,
      finalTurn.finalResponse,
      replyDelivery,
      finalTurn.completedAt,
    );
  }

  async #readyRuntimeStatus(
    execution: LocalRunExecution,
    openStatusPromise: Promise<RuntimeStatusSession | null>,
    queueAheadPublished = false,
  ): Promise<RuntimeStatusSession | null> {
    const { runId } = execution;
    execution.runtimeStatus ??= await openStatusPromise;
    execution.runtimeStatusOpening = null;
    const preStart = execution.preStartStatusPublish;
    if (preStart) {
      await preStart;
      if (execution.preStartStatusPublish === preStart) {
        execution.preStartStatusPublish = null;
      }
    }
    const hadPreStartStatus =
      execution.preStartStatusActive ||
      this.#preStartStatusRunIds.has(execution.runId);
    this.#preStartStatusRunIds.delete(execution.runId);
    execution.preStartStatusActive = false;
    if (execution.runtimeStatus === null) {
      execution.runtimeStatus = await this.#openRuntimeStatus(
        runId,
        execution.statusProvenance,
        execution.runContext.executionEpoch,
        execution.goalState
          ? {
              initialStatus: {
                type: "status.changed",
                status: "working",
                goalState: execution.goalState,
              },
            }
          : undefined,
      );
      if (execution.runtimeStatus && execution.goalState) {
        execution.goalStateActivePublished = true;
      }
    } else if (execution.runtimeStatus?.markReady) {
      try {
        await execution.runtimeStatus.markReady();
      } catch (error) {
        this.#logger.log("warn", "runtime_status.ready_failed", {
          runId,
          error,
        });
      }
    } else if (
      (hadPreStartStatus || queueAheadPublished || execution.yieldCount > 0) &&
      execution.runtimeStatus
    ) {
      try {
        await execution.runtimeStatus.publish([
          { type: "status.changed", status: "working" },
        ]);
      } catch (error) {
        this.#logger.log("warn", "runtime_status.event_offer_failed", {
          runId,
          eventTypes: ["status.changed"],
          error,
        });
      }
    }
    if (
      execution.runtimeStatus &&
      execution.goalState?.status === "active" &&
      !execution.goalStateActivePublished
    ) {
      try {
        await execution.runtimeStatus.publish([
          {
            type: "status.changed",
            status: "working",
            goalState: execution.goalState,
          },
        ]);
        execution.goalStateActivePublished = true;
      } catch (error) {
        this.#logger.log("warn", "runtime_status.goal_state_publish_failed", {
          runId,
          goalStatus: execution.goalState.status,
          error,
        });
      }
    }
    return execution.runtimeStatus;
  }

  /**
   * Canonical rebuild + injected contributions + the single formatter run
   * inside the failure boundary so a throwing contribution terminates or
   * requeues the claimed Run instead of leaving it suspended.
   */
  #prepareRunInput(execution: LocalRunExecution): AgentInput {
    const { runId, messages } = execution;
    const prepareMessagesStartedAt = performance.now();
    const preparedMessages = this.#prepareMessages(messages, runId);
    const prepareMessagesMs = Math.round(
      performance.now() - prepareMessagesStartedAt,
    );
    const candidateDirectives = selectBatchRuntimeDirectives(messages);
    const runtimeDirectives = runtimeDirectivesApplyToRuntime(
      candidateDirectives,
      this.#runtimeType,
    )
      ? candidateDirectives
      : undefined;
    execution.runtimeDirectives = runtimeDirectives;
    if (
      isGoalModeDirectives(runtimeDirectives, this.#runtimeType) &&
      !execution.goalState
    ) {
      const startedAt = new Date().toISOString();
      const trimmedObjective = runtimeDirectives?.prompt_body?.trim();
      const objective =
        trimmedObjective && trimmedObjective.length > 0
          ? [...trimmedObjective].slice(0, 2000).join("")
          : undefined;
      execution.goalState = {
        status: "active",
        ...(objective !== undefined ? { objective } : {}),
        started_at: startedAt,
        updated_at: startedAt,
      };
    }
    const input: AgentInput = {
      type: "text",
      text: withProfileUpdate(
        [
          buildRunReminder(execution, this.#firstSessionRun, this.#runtimeType),
          execution.continuesContext === false ? this.#taskSkillReminder : "",
          formatMessagesForRuntime(preparedMessages, this.#executionContextRef),
        ]
          .filter(Boolean)
          .join("\n\n"),
        execution.profileUpdate,
      ),
      ...(runtimeDirectives ? { runtimeDirectives } : {}),
    };
    const preparationActivationFinishedAtMs = this.#activationFinishedAtMs?.();
    this.#logger.log("info", "local_run.preparation_timing", {
      runId,
      ...(preparationActivationFinishedAtMs !== undefined
        ? {
            sinceActivationCompletedMs: Math.round(
              Date.now() - preparationActivationFinishedAtMs,
            ),
          }
        : {}),
      ...(execution.claimMs !== undefined
        ? { claimMs: execution.claimMs }
        : {}),
      ...(execution.cancellationLookupMs !== undefined
        ? { cancellationLookupMs: execution.cancellationLookupMs }
        : {}),
      prepareMessagesMs,
    });
    this.#logger.log("info", "local_run.started", {
      runId,
      startedAtUnixMs: execution.startedAt,
      executionAttemptCount: execution.attemptCount,
      runKind: execution.kind,
      currentInputUtf8Bytes: Buffer.byteLength(input.text, "utf8"),
      initialMessageCount: messages.length,
      initialMessageIds: messages.map(({ messageId }) => messageId),
      ...(execution.modelOverride
        ? { modelOverride: execution.modelOverride }
        : {}),
    });
    return input;
  }

  /**
   * This is admission for a *new* Run, not permission to keep an old
   * provider alive. Each retry revalidates current placement and grants.
   * Do not burn the two generic start attempts while diagnostics recover.
   */
  async #startProviderRun(
    execution: LocalRunExecution,
    input: AgentInput,
    toolFreeContinuation = false,
    onHumanApprovalWaitChange?: (change: {
      readonly token: string;
      readonly waiting: boolean;
    }) => void,
  ): Promise<AgentRun> {
    const { controller } = execution;
    const stopHookCallback = isSilentResultsMode(execution.resultsToMode)
      ? undefined
      : selectStopHook(toolFreeContinuation, this.#onRunBeforeStop);
    const admissionWaitStartedAt = Date.now();
    for (;;) {
      if (!toolFreeContinuation) {
        execution.intent.preemption.signal.throwIfAborted();
      }
      const yieldedStage =
        execution.yieldCount > 0 ? ("yielded" as const) : undefined;
      const positions = toolFreeContinuation
        ? undefined
        : new QueuePositionUpdates((queueAhead) => {
            if (controller.signal.aborted) return Promise.resolve();
            execution.preStartStatusActive = true;
            return this.#queuePreStartUpdate(execution, {
              type: "status.changed",
              status: "queued",
              ...(yieldedStage ? { stage: yieldedStage } : {}),
              queueAhead,
            });
          });
      try {
        execution.providerStartAttempted = true;
        const run = await this.#provider.startRun(
          activeRunSession(execution, this.#runtimeSession),
          input,
          {
            signal: controller.signal,
            runContext: execution.runContext,
            acceptedAtMonotonicMs: execution.acceptedAtMonotonicMs,
            ...automationStartSpecOverrides(
              execution,
              this.#firstSessionRun,
              this.#previousSession,
            ),
            runKind: execution.kind,
            priority: execution.intent.priority,
            ...(toolFreeContinuation
              ? {}
              : { preemptSignal: execution.intent.preemption.signal }),
            onPreStartStatus: (event) => {
              positions?.discardIntermediate();
              this.#publishPreStartStatus(execution, event);
            },
            ...(positions ? { onQueueWait: positions.report } : {}),
            ...(onHumanApprovalWaitChange ? { onHumanApprovalWaitChange } : {}),
            ...(execution.reasoningEffortOverride
              ? { reasoningEffortOverride: execution.reasoningEffortOverride }
              : {}),
            ...(execution.modelOverride
              ? { modelOverride: execution.modelOverride }
              : {}),
            ...emptyTurnStartSpec(toolFreeContinuation),
            ...(stopHookCallback
              ? {
                  onStopHook: async (event, signal) => {
                    // Run-scoped reply status cannot tell whether a reply landed
                    // before or after a steer (or before a resumed attempt), so
                    // skip early background-wait settlement whenever this Run
                    // resumed an earlier attempt or any steer is queued/applied.
                    const hasSteer = (): boolean =>
                      execution.resumesAttempt ||
                      execution.observedMessages.length >
                        execution.messages.length ||
                      execution.observedMessages.some(
                        (message) =>
                          !execution.initialMessageIds.has(message.messageId),
                      ) ||
                      this.#steerOperations.size > 0 ||
                      (this.#activeExecution?.runId === execution.runId &&
                        this.#activeExecution.steerOperations.size > 0);
                    if (event.backgroundWait && hasSteer()) {
                      return { action: "allow" };
                    }
                    const evaluation = await stopHookCallback(
                      stopHookInput(
                        event,
                        { ...execution, hasYielded: execution.yieldCount > 0 },
                        this.#activeExecution,
                        this.#runtimeType,
                      ),
                      signal,
                    );
                    if (event.backgroundWait) {
                      if (
                        !hasSteer() &&
                        evaluation.decision.action === "allow" &&
                        evaluation.replyConfirmed
                      ) {
                        execution.stopHook.replyConfirmed = true;
                        return { action: "allow", replyConfirmed: true };
                      }
                      return { action: "allow" };
                    }
                    if (evaluation.decision.action === "block") {
                      execution.stopHook.replyConfirmed = false;
                      execution.stopHook.blocked = true;
                      this.#logger.log("info", "local_run.stop_hook_blocked", {
                        runId: execution.runId,
                        ...(evaluation.blockedBy
                          ? { feature: evaluation.blockedBy }
                          : {}),
                        ...(event.runtime ? { runtime: event.runtime } : {}),
                        attempt: event.attempt,
                      });
                    } else if (evaluation.replyConfirmed) {
                      execution.stopHook.replyConfirmed = true;
                    }
                    return evaluation.decision;
                  },
                }
              : {}),
            ...(execution.yieldCount > 0
              ? {
                  beforeYieldResume: async () => {
                    const claim = await this.#state.getLocalRun(
                      execution.runId,
                    );
                    if (
                      claim?.status !== "running" ||
                      claim.cancellationRequested ||
                      claim.attemptCount !== execution.attemptCount
                    )
                      controller.abort(
                        new LocalRunCancellationRequestedError(),
                      );
                    controller.signal.throwIfAborted();
                  },
                }
              : {}),
          },
        );
        positions?.close();
        return run;
      } catch (error) {
        positions?.close();
        const remaining =
          MAX_RUNTIME_ADMISSION_WAIT_MS - (Date.now() - admissionWaitStartedAt);
        if (
          !(error instanceof ProviderRunAdmissionUnavailableError) ||
          controller.signal.aborted ||
          remaining <= 0
        )
          throw error;
        this.#logger.log("warn", "local_run.admission_wait", {
          runId: execution.runId,
        });
        if (!toolFreeContinuation) {
          execution.intent.preemption.signal.throwIfAborted();
        }
        await delay(
          Math.min(RUNTIME_ADMISSION_RETRY_MS, remaining),
          undefined,
          {
            signal: toolFreeContinuation
              ? controller.signal
              : AbortSignal.any([
                  controller.signal,
                  execution.intent.preemption.signal,
                ]),
          },
        );
      }
    }
  }

  #logProviderReady(
    execution: LocalRunExecution,
    run: AgentRun,
    providerStartAt: number,
    providerReadyAt: number,
  ): void {
    const { runId } = execution;
    // Recovered Runs have no acceptance baseline, like TTFT.
    const endToEndBaselineMs =
      execution.acceptedAtMonotonicMs === undefined
        ? undefined
        : execution.inputReceivedAtMs;
    const activationFinishedAtMs = this.#activationFinishedAtMs?.();
    const activation =
      endToEndBaselineMs !== undefined &&
      activationFinishedAtMs !== undefined &&
      activationFinishedAtMs >= endToEndBaselineMs
        ? "cold"
        : "warm";
    const processLabel =
      run.processReused === undefined
        ? "unknown"
        : run.processReused
          ? "reused"
          : "spawned";
    // The Computer's report of when provider_ready really happened replaces the
    // later receipt time unless it falls outside [baseline, receipt].
    const observeEndToEnd = (
      receivedAtUnixMs: number,
      reportedAtUnixMs?: number,
    ): number | undefined => {
      if (endToEndBaselineMs === undefined) return undefined;
      let atUnixMs = receivedAtUnixMs;
      if (reportedAtUnixMs !== undefined) {
        if (
          reportedAtUnixMs >= endToEndBaselineMs &&
          reportedAtUnixMs <= receivedAtUnixMs
        ) {
          atUnixMs = reportedAtUnixMs;
        } else {
          this.#logger.log(
            "warn",
            "local_run.end_to_end_reported_time_out_of_range",
            {
              runId,
              stage: "provider_ready",
              baselineUnixMs: endToEndBaselineMs,
              reportedAtUnixMs,
              receivedAtUnixMs,
            },
          );
        }
      }
      return Math.max(0, atUnixMs - endToEndBaselineMs);
    };
    const providerReadyAtUnixMs = Date.now();
    const endToEndMs = observeEndToEnd(
      providerReadyAtUnixMs,
      run.dispatchedAtUnixMs,
    );
    this.#logger.log("info", "local_run.provider_ready", {
      runId,
      executionAttemptCount: execution.attemptCount,
      observedAtUnixMs: providerReadyAtUnixMs,
      receivedAtUnixMs: providerReadyAtUnixMs,
      ...(run.dispatchedAtUnixMs === undefined
        ? {}
        : { dispatchedAtUnixMs: run.dispatchedAtUnixMs }),
      ...(endToEndMs === undefined
        ? {}
        : { end_to_end_ms: endToEndMs, activation, process: processLabel }),
      preparationDurationMs: providerStartAt - execution.startedAtMonotonic,
      providerStartDurationMs: providerReadyAt - providerStartAt,
    });
  }

  /**
   * Publishes the started Run as the active execution, after the durable
   * cancellation check and the first-Run session checkpoint.
   */
  async #activateExecution(
    execution: LocalRunExecution,
    run: AgentRun,
    input: AgentInput,
    replyDelivery: ReplyDelivery,
    sessionReplaced = false,
  ): Promise<ActiveExecution> {
    const { runId, controller } = execution;
    if ((await this.#state.getLocalRun(runId))?.cancellationRequested) {
      run.cancel("user_stop");
      controller.abort(new LocalRunCancellationRequestedError());
    }
    if (
      shouldPersistRuntimeSession(
        execution.freshSession,
        execution.initializesRuntimeSession,
        sessionReplaced,
      )
    ) {
      try {
        if (execution.initializesRuntimeSession) {
          requireRuntimeSessionThreadId(this.#runtimeSession);
        }
        await this.#commitDurably(() =>
          this.#state.setRuntimeSession(this.#runtimeSession),
        );
      } catch (error) {
        // The native turn may already have side effects and nothing can
        // roll it back, so the Run fails rather than being prepared again.
        run.cancel();
        throw error;
      }
    }
    const active: ActiveExecution = {
      executionAttemptCount: execution.attemptCount,
      executionEpoch: execution.runContext.executionEpoch,
      acceptingSteers: true,
      controller,
      inputs: this.#activeExecution?.inputs ?? [input],
      run,
      runId,
      sourceInboxIds:
        this.#activeExecution?.sourceInboxIds ??
        new Set(execution.provenance.sourceInboxIds),
      steerOperations: new Set(),
      replyDelivery,
      observedMessages: execution.observedMessages,
      stopHook: execution.stopHook,
      onSoftCancelGoal: () => this.#transitionGoalState(execution, "cancelled"),
    };
    this.#activeExecution = active;
    this.#clearRecoveredSteerMessages?.(runId);
    execution.intent.preemption = new AbortController();
    execution.intent.resolveProviderReady(active);
    execution.intent.resolveActivation(active);
    const cancel = () => {
      try {
        execution.run?.cancel(
          controller.signal.reason instanceof LocalRunCancellationRequestedError
            ? "user_stop"
            : undefined,
        );
      } catch (error) {
        this.#logger.log("warn", "local_run.cancel_failed", {
          runId,
          error,
        });
      }
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    execution.removeAbortListener = () =>
      controller.signal.removeEventListener("abort", cancel);
    if (controller.signal.aborted) {
      cancel();
      controller.signal.throwIfAborted();
    }
    return active;
  }

  async #finishSucceededExecution(
    execution: LocalRunExecution,
    finalResponse: string,
    replyDelivery: ReplyDelivery,
    providerCompletedAt: number,
  ): Promise<void> {
    const { runId, attemptCount } = execution;
    // Finishing closes TeamHub's status window, so the queued tail of the
    // Run's status events is offered first. The drained stream also
    // completes the Run's message delivery record.
    const statusDrainStartedAt = performance.now();
    await this.#settleRuntimeStatusEvents(execution);
    await this.#publishFinalUsageUpdate(execution);
    const terminal = await this.#completedTerminal(
      execution,
      finalResponse,
      replyDelivery,
    );
    await this.#transitionGoalState(
      execution,
      terminal.type === "succeeded" ? "completed" : "cancelled",
    );
    const runtimeStatusDrainMs = performance.now() - statusDrainStartedAt;
    this.#logger.log("info", "local_run.finish_started", {
      runId,
      resultCode: terminal.type,
      observedAtUnixMs: Date.now(),
    });
    const settled = await this.#commitDurably(() =>
      this.#state.finishLocalRun(
        runId,
        terminal,
        sessionToPersistOnFinish(execution, this.#runtimeSession, false),
        this.#terminalRecoveryStop.signal,
      ),
    );
    if (settled === "upstream_canceled") {
      execution.upstreamCanceled = true;
      this.#finishRevokedExecution(execution);
      return;
    }
    const terminalPersistedAt = performance.now();
    this.#logger.log("info", "local_run.terminal_persisted", {
      runId,
      executionAttemptCount: attemptCount,
      observedAtUnixMs: Date.now(),
      resultCode: terminal.type,
      providerCompletionToTerminalMs: terminalPersistedAt - providerCompletedAt,
    });
    this.#reportTerminal(
      execution,
      terminal,
      execution.runTimeline?.lastContextTokens(),
    );
    execution.intent.resolveFinished();
    const finishedAtUnixMs = Date.now();
    this.#logger.log("info", "local_run.completed", {
      runId,
      durationMs: performance.now() - execution.startedAtMonotonic,
      executionAttemptCount: attemptCount,
      runtimeStatusDrainMs,
      finishedAtUnixMs,
    });
  }

  /** Requeues, revokes or durably fails a Run whose execution threw. */
  async #failExecution(
    execution: LocalRunExecution,
    error: unknown,
  ): Promise<void> {
    const { runId, attemptCount, controller, intent } = execution;
    if (this.#activeExecution?.runId === runId) {
      this.#activeExecution.acceptingSteers = false;
      await this.#settleProviderSteers(this.#activeExecution);
    } else {
      intent.resolveProviderReady(null);
    }
    intent.resolveActivation(null);
    const definitelyNotStarted =
      execution.inputPrepared &&
      execution.yieldCount === 0 &&
      (!execution.providerStartAttempted ||
        (error instanceof ProviderRunStartError &&
          error.effect === "definitely_not_started") ||
        error instanceof LocalRunPreemptedError);
    execution.definitelyNotStarted = definitelyNotStarted;
    let terminal = failedRunTerminal(
      error,
      controller.signal,
      this.#runtimeType,
      { providerStarted: execution.providerStarted },
    );
    // A durable cancellation cannot confirm native resource cleanup.
    const providerCleanupFailed = error instanceof ProviderRunCleanupError;
    const revoked =
      !providerCleanupFailed &&
      (await this.#reconcileRevocation(execution, error));
    this.#finishStartupActivity(
      execution,
      revoked ||
        controller.signal.aborted ||
        error instanceof LocalRunPreemptedError ||
        error instanceof ProviderRunYieldedError
        ? "canceled"
        : terminal.type,
    );
    if (execution.preStartStatusPublish) await execution.preStartStatusPublish;
    if (!providerCleanupFailed && execution.upstreamCanceled) {
      await this.#settleRuntimeStatusEvents(execution);
      this.#finishRevokedExecution(execution, definitelyNotStarted);
      return;
    }
    if (execution.providerSucceeded) {
      throw new Error(`Local Run "${runId}" terminal persistence failed`, {
        cause: error,
      });
    }
    if (
      isRecoverableSessionFailure(error) &&
      !execution.preparationFailure &&
      !providerCleanupFailed &&
      !controller.signal.aborted &&
      !execution.emptyTurn.attempted &&
      this.#onSessionRecoveryRequested
    ) {
      // Drain buffered run events before checking in-run progress so late
      // tool/file events that arrived right before operation.failed are seen.
      await this.#settleRuntimeStatusEvents(execution);
      if (!providerCleanupFailed && execution.upstreamCanceled) {
        this.#finishRevokedExecution(execution);
        return;
      }
      if (!controller.signal.aborted) {
        const reason = error.failure.code;
        const hasYielded = execution.yieldCount > 0;
        const hadSteerProgress =
          execution.observedMessages.length > execution.messages.length;
        const hadSessionProgress =
          execution.hadSessionProgress || hadSteerProgress;
        const hadPriorProgress =
          execution.hadPriorProgress || hadSessionProgress || hasYielded;
        const eligibleForSessionRecovery =
          !execution.startedFreshSession ||
          hasYielded ||
          (reason === "context_too_long" && hadSessionProgress);
        if (
          eligibleForSessionRecovery &&
          (this.#canRecoverSession
            ? this.#canRecoverSession(runId, reason, hadPriorProgress)
            : true)
        ) {
          try {
            await this.#commitDurably(() => this.#state.requeueLocalRun(runId));
          } catch (requeueError) {
            if (
              !providerCleanupFailed &&
              (await this.#reconcileRevocation(execution, requeueError))
            ) {
              this.#finishRevokedExecution(execution);
              return;
            }
            throw requeueError;
          }
          try {
            await this.#onBeforeSessionClear?.();
            await this.#commitDurably(() =>
              this.#state.clearRuntimeSession({
                recoveryReason: reason,
                ...(hadPriorProgress ? { sessionMaterialized: true } : {}),
              }),
            );
          } catch (clearError) {
            // Older TeamHub releases reject recovery_reason (400) and concurrent
            // state changes may return 409. Keep the RunLoop alive so the next
            // claim fails visibly with the original error instead of leaving the
            // Run stuck queued.
            this.#logger.log(
              "warn",
              "local_run.session_recovery_clear_failed",
              {
                runId,
                reason,
                error: clearError,
              },
            );
            this.#recoveryAbortErrors.set(runId, error);
            this.#onSessionRecoveryFailed?.(runId);
            intent.resolveFinished();
            return;
          }
          const recoveredSteerMessages = execution.observedMessages.filter(
            (message) => !execution.initialMessageIds.has(message.messageId),
          );
          this.requestDrain({ cancelActive: false });
          intent.resolveFinished();
          this.#logger.log("warn", "local_run.session_recovery_requested", {
            runId,
            attemptCount,
            reason,
            hadPriorProgress,
            startedFreshSession: execution.startedFreshSession,
            hasYielded,
            yieldCount: execution.yieldCount,
          });
          this.#onSessionRecoveryRequested(
            runId,
            reason,
            hadPriorProgress,
            recoveredSteerMessages.length > 0
              ? recoveredSteerMessages
              : undefined,
          );
          return;
        }
      }
    }
    // Whole-Run start retry is safe only before the primary provider run ever
    // started; once segment 1 has launched (including during empty-turn
    // recovery), requeuing would replay the original request and tool side
    // effects.
    if (
      error instanceof ProviderRunStartError &&
      !(error instanceof ProviderRunAdmissionUnavailableError) &&
      error.effect === "definitely_not_started" &&
      !execution.providerStarted &&
      !execution.emptyTurn.attempted &&
      execution.yieldCount === 0 &&
      attemptCount < MAX_LOCAL_RUN_START_ATTEMPTS &&
      !controller.signal.aborted
    ) {
      await this.#settleRuntimeStatusEvents(execution);
      await this.#commitDurably(() => this.#state.requeueLocalRun(runId));
      this.#unstartedRequeues.add(runId);
      intent.resolveFinished();
      this.#logger.log("warn", "local_run.start_retry_queued", {
        runId,
        attemptCount,
        maxAttempts: MAX_LOCAL_RUN_START_ATTEMPTS,
        error,
      });
      return;
    }
    const backgroundOnly = this.#isBackgroundOnly(execution);
    if (
      backgroundOnly &&
      error instanceof ProviderRunYieldedError &&
      !providerCleanupFailed &&
      !controller.signal.aborted
    ) {
      await this.#settleRuntimeStatusEvents(execution);
      if (attemptCount < MAX_BACKGROUND_RUN_RETRY_ATTEMPTS) {
        try {
          await this.#commitDurably(() => this.#state.requeueLocalRun(runId));
        } catch (requeueError) {
          if (await this.#reconcileRevocation(execution, requeueError)) {
            this.#finishRevokedExecution(execution);
            return;
          }
          throw requeueError;
        }
        intent.resolveFinished();
        this.#logger.log("warn", "local_run.yield_requeued", {
          runId,
          attemptCount,
          maxAttempts: MAX_BACKGROUND_RUN_RETRY_ATTEMPTS,
          yieldCount: execution.yieldCount,
          runKind: execution.kind,
        });
        return;
      }
      this.#logger.log("warn", "local_run.yield_retry_exhausted", {
        runId,
        attemptCount,
        maxAttempts: MAX_BACKGROUND_RUN_RETRY_ATTEMPTS,
        yieldCount: execution.yieldCount,
        runKind: execution.kind,
      });
    }
    // A chat took this Run's place before its Runtime started it. The Run
    // waits again; the chat, queued by its steer, is claimed first, so the
    // claim must not run before that steer settles.
    if (
      error instanceof LocalRunPreemptedError &&
      !providerCleanupFailed &&
      !execution.emptyTurn.attempted &&
      !controller.signal.aborted
    ) {
      await this.#settleRuntimeStatusEvents(execution);
      if (backgroundOnly && attemptCount >= MAX_BACKGROUND_RUN_RETRY_ATTEMPTS) {
        await Promise.allSettled(intent.preemptingSteers);
        this.#logger.log("warn", "local_run.preempt_retry_exhausted", {
          runId,
          attemptCount,
          maxAttempts: MAX_BACKGROUND_RUN_RETRY_ATTEMPTS,
          runKind: execution.kind,
        });
      } else {
        await this.#commitDurably(() => this.#state.requeueLocalRun(runId));
        if (execution.yieldCount === 0) this.#unstartedRequeues.add(runId);
        await Promise.allSettled(intent.preemptingSteers);
        intent.resolveFinished();
        this.#logger.log("info", "local_run.preempted", {
          runId,
          attemptCount,
          yielded: execution.yieldCount > 0,
        });
        return;
      }
    }
    // Stopped for process shutdown: report structured `process_interrupted` so
    // TeamHub L2 guardrails decide whether to auto-resume (or StartEpoch on error).
    if (
      !providerCleanupFailed &&
      controller.signal.reason instanceof LocalRunStoppedError &&
      controller.signal.reason.resumable
    ) {
      await this.#settleRuntimeStatusEvents(execution);
      await finishShutdownInterruptedRun({
        state: this.#state,
        logger: this.#logger,
        runId,
        attemptCount,
        runtimeType: this.#runtimeType,
      });
      intent.resolveFinished();
      return;
    }
    // Opening the Run status lets TeamHub persist and show the failure
    // even when the Run failed before its stream was opened.
    if (execution.runtimeStatusOpening) {
      execution.runtimeStatus ??= await execution.runtimeStatusOpening;
      execution.runtimeStatusOpening = null;
    }
    if (execution.runtimeStatus === null) {
      await this.#openRuntimeStatus(
        runId,
        execution.statusProvenance,
        execution.runContext.executionEpoch,
      );
    }
    try {
      await this.#settleRuntimeStatusEvents(execution);
      await this.#publishFinalUsageUpdate(execution);
      await this.#transitionGoalState(execution, "cancelled");
      terminal = failedRunTerminal(
        error,
        controller.signal,
        this.#runtimeType,
        { providerStarted: execution.providerStarted },
      );
      this.#logger.log("info", "local_run.finish_started", {
        runId,
        resultCode: terminal.type,
        observedAtUnixMs: Date.now(),
      });
      const settled = await this.#commitDurably(() =>
        this.#state.finishLocalRun(
          runId,
          terminal,
          sessionToPersistOnFinish(
            execution,
            this.#runtimeSession,
            runtimeSessionAwaitsFirstRun(this.#runtimeSession),
          ),
          this.#terminalRecoveryStop.signal,
        ),
      );
      if (settled === "upstream_canceled") {
        execution.upstreamCanceled = true;
        this.#finishRevokedExecution(execution, definitelyNotStarted);
        return;
      }
      this.#logger.log("info", "local_run.terminal_persisted", {
        runId,
        executionAttemptCount: attemptCount,
        observedAtUnixMs: Date.now(),
        resultCode: terminal.type,
      });
      if (definitelyNotStarted) {
        this.#reportInputDiscarded(
          runId,
          execution.observedMessages.map((message) => message.messageId),
        );
      }
      this.#reportTerminal(execution, terminal);
      intent.resolveFinished();
    } catch (terminalError) {
      if (
        !providerCleanupFailed &&
        (await this.#reconcileRevocation(execution, terminalError))
      ) {
        this.#finishRevokedExecution(execution, definitelyNotStarted);
        return;
      }
      throw new AggregateError(
        [error, terminalError],
        `Local Run "${runId}" execution and terminal persistence failed`,
        { cause: terminalError },
      );
    }
    const finishedAtUnixMs = Date.now();
    this.#logger.log(
      terminal.type === "canceled" ? "info" : "error",
      terminal.type === "canceled" ? "local_run.canceled" : "local_run.failed",
      {
        runId,
        durationMs: finishedAtUnixMs - execution.startedAt,
        finishedAtUnixMs,
        error,
        ...(error instanceof RuntimeExecutionError
          ? {
              errorType: error.name,
              ...error.diagnostics,
              failureCode: error.failure.code,
              runtimeType: error.failure.runtime_type,
              runtimeVersion: error.failure.runtime_version,
            }
          : {}),
      },
    );
  }

  #publishPreStartStatus(
    execution: LocalRunExecution,
    event: PreStartStatus,
  ): void {
    if (execution.run !== null) return;
    execution.preStartStatusActive = true;
    const stage = event.stage;
    if (stage === "retrying_model" || stage === "compacting_context") {
      const title =
        stage === "retrying_model" ? "model_retry" : "context_compaction";
      if (execution.startupActivity?.title === title) return;
      this.#finishStartupActivity(execution, "succeeded");
      const id = `startup-${randomUUID()}`;
      execution.startupActivity = { id, title };
      void this.#queuePreStartUpdate(execution, {
        type: "activity.started",
        kind: "recovery",
        activityId: id,
        title,
      });
      return;
    }
    // The Daemon reports a compaction that ends before run.started only as this
    // return to working.
    const compactionConfirmed =
      event.status === "working" &&
      execution.startupActivity?.title === "context_compaction";
    if (compactionConfirmed) this.#state.onSessionCompacted?.();
    this.#finishStartupActivity(execution, "succeeded", compactionConfirmed);
    void this.#queuePreStartUpdate(execution, {
      type: "status.changed",
      status: event.status,
      ...(stage === "loading_local_model" ? { stage } : {}),
      ...("title" in event && event.title !== undefined
        ? { title: event.title }
        : {}),
      ...("mcpDiagnosis" in event && event.mcpDiagnosis !== undefined
        ? { mcpDiagnosis: event.mcpDiagnosis }
        : {}),
    });
  }

  #finishStartupActivity(
    execution: LocalRunExecution,
    outcome: "succeeded" | "failed" | "canceled",
    compactionConfirmed = false,
  ): void {
    const phase = execution.startupActivity;
    if (!phase) return;
    delete execution.startupActivity;
    void this.#queuePreStartUpdate(execution, {
      type: "activity.finished",
      activityId: phase.id,
      outcome,
    });
    if (phase.title === "context_compaction") {
      if (outcome === "succeeded" && compactionConfirmed) {
        this.#notifyStartupCompactionSucceeded(phase.id);
      } else if (!execution.definitelyNotStarted) {
        this.#notifyStartupCompactionUncertain(phase.id);
      }
    }
  }

  #notifyStartupCompactionSucceeded(activityId: string): void {
    // Pre-start auto-compaction finished without emitting native compaction
    // activity events; notify run-event observers (e.g. prompt-delivery
    // watermark reset) while discarding status updates handled separately.
    this.#onRunEvent({
      type: "activity.started",
      kind: "recovery",
      activityId,
      title: "context_compaction",
    });
    this.#onRunEvent({
      type: "activity.finished",
      activityId,
      outcome: "succeeded",
    });
  }

  #notifyStartupCompactionUncertain(activityId: string): void {
    // Pre-start auto-compaction started before the Run failed or was canceled
    // without confirming completion; notify observers with outcome "canceled"
    // so previously confirmed watermarks escalate to resend_required instead of
    // clearing to absent/NULL.
    this.#onRunEvent({
      type: "activity.started",
      kind: "recovery",
      activityId,
      title: "context_compaction",
    });
    this.#onRunEvent({
      type: "activity.finished",
      activityId,
      outcome: "canceled",
    });
  }

  #queuePreStartUpdate(
    execution: LocalRunExecution,
    update: RuntimeStatusUpdate,
  ): Promise<void> {
    const session = execution.runtimeStatus ?? execution.runtimeStatusOpening;
    const prior = execution.preStartStatusPublish ?? Promise.resolve();
    execution.preStartStatusPublish = prior
      .then(async () => {
        const statusSession = await session;
        if (execution.upstreamCanceled) return;
        // Queue hints are advisory and never trigger revocation recovery.
        if ("queueAhead" in update) {
          if (execution.controller.signal.aborted) return;
          await statusSession?.publish([update]);
          return;
        }
        try {
          await statusSession?.publish(
            [update],
            this.#state.reconcileRevokedLocalRun
              ? (error) => this.#reconcileRevocation(execution, error)
              : undefined,
          );
        } catch (error) {
          if (!(await this.#reconcileRevocation(execution, error))) throw error;
        }
      })
      .catch((error: unknown) => {
        this.#logger.log("warn", "runtime_status.event_offer_failed", {
          runId: execution.runId,
          eventTypes: [update.type],
          error,
        });
      });
    return execution.preStartStatusPublish;
  }

  #openRuntimeStatus(
    runId: string,
    provenance: { readonly sourceInboxIds: readonly string[] },
    epoch: ProviderRunContext["executionEpoch"],
    options?: {
      readonly initialStatus?: Extract<
        RuntimeStatusUpdate,
        { readonly type: "status.changed" }
      >;
    },
  ): Promise<RuntimeStatusSession | null> {
    if (!this.#runtimeStatusPublisher || !this.#executionContextRef || !epoch) {
      return Promise.resolve(null);
    }
    const existing = this.#openedRuntimeStatusSessions.get(runId);
    if (existing) {
      return existing;
    }
    const opening = this.#runtimeStatusPublisher
      .open({
        executionId: runId,
        ref: this.#executionContextRef,
        epoch,
        sourceInboxIds: provenance.sourceInboxIds,
        ...(options?.initialStatus === undefined
          ? {}
          : { initialStatus: options.initialStatus }),
      })
      .catch((error: unknown) => {
        this.#openedRuntimeStatusSessions.delete(runId);
        this.#logger.log("warn", "runtime_status.open_failed", {
          runId,
          error,
        });
        return null;
      });
    this.#openedRuntimeStatusSessions.set(runId, opening);
    return opening;
  }

  // A Runtime status update is advisory: it drives the Room activity indicator
  // and the Run's status events. Publishing inside the Run event loop would let
  // a slow TeamHub write backpressure the Run event stream, the provider event
  // mapper and finally the provider transport, whose overflow aborts the Turn.
  // The event loop therefore only enqueues, and a separate drain publishes
  // batches serially, so status latency stops at this boundary. The method
  // settles after the drain has offered the admitted batches. The injected
  // Run-event projection is a mandatory port,
  // not advisory: the single provider stream is always consumed and projected
  // once per event even when the status session is absent or failed to open.
  // Only publication is conditional on a session.
  async #consumeRuntimeStatusEvents(
    runId: string,
    events: AsyncIterable<RunEvent>,
    readyStatus: Promise<RuntimeStatusSession | null>,
    reconcileRevocation: (error: unknown) => Promise<boolean>,
    timeline: RunTimeline,
    replyDelivery: ReplyDelivery,
    startupCompactionId: string | undefined,
    onFirstOutput?: () => void,
    emptyTurnState?: EmptyTurnState,
    onProgressEvent?: (event: RunEvent) => void,
    waitingBackgroundWatchdog?: {
      readonly idleTimeoutMs: number;
      readonly humanApprovalWaitRelay?: HumanApprovalWaitRelay;
      readonly signal: AbortSignal;
      readonly onTimeout: (snapshot: WaitingBackgroundTimeoutSnapshot) => void;
    },
    deferFinalUsage = false,
    onUnresolvedStartupCompaction?: (
      activityId: string,
      cleanStream: boolean,
    ) => void,
  ): Promise<void> {
    let canPublish = !!this.#runtimeStatusPublisher;
    let pending: RuntimeStatusUpdate[] = [];
    const openActivities = new Set<string>();
    const openNativeCompactions = new Set<string>();
    if (startupCompactionId) openActivities.add(startupCompactionId);
    let nativeCompactionId: string | undefined;
    let wake: (() => void) | null = null;
    let closed = false;
    let revoked = false;
    let streamFailed = false;
    let shed = 0;
    let firstOutputObserved = false;
    const notify = (): void => {
      const resume = wake;
      wake = null;
      resume?.();
    };
    const enqueue = (update: RuntimeStatusUpdate): void => {
      if (!canPublish) return;
      if ("activityId" in update) {
        const requiresOpenActivity = update.type !== "activity.started";
        if (openActivities.has(update.activityId) !== requiresOpenActivity) {
          shed += 1;
          return;
        }
        if (update.type === "activity.finished")
          openActivities.delete(update.activityId);
      }
      // Each admitted start reserves its finish even after the drain takes the start.
      const reserved =
        openActivities.size + (update.type === "activity.started" ? 1 : 0);
      pending.push(update);
      if (pending.length + reserved > MAX_PENDING_RUNTIME_STATUS_UPDATES) {
        const before = pending.length;
        pending = coalescePendingStatusUpdates(pending);
        if (pending.length + reserved > MAX_PENDING_RUNTIME_STATUS_UPDATES) {
          pending = shedClosedActivity(pending);
        }
        shed += before - pending.length;
        if (pending.length + reserved > MAX_PENDING_RUNTIME_STATUS_UPDATES) {
          // The newest event always survives coalescing. A finish uses its reservation.
          pending.pop();
          shed += 1;
          return;
        }
      }
      if (update.type === "activity.started")
        openActivities.add(update.activityId);
      notify();
    };
    const drain = (async (): Promise<void> => {
      const statusSession = await readyStatus;
      if (!statusSession) {
        canPublish = false;
        pending = [];
        return;
      }
      for (;;) {
        // Everything queued while the previous batch was in flight goes
        // out together, so a burst of updates costs one TeamHub write.
        const batch = pending.splice(0, MAX_RUNTIME_STATUS_BATCH);
        if (batch.length === 0) {
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        if (revoked) continue;
        try {
          await statusSession.publish(
            batch,
            this.#state.reconcileRevokedLocalRun
              ? reconcileRevocation
              : undefined,
          );
        } catch (error) {
          try {
            if (await reconcileRevocation(error)) {
              revoked = true;
              continue;
            }
          } catch (reconcileError) {
            this.#logger.log(
              "warn",
              "runtime_status.revocation_reconcile_failed",
              {
                runId,
                error: reconcileError,
              },
            );
          }
          this.#logger.log("warn", "runtime_status.event_offer_failed", {
            runId,
            eventTypes: batch.map((update) => update.type),
            error,
          });
        }
      }
    })();
    const cancelUnfinishedCompaction = () => {
      if (!startupCompactionId) return;
      enqueue({
        type: "activity.finished",
        activityId: startupCompactionId,
        outcome: "canceled",
      });
      startupCompactionId = undefined;
    };
    const watchdog = waitingBackgroundWatchdog
      ? new WaitingBackgroundWatchdog({
          idleTimeoutMs: waitingBackgroundWatchdog.idleTimeoutMs,
          onTimeout: (snapshot) => {
            if (revoked || closed || waitingBackgroundWatchdog.signal.aborted) {
              return;
            }
            let finishedAnyOpen = false;
            for (const activity of snapshot.openActivities) {
              if (!openActivities.has(activity.activityId)) continue;
              enqueue({
                type: "activity.finished",
                activityId: activity.activityId,
                outcome: "failed",
                content: [
                  {
                    format: "text",
                    label: "Timeout",
                    content: snapshot.activityNoticeText,
                  },
                ],
              });
              finishedAnyOpen = true;
            }
            if (!finishedAnyOpen) {
              const timeoutActivityId = `waiting-bg-timeout-${randomUUID().slice(0, 12)}`;
              enqueue({
                type: "activity.started",
                activityId: timeoutActivityId,
                kind: "recovery",
                title: "waiting_background_timeout",
                content: [
                  {
                    format: "text",
                    label: "Timeout",
                    content: snapshot.activityNoticeText,
                  },
                ],
              });
              enqueue({
                type: "activity.finished",
                activityId: timeoutActivityId,
                outcome: "failed",
              });
            }
            waitingBackgroundWatchdog.onTimeout(snapshot);
          },
        })
      : null;
    const disposeWatchdogOnAbort = () => watchdog?.dispose();
    const detachHumanApprovalRelay =
      watchdog && waitingBackgroundWatchdog?.humanApprovalWaitRelay
        ? waitingBackgroundWatchdog.humanApprovalWaitRelay.attach(watchdog)
        : undefined;
    if (watchdog && waitingBackgroundWatchdog) {
      if (waitingBackgroundWatchdog.signal.aborted) {
        watchdog.dispose();
      } else {
        waitingBackgroundWatchdog.signal.addEventListener(
          "abort",
          disposeWatchdogOnAbort,
          { once: true },
        );
      }
    }
    try {
      for await (const event of events) {
        if (revoked) break;
        watchdog?.observe(event);
        // First substantive output observed by the executor, not browser paint or TTFT.
        if (
          !firstOutputObserved &&
          ((event.type === "message.delta" && event.delta.length > 0) ||
            event.type === "tool.called")
        ) {
          firstOutputObserved = true;
          onFirstOutput?.();
          const receivedAtUnixMs = Date.now();
          this.#logger.log("info", "local_run.first_output", {
            runId,
            observedAtUnixMs: receivedAtUnixMs,
            ...(event.observedAtUnixMs === undefined
              ? {}
              : { providerObservedAtUnixMs: event.observedAtUnixMs }),
            eventType: event.type,
          });
        }
        timeline.observe(event);
        if (shouldCheckMidTurnUsage(event)) {
          const midTurnUsage = timeline.takeMidTurnUsageUpdate();
          if (midTurnUsage) enqueue(midTurnUsage);
        }
        replyDelivery.observe(event);
        observeToolActivity(event, emptyTurnState);
        onProgressEvent?.(event);
        // The first native compaction continues the recovery already visible during startup.
        if (
          event.type === "activity.started" &&
          event.kind === "recovery" &&
          event.title === "context_compaction"
        ) {
          nativeCompactionId = event.activityId;
          openNativeCompactions.add(event.activityId);
        } else if (
          startupCompactionId &&
          !nativeCompactionId &&
          event.type !== "run.started"
        ) {
          if (event.type === "run.failed") {
            onUnresolvedStartupCompaction?.(startupCompactionId, false);
          } else {
            this.#notifyStartupCompactionSucceeded(startupCompactionId);
          }
          cancelUnfinishedCompaction();
        }
        if (event.type === "activity.finished") {
          openNativeCompactions.delete(event.activityId);
          if (
            event.activityId === nativeCompactionId &&
            event.outcome === "succeeded"
          ) {
            this.#state.onSessionCompacted?.();
          }
        }
        for (const update of this.#onRunEvent(event)) {
          if (
            startupCompactionId &&
            "activityId" in update &&
            update.activityId === nativeCompactionId
          ) {
            if (update.type !== "activity.started")
              enqueue({ ...update, activityId: startupCompactionId });
            if (update.type === "activity.finished")
              startupCompactionId = undefined;
          } else enqueue(update);
        }
      }
    } catch (error) {
      streamFailed = true;
      this.#logger.log("warn", "runtime_status.event_stream_failed", {
        runId,
        error,
      });
    } finally {
      detachHumanApprovalRelay?.();
      watchdog?.dispose();
      if (waitingBackgroundWatchdog) {
        waitingBackgroundWatchdog.signal.removeEventListener(
          "abort",
          disposeWatchdogOnAbort,
        );
      }
      for (const activityId of openNativeCompactions) {
        this.#onRunEvent({
          type: "activity.finished",
          activityId,
          outcome: "canceled",
        });
      }
      openNativeCompactions.clear();
      if (startupCompactionId && !nativeCompactionId) {
        onUnresolvedStartupCompaction?.(
          startupCompactionId,
          !revoked && !streamFailed,
        );
      }
      cancelUnfinishedCompaction();
      const trailingUsage = deferFinalUsage
        ? timeline.takePendingUsageUpdate()
        : timeline.takeFinalUsageUpdate();
      if (trailingUsage) enqueue(trailingUsage);
      closed = true;
      notify();
      await drain;
      if (shed > 0) {
        this.#logger.log("warn", "runtime_status.updates_shed", {
          runId,
          shed,
        });
      }
    }
  }

  async #publishFinalUsageUpdate(execution: LocalRunExecution): Promise<void> {
    const finalUsage = execution.runTimeline?.takeFinalUsageUpdate();
    if (!finalUsage) return;
    if (execution.runtimeStatusOpening) {
      try {
        execution.runtimeStatus ??= await execution.runtimeStatusOpening;
      } catch (error) {
        this.#logger.log("warn", "runtime_status.final_usage_failed", {
          runId: execution.runId,
          error,
        });
      }
      execution.runtimeStatusOpening = null;
    }
    const status = execution.runtimeStatus;
    if (!status) return;
    const reconcileRevocation = (error: unknown) =>
      this.#reconcileRevocation(execution, error);
    try {
      await status.publish(
        [finalUsage],
        this.#state.reconcileRevokedLocalRun ? reconcileRevocation : undefined,
      );
    } catch (error) {
      try {
        if (await reconcileRevocation(error)) {
          return;
        }
      } catch (reconcileError) {
        this.#logger.log("warn", "runtime_status.revocation_reconcile_failed", {
          runId: execution.runId,
          error: reconcileError,
        });
      }
      this.#logger.log("warn", "runtime_status.final_usage_failed", {
        runId: execution.runId,
        error,
      });
    }
  }

  async #transitionGoalState(
    execution: LocalRunExecution,
    nextStatus: "completed" | "cancelled",
  ): Promise<void> {
    const current = execution.goalState;
    if (!current || current.status !== "active") return;
    const next: GoalState = {
      ...current,
      status: nextStatus,
      updated_at: new Date().toISOString(),
    };
    execution.goalState = next;
    if (execution.runtimeStatusOpening) {
      try {
        execution.runtimeStatus ??= await execution.runtimeStatusOpening;
      } catch {
        // Opening errors are logged by the status lifecycle; do not block finish.
      }
      execution.runtimeStatusOpening = null;
    }
    const status = execution.runtimeStatus;
    if (!status) return;
    const reconcileRevocation = (error: unknown) =>
      this.#reconcileRevocation(execution, error);
    try {
      await status.publish(
        [{ type: "status.changed", status: "working", goalState: next }],
        this.#state.reconcileRevokedLocalRun ? reconcileRevocation : undefined,
      );
    } catch (error) {
      try {
        if (await reconcileRevocation(error)) {
          return;
        }
      } catch {
        // Best effort.
      }
      this.#logger.log("warn", "runtime_status.goal_state_publish_failed", {
        runId: execution.runId,
        goalStatus: nextStatus,
        error,
      });
    }
  }

  /** Merges confirmed applied steers preserved from an interrupted session recovery onto a claim without gating on #firstSessionRun (so an intervening chat running first in the replacement session cannot drop them) and without duplicating inputs already returned by TeamHub. */
  #mergeRecoveredSteerMessages(
    runId: string,
    claimedMessages: NonEmptyReadonlyArray<Message>,
    claimedAppliedSteers?: readonly Message[],
  ): NonEmptyReadonlyArray<Message> {
    const recovered = this.#peekRecoveredSteerMessages?.(runId);
    if (!claimedAppliedSteers?.length && !recovered?.length)
      return claimedMessages;
    const seen = new Set(claimedMessages.map((message) => message.messageId));
    const extras: Message[] = [];
    for (const source of [claimedAppliedSteers, recovered]) {
      if (!source?.length) continue;
      for (const message of source) {
        if (seen.has(message.messageId)) continue;
        seen.add(message.messageId);
        extras.push(message);
      }
    }
    return extras.length > 0
      ? [claimedMessages[0], ...claimedMessages.slice(1), ...extras]
      : claimedMessages;
  }

  /** Ordered input contributions right before Runtime formatting. */
  #prepareMessages(
    messages: NonEmptyReadonlyArray<Message>,
    runId: string,
  ): NonEmptyReadonlyArray<Message> {
    const context: PrepareInputContext = { runId };
    return [
      this.#prepareInput(messages[0], context),
      ...messages
        .slice(1)
        .map((message) => this.#prepareInput(message, context)),
    ];
  }

  /**
   * A Room Agent speaks only through TeamHub message writes, so a finished
   * Provider turn is not a succeeded Run when a Human who mentioned it is
   * waiting and the Room has nothing to show: every write attempt failed
   * (`reply_undelivered`), or no write reached the Room without a failed write
   * (`reply_not_sent`). Its final text is private scratch and is not posted for
   * it. Because activity classification inspects shell text for display and can
   * miss compound scripts or decision cards, TeamHub confirms whether a visible
   * reply landed before failing the Run unless the Stop hook already confirmed
   * delivery. An explicitly declined send or native write needs positive
   * confirmation even after a progress write. After the Stop hook blocked
   * without a refusal or native write, a
   * delivered write may still be only a --continuing acknowledgement, so
   * TeamHub is asked too; only its definite answer fails the Run then. Task
   * Runs report through their final response and keep it.
   */
  async #completedTerminal(
    execution: LocalRunExecution,
    finalResponse: string,
    replyDelivery: ReplyDelivery,
  ): Promise<LocalRunTerminal> {
    const { runId, stopHook, worktreeSummary } = execution;
    const roomRun =
      !isSilentResultsMode(execution.resultsToMode) &&
      requiresMetaReplyDeliveryCheck(
        this.#executionContextRef,
        execution.emptyTurn.intentionalSilence,
      );
    const suspectedUndelivered =
      roomRun && !stopHook.replyConfirmed && replyDelivery.replyUndelivered;
    const suspectedNotSent =
      roomRun &&
      !stopHook.replyConfirmed &&
      !suspectedUndelivered &&
      (replyDelivery.replyNotSent ||
        (replyDelivery.awaitingHuman &&
          (replyDelivery.messageWriteDeclined ||
            replyDelivery.requiresReplyConfirmation)));
    const blockedUnconfirmed =
      roomRun &&
      stopHook.blocked &&
      !stopHook.replyConfirmed &&
      replyDelivery.awaitingHuman &&
      !suspectedUndelivered &&
      !suspectedNotSent;
    let confirmedReplied = false;
    let checkedNotReplied = false;
    if (suspectedUndelivered || suspectedNotSent || blockedUnconfirmed) {
      try {
        confirmedReplied = await this.#state.hasLocalRunReplied(
          runId,
          this.#terminalRecoveryStop.signal,
          ...(replyDelivery.messageWriteDeclined ||
          replyDelivery.requiresReplyConfirmation
            ? [awaitedReplyInboxIds(execution.observedMessages)]
            : []),
        );
        checkedNotReplied = !confirmedReplied;
      } catch (error) {
        this.#logger.log("warn", "local_run.reply_check_failed", {
          runId,
          error,
        });
      }
    }
    if (
      stopHook.blocked &&
      (stopHook.replyConfirmed ||
        confirmedReplied ||
        (!replyDelivery.messageWriteDeclined &&
          !replyDelivery.requiresReplyConfirmation &&
          replyDelivery.counts().deliveredMessageWrites > 0)) &&
      !checkedNotReplied
    ) {
      this.#logger.log("info", "local_run.stop_hook_recovered", { runId });
    }
    const undelivered = suspectedUndelivered && !confirmedReplied;
    if (replyDelivery.hasFailures) {
      this.#logger.log("warn", "local_run.teamhub_messages_failed", {
        runId,
        ...replyDelivery.counts(),
        replyUndelivered: undelivered,
        finalResponseLength: finalResponse.length,
      });
    }
    if (undelivered) {
      return {
        type: "failed",
        error: "Agent reply was not delivered to the Room",
        failure: runFailure("reply_undelivered", this.#runtimeType),
      };
    }
    if (
      (suspectedNotSent && !confirmedReplied) ||
      (blockedUnconfirmed && checkedNotReplied)
    ) {
      this.#logger.log("warn", "local_run.reply_not_sent", {
        runId,
        ...replyDelivery.counts(),
        stopHookBlocked: stopHook.blocked,
        finalResponseLength: finalResponse.length,
      });
      return {
        type: "failed",
        error: "Agent ended its turn without sending a reply to the Room",
        failure: runFailure("reply_not_sent", this.#runtimeType),
      };
    }
    return succeededRunResult(finalResponse, worktreeSummary);
  }

  #reportTerminal(
    execution: LocalRunExecution,
    terminal: LocalTurnTerminal,
    contextTokens?: number,
  ): void {
    execution.terminalReported = true;
    try {
      if (contextTokens === undefined)
        this.#onRunTerminal?.(execution.runId, terminal);
      else this.#onRunTerminal?.(execution.runId, terminal, contextTokens);
    } catch (error) {
      this.#logger.log("warn", "local_run.terminal_callback_failed", {
        runId: execution.runId,
        error,
      });
    }
  }

  #reportInputDiscarded(
    runId: string,
    messageIds: readonly string[],
    outcome?: RunInputDiscardedOutcome,
  ): void {
    try {
      this.#onRunInputDiscarded?.(runId, messageIds, outcome);
    } catch (error) {
      this.#logger.log("warn", "local_run.input_discard_callback_failed", {
        runId,
        error,
      });
    }
  }

  async #applySteer(
    groupId: string,
    messages: NonEmptyReadonlyArray<Message>,
    stopSignal: AbortSignal,
    expectedSourceInboxId?: string,
    preempt?: {
      readonly intent: ActiveRunIntent;
      readonly nextActivation: Promise<ActiveExecution | null>;
    },
  ): Promise<void> {
    const intent = preempt?.intent ?? this.#activeRunIntent;
    if (!intent) {
      await this.#enqueueSteer(groupId, messages);
      return;
    }

    const target = preempt
      ? await preempt.nextActivation
      : (this.#activeExecution ?? (await intent.providerReady));
    if (
      !target ||
      !target.acceptingSteers ||
      stopSignal.aborted ||
      // Enforce same-Inbox isolation: never steer across Room / Thread inboxes.
      (expectedSourceInboxId !== undefined &&
        !target.sourceInboxIds.has(expectedSourceInboxId))
    ) {
      if (expectedSourceInboxId === undefined) await intent.finished;
      await this.#enqueueSteer(groupId, messages);
      return;
    }
    if (preempt) intent.priority.raise(runPriorities.chat);

    const operation = this.#applyProviderSteer(
      target,
      groupId,
      messages,
      stopSignal,
    );
    target.steerOperations.add(operation);
    try {
      await operation;
    } finally {
      target.steerOperations.delete(operation);
    }
  }

  async #applyProviderSteer(
    target: ActiveExecution,
    groupId: string,
    messages: NonEmptyReadonlyArray<Message>,
    stopSignal: AbortSignal,
  ): Promise<void> {
    try {
      await this.#commit(() =>
        this.#state.assignSteerRun(groupId, target.runId),
      );
    } catch (error) {
      if (
        error instanceof TeamHubRuntimeStateError &&
        error.status === 409 &&
        error.code === "AGENT_RUNTIME_CONFLICT"
      ) {
        await this.#enqueueSteer(groupId, messages);
        this.#logger.log("warn", "local_run.trusted_steer_enqueued", {
          groupId,
          runId: target.runId,
          error,
        });
        return;
      }
      throw error;
    }
    const provenance = provenanceOf(messages);
    const signal = AbortSignal.any([stopSignal, target.controller.signal]);
    let attempted = false;
    try {
      signal.throwIfAborted();
      // Input contribution/format failures land on the definitely-not-applied
      // boundary below: the committed steer assignment is folded back into a
      // queued Run instead of hanging.
      const input: AgentInput = {
        type: "text",
        text: formatMessagesForRuntime(
          this.#prepareMessages(messages, target.runId),
          this.#executionContextRef,
        ),
      };
      attempted = true;
      await this.#provider.steer(target.run, {
        input,
        signal,
        runContext: Object.freeze({
          executionRunRef: target.runId,
          executionAttemptCount: target.executionAttemptCount,
          ...(target.executionEpoch
            ? { executionEpoch: target.executionEpoch }
            : {}),
          messageIds: invocationMessageIds(messages),
          ...documentReferenceContext(messages),
          sourceInboxIds: Object.freeze([...target.sourceInboxIds]),
        }),
      });
      for (const inboxId of provenance.sourceInboxIds) {
        target.sourceInboxIds.add(inboxId);
      }
      target.inputs.push(input);
      target.observedMessages.push(...messages);
      target.replyDelivery.observeInputs(messages);
      if (messages.some(awaitsReply)) {
        target.stopHook.replyConfirmed = false;
      }
      if (batchHasCancelGoal(messages)) {
        await target.onSoftCancelGoal();
      }
      this.#preparation.report({
        runId: target.runId,
        sourceInboxIds: Object.freeze([...target.sourceInboxIds]),
      });
    } catch (error) {
      if (
        !attempted ||
        (error instanceof Error &&
          "effect" in error &&
          error.effect === "definitely_not_applied")
      ) {
        this.#reportInputDiscarded(
          target.runId,
          messages.map((message) => message.messageId),
        );
        await this.#enqueueSteer(groupId, messages);
        this.#logger.log("warn", "local_run.trusted_steer_enqueued", {
          groupId,
          runId: target.runId,
          error,
        });
        return;
      }
      this.#reportInputDiscarded(
        target.runId,
        messages.map((message) => message.messageId),
        "uncertain",
      );
      await this.#commit(() =>
        this.#state.completeSteer(groupId, target.runId, "uncertain"),
      );
      this.#logger.log("warn", "local_run.steer_uncertain", {
        groupId,
        runId: target.runId,
        error,
      });
      return;
    }
    await this.#commit(() =>
      this.#state.completeSteer(groupId, target.runId, "applied"),
    );
  }

  async #enqueueSteer(
    groupId: string,
    messages: NonEmptyReadonlyArray<Message>,
  ): Promise<void> {
    await this.#commit(() => this.#state.enqueueSteer(groupId, messages));
    this.notifyWorkAvailable();
  }

  async #settleProviderSteers(target: ActiveExecution): Promise<void> {
    if (target.steerOperations.size === 0) return;
    await Promise.allSettled([...target.steerOperations]);
  }

  #scheduleLoopRetry(): void {
    if (this.#loopRetryTimer || this.#drainRequested) return;
    const delayMs = Math.min(
      LOCAL_RUN_LOOP_RETRY_MAX_MS,
      LOCAL_RUN_LOOP_RETRY_BASE_MS * 2 ** this.#loopRetryAttempt,
    );
    this.#loopRetryAttempt += 1;
    this.#logger.log("warn", "local_run.loop_retry_scheduled", {
      delayMs,
      attempt: this.#loopRetryAttempt,
    });
    this.#loopRetryTimer = setTimeout(() => {
      this.#loopRetryTimer = null;
      this.#ensureRunning();
    }, delayMs);
    this.#loopRetryTimer.unref?.();
  }

  #cancelLoopRetry(): void {
    if (!this.#loopRetryTimer) return;
    clearTimeout(this.#loopRetryTimer);
    this.#loopRetryTimer = null;
  }

  async #commit<T>(operation: () => T | PromiseLike<T>): Promise<T> {
    return await operation();
  }

  async #commitDurably<T>(operation: () => T | PromiseLike<T>): Promise<T> {
    return await operation();
  }

  #notifyActivityChanged(): void {
    try {
      this.#onActivityChanged?.();
    } catch {
      // Activity observation must not change Local Run semantics.
    }
  }

  #createRunIntent(
    runId: string,
    sourceInboxIds: readonly string[],
    kind: ReturnType<typeof runKind>,
  ): ActiveRunIntent {
    const controller = new AbortController();
    const providerReady = deferred<ActiveExecution | null>();
    const finished = deferred<void>();
    let activation = deferred<ActiveExecution | null>();
    let ended = false;
    // A failed durable terminal transition is observed only by a concurrent steer.
    void finished.promise.catch(() => undefined);
    const intent: ActiveRunIntent = {
      controller,
      finished: finished.promise,
      providerReady: providerReady.promise,
      rejectFinished: finished.reject,
      resolveFinished: () => finished.resolve(undefined),
      resolveProviderReady: providerReady.resolve,
      runId,
      kind,
      sourceInboxIds: new Set(sourceInboxIds),
      priority: new RunPriority(runPriorities[kind]),
      preemption: new AbortController(),
      preemptingSteers: new Set(),
      nextActivation: () =>
        ended ? Promise.resolve(null) : activation.promise,
      resolveActivation: (execution) => {
        if (ended) return;
        activation.resolve(execution);
        if (execution) activation = deferred();
        else ended = true;
      },
    };
    if (this.#stopRequested || this.#pendingCancellationRunIds.has(runId)) {
      controller.abort(
        this.#stopRequested
          ? (this.#stopError ?? new LocalRunStoppedError(false))
          : new LocalRunCancellationRequestedError(),
      );
    }
    return intent;
  }
}

const DESKTOP_QUIT_STOP_TASKS_REASON = "desktop_quit_stop_tasks";
const UPDATE_INSTALL_REASON = "update_install";
const HOST_RESTART_REASON = "host_restart";

interface StopTasksErrorCause {
  readonly code?: unknown;
  readonly message?: unknown;
}

function isDesktopQuitStopTasksError(error: unknown): boolean {
  if (!(error instanceof ProviderRunInterruptedError)) return false;
  const cause = error.cause;
  if (typeof cause !== "object" || cause === null) return false;
  const { code, message } = cause as StopTasksErrorCause;
  return code === "cancelled" && message === DESKTOP_QUIT_STOP_TASKS_REASON;
}

function hostRestartOrUpdateReason(
  error: unknown,
): typeof UPDATE_INSTALL_REASON | typeof HOST_RESTART_REASON | undefined {
  if (!(error instanceof ProviderRunInterruptedError)) return undefined;
  const cause = error.cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const { code, message } = cause as StopTasksErrorCause;
  if (
    code === UPDATE_INSTALL_REASON ||
    (code === "cancelled" && message === UPDATE_INSTALL_REASON)
  ) {
    return UPDATE_INSTALL_REASON;
  }
  if (
    code === HOST_RESTART_REASON ||
    (code === "cancelled" && message === HOST_RESTART_REASON)
  ) {
    return HOST_RESTART_REASON;
  }
  return undefined;
}

function coalescePendingStatusUpdates(pending: RuntimeStatusUpdate[]) {
  const retained: RuntimeStatusUpdate[] = [];
  const updated = new Set<string>();
  let hasNewerStatus = false;
  let hasNewerMcpDiagnosis = false;
  let hasNewerUsage = false;
  for (let index = pending.length - 1; index >= 0; index--) {
    const update = pending[index]!;
    if (update.type === "status.changed") {
      const carriesMcpDiagnosis =
        "mcpDiagnosis" in update && update.mcpDiagnosis !== undefined;
      if (carriesMcpDiagnosis) {
        if (hasNewerMcpDiagnosis) continue;
        hasNewerMcpDiagnosis = true;
      } else {
        if (hasNewerStatus) continue;
        hasNewerStatus = true;
      }
    } else if (update.type === "usage.updated") {
      if (hasNewerUsage) continue;
      hasNewerUsage = true;
    } else if (update.type === "activity.updated") {
      if (updated.has(update.activityId)) continue;
      updated.add(update.activityId);
    } else if ("activityId" in update) {
      // Progress can only supersede progress within the same lifecycle.
      updated.delete(update.activityId);
    }
    retained.push(update);
  }
  return retained.reverse();
}

function shedClosedActivity(pending: RuntimeStatusUpdate[]) {
  const starts = new Map<string, number>();
  for (const [end, update] of pending.entries()) {
    if (update.type === "activity.started") starts.set(update.activityId, end);
    if (update.type !== "activity.finished") continue;
    const start = starts.get(update.activityId);
    if (start !== undefined) {
      return pending.filter(
        (item, index) =>
          index < start ||
          index > end ||
          !("activityId" in item && item.activityId === update.activityId),
      );
    }
  }
  return pending;
}

const failedRunTerminal = (
  error: unknown,
  signal: AbortSignal,
  runtimeType: RuntimeExecutionFailure["runtime_type"],
  options?: { readonly providerStarted?: boolean },
) => {
  if (error instanceof ProviderRunCleanupError) {
    return {
      type: "failed",
      error: "Provider cancellation cleanup is unconfirmed",
      failure: runFailure(
        "cleanup_unconfirmed",
        runtimeType,
        error.cause instanceof Error
          ? formatStructuredErrorDetail(error.cause, {
              stage: "runtime_cleanup",
            })
          : undefined,
      ),
    } as const;
  }
  if (
    signal.reason instanceof LocalRunCancellationRequestedError ||
    signal.reason instanceof LocalRunStoppedError ||
    isDesktopQuitStopTasksError(error)
  ) {
    return { type: "canceled" } as const;
  }
  if (
    error instanceof LocalRunPreemptedError ||
    error instanceof ProviderRunYieldedError
  ) {
    return {
      type: "failed",
      error: "process_interrupted",
      failure: runFailure("interrupted", runtimeType),
    } as const;
  }
  const restartReason = hostRestartOrUpdateReason(error);
  if (restartReason) {
    return {
      type: "failed",
      error: restartReason,
      failure: runFailure(
        "interrupted",
        runtimeType,
        restartReason === UPDATE_INSTALL_REASON
          ? "Interrupted by desktop update installation (reason=update_install); check progress and retry."
          : "Interrupted by host restart (reason=host_restart); check progress and retry.",
      ),
    } as const;
  }
  return {
    type: "failed",
    failure: classifiedRunFailure(error, runtimeType, options),
    error:
      error instanceof ProviderRunInterruptedError
        ? "process_interrupted"
        : errorMessage(error),
  } as const;
};

const provenanceOf = (
  messages: NonEmptyReadonlyArray<Message>,
): RuntimeInputProvenance => ({
  sourceInboxIds: Object.freeze([
    ...new Set(messages.flatMap(({ sourceInboxIds }) => sourceInboxIds ?? [])),
  ]),
});

const documentReferenceContext = (
  messages: NonEmptyReadonlyArray<Message>,
): Pick<ProviderRunContext, "documentReferences"> => {
  const references = messages.flatMap(
    (message) => message.documentReferences ?? [],
  );
  return references.length ? { documentReferences: references } : {};
};

const invocationMessageIds = (
  messages: NonEmptyReadonlyArray<Message>,
): readonly string[] =>
  Object.freeze([
    ...new Set(
      messages.flatMap((message) =>
        message.invocationMessageIds?.length
          ? message.invocationMessageIds
          : [message.messageId],
      ),
    ),
  ]);

const toolRunContext = (
  runId: string,
  provenance: RuntimeInputProvenance,
): ToolRunContext => ({
  runId,
  sourceInboxIds: provenance.sourceInboxIds,
});

class LocalRunCancellationRequestedError extends Error {
  constructor() {
    super("Local Run cancellation requested");
    this.name = "LocalRunCancellationRequestedError";
  }
}

class LocalRunStoppedError extends Error {
  constructor(readonly resumable: boolean) {
    super("Local Run stopped");
    this.name = "LocalRunStoppedError";
  }
}

/** A chat took the place of a Run that had not reached its Runtime. */
class LocalRunPreemptedError extends Error {
  constructor() {
    super("Local Run gave its place to a chat");
    this.name = "LocalRunPreemptedError";
  }
}

class LocalRunLoopRetryableError extends Error {
  constructor(cause: unknown) {
    super("Local Run loop encountered a retryable infrastructure error", {
      cause,
    });
    this.name = "LocalRunLoopRetryableError";
  }
}

interface HumanApprovalWaitRelay {
  readonly onWaitChange: (change: {
    readonly token: string;
    readonly waiting: boolean;
  }) => void;
  readonly attach: (watchdog: WaitingBackgroundWatchdog) => () => void;
}

function createHumanApprovalWaitRelay(): HumanApprovalWaitRelay {
  const activeTokens = new Set<string>();
  let attached: WaitingBackgroundWatchdog | null = null;
  return {
    onWaitChange: ({ token, waiting }) => {
      if (!token) return;
      if (waiting) {
        activeTokens.add(token);
        attached?.pauseForHumanApproval(token);
      } else {
        activeTokens.delete(token);
        attached?.resumeFromHumanApproval(token);
      }
    },
    attach: (watchdog) => {
      attached = watchdog;
      for (const token of [...activeTokens]) {
        watchdog.pauseForHumanApproval(token);
      }
      return () => {
        if (attached === watchdog) {
          attached = null;
        }
      };
    },
  };
}
