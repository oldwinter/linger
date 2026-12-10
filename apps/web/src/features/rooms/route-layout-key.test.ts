import { describe, expect, it } from "vitest";

import { routeLayoutKey } from "./route-layout-key";

describe("routeLayoutKey", () => {
  it("shares the library layout key across Library, Documents, and Wiki preview routes", () => {
    expect(routeLayoutKey("/t/tenant-1/library")).toBe("/t/tenant-1/library");
    expect(routeLayoutKey("/t/tenant-1/library/wiki")).toBe(
      "/t/tenant-1/library",
    );
    expect(routeLayoutKey("/t/tenant-1/documents/doc-1")).toBe(
      "/t/tenant-1/library",
    );
    expect(routeLayoutKey("/t/tenant-1/wiki-preview")).toBe(
      "/t/tenant-1/library",
    );
    expect(routeLayoutKey("/t/tenant-1/wiki-preview/nested")).toBe(
      "/t/tenant-1/library",
    );
  });

  it("keeps distinct layout keys for Dashboard, Settings, and separate Rooms", () => {
    expect(routeLayoutKey("/t/tenant-1/dashboard/wi-1")).toBe(
      "/t/tenant-1/dashboard",
    );
    expect(routeLayoutKey("/t/tenant-1/settings/models")).toBe(
      "/t/tenant-1/settings",
    );
    expect(routeLayoutKey("/t/tenant-1/rooms/room-a/chat")).toBe(
      "/t/tenant-1/rooms/room-a",
    );
    expect(routeLayoutKey("/t/tenant-1/rooms/room-b/chat")).toBe(
      "/t/tenant-1/rooms/room-b",
    );
  });
});
