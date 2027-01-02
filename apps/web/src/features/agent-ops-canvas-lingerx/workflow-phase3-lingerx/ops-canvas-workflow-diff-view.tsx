import {
  Alert02Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  OpsCanvasWorkflowDiffChange,
  OpsCanvasWorkflowDiffReason,
  OpsCanvasWorkflowDiffResponse,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import {
  describeWorkflowDiffChange,
  describeWorkflowDiffReason,
  formatWorkflowDiffScope,
  formatWorkflowDiffValue,
  isElevatedWorkflowDiff,
  isValidWorkflowDiffResponse,
  safeWorkflowCount,
  safeWorkflowDiffChanges,
  safeWorkflowDiffReasons,
  type Phase3Translator,
} from "./ops-canvas-workflow-model";

export interface OpsCanvasWorkflowDiffViewProps {
  readonly diff: OpsCanvasWorkflowDiffResponse;
  readonly elevatedConfirmed: boolean;
  readonly onElevatedConfirmedChange: (confirmed: boolean) => void;
  readonly disabled?: boolean;
}

interface NormalizedDiffSummary {
  readonly elevatedReasonCount: number;
  readonly handoffsAdded: number;
  readonly handoffsModified: number;
  readonly handoffsRemoved: number;
  readonly stepsAdded: number;
  readonly stepsModified: number;
  readonly stepsRemoved: number;
}

function WorkflowDiffRiskBanner({
  badgeText,
  elevated,
  subtitleText,
  titleText,
}: {
  readonly badgeText: string;
  readonly elevated: boolean;
  readonly subtitleText: string;
  readonly titleText: string;
}) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="flex min-w-0 items-start gap-2">
        <Icon
          className={cn(
            "mt-0.5 shrink-0",
            elevated
              ? "text-(--app-status-danger-text)"
              : "text-(--app-status-success-text)",
          )}
          icon={elevated ? Alert02Icon : CheckmarkCircle02Icon}
          size={15}
        />
        <div className="min-w-0">
          <h3
            className={cn(
              "font-semibold",
              elevated
                ? "text-(--app-status-danger-text)"
                : "text-(--app-status-success-text)",
            )}
            data-testid="ops-canvas-workflow-diff-risk-title"
          >
            {titleText}
          </h3>
          <p className="mt-0.5 leading-4 text-app-ink">{subtitleText}</p>
        </div>
      </div>
      <StatusPill tone={elevated ? "danger" : "success"}>
        {badgeText}
      </StatusPill>
    </div>
  );
}

function WorkflowDiffSummaryBar({
  malformed,
  summary,
  t,
}: {
  readonly malformed: boolean;
  readonly summary: NormalizedDiffSummary;
  readonly t: Phase3Translator;
}) {
  if (malformed) {
    return (
      <p
        className="rounded-xl border border-(--app-status-danger-border) bg-app-surface px-2.5 py-2 text-2xs font-medium text-(--app-status-danger-text)"
        data-testid="ops-canvas-workflow-malformed-blocked-hint"
        role="alert"
      >
        {t(p3.diffMalformedBlockedHint)}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-2xs tabular-nums">
      <span className="rounded-md border border-border bg-app-surface px-2 py-0.5 text-app-ink">
        {t(p3.diffSummarySteps, {
          added: summary.stepsAdded,
          modified: summary.stepsModified,
          removed: summary.stepsRemoved,
        })}
      </span>
      <span className="rounded-md border border-border bg-app-surface px-2 py-0.5 text-app-ink">
        {t(p3.diffSummaryHandoffs, {
          added: summary.handoffsAdded,
          modified: summary.handoffsModified,
          removed: summary.handoffsRemoved,
        })}
      </span>
    </div>
  );
}

function WorkflowDiffReasonsSection({
  reasons,
  t,
}: {
  readonly reasons: readonly OpsCanvasWorkflowDiffReason[];
  readonly t: Phase3Translator;
}) {
  if (reasons.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid="ops-canvas-workflow-diff-reasons">
      <p className="text-2xs font-semibold uppercase tracking-wide text-(--app-status-danger-text)">
        {t(p3.diffReasonsHeading, { count: reasons.length })}
      </p>
      <ul className="space-y-1.5">
        {reasons.map((reason) => {
          const info = describeWorkflowDiffReason(reason, t);
          const rawScope = reason.handoffKey || reason.stepId;
          const scopeBadge = formatWorkflowDiffScope(rawScope, t);
          return (
            <li
              className="rounded-xl border border-(--app-status-danger-border) bg-app-surface px-2.5 py-2"
              data-diff-reason-code={reason.code}
              data-testid={`ops-canvas-workflow-diff-reason-${reason.code}`}
              key={`${reason.code}:${rawScope ?? "global"}:${reason.field ?? ""}:${reason.message}`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Icon
                  className="shrink-0 text-(--app-status-danger-text)"
                  icon={Shield01Icon}
                  size={12}
                />
                <span className="font-semibold text-(--app-status-danger-text)">
                  {info.title}
                </span>
                {scopeBadge ? (
                  <span className="rounded border border-border bg-app-surface-soft px-1.5 py-0.5 font-mono text-2xs text-app-muted">
                    {scopeBadge}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 leading-4 text-app-ink">{info.description}</p>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function WorkflowDiffChangeList({
  changes,
  t,
}: {
  readonly changes: readonly OpsCanvasWorkflowDiffChange[];
  readonly t: Phase3Translator;
}) {
  return (
    <div className="space-y-1.5" data-testid="ops-canvas-workflow-diff-changes">
      <p className="text-2xs font-semibold uppercase tracking-wide text-app-muted">
        {t(p3.diffChangesHeading, { count: changes.length })}
      </p>
      {changes.length === 0 ? (
        <p className="rounded-xl border border-border bg-app-surface px-2.5 py-2 text-2xs text-app-muted">
          {t(p3.diffNoChanges)}
        </p>
      ) : (
        <ul className="max-h-44 space-y-1.5 overflow-y-auto">
          {changes.map((change) => {
            const rawScope = change.handoffKey || change.stepId;
            const scope = formatWorkflowDiffScope(rawScope, t);
            const isHigh = change.riskImpact === "elevated";
            const beforeLabel = formatWorkflowDiffValue(
              change.beforeValue,
              t,
              change.field,
            );
            const afterLabel = formatWorkflowDiffValue(
              change.afterValue,
              t,
              change.field,
            );
            return (
              <li
                className={cn(
                  "rounded-xl border bg-app-surface px-2.5 py-2",
                  isHigh
                    ? "border-(--app-status-danger-border)"
                    : "border-border",
                )}
                data-diff-change-kind={change.kind}
                key={`${change.kind}:${rawScope ?? ""}:${change.field ?? ""}:${change.beforeValue ?? ""}:${change.afterValue ?? ""}:${change.message}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-medium text-app-ink">
                    {describeWorkflowDiffChange(change, t)}
                  </span>
                  {scope ? (
                    <span className="rounded border border-border bg-app-surface-soft px-1.5 py-0.5 font-mono text-2xs text-app-muted">
                      {scope}
                    </span>
                  ) : null}
                </div>
                {beforeLabel || afterLabel ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-app-muted">
                    {beforeLabel ? (
                      <span className="max-w-full break-all rounded bg-app-surface-soft px-1.5 py-0.5 font-mono">
                        {beforeLabel}
                      </span>
                    ) : null}
                    {beforeLabel && afterLabel ? (
                      <Icon
                        className="shrink-0"
                        icon={ArrowRight01Icon}
                        size={10}
                      />
                    ) : null}
                    {afterLabel ? (
                      <span className="max-w-full break-all rounded bg-app-surface-soft px-1.5 py-0.5 font-mono text-app-ink">
                        {afterLabel}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function WorkflowDiffConfirmationBox({
  confirmId,
  disabled,
  elevatedConfirmed,
  onElevatedConfirmedChange,
  t,
}: {
  readonly confirmId: string;
  readonly disabled: boolean;
  readonly elevatedConfirmed: boolean;
  readonly onElevatedConfirmedChange: (confirmed: boolean) => void;
  readonly t: Phase3Translator;
}) {
  return (
    <div className="rounded-xl border border-(--app-status-danger-border) bg-app-surface p-2.5">
      <label
        className="flex cursor-pointer items-start gap-2 text-xs font-medium text-app-ink"
        htmlFor={confirmId}
      >
        <input
          checked={elevatedConfirmed}
          className="mt-0.5 size-4 shrink-0 accent-primary"
          data-testid="ops-canvas-workflow-elevated-confirm"
          data-voice-risk="never"
          disabled={disabled}
          id={confirmId}
          onChange={(event) => onElevatedConfirmedChange(event.target.checked)}
          type="checkbox"
        />
        <span className="leading-4">{t(p3.diffElevatedConfirmLabel)}</span>
      </label>
      {!elevatedConfirmed ? (
        <p
          className="mt-1.5 text-2xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-workflow-elevated-gate-hint"
        >
          {t(p3.diffElevatedGateHint)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Risk-tiered diff card for `.linger-workflow.yaml` template updates:
 * - `low` risk: soft green card with structural summary & change details.
 * - `elevated` risk: high-contrast danger alert card listing every triggered
 *   escalation reason and gating apply behind an explicit confirmation checkbox.
 * - `invalid` (malformed / empty diff): fail-closed danger card that blocks Apply.
 */
export function OpsCanvasWorkflowDiffView({
  diff,
  disabled = false,
  elevatedConfirmed,
  onElevatedConfirmedChange,
}: OpsCanvasWorkflowDiffViewProps) {
  const t = useT();
  const confirmId = useId();
  const malformed = !isValidWorkflowDiffResponse(diff);
  const elevated = malformed || isElevatedWorkflowDiff(diff);
  const reasons = safeWorkflowDiffReasons(diff?.reasons);
  const changes = safeWorkflowDiffChanges(diff?.changes);
  const rawSummary =
    diff && typeof diff.summary === "object" && diff.summary !== null
      ? diff.summary
      : undefined;
  const summary: NormalizedDiffSummary = {
    elevatedReasonCount: safeWorkflowCount(
      rawSummary?.elevatedReasonCount ?? reasons.length,
    ),
    handoffsAdded: safeWorkflowCount(rawSummary?.handoffsAdded),
    handoffsModified: safeWorkflowCount(rawSummary?.handoffsModified),
    handoffsRemoved: safeWorkflowCount(rawSummary?.handoffsRemoved),
    stepsAdded: safeWorkflowCount(rawSummary?.stepsAdded),
    stepsModified: safeWorkflowCount(rawSummary?.stepsModified),
    stepsRemoved: safeWorkflowCount(rawSummary?.stepsRemoved),
  };

  const titleText = t(
    malformed
      ? p3.diffMalformedTitle
      : elevated
        ? p3.diffElevatedRiskTitle
        : p3.diffLowRiskTitle,
  );
  const subtitleText = t(
    malformed
      ? p3.diffMalformedSubtitle
      : elevated
        ? p3.diffElevatedRiskSubtitle
        : p3.diffLowRiskSubtitle,
  );
  const badgeText = t(
    malformed
      ? p3.diffRiskBadgeBlocked
      : elevated
        ? p3.diffRiskBadgeElevated
        : p3.diffRiskBadgeLow,
  );

  return (
    <section
      aria-label={titleText}
      className={cn(
        "space-y-3 rounded-2xl border p-3.5 text-xs",
        elevated
          ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface)"
          : "border-(--app-status-success-border) bg-(--app-status-success-surface)",
      )}
      data-diff-malformed={malformed ? "true" : undefined}
      data-diff-risk={malformed ? "invalid" : elevated ? "elevated" : "low"}
      data-testid="ops-canvas-workflow-diff-view"
    >
      <WorkflowDiffRiskBanner
        badgeText={badgeText}
        elevated={elevated}
        subtitleText={subtitleText}
        titleText={titleText}
      />
      <WorkflowDiffSummaryBar malformed={malformed} summary={summary} t={t} />
      <WorkflowDiffReasonsSection reasons={reasons} t={t} />
      {!malformed ? <WorkflowDiffChangeList changes={changes} t={t} /> : null}
      {!malformed && elevated ? (
        <WorkflowDiffConfirmationBox
          confirmId={confirmId}
          disabled={disabled}
          elevatedConfirmed={elevatedConfirmed}
          onElevatedConfirmedChange={onElevatedConfirmedChange}
          t={t}
        />
      ) : null}
    </section>
  );
}
