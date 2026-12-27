import {
  domAnimation,
  LazyMotion,
  m as motionElem,
  useReducedMotion,
} from "motion/react";
import { lazy, Suspense, useState } from "react";

import { StatusPill } from "@/components/ui/status-pill";
import type { HerdrCoreClient } from "@/features/herdr-core/api";
import { HerdrCoreCockpitCard } from "@/features/herdr-core/herdr-core-cockpit-card";
import { TelemetrySparkline } from "@/features/local-models/viz";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { Language } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { BenchmarkLeaderboardPanel } from "./benchmark-leaderboard-panel";
import { IncidentTimelineStrip } from "./incident-timeline-strip";
import { InferenceLedgerPanel } from "./inference-ledger-panel";
import { MemoryPoolPanel } from "./memory-pool-panel";
import { ModelPerfComparisonPanel } from "./model-perf-comparison-panel";
import { SiliconInspectorPanel } from "./silicon-inspector-panel";
import {
  formatInteger,
  formatMs,
  formatPercent,
  formatRate,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import type {
  SystemTelemetryBottleneck,
  SystemTelemetryHardware,
  SystemTelemetryHistorySample,
  SystemTelemetrySnapshot,
} from "./system-monitor-queries";

const LazyCockpitCheckupJumpChip = lazy(() =>
  import("@/features/local-models/health-checkup/checkup-global-surfaces").then(
    (mod) => ({ default: mod.CockpitCheckupJumpChip }),
  ),
);

function bottleneckTone(
  severity: SystemTelemetryBottleneck["severity"],
): string {
  switch (severity) {
    case "healthy":
      return "text-app-success";
    case "warning":
      return "text-app-warning";
    case "critical":
      return "text-app-danger";
    default:
      return "text-muted-foreground";
  }
}

export interface MagpieCockpitProps {
  readonly snapshot: SystemTelemetrySnapshot;
  readonly tenantId?: string;
  readonly computerId?: string;
  readonly isDesktopLocalComputer?: boolean;
  readonly teamHubApi?: TeamHubApi;
  readonly teamHubClient?: TeamHubClient;
  readonly herdrCoreClient?: HerdrCoreClient;
  readonly onOpenHerdrWorkbench?: (address?: string) => void;
}

export function MagpieCockpit({
  snapshot,
  tenantId,
  computerId,
  isDesktopLocalComputer = false,
  teamHubApi,
  teamHubClient,
  herdrCoreClient,
  onOpenHerdrWorkbench,
}: MagpieCockpitProps) {
  const { language, t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [verbose, setVerbose] = useState(true);

  const { hardware, inference } = snapshot;
  const { bandwidth } = hardware;

  function bottleneckLabel(kind: SystemTelemetryBottleneck["kind"]): string {
    switch (kind as string) {
      case "idle":
        return t(m.bottleneckIdle);
      case "healthy":
        return t(m.bottleneckHealthy);
      case "memory_bw_bound":
      case "memory_bandwidth":
      case "memory_bandwidth_bound":
        return t(m.bottleneckMemoryBwBound);
      case "kv_cache_bound":
      case "kv_cache":
        return t(m.bottleneckKvCacheBound);
      case "vram_pressure":
        return t(m.bottleneckVramPressure);
      case "thermal_throttled":
      case "thermal":
        return t(m.bottleneckThermalThrottled);
      case "prefill_compute_bound":
      case "prefill_compute":
      case "compute_bound":
        return t(m.bottleneckPrefillComputeBound);
      default:
        return String(kind ?? "");
    }
  }

  const decodeSubline =
    inference.bandwidth_efficiency_pct != null
      ? t(m.ceilingAndPrefill, {
          pct: formatInteger(inference.bandwidth_efficiency_pct, language),
          prefill: formatRate(inference.prefill_tok_s, language),
        })
      : t(m.prefillOnly, {
          prefill: formatRate(inference.prefill_tok_s, language),
        });

  const ttftSubline =
    inference.ttft_p50_ms != null
      ? inference.prefix_cache_hit_rate_pct != null
        ? t(m.ttftP50AndHit, {
            hit: formatPercent(inference.prefix_cache_hit_rate_pct, language),
            p50: formatMs(inference.ttft_p50_ms, language),
          })
        : t(m.ttftP50Only, { p50: formatMs(inference.ttft_p50_ms, language) })
      : t(m.ttftIdle);

  const batchSubline =
    inference.kv_cache_used_pct != null
      ? t(m.activeAndKv, {
          active: formatInteger(inference.active_requests_count, language),
          kv: formatPercent(inference.kv_cache_used_pct, language),
        })
      : t(m.activeOnly, {
          active: formatInteger(inference.active_requests_count, language),
        });

  const deferredCount = inference.requests_deferred ?? 0;
  const loadedModels = Array.isArray(inference.loaded_models)
    ? inference.loaded_models.filter(
        (model): model is NonNullable<typeof model> =>
          Boolean(model && typeof model === "object"),
      )
    : [];
  const stalledModel = loadedModels.find((model) => model.stalled === true);

  const history: readonly SystemTelemetryHistorySample[] = Array.isArray(
    snapshot.history,
  )
    ? snapshot.history.filter(
        (sample): sample is SystemTelemetryHistorySample =>
          Boolean(sample && typeof sample === "object"),
      )
    : [];
  const events = Array.isArray(snapshot.events)
    ? snapshot.events.filter((ev): ev is NonNullable<typeof ev> =>
        Boolean(ev && typeof ev === "object"),
      )
    : [];

  const decodeSeries = history.map((sample) => sample.decode_tok_s);
  const ttftSeries = history.map((sample) => sample.ttft_ms);
  const slotsSeries = history.map((sample) => sample.active_slots);
  const activeWeightsGb =
    hardware.memory.model_weights_bytes > 0
      ? hardware.memory.model_weights_bytes / 1e9
      : 0;
  const hasBandwidthSeries =
    activeWeightsGb > 0 && history.some((sample) => sample.decode_tok_s > 0);
  const bandwidthSeries = hasBandwidthSeries
    ? history.map((sample) => sample.decode_tok_s * activeWeightsGb)
    : history.map((sample) => sample.memory_used_pct);
  const bandwidthSeriesMax = hasBandwidthSeries
    ? (bandwidth.theoretical_gb_s ?? undefined)
    : 100;

  const powerSeries = history.map((sample) => sample.system_power_w);
  const tempSeries = history.map((sample) => sample.gpu_temp_c);
  const hasPowerSeries = powerSeries.filter((v) => v != null).length >= 2;
  const powerThermalSeries = hasPowerSeries ? powerSeries : tempSeries;

  const currentPowerW = hardware.power.package_w ?? hardware.power.gpu_w;
  const currentTempC =
    hardware.thermal.gpu_temp_c ?? hardware.thermal.soc_temp_c;
  const powerThermalReadout =
    currentPowerW != null && currentTempC != null
      ? t(m.powerThermalCompact, {
          power: currentPowerW.toFixed(1),
          temp: currentTempC.toFixed(0),
        })
      : currentPowerW != null
        ? t(m.powerOnlyCompact, { power: currentPowerW.toFixed(1) })
        : currentTempC != null
          ? t(m.tempOnlyCompact, { temp: currentTempC.toFixed(0) })
          : null;

  return (
    <LazyMotion features={domAnimation}>
      <div className="space-y-4" data-cockpit="magpie">
        {/* 1. Odometer Command Ribbon */}
        <section
          aria-label={t(m.ribbonRegion)}
          className="rounded-xl border border-border bg-card px-4 py-3 shadow-2xs"
        >
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between lg:gap-3 xl:gap-4">
            <div className="grid w-full min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 lg:flex-1 lg:grid-cols-5 lg:gap-3 xl:gap-4">
              {/* Decode Speed */}
              <div className="min-w-0">
                <div className="truncate text-[11px] font-medium text-muted-foreground">
                  {t(m.decodeSpeed)}
                </div>
                <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1 tabular-nums">
                  {reducedMotion ? (
                    <span className="text-xl font-semibold tracking-tight text-foreground">
                      {formatRate(inference.decode_tok_s, language)}
                    </span>
                  ) : (
                    <motionElem.span
                      animate={{ opacity: 1, y: 0 }}
                      className="text-xl font-semibold tracking-tight text-foreground"
                      initial={{ opacity: 0.72, y: -2 }}
                      key={Math.round(inference.decode_tok_s * 2)}
                      transition={{ duration: 0.16 }}
                    >
                      {formatRate(inference.decode_tok_s, language)}
                    </motionElem.span>
                  )}
                  <span className="text-xs text-muted-foreground">
                    {t(m.tokPerSec)}
                  </span>
                </div>
                <div className="truncate text-[11px] tabular-nums text-muted-foreground">
                  {decodeSubline}
                </div>
                <div className="mt-1.5">
                  <TelemetrySparkline
                    ariaLabel={t(m.sparklineDecodeAria)}
                    colorVar="var(--telemetry-weights)"
                    height={22}
                    testId="sparkline-decode"
                    values={decodeSeries}
                    width={80}
                  />
                </div>
              </div>

              {/* TTFT */}
              <div className="min-w-0">
                <div className="truncate text-[11px] font-medium text-muted-foreground">
                  {t(m.ttftTitle)}
                </div>
                <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1 tabular-nums">
                  <span className="text-xl font-semibold tracking-tight text-foreground">
                    {formatMs(inference.ttft_live_ms, language)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    / {formatMs(inference.ttft_p95_ms, language)}
                  </span>
                </div>
                <div className="truncate text-[11px] tabular-nums text-muted-foreground">
                  {ttftSubline}
                </div>
                <div className="mt-1.5">
                  <TelemetrySparkline
                    ariaLabel={t(m.sparklineTtftAria)}
                    colorVar="var(--telemetry-kv)"
                    height={22}
                    testId="sparkline-ttft"
                    values={ttftSeries}
                    width={80}
                  />
                </div>
              </div>

              {/* In-Flight Batch */}
              <div className="min-w-0">
                <div className="truncate text-[11px] font-medium text-muted-foreground">
                  {t(m.inFlightBatch)}
                </div>
                <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 tabular-nums">
                  <span className="text-xl font-semibold tracking-tight text-foreground">
                    {inference.active_slots}/{inference.total_slots}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t(m.slotsUnit)}
                  </span>
                  {inference.queued_requests_count > 0 ? (
                    <StatusPill tone="warning">
                      {t(m.queuedBadge, {
                        count: inference.queued_requests_count,
                      })}
                    </StatusPill>
                  ) : null}
                  {deferredCount > 0 ? (
                    <StatusPill tone="warning">
                      {t(m.deferredBadge, {
                        count: deferredCount,
                      })}
                    </StatusPill>
                  ) : null}
                  {stalledModel ? (
                    <StatusPill tone="danger">
                      {t(m.omlxStalledBadge)}
                    </StatusPill>
                  ) : null}
                </div>
                <div className="truncate text-[11px] tabular-nums text-muted-foreground">
                  {batchSubline}
                </div>
                <div className="mt-1.5">
                  <TelemetrySparkline
                    ariaLabel={t(m.sparklineSlotsAria)}
                    colorVar="var(--telemetry-compute)"
                    height={22}
                    maxValue={Math.max(1, inference.total_slots)}
                    testId="sparkline-slots"
                    values={slotsSeries}
                    width={80}
                  />
                </div>
              </div>

              {/* Effective Memory Bandwidth */}
              <BandwidthMetricTile
                bandwidth={bandwidth}
                language={language}
                sparklineMax={bandwidthSeriesMax}
                sparklineValues={bandwidthSeries}
              />

              {/* Session Odometer & Power/Thermal */}
              <div className="min-w-0">
                <div className="truncate text-[11px] font-medium text-muted-foreground">
                  {t(m.sessionOdometer)}
                </div>
                <div
                  className="mt-0.5 flex flex-wrap items-baseline gap-x-1 tabular-nums"
                  data-session-odometer-value=""
                >
                  <span className="text-xl font-semibold tracking-tight text-foreground">
                    {formatInteger(inference.total_tokens_session, language)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t(m.tokensUnit)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums">
                  <span
                    className={cn(
                      "font-medium",
                      bottleneckTone(inference.bottleneck.severity),
                    )}
                    data-bottleneck-kind={inference.bottleneck.kind}
                  >
                    {bottleneckLabel(inference.bottleneck.kind)}
                  </span>
                  {powerThermalReadout ? (
                    <span className="font-mono text-muted-foreground">
                      {powerThermalReadout}
                    </span>
                  ) : null}
                  {tenantId &&
                  computerId &&
                  inference.bottleneck.kind !== "idle" &&
                  inference.bottleneck.severity !== "healthy" ? (
                    <Suspense fallback={null}>
                      <LazyCockpitCheckupJumpChip
                        computerId={computerId}
                        severity={inference.bottleneck.severity}
                        tenantId={tenantId}
                      />
                    </Suspense>
                  ) : null}
                </div>
                <div className="mt-1.5">
                  <TelemetrySparkline
                    ariaLabel={t(m.sparklinePowerThermalAria)}
                    colorVar={
                      hardware.thermal.throttling
                        ? "var(--telemetry-warn)"
                        : "var(--telemetry-apps)"
                    }
                    height={22}
                    testId="sparkline-power-thermal"
                    values={powerThermalSeries}
                    width={80}
                  />
                </div>
              </div>
            </div>

            {/* Compact / Verbose Switch */}
            <div className="flex shrink-0 items-center gap-2">
              <div
                aria-label={t(m.densityLabel)}
                className="inline-flex rounded-lg border border-border bg-muted/60 p-0.5 text-xs"
                role="group"
              >
                <button
                  aria-pressed={!verbose}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                    !verbose
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setVerbose(false)}
                  type="button"
                >
                  {t(m.densityCompact)}
                </button>
                <button
                  aria-pressed={verbose}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                    verbose
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setVerbose(true)}
                  type="button"
                >
                  {t(m.densityVerbose)}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* 2. Tactile Memory Pool Ribbon */}
        <MemoryPoolPanel hardware={hardware} inference={inference} />

        {/* 2b. Collapsible Lifecycle & Incident Event Timeline Strip */}
        <IncidentTimelineStrip events={events} />

        {/* 3. Asymmetric Operational Ledger (7/5 Split) */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <InferenceLedgerPanel inference={inference} />
          <SiliconInspectorPanel
            hardware={hardware}
            inference={inference}
            verbose={verbose}
          />
        </div>

        {/* 3b. Prefill vs Decode Model Comparison & 7d/30d Local Perf Rollup */}
        {teamHubClient && tenantId && computerId ? (
          <ModelPerfComparisonPanel
            client={teamHubClient}
            computerId={computerId}
            hardware={hardware}
            inference={inference}
            tenantId={tenantId}
          />
        ) : null}

        {/* 3c. 4-Axis Local Benchmark Suite & Silicon Hardware Leaderboard */}
        {teamHubClient && tenantId && computerId ? (
          <BenchmarkLeaderboardPanel
            client={teamHubClient}
            computerId={computerId}
            hardware={hardware}
            inference={inference}
            tenantId={tenantId}
          />
        ) : null}

        {/* 4. herdr-core Live Terminals & Agent Attention Telemetry */}
        {computerId ? (
          <HerdrCoreCockpitCard
            client={herdrCoreClient}
            computerId={computerId}
            density={verbose ? "verbose" : "compact"}
            isDesktopLocalComputer={isDesktopLocalComputer}
            onOpenWorkbench={
              onOpenHerdrWorkbench ? () => onOpenHerdrWorkbench() : undefined
            }
            onSelectTerminal={
              onOpenHerdrWorkbench
                ? (address) => onOpenHerdrWorkbench(address)
                : undefined
            }
            teamHubApi={teamHubApi}
          />
        ) : null}
      </div>
    </LazyMotion>
  );
}

function BandwidthMetricTile({
  bandwidth,
  language,
  sparklineMax,
  sparklineValues,
}: {
  readonly bandwidth: SystemTelemetryHardware["bandwidth"];
  readonly language: Language;
  readonly sparklineValues: readonly (number | null | undefined)[];
  readonly sparklineMax?: number;
}) {
  const { t } = useTranslation();
  const hasEffectiveBandwidth =
    bandwidth.source === "estimated" && bandwidth.effective_decode_gb_s != null;
  const hasTheoreticalBandwidth =
    bandwidth.theoretical_gb_s != null && bandwidth.theoretical_gb_s > 0;

  return (
    <div className="min-w-0">
      <div
        className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[11px] font-medium text-muted-foreground"
        data-bandwidth-label=""
      >
        <span className="whitespace-nowrap">{t(m.memoryBandwidth)}</span>
        {hasEffectiveBandwidth ? (
          <span
            className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
            data-bandwidth-estimated=""
          >
            {t(m.bandwidthEstimatedBadge)}
          </span>
        ) : hasTheoreticalBandwidth ? (
          <span
            className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
            data-bandwidth-spec=""
          >
            {t(m.bandwidthSpecBadge)}
          </span>
        ) : null}
      </div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1 tabular-nums">
        <span className="text-xl font-semibold tracking-tight text-foreground">
          {hasEffectiveBandwidth
            ? formatInteger(bandwidth.effective_decode_gb_s, language)
            : t(m.unavailableValue)}
        </span>
        {hasTheoreticalBandwidth ? (
          <span className="text-xs text-muted-foreground">
            / {formatInteger(bandwidth.theoretical_gb_s, language)} GB/s
          </span>
        ) : null}
      </div>
      <div className="truncate text-[11px] tabular-nums text-muted-foreground">
        {hasEffectiveBandwidth &&
        hasTheoreticalBandwidth &&
        bandwidth.utilization_pct != null
          ? t(m.bandwidthEstimatedNote, {
              pct: formatInteger(bandwidth.utilization_pct, language),
            })
          : hasTheoreticalBandwidth
            ? t(m.bandwidthIdleNote, {
                peak: formatInteger(bandwidth.theoretical_gb_s, language),
              })
            : t(m.bandwidthUnavailable)}
      </div>
      <div className="mt-1.5">
        <TelemetrySparkline
          ariaLabel={t(m.sparklineBandwidthAria)}
          colorVar="var(--telemetry-wired)"
          height={22}
          maxValue={sparklineMax}
          testId="sparkline-bandwidth"
          values={sparklineValues}
          width={80}
        />
      </div>
    </div>
  );
}
