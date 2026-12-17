import { Link01Icon } from "@hugeicons/core-free-icons";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { useModeMenu } from "./interface-mode/mode-controls";
import { RoomCopyStatus, useRoomClipboardCopy } from "./room-copy-feedback";
import { roomListMessages } from "./room-list.messages";
import { roomChatPath } from "./room-routes";
import { roomSurfaceMessages } from "./room-surface.messages";

/** The Room header's overflow menu. */
export function RoomHeaderMenu({
  actions = [],
  directAgentActorId,
  name,
  roomId,
  tenantId,
}: {
  actions?: ActionMenuItem[];
  directAgentActorId?: string;
  name: string;
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const mode = useModeMenu(roomId, directAgentActorId);
  const link = useRoomClipboardCopy(() => roomChatPath(tenantId, roomId));
  return (
    <>
      <RoomCopyStatus state={link.state} />
      <ActionMenu
        buttonClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink aria-expanded:bg-app-hover aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        onOpenChange={mode.onOpenChange}
        items={[
          ...mode.items,
          ...actions,
          {
            icon: <Icon icon={Link01Icon} size={14} />,
            label: t(roomSurfaceMessages.copyRoomLink),
            onSelect: link.copy,
            separatorBefore: actions.length > 0,
          },
        ]}
        label={t(roomListMessages.moreActions, { name })}
      />
    </>
  );
}
