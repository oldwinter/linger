import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";

import { showToast } from "@/components/ui/toast-store";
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

interface MyDocumentsDocumentActionsInput {
  activeDocumentId?: string;
  items: TeamHubDocumentPlacementNode[];
  onChanged: () => Promise<unknown>;
  setError: (error: string | null) => void;
  tenantId: string;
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
  const trashPendingRef = useRef(false);
  const treeQueryKey = myDocumentTreeQueryKey(tenantId);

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
    setError(null);
    try {
      const duplicate = await teamHubData(
        client.api.POST("/v0/documents/{documentId}/duplicates", {
          params: { path: { documentId: document.id } },
          body: targetFolderId ? { target_folder_id: targetFolderId } : {},
        }),
      );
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
      setError(
        duplicateError instanceof Error
          ? duplicateError.message
          : t(m.documentNotDuplicated),
      );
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
      const filename = documentFileName(document);
      const content = await client.downloadLatestDocument(document.id);
      triggerArtifactDownload(content.blob, filename);
    } catch (exportError) {
      setError(
        exportError instanceof Error
          ? exportError.message
          : t(m.documentNotExported),
      );
    }
  }

  async function restoreTrashedDocument(documentId: string, title: string) {
    try {
      await teamHubDone(
        client.api.POST("/v0/documents/{documentId}/restore", {
          params: { path: { documentId } },
        }),
      );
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
      showToast({
        message: t(m.restoredToast, { title }),
        tone: "success",
      });
    } catch {
      showToast({
        message: t(m.restoreFailed, { title }),
        tone: "danger",
      });
    }
  }

  async function trashDocument(
    document: TeamHubDocumentTreeSummary,
    options?: { skipDialogReopen?: boolean },
  ) {
    if (trashPendingRef.current || trashPending) return;
    trashPendingRef.current = true;
    setTrashPending(true);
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
      showToast({
        action: {
          label: t(m.undo),
          onClick: () => void restoreTrashedDocument(document.id, displayName),
        },
        durationMs: 8_000,
        message: t(m.movedToTrashToast, { title: displayName }),
        tone: "neutral",
      });
    } catch (trashError) {
      rollback();
      if (!options?.skipDialogReopen) {
        setTrashingDocument(document);
      }
      setError(
        trashError instanceof Error
          ? trashError.message
          : t(m.documentNotTrashed),
      );
    } finally {
      trashPendingRef.current = false;
      setTrashPending(false);
    }
  }

  return {
    copyLink,
    duplicateDocument,
    exportDocument,
    quickTrashDocument: (document: TeamHubDocumentTreeSummary) =>
      trashDocument(document, { skipDialogReopen: true }),
    setTrashingDocument,
    trashDocument,
    trashingDocument,
    trashPending,
  };
}
