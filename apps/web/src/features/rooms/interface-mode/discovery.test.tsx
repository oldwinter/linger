import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeDay,
  completedOperations,
  localDay,
  modeKey,
  readDiscovery,
  recommendation,
  silence,
} from "./discovery";
import { useInterfacePreferences } from "./use-interface-preferences";
import {
  openPanelTab,
  readPanelTabState,
} from "../task-sidebar/panel-tab-store";

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("account-local interface choice", () => {
  it("starts in Everyday Mode ('simple') in a new profile even with another account's visits", () => {
    localStorage.setItem("last-room.v1:other", "{}");
    localStorage.setItem("linger.theme", "dark");
    expect(readDiscovery("new").mode).toBe("simple");
  });

  it.each([
    "last-room.v1:me",
    "linger.room-composer-history:me:t:r",
    "linger.panel-tabs.v3:me:t:r",
    "linger.another-me-intro.me",
    "linger.agent-task-sidebar.pinned.v1:me",
  ])("upgrades existing users from %s without changing their layout", (key) => {
    localStorage.setItem(key, "1");
    expect(readDiscovery("me").mode).toBe("expert");
    expect(localStorage.getItem(key)).toBe("1");
    localStorage.setItem(modeKey("me"), JSON.stringify(silence("simple")));
    expect(readDiscovery("me").mode).toBe("simple");
  });

  it("freezes the first decision before visiting a Room and restores explicit choices on restart", () => {
    const first = renderHook(() => useInterfacePreferences("me"));
    localStorage.setItem("last-room.v1:me", "{}");
    first.unmount();
    const second = renderHook(() => useInterfacePreferences("me"));
    expect(second.result.current.simple).toBe(true);
    expect(second.result.current.layoutPolicy.layoutKind).toBe("everyday");
    act(() => second.result.current.choose("expert"));
    second.unmount();
    const third = renderHook(() => useInterfacePreferences("me"));
    expect(third.result.current.simple).toBe(false);
    expect(third.result.current.layoutPolicy.layoutKind).toBe("engineering");
    expect(readDiscovery("other").mode).toBe("simple");
  });

  it("hot-switches symmetrically between Everyday and Engineering without mutating persisted right-panel tabs", () => {
    const { result, unmount } = renderHook(() => useInterfacePreferences("me"));
    const scope = { accountId: "me", tenantId: "t", roomId: "r" };
    const initialTabs = openPanelTab(scope, {
      kind: "terminals",
      title: "Terminals",
    });

    expect(result.current.simple).toBe(true);
    expect(result.current.preview).toBe(false);
    expect(result.current.showExplore).toBe(false);
    expect(result.current.invitation).toBeUndefined();

    act(() => result.current.choose("expert"));
    expect(result.current.simple).toBe(false);
    expect(result.current.layoutPolicy.layoutKind).toBe("engineering");
    expect(readPanelTabState(scope)).toEqual(initialTabs);

    act(() => result.current.choose("simple"));
    expect(result.current.simple).toBe(true);
    expect(result.current.layoutPolicy.layoutKind).toBe("everyday");
    expect(readPanelTabState(scope)).toEqual(initialTabs);

    unmount();
    expect(
      renderHook(() => useInterfacePreferences("me")).result.current.simple,
    ).toBe(true);
  });

  it("retains explicit mode changes in memory when storage is unavailable", () => {
    const spy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw Error("unavailable");
      });
    try {
      const { result } = renderHook(() => useInterfacePreferences("me"));
      act(() => result.current.choose("expert"));
      expect(result.current.simple).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("legacy discovery pure helpers", () => {
  it("counts local calendar days across month and year boundaries", () => {
    expect(
      localDay(new Date(2026, 0, 1, 0, 1)) -
        localDay(new Date(2025, 11, 31, 23, 59)),
    ).toBe(1);
    expect(
      localDay(new Date(2026, 2, 9, 0, 1)) -
        localDay(new Date(2026, 2, 8, 0, 1)),
    ).toBe(1);
  });

  it("requires three completed actions on at least two of the last seven days", () => {
    let state = activeDay(readDiscovery("me"), 10, "terminals");
    state = activeDay(state, 10, "routines");
    state = activeDay(state, 10, "collaboration");
    expect(recommendation(state, 10)).toBeUndefined();
    state = activeDay(state, 16, "routines");
    expect(recommendation(state, 16)).toBe("routines");
    expect(recommendation(state, 17)).toBeUndefined();
    expect(activeDay(state, 17).actions).toEqual({ 16: 1 });
  });

  it("deduplicates operation IDs in memory", () => {
    const accept = completedOperations();
    expect(accept("same")).toBe(true);
    expect(accept("same")).toBe(false);
  });

  it("never triggers promotion invitations or legacy explore gates in useInterfacePreferences", () => {
    const { result } = renderHook(() => useInterfacePreferences("me"));
    act(() => {
      result.current.completed("routines", "op-1");
      result.current.completed("terminals", "op-2");
      result.current.invite();
    });
    expect(result.current.showExplore).toBe(false);
    expect(result.current.invitation).toBeUndefined();
    expect(result.current.reason).toBeUndefined();
    expect(result.current.simple).toBe(true);
  });
});
