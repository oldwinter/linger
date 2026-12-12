import { formatCompactTokens } from "@/components/ui/telemetry-viz";

import type { LiveStudioTimelapseSummary } from "./types";

export interface TimelapseMetricItem {
  readonly id:
    | "completed_work_items"
    | "merged_prs"
    | "look_around_sweeps"
    | "tokens_processed"
    | "local_savings_usd"
    | "quota_waits";
  readonly text: string;
}

export interface TimelapseMetricFormatters {
  readonly completedItems: (count: number) => string;
  readonly localSavings: (amount: string) => string;
  readonly lookAroundSweeps: (count: number) => string;
  readonly mergedPrs: (count: number) => string;
  readonly quotaWaits: (count: number) => string;
  readonly tokensProcessed?: (tokens: string) => string;
}

/**
 * Zero-value metric hiding invariant: omit every zero or non-positive metric,
 * and strictly never format `$0.00` for `local_savings_usd`.
 */
export function buildTimelapseMetricItems(
  summary: Partial<LiveStudioTimelapseSummary> | null | undefined,
  formatters: TimelapseMetricFormatters,
): TimelapseMetricItem[] {
  const items: TimelapseMetricItem[] = [];
  if (!summary) return items;
  if ((summary.completed_work_items ?? 0) > 0) {
    items.push({
      id: "completed_work_items",
      text: formatters.completedItems(summary.completed_work_items!),
    });
  }
  if ((summary.merged_prs ?? 0) > 0) {
    items.push({
      id: "merged_prs",
      text: formatters.mergedPrs(summary.merged_prs!),
    });
  }
  if ((summary.look_around_sweeps ?? 0) > 0) {
    items.push({
      id: "look_around_sweeps",
      text: formatters.lookAroundSweeps(summary.look_around_sweeps!),
    });
  }
  if (
    formatters.tokensProcessed &&
    typeof summary.tokens_processed === "number" &&
    Number.isFinite(summary.tokens_processed) &&
    summary.tokens_processed > 0
  ) {
    items.push({
      id: "tokens_processed",
      text: formatters.tokensProcessed(
        formatCompactTokens(summary.tokens_processed),
      ),
    });
  }
  if (
    typeof summary.local_savings_usd === "number" &&
    Number.isFinite(summary.local_savings_usd) &&
    summary.local_savings_usd > 0
  ) {
    items.push({
      id: "local_savings_usd",
      text: formatters.localSavings(summary.local_savings_usd.toFixed(2)),
    });
  }
  if ((summary.quota_waits ?? 0) > 0) {
    items.push({
      id: "quota_waits",
      text: formatters.quotaWaits(summary.quota_waits!),
    });
  }
  return items;
}
