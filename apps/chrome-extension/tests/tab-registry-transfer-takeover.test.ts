import { describe, expect, it, vi } from "vitest";

import { ChromeListeners } from "../src/chrome-listeners.js";
import type {
  ChromeApi,
  ChromeDebuggee,
  ChromeEvent,
  ChromeTab,
  ChromeTabChangeInfo,
  ChromeTabGroupColor,
  ChromeTabRemoveInfo,
} from "../src/chrome-types.js";
import type { OwnedTabSession } from "../src/owned-tab.js";
import { TabGroupManager } from "../src/tab-group-manager.js";
import { TabRegistry } from "../src/tab-registry.js";

class FakeEvent<TArgs extends unknown[]> implements ChromeEvent<TArgs> {
  readonly #listeners = new Set<(...args: TArgs) => void>();

  addListener(callback: (...args: TArgs) => void): void {
    this.#listeners.add(callback);
  }

  removeListener(callback: (...args: TArgs) => void): void {
    this.#listeners.delete(callback);
  }

  emit(...args: TArgs): void {
    for (const listener of [...this.#listeners]) {
      listener(...args);
    }
  }
}

interface MutableSession extends OwnedTabSession {
  closed: boolean;
  pausedForTakeover: boolean;
  readonly claimedTabIds: number[];
  readonly releasedTabIds: number[];
}

function createFakeSession(
  initial?: Partial<Pick<MutableSession, "closed" | "pausedForTakeover">>,
): MutableSession {
  const claimedTabIds: number[] = [];
  const releasedTabIds: number[] = [];
  return {
    closed: initial?.closed ?? false,
    pausedForTakeover: initial?.pausedForTakeover ?? false,
    claimedTabIds,
    releasedTabIds,
    tabClaimed(tab) {
      if (tab.id !== undefined) claimedTabIds.push(tab.id);
    },
    tabReleased(tabId) {
      releasedTabIds.push(tabId);
    },
    tabClosed() {},
    debuggerDetached() {},
    cdpEvent() {},
    userRequestedStop() {},
  };
}

function createHarness() {
  let nextGroupId = 10;
  const tabs = new Map<number, ChromeTab>();
  const ungroupedTabIds: number[] = [];
  const sessionStore = new Map<string, unknown>();

  const onCreated = new FakeEvent<[ChromeTab]>();
  const onRemoved = new FakeEvent<[number, ChromeTabRemoveInfo]>();
  const onUpdated = new FakeEvent<[number, ChromeTabChangeInfo, ChromeTab]>();
  const onActivated = new FakeEvent<[{ tabId: number; windowId: number }]>();
  const onGroupRemoved = new FakeEvent<
    [{ id: number; color: ChromeTabGroupColor; windowId: number }]
  >();
  const onDebuggerEvent = new FakeEvent<[ChromeDebuggee, string, unknown]>();
  const onDebuggerDetach = new FakeEvent<[ChromeDebuggee, string]>();

  const hooks: {
    onTabsGet?: (tabId: number) => Promise<void> | void;
    onDebuggerDetach?: (tabId: number | undefined) => Promise<void> | void;
  } = {};

  const api: ChromeApi = {
    runtime: {
      id: "test-ext-id",
      getURL: (p) => `chrome-extension://test-ext-id/${p}`,
      getManifest: () => ({ version: "0.1.1", name: "Linger" }),
      getPlatformInfo: async () => ({ os: "mac" }),
      sendMessage: async () => ({}),
      sendNativeMessage: () => undefined,
      connectNative: () => {
        throw new Error("unused");
      },
      onInstalled: new FakeEvent<[{ reason: string }]>(),
      onStartup: new FakeEvent<[]>(),
      onMessage: new FakeEvent(),
    },
    extension: {
      isAllowedFileSchemeAccess: async () => true,
    },
    action: {
      setIcon: async () => {},
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
      onClicked: new FakeEvent<[ChromeTab]>(),
    },
    tabs: {
      create: async (props) => {
        const id = tabs.size + 1;
        const tab: ChromeTab = {
          id,
          windowId: props.windowId ?? 1,
          url: props.url ?? "https://example.com",
          active: props.active ?? false,
        };
        tabs.set(id, tab);
        return tab;
      },
      get: async (tabId) => {
        await hooks.onTabsGet?.(tabId);
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`Missing tab ${String(tabId)}`);
        return tab;
      },
      query: async () => [...tabs.values()],
      update: async (tabId, props) => {
        const prev = tabs.get(tabId) ?? { id: tabId, windowId: 1 };
        const next: ChromeTab = { ...prev, ...props };
        tabs.set(tabId, next);
        return next;
      },
      remove: async (ids) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) {
          tabs.delete(id);
        }
      },
      group: async ({ groupId, tabIds }) => {
        const assigned = groupId ?? ++nextGroupId;
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const prev = tabs.get(id);
          if (prev) tabs.set(id, { ...prev, groupId: assigned });
        }
        return assigned;
      },
      ungroup: async (tabIds) => {
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          ungroupedTabIds.push(id);
          const prev = tabs.get(id);
          if (prev) tabs.set(id, { ...prev, groupId: -1 });
        }
      },
      onCreated,
      onRemoved,
      onUpdated,
      onActivated,
    },
    tabGroups: {
      query: async () => [],
      update: async (groupId, props) => ({
        id: groupId,
        windowId: 1,
        color: props.color ?? "purple",
        ...(props.title !== undefined ? { title: props.title } : {}),
      }),
      onRemoved: onGroupRemoved,
    },
    windows: {
      get: async (windowId) => ({
        id: windowId,
        type: "normal",
        state: "normal",
        focused: true,
      }),
      getCurrent: async () => ({
        id: 1,
        type: "normal",
        state: "normal",
        focused: true,
      }),
      getLastFocused: async () => ({
        id: 1,
        type: "normal",
        state: "normal",
        focused: true,
      }),
      getAll: async () => [
        { id: 1, type: "normal", state: "normal", focused: true },
      ],
      update: async (windowId, props) => ({
        id: windowId,
        type: "normal",
        state: "normal",
        focused: props.focused ?? true,
      }),
      onFocusChanged: new FakeEvent<[number]>(),
      onRemoved: new FakeEvent<[number]>(),
    },
    debugger: {
      attach: async () => {},
      detach: async (target) => {
        await hooks.onDebuggerDetach?.(target.tabId);
      },
      sendCommand: async () => ({}),
      getTargets: async () => [],
      onEvent: onDebuggerEvent,
      onDetach: onDebuggerDetach,
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      session: {
        get: async (key) =>
          typeof key === "string" ? { [key]: sessionStore.get(key) } : {},
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
        },
        remove: async (key) => {
          for (const k of Array.isArray(key) ? key : [key])
            sessionStore.delete(k);
        },
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => true,
      onAlarm: new FakeEvent<[{ name: string }]>(),
    },
  };

  const listeners = new ChromeListeners();
  const registry = new TabRegistry(api, listeners);
  const groups = new TabGroupManager(api, registry, listeners);
  listeners.setEnabled(true);

  return {
    api,
    registry,
    groups,
    tabs,
    ungroupedTabIds,
    sessionStore,
    onUpdated,
    hooks,
  };
}

describe("TabRegistry.transfer() and TabGroupManager concurrent takeover guards (#1183)", () => {
  it("skips cleanly on entry without releasing previous owner when target is already paused for takeover", async () => {
    const h = createHarness();
    await Promise.all([h.registry.ready, h.groups.ready]);

    const from = createFakeSession();
    const to = createFakeSession({ pausedForTakeover: true });
    const tab: ChromeTab = {
      id: 101,
      windowId: 1,
      url: "https://example.com/a",
    };
    h.tabs.set(101, tab);
    h.registry.claim(tab, from, { announce: false, createdByExtension: false });

    const transferred = await h.registry.transfer(tab, to);
    expect(transferred).toBe(false);
    expect(h.registry.ownerOf(101)).toBe(from);
    expect(from.releasedTabIds).toEqual([]);
    expect(to.claimedTabIds).toEqual([]);
  });

  it("skips cleanly without throwing when to.pausedForTakeover flips true during release()", async () => {
    const h = createHarness();
    await Promise.all([h.registry.ready, h.groups.ready]);

    const from = createFakeSession();
    const to = createFakeSession();
    const tab: ChromeTab = {
      id: 102,
      windowId: 1,
      url: "https://example.com/b",
    };
    h.tabs.set(102, tab);
    h.registry.claim(tab, from, { announce: false, createdByExtension: false });
    await h.registry.ownedTab(102)!.attach("1.3");

    let tabsGetCalled = false;
    h.hooks.onTabsGet = () => {
      tabsGetCalled = true;
    };
    h.hooks.onDebuggerDetach = () => {
      // Simulate human takeover starting while release() is awaiting debugger detach.
      to.pausedForTakeover = true;
    };

    const transferred = await h.registry.transfer(tab, to);
    expect(transferred).toBe(false);
    expect(h.registry.ownerOf(102)).toBeUndefined();
    expect(to.claimedTabIds).toEqual([]);
    expect(tabsGetCalled).toBe(false);
  });

  it("skips cleanly without throwing when to.pausedForTakeover flips true during tabs.get()", async () => {
    const h = createHarness();
    await Promise.all([h.registry.ready, h.groups.ready]);

    const to = createFakeSession();
    const tab: ChromeTab = {
      id: 103,
      windowId: 1,
      url: "https://example.com/c",
    };
    h.tabs.set(103, tab);

    h.hooks.onTabsGet = (tabId) => {
      if (tabId === 103) {
        // Simulate human takeover flipping pausedForTakeover after release() while awaiting tabs.get().
        to.pausedForTakeover = true;
      }
    };

    const transferred = await h.registry.transfer(tab, to);
    expect(transferred).toBe(false);
    expect(h.registry.ownerOf(103)).toBeUndefined();
    expect(to.claimedTabIds).toEqual([]);
  });

  it("returns true and claims the tab when session remains active across all awaits", async () => {
    const h = createHarness();
    await Promise.all([h.registry.ready, h.groups.ready]);

    const to = createFakeSession();
    const tab: ChromeTab = {
      id: 104,
      windowId: 1,
      url: "https://example.com/d",
    };
    h.tabs.set(104, tab);

    const transferred = await h.registry.transfer(tab, to, {
      announce: false,
      createdByExtension: false,
    });
    expect(transferred).toBe(true);
    expect(h.registry.ownerOf(104)).toBe(to);
  });

  it("ungroups a dragged tab cleanly in TabGroupManager when takeover starts mid-transfer", async () => {
    const h = createHarness();
    await Promise.all([h.registry.ready, h.groups.ready]);

    const sole = createFakeSession();
    h.groups.register(sole);
    const initialTab: ChromeTab = {
      id: 201,
      windowId: 1,
      url: "https://example.com/initial",
    };
    h.tabs.set(201, initialTab);
    h.registry.claim(initialTab, sole, {
      announce: false,
      createdByExtension: true,
    });

    let groupId = -1;
    await vi.waitFor(() => {
      const gid = h.tabs.get(201)?.groupId;
      expect(gid).toBeDefined();
      expect(gid).toBeGreaterThan(0);
      expect(h.sessionStore.get("lingerClientGroupIds")).toEqual([gid]);
      groupId = gid!;
    });

    const draggedTab: ChromeTab = {
      id: 202,
      windowId: 1,
      url: "https://example.com/dragged",
      groupId,
    };
    h.tabs.set(202, draggedTab);

    let getCount = 0;
    h.hooks.onTabsGet = (tabId) => {
      if (tabId === 202) {
        getCount += 1;
        // 1st get is inside #onTabChangedGroup; 2nd get is inside TabRegistry.transfer().
        if (getCount === 2) {
          sole.pausedForTakeover = true;
        }
      }
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      h.onUpdated.emit(202, { groupId }, draggedTab);

      await vi.waitFor(() => {
        expect(h.ungroupedTabIds).toContain(202);
      });
      expect(h.registry.ownerOf(202)).toBeUndefined();
      expect(h.tabs.get(202)?.groupId).toBe(-1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("ungroups a dragged tab when sole session is already paused or closes mid-transfer, but never ungroups if another session claimed it", async () => {
    const h = createHarness();
    await Promise.all([h.registry.ready, h.groups.ready]);

    const sole = createFakeSession();
    const other = createFakeSession();
    h.groups.register(sole);
    const initialTab: ChromeTab = {
      id: 301,
      windowId: 1,
      url: "https://example.com/root",
    };
    h.tabs.set(301, initialTab);
    h.registry.claim(initialTab, sole, {
      announce: false,
      createdByExtension: true,
    });

    let groupId = -1;
    await vi.waitFor(() => {
      const gid = h.tabs.get(301)?.groupId;
      expect(gid).toBeDefined();
      expect(gid).toBeGreaterThan(0);
      expect(h.sessionStore.get("lingerClientGroupIds")).toEqual([gid]);
      groupId = gid!;
    });

    // Case 1: sole is already paused for takeover when user drags tab 302 into group.
    sole.pausedForTakeover = true;
    const pausedDrag: ChromeTab = {
      id: 302,
      windowId: 1,
      url: "https://example.com/paused-drag",
      groupId,
    };
    h.tabs.set(302, pausedDrag);
    h.onUpdated.emit(302, { groupId }, pausedDrag);
    await vi.waitFor(() => {
      expect(h.ungroupedTabIds).toContain(302);
    });
    expect(h.registry.ownerOf(302)).toBeUndefined();
    expect(h.tabs.get(302)?.groupId).toBe(-1);

    // Case 2: sole is active, but another session claims tab 303 mid-transfer -> must NOT ungroup tab 303.
    sole.pausedForTakeover = false;
    const contestedTab: ChromeTab = {
      id: 303,
      windowId: 1,
      url: "https://example.com/contested",
      groupId,
    };
    h.tabs.set(303, contestedTab);
    let getCount303 = 0;
    h.hooks.onTabsGet = (tabId) => {
      if (tabId === 303) {
        getCount303 += 1;
        if (getCount303 === 2) {
          h.registry.claim(contestedTab, other, {
            announce: false,
            createdByExtension: false,
          });
        }
      }
    };
    h.onUpdated.emit(303, { groupId }, contestedTab);
    await vi.waitFor(() => {
      expect(h.registry.ownerOf(303)).toBe(other);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.ungroupedTabIds).not.toContain(303);
    expect(h.tabs.get(303)?.groupId).toBe(groupId);

    // Case 3: sole closes mid-transfer -> tab 304 is ungrouped cleanly.
    const closingDrag: ChromeTab = {
      id: 304,
      windowId: 1,
      url: "https://example.com/closing-drag",
      groupId,
    };
    h.tabs.set(304, closingDrag);
    let getCount304 = 0;
    h.hooks.onTabsGet = (tabId) => {
      if (tabId === 304) {
        getCount304 += 1;
        if (getCount304 === 2) {
          sole.closed = true;
        }
      }
    };
    h.onUpdated.emit(304, { groupId }, closingDrag);
    await vi.waitFor(() => {
      expect(h.ungroupedTabIds).toContain(304);
    });
    expect(h.registry.ownerOf(304)).toBeUndefined();
    expect(h.tabs.get(304)?.groupId).toBe(-1);
  });
});
