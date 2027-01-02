import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import {
  isEventListenerRoutine,
  isListenerRoutine,
  isRoutineDone,
  routineDisplayName,
} from "@/features/routines/routines-model";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { roomArchiveRoutinesMessages as m } from "./room-archive-routines.messages";

const COLLAPSE_THRESHOLD = 6;

export function isOneShotRoutine(routine: TeamHubRoutine): boolean {
  const kind = routine.cadence?.kind;
  return kind === "once" || kind === "once_wait";
}

export function isExpiredOneShotRoutine(
  routine: TeamHubRoutine,
  nowMs: number,
): boolean {
  if (!isOneShotRoutine(routine)) return false;
  const raw = routine.next_run_at ?? routine.cadence?.run_at;
  if (!raw) return !routine.enabled;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export function filterRoutinesForDelete(
  routines: readonly TeamHubRoutine[],
  nowMs: number,
): TeamHubRoutine[] {
  return routines.filter((routine) => !isRoutineDone(routine, nowMs));
}

export function filterActiveRoutinesForArchive(
  routines: readonly TeamHubRoutine[],
  nowMs: number,
): TeamHubRoutine[] {
  return routines.filter(
    (routine) => routine.enabled && !isRoutineDone(routine, nowMs),
  );
}

export function routineTypeBadgeLabel(
  routine: TeamHubRoutine,
  t: Translate,
): string {
  if (isListenerRoutine(routine) || isEventListenerRoutine(routine)) {
    return t(m.typeListener);
  }
  if (isOneShotRoutine(routine)) {
    return t(m.typeOnce);
  }
  return t(m.typeRecurring);
}

export function formatRoutineScheduleTime(iso: string | undefined): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  try {
    return new Intl.DateTimeFormat(formatLocale(), {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(parsed));
  } catch {
    return iso;
  }
}

export function routineSummaryLine(
  routine: TeamHubRoutine,
  t: Translate,
): string {
  if (!routine.enabled) {
    return t(m.statusPaused);
  }
  const timeText = formatRoutineScheduleTime(
    routine.next_run_at ?? routine.cadence?.run_at,
  );
  if (timeText) {
    return t(isOneShotRoutine(routine) ? m.scheduledFor : m.nextRunAt, {
      time: timeText,
    });
  }
  return t(m.statusActive);
}

export function RoomRoutinesImpactList({
  error,
  loading = false,
  mode,
  nowMs,
  onRetry,
  routines,
}: {
  error?: string | null;
  loading?: boolean;
  mode: "delete" | "archive";
  nowMs?: number;
  onRetry?: () => void;
  routines: readonly TeamHubRoutine[];
}) {
  const t = useT();
  const isEverydayMode = Boolean(useInterfaceMode()?.simple);
  const [expanded, setExpanded] = useState(false);
  const effectiveNow = nowMs ?? Date.now();

  if (loading) {
    return (
      <div
        aria-busy="true"
        className="grid gap-2 rounded-xl border border-border bg-muted/40 p-3"
        data-testid="room-routines-impact-loading"
      >
        <p className="text-xs text-app-muted">
          {t(
            isEverydayMode
              ? m.loadingRoutinesEveryday
              : m.loadingRoutinesEngineering,
          )}
        </p>
        <div className="grid gap-1.5" aria-hidden="true">
          <div className="h-4 w-3/4 motion-safe:animate-pulse rounded bg-muted" />
          <div className="h-4 w-1/2 motion-safe:animate-pulse rounded bg-muted" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        className="grid gap-2 rounded-xl border border-border bg-muted/40 p-3"
        data-testid="room-routines-impact-error"
        role="alert"
      >
        <p className="text-xs leading-5 text-app-danger">
          {t(isEverydayMode ? m.loadFailedEveryday : m.loadFailedEngineering)}
        </p>
        {onRetry ? (
          <div>
            <Button
              data-voice-readonly=""
              onClick={onRetry}
              size="compact"
              tone="secondary"
            >
              {t(m.retryCheck)}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const relevant =
    mode === "delete"
      ? filterRoutinesForDelete(routines, effectiveNow)
      : filterActiveRoutinesForArchive(routines, effectiveNow);

  if (relevant.length === 0) {
    return null;
  }

  const count = relevant.length;
  const heading =
    mode === "delete"
      ? isEverydayMode
        ? count === 1
          ? t(m.deleteHeadingEverydayOne)
          : t(m.deleteHeadingEveryday, { count })
        : count === 1
          ? t(m.deleteHeadingEngineeringOne)
          : t(m.deleteHeadingEngineering, { count })
      : isEverydayMode
        ? count === 1
          ? t(m.archiveHeadingEverydayOne)
          : t(m.archiveHeadingEveryday, { count })
        : count === 1
          ? t(m.archiveHeadingEngineeringOne)
          : t(m.archiveHeadingEngineering, { count });

  const hint =
    mode === "delete"
      ? t(isEverydayMode ? m.deleteHintEveryday : m.deleteHintEngineering)
      : t(isEverydayMode ? m.archiveHintEveryday : m.archiveHintEngineering);

  const visible = expanded ? relevant : relevant.slice(0, COLLAPSE_THRESHOLD);

  return (
    <section
      aria-label={heading}
      className="grid gap-2 rounded-xl border border-border bg-muted/40 p-3"
      data-testid={`room-routines-impact-${mode}`}
    >
      <div className="grid gap-0.5">
        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
          {heading}
        </p>
        <p className="text-xs leading-5 text-app-muted">{hint}</p>
      </div>
      <ul className="grid max-h-56 gap-1.5 overflow-y-auto">
        {visible.map((routine) => {
          const title = routineDisplayName(routine, t(m.untitledRoutine));
          const typeLabel = routineTypeBadgeLabel(routine, t);
          const summary = routineSummaryLine(routine, t);
          return (
            <li
              className="flex items-start justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2"
              key={routine.id}
            >
              <div className="grid min-w-0 flex-1 gap-0.5">
                <span className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                  {title}
                </span>
                <span className="text-xs text-app-muted tabular-nums [overflow-wrap:anywhere]">
                  {summary}
                </span>
              </div>
              <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs text-app-muted">
                {typeLabel}
              </span>
            </li>
          );
        })}
      </ul>
      {relevant.length > COLLAPSE_THRESHOLD ? (
        <div>
          <Button
            data-voice-readonly=""
            onClick={() => setExpanded((prev) => !prev)}
            size="compact"
            tone="ghost"
          >
            {expanded
              ? t(m.showFewer)
              : t(m.showAll, { count: relevant.length })}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
