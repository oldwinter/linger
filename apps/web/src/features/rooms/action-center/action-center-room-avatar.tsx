import "@/app/library-surface.css";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { ActorAvatar } from "../members/actor-avatar";
import { RoomAvatar } from "../members/room-avatar";
import { spokenRoomFace } from "../members/room-spoken-face";

export function DrawerRoomAvatar({ room }: { room: TeamHubRoomListItem }) {
  if (room.kind === "direct" && room.direct_peer) {
    return (
      <ActorAvatar
        actorId={room.direct_peer.id}
        kind={room.direct_peer.kind}
        name={room.direct_peer.display_name}
        size="nav"
      />
    );
  }
  return (
    <RoomAvatar
      members={spokenRoomFace(
        room.member_preview ?? [],
        room.latest_message?.author,
      )}
    />
  );
}

export function roomDisplayName(room: TeamHubRoomListItem): string {
  return room.kind === "direct" && room.direct_peer
    ? room.direct_peer.display_name
    : room.name;
}
