// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clampComposerCustomHeight,
  COMPOSER_RESIZE_MAX_CAP_PX,
  COMPOSER_RESIZE_MIN_HEIGHT_PX,
  COMPOSER_UX_HEIGHT_STORAGE_KEY,
  COMPOSER_UX_SCROLL_MODE_STORAGE_KEY,
  computeComposerMaxHeight,
  getComposerCustomHeight,
  getStreamingScrollMode,
  resetComposerUxPreferencesForTest,
  setComposerCustomHeight,
  setStreamingScrollMode,
  syncComposerUxPreferencesFromStorageForTest,
  useComposerCustomHeight,
  useStreamingScrollMode,
} from "./composer-ux-preferences";

describe("composer-ux-preferences", () => {
  beforeEach(() => {
    localStorage.clear();
    resetComposerUxPreferencesForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetComposerUxPreferencesForTest();
  });

  it("defaults to follow_bottom and auto-height when storage is empty", () => {
    expect(getStreamingScrollMode()).toBe("follow_bottom");
    expect(getComposerCustomHeight()).toBeNull();
  });

  it("persists and reloads streaming scroll mode and composer height", () => {
    setStreamingScrollMode("stay_at_prompt");
    setComposerCustomHeight(220.4);

    expect(localStorage.getItem(COMPOSER_UX_SCROLL_MODE_STORAGE_KEY)).toBe(
      "stay_at_prompt",
    );
    expect(
      JSON.parse(localStorage.getItem(COMPOSER_UX_HEIGHT_STORAGE_KEY)!),
    ).toEqual({ heightPx: 220, version: 1 });

    syncComposerUxPreferencesFromStorageForTest();
    expect(getStreamingScrollMode()).toBe("stay_at_prompt");
    expect(getComposerCustomHeight()).toBe(220);

    setComposerCustomHeight(null);
    expect(localStorage.getItem(COMPOSER_UX_HEIGHT_STORAGE_KEY)).toBeNull();
    expect(getComposerCustomHeight()).toBeNull();
  });

  it("falls back safely on corrupt JSON, wrong schema version, and out-of-range numbers", () => {
    const invalidHeightPayloads = [
      "not-json{{{",
      "null",
      "[]",
      JSON.stringify({ heightPx: 180, version: 2 }),
      JSON.stringify({ heightPx: "180", version: 1 }),
      JSON.stringify({ heightPx: Number.NaN, version: 1 }),
      JSON.stringify({ heightPx: -40, version: 1 }),
      JSON.stringify({ heightPx: 12, version: 1 }),
      JSON.stringify({ heightPx: 9999, version: 1 }),
    ];

    for (const payload of invalidHeightPayloads) {
      localStorage.setItem(COMPOSER_UX_HEIGHT_STORAGE_KEY, payload);
      syncComposerUxPreferencesFromStorageForTest();
      expect(getComposerCustomHeight()).toBeNull();
    }

    localStorage.setItem(COMPOSER_UX_SCROLL_MODE_STORAGE_KEY, "invalid_mode");
    syncComposerUxPreferencesFromStorageForTest();
    expect(getStreamingScrollMode()).toBe("follow_bottom");
  });

  it("computes and clamps composer height within [minHeight, min(560, floor(vh * 0.55))]", () => {
    // Tall monitor: capped at 560px (1200 * 0.55 = 660 > 560)
    expect(computeComposerMaxHeight(1200)).toBe(COMPOSER_RESIZE_MAX_CAP_PX);
    expect(clampComposerCustomHeight(700, 1200)).toBe(560);

    // Medium laptop: capped at floor(800 * 0.55) = 440px
    expect(computeComposerMaxHeight(800)).toBe(440);
    expect(clampComposerCustomHeight(520, 800)).toBe(440);

    // Short split window: capped at floor(500 * 0.55) = 275px
    expect(computeComposerMaxHeight(500)).toBe(275);
    expect(clampComposerCustomHeight(340, 500)).toBe(275);

    // Lower bound clamped to minHeight
    expect(clampComposerCustomHeight(10, 800)).toBe(
      COMPOSER_RESIZE_MIN_HEIGHT_PX,
    );
    expect(clampComposerCustomHeight(Number.NaN, 800)).toBe(
      COMPOSER_RESIZE_MIN_HEIGHT_PX,
    );
  });

  it("synchronizes both preferences across browser tabs via storage events", () => {
    const scrollHook = renderHook(() => useStreamingScrollMode());
    const heightHook = renderHook(() => useComposerCustomHeight());

    expect(scrollHook.result.current[0]).toBe("follow_bottom");
    expect(heightHook.result.current[0]).toBeNull();

    act(() => {
      localStorage.setItem(
        COMPOSER_UX_SCROLL_MODE_STORAGE_KEY,
        "stay_at_prompt",
      );
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: COMPOSER_UX_SCROLL_MODE_STORAGE_KEY,
          newValue: "stay_at_prompt",
        }),
      );
    });
    expect(scrollHook.result.current[0]).toBe("stay_at_prompt");

    act(() => {
      const nextRaw = JSON.stringify({ heightPx: 310, version: 1 });
      localStorage.setItem(COMPOSER_UX_HEIGHT_STORAGE_KEY, nextRaw);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: COMPOSER_UX_HEIGHT_STORAGE_KEY,
          newValue: nextRaw,
        }),
      );
    });
    expect(heightHook.result.current[0]).toBe(310);

    // Clearing storage across tabs restores defaults.
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(scrollHook.result.current[0]).toBe("follow_bottom");
    expect(heightHook.result.current[0]).toBeNull();
  });

  it("keeps in-memory state when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    expect(() => setStreamingScrollMode("stay_at_prompt")).not.toThrow();
    expect(() => setComposerCustomHeight(200)).not.toThrow();
    expect(getStreamingScrollMode()).toBe("stay_at_prompt");
    expect(getComposerCustomHeight()).toBe(200);
  });
});
