import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentPlacementNode } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { libraryMessages as m } from "./library.messages";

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

  async function deleteFolder(folderId: string) {
    if (deletingFolderRef.current || deletingFolderId) return;
    deletingFolderRef.current = true;
    setDeletingFolderId(folderId);
    setError(null);
    const rollback = updateMyDocumentTreeCache(
      queryClient,
      treeQueryKey,
      (current) => current.filter((item) => item.id !== folderId),
    );
    try {
      await teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/me/document-folders/{placementId}",
          { params: { path: { tenantId, placementId: folderId } } },
        ),
      );
      await onChanged();
    } catch (deleteError) {
      rollback();
      setError(
        deleteError instanceof Error
          ? deleteError.message
          : t(m.folderNotDeleted),
      );
    } finally {
      deletingFolderRef.current = false;
      setDeletingFolderId(null);
      setConfirmingDeleteFolderId(null);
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
