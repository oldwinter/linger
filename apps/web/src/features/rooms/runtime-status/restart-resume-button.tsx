import { useMutation, useMutationState } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { createTeamHubIdempotencyKey as createResumeRequestId } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoomRunResumeResult,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { restartResumeMessages as m } from "./restart-resume.messages";
import {
  isCapExhaustedSuppression,
  interruptedRunNoticeCopy,
  RestartResumePill,
  resumableAbortFallback,
} from "./restart-resume-pill";

export { interruptedRunNoticeCopy, RestartResumePill, resumableAbortFallback };

export type ResumeRoomRunFn = (
  runId: string,
  requestId: string,
) => Promise<TeamHubRoomRunResumeResult>;

export function renderRestartResumeAction(
  runStatus: Pick<
    TeamHubRunStatus,
    "agent" | "recovery_suppression_reason" | "resume_available" | "run_id"
  >,
  resumeRoomRun: ResumeRoomRunFn | undefined,
  scopeKey: readonly string[],
) {
  if (!runStatus.resume_available || !runStatus.run_id || !resumeRoomRun) {
    return null;
  }
  const runId = runStatus.run_id;
  return (
    <RestartResumeButton
      controlKey={runStatus.agent.id}
      key={runId}
      name={runStatus.agent.display_name}
      resume={(requestId) => resumeRoomRun(runId, requestId)}
      runId={runId}
      scopeKey={scopeKey}
      suppressionReason={runStatus.recovery_suppression_reason}
    />
  );
}

interface ResumeVariables {
  readonly requestId: string;
  readonly runId: string;
}

function resumeOutcomeLabel(
  status: TeamHubRoomRunResumeResult["status"],
): Message<string> {
  switch (status) {
    case "already_resumed":
      return m.alreadyResumed;
    case "already_active":
      return m.alreadyActive;
    case "not_resumable":
      return m.notResumable;
    default:
      return m.resumed;
  }
}

/**
 * Quiet inline one-click manual Resume button for interrupted Runs excluded
 * from automatic restart recovery (stale, manual quit, disabled, or crash-loop
 * cap exhausted). Mirrors AgentRunResendButton's shared TanStack Query mutation
 * state and AgentRunStopButton's idempotent request_id retry behavior.
 */
export function RestartResumeButton({
  className,
  controlKey,
  name,
  resume,
  runId,
  scopeKey,
  suppressionReason,
}: {
  readonly className?: string;
  readonly controlKey: string;
  readonly name: string;
  readonly resume: (requestId: string) => Promise<TeamHubRoomRunResumeResult>;
  readonly runId: string;
  /** The Room or Thread whose Resume state this button shares. */
  readonly scopeKey: readonly string[];
  readonly suppressionReason?: string;
}) {
  const t = useT();
  const [requestId] = useState(createResumeRequestId);
  const resumingRef = useRef(false);
  const mutationKey = ["room-resume", ...scopeKey, controlKey];
  const previous = useMutationState({
    filters: {
      mutationKey,
      exact: true,
      predicate: (item) =>
        (item.state.variables as ResumeVariables | undefined)?.runId === runId,
    },
    select: (item) => item.state,
  }).at(-1);
  const mutation = useMutation({
    mutationKey,
    mutationFn: (variables: ResumeVariables) => resume(variables.requestId),
    // Replacement active Run status arrives on the Room event stream.
    retry: false,
  });

  const state = previous ?? mutation;
  const result = state.data as TeamHubRoomRunResumeResult | undefined;
  const pending = state.status === "pending";
  const capExhausted = isCapExhaustedSuppression(suppressionReason);

  if (result) {
    return (
      <span
        className="shrink-0 px-1.5 text-[12px] font-medium text-app-subtle"
        data-resume-status={result.status}
        data-testid="restart-resume-outcome"
        role="status"
      >
        {t(resumeOutcomeLabel(result.status))}
      </span>
    );
  }

  const label = pending
    ? t(m.resuming)
    : capExhausted
      ? t(m.resumeAnywayAction)
      : t(m.resumeAction);

  return (
    <span className="inline-flex min-w-0 shrink-0 flex-wrap items-center gap-1.5">
      <button
        aria-label={t(m.resumeAgentAria, { name })}
        className={cn(
          "inline-flex h-6 shrink-0 items-center justify-center rounded-full border border-border bg-card px-2.5 text-[11.5px] font-medium whitespace-nowrap text-foreground shadow-2xs transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
          className,
        )}
        data-cap-exhausted={capExhausted ? "true" : "false"}
        data-testid="restart-resume-button"
        data-voice-risk="never"
        disabled={pending}
        onClick={() => {
          if (pending || resumingRef.current) return;
          resumingRef.current = true;
          mutation.mutate(
            {
              requestId:
                previous?.status === "error"
                  ? (previous.variables as ResumeVariables).requestId
                  : requestId,
              runId,
            },
            {
              onSettled: () => {
                resumingRef.current = false;
              },
            },
          );
        }}
        type="button"
      >
        {label}
      </button>
      {state.status === "error" ? (
        <span
          className="text-[12px] leading-4 text-app-danger"
          data-testid="restart-resume-error"
          role="alert"
        >
          {t(m.resumeFailed)}
        </span>
      ) : null}
    </span>
  );
}
