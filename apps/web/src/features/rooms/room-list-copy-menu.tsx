import { Copy01Icon } from "@hugeicons/core-free-icons";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { RoomCopyStatus, useRoomClipboardCopy } from "./room-copy-feedback";
import { roomListMessages } from "./room-list.messages";
import { roomListMarkdown } from "./room-list-markdown";

/**
 * Overflow menu in the Messages sidebar header. Holds secondary discovery
 * routes and copies the visible Room list as Markdown without issuing requests.
 */
export function RoomListCopyMenu({
  extraItems = [],
  rooms,
  tenantId,
}: {
  /** Additional menu items shown above the Markdown copy action. */
  extraItems?: readonly ActionMenuItem[];
  /** The rows the list shows, in display order. */
  rooms: readonly TeamHubRoomListItem[];
  tenantId: string;
}) {
  const t = useT();
  const { copy, state } = useRoomClipboardCopy(() =>
    roomListMarkdown({ origin: window.location.origin, rooms, tenantId }),
  );
  const copyItem: ActionMenuItem = {
    disabled: rooms.length === 0,
    icon: <Icon icon={Copy01Icon} size={14} />,
    label: t(roomListMessages.copyRoomListMarkdown),
    onSelect: copy,
    separatorBefore: extraItems.length > 0,
  };
  return (
    <span className="relative inline-flex">
      <ActionMenu
        buttonClassName="xs-nav-btn"
        items={[...extraItems, copyItem]}
        label={t(roomListMessages.roomListActions)}
      />
      {state === "idle" ? null : (
        <span className="absolute right-0 top-full z-10 mt-1 whitespace-nowrap rounded-md bg-card px-1.5 py-0.5 shadow-outline">
          <RoomCopyStatus state={state} />
        </span>
      )}
    </span>
  );
}
