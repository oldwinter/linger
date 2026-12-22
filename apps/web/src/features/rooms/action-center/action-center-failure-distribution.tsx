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
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { formatFailedLatestActivityStage } from "../runtime-status/runtime-failure-message";
import type { RuntimeExecutionFailure } from "../runtime-status/runtime-presentation-events";
import type { TenantFailedRoomRun } from "../use-room-activity";
import { actionCenterMessages as m } from "./action-center.messages";
import { liveCenterFailureCodesMessages as fm } from "./live-center-failure-codes.messages";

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
  "var(--telemetry-compute)",
] as const;

const MAX_VISIBLE_FAILURE_CODES = 6;

const WEEKLY_RANGE: TenantUsageSummaryFilters = { range: "7d" };

const RUNTIME_FAILURE_CODE_MESSAGES: Readonly<
  Record<RuntimeExecutionFailure["code"], Message<string>>
> = {
  airgap_cloud_model_blocked: fm.failureCodeAirgapCloudModelBlocked,
  authentication_required: m.failureCodeAuthExpired,
  byok_authentication_failed: fm.failureCodeByokAuthenticationFailed,
  cleanup_unconfirmed: fm.failureCodeCleanupUnconfirmed,
  computer_unavailable: fm.failureCodeComputerUnavailable,
  context_too_long: m.failureCodeContextOverflow,
  execution_failed: m.failureCodeExecutionFailed,
  execution_outcome_unknown: fm.failureCodeExecutionOutcomeUnknown,
  interrupted: m.failureCodeInterrupted,
  local_model_unavailable: fm.failureCodeLocalModelUnavailable,
  model_gateway_unavailable: fm.failureCodeModelGatewayUnavailable,
  model_not_offered: m.failureCodeModelNotOffered,
  model_service_error: fm.failureCodeModelServiceError,
  model_unavailable: m.failureCodeModelNotOffered,
  network_error: m.failureCodeNetworkError,
  protocol_incompatible: fm.failureCodeProtocolIncompatible,
  rate_limited: m.failureCodeRateLimited,
  reply_not_sent: fm.failureCodeReplyNotSent,
  reply_undelivered: fm.failureCodeReplyUndelivered,
  response_too_large: fm.failureCodeResponseTooLarge,
  session_not_found: fm.failureCodeSessionNotFound,
  timeout: m.failureCodeTimeout,
  unclassified: m.failureCodeUnclassified,
  waiting_background_timeout: m.failureCodeTimeout,
};

const LEGACY_FAILURE_CODE_MESSAGES: Readonly<Record<string, Message<string>>> =
  {
    auth_expired: m.failureCodeAuthExpired,
    auth_failed: m.failureCodeAuthExpired,
    canceled: m.failureCodeCanceled,
    cancelled: m.failureCodeCanceled,
    computer_offline: m.failureCodeComputerOffline,
    connection_lost: m.failureCodeNetworkError,
    context_length_exceeded: m.failureCodeContextOverflow,
    context_overflow: m.failureCodeContextOverflow,
    context_window_overflow: m.failureCodeContextOverflow,
    daemon_offline: m.failureCodeComputerOffline,
    deadline_exceeded: m.failureCodeTimeout,
    insufficient_quota: m.failureCodeQuotaExceeded,
    internal_error: m.failureCodeExecutionFailed,
    invalid_api_key: m.failureCodeAuthExpired,
    process_interrupted: m.failureCodeInterrupted,
    provider_error: fm.failureCodeProviderError,
    provider_rate_limited: m.failureCodeRateLimited,
    quota_exceeded: m.failureCodeQuotaExceeded,
    quota_exhausted: m.failureCodeQuotaExceeded,
    rate_limit: m.failureCodeRateLimited,
    rate_limit_exceeded: m.failureCodeRateLimited,
    run_failed: m.failureCodeExecutionFailed,
    runner_offline: m.failureCodeComputerOffline,
    runner_restarted: m.failureCodeInterrupted,
    runtime_error: m.failureCodeExecutionFailed,
    timed_out: m.failureCodeTimeout,
    tool_error: m.failureCodeToolError,
    tool_failed: m.failureCodeToolError,
    unauthorized: m.failureCodeAuthExpired,
    unknown: m.failureCodeUnclassified,
    unknown_error: m.failureCodeUnclassified,
    unsupported_model: m.failureCodeModelNotOffered,
    upstream_unreachable: m.failureCodeNetworkError,
  };

const FAILURE_CODE_MESSAGE_LOOKUP = new Map<string, Message<string>>([
  ...Object.entries(RUNTIME_FAILURE_CODE_MESSAGES),
  ...Object.entries(LEGACY_FAILURE_CODE_MESSAGES),
]);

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
  const message = FAILURE_CODE_MESSAGE_LOOKUP.get(code.trim().toLowerCase());
  return message ? t(message) : formatUnknownFailureCode(code);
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
  const positiveItems = items.filter(
    (item) => Number.isFinite(item.count) && item.count > 0,
  );
  const total = positiveItems.reduce((sum, item) => sum + item.count, 0);
  if (total <= 0) return null;

  const visibleItems = positiveItems
    .slice(0, MAX_VISIBLE_FAILURE_CODES)
    .map((item, idx) => {
      const label = formatFailureCodeBadge(item.code, t);
      const color =
        FAILURE_DISTRIBUTION_COLORS[idx % FAILURE_DISTRIBUTION_COLORS.length] ??
        FAILURE_DISTRIBUTION_COLORS[0];
      return {
        code: item.code,
        color,
        count: item.count,
        label,
      };
    });

  const segments: SegmentedBarSegment[] = visibleItems.map((item) => ({
    id: item.code,
    label: item.label,
    value: item.count,
    color: item.color,
    formattedValue: String(item.count),
    title: t(fm.failureDistributionSegmentTitle, {
      code: item.code,
      count: item.count,
      label: item.label,
    }),
  }));

  const ariaSummary = visibleItems
    .map((item) =>
      t(fm.failureDistributionAriaItem, {
        count: item.count,
        label: item.label,
      }),
    )
    .join(t(fm.failureDistributionAriaSeparator));
  const ariaLabel = ariaSummary
    ? t(fm.failureDistributionAriaSummary, { summary: ariaSummary })
    : t(m.failureDistributionAria);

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
        ariaLabel={ariaLabel}
        height="xs"
        segments={segments}
        total={total}
      />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {visibleItems.map((item) => (
          <span
            className="town-badge text-[10.5px] text-secondary-foreground"
            data-testid={`action-center-failure-code-${item.code}`}
            key={item.code}
            style={{ "--town-badge-dot": item.color } as CSSProperties}
            title={item.code}
          >
            <span>{item.label}</span>
            <span className="font-mono text-app-muted">{item.count}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
