import { useQuery } from "@tanstack/react-query";

import {
  ContextRingGauge,
  formatCompactTokens,
} from "@/components/ui/telemetry-viz";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  antigravityAccountsQueryOptions,
  type AntigravityQuotaBucket,
} from "@/features/local-models/antigravity-accounts-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantUsageSummary } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  normalizeActivityHeatmap,
  normalizeDailyBuckets,
} from "../usage-telemetry-normalize";
import { tenantUsageSummaryQueryOptions } from "../usage-telemetry-queries";
import {
  type SidebarQuotaBadgeMode,
  useSidebarQuotaBadgeMode,
} from "./sidebar-quota-preference";
import { usageInsightsMessages as m } from "./usage-insights.messages";

export interface SidebarQuotaTailProps {
  readonly tenantId: string;
  /** Compact mode for the collapsed 52px primary navigation rail. */
  readonly compact?: boolean;
  readonly className?: string;
}

function todayUtcKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function formatTailUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0";
  if (amount < 0.01) return "<$0.01";
  if (amount >= 100) return `$${Math.round(amount)}`;
  return `$${amount.toFixed(2)}`;
}

export function extractTodayUsageMetrics(
  summary: TeamHubTenantUsageSummary | undefined,
  todayKey = todayUtcKey(),
): { readonly tokens: number; readonly costUsd: number } {
  if (!summary) return { tokens: 0, costUsd: 0 };
  const heatmap = normalizeActivityHeatmap(summary.activity_heatmap);
  const heatToday = heatmap.find((day) => day.date === todayKey);
  if (heatToday) {
    return {
      tokens: heatToday.tokens,
      costUsd: heatToday.estimated_cost_usd,
    };
  }
  const daily = normalizeDailyBuckets(summary.daily);
  const dailyToday =
    daily.find((day) => day.date === todayKey) ?? daily[daily.length - 1];
  if (dailyToday && dailyToday.date === todayKey) {
    return {
      tokens:
        dailyToday.local_tokens +
        dailyToday.cloud_cached_tokens +
        dailyToday.cloud_uncached_tokens +
        dailyToday.output_tokens,
      costUsd: 0,
    };
  }
  return { tokens: 0, costUsd: 0 };
}

export function pickTightestQuotaBucket(
  buckets: readonly AntigravityQuotaBucket[],
): AntigravityQuotaBucket | null {
  let tightest: AntigravityQuotaBucket | null = null;
  for (const bucket of buckets) {
    if (!Number.isFinite(bucket.used_percent)) continue;
    if (!tightest || bucket.used_percent > tightest.used_percent) {
      tightest = bucket;
    }
  }
  return tightest;
}

/**
 * Restrained trailing usage indicator for sidebar navigation items.
 * Returns `null` with zero queries when `sidebarQuotaBadgeMode === "off"`.
 */
export function SidebarQuotaTail({
  className,
  compact = false,
  tenantId,
}: SidebarQuotaTailProps) {
  const mode = useSidebarQuotaBadgeMode();
  if (mode === "off" || !tenantId) return null;
  return (
    <EnabledSidebarQuotaTail
      className={className}
      compact={compact}
      mode={mode}
      tenantId={tenantId}
    />
  );
}

function EnabledSidebarQuotaTail({
  className,
  compact,
  mode,
  tenantId,
}: {
  readonly className?: string;
  readonly compact: boolean;
  readonly mode: Exclude<SidebarQuotaBadgeMode, "off">;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const needsUsageSummary = mode === "today_tokens" || mode === "today_cost";
  const needsPlanLimit = mode === "tightest_plan_limit";

  const usageQuery = useQuery({
    ...tenantUsageSummaryQueryOptions(client, tenantId, { range: "7d" }),
    enabled: needsUsageSummary && typeof client.api?.GET === "function",
  });

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: needsPlanLimit && typeof client.api?.GET === "function",
    retry: false,
  });
  const targetComputerId =
    computersQuery.data?.items?.find((item) => item.status === "online")
      ?.computer_id ?? computersQuery.data?.items?.[0]?.computer_id;

  const accountsQuery = useQuery({
    ...antigravityAccountsQueryOptions(
      client,
      tenantId,
      targetComputerId ?? "",
    ),
    enabled:
      needsPlanLimit &&
      Boolean(targetComputerId) &&
      typeof client.api?.GET === "function",
  });

  if (mode === "today_tokens" || mode === "today_cost") {
    const today = extractTodayUsageMetrics(usageQuery.data);
    const loading = usageQuery.isPending && !usageQuery.data;
    const text = loading
      ? "…"
      : mode === "today_tokens"
        ? formatCompactTokens(today.tokens)
        : formatTailUsd(today.costUsd);
    const title =
      mode === "today_tokens"
        ? t(m.sidebarTailTodayTokensTitle, { value: text })
        : t(m.sidebarTailTodayCostTitle, { value: text });

    return (
      <span
        className={cn(
          "inline-flex max-w-[68px] shrink-0 items-center truncate rounded-full border border-border/75 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums",
          compact && "max-w-[44px] px-1 text-[9px]",
          className,
        )}
        data-mode={mode}
        data-testid="sidebar-quota-tail"
        title={title}
      >
        <span className="truncate">{text}</span>
      </span>
    );
  }

  const accounts = accountsQuery.data?.accounts ?? [];
  const activeAccount = accounts.find((acct) => acct.is_active) ?? accounts[0];
  const tightest = pickTightestQuotaBucket(activeAccount?.quota_buckets ?? []);
  const loading =
    (computersQuery.isPending && !computersQuery.data) ||
    (Boolean(targetComputerId) &&
      accountsQuery.isPending &&
      !accountsQuery.data);

  if (loading) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center rounded-full border border-border/75 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums",
          compact && "px-1 text-[9px]",
          className,
        )}
        data-mode={mode}
        data-testid="sidebar-quota-tail"
      >
        …
      </span>
    );
  }

  if (!tightest) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center rounded-full border border-border/75 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums",
          compact && "px-1 text-[9px]",
          className,
        )}
        data-mode={mode}
        data-testid="sidebar-quota-tail"
        title={t(m.sidebarTailPlanLimitUnavailableTitle)}
      >
        —
      </span>
    );
  }

  const usedPercent = Math.min(
    100,
    Math.max(0, Math.round(tightest.used_percent)),
  );
  const title = t(m.sidebarTailPlanLimitTitle, {
    percent: String(usedPercent),
    window: tightest.window,
  });

  return (
    <span
      className={cn(
        "inline-flex max-w-[68px] shrink-0 items-center gap-1 truncate rounded-full border border-border/75 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-foreground tabular-nums",
        compact && "max-w-[44px] gap-0.5 px-1 text-[9px]",
        className,
      )}
      data-mode={mode}
      data-testid="sidebar-quota-tail"
      title={title}
    >
      <ContextRingGauge
        percent={usedPercent}
        size={compact ? 10 : 12}
        state="exact"
        strokeWidth={1.75}
      />
      <span className="truncate">{usedPercent}%</span>
    </span>
  );
}
