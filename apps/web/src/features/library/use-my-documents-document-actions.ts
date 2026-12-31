import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import {
  dismissToast,
  getToastsSnapshot,
  showToast,
} from "@/components/ui/toast-store";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { writeDocumentLinkClipboard } from "@/features/rooms/files/document-clipboard-link";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { documentDetailPath } from "@/features/rooms/files/document-detail-routes";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubCurrentIdentity,
  TeamHubDocumentPlacementNode,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { documentFileName } from "./document-display-name";
import { documentAfterRemoval } from "./document-tree-order";
import {
  libraryDocumentsTenantQueryKey,
  libraryTrashQueryKey,
  sharedDocumentTreeQueryKey,
} from "./library-queries";
import { libraryMessages as m } from "./library.messages";
import {
  myDocumentTreeQueryKey,
  updateMyDocumentTreeCache,
} from "./my-documents-tree-helpers";
import { removeRecentDocument } from "./recent-documents";

const UNDO_TOAST_WINDOW_MS = 8_000;

interface UndoQueueEntry {
  id: string;
  title: string;
}

interface MyDocumentsDocumentActionsInput {
  activeDocumentId?: string;
  items: TeamHubDocumentPlacementNode[];
  onChanged: () => Promise<unknown>;
  setError: (error: string | null) => void;
  tenantId: string;
}

export function canRestoreDocument(
  document: TeamHubDocumentTreeSummary,
  defaultRestorable = true,
): boolean {
  if (typeof document.capabilities?.can_restore === "boolean") {
    return document.capabilities.can_restore;
  }
  return defaultRestorable;
}

/** Copy link, Duplicate, Download and trash for Documents in the personal tree. */
export function useMyDocumentsDocumentActions({
  activeDocumentId,
  items,
  onChanged,
  setError,
  tenantId,
}: MyDocumentsDocumentActionsInput) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const t = useT();
  const [trashingDocument, setTrashingDocument] =
    useState<TeamHubDocumentTreeSummary | null>(null);
  const [trashPending, setTrashPending] = useState(false);
  const duplicatingIdsRef = useRef<Set<string>>(new Set());
  const deletingIdsRef = useRef<Set<string>>(new Set());
  const activeUndoToastIdRef = useRef<string | null>(null);
  const undoSnapshotsRef = useRef<Map<string, readonly UndoQueueEntry[]>>(
    new Map(),
  );
  const treeQueryKey = myDocumentTreeQueryKey(tenantId);

  useEffect(() => {
    const snapshots = undoSnapshotsRef.current;
    return () => {
      activeUndoToastIdRef.current = null;
      snapshots.clear();
    };
  }, []);

  function copyLink(document: TeamHubDocumentTreeSummary) {
    const url = new URL(
      documentDetailPath({ documentId: document.id, tenantId }),
      window.location.origin,
    ).toString();
    void writeDocumentLinkClipboard({
      documentId: document.id,
      tenantId,
      title: document.title,
      url,
    });
  }

  async function duplicateDocument(
    document: TeamHubDocumentTreeSummary,
    targetFolderId?: string,
  ) {
    if (duplicatingIdsRef.current.has(document.id)) return;
    duplicatingIdsRef.current.add(document.id);
    setError(null);
    try {
      const duplicate = await teamHubData(
        client.api.POST("/v0/documents/{documentId}/duplicates", {
          params: { path: { documentId: document.id } },
          body: targetFolderId ? { target_folder_id: targetFolderId } : {},
        }),
      );
      if (
        !duplicate ||
        typeof duplicate !== "object" ||
        Array.isArray(duplicate) ||
        typeof duplicate.id !== "string" ||
        duplicate.id.trim().length === 0
      ) {
        throw new Error(t(m.documentNotDuplicated));
      }
      await Promise.all([
        onChanged(),
        queryClient.invalidateQueries({
          queryKey: libraryDocumentsTenantQueryKey(tenantId),
        }),
      ]);
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(duplicate.id)}`,
      );
    } catch (duplicateError) {
      setError(formatSafeUiError(duplicateError, t(m.documentNotDuplicated)));
    } finally {
      duplicatingIdsRef.current.delete(document.id);
    }
  }

  async function exportDocument(summary: TeamHubDocumentTreeSummary) {
    setError(null);
    try {
      const document = await teamHubData(
        client.api.GET("/v0/documents/{documentId}", {
          params: { path: { documentId: summary.id } },
        }),
      );
      if (
        !document ||
        typeof document !== "object" ||
        Array.isArray(document) ||
        typeof document.id !== "string" ||
        document.id.trim().length === 0
      ) {
        throw new Error(t(m.documentNotExported));
      }
      const filename = documentFileName(document);
      const content = await client.downloadLatestDocument(document.id);
      triggerArtifactDownload(content.blob, filename);
    } catch (exportError) {
      setError(formatSafeUiError(exportError, t(m.documentNotExported)));
    }
  }

  async function restoreTrashedBatch(entries: readonly UndoQueueEntry[]) {
    if (entries.length === 0) return;
    const results = await Promise.allSettled(
      entries.map((entry) =>
        teamHubDone(
          client.api.POST("/v0/documents/{documentId}/restore", {
            params: { path: { documentId: entry.id } },
          }),
        ),
      ),
    );
    const restoredCount = results.filter(
      (result) => result.status === "fulfilled",
    ).length;
    const failedCount = entries.length - restoredCount;
    if (restoredCount > 0) {
      await Promise.all([
        onChanged(),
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
    if (failedCount === 0) {
      showToast({
        message:
          entries.length === 1
            ? t(m.restoredToast, { title: entries[0]!.title })
            : t(m.restoredManyToast, { count: restoredCount }),
        tone: "success",
      });
    } else if (restoredCount === 0 && entries.length === 1) {
      showToast({
        message: t(m.restoreFailed, { title: entries[0]!.title }),
        tone: "danger",
      });
    } else {
      showToast({
        message: t(m.restoreManyFailed, {
          failed: failedCount,
          restored: restoredCount,
          total: entries.length,
        }),
        tone: "danger",
      });
    }
  }

  function enqueueUndoToast(entry: UndoQueueEntry) {
    const prevToastId = activeUndoToastIdRef.current;
    let carried: readonly UndoQueueEntry[] = [];
    if (
      prevToastId !== null &&
      getToastsSnapshot().some((toast) => toast.id === prevToastId)
    ) {
      carried = undoSnapshotsRef.current.get(prevToastId) ?? [];
      undoSnapshotsRef.current.delete(prevToastId);
      activeUndoToastIdRef.current = null;
      dismissToast(prevToastId);
    }
    const snapshot: readonly UndoQueueEntry[] = carried.some(
      (existing) => existing.id === entry.id,
    )
      ? carried
      : [...carried, entry];
    const isBatch = snapshot.length > 1;
    let createdId = "";
    createdId = showToast({
      action: {
        label: isBatch ? t(m.undoAll) : t(m.undo),
        onClick: () => {
          const bound = undoSnapshotsRef.current.get(createdId) ?? snapshot;
          undoSnapshotsRef.current.delete(createdId);
          if (activeUndoToastIdRef.current === createdId) {
            activeUndoToastIdRef.current = null;
          }
          void restoreTrashedBatch(bound);
        },
      },
      durationMs: UNDO_TOAST_WINDOW_MS,
      message: isBatch
        ? t(m.movedManyToTrashToast, { count: snapshot.length })
        : t(m.movedToTrashToast, { title: snapshot[0]!.title }),
      onDismiss: () => {
        undoSnapshotsRef.current.delete(createdId);
        if (activeUndoToastIdRef.current === createdId) {
          activeUndoToastIdRef.current = null;
        }
      },
      tone: "neutral",
    });
    undoSnapshotsRef.current.set(createdId, snapshot);
    activeUndoToastIdRef.current = createdId;
  }

  async function trashDocument(
    document: TeamHubDocumentTreeSummary,
    options?: { skipDialogReopen?: boolean },
  ) {
    if (deletingIdsRef.current.has(document.id)) return;
    deletingIdsRef.current.add(document.id);
    if (!options?.skipDialogReopen) {
      setTrashPending(true);
    }
    setError(null);
    // Deleting the open Document moves on to its neighbour in the tree instead
    // of leaving the reader on a page that no longer exists.
    const nextDocumentId =
      activeDocumentId === document.id
        ? documentAfterRemoval(items, document.id)
        : undefined;
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) =>
        current.filter(
          (item) =>
            item.node_kind !== "document" || item.document_id !== document.id,
        ),
    );
    setTrashingDocument(null);
    try {
      await teamHubDone(
        client.api.DELETE("/v0/documents/{documentId}", {
          params: { path: { documentId: document.id } },
        }),
      );
      const accountId = queryClient.getQueryData<TeamHubCurrentIdentity>(
        teamHubIdentityQueryKey,
      )?.account.id;
      removeRecentDocument(accountId, tenantId, document.id);
      if (activeDocumentId === document.id) {
        void navigate(
          nextDocumentId
            ? `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(nextDocumentId)}`
            : `/t/${encodeURIComponent(tenantId)}/library`,
          { replace: true },
        );
      }
      await Promise.all([
        onChanged(),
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
      const displayName = documentFileName(document);
      if (canRestoreDocument(document)) {
        enqueueUndoToast({ id: document.id, title: displayName });
      } else {
        showToast({
          message: t(m.movedToTrashNoUndoToast, { title: displayName }),
          tone: "neutral",
        });
      }
    } catch (trashError) {
      rollback();
      if (!options?.skipDialogReopen) {
        setTrashingDocument(document);
      }
      setError(formatSafeUiError(trashError, t(m.documentNotTrashed)));
    } finally {
      deletingIdsRef.current.delete(document.id);
      if (deletingIdsRef.current.size === 0) {
        setTrashPending(false);
      }
    }
  }

  function quickTrashDocument(document: TeamHubDocumentTreeSummary) {
    if (!canRestoreDocument(document)) {
      setTrashingDocument(document);
      return Promise.resolve();
    }
    return trashDocument(document, { skipDialogReopen: true });
  }

  return {
    copyLink,
    duplicateDocument,
    exportDocument,
    quickTrashDocument,
    setTrashingDocument,
    trashDocument,
    trashingDocument,
    trashPending,
  };
}
