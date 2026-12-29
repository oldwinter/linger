import { Activity01Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import {
  SegmentedBar,
  formatCompactTokens,
  formatDurationMs,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubTenantUsageAgentBreakdown,
  TeamHubTenantUsageModelBreakdown,
  TeamHubTenantUsageSummary,
  TeamHubTenantUsageSummaryRange,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";

import { DailyTokenBarChart } from "./daily-token-bar-chart";
import { ActivityHeatmapCard } from "./usage-insights-lingerx/activity-heatmap";
import { SidebarQuotaTailSetting } from "./usage-insights-lingerx/sidebar-quota-tail-setting";
import { TokenCompositionCard } from "./usage-insights-lingerx/token-composition-card";
import { usageTelemetryMessages as m } from "./usage-telemetry.messages";
import {
  isPlainRecord,
  nonNegativeFinite,
  normalizeActivityHeatmap,
  normalizeAgentBreakdowns,
  normalizeDailyBuckets,
  normalizeFailureCodes,
  normalizeModelBreakdowns,
  normalizeTokenComposition,
  normalizeUsageKpi,
} from "./usage-telemetry-normalize";
import { tenantUsageSummaryQueryOptions } from "./usage-telemetry-queries";

export interface UsageTelemetryViewProps {
  readonly tenantId: string;
}

function formatUsd(amount: unknown): string {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    return "$0.00";
  }
  if (amount < 0.01) return `<$0.01`;
  return `$${amount.toFixed(2)}`;
}

function formatPercentValue(
  value: number | null | undefined,
  digits: number,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "—";
  }
  const clamped = Math.min(100, Math.max(0, value));
  return `${clamped.toFixed(digits)}%`;
}

const FAILURE_CODE_MESSAGES: Record<string, Message<string>> = {
  airgap_cloud_model_blocked: m.failureCodeAirgapCloudModelBlocked,
  authentication_required: m.failureCodeAuthenticationRequired,
  byok_authentication_failed: m.failureCodeByokAuthenticationFailed,
  cleanup_unconfirmed: m.failureCodeCleanupUnconfirmed,
  computer_unavailable: m.failureCodeComputerUnavailable,
  context_too_long: m.failureCodeContextTooLong,
  context_window_overflow: m.failureCodeContextWindowOverflow,
  execution_failed: m.failureCodeExecutionFailed,
  execution_outcome_unknown: m.failureCodeExecutionOutcomeUnknown,
  interrupted: m.failureCodeInterrupted,
  local_model_unavailable: m.failureCodeLocalModelUnavailable,
  model_gateway_unavailable: m.failureCodeModelGatewayUnavailable,
  model_not_offered: m.failureCodeModelNotOffered,
  model_service_error: m.failureCodeModelServiceError,
  model_unavailable: m.failureCodeModelUnavailable,
  network_error: m.failureCodeNetworkError,
  protocol_incompatible: m.failureCodeProtocolIncompatible,
  provider_error: m.failureCodeProviderError,
  rate_limit_exceeded: m.failureCodeRateLimitExceeded,
  rate_limited: m.failureCodeRateLimited,
  reply_not_sent: m.failureCodeReplyNotSent,
  reply_undelivered: m.failureCodeReplyUndelivered,
  response_too_large: m.failureCodeResponseTooLarge,
  session_not_found: m.failureCodeSessionNotFound,
  timeout: m.failureCodeTimeout,
  waiting_background_timeout: m.failureCodeWaitingBackgroundTimeout,
  unclassified: m.failureCodeUnclassified,
  unknown_error: m.failureCodeUnknownError,
};

function formatFailureCodeLabel(code: string, t: Translate): string {
  const raw = typeof code === "string" ? code.trim() : "";
  if (!raw) return t(m.failureCodeUnknownError);
  const normalized = raw.toLowerCase();
  if (Object.hasOwn(FAILURE_CODE_MESSAGES, normalized)) {
    return t(FAILURE_CODE_MESSAGES[normalized]!);
  }
  return raw.replaceAll("_", " ");
}

/**
 * Tenant-level Usage & Context analytics view mounted as a top-level tab
 * alongside Hardware Monitor under Settings › System.
 */
export function UsageTelemetryView({ tenantId }: UsageTelemetryViewProps) {
  return <UsageTelemetryViewBody key={tenantId} tenantId={tenantId} />;
}

function UsageTelemetryViewBody({ tenantId }: UsageTelemetryViewProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [range, setRange] = useState<TeamHubTenantUsageSummaryRange>("7d");
  const refetchInFlightRef = useRef(false);

  const query = useQuery(
    tenantUsageSummaryQueryOptions(client, tenantId, { range }),
  );

  function handleRefetch() {
    if (refetchInFlightRef.current || query.isFetching) return;
    refetchInFlightRef.current = true;
    void query.refetch().finally(() => {
      refetchInFlightRef.current = false;
    });
  }

  const rangeTabs: readonly SegmentedTab<TeamHubTenantUsageSummaryRange>[] = [
    { id: "7d", label: t(m.range7d) },
    { id: "30d", label: t(m.range30d) },
    { id: "90d", label: t(m.range90d) },
  ];

  return (
    <div className="space-y-4" data-testid="usage-telemetry-view">
      <header className="flex flex-col gap-3.5 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl text-foreground">{t(m.title)}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {t(m.subtitle)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs
            items={rangeTabs}
            label={t(m.rangeLabel)}
            onChange={setRange}
            value={range}
          />
          <Button
            aria-label={t(m.refresh)}
            loading={query.isFetching}
            onClick={handleRefetch}
            size="compact"
            tone="secondary"
          >
            {query.isFetching ? null : <Icon icon={RefreshIcon} size={13} />}
            {t(m.refresh)}
          </Button>
        </div>
      </header>

      {query.isError && query.data ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2"
          data-testid="usage-refresh-error"
        >
          <div className="min-w-0 flex-1">
            <FormFeedback tone="danger">
              {t(uxr.usageRefreshFailed)}
            </FormFeedback>
          </div>
          <Button
            loading={query.isFetching}
            onClick={handleRefetch}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.retry)}
          </Button>
        </div>
      ) : null}

      {query.isPending && !query.data ? (
        <UsageTelemetrySkeleton label={t(m.loading)} />
      ) : query.isError && !query.data ? (
        <section className="flex flex-col items-center rounded-xl border border-border bg-card px-6 py-12 text-center">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-muted text-foreground shadow-outline">
            <Icon icon={Activity01Icon} size={22} />
          </span>
          <h2 className="mt-4 text-base font-medium text-foreground">
            {t(m.loadFailedTitle)}
          </h2>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            {t(m.loadFailedBody)}
          </p>
          <Button
            className="mt-4"
            onClick={handleRefetch}
            size="default"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={14} />
            {t(m.retry)}
          </Button>
        </section>
      ) : query.data ? (
        <UsageTelemetryContent summary={query.data} />
      ) : null}
    </div>
  );
}

function UsageTelemetryContent({
  summary,
}: {
  readonly summary: TeamHubTenantUsageSummary;
}) {
  const t = useT();
  const safeSummary = isPlainRecord(summary) ? summary : null;
  const kpi = normalizeUsageKpi(safeSummary?.kpi);
  const daily = normalizeDailyBuckets(safeSummary?.daily);
  const byFailureCode = normalizeFailureCodes(safeSummary?.by_failure_code);
  const byAgent = normalizeAgentBreakdowns(safeSummary?.by_agent);
  const byModel = normalizeModelBreakdowns(safeSummary?.by_model);
  const activityHeatmap = normalizeActivityHeatmap(
    safeSummary?.activity_heatmap,
  );
  const tokenComposition = normalizeTokenComposition(
    safeSummary?.token_composition,
  );
  const pricingCatalogVersion =
    typeof safeSummary?.pricing_catalog_version === "string" &&
    safeSummary.pricing_catalog_version.trim().length > 0
      ? safeSummary.pricing_catalog_version
      : undefined;
  const terminalRuns = kpi.succeeded_runs + kpi.failed_runs + kpi.canceled_runs;
  const successRatePct =
    terminalRuns > 0
      ? Math.round((kpi.succeeded_runs / terminalRuns) * 100)
      : 0;

  const healthSegments: SegmentedBarSegment[] = [
    {
      color: "var(--telemetry-ok)",
      formattedValue: String(kpi.succeeded_runs),
      id: "succeeded",
      label: t(m.healthSucceeded),
      value: kpi.succeeded_runs,
    },
    {
      color: "hsl(var(--town-muted-foreground) / 0.55)",
      formattedValue: String(kpi.canceled_runs),
      id: "canceled",
      label: t(m.healthCanceled),
      value: kpi.canceled_runs,
    },
    {
      color: "var(--telemetry-bad)",
      formattedValue: String(kpi.failed_runs),
      id: "failed",
      label: t(m.healthFailed),
      value: kpi.failed_runs,
    },
  ];

  const hasDailyActivity = daily.some(
    (bucket) =>
      bucket.local_tokens > 0 ||
      bucket.cloud_cached_tokens > 0 ||
      bucket.cloud_uncached_tokens > 0 ||
      bucket.output_tokens > 0 ||
      bucket.runs > 0 ||
      bucket.failures > 0,
  );
  const isEmpty =
    kpi.total_runs === 0 &&
    kpi.total_tokens === 0 &&
    terminalRuns === 0 &&
    byAgent.length === 0 &&
    byModel.length === 0 &&
    byFailureCode.length === 0 &&
    !hasDailyActivity;

  return (
    <div className="space-y-4">
      {/* 4-Tile KPI Odometer Ribbon */}
      <section
        aria-label={t(m.kpiRegionAria)}
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
        data-testid="usage-kpi-ribbon"
      >
        <KpiTile
          label={t(m.kpiTotalTokens)}
          subline={t(m.kpiLocalVsCloud, {
            cloud: formatCompactTokens(kpi.cloud_tokens),
            local: formatCompactTokens(kpi.local_tokens),
          })}
          value={formatCompactTokens(kpi.total_tokens)}
        />
        <KpiTile
          label={t(m.kpiCacheHitRate)}
          subline={t(m.kpiCachedTokensSubline, {
            tokens: formatCompactTokens(kpi.cache_read_tokens),
          })}
          value={formatPercentValue(kpi.cache_hit_pct, 1)}
        />
        <KpiTile
          label={t(m.kpiCostAndSavings)}
          subline={t(m.kpiLocalSavedSubline, {
            saved: formatUsd(kpi.local_savings_usd),
          })}
          sublineAccent={kpi.local_savings_usd > 0}
          value={formatUsd(kpi.estimated_cloud_cost_usd)}
        />
        <KpiTile
          label={t(m.kpiRunsAndSuccess)}
          subline={t(m.kpiRunsAndCompactionsSubline, {
            compactions: kpi.compaction_count,
            runs: kpi.total_runs,
          })}
          value={terminalRuns > 0 ? `${successRatePct}%` : "—"}
        />
      </section>

      {isEmpty ? (
        <section className="flex flex-col items-center rounded-xl border border-dashed border-border bg-card px-6 py-10 text-center">
          <h2 className="text-base font-medium text-foreground">
            {t(m.emptyTitle)}
          </h2>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            {t(m.emptyBody)}
          </p>
        </section>
      ) : (
        <>
          {/* 53-Week Daily Activity Heatmap */}
          {activityHeatmap.length > 0 ? (
            <ActivityHeatmapCard days={activityHeatmap} />
          ) : null}

          {/* 5-Way Token Composition & Prompt Cache Savings */}
          {tokenComposition ? (
            <TokenCompositionCard composition={tokenComposition} />
          ) : null}

          {/* Daily Stacked Token Bar Chart */}
          <section className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3">
              <h2 className="text-sm font-semibold text-foreground">
                {t(m.dailyChartTitle)}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.dailyChartSubtitle)}
              </p>
            </div>
            <DailyTokenBarChart buckets={daily} />
          </section>

          {/* Run Health & Failure Rate Strip */}
          <section
            className="rounded-xl border border-border bg-card p-4"
            data-testid="usage-run-health"
          >
            <div className="mb-3">
              <h2 className="text-sm font-semibold text-foreground">
                {t(m.runHealthTitle)}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.runHealthSubtitle)}
              </p>
            </div>
            <SegmentedBar
              ariaLabel={t(m.runHealthBarAria)}
              height="sm"
              segments={healthSegments}
              showLegend
            />
            {byFailureCode.length > 0 ? (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {byFailureCode.map((item, index) => (
                  <span
                    className="town-badge town-badge-danger tabular-nums"
                    data-testid="usage-failure-code-badge"
                    key={`${item.code}-${index}`}
                  >
                    <span>{formatFailureCodeLabel(item.code, t)}</span>
                    <span className="font-mono text-[10.5px]">
                      {item.count}
                    </span>
                  </span>
                ))}
              </div>
            ) : (
              <p className="mt-2.5 text-xs text-muted-foreground">
                {t(m.noFailuresRecorded)}
              </p>
            )}
          </section>

          {/* Per-Agent & Per-Model Breakdown Tables */}
          <div className="grid grid-cols-1 gap-4">
            <AgentBreakdownCard
              agents={byAgent}
              maxTokens={Math.max(
                1,
                ...byAgent.map((item) => nonNegativeFinite(item.total_tokens)),
              )}
            />
            <ModelBreakdownCard
              maxTokens={Math.max(
                1,
                ...byModel.map((item) => nonNegativeFinite(item.total_tokens)),
              )}
              models={byModel}
              pricingCatalogVersion={pricingCatalogVersion}
            />
          </div>
        </>
      )}

      {isEmpty &&
      activityHeatmap.some((day) => day.tokens > 0 || day.runs > 0) ? (
        <ActivityHeatmapCard days={activityHeatmap} />
      ) : null}

      {/* Opt-In Minimal Sidebar Usage Indicator Setting (Default OFF) */}
      <SidebarQuotaTailSetting />
    </div>
  );
}

function KpiTile({
  label,
  subline,
  sublineAccent = false,
  value,
}: {
  readonly label: string;
  readonly subline: string;
  readonly sublineAccent?: boolean;
  readonly value: string;
}) {
  return (
    <div className="rounded-xl border border-border bg-card px-3.5 py-3 tabular-nums">
      <div className="text-[11.5px] font-medium text-muted-foreground">
        {label}
      </div>
      <div className="mt-1.5 text-xl font-semibold tracking-tight text-foreground">
        {value}
      </div>
      <div
        className={
          sublineAccent
            ? "mt-1 truncate text-[11px] text-[var(--telemetry-ok)]"
            : "mt-1 truncate text-[11px] text-muted-foreground"
        }
        title={subline}
      >
        {subline}
      </div>
    </div>
  );
}

function AgentBreakdownCard({
  agents,
  maxTokens,
}: {
  readonly agents: readonly TeamHubTenantUsageAgentBreakdown[];
  readonly maxTokens: number;
}) {
  const t = useT();
  return (
    <section
      className="rounded-xl border border-border bg-card p-4"
      data-testid="usage-by-agent-table"
    >
      <h2 className="mb-3 text-sm font-semibold text-foreground">
        {t(m.byAgentTitle)}
      </h2>
      {agents.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t(m.noBreakdownData)}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[440px] border-collapse text-xs tabular-nums">
            <thead>
              <tr className="border-b border-border text-left text-[11px] font-medium text-muted-foreground">
                <th className="pb-2 pr-3 font-medium">{t(m.colAgent)}</th>
                <th className="pb-2 pr-3 font-medium">{t(m.colShare)}</th>
                <th className="pb-2 pr-3 text-right font-medium">
                  {t(m.colTokens)}
                </th>
                <th className="pb-2 pr-3 text-right font-medium">
                  {t(m.colCacheHit)}
                </th>
                <th className="pb-2 pr-3 text-right font-medium">
                  {t(m.colRuns)}
                </th>
                <th className="pb-2 text-right font-medium">
                  {t(m.colAvgDuration)}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {agents.map((agent, index) => {
                const safeMaxTokens = Math.max(1, nonNegativeFinite(maxTokens));
                const totalTokens = nonNegativeFinite(agent.total_tokens);
                const widthPct = Math.min(
                  100,
                  Math.max(4, Math.round((totalTokens / safeMaxTokens) * 100)),
                );
                const localPct = Number.isFinite(agent.local_share_pct)
                  ? Math.min(
                      100,
                      Math.max(0, Math.round(agent.local_share_pct)),
                    )
                  : 0;
                return (
                  <tr key={`${agent.agent_actor_id}-${index}`}>
                    <td className="py-2 pr-3 font-medium text-foreground">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="min-w-0 [overflow-wrap:anywhere]"
                          title={agent.agent_display_name}
                        >
                          {agent.agent_display_name}
                        </span>
                        {agent.compactions > 0 ? (
                          <span
                            className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground tabular-nums"
                            data-testid="usage-agent-compactions"
                            title={t(m.agentCompactionsTooltip, {
                              count: agent.compactions,
                            })}
                          >
                            {t(m.agentCompactionsBadge, {
                              count: agent.compactions,
                            })}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="w-24 py-2 pr-3">
                      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="flex h-full overflow-hidden rounded-full"
                          style={{ width: `${widthPct}%` }}
                        >
                          {localPct > 0 ? (
                            <span
                              className="h-full"
                              style={{
                                backgroundColor: "var(--telemetry-weights)",
                                width: `${localPct}%`,
                              }}
                            />
                          ) : null}
                          {localPct < 100 ? (
                            <span
                              className="h-full"
                              style={{
                                backgroundColor: "var(--telemetry-kv)",
                                width: `${100 - localPct}%`,
                              }}
                            />
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right font-mono text-[11px] text-foreground">
                      {formatCompactTokens(agent.total_tokens)}
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right text-muted-foreground">
                      {formatPercentValue(agent.cache_hit_pct, 0)}
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right text-muted-foreground">
                      {agent.runs}
                    </td>
                    <td className="whitespace-nowrap py-2 text-right font-mono text-[11px] text-muted-foreground">
                      {agent.avg_duration_ms > 0
                        ? formatDurationMs(agent.avg_duration_ms)
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ModelBreakdownCard({
  maxTokens,
  models,
  pricingCatalogVersion,
}: {
  readonly maxTokens: number;
  readonly models: readonly TeamHubTenantUsageModelBreakdown[];
  readonly pricingCatalogVersion?: string;
}) {
  const t = useT();
  return (
    <section
      className="rounded-xl border border-border bg-card p-4"
      data-testid="usage-by-model-table"
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">
          {t(m.byModelTitle)}
        </h2>
        {pricingCatalogVersion ? (
          <span className="font-mono text-[10.5px] text-muted-foreground">
            {t(m.pricingCatalogVersion, { version: pricingCatalogVersion })}
          </span>
        ) : null}
      </div>
      {models.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t(m.noBreakdownData)}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[440px] border-collapse text-xs tabular-nums">
            <thead>
              <tr className="border-b border-border text-left text-[11px] font-medium text-muted-foreground">
                <th className="pb-2 pr-3 font-medium">{t(m.colModel)}</th>
                <th className="pb-2 pr-3 font-medium">{t(m.colTokens)}</th>
                <th className="pb-2 pr-3 text-right font-medium">
                  {t(m.colCacheHit)}
                </th>
                <th className="pb-2 pr-3 text-right font-medium">
                  {t(m.colRuns)}
                </th>
                <th className="pb-2 text-right font-medium">
                  {t(m.colCostSavings)}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {models.map((row, index) => {
                const safeMaxTokens = Math.max(1, nonNegativeFinite(maxTokens));
                const totalTokens = nonNegativeFinite(row.total_tokens);
                const widthPct = Math.min(
                  100,
                  Math.max(4, Math.round((totalTokens / safeMaxTokens) * 100)),
                );
                const cachedCost = nonNegativeFinite(
                  row.estimated_cached_cost_usd,
                );
                const uncachedCost = nonNegativeFinite(
                  row.estimated_uncached_cost_usd,
                );
                const hasCostSplit =
                  !row.is_local && (cachedCost > 0 || uncachedCost > 0);
                return (
                  <tr key={`${row.provider}:${row.model}:${index}`}>
                    <td className="max-w-[240px] py-2 pr-3">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="truncate font-medium text-foreground"
                          title={row.model}
                        >
                          {row.model}
                        </span>
                        <span className="shrink-0 rounded-[4px] bg-muted px-1.5 py-0.5 text-[10px] text-secondary-foreground">
                          {row.is_local ? t(m.badgeLocal) : t(m.badgeCloud)}
                        </span>
                        {row.provider ? (
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {row.provider}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <span
                          className="block h-full rounded-full"
                          style={{
                            backgroundColor: row.is_local
                              ? "var(--telemetry-weights)"
                              : "var(--telemetry-kv)",
                            width: `${widthPct}%`,
                          }}
                        />
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 font-mono text-[11px] text-foreground">
                      {formatCompactTokens(row.total_tokens)}
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right text-muted-foreground">
                      {formatPercentValue(row.cache_hit_pct, 0)}
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right text-muted-foreground">
                      {row.runs}
                    </td>
                    <td className="whitespace-nowrap py-2 text-right font-mono text-[11px]">
                      {row.is_local ? (
                        <span className="text-[var(--telemetry-ok)]">
                          {t(m.savedPrefix, {
                            amount: formatUsd(row.local_savings_usd),
                          })}
                        </span>
                      ) : (
                        <div className="inline-flex flex-col items-end">
                          <span className="inline-flex items-center gap-1 text-foreground">
                            <span>
                              {formatUsd(row.estimated_cloud_cost_usd)}
                            </span>
                            {row.pricing_estimated ? (
                              <span
                                className="rounded-[3px] border border-dotted border-border px-1 text-[9.5px] font-sans text-muted-foreground"
                                data-testid="usage-model-estimated-rate-badge"
                                title={t(m.badgeEstimatedRateTooltip)}
                              >
                                {t(m.badgeEstimatedRate)}
                              </span>
                            ) : null}
                          </span>
                          {hasCostSplit ? (
                            <span
                              className="mt-0.5 font-sans text-[10px] text-muted-foreground"
                              data-testid="usage-model-cost-split"
                              title={t(m.costBreakdownTooltip, {
                                cached: formatUsd(cachedCost),
                                uncached: formatUsd(uncachedCost),
                              })}
                            >
                              {t(m.costBreakdownSplit, {
                                cached: formatUsd(cachedCost),
                                uncached: formatUsd(uncachedCost),
                              })}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function UsageTelemetrySkeleton({ label }: { readonly label: string }) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="space-y-4"
      role="status"
    >
      <span className="sr-only">{label}…</span>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
      <Skeleton className="h-64 w-full rounded-xl" />
      <Skeleton className="h-28 w-full rounded-xl" />
    </div>
  );
}
