import "@/app/library-surface.css";
import {
  Calendar03Icon,
  Clock01Icon,
  PinIcon,
  Ticket02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { isDesktopShell } from "@/app/desktop-shell";
import { FileDropTarget } from "@/components/ui/file-drop-target";
import { Icon } from "@/components/ui/icon";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { dayReviewPath } from "@/features/memory/day-review";
import { pinnedWidgetsPath } from "@/features/pinned-widgets/pinned-widgets-api";
import { writeDocumentLinkClipboard } from "@/features/rooms/files/document-clipboard-link";
import { documentDetailPath } from "@/features/rooms/files/document-detail-routes";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import type { RoomDocumentMenuActions } from "@/features/rooms/documents/room-document-actions-menu";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentTreeSummary } from "@/features/teamhub/teamhub-types";
import {
  MeetingsPanel,
  MeetingsRangeControl,
} from "@/features/memory/meetings-panel";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  CopyToMyDocumentsDialog,
  useCopyToMyDocuments,
} from "./copy-to-my-documents-dialog";
import { DocumentDeleteDialog } from "./document-delete-dialog";
import { documentFileName } from "./document-display-name";
import {
  LibraryGetStarted,
  LibraryGuideRecentCards,
  LibraryGuideRows,
} from "./guides/library-get-started";
import { LibraryTabIntro } from "./guides/library-tab-intro";
import {
  filterDocumentTreeItems,
  libraryDocumentsTenantQueryKey,
  libraryTrashQueryKey,
  myDocumentTreeQueryKey,
  sharedDocumentTreeQueryKey,
} from "./library-queries";
import { RecentDocumentCards } from "./library-document-results";
import { LibraryDocumentsHeader } from "./library-documents-header";
import { LibraryFloatingBulkBar } from "./library-floating-bulk-bar";
import {
  folderDescendantDocuments,
  LibraryUploadSummary,
  NewFolderDialog,
  RenameFolderDialog,
} from "./library-folder-browser";
import {
  BulkRecursiveDeleteDialog,
  localFolderSummary,
  RecursiveDeleteFolderDialog,
} from "./library-folder-delete-dialog";
import {
  filterLibraryDocuments,
  filterLibraryFolders,
  LibraryFolderListing,
  LibrarySortSelect,
} from "./library-folder-listing";
import type { LibraryQuickFilter } from "./library-quick-filters";
import {
  LibraryTrashDrawer,
  useLibraryTrashQuery,
} from "./library-trash-drawer";
import { libraryMessages as m } from "./library.messages";
import { MoveFolderPickerDialog } from "./move-folder-picker-dialog";
import { readDroppedUploadSources } from "./library-upload-queue";
import { libraryWeekPath } from "./library-week";
import {
  readRecentDocuments,
  subscribeRecentDocuments,
} from "./recent-documents";
import { RecentDocumentsStrip } from "./recent-documents-strip";
import { useRecentDocumentsAccountId } from "./use-recent-documents";
import { useLibraryBulkActions } from "./use-library-bulk-actions";
import {
  sharedFolderMoveDisabledIds,
  useSharedFolderEdits,
} from "./use-shared-folder-edits";
import {
  type WorkspaceTab,
  WorkspaceTabs,
  workspaceTabs,
} from "./library-workspace-tabs";
import {
  type DocumentTreeFolder,
  isFolderMoveCycle,
  nextFolderName,
} from "./my-documents-tree-helpers";
import { MyDocumentsTreeView } from "./my-documents-tree-view";
import { SharedDocumentsTree } from "./shared-documents-tree";
import { canRenameDocument, useDocumentRename } from "./use-document-rename";
import {
  useLibraryDocuments,
  useLibraryFolderLevel,
} from "./use-library-folder-level";
import {
  type MyDocumentsTreeProps,
  useMyDocumentsTreeModel,
} from "./use-my-documents-tree-model";
import { useWorkspaceTree } from "./workspace-tree";

type DocumentTableDialogModule =
  typeof import("./document-table/document-table-dialog");
let documentTableDialogLoaderForTest:
  | (() => Promise<DocumentTableDialogModule>)
  | null = null;

function createLazyDocumentTableDialog() {
  return lazy(() =>
    import.meta.env.MODE === "test" && documentTableDialogLoaderForTest
      ? documentTableDialogLoaderForTest()
      : import("./document-table/document-table-dialog"),
  );
}

let DocumentTableDialog = createLazyDocumentTableDialog();

export function setDocumentTableDialogLoaderForTest(
  loader: (() => Promise<DocumentTableDialogModule>) | null,
): void {
  documentTableDialogLoaderForTest = loader;
  DocumentTableDialog = createLazyDocumentTableDialog();
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    if (documentTableDialogLoaderForTest !== null) {
      documentTableDialogLoaderForTest = null;
      DocumentTableDialog = createLazyDocumentTableDialog();
    }
  });
}

const UnifiedDocumentTimelineDialog = lazy(() =>
  import("@/features/rooms/documents/unified-document-timeline-dialog").then(
    (module) => ({ default: module.UnifiedDocumentTimelineDialog }),
  ),
);

const LibraryGalleryView = lazy(() =>
  import("./gallery-lingerx/gallery-page").then((module) => ({
    default: module.LibraryGalleryView,
  })),
);

/** The centered Library column fits one row of four Recent cards. */
const RECENT_CARD_LIMIT = 12;

export function LibraryDocumentsPage() {
  const params = useParams();
  const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
  return <LibraryDocumentsPageContent key={tenantId} tenantId={tenantId} />;
}

function LibraryDocumentsPageContent({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);
  useEffect(() => {
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
    };
  }, [tenantId]);
  const workspaceTree = useWorkspaceTree();
  const [searchParams, setSearchParams] = useSearchParams();
  const rename = useDocumentRename(tenantId);
  const [historyDocumentId, setHistoryDocumentId] = useState<string | null>(
    null,
  );
  // The tab lives in the URL so a refresh, or Back from a Document, returns to it.
  const tab: WorkspaceTab =
    workspaceTabs.find((candidate) => candidate.id === searchParams.get("tab"))
      ?.id ?? "owned";
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState("updated");
  const [quickFilters, setQuickFilters] = useState<
    ReadonlySet<LibraryQuickFilter>
  >(() => new Set());
  const [trashOpen, setTrashOpen] = useState(false);
  const copy = useCopyToMyDocuments(client, tenantId);
  const { tree, treeModel, reload } = useOwnedDocumentTree(client, tenantId);
  const trashQuery = useLibraryTrashQuery(client, tenantId, true);
  const sharedFolderEdits = useSharedFolderEdits({ client, tenantId });
  const treeItems = filterDocumentTreeItems(tree.data?.items);
  const treeFolders = treeItems.filter(
    (item): item is DocumentTreeFolder => item.node_kind === "folder",
  );
  const [extracting, setExtracting] = useState(false);
  const [extractingReady, setExtractingReady] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const cancelExtracting = useCallback(() => {
    setExtractingReady(false);
    setExtracting(false);
  }, []);
  const openExtracting = useCallback(() => {
    setExtractingReady(false);
    setExtracting(true);
  }, []);
  const markExtractingReady = useCallback(() => {
    setExtractingReady(true);
  }, []);
  useEffect(() => {
    if (!extracting || extractingReady) return;
    const cancelPendingExtract = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      event.preventDefault();
      cancelExtracting();
    };
    document.addEventListener("keydown", cancelPendingExtract);
    return () => document.removeEventListener("keydown", cancelPendingExtract);
  }, [cancelExtracting, extracting, extractingReady]);
  const {
    browsedItems,
    browsedTree,
    folderId,
    levelDocuments,
    openedFolder,
    trail,
  } = useLibraryFolderLevel({
    client,
    includeOwnedSources: quickFilters.has("unlinked"),
    requestedFolder: searchParams.get("folder"),
    searchQuery,
    tab,
    tenantId,
    tree,
  });
  const sharedFolders = useMemo(
    () =>
      browsedItems.filter(
        (item): item is DocumentTreeFolder => item.node_kind === "folder",
      ),
    [browsedItems],
  );
  const folderSizesById = useMemo(() => {
    const sizes = new Map<string, number>();
    for (const folder of openedFolder.folders) {
      const descendants = folderDescendantDocuments(browsedItems, folder.id);
      const total = descendants.reduce(
        (sum, doc) => sum + (doc.size_bytes ?? 0),
        0,
      );
      if (total > 0) sizes.set(folder.id, total);
    }
    return sizes;
  }, [browsedItems, openedFolder.folders]);
  const toggleQuickFilter = useCallback((filter: LibraryQuickFilter) => {
    setQuickFilters((current) => {
      const next = new Set(current);
      if (next.has(filter)) next.delete(filter);
      else next.add(filter);
      return next;
    });
  }, []);
  const visibleListingDocuments = useMemo(
    () =>
      filterLibraryDocuments(levelDocuments, {
        filters: quickFilters,
        query: searchQuery,
        sortBy,
      }),
    [levelDocuments, quickFilters, searchQuery, sortBy],
  );
  const visibleListingFolders = useMemo(
    () =>
      filterLibraryFolders(openedFolder.folders, {
        filters: quickFilters,
        folderSizesById,
        query: searchQuery,
        sortBy,
      }),
    [folderSizesById, openedFolder.folders, quickFilters, searchQuery, sortBy],
  );
  const filterSignature = useMemo(
    () => [...quickFilters].sort().join(","),
    [quickFilters],
  );
  const [organize] = useState(
    () =>
      isDesktopShell() ||
      !window.matchMedia("(pointer: coarse) and (hover: none)").matches,
  );
  const bulk = useLibraryBulkActions({
    client,
    documents: visibleListingDocuments,
    folders: visibleListingFolders,
    items: tab === "shared" ? browsedItems : treeItems,
    onChanged: reload,
    resetKey: JSON.stringify([
      tenantId,
      tab,
      folderId,
      searchQuery.trim(),
      filterSignature,
    ]),
    sortBy,
    scope: tab === "shared" ? "shared" : "owned",
    tenantId,
    useBatchTrash: true,
  });
  // Copy links follows the rows the list shows, in its order.
  const copyDocuments = visibleListingDocuments.filter((document) =>
    bulk.selectedDocumentIds.has(document.id),
  );
  const visibleFolderIdsForShortcuts = useMemo(
    () => visibleListingFolders.map((folder) => folder.id),
    [visibleListingFolders],
  );

  // Keyboard shortcuts: Cmd/Ctrl+A selects visible rows; Delete/Backspace opens bulk delete.
  useEffect(() => {
    if (!organize || tab === "meetings" || tab === "gallery") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return;
      if (
        event.key === "Escape" &&
        !document.querySelector(
          'dialog[open], [role="dialog"], [role="menu"], [role="listbox"]',
        )
      ) {
        bulk.clear();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], dialog[open]')) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "a"
      ) {
        const docIds = visibleListingDocuments.map((doc) => doc.id);
        if (visibleFolderIdsForShortcuts.length === 0 && docIds.length === 0)
          return;
        event.preventDefault();
        bulk.selectAll(visibleFolderIdsForShortcuts, docIds);
        return;
      }
      if (
        (event.key === "Delete" || event.key === "Backspace") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        bulk.totalSelectedCount > 0 &&
        bulk.canTrash
      ) {
        event.preventDefault();
        bulk.beginTrash();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    bulk,
    organize,
    tab,
    visibleFolderIdsForShortcuts,
    visibleListingDocuments,
  ]);

  function chooseTab(next: WorkspaceTab) {
    // A selection and inline search belong to the tab they were made in.
    bulk.clear();
    setSearchQuery("");
    setQuickFilters(new Set());
    setSearchParams(next === "owned" ? {} : { tab: next }, { replace: true });
  }
  // An open folder also lives in the URL, so Back leaves the folder.
  function openFolder(nextFolderId?: string) {
    bulk.clear();
    setSearchQuery("");
    setQuickFilters(new Set());
    setSearchParams({
      ...(tab === "owned" ? {} : { tab }),
      ...(nextFolderId ? { folder: nextFolderId } : {}),
    });
  }
  const ownedFolderId = tab === "owned" ? folderId : undefined;
  const pinnedCardsEnabled = useExperimentalFeature("tear-off-pinned-cards");
  const lifeAlchemyEnabled = useExperimentalFeature("life-alchemy");
  const recentAccountId = useRecentDocumentsAccountId();
  const hasRecentlyOpened = useSyncExternalStore(
    subscribeRecentDocuments,
    () => readRecentDocuments(recentAccountId, tenantId).length > 0,
    () => false,
  );
  const recent = useLibraryDocuments(
    tenantId,
    "recent",
    tab !== "meetings" && tab !== "gallery" && !hasRecentlyOpened,
  );
  const recentDocuments = filterDocumentTreeItems(
    recent.data?.pages[0]?.items,
  ).slice(0, RECENT_CARD_LIMIT);
  const view =
    workspaceTabs.find((candidate) => candidate.id === tab) ?? workspaceTabs[0];
  const activeView = {
    empty: view.empty ? t(view.empty) : "",
    label: t(view.label),
  };
  const documentActions = (
    document: TeamHubDocumentTreeSummary,
  ): RoomDocumentMenuActions => ({
    canUseVersion: true,
    canRename: canRenameDocument(document),
    canDelete: Boolean(document.capabilities?.delete),
    canDuplicate: Boolean(document.capabilities?.duplicate),
    canExport: Boolean(document.capabilities?.export),
    busy: treeModel.trashPending,
    onCopyLink: () => {
      const reqScope = tenantId;
      const scopeSeq = scopeSeqRef.current;
      void copyDocumentLink(
        document,
        tenantId,
        () =>
          activeScopeRef.current !== reqScope ||
          scopeSeqRef.current !== scopeSeq,
      );
    },
    onRename: () => rename.beginRename(document),
    onDelete: () => treeModel.onTrashDocument(document),
    onDuplicate: () => treeModel.onDuplicateDocument(document),
    onExport: () => treeModel.onExportDocument(document),
    onShowHistory: () => setHistoryDocumentId(document.id),
  });
  const createBusy =
    Boolean(treeModel.creating) || treeModel.pending || Boolean(tree.error);
  const confirmingDeleteFolder = treeModel.confirmingDeleteFolderId
    ? treeFolders.find(
        (folder) => folder.id === treeModel.confirmingDeleteFolderId,
      )
    : undefined;
  const movingFolderDisabledIds = new Set<string>();
  if (treeModel.movingPlacement?.node_kind === "folder") {
    for (const folder of treeFolders) {
      if (isFolderMoveCycle(treeModel.movingPlacement.id, folder.id, treeItems))
        movingFolderDisabledIds.add(folder.id);
    }
  }
  // My pages' top level always ends with the guides; with nothing of one's
  // own yet they are all it lists. Recent always ends with them too.
  const nothingOwned =
    tree.isSuccess &&
    treeItems.length === 0 &&
    treeModel.pendingUploads.length === 0;
  const ownedEmpty = tab === "owned" && !folderId && nothingOwned;
  const sharedEmpty =
    tab === "shared" &&
    !folderId &&
    browsedTree.isSuccess &&
    levelDocuments.length === 0 &&
    openedFolder.folders.length === 0;
  // Until the top level loads it is unknown whether the listing or the intro
  // belongs there; drawing the listing's loading state first would flash.
  const sharedLoading = tab === "shared" && !folderId && browsedTree.isPending;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      {copy.copyingDocument ? (
        <CopyToMyDocumentsDialog
          document={copy.copyingDocument}
          error={copy.copyError}
          folders={treeFolders}
          items={treeItems}
          onCancel={copy.cancelCopy}
          onCopy={(targetFolderId) =>
            void copy.copyToMyDocuments(targetFolderId)
          }
          pending={copy.copyPending}
        />
      ) : null}
      {rename.dialog}
      {extracting && recentAccountId ? (
        <Suspense fallback={<Spinner />}>
          <DocumentTableDialog
            key={JSON.stringify([recentAccountId, tenantId])}
            accountId={recentAccountId}
            onReady={markExtractingReady}
            tenantId={tenantId}
            onClose={cancelExtracting}
          />
        </Suspense>
      ) : null}
      {creatingFolder ? (
        <NewFolderDialog
          defaultName={nextFolderName(treeItems, ownedFolderId, t)}
          onCancel={() => setCreatingFolder(false)}
          onCreate={async (name) => {
            const reqScope = tenantId;
            const scopeSeq = scopeSeqRef.current;
            await treeModel.onCreateNamedFolder(name, ownedFolderId);
            if (
              activeScopeRef.current !== reqScope ||
              scopeSeqRef.current !== scopeSeq
            ) {
              return;
            }
            setCreatingFolder(false);
            if (tab !== "owned") chooseTab("owned");
          }}
        />
      ) : null}
      {treeModel.renamingFolder ? (
        <RenameFolderDialog
          error={treeModel.error}
          name={treeModel.renamingFolder.name}
          onCancel={() => {
            treeModel.onRenameCancel();
            treeModel.onDismissError();
          }}
          onChange={treeModel.onRenameChange}
          onSubmit={treeModel.onRenameSubmit}
        />
      ) : null}
      {treeModel.movingPlacement ? (
        <MoveFolderPickerDialog
          currentParentId={treeModel.movingPlacement.parent_id}
          disabledFolderIds={movingFolderDisabledIds}
          folders={treeFolders}
          label={
            treeModel.movingPlacement.node_kind === "folder"
              ? treeModel.movingPlacement.name
              : undefined
          }
          onCancel={treeModel.onMoveCancel}
          onMove={(parentId) =>
            treeModel.onMove(treeModel.movingPlacement!, parentId)
          }
          rootLabel={t(m.ownedByMe)}
        />
      ) : null}
      {confirmingDeleteFolder ? (
        <RecursiveDeleteFolderDialog
          client={client}
          error={treeModel.error}
          folderId={confirmingDeleteFolder.id}
          initialSummary={localFolderSummary(
            treeItems,
            confirmingDeleteFolder.id,
          )}
          name={confirmingDeleteFolder.name}
          onCancel={treeModel.onCancelDeleteFolder}
          onConfirm={(options) =>
            treeModel.onConfirmDeleteFolderWithOptions(options)
          }
          pending={Boolean(treeModel.deletingFolderId)}
          scope="owned"
          tenantId={tenantId}
        />
      ) : null}
      {sharedFolderEdits.renamingFolder ? (
        <RenameFolderDialog
          error={sharedFolderEdits.error}
          name={sharedFolderEdits.renamingFolder.name}
          onCancel={sharedFolderEdits.onCancelRename}
          onChange={sharedFolderEdits.onChangeRename}
          onSubmit={sharedFolderEdits.onSubmitRename}
        />
      ) : null}
      {sharedFolderEdits.movingFolder ? (
        <MoveFolderPickerDialog
          currentParentId={sharedFolderEdits.movingFolder.parent_id}
          disabledFolderIds={sharedFolderMoveDisabledIds(
            sharedFolderEdits.movingFolder,
            browsedItems,
          )}
          folders={sharedFolders}
          label={sharedFolderEdits.movingFolder.name}
          onCancel={sharedFolderEdits.onCancelMove}
          onMove={(parentId) =>
            void sharedFolderEdits.moveFolder(
              sharedFolderEdits.movingFolder!,
              parentId,
            )
          }
          rootLabel={t(m.sharedWithMe)}
        />
      ) : null}
      {sharedFolderEdits.deletingFolder ? (
        <RecursiveDeleteFolderDialog
          client={client}
          error={sharedFolderEdits.error}
          folderId={sharedFolderEdits.deletingFolder.id}
          initialSummary={localFolderSummary(
            browsedItems,
            sharedFolderEdits.deletingFolder.id,
          )}
          name={sharedFolderEdits.deletingFolder.name}
          onCancel={sharedFolderEdits.cancelDelete}
          onConfirm={(options) =>
            void sharedFolderEdits.confirmDeleteFolder(options)
          }
          pending={sharedFolderEdits.pending}
          scope="shared"
          tenantId={tenantId}
        />
      ) : null}
      {trashOpen ? (
        <LibraryTrashDrawer
          client={client}
          onClose={() => setTrashOpen(false)}
          onRestored={reload}
          tenantId={tenantId}
        />
      ) : null}
      {historyDocumentId ? (
        <DocumentHistoryDialog
          client={client}
          documentId={historyDocumentId}
          onClose={() => setHistoryDocumentId(null)}
          tenantId={tenantId}
        />
      ) : null}
      {treeModel.trashingDocument ? (
        <DocumentDeleteDialog
          canRestore={
            treeModel.trashingDocument.capabilities?.can_restore ??
            tab === "owned"
          }
          error={treeModel.error}
          onCancel={treeModel.onTrashCancel}
          onConfirm={treeModel.onTrashConfirm}
          pending={treeModel.trashPending}
          title={treeModel.trashingDocument.title}
        />
      ) : null}
      {bulk.moving
        ? (() => {
            const moveItems = tab === "shared" ? browsedItems : treeItems;
            const parentByDocId = new Map<string, string | undefined>();
            for (const item of moveItems) {
              if (item.node_kind === "document") {
                parentByDocId.set(item.document_id, item.parent_id);
              }
            }
            const distinctParents = new Set<string | undefined>(
              bulk.moving.map((doc) => parentByDocId.get(doc.id)),
            );
            const hasMixedParents = distinctParents.size > 1;
            const commonParentId = hasMixedParents
              ? undefined
              : distinctParents.values().next().value;
            return (
              <MoveFolderPickerDialog
                currentParentId={commonParentId}
                pending={bulk.pending}
                disabled={bulk.stale}
                error={bulk.conflictError ?? undefined}
                folders={tab === "shared" ? sharedFolders : treeFolders}
                hasMixedParents={hasMixedParents}
                label={t(m.bulkDocumentCount, { count: bulk.moving.length })}
                onCancel={bulk.cancel}
                onMove={(parentId) => void bulk.moveTo(parentId)}
                rootLabel={
                  tab === "shared" ? t(m.sharedWithMe) : t(m.ownedByMe)
                }
              />
            );
          })()
        : null}
      {bulk.trashing || bulk.trashingFolders ? (
        (bulk.trashingFolders?.length ?? 0) > 0 ? (
          <BulkRecursiveDeleteDialog
            client={client}
            documents={bulk.trashing ?? []}
            error={bulk.conflictError}
            folders={bulk.trashingFolders ?? []}
            items={tab === "shared" ? browsedItems : treeItems}
            onCancel={bulk.cancel}
            onConfirm={(options) => void bulk.trash(options)}
            pending={bulk.pending}
            scope={tab === "shared" ? "shared" : "owned"}
            tenantId={tenantId}
          />
        ) : bulk.trashing ? (
          <DocumentDeleteDialog
            heading={t(m.deleteFilesTitle, { count: bulk.trashing.length })}
            disabled={bulk.stale}
            error={bulk.conflictError}
            canRestore={bulk.trashing.every(
              (doc) => doc.capabilities?.can_restore ?? tab === "owned",
            )}
            onCancel={bulk.cancel}
            onConfirm={() => void bulk.trash()}
            pending={bulk.pending}
            title={
              bulk.trashing.length === 1
                ? documentFileName(bulk.trashing[0]!)
                : t(m.bulkDocumentCount, { count: bulk.trashing.length })
            }
          >
            <ul className="workspace-scrollbar mx-5 mb-3 max-h-40 overflow-auto text-sm text-app-body">
              {bulk.trashing.map((doc) => (
                <li
                  className="truncate py-1"
                  key={doc.id}
                  title={documentFileName(doc)}
                >
                  {documentFileName(doc)}
                </li>
              ))}
            </ul>
          </DocumentDeleteDialog>
        ) : null
      ) : null}
      <FileDropTarget
        // Dropped files and folders land in the open folder, or My pages root.
        canAccept={() => !extracting && tab === "owned" && !createBusy}
        className="relative flex min-h-0 min-w-0 flex-1"
        onFiles={(_files, transfer) =>
          treeModel.onExternalDropFiles(
            readDroppedUploadSources(transfer),
            ownedFolderId,
          )
        }
        outlined
        testId="workspace-file-drop-target"
        title={t(m.releaseToUploadTo, {
          folder: (ownedFolderId && trail.at(-1)?.name) || t(m.myPages),
        })}
      >
        <main
          className="workspace-content-viewport workspace-scrollbar min-w-0 flex-1 overflow-y-auto bg-app-canvas [scrollbar-gutter:stable]"
          data-testid="library-document-scroll"
        >
          <div
            className={
              bulk.totalSelectedCount > 0
                ? "workspace-file-browser pb-24!"
                : "workspace-file-browser"
            }
          >
            <LibraryDocumentsHeader
              createBusy={createBusy}
              importRef={treeModel.importRef}
              onCreateDocument={() => treeModel.onCreateDocument(ownedFolderId)}
              onExtractTable={recentAccountId ? openExtracting : undefined}
              onImport={(file) => {
                if (tab !== "owned") chooseTab("owned");
                treeModel.onImport(file, ownedFolderId);
              }}
              onImportPick={() => treeModel.onImportPick(ownedFolderId)}
              onNewFolder={() => setCreatingFolder(true)}
              onOpenTrash={() => setTrashOpen(true)}
              onUploadFolder={(files) => {
                if (tab !== "owned") chooseTab("owned");
                treeModel.onUploadFolder(files, ownedFolderId);
              }}
              trashCount={
                typeof trashQuery.data?.total_count === "number"
                  ? trashQuery.data.total_count
                  : 0
              }
            />
            <nav
              aria-label={t(m.libraryTimeViews)}
              className="mb-6 flex flex-wrap items-center gap-2"
            >
              <Link
                className="inline-flex h-8 items-center gap-2 rounded-lg border border-border bg-card px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={dayReviewPath(tenantId)}
              >
                <Icon icon={Calendar03Icon} size={14} />
                {t(m.thisDay)}
              </Link>
              <Link
                className="inline-flex h-8 items-center gap-2 rounded-lg border border-border bg-card px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={libraryWeekPath(tenantId)}
              >
                <Icon icon={Clock01Icon} size={14} />
                {t(m.whatChangedThisWeek)}
              </Link>
              {pinnedCardsEnabled ? (
                <Link
                  className="inline-flex h-8 items-center gap-2 rounded-lg border border-border bg-card px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={pinnedWidgetsPath(tenantId)}
                >
                  <Icon icon={PinIcon} size={14} />
                  {t(m.pinnedLiveCards)}
                </Link>
              ) : null}
              {lifeAlchemyEnabled ? (
                <Link
                  className="inline-flex h-8 items-center gap-2 rounded-lg border border-border bg-card px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`/t/${encodeURIComponent(tenantId)}/library/life-alchemy`}
                >
                  <Icon icon={Ticket02Icon} size={14} />
                  {t(m.monthlyReceipts)}
                </Link>
              ) : null}
            </nav>
            {tab === "meetings" ||
            tab === "gallery" ? null : hasRecentlyOpened ? (
              <RecentDocumentsStrip tenantId={tenantId} />
            ) : (
              <RecentDocumentCards
                documents={recentDocuments}
                error={recent.error}
                pending={recent.isPending}
                tenantId={tenantId}
                trailing={<LibraryGuideRecentCards tenantId={tenantId} />}
              />
            )}
            {/* Each tab's own control sits at the end of the tab row. */}
            <div className="workspace-tab-row">
              <WorkspaceTabs
                className={
                  workspaceTree.desktopSidebarVisible ? "sm:hidden" : undefined
                }
                onChange={chooseTab}
                value={tab}
              />
              {tab === "meetings" ? (
                <MeetingsRangeControl tenantId={tenantId} />
              ) : tab === "gallery" ||
                ownedEmpty ||
                sharedLoading ||
                sharedEmpty ? null : (
                <LibrarySortSelect onChange={setSortBy} value={sortBy} />
              )}
            </div>
            <LibraryUploadSummary uploads={treeModel.pendingUploads} />
            {tab === "meetings" ? (
              <MeetingsPanel
                empty={<LibraryTabIntro kind="meetings" />}
                tenantId={tenantId}
              />
            ) : tab === "gallery" ? (
              <Suspense
                fallback={
                  <div
                    className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground"
                    role="status"
                  >
                    <Spinner size={16} />
                  </div>
                }
              >
                <LibraryGalleryView tenantId={tenantId} />
              </Suspense>
            ) : sharedLoading ? null : sharedEmpty ? (
              <LibraryTabIntro kind="shared" />
            ) : (
              <div className={tab === "owned" ? "library-my-pages" : undefined}>
                <LibraryFolderListing
                  activeFilters={quickFilters}
                  activeView={activeView}
                  browsedError={browsedTree.error}
                  browsedPending={browsedTree.isPending}
                  bulkBar={
                    <LibraryFloatingBulkBar
                      canCopy={copyDocuments.length > 0}
                      canMove={bulk.canMove}
                      canTrash={bulk.canTrash}
                      locked={bulk.locked}
                      selectionWarning={bulk.selectionWarning}
                      onDeselectLocked={bulk.keepDeletable}
                      documentCount={bulk.count}
                      folderCount={bulk.folderCount}
                      onClear={bulk.clear}
                      onCopyLinks={() => void bulk.copyLinks(copyDocuments)}
                      onMove={bulk.beginMove}
                      onTrash={bulk.beginTrash}
                      outcome={bulk.outcome}
                      pending={bulk.pending}
                      totalSizeBytes={bulk.totalSelectedSizeBytes}
                    />
                  }
                  documentActions={documentActions}
                  documents={levelDocuments}
                  emptyActions={
                    tab === "owned"
                      ? {
                          busy: createBusy,
                          onCreateDocument: () =>
                            treeModel.onCreateDocument(ownedFolderId),
                          onImportPick: () =>
                            treeModel.onImportPick(ownedFolderId),
                        }
                      : undefined
                  }
                  error={
                    tab === "shared"
                      ? (sharedFolderEdits.error ?? treeModel.error)
                      : treeModel.error
                  }
                  examples={
                    ownedEmpty ? (
                      <LibraryGetStarted tenantId={tenantId} />
                    ) : undefined
                  }
                  failedUploads={treeModel.failedUploads}
                  folderActions={
                    !organize
                      ? undefined
                      : tab === "owned"
                        ? {
                            busy: Boolean(treeModel.deletingFolderId),
                            onDelete: treeModel.onDeleteFolder,
                            onMove: treeModel.onMoveBegin,
                            onRename: treeModel.onBeginRename,
                          }
                        : {
                            busy: sharedFolderEdits.pending,
                            onDelete: (targetFolderId) => {
                              const found = sharedFolders.find(
                                (folder) => folder.id === targetFolderId,
                              );
                              if (found) sharedFolderEdits.onBeginDelete(found);
                            },
                            onMove: sharedFolderEdits.onBeginMove,
                            onRename: sharedFolderEdits.onBeginRename,
                          }
                  }
                  folderId={folderId}
                  folderSizesById={folderSizesById}
                  folders={openedFolder.folders}
                  onClearFilters={() => {
                    setSearchQuery("");
                    setQuickFilters(new Set());
                  }}
                  onCopy={copy.beginCopy}
                  onDismissError={() => {
                    treeModel.onDismissError();
                    sharedFolderEdits.dismissError();
                  }}
                  onDismissFailedUpload={treeModel.onDismissFailedUpload}
                  onOpenFolder={openFolder}
                  onQuickDelete={(document) => {
                    const restorable =
                      document.capabilities?.can_restore ?? tab === "owned";
                    if (!restorable) {
                      treeModel.onTrashDocument(document);
                      return;
                    }
                    treeModel.onQuickTrashDocument(document);
                  }}
                  onRetryAllFailedUploads={treeModel.onRetryAllFailedUploads}
                  onRetryFailedUpload={treeModel.onRetryFailedUpload}
                  onSearchQueryChange={setSearchQuery}
                  onToggleFilter={toggleQuickFilter}
                  onToggleFolderSelected={
                    organize ? bulk.toggleFolder : undefined
                  }
                  onToggleSelectAll={
                    !organize
                      ? undefined
                      : (visibleFolderIds, visibleDocIds) => {
                          const allSelected =
                            visibleFolderIds.every((id) =>
                              bulk.selectedFolderIds.has(id),
                            ) &&
                            visibleDocIds.every((id) =>
                              bulk.selectedDocumentIds.has(id),
                            );
                          if (allSelected) bulk.clear();
                          else bulk.selectAll(visibleFolderIds, visibleDocIds);
                        }
                  }
                  onToggleSelected={organize ? bulk.toggle : undefined}
                  pendingUploads={treeModel.pendingUploads}
                  searchQuery={searchQuery}
                  selectedDocumentIds={bulk.selectedDocumentIds}
                  selectedFolderIds={bulk.selectedFolderIds}
                  sortBy={sortBy}
                  tab={tab}
                  tenantId={tenantId}
                  trail={trail}
                  trailing={
                    tab === "owned" && !folderId ? (
                      <LibraryGuideRows tenantId={tenantId} />
                    ) : undefined
                  }
                  uploadsActive={Boolean(treeModel.creating)}
                />
              </div>
            )}
          </div>
        </main>
      </FileDropTarget>
    </div>
  );
}

/** The personal tree behind My pages, with the same model the sidebar tree uses. */
function useOwnedDocumentTree(client: TeamHubClient, tenantId: string) {
  const queryClient = useQueryClient();
  const tree = useQuery({
    queryFn: async () => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/document-tree", {
          params: { path: { tenantId } },
        }),
      );
      return { ...data, items: filterDocumentTreeItems(data?.items) };
    },
    queryKey: myDocumentTreeQueryKey(tenantId),
    staleTime: 60_000,
  });
  // One reread covers both trees, Trash, and the smart view every Library list builds on.
  function reload() {
    return Promise.all([
      queryClient.invalidateQueries({
        queryKey: myDocumentTreeQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: sharedDocumentTreeQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: libraryDocumentsTenantQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: libraryTrashQueryKey(tenantId),
      }),
    ]);
  }
  const treeModel = useMyDocumentsTreeModel({
    collapseFoldersInitially: true,
    items: filterDocumentTreeItems(tree.data?.items),
    loadError: tree.error,
    onChanged: reload,
    pending: tree.isPending,
    tenantId,
  });
  return { reload, tree, treeModel };
}

function DocumentHistoryDialog({
  client,
  documentId,
  onClose,
  tenantId,
}: {
  client: TeamHubClient;
  documentId: string;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  return (
    <Suspense
      fallback={
        <div
          className="flex items-center justify-center gap-2 py-8 text-sm text-app-muted"
          role="status"
        >
          <Spinner size={16} />
          {t(m.loadingHistory)}
        </div>
      }
    >
      <UnifiedDocumentTimelineDialog
        client={client}
        documentId={documentId}
        tenantId={tenantId}
        onClose={onClose}
      />
    </Suspense>
  );
}

function copyDocumentLink(
  document: TeamHubDocumentTreeSummary,
  tenantId: string,
  isStale?: () => boolean,
) {
  const url = new URL(
    documentDetailPath({ documentId: document.id, tenantId }),
    window.location.origin,
  ).toString();
  return writeDocumentLinkClipboard({
    documentId: document.id,
    tenantId,
    title: document.title,
    url,
  })
    .then(() => {
      if (isStale?.()) return;
      showToast({
        message: translate(m.linkCopied),
        tone: "success",
      });
    })
    .catch(() => {
      if (isStale?.()) return;
      showToast({
        message: translate(m.copyFailed),
        tone: "danger",
      });
    });
}

export function MyDocumentsTree(props: MyDocumentsTreeProps) {
  return (
    <div className="space-y-1">
      <MyDocumentsTreeView
        {...useMyDocumentsTreeModel(props)}
        collapseCollectionInitially={props.collapseCollectionInitially}
      />
      <SharedDocumentsTree
        activeDocumentId={props.activeDocumentId}
        tenantId={props.tenantId}
      />
    </div>
  );
}
