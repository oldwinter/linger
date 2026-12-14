import { Archive02Icon, ArchiveRestoreIcon } from "@hugeicons/core-free-icons";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubRoom } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { helperChatMsg } from "@/features/helpers/chat.messages";
import { ChatComposerNotice, ChatSoftBanner } from "./chat/chat-notice-bar";
import { roomSurfaceMessages as m } from "./room-surface.messages";
import { useRoomArchive } from "./use-room-archive";

/**
 * Replaces the message composer when a Room or Direct Helper is archived.
 * Owners get a direct Restore button; non-owners get a read-only notice.
 */
export function RoomArchivedBanner({
  compact = false,
  onRestoreHelper,
  owner,
  room,
}: {
  compact?: boolean;
  onRestoreHelper?: () => void;
  owner: boolean;
  room: TeamHubRoom;
}) {
  const t = useT();
  const archive = useRoomArchive(room.tenant_id);
  const restoreLockRef = useRef(false);
  const targetRoomId = room.parent_room_id ?? room.id;
  const isArchivedHelper = Boolean(room.direct_peer_archived);
  const roomName =
    room.kind === "direct" && room.direct_peer
      ? room.direct_peer.display_name
      : room.name;

  return (
    <div
      className={compact ? "shrink-0 px-3 pb-2" : "shrink-0 px-3 py-2"}
      data-testid="room-archived-banner"
    >
      {archive.error ? (
        <ChatComposerNotice className="mb-1" role="alert" tone="danger">
          {archive.error.message || t(m.archiveRoomFailed)}
        </ChatComposerNotice>
      ) : null}
      <ChatSoftBanner
        action={
          owner ? (
            <Button
              data-voice-risk="never"
              disabled={!isArchivedHelper && archive.isPending}
              loading={!isArchivedHelper && archive.isPending}
              onClick={() => {
                if (isArchivedHelper && onRestoreHelper) {
                  onRestoreHelper();
                  return;
                }
                if (restoreLockRef.current || archive.isPending) return;
                restoreLockRef.current = true;
                archive.mutate(
                  {
                    archived: false,
                    roomId: targetRoomId,
                    roomName,
                  },
                  {
                    onSettled: () => {
                      restoreLockRef.current = false;
                    },
                  },
                );
              }}
              size={compact ? "compact" : "default"}
              tone="primary"
            >
              <Icon icon={ArchiveRestoreIcon} size={14} />
              {isArchivedHelper
                ? t(helperChatMsg.restoreHelperAction)
                : archive.isPending
                  ? t(m.restoringRoom)
                  : t(m.restoreRoom)}
            </Button>
          ) : undefined
        }
        role="status"
      >
        <span className="inline-flex items-center gap-2 text-app-muted">
          <Icon className="shrink-0" icon={Archive02Icon} size={15} />
          <span>
            {isArchivedHelper
              ? t(helperChatMsg.archivedHelpersHint)
              : t(owner ? m.archivedBannerOwner : m.archivedBannerMember)}
          </span>
        </span>
      </ChatSoftBanner>
    </div>
  );
}
