// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_PRIMARY_NAV_PREFERENCES,
  getPrimaryNavPlacement,
  setPrimaryNavItemPlacement,
} from "./primary-nav-registry";
import {
  clearPrimaryNavPreferences,
  hasPrimaryNavPreferences,
  readPrimaryNavPreferences,
  resetPrimaryNavPreferences,
  usePrimaryNavPreferences,
  writePrimaryNavPreferences,
} from "./primary-nav-storage";

describe("primary navigation storage", () => {
  beforeEach(() => {
    clearPrimaryNavPreferences();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPrimaryNavPreferences();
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

  it("keeps in-memory updates when localStorage.setItem throws QuotaExceededError (#740)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    const { result } = renderHook(() => usePrimaryNavPreferences("acct-priv"));
    expect(getPrimaryNavPlacement(result.current.preferences, "library")).toBe(
      "primary",
    );

    act(() => {
      result.current.updatePreferences((current) =>
        setPrimaryNavItemPlacement(current, "library", "hidden"),
      );
    });
    expect(getPrimaryNavPlacement(result.current.preferences, "library")).toBe(
      "hidden",
    );

    // A second chained update preserves the first in-memory change.
    act(() => {
      result.current.updatePreferences((current) =>
        setPrimaryNavItemPlacement(current, "studio", "primary"),
      );
    });
    expect(getPrimaryNavPlacement(result.current.preferences, "library")).toBe(
      "hidden",
    );
    expect(getPrimaryNavPlacement(result.current.preferences, "studio")).toBe(
      "primary",
    );

    act(() => {
      result.current.resetPreferences();
    });
    expect(result.current.preferences).toEqual(DEFAULT_PRIMARY_NAV_PREFERENCES);
  });
});
