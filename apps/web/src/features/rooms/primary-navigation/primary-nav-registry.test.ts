import { describe, expect, it } from "vitest";

import {
  DEFAULT_PRIMARY_NAV_PREFERENCES,
  getPrimaryNavPlacement,
  isDefaultPrimaryNavPreferences,
  movePrimaryNavItemByOffset,
  normalizePrimaryNavPreferences,
  PRIMARY_NAV_ITEM_IDS,
  reorderPrimaryNavItem,
  resolvePrimaryNavZones,
  setPrimaryNavItemPlacement,
} from "./primary-nav-registry";

describe("primary navigation registry", () => {
  it("defaults to core items in primary, action center in utility, and secondary apps in More", () => {
    const resolved = resolvePrimaryNavZones(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "messages",
    );
    expect(resolved.primaryItems).toEqual([
      "messages",
      "library",
      "moments",
      "ideas",
      "goals",
      "wiki",
      "dashboard",
    ]);
    expect(resolved.utilityItems).toEqual(["action-center"]);
    expect(resolved.hiddenItems).toEqual(["briefing", "studio", "connectors"]);
    expect(resolved.temporaryActiveItem).toBeNull();
    expect(
      isDefaultPrimaryNavPreferences(DEFAULT_PRIMARY_NAV_PREFERENCES),
    ).toBe(true);
  });

  it("never allows core locked destinations such as Messages to be hidden", () => {
    const attempted = setPrimaryNavItemPlacement(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "messages",
      "hidden",
    );
    expect(getPrimaryNavPlacement(attempted, "messages")).toBe("primary");
    expect(attempted.hiddenIds).not.toContain("messages");

    const fromUntrusted = normalizePrimaryNavPreferences({
      version: 1,
      order: [...PRIMARY_NAV_ITEM_IDS],
      hiddenIds: ["messages", "studio"],
      utilityIds: ["action-center"],
    });
    expect(fromUntrusted.hiddenIds).toEqual(["studio"]);
    expect(getPrimaryNavPlacement(fromUntrusted, "messages")).toBe("primary");
  });

  it("sanitizes unknown IDs and appends newly introduced destinations with registry defaults", () => {
    const normalized = normalizePrimaryNavPreferences({
      version: 1,
      order: ["dashboard", "messages", "future-app-v2", "dashboard"],
      hiddenIds: ["future-app-v2", "library"],
      utilityIds: ["library", "messages"],
    });

    // Existing saved order is preserved first, then newly added registry items append.
    expect(normalized.order.slice(0, 2)).toEqual(["dashboard", "messages"]);
    expect(normalized.order).toHaveLength(PRIMARY_NAV_ITEM_IDS.length);
    // Hidden wins over utility when both list the same ID.
    expect(normalized.hiddenIds).toContain("library");
    expect(normalized.utilityIds).not.toContain("library");
    // Newly introduced items inherit their registry default placements.
    expect(normalized.hiddenIds).toContain("briefing");
    expect(normalized.hiddenIds).toContain("studio");
    expect(normalized.hiddenIds).toContain("connectors");
    expect(normalized.utilityIds).toContain("action-center");
  });

  it("reorders items within and across zones", () => {
    const swapped = reorderPrimaryNavItem(DEFAULT_PRIMARY_NAV_PREFERENCES, {
      sourceId: "dashboard",
      targetId: "library",
      position: "before",
    });
    expect(resolvePrimaryNavZones(swapped, null).primaryItems).toEqual([
      "messages",
      "dashboard",
      "library",
      "moments",
      "ideas",
      "goals",
      "wiki",
    ]);

    // Dragging a primary item onto a utility item moves it into utility.
    const movedToUtility = reorderPrimaryNavItem(swapped, {
      sourceId: "wiki",
      targetId: "action-center",
      position: "before",
    });
    expect(resolvePrimaryNavZones(movedToUtility, null).primaryItems).toEqual([
      "messages",
      "dashboard",
      "library",
      "moments",
      "ideas",
      "goals",
    ]);
    expect(resolvePrimaryNavZones(movedToUtility, null).utilityItems).toEqual([
      "wiki",
      "action-center",
    ]);
  });

  it("moves items by offset strictly within their current zone", () => {
    const movedUp = movePrimaryNavItemByOffset(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "dashboard",
      -1,
    );
    expect(resolvePrimaryNavZones(movedUp, null).primaryItems).toEqual([
      "messages",
      "library",
      "moments",
      "ideas",
      "goals",
      "dashboard",
      "wiki",
    ]);

    // Moving past zone edges is a no-op.
    expect(
      movePrimaryNavItemByOffset(
        DEFAULT_PRIMARY_NAV_PREFERENCES,
        "messages",
        -1,
      ),
    ).toEqual(DEFAULT_PRIMARY_NAV_PREFERENCES);
  });

  it("exposes a temporary active rail item when navigating to a hidden route", () => {
    const resolved = resolvePrimaryNavZones(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "studio",
    );
    expect(resolved.temporaryActiveItem).toBe("studio");
    expect(resolved.hiddenItems).toContain("studio");

    // Drawer items never become temporary route pills.
    const hiddenDrawer = setPrimaryNavItemPlacement(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "action-center",
      "hidden",
    );
    expect(
      resolvePrimaryNavZones(hiddenDrawer, "action-center").temporaryActiveItem,
    ).toBeNull();
  });
});
