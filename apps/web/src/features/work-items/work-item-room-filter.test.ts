import { beforeEach, describe, expect, it } from "vitest";

import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";

import {
  createWorkItemRoomFilterModel,
  NO_SOURCE_ROOM_FILTER,
  workItemRoomDisplayName,
} from "./work-item-room-filter";

beforeEach(() => resetLanguageForTest());

describe("Work Item Room filter model", () => {
  it("builds stable options from every Work Item origin", () => {
    const items = [
      workItem("visible", "room-all"),
      workItem("private-b", "room-private-b"),
      workItem("private-a", "room-private-a"),
      workItem("no-source"),
      workItem("private-a-duplicate", "room-private-a"),
    ];

    const model = createWorkItemRoomFilterModel(
      [{ id: "room-all", name: "all" }],
      items,
    );

    expect(model.options).toEqual([
      { id: "room-all", label: "#all" },
      {
        id: "room-private-a",
        label: "Unknown room (room-private-a)",
      },
      {
        id: "room-private-b",
        label: "Unknown room (room-private-b)",
      },
      { id: NO_SOURCE_ROOM_FILTER, label: "No source room" },
    ]);
  });

  it("uses the same authority for filtering and card labels", () => {
    const visible = workItem("visible", "room-all");
    const hidden = workItem("private", "room-private");
    const withoutSource = workItem("no-source");
    const model = createWorkItemRoomFilterModel(
      [{ id: "room-all", name: "all" }],
      [visible, hidden, withoutSource],
    );

    expect(model.matches(visible, "room-all")).toBe(true);
    expect(model.matches(hidden, "room-all")).toBe(false);
    expect(model.matches(withoutSource, NO_SOURCE_ROOM_FILTER)).toBe(true);
    expect(model.originLabel(visible)).toBe("#all");
    expect(model.originLabel(hidden)).toBe("Unknown room (room-private)");
    expect(model.originLabel(withoutSource)).toBe("No source room");
  });

  it("localizes built-in Room names and channel defaults in English", () => {
    const t = translate;
    expect(
      workItemRoomDisplayName(
        {
          id: "room-another-me",
          name: "Chat",
          direct_peer: {
            display_name: "Linger",
            id: "actor-linger",
            kind: "agent",
            tenant_id: "tenant-1",
          },
        },
        t,
        { anotherMe: { roomId: "room-another-me" } },
      ),
    ).toBe("Linger");
    expect(workItemRoomDisplayName({ id: "agent", name: "New Agent" }, t)).toBe(
      "New Agent",
    );
    expect(
      workItemRoomDisplayName(
        { id: "wechat", name: "WeChat", channel: "wechat" },
        t,
      ),
    ).toBe("WeChat");
    expect(
      workItemRoomDisplayName(
        { id: "feishu", name: "Feishu / Lark", channel: "feishu" },
        t,
      ),
    ).toBe("Feishu");
    expect(workItemRoomDisplayName({ id: "custom", name: "My Room" }, t)).toBe(
      "My Room",
    );
  });

  it("uses the localized built-in names in Chinese", async () => {
    await setLanguage("zh-CN");
    const model = createWorkItemRoomFilterModel(
      [
        { id: "agent", name: "New Agent" },
        { id: "wechat", name: "WeChat", channel: "wechat" },
      ],
      [workItem("agent-item", "agent"), workItem("wechat-item", "wechat")],
    );
    expect(model.options).toEqual([
      { id: "wechat", label: "#\u5fae\u4fe1" },
      { id: "agent", label: "#\u65b0 Agent" },
    ]);
  });

  it("falls back to Another Me when its Room has no display actor", () => {
    expect(
      workItemRoomDisplayName(
        { id: "room-another-me", name: "Chat" },
        undefined,
        { anotherMe: { roomId: "room-another-me" } },
      ),
    ).toBe("Another Me");
  });

  it("keeps renamed channel Rooms and localizes Feishu defaults", async () => {
    await setLanguage("zh-CN");
    const t = translate;
    expect(
      workItemRoomDisplayName(
        { id: "renamed", name: "Support inbox", channel: "wechat" },
        t,
      ),
    ).toBe("Support inbox");
    expect(
      workItemRoomDisplayName(
        { id: "feishu", name: "Feishu / Lark", channel: "feishu" },
        t,
      ),
    ).toBe("\u98de\u4e66");
  });

  it("localizes direct peers and falls back through blank names", async () => {
    await setLanguage("zh-CN");
    const t = translate;
    expect(
      workItemRoomDisplayName(
        {
          id: "default-agent",
          name: "Chat",
          direct_peer: {
            display_name: "New Agent",
            id: "agent",
            kind: "agent",
            tenant_id: "tenant-1",
          },
        },
        t,
      ),
    ).toBe("\u65b0 Agent");
    expect(
      workItemRoomDisplayName(
        {
          id: "custom-agent",
          name: "Custom agent Room",
          direct_peer: {
            display_name: "  Custom Agent  ",
            id: "agent",
            kind: "agent",
            tenant_id: "tenant-1",
          },
        },
        t,
      ),
    ).toBe("Custom Agent");
    expect(
      workItemRoomDisplayName(
        {
          id: "blank-peer",
          name: "New Agent",
          direct_peer: {
            display_name: "   ",
            id: "agent",
            kind: "agent",
            tenant_id: "tenant-1",
          },
        },
        t,
      ),
    ).toBe("\u65b0 Agent");
    expect(workItemRoomDisplayName({ id: "empty", name: "   " }, t)).toBe("");
    expect(workItemRoomDisplayName({ id: "null", name: null }, t)).toBe("");
  });
});

function workItem(id: string, originRoomId?: string): TeamHubWorkItem {
  const actor = {
    display_name: "Alice",
    id: "actor-alice",
    kind: "human" as const,
    tenant_id: "tenant-1",
  };
  return {
    assignees: [],
    created_at: "2026-07-30T00:00:00Z",
    created_by: actor,
    description: "Test Work Item",
    explicit_access_grants: [],
    id,
    kind: "issue",
    number: 1,
    ...(originRoomId ? { origin_room_id: originRoomId } : {}),
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-1",
    title: id,
    updated_at: "2026-07-30T00:00:00Z",
    updated_by: actor,
    version: 1,
  };
}
