import { useMemo } from "react";

import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatQuietCheckTime,
  summarizeQuietPatrol,
} from "./quiet-trace-model";
import { routinesClarityMessages as m } from "./routines-clarity.messages";

export interface QuietPatrolTracePillProps {
  readonly nowMs?: number;
  readonly onInspectRoutines: () => void;
  readonly routines: readonly TeamHubRoutine[];
}

/**
 * Calm inline status pill for Ongoing Helper Rooms surfacing the most recent
 * quiet automation check without adding network calls or card-in-card chrome.
 * Returns `null` when no valid quiet check exists.
 */
export function QuietPatrolTracePill({
  nowMs,
  onInspectRoutines,
  routines,
}: QuietPatrolTracePillProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const isSimple = useInterfaceMode()?.simple === true;

  const summary = useMemo(() => summarizeQuietPatrol(routines), [routines]);

  if (summary.state === "none" || !summary.latestQuietAtIso) {
    return null;
  }

  const timeLabel = formatQuietCheckTime(
    summary.latestQuietAtIso,
    locale,
    nowMs,
  );
  if (!timeLabel) {
    return null;
  }

  const resolvedName = summary.latestRoutineTitle || t(m.quietPillFallbackName);
  const isWarning = summary.state === "source_warning";

  const ariaLabel = isWarning
    ? t(m.quietPillSourceWarningAria, { time: timeLabel })
    : t(m.quietPillAria, { time: timeLabel });

  const label = isWarning
    ? t(m.quietPillSourceWarning, { time: timeLabel })
    : isSimple
      ? t(m.quietPillSimpleAllClear, { time: timeLabel })
      : summary.quietRoutineCount > 1
        ? t(m.quietPillExpertMulti, {
            count: summary.quietRoutineCount,
            name: resolvedName,
            time: timeLabel,
          })
        : t(m.quietPillExpertAllClear, {
            name: resolvedName,
            time: timeLabel,
          });

  return (
    <button
      aria-label={ariaLabel}
      className={cn(
        "inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-4 tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[26px] motion-reduce:transition-none",
        isWarning
          ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text) hover:opacity-90"
          : "border-app-border/75 bg-app-surface-soft/65 text-app-muted hover:border-app-border-strong hover:bg-app-surface-soft hover:text-app-ink",
      )}
      data-patrol-state={summary.state}
      data-testid="quiet-patrol-trace-pill"
      onClick={onInspectRoutines}
      title={isWarning ? ariaLabel : resolvedName}
      type="button"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full ring-2",
          isWarning
            ? "bg-app-warning ring-(--app-status-warning-border)"
            : "bg-app-success ring-(--app-status-success-border)",
        )}
      />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}
