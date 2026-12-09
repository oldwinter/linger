// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_PRIMARY_NAV_PREFERENCES,
  setPrimaryNavItemPlacement,
} from "./primary-nav-registry";
import {
  clearPrimaryNavPreferences,
  hasPrimaryNavPreferences,
  readPrimaryNavPreferences,
  resetPrimaryNavPreferences,
  writePrimaryNavPreferences,
} from "./primary-nav-storage";

describe("primary navigation storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists account-scoped preferences and removes storage when reset to default", () => {
    expect(hasPrimaryNavPreferences()).toBe(false);
    expect(readPrimaryNavPreferences("acct-1")).toEqual(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
    );

    const custom = setPrimaryNavItemPlacement(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
      "studio",
      "primary",
    );
    writePrimaryNavPreferences("acct-1", custom);

    expect(hasPrimaryNavPreferences()).toBe(true);
    expect(readPrimaryNavPreferences("acct-1")).toEqual(custom);
    expect(readPrimaryNavPreferences("acct-2")).toEqual(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
    );

    resetPrimaryNavPreferences("acct-1");
    expect(hasPrimaryNavPreferences()).toBe(false);
    expect(readPrimaryNavPreferences("acct-1")).toEqual(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
    );
  });

  it("falls back safely when stored JSON is malformed and clears all accounts", () => {
    window.localStorage.setItem("primary-navigation.v1:acct-corrupt", "{bad");
    expect(readPrimaryNavPreferences("acct-corrupt")).toEqual(
      DEFAULT_PRIMARY_NAV_PREFERENCES,
    );

    clearPrimaryNavPreferences();
    expect(hasPrimaryNavPreferences()).toBe(false);
  });
});
