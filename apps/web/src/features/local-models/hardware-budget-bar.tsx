import {
  Activity01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  CpuIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { SystemTelemetryHistorySample } from "@/features/system-monitor/system-monitor-queries";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsCustomHubMessages as ch } from "./multi-angle/custom-hub.messages";
import { localModelsMessages as m } from "./local-models.messages";
import type {
  LocalModelPool,
  LocalModelsView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import {
  formatGigabytes,
  poolFreeBytes,
  poolLabel,
  poolOtherBytes,
  poolUnaccountedBytes,
} from "./local-models-rules";
import {
  computeUnifiedMultimodalBudget,
  DEFAULT_24GB_SAFE_CEILING_BYTES,
  GIB,
} from "./multimodal-budget";
import {
  SegmentedBar,
  type SegmentedBarMarker,
  type SegmentedBarSegment,
  type StorageFootprintSegmentInput,
  TelemetrySparkline,
} from "./viz";

/**
 * Extended external holder shape accepting optional runtime fields (`pid`,
 * `closeable`) alongside the required `{ name, bytes }` OpenAPI contract.
 */
interface RuntimeExternalHolder {
  readonly bytes: number;
  readonly closeable?: boolean;
  readonly name: string;
  readonly pid?: number;
}

const HOLDER_COLOR_VARS = [
  "var(--telemetry-weights)",
  "var(--telemetry-kv)",
  "var(--telemetry-compute)",
] as const;

const SAFE_CEILING_24GB_BYTES = 15 * GIB;

function extractExternalHolders(
  pool: LocalModelPool,
): readonly RuntimeExternalHolder[] {
  if (
    !Array.isArray(pool.external_holders) ||
    pool.external_holders.length === 0
  ) {
    return [];
  }
  return [...(pool.external_holders as readonly RuntimeExternalHolder[])]
    .filter((holder) => holder && holder.bytes > 0)
    .sort((left, right) => right.bytes - left.bytes);
}

function closeableExternalBytes(
  holders: readonly RuntimeExternalHolder[],
): number {
  return holders.reduce(
    (sum, holder) => (holder.closeable === false ? sum : sum + holder.bytes),
    0,
  );
}

function objectEntriesOnly<T>(entries: readonly T[] | null | undefined): T[] {
  return Array.isArray(entries)
    ? entries.filter(
        (entry) =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

function hasAdmissionOrMemoryPressure(view: LocalModelsView): boolean {
  const models = objectEntriesOnly(view.models);
  return models.some(({ model }) => {
    if (!model) return false;
    return (
      Boolean(model.memory_pressure_warning) ||
      Boolean(model.degraded) ||
      model.note?.code === "NO_ROOM_TO_LOAD" ||
      model.error?.code === "LOAD_NO_ROOM" ||
      model.error?.code === "OUT_OF_MEMORY" ||
      model.error?.code === "MEMORY_INSUFFICIENT"
    );
  });
}

/**
 * Computes proportional local AI disk storage segments across installed LLMs,
 * vision projectors (`mmproj`), shared/other files, companion multimodal models,
 * and free disk space. Respects `viewer_is_owner` redaction gracefully when
 * `model.storage` is omitted.
 */
export function buildPageStorageSegments(
  view: LocalModelsView,
  multimodalStatus: LocalMultimodalStatusView | null | undefined,
  t: Translate,
): {
  readonly segments: readonly StorageFootprintSegmentInput[];
  readonly totalBytes: number;
} {
  let llmWeightsBytes = 0;
  let mmprojBytes = 0;
  let otherBytes = 0;
  const seenSharedPaths = new Set<string>();

  const models = objectEntriesOnly(view.models);
  for (const { model } of models) {
    if (!model || model.state === "absent" || model.state === "downloading") {
      continue;
    }
    if (view.viewer_is_owner && model.storage?.files?.length) {
      for (const file of model.storage.files) {
        if (!file.present || file.size_bytes <= 0) continue;
        if (file.shared) {
          if (seenSharedPaths.has(file.path)) continue;
          seenSharedPaths.add(file.path);
          otherBytes += file.size_bytes;
          continue;
        }
        if (file.role === "weights") llmWeightsBytes += file.size_bytes;
        else if (file.role === "mmproj") mmprojBytes += file.size_bytes;
        else otherBytes += file.size_bytes;
      }
    } else {
      const fallbackDisk =
        view.viewer_is_owner && model.storage && model.storage.disk_bytes > 0
          ? model.storage.disk_bytes
          : model.download_bytes;
      if (fallbackDisk > 0) llmWeightsBytes += fallbackDisk;
    }
  }

  let multimodalBytes = 0;
  if (multimodalStatus?.available && Array.isArray(multimodalStatus.models)) {
    for (const mm of objectEntriesOnly(multimodalStatus.models)) {
      if (mm.installed && mm.disk_bytes > 0) {
        multimodalBytes += mm.disk_bytes;
      }
    }
  }

  const freeDiskBytes = Math.max(0, view.computer?.host?.disk_free_bytes ?? 0);
  const segments: StorageFootprintSegmentInput[] = [];
  if (llmWeightsBytes > 0) {
    segments.push({
      bytes: llmWeightsBytes,
      id: "llm_weights",
      label: t(m.storageSegmentLlmWeights),
    });
  }
  if (mmprojBytes > 0) {
    segments.push({
      bytes: mmprojBytes,
      id: "mmproj",
      label: t(m.storageSegmentMmproj),
    });
  }
  if (otherBytes > 0) {
    segments.push({
      bytes: otherBytes,
      id: "other",
      label: t(m.storageSegmentOther),
    });
  }
  if (multimodalBytes > 0) {
    segments.push({
      bytes: multimodalBytes,
      id: "multimodal",
      label: t(m.storageSegmentMultimodal),
    });
  }
  if (freeDiskBytes > 0) {
    segments.push({
      bytes: freeDiskBytes,
      id: "free",
      label: t(m.storageSegmentFreeDisk),
    });
  }

  const totalBytes = segments.reduce((sum, seg) => sum + seg.bytes, 0);
  return { segments, totalBytes };
}

function ExternalHoldersPanel({
  holders,
  poolName,
  pressure,
  t,
}: {
  readonly holders: readonly RuntimeExternalHolder[];
  readonly poolName: string;
  readonly pressure: boolean;
  readonly t: Translate;
}) {
  if (holders.length === 0) return null;
  const reclaimableBytes = closeableExternalBytes(holders);
  const maxBytes = holders[0]?.bytes ?? 1;

  return (
    <div
      className={cn(
        "mt-2.5 rounded-xl border px-3 py-2.5 text-xs",
        pressure
          ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/45"
          : "border-border/70 bg-muted/30",
      )}
      data-external-holders-panel={poolName}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {t(m.hardwareBudgetExternalHoldersHeading, {
            size: formatGigabytes(reclaimableBytes, t),
          })}
        </span>
        <span className="text-[11px] text-muted-foreground">
          {t(m.hardwareBudgetExternalHoldersHint)}
        </span>
      </div>
      <ul className="mt-2 divide-y divide-border/50">
        {holders.map((holder, index) => {
          const sharePct =
            maxBytes > 0
              ? Math.max(8, Math.round((holder.bytes / maxBytes) * 100))
              : 8;
          const isCloseable = holder.closeable !== false;
          return (
            <li
              className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
              key={`${holder.name}-${holder.pid ?? index}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="truncate font-medium text-foreground">
                  {holder.name}
                </span>
                {holder.pid !== undefined ? (
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                    {t(m.hardwareBudgetExternalPid, { pid: holder.pid })}
                  </span>
                ) : null}
                {isCloseable ? (
                  <span className="town-badge town-badge-neutral shrink-0">
                    {t(m.hardwareBudgetExternalCloseable)}
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-muted sm:inline-block"
                >
                  <span
                    className="block h-full rounded-full"
                    style={{
                      backgroundColor: "var(--telemetry-apps)",
                      width: `${sharePct}%`,
                    }}
                  />
                </span>
                <span className="w-16 text-right font-mono text-[11px] tabular-nums text-foreground">
                  {formatGigabytes(holder.bytes, t)}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PoolBudgetRow({
  isSecondary = false,
  pool,
  pressure,
  t,
  view,
}: {
  readonly isSecondary?: boolean;
  readonly pool: LocalModelPool;
  readonly pressure: boolean;
  readonly t: Translate;
  readonly view: LocalModelsView;
}) {
  const [selectedSegment, setSelectedSegment] = useState<string | null>(null);
  const label = poolLabel(view, pool, t);
  const externalHolders = extractExternalHolders(pool);
  const otherBytes = poolOtherBytes(pool);
  const unaccountedBytes = poolUnaccountedBytes(pool);
  const freeBytes = poolFreeBytes(pool);

  const segments: SegmentedBarSegment[] = [];
  let modelColorIndex = 0;
  for (const holder of pool.holders) {
    if (holder.bytes <= 0) continue;
    const colorVar =
      holder.kind === "model"
        ? HOLDER_COLOR_VARS[modelColorIndex++ % HOLDER_COLOR_VARS.length]!
        : "var(--telemetry-wired)";
    segments.push({
      colorVar,
      id: `holder:${holder.id}`,
      interactive: false,
      label: holder.name,
      value: holder.bytes,
    });
  }
  if (otherBytes > 0) {
    segments.push({
      colorVar: "var(--telemetry-apps)",
      dataAttributes: { "data-external-apps-segment": pool.id },
      id: "external",
      interactive: externalHolders.length > 0,
      label: t(m.hardwareBudgetExternalApps),
      value: otherBytes,
    });
  }
  if (unaccountedBytes > 0) {
    segments.push({
      colorVar: "var(--telemetry-compressed)",
      hatch: "compressed",
      id: "unaccounted",
      interactive: false,
      label: t(m.systemAndEngine),
      value: unaccountedBytes,
    });
  }
  if (freeBytes > 0) {
    segments.push({
      colorVar: "var(--telemetry-free)",
      hatch: "free",
      id: "free",
      interactive: false,
      label: t(m.hardwareBudgetFreeHeadroom),
      value: freeBytes,
    });
  }

  const showHolders =
    selectedSegment === "external" && externalHolders.length > 0;
  const toggleExternal = (segmentId: string) => {
    if (segmentId !== "external" || externalHolders.length === 0) return;
    setSelectedSegment((current) =>
      current === "external" ? null : "external",
    );
  };

  return (
    <div
      className={cn(isSecondary && "mt-3 border-t border-border/60 pt-3")}
      data-pool-budget-row={pool.id}
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-foreground">
            {isSecondary ? t(m.hardwareBudgetHostRamOffload) : label}
          </span>
          {externalHolders.length > 0 ? (
            <button
              aria-expanded={showHolders}
              className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => toggleExternal("external")}
              type="button"
            >
              <span>
                {t(m.hardwareBudgetExternalApps)} ·{" "}
                {t(m.hardwareBudgetExternalHoldersToggle, {
                  count: externalHolders.length,
                })}
              </span>
              <Icon
                className={cn(
                  "transition-transform duration-150 motion-reduce:transition-none",
                  showHolders && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={12}
              />
            </button>
          ) : null}
        </div>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
          {formatGigabytes(pool.used_bytes, t)} /{" "}
          {formatGigabytes(pool.total_bytes, t)} ·{" "}
          {t(m.memoryFree, { free: formatGigabytes(freeBytes, t) })}
        </span>
      </div>

      <SegmentedBar
        ariaLabel={t(m.poolInUse, {
          pool: label,
          total: formatGigabytes(pool.total_bytes, t),
          used: formatGigabytes(pool.used_bytes, t),
        })}
        formatValue={(bytes) => formatGigabytes(bytes, t)}
        onSelect={externalHolders.length > 0 ? toggleExternal : undefined}
        segments={segments}
        selectedId={selectedSegment}
        showLegend
        size={isSecondary ? "sm" : "md"}
        total={pool.total_bytes}
      />

      {showHolders ? (
        <ExternalHoldersPanel
          holders={externalHolders}
          poolName={pool.id}
          pressure={pressure}
          t={t}
        />
      ) : null}
    </div>
  );
}

/**
 * Top-of-page unified Hardware & Memory / VRAM Budget Bar for Settings > Models.
 * Works across BOTH Apple Silicon UMA hosts (integrating unified memory segments,
 * Safe Ceiling/Redline markers, and external holders) AND Discrete GPU hosts
 * (Primary GPU VRAM pool + System RAM offload pool), while bridging directly to
 * Settings > System (`MagpieCockpit`).
 */
export function HardwareBudgetBar({
  computerId,
  liveMultimodalStatus,
  telemetryHistory,
  tenantId,
  view,
}: {
  readonly computerId: string;
  readonly liveMultimodalStatus?: LocalMultimodalStatusView | null;
  readonly telemetryHistory?: readonly SystemTelemetryHistorySample[] | null;
  readonly tenantId: string;
  readonly view: LocalModelsView;
}) {
  const t = useT();
  const [selectedUmaSegment, setSelectedUmaSegment] = useState<string | null>(
    null,
  );

  const umaBudget = useMemo(
    () => computeUnifiedMultimodalBudget(view, liveMultimodalStatus),
    [liveMultimodalStatus, view],
  );

  if (!view.available) return null;

  const host = view.computer?.host;
  const pools = objectEntriesOnly(view.pools);
  if (!umaBudget && pools.length === 0 && !host) return null;

  const pressure = hasAdmissionOrMemoryPressure(view);
  const systemMonitorUrl = `/t/${encodeURIComponent(tenantId)}/settings/system?computer=${encodeURIComponent(computerId)}`;

  const gpuPools = pools.filter((pool) => pool.kind === "gpu");
  const systemPools = pools.filter((pool) => pool.kind === "system");
  const unifiedPool = pools.find((pool) => pool.kind === "unified");

  const mode: "discrete" | "system" | "uma" = umaBudget
    ? "uma"
    : gpuPools.length > 0
      ? "discrete"
      : "system";

  const hardwareChips: string[] = [];
  if (mode === "discrete" && host?.gpus?.length) {
    const primaryGpu = host.gpus[0]!;
    hardwareChips.push(
      `${primaryGpu.name} · ${t(m.hardwareBudgetVramSummary, { size: formatGigabytes(primaryGpu.total_bytes, t) })}`,
    );
  }
  if (host?.ram_total_bytes) {
    hardwareChips.push(
      t(m.hardwareBudgetRamSummary, {
        size: formatGigabytes(host.ram_total_bytes, t),
      }),
    );
  }
  if (host?.disk_free_bytes !== undefined) {
    hardwareChips.push(
      t(m.hardwareBudgetDiskFree, {
        size: formatGigabytes(host.disk_free_bytes, t),
      }),
    );
  }

  // Unified memory segments + markers + external holders on UMA hosts.
  const umaExternalHolders = unifiedPool
    ? extractExternalHolders(unifiedPool)
    : [];
  const umaExternalBytes = unifiedPool ? poolOtherBytes(unifiedPool) : 0;
  const umaSegments: SegmentedBarSegment[] = [];
  const umaMarkers: SegmentedBarMarker[] = [];

  if (umaBudget) {
    if (umaBudget.pinnedBytes > 0) {
      const pinnedLabel =
        umaBudget.retrievalFootprint.kind === "measured_resident"
          ? t(m.hardwareBudgetPinnedRetrievalMeasured)
          : t(m.hardwareBudgetPinnedRetrievalEstimated);
      umaSegments.push({
        colorVar: "var(--telemetry-wired)",
        dataAttributes: {
          "data-memory-segment": "pinned",
          "data-retrieval-basis": umaBudget.retrievalFootprint.kind,
        },
        id: "pinned",
        interactive: false,
        label: pinnedLabel,
        value: umaBudget.pinnedBytes,
      });
    }
    if (umaBudget.loadedLlmBytes > 0) {
      umaSegments.push({
        colorVar: umaBudget.overSafeCeiling
          ? "var(--telemetry-warn)"
          : "var(--telemetry-weights)",
        id: "llms",
        interactive: false,
        label: t(m.hardwareBudgetLoadedLlms),
        value: umaBudget.loadedLlmBytes,
      });
    }
    if (umaBudget.onnxResidentBytes > 0) {
      umaSegments.push({
        colorVar: "var(--telemetry-kv)",
        dataAttributes: { "data-memory-segment": "onnx" },
        id: "onnx",
        interactive: false,
        label: t(ch.poolOnnxLabel),
        value: umaBudget.onnxResidentBytes,
      });
    }
    if (umaBudget.audioResidentBytes > 0) {
      umaSegments.push({
        colorVar: "var(--telemetry-voice)",
        dataAttributes: { "data-memory-segment": "audio" },
        id: "audio",
        interactive: false,
        label: t(ch.poolAudioLabel),
        value: umaBudget.audioResidentBytes,
      });
    }
    if (umaBudget.activeMultimodalBytes > 0) {
      umaSegments.push({
        colorVar: "var(--telemetry-compute)",
        id: "multimodal",
        interactive: false,
        label: t(m.hardwareBudgetActiveMultimodal),
        value: umaBudget.activeMultimodalBytes,
      });
    }
    if (umaExternalBytes > 0) {
      umaSegments.push({
        colorVar: "var(--telemetry-apps)",
        dataAttributes: { "data-external-apps-segment": "unified" },
        id: "external",
        interactive: umaExternalHolders.length > 0,
        label: t(m.hardwareBudgetExternalApps),
        value: umaExternalBytes,
      });
    }
    const accountedUma =
      umaBudget.pinnedBytes +
      umaBudget.loadedLlmBytes +
      umaBudget.onnxResidentBytes +
      umaBudget.audioResidentBytes +
      umaBudget.activeMultimodalBytes +
      umaExternalBytes;
    const freeHeadroom = Math.max(0, umaBudget.totalBytes - accountedUma);
    if (freeHeadroom > 0) {
      umaSegments.push({
        colorVar: "var(--telemetry-free)",
        hatch: "free",
        id: "free",
        interactive: false,
        label: t(m.hardwareBudgetFreeHeadroom),
        value: freeHeadroom,
      });
    }

    // Safe Ceiling (15 GiB) + Safe Redline (15.5 GiB) on 24 GiB Macs;
    // Safe Ceiling + Usable Pool limit on larger UMA hosts.
    if (
      umaBudget.safeCeilingBytes === DEFAULT_24GB_SAFE_CEILING_BYTES &&
      umaBudget.totalBytes > SAFE_CEILING_24GB_BYTES
    ) {
      umaMarkers.push({
        id: "safe-ceiling",
        label: t(m.hardwareBudgetSafeCeiling, {
          size: formatGigabytes(SAFE_CEILING_24GB_BYTES, t),
        }),
        tone: "warn",
        value: SAFE_CEILING_24GB_BYTES,
      });
      umaMarkers.push({
        id: "safe-redline",
        label: t(m.hardwareBudgetSafeRedline, {
          size: formatGigabytes(umaBudget.safeCeilingBytes, t),
        }),
        tone: "danger",
        value: umaBudget.safeCeilingBytes,
      });
    } else {
      umaMarkers.push({
        id: "safe-redline",
        label: t(m.hardwareBudgetSafeCeiling, {
          size: formatGigabytes(umaBudget.safeCeilingBytes, t),
        }),
        tone: "danger",
        value: umaBudget.safeCeilingBytes,
      });
      if (
        unifiedPool &&
        unifiedPool.total_bytes > umaBudget.safeCeilingBytes &&
        unifiedPool.total_bytes < umaBudget.totalBytes
      ) {
        umaMarkers.push({
          id: "usable-limit",
          label: t(m.hardwareBudgetUsableLimit, {
            size: formatGigabytes(unifiedPool.total_bytes, t),
          }),
          tone: "ink",
          value: unifiedPool.total_bytes,
        });
      }
    }
  }

  const allExternalHolders = pools.flatMap((pool) =>
    extractExternalHolders(pool),
  );
  const totalReclaimable = closeableExternalBytes(allExternalHolders);
  const showUmaExternal =
    selectedUmaSegment === "external" && umaExternalHolders.length > 0;

  const historySamples = objectEntriesOnly(telemetryHistory);
  const memoryPctSeries = historySamples.map((s) => s.memory_used_pct);
  const swapSeries = historySamples.map((s) => s.swap_used_bytes);
  const latestSample =
    historySamples.length > 0
      ? historySamples[historySamples.length - 1]
      : undefined;
  const hasSparkline = memoryPctSeries.length >= 2;
  const sparklineColor =
    latestSample && latestSample.memory_used_pct >= 88
      ? "var(--telemetry-bad)"
      : latestSample && latestSample.memory_used_pct >= 75
        ? "var(--telemetry-warn)"
        : "var(--telemetry-weights)";

  return (
    <section
      aria-label={t(m.hardwareBudgetRegion)}
      className="mt-3 rounded-2xl border border-border bg-card px-4 py-3.5"
      data-hardware-budget-bar={mode}
      data-retrieval-footprint-state={umaBudget?.retrievalFootprint.kind}
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5">
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={CpuIcon}
                size={15}
              />
              <h2 className="text-sm font-medium text-foreground">
                {mode === "uma"
                  ? t(m.hardwareBudgetTitleUnified)
                  : mode === "discrete"
                    ? t(m.hardwareBudgetTitleDiscrete)
                    : t(m.hardwareBudgetTitleSystem)}
              </h2>
            </span>
            {umaBudget ? (
              <StatusPill
                tone={
                  umaBudget.overSafeCeiling
                    ? "danger"
                    : umaBudget.nearSafeCeiling
                      ? "warning"
                      : "success"
                }
              >
                {umaBudget.overSafeCeiling
                  ? t(m.multimodalBudgetStatusOver)
                  : umaBudget.nearSafeCeiling
                    ? t(m.multimodalBudgetStatusNear)
                    : t(m.multimodalBudgetStatusSafe)}
              </StatusPill>
            ) : null}
          </div>
          {hardwareChips.length > 0 ? (
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
              {hardwareChips.map((chip) => (
                <span key={chip}>{chip}</span>
              ))}
            </p>
          ) : null}
          {host?.engine_label ? (
            <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {host.engine_label}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {hasSparkline ? (
            <div
              className="hidden items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2 py-1 sm:inline-flex"
              data-hardware-budget-sparkline=""
              title={
                latestSample
                  ? `${t(m.hardwareBudgetSparklineLabel, { pct: Math.round(latestSample.memory_used_pct) })}${
                      latestSample.swap_used_bytes &&
                      latestSample.swap_used_bytes > 0
                        ? ` · ${t(m.hardwareBudgetSparklineSwapLabel, { size: formatGigabytes(latestSample.swap_used_bytes, t) })}`
                        : ""
                    }`
                  : t(m.hardwareBudgetSparklineAria)
              }
            >
              <TelemetrySparkline
                ariaLabel={t(m.hardwareBudgetSparklineAria)}
                colorVar={sparklineColor}
                height={18}
                maxValue={100}
                secondaryColorVar="var(--telemetry-compressed)"
                secondaryValues={swapSeries}
                testId="hardware-budget-sparkline"
                values={memoryPctSeries}
                width={60}
              />
              {latestSample ? (
                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                  {Math.round(latestSample.memory_used_pct)}%
                </span>
              ) : null}
            </div>
          ) : null}

          <Link
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-system-monitor-link=""
            to={systemMonitorUrl}
          >
            <Icon
              className="text-muted-foreground"
              icon={Activity01Icon}
              size={13}
            />
            <span>{t(m.systemMonitorLink)}</span>
            <Icon
              className="text-muted-foreground"
              icon={ArrowUpRight01Icon}
              size={12}
            />
          </Link>
        </div>
      </div>

      {pressure && totalReclaimable > 0 ? (
        <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/55 px-3 py-1.5 text-xs text-[var(--app-status-warning-text)]">
          <Icon className="shrink-0" icon={Alert02Icon} size={13} />
          <span className="tabular-nums">
            {t(m.hardwareBudgetPressureHint, {
              size: formatGigabytes(totalReclaimable, t),
            })}
          </span>
        </div>
      ) : null}

      <div className="mt-3">
        {mode === "uma" && umaBudget ? (
          <>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  {t(m.multimodalBudgetActive, {
                    active: formatGigabytes(umaBudget.activeModelBytes, t),
                    ceiling: formatGigabytes(umaBudget.safeCeilingBytes, t),
                  })}
                </span>
                {umaBudget.retrievalFootprint.kind ===
                "telemetry_unavailable" ? (
                  <span
                    className="rounded-md bg-muted/60 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                    data-retrieval-telemetry-notice=""
                  >
                    {t(m.hardwareBudgetRetrievalTelemetryUnavailable, {
                      size: formatGigabytes(
                        umaBudget.retrievalEstimatedBytes,
                        t,
                      ),
                    })}
                  </span>
                ) : null}
                {umaExternalHolders.length > 0 ? (
                  <button
                    aria-expanded={showUmaExternal}
                    className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() =>
                      setSelectedUmaSegment((current) =>
                        current === "external" ? null : "external",
                      )
                    }
                    type="button"
                  >
                    <span>
                      {t(m.hardwareBudgetExternalApps)} ·{" "}
                      {t(m.hardwareBudgetExternalHoldersToggle, {
                        count: umaExternalHolders.length,
                      })}
                    </span>
                    <Icon
                      className={cn(
                        "transition-transform duration-150 motion-reduce:transition-none",
                        showUmaExternal && "rotate-180",
                      )}
                      icon={ArrowDown01Icon}
                      size={12}
                    />
                  </button>
                ) : null}
              </div>
              <span className="font-mono text-[11px] text-muted-foreground">
                {t(m.multimodalBudgetSafeLine, {
                  ceiling: formatGigabytes(umaBudget.safeCeilingBytes, t),
                  total: formatGigabytes(umaBudget.totalBytes, t),
                })}
              </span>
            </div>

            <SegmentedBar
              ariaLabel={t(m.multimodalBudgetBarAria, {
                active: formatGigabytes(umaBudget.activeModelBytes, t),
                ceiling: formatGigabytes(umaBudget.safeCeilingBytes, t),
                total: formatGigabytes(umaBudget.totalBytes, t),
              })}
              formatValue={(bytes) => formatGigabytes(bytes, t)}
              markers={umaMarkers}
              onSelect={
                umaExternalHolders.length > 0
                  ? (id) => {
                      if (id === "external") {
                        setSelectedUmaSegment((current) =>
                          current === "external" ? null : "external",
                        );
                      }
                    }
                  : undefined
              }
              segments={umaSegments}
              selectedId={selectedUmaSegment}
              showLegend
              size="md"
              total={umaBudget.totalBytes}
            />

            {showUmaExternal ? (
              <ExternalHoldersPanel
                holders={umaExternalHolders}
                poolName="unified"
                pressure={pressure}
                t={t}
              />
            ) : null}
          </>
        ) : (
          <div>
            {gpuPools.map((pool) => (
              <PoolBudgetRow
                key={pool.id}
                pool={pool}
                pressure={pressure}
                t={t}
                view={view}
              />
            ))}
            {systemPools.map((pool) => (
              <PoolBudgetRow
                isSecondary={gpuPools.length > 0}
                key={pool.id}
                pool={pool}
                pressure={pressure}
                t={t}
                view={view}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
