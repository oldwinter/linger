import { HashtagIcon, UserIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { wikiTimelineMessages } from "@/features/memory/wiki-timeline.messages";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { tenantRoomsQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  introductionIdempotencyKey,
  introductionMessage,
} from "./introduce-in-room";
import { wikiMessages as wikiM } from "./wiki.messages";

/**
 * Posts the introduction into a Room as one message. The introduction page
 * still does not open that Room or leave a draft there.
 */
export function IntroduceInRoom({
  paragraphs,
  tenantId,
}: {
  paragraphs: readonly string[];
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const text = introductionMessage(paragraphs);
  const [sent, setSent] = useState<{ roomId: string; roomName: string }>();
  const send = useMutation({
    mutationFn: async (room: TeamHubRoomListItem) => {
      const { message } = await roomMessageSender(client).createMessage({
        attachments: [],
        body: text,
        idempotencyKey: introductionIdempotencyKey(room.id, text),
        mentions: [],
        roomId: room.id,
      });
      return message.id;
    },
    onSuccess: (_messageId, room) =>
      setSent({
        roomId: room.id,
        roomName: room.direct_peer?.display_name ?? room.name,
      }),
  });
  const roomItems = Array.isArray(rooms.data?.items) ? rooms.data.items : [];
  const sendable = roomItems.filter(
    (room) =>
      Boolean(room) &&
      room.kind !== "thread" &&
      !room.archived_at &&
      room.participation !== "left",
  );
  const items: ActionMenuItem[] = rooms.isPending
    ? [{ disabled: true, label: t(wikiTimelineMessages.loadingRooms) }]
    : rooms.error
      ? [{ disabled: true, label: t(wikiTimelineMessages.roomsUnavailable) }]
      : sendable.length
        ? sendable.map((room) => ({
            disabled: send.isPending,
            icon: (
              <Icon
                icon={room.kind === "direct" ? UserIcon : HashtagIcon}
                size={14}
              />
            ),
            keepOpen: true,
            label: room.direct_peer?.display_name ?? room.name,
            onSelect: () => send.mutate(room),
          }))
        : [{ disabled: true, label: t(wikiTimelineMessages.noRoomsAvailable) }];

  return (
    <div className="flex flex-wrap items-center gap-3">
      {sent ? (
        <span className="text-sm text-muted-foreground" role="status">
          {t(wikiM.introducedInRoom, { room: sent.roomName })}
        </span>
      ) : null}
      {send.isError ? (
        <span className="text-sm text-destructive" role="alert">
          {send.error.message || t(wikiM.couldNotIntroduceYou)}
        </span>
      ) : null}
      <ActionMenu
        buttonClassName={buttonClassName({
          size: "default",
          tone: "secondary",
        })}
        items={items}
        key={sent ? `sent:${sent.roomId}` : "unsent"}
        label={t(wikiM.introduceInRoom)}
        placement="bottom-start"
        trigger={t(wikiM.introduceInRoom)}
      />
    </div>
  );
}
