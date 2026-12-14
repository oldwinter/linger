import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { restartResumeMessages as m } from "./restart-resume.messages";

const DEFAULT_MAX_AUTO_ATTEMPTS = 2;

function normalizePositiveInteger(value: unknown, fallback: number): number {
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 1
  ) {
    return value;
  }
  return fallback;
}

export function isCapExhaustedSuppression(reason?: string): boolean {
  return reason === "attempt_cap_reached" || reason === "fast_crash";
}

export function resumableAbortFallback(
  runStatus: Pick<TeamHubRunStatus, "failure" | "resume_available" | "status">,
  isLast: boolean,
  itemOutcome?: "canceled" | "completed" | "failed",
  itemFailure?: RuntimeExecutionFailure,
): {
  readonly failure?: RuntimeExecutionFailure;
  readonly terminalOutcome?: "canceled" | "completed" | "failed";
} {
  const terminalOutcome =
    itemOutcome ??
    (isLast && runStatus.status === "aborted" && runStatus.resume_available
      ? "failed"
      : undefined);
  const failure =
    itemFailure ??
    (isLast && terminalOutcome === "failed"
      ? (runStatus.failure ??
        (runStatus.resume_available ? { code: "interrupted" } : undefined))
      : undefined);
  return { failure, terminalOutcome };
}

export function recoveryCauseMessage(cause?: string): Message<string> {
  switch (cause) {
    case "update_install":
    case "clean_restart_update":
    case "force_switch_update":
      return m.causeUpdateInstall;
    case "host_restart":
    case "computer_unavailable":
    case "computer_disconnected":
      return m.causeHostRestart;
    case "manual_quit":
      return m.causeManualQuit;
    case "process_interrupted":
      return m.causeProcessInterrupted;
    default:
      return m.causeGeneric;
  }
}

export function interruptedRunNoticeCopy(
  t: Translate,
  run: Pick<
    TeamHubRunStatus,
    "recovery_interrupted_cause" | "recovery_suppression_reason"
  >,
): { readonly capExhausted: boolean; readonly text: string } {
  const reason = run.recovery_suppression_reason;
  if (isCapExhaustedSuppression(reason)) {
    return { capExhausted: true, text: t(m.noticeCapExhausted) };
  }
  if (
    reason === "manual_quit" ||
    run.recovery_interrupted_cause === "manual_quit"
  ) {
    return { capExhausted: false, text: t(m.noticePausedOnQuit) };
  }
  return { capExhausted: false, text: t(m.noticeInterrupted) };
}

function formatShortRunId(runId: string): string {
  const trimmed = runId.trim();
  if (trimmed.length <= 12) return trimmed;
  const lastSegment = trimmed.split("-").at(-1);
  if (lastSegment && lastSegment.length >= 6 && lastSegment.length <= 12) {
    return lastSegment;
  }
  return trimmed.slice(-8);
}

export type RestartResumePillRun = Pick<
  TeamHubRunStatus,
  | "recovery_attempt_number"
  | "recovery_interrupted_cause"
  | "recovery_max_attempts"
  | "recovery_origin"
  | "resumed_from_run_id"
>;

/**
 * Quiet inline badge rendered inside AgentStreamingStatusDock and
 * LiveRunDetailsPanel when a Run was spawned by L2 restart-resume recovery.
 */
export function RestartResumePill({
  className,
  run,
}: {
  readonly className?: string;
  readonly run?: RestartResumePillRun;
}) {
  const t = useT();
  const origin = run?.recovery_origin;
  if (origin !== "auto_restart" && origin !== "manual_resume") {
    return null;
  }

  const attempt = normalizePositiveInteger(run?.recovery_attempt_number, 1);
  const maxAttempts = Math.max(
    attempt,
    normalizePositiveInteger(
      run?.recovery_max_attempts,
      DEFAULT_MAX_AUTO_ATTEMPTS,
    ),
  );
  const label =
    origin === "auto_restart"
      ? attempt > 1
        ? t(m.autoResumedPillAttempt, { attempt, max: maxAttempts })
        : t(m.autoResumedPill)
      : t(m.manualResumedPill);

  const causeLabel = run?.recovery_interrupted_cause
    ? t(recoveryCauseMessage(run.recovery_interrupted_cause))
    : undefined;

  return (
    <span
      className={cn(
        "town-badge h-5 max-w-full px-1.5 text-[10.5px] font-medium text-foreground tabular-nums",
        origin === "auto_restart" ? "town-badge-info" : "town-badge-neutral",
        className,
      )}
      data-recovery-origin={origin}
      data-testid="restart-resume-pill"
      title={causeLabel}
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

/**
 * Compact structured recovery summary shown inside LiveRunDetailsPanel for a
 * resumed Run: badge, structured interruption cause, and prior Run reference.
 */
export function RestartResumeDetailsCallout({
  run,
}: {
  readonly run: RestartResumePillRun;
}) {
  const t = useT();
  if (
    run.recovery_origin !== "auto_restart" &&
    run.recovery_origin !== "manual_resume"
  ) {
    return null;
  }

  const causeLabel = t(recoveryCauseMessage(run.recovery_interrupted_cause));
  const priorRunId =
    typeof run.resumed_from_run_id === "string"
      ? run.resumed_from_run_id.trim()
      : undefined;

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 rounded-lg border border-border/80 bg-card/70 px-2.5 py-1.5 text-xs"
      data-recovery-cause={run.recovery_interrupted_cause ?? ""}
      data-resumed-from-run-id={priorRunId ?? ""}
      data-testid="restart-resume-details"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <RestartResumePill run={run} />
        <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
          {causeLabel}
        </span>
      </div>
      {priorRunId ? (
        <span
          className="shrink-0 text-[11px] text-app-subtle tabular-nums"
          title={priorRunId}
        >
          {t(m.priorRunReference, { runId: formatShortRunId(priorRunId) })}
        </span>
      ) : null}
    </div>
  );
}
