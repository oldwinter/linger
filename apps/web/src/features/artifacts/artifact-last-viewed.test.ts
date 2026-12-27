// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { StrictMode, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ARTIFACT_LAST_VIEWED_STORAGE_KEY,
  advanceArtifactLastViewed,
  buildArtifactLastViewedKey,
  clearArtifactLastViewedStorage,
  getArtifactLastViewed,
  readArtifactLastViewedMap,
  setArtifactLastViewed,
  useArtifactLastViewedSession,
} from "./artifact-last-viewed";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    get length() {
      return store.size;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function installWorkingLocalStorage(): () => void {
  try {
    const existing = window.localStorage;
    if (
      existing &&
      typeof existing.getItem === "function" &&
      typeof existing.setItem === "function" &&
      typeof existing.removeItem === "function"
    ) {
      existing.setItem("__probe__", "1");
      existing.removeItem("__probe__");
      return () => undefined;
    }
  } catch {
    // Fall through to in-memory Storage shim when Node's experimental
    // localStorage hides jsdom's storage under default `vitest run`.
  }
  const originalWinDesc = Object.getOwnPropertyDescriptor(
    window,
    "localStorage",
  );
  const memory = createMemoryStorage();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: memory,
  });
  return () => {
    if (originalWinDesc) {
      Object.defineProperty(window, "localStorage", originalWinDesc);
    }
  };
}

let restoreStorage: (() => void) | null = null;

describe("artifact-last-viewed persistence & LRU", () => {
  beforeEach(() => {
    restoreStorage = installWorkingLocalStorage();
    clearArtifactLastViewedStorage();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
    restoreStorage?.();
    restoreStorage = null;
  });

  it("enforces bounded LRU eviction at maxEntries", () => {
    for (let i = 1; i <= 15; i += 1) {
      setArtifactLastViewed(`doc-${i}`, i, { maxEntries: 10, now: i * 100 });
    }
    const map = readArtifactLastViewedMap();
    expect(Object.keys(map)).toHaveLength(10);
    expect(map[buildArtifactLastViewedKey("doc-1")]).toBeUndefined();
    expect(map[buildArtifactLastViewedKey("doc-5")]).toBeUndefined();
    expect(map[buildArtifactLastViewedKey("doc-6")]?.versionNumber).toBe(6);
    expect(map[buildArtifactLastViewedKey("doc-15")]?.versionNumber).toBe(15);
  });

  it("isolates lastViewedVersion state across tenants and rooms sharing the same artifactId", () => {
    setArtifactLastViewed("doc-shared", 1, {
      now: 100,
      roomId: "room-alpha",
      tenantId: "tenant-1",
    });
    setArtifactLastViewed("doc-shared", 4, {
      now: 200,
      roomId: "room-beta",
      tenantId: "tenant-1",
    });
    setArtifactLastViewed("doc-shared", 9, {
      now: 300,
      roomId: "room-alpha",
      tenantId: "tenant-2",
    });

    expect(
      getArtifactLastViewed("doc-shared", {
        roomId: "room-alpha",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(1);
    expect(
      getArtifactLastViewed("doc-shared", {
        roomId: "room-beta",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(4);
    expect(
      getArtifactLastViewed("doc-shared", {
        roomId: "room-alpha",
        tenantId: "tenant-2",
      })?.versionNumber,
    ).toBe(9);
  });

  it("handles corrupted JSON, prototype pollution keys, and unavailable storage safely", () => {
    window.localStorage.setItem(
      ARTIFACT_LAST_VIEWED_STORAGE_KEY,
      "{broken-json",
    );
    expect(Object.keys(readArtifactLastViewedMap())).toEqual([]);

    const validKey = buildArtifactLastViewedKey("doc-valid");
    window.localStorage.setItem(
      ARTIFACT_LAST_VIEWED_STORAGE_KEY,
      JSON.stringify({
        __proto__: { updatedAt: 1, versionNumber: 9 },
        constructor: { updatedAt: 1, versionNumber: 9 },
        [validKey]: { updatedAt: 1000, versionNumber: 3 },
        "doc-bad-ver": { updatedAt: 1000, versionNumber: 0 },
        "doc-bad-type": "not-an-object",
      }),
    );
    const parsed = readArtifactLastViewedMap();
    expect(parsed[validKey]).toEqual({ updatedAt: 1000, versionNumber: 3 });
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
      [buildArtifactLastViewedKey("doc-1")]: {
        updatedAt: 10,
        versionNumber: 1,
      },
      [buildArtifactLastViewedKey("doc-2")]: {
        updatedAt: 20,
        versionNumber: 1,
      },
      [buildArtifactLastViewedKey("doc-3")]: {
        updatedAt: 30,
        versionNumber: 1,
      },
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
    expect(saved[buildArtifactLastViewedKey("doc-4")]?.versionNumber).toBe(2);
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
    restoreStorage = installWorkingLocalStorage();
    clearArtifactLastViewedStorage();
  });

  afterEach(() => {
    clearArtifactLastViewedStorage();
    restoreStorage?.();
    restoreStorage = null;
  });

  it("initializes silently on first visit without showing a change banner", () => {
    const { result } = renderHook(() =>
      useArtifactLastViewedSession({
        artifactId: "doc-first",
        latestVersionNumber: 3,
        roomId: "room-1",
        tenantId: "tenant-1",
      }),
    );

    expect(result.current.baselineVersionNumber).toBeNull();
    expect(
      getArtifactLastViewed("doc-first", {
        roomId: "room-1",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(3);
  });

  it("preserves baselineVersion while viewing under StrictMode and advances on markAsRead or unmount", async () => {
    setArtifactLastViewed("doc-updated", 1, {
      now: 100,
      roomId: "room-1",
      tenantId: "tenant-1",
    });

    const strictWrapper = ({ children }: { children: ReactNode }) =>
      createElement(StrictMode, null, children);

    const { result, unmount } = renderHook(
      () =>
        useArtifactLastViewedSession({
          artifactId: "doc-updated",
          latestVersionNumber: 3,
          roomId: "room-1",
          tenantId: "tenant-1",
        }),
      { wrapper: strictWrapper },
    );

    // Must NOT overwrite stored v1 while the user is actively viewing v3.
    expect(result.current.baselineVersionNumber).toBe(1);
    expect(
      getArtifactLastViewed("doc-updated", {
        roomId: "room-1",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(1);

    // Flush microtasks to verify StrictMode double-mount cleanup did NOT advance storage.
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.baselineVersionNumber).toBe(1);
    expect(
      getArtifactLastViewed("doc-updated", {
        roomId: "room-1",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(1);

    // Genuine unmount advances lastViewedVersion cleanly.
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      getArtifactLastViewed("doc-updated", {
        roomId: "room-1",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(3);
  });

  it("advances lastViewedVersion and clears banner immediately on markAsRead", () => {
    setArtifactLastViewed("doc-read", 2, {
      now: 100,
      roomId: "room-1",
      tenantId: "tenant-1",
    });
    const { result } = renderHook(() =>
      useArtifactLastViewedSession({
        artifactId: "doc-read",
        latestVersionNumber: 4,
        roomId: "room-1",
        tenantId: "tenant-1",
      }),
    );

    expect(result.current.baselineVersionNumber).toBe(2);
    act(() => {
      result.current.markAsRead();
    });
    expect(result.current.baselineVersionNumber).toBeNull();
    expect(
      getArtifactLastViewed("doc-read", {
        roomId: "room-1",
        tenantId: "tenant-1",
      })?.versionNumber,
    ).toBe(4);
  });

  it("maintains independent session baselines across tenants for the same artifactId", () => {
    setArtifactLastViewed("doc-same", 1, {
      now: 100,
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    setArtifactLastViewed("doc-same", 3, {
      now: 100,
      roomId: "room-a",
      tenantId: "tenant-b",
    });

    const tenantA = renderHook(() =>
      useArtifactLastViewedSession({
        artifactId: "doc-same",
        latestVersionNumber: 3,
        roomId: "room-a",
        tenantId: "tenant-a",
      }),
    );
    const tenantB = renderHook(() =>
      useArtifactLastViewedSession({
        artifactId: "doc-same",
        latestVersionNumber: 3,
        roomId: "room-a",
        tenantId: "tenant-b",
      }),
    );

    expect(tenantA.result.current.baselineVersionNumber).toBe(1);
    expect(tenantB.result.current.baselineVersionNumber).toBeNull();
  });
});
