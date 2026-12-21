import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { showToast } from "@/components/ui/toast-store";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubCurrentIdentity,
  TeamHubDocumentPlacementNode,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import type { LibraryFolder } from "./library-folder-browser";
import type { SharedFolderDeleteMode } from "./library-folder-delete-dialog";
import {
  libraryDocumentsTenantQueryKey,
  libraryTrashQueryKey,
  sharedDocumentTreeQueryKey,
} from "./library-queries";
import { libraryMessages as m } from "./library.messages";
import { removeRecentDocument } from "./recent-documents";

export function useSharedFolderEdits({
  client,
  tenantId,
}: {
  client: TeamHubClient;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [renamingFolder, setRenamingFolder] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [movingFolder, setMovingFolder] = useState<LibraryFolder | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<LibraryFolder | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runningRef = useRef(false);

  async function refresh() {
    await Promise.all([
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

  async function renameFolder() {
    if (!renamingFolder || runningRef.current) return;
    const trimmed = renamingFolder.name.trim();
    if (!trimmed) return;
    runningRef.current = true;
    setPending(true);
    setError(null);
    try {
      await teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
          {
            params: { path: { folderId: renamingFolder.id, tenantId } },
            body: { name: trimmed },
          },
        ),
      );
      setRenamingFolder(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t(m.folderNotRenamed));
    } finally {
      runningRef.current = false;
      setPending(false);
    }
  }

  async function moveFolder(folder: LibraryFolder, parentId: string) {
    if (runningRef.current) return;
    runningRef.current = true;
    setPending(true);
    setError(null);
    try {
      await teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
          {
            params: { path: { folderId: folder.id, tenantId } },
            body:
              parentId === "__root__"
                ? { move_to_root: true }
                : { parent_id: parentId },
          },
        ),
      );
      setMovingFolder(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t(m.itemNotMoved));
    } finally {
      runningRef.current = false;
      setPending(false);
    }
  }

  async function confirmDeleteFolder(options: {
    recursive: boolean;
    mode?: SharedFolderDeleteMode;
  }) {
    if (!deletingFolder || runningRef.current) return;
    const target = deletingFolder;
    runningRef.current = true;
    setPending(true);
    setError(null);
    try {
      if (options.recursive) {
        const result = await teamHubData(
          client.api.DELETE(
            "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
            {
              params: {
                path: { folderId: target.id, tenantId },
                query: {
                  recursive: true,
                  mode: options.mode ?? "include_deletable_documents",
                },
              },
            },
          ),
        );
        const accountId = queryClient.getQueryData<TeamHubCurrentIdentity>(
          teamHubIdentityQueryKey,
        )?.account.id;
        for (const docId of result?.trashed_document_ids ?? []) {
          removeRecentDocument(accountId, tenantId, docId);
        }
        setDeletingFolder(null);
        await refresh();
        if (options.mode === "folder_only") {
          showToast({
            message: t(m.deleteFolderReceiptFolderOnly, {
              count: result?.kept_documents ?? 0,
            }),
            tone: "success",
          });
        } else if ((result?.kept_documents ?? 0) > 0) {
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
            "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}",
            {
              params: { path: { folderId: target.id, tenantId } },
            },
          ),
        );
        setDeletingFolder(null);
        await refresh();
        showToast({
          message: t(m.deleteFolderReceiptEmpty, { name: target.name }),
          tone: "success",
        });
      }
    } catch (cause) {
      const code =
        typeof cause === "object" && cause !== null && "code" in cause
          ? (cause as { code?: unknown }).code
          : undefined;
      const status =
        typeof cause === "object" && cause !== null && "status" in cause
          ? (cause as { status?: unknown }).status
          : undefined;
      if (status === 409 || code === "DOCUMENT_FOLDER_NOT_EMPTY") {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: [
              "teamhub",
              tenantId,
              "folder-summary",
              "shared",
              target.id,
            ],
          }),
          refresh(),
        ]);
        setError(t(m.deleteFolderNotEmptyChanged));
      } else {
        setError(
          cause instanceof Error ? cause.message : t(m.folderNotDeleted),
        );
      }
    } finally {
      runningRef.current = false;
      setPending(false);
    }
  }

  return {
    cancelDelete: () => {
      if (!pending) {
        setDeletingFolder(null);
        setError(null);
      }
    },
    confirmDeleteFolder,
    deletingFolder,
    dismissError: () => setError(null),
    error,
    moveFolder,
    movingFolder,
    onBeginDelete: (folder: LibraryFolder) => {
      setError(null);
      setDeletingFolder(folder);
    },
    onBeginMove: (folder: LibraryFolder) => {
      setError(null);
      setMovingFolder(folder);
    },
    onBeginRename: (folder: LibraryFolder) => {
      setError(null);
      setRenamingFolder({ id: folder.id, name: folder.name });
    },
    onCancelMove: () => setMovingFolder(null),
    onCancelRename: () => {
      setRenamingFolder(null);
      setError(null);
    },
    onChangeRename: (name: string) =>
      setRenamingFolder((current) => (current ? { ...current, name } : null)),
    onSubmitRename: () => void renameFolder(),
    pending,
    renamingFolder,
  };
}

export function sharedFolderMoveDisabledIds(
  movingFolder: LibraryFolder | null,
  items: readonly TeamHubDocumentPlacementNode[],
) {
  const disabled = new Set<string>();
  if (!movingFolder) return disabled;
  disabled.add(movingFolder.id);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of items) {
      if (
        item.node_kind === "folder" &&
        item.parent_id &&
        disabled.has(item.parent_id) &&
        !disabled.has(item.id)
      ) {
        disabled.add(item.id);
        changed = true;
      }
    }
  }
  return disabled;
}
