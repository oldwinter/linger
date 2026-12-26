import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { roomLabelFor } from "./routines-model";
import { routinesHubMessages as m } from "./routines-page.messages";
import { RoutineRoomAvatar, RoutineSearchField } from "./routines-shared";

export function CreateRoutineTargetDialog({
  labelsById,
  onClose,
  onSelect,
  rooms,
}: {
  readonly labelsById: ReadonlyMap<string, string>;
  readonly onClose: () => void;
  readonly onSelect: (room: TeamHubRoomListItem) => void;
  readonly rooms: readonly TeamHubRoomListItem[];
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();

  const { directRooms, groupRooms } = useMemo(() => {
    const matches = rooms
      .map((room) => ({
        room,
        label: labelsById.get(room.id) ?? roomLabelFor(room, room.id, t),
      }))
      .filter(
        ({ room, label }) =>
          !normalizedQuery ||
          label.toLowerCase().includes(normalizedQuery) ||
          roomLabelFor(room, room.id).toLowerCase().includes(normalizedQuery),
      );
    return {
      directRooms: matches.filter(({ room }) => room.kind === "direct"),
      groupRooms: matches.filter(({ room }) => room.kind !== "direct"),
    };
  }, [labelsById, normalizedQuery, rooms, t]);

  const hasMatches = directRooms.length > 0 || groupRooms.length > 0;

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.chooseTargetDescription)}
      onClose={onClose}
      size="md"
      title={t(m.chooseTargetTitle)}
    >
      <div className="flex flex-col gap-3 px-5 py-4">
        <RoutineSearchField
          ariaLabel={t(m.chooseTargetSearchLabel)}
          clearLabel={t(m.clearSearch)}
          containerClassName="bg-card"
          onChange={setQuery}
          placeholder={t(m.chooseTargetSearchPlaceholder)}
          value={query}
        />

        {rooms.length === 0 ? (
          <p className="rounded-lg border border-border bg-app-surface-soft px-4 py-6 text-center text-xs text-muted-foreground">
            {t(m.chooseTargetNoActive)}
          </p>
        ) : !hasMatches ? (
          <p className="rounded-lg border border-border bg-app-surface-soft px-4 py-6 text-center text-xs text-muted-foreground">
            {t(m.chooseTargetEmpty)}
          </p>
        ) : (
          <div className="workspace-scrollbar flex max-h-80 flex-col gap-3 overflow-y-auto pr-0.5">
            {directRooms.length > 0 ? (
              <section aria-label={t(m.chooseTargetDirectSection)}>
                <h3 className="mb-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                  {t(m.chooseTargetDirectSection)}
                </h3>
                <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-card">
                  {directRooms.map(({ room, label }) => (
                    <TargetRoomRow
                      key={room.id}
                      label={label}
                      onSelect={() => onSelect(room)}
                      room={room}
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {groupRooms.length > 0 ? (
              <section aria-label={t(m.chooseTargetRoomsSection)}>
                <h3 className="mb-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                  {t(m.chooseTargetRoomsSection)}
                </h3>
                <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-card">
                  {groupRooms.map(({ room, label }) => (
                    <TargetRoomRow
                      key={room.id}
                      label={label}
                      onSelect={() => onSelect(room)}
                      room={room}
                    />
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}

function TargetRoomRow({
  label,
  onSelect,
  room,
}: {
  readonly label: string;
  readonly onSelect: () => void;
  readonly room: TeamHubRoomListItem;
}) {
  const t = useT();
  const avatarRoom =
    room.kind === "direct" && room.direct_peer
      ? { ...room, direct_peer: { ...room.direct_peer, display_name: label } }
      : room;

  return (
    <li>
      <button
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent/70 focus-visible:bg-accent/70 focus-visible:outline-none"
        data-testid={`routine-target-room-${room.id}`}
        data-voice-readonly=""
        onClick={onSelect}
        type="button"
      >
        <RoutineRoomAvatar room={avatarRoom} />
        <span className="min-w-0 flex-1">
          <span
            className="block truncate text-sm font-medium text-foreground"
            title={label}
          >
            {label}
          </span>
          {typeof room.description === "string" && room.description.trim() ? (
            <span className="block truncate text-xs text-muted-foreground">
              {room.description}
            </span>
          ) : (
            <span className="block text-[11px] text-muted-foreground">
              {t(
                room.kind === "direct" ? m.groupDirectBadge : m.groupRoomBadge,
              )}
            </span>
          )}
        </span>
        <Icon
          className="shrink-0 text-muted-foreground"
          icon={ArrowRight01Icon}
          size={14}
        />
      </button>
    </li>
  );
}
