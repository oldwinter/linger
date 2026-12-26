import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  LinkSquare02Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { verificationRollupLingerxMessages as m } from "./verification-rollup-lingerx.messages";
import type {
  VerificationCheckItem,
  VerificationFollowUpDisabledReason,
  VerificationRollupProjection,
  VerificationSourceAvailability,
  VerificationStatus,
} from "./verification-rollup-model";

function statusLabel(status: VerificationStatus, t: Translate): string {
  switch (status) {
    case "verified":
      return t(m.statusVerified);
    case "diverged":
      return t(m.statusDiverged);
    case "gap":
      return t(m.statusGap);
    case "in_progress":
      return t(m.statusInProgress);
  }
}

function statusPillClass(status: VerificationStatus): string {
  switch (status) {
    case "verified":
      return "border-app-success/30 bg-(--app-status-success-surface) text-(--app-status-success-text)";
    case "diverged":
      return "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    case "gap":
      return "border-app-warning/35 bg-(--app-status-warning-surface) text-(--app-status-warning-text)";
    case "in_progress":
      return "border-border bg-app-surface-soft text-app-muted";
  }
}

function availabilityBadge(
  sourceState: VerificationSourceAvailability,
  t: Translate,
): string | null {
  switch (sourceState) {
    case "archived":
      return t(m.badgeArchived);
    case "read_only":
      return t(m.badgeReadOnly);
    case "offline_cached":
      return t(m.badgeOfflineCached);
    case "empty_cache":
      return t(m.badgeEmptyCache);
    case "active":
      return null;
  }
}

function disabledReasonCopy(
  reason: VerificationFollowUpDisabledReason | undefined,
  t: Translate,
): string {
  switch (reason) {
    case "archived":
      return t(m.disabledReasonArchived);
    case "read_only":
      return t(m.disabledReasonReadOnly);
    case "offline":
      return t(m.disabledReasonOffline);
    case "empty_cache":
    default:
      return t(m.disabledReasonEmptyCache);
  }
}

export interface VerificationRollupCardProps {
  readonly className?: string;
  readonly defaultExpanded?: boolean;
  readonly onReturnToSource: (item: VerificationCheckItem) => void;
  readonly projection: VerificationRollupProjection;
}

/**
 * Multi-Agent Verification Rollup Card (F13).
 *
 * - Renders nothing when fewer than 2 side-chats / delegated tasks exist.
 * - Strictly resets expanded state whenever `(accountId, tenantId, roomId)`
 *   changes via `projection.scopeKey`.
 * - Uses Town semantic tokens + Tailwind utilities only (zero custom CSS,
 *   no pulsing animations, zero `data-voice-risk="never"` on read-only/local
 *   navigation actions).
 */
export function VerificationRollupCard({
  className,
  defaultExpanded = false,
  onReturnToSource,
  projection,
}: VerificationRollupCardProps) {
  if (!projection.shouldRender) return null;

  return (
    <VerificationRollupCardBody
      className={className}
      defaultExpanded={defaultExpanded}
      key={projection.scopeKey}
      onReturnToSource={onReturnToSource}
      projection={projection}
    />
  );
}

function VerificationRollupCardBody({
  className,
  defaultExpanded,
  onReturnToSource,
  projection,
}: {
  readonly className?: string;
  readonly defaultExpanded: boolean;
  readonly onReturnToSource: (item: VerificationCheckItem) => void;
  readonly projection: VerificationRollupProjection;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const panelId = useId();
  const { counts, items } = projection;

  return (
    <section
      aria-label={t(m.regionAria)}
      className={cn(
        "w-full min-w-0 max-w-full border-b border-border/60 bg-app-surface-soft/55 px-3 py-1.5",
        className,
      )}
      data-scope-key={projection.scopeKey}
      data-testid="verification-rollup-card"
    >
      <div className="min-w-0 max-w-full rounded-xl border border-border/75 bg-app-surface shadow-2xs">
        <button
          aria-controls={panelId}
          aria-expanded={expanded}
          aria-label={
            expanded ? t(m.toggleCollapseAria) : t(m.toggleExpandAria)
          }
          className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 rounded-xl px-3 py-2 text-left transition-colors duration-150 hover:bg-app-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="verification-rollup-toggle"
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-app-surface-soft text-app-muted"
            >
              <Icon icon={Shield01Icon} size={13} />
            </span>
            <span className="truncate text-xs font-semibold text-foreground">
              {t(m.title)}
            </span>
            <span className="shrink-0 rounded-full border border-border/70 bg-app-surface-soft px-1.5 py-0.5 text-[10px] font-medium text-app-muted tabular-nums">
              {t(m.itemCount, { count: counts.total })}
            </span>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-app-success/30 bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text) tabular-nums"
              data-testid="verification-rollup-count-consensus"
            >
              <Icon aria-hidden="true" icon={CheckmarkCircle02Icon} size={11} />
              <span>{t(m.consensusCount, { count: counts.consensus })}</span>
            </span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums",
                counts.divergence > 0
                  ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                  : "border-border/70 bg-app-surface-soft text-app-muted",
              )}
              data-testid="verification-rollup-count-divergence"
            >
              <Icon aria-hidden="true" icon={Alert02Icon} size={11} />
              <span>{t(m.divergenceCount, { count: counts.divergence })}</span>
            </span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums",
                counts.gap > 0
                  ? "border-app-warning/35 bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                  : "border-border/70 bg-app-surface-soft text-app-muted",
              )}
              data-testid="verification-rollup-count-gap"
            >
              <Icon aria-hidden="true" icon={Clock01Icon} size={11} />
              <span>{t(m.gapCount, { count: counts.gap })}</span>
            </span>
            {counts.inProgress > 0 ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-app-muted tabular-nums"
                data-testid="verification-rollup-count-in-progress"
              >
                <span>
                  {t(m.inProgressCount, { count: counts.inProgress })}
                </span>
              </span>
            ) : null}
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-5 shrink-0 items-center justify-center text-app-muted transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            >
              <Icon icon={ArrowDown01Icon} size={13} />
            </span>
          </div>
        </button>

        {expanded ? (
          <div
            className="border-t border-border/60 px-3 py-2.5"
            data-testid="verification-rollup-details"
            id={panelId}
          >
            <ul className="flex flex-col gap-2">
              {items.map((item) => (
                <VerificationCheckItemRow
                  item={item}
                  key={item.id}
                  onReturnToSource={onReturnToSource}
                />
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function VerificationCheckItemRow({
  item,
  onReturnToSource,
}: {
  readonly item: VerificationCheckItem;
  readonly onReturnToSource: (item: VerificationCheckItem) => void;
}) {
  const { t } = useTranslation();
  const reasonId = useId();
  const degradedBadge = availabilityBadge(item.sourceState, t);
  const disabledReason = !item.canFollowUp
    ? disabledReasonCopy(item.followUpDisabledReason, t)
    : undefined;
  const sourceKindText =
    item.sourceKind === "side_chat"
      ? t(m.sourceKindSideChat)
      : t(m.sourceKindDelegatedTask);

  return (
    <li
      className="min-w-0 max-w-full rounded-lg border border-border/70 bg-app-surface-soft/50 p-2.5"
      data-item-status={item.status}
      data-source-state={item.sourceState}
      data-testid={`verification-rollup-item-${item.id}`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="max-w-full truncate text-xs font-semibold text-foreground">
            {item.helperName}
          </span>
          <span className="shrink-0 rounded-md border border-border/60 bg-app-surface px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
            {sourceKindText}
          </span>
          {degradedBadge ? (
            <span
              className="shrink-0 rounded-md border border-border/70 bg-muted px-1.5 py-0.5 text-[10px] font-medium text-app-muted"
              data-testid={`verification-rollup-degraded-${item.id}`}
            >
              {degradedBadge}
            </span>
          ) : null}
        </div>
        <span
          className={cn(
            "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold",
            statusPillClass(item.status),
          )}
        >
          {statusLabel(item.status, t)}
        </span>
      </div>

      <dl className="mt-2 grid min-w-0 gap-1 text-xs">
        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <dt className="shrink-0 text-[11px] font-medium text-app-muted sm:w-28">
            {t(m.checkedScopeLabel)}
          </dt>
          <dd className="min-w-0 flex-1 break-words text-foreground">
            {item.checkedScope}
          </dd>
        </div>

        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <dt className="shrink-0 text-[11px] font-medium text-app-muted sm:w-28">
            {t(m.conclusionLabel)}
          </dt>
          <dd className="min-w-0 flex-1 break-words text-app-body">
            {item.conclusionSummary || t(m.emptyConclusionFallback)}
          </dd>
        </div>

        {item.evidenceAnchor.externalUrl || item.evidenceAnchor.messageId ? (
          <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
            <dt className="shrink-0 text-[11px] font-medium text-app-muted sm:w-28">
              {t(m.evidenceLabel)}
            </dt>
            <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {item.evidenceAnchor.messageId ? (
                <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-app-surface px-1.5 py-0.5 font-mono text-[10px] text-app-muted">
                  <span className="truncate">{t(m.evidenceSourceMessage)}</span>
                </span>
              ) : null}
              {item.evidenceAnchor.externalUrl ? (
                <a
                  aria-label={t(m.evidenceExternalLinkAria, {
                    name: item.helperName,
                  })}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-app-surface px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={item.evidenceAnchor.externalUrl}
                  rel="noreferrer"
                  target="_blank"
                >
                  <Icon aria-hidden="true" icon={LinkSquare02Icon} size={11} />
                  <span className="truncate">
                    {item.evidenceAnchor.externalLabel ||
                      item.evidenceAnchor.externalUrl}
                  </span>
                </a>
              ) : null}
            </dd>
          </div>
        ) : null}
      </dl>

      <div className="mt-2.5 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
        <button
          aria-describedby={disabledReason ? reasonId : undefined}
          aria-label={t(m.returnToSourceAria, { name: item.helperName })}
          className={cn(
            "inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            item.canFollowUp
              ? "border-border bg-app-surface text-foreground hover:bg-app-hover"
              : "cursor-not-allowed border-border/60 bg-app-surface-soft text-app-muted opacity-70",
          )}
          data-testid={`verification-rollup-followup-${item.id}`}
          disabled={!item.canFollowUp}
          onClick={() => {
            if (!item.canFollowUp) return;
            onReturnToSource(item);
          }}
          title={disabledReason ?? t(m.returnToSourceAction)}
          type="button"
        >
          <Icon aria-hidden="true" icon={ArrowTurnBackwardIcon} size={12} />
          <span className="truncate">{t(m.returnToSourceAction)}</span>
        </button>

        {disabledReason ? (
          <p
            className="min-w-0 grow basis-52 break-words text-[11px] text-app-muted"
            data-testid={`verification-rollup-disabled-reason-${item.id}`}
            id={reasonId}
          >
            {disabledReason}
          </p>
        ) : null}
      </div>
    </li>
  );
}
