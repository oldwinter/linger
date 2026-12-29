import {
  SegmentedBar,
  formatCompactTokens,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import type { TeamHubTenantUsageTokenComposition } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { usageInsightsMessages as m } from "./usage-insights.messages";

export interface TokenCompositionCardProps {
  readonly composition: TeamHubTenantUsageTokenComposition;
}

function formatUsdValue(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

function formatPartitionShares(
  values: readonly number[],
  total: number,
): string[] {
  if (total <= 0) {
    return values.map(() => "0%");
  }
  const labels = values.map(() => "0%");
  const roundedIndices: Array<{
    readonly index: number;
    readonly floor: number;
    readonly remainder: number;
  }> = [];
  let sumFloors = 0;
  let subOneCount = 0;
  let subOneExactTotal = 0;

  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? 0;
    if (value <= 0) {
      labels[i] = "0%";
      continue;
    }
    const exactPct = (value / total) * 100;
    if (exactPct < 1) {
      labels[i] = "<1%";
      subOneCount += 1;
      subOneExactTotal += exactPct;
      continue;
    }
    // Clamp floor to <= 99 whenever other non-zero buckets exist so IEEE-754
    // rounding can never produce 100% alongside another active bucket.
    const floor =
      value < total ? Math.min(99, Math.floor(exactPct)) : Math.floor(exactPct);
    sumFloors += floor;
    roundedIndices.push({
      index: i,
      floor,
      remainder: exactPct - floor,
    });
  }

  // Distribute remaining percentage points by largest remainder so displayed
  // integer shares stay strictly <= 100%, sum to 100% when all active buckets
  // are >= 1%, and sum to <= 99% whenever any non-zero "<1%" bucket is present
  // (never rendering "100%" alongside "<1%").
  const targetSum =
    subOneCount > 0
      ? Math.min(99, 100 - Math.max(1, Math.ceil(subOneExactTotal)))
      : 100;
  const extra = Math.max(0, targetSum - sumFloors);
  const byRemainder = [...roundedIndices].sort(
    (a, b) => b.remainder - a.remainder || a.index - b.index,
  );
  const adjusted = new Map<number, number>();
  for (const item of roundedIndices) {
    adjusted.set(item.index, item.floor);
  }
  for (let i = 0; i < extra && i < byRemainder.length; i++) {
    const pick = byRemainder[i]!;
    adjusted.set(pick.index, (adjusted.get(pick.index) ?? 0) + 1);
  }
  for (const [idx, pct] of adjusted.entries()) {
    labels[idx] = `${pct}%`;
  }
  return labels;
}

/**
 * 5-way token composition breakdown (Uncached Input / Output / Reasoning /
 * Cache Read / Cache Write) paired with an honest Prompt Cache Savings callout.
 */
export function TokenCompositionCard({
  composition,
}: TokenCompositionCardProps) {
  const t = useT();
  const inputTokens = Math.max(0, composition.input_tokens);
  const cacheReadTokens = Math.max(0, composition.cache_read_tokens);
  const cacheWriteTokens = Math.max(0, composition.cache_write_tokens);
  const totalOutputTokens = Math.max(0, composition.output_tokens);
  const reasoningTokens = Math.max(0, composition.reasoning_tokens);
  const nonReasoningOutput = Math.max(0, totalOutputTokens - reasoningTokens);
  const totalTokens =
    inputTokens +
    cacheReadTokens +
    cacheWriteTokens +
    nonReasoningOutput +
    reasoningTokens;

  const segments: SegmentedBarSegment[] = [
    {
      id: "cache-read",
      label: t(m.compositionCacheRead),
      value: cacheReadTokens,
      color: "var(--telemetry-weights)",
      formattedValue: formatCompactTokens(cacheReadTokens),
    },
    {
      id: "input",
      label: t(m.compositionInput),
      value: inputTokens,
      color: "var(--telemetry-kv)",
      formattedValue: formatCompactTokens(inputTokens),
    },
    {
      id: "cache-write",
      label: t(m.compositionCacheWrite),
      value: cacheWriteTokens,
      color: "var(--telemetry-apps)",
      formattedValue: formatCompactTokens(cacheWriteTokens),
    },
    {
      id: "output",
      label: t(m.compositionOutput),
      value: nonReasoningOutput,
      color: "var(--telemetry-compute)",
      formattedValue: formatCompactTokens(nonReasoningOutput),
    },
    {
      id: "reasoning",
      label: t(m.compositionReasoning),
      value: reasoningTokens,
      color: "var(--telemetry-warn)",
      formattedValue: formatCompactTokens(reasoningTokens),
    },
  ].filter((segment) => segment.value > 0);

  const metricValues = [
    inputTokens,
    nonReasoningOutput,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
  ] as const;
  const metricShares = formatPartitionShares(metricValues, totalTokens);

  const metrics = [
    {
      id: "input",
      color: "var(--telemetry-kv)",
      label: t(m.compositionInput),
      value: inputTokens,
      share: metricShares[0]!,
    },
    {
      id: "output",
      color: "var(--telemetry-compute)",
      label: t(m.compositionOutput),
      value: nonReasoningOutput,
      share: metricShares[1]!,
    },
    {
      id: "reasoning",
      color: "var(--telemetry-warn)",
      label: t(m.compositionReasoning),
      value: reasoningTokens,
      share: metricShares[2]!,
    },
    {
      id: "cache_read",
      color: "var(--telemetry-weights)",
      label: t(m.compositionCacheRead),
      value: cacheReadTokens,
      share: metricShares[3]!,
    },
    {
      id: "cache_write",
      color: "var(--telemetry-apps)",
      label: t(m.compositionCacheWrite),
      value: cacheWriteTokens,
      share: metricShares[4]!,
    },
  ] as const;

  const hasSavings =
    typeof composition.cache_savings_usd === "number" &&
    Number.isFinite(composition.cache_savings_usd);

  return (
    <section
      className="rounded-xl border border-border bg-card p-4"
      data-testid="usage-token-composition"
    >
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">
            {t(m.compositionTitle)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.compositionSubtitle)}
          </p>
        </div>

        {/* Prompt Cache Savings Callout */}
        <div
          className="shrink-0 rounded-lg border border-border/80 bg-muted/45 px-3 py-2 text-left tabular-nums sm:min-w-[204px] sm:text-right"
          data-testid="usage-cache-savings-callout"
        >
          <div className="text-[11px] font-medium text-muted-foreground">
            {t(m.compositionSavingsLabel)}
          </div>
          {hasSavings ? (
            <>
              <div
                className="mt-0.5 text-base font-semibold tracking-tight text-[var(--telemetry-ok)]"
                data-testid="usage-cache-savings-amount"
              >
                {formatUsdValue(composition.cache_savings_usd!)}
              </div>
              <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                {t(m.compositionSavingsSubline)}
              </div>
            </>
          ) : (
            <div
              className="mt-0.5 text-xs text-muted-foreground"
              data-testid="usage-cache-savings-unavailable"
            >
              {t(m.compositionSavingsUnavailable)}
            </div>
          )}
        </div>
      </div>

      {segments.length > 0 ? (
        <SegmentedBar
          ariaLabel={t(m.compositionBarAria)}
          height="md"
          segments={segments}
          showLegend={false}
          total={totalTokens}
        />
      ) : null}

      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {metrics.map((metric) => (
          <div
            className="rounded-lg border border-border/70 bg-background/60 px-2.5 py-2 tabular-nums"
            data-testid={`usage-composition-${metric.id}`}
            key={metric.id}
          >
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-[2px]"
                style={{ backgroundColor: metric.color }}
              />
              <span className="truncate">{metric.label}</span>
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-1.5">
              <span className="font-mono text-xs font-semibold text-foreground">
                {formatCompactTokens(metric.value)}
              </span>
              <span
                className="text-[10.5px] text-muted-foreground"
                data-testid={`usage-composition-share-${metric.id}`}
              >
                {metric.share}
              </span>
            </div>
          </div>
        ))}
      </div>

      {reasoningTokens > 0 ? (
        <p className="mt-2 text-[11px] text-muted-foreground tabular-nums">
          {t(m.compositionReasoningIncludedNote, {
            tokens: formatCompactTokens(totalOutputTokens),
          })}
        </p>
      ) : null}
    </section>
  );
}
