import { RefreshIcon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatUpdatedAt } from "@/lib/date-format";

import {
  computeStorageOverviewMetrics,
  formatStorageBytes,
  type DesktopStorageSummary,
  type StorageSegmentDescriptor,
  type StorageSegmentId,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

export interface StorageOverviewHeaderProps {
  readonly desktopSummary?: DesktopStorageSummary;
  readonly isDesktopAvailable: boolean;
  readonly isRefreshing: boolean;
  readonly mode: "simple" | "expert";
  readonly onChangeMode: (next: "simple" | "expert") => void;
  readonly onRefresh: () => void;
  readonly onSelectSegment: (segment: StorageSegmentDescriptor) => void;
  readonly selectedSegmentId?: StorageSegmentId | null;
  readonly tenantId: string;
  readonly tenantSummary?: TeamHubTenantStorageSummary;
}

export function StorageOverviewHeader({
  desktopSummary,
  isDesktopAvailable,
  isRefreshing,
  mode,
  onChangeMode,
  onRefresh,
  onSelectSegment,
  selectedSegmentId,
  tenantId,
  tenantSummary,
}: StorageOverviewHeaderProps) {
  const translation = useTranslation();
  const { t } = translation;

  const { totalFootprintBytes, segments } = computeStorageOverviewMetrics(
    desktopSummary,
    tenantSummary,
  );
  const nonZeroSegments = segments.filter((seg) => seg.bytes > 0);
  const barDenominator = Math.max(
    nonZeroSegments.reduce((acc, seg) => acc + seg.bytes, 0),
    1,
  );

  function segmentLabel(id: StorageSegmentId): string {
    switch (id) {
      case "library":
        return t(m.bucketLibrary);
      case "assistants":
        return t(m.bucketAssistants);
      case "models":
        return t(m.bucketModels);
      case "database":
        return mode === "simple"
          ? t(m.bucketDatabaseSimple)
          : t(m.bucketDatabaseExpert);
      case "logs_previews":
        return t(m.bucketLogsPreviews);
      case "reclaimable":
        return t(m.bucketReclaimable);
    }
  }

  const lastScannedLabel = desktopSummary?.scannedAtMs
    ? t(m.lastScanned, {
        time: formatUpdatedAt(
          desktopSummary.scannedAtMs,
          undefined,
          translation,
        ),
      })
    : null;

  const modelsHref = `/t/${encodeURIComponent(tenantId)}/settings/models`;
  const daemonOffline =
    isDesktopAvailable && desktopSummary?.daemonStatus === "offline";

  return (
    <section
      className="border-b border-border/60 px-4 py-3.5"
      data-testid="storage-overview-header"
    >
      {/* Top row: Title, status indicator, Simple/Expert toggle, Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            {t(m.heading)}
          </h2>
          {isDesktopAvailable ? (
            <span
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              data-testid="storage-daemon-status"
            >
              <CalmStatusDot
                size="xs"
                tone={daemonOffline ? "attention" : "online"}
              />
              <span className="hidden sm:inline">
                {daemonOffline
                  ? t(m.daemonOfflineLabel)
                  : t(m.daemonOnlineLabel)}
              </span>
            </span>
          ) : (
            <span
              className="inline-flex items-center rounded-full border border-border/80 bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              data-testid="storage-web-mode-badge"
            >
              {t(m.webModeBadge)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {lastScannedLabel ? (
            <span
              className="text-xs text-muted-foreground tabular-nums"
              data-testid="storage-last-scanned"
            >
              {lastScannedLabel}
            </span>
          ) : null}

          <div
            aria-label={t(m.modeToggleAria)}
            className="inline-flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5 text-xs"
            role="group"
          >
            <button
              aria-pressed={mode === "simple"}
              className={cn(
                "rounded px-2 py-0.5 font-medium transition-colors",
                mode === "simple"
                  ? "bg-app-surface text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-testid="storage-mode-simple"
              onClick={() => onChangeMode("simple")}
              type="button"
            >
              {t(m.modeSimple)}
            </button>
            <button
              aria-pressed={mode === "expert"}
              className={cn(
                "rounded px-2 py-0.5 font-medium transition-colors",
                mode === "expert"
                  ? "bg-app-surface text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-testid="storage-mode-expert"
              onClick={() => onChangeMode("expert")}
              type="button"
            >
              {t(m.modeExpert)}
            </button>
          </div>

          <Button
            aria-label={t(m.refresh)}
            data-testid="storage-refresh-button"
            loading={isRefreshing}
            onClick={onRefresh}
            size="compact"
            tone="secondary"
          >
            {isRefreshing ? null : <Icon icon={RefreshIcon} size={13} />}
            {isRefreshing ? t(m.refreshing) : t(m.refresh)}
          </Button>
        </div>
      </div>

      {/* Primary footprint + disk free readout */}
      <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-2">
        <div
          className="text-[20px] font-semibold tracking-[-0.02em] text-foreground tabular-nums"
          data-testid="storage-total-footprint"
        >
          {formatStorageBytes(totalFootprintBytes)}
        </div>
        <div
          className="text-xs text-muted-foreground tabular-nums"
          data-testid="storage-disk-free"
        >
          {desktopSummary?.disk.available
            ? t(m.diskFreeOfTotal, {
                free: formatStorageBytes(desktopSummary.disk.availableBytes),
                total: formatStorageBytes(desktopSummary.disk.totalBytes),
              })
            : t(m.libraryFootprintWeb, {
                size: formatStorageBytes(
                  tenantSummary?.active_unique_bytes ?? 0,
                ),
                count: tenantSummary?.active_documents_count ?? 0,
              })}
        </div>
      </div>

      {/* 5px segmented horizontal attribution bar */}
      <div
        aria-label={t(m.breakdownBarAria)}
        className="mt-3 flex h-[5px] w-full overflow-hidden rounded-full bg-muted/65"
        data-testid="storage-segmented-bar"
        role="img"
      >
        {nonZeroSegments.map((seg) => {
          const widthPct = Math.min(
            100,
            Math.max(1.2, (seg.bytes / barDenominator) * 100),
          );
          const sharePct = Math.round((seg.bytes / barDenominator) * 100);
          return (
            <button
              aria-label={t(m.bucketHoverSummary, {
                label: segmentLabel(seg.id),
                size: formatStorageBytes(seg.bytes),
                pct: sharePct,
              })}
              className={cn(
                "h-full min-w-[4px] cursor-pointer transition-opacity first:rounded-l-full last:rounded-r-full",
                seg.colorClass,
                selectedSegmentId && selectedSegmentId !== seg.id
                  ? "opacity-45"
                  : "opacity-100",
              )}
              data-testid={`storage-bar-segment-${seg.id}`}
              key={seg.id}
              onClick={() => onSelectSegment(seg)}
              style={{ width: `${widthPct}%` }}
              title={t(m.bucketHoverSummary, {
                label: segmentLabel(seg.id),
                size: formatStorageBytes(seg.bytes),
                pct: sharePct,
              })}
              type="button"
            />
          );
        })}
      </div>

      {/* 6-category legend grid (2x3 on desktop for zero label truncation) */}
      <div className="mt-3 grid grid-cols-2 gap-x-5 gap-y-2.5 sm:grid-cols-3">
        {segments.map((seg) => {
          const isSelected = selectedSegmentId === seg.id;
          return (
            <div className="min-w-0" key={seg.id}>
              <button
                className={cn(
                  "group flex w-full flex-col items-start rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted/50",
                  isSelected && "bg-muted/70",
                )}
                data-testid={`storage-legend-${seg.id}`}
                onClick={() => onSelectSegment(seg)}
                type="button"
              >
                <div className="flex w-full items-center gap-1.5 text-xs text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      seg.colorClass,
                    )}
                  />
                  <span className="truncate">{segmentLabel(seg.id)}</span>
                </div>
                <div className="mt-0.5 text-[14px] font-medium tracking-[-0.01em] text-foreground tabular-nums">
                  {formatStorageBytes(seg.bytes)}
                </div>
              </button>
              {seg.id === "models" ? (
                <Link
                  className="mt-0.5 inline-block px-1 text-[11px] font-medium text-app-link underline-offset-2 hover:underline"
                  data-testid="storage-manage-models-link"
                  to={modelsHref}
                >
                  {t(m.manageModelsLink)}
                </Link>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
