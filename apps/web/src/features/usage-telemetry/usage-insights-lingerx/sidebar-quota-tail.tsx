import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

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
  normalizeActivityHeatmapMetrics,
  normalizeDailyBucketMetrics,
} from "../usage-telemetry-normalize";
import {
  msUntilNextUtcMidnight,
  tenantUsageSummaryQueryOptions,
  tenantUsageSummaryQueryPrefix,
} from "../usage-telemetry-queries";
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
): { readonly tokens: number | null; readonly costUsd: number | null } {
  if (!summary) return { tokens: null, costUsd: null };
  const daily = normalizeDailyBucketMetrics(summary.daily);
  const dailyToday = daily.find((day) => day.date === todayKey);
  const dailyTodayTokens =
    dailyToday &&
    dailyToday.local_tokens !== null &&
    dailyToday.cloud_cached_tokens !== null &&
    dailyToday.cloud_uncached_tokens !== null &&
    dailyToday.output_tokens !== null
      ? dailyToday.local_tokens +
        dailyToday.cloud_cached_tokens +
        dailyToday.cloud_uncached_tokens +
        dailyToday.output_tokens
      : null;

  const heatmap = normalizeActivityHeatmapMetrics(summary.activity_heatmap);
  const heatToday = heatmap.find((day) => day.date === todayKey);
  if (heatToday) {
    return {
      tokens: heatToday.tokens ?? dailyTodayTokens,
      costUsd: heatToday.estimated_cost_usd,
    };
  }
  if (dailyToday) {
    // Legacy servers return daily token buckets without per-day USD cost:
    // surface real token counts (when present) while leaving today's cost
    // honestly unavailable.
    return {
      tokens: dailyTodayTokens,
      costUsd: null,
    };
  }
  return { tokens: null, costUsd: null };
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
  const { client, events } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const needsUsageSummary = mode === "today_tokens" || mode === "today_cost";
  const needsPlanLimit = mode === "tightest_plan_limit";
  const [utcDayKey, setUtcDayKey] = useState(() => todayUtcKey());
  // Re-evaluate the current UTC day on render so switching into today-based
  // modes after UTC midnight immediately reads the new day rather than
  // retaining yesterday until the next midnight timer fires.
  const liveUtcDayKey = todayUtcKey();
  const effectiveTodayKey =
    liveUtcDayKey !== utcDayKey ? liveUtcDayKey : utcDayKey;
  const lastActiveDayRef = useRef(effectiveTodayKey);

  // Single-shot UTC midnight rollover timer keyed by effectiveTodayKey so each
  // day boundary cleanly reschedules and tears down via direct clearTimeout.
  useEffect(() => {
    if (!needsUsageSummary) return;
    if (lastActiveDayRef.current !== effectiveTodayKey) {
      lastActiveDayRef.current = effectiveTodayKey;
      void queryClient.invalidateQueries({
        queryKey: tenantUsageSummaryQueryPrefix(tenantId),
      });
    }
    const timerId = window.setTimeout(() => {
      const nextDay = todayUtcKey();
      lastActiveDayRef.current = nextDay;
      setUtcDayKey(nextDay);
      void queryClient.invalidateQueries({
        queryKey: tenantUsageSummaryQueryPrefix(tenantId),
      });
    }, msUntilNextUtcMidnight());

    return () => {
      window.clearTimeout(timerId);
    };
  }, [effectiveTodayKey, needsUsageSummary, queryClient, tenantId]);

  // Live invalidation on Agent run completion / status changes.
  useEffect(() => {
    if (!needsUsageSummary || typeof events?.subscribeSignals !== "function") {
      return;
    }
    return events.subscribeSignals((signal) => {
      const matchesRunChange =
        signal.type === "stream.resync" ||
        (signal.type === "room.event" &&
          signal.event.tenant_id === tenantId &&
          signal.event.event_type === "agent_run.status_changed") ||
        (signal.type === "resource.invalidated" &&
          signal.hint.tenant_id === tenantId &&
          signal.hint.resource === "room-run-status");
      if (matchesRunChange) {
        void queryClient.invalidateQueries({
          queryKey: tenantUsageSummaryQueryPrefix(tenantId),
        });
      }
    });
  }, [events, needsUsageSummary, queryClient, tenantId]);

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
    const loading = usageQuery.isPending && !usageQuery.data;
    if (loading) {
      return (
        <span
          className={cn(
            "inline-flex max-w-[68px] shrink-0 items-center truncate rounded-full border border-border/75 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums",
            compact && "max-w-[44px] px-1 text-[9px]",
            className,
          )}
          data-mode={mode}
          data-state="loading"
          data-testid="sidebar-quota-tail"
        >
          <span className="truncate">…</span>
        </span>
      );
    }

    const today = usageQuery.isError
      ? { tokens: null, costUsd: null }
      : extractTodayUsageMetrics(usageQuery.data, effectiveTodayKey);
    const metricValue = mode === "today_tokens" ? today.tokens : today.costUsd;

    if (metricValue === null) {
      return (
        <span
          className={cn(
            "inline-flex max-w-[68px] shrink-0 items-center truncate rounded-full border border-border/75 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums",
            compact && "max-w-[44px] px-1 text-[9px]",
            className,
          )}
          data-mode={mode}
          data-state="unavailable"
          data-testid="sidebar-quota-tail"
          title={t(m.sidebarTailUsageUnavailableTitle)}
        >
          <span className="truncate">—</span>
        </span>
      );
    }

    const text =
      mode === "today_tokens"
        ? formatCompactTokens(metricValue)
        : formatTailUsd(metricValue);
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
        data-state="ready"
        data-testid="sidebar-quota-tail"
        title={title}
      >
        <span className="truncate">{text}</span>
      </span>
    );
  }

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
        data-state="loading"
        data-testid="sidebar-quota-tail"
      >
        …
      </span>
    );
  }

  const accounts = accountsQuery.isError
    ? []
    : (accountsQuery.data?.accounts ?? []);
  // Strictly require an explicitly active account — never fall back to an
  // arbitrary inactive first account.
  const activeAccount = computersQuery.isError
    ? undefined
    : accounts.find((acct) => acct.is_active);
  const tightest = pickTightestQuotaBucket(activeAccount?.quota_buckets ?? []);

  if (!tightest) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center rounded-full border border-border/75 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums",
          compact && "px-1 text-[9px]",
          className,
        )}
        data-mode={mode}
        data-state="unavailable"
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
      data-state="ready"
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
