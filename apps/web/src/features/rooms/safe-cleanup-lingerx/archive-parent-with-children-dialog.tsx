import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { roomArchiveRoutinesMessages as rm } from "./room-archive-routines.messages";
import {
  inspectRoomArchiveGuard,
  partitionRoutinesForRestore,
  RoomRestoreRoutinesDialog,
} from "./room-restore-routines-dialog";
import { RoomRoutinesImpactList } from "./room-routines-impact-list";
import { cleanupMessages as m } from "./safe-cleanup.messages";
import { cleanupOnline, useCleanupOnline } from "./use-cleanup-online";

export function ArchiveParentWithChildrenDialog({
  count,
  name,
  onClose,
  onConfirm,
  routines = [],
}: {
  count: number;
  name: string;
  onClose: () => void;
  onConfirm: (keep: boolean) => void;
  routines?: readonly TeamHubRoutine[];
}) {
  const t = useT();
  const [keep, setKeep] = useState(true);
  const online = useCleanupOnline();
  return (
    <ModalDialog
      title={t(m.parentTitle, { name })}
      size="sm"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
          <Button
            data-voice-risk="never"
            tone="primary"
            disabled={!online}
            onClick={() => onConfirm(keep)}
          >
            {t(m.archive)}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 px-5 py-1">
        {count > 0 ? (
          <>
            <label
              aria-label={t(count === 1 ? m.retainOne : m.retain, { count })}
              className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 has-checked:border-primary has-checked:bg-primary/5"
            >
              <input
                type="checkbox"
                checked={keep}
                onChange={(e) => setKeep(e.target.checked)}
                className="mt-1 shrink-0 accent-primary"
              />
              <span className="grid gap-1">
                <span className="text-sm font-medium">
                  {t(count === 1 ? m.retainOne : m.retain, { count })}
                </span>
                <span className="text-xs leading-5 text-app-muted">
                  {t(m.retainHint)}
                </span>
              </span>
            </label>
            <p className="text-sm leading-6 text-app-muted">
              {t(keep ? m.undoHint : m.inherit)}
            </p>
          </>
        ) : null}
        {routines.length > 0 ? (
          <RoomRoutinesImpactList mode="archive" routines={routines} />
        ) : null}
        {!online && (
          <p role="alert" className="text-xs text-app-danger">
            {t(m.offline)}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}

export interface RoomArchiveIntent {
  keepChildIds?: readonly string[];
  pauseRoutineIds?: readonly string[];
  archived: boolean;
  roomId: string;
  roomName: string;
}

type ArchiveTarget = Pick<TeamHubRoom, "id" | "kind" | "name" | "archived_at">;

interface PendingChoice {
  kind: "archive" | "restore";
  ids: string[];
  routines: TeamHubRoutine[];
  room: ArchiveTarget;
  onSuccess?: () => void;
}

// Check on demand, including entry points outside the sidebar. A failed
// lookup cannot safely be interpreted as zero side chats or zero routines.
export function useParentArchiveChoice(
  tenantId: string,
  mutate: (
    intent: RoomArchiveIntent,
    options?: { onSuccess?: () => void; onSettled: () => void },
  ) => void,
) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const locked = useRef(false);
  const [choice, setChoice] = useState<PendingChoice>();
  const check = useMutation({
    mutationFn: (room: ArchiveTarget) =>
      inspectRoomArchiveGuard(client, queryClient, tenantId, room),
    networkMode: "always",
  });
  function cancel() {
    locked.current = false;
    setChoice(undefined);
  }
  function apply(
    room: ArchiveTarget,
    onSuccess?: () => void,
    keepChildIds?: string[],
    pauseRoutineIds?: string[],
  ) {
    setChoice(undefined);
    if (!cleanupOnline()) {
      cancel();
      showToast({ message: t(m.offline), tone: "danger" });
      return;
    }
    mutate(
      {
        roomId: room.id,
        roomName: room.name,
        archived: !room.archived_at,
        keepChildIds,
        pauseRoutineIds,
      },
      {
        onSuccess,
        onSettled: () => {
          locked.current = false;
        },
      },
    );
  }
  function request(room: ArchiveTarget, onSuccess?: () => void) {
    if (locked.current) return;
    locked.current = true;
    if (!cleanupOnline()) {
      apply(room, onSuccess);
      return;
    }
    check.mutate(room, {
      onSuccess: (result) => {
        if (result.kind === "restore") {
          const { selectable } = partitionRoutinesForRestore(result.routines);
          if (selectable.length > 0)
            setChoice({
              kind: "restore",
              ids: [],
              routines: result.routines,
              room,
              onSuccess,
            });
          else apply(room, onSuccess);
          return;
        }
        if (result.ids.length > 0 || result.routines.length > 0)
          setChoice({
            kind: "archive",
            ids: result.ids,
            routines: result.routines,
            room,
            onSuccess,
          });
        else apply(room, onSuccess);
      },
      onError: () => {
        cancel();
        showToast({
          message: t(
            room.archived_at ? rm.loadFailedEngineering : m.unavailable,
          ),
          tone: "danger",
        });
      },
    });
  }
  return {
    request,
    checking: check.isPending,
    dialog:
      choice?.kind === "archive" ? (
        <ArchiveParentWithChildrenDialog
          count={choice.ids.length}
          name={choice.room.name}
          onClose={cancel}
          onConfirm={(keep) =>
            apply(
              choice.room,
              choice.onSuccess,
              keep && choice.ids.length ? choice.ids : undefined,
            )
          }
          routines={choice.routines}
        />
      ) : choice?.kind === "restore" ? (
        <RoomRestoreRoutinesDialog
          name={choice.room.name}
          onClose={cancel}
          onConfirm={(pauseIds) =>
            apply(choice.room, choice.onSuccess, undefined, pauseIds)
          }
          routines={choice.routines}
        />
      ) : null,
  };
}
