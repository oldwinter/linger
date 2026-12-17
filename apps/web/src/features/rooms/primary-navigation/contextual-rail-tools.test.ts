import { describe, expect, it } from "vitest";

import { resolveContextualRailTools } from "./contextual-rail-tools";

describe("resolveContextualRailTools", () => {
  const tenantId = "tenant-northstar";

  it("shows Reveal Current and Task Board on Messages when a Room is active", () => {
    expect(
      resolveContextualRailTools({
        activeRoomId: "room-all",
        activeRouteItemId: "messages",
        pathname: "/t/tenant-northstar/rooms/room-all/chat",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: { scope: "messages" },
      viewSwitch: {
        id: "task-board",
        to: "/t/tenant-northstar/dashboard?view=board",
      },
    });
  });

  it("omits Reveal Current on Messages when no Room is selected", () => {
    expect(
      resolveContextualRailTools({
        activeRoomId: undefined,
        activeRouteItemId: "messages",
        pathname: "/t/tenant-northstar/rooms",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: null,
      viewSwitch: {
        id: "task-board",
        to: "/t/tenant-northstar/dashboard?view=board",
      },
    });
  });

  it("shows Reveal Current on Library overview and adds Library overview switch inside a document", () => {
    expect(
      resolveContextualRailTools({
        activeRouteItemId: "library",
        pathname: "/t/tenant-northstar/library",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: { scope: "library" },
      viewSwitch: null,
    });

    expect(
      resolveContextualRailTools({
        activeRouteItemId: "library",
        documentId: "doc-plan",
        pathname: "/t/tenant-northstar/documents/doc-plan",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: { scope: "library" },
      viewSwitch: {
        id: "library-overview",
        to: "/t/tenant-northstar/library",
      },
    });
  });

  it("toggles between Knowledge Graph and Wiki pages on Wiki routes", () => {
    expect(
      resolveContextualRailTools({
        activeRouteItemId: "wiki",
        pathname: "/t/tenant-northstar/library/wiki",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: { scope: "wiki" },
      viewSwitch: {
        id: "wiki-graph",
        to: "/t/tenant-northstar/library/wiki/graph",
      },
    });

    expect(
      resolveContextualRailTools({
        activeRouteItemId: "wiki",
        pathname: "/t/tenant-northstar/library/wiki/graph",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: { scope: "wiki" },
      viewSwitch: {
        id: "wiki-pages",
        to: "/t/tenant-northstar/library/wiki",
      },
    });
  });

  it("toggles Dashboard between List (default) and Board while preserving query params and hides tools on /work-items/:id (#938)", () => {
    expect(
      resolveContextualRailTools({
        activeRouteItemId: "dashboard",
        pathname: "/t/tenant-northstar/dashboard",
        search: "?scope=active&priority=urgent",
        tenantId,
      }),
    ).toEqual({
      reveal: null,
      viewSwitch: {
        id: "dashboard-board",
        to: "/t/tenant-northstar/dashboard?scope=active&priority=urgent&view=board",
      },
    });

    expect(
      resolveContextualRailTools({
        activeRouteItemId: "dashboard",
        pathname: "/t/tenant-northstar/dashboard",
        search: "?scope=active&view=board",
        tenantId,
      }),
    ).toEqual({
      reveal: null,
      viewSwitch: {
        id: "dashboard-list",
        to: "/t/tenant-northstar/dashboard?scope=active&view=list",
      },
    });

    expect(
      resolveContextualRailTools({
        activeRouteItemId: "dashboard",
        pathname: "/t/tenant-northstar/dashboard",
        search: "?scope=active&view=list",
        tenantId,
      }),
    ).toEqual({
      reveal: null,
      viewSwitch: {
        id: "dashboard-board",
        to: "/t/tenant-northstar/dashboard?scope=active&view=board",
      },
    });

    expect(
      resolveContextualRailTools({
        activeRouteItemId: "dashboard",
        pathname: "/t/tenant-northstar/work-items/wi-42",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: null,
      viewSwitch: null,
    });
  });

  it.each([
    "pulse",
    "routines",
    "briefing",
    "studio",
    "connectors",
    "action-center",
    null,
  ] as const)(
    "hides both contextual tools on %s routes",
    (activeRouteItemId) => {
      expect(
        resolveContextualRailTools({
          activeRouteItemId,
          pathname: "/t/tenant-northstar/briefing",
          search: "",
          tenantId,
        }),
      ).toEqual({
        reveal: null,
        viewSwitch: null,
      });
    },
  );

  it("hides task-board and dashboard view switches when work-dashboard is disabled (#1767)", () => {
    expect(
      resolveContextualRailTools({
        activeRoomId: "room-42",
        activeRouteItemId: "messages",
        dashboardEnabled: false,
        pathname: "/t/tenant-northstar/rooms/room-42",
        search: "",
        tenantId,
      }),
    ).toEqual({
      reveal: { scope: "messages" },
      viewSwitch: null,
    });

    expect(
      resolveContextualRailTools({
        activeRouteItemId: "dashboard",
        dashboardEnabled: false,
        pathname: "/t/tenant-northstar/dashboard",
        search: "?view=list",
        tenantId,
      }),
    ).toEqual({
      reveal: null,
      viewSwitch: null,
    });
  });
});
