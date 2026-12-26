import {
  channelDisplayName,
  normalizeChannelProvider,
} from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import {
  actorDisplayName,
  agentDisplayName,
} from "@/features/teamhub/starter-agent-text";
import { type Translate, translate } from "@/i18n/language";
import { sourceTranslation } from "@/i18n/language";

import { workItemsMessages as m } from "./work-items.messages";

export const NO_SOURCE_ROOM_FILTER = "!no-source";

export interface WorkItemRoomOption {
  readonly id: string;
  readonly label: string;
}

type WorkItemRoom = Pick<TeamHubRoomListItem, "id" | "name"> &
  Partial<Pick<TeamHubRoomListItem, "channel" | "direct_peer">>;

export interface WorkItemRoomDisplayOptions {
  readonly anotherMe?: {
    readonly actor?: { readonly display_name?: string };
    readonly displayName?: string;
    readonly roomId?: string;
    readonly room_id?: string;
  };
  readonly anotherMeRoomId?: string;
}

function anotherMeRoomDisplayName(
  room: WorkItemRoom,
  options: WorkItemRoomDisplayOptions | undefined,
  t: Translate,
): string | undefined {
  const anotherMeRoomId =
    options?.anotherMe?.roomId ??
    options?.anotherMe?.room_id ??
    options?.anotherMeRoomId;
  if (!anotherMeRoomId || room.id !== anotherMeRoomId) return undefined;
  const configuredName =
    options?.anotherMe?.displayName ?? options?.anotherMe?.actor?.display_name;
  if (configuredName?.trim()) return configuredName.trim();
  if (room.direct_peer) {
    const peerName = actorDisplayName(room.direct_peer, t).trim();
    if (peerName) return peerName;
  }
  return "Another Me";
}

/** Returns the localized label used for a Work Item's source Room. */
export function workItemRoomDisplayName(
  room: WorkItemRoom,
  t: Translate = translate,
  options?: WorkItemRoomDisplayOptions,
): string {
  const anotherMeName = anotherMeRoomDisplayName(room, options, t);
  if (anotherMeName) return anotherMeName;

  if (room.direct_peer) return actorDisplayName(room.direct_peer, t);

  const name = typeof room.name === "string" ? room.name.trim() : "";
  const provider = normalizeChannelProvider(room.channel);
  if (provider) {
    const sourceName = channelDisplayName(provider, sourceTranslation.t);
    if (
      !name ||
      name === sourceName ||
      (provider === "feishu" && name === "Feishu / Lark")
    ) {
      return channelDisplayName(provider, t);
    }
  }
  return agentDisplayName(name, t);
}

export function createWorkItemRoomFilterModel(
  visibleRooms: readonly WorkItemRoom[],
  items: TeamHubWorkItem[],
  t: Translate = translate,
  options?: WorkItemRoomDisplayOptions,
) {
  const unknownRoomLabel = (id: string) => t(m.unknownRoom, { id });
  const roomNames = new Map(
    visibleRooms.map((room) => [
      room.id,
      workItemRoomDisplayName(room, t, options),
    ]),
  );
  const originRoomIds = [
    ...new Set(
      items.flatMap((item) =>
        item.origin_room_id ? [item.origin_room_id] : [],
      ),
    ),
  ];
  const knownOptions: Array<{ id: string; label: string }> = [];
  const unknownOptions: Array<{ id: string; label: string }> = [];
  for (const roomId of originRoomIds) {
    const name = roomNames.get(roomId);
    (name ? knownOptions : unknownOptions).push({
      id: roomId,
      label: name ? `#${name}` : unknownRoomLabel(roomId),
    });
  }
  knownOptions.sort(compareFilterOptions);
  unknownOptions.sort(compareFilterOptions);

  return {
    matches(item: TeamHubWorkItem, filter: string) {
      if (!filter) return true;
      if (filter === NO_SOURCE_ROOM_FILTER) return !item.origin_room_id;
      return item.origin_room_id === filter;
    },
    options: [
      ...knownOptions,
      ...unknownOptions,
      ...(items.some((item) => !item.origin_room_id)
        ? [{ id: NO_SOURCE_ROOM_FILTER, label: t(m.noSourceRoom) }]
        : []),
    ],
    originLabel(item: TeamHubWorkItem) {
      if (!item.origin_room_id) return t(m.noSourceRoom);
      const name = roomNames.get(item.origin_room_id);
      return name ? `#${name}` : unknownRoomLabel(item.origin_room_id);
    },
  };
}

function compareFilterOptions(
  left: { id: string; label: string },
  right: { id: string; label: string },
) {
  return (
    left.label.localeCompare(right.label) || left.id.localeCompare(right.id)
  );
}
