import {
  HashtagIcon,
  MessageAdd01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { meetingsMessages } from "@/features/memory/meetings.messages";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { tenantRoomsQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { documentDetailPath } from "../files/document-detail-routes";

import { documentPageMessages as docM } from "./document-page.messages";
import {
  roomDocumentShare,
  roomDocumentShareIdempotencyKey,
} from "./room-document-share";

/**
 * Sends a Room Document to one Room as one Message carrying its title and
 * link. The picker stays open while the post is in flight and after a refusal,
 * so the person can retry there, then names the Room once it lands.
 */
export function RoomDocumentShareAction({
  document,
  tenantId,
}: {
  document: TeamHubDocument;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const share = roomDocumentShare({
    document,
    url: new URL(
      documentDetailPath({ documentId: document.id, tenantId }),
      window.location.origin,
    ).toString(),
  });
  const [sent, setSent] = useState<{ roomId: string; roomName: string }>();
  const sendInFlightRef = useRef(false);
  const send = useMutation({
    mutationFn: async (room: TeamHubRoomListItem) => {
      const response = await roomMessageSender(client).createMessage({
        attachments: [],
        body: share.text,
        idempotencyKey: roomDocumentShareIdempotencyKey(share.version, room.id),
        mentions: [],
        roomId: room.id,
      });
      if (
        !response ||
        typeof response !== "object" ||
        !response.message ||
        typeof response.message !== "object" ||
        typeof response.message.id !== "string"
      ) {
        throw new Error(t(docM.documentCouldNotBeSent));
      }
      return response.message.id;
    },
    onSettled: () => {
      sendInFlightRef.current = false;
    },
    onSuccess: (_messageId, room) =>
      setSent({ roomId: room.id, roomName: room.name }),
  });

  function handleSelectRoom(room: TeamHubRoomListItem) {
    if (sendInFlightRef.current || send.isPending) return;
    sendInFlightRef.current = true;
    try {
      send.mutate(room);
    } catch (error) {
      sendInFlightRef.current = false;
      throw error;
    }
  }

  const sendableRooms = (
    Array.isArray(rooms.data?.items) ? rooms.data.items : []
  ).filter(
    (room): room is TeamHubRoomListItem =>
      Boolean(
        room && typeof room === "object" && typeof room.id === "string",
      ) && room.kind !== "thread",
  );
  const roomItems: ActionMenuItem[] = rooms.isPending
    ? [{ disabled: true, label: t(meetingsMessages.loadingRooms) }]
    : rooms.error
      ? [{ disabled: true, label: t(meetingsMessages.roomsUnavailable) }]
      : sendableRooms.length
        ? sendableRooms.map((room) => ({
            disabled: send.isPending,
            icon: (
              <Icon
                icon={room.kind === "direct" ? UserIcon : HashtagIcon}
                size={14}
              />
            ),
            keepOpen: true,
            label: typeof room.name === "string" ? room.name : room.id,
            onSelect: () => handleSelectRoom(room),
          }))
        : [{ disabled: true, label: t(meetingsMessages.noRoomsAvailable) }];

  return (
    <>
      {sent ? (
        <span className="text-xs leading-4 text-app-muted" role="status">
          {t(meetingsMessages.sentToRoom, { room: sent.roomName })}
        </span>
      ) : null}
      {send.isError ? (
        <span className="text-xs leading-4 text-app-danger" role="alert">
          {formatSafeUiError(send.error, t(docM.documentCouldNotBeSent))}
        </span>
      ) : null}
      {/* A landed Message remounts the menu closed; a refusal leaves it open
          on the Room that can be tried again. */}
      <ActionMenu
        buttonClassName={buttonClassName({
          size: "compactIcon",
          tone: "ghost",
        })}
        data-voice-risk="never"
        items={roomItems}
        key={sent ? `sent:${sent.roomId}` : "unsent"}
        label={t(meetingsMessages.sendToRoom)}
        placement="bottom-end"
        trigger={<Icon icon={MessageAdd01Icon} size={16} />}
      />
    </>
  );
}
