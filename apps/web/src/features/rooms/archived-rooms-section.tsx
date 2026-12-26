import {
  Archive02Icon,
  ArchiveRestoreIcon,
  ArrowDown01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { type MouseEvent, useRef, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { helperChatMsg } from "@/features/helpers/chat.messages";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { archiveReopenMessages } from "./archive-reopen-lingerx/archive-reopen-lingerx.messages";
import {
  ArchivedInlineSearchBar,
  useArchivedInlineSearch,
} from "./archive-reopen-lingerx/archived-inline-search";
import { ActorAvatar } from "./members/actor-avatar";
import { RoomAvatar } from "./members/room-avatar";
import { spokenRoomFace } from "./members/room-spoken-face";
import { roomListMessages } from "./room-list.messages";

interface ArchivedRoomsSectionProps {
  activeRoomId?: string;
  canRestore: (room: TeamHubRoomListItem) => boolean;
  expandNonce?: number;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, roomId: string) => void;
  onOpenArchivedHelpers?: () => void;
  onRestore: (room: TeamHubRoomListItem, roomName: string) => void;
  restoring: boolean;
  rooms: TeamHubRoomListItem[];
  tenantId: string;
}

/** Collapsible sidebar section listing archived Rooms and archived Helpers. */
export function ArchivedRoomsSection(props: ArchivedRoomsSectionProps) {
  return <ArchivedRoomsSectionBody key={props.tenantId} {...props} />;
}

function ArchivedRoomsSectionBody({
  activeRoomId,
  canRestore,
  expandNonce = 0,
  onNavigate,
  onOpenArchivedHelpers,
  onRestore,
  restoring,
  rooms,
  tenantId,
}: ArchivedRoomsSectionProps) {
  const t = useT();
  const [expandState, setExpandState] = useState({
    expanded: false,
    nonce: expandNonce,
  });
  const [searchOverride, setSearchOverride] = useState<boolean | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const expanded =
    expandState.nonce === expandNonce ? expandState.expanded : true;
  const searchVisible = expanded && (searchOverride ?? rooms.length >= 2);
  const {
    backendError,
    filteredRooms,
    isOffline,
    query: normalizedQuery,
    searching,
    snippetByRoomId,
  } = useArchivedInlineSearch({
    enabled: searchVisible,
    query: searchVisible ? searchQuery : "",
    rooms,
    tenantId,
  });

  const toggleExpanded = () =>
    setExpandState({ expanded: !expanded, nonce: expandNonce });

  const toggleInlineSearch = () => {
    if (!expanded) {
      setExpandState({ expanded: true, nonce: expandNonce });
      setSearchOverride(true);
      queueMicrotask(() => searchInputRef.current?.focus());
      return;
    }
    const nextVisible = !searchVisible;
    setSearchOverride(nextVisible);
    if (!nextVisible) {
      setSearchQuery("");
    } else {
      queueMicrotask(() => searchInputRef.current?.focus());
    }
  };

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
          data-voice-readonly=""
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
        <button
          aria-label={t(archiveReopenMessages.archivedSearchToggle)}
          aria-pressed={searchVisible}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            searchVisible && "bg-muted/60 text-foreground",
          )}
          data-testid="archived-inline-search-toggle"
          onClick={toggleInlineSearch}
          title={t(archiveReopenMessages.archivedSearchToggle)}
          type="button"
        >
          <Icon icon={Search01Icon} size={13} />
        </button>
        {onOpenArchivedHelpers ? (
          <button
            aria-label={t(helperUiMsg.archivedHelpersTitle)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-readonly=""
            onClick={onOpenArchivedHelpers}
            title={t(helperUiMsg.archivedHelpersTitle)}
            type="button"
          >
            <Icon icon={Archive02Icon} size={13} />
          </button>
        ) : null}
      </div>
      {expanded ? (
        <>
          {searchVisible ? (
            <ArchivedInlineSearchBar
              backendError={backendError}
              inputRef={searchInputRef}
              isOffline={isOffline}
              onChange={setSearchQuery}
              onClear={() => setSearchQuery("")}
              query={searchQuery}
              searching={searching}
            />
          ) : null}
          {filteredRooms.length === 0 && normalizedQuery ? (
            <p
              className="px-2.5 py-2 text-xs text-muted-foreground"
              data-testid="archived-inline-search-empty"
              role="status"
            >
              {t(archiveReopenMessages.archivedSearchNoMatches)}
            </p>
          ) : (
            <ul className="mt-0.5 space-y-0.5 pb-1">
              {filteredRooms.map((room) => {
                const label =
                  room.kind === "direct" && room.direct_peer
                    ? room.direct_peer.display_name
                    : room.name;
                const snippet = snippetByRoomId.get(room.id);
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
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="min-w-0 truncate text-xs leading-4 font-medium">
                          {label}
                        </span>
                        {snippet ? (
                          <span
                            className="min-w-0 truncate text-[11px] leading-3.5 text-muted-foreground"
                            data-testid={`archived-search-snippet-${room.id}`}
                          >
                            {snippet}
                          </span>
                        ) : null}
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
          )}
        </>
      ) : null}
    </section>
  );
}
