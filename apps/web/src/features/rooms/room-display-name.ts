import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

export function roomDisplayName(
  room: TeamHubRoomListItem,
  t: Translate,
): string {
  return room.kind === "direct"
    ? actorDisplayName(room.direct_peer, t) || room.name
    : room.name;
}
