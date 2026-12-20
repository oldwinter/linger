import { useEffect, useRef, useState } from "react";

import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import {
  isRuntimePhaseNotice,
  type RuntimeActivityEntry,
  type RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

/** Soft-warning threshold (5 minutes) for silent `waiting_background` state. */
export const WAITING_BACKGROUND_STALE_THRESHOLD_MS = 5 * 60 * 1_000;

const DOCK_COMMAND_MAX_CHARS = 36;
const PANEL_COMMAND_MAX_CHARS = 52;
const TOOLTIP_COMMAND_MAX_CHARS = 240;

const NON_BACKGROUND_ACTIVITY_KINDS: ReadonlySet<
  RuntimeActivityPresentation["kind"]
> = new Set(["interaction", "message", "recovery", "response", "review"]);

export interface WaitingBackgroundCommandSummary {
  readonly activityId: string;
  readonly kind: RuntimeActivityPresentation["kind"];
  readonly isCommand: boolean;
  /** Compact command preview for inline dock chips. */
  readonly dockLabel?: string;
  /** Slightly wider command preview for the Activity Panel and details drawer. */
  readonly panelLabel?: string;
  /** Bounded single-line command text for hover tooltips. */
  readonly fullCommand?: string;
}

export interface WaitingBackgroundTiming {
  /** Event ordinal of the `status.changed: waiting_background` record. */
  readonly waitingEventOrdinal: string;
  /** Event ordinal of the latest progress record while waiting (or `waitingEventOrdinal`). */
  readonly latestProgressOrdinal: string;
  /** Server timestamp (ms) when `waiting_background` began, if supplied by TeamHub. */
  readonly waitingSinceMs?: number;
  /** Server timestamp (ms) of the latest progress event while waiting, if supplied. */
  readonly lastProgressAtMs?: number;
}

export interface WaitingBackgroundSummary {
  /** True when at least one open command activity (`kind === "command"` or `title === "run_command"`) is present. */
  readonly hasCommand: boolean;
  /** Open background activities ordered with commands first, then original start order. */
  readonly openActivities: readonly WaitingBackgroundCommandSummary[];
  /** Activity ID to focus and expand when the reader clicks through to the Activity Panel. */
  readonly primaryActivityId?: string;
  /** Bounded single-line tooltip preview of the primary running command. */
  readonly fullCommandTooltip?: string;
  readonly timing?: WaitingBackgroundTiming;
}

export interface WaitingBackgroundElapsedState {
  readonly waitedMs: number;
  readonly silentMs: number;
  readonly isStale: boolean;
  readonly durationLabel?: string;
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Scans presentation records in ordinal order to determine when the current
 * `waiting_background` wait began and when the most recent progress event
 * arrived during that wait.
 */
export function extractWaitingBackgroundTiming(
  records: readonly TeamHubRuntimePresentationEventRecord[],
): WaitingBackgroundTiming | undefined {
  let inWaiting = false;
  let waitingEventOrdinal: string | undefined;
  let latestProgressOrdinal: string | undefined;
  let waitingSinceMs: number | undefined;
  let lastProgressAtMs: number | undefined;

  for (const record of records) {
    const event = record.event;
    if (event.type === "usage.updated") continue;
    const recordMs = parseTimestampMs(record.created_at);

    if (event.type === "status.changed") {
      if (event.status === "waiting_background") {
        if (!inWaiting) {
          inWaiting = true;
          waitingEventOrdinal = record.event_ordinal;
          latestProgressOrdinal = record.event_ordinal;
          waitingSinceMs = recordMs;
          lastProgressAtMs = recordMs;
        }
        continue;
      }
      inWaiting = false;
      waitingEventOrdinal = undefined;
      latestProgressOrdinal = undefined;
      waitingSinceMs = undefined;
      lastProgressAtMs = undefined;
      continue;
    }

    if (!inWaiting) continue;

    if (
      event.type === "activity.started" ||
      event.type === "plan.updated" ||
      event.type === "presentation.output_created"
    ) {
      inWaiting = false;
      waitingEventOrdinal = undefined;
      latestProgressOrdinal = undefined;
      waitingSinceMs = undefined;
      lastProgressAtMs = undefined;
      continue;
    }

    if (
      event.type === "activity.updated" ||
      event.type === "activity.finished"
    ) {
      latestProgressOrdinal = record.event_ordinal;
      if (recordMs !== undefined) {
        lastProgressAtMs = recordMs;
      }
    }
  }

  if (!inWaiting || !waitingEventOrdinal || !latestProgressOrdinal) {
    return undefined;
  }
  return {
    waitingEventOrdinal,
    latestProgressOrdinal,
    ...(waitingSinceMs !== undefined ? { waitingSinceMs } : {}),
    ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
  };
}

function isBackgroundCommandActivity(
  activity: RuntimeActivityPresentation,
): boolean {
  return activity.kind === "command" || activity.title === "run_command";
}

function isOpenBackgroundActivity(
  activity: RuntimeActivityPresentation,
): boolean {
  if (activity.outcome !== undefined) return false;
  if (NON_BACKGROUND_ACTIVITY_KINDS.has(activity.kind)) return false;
  if (isRuntimePhaseNotice(activity)) return false;
  if (activity.kind === "tool" && activity.activityId.startsWith("phase-")) {
    return false;
  }
  return true;
}

function normalizeSingleLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function redactHomePrefix(value: string): string {
  return value
    .replace(/\/(?:Users|home)\/[^/\s'"<>)}\]]+\//gu, "~/")
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"<>)}\]]+\\/gu, "~\\");
}

function extractCommandTextFromEntries(
  entries: readonly RuntimeActivityEntry[] | undefined,
): string | undefined {
  if (!entries) return undefined;
  for (const entry of entries) {
    if (entry.type !== "content") continue;
    if (entry.block.format === "code") {
      const firstLine = entry.block.content.split(/\r?\n/u, 1)[0]?.trim();
      if (firstLine) return firstLine;
    }
    if (entry.block.format === "json") {
      try {
        const parsed = JSON.parse(entry.block.content) as Record<
          string,
          unknown
        >;
        if (!parsed || typeof parsed !== "object") continue;
        const raw =
          parsed.command ??
          parsed.cmd ??
          parsed.CommandLine ??
          parsed.command_line;
        if (typeof raw === "string" && raw.trim()) {
          return raw.split(/\r?\n/u, 1)[0]?.trim();
        }
        if (Array.isArray(raw)) {
          const parts = raw.filter(
            (item): item is string => typeof item === "string",
          );
          if (parts.length > 0) return parts.join(" ").trim();
        }
      } catch {
        // Malformed JSON input falls back to activity detail/title.
      }
    }
  }
  return undefined;
}

function stripShellWrapper(command: string): string {
  const wrapperMatch = command.match(
    /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\s+-(?:[a-zA-Z]*c)\s+(['"])([\s\S]+)\1$/u,
  );
  if (wrapperMatch?.[2]) {
    return wrapperMatch[2].trim();
  }
  return command;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function summarizeCommandForDisplay(
  rawCommand: string,
  maxChars: number,
): string {
  const normalized = redactHomePrefix(
    normalizeSingleLine(stripShellWrapper(rawCommand)),
  );
  if (normalized.length <= maxChars) return normalized;
  const firstSegment = normalized
    .split(/\s*(?:&&|\|\||;|\|)\s*/u, 1)[0]
    ?.trim();
  const base =
    firstSegment && firstSegment.length > 0 ? firstSegment : normalized;
  return truncateText(base, maxChars);
}

function summarizeOpenActivity(
  activity: RuntimeActivityPresentation,
): WaitingBackgroundCommandSummary {
  const isCommand = isBackgroundCommandActivity(activity);
  const rawCommand = extractCommandTextFromEntries(activity.entries);
  const fallbackText =
    activity.detail?.trim() ||
    (activity.title.trim() && activity.title.trim() !== "run_command"
      ? activity.title.trim()
      : undefined);
  const rawDisplay = rawCommand ?? fallbackText;
  const fullCommand = rawDisplay
    ? truncateText(
        redactHomePrefix(normalizeSingleLine(rawDisplay)),
        TOOLTIP_COMMAND_MAX_CHARS,
      )
    : undefined;
  const dockLabel = rawDisplay
    ? summarizeCommandForDisplay(rawDisplay, DOCK_COMMAND_MAX_CHARS)
    : undefined;
  const panelLabel = rawDisplay
    ? summarizeCommandForDisplay(rawDisplay, PANEL_COMMAND_MAX_CHARS)
    : undefined;

  return {
    activityId: activity.activityId,
    kind: activity.kind,
    isCommand,
    ...(dockLabel ? { dockLabel } : {}),
    ...(panelLabel ? { panelLabel } : {}),
    ...(fullCommand ? { fullCommand } : {}),
  };
}

/**
 * Builds the unified UI summary for a Run currently in `waiting_background`.
 */
export function buildWaitingBackgroundSummary(
  activities: readonly RuntimeActivityPresentation[],
  timing?: WaitingBackgroundTiming,
): WaitingBackgroundSummary {
  const open = activities
    .filter(isOpenBackgroundActivity)
    .map(summarizeOpenActivity);
  // Show command activities before generic tools while keeping original order inside each group.
  const ordered = [
    ...open.filter((item) => item.isCommand),
    ...open.filter((item) => !item.isCommand),
  ];
  const hasCommand = ordered.some((item) => item.isCommand);
  const primary = ordered[0];
  return {
    hasCommand,
    openActivities: ordered,
    ...(primary ? { primaryActivityId: primary.activityId } : {}),
    ...(primary?.fullCommand
      ? { fullCommandTooltip: primary.fullCommand }
      : {}),
    ...(timing ? { timing } : {}),
  };
}

/** Primary status label distinguishing background command vs generic background work. */
export function waitingBackgroundPrimaryLabel(
  t: Translate,
  summary?: WaitingBackgroundSummary,
): string {
  return summary?.hasCommand
    ? t(m.stateWaitingBackgroundCommand)
    : t(m.stateWaitingBackground);
}

/** Compact command preview (with multi-command count when more than one command is open). */
export function waitingBackgroundCommandPreview(
  t: Translate,
  summary: WaitingBackgroundSummary | undefined,
  surface: "dock" | "panel",
): string | undefined {
  if (!summary || summary.openActivities.length === 0) return undefined;
  const relevant = summary.hasCommand
    ? summary.openActivities.filter((item) => item.isCommand)
    : summary.openActivities;
  const lead = relevant[0];
  if (!lead) return undefined;
  const label = surface === "dock" ? lead.dockLabel : lead.panelLabel;
  if (!label) {
    return relevant.length > 1
      ? t(m.waitingBackgroundCommandCountOnly, { count: relevant.length })
      : undefined;
  }
  if (relevant.length > 1) {
    return t(m.waitingBackgroundCommandMore, {
      command: label,
      extra: relevant.length - 1,
    });
  }
  return label;
}

/** Formats a waiting duration cleanly in compact localized units. */
export function formatWaitingBackgroundDuration(
  waitedMs: number,
  t: Translate,
): string | undefined {
  if (!Number.isFinite(waitedMs) || waitedMs < 1_000) return undefined;
  const totalSeconds = Math.floor(waitedMs / 1_000);
  if (totalSeconds < 60) {
    return t(m.elapsedSeconds, { seconds: totalSeconds });
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 10 && remSeconds > 0) {
    return t(m.elapsedMinutesSeconds, {
      minutes: totalMinutes,
      seconds: remSeconds,
    });
  }
  return t(m.elapsedMinutes, { minutes: totalMinutes });
}

/** Evaluates elapsed wait duration and whether silent waiting exceeded the soft-warning threshold. */
export function evaluateWaitingBackgroundElapsed({
  fallbackLastProgressAtMs,
  fallbackWaitingSinceMs,
  nowMs,
  staleThresholdMs = WAITING_BACKGROUND_STALE_THRESHOLD_MS,
  t,
  timing,
}: {
  readonly fallbackLastProgressAtMs?: number;
  readonly fallbackWaitingSinceMs?: number;
  readonly nowMs: number;
  readonly staleThresholdMs?: number;
  readonly t: Translate;
  readonly timing?: WaitingBackgroundTiming;
}): WaitingBackgroundElapsedState {
  const effectiveWaitingSince =
    timing?.waitingSinceMs ?? fallbackWaitingSinceMs;
  const effectiveLastProgress =
    timing?.lastProgressAtMs ??
    fallbackLastProgressAtMs ??
    effectiveWaitingSince;
  const waitedMs =
    effectiveWaitingSince !== undefined
      ? Math.max(0, nowMs - effectiveWaitingSince)
      : 0;
  const silentMs =
    effectiveLastProgress !== undefined
      ? Math.max(0, nowMs - effectiveLastProgress)
      : 0;
  const isStale =
    effectiveLastProgress !== undefined && silentMs >= staleThresholdMs;
  return {
    waitedMs,
    silentMs,
    isStale,
    durationLabel: formatWaitingBackgroundDuration(waitedMs, t),
  };
}

/** Amber soft-warning copy shown once silent `waiting_background` exceeds the threshold. */
export function waitingBackgroundUnresponsiveLabel(
  t: Translate,
  summary: WaitingBackgroundSummary | undefined,
  durationLabel?: string,
): string {
  if (summary?.hasCommand) {
    return durationLabel
      ? t(m.waitingBackgroundCommandUnresponsiveFor, {
          duration: durationLabel,
        })
      : t(m.waitingBackgroundCommandUnresponsive);
  }
  return durationLabel
    ? t(m.waitingBackgroundWorkUnresponsiveFor, { duration: durationLabel })
    : t(m.waitingBackgroundWorkUnresponsive);
}

/**
 * Live clock + legacy fallback tracker for `waiting_background` duration.
 * When TeamHub includes `created_at` on presentation event records, server
 * timestamps are used directly (accurate across browser reloads). When talking
 * to an older TeamHub without `created_at`, tracks client-observed entry and
 * progress times cleanly without falsely tripping stale warnings on fixtures.
 */
export function useWaitingBackgroundLiveElapsed({
  active,
  clockNowOverride,
  scopeKey,
  staleThresholdMs = WAITING_BACKGROUND_STALE_THRESHOLD_MS,
  t,
  timing,
}: {
  readonly active: boolean;
  readonly clockNowOverride?: number;
  readonly scopeKey: string;
  readonly staleThresholdMs?: number;
  readonly t: Translate;
  readonly timing?: WaitingBackgroundTiming;
}): WaitingBackgroundElapsedState {
  const [tickNowMs, setTickNowMs] = useState(
    () => clockNowOverride ?? Date.now(),
  );
  const observedRef = useRef<{
    scopeKey: string;
    waitingOrdinal: string;
    progressOrdinal: string;
    waitingSinceMs: number;
    lastProgressAtMs: number;
  } | null>(null);

  const nowMs = clockNowOverride ?? tickNowMs;

  if (active && timing) {
    const current = observedRef.current;
    if (
      !current ||
      current.scopeKey !== scopeKey ||
      current.waitingOrdinal !== timing.waitingEventOrdinal
    ) {
      observedRef.current = {
        scopeKey,
        waitingOrdinal: timing.waitingEventOrdinal,
        progressOrdinal: timing.latestProgressOrdinal,
        waitingSinceMs: nowMs,
        lastProgressAtMs: nowMs,
      };
    } else if (current.progressOrdinal !== timing.latestProgressOrdinal) {
      current.progressOrdinal = timing.latestProgressOrdinal;
      current.lastProgressAtMs = nowMs;
    }
  } else if (!active && observedRef.current !== null) {
    observedRef.current = null;
  }

  useEffect(() => {
    if (!active || clockNowOverride !== undefined) return;
    setTickNowMs(Date.now());
    const timer = window.setInterval(() => {
      setTickNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [active, clockNowOverride]);

  if (!active) {
    return { waitedMs: 0, silentMs: 0, isStale: false };
  }

  return evaluateWaitingBackgroundElapsed({
    timing,
    fallbackWaitingSinceMs: observedRef.current?.waitingSinceMs,
    fallbackLastProgressAtMs: observedRef.current?.lastProgressAtMs,
    nowMs,
    staleThresholdMs,
    t,
  });
}
