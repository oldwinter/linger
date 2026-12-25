import {
  Archive02Icon,
  ArchiveRestoreIcon,
  ArrowDown01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { type MouseEvent, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { helperChatMsg } from "@/features/helpers/chat.messages";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActorAvatar } from "./members/actor-avatar";
import { RoomAvatar } from "./members/room-avatar";
import { spokenRoomFace } from "./members/room-spoken-face";
import { roomListMessages } from "./room-list.messages";

/** Collapsible sidebar section listing archived Rooms and archived Helpers. */
export function ArchivedRoomsSection({
  activeRoomId,
  canRestore,
  expandNonce = 0,
  onNavigate,
  onOpenArchivedHelpers,
  onRestore,
  restoring,
  rooms,
  tenantId,
}: {
  activeRoomId?: string;
  canRestore: (room: TeamHubRoomListItem) => boolean;
  expandNonce?: number;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, roomId: string) => void;
  onOpenArchivedHelpers?: () => void;
  onRestore: (room: TeamHubRoomListItem, roomName: string) => void;
  restoring: boolean;
  rooms: TeamHubRoomListItem[];
  tenantId: string;
}) {
  const t = useT();
  const [expandState, setExpandState] = useState({
    expanded: false,
    nonce: expandNonce,
  });
  const expanded =
    expandState.nonce === expandNonce ? expandState.expanded : true;
  const toggleExpanded = () =>
    setExpandState({ expanded: !expanded, nonce: expandNonce });
  if (rooms.length === 0) return null;
  return (
    <section
      aria-label={t(roomListMessages.sectionArchived)}
      className="pt-0.5"
      data-testid="sidebar-archived-section"
    >
      <div className="flex items-center gap-1">
        <button
          aria-expanded={expanded}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs leading-4 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-risk="never"
          onClick={toggleExpanded}
          type="button"
        >
          <Icon
            className={cn(
              "size-3.5 shrink-0 transition-transform",
              !expanded && "-rotate-90",
            )}
            icon={ArrowDown01Icon}
            size={14}
          />
          <Icon className="size-3.5 shrink-0" icon={Archive02Icon} size={13} />
          <span className="truncate">
            {t(roomListMessages.archivedSectionToggle, { count: rooms.length })}
          </span>
        </button>
        {onOpenArchivedHelpers ? (
          <button
            aria-label={t(helperUiMsg.archivedHelpersTitle)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-risk="never"
            onClick={onOpenArchivedHelpers}
            title={t(helperUiMsg.archivedHelpersTitle)}
            type="button"
          >
            <Icon icon={Search01Icon} size={13} />
          </button>
        ) : null}
      </div>
      {expanded ? (
        <ul className="mt-0.5 space-y-0.5 pb-1">
          {rooms.map((room) => {
            const label =
              room.kind === "direct" && room.direct_peer
                ? room.direct_peer.display_name
                : room.name;
            const restoreAction =
              room.kind === "direct"
                ? t(helperChatMsg.restoreHelperAction)
                : t(roomListMessages.restoreRoomAction);
            const active = room.id === activeRoomId;
            return (
              <li
                className={cn(
                  "group/archived flex items-center gap-1 rounded-lg px-2 py-1 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground",
                  active && "bg-muted text-foreground",
                )}
                data-reveal-room-id={room.id}
                key={room.id}
              >
                <Link
                  aria-current={active ? "page" : undefined}
                  aria-label={label}
                  className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  draggable={false}
                  onClick={(event) => onNavigate(event, room.id)}
                  to={`/t/${tenantId}/rooms/${room.id}/chat`}
                >
                  {room.kind === "direct" && room.direct_peer ? (
                    <ActorAvatar
                      actorId={room.direct_peer.id}
                      kind={room.direct_peer.kind}
                      name={label}
                      size="nav"
                    />
                  ) : (
                    <RoomAvatar
                      members={spokenRoomFace(
                        room.member_preview ?? [],
                        room.latest_message?.author,
                      )}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs leading-4 font-medium">
                    {label}
                  </span>
                </Link>
                {canRestore(room) ? (
                  <button
                    aria-label={`${restoreAction} ${label}`}
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-foreground/5 hover:text-foreground group-hover/archived:opacity-100 group-focus-within/archived:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                    data-voice-risk="never"
                    disabled={restoring}
                    onClick={() => onRestore(room, label)}
                    title={restoreAction}
                    type="button"
                  >
                    <Icon icon={ArchiveRestoreIcon} size={14} />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
