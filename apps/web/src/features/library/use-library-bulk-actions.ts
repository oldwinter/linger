import { QueryClientContext } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocumentPlacementNode,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { writeClipboardText } from "@/lib/clipboard";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  type LibraryFolder,
  folderDescendantDocuments,
  folderDescendantFolders,
} from "./library-folder-browser";
import {
  type SharedFolderDeleteMode,
  collapseOverlappingFolders,
} from "./library-folder-delete-dialog";
import { selectedDocumentsMarkdown } from "./library-selection-links";
import { libraryMessages as m } from "./library.messages";
import { removeRecentDocument } from "./recent-documents";
import { useRecentDocumentsAccountId } from "./use-recent-documents";

const selectionLimit = 500;
const EMPTY_SELECTION: ReadonlySet<string> = new Set();

export type LibrarySelectionKey = `folder:${string}` | `doc:${string}`;

export interface LibraryBulkOutcome {
  failed: boolean;
  message: string;
}

interface LibraryBulkActionsInput {
  client: TeamHubClient;
  documents: readonly TeamHubDocumentTreeSummary[];
  folders?: readonly LibraryFolder[];
  items: readonly TeamHubDocumentPlacementNode[];
  onChanged: () => Promise<unknown>;
  /** A sort only resets the range anchor, not the selected rows. */
  sortBy?: string;
  resetKey: string;
  scope?: "owned" | "shared";
  tenantId: string;
  /** Opt into POST /v0/documents/batch-trash (with 404/405 fallback). */
  useBatchTrash?: boolean;
}

type BulkTarget =
  | { documents: TeamHubDocumentTreeSummary[]; kind: "move"; source?: string }
  | {
      documents: TeamHubDocumentTreeSummary[];
      folders: LibraryFolder[];
      kind: "trash";
      source?: string;
    };

/**
 * Selection and bulk Move, Delete and Copy links for the visible Library rows.
 * Only checked rows move, delete or copy; folders in the same level can also
 * be checked for recursive batch deletion.
 */
export function useLibraryBulkActions({
  client,
  documents,
  folders = [],
  items,
  onChanged,
  resetKey,
  sortBy,
  scope = "owned",
  tenantId,
  useBatchTrash = false,
}: LibraryBulkActionsInput) {
  const accountId = useRecentDocumentsAccountId();
  const queryClient = useContext(QueryClientContext);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const [selection, setSelection] = useState<{
    documentIds: ReadonlySet<string>;
    folderIds: ReadonlySet<string>;
    key: string;
  }>({
    documentIds: EMPTY_SELECTION,
    folderIds: EMPTY_SELECTION,
    key: resetKey,
  });
  const [targets, setTargets] = useState<BulkTarget | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setSelection({
      documentIds: EMPTY_SELECTION,
      folderIds: EMPTY_SELECTION,
      key: resetKey,
    });
    setTargets(null);
    setConflictError(null);
  }
  const selectedIds =
    selection.key === resetKey ? selection.documentIds : EMPTY_SELECTION;
  const selectedFolderIds =
    selection.key === resetKey ? selection.folderIds : EMPTY_SELECTION;
  const anchorRef = useRef<{ key: string; target: LibrarySelectionKey } | null>(
    null,
  );
  useEffect(() => {
    anchorRef.current = null;
  }, [resetKey, sortBy]);
  const [pending, setPending] = useState(false);
  const runningRef = useRef(false);
  const [outcome, setOutcome] = useState<LibraryBulkOutcome | null>(null);

  const placements = useMemo(
    () =>
      new Map(
        items.flatMap((item) =>
          item.node_kind === "document"
            ? ([[item.document_id, item.parent_id]] as const)
            : [],
        ),
      ),
    [items],
  );
  const selected = useMemo(
    () => documents.filter((document) => selectedIds.has(document.id)),
    [documents, selectedIds],
  );
  const selectedFolders = useMemo(
    () => folders.filter((folder) => selectedFolderIds.has(folder.id)),
    [folders, selectedFolderIds],
  );

  // Prune hidden rows, but keep any dialog's original targets for stale checks.
  if (
    selected.length !== selectedIds.size ||
    selectedFolders.length !== selectedFolderIds.size
  ) {
    setSelection({
      documentIds: new Set(selected.map((doc) => doc.id)),
      folderIds: new Set(selectedFolders.map((folder) => folder.id)),
      key: resetKey,
    });
  }
  const parents = new Set(selected.map((doc) => placements.get(doc.id)));
  const source = parents.values().next().value;
  const filesOnly = selectedFolders.length === 0 && selected.length > 0;
  const locked = selected.filter((doc) => !doc.capabilities?.delete).length;
  const selectionWarning = !filesOnly
    ? undefined
    : selected.length > selectionLimit
      ? translate(m.selectionLimit, { limit: selectionLimit })
      : parents.size > 1
        ? translate(m.selectionFolder)
        : undefined;
  const ready =
    filesOnly &&
    !selectionWarning &&
    selected.every(
      (doc) =>
        doc.capabilities?.read &&
        (scope === "shared" || placements.has(doc.id)),
    );
  const canMove = ready;
  const canTrash = selectedFolders.length > 0 || (ready && locked === 0);
  const stale =
    !!targets &&
    (targets.kind === "move" || !targets.folders.length) &&
    (!ready ||
      targets.source !== source ||
      targets.documents.length !== selected.length ||
      targets.documents.some((doc) => !selectedIds.has(doc.id)) ||
      (targets.kind === "trash" &&
        (locked > 0 ||
          targets.documents.some(
            (doc) =>
              doc.capabilities?.can_restore !==
              selected.find((row) => row.id === doc.id)?.capabilities
                ?.can_restore,
          ))));

  const totalSelectedSizeBytes = useMemo(() => {
    const seenDocIds = new Set<string>();
    let total = 0;
    for (const doc of selected) {
      seenDocIds.add(doc.id);
      total += doc.size_bytes ?? 0;
    }
    for (const folder of selectedFolders) {
      for (const descendant of folderDescendantDocuments(items, folder.id)) {
        if (!seenDocIds.has(descendant.id)) {
          seenDocIds.add(descendant.id);
          total += descendant.size_bytes ?? 0;
        }
      }
    }
    return total;
  }, [items, selected, selectedFolders]);

  const applyRangeOrToggle = useCallback(
    (
      target: LibrarySelectionKey,
      shiftKey?: boolean,
      orderedKeys?: readonly LibrarySelectionKey[],
    ) => {
      const anchor =
        anchorRef.current?.key === resetKey ? anchorRef.current.target : null;
      anchorRef.current = { key: resetKey, target };
      setSelection((current) => {
        const docIds = new Set(
          current.key === resetKey ? current.documentIds : EMPTY_SELECTION,
        );
        const folderIds = new Set(
          current.key === resetKey ? current.folderIds : EMPTY_SELECTION,
        );
        if (shiftKey && anchor && orderedKeys && orderedKeys.length > 0) {
          const start = orderedKeys.indexOf(anchor);
          const end = orderedKeys.indexOf(target);
          if (start >= 0 && end >= 0) {
            const [lo, hi] = start <= end ? [start, end] : [end, start];
            const shouldSelect = target.startsWith("doc:")
              ? !docIds.has(target.slice(4))
              : !folderIds.has(target.slice(7));
            for (let i = lo; i <= hi; i += 1) {
              const entry = orderedKeys[i]!;
              if (entry.startsWith("doc:")) {
                const id = entry.slice(4);
                if (shouldSelect) docIds.add(id);
                else docIds.delete(id);
              } else {
                const id = entry.slice(7);
                if (shouldSelect) folderIds.add(id);
                else folderIds.delete(id);
              }
            }
            return { documentIds: docIds, folderIds, key: resetKey };
          }
        }
        if (target.startsWith("doc:")) {
          const id = target.slice(4);
          if (docIds.has(id)) docIds.delete(id);
          else docIds.add(id);
        } else {
          const id = target.slice(7);
          if (folderIds.has(id)) folderIds.delete(id);
          else folderIds.add(id);
        }
        return { documentIds: docIds, folderIds, key: resetKey };
      });
    },
    [resetKey],
  );

  const toggle = useCallback(
    (
      documentId: string,
      shiftKey?: boolean,
      orderedKeys?: readonly LibrarySelectionKey[],
    ) => {
      applyRangeOrToggle(`doc:${documentId}`, shiftKey, orderedKeys);
    },
    [applyRangeOrToggle],
  );

  const toggleFolder = useCallback(
    (
      folderId: string,
      shiftKey?: boolean,
      orderedKeys?: readonly LibrarySelectionKey[],
    ) => {
      applyRangeOrToggle(`folder:${folderId}`, shiftKey, orderedKeys);
    },
    [applyRangeOrToggle],
  );

  const selectAll = useCallback(
    (folderIds: readonly string[], documentIds: readonly string[]) => {
      setSelection({
        documentIds: new Set(documentIds),
        folderIds: new Set(folderIds),
        key: resetKey,
      });
      setOutcome(null);
    },
    [resetKey],
  );

  const clear = useCallback(() => {
    setSelection({
      documentIds: EMPTY_SELECTION,
      folderIds: EMPTY_SELECTION,
      key: resetKey,
    });
    anchorRef.current = null;
    setOutcome(null);
  }, [resetKey]);

  function beginMove() {
    if (!canMove) return;
    setConflictError(null);
    setOutcome(null);
    setTargets({ documents: selected, kind: "move", source });
  }

  function beginTrash() {
    if (!canTrash) return;
    setOutcome(null);
    setConflictError(null);
    setTargets({
      documents: selected,
      folders: selectedFolders,
      kind: "trash",
      source,
    });
  }

  // File-only operations must be one atomic request. Never fall back to
  // individual deletes, even when a mixed-version server returns a 404.
  async function submitFiles(active: BulkTarget, parentId?: string) {
    if (stale || runningRef.current) return;
    runningRef.current = true;
    setPending(true);
    setConflictError(null);
    const documentIds = active.documents.map((doc) => doc.id);
    const params = { path: { tenantId } };
    const body = {
      view: scope,
      source_folder_id: active.source,
      document_ids: documentIds,
    };
    try {
      if (parentId !== undefined) {
        const destination =
          parentId === "__root__"
            ? { move_to_root: true as const }
            : { parent_id: parentId };
        await teamHubDone(
          client.api.POST("/v0/tenants/{tenantId}/me/library/documents/move", {
            params,
            body: { selection: body, destination },
          }),
        );
      } else {
        await teamHubDone(
          client.api.POST("/v0/tenants/{tenantId}/me/library/documents/trash", {
            params,
            body,
          }),
        );
        for (const id of documentIds)
          removeRecentDocument(accountId, tenantId, id);
      }
      setTargets(null);
      setSelection((current) =>
        current.key === resetKey
          ? {
              documentIds: EMPTY_SELECTION,
              folderIds: EMPTY_SELECTION,
              key: resetKey,
            }
          : current,
      );
      setOutcome(describeOutcome(active.kind, documentIds.length, []));
    } catch (cause) {
      setConflictError(
        formatSafeUiError(
          cause,
          translate(
            active.kind === "move" ? m.itemNotMoved : m.documentNotDeleted,
          ),
        ),
      );
    } finally {
      try {
        const submitted = new Set(documentIds);
        await Promise.all([
          onChanged(),
          active.kind === "trash" &&
            queryClient?.invalidateQueries({
              queryKey: ["teamhub", tenantId, "document"],
              predicate: ({ queryKey }) =>
                typeof queryKey[3] === "string" && submitted.has(queryKey[3]),
            }),
        ]);
      } finally {
        runningRef.current = false;
        setPending(false);
      }
    }
  }

  async function moveTo(parentId: string) {
    if (targets?.kind === "move") await submitFiles(targets, parentId);
  }

  async function trashDocumentsSingle(
    docs: readonly TeamHubDocumentTreeSummary[],
  ): Promise<{
    succeeded: Set<string>;
    failed: TeamHubDocumentTreeSummary[];
  }> {
    const results = await Promise.allSettled(
      docs.map(async (document) => {
        if (!document.capabilities?.delete) {
          throw new Error(`${document.title} cannot be deleted`);
        }
        await teamHubDone(
          client.api.DELETE("/v0/documents/{documentId}", {
            params: { path: { documentId: document.id } },
          }),
        );
        removeRecentDocument(accountId, tenantId, document.id);
        return document;
      }),
    );
    const succeeded = new Set<string>();
    const failed: TeamHubDocumentTreeSummary[] = [];
    docs.forEach((doc, index) => {
      if (results[index]?.status === "fulfilled") succeeded.add(doc.id);
      else failed.push(doc);
    });
    return { failed, succeeded };
  }

  async function trashDocumentsViaBatch(
    docs: readonly TeamHubDocumentTreeSummary[],
  ): Promise<{
    succeeded: Set<string>;
    failed: TeamHubDocumentTreeSummary[];
  }> {
    const deletable = docs.filter((doc) => Boolean(doc.capabilities?.delete));
    const nonDeletable = docs.filter((doc) => !doc.capabilities?.delete);
    if (deletable.length === 0) {
      return { failed: [...nonDeletable], succeeded: new Set() };
    }
    const succeeded = new Set<string>();
    const failed: TeamHubDocumentTreeSummary[] = [...nonDeletable];
    const byId = new Map(deletable.map((doc) => [doc.id, doc]));
    // Respect server cap of 200 IDs per batch request.
    for (let offset = 0; offset < deletable.length; offset += 200) {
      const chunk = deletable.slice(offset, offset + 200);
      try {
        const res = await teamHubData(
          client.api.POST("/v0/documents/batch-trash", {
            body: { document_ids: chunk.map((doc) => doc.id) },
          }),
        );
        if (!res || typeof res !== "object" || Array.isArray(res)) {
          failed.push(...chunk);
          continue;
        }
        const rawSucceeded = res.succeeded;
        const rawFailed = res.failed;
        const hasValidSucceeded =
          rawSucceeded === undefined ||
          rawSucceeded === null ||
          (Array.isArray(rawSucceeded) &&
            rawSucceeded.every((id) => typeof id === "string"));
        const hasValidFailed =
          rawFailed === undefined ||
          rawFailed === null ||
          (Array.isArray(rawFailed) &&
            rawFailed.every(
              (failure) =>
                failure !== null &&
                typeof failure === "object" &&
                !Array.isArray(failure) &&
                "document_id" in failure &&
                typeof failure.document_id === "string",
            ));
        if (!hasValidSucceeded || !hasValidFailed) {
          failed.push(...chunk);
          continue;
        }
        const chunkSucceeded = new Set<string>();
        for (const id of rawSucceeded ?? []) {
          if (!byId.has(id)) continue;
          chunkSucceeded.add(id);
          succeeded.add(id);
          removeRecentDocument(accountId, tenantId, id);
        }
        const chunkFailedIds = new Set<string>();
        for (const failure of rawFailed ?? []) {
          const doc = byId.get(failure.document_id);
          if (
            doc &&
            !chunkSucceeded.has(doc.id) &&
            !chunkFailedIds.has(doc.id)
          ) {
            chunkFailedIds.add(doc.id);
            failed.push(doc);
          }
        }
        for (const doc of chunk) {
          if (!chunkSucceeded.has(doc.id) && !chunkFailedIds.has(doc.id)) {
            chunkFailedIds.add(doc.id);
            failed.push(doc);
          }
        }
      } catch (err) {
        // Mixed-version compatibility: fall back to single-DELETE if an older
        // TeamHub server does not implement batch-trash yet.
        const status =
          typeof err === "object" && err !== null && "status" in err
            ? (err as { status?: unknown }).status
            : undefined;
        if (status === 404 || status === 405) {
          const fallback = await trashDocumentsSingle(chunk);
          for (const id of fallback.succeeded) succeeded.add(id);
          failed.push(...fallback.failed);
        } else {
          failed.push(...chunk);
        }
      }
    }
    return { failed, succeeded };
  }

  async function trash(options?: {
    emptyFolderIds?: ReadonlySet<string>;
    sharedFolderMode?: SharedFolderDeleteMode;
  }) {
    const active = targets;
    if (!active || active.kind !== "trash" || runningRef.current) return;
    if (!active.folders.length) return submitFiles(active);
    // Intersection guard: never act on items hidden by active filters/search.
    const visibleDocIds = new Set(documents.map((doc) => doc.id));
    const visibleFolderIds = new Set(folders.map((folder) => folder.id));
    const visibleDocs = active.documents.filter((doc) =>
      visibleDocIds.has(doc.id),
    );
    const visibleFolders = active.folders.filter((folder) =>
      visibleFolderIds.has(folder.id),
    );
    if (visibleDocs.length === 0 && visibleFolders.length === 0) {
      setTargets(null);
      return;
    }
    runningRef.current = true;
    setConflictError(null);
    setPending(true);
    try {
      // Collapse overlapping ancestor/descendant folders so flat-search bulk
      // deletes never issue redundant deletes on nested subtrees.
      const foldedFolders = collapseOverlappingFolders(items, visibleFolders);
      const effectiveSharedMode: SharedFolderDeleteMode =
        scope === "shared"
          ? (options?.sharedFolderMode ?? "include_deletable_documents")
          : "include_deletable_documents";

      // Snapshot descendants upfront BEFORE any DELETE mutates the tree so
      // folder_only reparenting never loses track of which docs belonged to
      // a succeeded folder if a sibling folder fails and the user retries.
      const descendantDocsByFolderId = new Map<string, string[]>();
      const descendantFoldersByFolderId = new Map<string, string[]>();
      const coveredDocIds = new Set<string>();
      for (const folder of foldedFolders) {
        const descDocs = folderDescendantDocuments(items, folder.id).map(
          (doc) => doc.id,
        );
        descendantDocsByFolderId.set(folder.id, descDocs);
        descendantFoldersByFolderId.set(
          folder.id,
          folderDescendantFolders(items, folder.id).map((sub) => sub.id),
        );
        for (const docId of descDocs) {
          coveredDocIds.add(docId);
        }
      }
      const standaloneDocs = visibleDocs.filter(
        (doc) => !coveredDocIds.has(doc.id),
      );

      const removeSelectionIds = (
        docIdsToRemove: ReadonlySet<string>,
        folderIdsToRemove: ReadonlySet<string>,
      ) => {
        if (docIdsToRemove.size === 0 && folderIdsToRemove.size === 0) return;
        setSelection((current) => ({
          documentIds: new Set(
            [
              ...(current.key === resetKey
                ? current.documentIds
                : EMPTY_SELECTION),
            ].filter((id) => !docIdsToRemove.has(id)),
          ),
          folderIds: new Set(
            [
              ...(current.key === resetKey
                ? current.folderIds
                : EMPTY_SELECTION),
            ].filter((id) => !folderIdsToRemove.has(id)),
          ),
          key: resetKey,
        }));
      };

      const docOutcome =
        standaloneDocs.length > 0
          ? useBatchTrash
            ? await trashDocumentsViaBatch(standaloneDocs)
            : await trashDocumentsSingle(standaloneDocs)
          : {
              failed: [] as TeamHubDocumentTreeSummary[],
              succeeded: new Set<string>(),
            };
      if (docOutcome.succeeded.size > 0) {
        removeSelectionIds(docOutcome.succeeded, EMPTY_SELECTION);
      }

      // In folder_only mode, uncheck every document and nested folder covered
      // by selected folders BEFORE issuing any folder DELETE request. That way,
      // even if a folder DELETE's HTTP response is lost after the server
      // already moved its files to root, retrying remaining folders can NEVER
      // reclassify those returned files as standalone files for batch-trash.
      if (effectiveSharedMode === "folder_only" && foldedFolders.length > 0) {
        const allCoveredFolders = new Set<string>();
        for (const subIds of descendantFoldersByFolderId.values()) {
          for (const subId of subIds) allCoveredFolders.add(subId);
        }
        removeSelectionIds(coveredDocIds, allCoveredFolders);
      }

      const succeededFolderIds = new Set<string>();
      const failedFolders: LibraryFolder[] = [];
      const conflictFolders: LibraryFolder[] = [];
      let totalDeletedFolders = 0;
      let totalFolderTrashedDocs = 0;
      let totalFolderKeptDocs = 0;

      // Serialize folder deletes within one tree to avoid PostgreSQL
      // Serializable (40001) conflicts between concurrent sibling deletes.
      for (const folder of foldedFolders) {
        const isEmpty = Boolean(options?.emptyFolderIds?.has(folder.id));
        try {
          if (isEmpty) {
            if (scope === "shared") {
              await teamHubDone(
                client.api.DELETE(
                  "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
                  {
                    params: { path: { folderId: folder.id, tenantId } },
                  },
                ),
              );
            } else {
              await teamHubDone(
                client.api.DELETE(
                  "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
                  {
                    params: { path: { placementId: folder.id, tenantId } },
                  },
                ),
              );
            }
            succeededFolderIds.add(folder.id);
            totalDeletedFolders += 1;
          } else {
            const result =
              scope === "shared"
                ? await teamHubData(
                    client.api.DELETE(
                      "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
                      {
                        params: {
                          path: { folderId: folder.id, tenantId },
                          query: {
                            mode: effectiveSharedMode,
                            recursive: true,
                          },
                        },
                      },
                    ),
                  )
                : await teamHubData(
                    client.api.DELETE(
                      "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
                      {
                        params: {
                          path: { placementId: folder.id, tenantId },
                          query: { recursive: true },
                        },
                      },
                    ),
                  );
            for (const trashedId of result?.trashed_document_ids ?? []) {
              removeRecentDocument(accountId, tenantId, trashedId);
            }
            succeededFolderIds.add(folder.id);
            totalDeletedFolders += result?.deleted_folders ?? 1;
            totalFolderTrashedDocs += result?.trashed_documents ?? 0;
            totalFolderKeptDocs += result?.kept_documents ?? 0;
          }

          // Immediately drop the succeeded folder, all collapsed descendant
          // folders, and ALL covered descendant documents (in BOTH
          // include_deletable_documents AND folder_only modes!) from selection
          // so a retry of a later failed folder can NEVER reclassify files
          // returned to root by folder_only as standalone files to trash.
          const folderCleared = new Set<string>([
            folder.id,
            ...(descendantFoldersByFolderId.get(folder.id) ?? []),
          ]);
          const docsCleared = new Set<string>(
            descendantDocsByFolderId.get(folder.id) ?? [],
          );
          removeSelectionIds(docsCleared, folderCleared);
        } catch (deleteError) {
          const code =
            typeof deleteError === "object" &&
            deleteError !== null &&
            "code" in deleteError
              ? (deleteError as { code?: unknown }).code
              : undefined;
          const status =
            typeof deleteError === "object" &&
            deleteError !== null &&
            "status" in deleteError
              ? (deleteError as { status?: unknown }).status
              : undefined;
          if (
            isEmpty &&
            (status === 409 || code === "DOCUMENT_FOLDER_NOT_EMPTY")
          ) {
            conflictFolders.push(folder);
          } else {
            failedFolders.push(folder);
          }
        }
      }

      if (conflictFolders.length > 0) {
        if (queryClient) {
          await Promise.all(
            conflictFolders.map((folder) =>
              queryClient.invalidateQueries({
                queryKey: [
                  "teamhub",
                  tenantId,
                  "folder-summary",
                  scope,
                  folder.id,
                ],
              }),
            ),
          );
        }
        setConflictError(translate(m.deleteFolderNotEmptyChanged));
        setTargets({
          documents: docOutcome.failed,
          folders: conflictFolders,
          kind: "trash",
        });
        if (failedFolders.length > 0 || docOutcome.failed.length > 0) {
          setOutcome(
            describeMixedTrashOutcome({
              deletedFolders: totalDeletedFolders,
              failedDocs: docOutcome.failed,
              failedFolders: [...conflictFolders, ...failedFolders],
              folderTotal: foldedFolders.length,
              keptDocs: totalFolderKeptDocs,
              standaloneDocTotal: standaloneDocs.length,
              trashedDocs: totalFolderTrashedDocs + docOutcome.succeeded.size,
            }),
          );
        }
        await onChanged();
        return;
      }

      setTargets(null);
      if (foldedFolders.length === 0) {
        setOutcome(
          describeOutcome("trash", standaloneDocs.length, docOutcome.failed),
        );
      } else {
        setOutcome(
          describeMixedTrashOutcome({
            deletedFolders: totalDeletedFolders,
            failedDocs: docOutcome.failed,
            failedFolders,
            folderTotal: foldedFolders.length,
            keptDocs: totalFolderKeptDocs,
            standaloneDocTotal: standaloneDocs.length,
            trashedDocs: totalFolderTrashedDocs + docOutcome.succeeded.size,
          }),
        );
      }
      await onChanged();
    } finally {
      runningRef.current = false;
      setPending(false);
    }
  }

  /**
   * Copies the given Documents as one Markdown link list. The caller passes
   * them in the order the list shows them; the selection stays put so a
   * refused clipboard write can be retried without picking the rows again.
   */
  async function copyLinks(docs: readonly TeamHubDocumentTreeSummary[]) {
    if (!docs.length) return;
    setOutcome(null);
    try {
      await writeClipboardText(
        selectedDocumentsMarkdown({
          documents: docs,
          origin: window.location.origin,
          tenantId,
        }),
      );
      setOutcome({ failed: false, message: translate(commonMessages.copied) });
    } catch {
      setOutcome({ failed: true, message: translate(m.copyFailed) });
    }
  }

  const totalSelectedCount = selected.length + selectedFolders.length;
  return {
    beginMove,
    beginTrash,
    canMove,
    canTrash,
    cancel: () => {
      setTargets(null);
      setConflictError(null);
    },
    clear,
    conflictError:
      stale && !pending ? translate(m.selectionChanged) : conflictError,
    stale,
    selectionWarning,
    locked: filesOnly ? locked : 0,
    keepDeletable: () =>
      selectAll(
        [],
        selected.filter((doc) => doc.capabilities?.delete).map((doc) => doc.id),
      ),
    copyLinks,
    count: selected.length,
    folderCount: selectedFolders.length,
    isFolderSelected: (folderId: string) => selectedFolderIds.has(folderId),
    isSelected: (documentId: string) => selectedIds.has(documentId),
    moving: targets?.kind === "move" ? targets.documents : null,
    moveTo,
    outcome,
    pending,
    selectAll,
    selectedDocumentIds: selectedIds,
    selectedFolderIds,
    toggle,
    toggleFolder,
    totalSelectedCount,
    totalSelectedSizeBytes,
    trashing: targets?.kind === "trash" ? targets.documents : null,
    trashingFolders: targets?.kind === "trash" ? targets.folders : null,
    trash,
  };
}

function describeOutcome(
  kind: "move" | "trash",
  total: number,
  failed: readonly TeamHubDocumentTreeSummary[],
): LibraryBulkOutcome {
  const succeeded = total - failed.length;
  const documents = translate(m.bulkDocumentCount, { count: total });
  const names = failed.map((document) => document.title).join(", ");
  if (kind === "move") {
    return {
      failed: failed.length > 0,
      message:
        failed.length === 0
          ? translate(m.bulkMoved, { documents })
          : translate(m.bulkMovedPartial, { documents, names, succeeded }),
    };
  }
  return {
    failed: failed.length > 0,
    message:
      failed.length === 0
        ? translate(m.bulkDeleted, { documents })
        : translate(m.bulkDeletedPartial, { documents, names, succeeded }),
  };
}

function describeMixedTrashOutcome({
  deletedFolders,
  failedDocs,
  failedFolders,
  folderTotal,
  keptDocs,
  standaloneDocTotal,
  trashedDocs,
}: {
  deletedFolders: number;
  failedDocs: readonly TeamHubDocumentTreeSummary[];
  failedFolders: readonly LibraryFolder[];
  folderTotal: number;
  keptDocs: number;
  standaloneDocTotal: number;
  trashedDocs: number;
}): LibraryBulkOutcome {
  const failedCount = failedFolders.length + failedDocs.length;
  if (failedCount === 0) {
    const foldersLabel = translate(m.selectedFolderCount, {
      count: deletedFolders,
    });
    const trashedLabel = translate(m.selectedFileCount, {
      count: trashedDocs,
    });
    if (keptDocs > 0) {
      return {
        failed: false,
        message: translate(m.bulkDeleteMixedReceiptPartial, {
          folders: foldersLabel,
          kept: keptDocs,
          trashed: trashedLabel,
        }),
      };
    }
    if (trashedDocs > 0) {
      return {
        failed: false,
        message: translate(m.bulkDeleteMixedReceipt, {
          folders: foldersLabel,
          trashed: trashedLabel,
        }),
      };
    }
    return {
      failed: false,
      message: translate(m.bulkDeletedWithFolders, { items: foldersLabel }),
    };
  }
  const parts: string[] = [];
  if (folderTotal > 0) {
    parts.push(translate(m.selectedFolderCount, { count: folderTotal }));
  }
  if (standaloneDocTotal > 0) {
    parts.push(translate(m.selectedFileCount, { count: standaloneDocTotal }));
  }
  const itemsLabel = parts.join(", ");
  const total = folderTotal + standaloneDocTotal;
  const names = [
    ...failedFolders.map((folder) => folder.name),
    ...failedDocs.map((doc) => doc.title),
  ].join(", ");
  return {
    failed: true,
    message: translate(m.bulkDeletedPartial, {
      documents: itemsLabel,
      names,
      succeeded: total - failedCount,
    }),
  };
}
