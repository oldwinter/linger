import { Alert02Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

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
import { ModelStorageRelocateCard } from "@/features/local-models/locmodel-ux-lingerx/model-storage-relocate-panel";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import {
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/bootstrap-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  StorageAssistantFoldersPanel,
  type AssistantMigrationConfirmPayload,
  type AssistantMigrationReceipt,
} from "./storage-assistant-folders-panel";
import {
  StorageCleanupPanel,
  type CleanupExecutionReceipt,
  type CleanupOptionId,
  type CleanupReceiptCategoryItem,
  type FrozenCleanupConfirmation,
} from "./storage-cleanup-panel";
import { StorageLargeFilesPanel } from "./storage-large-files-panel";
import { StorageLocalDetailsPanel } from "./storage-local-details-panel";
import {
  assistantWorkspacesQueryKey,
  bumpAssistantWorkspacesReadEpoch,
  computeStorageOverviewMetrics,
  formatSafeStorageError,
  getAssistantWorkspacesReadEpoch,
  getDesktopAssistantWorkspacesApi,
  getDesktopStorageManagerApi,
  isBlockingSyncErrorCode,
  isIndeterminatePurgeError,
  isSummaryHealthyForUnblock,
  isTrashSnapshotConflict,
  resolveActiveBlockingSyncErrorCode,
  resolveAssistantWorkspaceErrorMessage,
  shouldAcceptDesktopSummaryForCache,
  unwrapTrashPurgeCall,
  type AllowedAssistantWorkspaceOpenTarget,
  type AllowedStorageFolderTarget,
  type AssistantWorkspaceSyncErrorCode,
  type DesktopAssistantWorkspacesSummary,
  type DesktopCleanupGenerationFloor,
  type DesktopStorageSummary,
  type StorageCleanupCategory,
  type StorageSegmentDescriptor,
  type StorageSegmentId,
  type WebDesktopAssistantWorkspacesApi,
  type WebDesktopStorageManagerApi,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";
import { StorageOverviewHeader } from "./storage-overview-header";

export type StorageManagerSection =
  | "overview"
  | "assistant-folders"
  | "large-files"
  | "local";

export interface StorageManagerTabProps {
  /** Optional Desktop Assistant Workspaces IPC override for tests and visual verification. */
  readonly assistantWorkspacesClient?: WebDesktopAssistantWorkspacesApi | null;
  /** Optional Desktop IPC override for unit tests and visual verification. */
  readonly desktopClient?: WebDesktopStorageManagerApi | null;
  /** Optional initial detail mode override for unit tests. */
  readonly initialView?: "simple" | "expert";
  readonly tenantId: string;
}

export function tenantStorageSummaryQueryKey(tenantId: string) {
  return ["tenant-storage-summary", tenantId] as const;
}

export function desktopStorageSummaryQueryKey(tenantId: string) {
  return ["desktop-storage-summary", tenantId] as const;
}

// P2-4: Shared per-QueryClient cleanup generation floor so unmount/remount on
// the same QueryClient preserves monotonic scanGeneration protection without
// leaking global state across test QueryClients.
const cleanupFloorsByQueryClient = new WeakMap<
  ReturnType<typeof useQueryClient>,
  Map<string, DesktopCleanupGenerationFloor>
>();

function getCleanupFloor(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
): DesktopCleanupGenerationFloor | undefined {
  return cleanupFloorsByQueryClient.get(queryClient)?.get(tenantId);
}

function setCleanupFloor(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  floor: DesktopCleanupGenerationFloor | undefined,
): void {
  let byTenant = cleanupFloorsByQueryClient.get(queryClient);
  if (!byTenant) {
    if (!floor) return;
    byTenant = new Map();
    cleanupFloorsByQueryClient.set(queryClient, byTenant);
  }
  if (floor) {
    byTenant.set(tenantId, floor);
  } else {
    byTenant.delete(tenantId);
  }
}

export function StorageManagerTab({
  assistantWorkspacesClient,
  desktopClient,
  initialView,
  tenantId,
}: StorageManagerTabProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const { client } = useTeamHubRuntime();
  const interfaceMode = useInterfaceMode();
  const moveViewer = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: false,
    select: (identity) => identity.account.id,
  });

  const resolvedDesktopApi =
    desktopClient === undefined
      ? getDesktopStorageManagerApi()
      : (desktopClient ?? undefined);
  const isDesktopAvailable = Boolean(resolvedDesktopApi);

  const resolvedAssistantWorkspacesApi =
    assistantWorkspacesClient === undefined
      ? getDesktopAssistantWorkspacesApi()
      : (assistantWorkspacesClient ?? undefined);
  const isAssistantWorkspacesAvailable = Boolean(
    resolvedAssistantWorkspacesApi,
  );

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
  const [assistantBusyAction, setAssistantBusyAction] = useState<string | null>(
    null,
  );
  const [migrationReceipt, setMigrationReceipt] =
    useState<AssistantMigrationReceipt | null>(null);
  const [assistantBlockingError, setAssistantBlockingError] = useState<{
    readonly tenantId: string;
    readonly code: AssistantWorkspaceSyncErrorCode;
  } | null>(null);

  // P2-1 & P2-5: Stable query key + monotonic request epoch, (instanceId,
  // scanGeneration) watermark, and cleanup generation floor so late responses
  // from before a cleanup (even if a higher-epoch manual refresh raced during
  // cleanup) or from an old activeHome never overwrite fresher views.
  const forceNextDesktopRefreshRef = useRef(false);
  const desktopEpochRef = useRef(0);
  const activeTenantIdRef = useRef(tenantId);
  const assistantOpGenRef = useRef(0);
  const explicitAssistantRetryTenantRef = useRef<string | null>(null);
  const assistantBlockingErrorRef = useRef<{
    readonly tenantId: string;
    readonly code: AssistantWorkspaceSyncErrorCode;
  } | null>(null);
  const latestDesktopWatermarkRef = useRef<{
    readonly epoch: number;
    readonly tenantId: string;
    readonly instanceId?: string;
    readonly scanGeneration?: number;
  }>({ epoch: 0, tenantId });

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setReceipt(null);
    setMigrationReceipt(null);
    setAssistantBlockingError(null);
    setSelectedSegmentId(null);
    setActiveSection("overview");
  }
  if (!initialView && trackedDefaultMode !== defaultMode) {
    setTrackedDefaultMode(defaultMode);
    setMode(defaultMode);
  }

  useEffect(() => {
    if (activeTenantIdRef.current !== tenantId) {
      activeTenantIdRef.current = tenantId;
      assistantOpGenRef.current += 1;
      assistantBlockingErrorRef.current = null;
    }
    if (latestDesktopWatermarkRef.current.tenantId !== tenantId) {
      desktopEpochRef.current += 1;
      latestDesktopWatermarkRef.current = {
        epoch: desktopEpochRef.current,
        tenantId,
      };
    }
  }, [tenantId]);

  const acceptDesktopSummary = useCallback(
    (
      summary: DesktopStorageSummary,
      reqEpoch: number,
      reqTenantId: string,
    ): boolean => {
      const current = latestDesktopWatermarkRef.current;
      const sharedExisting = queryClient.getQueryData<DesktopStorageSummary>(
        desktopStorageSummaryQueryKey(reqTenantId),
      );
      const sharedFloor = getCleanupFloor(queryClient, reqTenantId);

      // P2-4: Enforce strict per-instanceId scanGeneration monotonicity directly
      // against the shared React Query cache (surviving unmount/remount) AND
      // against any active cleanup generation floor.
      if (
        !shouldAcceptDesktopSummaryForCache(
          sharedExisting,
          summary,
          sharedFloor,
        )
      ) {
        return false;
      }

      if (current.tenantId === reqTenantId) {
        const hasSameInstance =
          summary.instanceId !== undefined &&
          current.instanceId !== undefined &&
          summary.instanceId === current.instanceId;
        const hasGeneration = typeof summary.scanGeneration === "number";

        if (
          hasSameInstance &&
          hasGeneration &&
          typeof current.scanGeneration === "number"
        ) {
          if (summary.scanGeneration < current.scanGeneration) {
            return false;
          }
          if (
            summary.scanGeneration === current.scanGeneration &&
            reqEpoch < current.epoch
          ) {
            return false;
          }
        } else if (reqEpoch < current.epoch) {
          return false;
        }
      }

      // Clear shared cleanup floor once a strictly newer generation (or new instance) lands.
      if (
        sharedFloor &&
        (summary.instanceId !== sharedFloor.instanceId ||
          (typeof summary.scanGeneration === "number" &&
            summary.scanGeneration > sharedFloor.minGeneration))
      ) {
        setCleanupFloor(queryClient, reqTenantId, undefined);
      }

      latestDesktopWatermarkRef.current = {
        epoch: Math.max(
          reqEpoch,
          current.tenantId === reqTenantId ? current.epoch : 0,
        ),
        tenantId: reqTenantId,
        instanceId: summary.instanceId,
        scanGeneration: summary.scanGeneration,
      };
      return true;
    },
    [queryClient],
  );

  const writeDesktopSummaryToCache = useCallback(
    (
      candidate: DesktopStorageSummary,
      reqEpoch: number,
      reqTenantId: string,
    ): DesktopStorageSummary | undefined => {
      if (!acceptDesktopSummary(candidate, reqEpoch, reqTenantId)) {
        return queryClient.getQueryData<DesktopStorageSummary>(
          desktopStorageSummaryQueryKey(reqTenantId),
        );
      }
      const floor = getCleanupFloor(queryClient, reqTenantId);
      let written: DesktopStorageSummary | undefined;
      queryClient.setQueryData<DesktopStorageSummary>(
        desktopStorageSummaryQueryKey(reqTenantId),
        (existing) => {
          if (!shouldAcceptDesktopSummaryForCache(existing, candidate, floor)) {
            written = existing;
            return existing;
          }
          written = candidate;
          return candidate;
        },
      );
      return written;
    },
    [acceptDesktopSummary, queryClient],
  );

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

  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: activeSection === "assistant-folders",
    retry: false,
  });

  const setAssistantBlockingErrorForTenant = useCallback(
    (
      next: {
        readonly tenantId: string;
        readonly code: AssistantWorkspaceSyncErrorCode;
      } | null,
    ) => {
      assistantBlockingErrorRef.current = next;
      setAssistantBlockingError(next);
    },
    [],
  );

  const assistantWorkspacesQuery = useQuery({
    enabled: isAssistantWorkspacesAvailable,
    queryFn: async () => {
      const reqTenant = tenantId;
      const isExplicitRetry =
        explicitAssistantRetryTenantRef.current === reqTenant;
      if (isExplicitRetry) {
        explicitAssistantRetryTenantRef.current = null;
      }
      const reqEpoch = bumpAssistantWorkspacesReadEpoch(queryClient, reqTenant);
      const fetched = await resolvedAssistantWorkspacesApi!.getSummary();
      const queryKey = assistantWorkspacesQueryKey(reqTenant);
      if (
        getAssistantWorkspacesReadEpoch(queryClient, reqTenant) !== reqEpoch
      ) {
        const current =
          queryClient.getQueryData<DesktopAssistantWorkspacesSummary>(queryKey);
        if (current) {
          return current;
        }
        return fetched;
      }
      const currentCached =
        queryClient.getQueryData<DesktopAssistantWorkspacesSummary>(queryKey);
      const activeBlockingCode = resolveActiveBlockingSyncErrorCode(
        assistantBlockingErrorRef.current?.tenantId === reqTenant
          ? assistantBlockingErrorRef.current.code
          : undefined,
        currentCached,
      );
      if (isExplicitRetry && isSummaryHealthyForUnblock(fetched)) {
        if (activeTenantIdRef.current === reqTenant) {
          setAssistantBlockingErrorForTenant(null);
        }
        return fetched;
      }
      // Automatic/background fetches OR explicit retries that still return
      // pending_sync / offline / syncErrorCode must NEVER clear an active
      // blocking error; only a healthy online retry or healthy successful
      // mutation may lift blocking state (Round 11 R11-2, Round 12 R12-2).
      if (activeBlockingCode) {
        const preservedCode = isBlockingSyncErrorCode(fetched.syncErrorCode)
          ? fetched.syncErrorCode
          : activeBlockingCode;
        if (activeTenantIdRef.current === reqTenant) {
          setAssistantBlockingErrorForTenant({
            tenantId: reqTenant,
            code: preservedCode,
          });
        }
        return {
          ...fetched,
          syncErrorCode: preservedCode,
        };
      }
      return fetched;
    },
    queryKey: assistantWorkspacesQueryKey(tenantId),
    staleTime: 30_000,
  });

  const runAuthorizedAssistantRefetch = useCallback(
    async (reqTenantId: string) => {
      const queryKey = assistantWorkspacesQueryKey(reqTenantId);
      await queryClient.cancelQueries({ queryKey });
      if (activeTenantIdRef.current !== reqTenantId) return;
      explicitAssistantRetryTenantRef.current = reqTenantId;
      try {
        await assistantWorkspacesQuery.refetch();
      } finally {
        if (explicitAssistantRetryTenantRef.current === reqTenantId) {
          explicitAssistantRetryTenantRef.current = null;
        }
      }
    },
    [assistantWorkspacesQuery, queryClient],
  );

  const handleRetryAssistantWorkspaces = useCallback(() => {
    if (!isAssistantWorkspacesAvailable) return;
    void runAuthorizedAssistantRefetch(tenantId);
  }, [isAssistantWorkspacesAvailable, runAuthorizedAssistantRefetch, tenantId]);

  const applySucceededAssistantSummary = useCallback(
    (reqTenantId: string, summary: DesktopAssistantWorkspacesSummary) => {
      const queryKey = assistantWorkspacesQueryKey(reqTenantId);
      const currentCached =
        queryClient.getQueryData<DesktopAssistantWorkspacesSummary>(queryKey);
      const existingBlockingCode = resolveActiveBlockingSyncErrorCode(
        assistantBlockingErrorRef.current?.tenantId === reqTenantId
          ? assistantBlockingErrorRef.current.code
          : undefined,
        currentCached,
      );
      bumpAssistantWorkspacesReadEpoch(queryClient, reqTenantId);
      if (isSummaryHealthyForUnblock(summary)) {
        queryClient.setQueryData(queryKey, summary);
        if (activeTenantIdRef.current === reqTenantId) {
          setAssistantBlockingErrorForTenant(null);
        }
        return;
      }
      const preservedCode = isBlockingSyncErrorCode(summary.syncErrorCode)
        ? summary.syncErrorCode
        : existingBlockingCode;
      const mergedSummary: DesktopAssistantWorkspacesSummary = preservedCode
        ? { ...summary, syncErrorCode: preservedCode }
        : summary;
      queryClient.setQueryData(queryKey, mergedSummary);
      if (activeTenantIdRef.current === reqTenantId && preservedCode) {
        setAssistantBlockingErrorForTenant({
          tenantId: reqTenantId,
          code: preservedCode,
        });
      }
    },
    [queryClient, setAssistantBlockingErrorForTenant],
  );

  const applyFailedAssistantMutationSummary = useCallback(
    (
      reqTenantId: string,
      resCode: string | undefined,
      summary: DesktopAssistantWorkspacesSummary | undefined,
    ) => {
      const queryKey = assistantWorkspacesQueryKey(reqTenantId);
      const currentCached =
        queryClient.getQueryData<DesktopAssistantWorkspacesSummary>(queryKey);
      const existingBlockingCode = resolveActiveBlockingSyncErrorCode(
        assistantBlockingErrorRef.current?.tenantId === reqTenantId
          ? assistantBlockingErrorRef.current.code
          : undefined,
        currentCached,
      );
      const nextBlockingCode = isBlockingSyncErrorCode(summary?.syncErrorCode)
        ? summary.syncErrorCode
        : isBlockingSyncErrorCode(resCode)
          ? resCode
          : existingBlockingCode;
      if (summary) {
        bumpAssistantWorkspacesReadEpoch(queryClient, reqTenantId);
        const mergedSummary: DesktopAssistantWorkspacesSummary =
          nextBlockingCode
            ? { ...summary, syncErrorCode: nextBlockingCode }
            : summary;
        queryClient.setQueryData(queryKey, mergedSummary);
        if (activeTenantIdRef.current === reqTenantId && nextBlockingCode) {
          setAssistantBlockingErrorForTenant({
            tenantId: reqTenantId,
            code: nextBlockingCode,
          });
        }
        return;
      }
      if (isBlockingSyncErrorCode(resCode)) {
        bumpAssistantWorkspacesReadEpoch(queryClient, reqTenantId);
        if (activeTenantIdRef.current === reqTenantId) {
          setAssistantBlockingErrorForTenant({
            tenantId: reqTenantId,
            code: resCode,
          });
        }
        queryClient.setQueryData<DesktopAssistantWorkspacesSummary>(
          queryKey,
          (prev) => (prev ? { ...prev, syncErrorCode: resCode } : prev),
        );
      }
    },
    [queryClient, setAssistantBlockingErrorForTenant],
  );

  const desktopQuery = useQuery({
    enabled: isDesktopAvailable,
    queryFn: async () => {
      const forceRefresh = forceNextDesktopRefreshRef.current;
      forceNextDesktopRefreshRef.current = false;
      const reqEpoch = desktopEpochRef.current;
      const fetched = await resolvedDesktopApi!.getSummary({ forceRefresh });
      if (!acceptDesktopSummary(fetched, reqEpoch, tenantId)) {
        const existing = queryClient.getQueryData<DesktopStorageSummary>(
          desktopStorageSummaryQueryKey(tenantId),
        );
        if (existing) {
          return existing;
        }
      }
      return fetched;
    },
    queryKey: desktopStorageSummaryQueryKey(tenantId),
    // P2-4: Derive staleness directly from the cached query object so truncated
    // or incomplete scans stay immediately stale even across unmount/remount.
    staleTime: (query) =>
      query.state.data?.truncated || query.state.data?.incomplete ? 0 : 30_000,
  });

  const handleRetryDesktop = useCallback(() => {
    if (!isDesktopAvailable) return;
    desktopEpochRef.current += 1;
    forceNextDesktopRefreshRef.current = true;
    void queryClient
      .cancelQueries({ queryKey: desktopStorageSummaryQueryKey(tenantId) })
      .then(() => desktopQuery.refetch());
  }, [desktopQuery, isDesktopAvailable, queryClient, tenantId]);

  const handleRetryTenant = useCallback(() => {
    void tenantQuery.refetch();
  }, [tenantQuery]);

  const handleRefresh = useCallback(() => {
    if (isDesktopAvailable) {
      desktopEpochRef.current += 1;
      forceNextDesktopRefreshRef.current = true;
      void queryClient
        .cancelQueries({ queryKey: desktopStorageSummaryQueryKey(tenantId) })
        .then(() => desktopQuery.refetch());
    }
    if (isAssistantWorkspacesAvailable) {
      handleRetryAssistantWorkspaces();
    }
    void tenantQuery.refetch();
  }, [
    desktopQuery,
    handleRetryAssistantWorkspaces,
    isAssistantWorkspacesAvailable,
    isDesktopAvailable,
    queryClient,
    tenantId,
    tenantQuery,
  ]);

  const handleSelectSegment = useCallback((seg: StorageSegmentDescriptor) => {
    setSelectedSegmentId((prev) => (prev === seg.id ? null : seg.id));
    setActiveSection(seg.targetSection);
  }, []);

  const handleRunCleanup = useCallback(
    async (frozen: FrozenCleanupConfirmation) => {
      if (frozen.items.length === 0) return;
      setCleanupBusy(true);
      // P2-5: Advance request epoch, pin cleanup generation floor for the
      // active instance, and cancel any in-flight desktop summary scans so
      // earlier scans (even from a manual refresh during cleanup) can NEVER
      // overwrite the post-cleanup view.
      desktopEpochRef.current += 1;
      const cleanupEpoch = desktopEpochRef.current;
      const preCleanupSummary =
        queryClient.getQueryData<DesktopStorageSummary>(
          desktopStorageSummaryQueryKey(tenantId),
        ) ?? desktopQuery.data;
      if (
        preCleanupSummary?.instanceId !== undefined &&
        typeof preCleanupSummary.scanGeneration === "number"
      ) {
        const prevFloor = getCleanupFloor(queryClient, tenantId);
        const floorGen =
          prevFloor?.instanceId === preCleanupSummary.instanceId
            ? Math.max(
                prevFloor.minGeneration,
                preCleanupSummary.scanGeneration,
              )
            : preCleanupSummary.scanGeneration;
        setCleanupFloor(queryClient, tenantId, {
          instanceId: preCleanupSummary.instanceId,
          minGeneration: floorGen,
        });
        latestDesktopWatermarkRef.current = {
          ...latestDesktopWatermarkRef.current,
          epoch: cleanupEpoch,
          tenantId,
        };
      }
      if (resolvedDesktopApi) {
        await queryClient.cancelQueries({
          queryKey: desktopStorageSummaryQueryKey(tenantId),
        });
      }
      try {
        const beforeMetrics = computeStorageOverviewMetrics(
          desktopQuery.data,
          tenantQuery.data,
        );
        const beforeBytes = beforeMetrics.totalFootprintBytes;

        const includeTrash = frozen.includesTrash;
        const localCategories: StorageCleanupCategory[] = frozen.items
          .map((item) => item.id)
          .filter(
            (id): id is Exclude<CleanupOptionId, "empty_library_trash"> =>
              id !== "empty_library_trash",
          );

        let cleanedItems = 0;
        let skippedItems = 0;
        let skippedActiveItems = 0;
        let daemonOfflineSkipped = false;
        let daemonOutdated = false;
        let daemonOutcomeUnknown = false;
        let localOutcomeUnknown = false;
        let trashOutcomeUnknown = false;
        let trashConflict = false;
        let incomplete =
          preCleanupSummary?.truncated === true ||
          preCleanupSummary?.incomplete === true;
        let freedFromTrash = 0;
        let freedFromLocal = 0;
        const errors: string[] = [];
        const receiptItems: CleanupReceiptCategoryItem[] = [];

        let updatedDesktopSummary = desktopQuery.data;
        if (localCategories.length > 0 && resolvedDesktopApi) {
          try {
            const localRes = await resolvedDesktopApi.cleanup({
              categories: localCategories,
            });
            cleanedItems += localRes.cleanedItems;
            skippedItems += localRes.skippedItems;
            skippedActiveItems += localRes.skippedActiveItems;
            // P1-3: Strictly accumulate confirmed freed bytes from Desktop/Daemon.
            freedFromLocal += localRes.freedBytes;
            if (
              localRes.incomplete ||
              localRes.summary?.truncated ||
              localRes.summary?.incomplete
            ) {
              incomplete = true;
            }
            daemonOfflineSkipped =
              localRes.daemonOfflineSkippedCategories.length > 0;
            daemonOutdated =
              (localRes.daemonOutdatedCategories?.length ?? 0) > 0;
            daemonOutcomeUnknown =
              (localRes.daemonOutcomeUnknownCategories?.length ?? 0) > 0;
            errors.push(...localRes.errors);
            if (localRes.summary) {
              const applied = writeDesktopSummaryToCache(
                localRes.summary,
                cleanupEpoch,
                tenantId,
              );
              if (applied) {
                updatedDesktopSummary = applied;
              }
            }

            // P1-4: Preserve per-category breakdown rows.
            if (localRes.items.length > 0) {
              for (const item of localRes.items) {
                const status =
                  item.status ??
                  (item.errors.length > 0
                    ? item.cleanedItems > 0 || item.freedBytes > 0
                      ? "partial"
                      : "failed"
                    : item.cleanedItems === 0 &&
                        (item.skippedItems > 0 || item.skippedActiveItems > 0)
                      ? "skipped"
                      : "succeeded");
                receiptItems.push({
                  id: item.category,
                  status,
                  freedBytes: item.freedBytes,
                  cleanedItems: item.cleanedItems,
                  skippedItems: item.skippedItems,
                  skippedActiveItems: item.skippedActiveItems,
                  ...(item.errors.length > 0
                    ? { error: item.errors.join("; ") }
                    : {}),
                });
              }
            } else {
              for (const category of localCategories) {
                const isOffline =
                  localRes.daemonOfflineSkippedCategories.includes(category);
                const isUnknown =
                  localRes.daemonOutcomeUnknownCategories?.includes(category) ??
                  false;
                receiptItems.push({
                  id: category,
                  status: isUnknown
                    ? "outcome_unknown"
                    : isOffline
                      ? "skipped"
                      : "succeeded",
                  freedBytes: 0,
                  cleanedItems: 0,
                  skippedItems: 0,
                  skippedActiveItems: 0,
                });
              }
            }
          } catch (err) {
            // P1-4: IPC disconnect/timeout after cleanup submission leaves disk
            // side effects indeterminate -> classify as outcome_unknown.
            const msg = formatSafeStorageError(err);
            localOutcomeUnknown = true;
            errors.push(msg);
            for (const category of localCategories) {
              receiptItems.push({
                id: category,
                status: "outcome_unknown",
                freedBytes: 0,
                cleanedItems: 0,
                skippedItems: 0,
                skippedActiveItems: 0,
                error: msg,
              });
            }
          }
        }

        // P0-2 & P1-2: Submit strictly the FROZEN snapshot token & tenantId and
        // wrap HTTP 2xx body read/JSON parse/incomplete receipt errors into
        // TrashPurgeIndeterminateError (outcome_unknown) while preserving
        // explicit non-2xx TeamHubError statuses (409/4xx/5xx).
        if (includeTrash && frozen.trashSnapshotToken) {
          try {
            const purgeRes = await unwrapTrashPurgeCall(
              client.api.POST("/v0/tenants/{tenantId}/library/trash/purge", {
                body: {
                  purge_all: true,
                  expected_snapshot_token: frozen.trashSnapshotToken,
                },
                params: { path: { tenantId: frozen.tenantId } },
              }),
            );
            cleanedItems += purgeRes.purged_documents;
            skippedItems += purgeRes.skipped_documents;
            skippedActiveItems += purgeRes.skipped_documents;
            freedFromTrash += purgeRes.freed_bytes;
            receiptItems.push({
              id: "empty_library_trash",
              status:
                purgeRes.skipped_documents > 0 && purgeRes.purged_documents > 0
                  ? "partial"
                  : purgeRes.purged_documents === 0 &&
                      purgeRes.skipped_documents > 0
                    ? "skipped"
                    : "succeeded",
              freedBytes: purgeRes.freed_bytes,
              cleanedItems: purgeRes.purged_documents,
              skippedItems: purgeRes.skipped_documents,
              skippedActiveItems: purgeRes.skipped_documents,
            });
          } catch (err) {
            if (isTrashSnapshotConflict(err)) {
              trashConflict = true;
              receiptItems.push({
                id: "empty_library_trash",
                status: "skipped",
                freedBytes: 0,
                cleanedItems: 0,
                skippedItems: frozen.trashCount,
                skippedActiveItems: 0,
              });
            } else if (isIndeterminatePurgeError(err)) {
              // P1-4: Network drop / timeout after submitting purge -> outcome_unknown.
              const msg = formatSafeStorageError(err);
              trashOutcomeUnknown = true;
              errors.push(msg);
              receiptItems.push({
                id: "empty_library_trash",
                status: "outcome_unknown",
                freedBytes: 0,
                cleanedItems: 0,
                skippedItems: 0,
                skippedActiveItems: 0,
                error: msg,
              });
            } else {
              // P1-4: Safe HTTP status + request_id without stack trace.
              const msg = formatSafeStorageError(err);
              errors.push(msg);
              receiptItems.push({
                id: "empty_library_trash",
                status: "failed",
                freedBytes: 0,
                cleanedItems: 0,
                skippedItems: 0,
                skippedActiveItems: 0,
                error: msg,
              });
            }
          }
        }

        // P1-5 & P2-1: Refresh TeamHub + Desktop (re-scanning physical data/artifacts
        // after Trash purge too) and invalidate all related Library/Storage prefixes.
        let refreshFailed = false;
        const desktopRefreshPromise =
          resolvedDesktopApi && includeTrash
            ? resolvedDesktopApi
                .getSummary({ forceRefresh: true })
                .then((freshDesktop) => {
                  if (freshDesktop.truncated || freshDesktop.incomplete) {
                    incomplete = true;
                  }
                  const applied = writeDesktopSummaryToCache(
                    freshDesktop,
                    cleanupEpoch,
                    tenantId,
                  );
                  if (applied) {
                    updatedDesktopSummary = applied;
                  }
                })
                .catch(() => {
                  refreshFailed = true;
                })
            : Promise.resolve();

        const [refreshedTenant] = await Promise.all([
          tenantQuery.refetch(),
          desktopRefreshPromise,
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

        // P1-4: Surface post-cleanup refresh failures explicitly instead of silently ignoring.
        if (refreshedTenant.isError) {
          refreshFailed = true;
        }

        const afterMetrics = computeStorageOverviewMetrics(
          updatedDesktopSummary,
          refreshedTenant.data ?? tenantQuery.data,
        );
        // P1-3: Confirmed freed bytes strictly equal the sum of confirmed deletions
        // from Desktop/Daemon + TeamHub Trash Purge — NEVER global before-minus-after!
        const confirmedFreedBytes = freedFromLocal + freedFromTrash;

        setReceipt({
          beforeBytes,
          afterBytes: afterMetrics.totalFootprintBytes,
          freedBytes: confirmedFreedBytes,
          incomplete,
          cleanedItems,
          skippedItems,
          skippedActiveItems,
          daemonOfflineSkipped,
          daemonOutdated,
          daemonOutcomeUnknown,
          localOutcomeUnknown,
          trashOutcomeUnknown,
          trashConflict,
          refreshFailed,
          items: receiptItems,
          errors,
        });
      } finally {
        setCleanupBusy(false);
      }
    },
    [
      client.api,
      desktopQuery.data,
      queryClient,
      resolvedDesktopApi,
      tenantId,
      tenantQuery,
      writeDesktopSummaryToCache,
    ],
  );

  // P1-6: Wrap batch-trash in full try/catch with explicit error toast and always refresh queries.
  const handleBatchTrash = useCallback(
    async (documentIds: readonly string[]): Promise<boolean> => {
      if (documentIds.length === 0) return false;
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
        return succeeded > 0 && failed === 0;
      } catch (err) {
        showToast({
          message: t(m.largeFilesErrorToast, {
            reason: err instanceof Error ? err.message : String(err),
          }),
          tone: "danger",
        });
        return false;
      } finally {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: tenantStorageSummaryQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: desktopStorageSummaryQueryKey(tenantId),
          }),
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
        setBatchTrashBusy(false);
      }
    },
    [client.api, queryClient, t, tenantId],
  );

  const handleOpenFolder = useCallback(
    async (target: AllowedStorageFolderTarget) => {
      if (!resolvedDesktopApi) return;
      const reqTenantId = tenantId;
      setOpeningTarget(target);
      try {
        const res = await resolvedDesktopApi.openFolder({ target });
        if (activeTenantIdRef.current !== reqTenantId) return;
        if (!res.ok) {
          showToast({
            message: t(m.localEntryOpenFailed, {
              reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
            }),
            tone: "danger",
          });
        }
      } catch {
        if (activeTenantIdRef.current === reqTenantId) {
          showToast({
            message: t(m.localEntryOpenFailed, {
              reason: resolveAssistantWorkspaceErrorMessage("OPEN_FAILED", t),
            }),
            tone: "danger",
          });
        }
      } finally {
        setOpeningTarget(null);
      }
    },
    [resolvedDesktopApi, t, tenantId],
  );

  const handlePickDefaultAssistantRoot = useCallback(async () => {
    if (!resolvedAssistantWorkspacesApi) return;
    const reqTenantId = tenantId;
    const reqGen = ++assistantOpGenRef.current;
    setAssistantBusyAction("default:pick");
    try {
      const res = await resolvedAssistantWorkspacesApi.pickAndSetDefaultRoot();
      if (
        activeTenantIdRef.current !== reqTenantId ||
        assistantOpGenRef.current !== reqGen
      ) {
        return;
      }
      if (res.canceled || res.code === "CANCELLED") return;
      if (!res.ok) {
        applyFailedAssistantMutationSummary(reqTenantId, res.code, res.summary);
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
          }),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        applySucceededAssistantSummary(reqTenantId, res.summary);
      } else {
        await runAuthorizedAssistantRefetch(reqTenantId);
      }
      const pending =
        res.syncState === "pending_sync" ||
        res.summary?.hasPendingSync === true ||
        res.summary?.daemonStatus === "offline";
      showToast({
        message: t(
          pending
            ? m.assistantDefaultSavedPendingToast
            : m.assistantDefaultUpdatedToast,
        ),
        tone: pending ? "neutral" : "success",
      });
    } catch {
      if (
        activeTenantIdRef.current === reqTenantId &&
        assistantOpGenRef.current === reqGen
      ) {
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
          }),
          tone: "danger",
        });
      }
    } finally {
      setAssistantBusyAction(null);
    }
  }, [
    applyFailedAssistantMutationSummary,
    applySucceededAssistantSummary,
    resolvedAssistantWorkspacesApi,
    runAuthorizedAssistantRefetch,
    t,
    tenantId,
  ]);

  const handleResetDefaultAssistantRoot = useCallback(async () => {
    if (!resolvedAssistantWorkspacesApi) return;
    const reqTenantId = tenantId;
    const reqGen = ++assistantOpGenRef.current;
    setAssistantBusyAction("default:reset");
    try {
      const res = await resolvedAssistantWorkspacesApi.resetDefaultRoot();
      if (
        activeTenantIdRef.current !== reqTenantId ||
        assistantOpGenRef.current !== reqGen
      ) {
        return;
      }
      if (!res.ok) {
        applyFailedAssistantMutationSummary(reqTenantId, res.code, res.summary);
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
          }),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        applySucceededAssistantSummary(reqTenantId, res.summary);
      } else {
        await runAuthorizedAssistantRefetch(reqTenantId);
      }
      const pending =
        res.syncState === "pending_sync" ||
        res.summary?.hasPendingSync === true ||
        res.summary?.daemonStatus === "offline";
      showToast({
        message: t(
          pending
            ? m.assistantDefaultResetPendingToast
            : m.assistantDefaultResetToast,
        ),
        tone: pending ? "neutral" : "success",
      });
    } catch {
      if (
        activeTenantIdRef.current === reqTenantId &&
        assistantOpGenRef.current === reqGen
      ) {
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
          }),
          tone: "danger",
        });
      }
    } finally {
      setAssistantBusyAction(null);
    }
  }, [
    applyFailedAssistantMutationSummary,
    applySucceededAssistantSummary,
    resolvedAssistantWorkspacesApi,
    runAuthorizedAssistantRefetch,
    t,
    tenantId,
  ]);

  const handlePickAssistantOverride = useCallback(
    async (agentId: string, displayName: string) => {
      if (!resolvedAssistantWorkspacesApi) return;
      const reqTenantId = tenantId;
      const reqGen = ++assistantOpGenRef.current;
      setAssistantBusyAction(`override:pick:${agentId}`);
      try {
        const res =
          await resolvedAssistantWorkspacesApi.pickAndSetAssistantOverride({
            agentId,
            displayName,
          });
        if (
          activeTenantIdRef.current !== reqTenantId ||
          assistantOpGenRef.current !== reqGen
        ) {
          return;
        }
        if (res.canceled || res.code === "CANCELLED") return;
        if (!res.ok) {
          applyFailedAssistantMutationSummary(
            reqTenantId,
            res.code,
            res.summary,
          );
          showToast({
            message: t(m.assistantActionErrorToast, {
              reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
            }),
            tone: "danger",
          });
          return;
        }
        if (res.summary) {
          applySucceededAssistantSummary(reqTenantId, res.summary);
        } else {
          await runAuthorizedAssistantRefetch(reqTenantId);
        }
        const pending =
          res.syncState === "pending_sync" ||
          res.summary?.hasPendingSync === true ||
          res.summary?.daemonStatus === "offline";
        showToast({
          message: t(
            pending
              ? m.assistantOverrideSavedPendingToast
              : m.assistantOverrideUpdatedToast,
            { name: displayName },
          ),
          tone: pending ? "neutral" : "success",
        });
      } catch {
        if (
          activeTenantIdRef.current === reqTenantId &&
          assistantOpGenRef.current === reqGen
        ) {
          showToast({
            message: t(m.assistantActionErrorToast, {
              reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
            }),
            tone: "danger",
          });
        }
      } finally {
        setAssistantBusyAction(null);
      }
    },
    [
      applyFailedAssistantMutationSummary,
      applySucceededAssistantSummary,
      resolvedAssistantWorkspacesApi,
      runAuthorizedAssistantRefetch,
      t,
      tenantId,
    ],
  );

  const handleClearAssistantOverride = useCallback(
    async (agentId: string, displayName: string) => {
      if (!resolvedAssistantWorkspacesApi) return;
      const reqTenantId = tenantId;
      const reqGen = ++assistantOpGenRef.current;
      setAssistantBusyAction(`override:clear:${agentId}`);
      try {
        const res = await resolvedAssistantWorkspacesApi.clearAssistantOverride(
          { agentId },
        );
        if (
          activeTenantIdRef.current !== reqTenantId ||
          assistantOpGenRef.current !== reqGen
        ) {
          return;
        }
        if (!res.ok) {
          applyFailedAssistantMutationSummary(
            reqTenantId,
            res.code,
            res.summary,
          );
          showToast({
            message: t(m.assistantActionErrorToast, {
              reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
            }),
            tone: "danger",
          });
          return;
        }
        if (res.summary) {
          applySucceededAssistantSummary(reqTenantId, res.summary);
        } else {
          await runAuthorizedAssistantRefetch(reqTenantId);
        }
        const pending =
          res.syncState === "pending_sync" ||
          res.summary?.hasPendingSync === true ||
          res.summary?.daemonStatus === "offline";
        showToast({
          message: t(
            pending
              ? m.assistantOverrideResetPendingToast
              : m.assistantOverrideResetToast,
            { name: displayName },
          ),
          tone: pending ? "neutral" : "success",
        });
      } catch {
        if (
          activeTenantIdRef.current === reqTenantId &&
          assistantOpGenRef.current === reqGen
        ) {
          showToast({
            message: t(m.assistantActionErrorToast, {
              reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
            }),
            tone: "danger",
          });
        }
      } finally {
        setAssistantBusyAction(null);
      }
    },
    [
      applyFailedAssistantMutationSummary,
      applySucceededAssistantSummary,
      resolvedAssistantWorkspacesApi,
      runAuthorizedAssistantRefetch,
      t,
      tenantId,
    ],
  );

  const handleOpenAssistantFolder = useCallback(
    async (
      target: AllowedAssistantWorkspaceOpenTarget,
      agentId?: string,
      displayName?: string,
      migrationId?: string,
    ) => {
      if (!resolvedAssistantWorkspacesApi) return;
      const reqTenantId = tenantId;
      const key = agentId ? `open:${target}:${agentId}` : `open:${target}`;
      setAssistantBusyAction(key);
      try {
        const res = await resolvedAssistantWorkspacesApi.openFolder({
          target,
          ...(agentId ? { agentId } : {}),
          ...(displayName ? { displayName } : {}),
          ...(migrationId ? { migrationId } : {}),
        });
        if (activeTenantIdRef.current !== reqTenantId) return;
        if (!res.ok) {
          if (isBlockingSyncErrorCode(res.code)) {
            const blockingCode = res.code;
            const queryKey = assistantWorkspacesQueryKey(reqTenantId);
            const blockingEpoch = bumpAssistantWorkspacesReadEpoch(
              queryClient,
              reqTenantId,
            );
            setAssistantBlockingErrorForTenant({
              tenantId: reqTenantId,
              code: blockingCode,
            });
            queryClient.setQueryData<DesktopAssistantWorkspacesSummary>(
              queryKey,
              (prev) =>
                prev ? { ...prev, syncErrorCode: blockingCode } : prev,
            );
            await queryClient.cancelQueries({ queryKey });
            if (
              getAssistantWorkspacesReadEpoch(queryClient, reqTenantId) ===
              blockingEpoch
            ) {
              queryClient.setQueryData<DesktopAssistantWorkspacesSummary>(
                queryKey,
                (prev) =>
                  prev ? { ...prev, syncErrorCode: blockingCode } : prev,
              );
            }
          }
          showToast({
            message: t(m.localEntryOpenFailed, {
              reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
            }),
            tone: "danger",
          });
        }
      } catch {
        if (activeTenantIdRef.current === reqTenantId) {
          showToast({
            message: t(m.localEntryOpenFailed, {
              reason: resolveAssistantWorkspaceErrorMessage("OPEN_FAILED", t),
            }),
            tone: "danger",
          });
        }
      } finally {
        setAssistantBusyAction(null);
      }
    },
    [
      queryClient,
      resolvedAssistantWorkspacesApi,
      setAssistantBlockingErrorForTenant,
      t,
      tenantId,
    ],
  );

  const handleMigrateAssistantLegacy = useCallback(
    async (payload: AssistantMigrationConfirmPayload) => {
      if (!resolvedAssistantWorkspacesApi) return;
      const {
        agentId,
        displayName,
        expectedConfigRevision,
        expectedTargetPath,
      } = payload;
      const reqTenantId = tenantId;
      const reqGen = ++assistantOpGenRef.current;
      setAssistantBusyAction(`migrate:${agentId}`);
      try {
        const res = await resolvedAssistantWorkspacesApi.migrateLegacyOutputs({
          agentId,
          displayName,
          ...(expectedConfigRevision !== undefined
            ? { expectedConfigRevision }
            : {}),
          ...(expectedTargetPath ? { expectedTargetPath } : {}),
        });
        if (
          activeTenantIdRef.current !== reqTenantId ||
          assistantOpGenRef.current !== reqGen
        ) {
          return;
        }
        if (!res.ok) {
          if (res.code === "ASSISTANT_ACTIVE") {
            showToast({
              message: t(m.assistantMigrateActiveError, { name: displayName }),
              tone: "danger",
            });
          } else if (res.code === "CONFIG_CONFLICT") {
            showToast({
              message: t(m.assistantMigrateConflictError),
              tone: "danger",
            });
            await assistantWorkspacesQuery.refetch();
          } else if (res.code === "DAEMON_OFFLINE") {
            showToast({
              message: t(m.assistantMigrateOfflineError),
              tone: "danger",
            });
          } else {
            showToast({
              message: t(m.assistantMigrateFailedError, {
                reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
              }),
              tone: "danger",
            });
          }
          return;
        }
        if (res.summary) {
          queryClient.setQueryData(
            assistantWorkspacesQueryKey(reqTenantId),
            res.summary,
          );
        } else {
          await assistantWorkspacesQuery.refetch();
        }
        if (
          activeTenantIdRef.current !== reqTenantId ||
          assistantOpGenRef.current !== reqGen
        ) {
          return;
        }
        setMigrationReceipt({
          agentId,
          agentName: displayName,
          ...(res.migrationId ? { migrationId: res.migrationId } : {}),
          ...(res.status ? { status: res.status } : {}),
          ...(res.destinationPath
            ? { destinationPath: res.destinationPath }
            : {}),
          copiedFiles: res.copiedFiles,
          copiedBytes: res.copiedBytes,
          skippedItems: res.skippedItems,
          errorCodes: res.errorCodes ?? res.errors,
          errors: res.errors,
        });
      } catch {
        if (
          activeTenantIdRef.current === reqTenantId &&
          assistantOpGenRef.current === reqGen
        ) {
          showToast({
            message: t(m.assistantMigrateFailedError, {
              reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
            }),
            tone: "danger",
          });
        }
      } finally {
        setAssistantBusyAction(null);
      }
    },
    [
      assistantWorkspacesQuery,
      queryClient,
      resolvedAssistantWorkspacesApi,
      t,
      tenantId,
    ],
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

  const legacyAssistantsCount = (
    assistantWorkspacesQuery.data?.assistants ?? []
  ).filter((item) => item.legacy.hasLegacyOutputs).length;

  const sections: ReadonlyArray<{
    readonly id: StorageManagerSection;
    readonly label: string;
    readonly badge?: number;
  }> = [
    { id: "overview", label: t(m.sectionOverview) },
    {
      id: "assistant-folders",
      label: t(m.sectionAssistantFolders),
      ...(legacyAssistantsCount > 0 ? { badge: legacyAssistantsCount } : {}),
    },
    {
      id: "large-files",
      label: t(m.sectionLargeFiles),
      badge: tenantQuery.data?.active_documents_count,
    },
    { id: "local", label: t(m.sectionLocalFolders) },
  ];

  const isRefreshing =
    tenantQuery.isFetching ||
    (isDesktopAvailable && desktopQuery.isFetching) ||
    (isAssistantWorkspacesAvailable && assistantWorkspacesQuery.isFetching);

  return (
    <div
      className="overflow-hidden rounded-xl border border-border/80 bg-app-surface"
      data-storage-mode={mode}
      data-testid="storage-manager-root"
    >
      <StorageOverviewHeader
        desktopError={isDesktopAvailable && desktopQuery.isError}
        desktopLoading={isDesktopAvailable && desktopQuery.isPending}
        desktopSummary={desktopQuery.data}
        isDesktopAvailable={isDesktopAvailable}
        isRefreshing={isRefreshing}
        mode={mode}
        onChangeMode={setMode}
        onRefresh={handleRefresh}
        onRetryDesktop={handleRetryDesktop}
        onRetryTenant={handleRetryTenant}
        onSelectSegment={handleSelectSegment}
        selectedSegmentId={selectedSegmentId}
        tenantError={tenantQuery.isError}
        tenantId={tenantId}
        tenantLoading={tenantQuery.isPending}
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
          desktopLoading={isDesktopAvailable && desktopQuery.isPending}
          desktopSummary={desktopQuery.data}
          isDesktopAvailable={isDesktopAvailable}
          onDismissReceipt={() => setReceipt(null)}
          onRunCleanup={handleRunCleanup}
          receipt={receipt}
          tenantId={tenantId}
          tenantLoading={tenantQuery.isPending}
          tenantSummary={tenantQuery.data}
        />
      ) : activeSection === "assistant-folders" ? (
        <StorageAssistantFoldersPanel
          agents={agentsQuery.data?.items ?? []}
          busyActionKey={assistantBusyAction}
          isDesktopAvailable={isAssistantWorkspacesAvailable}
          loadError={
            isAssistantWorkspacesAvailable && assistantWorkspacesQuery.isError
          }
          loading={
            isAssistantWorkspacesAvailable && assistantWorkspacesQuery.isPending
          }
          migrationReceipt={migrationReceipt}
          mode={mode}
          onClearOverride={(id, name) =>
            void handleClearAssistantOverride(id, name)
          }
          onConfigureDropInbox={
            resolvedAssistantWorkspacesApi?.configureDropInbox
              ? (request) =>
                  resolvedAssistantWorkspacesApi.configureDropInbox!(request)
              : undefined
          }
          onDismissMigrationReceipt={() => setMigrationReceipt(null)}
          onGetDropInbox={
            resolvedAssistantWorkspacesApi?.getDropInbox
              ? (request) =>
                  resolvedAssistantWorkspacesApi.getDropInbox!(request)
              : undefined
          }
          onMigrateLegacy={handleMigrateAssistantLegacy}
          onOpenFolder={(target, id, name, migrationId) =>
            void handleOpenAssistantFolder(target, id, name, migrationId)
          }
          onPickDefaultRoot={() => void handlePickDefaultAssistantRoot()}
          onPickOverride={(id, name) =>
            void handlePickAssistantOverride(id, name)
          }
          onResetDefaultRoot={() => void handleResetDefaultAssistantRoot()}
          onRetry={handleRetryAssistantWorkspaces}
          summary={
            assistantWorkspacesQuery.data &&
            assistantBlockingError?.tenantId === tenantId
              ? {
                  ...assistantWorkspacesQuery.data,
                  syncErrorCode: assistantBlockingError.code,
                }
              : assistantWorkspacesQuery.data
          }
          tenantId={tenantId}
        />
      ) : activeSection === "large-files" ? (
        <StorageLargeFilesPanel
          busy={batchTrashBusy}
          onBatchTrash={handleBatchTrash}
          onRetryTenant={handleRetryTenant}
          tenantError={tenantQuery.isError}
          tenantId={tenantId}
          tenantLoading={tenantQuery.isPending}
          tenantSummary={tenantQuery.data}
        />
      ) : (
        <div className="flex flex-col gap-4">
          <StorageLocalDetailsPanel
            desktopError={isDesktopAvailable && desktopQuery.isError}
            desktopLoading={isDesktopAvailable && desktopQuery.isPending}
            desktopSummary={desktopQuery.data}
            isDesktopAvailable={isDesktopAvailable}
            mode={mode}
            onOpenFolder={handleOpenFolder}
            onRetryDesktop={handleRetryDesktop}
            openingTarget={openingTarget}
            tenantId={tenantId}
          />
          <ModelStorageRelocateCard
            detailsScope={{
              id: JSON.stringify([tenantId, moveViewer.data, mode]),
              allowed: Boolean(
                mode === "expert" &&
                isDesktopAvailable &&
                moveViewer.isSuccess &&
                moveViewer.data,
              ),
            }}
          />
        </div>
      )}
    </div>
  );
}

export default StorageManagerTab;
