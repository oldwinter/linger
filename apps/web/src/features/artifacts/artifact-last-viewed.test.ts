// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { StrictMode, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ARTIFACT_LAST_VIEWED_STORAGE_KEY,
  advanceArtifactLastViewed,
  clearArtifactLastViewedStorage,
  getArtifactLastViewed,
  readArtifactLastViewedMap,
  setArtifactLastViewed,
  useArtifactLastViewedSession,
} from "./artifact-last-viewed";

describe("artifact-last-viewed persistence & LRU", () => {
  beforeEach(() => {
    clearArtifactLastViewedStorage();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
  });

  it("enforces bounded LRU eviction at maxEntries", () => {
    for (let i = 1; i <= 15; i += 1) {
      setArtifactLastViewed(`doc-${i}`, i, { maxEntries: 10, now: i * 100 });
    }
    const map = readArtifactLastViewedMap();
    expect(Object.keys(map)).toHaveLength(10);
    expect(map["doc-1"]).toBeUndefined();
    expect(map["doc-5"]).toBeUndefined();
    expect(map["doc-6"]?.versionNumber).toBe(6);
    expect(map["doc-15"]?.versionNumber).toBe(15);
  });

  it("handles corrupted JSON, prototype pollution keys, and unavailable storage safely", () => {
    window.localStorage.setItem(
      ARTIFACT_LAST_VIEWED_STORAGE_KEY,
      "{broken-json",
    );
    expect(Object.keys(readArtifactLastViewedMap())).toEqual([]);

    window.localStorage.setItem(
      ARTIFACT_LAST_VIEWED_STORAGE_KEY,
      JSON.stringify({
        __proto__: { updatedAt: 1, versionNumber: 9 },
        constructor: { updatedAt: 1, versionNumber: 9 },
        "doc-valid": { updatedAt: 1000, versionNumber: 3 },
        "doc-bad-ver": { updatedAt: 1000, versionNumber: 0 },
        "doc-bad-type": "not-an-object",
      }),
    );
    const parsed = readArtifactLastViewedMap();
    expect(parsed["doc-valid"]).toEqual({ updatedAt: 1000, versionNumber: 3 });
    expect(parsed["doc-bad-ver"]).toBeUndefined();
    expect(parsed["doc-bad-type"]).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsed, "constructor")).toBe(
      false,
    );

    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readArtifactLastViewedMap(throwingStorage)).toEqual({});
    expect(
      setArtifactLastViewed("doc-1", 2, { storage: throwingStorage }),
    ).toEqual(expect.objectContaining({ versionNumber: 2 }));
  });

  it("retries with a shrunk map when QuotaExceededError occurs on setItem", () => {
    let calls = 0;
    let stored = JSON.stringify({
      "doc-1": { updatedAt: 10, versionNumber: 1 },
      "doc-2": { updatedAt: 20, versionNumber: 1 },
      "doc-3": { updatedAt: 30, versionNumber: 1 },
    });
    const quotaStorage = {
      getItem: () => stored,
      removeItem: () => {
        stored = "";
      },
      setItem: (_key: string, value: string) => {
        calls += 1;
        if (calls === 1) {
          throw new Error("QuotaExceededError");
        }
        stored = value;
      },
    };

    setArtifactLastViewed("doc-4", 2, { now: 40, storage: quotaStorage });
    expect(calls).toBe(2);
    const saved = JSON.parse(stored) as Record<
      string,
      { versionNumber: number }
    >;
    expect(saved["doc-4"]?.versionNumber).toBe(2);
    expect(Object.keys(saved).length).toBeLessThan(4);
  });

  it("advances only when incoming version is newer", () => {
    setArtifactLastViewed("doc-a", 4, { now: 100 });
    expect(advanceArtifactLastViewed("doc-a", 2)?.versionNumber).toBe(4);
    expect(advanceArtifactLastViewed("doc-a", 5)?.versionNumber).toBe(5);
  });
});

describe("useArtifactLastViewedSession lifecycle invariant", () => {
  beforeEach(() => {
    clearArtifactLastViewedStorage();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
  });

  it("initializes silently on first visit without showing a change banner", () => {
    const { result } = renderHook(() =>
      useArtifactLastViewedSession({
        artifactId: "doc-first",
        latestVersionNumber: 3,
      }),
    );

    expect(result.current.baselineVersionNumber).toBeNull();
    expect(getArtifactLastViewed("doc-first")?.versionNumber).toBe(3);
  });

  it("preserves baselineVersion while viewing under StrictMode and advances on markAsRead or unmount", async () => {
    setArtifactLastViewed("doc-updated", 1, { now: 100 });

    const strictWrapper = ({ children }: { children: ReactNode }) =>
      createElement(StrictMode, null, children);

    const { result, unmount } = renderHook(
      () =>
        useArtifactLastViewedSession({
          artifactId: "doc-updated",
          latestVersionNumber: 3,
        }),
      { wrapper: strictWrapper },
    );

    // Must NOT overwrite stored v1 while the user is actively viewing v3.
    expect(result.current.baselineVersionNumber).toBe(1);
    expect(getArtifactLastViewed("doc-updated")?.versionNumber).toBe(1);

    // Flush microtasks to verify StrictMode double-mount cleanup did NOT advance storage.
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.baselineVersionNumber).toBe(1);
    expect(getArtifactLastViewed("doc-updated")?.versionNumber).toBe(1);

    // Genuine unmount advances lastViewedVersion cleanly.
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(getArtifactLastViewed("doc-updated")?.versionNumber).toBe(3);
  });

  it("advances lastViewedVersion and clears banner immediately on markAsRead", () => {
    setArtifactLastViewed("doc-read", 2, { now: 100 });
    const { result } = renderHook(() =>
      useArtifactLastViewedSession({
        artifactId: "doc-read",
        latestVersionNumber: 4,
      }),
    );

    expect(result.current.baselineVersionNumber).toBe(2);
    act(() => {
      result.current.markAsRead();
    });
    expect(result.current.baselineVersionNumber).toBeNull();
    expect(getArtifactLastViewed("doc-read")?.versionNumber).toBe(4);
  });
});
