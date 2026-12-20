import { createPath, useLocation, useNavigate } from "react-router";

import { roomChatPath } from "./room-routes";
import { createSourceJumpState } from "./source-jump";

export function useOpenRoomMessage(tenantId: string) {
  const location = useLocation();
  const navigate = useNavigate();
  return (messageId: string, roomId: string) => {
    const targetPath = `${roomChatPath(tenantId, roomId)}?message=${encodeURIComponent(messageId)}`;
    void navigate(targetPath, {
      replace: createPath(location) === targetPath,
      state: createSourceJumpState(),
    });
  };
}
