import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import type { TeamHubRoomRunCancelResult } from "@/features/teamhub/teamhub-types";

import { runtimeStatusMessages as runtimeMessages } from "../../runtime-status/runtime-status.messages";
import { stopRetryLingerxMessages as m } from "./stop-retry-lingerx.messages";
import { useRunStopRetry } from "./use-run-stop-retry";

export function RunStopRetryControl({
  name,
  controlKey,
  runId,
  cancel,
  scopeKey,
  timeoutMs,
}: {
  name: string;
  controlKey: string;
  runId: string;
  cancel: (requestId: string) => Promise<TeamHubRoomRunCancelResult>;
  scopeKey: readonly string[];
  timeoutMs?: number;
}) {
  const t = useT();
  const { state, requestStop } = useRunStopRetry({
    cancel,
    controlKey,
    runId,
    scopeKey,
    timeoutMs,
  });

  const stopping = state.phase === "stopping";
  const stopped = state.phase === "stopped";
  const retryRequired = state.phase === "retry_required";
  const isTimeout = retryRequired && state.failureReason === "timeout";

  const buttonLabel = stopping
    ? t(m.stopping)
    : stopped
      ? t(m.stopped)
      : retryRequired
        ? t(m.retryStop)
        : t(m.stop);

  const liveAnnouncement = stopping
    ? t(m.stoppingAnnouncement, { name })
    : stopped
      ? t(m.stoppedAnnouncement, { name })
      : retryRequired
        ? t(m.retryAvailableAnnouncement, { name })
        : "";

  return (
    <span
      className="inline-flex min-w-0 shrink-0 flex-wrap items-center gap-1.5"
      data-stop-phase={state.phase}
      data-stop-run-id={runId}
    >
      <Button
        type="button"
        tone={retryRequired ? "danger" : "ghost"}
        size="compact"
        className={
          retryRequired
            ? "h-7 rounded-md px-2 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            : "h-7 px-1.5 text-[12px] font-medium text-app-muted hover:bg-transparent hover:text-app-danger focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        }
        disabled={stopping || stopped}
        aria-busy={stopping || undefined}
        onClick={requestStop}
        aria-label={t(runtimeMessages.stopAgentTask, { name })}
      >
        {stopping ? (
          <span
            aria-hidden="true"
            className="mr-1 inline-block size-2.5 motion-safe:animate-spin rounded-full border-[1.5px] border-current border-t-transparent"
          />
        ) : null}
        {buttonLabel}
      </Button>
      {retryRequired ? (
        <span
          role="alert"
          className="text-[12px] leading-4 font-medium text-app-danger"
        >
          {isTimeout ? t(m.stopTimedOut) : t(m.stopNotDelivered)}
        </span>
      ) : null}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </span>
    </span>
  );
}
