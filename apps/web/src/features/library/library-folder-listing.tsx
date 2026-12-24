import {
  Cancel01Icon,
  Copy01Icon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import type { RoomDocumentMenuActions } from "@/features/rooms/documents/room-document-actions-menu";
import type { TeamHubDocumentTreeSummary } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { documentFileName } from "./document-display-name";
import { folderContentsMarkdown } from "./library-folder-contents";
import {
  LibraryDocumentResults,
  type LibraryEmptyActions,
  type LibraryRowDocument,
} from "./library-document-results";
import {
  type LibraryFolder,
  type LibraryFolderRowActions,
  LibraryFolderBreadcrumb,
} from "./library-folder-browser";
import type {
  PendingDocumentUpload,
  UploadFailure,
} from "./library-upload-queue";
import {
  LARGE_FILE_THRESHOLD_BYTES,
  LibraryQuickFilterPills,
  LibrarySelectAllBar,
  type LibraryQuickFilter,
} from "./library-quick-filters";
import type { LibrarySelectionKey } from "./use-library-bulk-actions";
import type { WorkspaceTab } from "./library-workspace-tabs";
import { libraryMessages as m } from "./library.messages";

function queryTerms(query: string | undefined): string[] {
  return (query ?? "").trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

function matchesSearchTerms(haystack: string, terms: readonly string[]) {
  if (terms.length === 0) return true;
  const normalized = haystack.toLowerCase();
  return terms.every((term) => normalized.includes(term));
}

/** The rows one Library level shows: matching the search query and quick filters, in the chosen order. */
export function filterLibraryDocuments(
  documents: readonly LibraryRowDocument[],
  {
    filters,
    query,
    sortBy,
  }: {
    filters?: ReadonlySet<LibraryQuickFilter>;
    query?: string;
    sortBy: string;
  },
): LibraryRowDocument[] {
  const terms = queryTerms(query);
  return (Array.isArray(documents) ? documents : [])
    .filter((document): document is LibraryRowDocument => {
      if (!document || typeof document !== "object") return false;
      if (filters && filters.size > 0) {
        if (
          filters.has("large") &&
          (document.size_bytes ?? 0) < LARGE_FILE_THRESHOLD_BYTES
        ) {
          return false;
        }
        if (filters.has("assistant") && document.owner?.kind !== "agent") {
          return false;
        }
        if (
          filters.has("unlinked") &&
          (!Array.isArray(document.from) || document.from.length > 0)
        ) {
          return false;
        }
      }
      if (terms.length === 0) return true;
      const fromList: readonly { binding_kind?: string; label?: string }[] =
        Array.isArray(document.from) ? document.from : [];
      const sources = fromList
        .filter((source) => Boolean(source) && typeof source === "object")
        .map((source) => source.label ?? source.binding_kind ?? "")
        .join(" ");
      return matchesSearchTerms(
        `${documentFileName(document)} ${document.title ?? ""} ${document.owner?.display_name ?? ""} ${sources}`,
        terms,
      );
    })
    .sort((a, b) => {
      if (sortBy === "size") {
        const diff = (b.size_bytes ?? 0) - (a.size_bytes ?? 0);
        if (diff !== 0) return diff;
        return (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
      }
      return sortBy === "name"
        ? (documentFileName(a) ?? "").localeCompare(documentFileName(b) ?? "")
        : (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
    });
}

export function filterLibraryFolders(
  folders: readonly LibraryFolder[],
  {
    filters,
    folderSizesById,
    query,
    sortBy,
  }: {
    filters?: ReadonlySet<LibraryQuickFilter>;
    folderSizesById?: ReadonlyMap<string, number>;
    query?: string;
    sortBy: string;
  },
): LibraryFolder[] {
  // When file-attribute quick filters are active, hide folders so matching
  // files stand out cleanly without unrelated empty containers.
  if (filters && filters.size > 0) return [];
  const terms = queryTerms(query);
  return (Array.isArray(folders) ? folders : [])
    .filter(
      (folder): folder is LibraryFolder =>
        Boolean(folder) &&
        typeof folder === "object" &&
        matchesSearchTerms(folder.name ?? "", terms),
    )
    .sort((a, b) => {
      if (sortBy === "size") {
        const diff =
          (folderSizesById?.get(b.id) ?? 0) - (folderSizesById?.get(a.id) ?? 0);
        if (diff !== 0) return diff;
      }
      return sortBy === "name"
        ? (a.name ?? "").localeCompare(b.name ?? "")
        : (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
    });
}

/** How My pages and Shared with me order their rows; the page shows it beside the tabs. */
export function LibrarySortSelect({
  onChange,
  value,
}: {
  onChange: (sortBy: string) => void;
  value: string;
}) {
  const t = useT();
  return (
    <Select
      align="right"
      aria-label={t(m.sortDocuments)}
      onValueChange={onChange}
      value={value}
      variant="pill"
    >
      <SelectItem value="updated">{t(m.sortByModified)}</SelectItem>
      <SelectItem value="size">{t(m.sortBySize)}</SelectItem>
      <SelectItem value="name">{t(m.sortByName)}</SelectItem>
    </Select>
  );
}

/**
 * One open folder level of My pages or Shared with me, in the given order:
 * inline search, the breadcrumb, errors, queued uploads and the rows themselves.
 */
export function LibraryFolderListing({
  activeFilters,
  activeView,
  browsedError,
  browsedPending,
  bulkBar,
  documentActions,
  documents,
  emptyActions,
  error,
  examples,
  failedUploads = [],
  folderActions,
  folderId,
  folderSizesById,
  folders,
  onClearFilters,
  onCopy,
  onDismissError,
  onDismissFailedUpload,
  onOpenFolder,
  onQuickDelete,
  onRetryAllFailedUploads,
  onRetryFailedUpload,
  onSearchQueryChange,
  onToggleFilter,
  onToggleFolderSelected,
  onToggleSelectAll,
  onToggleSelected,
  pendingUploads,
  searchQuery,
  selectedDocumentIds,
  selectedFolderIds,
  sortBy,
  tab,
  tenantId,
  trail,
  trailing,
  uploadsActive = false,
}: {
  activeFilters?: ReadonlySet<LibraryQuickFilter>;
  activeView: { empty: string; label: string };
  browsedError: Error | null;
  browsedPending: boolean;
  bulkBar?: ReactNode;
  documentActions: (
    document: TeamHubDocumentTreeSummary,
  ) => RoomDocumentMenuActions;
  documents: LibraryRowDocument[];
  emptyActions?: LibraryEmptyActions;
  error: string | null;
  /** Shown in place of the empty message when the level holds nothing. */
  examples?: ReactNode;
  failedUploads?: readonly UploadFailure[];
  folderActions?: LibraryFolderRowActions;
  folderId: string | undefined;
  folderSizesById?: ReadonlyMap<string, number>;
  folders: LibraryFolder[];
  onClearFilters: () => void;
  onCopy: (document: LibraryRowDocument) => void;
  onDismissError: () => void;
  onDismissFailedUpload?: (failureId: string) => void;
  onOpenFolder: (folderId?: string) => void;
  onQuickDelete?: (document: TeamHubDocumentTreeSummary) => void;
  onRetryAllFailedUploads?: () => void;
  onRetryFailedUpload?: (failureId: string) => void;
  onSearchQueryChange: (query: string) => void;
  onToggleFilter?: (filter: LibraryQuickFilter) => void;
  onToggleFolderSelected?: (
    folderId: string,
    shiftKey: boolean,
    orderedKeys: readonly LibrarySelectionKey[],
  ) => void;
  onToggleSelectAll?: (
    visibleFolderIds: readonly string[],
    visibleDocumentIds: readonly string[],
  ) => void;
  onToggleSelected?: (
    documentId: string,
    shiftKey?: boolean,
    orderedKeys?: readonly LibrarySelectionKey[],
  ) => void;
  pendingUploads: readonly PendingDocumentUpload[];
  searchQuery: string;
  selectedDocumentIds: ReadonlySet<string>;
  selectedFolderIds?: ReadonlySet<string>;
  sortBy: string;
  tab: Exclude<WorkspaceTab, "meetings">;
  tenantId: string;
  trail: readonly LibraryFolder[];
  /** Rows after the level's own, kept below every Document. */
  trailing?: ReactNode;
  uploadsActive?: boolean;
}) {
  const t = useT();
  const visibleDocuments = filterLibraryDocuments(documents, {
    filters: activeFilters,
    query: searchQuery,
    sortBy,
  });
  const visibleFolders = filterLibraryFolders(folders, {
    filters: activeFilters,
    folderSizesById,
    query: searchQuery,
    sortBy,
  });
  const isFiltered =
    Boolean(searchQuery.trim()) ||
    Boolean(activeFilters && activeFilters.size > 0);
  /** The open folder names the copy; the tab names it at the root level. */
  const contentsHeading = folderId ? trail.at(-1)!.name : activeView.label;
  const orderedKeys: LibrarySelectionKey[] = [
    ...visibleFolders.map(
      (folder): LibrarySelectionKey => `folder:${folder.id}`,
    ),
    ...visibleDocuments.map(
      (document): LibrarySelectionKey => `doc:${document.id}`,
    ),
  ];
  const visibleFolderIds = visibleFolders.map((folder) => folder.id);
  const visibleDocumentIds = visibleDocuments.map((document) => document.id);
  const totalVisibleSelectable =
    visibleFolderIds.length + visibleDocumentIds.length;
  const selectedVisibleCount =
    visibleFolderIds.filter((id) => selectedFolderIds?.has(id)).length +
    visibleDocumentIds.filter((id) => selectedDocumentIds.has(id)).length;
  const selectAllState: "none" | "some" | "all" =
    selectedVisibleCount === 0
      ? "none"
      : selectedVisibleCount >= totalVisibleSelectable
        ? "all"
        : "some";

  return (
    <>
      {bulkBar}
      {/* An empty My pages lists the example guides, which search does not
          apply to. */}
      {examples ? null : (
        <div className="workspace-file-filters mb-4 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <label className="flex h-9 w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-muted-foreground transition-colors hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40 sm:w-64">
              <Icon icon={Search01Icon} size={14} />
              <input
                aria-label={t(m.searchDocumentsAndFolders)}
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                onChange={(event) => onSearchQueryChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229)
                    return;
                  if (event.key !== "Escape" || !searchQuery) return;
                  event.preventDefault();
                  onSearchQueryChange("");
                }}
                placeholder={t(m.searchDocumentsAndFoldersPlaceholder)}
                role="searchbox"
                type="text"
                value={searchQuery}
              />
              {searchQuery ? (
                <button
                  aria-label={t(m.clearSearch)}
                  className="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  onClick={() => onSearchQueryChange("")}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              ) : null}
            </label>
            {activeFilters && onToggleFilter ? (
              <LibraryQuickFilterPills
                activeFilters={activeFilters}
                onToggleFilter={onToggleFilter}
                showAssistantFilter={tab === "shared"}
              />
            ) : null}
          </div>
          {visibleDocuments.length > 0 ? (
            <FolderContentsCopyAction
              disabled={browsedPending}
              documents={visibleDocuments}
              folderName={contentsHeading}
              tenantId={tenantId}
            />
          ) : null}
        </div>
      )}
      {folderId ? (
        <LibraryFolderBreadcrumb
          onOpen={onOpenFolder}
          rootLabel={activeView.label}
          trail={trail}
        />
      ) : null}
      {!examples && !browsedPending && !browsedError && onToggleSelectAll ? (
        <LibrarySelectAllBar
          onToggleAll={() =>
            onToggleSelectAll(visibleFolderIds, visibleDocumentIds)
          }
          selectAllState={selectAllState}
          selectedCount={selectedVisibleCount}
          totalSelectable={totalVisibleSelectable}
        />
      ) : null}
      {error ? (
        <div className="my-2 flex flex-col gap-2 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] px-3 py-2 text-sm text-app-danger">
          <div className="flex items-start gap-2">
            <p className="min-w-0 flex-1" role="alert">
              {error}
            </p>
            {failedUploads.filter((failure) => failure.source).length > 1 &&
            onRetryAllFailedUploads ? (
              <Button
                disabled={uploadsActive}
                onClick={onRetryAllFailedUploads}
                size="compact"
                tone="secondary"
              >
                {t(m.retryAllUploads)}
              </Button>
            ) : failedUploads.length === 1 &&
              failedUploads[0]?.id &&
              failedUploads[0]?.source &&
              onRetryFailedUpload ? (
              <Button
                disabled={uploadsActive}
                onClick={() => onRetryFailedUpload(failedUploads[0]!.id!)}
                size="compact"
                tone="secondary"
              >
                {t(m.retryUpload)}
              </Button>
            ) : null}
            <button
              data-voice-close=""
              className="min-h-8 shrink-0 rounded-md px-2 text-xs text-app-muted hover:bg-app-hover hover:text-app-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={onDismissError}
              type="button"
            >
              {t(m.dismiss)}
            </button>
          </div>
          {failedUploads.length > 1 ? (
            <ul className="space-y-1.5 border-t border-[var(--app-danger-border)]/50 pt-2 text-xs">
              {failedUploads.map((failure, index) => {
                const text =
                  typeof failure.message === "string"
                    ? failure.message
                    : t(failure.message);
                return (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2"
                    key={failure.id ?? `${failure.filename}-${index}`}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {t(m.uploadFailure, {
                        filename: failure.filename,
                        message: text,
                      })}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {failure.id && failure.source && onRetryFailedUpload ? (
                        <Button
                          disabled={uploadsActive}
                          onClick={() => onRetryFailedUpload(failure.id!)}
                          size="compact"
                          tone="secondary"
                        >
                          {t(m.retryUpload)}
                        </Button>
                      ) : null}
                      {failure.id && onDismissFailedUpload ? (
                        <button
                          className="min-h-8 rounded-md px-1.5 text-app-muted hover:bg-app-hover hover:text-app-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                          data-voice-close=""
                          onClick={() => onDismissFailedUpload(failure.id!)}
                          type="button"
                        >
                          {t(m.dismiss)}
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      <LibraryDocumentResults
        activeView={
          folderId
            ? {
                empty: t(m.folderEmpty),
                label: trail.at(-1)!.name,
              }
            : activeView
        }
        documents={visibleDocuments}
        documentActions={documentActions}
        emptyActions={emptyActions}
        error={browsedError}
        examples={examples}
        folderActions={folderActions}
        folderSizesById={folderSizesById}
        folders={visibleFolders}
        isFiltered={isFiltered}
        onClearFilters={onClearFilters}
        trailing={isFiltered ? undefined : trailing}
        onCopy={onCopy}
        onOpenFolder={onOpenFolder}
        onQuickDelete={onQuickDelete}
        onToggleFolderSelected={
          onToggleFolderSelected
            ? (targetFolderId, shiftKey) =>
                onToggleFolderSelected(targetFolderId, shiftKey, orderedKeys)
            : undefined
        }
        onToggleSelected={
          onToggleSelected
            ? (documentId, shiftKey) =>
                onToggleSelected(documentId, shiftKey, orderedKeys)
            : undefined
        }
        pending={browsedPending}
        pendingUploads={
          tab === "owned"
            ? pendingUploads.filter((upload) => upload.parentId === folderId)
            : []
        }
        section={tab === "shared" ? "shared-with-me" : "my-documents"}
        selectedDocumentIds={selectedDocumentIds}
        selectedFolderIds={selectedFolderIds}
        tenantId={tenantId}
      />
    </>
  );
}

/** Long enough to read, matching the other copy actions. */
const FOLDER_COPIED_MS = 1200;

/**
 * Copies the open folder's Documents, in the order and filter the list shows
 * them, as one Markdown roster. Subfolders are rows of their own, not contents.
 */
function FolderContentsCopyAction({
  disabled,
  documents,
  folderName,
  tenantId,
}: {
  disabled: boolean;
  documents: readonly LibraryRowDocument[];
  folderName: string;
  tenantId: string;
}) {
  const t = useT();
  const [state, setState] = useState<"copied" | "failed">();
  const resetTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  function copyContents() {
    if (disabled) return;
    window.clearTimeout(resetTimer.current);
    setState(undefined);
    void writeClipboardText(
      folderContentsMarkdown({
        documents,
        folderName,
        origin: window.location.origin,
        tenantId,
      }),
    ).then(
      () => {
        setState("copied");
        resetTimer.current = window.setTimeout(
          () => setState(undefined),
          FOLDER_COPIED_MS,
        );
      },
      () => setState("failed"),
    );
  }

  return (
    <div className="ml-auto flex items-center gap-2">
      {state === "copied" ? (
        <span className="text-xs leading-4 text-app-muted" role="status">
          {t(commonMessages.copied)}
        </span>
      ) : null}
      {state === "failed" ? (
        <span className="text-xs leading-4 text-app-danger" role="alert">
          {t(m.copyFailed)}
        </span>
      ) : null}
      <Button
        disabled={disabled}
        onClick={copyContents}
        size="compact"
        title={t(m.copyLinkListHint, { count: documents.length })}
        tone="ghost"
      >
        <Icon
          className="shrink-0"
          icon={state === "copied" ? Tick02Icon : Copy01Icon}
          size={14}
        />
        {t(m.copyLinkList)}
      </Button>
    </div>
  );
}
