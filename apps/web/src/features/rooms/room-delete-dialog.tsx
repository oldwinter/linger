import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive02Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomPage,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { roomDialogMessages as m } from "./room-dialogs.messages";
import {
  roomQueryKey,
  roomRoutinesQueryOptions,
  tenantRoomsQueryKey,
} from "./room-queries";
import {
  filterRoutinesForDelete,
  RoomRoutinesImpactList,
} from "./safe-cleanup-lingerx/room-routines-impact-list";
import { isArchivableRoom, useRoomArchive } from "./use-room-archive";

export function RoomDeleteDialog({
  closeAfterNavigation = false,
  fallbackRoomId,
  navigateOnDelete = true,
  onClose,
  room,
  tenantId,
}: {
  /**
   * True when hosted outside the Room route (such as the persistent sidebar):
   * clears the Room cache and closes only after React commits a route away
   * from `room.id`, avoiding a mid-transition 404 in `RoomSurfaceContent`.
   */
  closeAfterNavigation?: boolean;
  /** Destination Room (such as Another Me) when leaving the deleted active Room. */
  fallbackRoomId?: string;
  /** False when deleting an inactive Room from the sidebar so the open chat stays put. */
  navigateOnDelete?: boolean;
  onClose: () => void;
  room: Pick<
    TeamHubRoom,
    "archived_at" | "direct_peer_active" | "id" | "kind" | "name"
  >;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ roomId?: string }>();
  const queryClient = useQueryClient();
  const mountedRef = useRef(false);
  const deletionConfirmedRef = useRef(false);
  const cacheClearedRef = useRef(false);
  const actionLockRef = useRef(false);
  const [awaitingRouteExit, setAwaitingRouteExit] = useState(false);

  function removeDeletedRoomQuery() {
    if (cacheClearedRef.current) return;
    cacheClearedRef.current = true;
    queryClient.removeQueries({
      queryKey: roomQueryKey(tenantId, room.id),
    });
  }

  const finishAfterRouteExit = useEffectEvent(() => {
    removeDeletedRoomQuery();
    onClose();
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (deletionConfirmedRef.current && !cacheClearedRef.current) {
        cacheClearedRef.current = true;
        queryClient.removeQueries({
          queryKey: roomQueryKey(tenantId, room.id),
        });
      }
    };
  }, [queryClient, room.id, tenantId]);

  const roomBasePath = `/t/${tenantId}/rooms/${room.id}`;
  const onDeletedRoomRoute =
    params.roomId === room.id ||
    location.pathname === roomBasePath ||
    location.pathname.startsWith(`${roomBasePath}/`);

  useEffect(() => {
    if (!closeAfterNavigation || !awaitingRouteExit || onDeletedRoomRoute) {
      return;
    }
    finishAfterRouteExit();
  }, [awaitingRouteExit, closeAfterNavigation, onDeletedRoomRoute]);
  const deleteRoom = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/rooms/{roomId}", {
          params: { path: { roomId: room.id } },
        }),
      ),
    onSuccess: async () => {
      deletionConfirmedRef.current = true;
      // A confirmation can arrive after the user has already left this Room.
      if (!mountedRef.current) {
        removeDeletedRoomQuery();
      }
      queryClient.setQueryData<TeamHubRoomPage>(
        tenantRoomsQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: Array.isArray(current.items)
                  ? current.items.filter(
                      (candidate) => candidate.id !== room.id,
                    )
                  : [],
              }
            : current,
      );
      if (!navigateOnDelete) {
        removeDeletedRoomQuery();
        onClose();
        return;
      }
      if (closeAfterNavigation) {
        setAwaitingRouteExit(true);
      }
      // The navigation promise can resolve before React commits the new route.
      // Route-owned callers clear cache on unmount; sidebar-hosted callers wait
      // for the effect above to observe the committed route exit first.
      const destination =
        fallbackRoomId && fallbackRoomId !== room.id
          ? `/t/${tenantId}/rooms/${fallbackRoomId}/chat`
          : `/t/${tenantId}/rooms`;
      await navigate(destination, { replace: true });
    },
    onSettled: () => {
      if (!deletionConfirmedRef.current) {
        actionLockRef.current = false;
      }
    },
  });
  const archiveRoom = useRoomArchive(tenantId);
  const routinesQuery = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, room.id),
    retry: false,
  });
  const routines = routinesQuery.data?.items ?? [];
  const routinesBlocking = routinesQuery.isPending || routinesQuery.isError;
  const showRoutinesSection =
    routinesBlocking ||
    filterRoutinesForDelete(routines, Date.now()).length > 0;
  const canArchiveInstead = !room.archived_at && isArchivableRoom(room);
  const busy = deleteRoom.isPending || archiveRoom.isPending;
  // TeamHub's own message is shown as it is; an unknown outcome is worded here.
  const activeError = deleteRoom.error ?? archiveRoom.error;
  const failure = activeError
    ? activeError instanceof TeamHubError
      ? activeError.message
      : t(m.deleteUnconfirmed)
    : undefined;
  const descriptionMessage =
    room.kind === "direct"
      ? m.deleteDirectRoomDescription
      : m.deleteRoomDescription;

  const deleteBusy = deleteRoom.isPending || awaitingRouteExit;
  const closingLocked = busy || awaitingRouteExit;

  return (
    <ModalDialog
      className="porcelain-confirm-dialog"
      description={
        <RichMessage
          message={descriptionMessage}
          tags={{
            name: (text) => (
              <strong className="font-semibold text-foreground [overflow-wrap:anywhere]">
                {text}
              </strong>
            ),
          }}
          values={{ name: room.name }}
        />
      }
      closeDisabled={closingLocked}
      onClose={onClose}
      size="sm"
      title={t(m.deleteRoom)}
      footer={
        <>
          <Button disabled={closingLocked} onClick={onClose}>
            {t(commonMessages.cancel)}
          </Button>
          {canArchiveInstead ? (
            <Button
              data-voice-risk="never"
              disabled={closingLocked}
              loading={archiveRoom.isPending}
              onClick={() => {
                if (closingLocked || actionLockRef.current) return;
                archiveRoom.request(room, onClose);
              }}
              tone="secondary"
            >
              <Icon icon={Archive02Icon} size={16} />
              {t(m.archiveInstead)}
            </Button>
          ) : null}
          <Button
            data-voice-risk="never"
            disabled={closingLocked || routinesBlocking}
            loading={deleteBusy}
            onClick={() => {
              if (closingLocked || routinesBlocking || actionLockRef.current)
                return;
              actionLockRef.current = true;
              deleteRoom.mutate();
            }}
            tone="danger"
          >
            <Icon icon={Delete02Icon} size={16} />
            {t(m.deleteRoom)}
          </Button>
        </>
      }
    >
      {archiveRoom.dialog}
      {showRoutinesSection ? (
        <div className="px-5 pt-3">
          <RoomRoutinesImpactList
            error={routinesQuery.isError ? "load-failed" : null}
            loading={routinesQuery.isPending}
            mode="delete"
            onRetry={() => void routinesQuery.refetch()}
            routines={routines}
          />
        </div>
      ) : null}
      {canArchiveInstead ? (
        <p className="px-5 pt-3 text-xs leading-5 text-app-muted">
          {t(m.archiveInsteadHint)}
        </p>
      ) : null}
      {failure ? (
        <p className="px-5 py-4 text-sm text-app-danger" role="alert">
          {failure}
        </p>
      ) : null}
    </ModalDialog>
  );
}
