import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { runtimeStatusMessages as statusMessages } from "../runtime-status/runtime-status.messages";
import type {
  AgentStatusLineContent,
  AgentStatusLineShown,
} from "./agent-status-line";

/**
 * Renders the subtle queue position dot pill and live tabular elapsed timer
 * inside the foreground execution row of AgentStreamingStatusDock.
 */
export function DockQueueAndElapsedBadges({
  clockNowOverride,
  createdAt,
  line,
  queued,
  runId,
  runQueueAhead,
}: {
  readonly clockNowOverride?: number;
  readonly createdAt?: string;
  readonly line?: AgentStatusLineContent;
  readonly queued?: boolean;
  readonly runId?: string;
  readonly runQueueAhead?: number;
}) {
  const t = useT();
  const queueAhead =
    line?.tone === "wait"
      ? (line.queueAhead ?? runQueueAhead)
      : queued
        ? runQueueAhead
        : undefined;
  const startedMs = useMemo(() => {
    if (!createdAt) return undefined;
    const parsed = Date.parse(createdAt);
    return Number.isFinite(parsed) ? parsed : undefined;
  }, [createdAt]);
  const [elapsedNowMs, setElapsedNowMs] = useState(Date.now);

  useEffect(() => {
    if (!runId || startedMs === undefined || clockNowOverride !== undefined) {
      return;
    }
    setElapsedNowMs(Date.now());
    const timer = window.setInterval(() => {
      setElapsedNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [clockNowOverride, runId, startedMs]);

  const elapsedLabel = useMemo(() => {
    if (!runId || startedMs === undefined) return undefined;
    const now = clockNowOverride ?? elapsedNowMs;
    const seconds = Math.max(0, Math.floor((now - startedMs) / 1000));
    if (seconds < 1) return undefined;
    if (seconds < 60) return t(statusMessages.elapsedSeconds, { seconds });
    const minutes = Math.floor(seconds / 60);
    const remSeconds = seconds % 60;
    return remSeconds === 0
      ? t(statusMessages.elapsedMinutes, { minutes })
      : t(statusMessages.elapsedMinutesSeconds, {
          minutes,
          seconds: remSeconds,
        });
  }, [clockNowOverride, elapsedNowMs, runId, startedMs, t]);

  return (
    <>
      {queueAhead && queueAhead > 0 ? (
        <span
          className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 text-[10.5px] font-medium text-app-muted tabular-nums"
          data-testid="dock-queue-pill"
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: "var(--telemetry-apps)" }}
          />
          <span>
            {t(statusMessages.queuePositionPill, { position: queueAhead })}
          </span>
        </span>
      ) : null}
      {elapsedLabel ? (
        <span
          className="shrink-0 px-1 font-mono text-[11px] leading-none text-app-subtle tabular-nums"
          data-testid="dock-elapsed-timer"
        >
          {elapsedLabel}
        </span>
      ) : null}
    </>
  );
}

/** Transitions status line faces in a single-cell grid without reflow. */
export function StatusLineRoll({
  className,
  current,
  itemKey,
  live = false,
  previous,
  render,
}: {
  className: string;
  current?: AgentStatusLineShown;
  itemKey: (shown: AgentStatusLineShown) => string;
  live?: boolean;
  previous?: AgentStatusLineShown;
  render: (shown: AgentStatusLineShown) => ReactNode;
}) {
  const currentKey = current ? itemKey(current) : undefined;
  return (
    <span
      aria-live={live ? "polite" : undefined}
      className={cn("grid grid-cols-1 overflow-hidden", className)}
      role={live ? "status" : undefined}
    >
      {previous && itemKey(previous) !== currentKey ? (
        <span
          aria-hidden="true"
          className="town-status-roll-out col-start-1 row-start-1 flex min-w-0 items-center"
          key={`out:${itemKey(previous)}`}
        >
          {render(previous)}
        </span>
      ) : null}
      {current ? (
        <span
          className={cn(
            "town-status-roll-in col-start-1 row-start-1",
            "flex min-w-0 items-center",
          )}
          key={`in:${currentKey}`}
        >
          {render(current)}
        </span>
      ) : null}
    </span>
  );
}
