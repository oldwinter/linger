import { Calendar03Icon, Clock01Icon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatWakeSource } from "../work-item-external-links";
import { formatWorkItemDate } from "../work-item-format";
import { workItemsMessages as m } from "../work-items.messages";
import {
  deriveWorkItemWaitingBasis,
  type WorkItemWaitingBasisModel,
} from "./work-item-clarity-model";
import { workItemClarityMessages as cm } from "./work-item-clarity.messages";

function resolvedWaitingReason(
  basis: WorkItemWaitingBasisModel,
  t: Translate,
): string {
  switch (basis.reasonKind) {
    case "explicit":
      return basis.waitReason;
    case "approval":
      return t(cm.waitingApprovalFallback);
    case "budget":
      return t(cm.waitingBudgetFallback);
    case "generic":
      return t(cm.waitingGenericFallback);
  }
}

/**
 * Structured Waiting Basis card rendered inside `WorkItemDetailDrawer` only
 * when the Work Item is waiting, approval-blocked, budget-paused, snoozed, or
 * carries an explicit wait reason / wake source. Returns `null` on ordinary
 * non-waiting items for zero visual noise.
 */
export function WorkItemWaitingBasisCard({
  item,
  nowMs,
  tenantId,
}: {
  readonly item: TeamHubWorkItem;
  readonly nowMs?: number;
  readonly tenantId: string;
}) {
  const { language, t } = useTranslation();
  const isSimple = Boolean(useInterfaceMode()?.simple);
  const basis = deriveWorkItemWaitingBasis(item, nowMs);

  if (!basis.shouldShow) {
    return null;
  }

  const locale = formatLocale(language);
  const reasonText = resolvedWaitingReason(basis, t);
  const wakeLabel = basis.wakeSource
    ? formatWakeSource(basis.wakeSource, t)
    : "";
  const automationsHref = `/t/${encodeURIComponent(tenantId)}/automations`;

  return (
    <section
      aria-label={t(cm.waitingBasisRegionAria)}
      className="space-y-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3.5 py-2.5 text-xs"
      data-testid="work-item-waiting-basis-card"
    >
      <div className="flex items-start gap-2">
        <Icon
          className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
          icon={Clock01Icon}
          size={14}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold tracking-tight text-(--app-status-warning-text)">
              {t(cm.waitingBasisTitle)}
            </h3>
            {isSimple && basis.enabledWatcherCount > 0 ? (
              <span className="text-[11px] tabular-nums text-app-muted">
                {t(cm.waitingWatchersCount, {
                  count: basis.enabledWatcherCount,
                })}
              </span>
            ) : null}
          </div>
          <p className="leading-5 text-foreground [overflow-wrap:anywhere]">
            {reasonText}
          </p>
        </div>
      </div>

      {wakeLabel ||
      (!isSimple &&
        (basis.snoozedUntil || basis.activeAutomations.length > 0)) ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-(--app-status-warning-border)/50 pt-2">
          {wakeLabel ? (
            <>
              <dt className="text-[11px] text-app-muted">
                {t(cm.waitingWakeLabel)}
              </dt>
              <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                {wakeLabel}
              </dd>
            </>
          ) : null}

          {!isSimple && basis.snoozedUntil ? (
            <>
              <dt className="inline-flex items-center gap-1 text-[11px] text-app-muted">
                <Icon className="shrink-0" icon={Calendar03Icon} size={11} />
                <span>{t(cm.waitingSnoozeLabel)}</span>
              </dt>
              <dd className="font-mono text-[11px] tabular-nums text-foreground">
                <time dateTime={basis.snoozedUntil}>
                  {formatWorkItemDate(basis.snoozedUntil, locale)}
                </time>
              </dd>
            </>
          ) : null}

          {!isSimple && basis.activeAutomations.length > 0 ? (
            <>
              <dt className="text-[11px] text-app-muted">
                {t(cm.waitingWatchersLabel)}
              </dt>
              <dd
                className="flex min-w-0 flex-wrap gap-1.5"
                data-testid="work-item-drawer-active-automations"
              >
                {basis.activeAutomations.map((auto) => (
                  <Link
                    className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                    key={auto.id}
                    to={automationsHref}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        auto.enabled
                          ? "bg-(--app-status-success-text)"
                          : "bg-muted-foreground/50",
                      )}
                    />
                    <span className="truncate">{auto.name}</span>
                    {!auto.enabled ? (
                      <span className="shrink-0 text-muted-foreground">
                        {t(cm.waitingInlineSeparator)}{" "}
                        {t(m.wakeAutomationPaused)}
                      </span>
                    ) : null}
                  </Link>
                ))}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
    </section>
  );
}

/**
 * Single-line inline Waiting Basis summary rendered below the title in
 * `WorkItemListView` for waiting/approval-blocked/snoozed items.
 */
export function WorkItemWaitingInlineBasis({
  item,
  locale,
  nowMs,
}: {
  readonly item: TeamHubWorkItem;
  readonly locale: string;
  readonly nowMs?: number;
}) {
  const { t } = useTranslation();
  const basis = deriveWorkItemWaitingBasis(item, nowMs);

  if (!basis.shouldShow) {
    return null;
  }

  const parts: string[] = [];
  const reasonText = resolvedWaitingReason(basis, t);
  if (reasonText) {
    parts.push(reasonText);
  }
  if (basis.wakeSource) {
    const wake = formatWakeSource(basis.wakeSource, t);
    if (wake) parts.push(wake);
  }
  if (basis.enabledWatcherCount > 0) {
    parts.push(
      t(cm.waitingWatchersCount, { count: basis.enabledWatcherCount }),
    );
  } else if (basis.snoozedUntil) {
    parts.push(
      `${t(cm.waitingSnoozeLabel)} ${formatWorkItemDate(basis.snoozedUntil, locale)}`,
    );
  }

  if (parts.length === 0) {
    return null;
  }

  const separator = ` ${t(cm.waitingInlineSeparator)} `;

  return (
    <div
      className="mt-1 flex min-w-0 items-center gap-1.5 text-xs"
      data-testid="work-item-waiting-inline-basis"
    >
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full bg-app-warning"
      />
      <span className="line-clamp-1 min-w-0 text-app-muted [overflow-wrap:anywhere]">
        {parts.join(separator)}
      </span>
    </div>
  );
}
