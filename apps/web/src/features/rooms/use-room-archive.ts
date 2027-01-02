import {
  type ArchiveGuardCallbacks,
  type RoomArchiveIntent,
  useParentArchiveChoice,
} from "./safe-cleanup-lingerx/archive-parent-with-children-dialog";
import { captureCleanupSession } from "./safe-cleanup-lingerx/cleanup-session";
import { cleanupMessages } from "./safe-cleanup-lingerx/safe-cleanup.messages";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { showToast } from "@/components/ui/toast-store";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import { needsYouInboxQueryKey } from "./action-center/needs-you-query-key";
import {
  invalidateRoutineQueries,
  roomQueryKey,
  withRoomCapabilities,
  tenantRoomsQueryKey,
} from "./room-queries";
import { invalidateRoomSideChats } from "./side-chat/side-chat-queries";
import { roomSurfaceMessages } from "./room-surface.messages";

const ARCHIVE_UNDO_TOAST_DURATION_MS = 6_000;

/**
 * Whether a Room can be archived by its owner. Matches TeamHub's backend rules:
 * group Rooms and inactive Direct Rooms (whose peer Agent was deleted) are
 * archivable; active Direct Rooms, external IM channel Rooms, and Side Chats are not.
 */
export function isArchivableRoom(
  room: Pick<
    TeamHubRoom,
    "channel" | "direct_peer_active" | "kind" | "side_chat_of_room_id"
  >,
): boolean {
  if (room.channel || room.side_chat_of_room_id) return false;
  return (
    room.kind === "room" ||
    (room.kind === "direct" && room.direct_peer_active === false)
  );
}

/**
 * Applies a server-confirmed Room archive state to the cached Room, Room list,
 * and dependent queries, explicitly overwriting `archived_at` when cleared.
 */
export async function applyRoomArchiveResult(
  queryClient: QueryClient,
  tenantId: string,
  updated: TeamHubRoom,
): Promise<void> {
  queryClient.setQueryData<TeamHubRoom>(
    roomQueryKey(tenantId, updated.id),
    (current) => ({
      ...withRoomCapabilities(updated, current),
      archived_at: updated.archived_at,
      participation: current?.participation ?? updated.participation,
    }),
  );
  queryClient.setQueryData<TeamHubRoomPage>(
    tenantRoomsQueryKey(tenantId),
    (current) =>
      current
        ? {
            ...current,
            items: Array.isArray(current.items)
              ? current.items.map((candidate) => {
                  if (candidate.id === updated.id) {
                    return {
                      ...candidate,
                      ...updated,
                      archived_at: updated.archived_at,
                      ...(updated.archived_at
                        ? { unread_mention_count: 0, unread_message_count: 0 }
                        : {}),
                    };
                  }
                  if (candidate.parent_room_id === updated.id) {
                    return {
                      ...candidate,
                      archived_at: updated.archived_at,
                      ...(updated.archived_at
                        ? { unread_mention_count: 0, unread_message_count: 0 }
                        : {}),
                    };
                  }
                  return candidate;
                })
              : [],
          }
        : current,
  );
  await Promise.all([
    invalidateRoutineQueries(queryClient, tenantId, updated.id),
    queryClient.invalidateQueries({
      queryKey: needsYouInboxQueryKey(tenantId),
    }),
  ]);
  invalidateRoomSideChats(queryClient, tenantId, updated.id);
}

async function requestRoomArchive(
  client: TeamHubClient,
  queryClient: QueryClient,
  tenantId: string,
  roomId: string,
  archived: boolean,
  keepChildIds?: readonly string[],
  pauseRoutineIds?: readonly string[],
): Promise<TeamHubRoom> {
  const isCurrent = captureCleanupSession(queryClient, tenantId);
  const updated = await teamHubData(
    client.api.PUT("/v0/rooms/{roomId}/archive", {
      params: { path: { roomId } },
      body: {
        archived,
        ...(archived && keepChildIds?.length
          ? { keep_child_side_chats: true }
          : {}),
        ...(!archived && pauseRoutineIds?.length
          ? { pause_routine_ids: [...pauseRoutineIds] }
          : {}),
      },
    }),
  );
  if (!isCurrent()) return updated;
  await applyRoomArchiveResult(queryClient, tenantId, updated);
  if (archived && keepChildIds?.length) {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryKey(tenantId),
      }),
      ...keepChildIds.map((id) =>
        queryClient.invalidateQueries({ queryKey: roomQueryKey(tenantId, id) }),
      ),
    ]);
  }
  return updated;
}

/**
 * Archives or restores a Room, syncs cached Room state, and shows a toast with
 * one-click Undo after archiving. The Undo action stays valid even if the panel
 * or dialog that initiated the archive unmounts.
 */
export function useRoomArchive(
  tenantId: string,
  options?: { showErrorToast?: boolean },
) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const showErrorToast = options?.showErrorToast ?? false;

  const mutation = useMutation({
    onMutate: () => captureCleanupSession(queryClient, tenantId),
    mutationFn: ({
      archived,
      roomId,
      keepChildIds,
      pauseRoutineIds,
    }: RoomArchiveIntent) =>
      requestRoomArchive(
        client,
        queryClient,
        tenantId,
        roomId,
        archived,
        keepChildIds,
        pauseRoutineIds,
      ),
    onSuccess: (_updated, variables, isCurrent) => {
      if (!isCurrent()) return;
      if (variables.archived) {
        let undoInFlight = false;
        showToast({
          message: translate(
            variables.keepChildIds?.length
              ? cleanupMessages.parentArchived
              : roomSurfaceMessages.archivedRoomToast,
            {
              name: variables.roomName,
            },
          ),
          durationMs: ARCHIVE_UNDO_TOAST_DURATION_MS,
          action: {
            label: translate(roomSurfaceMessages.archiveRoomUndo),
            onClick: () => {
              if (undoInFlight || !isCurrent()) return;
              undoInFlight = true;
              void requestRoomArchive(
                client,
                queryClient,
                tenantId,
                variables.roomId,
                false,
              )
                .then(() => {
                  if (!isCurrent()) return;
                  showToast({
                    message: translate(roomSurfaceMessages.restoredRoomToast, {
                      name: variables.roomName,
                    }),
                  });
                })
                .catch((error: unknown) => {
                  if (!isCurrent()) return;
                  showToast({
                    message:
                      error instanceof TeamHubError && error.message
                        ? error.message
                        : translate(roomSurfaceMessages.archiveRoomFailed),
                    tone: "danger",
                  });
                })
                .finally(() => {
                  undoInFlight = false;
                });
            },
          },
        });
      } else {
        showToast({
          message: translate(roomSurfaceMessages.restoredRoomToast, {
            name: variables.roomName,
          }),
        });
      }
    },
    onError: (error, _variables, isCurrent) => {
      if (!showErrorToast || !isCurrent?.()) return;
      showToast({
        message:
          error instanceof TeamHubError && error.message
            ? error.message
            : translate(roomSurfaceMessages.archiveRoomFailed),
        tone: "danger",
      });
    },
  });
  const { request, requestIntent, checking, dialog } = useParentArchiveChoice(
    tenantId,
    mutation.mutate,
  );
  function mutateAsync(
    intent: RoomArchiveIntent,
    callbacks?: ArchiveGuardCallbacks,
  ): Promise<TeamHubRoom> {
    return new Promise((resolve, reject) => {
      let settled = false;
      requestIntent(intent, {
        onSuccess: (room) => {
          settled = true;
          callbacks?.onSuccess?.(room);
          resolve(room);
        },
        onError: (err) => {
          settled = true;
          callbacks?.onError?.(err);
          reject(err);
        },
        onSettled: () => {
          callbacks?.onSettled?.();
          if (!settled) resolve(undefined as unknown as TeamHubRoom);
        },
      });
    });
  }
  return {
    ...mutation,
    mutate: requestIntent,
    mutateAsync,
    request,
    dialog,
    isPending: checking || mutation.isPending,
  };
}
