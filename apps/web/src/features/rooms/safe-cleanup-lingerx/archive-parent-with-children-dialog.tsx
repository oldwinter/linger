import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import {
  type ArchiveGuardCallbacks,
  type ArchiveTarget,
  type RoomArchiveIntent,
  archiveGuardFailureMessage,
  inspectRoomArchiveGuard,
  needsArchiveGuardPrompt,
  resolveArchiveTargetFromCache,
  RoomRestoreRoutinesDialog,
} from "./room-restore-routines-dialog";
import { RoomRoutinesImpactList } from "./room-routines-impact-list";
import { cleanupMessages as m } from "./safe-cleanup.messages";
import { cleanupOnline, useCleanupOnline } from "./use-cleanup-online";

export type { ArchiveGuardCallbacks, RoomArchiveIntent };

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
        {count > 0 && (
          <>
            <label
              aria-label={t(count === 1 ? m.retainOne : m.retain, { count })}
              className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 has-checked:border-primary has-checked:bg-primary/5"
            >
              <input
                type="checkbox"
                checked={keep}
                data-voice-readonly=""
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
        )}
        {routines.length > 0 && (
          <RoomRoutinesImpactList mode="archive" routines={routines} />
        )}
        {!online && (
          <p role="alert" className="text-xs text-app-danger">
            {t(m.offline)}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}

interface PendingChoice {
  kind: "archive" | "restore";
  ids: string[];
  routines: TeamHubRoutine[];
  room: ArchiveTarget;
  callbacks?: ArchiveGuardCallbacks;
}

// Check on demand, including entry points outside the sidebar. A failed
// lookup cannot safely be interpreted as zero side chats or zero routines.
export function useParentArchiveChoice(
  tenantId: string,
  mutate: (intent: RoomArchiveIntent, options?: ArchiveGuardCallbacks) => void,
) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const isEverydayMode = Boolean(useInterfaceMode()?.simple);
  const locked = useRef(false);
  const [choice, setChoice] = useState<PendingChoice>();
  const check = useMutation({
    mutationFn: (room: ArchiveTarget) =>
      inspectRoomArchiveGuard(client, queryClient, tenantId, room),
    networkMode: "always",
  });
  function cancel() {
    const callbacks = choice?.callbacks;
    locked.current = false;
    setChoice(undefined);
    callbacks?.onSettled?.();
  }
  function apply(
    room: ArchiveTarget,
    callbacks?: ArchiveGuardCallbacks,
    keepChildIds?: readonly string[],
    pauseRoutineIds?: readonly string[],
  ) {
    setChoice(undefined);
    if (!cleanupOnline()) {
      locked.current = false;
      const msg = t(m.offline);
      showToast({ message: msg, tone: "danger" });
      callbacks?.onError?.(new Error(msg));
      callbacks?.onSettled?.();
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
        onSuccess: callbacks?.onSuccess,
        onError: callbacks?.onError,
        onSettled: () => {
          locked.current = false;
          callbacks?.onSettled?.();
        },
      },
    );
  }
  function start(room: ArchiveTarget, callbacks?: ArchiveGuardCallbacks) {
    if (locked.current) return;
    locked.current = true;
    if (!cleanupOnline()) {
      apply(room, callbacks);
      return;
    }
    check.mutate(room, {
      onSuccess: (res) => {
        if (needsArchiveGuardPrompt(res))
          setChoice({ ...res, room, callbacks });
        else apply(room, callbacks);
      },
      onError: (err) => {
        locked.current = false;
        setChoice(undefined);
        const msg = t(archiveGuardFailureMessage(room, isEverydayMode, err));
        showToast({ message: msg, tone: "danger" });
        callbacks?.onError?.(err instanceof Error ? err : new Error(msg));
        callbacks?.onSettled?.();
      },
    });
  }
  const request = (room: ArchiveTarget, onSuccess?: () => void) =>
    start(room, onSuccess ? { onSuccess: () => onSuccess() } : undefined);
  const requestIntent = (
    intent: RoomArchiveIntent,
    callbacks?: ArchiveGuardCallbacks,
  ) =>
    start(
      resolveArchiveTargetFromCache(queryClient, tenantId, intent),
      callbacks,
    );
  const dialog =
    choice?.kind === "archive" ? (
      <ArchiveParentWithChildrenDialog
        count={choice.ids.length}
        name={choice.room.name}
        onClose={cancel}
        onConfirm={(keep) =>
          apply(
            choice.room,
            choice.callbacks,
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
          apply(choice.room, choice.callbacks, undefined, pauseIds)
        }
        routines={choice.routines}
      />
    ) : null;
  return { request, requestIntent, checking: check.isPending, dialog };
}
