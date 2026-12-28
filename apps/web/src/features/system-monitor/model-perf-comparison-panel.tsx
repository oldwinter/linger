import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { Language, Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  asNonEmptyString,
  asRecord,
  asString,
  finiteNumber,
  formatInteger,
  formatMs,
  formatRate,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import {
  localPerfRollupQueryOptions,
  type LocalModelPerfRollup,
  type SystemTelemetryHardware,
  type SystemTelemetryInference,
} from "./system-monitor-queries";

type PerfExecutionTier = "local" | "proxy";

const KNOWN_LOCAL_ENGINES = new Set([
  "coreml",
  "gguf",
  "llama-server",
  "llama.cpp",
  "llama_cpp",
  "llamacpp",
  "lmstudio",
  "local-llm",
  "local_llm",
  "mlx",
  "mlx-lm",
  "ollama",
  "omlx",
  "pi-local",
  "polystrata",
  "vllm",
]);

const GENERIC_PROXY_ENGINES = new Set([
  "",
  "api",
  "cloud",
  "gateway",
  "local",
  "proxy",
  "remote",
]);

const LOCAL_ENGINE_DISPLAY: Readonly<Record<string, string>> = {
  "llama-server": "llama.cpp",
  "llama.cpp": "llama.cpp",
  llama_cpp: "llama.cpp",
  llamacpp: "llama.cpp",
  lmstudio: "LM Studio",
  mlx: "MLX",
  "mlx-lm": "MLX",
  ollama: "Ollama",
  omlx: "oMLX",
  polystrata: "Polystrata",
  vllm: "vLLM",
};

const PERF_TAG_BADGE_CLASS =
  "shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground";

function normalizeEngineToken(engine: string | null | undefined): string {
  return typeof engine === "string" ? engine.trim().toLowerCase() : "";
}

function isKnownLocalEngine(engine: string | null | undefined): boolean {
  return KNOWN_LOCAL_ENGINES.has(normalizeEngineToken(engine));
}

function formatPerfEngineBadge(row: ComparisonModelRow, t: Translate): string {
  const rawEngine = asString(row.engine).trim();
  const normalized = normalizeEngineToken(rawEngine);
  if (row.executionTier === "local") {
    if (Object.hasOwn(LOCAL_ENGINE_DISPLAY, normalized)) {
      return LOCAL_ENGINE_DISPLAY[normalized]!;
    }
    if (normalized && normalized !== "local") {
      return rawEngine;
    }
    return t(m.perfLocalBadge);
  }
  if (GENERIC_PROXY_ENGINES.has(normalized)) {
    return t(m.perfCloudProxyBadge);
  }
  return t(m.perfCloudProviderBadge, { provider: rawEngine });
}

interface ComparisonModelRow {
  readonly id: string;
  readonly name: string;
  readonly engine: string;
  readonly executionTier: PerfExecutionTier;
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
  readonly hardware: SystemTelemetryHardware | null | undefined;
  readonly inference: SystemTelemetryInference | null | undefined;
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

  const loadedModelsInput = inference?.loaded_models;
  const rows = useMemo<readonly ComparisonModelRow[]>(() => {
    const byId = new Map<string, ComparisonModelRow>();
    const loadedModels = Array.isArray(loadedModelsInput)
      ? loadedModelsInput.filter(
          (model): model is NonNullable<typeof model> =>
            asRecord(model) !== null &&
            typeof model.id === "string" &&
            model.id.length > 0,
        )
      : [];
    const loadedById = new Map(loadedModels.map((model) => [model.id, model]));
    const rollupModels: readonly LocalModelPerfRollup[] = Array.isArray(
      rollupQuery.data?.models,
    )
      ? rollupQuery.data.models.filter(
          (item): item is LocalModelPerfRollup =>
            asRecord(item) !== null &&
            typeof item.model_id === "string" &&
            item.model_id.length > 0,
        )
      : [];

    for (const item of rollupModels) {
      const decode =
        finiteNumber(item.decode_tok_s_p50) ??
        finiteNumber(item.decode_tok_s_avg) ??
        0;
      const prefill =
        finiteNumber(item.prefill_tok_s_p50) ??
        finiteNumber(item.prefill_tok_s_avg) ??
        0;
      const promptTokens = finiteNumber(item.prompt_tokens) ?? 0;
      const cachedTokens = finiteNumber(item.cached_tokens) ?? 0;
      const cacheHitPct =
        promptTokens > 0
          ? Math.round((cachedTokens / promptTokens) * 1000) / 10
          : null;
      const loadedMatch = loadedById.get(item.model_id);
      const itemEngine = asString(item.engine);
      const loadedEngine = asString(loadedMatch?.engine);
      const loadedName = asNonEmptyString(loadedMatch?.name);
      const isLocal = Boolean(loadedMatch) || isKnownLocalEngine(itemEngine);
      const resolvedEngine =
        isLocal &&
        loadedEngine &&
        (!itemEngine || normalizeEngineToken(itemEngine) === "local")
          ? loadedEngine
          : itemEngine;
      byId.set(item.model_id, {
        id: item.model_id,
        name: loadedName ?? item.model_id,
        engine: resolvedEngine,
        executionTier: isLocal ? "local" : "proxy",
        prefillTokS: prefill,
        decodeTokS: decode,
        requestCount: finiteNumber(item.request_count) ?? 0,
        decodeP50: finiteNumber(item.decode_tok_s_p50),
        decodeP95: finiteNumber(item.decode_tok_s_p95),
        ttftP50: finiteNumber(item.ttft_ms_p50),
        ttftP95: finiteNumber(item.ttft_ms_p95),
        cacheHitPct,
        evictionCount: finiteNumber(item.eviction_count) ?? 0,
        errorCount: finiteNumber(item.error_count) ?? 0,
        isWarmOnly: false,
      });
    }

    for (const model of loadedModels) {
      const modelEngine = asString(model.engine);
      const modelName = asNonEmptyString(model.name);
      const warmDecode =
        finiteNumber(model.avg_generation_tps) ??
        finiteNumber(model.warm_decode_tok_s) ??
        0;
      const warmPrefill =
        finiteNumber(model.avg_prefill_tps) ??
        finiteNumber(model.warm_prefill_tok_s) ??
        0;
      const existing = byId.get(model.id);
      if (existing) {
        byId.set(model.id, {
          ...existing,
          engine:
            modelEngine &&
            (!existing.engine ||
              normalizeEngineToken(existing.engine) === "local")
              ? modelEngine
              : existing.engine,
          executionTier: "local",
          name: modelName ?? existing.name,
          decodeTokS:
            existing.decodeTokS > 0 ? existing.decodeTokS : warmDecode,
          prefillTokS:
            existing.prefillTokS > 0 ? existing.prefillTokS : warmPrefill,
        });
      } else if (warmDecode > 0 || warmPrefill > 0) {
        byId.set(model.id, {
          id: model.id,
          name: modelName ?? model.id,
          engine: modelEngine,
          executionTier: "local",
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
        asString(a.name).localeCompare(asString(b.name)),
    );
  }, [loadedModelsInput, rollupQuery.data?.models]);

  const localRows = useMemo(
    () => rows.filter((row) => row.executionTier === "local"),
    [rows],
  );
  const proxyRows = useMemo(
    () => rows.filter((row) => row.executionTier === "proxy"),
    [rows],
  );

  const decodeCeiling = finiteNumber(
    inference?.theoretical_decode_ceiling_tok_s,
  );
  const theoreticalBw = finiteNumber(hardware?.bandwidth?.theoretical_gb_s);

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
        <div className="mt-3 space-y-4">
          {localRows.length > 0 ? (
            <PerfModelRowList
              decodeCeiling={decodeCeiling}
              language={language}
              rows={localRows}
              t={t}
              tier="local"
            />
          ) : (
            <p
              className="rounded-lg border border-dashed border-border/80 bg-muted/25 px-3 py-3 text-center text-xs text-muted-foreground"
              data-perf-local-empty=""
            >
              {t(m.perfLocalEmptyWithProxy)}
            </p>
          )}

          {proxyRows.length > 0 ? (
            <div
              className="border-t border-border/70 pt-3"
              data-perf-proxy-section=""
            >
              <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-medium text-foreground">
                  {t(m.perfCloudProxySectionTitle)}
                </h3>
                <p className="text-[11px] text-muted-foreground">
                  {t(m.perfCloudProxySectionSubtitle)}
                </p>
              </div>
              <PerfModelRowList
                decodeCeiling={null}
                language={language}
                rows={proxyRows}
                t={t}
                tier="proxy"
              />
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function PerfModelRowList({
  decodeCeiling,
  language,
  rows,
  t,
  tier,
}: {
  readonly decodeCeiling: number | null;
  readonly language: Language;
  readonly rows: readonly ComparisonModelRow[];
  readonly t: Translate;
  readonly tier: PerfExecutionTier;
}) {
  const maxPrefill =
    rows.reduce((acc, row) => Math.max(acc, row.prefillTokS), 0) || 1;
  const maxDecode = Math.max(
    decodeCeiling ?? 0,
    rows.reduce((acc, row) => Math.max(acc, row.decodeTokS), 0),
    1,
  );

  return (
    <div className="divide-y divide-border/60" data-perf-tier={tier}>
      {rows.map((row) => {
        const prefillPct =
          row.prefillTokS > 0
            ? Math.min(100, Math.max(3, (row.prefillTokS / maxPrefill) * 100))
            : 0;
        const decodePct =
          row.decodeTokS > 0
            ? Math.min(100, Math.max(3, (row.decodeTokS / maxDecode) * 100))
            : 0;
        const ceilingMarkerPct =
          decodeCeiling != null && decodeCeiling > 0 && maxDecode > 0
            ? Math.min(100, (decodeCeiling / maxDecode) * 100)
            : null;
        const badgeText = formatPerfEngineBadge(row, t);

        return (
          <div
            className="py-2.5 first:pt-0 last:pb-0"
            data-perf-model-row={row.id}
            data-perf-model-tier={row.executionTier}
            key={row.id}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-xs font-medium text-foreground">
                  {row.name}
                </span>
                <span
                  className={PERF_TAG_BADGE_CLASS}
                  data-perf-engine-badge=""
                >
                  {badgeText}
                </span>
                {row.isWarmOnly ? (
                  <span className={PERF_TAG_BADGE_CLASS}>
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

              {/* Decode Bar with optional local Hardware BW Ceiling hairline */}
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
                      data-perf-ceiling-marker=""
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
  );
}
