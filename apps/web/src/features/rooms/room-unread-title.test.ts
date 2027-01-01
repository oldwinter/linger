// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  composeWindowTitle,
  resolveShellPageTitle,
  roomWindowTitle,
  unreadTitleLabel,
  useRoomWindowTitle,
} from "./room-unread-title";

const originalTitle = document.title;

beforeEach(() => {
  document.title = "Linger";
});

afterEach(() => {
  resetLanguageForTest();
  document.title = originalTitle;
});

describe("unread title label", () => {
  it("leaves the title alone when nothing is unread", () => {
    expect(unreadTitleLabel([room()])).toBeNull();
    expect(roomWindowTitle("Jenny's space", [room()])).toBe("Jenny's space");
  });

  it("counts unread Messages", () => {
    expect(
      unreadTitleLabel([
        room({ id: "room-a", unread_message_count: 2 }),
        room({ id: "room-b", unread_message_count: 1 }),
      ]),
    ).toBe("(3)");
  });

  it("counts unread mentions a Room reports without their Messages", () => {
    expect(unreadTitleLabel([room({ unread_mention_count: 2 })])).toBe("(2)");
  });

  it("does not count a mention twice when its Room counts the Message", () => {
    expect(
      unreadTitleLabel([
        room({ unread_mention_count: 2, unread_message_count: 5 }),
      ]),
    ).toBe("(5)");
    expect(
      roomWindowTitle("Jenny's space", [
        room({ unread_mention_count: 2, unread_message_count: 5 }),
      ]),
    ).toBe("(5) Jenny's space");
  });

  it("bounds a large count", () => {
    expect(unreadTitleLabel([room({ unread_message_count: 150 })])).toBe(
      "(99+)",
    );
  });

  it("leaves Threads to the parent Room's count", () => {
    expect(
      unreadTitleLabel([
        room({ id: "room-thread", kind: "thread", unread_message_count: 4 }),
      ]),
    ).toBeNull();
  });
});

describe("route-aware window title resolution", () => {
  const sampleRooms: TeamHubRoomListItem[] = [
    room({ id: "room-all", name: "all" }),
    room({
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      id: "room-dm-codex",
      kind: "direct",
      name: "dm-codex",
    }),
  ];

  it("uses the localized starter Agent name in the active chat title", async () => {
    await setLanguage("zh-CN");
    const direct = room({
      kind: "direct",
      direct_peer: {
        display_name: "New Agent",
        id: "actor-new",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
    });
    expect(
      resolveShellPageTitle({
        pathname: `/t/tenant-northstar/rooms/${direct.id}/chat`,
        rooms: [direct],
        t: translate,
      }),
    ).toBe(zhCN.starterAgent.newAgentName);
  });

  it("resolves active group and direct Room names and falls back while loading", () => {
    expect(
      resolveShellPageTitle({
        activeRoomId: "room-all",
        pathname: "/t/tenant-northstar/rooms/room-all/chat",
        rooms: sampleRooms,
        t: translate,
      }),
    ).toBe("all");
    expect(
      resolveShellPageTitle({
        activeRoomId: "room-dm-codex",
        pathname: "/t/tenant-northstar/rooms/room-dm-codex/chat",
        rooms: sampleRooms,
        t: translate,
      }),
    ).toBe("Codex");
    expect(
      resolveShellPageTitle({
        activeRoomId: "room-unknown",
        pathname: "/t/tenant-northstar/rooms/room-unknown/chat",
        rooms: undefined,
        t: translate,
      }),
    ).toBe("Messages");
    expect(
      resolveShellPageTitle({
        pathname: "/t/tenant-northstar/rooms",
        rooms: sampleRooms,
        t: translate,
      }),
    ).toBe("Messages");
    expect(
      resolveShellPageTitle({
        activeRoomId: "catch-up",
        pathname: "/t/tenant-northstar/rooms/catch-up",
        rooms: sampleRooms,
        t: translate,
      }),
    ).toBe("Catch up");
  });

  it.each([
    ["/t/tenant-northstar/agents/agent-1/can-do", "Skills & capabilities"],
    ["/t/tenant-northstar/library", "Library"],
    ["/t/tenant-northstar/library/life-alchemy", "Library"],
    ["/t/tenant-northstar/library/wiki", "Wiki"],
    ["/t/tenant-northstar/library/wiki/projects", "Wiki"],
    ["/t/tenant-northstar/wiki-preview", "Wiki"],
    ["/t/tenant-northstar/documents/doc-1", "Document"],
    ["/t/tenant-northstar/moments", "Moments"],
    ["/t/tenant-northstar/ideas", "Ideas"],
    ["/t/tenant-northstar/goals", "Goals"],
    ["/t/tenant-northstar/dashboard", "Tasks"],
    ["/t/tenant-northstar/dashboard/wi-1", "Tasks"],
    ["/t/tenant-northstar/automations", "Automations"],
    ["/t/tenant-northstar/routines", "Automations"],
    ["/t/tenant-northstar/apps", "Connectors"],
    ["/t/tenant-northstar/settings/general", "Settings"],
    ["/t/tenant-northstar/briefing", "Bot FM & Briefing"],
    ["/t/tenant-northstar/radio", "World Radio"],
    ["/t/tenant-northstar/studio", "Live Studio"],
    ["/t/tenant-northstar/evolution", "Evolution Atlas"],
    ["/t/tenant-northstar/wrapped", "LingerX Wrapped"],
    ["/t/tenant-northstar", null],
  ])("maps %s to %s", (pathname, expected) => {
    expect(
      resolveShellPageTitle({ pathname, rooms: sampleRooms, t: translate }),
    ).toBe(expected);
  });

  it("shows localized Evolution Atlas and Wrapped titles alongside the workspace (#1745)", async () => {
    await setLanguage("zh-CN");
    const evolutionTitle = resolveShellPageTitle({
      pathname: "/t/tenant-northstar/evolution",
      t: translate,
    });
    const wrappedTitle = resolveShellPageTitle({
      pathname: "/t/tenant-northstar/wrapped",
      t: translate,
    });

    const { rerender } = renderHook(
      ({ pageTitle }: { pageTitle: string | null }) =>
        useRoomWindowTitle({ baseTitle: "Northstar", pageTitle, rooms: [] }),
      { initialProps: { pageTitle: evolutionTitle } },
    );
    expect(document.title).toBe(`${zhCN.evolutionAtlas.pageTitle} · Northstar`);

    rerender({ pageTitle: wrappedTitle });
    expect(document.title).toBe(
      `${zhCN.wrappedLingerx.entryTitle} · Northstar`,
    );
  });

  it("shows the localized agent capabilities label alongside the workspace", async () => {
    await setLanguage("zh-CN");
    const pageTitle = resolveShellPageTitle({
      pathname: "/t/tenant-northstar/agents/agent-1/can-do",
      t: translate,
    });
    renderHook(() =>
      useRoomWindowTitle({ baseTitle: "Northstar", pageTitle, rooms: [] }),
    );
    expect(document.title).toBe(
      `${zhCN.agentInfo.skillsAndCapabilities} · Northstar`,
    );
  });

  it("composes page and space titles cleanly", () => {
    expect(composeWindowTitle("all", "Jenny's space")).toBe(
      "all · Jenny's space",
    );
    expect(composeWindowTitle(null, "Jenny's space")).toBe("Jenny's space");
    expect(composeWindowTitle("   ", "Jenny's space")).toBe("Jenny's space");
    expect(composeWindowTitle("Jenny's space", "Jenny's space")).toBe(
      "Jenny's space",
    );
  });
});

describe("useRoomWindowTitle", () => {
  it("prefixes unread activity, updates with pageTitle, and restores the mount-time title", () => {
    const initialProps: {
      pageTitle?: string | null;
      rooms: readonly TeamHubRoomListItem[] | undefined;
    } = { pageTitle: undefined, rooms: undefined };
    const { rerender, unmount } = renderHook(
      ({
        pageTitle,
        rooms,
      }: {
        pageTitle?: string | null;
        rooms: readonly TeamHubRoomListItem[] | undefined;
      }) =>
        useRoomWindowTitle({ baseTitle: "Jenny's space", pageTitle, rooms }),
      { initialProps },
    );

    expect(document.title).toBe("Jenny's space");

    rerender({ pageTitle: "all", rooms: [room({ unread_message_count: 2 })] });
    expect(document.title).toBe("(2) all · Jenny's space");

    rerender({ pageTitle: "Wiki", rooms: [room({ unread_message_count: 0 })] });
    expect(document.title).toBe("Wiki · Jenny's space");

    rerender({ pageTitle: null, rooms: [room({ unread_message_count: 1 })] });
    expect(document.title).toBe("(1) Jenny's space");

    unmount();
    expect(document.title).toBe("Linger");
  });
});

function room(
  override: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-23T09:00:00Z",
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id: "room-a",
    kind: "room",
    latest_room_seq: 1,
    name: "all",
    read_through_room_seq: 1,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-07-23T09:00:00Z",
    ...override,
  };
}
