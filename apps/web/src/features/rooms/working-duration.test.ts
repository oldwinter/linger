// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  retainWorkingSince,
  useWorkingClock,
  workingDuration,
} from "./working-duration";

const start = Date.parse("2026-11-14T10:00:00Z");

describe("working duration", () => {
  it("pauses the working clock while hidden and catches up on return", () => {
    vi.useFakeTimers({ now: start });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const remove = vi.spyOn(document, "removeEventListener");
    try {
      const { result, rerender, unmount } = renderHook(() =>
        useWorkingClock(["room-a"]),
      );
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(result.current.now).toBe(start);
      hidden.mockReturnValue(false);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(result.current.now).toBe(start + 60_000);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      rerender();
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(result.current.now).toBe(start + 75_000);
      hidden.mockReturnValue(true);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(result.current.now).toBe(start + 75_000);
      hidden.mockReturnValue(false);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(remove).toHaveBeenCalledWith(
        "visibilitychange",
        expect.any(Function),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      hidden.mockRestore();
      remove.mockRestore();
      vi.useRealTimers();
    }
  });

  it("remembers when a Room started and forgets it when it stops", () => {
    const first = retainWorkingSince(["room-a"], {}, start);
    expect(first).toEqual({ "room-a": start });
    const later = retainWorkingSince(
      ["room-a", "room-b"],
      first,
      start + 5_000,
    );
    expect(later["room-a"]).toBe(start);
    expect(later["room-b"]).toBe(start + 5_000);
    expect(retainWorkingSince(["room-b"], later, start + 9_000)).toEqual({
      "room-b": start + 5_000,
    });
  });

  it("stays quiet for the first minute, then counts minutes, hours, and days", () => {
    expect(workingDuration(start, start + 59_000)).toBeUndefined();
    expect(workingDuration(start, start + 60_000)).toEqual({
      short: "1m",
      speech: "Agent working for 1 minute",
    });
    expect(workingDuration(start, start + 4 * 60_000)).toEqual({
      short: "4m",
      speech: "Agent working for 4 minutes",
    });
    expect(workingDuration(start, start + 60 * 60_000)).toEqual({
      short: "1h",
      speech: "Agent working for 1 hour",
    });
    expect(workingDuration(start, start + 125 * 60_000)).toEqual({
      short: "2h 5m",
      speech: "Agent working for 2 hours 5 minutes",
    });
    expect(workingDuration(start, start + 24 * 60 * 60_000)).toEqual({
      short: "1d",
      speech: "Agent working for 1 day",
    });
    expect(workingDuration(start, start - 1)).toBeUndefined();
    expect(workingDuration(undefined, start)).toBeUndefined();
  });
});
