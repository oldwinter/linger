import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { showToast } from "@/components/ui/toast-store";
import {
  isArchivableRoom,
  useRoomArchive,
} from "@/features/rooms/use-room-archive";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { helperUiMsg } from "./ui.messages";

const LazyHelperCreateEditDialog = lazy(async () => ({
  default: (await import("./helper-create-edit-dialog")).HelperCreateEditDialog,
}));
const LazyHelperArchivedDialog = lazy(async () => ({
  default: (await import("./helper-archived-dialog")).HelperArchivedDialog,
}));
const LazyHelperRestoreDialog = lazy(async () => ({
  default: (await import("./helper-lifecycle-dialogs")).HelperRestoreDialog,
}));

type ShellHelperDialogMode =
  | { mode: "create" }
  | { actorId: string; mode: "reuse"; name: string }
  | null;

interface RestoreHelperTarget {
  actorId?: string;
  configurationRevision?: number;
  isArchivedAgent?: boolean;
  name: string;
  roomId: string;
}

export interface RoomShellHelpersController {
  readonly archiveDialog: ReactNode;
  readonly archivedDirectRooms: readonly TeamHubRoomListItem[];
  readonly archivedHelpersCount: number;
  readonly archivedHelpersOpen: boolean;
  readonly busy: boolean;
  readonly closeArchivedHelpers: () => void;
  readonly closeHelperDialog: () => void;
  readonly helperDialogMode: ShellHelperDialogMode;
  readonly openArchivedHelpers: () => void;
  readonly openCreateHelper: () => void;
  readonly openReuseHelper: (entry: {
    actorId?: string;
    name: string;
    roomId: string;
  }) => void;
  readonly requestRestore: (target: RestoreHelperTarget) => void;
  readonly restoreError?: string;
  readonly restoreHelperTarget: RestoreHelperTarget | null;
  readonly restorePending: boolean;
  readonly cancelRestore: () => void;
  readonly confirmRestore: () => void;
}

export function useRoomShellHelpers({
  rooms,
  tenantId,
}: {
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}): RoomShellHelpersController {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [helperDialogMode, setHelperDialogMode] =
    useState<ShellHelperDialogMode>(null);
  const [archivedHelpersOpen, setArchivedHelpersOpen] = useState(false);
  const [restoreHelperTarget, setRestoreHelperTarget] =
    useState<RestoreHelperTarget | null>(null);
  const roomArchive = useRoomArchive(tenantId, { showErrorToast: true });
  const restoreInFlightRef = useRef(false);

  const restoreHelperMutation = useMutation({
    mutationFn: async (target: RestoreHelperTarget) => {
      if (target.isArchivedAgent && target.actorId) {
        const { helperOverviewQueryOptions, restoreHelper } =
          await import("./helper-contract");
        let revision = target.configurationRevision;
        if (!revision) {
          const overview = await queryClient.fetchQuery(
            helperOverviewQueryOptions(client, tenantId, target.actorId),
          );
          revision = overview.agent.configuration_revision;
        }
        await restoreHelper(client, queryClient, {
          agentId: target.actorId,
          expectedConfigurationRevision: revision,
          roomId: target.roomId || undefined,
          tenantId,
        });
        return;
      }
      await roomArchive.mutateAsync({
        archived: false,
        roomId: target.roomId,
        roomName: target.name,
      });
    },
    onSettled: () => {
      restoreInFlightRef.current = false;
    },
    onSuccess: (_data, target) => {
      if (target.isArchivedAgent) {
        showToast({
          message: t(helperUiMsg.restoreSuccess, { name: target.name }),
          tone: "success",
        });
      }
      setRestoreHelperTarget(null);
    },
  });

  const archivedDirectRooms = useMemo(
    () =>
      rooms.filter(
        (room) =>
          room.kind === "direct" &&
          Boolean(room.archived_at || room.direct_peer_archived),
      ),
    [rooms],
  );

  const openCreateHelper = useCallback(
    () => setHelperDialogMode({ mode: "create" }),
    [],
  );
  const openArchivedHelpers = useCallback(
    () => setArchivedHelpersOpen(true),
    [],
  );
  const closeHelperDialog = useCallback(() => setHelperDialogMode(null), []);
  const closeArchivedHelpers = useCallback(
    () => setArchivedHelpersOpen(false),
    [],
  );
  const openReuseHelper = useCallback(
    (entry: { actorId?: string; name: string; roomId: string }) =>
      setHelperDialogMode({
        actorId: entry.actorId ?? entry.roomId,
        mode: "reuse",
        name: entry.name,
      }),
    [],
  );

  return {
    archiveDialog: roomArchive.dialog,
    archivedDirectRooms,
    archivedHelpersCount: archivedDirectRooms.length,
    archivedHelpersOpen,
    busy:
      helperDialogMode !== null ||
      archivedHelpersOpen ||
      restoreHelperTarget !== null ||
      Boolean(roomArchive.dialog),
    cancelRestore: () => {
      if (restoreInFlightRef.current || restoreHelperMutation.isPending) return;
      restoreHelperMutation.reset();
      setRestoreHelperTarget(null);
    },
    closeArchivedHelpers,
    closeHelperDialog,
    confirmRestore: () => {
      if (
        !restoreHelperTarget ||
        restoreInFlightRef.current ||
        restoreHelperMutation.isPending
      ) {
        return;
      }
      restoreInFlightRef.current = true;
      restoreHelperMutation.mutate(restoreHelperTarget);
    },
    helperDialogMode,
    openArchivedHelpers,
    openCreateHelper,
    openReuseHelper,
    requestRestore: setRestoreHelperTarget,
    restoreError:
      restoreHelperMutation.error instanceof Error
        ? restoreHelperMutation.error.message
        : undefined,
    restoreHelperTarget,
    restorePending: restoreHelperMutation.isPending,
  };
}

export function RoomShellHelpersHost({
  accountId,
  controller,
  tenantId,
}: {
  readonly accountId: string;
  readonly controller: RoomShellHelpersController;
  readonly tenantId: string;
}) {
  const { archivedDirectRooms, helperDialogMode, restoreHelperTarget } =
    controller;

  return (
    <>
      {helperDialogMode ? (
        <Suspense fallback={null}>
          <LazyHelperCreateEditDialog
            accountId={accountId}
            mode={helperDialogMode.mode}
            onClose={controller.closeHelperDialog}
            reuseSource={
              helperDialogMode.mode === "reuse"
                ? {
                    actorId: helperDialogMode.actorId,
                    experienceCandidates: [],
                    name: helperDialogMode.name,
                  }
                : undefined
            }
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {controller.archivedHelpersOpen ? (
        <Suspense fallback={null}>
          <LazyHelperArchivedDialog
            items={archivedDirectRooms.map((room) => ({
              actorId: room.direct_peer?.id,
              archivedAt: room.archived_at,
              canRestore:
                Boolean(room.direct_peer_archived) || isArchivableRoom(room),
              description: room.description,
              name: room.direct_peer?.display_name || room.name,
              roomId: room.id,
            }))}
            onClose={controller.closeArchivedHelpers}
            onRequestRestore={(entry) => {
              const matchedRoom = archivedDirectRooms.find(
                (candidate) => candidate.id === entry.roomId,
              );
              controller.requestRestore({
                actorId: entry.actorId,
                configurationRevision: entry.configurationRevision,
                isArchivedAgent: Boolean(
                  entry.actorId &&
                  (entry.configurationRevision !== undefined ||
                    matchedRoom?.direct_peer_archived),
                ),
                name: entry.name,
                roomId: entry.roomId,
              });
            }}
            onRequestReuse={controller.openReuseHelper}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {restoreHelperTarget && !controller.archiveDialog ? (
        <Suspense fallback={null}>
          <LazyHelperRestoreDialog
            error={controller.restoreError}
            helperName={restoreHelperTarget.name}
            isPending={controller.restorePending}
            onClose={controller.cancelRestore}
            onConfirmRestore={controller.confirmRestore}
          />
        </Suspense>
      ) : null}
      {controller.archiveDialog}
    </>
  );
}
