import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { SegmentedBar } from "@/features/local-models/viz";
import { formatLocale } from "@/i18n/language";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useTranslation } from "@/i18n/use-translation";

import type { Translate } from "@/i18n/language";

import type { ModelPricingRate, SavingsCockpitSnapshot } from "./api";
import { privacyRouterStrings as m } from "./privacy-router.messages";

export function formatWorkloadLabel(taskKind: string, t: Translate): string {
  switch (taskKind) {
    case "background_memory":
      return t(m.workloadBackgroundMemory);
    case "wiki_refresh":
      return t(m.workloadWikiRefresh);
    case "proactive_shadow":
      return t(m.workloadProactiveShadow);
    case "meeting_notes":
      return t(m.workloadMeetingNotes);
    case "title_generation":
      return t(m.workloadTitleGeneration);
    case "tool_review":
      return t(m.workloadToolReview);
    case "interactive_chat":
      return t(m.workloadInteractiveChat);
    case "deep_coding":
      return t(m.workloadDeepCoding);
    case "task_delegation":
      return t(m.workloadTaskDelegation);
    default:
      return String(taskKind).replace(/_/gu, " ");
  }
}

function safeNonNegativeCount(value: number | null | undefined): number {
  return Number.isFinite(value) && (value as number) >= 0
    ? Math.round(value as number)
    : 0;
}

export interface SavingsCockpitCardProps {
  readonly snapshot: SavingsCockpitSnapshot;
  readonly pricingModels: readonly ModelPricingRate[];
  readonly onSelectReferenceModel?: (modelId: string) => void;
  readonly isUpdatingReferenceModel?: boolean;
}

export function formatUsdAmount(amount: number): string {
  const safe = Number.isFinite(amount) && amount >= 0 ? amount : 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe);
}

export function formatTokenVolume(tokens: number, unit = "tokens"): string {
  const safe = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(2)}M ${unit}`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1)}K ${unit}`;
  }
  return `${String(Math.round(safe))} ${unit}`;
}

/**
 * Real-Time "Local Model Savings" cockpit dashboard card displaying monthly
 * USD saved, offloaded token volume, local-vs-cloud offload split bar, and
 * per-workload breakdown.
 */
export function SavingsCockpitCard({
  isUpdatingReferenceModel = false,
  onSelectReferenceModel,
  pricingModels,
  snapshot,
}: SavingsCockpitCardProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const tokenUnit = t(m.tokenUnit);
  const totalLocalCalls = safeNonNegativeCount(snapshot?.total_local_calls);
  const totalCloudCalls = safeNonNegativeCount(snapshot?.total_cloud_calls);
  const totalEscalatedCalls = safeNonNegativeCount(
    snapshot?.total_escalated_calls,
  );
  const hasTrackedCalls =
    totalLocalCalls + totalCloudCalls + totalEscalatedCalls > 0;
  const localPct = hasTrackedCalls
    ? Math.min(
        100,
        Math.max(
          0,
          Number.isFinite(snapshot?.local_offload_ratio_pct)
            ? snapshot.local_offload_ratio_pct
            : 0,
        ),
      )
    : 0;
  const cloudPct = hasTrackedCalls ? Math.round((100 - localPct) * 10) / 10 : 0;

  const perTask = Array.isArray(snapshot?.per_task) ? snapshot.per_task : [];
  const safePricingModels = Array.isArray(pricingModels)
    ? pricingModels.filter((model): model is ModelPricingRate =>
        Boolean(
          model &&
          typeof model.modelId === "string" &&
          model.modelId.trim().length > 0 &&
          typeof model.displayName === "string" &&
          model.displayName.trim().length > 0,
        ),
      )
    : [];
  const requestedReferenceModelId =
    typeof snapshot?.referenceModelId === "string"
      ? snapshot.referenceModelId.trim()
      : "";
  const matchedReferenceModel = safePricingModels.find(
    (model) => model.modelId === requestedReferenceModelId,
  );
  const selectedReferenceModelId = matchedReferenceModel?.modelId ?? "";
  const referenceModelFallbackLabel =
    requestedReferenceModelId ||
    safePricingModels[0]?.displayName ||
    t(dm.savingsSelectFallback);
  const activeRows = [...perTask]
    .filter(
      (row) =>
        safeNonNegativeCount(row?.localCalls) > 0 ||
        safeNonNegativeCount(row?.cloudCalls) > 0,
    )
    .sort(
      (a, b) =>
        (Number.isFinite(b.savedUsd) ? b.savedUsd : 0) -
          (Number.isFinite(a.savedUsd) ? a.savedUsd : 0) ||
        safeNonNegativeCount(b.localInputTokens) -
          safeNonNegativeCount(a.localInputTokens),
    );
  const maxRowSavedUsd = activeRows.reduce(
    (max, row) =>
      Math.max(max, Number.isFinite(row.savedUsd) ? row.savedUsd : 0),
    0,
  );
  const maxRowCalls = activeRows.reduce(
    (max, row) =>
      Math.max(
        max,
        safeNonNegativeCount(row.localCalls) +
          safeNonNegativeCount(row.cloudCalls),
      ),
    0,
  );

  return (
    <section
      aria-label={t(m.savingsHeading)}
      className="flex flex-col gap-5 rounded-2xl bg-app-surface p-5 shadow-outline"
      data-savings-cockpit-card="true"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-app-muted">
            <span>{t(m.savingsHeading)}</span>
            <span className="text-muted-foreground">·</span>
            <span>
              {t(m.savingsMonthLabel, { month: snapshot?.monthKey ?? "" })}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(m.savingsScopeNote)}
          </p>
          <div className="flex flex-wrap items-baseline gap-3">
            <span
              className="text-3xl font-semibold tracking-tight tabular-nums text-app-ink"
              data-savings-usd="true"
            >
              {formatUsdAmount(snapshot?.month_saved_usd ?? 0)}
            </span>
            <span
              className="inline-flex tabular-nums"
              data-savings-tokens="true"
            >
              <StatusPill tone="success">
                {t(m.savingsTokensOffloaded, {
                  tokens: formatTokenVolume(
                    snapshot?.total_saved_tokens ?? 0,
                    tokenUnit,
                  ),
                })}
              </StatusPill>
            </span>
          </div>
        </div>

        {onSelectReferenceModel && safePricingModels.length > 0 ? (
          <div className="flex w-full flex-col gap-1 sm:w-auto">
            <span className="text-[11px] font-medium text-app-muted">
              {t(m.savingsReferenceModelLabel)}
            </span>
            <div className="w-full sm:w-48">
              <Select
                aria-label={t(m.savingsReferenceModelAria)}
                disabled={isUpdatingReferenceModel}
                onValueChange={onSelectReferenceModel}
                placeholder={referenceModelFallbackLabel}
                value={selectedReferenceModelId}
                variant="pill"
              >
                {safePricingModels.map((model) => (
                  <SelectItem key={model.modelId} value={model.modelId}>
                    {model.displayName}
                  </SelectItem>
                ))}
              </Select>
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
          <span className="font-medium text-app-ink">
            {t(m.savingsOffloadRatioLabel)}
          </span>
          <span className="flex flex-wrap items-center gap-3 tabular-nums text-app-muted">
            <span className="font-medium text-app-success">
              {t(m.savingsLocalShare, { pct: localPct })}
            </span>
            <span>{t(m.savingsCloudShare, { pct: cloudPct })}</span>
          </span>
        </div>
        <SegmentedBar
          ariaLabel={t(m.savingsOffloadRatioLabel)}
          formatValue={(value) => `${value}%`}
          role="progressbar"
          segments={
            hasTrackedCalls
              ? [
                  {
                    colorVar: "var(--telemetry-weights)",
                    dataAttributes: { "data-savings-local-bar": "true" },
                    id: "local",
                    interactive: false,
                    label: t(m.savingsLocalSegment),
                    title: t(m.savingsLocalShare, { pct: localPct }),
                    value: localPct,
                  },
                  {
                    colorVar: "var(--telemetry-apps)",
                    dataAttributes: { "data-savings-cloud-bar": "true" },
                    id: "cloud",
                    interactive: false,
                    label: t(m.savingsCloudSegment),
                    title: t(m.savingsCloudShare, { pct: cloudPct }),
                    value: cloudPct,
                  },
                ]
              : []
          }
          size="md"
          total={100}
          valueNow={Math.round(localPct)}
        />
      </div>

      <div className="grid grid-cols-2 divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        <div className="px-3.5 py-2.5">
          <p className="text-[11px] text-app-muted">
            {t(m.savingsLocalCallsLabel)}
          </p>
          <p className="mt-0.5 text-base font-semibold tabular-nums text-app-ink">
            {totalLocalCalls.toLocaleString(locale)}
          </p>
        </div>
        <div className="px-3.5 py-2.5">
          <p className="text-[11px] text-app-muted">
            {t(m.savingsCloudCallsLabel)}
          </p>
          <p className="mt-0.5 text-base font-semibold tabular-nums text-app-ink">
            {totalCloudCalls.toLocaleString(locale)}
          </p>
        </div>
        <div className="px-3.5 py-2.5">
          <p className="text-[11px] text-app-muted">
            {t(m.savingsEscalatedCallsLabel)}
          </p>
          <p className="mt-0.5 text-base font-semibold tabular-nums text-app-ink">
            {totalEscalatedCalls.toLocaleString(locale)}
          </p>
        </div>
        <div className="px-3.5 py-2.5">
          <p className="text-[11px] text-app-muted">
            {t(m.savingsCloudSpendLabel)}
          </p>
          <p className="mt-0.5 text-base font-semibold tabular-nums text-app-ink">
            {formatUsdAmount(snapshot?.month_cloud_spent_usd ?? 0)}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-app-muted">
          {t(m.savingsBreakdownHeading)}
        </h3>
        {activeRows.length === 0 ? (
          <p className="border-t border-border/60 pt-3 text-xs text-muted-foreground">
            {t(m.savingsBreakdownEmpty)}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table
              className="block w-full text-left text-xs sm:table sm:min-w-[420px]"
              data-savings-breakdown-table="true"
            >
              <thead className="hidden bg-muted/50 text-[11px] text-app-muted sm:table-header-group">
                <tr>
                  <th className="whitespace-nowrap px-3 py-2 font-medium">
                    {t(m.savingsColWorkload)}
                  </th>
                  <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                    {t(m.savingsColCalls)}
                  </th>
                  <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                    {t(m.savingsColTokens)}
                  </th>
                  <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                    {t(m.savingsColSaved)}
                  </th>
                </tr>
              </thead>
              <tbody className="block divide-y divide-border sm:table-row-group">
                {activeRows.map((row) => {
                  const localTokens =
                    safeNonNegativeCount(row.localInputTokens) +
                    safeNonNegativeCount(row.localOutputTokens);
                  const rowLocalCalls = safeNonNegativeCount(row.localCalls);
                  const rowCloudCalls = safeNonNegativeCount(row.cloudCalls);
                  const rowTotalCalls = rowLocalCalls + rowCloudCalls;
                  const rowLocalPct =
                    rowTotalCalls > 0
                      ? Math.round((rowLocalCalls / rowTotalCalls) * 100)
                      : 0;
                  const rowSavedVal = Number.isFinite(row.savedUsd)
                    ? Math.max(0, row.savedUsd)
                    : 0;
                  const rowVolumePct =
                    maxRowSavedUsd > 0
                      ? Math.round((rowSavedVal / maxRowSavedUsd) * 100)
                      : maxRowCalls > 0
                        ? Math.round((rowTotalCalls / maxRowCalls) * 100)
                        : 0;
                  return (
                    <tr
                      className="grid grid-cols-2 gap-x-3 gap-y-1.5 px-3 py-2.5 sm:table-row sm:p-0"
                      key={row.taskKind}
                    >
                      <td className="order-1 min-w-0 font-medium text-app-ink sm:order-none sm:table-cell sm:px-3 sm:py-2">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate">
                            {formatWorkloadLabel(row.taskKind, t)}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] font-normal tabular-nums text-muted-foreground">
                            {t(m.savingsWorkloadLocalPct, { pct: rowLocalPct })}
                          </span>
                        </div>
                        <div
                          aria-label={`${formatWorkloadLabel(row.taskKind, t)} ${t(m.savingsWorkloadShareLabel)}`}
                          aria-valuemax={100}
                          aria-valuemin={0}
                          aria-valuenow={rowLocalPct}
                          className="mt-1 flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          data-savings-workload-bar={row.taskKind}
                          role="progressbar"
                        >
                          {rowLocalPct > 0 ? (
                            <span
                              className="h-full shrink-0 transition-[width] duration-200 motion-reduce:transition-none"
                              style={{
                                backgroundColor: "var(--telemetry-weights)",
                                width: `${rowLocalPct}%`,
                              }}
                            />
                          ) : null}
                          {rowLocalPct < 100 && rowCloudCalls > 0 ? (
                            <span
                              className="h-full shrink-0 transition-[width] duration-200 motion-reduce:transition-none"
                              style={{
                                backgroundColor: "var(--telemetry-apps)",
                                width: `${100 - rowLocalPct}%`,
                              }}
                            />
                          ) : null}
                        </div>
                      </td>
                      <td className="order-3 min-w-0 tabular-nums text-app-muted sm:order-none sm:table-cell sm:whitespace-nowrap sm:px-3 sm:py-2 sm:text-right">
                        <span className="block text-[11px] font-normal text-muted-foreground sm:hidden">
                          {t(m.savingsColCalls)}
                        </span>
                        <span>
                          {rowLocalCalls.toLocaleString(locale)} /{" "}
                          {rowCloudCalls.toLocaleString(locale)}
                        </span>
                      </td>
                      <td className="order-4 min-w-0 text-right tabular-nums text-app-muted sm:order-none sm:table-cell sm:whitespace-nowrap sm:px-3 sm:py-2">
                        <span className="block text-[11px] font-normal text-muted-foreground sm:hidden">
                          {t(m.savingsColTokens)}
                        </span>
                        <span>{formatTokenVolume(localTokens, tokenUnit)}</span>
                      </td>
                      <td className="order-2 whitespace-nowrap text-right font-medium tabular-nums text-app-success sm:order-none sm:table-cell sm:px-3 sm:py-2">
                        <div>{formatUsdAmount(row.savedUsd)}</div>
                        {rowVolumePct > 0 ? (
                          <div
                            aria-hidden="true"
                            className="ml-auto mt-1 h-1 w-16 overflow-hidden rounded-full bg-muted"
                          >
                            <div
                              className="h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
                              style={{
                                backgroundColor: "var(--telemetry-ok)",
                                width: `${Math.max(8, rowVolumePct)}%`,
                              }}
                            />
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
