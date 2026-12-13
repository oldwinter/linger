import {
  neutralizeFenceTags,
  wrapUntrustedData,
} from "@linger/service-kit/prompt-fence";

import type { RuntimeExecutionFailure } from "../executor/provider.js";
import type { AgentLogger } from "../observability/agent-log.js";
import {
  renderInterruptedRunReminder,
  renderRuntimeContinuationReminder,
  type RecentContextMessages,
} from "../prompt/inbox-notification.js";

export type RunRecoveryOrigin = "auto_restart" | "manual_resume";

export type RunRecoveryCause =
  | "process_interrupted"
  | "update_install"
  | "host_restart"
  | "manual_resume";

export interface RunRecoveryContext {
  readonly origin: RunRecoveryOrigin;
  readonly interruptedCause: RunRecoveryCause;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly rootRunId: string;
  readonly sourceRunId: string;
}

export interface WireRunRecoveryContext {
  readonly origin: RunRecoveryOrigin;
  readonly interrupted_cause: RunRecoveryCause;
  readonly attempt_number: number;
  readonly max_attempts: number;
  readonly root_run_id: string;
  readonly source_run_id: string;
}

/**
 * Runtimes whose local CLI/Daemon may silently start a fresh session when a
 * persisted session identifier cannot be resumed instead of failing with
 * `session_not_found`. On recovery turns we deterministically attach
 * `<recent_messages>` so these runtimes never resume blind.
 */
const SILENT_SESSION_REPLACEMENT_RUNTIMES = new Set<string>([
  "claude",
  "antigravity",
]);

export function mapWireRecoveryContext(
  wire: WireRunRecoveryContext | undefined,
): RunRecoveryContext | undefined {
  if (!wire) return undefined;
  return {
    origin: wire.origin,
    interruptedCause: wire.interrupted_cause,
    attemptNumber: wire.attempt_number,
    maxAttempts: wire.max_attempts,
    rootRunId: wire.root_run_id,
    sourceRunId: wire.source_run_id,
  };
}

export function shouldAttachRecentMessagesForRecovery(
  firstSessionRun: boolean,
  runtimeType: RuntimeExecutionFailure["runtime_type"] | undefined,
): boolean {
  if (firstSessionRun) return true;
  return (
    runtimeType !== undefined &&
    SILENT_SESSION_REPLACEMENT_RUNTIMES.has(runtimeType)
  );
}

export interface RenderRestartRecoveryReminderOptions {
  readonly recoveryContext: RunRecoveryContext;
  readonly firstSessionRun: boolean;
  readonly runtimeType?: RuntimeExecutionFailure["runtime_type"];
  readonly inboxIds: readonly string[];
  readonly recentMessages?: RecentContextMessages;
}

function readHistoryCommand(inboxId: string, cursor?: string): string {
  const base = inboxId.startsWith("room:")
    ? "teamhub message read"
    : inboxId.startsWith("thread:")
      ? `teamhub message read --thread ${inboxId.slice("thread:".length)}`
      : `teamhub message read --inbox ${inboxId}`;
  return cursor ? `${base} --cursor ${cursor}` : base;
}

function formatRecentMessagesBlock(
  recentMessages: RecentContextMessages,
): string {
  const formatted = recentMessages.messages.map((item) => {
    const safeAuthor =
      neutralizeFenceTags(item.author).replace(/\s+/gu, " ").trim() ||
      "Unknown";
    const truncated = item.truncated ? " [truncated]" : "";
    const body = neutralizeFenceTags(item.body);
    return (
      `[${item.createdAt}] id=${JSON.stringify(item.messageId)} ` +
      `${safeAuthor} (${item.authorKind})${truncated}: ${JSON.stringify(body)}`
    );
  });
  const fenced = wrapUntrustedData(formatted.join("\n"), {
    source: "recent_messages",
  });
  return [
    `<recent_messages inbox=${JSON.stringify(recentMessages.inboxId)}>`,
    fenced,
    "</recent_messages>",
  ].join("\n");
}

function formatRecoveryHeader(ctx: RunRecoveryContext): string {
  const attempt = Math.max(1, ctx.attemptNumber);
  const maxAttempts = Math.max(attempt, ctx.maxAttempts);
  if (ctx.origin === "manual_resume") {
    return (
      `This interrupted turn was manually resumed by the user ` +
      `(origin=${ctx.origin}, cause_code=${ctx.interruptedCause}, ` +
      `attempt=${attempt}/${maxAttempts}).`
    );
  }
  return (
    `Linger automatically resumed this interrupted turn ` +
    `(origin=${ctx.origin}, cause_code=${ctx.interruptedCause}, ` +
    `attempt=${attempt}/${maxAttempts}).`
  );
}

/**
 * Renders an English-only structured recovery `<system-reminder>` for L2
 * Restart-Resume turns (Variant A when the native session is preserved on
 * fail-fast runtimes; Variant B with `<recent_messages>` when starting fresh
 * or on silent-session-replacement runtimes such as Claude Code / Antigravity).
 */
export function renderRestartRecoveryReminder(
  options: RenderRestartRecoveryReminderOptions,
): string {
  const {
    recoveryContext,
    firstSessionRun,
    runtimeType,
    inboxIds,
    recentMessages,
  } = options;
  const attachRecent = shouldAttachRecentMessagesForRecovery(
    firstSessionRun,
    runtimeType,
  );
  const uniqueInboxes = [...new Set(inboxIds)];
  const hasRecent =
    recentMessages !== undefined && recentMessages.messages.length > 0;

  const lines: string[] = [
    "<system-reminder>",
    formatRecoveryHeader(recoveryContext),
  ];

  if (!attachRecent) {
    lines.push(
      "The native session was preserved from before the interruption.",
    );
  } else if (firstSessionRun) {
    lines.push(
      "This recovery is running in a fresh native session; earlier native transcript is not loaded.",
    );
  } else {
    lines.push(
      "The native session may have been preserved or reset if the local session was unavailable; recent conversation messages are included below so you do not resume blind.",
    );
  }

  lines.push(
    "Before acting, inspect current state (workspace files, git status, delegated Tasks, and recent Room messages) so you do not repeat completed side effects or send duplicate replies.",
  );
  lines.push(
    "Any tool call cut off by the interruption has no result and did not complete; re-run it only if still needed.",
  );
  lines.push(
    "If an earlier in-flight question expired during the restart, re-ask only what is still unanswered.",
  );

  if (attachRecent) {
    if (hasRecent) {
      const cmd = readHistoryCommand(
        recentMessages.inboxId,
        recentMessages.nextCursor,
      );
      const readParts = [
        `Recent messages are provided in <recent_messages> below as reference data.`,
        `Use \`${cmd}\` if you need earlier history.`,
      ];
      if (recentMessages.messages.some((m) => m.truncated)) {
        readParts.push(
          "Fetch full truncated messages via `teamhub message read --message-ids <id>`.",
        );
      }
      const otherInboxes = uniqueInboxes.filter(
        (id) => id !== recentMessages.inboxId,
      );
      if (otherInboxes.length > 0) {
        readParts.push(`Additional inboxes: ${JSON.stringify(otherInboxes)}.`);
      }
      lines.push(readParts.join(" "));
    } else {
      const primary = uniqueInboxes[0];
      const readHint = primary
        ? `Inspect earlier history with \`${readHistoryCommand(primary)}\` (inboxes: ${JSON.stringify(uniqueInboxes)}) before acting.`
        : "Inspect earlier history with `teamhub message read --list-inboxes` before acting.";
      lines.push(readHint);
    }
  }

  lines.push(
    "Continue from where work stopped and respond to the user in the language of their original request.",
  );
  lines.push("</system-reminder>");

  const reminder = lines.join("\n");
  if (attachRecent && hasRecent) {
    return `${reminder}\n\n${formatRecentMessagesBlock(recentMessages)}`;
  }
  return reminder;
}

export interface RunReminderExecution {
  readonly recoveryContext?: RunRecoveryContext;
  readonly continuesContext?: boolean;
  readonly resumesAttempt: boolean;
  readonly priorAttemptInterrupted: boolean;
  readonly provenance: { readonly sourceInboxIds: readonly string[] };
  readonly recentMessages?: RecentContextMessages;
}

/**
 * Selects the exact pre-turn reminder block for a claimed Run. L2 recovery
 * turns receive the structured restart-resume template; ordinary turns retain
 * existing continuation / interrupted-attempt semantics unchanged.
 */
export function buildRunReminder(
  execution: RunReminderExecution,
  firstSessionRun: boolean,
  runtimeType?: RuntimeExecutionFailure["runtime_type"],
): string {
  if (execution.recoveryContext) {
    return renderRestartRecoveryReminder({
      recoveryContext: execution.recoveryContext,
      firstSessionRun,
      runtimeType,
      inboxIds: execution.provenance.sourceInboxIds,
      recentMessages: execution.recentMessages,
    });
  }
  if (firstSessionRun) {
    if (execution.continuesContext || execution.resumesAttempt) {
      return renderRuntimeContinuationReminder(
        execution.provenance.sourceInboxIds,
        execution.recentMessages,
        execution.priorAttemptInterrupted
          ? { priorAttemptInterrupted: true }
          : undefined,
      );
    }
    return "";
  }
  return execution.resumesAttempt ? renderInterruptedRunReminder() : "";
}

export interface ShutdownInterruptTerminal {
  readonly type: "failed";
  readonly error: "process_interrupted";
  readonly failure: {
    readonly code: "interrupted";
    readonly runtime_type?: RuntimeExecutionFailure["runtime_type"];
  };
}

export interface ShutdownInterruptStatePort {
  finishLocalRun(runId: string, terminal: ShutdownInterruptTerminal): unknown;
}

/**
 * Terminates a Run stopped during graceful process shutdown as structured
 * `process_interrupted` (`failure.code = "interrupted"`) instead of blindly
 * requeuing it to `status = "queued"`, ensuring every restart-resume guardrail
 * (manual_quit suppression, 20m staleness, visibility filters, attempt cap)
 * governs whether TeamHub schedules L2 recovery.
 */
export async function finishShutdownInterruptedRun(options: {
  readonly state: ShutdownInterruptStatePort;
  readonly logger: Pick<AgentLogger, "log">;
  readonly runId: string;
  readonly attemptCount: number;
  readonly runtimeType?: RuntimeExecutionFailure["runtime_type"];
}): Promise<void> {
  const terminal: ShutdownInterruptTerminal = {
    type: "failed",
    error: "process_interrupted",
    failure: {
      code: "interrupted",
      ...(options.runtimeType ? { runtime_type: options.runtimeType } : {}),
    },
  };
  try {
    await options.state.finishLocalRun(options.runId, terminal);
    options.logger.log("info", "local_run.interrupted_for_shutdown", {
      runId: options.runId,
      attemptCount: options.attemptCount,
    });
  } catch (finishError) {
    // If TeamHub is already shutting down alongside this process, leave the
    // Run in `running` so the next boot's `StartEpoch` terminates it cleanly
    // and routes it through L2 recovery guardrails.
    options.logger.log("warn", "local_run.shutdown_interrupt_report_failed", {
      runId: options.runId,
      error: finishError,
    });
  }
}

export function logRecoverySessionReplacement(
  logger: Pick<AgentLogger, "log">,
  runId: string,
  sessionReplaced: boolean,
  recoveryContext: RunRecoveryContext | undefined,
  hadRecentMessages: boolean,
): void {
  if (!sessionReplaced || !recoveryContext) return;
  logger.log("warn", "local_run.recovery_session_replaced", {
    runId,
    rootRunId: recoveryContext.rootRunId,
    sourceRunId: recoveryContext.sourceRunId,
    origin: recoveryContext.origin,
    interruptedCause: recoveryContext.interruptedCause,
    attemptNumber: recoveryContext.attemptNumber,
    hadRecentMessages,
  });
}
