import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeUsagePct,
  formatCompactMemory,
  formatResourceMemory,
  formatShortGigabytes,
  type ResourceSnapshot,
} from "./resource-manager-client";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import {
  RESOURCE_SEGMENT_CLASSES,
  resolvePressureCalmTone,
} from "./town-tokens-lingerx/resource-town-tokens";
import { systemTownPolishMessages as polish } from "./town-tokens-lingerx/system-town-polish.messages";

export interface MemoryBucket {
  readonly id: "core" | "agents" | "models" | "other";
  readonly label: string;
  readonly bytes: number;
  readonly colorClass: string;
}

export interface ResourceMemoryHeaderProps {
  readonly mode?: "expert" | "simple";
  readonly snapshot: ResourceSnapshot;
}

/**
 * Flush Orca-style memory summary header with 4 attribution buckets and a thin
 * segmented horizontal bar scaled transparently against host physical RAM.
 */
export function ResourceMemoryHeader({
  mode = "expert",
  snapshot,
}: ResourceMemoryHeaderProps) {
  const t = useT();
  const { host, summary } = snapshot;
  const hasOrphans = summary.orphanCount > 0;
  const pressure = host.memoryPressure;
  const hostUsedPct = computeUsagePct(host.ramUsedBytes, host.ramTotalBytes);
  const standbyAndOtherBytes =
    summary.parkedResidentsBytes + summary.orphanBytes;

  const buckets: readonly MemoryBucket[] = [
    {
      id: "core",
      label: mode === "simple" ? t(m.segCoreEngine) : t(m.bucketCore),
      bytes: summary.coreEngineBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.active,
    },
    {
      id: "agents",
      label: mode === "simple" ? t(m.segActiveTasks) : t(m.bucketAgents),
      bytes: summary.activeTasksBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.cache,
    },
    {
      id: "models",
      label: mode === "simple" ? t(m.segLocalModels) : t(m.bucketModels),
      bytes: summary.localModelsBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.models,
    },
    {
      id: "other",
      label:
        mode === "simple"
          ? hasOrphans && summary.parkedResidentsBytes === 0
            ? t(m.segLeftovers)
            : !hasOrphans
              ? t(m.segStandbyCache)
              : t(m.bucketStandbyOther)
          : t(m.bucketStandbyOther),
      bytes: standbyAndOtherBytes,
      colorClass: hasOrphans
        ? RESOURCE_SEGMENT_CLASSES.leftovers
        : RESOURCE_SEGMENT_CLASSES.core,
    },
  ];

  // Scale bar transparently against host RAM when available so the track
  // reflects actual machine footprint, falling back to LingerX total when 0.
  const barDenominator = Math.max(
    host.ramTotalBytes,
    summary.totalLingerXMemoryBytes,
    1,
  );
  const barSegments = [
    {
      id: "core",
      label: mode === "simple" ? t(m.segCoreEngine) : t(m.bucketCore),
      bytes: summary.coreEngineBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.active,
    },
    {
      id: "agents",
      label: mode === "simple" ? t(m.segActiveTasks) : t(m.bucketAgents),
      bytes: summary.activeTasksBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.cache,
    },
    {
      id: "models",
      label: mode === "simple" ? t(m.segLocalModels) : t(m.bucketModels),
      bytes: summary.localModelsBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.models,
    },
    {
      id: "standby",
      label: t(m.segStandbyCache),
      bytes: summary.parkedResidentsBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.core,
    },
    {
      id: "leftovers",
      label: t(m.segLeftovers),
      bytes: summary.orphanBytes,
      colorClass: RESOURCE_SEGMENT_CLASSES.leftovers,
    },
  ].filter((seg) => seg.bytes > 0);
  const hostTooltip = t(m.memoryHostUsageTooltip, {
    used: formatShortGigabytes(host.ramUsedBytes),
    total: formatShortGigabytes(host.ramTotalBytes),
    pct: hostUsedPct,
  });

  return (
    <section
      className="border-b border-border/60 px-4 py-3.5"
      data-testid="resource-memory-header"
    >
      {/* Top row: Memory heading + managed/total tabular-nums readout */}
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            {t(m.memoryHeading)}
          </h2>
          {pressure !== "normal" ? (
            <CalmStatusDot
              halo={pressure === "critical"}
              size="xs"
              tone={resolvePressureCalmTone(pressure, hasOrphans)}
            />
          ) : null}
        </div>
        <div
          className="shrink-0 text-right tabular-nums"
          data-testid="resource-memory-total"
          title={hostTooltip}
        >
          <span className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            {formatCompactMemory(summary.totalLingerXMemoryBytes)}
          </span>
          <span className="text-[13px] text-muted-foreground">
            {" "}
            / {formatShortGigabytes(host.ramTotalBytes)}
          </span>
        </div>
      </div>

      {/* Category attribution breakdown row */}
      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-4">
        {buckets.map((bucket) => (
          <div className="min-w-0" key={bucket.id}>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  bucket.colorClass,
                )}
              />
              <span className="truncate">{bucket.label}</span>
            </div>
            <div className="mt-0.5 text-[15px] font-medium tracking-[-0.01em] text-foreground tabular-nums">
              {formatCompactMemory(bucket.bytes)}
            </div>
          </div>
        ))}
      </div>

      {/* Thin rounded segmented horizontal progress bar */}
      <div
        aria-label={t(polish.telemetryBreakdownLabel)}
        className="mt-3 flex h-[5px] w-full overflow-hidden rounded-full bg-muted/65"
        data-testid="resource-memory-bar"
        role="img"
      >
        {barSegments.map((seg) => {
          const widthPct = Math.min(
            100,
            Math.max(0.5, (seg.bytes / barDenominator) * 100),
          );
          const sharePct = Math.round(
            (seg.bytes / Math.max(summary.totalLingerXMemoryBytes, 1)) * 100,
          );
          return (
            <div
              className={cn(
                "h-full min-w-[3px] transition-[width] duration-300 first:rounded-l-full last:rounded-r-full",
                seg.colorClass,
              )}
              key={seg.id}
              style={{ width: `${widthPct}%` }}
              title={`${seg.label}: ${formatResourceMemory(seg.bytes)} (${sharePct}%)`}
            />
          );
        })}
      </div>
    </section>
  );
}
