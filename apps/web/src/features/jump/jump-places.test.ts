import { describe, expect, it } from "vitest";

import type {
  TeamHubMemoryEntry,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { loadTranslation } from "@/i18n/language";

import { buildJumpPlaces, filterJumpPlaces } from "./jump-places";

function room(
  id: string,
  name: string,
  kind: TeamHubRoomListItem["kind"] = "room",
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-01T00:00:00Z",
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind,
    latest_room_seq: 1,
    name,
    read_through_room_seq: 1,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-01T00:00:00Z",
    ...(kind === "direct"
      ? {
          direct_peer: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent" as const,
            tenant_id: "tenant-northstar",
          },
        }
      : {}),
  };
}

function meeting(id: string, path: string): TeamHubMemoryEntry {
  return {
    content: "",
    id,
    kind: "meeting",
    meeting: {
      capture_id: `capture-${id}`,
      recording_document_id: "audio",
      recording_filename: "launch.m4a",
      recording_version_id: "audio-v1",
      started_at: "2026-11-12T09:00:00Z",
      summary_ready: true,
      transcript_document_id: "transcript",
      transcript_version_id: "transcript-v1",
    },
    path,
    summary: "",
    title: path,
    updated_at: "2026-11-12T09:00:00Z",
  };
}

describe("jump places", () => {
  const places = buildJumpPlaces({
    anotherMeRoomId: "room-another-me",
    meetings: [
      meeting("meeting-early", "Meetings/2026/11/10/Meeting 09-00-00"),
      meeting("meeting-late", "Meetings/2026/11/12/Meeting 15-30-00"),
    ],
    rooms: [
      room("room-thread", "A thread", "thread"),
      room("room-codex", "Chat", "direct"),
      room("room-another-me", "Chat", "direct"),
      room("room-product", "product-v0"),
    ],
    tenantId: "tenant northstar",
  });

  it("lists places you can open and leaves threads out", () => {
    expect(places.map((place) => place.title)).toEqual([
      "Another Me",
      "Codex",
      "product-v0",
      "Nov 12, 15:30",
      "Nov 10, 09:00",
      "Tasks",
      "Automations",
      "Library",
      "Moments",
      "Ideas",
      "Goals",
      "Meetings",
      "Wiki",
      "Projects",
      "Topics",
      "People",
      "Companies",
      "ADRs",
      "Runbooks",
      "Idea notes",
      "Bot FM & Briefing",
      "World Radio",
      "Live Studio",
      "Connectors",
      "Messages",
      "Settings",
      "Data & Migration",
      "Computers",
      "Resources & Processes",
      "Models",
      "Local Mirror & Recovery",
    ]);
    expect(places.some((place) => place.title === "A thread")).toBe(false);
    expect(places.find((place) => place.title === "Tasks")?.path).toBe(
      "/t/tenant%20northstar/dashboard",
    );
    expect(places.find((place) => place.title === "Automations")?.path).toBe(
      "/t/tenant%20northstar/automations",
    );
    expect(places.find((place) => place.title === "Library")?.path).toBe(
      "/t/tenant%20northstar/library",
    );
    expect(places.find((place) => place.title === "Moments")?.path).toBe(
      "/t/tenant%20northstar/moments",
    );
    expect(places.find((place) => place.title === "Ideas")?.path).toBe(
      "/t/tenant%20northstar/ideas",
    );
    expect(places.find((place) => place.title === "Goals")?.path).toBe(
      "/t/tenant%20northstar/goals",
    );
    expect(
      places.find((place) => place.title === "Bot FM & Briefing")?.path,
    ).toBe("/t/tenant%20northstar/briefing");
    expect(places.find((place) => place.title === "Live Studio")?.path).toBe(
      "/t/tenant%20northstar/studio",
    );
    expect(places.find((place) => place.title === "Meetings")?.detail).toBe(
      "Recordings & transcripts",
    );
    expect(places.find((place) => place.title === "Wiki")?.detail).toBe(
      "Personal knowledge",
    );
    expect(places.find((place) => place.title === "Connectors")?.detail).toBe(
      "External integrations",
    );
    expect(places.find((place) => place.title === "Settings")?.path).toBe(
      "/t/tenant%20northstar/settings/general",
    );
    expect(places.find((place) => place.title === "Computers")?.path).toBe(
      "/t/tenant%20northstar/settings/computers",
    );
    expect(places.find((place) => place.title === "Models")?.path).toBe(
      "/t/tenant%20northstar/settings/models",
    );
    expect(
      places.find((place) => place.title === "Nov 12, 15:30")?.detail,
    ).toBe("launch.m4a");
  });

  it("narrows by the words in the title, detail, or keywords including Chinese queries", () => {
    expect(
      filterJumpPlaces(places, "launch").map((place) => place.title),
    ).toEqual(["Nov 12, 15:30", "Nov 10, 09:00"]);
    expect(
      filterJumpPlaces(places, "  PEOPLE ").map((place) => place.title),
    ).toEqual(["People"]);
    expect(
      filterJumpPlaces(places, "apps").map((place) => place.title),
    ).toEqual(["Connectors"]);
    expect(
      filterJumpPlaces(places, "byok").map((place) => place.title),
    ).toEqual(["Models"]);
    expect(
      filterJumpPlaces(places, "\u4efb\u52a1").map((place) => place.title),
    ).toEqual(["Tasks"]);
    expect(
      filterJumpPlaces(places, "\u81ea\u52a8\u5316").map(
        (place) => place.title,
      ),
    ).toEqual(["Automations"]);
    expect(
      filterJumpPlaces(places, "routines").map((place) => place.title),
    ).toEqual(["Automations"]);
    expect(
      filterJumpPlaces(places, "\u76ee\u6807").map((place) => place.title),
    ).toEqual(["Goals"]);
    expect(
      filterJumpPlaces(places, "\u70b9\u5b50").map((place) => place.title),
    ).toEqual(["Ideas"]);
    expect(
      filterJumpPlaces(places, "\u52a8\u6001").map((place) => place.title),
    ).toEqual(["Moments"]);
    expect(
      filterJumpPlaces(places, "\u5de5\u4f5c\u5ba4").map(
        (place) => place.title,
      ),
    ).toEqual(["Live Studio"]);
    expect(
      filterJumpPlaces(places, "\u7b80\u62a5").map((place) => place.title),
    ).toEqual(["Bot FM & Briefing"]);
    expect(
      filterJumpPlaces(places, "\u8bb0\u5fc6").map((place) => place.title),
    ).toEqual(["Wiki"]);
    expect(
      filterJumpPlaces(places, "\u8bbe\u7f6e").map((place) => place.title),
    ).toContain("Settings");
    expect(filterJumpPlaces(places, "no such place")).toEqual([]);
  });

  it("handles Go room.name: null and direct_peer: null without throwing localeCompare (#1401)", () => {
    const places = buildJumpPlaces({
      meetings: [],
      rooms: [
        null as never,
        {
          direct_peer: null as never,
          id: "room-null-name",
          kind: "group",
          name: null as never,
        } as never,
        {
          direct_peer: null as never,
          id: "room-beta",
          kind: "group",
          name: "Beta Room",
        } as never,
      ],
      tenantId: "tenant-1",
    });

    const roomIds = places
      .filter((place) => place.id.startsWith("room-"))
      .map((place) => place.id);
    expect(roomIds).toEqual(["room-room-null-name", "room-room-beta"]);
  });

  it("filters archived Rooms and archived direct peers out of /jump (#1504)", () => {
    const places = buildJumpPlaces({
      meetings: [],
      rooms: [
        room("room-active", "Active Project"),
        {
          ...room("room-archived", "[Old] Archived Helper"),
          archived_at: "2026-12-01T00:00:00Z",
        },
        {
          ...room("room-archived-peer", "Chat", "direct"),
          direct_peer_archived: true,
        },
      ],
      tenantId: "tenant-1",
    });

    const roomIds = places
      .filter((place) => place.id.startsWith("room-"))
      .map((place) => place.id);
    expect(roomIds).toEqual(["room-room-active"]);
  });

  it("localizes built-in channel and agent names while retaining English search aliases", async () => {
    const { t } = await loadTranslation("zh-CN");
    const localizedPlaces = buildJumpPlaces({
      meetings: [],
      rooms: [
        { ...room("room-wechat", "WeChat"), channel: "wechat" },
        { ...room("room-feishu", "Feishu / Lark"), channel: "feishu" },
        {
          ...room("room-new-agent", "Chat", "direct"),
          direct_peer: {
            display_name: "New Agent",
            id: "actor-agent-peer",
            kind: "agent" as const,
            tenant_id: "tenant-northstar",
          },
        },
        {
          ...room("room-human", "Chat", "direct"),
          direct_peer: {
            display_name: "New Agent",
            id: "actor-human-peer",
            kind: "human" as const,
            tenant_id: "tenant-northstar",
          },
        },
        {
          ...room("room-renamed", "Team inbox"),
          channel: "wechat",
        },
      ],
      t,
      tenantId: "tenant-1",
    });
    const roomPlace = (id: string) =>
      localizedPlaces.find((place) => place.id === `room-${id}`)!;
    expect(roomPlace("room-wechat").title).toBe("\u5fae\u4fe1");
    expect(roomPlace("room-wechat").keywords).toContain("WeChat");
    expect(roomPlace("room-feishu").title).toBe("\u98de\u4e66");
    expect(roomPlace("room-feishu").keywords).toContain("Feishu / Lark");
    expect(roomPlace("room-new-agent").title).toBe("\u65b0 Agent");
    expect(roomPlace("room-new-agent").keywords).toContain("New Agent");
    expect(roomPlace("room-human").title).toBe("New Agent");
    expect(roomPlace("room-human").keywords).toBeUndefined();
    expect(roomPlace("room-renamed").title).toBe("Team inbox");
    expect(roomPlace("room-renamed").keywords).toBeUndefined();
    expect(
      filterJumpPlaces(localizedPlaces, "\u5fae\u4fe1").map((p) => p.title),
    ).toEqual(["\u5fae\u4fe1"]);
    expect(
      filterJumpPlaces(localizedPlaces, "WeChat").map((p) => p.title),
    ).toEqual(["\u5fae\u4fe1"]);
    expect(
      filterJumpPlaces(localizedPlaces, "New Agent").map((p) => p.title),
    ).toEqual(["New Agent", "\u65b0 Agent"]);
    expect(
      filterJumpPlaces(localizedPlaces, "\u65b0 Agent").map((p) => p.title),
    ).toEqual(["\u65b0 Agent"]);
  });

  it("prioritizes channel provider over direct_peer so WeChat/Feishu rooms never render duplicate Another Me rows (S1-06)", async () => {
    const { t } = await loadTranslation("zh-CN");
    const anotherMePeer = {
      display_name: "Another Me",
      id: "actor-another-me",
      kind: "agent" as const,
      tenant_id: "tenant-northstar",
    };
    const channelPlaces = buildJumpPlaces({
      anotherMeRoomId: "room-another-me",
      meetings: [],
      rooms: [
        {
          ...room("room-another-me", "Another Me", "direct"),
          direct_peer: anotherMePeer,
        },
        {
          ...room("room-wechat-direct", "WeChat", "direct"),
          channel: "wechat",
          direct_peer: anotherMePeer,
        },
        {
          ...room("room-feishu-direct", "Feishu / Lark", "direct"),
          channel: "feishu",
          direct_peer: anotherMePeer,
        },
      ],
      t,
      tenantId: "tenant-1",
    });

    const roomTitles = channelPlaces
      .filter((place) => place.id.startsWith("room-"))
      .map((place) => place.title);
    expect(roomTitles.filter((title) => title === "Another Me")).toHaveLength(
      1,
    );
    expect(roomTitles).toContain("\u5fae\u4fe1");
    expect(roomTitles).toContain("\u98de\u4e66");
  });
});
