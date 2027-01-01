import type { RunKind, RunPriority } from "../../model-tasks.js";
import { redactSensitiveText } from "../../sensitive-text.js";
import type { RuntimeHistoryOptions, RuntimeHistoryPage } from "./history.js";

export interface McpServerResource {
  name: string;
  url: string;
  toolNames: readonly string[];
  httpHeaders?: Readonly<Record<string, string>>;
}

export interface ProviderResourceBundle {
  mcpServers: readonly McpServerResource[];
  /** Exact package names of the Skills loaded for this activation. */
  skillNames?: readonly string[];
}

export type SandboxMode =
  | "read-only"
  | "workspace-write"
  | "danger-full-access";

export interface SessionFilesystemAccess {
  readonly readOnlyRoots: readonly string[];
  readonly readWriteRoots: readonly string[];
}

export interface SessionCommandEnvironment {
  readonly homeDirectory: string;
  readonly temporaryDirectory: string;
  readonly additionalPathEntries?: readonly string[];
  readonly mambaRootPrefix?: string;
  readonly condaPrefix?: string;
  readonly teamhubCli?: {
    readonly configPath: string;
    readonly profile?: string;
    readonly binDirectory?: string;
    readonly nodeDirectory?: string;
  };
}

export interface SessionSpec {
  workingDirectory: string;
  threadName: string;
  model?: string;
  reasoningEffort?: string;
  sandboxMode: SandboxMode;
  additionalWritableRoots?: readonly string[];
  filesystemAccess?: SessionFilesystemAccess;
  commandEnvironment?: SessionCommandEnvironment;
  networkAccess?: boolean;
  /** Exact destinations permitted for commands when general network access is denied. */
  networkAllowedDomains?: readonly string[];
  ephemeral?: boolean;
  baseInstructions?: string;
  developerInstructions?: string;
}

export type RuntimeSession = unknown;

/** A pending native identity must never be written to Runtime State. */
export const runtimeSessionAwaitsFirstRun = (
  session: RuntimeSession,
): boolean =>
  typeof session === "object" &&
  session !== null &&
  Object.hasOwn(session, "threadId") &&
  (session as { readonly threadId?: unknown }).threadId === "";

/**
 * The next Run on this session starts its native conversation. Claude/Pi can
 * checkpoint a reserved identity during warmup; its materialization flag
 * survives restart, so no separate handoff state is needed.
 */
export const runtimeSessionStartsFresh = (session: RuntimeSession): boolean =>
  runtimeSessionAwaitsFirstRun(session) ||
  (typeof session === "object" &&
    session !== null &&
    "lingerMaterialized" in session &&
    session.lingerMaterialized === false);

export const requireRuntimeSessionThreadId = (
  session: RuntimeSession,
): string => {
  if (
    typeof session !== "object" ||
    session === null ||
    !("threadId" in session) ||
    typeof (session as { readonly threadId?: unknown }).threadId !== "string" ||
    !(session as { readonly threadId: string }).threadId.trim()
  ) {
    throw new TypeError("RuntimeSession.threadId must be a non-empty string");
  }
  return (session as { readonly threadId: string }).threadId;
};

/** Per-run Agent CLI fields the Computer writes to `.teamhub/cli/run.json`. */
export interface CliRunContext {
  readonly run_id?: string;
  /** The Context the CLI acts for; the Computer writes it to config.json. */
  readonly scope: {
    readonly kind: "room" | "task" | "document";
    readonly id: string;
  };
}

/** Structured slash-command directives forwarded as top-level `runtime_directives` on `run.start`. */
export interface RuntimeDirectives {
  readonly runtime?: string;
  readonly commands: readonly string[];
  readonly prompt_body?: string;
}

export type GoalStateStatus = "active" | "completed" | "cancelled";

/** Structured lifecycle state for an Antigravity `/goal` Run. */
export interface GoalState {
  readonly status: GoalStateStatus;
  readonly objective?: string;
  readonly started_at?: string;
  readonly updated_at?: string;
}

export interface AgentInput {
  type: "text";
  text: string;
  /** Per-run CLI fields for the Computer's `run.json`; never sent inside the wire input. */
  cliRunContext?: CliRunContext;
  /** Structured slash-command directives forwarded on `run.start`; never sent inside the wire input. */
  runtimeDirectives?: RuntimeDirectives;
}

export interface ProviderRunContext {
  readonly cancellationRequested?: boolean;
  /** The durable claim attempt; old attempts cannot acquire a new execution binding. */
  readonly executionAttemptCount?: number;
  /** The Agent Service epoch that claimed the Run. */
  readonly executionEpoch?: string;
  readonly executionRunRef: string;
  readonly messageIds?: readonly string[];
  readonly documentReferences?: readonly {
    readonly documentId: string;
    readonly documentVersionId?: string;
  }[];
  readonly sourceInboxIds: readonly string[];
}

export interface RuntimeStopHookEvent {
  readonly runtime?: string;
  readonly attempt: number;
  readonly stopHookActive: boolean;
  readonly canDraftRoomReply?: true;
  readonly truncatedPartialReply?: true;
  /** Read-only probe before waiting on lingering background shell commands. */
  readonly backgroundWait?: boolean;
}

export type RuntimeStopHookDecision =
  | { readonly action: "allow"; readonly replyConfirmed?: boolean }
  | {
      readonly action: "block";
      readonly reason: string;
      readonly roomReply?: {
        readonly messageId: string;
        readonly body: string;
      };
      readonly truncatedReplyTarget?: {
        readonly messageId: string;
        readonly threadId?: string;
        readonly skipIfUnanswered?: true;
      };
    };

export type LocalRuntimeType =
  | "claude"
  | "codex"
  | "pi"
  | "antigravity"
  | "acp"
  | "gemini"
  | "cursor"
  | "opencode"
  | "hermes"
  | "dsh";

export function isSupportedLocalRuntimeType(
  value: unknown,
): value is LocalRuntimeType {
  return (
    value === "codex" ||
    value === "claude" ||
    value === "pi" ||
    value === "antigravity" ||
    value === "acp" ||
    value === "gemini" ||
    value === "cursor" ||
    value === "opencode" ||
    value === "hermes" ||
    value === "dsh"
  );
}

export const ALL_LOCAL_RUNTIME_TYPES: readonly LocalRuntimeType[] = [
  "claude",
  "codex",
  "pi",
  "antigravity",
  "acp",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
];

export interface LocalRuntimeTraits {
  readonly sessionIdentityMode: "server_assigned" | "client_assigned";
  readonly supportsIdleCompaction: boolean;
  readonly supportsModelInvoke: boolean;
  readonly supportsDetachedHistory: boolean;
  readonly supportsTurnSteering: boolean;
}

export const LOCAL_RUNTIME_TRAITS: Readonly<
  Record<LocalRuntimeType, LocalRuntimeTraits>
> = {
  codex: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: true,
    supportsModelInvoke: true,
    supportsDetachedHistory: true,
    supportsTurnSteering: true,
  },
  claude: {
    sessionIdentityMode: "client_assigned",
    supportsIdleCompaction: true,
    supportsModelInvoke: true,
    supportsDetachedHistory: true,
    supportsTurnSteering: false,
  },
  pi: {
    sessionIdentityMode: "client_assigned",
    supportsIdleCompaction: true,
    supportsModelInvoke: true,
    supportsDetachedHistory: true,
    supportsTurnSteering: false,
  },
  antigravity: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: true,
    supportsModelInvoke: true,
    supportsDetachedHistory: true,
    supportsTurnSteering: true,
  },
  acp: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: false,
    supportsModelInvoke: false,
    supportsDetachedHistory: false,
    supportsTurnSteering: false,
  },
  gemini: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: false,
    supportsModelInvoke: false,
    supportsDetachedHistory: false,
    supportsTurnSteering: false,
  },
  cursor: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: false,
    supportsModelInvoke: false,
    supportsDetachedHistory: false,
    supportsTurnSteering: false,
  },
  opencode: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: false,
    supportsModelInvoke: false,
    supportsDetachedHistory: false,
    supportsTurnSteering: false,
  },
  hermes: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: false,
    supportsModelInvoke: false,
    supportsDetachedHistory: false,
    supportsTurnSteering: false,
  },
  dsh: {
    sessionIdentityMode: "server_assigned",
    supportsIdleCompaction: false,
    supportsModelInvoke: false,
    supportsDetachedHistory: false,
    supportsTurnSteering: false,
  },
};

export interface PreviousRuntimeSession {
  readonly providerType: LocalRuntimeType;
  readonly sessionId: string;
}

export interface ExecutionSpec {
  /** Process-local monotonic acceptance time; never persisted or sent over the wire. */
  acceptedAtMonotonicMs?: number;
  /** Superseded native session whose local transcript a fresh start may export (current Daemon builds write ./playground/.previous-context/<idx>.md and inject its path in <system-reminder>). */
  previousSession?: PreviousRuntimeSession;
  /** What queued the Run, for model scheduling; never sent over the wire. */
  runKind?: RunKind;
  /** The Run's live queue priority; absent, its kind's. */
  priority?: RunPriority;
  /** Revalidate the live claim after readmission and before resuming its native session. */
  beforeYieldResume?: () => Promise<void>;
  /**
   * Gives back the place of a Run that has not been sent to its Runtime:
   * aborting it stops the waits before the start, and the start rejects with
   * its reason. It has no effect once the start is sent.
   */
  preemptSignal?: AbortSignal;
  /** Evaluated before a Runtime finishes a turn when stop interception is active. */
  onStopHook?: (
    event: RuntimeStopHookEvent,
    signal: AbortSignal,
  ) => Promise<RuntimeStopHookDecision>;
  /** Receives pre-start status updates emitted before run.started (e.g. local model loading). */
  onPreStartStatus?: (event: PreStartStatus) => void;
  /** Called while waiting behind active/queued work before provider readiness. */
  onQueueWait?: (queueAhead: number) => void;
  /** Called when a human-blocking interaction begins or ends so execution watchdogs pause active timers. */
  onHumanApprovalWaitChange?: (change: {
    readonly token: string;
    readonly waiting: boolean;
  }) => void;
  /** Optional per-Run reasoning effort override (same harness and model). */
  reasoningEffortOverride?: string;
  /** Optional per-Run model override (same harness, e.g. Routine model_override). */
  modelOverride?: string;
  /** When true, runs in a clean isolated ephemeral session without loading or overwriting the Room's saved session checkpoint. */
  freshSession?: boolean;
  /** Marks a bounded zero-tool continuation turn after an empty assistant turn. */
  toolFreeContinuation?: boolean;
  signal?: AbortSignal;
  resources?: ProviderResourceBundle;
  runContext?: ProviderRunContext;
}

export type RunPlanStepStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "canceled";

export interface RunPlanStep {
  content: string;
  status: RunPlanStepStatus;
}

/** Token counts of one model request, in the Run usage buckets. */
export interface ModelRequestUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning?: number;
}

export type ModelTruncatedReason = "max_tokens";

/**
 * One completed model request. `startedAtUnixMs` is when the Runtime had the
 * request's inputs; `firstItemAtUnixMs` is its first observable output at
 * `granularity`, which is not a time to first token.
 */
export interface ModelRespondedEvent {
  type: "model.responded";
  respondedAtUnixMs: number;
  startedAtUnixMs: number;
  firstItemAtUnixMs?: number;
  granularity: "item" | "block" | "delta";
  model?: string;
  messageId?: string;
  usage: ModelRequestUsage;
  /**
   * Explicit provenance distinguishing real token consumption (`"usage"`)
   * from context-window occupancy readings (`"context_used"`).
   */
  usageSource?: "usage" | "context_used";
  /** Present for a sub-agent's request. */
  agent?: { id: string; parentCallId?: string };
  /** Optional Pi local KV prefix cache diagnostics when reported. */
  kvHitRatio?: number;
  cumulativeKvHitRatio?: number;
  kvDegradedReason?: string;
  /** Optional serving engine identifier and native timing telemetry. */
  engine?: string;
  promptMs?: number;
  decodeMs?: number;
  tokensPerSecond?: number;
  /** Present when the model stopped early at the output token limit. */
  truncatedReason?: ModelTruncatedReason;
  /** Optional provider-reported prompt cache TTL window in seconds. */
  promptCacheTtlSeconds?: number;
  /** Optional provider-reported prompt cache expiry timestamp (RFC3339). */
  promptCacheExpiresAt?: string;
  /** True when the prompt cache TTL is a conservative bound (e.g., mixed 5m+1h buckets). */
  promptCacheEstimated?: boolean;
}

export type RunActivityStatus = "working" | "thinking" | "waiting_background";
interface QueuedRuntimeStage {
  type: "status.changed";
  status: "queued";
  stage: "retrying_model" | "compacting_context";
}

export type PreStartStatus =
  | Extract<RunEvent, { type: "status.changed" }>
  | QueuedRuntimeStage;
export type RunActivityStage = "loading_local_model" | "yielded";
export type RunActivityKind =
  | "command"
  | "tool"
  | "file_change"
  | "search"
  | "read"
  | "browse"
  | "message"
  | "message_read"
  | "image"
  | "delegation"
  | "response"
  | "interaction"
  | "recovery"
  | "review";
export type RunActivityOutcome =
  | "succeeded"
  | "failed"
  | "canceled"
  | "declined";

export interface RunActivityContentBlock {
  content: string;
  format: "text" | "code" | "json";
  label?: string;
}

export type RunMcpFailureReason =
  | "start_failed"
  | "timeout"
  | "credentials_missing"
  | "policy_blocked"
  | "tools_changed";

export type RunMcpDiagnosisStatus = "degraded" | "healthy";

export interface RunMcpServerDiagnosis {
  readonly serverId: string;
  readonly displayName: string;
  readonly reason: RunMcpFailureReason;
  readonly detail?: string;
  readonly retryable: boolean;
}

export interface RunMcpDiagnosis {
  readonly status: RunMcpDiagnosisStatus;
  readonly servers?: readonly RunMcpServerDiagnosis[];
  readonly retryable: boolean;
  readonly settingsRoute?: string;
  readonly agentActorId?: string;
}

export interface RunActivityProgress {
  done?: number;
  total?: number;
  cached?: number;
  percent?: number;
}

export type RunEvent =
  | { type: "run.started" }
  | {
      type: "status.changed";
      status: RunActivityStatus | "queued";
      stage?: RunActivityStage;
      queueAhead?: number;
      title?: string;
      goalState?: GoalState;
      mcpDiagnosis?: RunMcpDiagnosis;
    }
  | {
      type: "plan.updated";
      explanation?: string;
      steps: readonly RunPlanStep[];
    }
  | {
      type: "activity.started";
      activityId: string;
      kind: RunActivityKind;
      title: string;
      content?: readonly RunActivityContentBlock[];
      progress?: RunActivityProgress;
    }
  | {
      type: "activity.updated";
      activityId: string;
      detail: string;
      progress?: RunActivityProgress;
    }
  | {
      type: "activity.finished";
      activityId: string;
      outcome: RunActivityOutcome;
      content?: readonly RunActivityContentBlock[];
    }
  | {
      type: "message.delta";
      messageId: string;
      delta: string;
      /** Unix ms the Computer observed the native output; absent when unreported. */
      observedAtUnixMs?: number;
    }
  | {
      type: "tool.called";
      callId: string;
      toolName: string;
      input: unknown;
      /** Unix ms the Computer observed the native output; absent when unreported. */
      observedAtUnixMs?: number;
    }
  | {
      type: "tool.returned";
      callId: string;
      toolName: string;
      output: unknown;
      isError: boolean;
      /** Unix ms the Computer observed the native result; absent when unreported. */
      observedAtUnixMs?: number;
    }
  | ModelRespondedEvent
  | { type: "file.created"; path: string }
  | { type: "file.updated"; path: string }
  | { type: "file.deleted"; path: string }
  | { type: "run.completed" }
  | { type: "run.failed"; message: string };

export interface RunWorktreeSummary {
  readonly branch: string;
  readonly head_sha: string;
  readonly changed_files_count: number;
  readonly diff_stat?: string;
  readonly dirty?: boolean;
}

export interface RunResult {
  finalResponse: string;
  worktreeSummary?: RunWorktreeSummary;
}

export const mergeRunWorktreeSummary = (
  current: RunWorktreeSummary | undefined,
  next: RunWorktreeSummary | undefined,
): RunWorktreeSummary | undefined => next ?? current;

export const succeededRunResult = (
  finalResponse: string,
  worktreeSummary?: RunWorktreeSummary,
): {
  readonly type: "succeeded";
  readonly finalResponse: string;
  readonly worktreeSummary?: RunWorktreeSummary;
} => ({
  type: "succeeded",
  finalResponse,
  ...(worktreeSummary ? { worktreeSummary } : {}),
});

/** A delegated Task's native Operation stopped and its session can continue. */
export class ProviderRunYieldedError extends Error {
  constructor(readonly session: Record<string, string | boolean>) {
    super("Task yielded its model slot");
  }
}

export class ProviderRunCleanupError extends Error {
  constructor(options?: ErrorOptions) {
    super("Provider cancellation cleanup is unconfirmed", options);
    this.name = "ProviderRunCleanupError";
  }
}

export class ProviderRunInterruptedError extends Error {
  constructor(
    message = "Provider run was interrupted",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderRunInterruptedError";
  }
}

export class ProviderRunStartError extends Error {
  constructor(
    readonly effect: "definitely_not_started",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderRunStartError";
  }
}

/** No provider input was sent; a transient local diagnostic can be rechecked. */
export class ProviderRunAdmissionUnavailableError extends ProviderRunStartError {
  override readonly name = "ProviderRunAdmissionUnavailableError";

  constructor(options?: ErrorOptions, message?: string) {
    super(
      "definitely_not_started",
      message ??
        (options?.cause instanceof Error && options.cause.message
          ? options.cause.message
          : "Local Runtime admission diagnostic is unavailable"),
      options,
    );
  }
}

export class ProviderSessionInspectionError extends Error {
  override readonly name = "ProviderSessionInspectionError";

  constructor(
    readonly status: "unsupported" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

export interface AgentRun {
  respond?(
    operationId: string,
    requestId: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
  /** Single-consumer stream with bounded buffering. */
  readonly events: AsyncIterable<RunEvent>;
  /** The turn an accepted steer joins, when the Runtime reports it. */
  readonly steerTarget?: ProviderSteerAck;
  /** Whether the Computer reused a warm native process; absent when unreported. */
  readonly processReused?: boolean;
  /** Unix ms the Computer handed the turn to the model; absent when unreported. */
  readonly dispatchedAtUnixMs?: number;
  wait(): Promise<RunResult>;
  cancel(reason?: "user_stop" | "waiting_background_timeout"): void;
}

export interface ProviderSessionOptions extends SessionSpec {
  resources: ProviderResourceBundle;
}

export interface ProviderPresencePrepareOptions {
  readonly warmPrefix?: boolean;
}

export interface AgentProvider {
  /** Reserve the execution Context before claiming a durable Run. Always release. */
  acquireRunCapacity?(signal: AbortSignal): Promise<() => void>;

  createSession(options: ProviderSessionOptions): Promise<RuntimeSession>;

  resumeSession(
    session: RuntimeSession,
    options: ProviderSessionOptions,
  ): Promise<RuntimeSession>;

  /**
   * Advisory: starts Runtime-side preparation for a resumed session after a
   * real input was accepted. Never throws, waits, or fails activation.
   */
  prepareForAcceptedInput?(
    session: RuntimeSession,
    options: { readonly acceptedInputSinceMs: number },
  ): void;

  /**
   * Advisory and never throws: after a Room-presence activation without input,
   * start the Provider process early so the first Run adopts it. Every call is
   * an independent hint; the Runtime keeps a prepared process like a parked one.
   */
  prepareForPresence?(
    session: RuntimeSession,
    options?: ProviderPresencePrepareOptions,
  ): void;

  /** Replaces the exact filesystem roots authorized for the next Run. */
  replaceSessionFilesystemAccess?(
    session: RuntimeSession,
    filesystemAccess: SessionFilesystemAccess,
  ): Promise<void>;

  /** Reads a sanitized page from the provider's persisted history source. */
  inspectHistory?(
    session: RuntimeSession,
    options: RuntimeHistoryOptions,
  ): Promise<RuntimeHistoryPage>;

  /**
   * Compacts an idle session with the Runtime's native compaction. The session
   * identity is unchanged; a provider whose session value changes updates it
   * in place, as after a Run, and the caller then checkpoints it. Aborting the
   * signal interrupts compaction and leaves history unchanged.
   */
  compactSession?(
    session: RuntimeSession,
    options: ProviderCompactOptions,
  ): Promise<ProviderCompactResult>;

  startRun(
    session: RuntimeSession,
    input: AgentInput,
    spec: ExecutionSpec,
  ): Promise<AgentRun>;

  clearRunResources?(session: RuntimeSession): Promise<void>;

  steer(
    run: AgentRun,
    options: ProviderSteerOptions,
  ): Promise<ProviderSteerAck>;

  close(): Promise<void>;
}

export interface ProviderCompactOptions {
  readonly trigger?: "manual" | "auto" | "periodic";
  /** Extra keep-requirements; Runtimes without a custom prompt ignore them. */
  readonly instructions?: string;
  readonly signal: AbortSignal;
}

export type ProviderCompactResult =
  | {
      readonly status: "compacted";
      /** Context size before compaction, when the Runtime reports it. */
      readonly preTokens?: number;
      readonly postTokens?: number;
    }
  | { readonly status: "nothing_to_compact" }
  /** The Runtime cannot compact this session right now, e.g. no parked process. */
  | { readonly status: "unavailable" };

export interface ProviderSteerOptions {
  input: AgentInput;
  runContext?: ProviderRunContext;
  signal?: AbortSignal;
}

export interface ProviderSteerAck {
  turnId: string;
}

/** Public classified failure and optional redacted single-line detail for Activity. */
export interface RuntimeExecutionFailure {
  code:
    | "session_not_found"
    | "protocol_incompatible"
    | "authentication_required"
    | "byok_authentication_failed"
    | "network_error"
    | "rate_limited"
    | "model_unavailable"
    | "model_not_offered"
    | "local_model_unavailable"
    | "model_gateway_unavailable"
    | "airgap_cloud_model_blocked"
    | "context_too_long"
    | "model_service_error"
    | "timeout"
    | "waiting_background_timeout"
    | "execution_failed"
    | "execution_outcome_unknown"
    | "reply_undelivered"
    | "reply_not_sent"
    | "interrupted"
    | "computer_unavailable"
    | "cleanup_unconfirmed"
    | "response_too_large"
    | "unclassified";
  /** Absent when the failure was observed without a selected Runtime. */
  runtime_type?: LocalRuntimeType;
  runtime_version?: string;
  /** Redacted, single-line diagnostic summary (at most 500 code points). */
  detail?: string;
  /** Parsed RFC3339 subscription quota window reset time when code is rate_limited. */
  quota_resets_at?: string;
  /** Identifier of the subscription account profile that exhausted its quota. */
  profile_id?: string;
  /** Non-secret active login email associated with the failing Runtime. */
  account_email?: string;
  /** Home-redacted path when the failing Runtime used an explicit custom executable override. */
  executable_override?: string;
  /** Origin of the custom executable override ("env" or "config"). */
  executable_override_source?: "env" | "config";
  /** Structured sanitized MCP server failure diagnosis when MCP startup degraded or failed. */
  mcp_diagnosis?: {
    status: RunMcpDiagnosisStatus;
    servers?: {
      server_id: string;
      display_name: string;
      reason: RunMcpFailureReason;
      detail?: string;
      retryable: boolean;
    }[];
    retryable: boolean;
    settings_route?: string;
    agent_actor_id?: string;
  };
}

const MAX_RUNTIME_FAILURE_DETAIL_CHARS = 500;

/**
 * Normalizes a Daemon-supplied failure detail to one printable line within
 * TeamHub's code-point limit without re-running credential redaction.
 */
export function sanitizeRuntimeFailureDetail(
  detail: string,
): string | undefined {
  const normalized = normalizeFailureDetail(detail);
  if (!normalized) return undefined;
  return capFailureDetail(normalized);
}

/**
 * Redacts credentials and OS home prefixes from a typed Agent Service failure
 * message, normalizes it to one printable line, and bounds it to TeamHub's
 * detail limit.
 */
export function formatRuntimeFailureDetail(
  message: string,
): string | undefined {
  const redacted = redactSensitiveText(message)
    .replace(/\/(?:Users|home)\/[^/\s'"<>)}\]]+\//gu, "~/")
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"<>)}\]]+\\/gu, "~\\");
  return sanitizeRuntimeFailureDetail(redacted);
}

/**
 * Formats structured failure diagnostics for older Daemons that do not send
 * `failure.detail`.
 */
export function formatRuntimeFailureDiagnostics(
  diagnostics?: RuntimeFailureDiagnostics,
): string | undefined {
  if (!diagnostics) return undefined;
  const parts: string[] = [];
  if (diagnostics.statusCode !== undefined) {
    parts.push(`HTTP ${diagnostics.statusCode}`);
  }
  if (diagnostics.code) {
    parts.push(diagnostics.code);
  }
  if (diagnostics.signal) {
    parts.push(`signal ${diagnostics.signal}`);
  }
  if (diagnostics.exitCode !== undefined && diagnostics.exitCode !== 0) {
    parts.push(`exit code ${diagnostics.exitCode}`);
  }
  if (parts.length === 0) return undefined;
  return sanitizeRuntimeFailureDetail(parts.join(", "));
}

const capFailureDetail = (detail: string): string => {
  const codePoints = [...detail];
  if (codePoints.length <= MAX_RUNTIME_FAILURE_DETAIL_CHARS) return detail;
  return `${codePoints
    .slice(0, MAX_RUNTIME_FAILURE_DETAIL_CHARS - 3)
    .join("")
    .trimEnd()}...`;
};

const normalizeFailureDetail = (input: string): string => {
  let out = "";
  let spacePending = false;
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\r" || ch === "\n" || ch === "\t" || /\s/u.test(ch)) {
      if (out.length > 0) spacePending = true;
      continue;
    }
    if (code < 0x20 || code === 0x7f) continue;
    if (spacePending) {
      out += " ";
      spacePending = false;
    }
    out += ch;
  }
  return out;
};

/**
 * Structured failure metadata logged on failure and summarized into public
 * `failure.detail` when a Daemon omits `detail`; never include this raw object
 * in public failure state.
 */
export interface RuntimeFailureDiagnostics {
  code?: string;
  statusCode?: number;
  exitCode?: number;
  signal?: string;
}

export class RuntimeExecutionError extends Error {
  readonly diagnostics?: RuntimeFailureDiagnostics;

  constructor(
    readonly failure: RuntimeExecutionFailure,
    options?: ErrorOptions & { diagnostics?: RuntimeFailureDiagnostics },
  ) {
    super(
      `${failure.runtime_type ?? "runtime"} execution failed (${failure.code})`,
      options,
    );
    this.name = "RuntimeExecutionError";
    this.diagnostics = options?.diagnostics;
  }
}

export const STREAMING_AGENT_RUN_EVENT_BUFFER_LIMIT = 64;
export const STREAMING_AGENT_RUN_EVENT_BUFFER_BYTES = 4 * 1024 * 1024;
export const STREAMING_AGENT_RUN_MAX_RESPONSE_CODE_POINTS = 1_000_000;
/** Compatibility alias for callers sizing ASCII responses. */
export const STREAMING_AGENT_RUN_MAX_RESPONSE_BYTES =
  STREAMING_AGENT_RUN_MAX_RESPONSE_CODE_POINTS;

export const STREAMING_AGENT_RUN_FAILURE_MESSAGE = "Agent run failed";

const RESPONSE_MEMORY_BYTES = 4 * 1024 * 1024;

export class StreamingAgentRun implements AgentRun {
  readonly events: AsyncIterable<RunEvent>;
  readonly steerTarget: ProviderSteerAck | undefined;

  readonly #abortController: AbortController;
  readonly #eventStream: BoundedRunEventStream;
  readonly #source: AsyncIterable<RunEvent>;
  #result: Promise<RunResult> | undefined;

  constructor(
    source: AsyncIterable<RunEvent>,
    abortController: AbortController,
    steerTarget?: ProviderSteerAck,
  ) {
    this.#abortController = abortController;
    this.#source = source;
    this.steerTarget = steerTarget;
    this.#eventStream = new BoundedRunEventStream(() => {
      void this.#start().catch(() => undefined);
    }, abortController.signal);
    this.events = this.#eventStream;
  }

  wait(): Promise<RunResult> {
    return this.#start();
  }

  cancel(): void {
    this.#abortController.abort();
  }

  #start(): Promise<RunResult> {
    this.#result ??= this.#consume(this.#source);
    void this.#result.catch(() => undefined);
    return this.#result;
  }

  async #consume(source: AsyncIterable<RunEvent>): Promise<RunResult> {
    const messages = new ResponseMessages();
    let finalResponse = "";
    let failurePublished = false;
    try {
      for await (const event of source) {
        if (event.type === "run.failed") {
          failurePublished = await this.#eventStream.publish({
            type: "run.failed",
            message: STREAMING_AGENT_RUN_FAILURE_MESSAGE,
          });
          throw new ReportedAgentRunFailure(
            STREAMING_AGENT_RUN_FAILURE_MESSAGE,
          );
        }
        await this.#eventStream.publish(event);
        if (event.type === "message.delta") {
          try {
            finalResponse = messages.append(event.messageId, event.delta);
          } catch (error) {
            // Source cleanup can wait for the provider to observe cancellation.
            this.#abortController.abort(error);
            throw error;
          }
        }
      }
      return { finalResponse };
    } catch (error) {
      const sourceFailure = error instanceof Error ? error : new Error();
      const failure =
        sourceFailure instanceof StreamingAgentRunLimitError ||
        sourceFailure instanceof ReportedAgentRunFailure ||
        sourceFailure instanceof RuntimeExecutionError
          ? sourceFailure
          : new Error(STREAMING_AGENT_RUN_FAILURE_MESSAGE, {
              cause: sourceFailure,
            });
      if (sourceFailure instanceof StreamingAgentRunLimitError) {
        this.#abortController.abort(sourceFailure);
      }
      if (!failurePublished) {
        this.#eventStream.publishTerminal({
          type: "run.failed",
          message: STREAMING_AGENT_RUN_FAILURE_MESSAGE,
        });
      }
      throw failure;
    } finally {
      this.#eventStream.close();
    }
  }
}

interface ResponseMessage {
  text: string;
  points: number;
  endsHigh: boolean;
}

class ResponseMessages {
  readonly #messages = new Map<string, ResponseMessage>();
  #retainedBytes = 0;

  append(id: string, delta: string): string {
    const prior = this.#messages.get(id);
    const message = prior ?? { text: "", points: 0, endsHigh: false };
    for (let i = 0; i < delta.length; i++) {
      const unit = delta.charCodeAt(i);
      if (!(message.endsHigh && unit >= 0xdc00 && unit <= 0xdfff)) {
        if (++message.points > STREAMING_AGENT_RUN_MAX_RESPONSE_CODE_POINTS) {
          throw new StreamingAgentRunLimitError(
            "Agent run response code point limit exceeded",
          );
        }
      }
      message.endsHigh = unit >= 0xd800 && unit <= 0xdbff;
    }
    message.text += delta;
    // Refresh insertion order so the latest message survives eviction.
    this.#messages.delete(id);
    this.#messages.set(id, message);
    // Charge both IDs and text at two bytes per UTF-16 code unit.
    this.#retainedBytes += 2 * (delta.length + (prior ? 0 : id.length));
    while (
      this.#retainedBytes > RESPONSE_MEMORY_BYTES &&
      this.#messages.size > 1
    ) {
      const [oldId, oldest] = this.#messages.entries().next().value!;
      this.#retainedBytes -= 2 * (oldId.length + oldest.text.length);
      this.#messages.delete(oldId);
    }
    return message.text;
  }
}

interface BufferedRunEvent {
  readonly event: RunEvent;
  readonly bytes: number;
}

class BoundedRunEventStream implements AsyncIterable<RunEvent> {
  readonly #queue: BufferedRunEvent[] = [];
  readonly #dataWaiters = new Set<() => void>();
  readonly #spaceWaiters = new Set<() => void>();
  #bufferedBytes = 0;
  #claimed = false;
  #consumerActive = false;
  #closed = false;

  readonly #onAbort = (): void => notify(this.#spaceWaiters);

  constructor(
    private readonly onClaim: () => void,
    private readonly signal: AbortSignal,
  ) {
    signal.addEventListener("abort", this.#onAbort, { once: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<RunEvent> {
    if (this.#claimed) {
      return {
        next: () =>
          Promise.reject(
            new Error("Agent run events support exactly one consumer"),
          ),
      };
    }
    this.#claimed = true;
    this.#consumerActive = true;
    this.onClaim();
    const iterator = this.#iterate();
    return {
      next: () => iterator.next(),
      return: () => {
        this.#releaseConsumer();
        return iterator.return(undefined);
      },
    };
  }

  async publish(event: RunEvent): Promise<boolean> {
    if (!this.#consumerActive || this.#closed) {
      return false;
    }
    const bytes = encodedEventBytes(event);
    if (bytes > STREAMING_AGENT_RUN_EVENT_BUFFER_BYTES) {
      throw new StreamingAgentRunLimitError(
        "Agent run event exceeds the buffer byte limit",
      );
    }
    while (
      this.#consumerActive &&
      !this.#closed &&
      !this.signal.aborted &&
      (this.#queue.length >= STREAMING_AGENT_RUN_EVENT_BUFFER_LIMIT ||
        this.#bufferedBytes + bytes > STREAMING_AGENT_RUN_EVENT_BUFFER_BYTES)
    ) {
      await waitForNotification(this.#spaceWaiters);
    }
    if (!this.#consumerActive || this.#closed || this.signal.aborted) {
      return false;
    }
    this.#queue.push({ event, bytes });
    this.#bufferedBytes += bytes;
    notify(this.#dataWaiters);
    return true;
  }

  publishTerminal(event: RunEvent): void {
    if (!this.#consumerActive || this.#closed) {
      return;
    }
    const bytes = encodedEventBytes(event);
    if (bytes > STREAMING_AGENT_RUN_EVENT_BUFFER_BYTES) {
      return;
    }
    while (
      this.#queue.length >= STREAMING_AGENT_RUN_EVENT_BUFFER_LIMIT ||
      this.#bufferedBytes + bytes > STREAMING_AGENT_RUN_EVENT_BUFFER_BYTES
    ) {
      const discarded = this.#queue.shift();
      if (!discarded) break;
      this.#bufferedBytes -= discarded.bytes;
    }
    this.#queue.push({ event, bytes });
    this.#bufferedBytes += bytes;
    notify(this.#dataWaiters);
  }

  close(): void {
    this.#closed = true;
    this.signal.removeEventListener("abort", this.#onAbort);
    notify(this.#dataWaiters);
    notify(this.#spaceWaiters);
  }

  async *#iterate(): AsyncGenerator<RunEvent> {
    try {
      while (
        this.#consumerActive &&
        (this.#queue.length > 0 || !this.#closed)
      ) {
        const next = this.#queue.shift();
        if (!next) {
          await waitForNotification(this.#dataWaiters);
          continue;
        }
        this.#bufferedBytes -= next.bytes;
        notify(this.#spaceWaiters);
        yield next.event;
      }
    } finally {
      this.#releaseConsumer();
    }
  }

  #releaseConsumer(): void {
    if (!this.#consumerActive) return;
    this.#consumerActive = false;
    this.#queue.length = 0;
    this.#bufferedBytes = 0;
    notify(this.#dataWaiters);
    notify(this.#spaceWaiters);
  }
}

/** A Run exceeded a streaming response or event buffer limit. */
export class StreamingAgentRunLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamingAgentRunLimitError";
  }
}

class ReportedAgentRunFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportedAgentRunFailure";
  }
}

const waitForNotification = (waiters: Set<() => void>): Promise<void> =>
  new Promise((resolve) => waiters.add(resolve));

const notify = (waiters: Set<() => void>): void => {
  for (const waiter of waiters) {
    waiter();
  }
  waiters.clear();
};

const encodedByteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

const encodedEventBytes = (event: RunEvent): number => {
  try {
    return encodedByteLength(JSON.stringify(event));
  } catch {
    throw new Error("Agent run event cannot be buffered safely");
  }
};
