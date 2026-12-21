import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocumentFolderSummary,
  TeamHubDocumentPlacementNode,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";

import {
  type LibraryFolder,
  folderDescendantDocuments,
  folderDescendantFolders,
} from "./library-folder-browser";
import { libraryMessages as m } from "./library.messages";

export type SharedFolderDeleteMode =
  | "include_deletable_documents"
  | "folder_only";

export function localFolderSummary(
  items: readonly TeamHubDocumentPlacementNode[],
  folderId: string,
): TeamHubDocumentFolderSummary {
  const descendantFolders = folderDescendantFolders(items, folderId);
  const descendantDocs = folderDescendantDocuments(items, folderId);
  return {
    deletable_document_count: descendantDocs.filter((doc) =>
      Boolean(doc.capabilities?.delete),
    ).length,
    document_count: descendantDocs.length,
    folder_count: descendantFolders.length,
    total_size_bytes: descendantDocs.reduce(
      (sum, doc) => sum + (doc.size_bytes ?? 0),
      0,
    ),
  };
}

/**
 * Drops any selected folder whose ancestor chain in `items` already contains
 * another selected folder, preventing duplicate overlapping recursive deletes.
 */
export function collapseOverlappingFolders<T extends { id: string }>(
  items: readonly TeamHubDocumentPlacementNode[],
  selectedFolders: readonly T[],
): T[] {
  if (selectedFolders.length <= 1) return [...selectedFolders];
  const selectedIds = new Set(selectedFolders.map((folder) => folder.id));
  const parentById = new Map<string, string | undefined>();
  for (const item of items) {
    if (item.node_kind === "folder") {
      parentById.set(item.id, item.parent_id);
    }
  }
  return selectedFolders.filter((folder) => {
    const visited = new Set<string>([folder.id]);
    let cursor = parentById.get(folder.id);
    while (cursor && !visited.has(cursor)) {
      if (selectedIds.has(cursor)) return false;
      visited.add(cursor);
      cursor = parentById.get(cursor);
    }
    return true;
  });
}

function SharedFolderModeOptions({
  idPrefix,
  keptCount,
  pending,
  sharedMode,
  summary,
  onChangeMode,
}: {
  idPrefix: string;
  keptCount: number;
  pending: boolean;
  sharedMode: SharedFolderDeleteMode;
  summary: TeamHubDocumentFolderSummary;
  onChangeMode: (mode: SharedFolderDeleteMode) => void;
}) {
  const t = useT();
  const includeId = `${idPrefix}-include`;
  const folderOnlyId = `${idPrefix}-folder-only`;
  return (
    <fieldset className="space-y-2">
      <label
        className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card p-3 transition-colors hover:border-border-hover has-[:checked]:border-primary has-[:checked]:bg-primary/5"
        htmlFor={includeId}
      >
        <input
          checked={sharedMode === "include_deletable_documents"}
          className="mt-0.5 size-4 shrink-0 accent-primary"
          disabled={pending}
          id={includeId}
          name={`${idPrefix}-mode`}
          onChange={() => onChangeMode("include_deletable_documents")}
          type="radio"
          value="include_deletable_documents"
        />
        <span className="min-w-0 text-xs font-medium text-app-ink">
          {t(m.deleteSharedFolderOptionInclude)}
          <span className="mt-0.5 block font-normal text-app-muted">
            {keptCount > 0
              ? t(m.deleteSharedFolderOptionIncludePartial, {
                  deletable: summary.deletable_document_count,
                  kept: keptCount,
                  size: formatBytes(summary.total_size_bytes),
                  total: summary.document_count,
                })
              : t(m.deleteSharedFolderOptionIncludeAll, {
                  count: summary.deletable_document_count,
                  size: formatBytes(summary.total_size_bytes),
                })}
          </span>
        </span>
      </label>
      <label
        className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card p-3 transition-colors hover:border-border-hover has-[:checked]:border-primary has-[:checked]:bg-primary/5"
        htmlFor={folderOnlyId}
      >
        <input
          checked={sharedMode === "folder_only"}
          className="mt-0.5 size-4 shrink-0 accent-primary"
          disabled={pending}
          id={folderOnlyId}
          name={`${idPrefix}-mode`}
          onChange={() => onChangeMode("folder_only")}
          type="radio"
          value="folder_only"
        />
        <span className="min-w-0 text-xs font-medium text-app-ink">
          {t(m.deleteSharedFolderOptionFolderOnly)}
          <span className="mt-0.5 block font-normal text-app-muted">
            {t(m.deleteSharedFolderOptionFolderOnlyHint)}
          </span>
        </span>
      </label>
    </fieldset>
  );
}

export function RecursiveDeleteFolderDialog({
  client,
  error,
  folderId,
  name,
  onCancel,
  onConfirm,
  pending,
  scope,
  tenantId,
}: {
  client: TeamHubClient;
  error?: string | null;
  folderId: string;
  initialSummary?: TeamHubDocumentFolderSummary;
  name: string;
  onCancel: () => void;
  onConfirm: (options: {
    recursive: boolean;
    mode?: SharedFolderDeleteMode;
  }) => void;
  pending: boolean;
  scope: "owned" | "shared";
  tenantId: string;
}) {
  const t = useT();
  const [sharedMode, setSharedMode] = useState<SharedFolderDeleteMode>(
    "include_deletable_documents",
  );
  const summaryQuery = useQuery<TeamHubDocumentFolderSummary>({
    queryFn: () =>
      scope === "owned"
        ? teamHubData(
            client.api.GET(
              "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
              { params: { path: { placementId: folderId, tenantId } } },
            ),
          )
        : teamHubData(
            client.api.GET(
              "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
              { params: { path: { folderId, tenantId } } },
            ),
          ),
    queryKey: ["teamhub", tenantId, "folder-summary", scope, folderId],
    refetchOnMount: "always",
    staleTime: 0,
  });

  const summary = summaryQuery.data;
  const summaryReady =
    Boolean(summary) && !summaryQuery.isFetching && !summaryQuery.isError;
  const nonEmpty =
    Boolean(summary) &&
    ((summary?.folder_count ?? 0) > 0 || (summary?.document_count ?? 0) > 0);
  const detailParts: string[] = [];
  if (summary && summary.folder_count > 0) {
    detailParts.push(t(m.selectedFolderCount, { count: summary.folder_count }));
  }
  if (summary && summary.document_count > 0) {
    detailParts.push(t(m.selectedFileCount, { count: summary.document_count }));
  }
  const keptCount = summary
    ? Math.max(0, summary.document_count - summary.deletable_document_count)
    : 0;

  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      description={
        nonEmpty ? (
          <RichMessage
            message={m.deleteFolderBodyNonEmpty}
            tags={{ name: (text) => <strong>{text}</strong> }}
            values={{ name }}
          />
        ) : (
          <RichMessage
            message={m.deleteFolderBody}
            tags={{ name: (text) => <strong>{text}</strong> }}
            values={{ name }}
          />
        )
      }
      footer={
        <>
          <Button disabled={pending} onClick={onCancel} tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!summaryReady || pending}
            loading={pending}
            onClick={() =>
              onConfirm({
                recursive: nonEmpty,
                ...(scope === "shared" && nonEmpty ? { mode: sharedMode } : {}),
              })
            }
            tone="danger"
          >
            {t(m.deleteFolderConfirm)}
          </Button>
        </>
      }
      onClose={() => {
        if (!pending) onCancel();
      }}
      size={nonEmpty && scope === "shared" ? "md" : "sm"}
      title={t(m.deleteFolderTitle)}
    >
      <div className="space-y-3 px-5 py-4">
        {summaryQuery.isFetching ? (
          <div
            className="flex items-center gap-2 text-xs text-app-muted"
            role="status"
          >
            <Spinner size={14} />
            {t(m.deleteFolderLoadingSummary)}
          </div>
        ) : summaryQuery.isError ? (
          <div
            className="flex items-center justify-between gap-3 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] px-3 py-2 text-xs text-app-danger"
            role="alert"
          >
            <span>{t(m.deleteFolderSummaryFailed)}</span>
            <Button
              onClick={() => void summaryQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              {t(m.retryUpload)}
            </Button>
          </div>
        ) : nonEmpty && summary ? (
          <>
            <div className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-app-body">
              <p className="font-medium text-app-ink">
                {t(m.deleteFolderContains, {
                  details: detailParts.join(", "),
                  size: formatBytes(summary.total_size_bytes),
                })}
              </p>
              {scope === "owned" ? (
                <p className="mt-1 text-app-muted">
                  {t(m.deleteFolderOwnedRecursiveNote)}
                </p>
              ) : null}
            </div>
            {scope === "shared" ? (
              <SharedFolderModeOptions
                idPrefix="shared-folder-delete"
                keptCount={keptCount}
                onChangeMode={setSharedMode}
                pending={pending}
                sharedMode={sharedMode}
                summary={summary}
              />
            ) : null}
          </>
        ) : null}
        {error ? (
          <p className="text-sm text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

export function BulkRecursiveDeleteDialog({
  client,
  documents,
  error,
  folders,
  items,
  onCancel,
  onConfirm,
  pending,
  scope,
  tenantId,
}: {
  client: TeamHubClient;
  documents: readonly TeamHubDocumentTreeSummary[];
  error?: string | null;
  folders: readonly LibraryFolder[];
  items: readonly TeamHubDocumentPlacementNode[];
  onCancel: () => void;
  onConfirm: (options: {
    emptyFolderIds: ReadonlySet<string>;
    sharedFolderMode?: SharedFolderDeleteMode;
  }) => void;
  pending: boolean;
  scope: "owned" | "shared";
  tenantId: string;
}) {
  const t = useT();
  const [sharedMode, setSharedMode] = useState<SharedFolderDeleteMode>(
    "include_deletable_documents",
  );
  const foldedFolders = useMemo(
    () => collapseOverlappingFolders(items, folders),
    [folders, items],
  );
  const standaloneDocs = useMemo(() => {
    const covered = new Set<string>();
    for (const folder of foldedFolders) {
      for (const descendant of folderDescendantDocuments(items, folder.id)) {
        covered.add(descendant.id);
      }
    }
    return documents.filter((doc) => !covered.has(doc.id));
  }, [documents, foldedFolders, items]);
  const nonRestorableStandaloneCount = useMemo(
    () =>
      standaloneDocs.filter(
        (doc) => !(doc.capabilities?.can_restore ?? scope === "owned"),
      ).length,
    [scope, standaloneDocs],
  );

  const summaryQueries = useQueries({
    queries: foldedFolders.map((folder) => ({
      queryFn: () =>
        scope === "owned"
          ? teamHubData(
              client.api.GET(
                "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
                { params: { path: { placementId: folder.id, tenantId } } },
              ),
            )
          : teamHubData(
              client.api.GET(
                "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
                { params: { path: { folderId: folder.id, tenantId } } },
              ),
            ),
      queryKey: ["teamhub", tenantId, "folder-summary", scope, folder.id],
      refetchOnMount: "always" as const,
      staleTime: 0,
    })),
  });

  const summariesLoading = summaryQueries.some((q) => q.isFetching);
  const summariesError = summaryQueries.some((q) => q.isError);
  const allSummariesReady =
    !summariesLoading &&
    !summariesError &&
    summaryQueries.every((q) => Boolean(q.data));

  const { combinedSummary, emptyFolderIds } = useMemo(() => {
    let folderCount = 0;
    let documentCount = 0;
    let deletableDocumentCount = 0;
    let totalSizeBytes = 0;
    const emptyIds = new Set<string>();
    for (let i = 0; i < foldedFolders.length; i += 1) {
      const folder = foldedFolders[i]!;
      const s = summaryQueries[i]?.data;
      if (!s) continue;
      folderCount += s.folder_count;
      documentCount += s.document_count;
      deletableDocumentCount += s.deletable_document_count;
      totalSizeBytes += s.total_size_bytes;
      if (s.folder_count === 0 && s.document_count === 0) {
        emptyIds.add(folder.id);
      }
    }
    return {
      combinedSummary: {
        deletable_document_count: deletableDocumentCount,
        document_count: documentCount,
        folder_count: folderCount,
        total_size_bytes: totalSizeBytes,
      } satisfies TeamHubDocumentFolderSummary,
      emptyFolderIds: emptyIds,
    };
  }, [foldedFolders, summaryQueries]);

  const itemSummaryParts: string[] = [];
  if (foldedFolders.length > 0) {
    itemSummaryParts.push(
      t(m.selectedFolderCount, { count: foldedFolders.length }),
    );
  }
  if (standaloneDocs.length > 0) {
    itemSummaryParts.push(
      t(m.selectedFileCount, { count: standaloneDocs.length }),
    );
  }
  const insideParts: string[] = [];
  if (combinedSummary.folder_count > 0) {
    insideParts.push(
      t(m.selectedFolderCount, { count: combinedSummary.folder_count }),
    );
  }
  if (combinedSummary.document_count > 0) {
    insideParts.push(
      t(m.selectedFileCount, { count: combinedSummary.document_count }),
    );
  }
  const hasFolderContents =
    allSummariesReady &&
    (combinedSummary.folder_count > 0 || combinedSummary.document_count > 0);
  const showSharedOptions =
    allSummariesReady &&
    scope === "shared" &&
    combinedSummary.document_count > 0;
  const keptCount = Math.max(
    0,
    combinedSummary.document_count - combinedSummary.deletable_document_count,
  );

  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      description={t(
        showSharedOptions ? m.bulkDeleteMixedSharedNote : m.bulkDeleteMixedBody,
        { items: itemSummaryParts.join(", ") },
      )}
      footer={
        <>
          <Button disabled={pending} onClick={onCancel} tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!allSummariesReady || pending}
            loading={pending}
            onClick={() =>
              onConfirm({
                emptyFolderIds,
                ...(scope === "shared" ? { sharedFolderMode: sharedMode } : {}),
              })
            }
            tone="danger"
          >
            {t(commonMessages.delete)}
          </Button>
        </>
      }
      onClose={() => {
        if (!pending) onCancel();
      }}
      size={showSharedOptions ? "md" : "sm"}
      title={t(m.bulkDeleteMixedTitle)}
    >
      <div className="space-y-3 px-5 py-4">
        {summariesLoading ? (
          <div
            className="flex items-center gap-2 text-xs text-app-muted"
            role="status"
          >
            <Spinner size={14} />
            {t(m.deleteFolderLoadingSummary)}
          </div>
        ) : summariesError ? (
          <div
            className="flex items-center justify-between gap-3 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] px-3 py-2 text-xs text-app-danger"
            role="alert"
          >
            <span>{t(m.deleteFolderSummaryFailed)}</span>
            <Button
              onClick={() => {
                for (const q of summaryQueries) {
                  if (q.isError) void q.refetch();
                }
              }}
              size="compact"
              tone="secondary"
            >
              {t(m.retryUpload)}
            </Button>
          </div>
        ) : hasFolderContents ? (
          <>
            <div className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-app-body">
              <p className="font-medium text-app-ink">
                {t(m.deleteFolderContains, {
                  details: insideParts.join(", "),
                  size: formatBytes(combinedSummary.total_size_bytes),
                })}
              </p>
              {scope === "owned" ? (
                <p className="mt-1 text-app-muted">
                  {t(m.deleteFolderOwnedRecursiveNote)}
                </p>
              ) : null}
            </div>
            {showSharedOptions ? (
              <SharedFolderModeOptions
                idPrefix="bulk-shared-folder-delete"
                keptCount={keptCount}
                onChangeMode={setSharedMode}
                pending={pending}
                sharedMode={sharedMode}
                summary={combinedSummary}
              />
            ) : null}
          </>
        ) : null}
        {standaloneDocs.length > 0 ? (
          <div className="rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-app-body">
            <p>
              {t(m.bulkDeleteStandaloneNote, { count: standaloneDocs.length })}
            </p>
            {nonRestorableStandaloneCount > 0 ? (
              <p className="mt-1 font-medium text-app-danger">
                {t(m.bulkDeleteNonRestorableNote, {
                  count: nonRestorableStandaloneCount,
                })}
              </p>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p className="text-sm text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
