import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutKey,
  parseChoice,
  trialDuration,
  useLayoutPreference,
  useRevealHeld,
} from "./preference";
import { agentRow, duplicateActors, groupByHost } from "./layout";
import { layoutFinding } from "./finding";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function installStorage() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  vi.stubGlobal("localStorage", storage);
  return storage;
}

const permanent = { variant: "B", expiresAt: null, reveal: true } as const;

describe("Agent sidebar preferences", () => {
  it("expires on the exact deadline across rerenders and a restart and permits retention", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T00:00:00Z"));
    installStorage();
    const first = renderHook(() => useLayoutPreference("first"));
    const expiresAt = Date.now() + trialDuration;
    act(() => {
      first.result.current.save({ ...permanent, expiresAt });
    });
    act(() => {
      vi.advanceTimersByTime(86_399_999);
    });
    first.rerender();
    expect(first.result.current.expired).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(first.result.current.expired).toBe(true);
    first.unmount();
    const reopened = renderHook(() => useLayoutPreference("first"));
    expect(reopened.result.current.expired).toBe(true);
    act(() => {
      reopened.result.current.save(permanent);
    });
    expect(reopened.result.current.expired).toBe(false);
    expect(reopened.result.current.choice).toEqual(permanent);
    act(() => {
      reopened.result.current.save(null);
    });
    expect(reopened.result.current.choice).toBeNull();
  });

  it("isolates tenants, accounts and devices and observes storage events", () => {
    const storage = installStorage();
    const key = layoutKey("north", "amy", "desk");
    const view = renderHook((scope: string) => useLayoutPreference(scope), {
      initialProps: key,
    });
    act(() => {
      view.result.current.save(permanent);
    });
    for (const scope of [
      layoutKey("south", "amy", "desk"),
      layoutKey("north", "bob", "desk"),
      layoutKey("north", "amy", "studio"),
      layoutKey("north", "amy", undefined),
    ]) {
      view.rerender(scope);
      expect(view.result.current.choice).toBeNull();
    }
    view.rerender(key);
    expect(view.result.current.choice).toEqual(permanent);
    storage.removeItem(key);
    act(() => {
      window.dispatchEvent(new Event("storage"));
    });
    expect(view.result.current.choice).toBeNull();
  });

  it("reports blocked writes, preserves existing state and can retry", () => {
    const storage = installStorage();
    const { result } = renderHook(() => useLayoutPreference("key"));
    vi.spyOn(storage, "setItem").mockImplementationOnce(() => {
      throw new Error("full");
    });
    expect(result.current.save(permanent)).toBe(false);
    expect(result.current.choice).toBeNull();
    act(() => {
      expect(result.current.save(permanent)).toBe(true);
    });
    expect(result.current.choice).toEqual(permanent);
  });

  it("treats invalid or incomplete stored data as the original layout", () => {
    for (const value of [
      "",
      "{",
      "null",
      '{"variant":"A"}',
      JSON.stringify({ ...permanent, expiresAt: -1 }),
      JSON.stringify({ ...permanent, variant: "C" }),
    ]) {
      expect(parseChoice(value)).toBeNull();
    }
  });

  it("releases Alt on keyup, blur, hiding the tab or disabling the layout", () => {
    const view = renderHook((enabled: boolean) => useRevealHeld(enabled), {
      initialProps: true,
    });
    const down = () =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Alt", altKey: true }),
      );
    for (const release of [
      () => window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" })),
      () => window.dispatchEvent(new Event("blur")),
      () => document.dispatchEvent(new Event("visibilitychange")),
    ]) {
      act(() => {
        down();
      });
      view.rerender(true);
      expect(view.result.current).toBe(true);
      act(() => {
        release();
      });
      expect(view.result.current).toBe(false);
    }
    act(() => {
      down();
    });
    view.rerender(false);
    view.rerender(true);
    expect(view.result.current).toBe(false);
  });
});

describe("Agent layout identity", () => {
  function row(id: string, displayName: string, host: string) {
    return agentRow(
      { id, display_name: displayName, tenant_id: "test", kind: "agent" },
      {
        computer: {
          computerId: host,
          displayName: host,
          shortLabel: host,
          online: host === "one",
          isThisComputer: host === "one",
          isRemoteTeammate: false,
          tone: "rain",
        },
      },
    );
  }
  it("counts offline and case-folded names, groups only duplicates and binds targets to a placement", () => {
    const rows = [
      row("a", "Nova", "one"),
      row("b", "NoVa ", "two"),
      row("c", "Iris", "one"),
    ];
    expect(rows[0]!.key).not.toBe(row("a", "Nova", "two").key);
    const duplicates = duplicateActors(rows);
    expect(duplicates).toEqual(new Set(["a", "b"]));
    expect(
      groupByHost(rows, (r) =>
        duplicates.has(r.actor.id) ? r.identity?.computer : undefined,
      ).map((group) => group.computer?.computerId),
    ).toEqual(["one", "two", undefined]);
    expect(duplicateActors(rows.slice(0, 1)).size).toBe(0);
  });

  it("exports only a deterministic intake finding for the selected controls", () => {
    expect(layoutFinding("B", true)).toMatchObject({
      schema_version: 1,
      autonomy_tier: "yellow",
      owner_role: "feature-ideation",
      summary: expect.stringContaining("I prefer B."),
    });
    expect(layoutFinding("B", true).id).not.toEqual(
      layoutFinding("B", false).id,
    );
  });
});
