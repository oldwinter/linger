import { Alert02Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatUpdatedAt } from "@/lib/date-format";

import { toSafeStorageCount } from "./storage-count-format";
import {
  computeStorageOverviewMetrics,
  formatStorageBytes,
  type DesktopStorageSummary,
  type StorageSegmentDescriptor,
  type StorageSegmentId,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

export interface StorageOverviewHeaderProps {
  readonly desktopError?: boolean;
  readonly desktopLoading?: boolean;
  readonly desktopSummary?: DesktopStorageSummary;
  readonly isDesktopAvailable: boolean;
  readonly isRefreshing: boolean;
  readonly mode: "simple" | "expert";
  readonly onChangeMode: (next: "simple" | "expert") => void;
  readonly onRefresh: () => void;
  readonly onRetryDesktop?: () => void;
  readonly onRetryTenant?: () => void;
  readonly onSelectSegment: (segment: StorageSegmentDescriptor) => void;
  readonly selectedSegmentId?: StorageSegmentId | null;
  readonly tenantError?: boolean;
  readonly tenantId: string;
  readonly tenantLoading?: boolean;
  readonly tenantSummary?: TeamHubTenantStorageSummary;
}

export function StorageOverviewHeader({
  desktopError = false,
  desktopLoading = false,
  desktopSummary,
  isDesktopAvailable,
  isRefreshing,
  mode,
  onChangeMode,
  onRefresh,
  onRetryDesktop,
  onRetryTenant,
  onSelectSegment,
  selectedSegmentId,
  tenantError = false,
  tenantId,
  tenantLoading = false,
  tenantSummary,
}: StorageOverviewHeaderProps) {
  const translation = useTranslation();
  const { t } = translation;
  const interfaceMode = useInterfaceMode();
  const isEveryday = Boolean(interfaceMode?.simple);
  const effectiveMode = isEveryday ? "simple" : mode;

  const {
    isPhysical,
    totalFootprintBytes,
    standaloneDatabaseBytes,
    barSegments,
    legendItems,
  } = computeStorageOverviewMetrics(desktopSummary, tenantSummary);
  const nonZeroBarSegments = barSegments.filter(
    (seg) => Number.isFinite(seg.bytes) && seg.bytes > 0,
  );
  const barDenominator = Math.max(
    nonZeroBarSegments.reduce((acc, seg) => acc + seg.bytes, 0),
    1,
  );
  const activeDocumentsCount = toSafeStorageCount(
    tenantSummary?.active_documents_count,
  );
  const trashDocumentsCount = toSafeStorageCount(
    tenantSummary?.trash_documents_count,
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
        return effectiveMode === "simple"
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

  const desktopStatusState: "scanning" | "error" | "offline" | "online" =
    desktopLoading && !desktopSummary
      ? "scanning"
      : desktopError
        ? "error"
        : desktopSummary?.daemonStatus === "offline"
          ? "offline"
          : "online";

  return (
    <section
      className="border-b border-border/60 px-4 py-3.5"
      data-testid="storage-overview-header"
    >
      {/* Top row: Title, honest per-source status, Simple/Expert toggle, Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">
            {t(m.heading)}
          </h2>
          {isDesktopAvailable ? (
            <span
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              data-status={desktopStatusState}
              data-testid="storage-daemon-status"
            >
              <CalmStatusDot
                size="xs"
                tone={
                  desktopStatusState === "online"
                    ? "online"
                    : desktopStatusState === "scanning"
                      ? "idle"
                      : "attention"
                }
              />
              <span className="hidden sm:inline">
                {desktopStatusState === "scanning"
                  ? t(m.daemonScanningLabel)
                  : desktopStatusState === "error"
                    ? t(m.daemonErrorLabel)
                    : desktopStatusState === "offline"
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

          {!isEveryday ? (
            <div
              aria-label={t(m.modeToggleAria)}
              className="inline-flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5 text-xs"
              role="group"
            >
              <button
                aria-pressed={mode === "simple"}
                className={cn(
                  "rounded px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
                  "rounded px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
          ) : null}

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

      {/* Independent single-source error notices (P2-2 & P2-3: shown even when stale cache exists) */}
      {isDesktopAvailable && desktopError ? (
        <div
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-[var(--app-status-warning-text)]"
          data-testid="storage-desktop-error-banner"
          role="alert"
        >
          <span className="inline-flex items-center gap-1.5">
            <Icon className="shrink-0" icon={Alert02Icon} size={14} />
            {desktopSummary
              ? t(m.desktopRefreshErrorTitle)
              : t(m.desktopSourceErrorTitle)}
          </span>
          {onRetryDesktop ? (
            <Button onClick={onRetryDesktop} size="compact" tone="secondary">
              {t(m.sourceRetry)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {tenantError ? (
        <div
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-[var(--app-status-warning-text)]"
          data-testid="storage-tenant-error-banner"
          role="alert"
        >
          <span className="inline-flex items-center gap-1.5">
            <Icon className="shrink-0" icon={Alert02Icon} size={14} />
            {tenantSummary
              ? t(m.tenantRefreshErrorTitle)
              : t(m.tenantSourceErrorTitle)}
          </span>
          {onRetryTenant ? (
            <Button onClick={onRetryTenant} size="compact" tone="secondary">
              {t(m.sourceRetry)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {desktopSummary?.truncated ? (
        <div
          className="mt-2.5 flex items-center gap-1.5 text-xs text-muted-foreground"
          data-testid="storage-partial-scan-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={Alert02Icon} size={13} />
          <span>{t(m.partialScanNotice)}</span>
        </div>
      ) : null}

      {/* Primary footprint + disk free readout */}
      <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <div
            className="text-[20px] font-semibold tracking-[-0.02em] text-foreground tabular-nums"
            data-testid="storage-total-footprint"
          >
            {formatStorageBytes(totalFootprintBytes)}
          </div>
          {isPhysical ? (
            <span className="text-xs text-muted-foreground">
              {t(m.physicalDiskLabel)}
            </span>
          ) : null}
        </div>
        <div
          className="text-xs text-muted-foreground tabular-nums"
          data-testid="storage-disk-free"
        >
          {desktopSummary?.disk?.available
            ? t(m.diskFreeOfTotal, {
                free: formatStorageBytes(desktopSummary.disk.availableBytes),
                total: formatStorageBytes(desktopSummary.disk.totalBytes),
              })
            : tenantSummary
              ? t(m.libraryFootprintWeb, {
                  size: formatStorageBytes(tenantSummary.active_unique_bytes),
                  count: activeDocumentsCount,
                })
              : tenantLoading
                ? t(m.refreshing)
                : null}
        </div>
      </div>

      {/* 5px segmented horizontal attribution bar (strictly mutually exclusive segments) */}
      <div
        aria-label={t(m.breakdownBarAria)}
        className="mt-3 flex h-[5px] w-full overflow-hidden rounded-full bg-muted/65"
        data-testid="storage-segmented-bar"
        role={nonZeroBarSegments.length > 0 ? "group" : "img"}
      >
        {nonZeroBarSegments.map((seg) => {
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
              aria-pressed={selectedSegmentId === seg.id}
              className={cn(
                "h-full min-w-[4px] cursor-pointer transition-opacity first:rounded-l-full last:rounded-r-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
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

      {/* 6-item legend grid (5 physical buckets + 1 non-additive reclaimable callout in Desktop mode) */}
      <div className="mt-3 grid grid-cols-2 gap-x-5 gap-y-2.5 sm:grid-cols-3">
        {legendItems.map((seg) => {
          const isSelected = selectedSegmentId === seg.id;
          return (
            <div className="min-w-0" key={seg.id}>
              <button
                aria-pressed={isSelected}
                className={cn(
                  "group flex w-full flex-col items-start rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
                {isPhysical && !seg.inBar ? (
                  <span className="text-[10px] text-muted-foreground">
                    {t(m.bucketReclaimableHint)}
                  </span>
                ) : null}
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

      {/* Separate Logical Library & Trash summary strip (P1-5: honest physical vs logical split) */}
      {isPhysical && tenantSummary ? (
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border/50 pt-2.5 text-xs text-muted-foreground"
          data-testid="storage-logical-summary-strip"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            <span className="font-medium text-foreground">
              {t(m.logicalStripTitle)}
            </span>
            <span>
              {t(m.logicalActiveSummary, {
                count: activeDocumentsCount,
                size: formatStorageBytes(tenantSummary.active_unique_bytes),
              })}
            </span>
            <span>
              {t(m.logicalScopeSplit, {
                owned: formatStorageBytes(
                  tenantSummary.owned?.unique_bytes ?? 0,
                ),
                shared: formatStorageBytes(
                  tenantSummary.shared?.unique_bytes ?? 0,
                ),
              })}
            </span>
            <span>
              {trashDocumentsCount > 0
                ? t(m.logicalTrashSummary, {
                    count: trashDocumentsCount,
                    size: formatStorageBytes(
                      tenantSummary.trash_reclaimable_bytes,
                    ),
                  })
                : t(m.logicalTrashEmpty)}
            </span>
          </div>
          <span className="text-[11px] text-muted-foreground/85">
            {t(m.logicalPhysicalNote)}
          </span>
        </div>
      ) : null}

      {/* P1-6: Pure Web standalone database reference note (never added to logical total/bar) */}
      {!isPhysical && standaloneDatabaseBytes !== null ? (
        <div
          className="mt-3 border-t border-border/50 pt-2 text-xs text-muted-foreground tabular-nums"
          data-testid="storage-web-standalone-database"
        >
          {effectiveMode === "simple"
            ? t(m.standaloneDatabaseSimple, {
                size: formatStorageBytes(standaloneDatabaseBytes),
              })
            : t(m.standaloneDatabaseExpert, {
                size: formatStorageBytes(standaloneDatabaseBytes),
              })}
        </div>
      ) : null}
    </section>
  );
}
