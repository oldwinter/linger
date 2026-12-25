import type { CSSProperties, ReactNode } from "react";

import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import type { TeamHubUsageUpdatedEvent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ParsedModelRetryInfo } from "../../runtime-status/runtime-tool-presentation";
import { liveRunCapsuleMessages as capsuleMessages } from "../live-run-capsule.messages";
import {
  resolveCalmStageNarrativeMessage,
  type LiveRunCalmProgress,
  type LiveRunCalmStage,
  type LiveRunCalmTelemetrySummary,
  type LiveRunDisplayMode,
} from "./live-run-calm-model";
import { liveRunCalmMessages as m } from "./live-run-calm.messages";

function formatExpertRetryLabel(
  t: ReturnType<typeof useT>,
  retryInfo: ParsedModelRetryInfo,
): string {
  if (retryInfo.attempt && retryInfo.httpStatus) {
    return t(capsuleMessages.retryBadgeAttemptHttp, {
      attempt: retryInfo.attempt,
      status: retryInfo.httpStatus,
    });
  }
  if (retryInfo.attempt) {
    return t(capsuleMessages.retryBadgeAttempt, { attempt: retryInfo.attempt });
  }
  return t(capsuleMessages.retryBadgeGeneric);
}

/**
 * Calm step progress bar (2px track) when a step plan exists, or a single-line
 * de-jargoned narrative when no step plan has been published yet.
 */
export function LiveRunCalmProgressStrip({
  activeStage,
  displayMode,
  planAction,
  progress,
  toolCount,
}: {
  readonly activeStage: LiveRunCalmStage;
  readonly displayMode: LiveRunDisplayMode;
  readonly planAction?: ReactNode;
  readonly progress: LiveRunCalmProgress;
  readonly toolCount: number;
}) {
  const t = useT();

  if (progress.total > 0) {
    const summaryLabel = progress.allDone
      ? t(m.progressAllDone, { total: progress.total })
      : t(m.progressSummary, {
          completed: progress.completed,
          total: progress.total,
        });

    return (
      <div className="space-y-1.5" data-testid="live-run-calm-progress">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] leading-4">
          <span className="truncate font-medium text-app-muted">
            {t(m.progressLabel)}
          </span>
          {planAction}
          <span className="shrink-0 text-app-muted tabular-nums">
            {summaryLabel}
          </span>
        </div>
        <div
          aria-label={t(m.progressLabel)}
          aria-valuemax={progress.total}
          aria-valuemin={0}
          aria-valuenow={progress.completed}
          className="h-[2px] w-full overflow-hidden rounded-full bg-[var(--app-progress-track)]"
          role="progressbar"
        >
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none",
              progress.allDone
                ? "bg-app-success"
                : "bg-[var(--app-progress-fill)]",
            )}
            style={{ width: `${progress.percent}%` }}
          />
        </div>
      </div>
    );
  }

  if (displayMode === "simple") {
    const narrative =
      progress.activeStepSummary ??
      t(resolveCalmStageNarrativeMessage(activeStage));
    return (
      <p
        className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-app-muted"
        data-testid="live-run-calm-narrative"
        role="status"
      >
        <span className="min-w-0 truncate">{narrative}</span>
        {toolCount > 0 ? (
          <span className="shrink-0 text-[11px] text-app-subtle tabular-nums">
            · {t(m.calmActionsCount, { count: toolCount })}
          </span>
        ) : null}
      </p>
    );
  }

  return (
    <p className="text-xs text-app-muted" role="status">
      {progress.activeStepSummary ?? t(capsuleMessages.noPlanYet)}
    </p>
  );
}

/**
 * Stratified telemetry header layer:
 * - Simple Mode hides raw tokens, KV cache warnings, and HTTP status codes
 *   behind plain-language notices and a read-only "Run details" disclosure.
 * - Expert Mode preserves the full telemetry badges and testids verbatim.
 */
export function LiveRunCalmTelemetryLayer({
  displayMode,
  latestUsage,
  onToggleTechnicalDetails,
  showTechnicalDetails,
  technicalDetailsId,
  telemetry,
}: {
  readonly displayMode: LiveRunDisplayMode;
  readonly latestUsage?: TeamHubUsageUpdatedEvent;
  readonly onToggleTechnicalDetails: () => void;
  readonly showTechnicalDetails: boolean;
  readonly technicalDetailsId: string;
  readonly telemetry: LiveRunCalmTelemetrySummary;
}) {
  const t = useT();

  if (displayMode === "simple") {
    if (!telemetry.hasTechnicalDetails) return null;

    const retryText = telemetry.retry
      ? telemetry.retry.attempt
        ? t(m.calmRetryingAttempt, { attempt: telemetry.retry.attempt })
        : t(m.calmRetryingGeneric)
      : null;

    return (
      <div
        className="flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums"
        data-testid="live-run-calm-telemetry"
      >
        {retryText ? (
          <span
            className="inline-flex h-5 items-center gap-1.5 rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 text-[10.5px] font-medium text-(--app-status-warning-text)"
            data-testid="live-run-calm-retry-notice"
          >
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-app-warning"
            />
            <span>{retryText}</span>
          </span>
        ) : null}
        {telemetry.compacting ? (
          <span
            className="inline-flex h-5 items-center gap-1.5 rounded-full bg-muted px-2 text-[10.5px] text-muted-foreground"
            data-testid="live-run-calm-tidying-notice"
          >
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-telemetry-compressed"
            />
            <span>{t(m.calmTidyingContext)}</span>
          </span>
        ) : null}
        <button
          aria-controls={showTechnicalDetails ? technicalDetailsId : undefined}
          aria-expanded={showTechnicalDetails}
          className="inline-flex h-5 items-center rounded-md px-1.5 text-[10.5px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus motion-reduce:transition-none"
          data-testid="live-run-calm-details-toggle"
          data-voice-close={showTechnicalDetails ? "" : undefined}
          onClick={onToggleTechnicalDetails}
          type="button"
        >
          {t(
            showTechnicalDetails
              ? m.hideTechnicalDetails
              : m.showTechnicalDetails,
          )}
        </button>
      </div>
    );
  }

  if (!telemetry.retry && !telemetry.compacting && !telemetry.hasUsage) {
    return null;
  }

  const retryLabel = telemetry.retry
    ? formatExpertRetryLabel(t, telemetry.retry)
    : null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums">
      {retryLabel ? (
        <span
          className="town-badge h-5 px-1.5 text-[10.5px] text-foreground"
          data-testid="live-run-retry-badge"
          style={
            { "--town-badge-dot": "var(--telemetry-warn)" } as CSSProperties
          }
        >
          <span>{retryLabel}</span>
        </span>
      ) : null}
      {telemetry.compacting ? (
        <span
          className="town-badge h-5 px-1.5 text-[10.5px] text-foreground"
          data-testid="live-run-compaction-badge"
          style={
            {
              "--town-badge-dot": "var(--telemetry-compressed)",
            } as CSSProperties
          }
        >
          <span>{t(capsuleMessages.compactionBadge)}</span>
        </span>
      ) : null}
      {telemetry.hasUsage && latestUsage ? (
        <span
          className="town-badge h-5 px-1.5 font-mono text-[10.5px] text-secondary-foreground"
          data-testid="live-run-usage-pill"
          style={
            {
              "--town-badge-dot": telemetry.hasKvDegraded
                ? "var(--telemetry-warn)"
                : "var(--telemetry-compute)",
            } as CSSProperties
          }
          title={
            telemetry.hasKvDegraded
              ? t(capsuleMessages.liveUsageKvDegraded)
              : undefined
          }
        >
          <span>
            {[
              telemetry.usageTokens > 0
                ? t(capsuleMessages.liveUsageTokens, {
                    tokens: formatCompactTokens(telemetry.usageTokens),
                  })
                : null,
              telemetry.requestCount > 0
                ? t(capsuleMessages.liveUsageSteps, {
                    count: telemetry.requestCount,
                  })
                : null,
              telemetry.toolCount > 0
                ? t(capsuleMessages.liveUsageTools, {
                    count: telemetry.toolCount,
                  })
                : null,
            ]
              .filter(Boolean)
              .join(" \u00b7 ")}
          </span>
        </span>
      ) : null}
    </div>
  );
}

/**
 * Lightweight on-demand technical metrics row shown in Simple Mode only after
 * the reader explicitly clicks "Run details".
 */
export function LiveRunCalmTechnicalDetailsRow({
  id,
  telemetry,
}: {
  readonly id: string;
  readonly telemetry: LiveRunCalmTelemetrySummary;
}) {
  const t = useT();
  const segments: string[] = [];

  if (telemetry.usageTokens > 0) {
    segments.push(
      t(m.expertUsageTokens, {
        tokens: formatCompactTokens(telemetry.usageTokens),
      }),
    );
  }
  if (telemetry.requestCount > 0) {
    segments.push(
      t(capsuleMessages.liveUsageSteps, { count: telemetry.requestCount }),
    );
  }
  if (telemetry.toolCount > 0) {
    segments.push(
      t(capsuleMessages.liveUsageTools, { count: telemetry.toolCount }),
    );
  }
  if (telemetry.hasKvDegraded) {
    segments.push(t(m.expertCacheWarming));
  }
  if (telemetry.retry) {
    segments.push(formatExpertRetryLabel(t, telemetry.retry));
  }
  if (telemetry.compacting) {
    segments.push(t(capsuleMessages.compactionBadge));
  }

  if (segments.length === 0) return null;

  return (
    <div
      aria-label={t(m.technicalDetailsRegionAria)}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/70 pt-2 font-mono text-[11px] text-app-muted tabular-nums"
      data-testid="live-run-calm-technical-details"
      id={id}
      role="region"
    >
      {segments.map((segment, index) => (
        <span className="inline-flex items-center gap-2" key={segment}>
          {index > 0 ? (
            <span aria-hidden="true" className="text-border-hover">
              {"\u00b7"}
            </span>
          ) : null}
          <span>{segment}</span>
        </span>
      ))}
    </div>
  );
}
