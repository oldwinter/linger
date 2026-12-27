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

function formatSharePct(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const pct = (part / total) * 100;
  return pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

/**
 * 5-way token composition breakdown (Uncached Input / Output / Reasoning /
 * Cache Read / Cache Write) paired with an honest Prompt Cache Savings callout.
 */
export function TokenCompositionCard({
  composition,
}: TokenCompositionCardProps) {
  const t = useT();
  const nonReasoningOutput = Math.max(
    0,
    composition.output_tokens - composition.reasoning_tokens,
  );
  const totalTokens =
    composition.input_tokens +
    composition.cache_read_tokens +
    composition.cache_write_tokens +
    composition.output_tokens;

  const segments: SegmentedBarSegment[] = [
    {
      id: "cache-read",
      label: t(m.compositionCacheRead),
      value: composition.cache_read_tokens,
      color: "var(--telemetry-weights)",
      formattedValue: formatCompactTokens(composition.cache_read_tokens),
    },
    {
      id: "input",
      label: t(m.compositionInput),
      value: composition.input_tokens,
      color: "var(--telemetry-kv)",
      formattedValue: formatCompactTokens(composition.input_tokens),
    },
    {
      id: "cache-write",
      label: t(m.compositionCacheWrite),
      value: composition.cache_write_tokens,
      color: "var(--telemetry-apps)",
      formattedValue: formatCompactTokens(composition.cache_write_tokens),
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
      value: composition.reasoning_tokens,
      color: "var(--telemetry-warn)",
      formattedValue: formatCompactTokens(composition.reasoning_tokens),
    },
  ].filter((segment) => segment.value > 0);

  const metrics = [
    {
      id: "input",
      color: "var(--telemetry-kv)",
      label: t(m.compositionInput),
      value: composition.input_tokens,
      share: formatSharePct(composition.input_tokens, totalTokens),
    },
    {
      id: "output",
      color: "var(--telemetry-compute)",
      label: t(m.compositionOutput),
      value: composition.output_tokens,
      share: formatSharePct(composition.output_tokens, totalTokens),
    },
    {
      id: "reasoning",
      color: "var(--telemetry-warn)",
      label: t(m.compositionReasoning),
      value: composition.reasoning_tokens,
      share: formatSharePct(composition.reasoning_tokens, totalTokens),
    },
    {
      id: "cache_read",
      color: "var(--telemetry-weights)",
      label: t(m.compositionCacheRead),
      value: composition.cache_read_tokens,
      share: formatSharePct(composition.cache_read_tokens, totalTokens),
    },
    {
      id: "cache_write",
      color: "var(--telemetry-apps)",
      label: t(m.compositionCacheWrite),
      value: composition.cache_write_tokens,
      share: formatSharePct(composition.cache_write_tokens, totalTokens),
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
              <span className="text-[10.5px] text-muted-foreground">
                {metric.share}
              </span>
            </div>
          </div>
        ))}
      </div>

      {composition.reasoning_tokens > 0 ? (
        <p className="mt-2 text-[11px] text-muted-foreground tabular-nums">
          {t(m.compositionReasoningIncludedNote, {
            tokens: formatCompactTokens(composition.reasoning_tokens),
          })}
        </p>
      ) : null}
    </section>
  );
}
