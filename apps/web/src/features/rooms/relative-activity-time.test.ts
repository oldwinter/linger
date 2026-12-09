// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  formatRelativeActivityTime,
  formatRelativeActivityTitle,
  useRelativeTimeClock,
} from "./relative-activity-time";

describe("formatRelativeActivityTime", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");

  it("formats sub-minute, minute, hour, and day deltas compactly", () => {
    expect(formatRelativeActivityTime("2026-12-09T11:59:45Z", now)).toBe("<1m");
    expect(formatRelativeActivityTime("2026-12-09T12:01:00Z", now)).toBe("<1m");
    expect(formatRelativeActivityTime("2026-12-09T11:48:00Z", now)).toBe("12m");
    expect(formatRelativeActivityTime("2026-12-09T10:00:00Z", now)).toBe("2h");
    expect(formatRelativeActivityTime("2026-12-09T09:00:00Z", now)).toBe("3h");
    expect(formatRelativeActivityTime("2026-12-07T12:00:00Z", now)).toBe("2d");
  });

  it("returns empty string for missing or invalid timestamps", () => {
    expect(formatRelativeActivityTime(undefined, now)).toBe("");
    expect(formatRelativeActivityTime("not-a-date", now)).toBe("");
  });

  it("formats a localized tooltip title for valid timestamps", () => {
    expect(
      formatRelativeActivityTitle("2026-12-09T10:00:00Z", "en-US", now),
    ).toBeTruthy();
    expect(
      formatRelativeActivityTitle(undefined, "en-US", now),
    ).toBeUndefined();
  });
});

describe("useRelativeTimeClock", () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
  });

  it("ticks on interval while visible, pauses while hidden, and refreshes on return", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));

    const { result, unmount } = renderHook(() => useRelativeTimeClock(60_000));
    expect(result.current).toBe(Date.parse("2026-12-09T12:00:00Z"));

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current).toBe(Date.parse("2026-12-09T12:01:00Z"));

    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(180_000);
    });
    // Frozen while hidden so background tabs do not churn renders.
    expect(result.current).toBe(Date.parse("2026-12-09T12:01:00Z"));

    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(Date.parse("2026-12-09T12:04:00Z"));

    unmount();
  });
});
