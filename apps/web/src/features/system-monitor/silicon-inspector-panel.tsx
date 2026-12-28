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
  asNonEmptyString,
  asRecord,
  asString,
  clampPct,
  finiteNumber,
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
  hardware: SystemTelemetryHardware | null | undefined,
  language: Language,
  t: Translate,
): MeterSpec[] {
  const gpu = hardware?.gpu;
  const cpu = hardware?.cpu;
  const power = hardware?.power;
  const thermal = hardware?.thermal;

  const gpuFreqMhz = finiteNumber(gpu?.freq_mhz);
  const gpuCoreCount = finiteNumber(hardware?.gpu_core_count);
  const gpuLabel =
    gpuFreqMhz != null
      ? t(m.meterGpuLoadFreq, {
          mhz: formatInteger(gpuFreqMhz, language),
        })
      : gpuCoreCount != null && gpuCoreCount > 0
        ? t(m.meterGpuLoadCores, {
            cores: formatInteger(gpuCoreCount, language),
          })
        : t(m.meterGpuLoad);

  const totalCores = finiteNumber(cpu?.total_cores) ?? 0;
  const logicalThreads = finiteNumber(cpu?.logical_threads);
  const cpuLabel =
    totalCores > 0
      ? logicalThreads != null && logicalThreads > totalCores
        ? t(m.meterCpuLoadCoresThreads, {
            cores: formatInteger(totalCores, language),
            threads: formatInteger(logicalThreads, language),
          })
        : t(m.meterCpuLoad, {
            cores: formatInteger(totalCores, language),
          })
      : t(m.meterCpuLoadSimple);

  const packageW = finiteNumber(power?.package_w);
  const gpuW = finiteNumber(power?.gpu_w);
  const limitW = finiteNumber(power?.limit_w);
  const hasPackagePower = packageW != null;
  const hasGpuPower = !hasPackagePower && gpuW != null;
  const activePowerW = hasPackagePower ? packageW : hasGpuPower ? gpuW : null;

  const powerLabel = hasGpuPower ? t(m.meterGpuPower) : t(m.meterPackagePower);

  const powerValue =
    activePowerW != null
      ? limitW != null && limitW > 0
        ? `${activePowerW.toFixed(1)} / ${Math.round(limitW)} W`
        : `${activePowerW.toFixed(1)} W`
      : t(m.sensorUnavailable);

  const powerPct =
    activePowerW != null && limitW != null && limitW > 0
      ? clampPct((activePowerW / limitW) * 100)
      : null;

  const activeTempC =
    finiteNumber(thermal?.gpu_temp_c) ?? finiteNumber(thermal?.soc_temp_c);
  const throttleTempC = finiteNumber(thermal?.throttle_temp_c);
  const throttleCapC = throttleTempC ?? 100;
  const cpuSpeedLimitPct = finiteNumber(thermal?.cpu_speed_limit_pct);

  const thermalMeter: MeterSpec =
    activeTempC != null
      ? {
          id: "thermal",
          label: t(m.meterThermal),
          value:
            throttleTempC != null
              ? `${Math.round(activeTempC)}\u00b0C / ${Math.round(throttleTempC)}\u00b0C`
              : `${Math.round(activeTempC)}\u00b0C`,
          pct: clampPct((activeTempC / Math.max(1, throttleCapC)) * 100),
          warnAt: 82,
          dangerAt: 95,
        }
      : cpuSpeedLimitPct != null
        ? {
            id: "thermal",
            label: t(m.meterThermalSpeedLimit),
            value: `${Math.round(cpuSpeedLimitPct)}%`,
            pct: clampPct(cpuSpeedLimitPct),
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

  const gpuUtilPct = finiteNumber(gpu?.util_pct);
  const cpuLoadPct = finiteNumber(cpu?.load_pct);

  return [
    {
      id: "gpu",
      label: gpuLabel,
      value:
        gpuUtilPct != null
          ? `${Math.round(gpuUtilPct)}%`
          : t(m.sensorUnavailable),
      pct: gpuUtilPct != null ? clampPct(gpuUtilPct) : null,
      warnAt: 85,
      dangerAt: 97,
    },
    {
      id: "cpu",
      label: cpuLabel,
      value:
        cpuLoadPct != null
          ? `${Math.round(cpuLoadPct)}%`
          : t(m.sensorUnavailable),
      pct: cpuLoadPct != null ? clampPct(cpuLoadPct) : null,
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
  readonly hardware: SystemTelemetryHardware | null | undefined;
  readonly inference: SystemTelemetryInference | null | undefined;
  readonly verbose: boolean;
}) {
  const { language, t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const meters = buildMeters(hardware, language, t);
  const thermal = hardware?.thermal;

  const thermalLabel =
    thermal?.state === "nominal"
      ? t(m.thermalNominal)
      : thermal?.state === "fair"
        ? t(m.thermalFair)
        : thermal?.state === "serious"
          ? t(m.thermalSerious)
          : thermal?.state === "critical"
            ? t(m.thermalCritical)
            : t(m.thermalUnknown);

  const hostSubtitleParts = [hardware?.chip_name, hardware?.os_label].filter(
    (part): part is string =>
      typeof part === "string" && part.trim().length > 0,
  );
  const hostSubtitle =
    hostSubtitleParts.length > 0
      ? hostSubtitleParts.join(" \u00b7 ")
      : t(m.unavailableValue);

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
            {hostSubtitle}
          </p>
        </div>
        {thermal?.throttling === true ? (
          <StatusPill tone="danger">{t(m.thermalThrottled)}</StatusPill>
        ) : (
          <StatusPill tone={thermalStateTone(thermal?.state)}>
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
  readonly hardware: SystemTelemetryHardware | null | undefined;
  readonly inference: SystemTelemetryInference | null | undefined;
  readonly language: Language;
}) {
  const { t } = useTranslation();
  const power = hardware?.power;
  const gpu = hardware?.gpu;
  const disk = hardware?.disk;
  const thermal = hardware?.thermal;

  const powerParts: string[] = [];
  const powerGpuW = finiteNumber(power?.gpu_w);
  const powerCpuW = finiteNumber(power?.cpu_w);
  const powerAneW = finiteNumber(power?.ane_w);
  if (powerGpuW != null) {
    powerParts.push(`GPU ${powerGpuW.toFixed(1)}W`);
  }
  if (powerCpuW != null) {
    powerParts.push(`CPU ${powerCpuW.toFixed(1)}W`);
  }
  if (powerAneW != null) {
    powerParts.push(`ANE ${powerAneW.toFixed(1)}W`);
  }

  const gpuDetailParts: string[] = [];
  const rendererPct = finiteNumber(gpu?.renderer_pct);
  const tilerPct = finiteNumber(gpu?.tiler_pct);
  const aneUtilPct = finiteNumber(gpu?.ane_util_pct);
  const aneCores = finiteNumber(hardware?.ane_cores);
  if (rendererPct != null && tilerPct != null) {
    gpuDetailParts.push(
      t(m.gpuRendererTiler, {
        renderer: Math.round(rendererPct),
        tiler: Math.round(tilerPct),
      }),
    );
  }
  if (aneUtilPct != null) {
    gpuDetailParts.push(t(m.aneUtilNote, { pct: Math.round(aneUtilPct) }));
  } else if (aneCores != null && aneCores > 0) {
    gpuDetailParts.push(t(m.aneCoresNote, { cores: aneCores }));
  }

  const diskParts: string[] = [];
  const diskFreeBytes = finiteNumber(disk?.free_bytes);
  const diskModelCacheBytes = finiteNumber(disk?.model_cache_bytes);
  if (diskFreeBytes != null) {
    diskParts.push(
      t(m.diskFreeSummary, {
        free: formatGiB(diskFreeBytes, language),
      }),
    );
  }
  if (diskModelCacheBytes != null) {
    diskParts.push(
      t(m.diskModelCacheSummary, {
        cache: formatGiB(diskModelCacheBytes, language),
      }),
    );
  }

  const fanRpm = finiteNumber(thermal?.fan_rpm);
  const fanMaxRpm = finiteNumber(thermal?.fan_max_rpm);
  const fanPct = finiteNumber(thermal?.fan_pct);
  const coolingSummary =
    fanRpm != null
      ? fanMaxRpm != null
        ? t(m.coolingFanRpm, {
            max: formatInteger(fanMaxRpm, language),
            rpm: formatInteger(fanRpm, language),
          })
        : t(m.coolingFanRpmOnly, {
            rpm: formatInteger(fanRpm, language),
          })
      : fanPct != null
        ? t(m.coolingFanPct, { pct: Math.round(fanPct) })
        : t(m.coolingPassive);

  const cpuClusters = Array.isArray(hardware?.cpu?.clusters)
    ? hardware.cpu.clusters.filter(
        (cluster): cluster is NonNullable<typeof cluster> =>
          asRecord(cluster) !== null,
      )
    : [];
  const cpuLoadAvg = Array.isArray(hardware?.cpu?.load_avg)
    ? hardware.cpu.load_avg.filter(
        (value): value is number =>
          typeof value === "number" && Number.isFinite(value),
      )
    : [];
  const loadedModels = Array.isArray(inference?.loaded_models)
    ? inference.loaded_models.filter(
        (model): model is SystemTelemetryLoadedModel =>
          asRecord(model) !== null,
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
                    .join(" \u00b7 "),
                })}
              </span>
            ) : null}
          </div>
          <div className="space-y-1.5">
            {cpuClusters.map((cluster, index) => {
              const clusterId =
                asNonEmptyString(cluster.id) ?? `cluster-${index}`;
              const clusterName = asString(cluster.name);
              const clusterCores = finiteNumber(cluster.cores) ?? 0;
              const clusterFreq = finiteNumber(cluster.freq_ghz);
              const clusterLoad = finiteNumber(cluster.load_pct);
              return (
                <div
                  className="grid grid-cols-[1fr_4.5rem_3rem] items-center gap-2 text-[11px] tabular-nums"
                  key={clusterId}
                >
                  <span className="truncate text-muted-foreground">
                    {t(m.cpuClusterCores, {
                      cores: clusterCores,
                      name: clusterName,
                    })}
                  </span>
                  <span className="font-mono text-right text-muted-foreground">
                    {clusterFreq != null
                      ? `${clusterFreq.toFixed(2)} GHz`
                      : t(m.unavailableValue)}
                  </span>
                  <span className="font-mono text-right font-semibold text-foreground">
                    {clusterLoad != null
                      ? `${Math.round(clusterLoad)}%`
                      : t(m.unavailableValue)}
                  </span>
                </div>
              );
            })}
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
              ? powerParts.join(" \u00b7 ")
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
              ? gpuDetailParts.join(" \u00b7 ")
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
              ? diskParts.join(" \u00b7 ")
              : t(m.sensorUnavailable)}
          </div>
        </div>

        <div className="min-w-0 rounded-lg border border-border bg-background/60 p-2.5">
          <div className="text-muted-foreground">{t(m.coolingTitle)}</div>
          <div
            className={cn(
              "mt-1 break-words font-medium",
              fanRpm != null || fanPct != null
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
            {loadedModels.map((model, index) => (
              <LoadedModelRuntimeCard
                key={asNonEmptyString(model.id) ?? `model-${index}`}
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
    finiteNumber(model.hot_cache_used_bytes) != null ||
    finiteNumber(model.paged_ssd_cache_used_bytes) != null ||
    finiteNumber(model.cache_efficiency) != null ||
    typeof model.ane_prefill_available === "boolean" ||
    finiteNumber(model.custom_kernels_total) != null ||
    finiteNumber(model.waiting_requests) != null ||
    finiteNumber(model.prefilling_requests) != null ||
    finiteNumber(model.generating_requests) != null ||
    typeof model.stalled === "boolean" ||
    asNonEmptyString(model.memory_guard_mode) != null ||
    asNonEmptyString(model.memory_pressure_level) != null
  );
}

function pressureLevelTone(
  level: string | null | undefined,
): "danger" | "neutral" | "warning" {
  const normalized = typeof level === "string" ? level.toLowerCase() : "";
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
  const modelId = asString(model.id);
  const modelName = asString(model.name);
  const modelEngine = asString(model.engine);
  const modelQuant = asString(model.quant);
  const slotsTotal = finiteNumber(model.slots) ?? 0;
  const activeSlots = finiteNumber(model.active_slots) ?? 0;
  const keepAliveRemainingSec = finiteNumber(model.keep_alive_remaining_sec);
  const trainedCtx = finiteNumber(model.trained_context_tokens) ?? 0;
  const activeCtx = finiteNumber(model.context_window) ?? 0;
  const ctxRatioPct =
    trainedCtx > 0 && activeCtx > 0
      ? clampPct((activeCtx / trainedCtx) * 100)
      : null;
  const kvUsageRatio = finiteNumber(model.kv_cache_usage_ratio);
  const kvRatioPct =
    kvUsageRatio != null ? Math.round(clampPct(kvUsageRatio * 100)) : null;
  const deferredCount = finiteNumber(model.requests_deferred) ?? 0;

  const hotUsed = finiteNumber(model.hot_cache_used_bytes);
  const hotMax = finiteNumber(model.hot_cache_max_bytes);
  const hotPct =
    hotUsed != null && hotMax != null && hotMax > 0
      ? clampPct((hotUsed / hotMax) * 100)
      : null;

  const ssdUsed = finiteNumber(model.paged_ssd_cache_used_bytes);
  const ssdMax = finiteNumber(model.paged_ssd_cache_max_bytes);
  const ssdPct =
    ssdUsed != null && ssdMax != null && ssdMax > 0
      ? clampPct((ssdUsed / ssdMax) * 100)
      : null;

  const cacheEfficiency = finiteNumber(model.cache_efficiency);
  const cacheHitPct =
    cacheEfficiency != null
      ? Math.round(
          clampPct(
            cacheEfficiency <= 1 ? cacheEfficiency * 100 : cacheEfficiency,
          ),
        )
      : null;

  const avgPrefillTps = finiteNumber(model.avg_prefill_tps);
  const avgGenerationTps = finiteNumber(model.avg_generation_tps);
  const customKernelsAvailable =
    finiteNumber(model.custom_kernels_available) ?? 0;
  const customKernelsTotal = finiteNumber(model.custom_kernels_total);
  const preflightRejections = finiteNumber(model.preflight_rejections) ?? 0;
  const oldestActiveSeconds = finiteNumber(model.oldest_active_seconds);
  const memoryGuardGb = finiteNumber(model.memory_guard_gb);
  const memoryGuardMode = asNonEmptyString(model.memory_guard_mode);
  const memoryPressureLevel = asNonEmptyString(model.memory_pressure_level);
  const anePrefillAvailable = model.ane_prefill_available === true;
  const nativeKernelActive = model.native_kernel_active === true;
  const isStalled = model.stalled === true;

  const hasQueueStages =
    finiteNumber(model.waiting_requests) != null ||
    finiteNumber(model.prefilling_requests) != null ||
    finiteNumber(model.generating_requests) != null;

  const hasThroughput =
    (avgPrefillTps != null && avgPrefillTps > 0) ||
    (avgGenerationTps != null && avgGenerationTps > 0);

  const hasCustomKernels = customKernelsTotal != null && customKernelsTotal > 0;

  return (
    <div
      className="space-y-2 rounded-lg border border-border/70 bg-card/60 p-2.5 text-[11px] tabular-nums"
      data-loaded-model={modelId}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 break-words">
          <span className="font-medium text-foreground">{modelName}</span>{" "}
          <span className="text-muted-foreground">
            ({modelEngine}
            {modelQuant ? ` \u00b7 ${modelQuant}` : ""})
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 font-mono text-muted-foreground">
          <span>{formatGiB(model.vram_bytes, language)}</span>
          {slotsTotal > 0 ? (
            <span>
              {t(m.modelSlotsSummary, {
                active: activeSlots,
                total: slotsTotal,
              })}
            </span>
          ) : null}
          {keepAliveRemainingSec != null ? (
            <span className="inline-flex items-center gap-0.5 text-foreground">
              <Icon icon={Timer01Icon} size={11} />
              {formatDurationCompact(keepAliveRemainingSec)}
            </span>
          ) : null}
        </div>
      </div>

      {ctxRatioPct != null || kvRatioPct != null || deferredCount > 0 ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-muted-foreground">
            {ctxRatioPct != null ? (
              <span data-context-gauge={modelId}>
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
          data-omlx-telemetry={modelId}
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
                    gen: formatRate(avgGenerationTps ?? 0, language),
                    prefill: formatRate(avgPrefillTps ?? 0, language),
                  })}
                </span>
              ) : null}
            </div>
          ) : null}

          {hasQueueStages || preflightRejections > 0 || isStalled ? (
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              {hasQueueStages ? (
                <span className="font-mono text-[10.5px] text-muted-foreground">
                  {t(m.omlxQueueStages, {
                    generating: formatInteger(
                      finiteNumber(model.generating_requests) ?? 0,
                      language,
                    ),
                    prefilling: formatInteger(
                      finiteNumber(model.prefilling_requests) ?? 0,
                      language,
                    ),
                    waiting: formatInteger(
                      finiteNumber(model.waiting_requests) ?? 0,
                      language,
                    ),
                  })}
                </span>
              ) : (
                <span />
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                {preflightRejections > 0 ? (
                  <StatusPill tone="warning">
                    {t(m.omlxPreflightRejections, {
                      count: formatInteger(preflightRejections, language),
                    })}
                  </StatusPill>
                ) : null}
                {isStalled ? (
                  <StatusPill tone="danger">
                    {oldestActiveSeconds != null && oldestActiveSeconds > 0
                      ? t(m.omlxStalledSeconds, {
                          seconds: formatInteger(
                            Math.round(oldestActiveSeconds),
                            language,
                          ),
                        })
                      : t(m.omlxStalledBadge)}
                  </StatusPill>
                ) : null}
              </div>
            </div>
          ) : null}

          {anePrefillAvailable ||
          hasCustomKernels ||
          nativeKernelActive ||
          memoryGuardMode !== null ||
          memoryPressureLevel !== null ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {anePrefillAvailable ? (
                <span className="town-badge town-badge-neutral">
                  {t(m.omlxAnePrefillBadge)}
                </span>
              ) : null}
              {hasCustomKernels ? (
                <span className="town-badge town-badge-neutral font-mono">
                  {t(m.omlxCustomKernelsBadge, {
                    available: formatInteger(customKernelsAvailable, language),
                    total: formatInteger(customKernelsTotal, language),
                  })}
                </span>
              ) : nativeKernelActive ? (
                <span className="town-badge town-badge-neutral">
                  {t(m.omlxNativeKernelsBadge)}
                </span>
              ) : null}
              {memoryGuardMode ? (
                <span className="town-badge town-badge-neutral font-mono">
                  {memoryGuardGb != null && memoryGuardGb > 0
                    ? t(m.omlxMemoryGuardBadge, {
                        gb: memoryGuardGb.toFixed(1),
                        mode: memoryGuardMode,
                      })
                    : t(m.omlxMemoryGuardModeOnly, {
                        mode: memoryGuardMode,
                      })}
                </span>
              ) : null}
              {memoryPressureLevel &&
              memoryPressureLevel.toLowerCase() !== "normal" ? (
                <StatusPill tone={pressureLevelTone(memoryPressureLevel)}>
                  {t(m.omlxPressureBadge, {
                    level: memoryPressureLevel,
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
