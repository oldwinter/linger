import { Link01Icon } from "@hugeicons/core-free-icons";

import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { useModeMenu } from "./interface-mode/mode-controls";
import { RoomCopyStatus, useRoomClipboardCopy } from "./room-copy-feedback";
import { roomListMessages } from "./room-list.messages";
import { roomChatPath } from "./room-routes";
import { roomSurfaceMessages } from "./room-surface.messages";

/**
 * The Room header's overflow menu (`⋯`).
 *
 * Enforces a strict 3-section rhythm via `ActionMenu` `sections`:
 * 1. Current conversation (Search, [Steer], Hand off, Copy link — never below Archive/Delete)
 * 2. Notifications & view (Expert) or lightweight Mode & settings (Simple)
 * 3. Lifecycle (Group Rooms or deleted-Agent Direct Rooms only, danger section anchored last)
 */
export function RoomHeaderMenu({
  conversationActions = [],
  directAgentActorId,
  isChannelRoom = false,
  lifecycleActions = [],
  name,
  notificationAndViewActions = [],
  roomId,
  tenantId,
}: {
  conversationActions?: ActionMenuItem[];
  directAgentActorId?: string;
  isChannelRoom?: boolean;
  lifecycleActions?: ActionMenuItem[];
  name: string;
  notificationAndViewActions?: ActionMenuItem[];
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const mode = useModeMenu(roomId, directAgentActorId);
  const link = useRoomClipboardCopy(() => roomChatPath(tenantId, roomId));

  const conversationItems: ActionMenuItem[] = [
    ...conversationActions,
    ...(!isChannelRoom && mode.groupTeachAction ? [mode.groupTeachAction] : []),
    {
      icon: <Icon icon={Link01Icon} size={14} />,
      id: "room-copy-link",
      label: t(roomSurfaceMessages.copyRoomLink),
      onSelect: link.copy,
    },
  ];

  const effectiveLifecycleActions = isChannelRoom ? [] : lifecycleActions;

  const sections: MenuSection[] = [
    {
      items: conversationItems,
      label: t(roomSurfaceMessages.conversationSection),
    },
    ...(mode.simple
      ? mode.items.length > 0
        ? [
            {
              items: mode.items,
              label: t(roomSurfaceMessages.modeAndSettingsSection),
            },
          ]
        : []
      : notificationAndViewActions.length > 0
        ? [
            {
              items: notificationAndViewActions,
              label: t(roomSurfaceMessages.notificationsAndViewSection),
            },
          ]
        : []),
    ...(effectiveLifecycleActions.length > 0
      ? [
          {
            danger: true,
            items: effectiveLifecycleActions,
            label: t(roomSurfaceMessages.lifecycleSection),
          },
        ]
      : []),
  ];

  return (
    <>
      <RoomCopyStatus state={link.state} />
      <ActionMenu
        buttonClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink aria-expanded:bg-app-hover aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        label={t(roomListMessages.moreActions, { name })}
        menuClassName="app-popover-card fixed z-[100] w-[276px] p-1"
        onOpenChange={mode.onOpenChange}
        sections={sections}
        triggerTestId="room-header-more-trigger"
      />
    </>
  );
}
