import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  CleanIcon,
  Delete02Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  extractHistoryReclaimPreview,
  getHistoryReclaimBridgeApi,
  type DesktopSummaryWithHistoryReclaim,
  type HistoryReclaimBridgeApi,
  type HistoryReclaimCategory,
  type HistoryReclaimContextViewItem,
  type HistoryReclaimExecuteResult,
  type HistoryReclaimIdleDays,
  type HistoryReclaimMode,
  type HistoryReclaimPreview,
} from "./storage-history-reclaim-client";
import { storageHistoryReclaimMessages as m } from "./storage-history-reclaim.messages";
import {
  formatStorageBytes,
  type DesktopStorageSummary,
} from "./storage-manager-client";

const IDLE_DAY_OPTIONS: readonly HistoryReclaimIdleDays[] = [7, 14, 30];

export interface StorageHistoryReclaimPanelProps {
  /** Optional bridge override for unit tests and visual verification harnesses. */
  readonly api?: HistoryReclaimBridgeApi;
  readonly busy?: boolean;
  readonly desktopSummary?: DesktopStorageSummary;
  readonly isDesktopAvailable: boolean;
  readonly tenantId: string;
}

interface PendingPermanentConfirm {
  readonly scope: "archived_tasks" | "context_views";
  readonly selectedItemIds: readonly string[];
  readonly explicitItemIds: readonly string[];
  readonly itemCount: number;
  readonly totalBytes: number;
}

export function StorageHistoryReclaimPanel({
  api,
  busy = false,
  desktopSummary,
  isDesktopAvailable,
  tenantId,
}: StorageHistoryReclaimPanelProps) {
  const t = useT();
  const queryClient = useQueryClient();

  const bridgeApi = useMemo(() => api ?? getHistoryReclaimBridgeApi(), [api]);
  const summaryPreview = extractHistoryReclaimPreview(desktopSummary);

  const [overridePreview, setOverridePreview] =
    useState<HistoryReclaimPreview | null>(null);
  const [idleDays, setIdleDays] = useState<HistoryReclaimIdleDays>(
    summaryPreview?.idleDays ?? 14,
  );
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<HistoryReclaimExecuteResult | null>(
    null,
  );
  const [selectedArchivedIds, setSelectedArchivedIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [selectedContextIds, setSelectedContextIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [pendingPermanent, setPendingPermanent] =
    useState<PendingPermanentConfirm | null>(null);
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);
  const previewRequestSeqRef = useRef(0);

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setLoadingPreview(false);
    setPolicyBusy(false);
    setActionBusy(false);
    setIdleDays(summaryPreview?.idleDays ?? 14);
    setOverridePreview(null);
    setReceipt(null);
    setErrorMessage(null);
    setSelectedArchivedIds(new Set());
    setSelectedContextIds(new Set());
    setPendingPermanent(null);
  }

  useEffect(() => {
    previewRequestSeqRef.current += 1;
  }, [tenantId]);

  const preview = overridePreview ?? summaryPreview;
  const daemonOnline =
    isDesktopAvailable &&
    (desktopSummary === undefined || desktopSummary.daemonStatus === "online");

  useEffect(() => {
    if (summaryPreview && !overridePreview) {
      setIdleDays(summaryPreview.idleDays);
    }
  }, [overridePreview, summaryPreview]);

  // If Desktop bridge is available online and no preview was embedded in summary yet, load it lazily.
  useEffect(() => {
    if (!daemonOnline || !bridgeApi || preview) return;
    let cancelled = false;
    const reqSeq = ++previewRequestSeqRef.current;
    setLoadingPreview(true);
    void bridgeApi
      .fetchPreview(idleDays)
      .then((fetched) => {
        if (!cancelled && reqSeq === previewRequestSeqRef.current && fetched) {
          setOverridePreview(fetched);
          setIdleDays(fetched.idleDays);
        }
      })
      .catch(() => {
        // Silently degrade if running against an older daemon without Tier 2 routes.
      })
      .finally(() => {
        if (!cancelled && reqSeq === previewRequestSeqRef.current) {
          setLoadingPreview(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bridgeApi, daemonOnline, idleDays, preview]);

  const archivedItems = useMemo(
    () => preview?.archivedTasks.items ?? [],
    [preview],
  );
  const contextItems = useMemo(
    () => preview?.contextViews.items ?? [],
    [preview],
  );

  const eligibleArchivedItems = useMemo(
    () => archivedItems.filter((item) => item.eligible),
    [archivedItems],
  );
  const selectedArchivedList = useMemo(
    () =>
      eligibleArchivedItems.filter((item) => selectedArchivedIds.has(item.id)),
    [eligibleArchivedItems, selectedArchivedIds],
  );
  const selectedArchivedBytes = selectedArchivedList.reduce(
    (sum, item) => sum + item.bytes,
    0,
  );

  const suggestedContextItems = useMemo(
    () => contextItems.filter((item) => item.eligible && item.defaultSuggested),
    [contextItems],
  );
  const selectedContextList = useMemo(
    () =>
      contextItems.filter(
        (item) => item.eligible && selectedContextIds.has(item.id),
      ),
    [contextItems, selectedContextIds],
  );
  const selectedContextBytes = selectedContextList.reduce(
    (sum, item) => sum + item.bytes,
    0,
  );

  // Do not render when in Web-only mode or when neither preview nor bridge is present.
  if (!isDesktopAvailable || (!preview && !loadingPreview && !bridgeApi)) {
    return null;
  }

  function applySummaryToCache(
    nextSummary: DesktopSummaryWithHistoryReclaim | undefined,
  ): void {
    if (!nextSummary) return;
    queryClient.setQueryData(
      ["desktop-storage-summary", tenantId],
      nextSummary,
    );
  }

  async function handleChangeIdleDays(nextDays: HistoryReclaimIdleDays) {
    if (
      !bridgeApi ||
      !daemonOnline ||
      policyBusy ||
      actionBusy ||
      busy ||
      (nextDays === idleDays && preview)
    )
      return;
    const reqSeq = ++previewRequestSeqRef.current;
    setIdleDays(nextDays);
    setErrorMessage(null);
    setSelectedArchivedIds(new Set());
    setSelectedContextIds(new Set());
    setLoadingPreview(true);
    try {
      const fetched = await bridgeApi.fetchPreview(nextDays);
      if (reqSeq !== previewRequestSeqRef.current) return;
      if (!fetched || fetched.idleDays !== nextDays) {
        setIdleDays(preview?.idleDays ?? idleDays);
        setErrorMessage(t(m.errorLoad));
        return;
      }
      setOverridePreview(fetched);
      setIdleDays(fetched.idleDays);
    } catch {
      if (reqSeq !== previewRequestSeqRef.current) return;
      setIdleDays(preview?.idleDays ?? idleDays);
      setErrorMessage(t(m.errorLoad));
    } finally {
      if (reqSeq === previewRequestSeqRef.current) {
        setLoadingPreview(false);
      }
    }
  }

  async function handleToggleAutoHygiene() {
    if (!bridgeApi || !preview || policyBusy || actionBusy || busy) return;
    const reqSeq = ++previewRequestSeqRef.current;
    setPolicyBusy(true);
    setErrorMessage(null);
    const nextEnabled = !preview.policy.enabled;
    try {
      const res = await bridgeApi.updatePolicy({
        enabled: nextEnabled,
        idleDays,
      });
      if (reqSeq !== previewRequestSeqRef.current) return;
      if (res.preview) {
        setOverridePreview(res.preview);
      } else if (res.policy) {
        setOverridePreview({
          ...preview,
          policy: res.policy,
        });
      }
      applySummaryToCache(res.summary);
    } catch {
      if (reqSeq !== previewRequestSeqRef.current) return;
      setErrorMessage(t(m.errorPolicy));
    } finally {
      if (reqSeq === previewRequestSeqRef.current) {
        setPolicyBusy(false);
      }
    }
  }

  async function runReclaim(params: {
    readonly categories: readonly HistoryReclaimCategory[];
    readonly mode: HistoryReclaimMode;
    readonly confirmPermanent?: boolean;
    readonly selectedItemIds?: readonly string[];
    readonly explicitItemIds?: readonly string[];
    readonly clearSelectionScope?: "archived_tasks" | "context_views";
  }) {
    if (
      !bridgeApi ||
      !preview ||
      loadingPreview ||
      policyBusy ||
      actionBusy ||
      busy
    )
      return;
    const reqSeq = ++previewRequestSeqRef.current;
    setActionBusy(true);
    setErrorMessage(null);
    try {
      const res = await bridgeApi.executeReclaim({
        categories: params.categories,
        idleDays: preview.idleDays,
        mode: params.mode,
        ...(params.confirmPermanent ? { confirmPermanent: true } : {}),
        ...(params.selectedItemIds && params.selectedItemIds.length > 0
          ? { selectedItemIds: params.selectedItemIds }
          : {}),
        ...(params.explicitItemIds && params.explicitItemIds.length > 0
          ? { explicitItemIds: params.explicitItemIds }
          : {}),
      });
      if (reqSeq !== previewRequestSeqRef.current) return;
      if (res.result) {
        setReceipt(res.result);
        if (res.result.preview) {
          setOverridePreview(res.result.preview);
        }
      }
      if (res.summary) {
        applySummaryToCache(res.summary);
        if (res.summary.historyReclaim && !res.result?.preview) {
          setOverridePreview(res.summary.historyReclaim);
        }
      }
      if (params.clearSelectionScope === "archived_tasks") {
        setSelectedArchivedIds(new Set());
      } else if (params.clearSelectionScope === "context_views") {
        setSelectedContextIds(new Set());
      }
    } catch {
      if (reqSeq !== previewRequestSeqRef.current) return;
      setErrorMessage(t(m.errorAction));
    } finally {
      if (reqSeq === previewRequestSeqRef.current) {
        setActionBusy(false);
      }
    }
  }

  function toggleArchivedItem(id: string) {
    setSelectedArchivedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleContextItem(id: string) {
    setSelectedContextIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function splitContextSelections(
    items: readonly HistoryReclaimContextViewItem[],
  ) {
    const selectedItemIds: string[] = [];
    const explicitItemIds: string[] = [];
    for (const item of items) {
      if (item.requiresExplicitSelection) {
        explicitItemIds.push(item.id);
      } else {
        selectedItemIds.push(item.id);
      }
    }
    return { selectedItemIds, explicitItemIds };
  }

  function openPermanentConfirm(scope: "archived_tasks" | "context_views") {
    if (scope === "archived_tasks") {
      if (selectedArchivedList.length === 0) return;
      setPendingPermanent({
        scope,
        selectedItemIds: selectedArchivedList.map((item) => item.id),
        explicitItemIds: [],
        itemCount: selectedArchivedList.length,
        totalBytes: selectedArchivedBytes,
      });
      return;
    }
    if (selectedContextList.length === 0) return;
    const { selectedItemIds, explicitItemIds } =
      splitContextSelections(selectedContextList);
    setPendingPermanent({
      scope,
      selectedItemIds,
      explicitItemIds,
      itemCount: selectedContextList.length,
      totalBytes: selectedContextBytes,
    });
  }

  async function handleConfirmPermanentDelete() {
    const pending = pendingPermanent;
    if (!pending) return;
    setPendingPermanent(null);
    await runReclaim({
      categories: [
        pending.scope === "archived_tasks"
          ? "task_workspaces_archived"
          : "context_views_reclaimable",
      ],
      mode: "permanent",
      confirmPermanent: true,
      selectedItemIds: pending.selectedItemIds,
      explicitItemIds: pending.explicitItemIds,
      clearSelectionScope: pending.scope,
    });
  }

  function archivedProtectionBadge(
    reason: string | undefined,
    lockedOrActive: boolean,
    hasDirtyWorktree: boolean,
  ): string | null {
    if (reason === "within_grace_window") return t(m.archivedBadgeGrace);
    if (reason === "active_or_locked" || lockedOrActive) {
      return t(m.archivedBadgeRunning);
    }
    if (reason === "dirty_worktree" || hasDirtyWorktree) {
      return t(m.archivedBadgeUnsaved);
    }
    return null;
  }

  function contextKindBadge(
    kind: HistoryReclaimContextViewItem["kind"],
  ): string {
    switch (kind) {
      case "projection_caches":
        return t(m.contextBadgeRebuildable);
      case "migrated_legacy_playground":
        return t(m.contextBadgeMigrated);
      case "unmigrated_legacy_playground":
        return t(m.contextBadgeUnmigrated);
      case "protected_legacy_artifact":
        return t(m.contextBadgeBackup);
    }
  }

  const controlsDisabled =
    busy ||
    actionBusy ||
    policyBusy ||
    loadingPreview ||
    !daemonOnline ||
    !bridgeApi;
  const stale = preview?.staleCaches;
  const staleHasWork = Boolean(
    stale &&
    (stale.reclaimableBytes > 0 ||
      stale.emptyDirCount > 0 ||
      stale.cleanWorktreeCount > 0 ||
      stale.cacheDirCount > 0),
  );
  const receiptSkippedTotal = receipt?.skippedItems ?? 0;
  const receiptHasWarnings = Boolean(
    receipt &&
    (receiptSkippedTotal > 0 ||
      receipt.errors.length > 0 ||
      receipt.incomplete),
  );

  return (
    <section
      className="flex flex-col divide-y divide-border/60 border-t border-border/60"
      data-testid="storage-history-reclaim-panel"
    >
      {/* Header + Idle Age Threshold Selector (7d / 14d / 30d) */}
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <h3 className="text-[14px] font-semibold text-foreground">
            {t(m.sectionTitle)}
          </h3>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t(m.sectionSubtitle)}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {t(m.idleThresholdLabel)}
          </span>
          <div
            aria-label={t(m.idleThresholdAria)}
            className="inline-flex rounded-lg border border-border/70 bg-muted/35 p-0.5"
            role="group"
          >
            {IDLE_DAY_OPTIONS.map((days) => {
              const active = idleDays === days;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors tabular-nums",
                    active
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid={`history-reclaim-threshold-${days}`}
                  disabled={
                    busy ||
                    actionBusy ||
                    policyBusy ||
                    !daemonOnline ||
                    !bridgeApi
                  }
                  key={days}
                  onClick={() => void handleChangeIdleDays(days)}
                  type="button"
                >
                  {t(m.idleDaysOption, { days })}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Offline or Error Notices */}
      {!daemonOnline ? (
        <div
          className="px-4 py-3 text-xs text-muted-foreground"
          data-testid="history-reclaim-offline"
        >
          {t(m.unavailableNotice)}
        </div>
      ) : null}

      {errorMessage ? (
        <div
          className="flex items-center gap-2 bg-[var(--app-status-danger-surface)] px-4 py-2.5 text-xs text-[var(--app-status-danger-text)]"
          data-testid="history-reclaim-error"
          role="alert"
        >
          <Icon className="shrink-0" icon={Alert02Icon} size={14} />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {/* Reclaim Receipt Banner */}
      {receipt ? (
        <div
          className={cn(
            "px-4 py-3",
            receiptHasWarnings
              ? "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
              : "bg-[var(--app-status-success-surface,hsl(var(--town-success)/0.1))] text-foreground",
          )}
          data-testid="history-reclaim-receipt"
          role="status"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0"
                icon={receiptHasWarnings ? Alert02Icon : CheckmarkCircle02Icon}
                size={15}
              />
              <div className="min-w-0 flex-1 space-y-1 text-xs">
                <div className="text-[13px] font-semibold">
                  {receiptHasWarnings
                    ? t(m.receiptTitlePartial)
                    : t(m.receiptTitle)}
                </div>
                {receipt.incomplete ? <p>{t(m.errorLoad)}</p> : null}
                {receipt.freedBytes > 0 || receipt.cleanedItems > 0 ? (
                  <p
                    className="tabular-nums"
                    data-testid="history-reclaim-receipt-freed"
                  >
                    {t(m.receiptFreedCaches, {
                      size: formatStorageBytes(receipt.freedBytes),
                      count: receipt.cleanedItems,
                    })}
                  </p>
                ) : null}
                {receipt.trashedItems > 0 ? (
                  <p
                    className="tabular-nums"
                    data-testid="history-reclaim-receipt-trashed"
                  >
                    {t(m.receiptMovedToTrash, {
                      count: receipt.trashedItems,
                      size: formatStorageBytes(receipt.trashedBytes),
                    })}
                  </p>
                ) : null}
                {receipt.quarantinedItems > 0 ? (
                  <p
                    className="tabular-nums"
                    data-testid="history-reclaim-receipt-quarantined"
                  >
                    {t(m.receiptMovedToQuarantine, {
                      count: receipt.quarantinedItems,
                      size: formatStorageBytes(receipt.quarantinedBytes),
                    })}
                  </p>
                ) : null}
                {receiptSkippedTotal > 0 ? (
                  <p
                    className="tabular-nums"
                    data-testid="history-reclaim-receipt-skipped"
                  >
                    {t(m.receiptSkippedProtected, {
                      count: receiptSkippedTotal,
                    })}
                  </p>
                ) : null}
                {receipt.unlinkedSymlinks > 0 ? (
                  <p className="tabular-nums">
                    {t(m.receiptUnlinkedHelpers, {
                      count: receipt.unlinkedSymlinks,
                    })}
                  </p>
                ) : null}
              </div>
            </div>
            <Button
              data-voice-close=""
              onClick={() => setReceipt(null)}
              size="compact"
              tone="ghost"
            >
              {t(m.receiptDismiss)}
            </Button>
          </div>
        </div>
      ) : null}

      {loadingPreview && !preview ? (
        <div
          className="px-4 py-4 text-xs text-muted-foreground"
          data-testid="history-reclaim-loading"
        >
          {t(m.loadingPreview)}
        </div>
      ) : preview && daemonOnline ? (
        <div className="divide-y divide-border/50">
          {/* 1. Temporary Caches + Opt-in Auto-Hygiene Toggle (Default OFF) */}
          <div
            className="space-y-3 px-4 py-3.5"
            data-testid="history-reclaim-stale-caches-card"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-[13px] font-semibold text-foreground">
                    {t(m.staleCachesTitle)}
                  </h4>
                  {stale && stale.skippedDirtyWorktreeCount > 0 ? (
                    <span
                      className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)] tabular-nums"
                      data-testid="history-reclaim-stale-dirty-badge"
                    >
                      {t(m.staleCachesProtectedDirty, {
                        count: stale.skippedDirtyWorktreeCount,
                      })}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.staleCachesDesc)}
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground tabular-nums">
                  {staleHasWork && stale
                    ? t(m.staleCachesCounts, {
                        empty: stale.emptyDirCount,
                        copies: stale.cleanWorktreeCount,
                        caches: stale.cacheDirCount,
                      })
                    : t(m.staleCachesEmpty, { days: idleDays })}
                </p>
              </div>

              <Button
                data-testid="history-reclaim-clean-caches-button"
                data-voice-risk="never"
                disabled={controlsDisabled || !staleHasWork}
                loading={actionBusy}
                onClick={() =>
                  void runReclaim({
                    categories: ["task_workspaces_stale_caches"],
                    mode: "trash",
                  })
                }
                size="compact"
                tone="secondary"
              >
                {actionBusy ? null : <Icon icon={CleanIcon} size={13} />}
                {stale && stale.reclaimableBytes > 0
                  ? t(m.staleCachesCleanButton, {
                      size: formatStorageBytes(stale.reclaimableBytes),
                    })
                  : t(m.staleCachesCleanEmptyButton, {
                      count: stale?.emptyDirCount ?? 0,
                    })}
              </Button>
            </div>

            {/* Opt-in Auto-Hygiene Switch (Strictly OFF by default) */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/25 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">
                  {t(m.autoHygieneToggleLabel, { days: idleDays })}
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {t(m.autoHygieneToggleNote)}
                </p>
                {preview.policy.lastAutoRun ? (
                  <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                    {t(m.autoHygieneLastRun, {
                      size: formatStorageBytes(
                        preview.policy.lastAutoRun.reclaimedBytes,
                      ),
                      count: preview.policy.lastAutoRun.cleanedItems,
                    })}
                  </p>
                ) : null}
              </div>

              <button
                aria-checked={preview.policy.enabled}
                aria-label={t(m.autoHygieneToggleLabel, { days: idleDays })}
                className={cn(
                  "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground",
                  preview.policy.enabled
                    ? "border-foreground bg-foreground"
                    : "border-border bg-muted",
                )}
                data-testid="history-reclaim-auto-hygiene-toggle"
                disabled={controlsDisabled}
                onClick={() => void handleToggleAutoHygiene()}
                role="switch"
                type="button"
              >
                <span
                  className={cn(
                    "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
                    preview.policy.enabled
                      ? "translate-x-4"
                      : "translate-x-0.5",
                  )}
                />
              </button>
            </div>
          </div>

          {/* 2. Historical Task Archives (Strictly manual; default OS Trash) */}
          <div
            className="space-y-2.5 px-4 py-3.5"
            data-testid="history-reclaim-archived-card"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <h4 className="text-[13px] font-semibold text-foreground">
                  {t(m.archivedTasksTitle)}
                </h4>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.archivedTasksDesc)}
                </p>
              </div>
              {eligibleArchivedItems.length > 0 ? (
                <div className="flex items-center gap-1.5">
                  {selectedArchivedList.length <
                  eligibleArchivedItems.length ? (
                    <Button
                      data-testid="history-reclaim-archived-select-all"
                      disabled={controlsDisabled}
                      onClick={() =>
                        setSelectedArchivedIds(
                          new Set(eligibleArchivedItems.map((i) => i.id)),
                        )
                      }
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.archivedSelectSuggested)}
                    </Button>
                  ) : (
                    <Button
                      disabled={controlsDisabled}
                      onClick={() => setSelectedArchivedIds(new Set())}
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.archivedClearSelection)}
                    </Button>
                  )}
                </div>
              ) : null}
            </div>

            {archivedItems.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.archivedTasksEmpty, { days: idleDays })}
              </p>
            ) : (
              <>
                <div className="max-h-56 divide-y divide-border/50 overflow-y-auto rounded-lg border border-border/60">
                  {archivedItems.map((item) => {
                    const badge = archivedProtectionBadge(
                      item.protectedReason,
                      item.lockedOrActive,
                      item.hasDirtyWorktree,
                    );
                    const checked =
                      item.eligible && selectedArchivedIds.has(item.id);
                    return (
                      <label
                        className={cn(
                          "flex items-start gap-2.5 px-3 py-2 text-xs transition-colors",
                          item.eligible
                            ? "cursor-pointer hover:bg-muted/30"
                            : "cursor-not-allowed bg-muted/15 opacity-75",
                        )}
                        data-testid={`history-archived-row-${item.taskId}`}
                        key={item.id}
                      >
                        <input
                          checked={checked}
                          className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
                          data-testid={`history-archived-checkbox-${item.taskId}`}
                          disabled={!item.eligible || controlsDisabled}
                          onChange={() => toggleArchivedItem(item.id)}
                          type="checkbox"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">
                              {item.label}
                            </span>
                            {badge ? (
                              <span
                                className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)]"
                                data-testid={`history-archived-badge-${item.taskId}`}
                              >
                                {badge}
                              </span>
                            ) : null}
                            {item.hasBoundLink ? (
                              <span className="rounded-full border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {t(m.archivedBadgeLinked)}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                            {t(m.archivedIdleAge, { days: item.idleDays })}
                          </div>
                        </div>
                        <span className="shrink-0 font-medium text-foreground tabular-nums">
                          {formatStorageBytes(item.bytes)}
                        </span>
                      </label>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t(m.archivedSelectedCount, {
                      count: selectedArchivedList.length,
                      size: formatStorageBytes(selectedArchivedBytes),
                    })}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-testid="history-archived-delete-permanent-button"
                      data-voice-risk="never"
                      disabled={
                        controlsDisabled || selectedArchivedList.length === 0
                      }
                      onClick={() => openPermanentConfirm("archived_tasks")}
                      size="compact"
                      tone="ghost"
                    >
                      <Icon icon={Delete02Icon} size={13} />
                      {t(m.archivedDeletePermanentButton)}
                    </Button>
                    <Button
                      data-testid="history-archived-move-trash-button"
                      data-voice-risk="never"
                      disabled={
                        controlsDisabled || selectedArchivedList.length === 0
                      }
                      loading={actionBusy}
                      onClick={() =>
                        void runReclaim({
                          categories: ["task_workspaces_archived"],
                          mode: "trash",
                          selectedItemIds: selectedArchivedList.map(
                            (i) => i.id,
                          ),
                          clearSelectionScope: "archived_tasks",
                        })
                      }
                      size="compact"
                      tone="primary"
                    >
                      {t(m.archivedMoveToTrashButton)}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* 3. Old Workspace Rebuildable Caches (Strictly manual) */}
          <div
            className="space-y-2.5 px-4 py-3.5"
            data-testid="history-reclaim-context-views-card"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <h4 className="text-[13px] font-semibold text-foreground">
                  {t(m.contextViewsTitle)}
                </h4>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.contextViewsDesc)}
                </p>
              </div>
              {suggestedContextItems.length > 0 ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    data-testid="history-context-select-suggested"
                    disabled={controlsDisabled}
                    onClick={() =>
                      setSelectedContextIds(
                        new Set(suggestedContextItems.map((i) => i.id)),
                      )
                    }
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.contextSelectSuggested)}
                  </Button>
                  {selectedContextList.length > 0 ? (
                    <Button
                      disabled={controlsDisabled}
                      onClick={() => setSelectedContextIds(new Set())}
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.archivedClearSelection)}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>

            {contextItems.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.contextViewsEmpty, { days: idleDays })}
              </p>
            ) : (
              <>
                <div className="max-h-52 divide-y divide-border/50 overflow-y-auto rounded-lg border border-border/60">
                  {contextItems.map((item) => {
                    const checked =
                      item.eligible && selectedContextIds.has(item.id);
                    const lockedBadge = item.lockedOrActive
                      ? t(m.archivedBadgeRunning)
                      : null;
                    return (
                      <label
                        className={cn(
                          "flex items-start gap-2.5 px-3 py-2 text-xs transition-colors",
                          item.eligible
                            ? "cursor-pointer hover:bg-muted/30"
                            : "cursor-not-allowed bg-muted/15 opacity-75",
                        )}
                        data-testid={`history-context-row-${item.id}`}
                        key={item.id}
                      >
                        <input
                          checked={checked}
                          className="mt-0.5 size-3.5 shrink-0 rounded border-border accent-foreground"
                          data-testid={`history-context-checkbox-${item.id}`}
                          disabled={!item.eligible || controlsDisabled}
                          onChange={() => toggleContextItem(item.id)}
                          type="checkbox"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">
                              {item.label}
                            </span>
                            <span
                              className={cn(
                                "rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                                item.requiresExplicitSelection
                                  ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                                  : "border-border/70 bg-muted/50 text-muted-foreground",
                              )}
                            >
                              {contextKindBadge(item.kind)}
                            </span>
                            {lockedBadge ? (
                              <span className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)]">
                                {lockedBadge}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                            {t(m.archivedIdleAge, { days: item.idleDays })}
                          </div>
                        </div>
                        <span className="shrink-0 font-medium text-foreground tabular-nums">
                          {formatStorageBytes(item.bytes)}
                        </span>
                      </label>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t(m.archivedSelectedCount, {
                      count: selectedContextList.length,
                      size: formatStorageBytes(selectedContextBytes),
                    })}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-testid="history-context-delete-permanent-button"
                      data-voice-risk="never"
                      disabled={
                        controlsDisabled || selectedContextList.length === 0
                      }
                      onClick={() => openPermanentConfirm("context_views")}
                      size="compact"
                      tone="ghost"
                    >
                      <Icon icon={Delete02Icon} size={13} />
                      {t(m.contextDeletePermanentButton)}
                    </Button>
                    <Button
                      data-testid="history-context-move-trash-button"
                      data-voice-risk="never"
                      disabled={
                        controlsDisabled || selectedContextList.length === 0
                      }
                      loading={actionBusy}
                      onClick={() => {
                        const { selectedItemIds, explicitItemIds } =
                          splitContextSelections(selectedContextList);
                        void runReclaim({
                          categories: ["context_views_reclaimable"],
                          mode: "trash",
                          selectedItemIds,
                          explicitItemIds,
                          clearSelectionScope: "context_views",
                        });
                      }}
                      size="compact"
                      tone="primary"
                    >
                      {t(m.contextMoveToTrashButton)}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* Explicit Permanent Delete Confirmation Modal */}
      {pendingPermanent ? (
        <ModalDialog
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                data-testid="history-confirm-permanent-cancel"
                data-voice-close=""
                onClick={() => setPendingPermanent(null)}
                size="compact"
                tone="secondary"
              >
                {t(m.confirmPermanentCancel)}
              </Button>
              <Button
                data-testid="history-confirm-permanent-proceed"
                data-voice-risk="never"
                disabled={actionBusy}
                onClick={() => void handleConfirmPermanentDelete()}
                size="compact"
                tone="danger"
              >
                {t(m.confirmPermanentConfirm)}
              </Button>
            </div>
          }
          onClose={() => setPendingPermanent(null)}
          size="sm"
          title={t(m.confirmPermanentTitle)}
        >
          <div className="px-5 py-4 text-xs leading-relaxed">
            <p className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2.5 text-[var(--app-status-danger-text)]">
              {t(m.confirmPermanentBody, {
                count: pendingPermanent.itemCount,
                size: formatStorageBytes(pendingPermanent.totalBytes),
              })}
            </p>
          </div>
        </ModalDialog>
      ) : null}
    </section>
  );
}
