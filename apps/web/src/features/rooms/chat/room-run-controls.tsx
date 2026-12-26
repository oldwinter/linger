import { useMutation, useMutationState } from "@tanstack/react-query";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import type {
  TeamHubRoomRunCancelResult,
  TeamHubRoomRunRedeliverResult,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import { RunStopRetryControl } from "./stop-retry-lingerx/run-stop-retry-control";

/**
 * Stops one Run. Delegates to RunStopRetryControl so stopping state, 8-second
 * confirmation timeout, and idempotent retries remain strictly bound to
 * `(scopeKey, runId, requestId)` and survive status-line rotations without
 * leaking into a newer Run.
 */
export function AgentRunStopButton({
  name,
  controlKey,
  runId,
  cancel,
  scopeKey,
}: {
  name: string;
  controlKey: string;
  runId: string;
  cancel: (requestId: string) => Promise<TeamHubRoomRunCancelResult>;
  /** The Room or Thread whose Stop state this button shares. */
  scopeKey: readonly string[];
}) {
  return (
    <RunStopRetryControl
      cancel={cancel}
      controlKey={controlKey}
      name={name}
      runId={runId}
      scopeKey={scopeKey}
    />
  );
}

/**
 * Resends a finished Run's unconfirmed follow-ups to the same Agent. Like
 * Stop, its state is shared by Agent within the Room or Thread, so a resend
 * in flight or its outcome survives the status line rotating away and back. TeamHub
 * resends each follow-up at most once, so a retry after an error is safe.
 */
export function AgentRunResendButton({
  name,
  controlKey,
  runId,
  redeliver,
  scopeKey,
}: {
  name: string;
  controlKey: string;
  runId: string;
  redeliver: () => Promise<TeamHubRoomRunRedeliverResult>;
  /** The Room or Thread whose Resend state this button shares. */
  scopeKey: readonly string[];
}) {
  const t = useT();
  const inFlightRunIdRef = useRef<string | null>(null);
  const mutationKey = ["room-resend", ...scopeKey, controlKey];
  const previous = useMutationState({
    filters: {
      mutationKey,
      exact: true,
      predicate: (item) => item.state.variables === runId,
    },
    select: (item) => item.state,
  }).at(-1);
  const mutation = useMutation({
    mutationKey,
    mutationFn: (_runId: string) => redeliver(),
    onSettled: (_data, _error, settledRunId) => {
      if (inFlightRunIdRef.current === settledRunId) {
        inFlightRunIdRef.current = null;
      }
    },
    retry: false,
  });
  const state = previous ?? mutation;
  const result = state.data as TeamHubRoomRunRedeliverResult | undefined;
  // The resent follow-up's Run replaces this row only once it is claimed,
  // so the outcome stays in place of the button until then.
  if (result)
    return (
      <span className="shrink-0 px-1.5 text-[12px] font-medium text-app-subtle">
        {result.status === "redelivered" ? t(m.resent) : t(m.nothingToResend)}
      </span>
    );
  return (
    <span className="inline-flex min-w-0 shrink-0 items-center gap-1">
      <Button
        data-voice-risk="never"
        type="button"
        tone="ghost"
        size="compact"
        className="h-7 px-1.5 text-[12px] font-medium text-app-muted hover:bg-transparent hover:text-app-ink"
        disabled={state.status === "pending"}
        onClick={() => {
          if (
            state.status === "pending" ||
            inFlightRunIdRef.current === runId
          ) {
            return;
          }
          inFlightRunIdRef.current = runId;
          mutation.mutate(runId);
        }}
        aria-label={t(m.resendFollowUp, { name })}
      >
        {t(m.resend)}
      </Button>
      {state.status === "error" ? (
        <span role="alert" className="text-[12px] leading-4 text-app-danger">
          {t(m.resendFailed)}
        </span>
      ) : null}
    </span>
  );
}
