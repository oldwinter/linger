import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { pickLandingRoom, readLastRoom } from "../last-room";
import { roomChatPath } from "../room-routes";
import type { AdvancedTool } from "./discovery";
import type { useInterfacePreferences } from "./use-interface-preferences";

export function useInterfaceReturnToChat(options: {
  readonly accountId: string;
  readonly anotherMeRoomId: string | undefined;
  readonly inChat: boolean;
  readonly preferences: ReturnType<typeof useInterfacePreferences>;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const { accountId, anotherMeRoomId, inChat, preferences, rooms, tenantId } =
    options;
  const location = useLocation();
  const navigate = useNavigate();
  const lastChatPathRef = useRef<string | null>(null);
  const prePreviewPathRef = useRef<string | null>(null);

  useEffect(() => {
    if (inChat) {
      lastChatPathRef.current = location.pathname + location.search;
    }
  }, [inChat, location.pathname, location.search]);

  const fallbackChatPath = useMemo(() => {
    const landingRoomId = pickLandingRoom(
      rooms.map((room) => room.id),
      anotherMeRoomId,
      readLastRoom(accountId, tenantId),
    );
    if (landingRoomId) {
      return roomChatPath(tenantId, landingRoomId);
    }
    return `/t/${encodeURIComponent(tenantId)}/rooms`;
  }, [accountId, anotherMeRoomId, rooms, tenantId]);

  const exploreWorkspace = useCallback(
    (tool?: AdvancedTool) => {
      if (!preferences.preview) {
        prePreviewPathRef.current = inChat
          ? location.pathname + location.search
          : lastChatPathRef.current;
      }
      preferences.explore(tool);
    },
    [inChat, location.pathname, location.search, preferences],
  );

  const returnToChat = useCallback(() => {
    preferences.returnToChat();
    const target =
      prePreviewPathRef.current ?? lastChatPathRef.current ?? fallbackChatPath;
    prePreviewPathRef.current = null;
    if (!inChat && target) {
      void navigate(target);
    }
  }, [fallbackChatPath, inChat, navigate, preferences]);

  return { exploreWorkspace, returnToChat };
}
