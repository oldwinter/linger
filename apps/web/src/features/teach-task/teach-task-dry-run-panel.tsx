import {
  AlertCircleIcon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  PlayIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import {
  formatAdaptiveTimestamp,
  formatDateTime,
  parseValidTimestamp,
} from "@/lib/date-format";

import { containsSecretPattern } from "./privacy-mask";
import { TeachTaskSurfaceCard } from "./teach-task-card";
import { teachTaskMessages as m } from "./teach-task.messages";
import {
  TEACH_TASK_RECOMMENDED_MIN_PASSES,
  type TeachTaskSkillDraft,
} from "./types";

export function TeachTaskDryRunPanel({
  draft,
  onPromoteToAutomation,
  onRunDryRun,
  promoting,
  runningDryRun,
}: {
  readonly draft: TeachTaskSkillDraft;
  readonly onPromoteToAutomation: () => void;
  readonly onRunDryRun: (sampleInput: string) => void;
  readonly promoting: boolean;
  readonly runningDryRun: boolean;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const [sampleInput, setSampleInput] = useState("");
  const [confirmUnverified, setConfirmUnverified] = useState(false);

  const hasSecretInSample = containsSecretPattern(sampleInput);
  const isVerified =
    draft.passedDryRunCount >= TEACH_TASK_RECOMMENDED_MIN_PASSES;

  function handlePromoteClick() {
    if (!isVerified && !confirmUnverified) {
      setConfirmUnverified(true);
      return;
    }
    setConfirmUnverified(false);
    onPromoteToAutomation();
  }

  return (
    <div className="flex flex-col gap-4" data-testid="teach-task-dry-run-panel">
      <TeachTaskSurfaceCard>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              {t(m.verifyHeading)}
            </h3>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t(m.verifySubtitle)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusPill tone={isVerified ? "success" : "neutral"}>
              <Icon
                icon={isVerified ? CheckmarkCircle02Icon : Clock01Icon}
                size={12}
              />
              <span data-testid="teach-task-pass-count">
                {t(m.verifyPassCountBadge, { count: draft.passedDryRunCount })}
              </span>
            </StatusPill>
            {isVerified ? (
              <StatusPill tone="success">{t(m.verifyReadyBadge)}</StatusPill>
            ) : null}
          </div>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">
            {t(m.verifySampleLabel)}
          </span>
          <textarea
            className="min-h-16 w-full resize-y rounded-lg border border-border bg-background p-2.5 text-xs text-foreground outline-none focus:border-ring"
            data-testid="teach-task-sample-input"
            onChange={(event) => setSampleInput(event.target.value)}
            placeholder={t(m.verifySamplePlaceholder)}
            rows={2}
            value={sampleInput}
          />
        </label>

        {hasSecretInSample ? (
          <p className="flex items-center gap-1.5 text-xs text-(--app-status-warning-text)">
            <Icon icon={AlertCircleIcon} size={14} />
            <span>{t(m.verifySampleSecretWarning)}</span>
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <Button
            data-testid="teach-task-dry-run-button"
            disabled={runningDryRun || promoting}
            onClick={() => {
              setConfirmUnverified(false);
              onRunDryRun(sampleInput);
            }}
            size="default"
            tone="secondary"
            type="button"
          >
            <Icon icon={PlayIcon} size={14} />
            <span>
              {runningDryRun ? t(m.verifyRunningButton) : t(m.verifyRunButton)}
            </span>
          </Button>

          <Button
            data-testid="teach-task-promote-automation-button"
            disabled={runningDryRun || promoting}
            onClick={handlePromoteClick}
            size="default"
            tone="primary"
            type="button"
          >
            <span>
              {promoting
                ? t(m.verifyPromotingButton)
                : t(m.verifyPromoteButton)}
            </span>
            <Icon icon={ArrowRight01Icon} size={14} />
          </Button>
        </div>

        {!isVerified ? (
          <p className="text-xs text-muted-foreground">
            {t(m.verifyRecommendMoreHint)}
          </p>
        ) : null}

        {confirmUnverified ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-warning-text)/30 bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
            role="alert"
          >
            <span>{t(m.verifyPromoteConfirmUnverified)}</span>
            <Button
              data-testid="teach-task-confirm-promote-unverified"
              onClick={handlePromoteClick}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.verifyPromoteButton)}
            </Button>
          </div>
        ) : null}
      </TeachTaskSurfaceCard>

      {/* Recent dry-run results */}
      <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
        <h4 className="text-xs font-medium text-foreground">
          {t(m.verifyHistoryTitle)}
        </h4>

        {draft.dryRuns.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t(m.verifyHistoryEmpty)}
          </p>
        ) : (
          <ul
            className="flex flex-col gap-2"
            data-testid="teach-task-dry-run-history"
          >
            {draft.dryRuns.map((run) => (
              <li
                className="flex flex-col gap-1.5 rounded-lg border border-border/80 bg-background p-3"
                key={run.id}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusPill
                      tone={
                        run.status === "passed"
                          ? "success"
                          : run.status === "failed"
                            ? "danger"
                            : "warning"
                      }
                    >
                      <Icon icon={ShieldCheckIcon} size={12} />
                      <span>
                        {run.status === "passed"
                          ? t(m.verifyStatusPassed)
                          : run.status === "failed"
                            ? t(m.verifyStatusFailed)
                            : t(m.verifyStatusNeedsReview)}
                      </span>
                    </StatusPill>
                    <StatusPill tone="neutral">
                      {run.mode === "assistant_live"
                        ? t(m.verifyModeLive)
                        : t(m.verifyModeLocal)}
                    </StatusPill>
                  </div>
                  {(() => {
                    const runDate = parseValidTimestamp(run.runAtIso);
                    if (!runDate) {
                      return (
                        <span className="text-[11px] tabular-nums text-muted-foreground">
                          —
                        </span>
                      );
                    }
                    return (
                      <time
                        className="text-[11px] tabular-nums text-muted-foreground"
                        dateTime={runDate.toISOString()}
                        title={formatDateTime(runDate, undefined, locale)}
                      >
                        {formatAdaptiveTimestamp(runDate, {
                          locale,
                          seconds: true,
                        })}
                      </time>
                    );
                  })()}
                </div>

                <p className="text-xs text-foreground">{run.summary}</p>

                {run.assistantReply && run.assistantReply !== run.summary ? (
                  <p className="rounded-md bg-card px-2.5 py-2 text-[11px] leading-5 whitespace-pre-wrap text-muted-foreground">
                    {run.assistantReply}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
