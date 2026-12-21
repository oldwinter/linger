import { Alert02Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { showToast } from "@/components/ui/toast-store";
import {
  libraryDocumentsTenantQueryKey,
  libraryTrashQueryKey,
  myDocumentTreeQueryKey,
  sharedDocumentTreeQueryKey,
} from "@/features/library/library-queries";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  StorageCleanupPanel,
  type CleanupExecutionReceipt,
  type CleanupOptionId,
} from "./storage-cleanup-panel";
import { StorageLargeFilesPanel } from "./storage-large-files-panel";
import { StorageLocalDetailsPanel } from "./storage-local-details-panel";
import {
  computeStorageOverviewMetrics,
  getDesktopStorageManagerApi,
  isTrashSnapshotConflict,
  type AllowedStorageFolderTarget,
  type StorageCleanupCategory,
  type StorageSegmentDescriptor,
  type StorageSegmentId,
  type WebDesktopStorageManagerApi,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";
import { StorageOverviewHeader } from "./storage-overview-header";

export type StorageManagerSection = "overview" | "large-files" | "local";

export interface StorageManagerTabProps {
  /** Optional Desktop IPC override for unit tests and visual verification. */
  readonly desktopClient?: WebDesktopStorageManagerApi | null;
  /** Optional initial detail mode override for unit tests. */
  readonly initialView?: "simple" | "expert";
  readonly tenantId: string;
}

export function tenantStorageSummaryQueryKey(tenantId: string) {
  return ["tenant-storage-summary", tenantId] as const;
}

export function StorageManagerTab({
  desktopClient,
  initialView,
  tenantId,
}: StorageManagerTabProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const { client } = useTeamHubRuntime();
  const interfaceMode = useInterfaceMode();

  const resolvedDesktopApi =
    desktopClient === undefined
      ? getDesktopStorageManagerApi()
      : (desktopClient ?? undefined);
  const isDesktopAvailable = Boolean(resolvedDesktopApi);

  const defaultMode: "simple" | "expert" = initialView
    ? initialView
    : (interfaceMode?.simple ?? true)
      ? "simple"
      : "expert";

  const [mode, setMode] = useState<"simple" | "expert">(defaultMode);
  const [trackedDefaultMode, setTrackedDefaultMode] = useState(defaultMode);
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);
  const [activeSection, setActiveSection] =
    useState<StorageManagerSection>("overview");
  const [selectedSegmentId, setSelectedSegmentId] =
    useState<StorageSegmentId | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [batchTrashBusy, setBatchTrashBusy] = useState(false);
  const [openingTarget, setOpeningTarget] =
    useState<AllowedStorageFolderTarget | null>(null);
  const [receipt, setReceipt] = useState<CleanupExecutionReceipt | null>(null);
  const [forceRefreshSeq, setForceRefreshSeq] = useState(0);

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setReceipt(null);
    setSelectedSegmentId(null);
    setActiveSection("overview");
  }
  if (!initialView && trackedDefaultMode !== defaultMode) {
    setTrackedDefaultMode(defaultMode);
    setMode(defaultMode);
  }

  const tenantQuery = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/storage/summary", {
          params: { path: { tenantId } },
        }),
      ),
    queryKey: tenantStorageSummaryQueryKey(tenantId),
    staleTime: 30_000,
  });

  const desktopQuery = useQuery({
    enabled: isDesktopAvailable,
    queryFn: () =>
      resolvedDesktopApi!.getSummary({ forceRefresh: forceRefreshSeq > 0 }),
    queryKey: ["desktop-storage-summary", tenantId, forceRefreshSeq] as const,
    staleTime: 30_000,
  });

  const handleRefresh = useCallback(() => {
    setForceRefreshSeq((n) => n + 1);
    void tenantQuery.refetch();
  }, [tenantQuery]);

  const handleSelectSegment = useCallback((seg: StorageSegmentDescriptor) => {
    setSelectedSegmentId((prev) => (prev === seg.id ? null : seg.id));
    setActiveSection(seg.targetSection);
  }, []);

  const handleRunCleanup = useCallback(
    async (selected: readonly CleanupOptionId[]) => {
      if (selected.length === 0) return;
      setCleanupBusy(true);
      try {
        const beforeMetrics = computeStorageOverviewMetrics(
          desktopQuery.data,
          tenantQuery.data,
        );
        const beforeBytes = beforeMetrics.totalFootprintBytes;

        const includeTrash = selected.includes("empty_library_trash");
        const localCategories = selected.filter(
          (id): id is StorageCleanupCategory => id !== "empty_library_trash",
        );

        let cleanedItems = 0;
        let skippedActiveItems = 0;
        let daemonOfflineSkipped = false;
        let trashConflict = false;
        let freedFromTrash = 0;
        let freedFromLocal = 0;
        const errors: string[] = [];

        let updatedDesktopSummary = desktopQuery.data;
        if (localCategories.length > 0 && resolvedDesktopApi) {
          try {
            const localRes = await resolvedDesktopApi.cleanup({
              categories: localCategories,
            });
            cleanedItems += localRes.cleanedItems;
            skippedActiveItems += localRes.skippedActiveItems;
            freedFromLocal += localRes.freedBytes;
            daemonOfflineSkipped =
              localRes.daemonOfflineSkippedCategories.length > 0;
            errors.push(...localRes.errors);
            updatedDesktopSummary = localRes.summary;
            queryClient.setQueryData(
              ["desktop-storage-summary", tenantId, forceRefreshSeq],
              localRes.summary,
            );
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }

        if (includeTrash && tenantQuery.data?.trash_snapshot_token) {
          try {
            const purgeRes = await teamHubData(
              client.api.POST("/v0/tenants/{tenantId}/library/trash/purge", {
                body: {
                  purge_all: true,
                  expected_snapshot_token:
                    tenantQuery.data.trash_snapshot_token,
                },
                params: { path: { tenantId } },
              }),
            );
            cleanedItems += purgeRes.purged_documents;
            skippedActiveItems += purgeRes.skipped_documents;
            freedFromTrash += purgeRes.freed_bytes;
          } catch (err) {
            if (isTrashSnapshotConflict(err)) {
              trashConflict = true;
            } else {
              errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        }

        // Refresh authoritative post-cleanup snapshots from TeamHub and Desktop.
        const [refreshedTenant] = await Promise.all([
          tenantQuery.refetch(),
          queryClient.invalidateQueries({
            queryKey: libraryTrashQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: libraryDocumentsTenantQueryKey(tenantId),
          }),
        ]);

        const afterMetrics = computeStorageOverviewMetrics(
          updatedDesktopSummary,
          refreshedTenant.data ?? tenantQuery.data,
        );
        const computedDelta = Math.max(
          0,
          beforeBytes - afterMetrics.totalFootprintBytes,
        );
        const freedBytes =
          computedDelta > 0 ? computedDelta : freedFromLocal + freedFromTrash;

        setReceipt({
          beforeBytes,
          afterBytes: afterMetrics.totalFootprintBytes,
          freedBytes,
          cleanedItems,
          skippedActiveItems,
          daemonOfflineSkipped,
          trashConflict,
          errors,
        });
      } finally {
        setCleanupBusy(false);
      }
    },
    [
      client.api,
      desktopQuery.data,
      forceRefreshSeq,
      queryClient,
      resolvedDesktopApi,
      tenantId,
      tenantQuery,
    ],
  );

  const handleBatchTrash = useCallback(
    async (documentIds: readonly string[]) => {
      if (documentIds.length === 0) return;
      setBatchTrashBusy(true);
      try {
        const result = await teamHubData(
          client.api.POST("/v0/documents/batch-trash", {
            body: { document_ids: [...documentIds] },
          }),
        );
        const succeeded = result.succeeded.length;
        const failed = result.failed.length;
        if (failed > 0) {
          showToast({
            message: t(m.largeFilesPartialFailToast, { succeeded, failed }),
            tone: "danger",
          });
        } else if (succeeded > 0) {
          showToast({
            message: t(m.largeFilesMovedToast, { count: succeeded }),
            tone: "success",
          });
        }
        await Promise.all([
          tenantQuery.refetch(),
          queryClient.invalidateQueries({
            queryKey: libraryTrashQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: libraryDocumentsTenantQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: myDocumentTreeQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: sharedDocumentTreeQueryKey(tenantId),
          }),
        ]);
      } finally {
        setBatchTrashBusy(false);
      }
    },
    [client.api, queryClient, t, tenantId, tenantQuery],
  );

  const handleOpenFolder = useCallback(
    async (target: AllowedStorageFolderTarget) => {
      if (!resolvedDesktopApi) return;
      setOpeningTarget(target);
      try {
        const res = await resolvedDesktopApi.openFolder({ target });
        if (!res.ok) {
          showToast({
            message: t(m.localEntryOpenFailed, {
              reason: res.message ?? res.code ?? "unknown",
            }),
            tone: "danger",
          });
        }
      } finally {
        setOpeningTarget(null);
      }
    },
    [resolvedDesktopApi, t],
  );

  const initialLoading =
    tenantQuery.isPending &&
    !tenantQuery.data &&
    (!isDesktopAvailable || (desktopQuery.isPending && !desktopQuery.data));

  if (initialLoading) {
    return (
      <div
        aria-busy="true"
        className="flex flex-col gap-3"
        data-testid="storage-manager-loading"
      >
        <Skeleton className="h-36 w-full rounded-xl" />
        <Skeleton className="h-56 w-full rounded-xl" />
      </div>
    );
  }

  const bothFailed =
    tenantQuery.isError &&
    !tenantQuery.data &&
    (!isDesktopAvailable || (desktopQuery.isError && !desktopQuery.data));

  if (bothFailed) {
    return (
      <section
        className="flex flex-col items-center gap-3 rounded-xl border border-[var(--app-status-danger-border)] bg-app-surface px-6 py-10 text-center"
        data-testid="storage-manager-error"
        role="alert"
      >
        <div className="flex size-10 items-center justify-center rounded-full bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]">
          <Icon icon={Alert02Icon} size={20} />
        </div>
        <h2 className="text-base font-semibold text-foreground">
          {t(m.loadFailedTitle)}
        </h2>
        <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
          {t(m.loadFailedBody)}
        </p>
        <Button onClick={handleRefresh} size="compact" tone="primary">
          <Icon icon={RefreshIcon} size={13} />
          {t(m.retry)}
        </Button>
      </section>
    );
  }

  const sections: ReadonlyArray<{
    readonly id: StorageManagerSection;
    readonly label: string;
    readonly badge?: number;
  }> = [
    { id: "overview", label: t(m.sectionOverview) },
    {
      id: "large-files",
      label: t(m.sectionLargeFiles),
      badge: tenantQuery.data?.active_documents_count,
    },
    { id: "local", label: t(m.sectionLocalFolders) },
  ];

  const isRefreshing =
    tenantQuery.isFetching || (isDesktopAvailable && desktopQuery.isFetching);

  return (
    <div
      className="overflow-hidden rounded-xl border border-border/80 bg-app-surface"
      data-storage-mode={mode}
      data-testid="storage-manager-root"
    >
      <StorageOverviewHeader
        desktopSummary={desktopQuery.data}
        isDesktopAvailable={isDesktopAvailable}
        isRefreshing={isRefreshing}
        mode={mode}
        onChangeMode={setMode}
        onRefresh={handleRefresh}
        onSelectSegment={handleSelectSegment}
        selectedSegmentId={selectedSegmentId}
        tenantId={tenantId}
        tenantSummary={tenantQuery.data}
      />

      {/* Flush Orca-style sub-navigation underline tabs */}
      <div
        aria-label={t(m.sectionTabsAria)}
        className="flex items-center gap-1 overflow-x-auto border-b border-border/60 px-3"
        role="tablist"
      >
        {sections.map((section) => {
          const active = activeSection === section.id;
          return (
            <button
              aria-selected={active}
              className={cn(
                "relative inline-flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-xs font-medium transition-colors",
                active
                  ? "text-foreground after:absolute after:right-2 after:bottom-0 after:left-2 after:h-[2px] after:rounded-full after:bg-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-testid={`storage-subtab-${section.id}`}
              key={section.id}
              onClick={() => setActiveSection(section.id)}
              role="tab"
              type="button"
            >
              <span>{section.label}</span>
              {typeof section.badge === "number" && section.badge > 0 ? (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground tabular-nums">
                  {section.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Active section surface */}
      {activeSection === "overview" ? (
        <StorageCleanupPanel
          busy={cleanupBusy}
          desktopSummary={desktopQuery.data}
          isDesktopAvailable={isDesktopAvailable}
          onDismissReceipt={() => setReceipt(null)}
          onRunCleanup={handleRunCleanup}
          receipt={receipt}
          tenantSummary={tenantQuery.data}
        />
      ) : activeSection === "large-files" ? (
        <StorageLargeFilesPanel
          busy={batchTrashBusy}
          onBatchTrash={handleBatchTrash}
          tenantId={tenantId}
          tenantSummary={tenantQuery.data}
        />
      ) : (
        <StorageLocalDetailsPanel
          desktopSummary={desktopQuery.data}
          isDesktopAvailable={isDesktopAvailable}
          mode={mode}
          onOpenFolder={handleOpenFolder}
          openingTarget={openingTarget}
          tenantId={tenantId}
        />
      )}
    </div>
  );
}

export default StorageManagerTab;
