import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import type {
  TeamHubCurrentIdentity,
  TeamHubDocumentPlacementNode,
} from "@/features/teamhub/teamhub-types";
import { showToast } from "@/components/ui/toast-store";
import { useT } from "@/i18n/use-translation";

import {
  libraryDocumentsTenantQueryKey,
  libraryTrashQueryKey,
} from "./library-queries";
import { libraryMessages as m } from "./library.messages";
import { removeRecentDocument } from "./recent-documents";

import {
  myDocumentTreeQueryKey,
  updateMyDocumentTreeCache,
} from "./my-documents-tree-helpers";

interface MyDocumentsFolderEditsInput {
  onChanged: () => Promise<unknown>;
  setError: (error: string | null) => void;
  tenantId: string;
}

/** Optimistic Folder rename, delete and Placement move in the personal tree. */
export function useMyDocumentsFolderEdits({
  onChanged,
  setError,
  tenantId,
}: MyDocumentsFolderEditsInput) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [renamingFolder, setRenamingFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [movingPlacement, setMovingPlacement] =
    useState<TeamHubDocumentPlacementNode | null>(null);
  const [confirmingDeleteFolderId, setConfirmingDeleteFolderId] = useState<
    string | null
  >(null);
  const [deletingFolderId, setDeletingFolderId] = useState<string | null>(null);
  const deletingFolderRef = useRef(false);
  const movingPlacementRef = useRef(false);
  const renamingFolderRef = useRef(false);
  const treeQueryKey = myDocumentTreeQueryKey(tenantId);

  async function movePlacement(
    placement: TeamHubDocumentPlacementNode,
    parentId: string,
  ) {
    if (movingPlacementRef.current) return;
    movingPlacementRef.current = true;
    setError(null);
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) =>
        current.map((item) =>
          item.id === placement.id
            ? {
                ...item,
                parent_id: parentId === "__root__" ? undefined : parentId,
              }
            : item,
        ),
    );
    setMovingPlacement(null);
    try {
      await teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
          {
            params: { path: { tenantId, placementId: placement.id } },
            body:
              parentId === "__root__"
                ? { move_to_root: true }
                : { parent_id: parentId },
          },
        ),
      );
      await onChanged();
    } catch (moveError) {
      rollback();
      setError(
        moveError instanceof Error ? moveError.message : t(m.documentNotMoved),
      );
    } finally {
      movingPlacementRef.current = false;
    }
  }

  async function renameFolder() {
    if (!renamingFolder || renamingFolderRef.current) return;
    const renameState = renamingFolder;
    const trimmed = renamingFolder.name.trim();
    if (!trimmed) return;
    renamingFolderRef.current = true;
    setError(null);
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) =>
        current.map((item) =>
          item.id === renamingFolder.id && item.node_kind === "folder"
            ? { ...item, name: trimmed }
            : item,
        ),
    );
    setRenamingFolder(null);
    try {
      await teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/me/document-placements/{placementId}",
          {
            params: { path: { tenantId, placementId: renamingFolder.id } },
            body: { name: trimmed },
          },
        ),
      );
      await onChanged();
    } catch (renameError) {
      rollback();
      setRenamingFolder(renameState);
      setError(
        renameError instanceof Error
          ? renameError.message
          : t(m.folderNotRenamed),
      );
    } finally {
      renamingFolderRef.current = false;
    }
  }

  async function deleteFolder(
    folderId: string,
    options?: { recursive?: boolean },
  ) {
    if (deletingFolderRef.current || deletingFolderId) return;
    deletingFolderRef.current = true;
    setDeletingFolderId(folderId);
    setError(null);
    try {
      if (options?.recursive) {
        const result = await teamHubData(
          client.api.DELETE(
            "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
            {
              params: {
                path: { tenantId, placementId: folderId },
                query: { recursive: true },
              },
            },
          ),
        );
        updateMyDocumentTreeCache(queryClient, treeQueryKey, (current) =>
          current.filter((item) => item.id !== folderId),
        );
        const accountId = queryClient.getQueryData<TeamHubCurrentIdentity>(
          teamHubIdentityQueryKey,
        )?.account.id;
        for (const docId of result?.trashed_document_ids ?? []) {
          removeRecentDocument(accountId, tenantId, docId);
        }
        await Promise.all([
          onChanged(),
          queryClient.invalidateQueries({
            queryKey: libraryTrashQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: libraryDocumentsTenantQueryKey(tenantId),
          }),
        ]);
        if ((result?.kept_documents ?? 0) > 0) {
          showToast({
            message: t(m.deleteFolderReceiptPartial, {
              kept: result?.kept_documents ?? 0,
              trashed: result?.trashed_documents ?? 0,
            }),
            tone: "neutral",
          });
        } else {
          showToast({
            message: t(m.deleteFolderReceiptTrashed, {
              count: result?.trashed_documents ?? 0,
            }),
            tone: "success",
          });
        }
      } else {
        await teamHubDone(
          client.api.DELETE(
            "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
            { params: { path: { tenantId, placementId: folderId } } },
          ),
        );
        updateMyDocumentTreeCache(queryClient, treeQueryKey, (current) =>
          current.filter((item) => item.id !== folderId),
        );
        await Promise.all([
          onChanged(),
          queryClient.invalidateQueries({
            queryKey: libraryTrashQueryKey(tenantId),
          }),
        ]);
      }
      setConfirmingDeleteFolderId(null);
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
      if (status === 409 || code === "DOCUMENT_FOLDER_NOT_EMPTY") {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: [
              "teamhub",
              tenantId,
              "folder-summary",
              "owned",
              folderId,
            ],
          }),
          onChanged(),
        ]);
        setError(t(m.deleteFolderNotEmptyChanged));
      } else {
        setConfirmingDeleteFolderId(null);
        setError(
          deleteError instanceof Error
            ? deleteError.message
            : t(m.folderNotDeleted),
        );
      }
    } finally {
      deletingFolderRef.current = false;
      setDeletingFolderId(null);
    }
  }

  function requestDeleteFolder(folderId: string) {
    if (deletingFolderRef.current || deletingFolderId) return;
    setConfirmingDeleteFolderId(folderId);
  }

  function cancelDeleteFolder() {
    if (deletingFolderRef.current || deletingFolderId) return;
    setConfirmingDeleteFolderId(null);
  }

  return {
    cancelDeleteFolder,
    confirmingDeleteFolderId,
    deleteFolder,
    deletingFolderId,
    movePlacement,
    movingPlacement,
    renameFolder,
    renamingFolder,
    requestDeleteFolder,
    setMovingPlacement,
    setRenamingFolder,
  };
}
