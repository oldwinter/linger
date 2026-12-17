import { Timer01Icon } from "@hugeicons/core-free-icons";
import {
  AnimatePresence,
  m as motionElem,
  useReducedMotion,
} from "motion/react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { Language, Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  clampPct,
  formatDurationCompact,
  formatGiB,
  formatInteger,
  formatRate,
  formatTokenCapacity,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import type {
  SystemTelemetryHardware,
  SystemTelemetryInference,
  SystemTelemetryLoadedModel,
  SystemTelemetryThermal,
} from "./system-monitor-queries";

function thresholdBarColor(
  pct: number,
  dangerAt = 90,
  warnAt = 75,
  inverted = false,
): string {
  if (inverted) {
    if (pct <= 100 - dangerAt) return "var(--telemetry-bad)";
    if (pct <= 100 - warnAt) return "var(--telemetry-warn)";
    return "var(--telemetry-ok)";
  }
  if (pct >= dangerAt) return "var(--telemetry-bad)";
  if (pct >= warnAt) return "var(--telemetry-warn)";
  return "var(--telemetry-ok)";
}

interface MeterSpec {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly pct: number | null;
  readonly warnAt: number;
  readonly dangerAt: number;
  readonly inverted?: boolean;
}

function thermalStateTone(
  state: SystemTelemetryThermal["state"],
): "danger" | "neutral" | "success" | "warning" {
  switch (state) {
    case "nominal":
      return "success";
    case "fair":
      return "warning";
    case "serious":
    case "critical":
      return "danger";
    default:
      return "neutral";
  }
}

function buildMeters(
  hardware: SystemTelemetryHardware,
  language: Language,
  t: Translate,
): MeterSpec[] {
  const gpuLabel =
    hardware.gpu.freq_mhz != null
      ? t(m.meterGpuLoadFreq, {
          mhz: formatInteger(hardware.gpu.freq_mhz, language),
        })
      : hardware.gpu_core_count != null && hardware.gpu_core_count > 0
        ? t(m.meterGpuLoadCores, {
            cores: formatInteger(hardware.gpu_core_count, language),
          })
        : t(m.meterGpuLoad);

  const cpuLabel =
    hardware.cpu.total_cores > 0
      ? hardware.cpu.logical_threads != null &&
        hardware.cpu.logical_threads > hardware.cpu.total_cores
        ? t(m.meterCpuLoadCoresThreads, {
            cores: formatInteger(hardware.cpu.total_cores, language),
            threads: formatInteger(hardware.cpu.logical_threads, language),
          })
        : t(m.meterCpuLoad, {
            cores: formatInteger(hardware.cpu.total_cores, language),
          })
      : t(m.meterCpuLoadSimple);

  const hasPackagePower = hardware.power.package_w != null;
  const hasGpuPower = !hasPackagePower && hardware.power.gpu_w != null;
  const activePowerW = hasPackagePower
    ? hardware.power.package_w
    : hasGpuPower
      ? hardware.power.gpu_w
      : null;

  const powerLabel = hasGpuPower ? t(m.meterGpuPower) : t(m.meterPackagePower);

  const powerValue =
    activePowerW != null
      ? hardware.power.limit_w != null && hardware.power.limit_w > 0
        ? `${activePowerW.toFixed(1)} / ${Math.round(hardware.power.limit_w)} W`
        : `${activePowerW.toFixed(1)} W`
      : t(m.sensorUnavailable);

  const powerPct =
    activePowerW != null &&
    hardware.power.limit_w != null &&
    hardware.power.limit_w > 0
      ? clampPct((activePowerW / hardware.power.limit_w) * 100)
      : null;

  const activeTempC =
    hardware.thermal.gpu_temp_c ?? hardware.thermal.soc_temp_c ?? null;
  const throttleCapC = hardware.thermal.throttle_temp_c ?? 100;

  const thermalMeter: MeterSpec =
    activeTempC != null
      ? {
          id: "thermal",
          label: t(m.meterThermal),
          value:
            hardware.thermal.throttle_temp_c != null
              ? `${Math.round(activeTempC)}°C / ${Math.round(hardware.thermal.throttle_temp_c)}°C`
              : `${Math.round(activeTempC)}°C`,
          pct: clampPct((activeTempC / Math.max(1, throttleCapC)) * 100),
          warnAt: 82,
          dangerAt: 95,
        }
      : hardware.thermal.cpu_speed_limit_pct != null
        ? {
            id: "thermal",
            label: t(m.meterThermalSpeedLimit),
            value: `${Math.round(hardware.thermal.cpu_speed_limit_pct)}%`,
            pct: clampPct(hardware.thermal.cpu_speed_limit_pct),
            warnAt: 15,
            dangerAt: 35,
            inverted: true,
          }
        : {
            id: "thermal",
            label: t(m.meterThermal),
            value: t(m.sensorUnavailable),
            pct: null,
            warnAt: 82,
            dangerAt: 95,
          };

  return [
    {
      id: "gpu",
      label: gpuLabel,
      value:
        hardware.gpu.util_pct != null
          ? `${Math.round(hardware.gpu.util_pct)}%`
          : t(m.sensorUnavailable),
      pct:
        hardware.gpu.util_pct != null ? clampPct(hardware.gpu.util_pct) : null,
      warnAt: 85,
      dangerAt: 97,
    },
    {
      id: "cpu",
      label: cpuLabel,
      value:
        hardware.cpu.load_pct != null
          ? `${Math.round(hardware.cpu.load_pct)}%`
          : t(m.sensorUnavailable),
      pct:
        hardware.cpu.load_pct != null ? clampPct(hardware.cpu.load_pct) : null,
      warnAt: 70,
      dangerAt: 90,
    },
    {
      id: "power",
      label: powerLabel,
      value: powerValue,
      pct: powerPct,
      warnAt: 80,
      dangerAt: 94,
    },
    thermalMeter,
  ];
}

export function SiliconInspectorPanel({
  hardware,
  inference,
  verbose,
}: {
  readonly hardware: SystemTelemetryHardware;
  readonly inference: SystemTelemetryInference;
  readonly verbose: boolean;
}) {
  const { language, t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const meters = buildMeters(hardware, language, t);

  const thermalLabel =
    hardware.thermal.state === "nominal"
      ? t(m.thermalNominal)
      : hardware.thermal.state === "fair"
        ? t(m.thermalFair)
        : hardware.thermal.state === "serious"
          ? t(m.thermalSerious)
          : hardware.thermal.state === "critical"
            ? t(m.thermalCritical)
            : t(m.thermalUnknown);

  return (
    <section
      aria-label={t(m.inspectorRegion)}
      className="space-y-3 rounded-xl border border-border bg-card p-4 lg:col-span-5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">
            {t(m.inspectorTitle)}
          </h2>
          <p className="truncate text-xs text-muted-foreground">
            {hardware.chip_name} · {hardware.os_label}
          </p>
        </div>
        {hardware.thermal.throttling ? (
          <StatusPill tone="danger">{t(m.thermalThrottled)}</StatusPill>
        ) : (
          <StatusPill tone={thermalStateTone(hardware.thermal.state)}>
            {thermalLabel}
          </StatusPill>
        )}
      </div>

      <ThresholdMetersCard meters={meters} />

      <AnimatePresence initial={false}>
        {verbose ? (
          <motionElem.div
            animate={{ opacity: 1, y: 0 }}
            className="space-y-3"
            data-verbose-inspector=""
            exit={{ opacity: 0, y: -3 }}
            initial={
              reducedMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: -3 }
            }
            transition={{ duration: reducedMotion ? 0 : 0.16 }}
          >
            <VerboseHardwareDetails
              hardware={hardware}
              inference={inference}
              language={language}
            />
          </motionElem.div>
        ) : null}
      </AnimatePresence>
    </section>
  );
}

function ThresholdMetersCard({
  meters,
}: {
  readonly meters: readonly MeterSpec[];
}) {
  return (
    <div className="space-y-2.5 rounded-xl border border-border bg-background/60 p-3 text-xs tabular-nums">
      {meters.map((meter) => (
        <div key={meter.id}>
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-muted-foreground">
              {meter.label}
            </span>
            <span
              className={cn(
                "shrink-0 font-mono font-medium",
                meter.pct == null ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {meter.value}
            </span>
          </div>
          <div
            aria-hidden={meter.pct == null ? true : undefined}
            aria-label={meter.pct != null ? meter.label : undefined}
            aria-valuemax={meter.pct != null ? 100 : undefined}
            aria-valuemin={meter.pct != null ? 0 : undefined}
            aria-valuenow={
              meter.pct != null ? Math.round(clampPct(meter.pct)) : undefined
            }
            className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted"
            role={meter.pct != null ? "progressbar" : undefined}
          >
            {meter.pct != null ? (
              <div
                className="h-full rounded-full transition-colors duration-200 motion-reduce:transition-none"
                style={{
                  width: `${clampPct(meter.pct)}%`,
                  backgroundColor: thresholdBarColor(
                    meter.pct,
                    meter.dangerAt,
                    meter.warnAt,
                    meter.inverted,
                  ),
                }}
              />
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function VerboseHardwareDetails({
  hardware,
  inference,
  language,
}: {
  readonly hardware: SystemTelemetryHardware;
  readonly inference: SystemTelemetryInference;
  readonly language: Language;
}) {
  const { t } = useTranslation();

  const powerParts: string[] = [];
  if (hardware.power.gpu_w != null) {
    powerParts.push(`GPU ${hardware.power.gpu_w.toFixed(1)}W`);
  }
  if (hardware.power.cpu_w != null) {
    powerParts.push(`CPU ${hardware.power.cpu_w.toFixed(1)}W`);
  }
  if (hardware.power.ane_w != null) {
    powerParts.push(`ANE ${hardware.power.ane_w.toFixed(1)}W`);
  }

  const gpuDetailParts: string[] = [];
  if (hardware.gpu.renderer_pct != null && hardware.gpu.tiler_pct != null) {
    gpuDetailParts.push(
      t(m.gpuRendererTiler, {
        renderer: Math.round(hardware.gpu.renderer_pct),
        tiler: Math.round(hardware.gpu.tiler_pct),
      }),
    );
  }
  if (hardware.gpu.ane_util_pct != null) {
    gpuDetailParts.push(
      t(m.aneUtilNote, { pct: Math.round(hardware.gpu.ane_util_pct) }),
    );
  } else if (hardware.ane_cores != null && hardware.ane_cores > 0) {
    gpuDetailParts.push(t(m.aneCoresNote, { cores: hardware.ane_cores }));
  }

  const diskParts: string[] = [];
  if (hardware.disk.free_bytes != null) {
    diskParts.push(
      t(m.diskFreeSummary, {
        free: formatGiB(hardware.disk.free_bytes, language),
      }),
    );
  }
  if (hardware.disk.model_cache_bytes != null) {
    diskParts.push(
      t(m.diskModelCacheSummary, {
        cache: formatGiB(hardware.disk.model_cache_bytes, language),
      }),
    );
  }

  const coolingSummary =
    hardware.thermal.fan_rpm != null
      ? hardware.thermal.fan_max_rpm != null
        ? t(m.coolingFanRpm, {
            max: formatInteger(hardware.thermal.fan_max_rpm, language),
            rpm: formatInteger(hardware.thermal.fan_rpm, language),
          })
        : t(m.coolingFanRpmOnly, {
            rpm: formatInteger(hardware.thermal.fan_rpm, language),
          })
      : hardware.thermal.fan_pct != null
        ? t(m.coolingFanPct, { pct: Math.round(hardware.thermal.fan_pct) })
        : t(m.coolingPassive);

  const cpuClusters = Array.isArray(hardware.cpu?.clusters)
    ? hardware.cpu.clusters.filter(
        (cluster): cluster is NonNullable<typeof cluster> =>
          Boolean(cluster && typeof cluster === "object"),
      )
    : [];
  const cpuLoadAvg = Array.isArray(hardware.cpu?.load_avg)
    ? hardware.cpu.load_avg.filter(
        (value): value is number =>
          typeof value === "number" && Number.isFinite(value),
      )
    : [];
  const loadedModels = Array.isArray(inference?.loaded_models)
    ? inference.loaded_models.filter(
        (model): model is SystemTelemetryLoadedModel =>
          Boolean(model && typeof model === "object"),
      )
    : [];

  return (
    <>
      {cpuClusters.length > 0 ? (
        <div className="rounded-xl border border-border bg-background/60 p-3">
          <div className="mb-2 flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">
              {t(m.cpuClustersTitle)}
            </span>
            {cpuLoadAvg.length === 3 ? (
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {t(m.cpuLoadAvg, {
                  values: cpuLoadAvg
                    .map((value) => value.toFixed(2))
                    .join(" · "),
                })}
              </span>
            ) : null}
          </div>
          <div className="space-y-1.5">
            {cpuClusters.map((cluster) => (
              <div
                className="grid grid-cols-[1fr_4.5rem_3rem] items-center gap-2 text-[11px] tabular-nums"
                key={cluster.id}
              >
                <span className="truncate text-muted-foreground">
                  {t(m.cpuClusterCores, {
                    cores: cluster.cores,
                    name: cluster.name,
                  })}
                </span>
                <span className="font-mono text-right text-muted-foreground">
                  {cluster.freq_ghz != null
                    ? `${cluster.freq_ghz.toFixed(2)} GHz`
                    : t(m.unavailableValue)}
                </span>
                <span className="font-mono text-right font-semibold text-foreground">
                  {cluster.load_pct != null
                    ? `${Math.round(cluster.load_pct)}%`
                    : t(m.unavailableValue)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2 text-[11px] tabular-nums">
        <div className="min-w-0 rounded-lg border border-border bg-background/60 p-2.5">
          <div className="text-muted-foreground">{t(m.powerDomainsTitle)}</div>
          <div
            className={cn(
              "mt-1 break-words font-medium",
              powerParts.length > 0
                ? "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {powerParts.length > 0
              ? powerParts.join(" · ")
              : t(m.sensorUnavailableRootless)}
          </div>
        </div>

        <div className="min-w-0 rounded-lg border border-border bg-background/60 p-2.5">
          <div className="text-muted-foreground">{t(m.gpuDetailTitle)}</div>
          <div
            className={cn(
              "mt-1 break-words font-medium",
              gpuDetailParts.length > 0
                ? "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {gpuDetailParts.length > 0
              ? gpuDetailParts.join(" · ")
              : t(m.sensorUnavailable)}
          </div>
        </div>

        <div className="min-w-0 rounded-lg border border-border bg-background/60 p-2.5">
          <div className="text-muted-foreground">{t(m.diskCacheTitle)}</div>
          <div
            className={cn(
              "mt-1 break-words font-medium",
              diskParts.length > 0
                ? "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {diskParts.length > 0
              ? diskParts.join(" · ")
              : t(m.sensorUnavailable)}
          </div>
        </div>

        <div className="min-w-0 rounded-lg border border-border bg-background/60 p-2.5">
          <div className="text-muted-foreground">{t(m.coolingTitle)}</div>
          <div
            className={cn(
              "mt-1 break-words font-medium",
              hardware.thermal.fan_rpm != null ||
                hardware.thermal.fan_pct != null
                ? "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {coolingSummary}
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-background/60 p-3">
        <div className="mb-2 text-xs font-medium text-foreground">
          {t(m.loadedModelsTitle)}
        </div>
        {loadedModels.length > 0 ? (
          <div className="space-y-2.5">
            {loadedModels.map((model) => (
              <LoadedModelRuntimeCard
                key={model.id}
                language={language}
                model={model}
              />
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            {t(m.noLoadedModels)}
          </p>
        )}
      </div>
    </>
  );
}

function hasOmlxTelemetry(model: SystemTelemetryLoadedModel): boolean {
  return (
    model.engine === "omlx" ||
    model.hot_cache_used_bytes != null ||
    model.paged_ssd_cache_used_bytes != null ||
    model.cache_efficiency != null ||
    model.ane_prefill_available != null ||
    model.custom_kernels_total != null ||
    model.waiting_requests != null ||
    model.prefilling_requests != null ||
    model.generating_requests != null ||
    model.stalled != null ||
    model.memory_guard_mode != null
  );
}

function pressureLevelTone(
  level: string | null | undefined,
): "danger" | "neutral" | "warning" {
  const normalized = (level ?? "").toLowerCase();
  if (normalized === "critical" || normalized === "high") return "danger";
  if (normalized === "warning" || normalized === "warn") return "warning";
  return "neutral";
}

function LoadedModelRuntimeCard({
  language,
  model,
}: {
  readonly language: Language;
  readonly model: SystemTelemetryLoadedModel;
}) {
  const { t } = useTranslation();
  const showOmlx = hasOmlxTelemetry(model);
  const trainedCtx = model.trained_context_tokens ?? 0;
  const activeCtx = model.context_window ?? 0;
  const ctxRatioPct =
    trainedCtx > 0 && activeCtx > 0
      ? clampPct((activeCtx / trainedCtx) * 100)
      : null;
  const kvRatioPct =
    model.kv_cache_usage_ratio != null &&
    Number.isFinite(model.kv_cache_usage_ratio)
      ? Math.round(clampPct(model.kv_cache_usage_ratio * 100))
      : null;
  const deferredCount = model.requests_deferred ?? 0;

  const hotUsed = model.hot_cache_used_bytes ?? null;
  const hotMax = model.hot_cache_max_bytes ?? null;
  const hotPct =
    hotUsed != null && hotMax != null && hotMax > 0
      ? clampPct((hotUsed / hotMax) * 100)
      : null;

  const ssdUsed = model.paged_ssd_cache_used_bytes ?? null;
  const ssdMax = model.paged_ssd_cache_max_bytes ?? null;
  const ssdPct =
    ssdUsed != null && ssdMax != null && ssdMax > 0
      ? clampPct((ssdUsed / ssdMax) * 100)
      : null;

  const cacheHitPct =
    model.cache_efficiency != null && Number.isFinite(model.cache_efficiency)
      ? Math.round(
          clampPct(
            model.cache_efficiency <= 1
              ? model.cache_efficiency * 100
              : model.cache_efficiency,
          ),
        )
      : null;

  const hasQueueStages =
    model.waiting_requests != null ||
    model.prefilling_requests != null ||
    model.generating_requests != null;

  const hasThroughput =
    (model.avg_prefill_tps != null && model.avg_prefill_tps > 0) ||
    (model.avg_generation_tps != null && model.avg_generation_tps > 0);

  const hasCustomKernels =
    model.custom_kernels_total != null && model.custom_kernels_total > 0;

  return (
    <div
      className="space-y-2 rounded-lg border border-border/70 bg-card/60 p-2.5 text-[11px] tabular-nums"
      data-loaded-model={model.id}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 break-words">
          <span className="font-medium text-foreground">{model.name}</span>{" "}
          <span className="text-muted-foreground">
            ({model.engine}
            {model.quant ? ` · ${model.quant}` : ""})
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 font-mono text-muted-foreground">
          <span>{formatGiB(model.vram_bytes, language)}</span>
          {model.slots > 0 ? (
            <span>
              {t(m.modelSlotsSummary, {
                active: model.active_slots,
                total: model.slots,
              })}
            </span>
          ) : null}
          {model.keep_alive_remaining_sec != null ? (
            <span className="inline-flex items-center gap-0.5 text-foreground">
              <Icon icon={Timer01Icon} size={11} />
              {formatDurationCompact(model.keep_alive_remaining_sec)}
            </span>
          ) : null}
        </div>
      </div>

      {ctxRatioPct != null || kvRatioPct != null || deferredCount > 0 ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-muted-foreground">
            {ctxRatioPct != null ? (
              <span data-context-gauge={model.id}>
                {t(m.modelContextGauge, {
                  active: formatTokenCapacity(activeCtx),
                  trained: formatTokenCapacity(trainedCtx),
                })}
              </span>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap items-center gap-1.5 font-mono">
              {kvRatioPct != null ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
                  {t(m.modelKvUsageBadge, {
                    pct: formatInteger(kvRatioPct, language),
                  })}
                </span>
              ) : null}
              {deferredCount > 0 ? (
                <StatusPill tone="warning">
                  {t(m.modelDeferredBadge, {
                    count: formatInteger(deferredCount, language),
                  })}
                </StatusPill>
              ) : null}
            </div>
          </div>
          {ctxRatioPct != null ? (
            <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full"
                style={{
                  width: `${ctxRatioPct}%`,
                  backgroundColor: "var(--telemetry-kv)",
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {showOmlx ? (
        <div
          className="space-y-2 border-t border-border/60 pt-2"
          data-omlx-telemetry={model.id}
        >
          {hotUsed != null || ssdUsed != null ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {hotUsed != null ? (
                <div>
                  <div className="flex items-center justify-between gap-1 text-[10.5px]">
                    <span className="text-muted-foreground">
                      {t(m.omlxHotCacheLabel)}
                    </span>
                    <span className="font-mono text-foreground">
                      {formatGiB(hotUsed, language)}
                      {hotMax != null && hotMax > 0
                        ? ` / ${formatGiB(hotMax, language)}`
                        : ""}
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${hotPct ?? (hotUsed > 0 ? 100 : 0)}%`,
                        backgroundColor: "var(--telemetry-weights)",
                      }}
                    />
                  </div>
                </div>
              ) : null}

              {ssdUsed != null ? (
                <div>
                  <div className="flex items-center justify-between gap-1 text-[10.5px]">
                    <span className="text-muted-foreground">
                      {t(m.omlxSsdCacheLabel)}
                    </span>
                    <span className="font-mono text-foreground">
                      {formatGiB(ssdUsed, language)}
                      {ssdMax != null && ssdMax > 0
                        ? ` / ${formatGiB(ssdMax, language)}`
                        : ""}
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${ssdPct ?? (ssdUsed > 0 ? 100 : 0)}%`,
                        backgroundColor: "var(--telemetry-kv)",
                      }}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {cacheHitPct != null || hasThroughput ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
              {cacheHitPct != null ? (
                <span className="font-mono text-foreground">
                  {t(m.omlxCacheHitLabel, {
                    pct: formatInteger(cacheHitPct, language),
                  })}
                </span>
              ) : null}
              {hasThroughput ? (
                <span className="font-mono">
                  {t(m.omlxAvgThroughput, {
                    gen: formatRate(model.avg_generation_tps ?? 0, language),
                    prefill: formatRate(model.avg_prefill_tps ?? 0, language),
                  })}
                </span>
              ) : null}
            </div>
          ) : null}

          {hasQueueStages ||
          (model.preflight_rejections ?? 0) > 0 ||
          model.stalled ? (
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              {hasQueueStages ? (
                <span className="font-mono text-[10.5px] text-muted-foreground">
                  {t(m.omlxQueueStages, {
                    generating: formatInteger(
                      model.generating_requests ?? 0,
                      language,
                    ),
                    prefilling: formatInteger(
                      model.prefilling_requests ?? 0,
                      language,
                    ),
                    waiting: formatInteger(
                      model.waiting_requests ?? 0,
                      language,
                    ),
                  })}
                </span>
              ) : (
                <span />
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                {(model.preflight_rejections ?? 0) > 0 ? (
                  <StatusPill tone="warning">
                    {t(m.omlxPreflightRejections, {
                      count: formatInteger(
                        model.preflight_rejections ?? 0,
                        language,
                      ),
                    })}
                  </StatusPill>
                ) : null}
                {model.stalled ? (
                  <StatusPill tone="danger">
                    {model.oldest_active_seconds != null &&
                    model.oldest_active_seconds > 0
                      ? t(m.omlxStalledSeconds, {
                          seconds: formatInteger(
                            Math.round(model.oldest_active_seconds),
                            language,
                          ),
                        })
                      : t(m.omlxStalledBadge)}
                  </StatusPill>
                ) : null}
              </div>
            </div>
          ) : null}

          {model.ane_prefill_available ||
          hasCustomKernels ||
          model.native_kernel_active ||
          model.memory_guard_mode ||
          model.memory_pressure_level ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {model.ane_prefill_available ? (
                <span className="town-badge town-badge-neutral">
                  {t(m.omlxAnePrefillBadge)}
                </span>
              ) : null}
              {hasCustomKernels ? (
                <span className="town-badge town-badge-neutral font-mono">
                  {t(m.omlxCustomKernelsBadge, {
                    available: formatInteger(
                      model.custom_kernels_available ?? 0,
                      language,
                    ),
                    total: formatInteger(
                      model.custom_kernels_total ?? 0,
                      language,
                    ),
                  })}
                </span>
              ) : model.native_kernel_active ? (
                <span className="town-badge town-badge-neutral">
                  {t(m.omlxNativeKernelsBadge)}
                </span>
              ) : null}
              {model.memory_guard_mode ? (
                <span className="town-badge town-badge-neutral font-mono">
                  {model.memory_guard_gb != null && model.memory_guard_gb > 0
                    ? t(m.omlxMemoryGuardBadge, {
                        gb: model.memory_guard_gb.toFixed(1),
                        mode: model.memory_guard_mode,
                      })
                    : t(m.omlxMemoryGuardModeOnly, {
                        mode: model.memory_guard_mode,
                      })}
                </span>
              ) : null}
              {model.memory_pressure_level &&
              model.memory_pressure_level.toLowerCase() !== "normal" ? (
                <StatusPill
                  tone={pressureLevelTone(model.memory_pressure_level)}
                >
                  {t(m.omlxPressureBadge, {
                    level: model.memory_pressure_level,
                  })}
                </StatusPill>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
