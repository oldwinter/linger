import {
  CheckmarkCircle02Icon,
  Clock01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { CrewDiagnosisJob, CrewDiagnosisJobStage } from "./crew-model";
import {
  CREW_BEFORE_PANE_STYLE,
  CREW_JADE_BADGE_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_STEP_ACTIVE_RING_STYLE,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

const DEEP_THINKING_HINT_SECONDS = 12;

function stageIndex(stage: CrewDiagnosisJobStage | undefined): 0 | 1 | 2 {
  switch (stage) {
    case "collecting_evidence":
    case undefined:
      return 0;
    case "analyzing_model":
    case "repairing_proposal":
      return 1;
    case "validating_proposal":
    case "saving_suggestion":
      return 2;
  }
}

function computeElapsedSeconds(
  startedAtIso: string | undefined,
  nowMs: number,
): number {
  if (!startedAtIso) return 0;
  const parsed = Date.parse(startedAtIso);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((nowMs - parsed) / 1_000));
}

export function CrewAnalysisProgressCard({
  job,
  reducedMotion = false,
}: {
  readonly job: CrewDiagnosisJob | null;
  readonly reducedMotion?: boolean;
}) {
  const t = useT();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, []);

  const currentIndex = stageIndex(job?.stage);
  const elapsedSeconds = computeElapsedSeconds(job?.started_at, nowMs);
  const isRepairing = job?.stage === "repairing_proposal";
  const showDeepThinkingHint =
    currentIndex === 1 && elapsedSeconds >= DEEP_THINKING_HINT_SECONDS;

  const hasRealCounts =
    typeof job?.helper_count === "number" &&
    typeof job?.evidence_count === "number";

  const step1Done = currentIndex > 0;
  const step2Done = currentIndex > 1;
  const step2Active = currentIndex === 1;
  const step3Active = currentIndex === 2;

  return (
    <section
      aria-busy="true"
      aria-live="polite"
      className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5"
      data-crew-analysis-stage={job?.stage ?? "collecting_evidence"}
      data-testid="crew-analysis-progress"
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex items-center gap-1.5 text-xs font-semibold"
          style={CREW_JADE_TEXT_STYLE}
        >
          <Icon icon={SparklesIcon} size={14} />
          <span>{t(m.analysisProgressHeading)}</span>
        </div>
        <span
          className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums"
          data-testid="crew-analysis-elapsed"
        >
          <Icon icon={Clock01Icon} size={12} />
          <span>{t(m.analysisElapsedBadge, { seconds: elapsedSeconds })}</span>
        </span>
      </div>

      <ol className="space-y-3.5">
        {/* Step 1: Gather recent collaboration signals */}
        <li
          className="flex items-start gap-3"
          data-crew-progress-step="1"
          data-state={step1Done ? "done" : "active"}
        >
          <span
            aria-hidden="true"
            className={cn(
              "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
              !step1Done && !reducedMotion && "animate-pulse",
            )}
            style={
              step1Done ? CREW_JADE_BADGE_STYLE : CREW_STEP_ACTIVE_RING_STYLE
            }
          >
            {step1Done ? <Icon icon={CheckmarkCircle02Icon} size={13} /> : "1"}
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-sm font-semibold text-foreground">
              {t(m.analysisStep1Title)}
            </p>
            <p
              className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="crew-analysis-step1-desc"
            >
              {step1Done
                ? hasRealCounts
                  ? t(m.analysisStep1DoneCounts, {
                      evidence: job.evidence_count!,
                      helpers: job.helper_count!,
                    })
                  : t(m.analysisStep1DoneFallback)
                : t(m.analysisStep1Pending)}
            </p>
          </div>
        </li>

        {/* Step 2: Another Me analyzes roles & grouping opportunities */}
        <li
          className="flex items-start gap-3"
          data-crew-progress-step="2"
          data-state={step2Done ? "done" : step2Active ? "active" : "pending"}
        >
          <span
            aria-hidden="true"
            className={cn(
              "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
              !step2Done && !step2Active && "bg-muted text-muted-foreground",
              step2Active && !reducedMotion && "animate-pulse",
            )}
            style={
              step2Done
                ? CREW_JADE_BADGE_STYLE
                : step2Active
                  ? CREW_STEP_ACTIVE_RING_STYLE
                  : undefined
            }
          >
            {step2Done ? <Icon icon={CheckmarkCircle02Icon} size={13} /> : "2"}
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <p
              className={cn(
                "text-sm font-semibold",
                step2Done || step2Active
                  ? "text-foreground"
                  : "text-muted-foreground",
              )}
            >
              {t(m.analysisStep2Title)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
              {step2Done
                ? t(m.analysisStep2Done)
                : step2Active
                  ? isRepairing
                    ? t(m.analysisStep2Repairing)
                    : t(m.analysisStep2Running)
                  : t(m.analysisStep2Pending)}
            </p>
            {showDeepThinkingHint ? (
              <p
                className="text-xs font-medium"
                data-testid="crew-analysis-deep-thinking-hint"
                style={CREW_JADE_TEXT_STYLE}
              >
                {t(m.analysisStep2DeepThinkingHint)}
              </p>
            ) : null}
          </div>
        </li>

        {/* Step 3: Verify safety & build before/after preview */}
        <li
          className="flex items-start gap-3"
          data-crew-progress-step="3"
          data-state={step3Active ? "active" : "pending"}
        >
          <span
            aria-hidden="true"
            className={cn(
              "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
              !step3Active && "bg-muted text-muted-foreground",
              step3Active && !reducedMotion && "animate-pulse",
            )}
            style={step3Active ? CREW_STEP_ACTIVE_RING_STYLE : undefined}
          >
            3
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p
              className={cn(
                "text-sm font-semibold",
                step3Active ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {t(m.analysisStep3Title)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
              {step3Active
                ? t(m.analysisStep3Running)
                : t(m.analysisStep3Pending)}
            </p>
          </div>
        </li>
      </ol>

      <div
        className="rounded-xl border px-3 py-2 text-xs leading-relaxed text-muted-foreground"
        data-testid="crew-analysis-safe-close-note"
        style={CREW_BEFORE_PANE_STYLE}
      >
        {t(m.analysisSafeCloseNote)}
      </div>
    </section>
  );
}
