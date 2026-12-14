import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

import type { RelayChannel } from "./channel.js";
import { ChromeListeners } from "./chrome-listeners.js";
import type {
  ChromeApi,
  ChromeDebuggee,
  ChromeEvent,
  ChromeTab,
  ChromeTabChangeInfo,
  ChromeTabGroupColor,
  ChromeTabRemoveInfo,
} from "./chrome-types.js";
import { ConnectionBroker } from "./connection-broker.js";
import { isDebuggableTab } from "./owned-tab.js";
import { TabGroupManager } from "./tab-group-manager.js";
import { TabRegistry } from "./tab-registry.js";

const SLOTS = ["s1", "s2"] as const;
const USER_TAB_ID = 1;

type Slot = (typeof SLOTS)[number];

type Action =
  | { readonly op: "connect"; readonly slot: Slot }
  | { readonly op: "attach"; readonly slot: Slot; readonly tabId: number }
  | { readonly op: "startTakeover"; readonly slot: Slot }
  | {
      readonly op: "resumeTakeover";
      readonly slot: Slot;
      readonly failAttach: boolean;
    }
  | { readonly op: "disconnect"; readonly slot: Slot }
  | { readonly op: "navigateRestricted"; readonly tabId: number }
  | { readonly op: "transferTab"; readonly tabId: number; readonly slot: Slot }
  | { readonly op: "releaseTab"; readonly tabId: number }
  | {
      readonly op: "claimAndAttach";
      readonly tabId: number;
      readonly slot: Slot;
    };

interface ActionReply {
  readonly ok: boolean;
  readonly error?: string;
}

interface SessionView {
  readonly slot: Slot;
  readonly hasTakeover: boolean;
  readonly takeoverPhase?: string;
  readonly tabIds: readonly number[];
  readonly ownedPaused: readonly boolean[];
  readonly ownedAttached: readonly boolean[];
}

interface Snapshot {
  readonly sessions: readonly SessionView[];
  readonly attachedTabIds: readonly number[];
  readonly restrictedTabIds: readonly number[];
  readonly ownedTabIds: readonly number[];
  readonly unhandledTransferError?: string;
}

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

class FakeChannel implements RelayChannel {
  closed = false;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;

  sendEvent(): void {}

  async invoke(method: string, params: unknown[]): Promise<unknown> {
    if (!this.onCommand) throw new Error("No command handler");
    return await this.onCommand(method, params);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
}

interface BrokerApp {
  readonly broker: ConnectionBroker;
  readonly registry: TabRegistry;
  readonly tabs: Map<number, ChromeTab>;
  readonly attachedTabs: Set<number>;
  readonly onUpdated: FakeEvent<[number, ChromeTabChangeInfo, ChromeTab]>;
  readonly slotSessions: Map<Slot, { sessionId: string; channel: FakeChannel }>;
  failNextAttach: boolean;
  unhandledTransferError?: string;
}

function yieldMicrotask(): Promise<void> {
  return Promise.resolve();
}

function createBrokerApp(): BrokerApp {
  let nextTabId = 10;
  let nextGroupId = 1;
  const tabs = new Map<number, ChromeTab>([
    [
      USER_TAB_ID,
      {
        id: USER_TAB_ID,
        windowId: 1,
        url: "https://example.com",
        active: true,
      },
    ],
  ]);
  const attachedTabs = new Set<number>();
  const localStore = new Map<string, unknown>();
  const sessionStore = new Map<string, unknown>();
  const onCreated = new FakeEvent<[ChromeTab]>();
  const onRemoved = new FakeEvent<[number, ChromeTabRemoveInfo]>();
  const onUpdated = new FakeEvent<[number, ChromeTabChangeInfo, ChromeTab]>();
  const onActivated = new FakeEvent<[{ tabId: number; windowId: number }]>();
  const onFocusChanged = new FakeEvent<[number]>();
  const onWindowRemoved = new FakeEvent<[number]>();
  const onGroupRemoved = new FakeEvent<
    [{ id: number; color: ChromeTabGroupColor; windowId: number }]
  >();
  const onDebuggerEvent = new FakeEvent<[ChromeDebuggee, string, unknown]>();
  const onDebuggerDetach = new FakeEvent<[ChromeDebuggee, string]>();

  const slotSessions = new Map<
    Slot,
    { sessionId: string; channel: FakeChannel }
  >();
  let pendingChannel: FakeChannel | undefined;

  const appState = { failNextAttach: false };

  const api: ChromeApi = {
    runtime: {
      id: "ext-id",
      getURL: (p) => `chrome-extension://ext-id/${p}`,
      getManifest: () => ({ version: "0.1.0", name: "Linger" }),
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
        await yieldMicrotask();
        const id = ++nextTabId;
        const tab: ChromeTab = {
          id,
          windowId: props.windowId ?? 1,
          url: props.url ?? "about:blank",
          active: props.active ?? true,
        };
        tabs.set(id, tab);
        return tab;
      },
      get: async (tabId) => {
        await yieldMicrotask();
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`Missing tab ${String(tabId)}`);
        return tab;
      },
      query: async () => [...tabs.values()],
      update: async (tabId, props) => {
        await yieldMicrotask();
        const existing = tabs.get(tabId) ?? { id: tabId, windowId: 1 };
        const updated: ChromeTab = {
          ...existing,
          ...(props.url !== undefined ? { url: props.url } : {}),
          ...(props.active !== undefined ? { active: props.active } : {}),
        };
        tabs.set(tabId, updated);
        return updated;
      },
      remove: async (tabIds) => {
        await yieldMicrotask();
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const existed = tabs.delete(id);
          attachedTabs.delete(id);
          if (existed) {
            onRemoved.emit(id, { windowId: 1, isWindowClosing: false });
          }
        }
      },
      group: async ({ groupId, tabIds }) => {
        await yieldMicrotask();
        const assigned = groupId ?? ++nextGroupId;
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const existing = tabs.get(id);
          if (existing) tabs.set(id, { ...existing, groupId: assigned });
        }
        return assigned;
      },
      ungroup: async (tabIds) => {
        await yieldMicrotask();
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const existing = tabs.get(id);
          if (existing) tabs.set(id, { ...existing, groupId: -1 });
        }
      },
      onCreated,
      onRemoved,
      onUpdated,
      onActivated,
    },
    tabGroups: {
      query: async () => [],
      update: async (groupId, props) => {
        await yieldMicrotask();
        return {
          id: groupId,
          windowId: 1,
          color: props.color ?? "purple",
          ...(props.title !== undefined ? { title: props.title } : {}),
        };
      },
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
      onFocusChanged,
      onRemoved: onWindowRemoved,
    },
    debugger: {
      attach: async (target) => {
        await yieldMicrotask();
        if (appState.failNextAttach) {
          appState.failNextAttach = false;
          throw new Error("Another debugger is already attached");
        }
        if (target.tabId !== undefined) attachedTabs.add(target.tabId);
      },
      detach: async (target) => {
        await yieldMicrotask();
        if (target.tabId !== undefined) attachedTabs.delete(target.tabId);
      },
      sendCommand: async (_target, method) => {
        await yieldMicrotask();
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "overlay-1" };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-main" } } };
        }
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
          typeof key === "string" ? { [key]: localStore.get(key) } : {},
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) localStore.set(k, v);
        },
        remove: async (key) => {
          for (const k of Array.isArray(key) ? key : [key])
            localStore.delete(k);
        },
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
  const broker = new ConnectionBroker(
    api,
    registry,
    groups,
    listeners,
    async () => {
      await yieldMicrotask();
      const ch = new FakeChannel();
      pendingChannel = ch;
      return ch;
    },
  );

  const app: BrokerApp = {
    broker,
    registry,
    tabs,
    attachedTabs,
    onUpdated,
    slotSessions,
    get failNextAttach() {
      return appState.failNextAttach;
    },
    set failNextAttach(value: boolean) {
      appState.failNextAttach = value;
    },
  };

  // Patch connect helper to capture the opened channel via pendingChannel.
  const origConnectDirect = broker.connectDirect.bind(broker);
  broker.connectDirect = async (url, options) => {
    const id = await origConnectDirect(url, options);
    const ch = pendingChannel;
    if (ch) {
      slotSessions.set(options.grantId as Slot, { sessionId: id, channel: ch });
    }
    return id;
  };

  return app;
}

function sessionOfSlot(app: BrokerApp, slot: Slot) {
  const entry = app.slotSessions.get(slot);
  if (!entry) return undefined;
  const status = app.broker.status().find((s) => s.id === entry.sessionId);
  if (!status) return undefined;
  return { ...entry, status };
}

async function perform(app: BrokerApp, action: Action): Promise<ActionReply> {
  try {
    switch (action.op) {
      case "connect": {
        if (sessionOfSlot(app, action.slot)) return { ok: true };
        await app.broker.connectDirect("ws://127.0.0.1:9222/relay", {
          grantId: action.slot,
          clientName: `Agent ${action.slot}`,
          background: true,
        });
        return { ok: true };
      }
      case "attach": {
        const entry = sessionOfSlot(app, action.slot);
        if (!entry) return { ok: false, error: "no-session" };
        await entry.channel.invoke("chrome.debugger.attach", [
          { tabId: action.tabId },
          "1.3",
        ]);
        return { ok: true };
      }
      case "startTakeover": {
        const entry = sessionOfSlot(app, action.slot);
        if (!entry) return { ok: false, error: "no-session" };
        await app.broker.startHumanTakeover(entry.sessionId, {
          durationSec: 60,
          focusTab: false,
        });
        return { ok: true };
      }
      case "resumeTakeover": {
        const entry = sessionOfSlot(app, action.slot);
        if (!entry) return { ok: false, error: "no-session" };
        if (action.failAttach) app.failNextAttach = true;
        await app.broker.resumeHumanTakeover(entry.sessionId);
        return { ok: true };
      }
      case "disconnect": {
        const entry = sessionOfSlot(app, action.slot);
        if (!entry) return { ok: false, error: "no-session" };
        app.broker.disconnectSession(entry.sessionId);
        app.slotSessions.delete(action.slot);
        await yieldMicrotask();
        await yieldMicrotask();
        return { ok: true };
      }
      case "navigateRestricted": {
        const tab = app.tabs.get(action.tabId);
        if (!tab) return { ok: false, error: "no-tab" };
        const restricted: ChromeTab = { ...tab, url: "chrome://settings" };
        app.tabs.set(action.tabId, restricted);
        app.onUpdated.emit(
          action.tabId,
          { url: "chrome://settings" },
          restricted,
        );
        await yieldMicrotask();
        await yieldMicrotask();
        return { ok: true };
      }
      case "transferTab": {
        const tab = app.tabs.get(action.tabId);
        const entry = sessionOfSlot(app, action.slot);
        if (!tab || !entry) return { ok: false, error: "missing" };
        const owned = entry.status.tabIds
          .map((id) => app.registry.ownedTab(id))
          .find((item) => item !== undefined);
        const session = owned?.session;
        // Match TabGroupManager.#onTabChangedGroup's exact pre-call guard.
        if (!session || session.closed || session.pausedForTakeover) {
          return { ok: false, error: "session-unavailable" };
        }
        try {
          await app.registry.transfer(tab, session, {
            announce: true,
            createdByExtension: false,
          });
        } catch (error) {
          app.unhandledTransferError =
            error instanceof Error ? error.message : String(error);
          return { ok: false, error: app.unhandledTransferError };
        }
        return { ok: true };
      }
      case "releaseTab": {
        await app.registry.release(action.tabId);
        return { ok: true };
      }
      case "claimAndAttach": {
        const tab = app.tabs.get(action.tabId);
        const entry = sessionOfSlot(app, action.slot);
        if (!tab || !entry) return { ok: false, error: "missing" };
        const owned = entry.status.tabIds
          .map((id) => app.registry.ownedTab(id))
          .find((item) => item !== undefined);
        if (!owned || owned.session.closed || owned.session.pausedForTakeover) {
          return { ok: false, error: "session-unavailable" };
        }
        if (
          isDebuggableTab(tab) &&
          app.registry.ownerOf(action.tabId) === undefined
        ) {
          app.registry.claim(tab, owned.session, {
            announce: false,
            createdByExtension: false,
          });
          await app.registry.ownedTab(action.tabId)?.attach("1.3");
        }
        return { ok: true };
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const brokerHost = host<BrokerApp, Action, ActionReply, Snapshot>({
  async open() {
    const app = createBrokerApp();
    await app.registry.ready;
    return app;
  },
  act(app, action) {
    return perform(app, action);
  },
  round(app, actions) {
    return Promise.all(actions.map((action) => perform(app, action)));
  },
  async settle() {
    for (let i = 0; i < 6; i += 1) {
      await yieldMicrotask();
    }
  },
  observe(app) {
    const statuses = app.broker.status();
    const sessions: SessionView[] = [];
    for (const slot of SLOTS) {
      const status = statuses.find((s) => s.grantId === slot);
      if (!status) continue;
      const tabIds = [...status.tabIds].sort((a, b) => a - b);
      const ownedPaused = tabIds.map(
        (id) => app.registry.ownedTab(id)?.pausedForTakeover ?? false,
      );
      const ownedAttached = tabIds.map(
        (id) => app.registry.ownedTab(id)?.isAttached ?? false,
      );
      sessions.push({
        slot,
        hasTakeover: status.takeover !== undefined,
        ...(status.takeover ? { takeoverPhase: status.takeover.phase } : {}),
        tabIds,
        ownedPaused,
        ownedAttached,
      });
    }
    const ownedTabIds = [...app.tabs.keys()]
      .filter((id) => app.registry.ownedTab(id) !== undefined)
      .sort((a, b) => a - b);
    const restrictedTabIds = [...app.tabs.values()]
      .filter((tab) => tab.id !== undefined && !isDebuggableTab(tab))
      .map((tab) => tab.id!)
      .sort((a, b) => a - b);
    return {
      sessions,
      attachedTabIds: [...app.attachedTabs].sort((a, b) => a - b),
      restrictedTabIds,
      ownedTabIds,
      ...(app.unhandledTransferError !== undefined
        ? { unhandledTransferError: app.unhandledTransferError }
        : {}),
    };
  },
  close(app) {
    app.broker.disconnectAll("trial closed");
  },
});

export default test<Action, undefined, { broker: typeof brokerHost }>({
  id: "chrome-extension-broker",
  description:
    "Concurrent Chrome extension takeover, tab transfer, release, and restricted-URL navigation invariants",
  maxSteps: 12,
  concurrency: 2,
  hosts: { broker: brokerHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.broker;
    const activeBySlot = new Map(snap.sessions.map((s) => [s.slot, s]));
    const list: Choice<Action>[] = [];

    for (const slot of SLOTS) {
      const session = activeBySlot.get(slot);
      if (!session) {
        list.push(choice<Action>({ op: "connect", slot }, 3));
        continue;
      }
      for (const tabId of session.tabIds) {
        list.push(choice<Action>({ op: "attach", slot, tabId }, 2));
        list.push(choice<Action>({ op: "navigateRestricted", tabId }));
      }
      list.push(choice<Action>({ op: "startTakeover", slot }, 3));
      if (session.hasTakeover) {
        list.push(
          choice<Action>({ op: "resumeTakeover", slot, failAttach: false }, 2),
        );
        list.push(
          choice<Action>({ op: "resumeTakeover", slot, failAttach: true }),
        );
      }
      list.push(
        choice<Action>({ op: "transferTab", tabId: USER_TAB_ID, slot }, 3),
      );
      for (const other of snap.sessions) {
        if (other.slot !== slot) {
          for (const tabId of other.tabIds) {
            list.push(choice<Action>({ op: "transferTab", tabId, slot }, 2));
            list.push(choice<Action>({ op: "releaseTab", tabId }, 2));
            list.push(choice<Action>({ op: "claimAndAttach", tabId, slot }, 2));
          }
        }
      }
      list.push(choice<Action>({ op: "disconnect", slot }));
    }

    return list;
  },
  act(w, action) {
    w.hosts.broker.send(action);
  },
  check(w) {
    const snap = w.snapshots.broker;
    const attached = new Set(snap.attachedTabIds);
    const owned = new Set(snap.ownedTabIds);

    assert(
      snap.unhandledTransferError === undefined,
      "transfer-handles-concurrent-takeover",
      `TabRegistry.transfer() threw during concurrent takeover: ${snap.unhandledTransferError ?? "unknown"}`,
    );

    for (const tabId of snap.restrictedTabIds) {
      assert(
        !owned.has(tabId),
        "restricted-tab-never-owned",
        `restricted tab ${String(tabId)} is still owned`,
      );
      assert(
        !attached.has(tabId),
        "restricted-tab-never-debugged",
        `restricted tab ${String(tabId)} still has debugger attached`,
      );
    }

    for (const session of snap.sessions) {
      for (let i = 0; i < session.tabIds.length; i += 1) {
        const tabId = session.tabIds[i]!;
        const paused = session.ownedPaused[i]!;
        const isAttached = session.ownedAttached[i]!;
        if (session.hasTakeover) {
          assert(
            !attached.has(tabId),
            "paused-session-never-debugged",
            `tab ${String(tabId)} in ${session.slot} still has debugger attached during takeover`,
          );
          assert(
            paused,
            "paused-session-tabs-paused",
            `tab ${String(tabId)} in ${session.slot} is not paused during takeover`,
          );
        } else {
          assert(
            !paused,
            "active-session-tabs-unpaused",
            `tab ${String(tabId)} in ${session.slot} remained paused after takeover ended`,
          );
        }
        if (isAttached) {
          assert(
            attached.has(tabId),
            "attached-tab-has-live-debugger",
            `tab ${String(tabId)} in ${session.slot} believes it is attached, but Chrome debugger is detached`,
          );
        }
      }
    }
  },
});
