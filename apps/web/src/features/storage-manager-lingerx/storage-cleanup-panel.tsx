import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  CleanIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { toSafeStorageCount } from "./storage-count-format";
import { StorageHistoryReclaimPanel } from "./storage-history-reclaim-panel";
import {
  formatStorageBytes,
  type DesktopStorageSummary,
  type StorageCleanupCategory,
  type StorageCleanupItemStatus,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

export type CleanupOptionId =
  | Exclude<StorageCleanupCategory, "preview_caches">
  | "empty_library_trash";

export interface FrozenCleanupConfirmation {
  readonly tenantId: string;
  readonly items: readonly {
    readonly id: CleanupOptionId;
    readonly title: string;
    readonly bytes: number;
  }[];
  readonly estimatedBytes: number;
  readonly includesTrash: boolean;
  readonly trashSnapshotToken?: string;
  readonly trashCount: number;
  readonly trashReclaimableBytes: number;
}

export interface CleanupReceiptCategoryItem {
  readonly id: CleanupOptionId | StorageCleanupCategory;
  readonly status: StorageCleanupItemStatus;
  readonly freedBytes: number;
  readonly cleanedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly error?: string;
}

export interface CleanupExecutionReceipt {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly freedBytes: number;
  readonly incomplete: boolean;
  readonly cleanedItems: number;
  readonly skippedItems: number;
  readonly skippedActiveItems: number;
  readonly daemonOfflineSkipped: boolean;
  readonly daemonOutdated: boolean;
  readonly daemonOutcomeUnknown: boolean;
  readonly localOutcomeUnknown: boolean;
  readonly trashOutcomeUnknown: boolean;
  readonly trashConflict: boolean;
  readonly refreshFailed: boolean;
  readonly items: readonly CleanupReceiptCategoryItem[];
  readonly errors: readonly string[];
}

export interface StorageCleanupPanelProps {
  readonly busy: boolean;
  readonly desktopLoading?: boolean;
  readonly desktopSummary?: DesktopStorageSummary;
  readonly isDesktopAvailable: boolean;
  readonly onDismissReceipt: () => void;
  readonly onRunCleanup: (snapshot: FrozenCleanupConfirmation) => Promise<void>;
  readonly receipt: CleanupExecutionReceipt | null;
  readonly tenantId: string;
  readonly tenantLoading?: boolean;
  readonly tenantSummary?: TeamHubTenantStorageSummary;
}

interface CleanupOptionRow {
  readonly id: CleanupOptionId;
  readonly title: string;
  readonly description: string;
  readonly bytes: number;
  readonly available: boolean;
  readonly unavailableReason?: "web" | "daemon_offline";
  readonly activeCount: number;
  readonly metaText?: string;
  readonly isPermanent?: boolean;
}

function reclaimableForEntryKeys(
  desktopSummary: DesktopStorageSummary | undefined,
  keys: readonly string[],
): {
  readonly bytes: number;
  readonly activeCount: number;
  readonly entryCount: number;
} {
  if (!desktopSummary) {
    return { bytes: 0, activeCount: 0, entryCount: 0 };
  }
  let bytes = 0;
  let activeCount = 0;
  let entryCount = 0;
  for (const entry of desktopSummary.entries) {
    if (keys.includes(entry.key)) {
      bytes +=
        Number.isFinite(entry.reclaimableBytes) && entry.reclaimableBytes > 0
          ? entry.reclaimableBytes
          : 0;
      activeCount += toSafeStorageCount(entry.activeCount);
      entryCount += toSafeStorageCount(entry.entryCount);
    }
  }
  return { bytes, activeCount, entryCount };
}

export function StorageCleanupPanel({
  busy,
  desktopLoading = false,
  desktopSummary,
  isDesktopAvailable,
  onDismissReceipt,
  onRunCleanup,
  receipt,
  tenantId,
  tenantLoading = false,
  tenantSummary,
}: StorageCleanupPanelProps) {
  const t = useT();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<CleanupOptionId>>(
    () => new Set<CleanupOptionId>(),
  );
  // P0-2: Freeze full confirmation snapshot at dialog open time (including
  // tenantId & trashSnapshotToken) so background refreshes cannot silently
  // swap what gets purged.
  const [confirmSnapshot, setConfirmSnapshot] =
    useState<FrozenCleanupConfirmation | null>(null);
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setSelectedIds(new Set());
    setConfirmSnapshot(null);
  }

  const daemonOnline =
    isDesktopAvailable && desktopSummary?.daemonStatus === "online";

  function categoryTitle(id: CleanupOptionId | StorageCleanupCategory): string {
    switch (id) {
      case "preview_caches":
        return t(m.catPreviewCachesTitle);
      case "old_logs_and_updates":
        return t(m.catLogsUpdatesTitle);
      case "runtime_homes_idle":
        return t(m.catRuntimeHomesTitle);
      case "operation_tmp_stale":
        return t(m.catOperationTmpTitle);
      case "stale_tool_caches_v2":
        return t(m.catStaleCachesTitle);
      case "empty_library_trash":
        return t(m.catLibraryTrashTitle);
    }
  }

  function statusLabel(status: StorageCleanupItemStatus): string {
    switch (status) {
      case "succeeded":
        return t(m.receiptStatusSucceeded);
      case "partial":
        return t(m.receiptStatusPartial);
      case "skipped":
        return t(m.receiptStatusSkipped);
      case "failed":
        return t(m.receiptStatusFailed);
      case "outcome_unknown":
        return t(m.receiptStatusUnknown);
    }
  }

  // P0-1: artifact-files/ and artifact-folders/ (preview_caches) are strictly
  // excluded from One-Click Safe Cleanup so locally edited copies are never lost.
  const options: readonly CleanupOptionRow[] = useMemo(() => {
    const logsStats = reclaimableForEntryKeys(desktopSummary, [
      "logs_and_updates",
    ]);
    const runtimeStats = reclaimableForEntryKeys(desktopSummary, [
      "runtime_homes",
    ]);
    const opTmpStats = reclaimableForEntryKeys(desktopSummary, [
      "operation_tmp",
    ]);
    const staleCacheStats = reclaimableForEntryKeys(desktopSummary, [
      "computer_tools",
    ]);

    const trashCount = toSafeStorageCount(tenantSummary?.trash_documents_count);
    const trashBytes = tenantSummary?.trash_reclaimable_bytes ?? 0;

    return [
      {
        id: "old_logs_and_updates",
        title: t(m.catLogsUpdatesTitle),
        description: t(m.catLogsUpdatesDesc),
        bytes: logsStats.bytes,
        available: isDesktopAvailable,
        unavailableReason: isDesktopAvailable ? undefined : "web",
        activeCount: logsStats.activeCount,
      },
      {
        id: "runtime_homes_idle",
        title: t(m.catRuntimeHomesTitle),
        description: t(m.catRuntimeHomesDesc),
        bytes: runtimeStats.bytes,
        available: daemonOnline,
        unavailableReason: !isDesktopAvailable
          ? "web"
          : !daemonOnline
            ? "daemon_offline"
            : undefined,
        activeCount: runtimeStats.activeCount,
      },
      {
        id: "operation_tmp_stale",
        title: t(m.catOperationTmpTitle),
        description: t(m.catOperationTmpDesc),
        bytes: opTmpStats.bytes,
        available: daemonOnline,
        unavailableReason: !isDesktopAvailable
          ? "web"
          : !daemonOnline
            ? "daemon_offline"
            : undefined,
        activeCount: opTmpStats.activeCount,
      },
      {
        id: "stale_tool_caches_v2",
        title: t(m.catStaleCachesTitle),
        description: t(m.catStaleCachesDesc),
        bytes: staleCacheStats.bytes,
        available: daemonOnline,
        unavailableReason: !isDesktopAvailable
          ? "web"
          : !daemonOnline
            ? "daemon_offline"
            : undefined,
        activeCount: staleCacheStats.activeCount,
      },
      {
        id: "empty_library_trash",
        title: t(m.catLibraryTrashTitle),
        description: t(m.catLibraryTrashDesc),
        bytes: trashBytes,
        available:
          Boolean(tenantSummary) &&
          trashCount > 0 &&
          Boolean(tenantSummary?.trash_snapshot_token),
        activeCount: 0,
        metaText:
          trashCount > 0
            ? t(m.cleanupTrashCount, { count: trashCount })
            : undefined,
        isPermanent: true,
      },
    ];
  }, [daemonOnline, desktopSummary, isDesktopAvailable, t, tenantSummary]);

  const selectableOptions = useMemo(
    () =>
      options.filter(
        (opt) =>
          opt.available &&
          (opt.bytes > 0 ||
            (opt.id === "empty_library_trash" &&
              toSafeStorageCount(tenantSummary?.trash_documents_count) > 0)),
      ),
    [options, tenantSummary?.trash_documents_count],
  );

  const activeSelected = useMemo(() => {
    const allowed = new Set(selectableOptions.map((o) => o.id));
    const next: CleanupOptionRow[] = [];
    for (const opt of selectableOptions) {
      if (selectedIds.has(opt.id) && allowed.has(opt.id)) {
        next.push(opt);
      }
    }
    return next;
  }, [selectableOptions, selectedIds]);

  const estimatedSelectedBytes = activeSelected.reduce(
    (sum, item) => sum + item.bytes,
    0,
  );

  function toggleItem(id: CleanupOptionId) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function selectAllReclaimable() {
    setSelectedIds(new Set(selectableOptions.map((o) => o.id)));
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  function openConfirmDialog() {
    if (activeSelected.length === 0) return;
    const includesTrash = activeSelected.some(
      (item) => item.id === "empty_library_trash",
    );
    setConfirmSnapshot({
      tenantId,
      items: activeSelected.map((item) => ({
        id: item.id,
        title: item.title,
        bytes: item.bytes,
      })),
      estimatedBytes: estimatedSelectedBytes,
      includesTrash,
      trashSnapshotToken: includesTrash
        ? tenantSummary?.trash_snapshot_token
        : undefined,
      trashCount: toSafeStorageCount(tenantSummary?.trash_documents_count),
      trashReclaimableBytes: tenantSummary?.trash_reclaimable_bytes ?? 0,
    });
  }

  // Detect live drift while the confirmation dialog is open (P0-2).
  const confirmDrifted = Boolean(
    confirmSnapshot &&
    (confirmSnapshot.tenantId !== tenantId ||
      (confirmSnapshot.includesTrash &&
        Boolean(confirmSnapshot.trashSnapshotToken) &&
        tenantSummary?.trash_snapshot_token !==
          confirmSnapshot.trashSnapshotToken)),
  );

  async function handleConfirmRun() {
    const frozen = confirmSnapshot;
    if (!frozen || frozen.items.length === 0) return;
    setConfirmSnapshot(null);
    await onRunCleanup(frozen);
    setSelectedIds(new Set());
  }

  const ordinarySkippedCount = receipt
    ? Math.max(0, receipt.skippedItems - receipt.skippedActiveItems)
    : 0;
  const allItemsFailed = Boolean(
    receipt &&
    receipt.items.length > 0 &&
    receipt.items.every((item) => item.status === "failed"),
  );
  const hasReceiptNotes = Boolean(
    receipt &&
    (receipt.skippedItems > 0 ||
      receipt.skippedActiveItems > 0 ||
      receipt.daemonOfflineSkipped ||
      receipt.daemonOutdated ||
      receipt.daemonOutcomeUnknown ||
      receipt.localOutcomeUnknown ||
      receipt.trashOutcomeUnknown ||
      receipt.trashConflict ||
      receipt.refreshFailed ||
      receipt.incomplete ||
      receipt.errors.length > 0),
  );

  const sourcesStillLoading =
    (isDesktopAvailable && desktopLoading && !desktopSummary) ||
    (tenantLoading && !tenantSummary);

  return (
    <div
      className="flex flex-col divide-y divide-border/60"
      data-testid="storage-cleanup-panel"
    >
      {/* Environment status notice when Web-only or Daemon offline */}
      {!isDesktopAvailable ? (
        <div
          className="bg-muted/35 px-4 py-2.5 text-xs text-muted-foreground"
          data-testid="storage-web-mode-notice"
        >
          {t(m.webModeNotice)}
        </div>
      ) : desktopSummary?.daemonStatus === "offline" ? (
        <div
          className="flex items-start gap-2 bg-[var(--app-status-warning-surface)] px-4 py-2.5 text-xs text-[var(--app-status-warning-text)]"
          data-testid="storage-daemon-offline-notice"
          role="status"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span>{t(m.daemonOfflineNotice)}</span>
        </div>
      ) : null}

      {/* Before / After Cleanup Receipt (P1-3 confirmed freed bytes + P1-4 per-category breakdown) */}
      {receipt ? (
        <div
          className={cn(
            "px-4 py-3",
            allItemsFailed
              ? "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
              : receipt.trashConflict ||
                  receipt.daemonOutdated ||
                  receipt.daemonOutcomeUnknown ||
                  receipt.localOutcomeUnknown ||
                  receipt.trashOutcomeUnknown ||
                  receipt.refreshFailed ||
                  receipt.errors.length > 0
                ? "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                : "bg-[var(--app-status-success-surface,hsl(var(--town-success)/0.1))] text-foreground",
          )}
          data-testid="storage-cleanup-receipt"
          role="status"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0"
                icon={hasReceiptNotes ? Alert02Icon : CheckmarkCircle02Icon}
                size={15}
              />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="text-[13px] font-semibold">
                  {allItemsFailed
                    ? t(m.receiptTitleFailed)
                    : hasReceiptNotes
                      ? t(m.receiptTitlePartial)
                      : t(m.receiptTitle)}
                </div>
                <div
                  className="text-xs font-medium tabular-nums"
                  data-testid="storage-cleanup-receipt-delta"
                >
                  {t(m.receiptBeforeAfter, {
                    before: formatStorageBytes(receipt.beforeBytes),
                    after: formatStorageBytes(receipt.afterBytes),
                    freed: formatStorageBytes(receipt.freedBytes),
                  })}
                </div>
                {receipt.incomplete ? (
                  <p className="text-xs opacity-90">
                    {t(m.receiptIncompleteNote)}
                  </p>
                ) : null}
                {receipt.cleanedItems > 0 ? (
                  <p className="text-xs opacity-85">
                    {t(m.receiptCleanedCount, { count: receipt.cleanedItems })}
                  </p>
                ) : null}
                {receipt.skippedActiveItems > 0 ? (
                  <p
                    className="text-xs"
                    data-testid="storage-cleanup-receipt-skipped"
                  >
                    {t(m.receiptSkippedActive, {
                      count: receipt.skippedActiveItems,
                    })}
                  </p>
                ) : null}
                {ordinarySkippedCount > 0 ? (
                  <p
                    className="text-xs"
                    data-testid="storage-cleanup-receipt-skipped-ordinary"
                  >
                    {t(m.receiptSkippedOrdinary, {
                      count: ordinarySkippedCount,
                    })}
                  </p>
                ) : null}
                {receipt.daemonOfflineSkipped ? (
                  <p className="text-xs">{t(m.receiptDaemonOfflineSkipped)}</p>
                ) : null}
                {receipt.daemonOutdated ? (
                  <p
                    className="text-xs font-medium"
                    data-testid="storage-cleanup-receipt-daemon-outdated"
                  >
                    {t(m.receiptDaemonOutdated)}
                  </p>
                ) : null}
                {receipt.daemonOutcomeUnknown ? (
                  <p
                    className="text-xs font-medium"
                    data-testid="storage-cleanup-receipt-unknown"
                  >
                    {t(m.receiptDaemonUnknown)}
                  </p>
                ) : null}
                {receipt.localOutcomeUnknown ? (
                  <p
                    className="text-xs font-medium"
                    data-testid="storage-cleanup-receipt-local-unknown"
                  >
                    {t(m.receiptLocalUnknown)}
                  </p>
                ) : null}
                {receipt.trashOutcomeUnknown ? (
                  <p
                    className="text-xs font-medium"
                    data-testid="storage-cleanup-receipt-trash-unknown"
                  >
                    {t(m.receiptTrashUnknown)}
                  </p>
                ) : null}
                {receipt.trashConflict ? (
                  <p
                    className="text-xs font-medium"
                    data-testid="storage-cleanup-receipt-conflict"
                  >
                    {t(m.receiptTrashConflict)}
                  </p>
                ) : null}
                {receipt.refreshFailed ? (
                  <p
                    className="text-xs font-medium"
                    data-testid="storage-cleanup-receipt-refresh-failed"
                  >
                    {t(m.receiptRefreshFailed)}
                  </p>
                ) : null}

                {/* Per-category itemized breakdown (P1-4) */}
                {receipt.items.length > 0 ? (
                  <ul
                    className="mt-1 divide-y divide-current/15 rounded-md border border-current/20 bg-background/45 text-xs text-foreground"
                    data-testid="storage-cleanup-receipt-items"
                  >
                    {receipt.items.map((item) => (
                      <li
                        className="flex flex-wrap items-start justify-between gap-2 px-2.5 py-1.5"
                        data-status={item.status}
                        data-testid={`storage-cleanup-receipt-item-${item.id}`}
                        key={item.id}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium">
                              {categoryTitle(item.id)}
                            </span>
                            <span className="rounded-full border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {statusLabel(item.status)}
                            </span>
                          </div>
                          {item.error ? (
                            <p
                              className="mt-0.5 text-[11px] text-[var(--app-status-danger-text)]"
                              data-testid={`storage-cleanup-receipt-error-${item.id}`}
                            >
                              {item.error}
                            </p>
                          ) : null}
                        </div>
                        <span className="shrink-0 font-medium tabular-nums">
                          {formatStorageBytes(item.freedBytes)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
            <Button
              data-voice-close="true"
              onClick={onDismissReceipt}
              size="compact"
              tone="ghost"
            >
              {t(m.receiptDismiss)}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Header strip & select-all action */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold text-foreground">
            {t(m.cleanupTitle)}
          </h3>
          <p
            className="mt-0.5 text-xs text-muted-foreground"
            data-testid={
              selectableOptions.length === 0 && sourcesStillLoading
                ? "storage-cleanup-loading-subtitle"
                : undefined
            }
          >
            {selectableOptions.length > 0
              ? t(m.cleanupSubtitle)
              : sourcesStillLoading
                ? t(m.cleanupLoadingSubtitle)
                : t(m.cleanupNothingReclaimable)}
          </p>
        </div>

        {selectableOptions.length > 0 ? (
          <div className="flex items-center gap-2">
            {activeSelected.length < selectableOptions.length ? (
              <Button
                data-testid="storage-select-all-reclaimable"
                disabled={busy}
                onClick={selectAllReclaimable}
                size="compact"
                tone="ghost"
              >
                {t(m.cleanupSelectAll)}
              </Button>
            ) : (
              <Button
                disabled={busy}
                onClick={clearSelection}
                size="compact"
                tone="ghost"
              >
                {t(m.cleanupClearSelection)}
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {/* Checklist rows */}
      <div className="divide-y divide-border/50">
        {options.map((item) => {
          const isSelectable =
            item.available &&
            (item.bytes > 0 ||
              (item.id === "empty_library_trash" &&
                (tenantSummary?.trash_documents_count ?? 0) > 0));
          const checked = isSelectable && selectedIds.has(item.id);
          return (
            <label
              className={cn(
                "flex items-start gap-3 px-4 py-3 transition-colors",
                isSelectable
                  ? "cursor-pointer hover:bg-muted/35"
                  : "cursor-default opacity-65",
              )}
              data-testid={`storage-cleanup-row-${item.id}`}
              key={item.id}
            >
              <input
                checked={checked}
                className="mt-0.5 size-4 shrink-0 rounded border-border accent-foreground"
                data-testid={`storage-cleanup-checkbox-${item.id}`}
                disabled={!isSelectable || busy}
                onChange={() => toggleItem(item.id)}
                type="checkbox"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-foreground">
                    {item.title}
                  </span>
                  {item.unavailableReason === "web" ? (
                    <span className="rounded-full border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {t(m.cleanupDesktopOnlyTag)}
                    </span>
                  ) : item.unavailableReason === "daemon_offline" ? (
                    <span className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)]">
                      {t(m.cleanupUnavailableOffline)}
                    </span>
                  ) : null}
                  {item.activeCount > 0 ? (
                    <span className="rounded-full border border-border/80 bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                      {t(m.cleanupActiveProtected, { count: item.activeCount })}
                    </span>
                  ) : null}
                  {item.metaText ? (
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {item.metaText}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {item.description}
                </p>
              </div>
              <div className="shrink-0 text-right text-[13px] font-medium text-foreground tabular-nums">
                {formatStorageBytes(item.bytes)}
              </div>
            </label>
          );
        })}
      </div>

      {/* Execution footer */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-muted/20 px-4 py-3">
        <div className="text-xs text-muted-foreground tabular-nums">
          {activeSelected.length > 0 ? (
            <span className="font-medium text-foreground">
              {t(m.cleanupSelectedSummary, {
                size: formatStorageBytes(estimatedSelectedBytes),
              })}{" "}
              · {t(m.cleanupSelectedCount, { count: activeSelected.length })}
            </span>
          ) : (
            <span>{t(m.cleanupSelectedCount, { count: 0 })}</span>
          )}
        </div>

        <Button
          data-testid="storage-run-cleanup-button"
          data-voice-risk="never"
          disabled={busy || activeSelected.length === 0}
          loading={busy}
          onClick={openConfirmDialog}
          size="compact"
          tone="primary"
        >
          {busy ? null : <Icon icon={CleanIcon} size={13} />}
          {busy
            ? t(m.cleanupRunning)
            : estimatedSelectedBytes > 0
              ? t(m.cleanupRunWithSize, {
                  size: formatStorageBytes(estimatedSelectedBytes),
                })
              : t(m.cleanupRunButton)}
        </Button>
      </div>

      {/* Explicit Confirmation Modal backed by frozen snapshot (P0-2) */}
      {confirmSnapshot ? (
        <ModalDialog
          description={t(m.confirmCleanupBody, {
            count: confirmSnapshot.items.length,
            size: formatStorageBytes(confirmSnapshot.estimatedBytes),
          })}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                onClick={() => setConfirmSnapshot(null)}
                size="compact"
                tone="secondary"
              >
                {t(m.confirmCleanupCancel)}
              </Button>
              <Button
                data-testid="storage-confirm-cleanup-proceed"
                data-voice-risk="never"
                disabled={busy || confirmDrifted}
                onClick={() => void handleConfirmRun()}
                size="compact"
                tone={confirmSnapshot.includesTrash ? "danger" : "primary"}
              >
                {t(m.confirmCleanupProceed)}
              </Button>
            </div>
          }
          onClose={() => setConfirmSnapshot(null)}
          size="sm"
          title={t(m.confirmCleanupTitle)}
        >
          <div className="space-y-2.5 px-5 py-4 text-xs">
            <ul className="divide-y divide-border/50 rounded-lg border border-border/70">
              {confirmSnapshot.items.map((item) => (
                <li
                  className="flex items-center justify-between gap-2 px-3 py-2"
                  key={item.id}
                >
                  <span className="font-medium text-foreground">
                    {item.title}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {formatStorageBytes(item.bytes)}
                  </span>
                </li>
              ))}
            </ul>
            {confirmSnapshot.includesTrash ? (
              <p className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-[var(--app-status-danger-text)]">
                {t(m.confirmCleanupTrashWarning, {
                  count: confirmSnapshot.trashCount,
                })}
              </p>
            ) : null}
            {confirmDrifted ? (
              <p
                className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 font-medium text-[var(--app-status-warning-text)]"
                data-testid="storage-confirm-drift-warning"
                role="alert"
              >
                {t(m.confirmCleanupDriftWarning)}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      <StorageHistoryReclaimPanel
        busy={busy}
        desktopSummary={desktopSummary}
        isDesktopAvailable={isDesktopAvailable}
        tenantId={tenantId}
      />
    </div>
  );
}
