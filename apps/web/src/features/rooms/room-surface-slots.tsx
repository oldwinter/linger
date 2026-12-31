import { SidebarRightIcon } from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useMemo,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubRoom } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  roomOffersVoiceMaterials,
  VoiceMaterialsProvider,
} from "./chat/voice-mode/voice-materials-context";
import { useOptionalVoiceModeSession } from "./chat/voice-mode/voice-mode-session";
import { isMemoryOnlyRoom } from "./room-drafts";
import { roomSurfaceMessages } from "./room-surface.messages";
import { readPanelSidebarWidth } from "./task-sidebar/panel-width";

/** Chat and its kept-alive panels share one account/Room-scoped collaboration state. */
export function RoomCollaborationScope({
  accountId,
  room,
  tenantId,
  voiceEnabled,
  children,
}: {
  accountId: string;
  room: TeamHubRoom;
  tenantId: string;
  voiceEnabled: boolean;
  children: ReactNode;
}) {
  const voice = useOptionalVoiceModeSession();
  const voiceRoomId = voice?.session?.target.roomId;
  // While Voice Mode runs for another Room, Message text selected here is
  // collected for that Room's next turn.
  const remote =
    voiceRoomId !== undefined &&
    voiceRoomId !== room.id &&
    voice?.session?.target.tenantId === tenantId;
  const targetRoomId = remote ? voiceRoomId : room.id;
  const memoryOnly = remote
    ? Boolean(voice?.session?.target.memoryOnly)
    : isMemoryOnlyRoom(room);
  const scope = useMemo(
    () => ({ accountId, memoryOnly, roomId: targetRoomId, tenantId }),
    [accountId, memoryOnly, targetRoomId, tenantId],
  );
  return (
    <VoiceMaterialsProvider
      scope={scope}
      enabled={voiceEnabled && (remote || roomOffersVoiceMaterials(room))}
      remote={remote}
    >
      {children}
    </VoiceMaterialsProvider>
  );
}

/** Placeholder rendered while the Room right panel sidebar chunk finishes loading. */
export function RoomPanelSidebarFallback({
  accountId,
  onClose,
  onReveal,
}: {
  accountId: string;
  onClose: () => void;
  onReveal: () => void;
}) {
  const t = useT();
  useLayoutEffect(onReveal, [onReveal]);
  return (
    <aside
      aria-busy="true"
      aria-label={t(roomSurfaceMessages.loadingPanelSidebar)}
      className="panel-sidebar relative h-full min-h-0 shrink-0 bg-app-sidebar"
      data-open="true"
      data-voice-area="sidebar"
      style={
        {
          "--panel-sidebar-width": `${readPanelSidebarWidth(accountId)}px`,
        } as CSSProperties
      }
    >
      <div className="panel-sidebar-body flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden px-1 pb-1">
        <div className="flex h-11 shrink-0 items-center gap-2 px-1">
          <span className="text-xs text-app-muted">
            {t(roomSurfaceMessages.sidebar)}
          </span>
          <Button
            data-voice-close
            aria-label={t(roomSurfaceMessages.hideSidebar)}
            className="ml-auto !rounded-lg border-0 text-app-muted"
            onClick={onClose}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={SidebarRightIcon} size={16} />
          </Button>
        </div>
        <div
          className="flex min-h-0 flex-1 items-center justify-center rounded-xl bg-card/60 text-sm text-app-muted"
          role="status"
        >
          {t(roomSurfaceMessages.loadingSidebar)}
        </div>
      </div>
    </aside>
  );
}
