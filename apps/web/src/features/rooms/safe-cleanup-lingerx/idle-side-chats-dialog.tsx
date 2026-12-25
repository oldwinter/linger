import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { showToast } from "@/components/ui/toast-store";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { hasComposerAttachmentDraft } from "../chat/composer-attachment-drafts";
import {
  draftKeysByRoom,
  draftStorageEntries,
  hasStoredLocalQueue,
  readRoomComposerDraft,
} from "../room-drafts";
import { teamHubIdentityQueryOptions } from "../room-queries";
import { roomSideChatsQueryOptions } from "../side-chat/side-chat-queries";
import { useDraftRoomIds } from "../use-draft-room-ids";
import { useRoomActivity } from "../use-room-activity";
import { archiveSideChats } from "./archive-side-chats";
import { activeStandardSideChats, isIdleSideChat } from "./idle-side-chats";
import { cleanupMessages as m } from "./safe-cleanup.messages";
import { useCleanupOnline } from "./use-cleanup-online";

export function IdleSideChatsDialog({
  activeRoomId,
  onClose,
  parentId,
  tenantId,
  runningRoomIds,
  failedRoomIds = [],
}: {
  activeRoomId?: string;
  onClose: () => void;
  parentId: string;
  tenantId: string;
  runningRoomIds: readonly string[];
  failedRoomIds?: readonly string[];
}) {
  const t = useT();
  const online = useCleanupOnline();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const draftRoomIds = useDraftRoomIds(identity.data?.account.id, tenantId);
  const activity = useRoomActivity(tenantId, true, { refreshOnMount: true });
  const chats = useQuery({
    ...roomSideChatsQueryOptions(client, tenantId, parentId, true),
    refetchOnMount: "always",
    retry: false,
  });
  const archive = useMutation({
    mutationFn: (ids: string[]) =>
      archiveSideChats(client, queryClient, tenantId, parentId, ids),
  });
  const protection = {
    activeRoomId,
    draftRoomIds,
    runningRoomIds: new Set([
      ...runningRoomIds,
      ...activity.runningRoomIds,
      ...activity.runningTasksByRoom.keys(),
    ]),
    failedRoomIds: new Set([
      ...failedRoomIds,
      ...activity.failedRoomIds,
      ...activity.failedRoomsByRoomId.keys(),
    ]),
  };
  const items = activeStandardSideChats(chats.data?.items ?? [], parentId);
  function hasUnsentWork(roomId: string) {
    const accountId = identity.data?.account.id;
    if (!accountId) return true;
    const draft = readRoomComposerDraft({ accountId, tenantId, roomId });
    return Boolean(
      draft.body ||
      draft.blockQuote ||
      draft.documentContexts.length ||
      draft.contextMessages?.length ||
      draft.voiceMaterials?.length ||
      hasComposerAttachmentDraft(`${accountId}:${tenantId}:${roomId}`) ||
      hasStoredLocalQueue(
        {
          accountId,
          tenantId,
          roomId: parentId,
          sideChatId: roomId,
        },
        false,
      ),
    );
  }
  const idle = items.filter(
    (item) => isIdleSideChat(item, protection) && !hasUnsentWork(item.id),
  );
  const loading =
    identity.isPending ||
    (!chats.isFetchedAfterMount && chats.isFetching) ||
    activity.checking;
  const ready =
    online &&
    !loading &&
    chats.isSuccess &&
    identity.isSuccess &&
    Boolean(identity.data.account.id) &&
    activity.isHealthy;
  return (
    <ModalDialog
      size="sm"
      title={t(m.cleanup)}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
          <Button
            data-voice-risk="never"
            tone="primary"
            disabled={!ready || idle.length === 0 || archive.isPending}
            onClick={() => {
              const drafts = draftKeysByRoom(
                draftStorageEntries(),
                identity.data!.account.id,
                tenantId,
              );
              const ids = idle
                .map((item) => item.id)
                .filter((id) => !drafts.has(id) && !hasUnsentWork(id));
              if (ids.length) archive.mutate(ids);
              else showToast({ message: t(m.nothingIdle) });
              onClose();
            }}
          >
            {t(m.archive)}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 px-5 py-1">
        <p role="status" className="text-sm font-medium">
          {ready
            ? t(idle.length === 1 ? m.previewOne : m.preview, {
                idle: idle.length,
                active: items.length - idle.length,
              })
            : t(!online ? m.offline : loading ? m.checking : m.unavailable)}
        </p>
        {ready && idle.length > 0 && (
          <ul className="max-h-36 overflow-auto rounded-lg bg-muted/50 px-3 py-1">
            {idle.map((chat) => (
              <li
                key={chat.id}
                className="truncate py-1 text-sm"
                title={chat.title}
              >
                {chat.title}
              </li>
            ))}
          </ul>
        )}
        <p className="text-sm leading-6 text-app-muted">{t(m.protected)}</p>
      </div>
    </ModalDialog>
  );
}
