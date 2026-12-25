import { afterEach, describe, expect, it, vi } from "vitest";

import { LingerExtensionController } from "../src/background.js";
import type { RelayChannel } from "../src/channel.js";
import { ChromeListeners } from "../src/chrome-listeners.js";
import type {
  ChromeApi,
  ChromeDebuggee,
  ChromeEvent,
  ChromeMessageSender,
  ChromePort,
  ChromeTab,
  ChromeTabChangeInfo,
  ChromeTabGroupColor,
  ChromeTabRemoveInfo,
} from "../src/chrome-types.js";
import { ConnectionBroker } from "../src/connection-broker.js";
import { MAX_TAKEOVER_DURATION_SEC } from "../src/constants.js";
import { TabGroupManager } from "../src/tab-group-manager.js";
import { TabRegistry } from "../src/tab-registry.js";
import { renderPopup } from "../src/ui/popup.js";

class TestEvent<TArgs extends unknown[]> implements ChromeEvent<TArgs> {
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

class FakeChannel implements RelayChannel {
  closed = false;
  closeReason?: string;
  readonly events: Array<{ method: string; params: unknown[] }> = [];
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;

  sendEvent(method: string, params: unknown[]): void {
    this.events.push({ method, params });
  }

  async invoke(method: string, params: unknown[]): Promise<unknown> {
    if (!this.onCommand) throw new Error("No command handler");
    return await this.onCommand(method, params);
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.onClose?.();
  }
}

function createHarness(options?: {
  readonly failAttachTabIds?: Set<number>;
  readonly emitOnDetachDuringDetach?: boolean;
}) {
  let nextTabId = 100;
  let nextGroupId = 10;
  const tabs = new Map<number, ChromeTab>();
  const groups = new Map<
    number,
    { windowId: number; color: ChromeTabGroupColor; title?: string }
  >();
  const attachedTabs = new Set<number>();
  const groupUpdates: Array<{
    id: number;
    color?: ChromeTabGroupColor;
    title?: string;
  }> = [];
  const badgeUpdates: Array<{ tabId?: number; text: string }> = [];
  const debuggerCalls: Array<{
    op: "attach" | "detach" | "sendCommand";
    tabId?: number;
    method?: string;
    version?: string;
  }> = [];
  const removedTabIds: number[] = [];
  const localData = new Map<string, unknown>([
    [
      "lingerGrants",
      [
        {
          grantId: "grant-1",
          computerId: "comp-1",
          computerName: "Studio Mac",
          approvedAt: "2026-12-07T00:00:00Z",
        },
      ],
    ],
  ]);
  const sessionData = new Map<string, unknown>();

  const onCreated = new TestEvent<[ChromeTab]>();
  const onRemoved = new TestEvent<[number, ChromeTabRemoveInfo]>();
  const onUpdated = new TestEvent<[number, ChromeTabChangeInfo, ChromeTab]>();
  const onActivated = new TestEvent<[{ tabId: number; windowId: number }]>();
  const onGroupRemoved = new TestEvent<
    [{ id: number; color: ChromeTabGroupColor; windowId: number }]
  >();
  const onDebuggerEvent = new TestEvent<[ChromeDebuggee, string, unknown]>();
  const onDebuggerDetach = new TestEvent<[ChromeDebuggee, string]>();
  const onMessage = new TestEvent<
    [unknown, ChromeMessageSender, (response?: unknown) => void]
  >();
  const portOnMessage = new TestEvent<[unknown]>();
  const portOnDisconnect = new TestEvent<[ChromePort]>();
  const port: ChromePort = {
    name: "com.heylinger.computer",
    postMessage: vi.fn(),
    disconnect: () => portOnDisconnect.emit(port),
    onMessage: portOnMessage,
    onDisconnect: portOnDisconnect,
  };

  let tabsCreateGate:
    | { resolve: () => void; promise: Promise<void> }
    | undefined;

  const api: ChromeApi = {
    runtime: {
      id: "dlcekmdooeiimphejbclfcgfcgdamaee",
      getURL: (p) => `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
      getManifest: () => ({ version: "0.1.1", name: "Linger" }),
      getPlatformInfo: async () => ({ os: "mac" }),
      sendMessage: async () => ({}),
      sendNativeMessage: (_host, _msg, cb) => cb({ ok: true }),
      connectNative: () => port,
      onInstalled: new TestEvent<[{ reason: string }]>(),
      onStartup: new TestEvent<[]>(),
      onMessage,
    },
    extension: {
      isAllowedFileSchemeAccess: async () => true,
    },
    action: {
      setIcon: async () => {},
      setBadgeText: async (details) => {
        badgeUpdates.push(details);
      },
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
      onClicked: new TestEvent<[ChromeTab]>(),
    },
    tabs: {
      create: async (props) => {
        if (tabsCreateGate) {
          await tabsCreateGate.promise;
        }
        const id = ++nextTabId;
        const tab: ChromeTab = {
          id,
          windowId: props.windowId ?? 1,
          url: props.url ?? "https://app.example.com/login",
          active: props.active ?? false,
        };
        tabs.set(id, tab);
        return tab;
      },
      get: async (tabId) => {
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
          removedTabIds.push(id);
          tabs.delete(id);
        }
      },
      group: async ({ groupId, tabIds }) => {
        const assigned = groupId ?? ++nextGroupId;
        let windowId = 1;
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const prev = tabs.get(id);
          if (prev) {
            tabs.set(id, { ...prev, groupId: assigned });
            if (prev.windowId !== undefined) windowId = prev.windowId;
          }
        }
        if (!groups.has(assigned)) {
          groups.set(assigned, { windowId, color: "purple" });
        }
        return assigned;
      },
      ungroup: async (tabIds) => {
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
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
      query: async (queryInfo) => {
        const result: Array<{
          id: number;
          windowId: number;
          color: ChromeTabGroupColor;
          title?: string;
        }> = [];
        for (const [id, info] of groups.entries()) {
          if (
            queryInfo.windowId !== undefined &&
            info.windowId !== queryInfo.windowId
          ) {
            continue;
          }
          const hasTabs = [...tabs.values()].some((tab) => tab.groupId === id);
          if (!hasTabs) continue;
          result.push({ id, ...info });
        }
        return result;
      },
      update: async (id, props) => {
        groupUpdates.push({ id, ...props });
        const prev = groups.get(id) ?? {
          windowId: 1,
          color: "purple" as ChromeTabGroupColor,
        };
        const next = {
          windowId: prev.windowId,
          color: props.color ?? prev.color,
          ...(props.title !== undefined
            ? { title: props.title }
            : prev.title !== undefined
              ? { title: prev.title }
              : {}),
        };
        groups.set(id, next);
        return {
          id,
          windowId: next.windowId,
          color: next.color,
          title: next.title,
        };
      },
      onRemoved: onGroupRemoved,
    },
    windows: {
      get: async (id) => ({ id, type: "normal", state: "normal" }),
      getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
      getLastFocused: async () => ({ id: 1, type: "normal", state: "normal" }),
      getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
      update: async (id) => ({ id, type: "normal", state: "normal" }),
      onFocusChanged: new TestEvent<[number]>(),
    },
    debugger: {
      attach: async (target, version) => {
        debuggerCalls.push({ op: "attach", tabId: target.tabId, version });
        if (
          target.tabId !== undefined &&
          options?.failAttachTabIds?.has(target.tabId)
        ) {
          throw new Error("Another debugger is already attached to this tab");
        }
        if (target.tabId !== undefined) attachedTabs.add(target.tabId);
      },
      detach: async (target) => {
        debuggerCalls.push({ op: "detach", tabId: target.tabId });
        if (target.tabId !== undefined) {
          attachedTabs.delete(target.tabId);
          if (options?.emitOnDetachDuringDetach) {
            onDebuggerDetach.emit({ tabId: target.tabId }, "target_closed");
          }
        }
      },
      sendCommand: async (target, method) => {
        debuggerCalls.push({ op: "sendCommand", tabId: target.tabId, method });
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 1 };
        }
        return {};
      },
      getTargets: async () => [],
      onEvent: onDebuggerEvent,
      onDetach: onDebuggerDetach,
    },
    storage: {
      local: {
        get: async (key) =>
          typeof key === "string" ? { [key]: localData.get(key) } : {},
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) localData.set(k, v);
        },
        remove: async () => {},
      },
      session: {
        get: async (key) =>
          typeof key === "string" ? { [key]: sessionData.get(key) } : {},
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) sessionData.set(k, v);
        },
        remove: async () => {},
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => true,
      onAlarm: new TestEvent<[{ name: string }]>(),
    },
  };

  return {
    api,
    tabs,
    attachedTabs,
    groupUpdates,
    badgeUpdates,
    debuggerCalls,
    removedTabIds,
    onCreated,
    onRemoved,
    onUpdated,
    onDebuggerEvent,
    onDebuggerDetach,
    onMessage,
    port,
    portOnMessage,
    pauseTabsCreate: () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      tabsCreateGate = { promise, resolve };
      return () => {
        tabsCreateGate = undefined;
        resolve();
      };
    },
  };
}

class FakeElement {
  id = "";
  className = "";
  textContent = "";
  type = "";
  disabled = false;
  checked = false;
  onclick: (() => void) | null = null;
  readonly children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly #classes = new Set<string>();
  readonly #listeners = new Map<string, Array<() => void>>();

  readonly classList = {
    add: (...names: string[]) => {
      for (const n of names) this.#classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.#classes.delete(n);
    },
    contains: (name: string) => this.#classes.has(name),
  };

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  appendChild(node: FakeElement): FakeElement {
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }

  addEventListener(event: string, listener: () => void): void {
    const existing = this.#listeners.get(event) ?? [];
    existing.push(listener);
    this.#listeners.set(event, existing);
  }

  click(): void {
    if (this.disabled) return;
    this.onclick?.();
    for (const fn of this.#listeners.get("click") ?? []) fn();
  }

  toggleCheck(next: boolean): void {
    if (this.disabled) return;
    this.checked = next;
    for (const fn of this.#listeners.get("change") ?? []) fn();
  }

  findByAction(action: string): FakeElement | undefined {
    if (this.attrs.get("data-action") === action) return this;
    for (const child of this.children) {
      const hit = child.findByAction(action);
      if (hit) return hit;
    }
    return undefined;
  }

  findCheckbox(): FakeElement | undefined {
    if (this.type === "checkbox") return this;
    for (const child of this.children) {
      const hit = child.findCheckbox();
      if (hit) return hit;
    }
    return undefined;
  }

  collectText(): string {
    return [this.textContent, ...this.children.map((c) => c.collectText())]
      .filter(Boolean)
      .join(" ");
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Human Takeover 10s (#08 light)", () => {
  it("physically detaches debugger, blocks bidirectional CDP, skips OAuth popups, bumps navGeneration, and cleanly resumes", async () => {
    const h = createHarness({ emitOnDetachDuringDetach: true });
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(h.api, listeners);
    const groups = new TabGroupManager(h.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channel = new FakeChannel();
    const broker = new ConnectionBroker(
      h.api,
      registry,
      groups,
      listeners,
      async () => channel,
    );

    const sessionId = await broker.connectDirect(
      "ws://127.0.0.1:41001/extension",
      {
        grantId: "grant-1",
        clientName: "Checkout Agent",
        background: false,
      },
    );
    const tabId = broker.status()[0]!.tabIds[0]!;
    h.tabs.set(tabId, {
      id: tabId,
      windowId: 1,
      url: "https://app.example.com/login",
      active: true,
    });
    await channel.invoke("chrome.debugger.attach", [{ tabId }, "1.3"]);
    expect(h.attachedTabs.has(tabId)).toBe(true);

    const owned = registry.ownedTab(tabId)!;
    const genBeforePause = owned.navGeneration;

    // Wait for initial purple tab group registration.
    await vi.waitFor(() => {
      expect(h.groupUpdates.some((u) => u.color === "purple")).toBe(true);
    });

    // Start 10s human takeover.
    const summary = await broker.startHumanTakeover(sessionId, {
      expectedGrantId: "grant-1",
      durationSec: 10,
    });
    expect(summary.phase).toBe("active");
    expect(summary.remainingSec).toBe(10);
    expect(summary.autoResume).toBe(false);
    expect(summary.detachedTabCount).toBe(1);

    // Debugger is physically detached (not just soft-gated) and session stays open.
    expect(h.attachedTabs.has(tabId)).toBe(false);
    expect(channel.closed).toBe(false);
    expect(owned.pausedForTakeover).toBe(true);
    expect(owned.navGeneration).toBeGreaterThan(genBeforePause);
    expect(
      channel.events.filter(
        (e) =>
          e.method === "chrome.debugger.onDetach" &&
          e.params[1] === "human_takeover",
      ),
    ).toHaveLength(1);

    // Tab group turns warm yellow and toolbar badge shows 10s.
    expect(h.groupUpdates.at(-1)?.color).toBe("yellow");
    expect(h.groupUpdates.at(-1)?.title).toContain("You");
    expect(h.badgeUpdates.some((b) => b.text === "10s")).toBe(true);

    // ALL inbound relay commands are hard-blocked during takeover.
    await expect(
      channel.invoke("chrome.debugger.sendCommand", [
        { tabId },
        "Runtime.evaluate",
        { expression: "document.querySelector('input[type=password]').value" },
      ]),
    ).rejects.toThrow(/human takeover/u);
    await expect(
      channel.invoke("chrome.debugger.attach", [{ tabId }, "1.3"]),
    ).rejects.toThrow(/human takeover/u);
    await expect(
      channel.invoke("chrome.debugger.detach", [{ tabId }]),
    ).rejects.toThrow(/human takeover/u);
    await expect(
      channel.invoke("chrome.tabs.create", [{ url: "https://example.com" }]),
    ).rejects.toThrow(/human takeover/u);
    await expect(channel.invoke("chrome.tabs.remove", [tabId])).rejects.toThrow(
      /human takeover/u,
    );

    // Outbound late buffered CDP events (e.g. password keystrokes / auth headers) are dropped.
    const eventsBefore = channel.events.length;
    h.onDebuggerEvent.emit({ tabId }, "Network.requestWillBeSent", {
      request: { postData: "password=super-secret&otp=123456" },
    });
    expect(channel.events).toHaveLength(eventsBefore);

    // Child OAuth popup opened from the paused tab MUST NOT be claimed or announced!
    const oauthPopup: ChromeTab = {
      id: 999,
      windowId: 1,
      openerTabId: tabId,
      url: "https://accounts.google.com/o/oauth2/v2/auth",
      active: true,
    };
    h.tabs.set(999, oauthPopup);
    h.onCreated.emit(oauthPopup);
    expect(registry.ownerOf(999)).toBeUndefined();
    expect(
      channel.events.some(
        (e) =>
          e.method === "chrome.tabs.onCreated" &&
          (e.params[0] as ChromeTab).id === 999,
      ),
    ).toBe(false);

    // Navigating during takeover bumps navGeneration and does NOT leak/re-announce.
    const genBeforeNav = owned.navGeneration;
    const afterLoginTab: ChromeTab = {
      id: tabId,
      windowId: 1,
      url: "https://app.example.com/dashboard",
      active: true,
    };
    h.tabs.set(tabId, afterLoginTab);
    h.onUpdated.emit(
      tabId,
      { url: "https://app.example.com/dashboard" },
      afterLoginTab,
    );
    expect(owned.navGeneration).toBeGreaterThan(genBeforeNav);
    expect(channel.events).toHaveLength(eventsBefore);

    // Hand back: re-checks isDebuggableTab, advances navGeneration, re-attaches with "1.3".
    const genBeforeResume = owned.navGeneration;
    const resumed = await broker.resumeHumanTakeover(sessionId, "grant-1");
    expect(resumed.resumed).toBe(true);
    expect(resumed.reattachedTabIds).toEqual([tabId]);
    expect(resumed.releasedRestrictedTabIds).toEqual([]);
    expect(h.attachedTabs.has(tabId)).toBe(true);
    expect(owned.pausedForTakeover).toBe(false);
    expect(owned.navGeneration).toBeGreaterThan(genBeforeResume);
    expect(h.groupUpdates.at(-1)?.color).toBe("purple");
    expect(h.groupUpdates.at(-1)?.title).toBe("LingerX Assistant");
    expect(broker.status()[0]?.takeover).toBeUndefined();

    // CDP commands work again post-resume.
    await expect(
      channel.invoke("chrome.debugger.sendCommand", [
        { tabId },
        "Page.getLayoutMetrics",
      ]),
    ).resolves.toEqual({});

    broker.disconnectAll("done");
  });

  it("refuses to re-attach and releases tabs that landed on a restricted URL before or during hand-back", async () => {
    const h = createHarness();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(h.api, listeners);
    const groups = new TabGroupManager(h.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channel = new FakeChannel();
    const broker = new ConnectionBroker(
      h.api,
      registry,
      groups,
      listeners,
      async () => channel,
    );

    const sessionId = await broker.connectDirect(
      "ws://127.0.0.1:41002/extension",
      {
        grantId: "grant-1",
        clientName: "Login Agent",
        background: true,
      },
    );
    const tabId = broker.status()[0]!.tabIds[0]!;
    await channel.invoke("chrome.debugger.attach", [{ tabId }, "1.3"]);
    await broker.startHumanTakeover(sessionId, { durationSec: 10 });

    // Simulate a TOCTOU jump to a privileged URL without a prior onUpdated event.
    h.tabs.set(tabId, {
      id: tabId,
      windowId: 1,
      url: "https://app.example.com/ok",
      pendingUrl: "chrome://settings/passwords",
      active: true,
    });
    const attachCountBefore = h.debuggerCalls.filter(
      (c) => c.op === "attach",
    ).length;

    const resumed = await broker.resumeHumanTakeover(sessionId);
    expect(resumed.resumed).toBe(true);
    expect(resumed.reattachedTabIds).toEqual([]);
    expect(resumed.releasedRestrictedTabIds).toEqual([tabId]);
    expect(registry.ownerOf(tabId)).toBeUndefined();
    expect(h.debuggerCalls.filter((c) => c.op === "attach").length).toBe(
      attachCountBefore,
    );

    broker.disconnectAll("done");
  });

  it("stays safely detached at 0s by default (awaiting_handback), supports +10s capped at 120s, and only auto-resumes when explicitly opted in", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(h.api, listeners);
    const groups = new TabGroupManager(h.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channel = new FakeChannel();
    const broker = new ConnectionBroker(
      h.api,
      registry,
      groups,
      listeners,
      async () => channel,
    );

    const sessionId = await broker.connectDirect(
      "ws://127.0.0.1:41003/extension",
      {
        grantId: "grant-1",
        clientName: "OTP Agent",
        background: true,
      },
    );
    const tabId = broker.status()[0]!.tabIds[0]!;
    await channel.invoke("chrome.debugger.attach", [{ tabId }, "1.3"]);

    await broker.startHumanTakeover(sessionId, { durationSec: 10 });
    expect(h.attachedTabs.has(tabId)).toBe(false);

    // Advance 11 seconds: default autoResume=false MUST stay detached!
    await vi.advanceTimersByTimeAsync(11_000);
    expect(h.attachedTabs.has(tabId)).toBe(false);
    expect(broker.status()[0]?.takeover?.phase).toBe("awaiting_handback");
    expect(broker.status()[0]?.takeover?.remainingSec).toBe(0);
    expect(h.badgeUpdates.at(-1)?.text).toBe("HOLD");

    // Extending from awaiting_handback returns cleanly to active and caps at 120s.
    let extended = await broker.extendHumanTakeover(sessionId, { addSec: 10 });
    expect(extended.phase).toBe("active");
    expect(extended.remainingSec).toBe(10);
    for (let i = 0; i < 6; i += 1) {
      extended = await broker.extendHumanTakeover(sessionId, { addSec: 60 });
    }
    expect(extended.remainingSec).toBeLessThanOrEqual(
      MAX_TAKEOVER_DURATION_SEC,
    );

    // Non-finite numbers are rejected.
    await expect(
      broker.extendHumanTakeover(sessionId, { addSec: Number.NaN }),
    ).rejects.toThrow(/finite number/u);
    await expect(
      broker.startHumanTakeover(sessionId, {
        durationSec: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow(/finite number/u);

    // Now start a 5s window with explicit autoResume=true -> resumes automatically at 0s.
    await broker.startHumanTakeover(sessionId, {
      durationSec: 5,
      autoResume: true,
    });
    await vi.advanceTimersByTimeAsync(5_500);
    expect(h.attachedTabs.has(tabId)).toBe(true);
    expect(broker.status()[0]?.takeover).toBeUndefined();

    broker.disconnectAll("done");
  });

  it("rolls back sibling tabs when one tab fails re-attach and never re-attaches on Stop abort", async () => {
    const failAttachTabIds = new Set<number>();
    const h = createHarness({ failAttachTabIds });
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(h.api, listeners);
    const groups = new TabGroupManager(h.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channel = new FakeChannel();
    const broker = new ConnectionBroker(
      h.api,
      registry,
      groups,
      listeners,
      async () => channel,
    );

    const sessionId = await broker.connectDirect(
      "ws://127.0.0.1:41004/extension",
      {
        grantId: "grant-1",
        clientName: "MultiTab Agent",
        background: true,
      },
    );
    const tab1 = broker.status()[0]!.tabIds[0]!;
    const tab2Created = (await channel.invoke("chrome.tabs.create", [
      { url: "https://app.example.com/step2" },
    ])) as ChromeTab;
    const tab2 = tab2Created.id!;

    await channel.invoke("chrome.debugger.attach", [{ tabId: tab1 }, "1.3"]);
    await channel.invoke("chrome.debugger.attach", [{ tabId: tab2 }, "1.3"]);
    await broker.startHumanTakeover(sessionId, { durationSec: 10 });

    // Simulate Chrome DevTools open on tab2 during hand-back.
    failAttachTabIds.add(tab2);
    const failed = await broker.resumeHumanTakeover(sessionId);
    expect(failed.resumed).toBe(false);
    expect(failed.failedTabIds).toEqual([tab2]);
    expect(failed.error).toMatch(/DevTools/u);
    // Sibling tab1 was rolled back cleanly (zero split-brain half-attached state).
    expect(h.attachedTabs.has(tab1)).toBe(false);
    expect(h.attachedTabs.has(tab2)).toBe(false);
    expect(broker.status()[0]?.takeover?.phase).toBe("awaiting_handback");

    // One-click Stop during takeover NEVER calls debugger.attach again.
    const attachesBeforeStop = h.debuggerCalls.filter(
      (c) => c.op === "attach",
    ).length;
    expect(broker.disconnectSession(sessionId, "User aborted")).toBe(true);
    expect(broker.status()).toHaveLength(0);
    expect(h.debuggerCalls.filter((c) => c.op === "attach").length).toBe(
      attachesBeforeStop,
    );
  });

  it("removes orphaned tab if chrome.tabs.create was in-flight when takeover started", async () => {
    const h = createHarness();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(h.api, listeners);
    const groups = new TabGroupManager(h.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channel = new FakeChannel();
    const broker = new ConnectionBroker(
      h.api,
      registry,
      groups,
      listeners,
      async () => channel,
    );

    const sessionId = await broker.connectDirect(
      "ws://127.0.0.1:41005/extension",
      {
        grantId: "grant-1",
        clientName: "Race Agent",
        background: true,
      },
    );

    const releaseCreate = h.pauseTabsCreate();
    const createPromise = channel.invoke("chrome.tabs.create", [
      { url: "https://app.example.com/slow" },
    ]);
    await broker.startHumanTakeover(sessionId, { durationSec: 10 });
    releaseCreate();

    await expect(createPromise).rejects.toThrow(/human takeover/u);
    expect(h.removedTabIds.length).toBeGreaterThanOrEqual(1);
    expect(broker.status()[0]?.tabIds).toHaveLength(1);

    broker.disconnectAll("done");
  });

  it("enforces #assertTrustedSender across all 4 takeover runtime messages (blocks webpages, subframes, agent tabs, and spoofed URLs)", async () => {
    const h = createHarness();
    const channel = new FakeChannel();
    new LingerExtensionController(h.api, async () => channel);

    await vi.waitFor(() => {
      expect(h.port.postMessage).toHaveBeenCalled();
    });

    h.portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-1",
      ticket: "tkt-sec-1",
      relay_url: "ws://127.0.0.1:41006/extension",
      client_name: "Guarded Agent",
      background: true,
    });

    const sendFrom = async (
      message: Record<string, unknown>,
      sender: ChromeMessageSender,
    ): Promise<Record<string, unknown>> =>
      await new Promise((resolve) => {
        h.onMessage.emit(message, sender, (reply) =>
          resolve(reply as Record<string, unknown>),
        );
      });

    const popupSender: ChromeMessageSender = {
      id: h.api.runtime.id,
      url: h.api.runtime.getURL("popup.html"),
      frameId: 0,
    };

    let sessionId = "";
    let ownedTabId = 0;
    await vi.waitFor(async () => {
      const state = await sendFrom({ type: "getManageState" }, popupSender);
      const sessions = state["sessions"] as Array<{
        id: string;
        tabIds: number[];
      }>;
      expect(sessions).toHaveLength(1);
      sessionId = sessions[0]!.id;
      ownedTabId = sessions[0]!.tabIds[0]!;
    });

    const takeoverMessages: Array<Record<string, unknown>> = [
      { type: "startHumanTakeover", sessionId, durationSec: 10 },
      { type: "extendHumanTakeover", sessionId, addSec: 10 },
      { type: "setTakeoverAutoResume", sessionId, autoResume: true },
      { type: "resumeHumanTakeover", sessionId },
    ];

    const untrustedSenders: Array<{
      label: string;
      sender: ChromeMessageSender;
    }> = [
      {
        label: "webpage / foreign sender id",
        sender: { id: "evil-ext-id", url: "https://evil.example/login" },
      },
      {
        label: "subframe inside extension page",
        sender: {
          id: h.api.runtime.id,
          url: h.api.runtime.getURL("popup.html"),
          frameId: 1,
        },
      },
      {
        label: "agent-controlled tab",
        sender: {
          id: h.api.runtime.id,
          url: h.api.runtime.getURL("popup.html"),
          tab: { id: ownedTabId, windowId: 1 },
        },
      },
      {
        label: "prefix-spoofed popup URL",
        sender: {
          id: h.api.runtime.id,
          url: `${h.api.runtime.getURL("popup.html")}.evil`,
        },
      },
      {
        label: "disallowed extension page (connect.html)",
        sender: {
          id: h.api.runtime.id,
          url: h.api.runtime.getURL("connect.html"),
        },
      },
    ];

    for (const msg of takeoverMessages) {
      for (const { sender } of untrustedSenders) {
        const res = await sendFrom(msg, sender);
        expect(res["ok"]).toBe(false);
      }
    }

    // Mismatched grantId is rejected even from trusted popup.
    const wrongGrant = await sendFrom(
      {
        type: "startHumanTakeover",
        sessionId,
        grantId: "grant-other",
        durationSec: 10,
      },
      popupSender,
    );
    expect(wrongGrant["ok"]).toBe(false);

    // Control characters in sessionId are rejected.
    const badChars = await sendFrom(
      { type: "startHumanTakeover", sessionId: `${sessionId}\n` },
      popupSender,
    );
    expect(badChars["ok"]).toBe(false);

    // Trusted popup succeeds across start -> extend -> toggle -> resume.
    const started = await sendFrom(
      {
        type: "startHumanTakeover",
        sessionId,
        grantId: "grant-1",
        durationSec: 10,
      },
      popupSender,
    );
    expect(started["ok"]).toBe(true);

    const extended = await sendFrom(
      { type: "extendHumanTakeover", sessionId, addSec: 10 },
      {
        id: h.api.runtime.id,
        url: `${h.api.runtime.getURL("manage.html")}?tab=sessions`,
      },
    );
    expect(extended["ok"]).toBe(true);

    const toggled = await sendFrom(
      { type: "setTakeoverAutoResume", sessionId, autoResume: false },
      popupSender,
    );
    expect(toggled["ok"]).toBe(true);

    const resumed = await sendFrom(
      { type: "resumeHumanTakeover", sessionId, grantId: "grant-1" },
      popupSender,
    );
    expect(resumed["ok"]).toBe(true);
    expect(resumed["resumed"]).toBe(true);

    await sendFrom({ type: "disconnectAllSessions" }, popupSender);
    h.port.disconnect();
  });

  it("renders popup takeover banner, countdown, +10s, auto hand-back toggle, Hand back, and cleans up timers on pagehide", async () => {
    vi.useFakeTimers();
    const elements = new Map<string, FakeElement>();
    for (const id of [
      "group-info",
      "group-title",
      "group-privacy",
      "status-dot",
      "status-text",
      "status-sub",
      "pending-section",
      "pending-label",
      "pending-code",
      "open-pair-btn",
      "takeover-section",
      "sessions-section",
      "sessions-list",
      "stop-all-divider",
      "stop-all-btn",
      "manage-btn",
      "file-access-btn",
    ]) {
      const el = new FakeElement();
      el.id = id;
      elements.set(id, el);
    }

    const windowListeners = new Map<string, Array<() => void>>();
    const sentMessages: Array<Record<string, unknown>> = [];
    let paused = false;
    let expiresAtMs = Date.now() + 10_000;
    let autoResume = false;

    vi.stubGlobal("document", {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: () => new FakeElement(),
    });
    vi.stubGlobal("window", {
      close: vi.fn(),
      addEventListener: (event: string, fn: () => void) => {
        const list = windowListeners.get(event) ?? [];
        list.push(fn);
        windowListeners.set(event, list);
      },
    });
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
          sentMessages.push(msg);
          if (msg["type"] === "getManageState") {
            return {
              ok: true,
              daemonReachable: true,
              fileAccess: true,
              grants: [],
              sessions: [
                {
                  id: "s-1",
                  grantId: "g-1",
                  clientName: "Checkout Agent",
                  tabIds: [42],
                  ...(paused
                    ? {
                        takeover: {
                          phase:
                            expiresAtMs <= Date.now()
                              ? "awaiting_handback"
                              : "active",
                          startedAt: new Date(Date.now()).toISOString(),
                          expiresAt: new Date(expiresAtMs).toISOString(),
                          remainingSec: Math.max(
                            0,
                            Math.ceil((expiresAtMs - Date.now()) / 1_000),
                          ),
                          durationSec: 10,
                          autoResume,
                          detachedTabCount: 1,
                        },
                      }
                    : {}),
                },
              ],
            };
          }
          if (msg["type"] === "startHumanTakeover") {
            paused = true;
            expiresAtMs = Date.now() + 10_000;
            return { ok: true };
          }
          if (msg["type"] === "extendHumanTakeover") {
            expiresAtMs += 10_000;
            return { ok: true };
          }
          if (msg["type"] === "setTakeoverAutoResume") {
            autoResume = Boolean(msg["autoResume"]);
            return { ok: true };
          }
          if (msg["type"] === "resumeHumanTakeover") {
            paused = false;
            return { ok: true, resumed: true };
          }
          return { ok: true };
        }),
      },
    });

    await renderPopup();
    const sessionsList = elements.get("sessions-list")!;
    const takeoverBtn = sessionsList.children[0]!.findByAction("takeover")!;
    expect(takeoverBtn.textContent).toBe("Take over 10s");

    // Click Take over 10s -> amber banner renders with privacy notice & controls.
    takeoverBtn.click();
    await vi.waitFor(() => {
      expect(
        elements.get("takeover-section")!.classList.contains("hidden"),
      ).toBe(false);
    });
    const banner = elements.get("takeover-section")!.children[0]!;
    const bannerText = banner.collectText();
    expect(bannerText).toContain("You are in control · Hand back when done");
    expect(bannerText).toContain("Debugger detached");
    expect(bannerText).not.toContain("!");

    // Toggle opt-in auto hand-back.
    const checkbox = banner.findCheckbox()!;
    expect(checkbox.checked).toBe(false);
    checkbox.toggleCheck(true);
    await vi.waitFor(() => {
      expect(
        sentMessages.some(
          (m) =>
            m["type"] === "setTakeoverAutoResume" && m["autoResume"] === true,
        ),
      ).toBe(true);
    });

    // Click +10s extend.
    banner.findByAction("extend")!.click();
    await vi.waitFor(() => {
      expect(elements.get("status-sub")!.textContent).toBe("20s");
    });

    // Click Hand back -> returns to normal running state.
    elements
      .get("takeover-section")!
      .children[0]!.findByAction("resume")!
      .click();
    await vi.waitFor(() => {
      expect(
        elements.get("takeover-section")!.classList.contains("hidden"),
      ).toBe(true);
      expect(elements.get("status-text")!.textContent).toBe("Running 1 Task");
    });

    // Verify pagehide cleans up timers cleanly.
    for (const fn of windowListeners.get("pagehide") ?? []) fn();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts queued Input.dispatchMouseEvent during takeover and keeps shared tab group purple until all sessions pause", async () => {
    const h = createHarness();
    let releaseFirstMouse!: () => void;
    const origSend = h.api.debugger.sendCommand;
    let blockNextMouse = false;
    (
      h.api.debugger as { sendCommand: ChromeApi["debugger"]["sendCommand"] }
    ).sendCommand = async (target, method, params) => {
      if (blockNextMouse && method === "Input.dispatchMouseEvent") {
        blockNextMouse = false;
        await new Promise<void>((resolve) => {
          releaseFirstMouse = resolve;
        });
      }
      return await origSend(target, method, params);
    };

    const listeners = new ChromeListeners();
    const registry = new TabRegistry(h.api, listeners);
    const groups = new TabGroupManager(h.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const ch1 = new FakeChannel();
    const ch2 = new FakeChannel();
    let idx = 0;
    const broker = new ConnectionBroker(
      h.api,
      registry,
      groups,
      listeners,
      async () => (idx++ === 0 ? ch1 : ch2),
    );

    const s1 = await broker.connectDirect("ws://127.0.0.1:41007/a", {
      grantId: "grant-1",
      clientName: "Alpha",
      background: true,
    });
    const s2 = await broker.connectDirect("ws://127.0.0.1:41007/b", {
      grantId: "grant-1",
      clientName: "Beta",
      background: true,
    });
    const tab1 = broker.status().find((s) => s.id === s1)!.tabIds[0]!;
    await ch1.invoke("chrome.debugger.attach", [{ tabId: tab1 }, "1.3"]);

    await vi.waitFor(() => {
      expect(h.groupUpdates.some((u) => u.color === "purple")).toBe(true);
    });

    // Queue two mouse events: first holds the per-tab mouse queue while takeover starts.
    blockNextMouse = true;
    const firstClick = ch1.invoke("chrome.debugger.sendCommand", [
      { tabId: tab1 },
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 10, y: 10 },
    ]);
    const queuedRelease = ch1.invoke("chrome.debugger.sendCommand", [
      { tabId: tab1 },
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: 10, y: 10 },
    ]);

    const queuedReleaseResult = queuedRelease.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    await vi.waitFor(() => {
      expect(releaseFirstMouse).toBeDefined();
    });
    const takeoverPromise = broker.startHumanTakeover(s1, { durationSec: 10 });
    releaseFirstMouse();
    await takeoverPromise;
    await firstClick.catch(() => {});
    const releaseOutcome = await queuedReleaseResult;
    expect(releaseOutcome.ok).toBe(false);
    if (!releaseOutcome.ok) {
      expect(releaseOutcome.message).toMatch(/human takeover|aborted/u);
    }

    // Shared group stays purple while Beta is still actively running.
    expect(h.groupUpdates.at(-1)?.color).toBe("purple");

    // Pausing Beta too flips the shared group to yellow.
    await broker.startHumanTakeover(s2, { durationSec: 10 });
    expect(h.groupUpdates.at(-1)?.color).toBe("yellow");

    // Resuming Alpha restores the shared group back to purple immediately.
    await broker.resumeHumanTakeover(s1);
    expect(h.groupUpdates.at(-1)?.color).toBe("purple");

    broker.disconnectAll("done");
  });
});
