import { Cancel01Icon, SentIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { projectRuntimeChatPresentation } from "../runtime-status/runtime-presentation-events";
import { roomRuntimePresentationEventsQueryOptions } from "../runtime-status/runtime-presentation-events-query";
import { runtimeStatusMessages } from "../runtime-status/runtime-status.messages";
import { latestPlan, type SteerPlanStep } from "../steer-run";
import { steerRunMessages } from "../steer-run.messages";
import type { MessageComposition } from "./message-composer";
import { liveRunCapsuleMessages as m } from "./live-run-capsule.messages";

export interface LiveRunDetailsPanelProps {
  client: TeamHubClient;
  onSendSteer: (composition: MessageComposition) => Promise<void> | void;
  onViewActivity?: () => void;
  roomId: string;
  roomKind?: "direct" | "room" | "thread";
  run: TeamHubRunStatus;
  /** Surfaces the Activity button inside the panel header on narrow containers. */
  showNarrowActivityAction?: boolean;
  streamedEvents?: readonly TeamHubRuntimePresentationEventRecord[];
  tenantId: string;
}

const EMPTY_EVENTS: readonly TeamHubRuntimePresentationEventRecord[] = [];

/**
 * Lazy-loaded expandable panel rendered inside AgentStreamingStatusDock when
 * the reader expands an active run. Shows the live plan checklist and an inline
 * steering follow-up field without duplicating the status row's own controls.
 */
export function LiveRunDetailsPanel({
  client,
  onSendSteer,
  onViewActivity,
  roomId,
  roomKind = "room",
  run,
  showNarrowActivityAction = false,
  streamedEvents = EMPTY_EVENTS,
  tenantId,
}: LiveRunDetailsPanelProps) {
  const t = useT();
  const [steerDraft, setSteerDraft] = useState("");
  const [steerPending, setSteerPending] = useState(false);
  const [steerSentFor, setSteerSentFor] = useState<string | null>(null);
  const [steerError, setSteerError] = useState<string | null>(null);

  useEffect(() => {
    if (!steerSentFor) return;
    const timer = window.setTimeout(() => setSteerSentFor(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [steerSentFor]);

  const queriedEvents = useQuery({
    ...roomRuntimePresentationEventsQueryOptions(
      client,
      tenantId,
      roomId,
      run.id,
    ),
    enabled: typeof client.api?.GET === "function",
    refetchInterval: 2_000,
    staleTime: 2_000,
  });

  const eventRecords = useMemo(() => {
    const queried = queriedEvents.data?.items ?? EMPTY_EVENTS;
    return queried.length >= streamedEvents.length ? queried : streamedEvents;
  }, [queriedEvents.data?.items, streamedEvents]);

  const steps = useMemo(() => latestPlan(eventRecords), [eventRecords]);
  const presentation = useMemo(
    () =>
      eventRecords.length > 0
        ? projectRuntimeChatPresentation(eventRecords)
        : undefined,
    [eventRecords],
  );
  const activeToolTitle = resolveActiveToolTitle(presentation);

  async function handleSteerSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (steerPending) return;
    const trimmed = steerDraft.trim();
    if (!trimmed) return;
    setSteerPending(true);
    setSteerError(null);
    setSteerSentFor(null);
    const agent = run.agent;
    const mentionPrefix = `@${agent.display_name}`;
    const requiresMention = roomKind === "room" || roomKind === "thread";
    const needsMention =
      requiresMention &&
      !trimmed.toLowerCase().includes(mentionPrefix.toLowerCase());
    const body = needsMention ? `${mentionPrefix} ${trimmed}` : trimmed;
    const mentions = requiresMention
      ? [
          {
            display_name: agent.display_name,
            id: agent.id,
            kind: "agent" as const,
            tenant_id: tenantId,
          },
        ]
      : [];
    try {
      await onSendSteer({
        body,
        deliveryMode: "steer",
        files: [],
        mentions,
      });
      setSteerDraft("");
      setSteerSentFor(agent.display_name);
    } catch (cause) {
      setSteerError(
        cause instanceof Error && cause.message.trim()
          ? cause.message
          : t(m.steerFailed),
      );
    } finally {
      setSteerPending(false);
    }
  }

  return (
    <div
      className="mt-1 space-y-2.5 rounded-xl border border-border bg-app-surface-soft/50 px-3 py-2.5"
      data-testid="live-run-details-panel"
    >
      {showNarrowActivityAction && onViewActivity ? (
        <div className="hidden items-center justify-between gap-2 @max-[520px]:flex">
          <span className="truncate text-xs font-medium text-foreground">
            {run.agent.display_name}
          </span>
          <button
            className="shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            onClick={onViewActivity}
            title={t(runtimeStatusMessages.openAgentActivity, {
              name: run.agent.display_name,
            })}
            type="button"
          >
            {t(runtimeStatusMessages.activity)}
          </button>
        </div>
      ) : null}
      {steps.length > 0 ? (
        <ol
          aria-label={t(steerRunMessages.runPlan)}
          className="max-h-40 space-y-1 overflow-y-auto pr-0.5"
        >
          {steps.map((step, index) => (
            <li
              className={cn(
                "flex items-start gap-2 rounded-lg px-2 py-1 text-xs",
                step.status === "in_progress"
                  ? "bg-card text-foreground shadow-outline"
                  : "text-muted-foreground",
              )}
              key={`${index}-${step.content}`}
            >
              <StepStatusGlyph status={step.status} />
              <span
                className={cn(
                  "min-w-0 flex-1 leading-4",
                  step.status === "completed" && "line-through opacity-75",
                  step.status === "canceled" && "line-through opacity-60",
                )}
              >
                {step.content}
              </span>
              <span className="shrink-0 text-2xs text-app-subtle">
                {t(stepStatusMessage(step.status))}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-xs text-app-muted" role="status">
          {activeToolTitle ?? t(m.noPlanYet)}
        </p>
      )}

      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => void handleSteerSubmit(event)}
      >
        <input
          aria-label={t(m.steerLabel, {
            name: run.agent.display_name,
          })}
          className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          disabled={steerPending}
          onChange={(event) => {
            setSteerDraft(event.target.value);
            if (steerSentFor) setSteerSentFor(null);
            if (steerError) setSteerError(null);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault();
            }
          }}
          placeholder={t(m.steerPlaceholder, {
            name: run.agent.display_name,
          })}
          type="text"
          value={steerDraft}
        />
        <Button
          data-voice-risk="never"
          disabled={steerPending || steerDraft.trim().length === 0}
          size="compact"
          tone="secondary"
          type="submit"
        >
          <Icon icon={SentIcon} size={14} />
          <span>{t(steerPending ? m.steerSending : m.steerAction)}</span>
        </Button>
      </form>

      {steerSentFor ? (
        <p className="text-xs text-app-muted" role="status">
          {t(m.steerSent, { name: steerSentFor })}
        </p>
      ) : null}
      {steerError ? (
        <p className="text-xs text-app-danger" role="alert">
          {steerError}
        </p>
      ) : null}
    </div>
  );
}

function StepStatusGlyph({ status }: { status: SteerPlanStep["status"] }) {
  if (status === "completed") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-app-status-success-text"
      >
        <Icon icon={Tick02Icon} size={12} />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span
        aria-hidden="true"
        className="mt-1 size-2 shrink-0 rounded-full bg-app-info motion-safe:animate-pulse"
      />
    );
  }
  if (status === "canceled") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-app-subtle"
      >
        <Icon icon={Cancel01Icon} size={12} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-1 size-2 shrink-0 rounded-full border border-border-hover"
    />
  );
}

function stepStatusMessage(status: SteerPlanStep["status"]) {
  if (status === "completed") return steerRunMessages.stepCompleted;
  if (status === "in_progress") return steerRunMessages.stepInProgress;
  if (status === "canceled") return steerRunMessages.stepCanceled;
  return steerRunMessages.stepPending;
}

function resolveActiveToolTitle(
  presentation: ReturnType<typeof projectRuntimeChatPresentation> | undefined,
): string | undefined {
  if (!presentation) return undefined;
  for (let index = presentation.items.length - 1; index >= 0; index -= 1) {
    const item = presentation.items[index];
    if (item?.type !== "status") continue;
    const activeActivity = item.activities
      ?.slice()
      .reverse()
      .find((activity) => activity.outcome === undefined);
    if (activeActivity?.title) return activeActivity.title;
    if (item.title) return item.title;
  }
  return presentation.currentTitle;
}
