import { lazy, Suspense } from "react";

import type { CrewOrganizerOpenIntent } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { CrewProactiveCard } from "./crew-proactive-card";

const LazyCrewOrganizerDialog = lazy(async () => ({
  default: (await import("./crew-organizer-dialog")).CrewOrganizerDialog,
}));

export type CrewShellHostProps =
  | {
      readonly accountId: string;
      readonly anotherMeActorId?: string;
      readonly anotherMeRoomId?: string;
      readonly intent: CrewOrganizerOpenIntent;
      readonly mode: "dialog";
      readonly onClose: () => void;
      readonly rooms: readonly TeamHubRoomListItem[];
      readonly tenantId: string;
    }
  | {
      readonly accountId: string;
      readonly activeRoom?: TeamHubRoomListItem;
      readonly anotherMeRoomId?: string;
      readonly busy: boolean;
      readonly mode: "proactive";
      readonly onOpenOrganizer: (intent: CrewOrganizerOpenIntent) => void;
      readonly tenantId: string;
    };

/**
 * Single lazy shell entrypoint for Crew UI so `room-shell.tsx` adds only one
 * dynamic import stub to the Room Chat static JavaScript closure while keeping
 * `CrewOrganizerDialog` split into its own chunk until opened.
 */
export default function CrewShellHost(props: CrewShellHostProps) {
  if (props.mode === "dialog") {
    const anotherMeName =
      props.rooms.find((room) => room.id === props.anotherMeRoomId)?.direct_peer
        ?.display_name ?? "Another Me";
    return (
      <Suspense fallback={null}>
        <LazyCrewOrganizerDialog
          accountId={props.accountId}
          anotherMeActorId={props.anotherMeActorId}
          anotherMeName={anotherMeName}
          intent={props.intent}
          key={`${props.accountId}:${props.tenantId}:${props.intent.suggestionId ?? "manual"}`}
          onClose={props.onClose}
          tenantId={props.tenantId}
        />
      </Suspense>
    );
  }

  return (
    <CrewProactiveCard
      accountId={props.accountId}
      activeRoomId={props.activeRoom?.id}
      anotherMeRoomId={props.anotherMeRoomId}
      busy={props.busy}
      isChannel={Boolean(props.activeRoom?.channel)}
      isDirectRoom={props.activeRoom?.kind === "direct"}
      isSideChat={false}
      onOpenOrganizer={props.onOpenOrganizer}
      tenantId={props.tenantId}
    />
  );
}
