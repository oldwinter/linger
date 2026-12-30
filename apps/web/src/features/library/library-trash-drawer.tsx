import { Delete02Icon, RotateClockwiseIcon } from "@hugeicons/core-free-icons";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { shellExtrasMessages } from "@/features/rooms/shell-extras.messages";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLibraryTrashDocument,
  TeamHubLibraryTrashPage,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { formatDateTime, formatUpdatedAt } from "@/lib/date-format";
import { formatBytes } from "@/lib/format-bytes";

import {
  libraryDocumentsTenantQueryKey,
  libraryTrashQueryKey,
  myDocumentTreeQueryKey,
  sharedDocumentTreeQueryKey,
} from "./library-queries";
import { libraryMessages as m } from "./library.messages";
import { WorkspaceFileIcon } from "./workspace-file-icon";

const TRASH_PAGE_LIMIT = 50;
const MAX_PURGE_CHUNK_SIZE = 200;
const RESTORE_BATCH_CONCURRENCY = 10;

export function useLibraryTrashQuery(
  client: TeamHubClient,
  tenantId: string,
  enabled = true,
) {
  return useQuery({
    enabled,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/library/trash", {
          params: { path: { tenantId }, query: { limit: 1 } },
        }),
      ),
    queryKey: [...libraryTrashQueryKey(tenantId), "badge"] as const,
    staleTime: 30_000,
  });
}

function isTrashSnapshotConflict(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const record = cause as { status?: unknown; code?: unknown };
  return record.status === 409 || record.code === "LIBRARY_TRASH_CHANGED";
}

const RUNTIME_ERROR_NAMES = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

function isRuntimeException(cause: unknown): boolean {
  return cause instanceof Error && RUNTIME_ERROR_NAMES.has(cause.name);
}

function purgeCounts(result: unknown): {
  freed: number;
  purged: number;
  skipped: number;
} | null {
  if (!result || typeof result !== "object") return null;
  const record = result as {
    freed_bytes?: unknown;
    purged_documents?: unknown;
    skipped_documents?: unknown;
  };
  if (typeof record.purged_documents !== "number") return null;
  return {
    freed: typeof record.freed_bytes === "number" ? record.freed_bytes : 0,
    purged: record.purged_documents,
    skipped:
      typeof record.skipped_documents === "number"
        ? record.skipped_documents
        : 0,
  };
}

function trashItemVersionKey(item: TeamHubLibraryTrashDocument): string {
  return typeof item.trashed_at === "string" ? item.trashed_at : "";
}

interface EmptyTrashConfirmState {
  kind: "all";
  snapshotToken: string;
  totalCount: number;
  totalSizeBytes: number;
}

interface SelectedPurgeConfirmState {
  kind: "selected";
  targets: readonly { documentId: string; trashedAt: string }[];
}

type PurgeConfirmState =
  | EmptyTrashConfirmState
  | SelectedPurgeConfirmState
  | null;

export function LibraryTrashDrawer({
  client,
  onClose,
  onRestored,
  tenantId,
}: {
  client: TeamHubClient;
  onClose: () => void;
  onRestored?: () => Promise<unknown>;
  tenantId: string;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const queryClient = useQueryClient();
  const trash = useInfiniteQuery<
    TeamHubLibraryTrashPage,
    Error,
    { pageParams: (string | undefined)[]; pages: TeamHubLibraryTrashPage[] },
    readonly [...ReturnType<typeof libraryTrashQueryKey>, "pages"],
    string | undefined
  >({
    getNextPageParam: (lastPage, _allPages, _lastPageParam, allPageParams) => {
      const next = lastPage?.page?.has_more
        ? lastPage.page.next_cursor
        : undefined;
      return next && !allPageParams.includes(next) ? next : undefined;
    },
    initialPageParam: undefined,
    queryFn: ({ pageParam }): Promise<TeamHubLibraryTrashPage> =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/library/trash", {
          params: {
            path: { tenantId },
            query: {
              ...(pageParam ? { cursor: pageParam } : {}),
              limit: TRASH_PAGE_LIMIT,
            },
          },
        }),
      ),
    queryKey: [...libraryTrashQueryKey(tenantId), "pages"] as const,
    refetchOnMount: "always",
    staleTime: 0,
  });

  const items = useMemo(() => {
    const seen = new Set<string>();
    const merged: TeamHubLibraryTrashDocument[] = [];
    for (const page of trash.data?.pages ?? []) {
      if (!Array.isArray(page?.items)) continue;
      for (const item of page.items) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof item.id !== "string" ||
          item.id.length === 0
        ) {
          continue;
        }
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    }
    return merged;
  }, [trash.data?.pages]);

  const firstPage = trash.data?.pages[0];
  const totalCount =
    typeof firstPage?.total_count === "number"
      ? firstPage.total_count
      : items.length;
  const totalSizeBytes =
    typeof firstPage?.total_size_bytes === "number"
      ? firstPage.total_size_bytes
      : 0;
  const logicalSizeBytes =
    typeof firstPage?.logical_size_bytes === "number"
      ? firstPage.logical_size_bytes
      : totalSizeBytes;
  const snapshotToken =
    typeof firstPage?.snapshot_token === "string"
      ? firstPage.snapshot_token
      : "";

  // Freeze trashed_at per selected document ID at selection time so a background
  // refresh cannot silently swap a restored-and-re-trashed newer generation
  // underneath an existing selection count.
  const [selectedById, setSelectedById] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [lastSyncedItems, setLastSyncedItems] = useState(items);
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const mutationInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [confirmState, setConfirmState] = useState<PurgeConfirmState>(null);
  const [error, setError] = useState<string | null>(null);

  const itemsById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );
  const isMutating = bulkBusy || Boolean(restoringId);
  if (!isMutating && lastSyncedItems !== items) {
    setLastSyncedItems(items);
    if (selectedById.size > 0) {
      let driftedCount = 0;
      const next = new Map<string, string>();
      for (const [id, frozenTrashedAt] of selectedById) {
        const current = itemsById.get(id);
        if (current && trashItemVersionKey(current) === frozenTrashedAt) {
          next.set(id, frozenTrashedAt);
        } else {
          driftedCount += 1;
        }
      }
      if (driftedCount > 0) {
        setSelectedById(next);
        setSelectionNotice(
          t(m.trashSelectionChangedNotice, { count: driftedCount }),
        );
      }
    }
  }

  const selectedItems = useMemo(
    () =>
      items.filter(
        (item) => selectedById.get(item.id) === trashItemVersionKey(item),
      ),
    [items, selectedById],
  );

  async function invalidateAll() {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: libraryTrashQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: myDocumentTreeQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: sharedDocumentTreeQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: libraryDocumentsTenantQueryKey(tenantId),
      }),
      onRestored ? onRestored() : Promise.resolve(),
    ]);
  }

  function toggleItem(item: TeamHubLibraryTrashDocument) {
    setSelectionNotice(null);
    const versionKey = trashItemVersionKey(item);
    setSelectedById((prev) => {
      const next = new Map(prev);
      if (next.get(item.id) === versionKey) next.delete(item.id);
      else next.set(item.id, versionKey);
      return next;
    });
  }

  async function restoreSingle(item: TeamHubLibraryTrashDocument) {
    if (mutationInFlightRef.current || restoringId || bulkBusy) return;
    mutationInFlightRef.current = true;
    setRestoringId(item.id);
    setError(null);
    setSelectionNotice(null);
    try {
      await teamHubDone(
        client.api.POST("/v0/documents/{documentId}/restore", {
          params: { path: { documentId: item.id } },
        }),
      );
      if (!mountedRef.current) return;
      setSelectedById((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Map(prev);
        next.delete(item.id);
        return next;
      });
      await invalidateAll();
      if (!mountedRef.current) return;
      showToast({
        message: t(m.restoredToast, { title: item.title }),
        tone: "success",
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(
        isRuntimeException(cause)
          ? t(m.restoreFailed, { title: item.title })
          : cause instanceof Error
            ? cause.message
            : t(m.restoreFailed, { title: item.title }),
      );
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) setRestoringId(null);
    }
  }

  async function restoreSelected() {
    if (selectedItems.length === 0 || mutationInFlightRef.current || bulkBusy) {
      return;
    }
    mutationInFlightRef.current = true;
    setBulkBusy(true);
    setError(null);
    setSelectionNotice(null);
    try {
      const restored: TeamHubLibraryTrashDocument[] = [];
      for (
        let offset = 0;
        offset < selectedItems.length;
        offset += RESTORE_BATCH_CONCURRENCY
      ) {
        const chunk = selectedItems.slice(
          offset,
          offset + RESTORE_BATCH_CONCURRENCY,
        );
        const results = await Promise.allSettled(
          chunk.map((item) =>
            teamHubDone(
              client.api.POST("/v0/documents/{documentId}/restore", {
                params: { path: { documentId: item.id } },
              }),
            ),
          ),
        );
        chunk.forEach((item, index) => {
          if (results[index]?.status === "fulfilled") restored.push(item);
        });
      }
      if (!mountedRef.current) return;
      setSelectedById((prev) => {
        const next = new Map(prev);
        for (const item of restored) next.delete(item.id);
        return next;
      });
      await invalidateAll();
      if (restored.length > 0) {
        showToast({
          message:
            restored.length === 1
              ? t(m.restoredToast, { title: restored[0]!.title })
              : t(m.restoredManyToast, { count: restored.length }),
          tone: "success",
        });
      }
      if (restored.length < selectedItems.length && mountedRef.current) {
        setError(
          t(m.restoreManyFailed, {
            failed: selectedItems.length - restored.length,
            restored: restored.length,
            total: selectedItems.length,
          }),
        );
      }
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) setBulkBusy(false);
    }
  }

  async function executePurge(state: Exclude<PurgeConfirmState, null>) {
    if (mutationInFlightRef.current || bulkBusy) return;
    mutationInFlightRef.current = true;
    setBulkBusy(true);
    setError(null);
    setSelectionNotice(null);
    let purgedTotal = 0;
    let freedTotal = 0;
    let skippedTotal = 0;
    const processedIds = new Set<string>();
    let failureCause: unknown = null;
    let refreshFailed = false;
    try {
      if (state.kind === "all") {
        const result = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/library/trash/purge", {
            params: { path: { tenantId } },
            body: {
              expected_snapshot_token: state.snapshotToken,
              purge_all: true,
            },
          }),
        );
        const counts = purgeCounts(result);
        if (!counts) {
          throw new Error(t(m.trashPurgeFailed));
        }
        purgedTotal = counts.purged;
        freedTotal = counts.freed;
        skippedTotal = counts.skipped;
      } else {
        for (
          let offset = 0;
          offset < state.targets.length;
          offset += MAX_PURGE_CHUNK_SIZE
        ) {
          const chunk = state.targets.slice(
            offset,
            offset + MAX_PURGE_CHUNK_SIZE,
          );
          const result = await teamHubData(
            client.api.POST("/v0/tenants/{tenantId}/library/trash/purge", {
              params: { path: { tenantId } },
              body: {
                targets: chunk.map((item) => ({
                  document_id: item.documentId,
                  expected_trashed_at: item.trashedAt,
                })),
              },
            }),
          );
          const counts = purgeCounts(result);
          if (!counts) {
            throw new Error(t(m.trashPurgeFailed));
          }
          purgedTotal += counts.purged;
          freedTotal += counts.freed;
          skippedTotal += counts.skipped;
          for (const item of chunk) processedIds.add(item.documentId);
          setSelectedById((prev) => {
            const next = new Map(prev);
            for (const item of chunk) next.delete(item.documentId);
            return next;
          });
        }
      }
    } catch (cause) {
      failureCause = cause;
    } finally {
      if (mountedRef.current) {
        setConfirmState(null);
        setSelectedById(new Map());
      }
      try {
        await invalidateAll();
        const refetchResult = await trash.refetch();
        if (refetchResult.isError) {
          refreshFailed = true;
        }
      } catch {
        refreshFailed = true;
      }
      mutationInFlightRef.current = false;
      if (mountedRef.current) setBulkBusy(false);
    }

    if (!mountedRef.current) return;

    if (failureCause !== null) {
      if (isTrashSnapshotConflict(failureCause)) {
        setError(
          purgedTotal > 0
            ? t(
                refreshFailed
                  ? m.trashPurgePartialSnapshotConflictRefreshFailed
                  : m.trashPurgePartialSnapshotConflict,
                {
                  count: purgedTotal,
                  size: formatBytes(freedTotal),
                },
              )
            : refreshFailed
              ? t(m.trashSnapshotChangedRefreshFailed)
              : t(m.trashSnapshotChanged),
        );
      } else {
        const reason = isRuntimeException(failureCause)
          ? t(m.trashPurgeFailed)
          : failureCause instanceof Error
            ? failureCause.message
            : t(m.trashPurgeFailed);
        setError(
          purgedTotal > 0 || processedIds.size > 0
            ? t(
                refreshFailed
                  ? m.trashPurgePartialFailureRefreshFailed
                  : m.trashPurgePartialFailure,
                {
                  count: purgedTotal,
                  reason,
                  size: formatBytes(freedTotal),
                },
              )
            : reason,
        );
      }
      return;
    }

    if (refreshFailed) {
      setError(t(m.trashPurgeRefreshFailed));
    }

    if (purgedTotal === 0 && skippedTotal > 0) {
      showToast({
        message: t(m.trashPurgedNoneSkippedToast, { count: skippedTotal }),
        tone: "neutral",
      });
    } else if (skippedTotal > 0) {
      showToast({
        message: t(m.trashPurgedPartialToast, {
          count: purgedTotal,
          size: formatBytes(freedTotal),
          skipped: skippedTotal,
        }),
        tone: "neutral",
      });
    } else {
      showToast({
        message: t(m.trashPurgedToast, {
          count: purgedTotal,
          size: formatBytes(freedTotal),
        }),
        tone: "success",
      });
    }
  }

  const busy = bulkBusy || Boolean(restoringId);
  const summaryDescription =
    totalCount > 0
      ? logicalSizeBytes > totalSizeBytes
        ? t(m.trashSummaryWithLogical, {
            count: totalCount,
            logical: formatBytes(logicalSizeBytes),
            size: formatBytes(totalSizeBytes),
          })
        : t(m.trashSummary, {
            count: totalCount,
            size: formatBytes(totalSizeBytes),
          })
      : undefined;

  return (
    <>
      <ModalDialog
        closeDisabled={busy}
        closeOnBackdrop
        description={summaryDescription}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {selectedItems.length > 0 ? (
                <>
                  <Button
                    disabled={busy}
                    onClick={() => void restoreSelected()}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={RotateClockwiseIcon} size={14} />
                    {t(m.trashRestoreSelected, { count: selectedItems.length })}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={busy}
                    onClick={() => {
                      if (mutationInFlightRef.current || busy) return;
                      setConfirmState({
                        kind: "selected",
                        targets: selectedItems.map((item) => ({
                          documentId: item.id,
                          trashedAt:
                            selectedById.get(item.id) ?? item.trashed_at,
                        })),
                      });
                    }}
                    size="compact"
                    tone="danger"
                  >
                    <Icon icon={Delete02Icon} size={14} />
                    {t(m.trashPurgeSelected, { count: selectedItems.length })}
                  </Button>
                </>
              ) : null}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {totalCount > 0 ? (
                <Button
                  data-voice-risk="never"
                  disabled={busy || !snapshotToken || trash.isFetching}
                  onClick={() => {
                    if (mutationInFlightRef.current || busy) return;
                    setConfirmState({
                      kind: "all",
                      snapshotToken,
                      totalCount,
                      totalSizeBytes,
                    });
                  }}
                  tone="danger"
                >
                  <Icon icon={Delete02Icon} size={14} />
                  {t(m.trashEmptyAction, {
                    size: formatBytes(totalSizeBytes),
                  })}
                </Button>
              ) : null}
              <Button
                data-voice-close="true"
                disabled={busy}
                onClick={onClose}
                tone="secondary"
              >
                {t(commonMessages.close)}
              </Button>
            </div>
          </div>
        }
        onClose={onClose}
        size="lg"
        title={t(m.trashTitle)}
      >
        <div className="max-h-[60vh] overflow-y-auto px-5 py-4">
          {error ? (
            <p
              className="mb-3 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] px-3 py-2 text-sm text-app-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          {selectionNotice ? (
            <p
              className="mb-3 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-app-body"
              role="status"
            >
              {selectionNotice}
            </p>
          ) : null}
          {trash.isPending ? (
            <div
              className="flex items-center justify-center gap-2 py-12 text-sm text-app-muted"
              role="status"
            >
              <Spinner size={16} />
              {t(m.trashLoading)}
            </div>
          ) : trash.error ? (
            <p
              className="py-10 text-center text-sm text-app-danger"
              role="alert"
            >
              {trash.error.message || t(m.trashUnavailable)}
            </p>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <span className="flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                <Icon icon={Delete02Icon} size={20} />
              </span>
              <p className="text-sm font-medium text-app-ink">
                {t(m.trashEmptyTitle)}
              </p>
              <p className="max-w-sm text-xs text-app-muted">
                {t(m.trashEmptyBody)}
              </p>
            </div>
          ) : (
            <>
              <div className="mb-3 flex items-center justify-between border-b border-border/70 pb-2.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-app-muted select-none">
                  <input
                    aria-label={t(m.selectAll)}
                    checked={
                      items.length > 0 && selectedItems.length === items.length
                    }
                    className="size-4 shrink-0 accent-primary"
                    disabled={busy}
                    onChange={() => {
                      setSelectionNotice(null);
                      if (selectedItems.length === items.length) {
                        setSelectedById(new Map());
                      } else {
                        setSelectedById(
                          new Map(
                            items.map((item) => [
                              item.id,
                              trashItemVersionKey(item),
                            ]),
                          ),
                        );
                      }
                    }}
                    ref={(el) => {
                      if (el) {
                        el.indeterminate =
                          selectedItems.length > 0 &&
                          selectedItems.length < items.length;
                      }
                    }}
                    type="checkbox"
                  />
                  <span>{t(m.selectAll)}</span>
                </label>
                {selectedItems.length > 0 ? (
                  <span className="text-xs tabular-nums text-app-muted">
                    {t(m.selectedCount, { count: selectedItems.length })}
                  </span>
                ) : null}
              </div>
              <ul className="divide-y divide-border/70">
                {items.map((item) => {
                  const title =
                    typeof item.title === "string" ? item.title : "";
                  const trashedAt =
                    typeof item.trashed_at === "string" ? item.trashed_at : "";
                  const exactTitle =
                    trashedAt && Number.isFinite(Date.parse(trashedAt))
                      ? formatDateTime(
                          trashedAt,
                          undefined,
                          formatLocale(translation.language),
                        )
                      : undefined;
                  const owner =
                    item.owner && typeof item.owner === "object"
                      ? item.owner
                      : null;
                  const ownerName =
                    typeof owner?.display_name === "string" &&
                    owner.display_name.trim().length > 0
                      ? owner.display_name
                      : t(shellExtrasMessages.unknownActor);
                  const ownerKind = owner?.kind === "agent" ? "agent" : "human";
                  const ownerId =
                    typeof owner?.id === "string" ? owner.id : undefined;
                  const sizeBytes =
                    typeof item.size_bytes === "number" &&
                    Number.isFinite(item.size_bytes)
                      ? item.size_bytes
                      : 0;
                  const isRestoring = restoringId === item.id;
                  return (
                    <li
                      className="flex items-center gap-3 py-3 first:pt-0 last:pb-0"
                      key={item.id}
                    >
                      <input
                        aria-label={t(m.selectFile, { fileName: title })}
                        checked={selectedById.get(item.id) === trashedAt}
                        className="size-4 shrink-0 accent-primary"
                        disabled={busy}
                        onChange={() => toggleItem(item)}
                        type="checkbox"
                      />
                      <WorkspaceFileIcon filename={title} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-app-ink">
                          {title}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-app-muted">
                          <span className="inline-flex items-center gap-1">
                            <ActorAvatar
                              actorId={ownerId}
                              kind={ownerKind}
                              name={ownerName}
                              size="micro"
                            />
                            <span>{ownerName}</span>
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {formatBytes(sizeBytes)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <time
                            dateTime={trashedAt || undefined}
                            title={exactTitle}
                          >
                            {t(m.trashDeletedAt, {
                              time: formatUpdatedAt(
                                trashedAt || null,
                                undefined,
                                translation,
                              ),
                            })}
                          </time>
                        </div>
                      </div>
                      <Button
                        aria-label={t(a11y.restoreTrashDocumentTarget, {
                          title,
                        })}
                        disabled={busy}
                        loading={isRestoring}
                        onClick={() => void restoreSingle(item)}
                        size="compact"
                        tone="secondary"
                      >
                        <Icon icon={RotateClockwiseIcon} size={13} />
                        {t(m.trashRestore)}
                      </Button>
                    </li>
                  );
                })}
              </ul>
              {trash.hasNextPage || items.length < totalCount ? (
                <div className="mt-4 flex items-center justify-between border-t border-border/70 pt-3">
                  <span className="text-xs tabular-nums text-app-muted">
                    {t(m.trashShowingCount, {
                      loaded: items.length,
                      total: totalCount,
                    })}
                  </span>
                  {trash.hasNextPage ? (
                    <Button
                      disabled={busy || trash.isFetchingNextPage}
                      loading={trash.isFetchingNextPage}
                      onClick={() => void trash.fetchNextPage()}
                      size="compact"
                      tone="secondary"
                    >
                      {trash.isFetchingNextPage
                        ? t(m.trashLoadingMore)
                        : t(m.trashLoadMore)}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </ModalDialog>
      {confirmState ? (
        <ModalDialog
          closeDisabled={bulkBusy}
          closeOnBackdrop
          description={
            confirmState.kind === "all"
              ? t(m.trashEmptyConfirmBody, {
                  count: confirmState.totalCount,
                  size: formatBytes(confirmState.totalSizeBytes),
                })
              : t(m.trashPurgeSelectedConfirmBody, {
                  count: confirmState.targets.length,
                })
          }
          footer={
            <>
              <Button
                disabled={bulkBusy}
                onClick={() => setConfirmState(null)}
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={bulkBusy}
                onClick={() => void executePurge(confirmState)}
                tone="danger"
              >
                {t(m.trashPurgeConfirmButton)}
              </Button>
            </>
          }
          onClose={() => setConfirmState(null)}
          size="sm"
          title={
            confirmState.kind === "all"
              ? t(m.trashEmptyConfirmTitle)
              : t(m.trashPurgeSelectedConfirmTitle)
          }
        >
          {null}
        </ModalDialog>
      ) : null}
    </>
  );
}
