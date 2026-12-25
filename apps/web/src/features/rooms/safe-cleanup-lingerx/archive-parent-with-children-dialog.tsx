import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoom } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { roomSideChatsQueryOptions } from "../side-chat/side-chat-queries";
import { activeStandardSideChats } from "./idle-side-chats";
import { cleanupMessages as m } from "./safe-cleanup.messages";
import { cleanupOnline, useCleanupOnline } from "./use-cleanup-online";

export function ArchiveParentWithChildrenDialog({
  count,
  name,
  onClose,
  onConfirm,
}: {
  count: number;
  name: string;
  onClose: () => void;
  onConfirm: (keep: boolean) => void;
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
  archived: boolean;
  roomId: string;
  roomName: string;
}

type ArchiveTarget = Pick<TeamHubRoom, "id" | "kind" | "name" | "archived_at">;

// Check on demand, including entry points outside the sidebar. A failed
// lookup cannot safely be interpreted as a parent with no children.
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
  const [choice, setChoice] = useState<{
    ids: string[];
    room: ArchiveTarget;
    onSuccess?: () => void;
  }>();
  const check = useMutation({
    mutationFn: async (roomId: string) => {
      const data = await queryClient.fetchQuery({
        ...roomSideChatsQueryOptions(client, tenantId, roomId, true),
        staleTime: 0,
        retry: false,
      });
      return activeStandardSideChats(data.items, roomId).map((item) => item.id);
    },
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
    if (room.kind !== "room" || room.archived_at || !cleanupOnline()) {
      apply(room, onSuccess);
      return;
    }
    check.mutate(room.id, {
      onSuccess: (ids) => {
        if (ids.length) setChoice({ room, ids, onSuccess });
        else apply(room, onSuccess);
      },
      onError: () => {
        cancel();
        showToast({ message: t(m.unavailable), tone: "danger" });
      },
    });
  }
  return {
    request,
    checking: check.isPending,
    dialog: choice ? (
      <ArchiveParentWithChildrenDialog
        count={choice.ids.length}
        name={choice.room.name}
        onClose={cancel}
        onConfirm={(keep) =>
          apply(choice.room, choice.onSuccess, keep ? choice.ids : undefined)
        }
      />
    ) : null,
  };
}
