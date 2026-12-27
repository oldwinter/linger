import { useEffect, useRef } from "react";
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

  const containerRef = useRef<HTMLSpanElement | null>(null);
  const keepFocusOnRetryRef = useRef(false);
  const prevPhaseRef = useRef(state.phase);

  const stopping = state.phase === "stopping";
  const stopped = state.phase === "stopped";
  const retryRequired = state.phase === "retry_required";
  const isTimeout = retryRequired && state.failureReason === "timeout";

  const getStopButton = () =>
    containerRef.current?.querySelector<HTMLButtonElement>("button") ?? null;

  // While the button is disabled during `stopping`, track whether the user
  // deliberately moved keyboard focus elsewhere. If focus only fell back to
  // `document.body` due to disabling, restore focus to the Retry button once
  // `retry_required` arrives — without ever stealing focus the user moved away.
  useEffect(() => {
    if (!stopping) return;
    const onFocusIn = (event: FocusEvent) => {
      const btn = getStopButton();
      if (
        event.target &&
        event.target !== btn &&
        event.target !== document.body &&
        event.target !== document.documentElement
      ) {
        keepFocusOnRetryRef.current = false;
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [stopping]);

  useEffect(() => {
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = state.phase;
    if (
      prevPhase === "stopping" &&
      state.phase === "retry_required" &&
      keepFocusOnRetryRef.current
    ) {
      keepFocusOnRetryRef.current = false;
      const active = document.activeElement;
      if (active === null || active === document.body) {
        getStopButton()?.focus();
      }
    } else if (state.phase !== "stopping") {
      keepFocusOnRetryRef.current = false;
    }
  }, [state.phase]);

  const buttonLabel = stopping
    ? t(m.stopping)
    : stopped
      ? t(m.stopped)
      : retryRequired
        ? t(m.retryStop)
        : t(m.stop);

  // Use role="alert" exclusively for failure/timeout to avoid duplicate or
  // conflicting announcements with the polite status live region.
  const liveAnnouncement = stopping
    ? t(m.stoppingAnnouncement, { name })
    : stopped
      ? t(m.stoppedAnnouncement, { name })
      : "";

  const handleClick = () => {
    const btn = getStopButton();
    if (btn && document.activeElement === btn) {
      keepFocusOnRetryRef.current = true;
    }
    requestStop();
  };

  return (
    <span
      ref={containerRef}
      className="inline-flex min-w-0 max-w-full shrink flex-wrap items-center justify-end gap-1.5"
      data-stop-phase={state.phase}
      data-stop-run-id={runId}
    >
      <Button
        type="button"
        tone={retryRequired ? "danger" : "ghost"}
        size="compact"
        data-voice-risk="never"
        className={
          retryRequired
            ? "h-7 rounded-md px-2 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            : "h-7 px-1.5 text-[12px] font-medium text-app-muted hover:bg-transparent hover:text-app-danger focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        }
        disabled={stopping || stopped}
        aria-busy={stopping || undefined}
        onClick={handleClick}
        aria-label={
          retryRequired
            ? t(m.retryStopAria, { name })
            : t(runtimeMessages.stopAgentTask, { name })
        }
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
          className="min-w-0 max-w-full whitespace-normal text-[12px] leading-4 font-medium text-app-danger"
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
