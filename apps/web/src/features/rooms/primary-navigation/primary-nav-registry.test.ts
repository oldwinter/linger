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
  // A stored v1 layout can be an explicit choice even when every route is pinned.
  const expanded = {
    ...DEFAULT_PRIMARY_NAV_PREFERENCES,
    utilityIds: ["settings"] as const,
    hiddenIds: ["briefing", "studio"] as const,
  } as const;
  it("retains an explicitly saved full rail and arbitrary custom ordering", () => {
    expect(normalizePrimaryNavPreferences(expanded)).toEqual(expanded);
    const custom = {
      ...expanded,
      order: [...expanded.order].reverse(),
      utilityIds: ["wiki"],
      hiddenIds: ["pulse", "routines"],
    };
    expect(normalizePrimaryNavPreferences(custom)).toEqual(custom);
  });
  it("defaults to the calm 6-item rail with Messages #1 and Action Center #2 (Messages, Live, Library, Work, Automations, Settings)", () => {
    const resolved = resolvePrimaryNavZones(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "messages",
    );
    expect(resolved.primaryItems).toEqual([
      "messages",
      "action-center",
      "library",
      "dashboard",
      "routines",
    ]);
    expect(resolved.utilityItems).toEqual(["settings"]);
    expect(resolved.hiddenItems).toEqual([
      "pulse",
      "wiki",
      "connectors",
      "briefing",
      "studio",
    ]);
    expect(resolved.temporaryActiveItem).toBeNull();
    expect(
      isDefaultPrimaryNavPreferences(DEFAULT_PRIMARY_NAV_PREFERENCES),
    ).toBe(true);
  });

  it("upgrades untouched legacy default snapshots to the calm 6-item rail while preserving custom layouts", () => {
    const legacyUntouched = normalizePrimaryNavPreferences({
      version: 1,
      order: [
        "messages",
        "library",
        "pulse",
        "wiki",
        "dashboard",
        "briefing",
        "studio",
        "connectors",
        "action-center",
      ],
      utilityIds: ["action-center"],
      hiddenIds: ["briefing", "studio"],
    });
    expect(resolvePrimaryNavZones(legacyUntouched, null).primaryItems).toEqual([
      "messages",
      "action-center",
      "library",
      "dashboard",
      "routines",
    ]);
    expect(legacyUntouched.utilityIds).toEqual(["settings"]);

    // Pre-Package-D untouched 3-item default also upgrades cleanly.
    const prePackageDDefault = normalizePrimaryNavPreferences({
      version: 1,
      order: [
        "messages",
        "action-center",
        "library",
        "pulse",
        "wiki",
        "dashboard",
        "routines",
        "connectors",
        "briefing",
        "studio",
      ],
      utilityIds: [],
      hiddenIds: [
        "pulse",
        "wiki",
        "dashboard",
        "routines",
        "connectors",
        "briefing",
        "studio",
      ],
    });
    expect(isDefaultPrimaryNavPreferences(prePackageDDefault)).toBe(true);

    // Custom user layout (e.g., Library moved before Pulse, or Action Center kept in utility with custom hiddenIds) stays preserved.
    const customUser = normalizePrimaryNavPreferences({
      version: 1,
      order: [
        "messages",
        "dashboard",
        "library",
        "pulse",
        "wiki",
        "briefing",
        "studio",
        "connectors",
        "action-center",
      ],
      utilityIds: ["action-center"],
      hiddenIds: ["briefing", "studio"],
    });
    expect(resolvePrimaryNavZones(customUser, null).primaryItems).toEqual([
      "messages",
      "dashboard",
      "library",
      "pulse",
      "wiki",
      "connectors",
      "routines",
    ]);
    expect(customUser.utilityIds).toEqual(["action-center", "settings"]);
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
    expect(getPrimaryNavPlacement(normalized, "action-center")).toBe("primary");
    expect(getPrimaryNavPlacement(normalized, "routines")).toBe("primary");
    expect(getPrimaryNavPlacement(normalized, "settings")).toBe("utility");
    expect(getPrimaryNavPlacement(normalized, "pulse")).toBe("hidden");
    expect(getPrimaryNavPlacement(normalized, "connectors")).toBe("hidden");
    expect(normalized.hiddenIds).toContain("briefing");
    expect(normalized.hiddenIds).toContain("studio");
    expect(normalized.hiddenIds).toContain("connectors");
    expect(normalized.utilityIds).not.toContain("action-center");
  });

  it("migrates legacy moments/ideas/goals into unified pulse while preserving position and placement intent", () => {
    // 1. Standard legacy snapshot: maps first encountered legacy Pulse ID to
    // `"pulse"`, drops duplicates, keeps `"pulse"` in primary, and preserves
    // an existing saved `hiddenIds` choice for `connectors`.
    const fromLegacyDefault = normalizePrimaryNavPreferences({
      version: 1,
      order: [
        "messages",
        "wiki",
        "ideas",
        "library",
        "moments",
        "goals",
        "dashboard",
        "briefing",
        "studio",
        "connectors",
        "action-center",
      ],
      utilityIds: ["action-center"],
      hiddenIds: ["briefing", "studio", "connectors"],
    });
    expect(fromLegacyDefault.order).toEqual([
      "messages",
      "wiki",
      "pulse",
      "library",
      "dashboard",
      "briefing",
      "studio",
      "connectors",
      "action-center",
      "routines",
      "settings",
    ]);
    expect(getPrimaryNavPlacement(fromLegacyDefault, "pulse")).toBe("primary");
    expect(getPrimaryNavPlacement(fromLegacyDefault, "routines")).toBe(
      "primary",
    );
    expect(getPrimaryNavPlacement(fromLegacyDefault, "settings")).toBe(
      "utility",
    );
    expect(getPrimaryNavPlacement(fromLegacyDefault, "connectors")).toBe(
      "hidden",
    );

    // 2. All present legacy Pulse IDs hidden -> `"pulse"` lands in hidden.
    const allHidden = normalizePrimaryNavPreferences({
      version: 1,
      order: [
        "messages",
        "library",
        "moments",
        "ideas",
        "goals",
        "wiki",
        "dashboard",
        "briefing",
        "studio",
        "connectors",
        "action-center",
      ],
      utilityIds: ["action-center"],
      hiddenIds: ["moments", "ideas", "goals", "briefing", "studio"],
    });
    expect(getPrimaryNavPlacement(allHidden, "pulse")).toBe("hidden");
    expect(getPrimaryNavPlacement(allHidden, "connectors")).toBe("primary");

    // 3. All present legacy Pulse IDs in utility -> `"pulse"` lands in utility.
    const allUtility = normalizePrimaryNavPreferences({
      version: 1,
      order: [
        "messages",
        "library",
        "wiki",
        "dashboard",
        "goals",
        "moments",
        "action-center",
      ],
      utilityIds: ["goals", "moments", "action-center"],
      hiddenIds: ["briefing", "studio"],
    });
    expect(getPrimaryNavPlacement(allUtility, "pulse")).toBe("utility");
    expect(allUtility.order.indexOf("pulse")).toBe(4);

    // 4. Mixed legacy placements (e.g., two hidden, one primary or utility) ->
    // keep `"pulse"` in primary so nothing the user kept accessible disappears.
    const mixedHiddenAndPrimary = normalizePrimaryNavPreferences({
      version: 1,
      order: ["messages", "moments", "ideas", "goals", "library"],
      utilityIds: ["action-center"],
      hiddenIds: ["ideas", "goals"],
    });
    expect(getPrimaryNavPlacement(mixedHiddenAndPrimary, "pulse")).toBe(
      "primary",
    );

    const mixedHiddenAndUtility = normalizePrimaryNavPreferences({
      version: 1,
      order: ["messages", "moments", "ideas", "goals", "library"],
      utilityIds: ["moments", "action-center"],
      hiddenIds: ["ideas", "goals"],
    });
    expect(getPrimaryNavPlacement(mixedHiddenAndUtility, "pulse")).toBe(
      "primary",
    );
  });

  it("reorders items within and across zones", () => {
    const swapped = reorderPrimaryNavItem(expanded, {
      sourceId: "dashboard",
      targetId: "library",
      position: "before",
    });
    expect(resolvePrimaryNavZones(swapped, null).primaryItems).toEqual([
      "messages",
      "action-center",
      "dashboard",
      "library",
      "routines",
      "pulse",
      "wiki",
      "connectors",
    ]);

    // Moving an item to utility and dragging a primary item onto it puts both in utility.
    const withUtilityAnchor = setPrimaryNavItemPlacement(
      swapped,
      "action-center",
      "utility",
    );
    const movedToUtility = reorderPrimaryNavItem(withUtilityAnchor, {
      sourceId: "wiki",
      targetId: "action-center",
      position: "before",
    });
    expect(resolvePrimaryNavZones(movedToUtility, null).primaryItems).toEqual([
      "messages",
      "dashboard",
      "library",
      "routines",
      "pulse",
      "connectors",
    ]);
    expect(resolvePrimaryNavZones(movedToUtility, null).utilityItems).toEqual([
      "wiki",
      "action-center",
      "settings",
    ]);
  });

  it("moves items by offset strictly within their current zone", () => {
    const movedUp = movePrimaryNavItemByOffset(expanded, "dashboard", -1);
    expect(resolvePrimaryNavZones(movedUp, null).primaryItems).toEqual([
      "messages",
      "action-center",
      "dashboard",
      "library",
      "routines",
      "pulse",
      "wiki",
      "connectors",
    ]);

    // Moving past zone edges is a no-op.
    expect(movePrimaryNavItemByOffset(expanded, "messages", -1)).toEqual(
      expanded,
    );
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
