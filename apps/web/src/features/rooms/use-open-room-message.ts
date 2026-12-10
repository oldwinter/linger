import { useNavigate } from "react-router";

import { roomChatPath } from "./room-routes";

export function useOpenRoomMessage(tenantId: string) {
  const navigate = useNavigate();
  return (messageId: string, roomId: string) => {
    void navigate(
      `${roomChatPath(tenantId, roomId)}?message=${encodeURIComponent(messageId)}`,
    );
  };
}
