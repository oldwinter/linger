import {
  AlertCircleIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  dismissCrewBackgroundPill,
  useCrewDiagnosisState,
} from "./crew-diagnosis-store";
import type { CrewDiagnosisJobStage } from "./crew-model";
import { crewProactiveMessages as em } from "./crew-proactive.messages";
import {
  CREW_JADE_DOT_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_PILL_FAILED_STYLE,
  CREW_PILL_READY_STYLE,
  CREW_PILL_RUNNING_STYLE,
} from "./crew-styles";
import { usePrefersReducedMotion } from "./use-reduced-motion";

function stageTooltipMessage(stage: CrewDiagnosisJobStage | undefined) {
  switch (stage) {
    case "analyzing_model":
      return em.backgroundPillStageAnalyzing;
    case "repairing_proposal":
      return em.backgroundPillStageRepairing;
    case "validating_proposal":
    case "saving_suggestion":
      return em.backgroundPillStageValidating;
    case "collecting_evidence":
    default:
      return em.backgroundPillStageCollecting;
  }
}

function elapsedSecondsSince(
  startedAtIso: string | undefined,
  nowMs: number,
): number {
  if (!startedAtIso) return 0;
  const parsed = Date.parse(startedAtIso);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((nowMs - parsed) / 1_000));
}

/**
 * Raycast-inspired non-blocking status pill anchored in the top-right safe zone
 * beneath the workspace header bar so it never obstructs the chat composer,
 * send button, left navigation rail, or mobile bottom bar.
 */
export function CrewBackgroundPill({
  onOpenOrganizer,
  scopeKey,
}: {
  readonly onOpenOrganizer: (suggestionId?: string) => void;
  readonly scopeKey: string;
}) {
  const t = useT();
  const reducedMotion = usePrefersReducedMotion();
  const state = useCrewDiagnosisState(scopeKey);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isRunning = state.phase === "running";
  const isReady = state.phase === "ready";
  const isFailed = state.phase === "failed";
  const isDismissed =
    !isRunning &&
    state.job?.job_id !== undefined &&
    state.dismissedJobId === state.job.job_id;
  const visible =
    !state.dialogOpen && (isRunning || isReady || isFailed) && !isDismissed;

  useEffect(() => {
    if (!visible || !isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [isRunning, visible]);

  if (!visible) return null;

  const elapsed = elapsedSecondsSince(state.job?.started_at, nowMs);
  const baseStageTooltip = t(stageTooltipMessage(state.job?.stage));
  const runningTooltip =
    typeof state.job?.helper_count === "number" &&
    typeof state.job?.evidence_count === "number"
      ? t(em.backgroundPillCountsTooltip, {
          evidence: state.job.evidence_count,
          helpers: state.job.helper_count,
          stage: baseStageTooltip,
        })
      : baseStageTooltip;

  const pillStyle = isRunning
    ? CREW_PILL_RUNNING_STYLE
    : isReady
      ? CREW_PILL_READY_STYLE
      : CREW_PILL_FAILED_STYLE;

  return (
    <aside
      aria-label={t(em.backgroundPillRegion)}
      className="pointer-events-none fixed top-[calc(env(safe-area-inset-top)+92px)] right-3 z-[60] flex max-w-[calc(100vw-24px)] flex-col items-end gap-1.5 sm:top-[106px] sm:right-5"
      data-crew-pill-phase={state.phase}
      data-crew-pill-scope={scopeKey}
      data-testid="crew-background-pill-dock"
    >
      <div
        className="pointer-events-auto inline-flex max-w-full items-center gap-1 rounded-full border backdrop-blur-md transition-colors motion-reduce:transition-none"
        style={pillStyle}
      >
        <button
          className={cn(
            "inline-flex min-w-0 items-center gap-2 rounded-full py-1.5 pl-3 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isRunning ? "pr-3.5" : "pr-1.5",
          )}
          data-testid="crew-background-pill-button"
          onClick={() =>
            onOpenOrganizer(
              isReady ? (state.completedSuggestionId ?? undefined) : undefined,
            )
          }
          title={isRunning ? runningTooltip : undefined}
          type="button"
        >
          {isRunning ? (
            <>
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  !reducedMotion && "motion-safe:animate-pulse",
                )}
                data-crew-pill-pulse={reducedMotion ? "reduced" : "active"}
                style={CREW_JADE_DOT_STYLE}
              />
              <span className="truncate">{t(em.backgroundPillRunning)}</span>
              <span
                className="shrink-0 text-muted-foreground tabular-nums"
                data-testid="crew-background-pill-elapsed"
              >
                {"· "}
                {t(em.backgroundPillElapsed, { seconds: elapsed })}
              </span>
            </>
          ) : isReady ? (
            <>
              <span className="shrink-0" style={CREW_JADE_TEXT_STYLE}>
                <Icon icon={CheckmarkCircle02Icon} size={14} />
              </span>
              <span className="truncate font-semibold">
                {t(em.backgroundPillReady)}
              </span>
            </>
          ) : (
            <>
              <Icon
                className="shrink-0 text-(--app-status-warning-text)"
                icon={AlertCircleIcon}
                size={14}
              />
              <span className="truncate font-semibold text-(--app-status-warning-text)">
                {t(em.backgroundPillFailed)}
              </span>
            </>
          )}
        </button>

        {!isRunning ? (
          <button
            aria-label={t(em.backgroundPillDismissAria)}
            className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-testid="crew-background-pill-dismiss"
            data-voice-close=""
            onClick={() => dismissCrewBackgroundPill(scopeKey)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        ) : null}
      </div>

      {isRunning && state.minimizedNotice ? (
        <p
          className="pointer-events-auto rounded-lg border border-border bg-popover/95 px-2.5 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur-sm"
          data-testid="crew-background-minimized-notice"
          role="status"
        >
          {t(em.backgroundPillMinimizedHint)}
        </p>
      ) : null}
    </aside>
  );
}
