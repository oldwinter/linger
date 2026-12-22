import { type QueryClient, useQuery } from "@tanstack/react-query";
import { type CSSProperties, useMemo } from "react";

import {
  SegmentedBar,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  tenantUsageSummaryQueryOptions,
  type TenantUsageSummaryFilters,
} from "@/features/usage-telemetry/usage-telemetry-queries";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { formatFailedLatestActivityStage } from "../runtime-status/runtime-failure-message";
import type { TenantFailedRoomRun } from "../use-room-activity";
import { actionCenterMessages as m } from "./action-center.messages";

interface AttentionFailureEntry {
  readonly failed?: boolean;
  readonly failedRun?: TenantFailedRoomRun;
  readonly threads: readonly {
    readonly failed?: boolean;
    readonly failedRun?: TenantFailedRoomRun;
  }[];
}

const FAILURE_DISTRIBUTION_COLORS = [
  "var(--telemetry-bad)",
  "var(--telemetry-warn)",
  "var(--telemetry-compressed)",
  "var(--telemetry-apps)",
  "var(--telemetry-kv)",
] as const;

const WEEKLY_RANGE: TenantUsageSummaryFilters = { range: "7d" };

function formatUnknownFailureCode(code: string): string {
  const words = code
    .trim()
    .split(/[_\s]+/u)
    .filter(Boolean);
  if (words.length === 0) return code;
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

export function formatFailureCodeBadge(code: string, t: Translate): string {
  const normalized = code.trim().toLowerCase();
  switch (normalized) {
    case "rate_limited":
    case "provider_rate_limited":
    case "rate_limit":
      return t(m.failureCodeRateLimited);
    case "model_not_offered":
    case "model_unavailable":
    case "unsupported_model":
      return t(m.failureCodeModelNotOffered);
    case "execution_failed":
    case "run_failed":
    case "runtime_error":
    case "internal_error":
      return t(m.failureCodeExecutionFailed);
    case "interrupted":
    case "process_interrupted":
    case "runner_restarted":
      return t(m.failureCodeInterrupted);
    case "unclassified":
    case "unknown":
      return t(m.failureCodeUnclassified);
    case "auth_expired":
    case "auth_failed":
    case "authentication_required":
    case "unauthorized":
    case "invalid_api_key":
      return t(m.failureCodeAuthExpired);
    case "context_overflow":
    case "context_length_exceeded":
      return t(m.failureCodeContextOverflow);
    case "timeout":
    case "timed_out":
    case "deadline_exceeded":
    case "waiting_background_timeout":
      return t(m.failureCodeTimeout);
    case "network_error":
    case "connection_lost":
    case "upstream_unreachable":
      return t(m.failureCodeNetworkError);
    case "quota_exceeded":
    case "quota_exhausted":
    case "insufficient_quota":
      return t(m.failureCodeQuotaExceeded);
    case "computer_offline":
    case "runner_offline":
    case "daemon_offline":
      return t(m.failureCodeComputerOffline);
    case "computer_unavailable":
      return t(m.failureCodeComputerUnavailable);
    case "reply_undelivered":
      return t(m.failureCodeReplyUndelivered);
    case "tool_error":
    case "tool_failed":
      return t(m.failureCodeToolError);
    case "canceled":
    case "cancelled":
      return t(m.failureCodeCanceled);
    default:
      return formatUnknownFailureCode(code);
  }
}

/** Localizes bare runtime activity stage tokens (e.g. `responding`) for failed cards while leaving free-form prose intact. */
export function formatLatestActivityStage(
  raw: string | null | undefined,
  t: Translate,
): string | undefined {
  return formatFailedLatestActivityStage(raw, t);
}

function collectLocalFailureDistribution(
  attentionEntries: readonly AttentionFailureEntry[],
) {
  const counts = new Map<string, number>();
  const addFailure = (failedRun: TenantFailedRoomRun | undefined) => {
    if (!failedRun) return;
    const code = failedRun.failure?.code?.trim() || "unclassified";
    counts.set(code, (counts.get(code) ?? 0) + 1);
  };
  for (const entry of attentionEntries) {
    if (entry.failed) addFailure(entry.failedRun);
    for (const thread of entry.threads) {
      if (thread.failed) addFailure(thread.failedRun);
    }
  }
  return [...counts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

export function ActionCenterFailureDistribution({
  allowHistoricalOnly = false,
  attentionEntries,
  queryClient,
  runtime,
  tenantId,
}: {
  readonly allowHistoricalOnly?: boolean;
  readonly attentionEntries: readonly AttentionFailureEntry[];
  readonly queryClient: QueryClient | undefined;
  readonly runtime: TeamHubRuntime | null;
  readonly tenantId: string;
}) {
  const hasFailedAttention = useMemo(
    () =>
      attentionEntries.some(
        (entry) =>
          entry.failed || entry.threads.some((thread) => thread.failed),
      ),
    [attentionEntries],
  );
  const fallbackItems = useMemo(
    () => collectLocalFailureDistribution(attentionEntries),
    [attentionEntries],
  );
  const canQueryWeekly = Boolean(
    queryClient && runtime && typeof runtime.client.api?.GET === "function",
  );
  if (!hasFailedAttention) {
    if (!allowHistoricalOnly || !canQueryWeekly || !runtime) return null;
    return (
      <ActionCenterWeeklyFailureDistribution
        client={runtime.client}
        fallbackItems={fallbackItems}
        tenantId={tenantId}
      />
    );
  }
  if (canQueryWeekly && runtime) {
    return (
      <ActionCenterWeeklyFailureDistribution
        client={runtime.client}
        fallbackItems={fallbackItems}
        tenantId={tenantId}
      />
    );
  }
  return <ActionCenterFailureDistributionStrip items={fallbackItems} />;
}

function ActionCenterWeeklyFailureDistribution({
  client,
  fallbackItems,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly fallbackItems: readonly {
    readonly code: string;
    readonly count: number;
  }[];
  readonly tenantId: string;
}) {
  const weeklyUsageSummary = useQuery({
    ...tenantUsageSummaryQueryOptions(client, tenantId, WEEKLY_RANGE),
    enabled: Boolean(tenantId),
    retry: false,
    staleTime: 30_000,
  });
  const items = useMemo(() => {
    const fromSummary = weeklyUsageSummary.data?.by_failure_code ?? [];
    if (fromSummary.length > 0) {
      return fromSummary
        .filter((item) => item.count > 0)
        .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
    }
    return fallbackItems;
  }, [fallbackItems, weeklyUsageSummary.data?.by_failure_code]);
  return <ActionCenterFailureDistributionStrip items={items} />;
}

function ActionCenterFailureDistributionStrip({
  items,
}: {
  readonly items: readonly { readonly code: string; readonly count: number }[];
}) {
  const t = useT();
  const total = items.reduce((sum, item) => sum + item.count, 0);
  if (total <= 0) return null;

  const segments: SegmentedBarSegment[] = items
    .slice(0, 5)
    .map((item, idx) => ({
      id: item.code,
      label: formatFailureCodeBadge(item.code, t),
      value: item.count,
      color:
        FAILURE_DISTRIBUTION_COLORS[idx % FAILURE_DISTRIBUTION_COLORS.length]!,
      formattedValue: String(item.count),
    }));

  return (
    <div
      className="mb-2.5 rounded-xl border border-border bg-app-surface-soft/50 p-3 text-xs tabular-nums"
      data-testid="action-center-failure-distribution"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-foreground">
          {t(m.failureDistributionTitle)}
        </span>
        <span className="text-[11px] text-app-muted">
          {t(m.failureDistributionCount, { count: total })}
        </span>
      </div>
      <SegmentedBar
        ariaLabel={t(m.failureDistributionAria)}
        height="xs"
        segments={segments}
        total={total}
      />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {items.slice(0, 6).map((item, idx) => (
          <span
            className="town-badge text-[10.5px] text-secondary-foreground"
            data-testid={`action-center-failure-code-${item.code}`}
            key={item.code}
            style={
              {
                "--town-badge-dot":
                  FAILURE_DISTRIBUTION_COLORS[
                    idx % FAILURE_DISTRIBUTION_COLORS.length
                  ],
              } as CSSProperties
            }
            title={item.code}
          >
            <span>{formatFailureCodeBadge(item.code, t)}</span>
            <span className="font-mono text-app-muted">{item.count}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
