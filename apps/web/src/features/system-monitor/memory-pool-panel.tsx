import "@/app/library-surface.css";
import { useState } from "react";

import { StatusPill } from "@/components/ui/status-pill";
import type { Language, Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  clampPct,
  finiteNumber,
  formatGiB,
  formatInteger,
  formatTokenCapacity,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import type {
  SystemTelemetryHardware,
  SystemTelemetryInference,
  SystemTelemetryMemory,
} from "./system-monitor-queries";

interface MemorySegment {
  readonly id: string;
  readonly label: string;
  readonly bytes: number;
  readonly colorVar: string;
  readonly note: string;
  readonly hatch?: "free" | "compressed";
}

function pressureTone(
  pressure: SystemTelemetryMemory["memory_pressure"],
): "danger" | "neutral" | "success" | "warning" {
  switch (pressure) {
    case "normal":
      return "success";
    case "warning":
      return "warning";
    case "critical":
      return "danger";
    default:
      return "neutral";
  }
}

function buildMemorySegments(
  memory: SystemTelemetryMemory | null | undefined,
  mode: "uma" | "discrete" | "host",
  primaryTotal: number,
  primaryUsed: number,
  kvNote: string,
  t: Translate,
): MemorySegment[] {
  const pinnedBytes = finiteNumber(memory?.pinned_retrieval_bytes) ?? 0;
  const pinnedSource = memory?.pinned_retrieval_source ?? null;
  const multimodalBytes = finiteNumber(memory?.multimodal_bytes) ?? 0;
  const voiceBytes = finiteNumber(memory?.voice_bytes) ?? 0;
  const modelWeightsBytes = finiteNumber(memory?.model_weights_bytes) ?? 0;
  const kvCacheBytes = finiteNumber(memory?.kv_cache_bytes) ?? 0;
  const computeBufferBytes = finiteNumber(memory?.compute_buffer_bytes) ?? 0;
  const osWiredBytes = finiteNumber(memory?.os_wired_bytes) ?? 0;
  const activeAppsBytes = finiteNumber(memory?.active_apps_bytes) ?? 0;
  const compressedBytes = finiteNumber(memory?.compressed_bytes) ?? 0;
  const freeHeadroomBytes = finiteNumber(memory?.free_headroom_bytes) ?? 0;

  if (mode === "discrete") {
    const modelTotal = modelWeightsBytes + kvCacheBytes + computeBufferBytes;
    const companionVram = multimodalBytes + voiceBytes;
    const otherGpu = Math.max(0, primaryUsed - modelTotal - companionVram);
    const allocated = Math.min(
      primaryTotal,
      modelTotal + companionVram + otherGpu,
    );
    const freeVram = Math.max(0, primaryTotal - allocated);

    const segments: MemorySegment[] = [
      {
        id: "weights",
        label: t(m.segmentWeights),
        bytes: modelWeightsBytes,
        colorVar: "var(--telemetry-weights)",
        note: t(m.segmentWeightsNote),
      },
      {
        id: "kv",
        label: t(m.segmentKv),
        bytes: kvCacheBytes,
        colorVar: "var(--telemetry-kv)",
        note: kvNote,
      },
      {
        id: "compute",
        label: t(m.segmentCompute),
        bytes: computeBufferBytes,
        colorVar: "var(--telemetry-compute)",
        note: t(m.segmentComputeNote),
      },
    ];
    if (multimodalBytes > 0) {
      segments.push({
        id: "multimodal",
        label: t(m.segmentMultimodal),
        bytes: multimodalBytes,
        colorVar: "var(--telemetry-multimodal)",
        note: t(m.segmentMultimodalNote),
      });
    }
    if (voiceBytes > 0) {
      segments.push({
        id: "voice",
        label: t(m.segmentVoice),
        bytes: voiceBytes,
        colorVar: "var(--telemetry-voice)",
        note: t(m.segmentVoiceNote),
      });
    }
    segments.push(
      {
        id: "other-gpu",
        label: t(m.segmentOtherGpu),
        bytes: otherGpu,
        colorVar: "var(--telemetry-apps)",
        note: t(m.segmentOtherGpuNote),
      },
      {
        id: "free",
        label: t(m.segmentFreeVram),
        bytes: freeVram,
        colorVar: "var(--telemetry-free)",
        note: t(m.segmentFreeVramNote),
        hatch: "free",
      },
    );
    return segments;
  }

  const segments: MemorySegment[] = [];
  if (pinnedBytes > 0 && pinnedSource !== "unavailable") {
    const pinnedMeta =
      pinnedSource === "measured"
        ? {
            label: t(m.segmentPinnedMeasured),
            note: t(m.segmentPinnedMeasuredNote),
          }
        : pinnedSource === "estimated"
          ? {
              label: t(m.segmentPinnedEstimated),
              note: t(m.segmentPinnedEstimatedNote),
            }
          : {
              label: t(m.segmentPinnedReserved),
              note: t(m.segmentPinnedReservedNote),
            };
    segments.push({
      id: "pinned",
      label: pinnedMeta.label,
      bytes: pinnedBytes,
      colorVar: "var(--telemetry-pinned)",
      note: pinnedMeta.note,
    });
  }
  segments.push(
    {
      id: "weights",
      label: t(m.segmentWeights),
      bytes: modelWeightsBytes,
      colorVar: "var(--telemetry-weights)",
      note: t(m.segmentWeightsNote),
    },
    {
      id: "kv",
      label: t(m.segmentKv),
      bytes: kvCacheBytes,
      colorVar: "var(--telemetry-kv)",
      note: kvNote,
    },
    {
      id: "compute",
      label: t(m.segmentCompute),
      bytes: computeBufferBytes,
      colorVar: "var(--telemetry-compute)",
      note: t(m.segmentComputeNote),
    },
  );
  if (multimodalBytes > 0) {
    segments.push({
      id: "multimodal",
      label: t(m.segmentMultimodal),
      bytes: multimodalBytes,
      colorVar: "var(--telemetry-multimodal)",
      note: t(m.segmentMultimodalNote),
    });
  }
  if (voiceBytes > 0) {
    segments.push({
      id: "voice",
      label: t(m.segmentVoice),
      bytes: voiceBytes,
      colorVar: "var(--telemetry-voice)",
      note: t(m.segmentVoiceNote),
    });
  }
  if (mode === "uma" || osWiredBytes > 0) {
    segments.push({
      id: "wired",
      label: t(m.segmentWired),
      bytes: osWiredBytes,
      colorVar: "var(--telemetry-wired)",
      note: t(m.segmentWiredNote),
    });
  }
  segments.push({
    id: "apps",
    label: t(m.segmentApps),
    bytes: activeAppsBytes,
    colorVar: "var(--telemetry-apps)",
    note: t(m.segmentAppsNote),
  });
  if (mode === "uma" || compressedBytes > 0) {
    segments.push({
      id: "compressed",
      label: t(m.segmentCompressed),
      bytes: compressedBytes,
      colorVar: "var(--telemetry-compressed)",
      note: t(m.segmentCompressedNote),
      hatch: "compressed",
    });
  }
  segments.push({
    id: "free",
    label: t(m.segmentFree),
    bytes: freeHeadroomBytes,
    colorVar: "var(--telemetry-free)",
    note: t(m.segmentFreeNote),
    hatch: "free",
  });
  return segments;
}

export function MemoryPoolPanel({
  hardware,
  inference,
}: {
  readonly hardware: SystemTelemetryHardware | null | undefined;
  readonly inference: SystemTelemetryInference | null | undefined;
}) {
  const { language, t } = useTranslation();
  const [activeSegmentId, setActiveSegmentId] = useState<string>("weights");

  const memory = hardware?.memory;
  const rawArch = hardware?.architecture;
  const architecture: "uma" | "discrete" | "host" =
    rawArch === "uma" || rawArch === "discrete" || rawArch === "host"
      ? rawArch
      : "host";
  const vramTotalBytes = finiteNumber(memory?.vram_total_bytes);
  const vramUsedBytes = finiteNumber(memory?.vram_used_bytes);
  const totalBytes = finiteNumber(memory?.total_bytes);
  const usedBytes = finiteNumber(memory?.used_bytes);
  const systemRamTotalBytes = finiteNumber(memory?.system_ram_total_bytes) ?? 0;
  const systemRamAvailableBytes = finiteNumber(
    memory?.system_ram_available_bytes,
  );
  const recommendedWorkingSetBytes = finiteNumber(
    memory?.recommended_working_set_bytes,
  );
  const isUma = architecture === "uma";
  const isDiscrete =
    architecture === "discrete" && vramTotalBytes != null && vramTotalBytes > 0;
  const mode: "uma" | "discrete" | "host" = isUma
    ? "uma"
    : isDiscrete
      ? "discrete"
      : "host";
  const primaryTotal = isDiscrete
    ? (vramTotalBytes ?? totalBytes ?? 0)
    : (totalBytes ?? 0);
  const primaryUsed = isDiscrete
    ? Math.min(primaryTotal, Math.max(usedBytes ?? 0, vramUsedBytes ?? 0))
    : (usedBytes ?? 0);
  const hasPrimaryMemory = primaryTotal > 0;

  const kvUsageRatio = finiteNumber(inference?.kv_cache_usage_ratio);
  const liveKvRatioPct =
    kvUsageRatio != null ? Math.round(clampPct(kvUsageRatio * 100)) : null;

  const kvPctForNote =
    finiteNumber(inference?.kv_cache_used_pct) ?? liveKvRatioPct;
  const kvTokensCapacity =
    finiteNumber(inference?.kv_cache_tokens_capacity) ?? 0;

  const kvNote =
    kvTokensCapacity > 0 && kvPctForNote != null
      ? t(m.segmentKvNote, {
          capacity: formatTokenCapacity(kvTokensCapacity),
          pct: formatInteger(kvPctForNote, language),
        })
      : liveKvRatioPct != null
        ? t(m.segmentKvRatioOnlyNote, {
            pct: formatInteger(liveKvRatioPct, language),
          })
        : t(m.segmentKvNoteSimple);

  const segments = buildMemorySegments(
    memory,
    mode,
    primaryTotal,
    primaryUsed,
    kvNote,
    t,
  );
  const selectedSegment =
    segments.find((segment) => segment.id === activeSegmentId) ?? segments[0]!;

  const workingSetPct =
    isUma &&
    recommendedWorkingSetBytes != null &&
    recommendedWorkingSetBytes > 0 &&
    primaryTotal > 0
      ? Math.min(
          99,
          Math.round((recommendedWorkingSetBytes / primaryTotal) * 100),
        )
      : null;

  const pressureLabel =
    memory?.memory_pressure === "normal"
      ? t(m.pressureNormal)
      : memory?.memory_pressure === "warning"
        ? t(m.pressureWarning)
        : memory?.memory_pressure === "critical"
          ? t(m.pressureCritical)
          : null;

  const swapUsedBytes = finiteNumber(memory?.swap_used_bytes);
  const swapIoMbS = finiteNumber(memory?.swap_io_mb_s);
  const swapText =
    swapUsedBytes != null
      ? swapIoMbS != null
        ? t(m.swapSummary, {
            io: formatInteger(swapIoMbS, language),
            used: formatGiB(swapUsedBytes, language),
          })
        : t(m.swapUsedOnly, {
            used: formatGiB(swapUsedBytes, language),
          })
      : null;

  const pinnedRetrievalBytes = finiteNumber(memory?.pinned_retrieval_bytes);
  const rawPinnedSource = memory?.pinned_retrieval_source;
  const pinnedRetrievalSource =
    rawPinnedSource === "measured" ||
    rawPinnedSource === "estimated" ||
    rawPinnedSource === "unavailable"
      ? rawPinnedSource
      : null;
  const pinnedRetrievalState =
    pinnedRetrievalSource === "unavailable"
      ? "unavailable"
      : (pinnedRetrievalBytes ?? 0) > 0
        ? (pinnedRetrievalSource ?? "reserved")
        : "none";

  return (
    <section
      aria-label={t(m.memoryRegion)}
      className="rounded-xl border border-border bg-card p-4"
      data-memory-architecture={architecture}
      data-pinned-retrieval-source={pinnedRetrievalState}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            {isUma
              ? t(m.unifiedMemoryTitle)
              : isDiscrete
                ? t(m.discreteVramTitle)
                : t(m.systemMemoryTitle)}
          </h2>
          <p className="text-xs tabular-nums text-muted-foreground">
            {t(m.memoryUsedOfTotal, {
              total: hasPrimaryMemory
                ? formatGiB(primaryTotal, language)
                : t(m.unavailableValue),
              used: hasPrimaryMemory
                ? formatGiB(primaryUsed, language)
                : t(m.unavailableValue),
            })}
            {isUma &&
            recommendedWorkingSetBytes != null &&
            recommendedWorkingSetBytes > 0
              ? ` \u00b7 ${t(m.memoryWorkingSetSummary, {
                  size: formatGiB(recommendedWorkingSetBytes, language),
                })}`
              : ""}
            {!isDiscrete
              ? ` \u00b7 ${t(m.memorySystemRamFree, {
                  free: hasPrimaryMemory
                    ? formatGiB(systemRamAvailableBytes, language)
                    : t(m.unavailableValue),
                })}`
              : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {liveKvRatioPct != null ? (
            <span
              className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] tabular-nums text-foreground"
              data-kv-usage-ratio=""
            >
              {t(m.kvLiveRatioBadge, {
                pct: formatInteger(liveKvRatioPct, language),
              })}
            </span>
          ) : null}
          {pressureLabel ? (
            <StatusPill tone={pressureTone(memory?.memory_pressure)}>
              {t(m.pressureLabel, { level: pressureLabel })}
            </StatusPill>
          ) : null}
          {swapText ? (
            <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
              {swapText}
            </span>
          ) : null}
        </div>
      </div>

      <MemoryAllocationBar
        language={language}
        onSelect={setActiveSegmentId}
        primaryTotal={primaryTotal}
        segments={segments}
        selectedSegment={selectedSegment}
        workingSetPct={workingSetPct}
        workingSetTooltip={t(m.memoryWorkingSetTooltip)}
      />

      {mode !== "discrete" &&
      memory?.pinned_retrieval_source === "unavailable" ? (
        <p
          className="mt-2 text-xs text-muted-foreground"
          data-pinned-retrieval-unavailable=""
        >
          {t(m.segmentPinnedUnavailableNote)}
        </p>
      ) : null}

      {isDiscrete && memory && systemRamTotalBytes > 0 ? (
        <HostSystemRamBar language={language} memory={memory} />
      ) : null}
    </section>
  );
}

function MemoryAllocationBar({
  language,
  onSelect,
  primaryTotal,
  segments,
  selectedSegment,
  workingSetPct,
  workingSetTooltip,
}: {
  readonly language: Language;
  readonly onSelect: (id: string) => void;
  readonly primaryTotal: number;
  readonly segments: readonly MemorySegment[];
  readonly selectedSegment: MemorySegment;
  readonly workingSetPct: number | null;
  readonly workingSetTooltip: string;
}) {
  return (
    <>
      <div className="relative mt-3 flex h-5 w-full overflow-hidden rounded-lg border border-border bg-muted">
        {segments.map((segment) => {
          const pct =
            primaryTotal > 0 ? (segment.bytes / primaryTotal) * 100 : 0;
          if (pct <= 0.3) return null;
          const active = selectedSegment.id === segment.id;
          return (
            <button
              aria-label={`${segment.label}: ${formatGiB(segment.bytes, language)}`}
              aria-pressed={active}
              className={cn(
                "h-full border-r border-card/80 transition-opacity duration-200 last:border-r-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
                segment.hatch === "free" && "telemetry-hatch-free",
                segment.hatch === "compressed" && "telemetry-hatch-compressed",
                active
                  ? "opacity-100 brightness-105"
                  : "opacity-85 hover:opacity-100",
              )}
              key={segment.id}
              onClick={() => onSelect(segment.id)}
              onFocus={() => onSelect(segment.id)}
              onMouseEnter={() => onSelect(segment.id)}
              style={{
                width: `${pct}%`,
                backgroundColor:
                  segment.hatch === "free" ? "transparent" : segment.colorVar,
              }}
              title={`${segment.label}: ${formatGiB(segment.bytes, language)} (${pct.toFixed(1)}%)`}
              type="button"
            />
          );
        })}
        {workingSetPct != null ? (
          <span
            aria-label={workingSetTooltip}
            className="absolute inset-y-0 z-10 w-0.5 bg-foreground"
            data-working-set-marker=""
            role="img"
            style={{ left: `${workingSetPct}%` }}
            title={workingSetTooltip}
          />
        ) : null}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {segments.map((segment) => (
            <button
              aria-pressed={selectedSegment.id === segment.id}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                selectedSegment.id === segment.id
                  ? "border-foreground/30 bg-muted text-foreground"
                  : "border-transparent bg-muted/40 text-muted-foreground hover:text-foreground",
              )}
              key={segment.id}
              onClick={() => onSelect(segment.id)}
              type="button"
            >
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-xs border",
                  segment.hatch === "free"
                    ? "telemetry-hatch-free border-foreground/25"
                    : "border-border/50",
                  segment.hatch === "compressed" &&
                    "telemetry-hatch-compressed",
                )}
                style={{
                  backgroundColor:
                    segment.hatch === "free" ? "transparent" : segment.colorVar,
                }}
              />
              <span>{segment.label}</span>
              <span className="font-mono text-foreground">
                {formatGiB(segment.bytes, language)}
              </span>
            </button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground">
          <strong className="text-foreground">{selectedSegment.label}:</strong>{" "}
          {selectedSegment.note}
        </span>
      </div>
    </>
  );
}

function HostSystemRamBar({
  language,
  memory,
}: {
  readonly language: Language;
  readonly memory: SystemTelemetryMemory;
}) {
  const { t } = useTranslation();
  const ramTotal = finiteNumber(memory.system_ram_total_bytes) ?? 0;
  const ramUsed = finiteNumber(memory.system_ram_used_bytes) ?? 0;
  const hostRamUsedPct =
    ramTotal > 0 ? clampPct((ramUsed / ramTotal) * 100) : 0;

  return (
    <div
      className="mt-4 border-t border-border/80 pt-3"
      data-discrete-host-ram=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">
          {t(m.hostSystemRamTitle)}
        </span>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          {t(m.memoryUsedOfTotal, {
            total: formatGiB(ramTotal, language),
            used: formatGiB(ramUsed, language),
          })}{" "}
          {"\u00b7"}{" "}
          {t(m.memorySystemRamFree, {
            free: formatGiB(memory.system_ram_available_bytes, language),
          })}
        </span>
      </div>
      <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-muted">
        <span
          className="h-full"
          style={{
            width: `${hostRamUsedPct}%`,
            backgroundColor: "var(--telemetry-apps)",
          }}
        />
      </div>
    </div>
  );
}
