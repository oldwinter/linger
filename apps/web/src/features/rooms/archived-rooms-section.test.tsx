import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { helperChatMsg } from "@/features/helpers/chat.messages";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { setLanguage, translate } from "@/i18n/language";

import { ArchivedRoomsSection } from "./archived-rooms-section";
import { roomListMessages } from "./room-list.messages";

const room: TeamHubRoomListItem = {
  id: "room-1",
  tenant_id: "tenant-1",
  kind: "room",
  name: "Launch",
  created_by: {
    id: "owner",
    tenant_id: "tenant-1",
    kind: "human",
    display_name: "Alice",
  },
  created_at: "2026-10-01T08:00:00Z",
  updated_at: "2026-10-01T09:00:00Z",
  archived_at: "2026-10-01T09:00:00Z",
  latest_room_seq: 0,
  read_through_room_seq: 0,
  unread_message_count: 0,
  unread_mention_count: 0,
};
const archivedHelper: TeamHubRoomListItem = {
  ...room,
  id: "room-2",
  kind: "direct",
  name: "Scout chat",
  direct_peer: {
    id: "scout",
    tenant_id: room.tenant_id,
    kind: "agent",
    display_name: "Scout",
  },
  direct_peer_archived: true,
};
const inactiveHelper: TeamHubRoomListItem = {
  ...room,
  id: "room-3",
  kind: "direct",
  name: "Planner",
  direct_peer_active: false,
};

describe("ArchivedRoomsSection", () => {
  it.each(["en", "zh-CN"] as const)(
    "labels and restores each Room and helper by its displayed name in %s",
    async (language) => {
      await setLanguage(language);
      const onRestore = vi.fn();
      render(
        <MemoryRouter>
          <ArchivedRoomsSection
            canRestore={() => true}
            onNavigate={vi.fn()}
            onRestore={onRestore}
            restoring={false}
            rooms={[room, archivedHelper, inactiveHelper]}
            tenantId={room.tenant_id}
          />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByRole("button", { expanded: false }));

      const restoreRoom = translate(roomListMessages.restoreRoomAction);
      const restoreHelper = translate(helperChatMsg.restoreHelperAction);
      for (const [item, action, name] of [
        [room, restoreRoom, "Launch"],
        [archivedHelper, restoreHelper, "Scout"],
        [inactiveHelper, restoreHelper, "Planner"],
      ] as const) {
        const button = screen.getByRole("button", {
          name: `${action} ${name}`,
        });
        expect(button).toHaveAttribute("title", action);
        expect(button).toHaveAttribute("data-voice-risk", "never");
        button.focus();
        expect(button).toHaveFocus();
        fireEvent.click(button);
        expect(onRestore).toHaveBeenCalledExactlyOnceWith(item, name);
        onRestore.mockClear();
      }
    },
  );
});
