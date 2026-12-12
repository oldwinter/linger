import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatInteger, formatMs, formatRate } from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import {
  localPerfRollupQueryOptions,
  type LocalModelPerfRollup,
  type SystemTelemetryHardware,
  type SystemTelemetryInference,
} from "./system-monitor-queries";

interface ComparisonModelRow {
  readonly id: string;
  readonly name: string;
  readonly engine: string;
  readonly prefillTokS: number;
  readonly decodeTokS: number;
  readonly requestCount: number;
  readonly decodeP50?: number | null;
  readonly decodeP95?: number | null;
  readonly ttftP50?: number | null;
  readonly ttftP95?: number | null;
  readonly cacheHitPct?: number | null;
  readonly evictionCount: number;
  readonly errorCount: number;
  readonly isWarmOnly: boolean;
}

export interface ModelPerfComparisonPanelProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly computerId: string;
  readonly hardware: SystemTelemetryHardware;
  readonly inference: SystemTelemetryInference;
}

/**
 * Grouped horizontal bar chart comparing locally measured and 7d/30d rolled-up
 * models on Prompt Prefill (tok/s) and Generation Decode (tok/s) alongside the
 * host hardware's theoretical memory-bandwidth ceiling.
 */
export function ModelPerfComparisonPanel({
  client,
  computerId,
  hardware,
  inference,
  tenantId,
}: ModelPerfComparisonPanelProps) {
  const { language, t } = useTranslation();
  const [windowRange, setWindowRange] = useState<"7d" | "30d">("7d");

  const rollupQuery = useQuery(
    localPerfRollupQueryOptions(client, tenantId, computerId, windowRange),
  );

  const rows = useMemo<readonly ComparisonModelRow[]>(() => {
    const byId = new Map<string, ComparisonModelRow>();
    const rollupModels: readonly LocalModelPerfRollup[] =
      rollupQuery.data?.models ?? [];

    for (const item of rollupModels) {
      const decode = item.decode_tok_s_p50 ?? item.decode_tok_s_avg ?? 0;
      const prefill = item.prefill_tok_s_p50 ?? item.prefill_tok_s_avg ?? 0;
      const cacheHitPct =
        item.prompt_tokens > 0
          ? Math.round((item.cached_tokens / item.prompt_tokens) * 1000) / 10
          : null;
      byId.set(item.model_id, {
        id: item.model_id,
        name: item.model_id,
        engine: item.engine,
        prefillTokS: prefill,
        decodeTokS: decode,
        requestCount: item.request_count,
        decodeP50: item.decode_tok_s_p50,
        decodeP95: item.decode_tok_s_p95,
        ttftP50: item.ttft_ms_p50,
        ttftP95: item.ttft_ms_p95,
        cacheHitPct,
        evictionCount: item.eviction_count,
        errorCount: item.error_count,
        isWarmOnly: false,
      });
    }

    const loadedModels = Array.isArray(inference.loaded_models)
      ? inference.loaded_models
      : [];
    for (const model of loadedModels) {
      const warmDecode =
        model.avg_generation_tps ?? model.warm_decode_tok_s ?? 0;
      const warmPrefill =
        model.avg_prefill_tps ?? model.warm_prefill_tok_s ?? 0;
      const existing = byId.get(model.id);
      if (existing) {
        byId.set(model.id, {
          ...existing,
          name: model.name || existing.name,
          decodeTokS:
            existing.decodeTokS > 0 ? existing.decodeTokS : warmDecode,
          prefillTokS:
            existing.prefillTokS > 0 ? existing.prefillTokS : warmPrefill,
        });
      } else if (warmDecode > 0 || warmPrefill > 0) {
        byId.set(model.id, {
          id: model.id,
          name: model.name || model.id,
          engine: model.engine,
          prefillTokS: warmPrefill,
          decodeTokS: warmDecode,
          requestCount: 0,
          evictionCount: 0,
          errorCount: 0,
          isWarmOnly: true,
        });
      }
    }

    return [...byId.values()].sort(
      (a, b) =>
        b.requestCount - a.requestCount ||
        b.decodeTokS - a.decodeTokS ||
        a.name.localeCompare(b.name),
    );
  }, [inference.loaded_models, rollupQuery.data?.models]);

  const maxPrefill = useMemo(
    () => rows.reduce((acc, row) => Math.max(acc, row.prefillTokS), 0) || 1,
    [rows],
  );
  const decodeCeiling = inference.theoretical_decode_ceiling_tok_s ?? null;
  const maxDecode = useMemo(
    () =>
      Math.max(
        decodeCeiling ?? 0,
        rows.reduce((acc, row) => Math.max(acc, row.decodeTokS), 0),
        1,
      ),
    [decodeCeiling, rows],
  );
  const theoreticalBw = hardware.bandwidth.theoretical_gb_s;

  return (
    <section
      aria-label={t(m.perfComparisonRegion)}
      className="rounded-xl border border-border bg-card p-4 shadow-2xs"
      data-perf-comparison-panel=""
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">
              {t(m.perfComparisonTitle)}
            </h2>
            {theoreticalBw != null && theoreticalBw > 0 ? (
              <span
                className="town-badge town-badge-neutral font-mono tabular-nums"
                data-perf-bw-ceiling=""
              >
                {t(m.perfCeilingBadge, {
                  bw: formatInteger(theoreticalBw, language),
                })}
              </span>
            ) : null}
            {decodeCeiling != null && decodeCeiling > 0 ? (
              <span className="town-badge town-badge-neutral font-mono tabular-nums">
                {t(m.perfDecodeCeilingBadge, {
                  tok: formatRate(decodeCeiling, language),
                })}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.perfComparisonSubtitle)}
          </p>
        </div>

        <div
          aria-label={t(m.perfWindowLabel)}
          className="inline-flex shrink-0 rounded-lg border border-border bg-muted/60 p-0.5 text-xs"
          role="group"
        >
          {(["7d", "30d"] as const).map((win) => (
            <button
              aria-pressed={windowRange === win}
              className={cn(
                "rounded-md px-2.5 py-1 font-medium transition-colors",
                "focus-visible:outline-none focus-visible:ring-2",
                "focus-visible:ring-ring motion-reduce:transition-none",
                windowRange === win
                  ? "bg-card text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-perf-window={win}
              key={win}
              onClick={() => setWindowRange(win)}
              type="button"
            >
              {win === "7d" ? t(m.perfWindow7d) : t(m.perfWindow30d)}
            </button>
          ))}
        </div>
      </div>

      {/* Legend */}
      <div className="mt-3 flex flex-wrap items-center gap-4 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="size-2 rounded-full"
            style={{ backgroundColor: "var(--telemetry-kv)" }}
          />
          {t(m.perfLegendPrefill)}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="size-2 rounded-full"
            style={{ backgroundColor: "var(--telemetry-weights)" }}
          />
          {t(m.perfLegendDecode)}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="mt-3 rounded-lg border border-dashed border-border/80 bg-muted/25 px-3 py-4 text-center text-xs text-muted-foreground">
          {t(m.perfEmpty)}
        </p>
      ) : (
        <div className="mt-3 divide-y divide-border/60">
          {rows.map((row) => {
            const prefillPct =
              row.prefillTokS > 0
                ? Math.min(
                    100,
                    Math.max(3, (row.prefillTokS / maxPrefill) * 100),
                  )
                : 0;
            const decodePct =
              row.decodeTokS > 0
                ? Math.min(100, Math.max(3, (row.decodeTokS / maxDecode) * 100))
                : 0;
            const ceilingMarkerPct =
              decodeCeiling != null && decodeCeiling > 0 && maxDecode > 0
                ? Math.min(100, (decodeCeiling / maxDecode) * 100)
                : null;

            return (
              <div
                className="py-2.5 first:pt-0 last:pb-0"
                data-perf-model-row={row.id}
                key={row.id}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-foreground">
                      {row.name}
                    </span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {row.engine}
                    </span>
                    {row.isWarmOnly ? (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {t(m.perfWarmMeasuredTag)}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] tabular-nums text-muted-foreground">
                    {row.requestCount > 0 ? (
                      <span>
                        {t(m.perfRequestsCount, {
                          count: formatInteger(row.requestCount, language),
                        })}
                      </span>
                    ) : null}
                    {row.decodeP50 != null && row.decodeP95 != null ? (
                      <span>
                        {t(m.perfDecodeP50P95, {
                          p50: formatRate(row.decodeP50, language),
                          p95: formatRate(row.decodeP95, language),
                        })}
                      </span>
                    ) : null}
                    {row.ttftP50 != null && row.ttftP95 != null ? (
                      <span>
                        {t(m.perfTtftP50P95, {
                          p50: formatMs(row.ttftP50, language),
                          p95: formatMs(row.ttftP95, language),
                        })}
                      </span>
                    ) : null}
                    {row.cacheHitPct != null && row.cacheHitPct > 0 ? (
                      <span>
                        {t(m.perfCacheHitPct, {
                          pct: formatInteger(row.cacheHitPct, language),
                        })}
                      </span>
                    ) : null}
                    {row.evictionCount > 0 ? (
                      <span className="town-badge town-badge-warning">
                        {t(m.perfEvictionsBadge, { count: row.evictionCount })}
                      </span>
                    ) : null}
                    {row.errorCount > 0 ? (
                      <span className="town-badge town-badge-danger">
                        {t(m.perfErrorsBadge, { count: row.errorCount })}
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* Grouped Prefill + Decode horizontal bars */}
                <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2 sm:gap-3">
                  {/* Prefill Bar */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] tabular-nums">
                      <span className="text-muted-foreground">
                        {t(m.waterfallPrefill)}
                      </span>
                      <span className="font-mono font-medium text-foreground">
                        {row.prefillTokS > 0
                          ? `${formatRate(row.prefillTokS, language)} ${t(m.tokPerSec)}`
                          : t(m.unavailableValue)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-full rounded-full transition-[width]",
                          "duration-200 motion-reduce:transition-none",
                        )}
                        style={{
                          backgroundColor: "var(--telemetry-kv)",
                          width: `${prefillPct}%`,
                        }}
                      />
                    </div>
                  </div>

                  {/* Decode Bar with Hardware BW Ceiling hairline */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] tabular-nums">
                      <span className="text-muted-foreground">
                        {t(m.waterfallDecode)}
                      </span>
                      <span className="font-mono font-medium text-foreground">
                        {row.decodeTokS > 0
                          ? `${formatRate(row.decodeTokS, language)} ${t(m.tokPerSec)}`
                          : t(m.unavailableValue)}
                      </span>
                    </div>
                    <div className="relative h-1.5 w-full rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-full rounded-full transition-[width]",
                          "duration-200 motion-reduce:transition-none",
                        )}
                        style={{
                          backgroundColor: "var(--telemetry-weights)",
                          width: `${decodePct}%`,
                        }}
                      />
                      {ceilingMarkerPct != null ? (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none absolute top-[-2px]",
                            "bottom-[-2px] w-px bg-foreground/55",
                          )}
                          style={{ left: `${ceilingMarkerPct}%` }}
                          title={t(m.perfDecodeCeilingBadge, {
                            tok: formatRate(decodeCeiling, language),
                          })}
                        />
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
