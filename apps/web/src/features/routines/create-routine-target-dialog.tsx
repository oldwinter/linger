import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { routinesGuardrailsMessages as gm } from "./routines-guardrails.messages";
import {
  roomLabelFor,
  type IneligibleCreationTargetRoom,
  type RoutineTargetIneligibleReason,
} from "./routines-model";
import { routinesHubMessages as m } from "./routines-page.messages";
import { RoutineRoomAvatar, RoutineSearchField } from "./routines-shared";

const INELIGIBLE_REASON_MESSAGES: Record<
  RoutineTargetIneligibleReason,
  Message<string>
> = {
  room_archived: gm.reasonRoomArchived,
  agent_archived: gm.reasonAgentArchived,
  agent_inactive: gm.reasonAgentInactive,
  left_room: gm.reasonLeftRoom,
  thread_room: gm.reasonThreadRoom,
};

export function CreateRoutineTargetDialog({
  ineligibleRooms = [],
  labelsById,
  onClose,
  onSelect,
  rooms,
}: {
  readonly ineligibleRooms?: readonly IneligibleCreationTargetRoom[];
  readonly labelsById: ReadonlyMap<string, string>;
  readonly onClose: () => void;
  readonly onSelect: (room: TeamHubRoomListItem) => void;
  readonly rooms: readonly TeamHubRoomListItem[];
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [unavailableExpandedOverride, setUnavailableExpandedOverride] =
    useState<boolean | null>(null);
  const unavailableListId = useId();
  const normalizedQuery = query.trim().toLowerCase();

  const { directRooms, groupRooms, matchingIneligibleRooms } = useMemo(() => {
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
    const unavailableMatches = ineligibleRooms
      .map(({ room, reason }) => {
        const label = labelsById.get(room.id) ?? roomLabelFor(room, room.id, t);
        const reasonText = t(INELIGIBLE_REASON_MESSAGES[reason]);
        return { room, reason, label, reasonText };
      })
      .filter(
        ({ room, label, reasonText }) =>
          !normalizedQuery ||
          label.toLowerCase().includes(normalizedQuery) ||
          roomLabelFor(room, room.id).toLowerCase().includes(normalizedQuery) ||
          reasonText.toLowerCase().includes(normalizedQuery),
      );
    return {
      directRooms: matches.filter(({ room }) => room.kind === "direct"),
      groupRooms: matches.filter(({ room }) => room.kind !== "direct"),
      matchingIneligibleRooms: unavailableMatches,
    };
  }, [ineligibleRooms, labelsById, normalizedQuery, rooms, t]);

  const hasSelectableMatches = directRooms.length > 0 || groupRooms.length > 0;
  const hasAnyTargets = rooms.length > 0 || ineligibleRooms.length > 0;
  const hasAnyMatches =
    hasSelectableMatches || matchingIneligibleRooms.length > 0;
  const autoExpandedUnavailable =
    rooms.length === 0 ||
    (normalizedQuery.length > 0 && matchingIneligibleRooms.length > 0);
  const showUnavailableExpanded =
    unavailableExpandedOverride ?? autoExpandedUnavailable;

  function handleQueryChange(nextQuery: string) {
    setQuery(nextQuery);
    setUnavailableExpandedOverride(null);
  }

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
          dataTestId="routine-target-search-input"
          onChange={handleQueryChange}
          placeholder={t(m.chooseTargetSearchPlaceholder)}
          value={query}
        />

        {!hasAnyTargets ? (
          <p className="rounded-lg border border-border bg-app-surface-soft px-4 py-6 text-center text-xs text-muted-foreground">
            {t(m.chooseTargetNoActive)}
          </p>
        ) : !hasAnyMatches ? (
          <p className="rounded-lg border border-border bg-app-surface-soft px-4 py-6 text-center text-xs text-muted-foreground">
            {t(m.chooseTargetEmpty)}
          </p>
        ) : (
          <div className="workspace-scrollbar flex max-h-80 flex-col gap-3 overflow-y-auto pr-0.5">
            {rooms.length === 0 && matchingIneligibleRooms.length > 0 ? (
              <p
                className="rounded-lg border border-border bg-app-surface-soft px-3.5 py-2.5 text-xs leading-5 text-muted-foreground"
                data-testid="routine-target-all-ineligible-hint"
              >
                {t(gm.unavailableSectionHint)}
              </p>
            ) : null}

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

            {matchingIneligibleRooms.length > 0 ? (
              <section
                aria-label={t(gm.unavailableSectionTitle, {
                  count: matchingIneligibleRooms.length,
                })}
                data-testid="routine-target-unavailable-section"
              >
                <button
                  aria-controls={unavailableListId}
                  aria-expanded={showUnavailableExpanded}
                  className="mb-1.5 flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="routine-target-unavailable-toggle"
                  data-voice-readonly=""
                  onClick={() =>
                    setUnavailableExpandedOverride(!showUnavailableExpanded)
                  }
                  type="button"
                >
                  <Icon
                    icon={
                      showUnavailableExpanded
                        ? ArrowDown01Icon
                        : ArrowRight01Icon
                    }
                    size={12}
                  />
                  <span>
                    {t(gm.unavailableSectionTitle, {
                      count: matchingIneligibleRooms.length,
                    })}
                  </span>
                </button>
                {showUnavailableExpanded ? (
                  <ul
                    className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-app-surface-soft/50"
                    id={unavailableListId}
                  >
                    {matchingIneligibleRooms.map(
                      ({ room, reason, label, reasonText }) => (
                        <IneligibleTargetRoomRow
                          key={room.id}
                          label={label}
                          reason={reason}
                          reasonText={reasonText}
                          room={room}
                        />
                      ),
                    )}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}

function IneligibleTargetRoomRow({
  label,
  reason,
  reasonText,
  room,
}: {
  readonly label: string;
  readonly reason: RoutineTargetIneligibleReason;
  readonly reasonText: string;
  readonly room: TeamHubRoomListItem;
}) {
  const avatarRoom =
    room.kind === "direct" && room.direct_peer
      ? { ...room, direct_peer: { ...room.direct_peer, display_name: label } }
      : room;

  return (
    <li>
      <div
        aria-disabled="true"
        className="flex w-full cursor-not-allowed items-start gap-3 px-3 py-2.5 text-left opacity-75"
        data-ineligible-reason={reason}
        data-testid={`routine-target-ineligible-${room.id}`}
      >
        <RoutineRoomAvatar room={avatarRoom} />
        <span className="min-w-0 flex-1">
          <span
            className="block truncate text-sm font-medium text-muted-foreground"
            title={label}
          >
            {label}
          </span>
          <span className="mt-0.5 block text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
            {reasonText}
          </span>
        </span>
      </div>
    </li>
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
