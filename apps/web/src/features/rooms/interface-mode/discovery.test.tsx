import { act, fireEvent, renderHook } from "@testing-library/react";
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
  it("starts simple in a new profile even with another account's visits", () => {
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
    act(() => second.result.current.choose("expert"));
    second.unmount();
    expect(
      renderHook(() => useInterfacePreferences("me")).result.current.simple,
    ).toBe(false);
    expect(readDiscovery("other").mode).toBe("simple");
  });
  it("never persists preview or mutates the expert tabs", () => {
    const { result, unmount } = renderHook(() => useInterfacePreferences("me"));
    const before = localStorage.getItem(modeKey("me"));
    const scope = { accountId: "me", tenantId: "t", roomId: "r" };
    const expert = openPanelTab(scope, {
      kind: "terminals",
      title: "Terminals",
    });
    const ephemeral = { ...scope, temporary: {} };
    act(() => result.current.explore("routines"));
    openPanelTab(ephemeral, { kind: "routines", title: "Routines" });
    expect(result.current.preview).toBe(true);
    expect(readPanelTabState(ephemeral).activeTabId).toBe("routines:current");
    expect(readPanelTabState(scope)).toEqual(expert);
    expect(localStorage.getItem(modeKey("me"))).toBe(before);
    act(() => result.current.returnToChat());
    expect(result.current.simple).toBe(true);
    act(() => result.current.explore());
    unmount();
    expect(
      renderHook(() => useInterfacePreferences("me")).result.current.preview,
    ).toBe(false);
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

describe("progressive discovery", () => {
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
  it("deduplicates retries without retaining event IDs in local storage", () => {
    const accept = completedOperations();
    expect(accept("same")).toBe(true);
    expect(accept("same")).toBe(false);
    const { result } = renderHook(() => useInterfacePreferences("me"));
    act(() => {
      result.current.completed("routines", "private-id");
      result.current.completed("routines", "private-id");
    });
    expect(Object.values(readDiscovery("me").actions)).toEqual([1]);
    expect(localStorage.getItem(modeKey("me"))).not.toContain("private-id");
  });
  it("offers a passive entry after five active days without consuming the one invitation", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useInterfacePreferences("me"));
    for (let day = 1; day <= 5; day++) {
      vi.setSystemTime(new Date(2026, 0, day));
      act(() => {
        fireEvent.keyDown(window, { key: "a" });
        fireEvent.pointerDown(window);
      });
      expect(result.current.showExplore).toBe(day === 5);
      expect(result.current.reason).toBeUndefined();
      expect(result.current.simple).toBe(true);
    }
    act(() => {
      result.current.markExplored();
      result.current.completed("routines", "1");
      result.current.completed("terminals", "2");
    });
    expect(result.current.showExplore).toBe(false);
    vi.setSystemTime(new Date(2026, 0, 6));
    act(() => result.current.completed("routines", "3"));
    expect(result.current.reason).toBe("routines");
    act(() => result.current.invite());
    expect(result.current.invitation).toBe("routines");
    act(() => result.current.choose("simple"));
    expect(result.current.invitation).toBeUndefined();
    expect(readDiscovery("me").quiet).toBe(true);
    expect(result.current.reason).toBeUndefined();
  });
  it("does not resume reminders after a manual return", () => {
    const { result } = renderHook(() => useInterfacePreferences("me"));
    act(() => {
      result.current.choose("expert");
      result.current.choose("simple");
      result.current.completed("routines", "new");
    });
    expect(readDiscovery("me")).toEqual(silence("simple"));
  });
});
