import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LingerExtensionController } from "../src/background.js";
import {
  assertAllowedCdpMethod,
  assertAllowedNavigationUrl,
  validateLoopbackRelayUrl,
} from "../src/cdp-policy.js";
import { type RelayChannel, WebSocketChannel } from "../src/channel.js";
import { ChromeListeners } from "../src/chrome-listeners.js";
import type {
  ChromeApi,
  ChromeDebuggee,
  ChromeEvent,
  ChromeMessageSender,
  ChromePort,
  ChromeTab,
  ChromeTabGroupColor,
} from "../src/chrome-types.js";
import { ClientSession } from "../src/client-session.js";
import { ConnectionBroker } from "../src/connection-broker.js";
import { NATIVE_RECONNECT_ALARM } from "../src/constants.js";
import { NativeBridge, type NativePushEvent } from "../src/native-bridge.js";
import { OwnedTab, type OwnedTabSession } from "../src/owned-tab.js";
import { TabGroupManager } from "../src/tab-group-manager.js";
import { TabOverlay } from "../src/tab-overlay.js";
import { TabRegistry } from "../src/tab-registry.js";

const EXTENSION_ID = "dlcekmdooeiimphejbclfcgfcgdamaee";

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
  readonly events: Array<{ method: string; params: unknown[] }> = [];

  sendEvent(method: string, params: unknown[]): void {
    this.events.push({ method, params });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.OPEN;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  throwOnClose = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.throwOnClose) {
      throw new Error("socket close failed");
    }
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

interface FakeChromeHooks {
  onTabsCreate?: (props: {
    url?: string;
    active?: boolean;
    windowId?: number;
  }) => Promise<ChromeTab> | undefined;
  onTabsGet?: (tabId: number) => Promise<ChromeTab> | undefined;
  onTabsGroup?: (options: {
    groupId?: number;
    tabIds: number | readonly number[];
  }) => Promise<number> | undefined;
  onTabsUngroup?: (
    tabIds: number | readonly number[],
  ) => Promise<void> | undefined;
  onDebuggerAttach?: (
    target: ChromeDebuggee,
    requiredVersion: string,
  ) => Promise<void> | undefined;
  onDebuggerDetach?: (target: ChromeDebuggee) => Promise<void> | undefined;
  onDebuggerSendCommand?: (
    target: ChromeDebuggee,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown> | undefined;
  onSendNativeMessage?: (
    hostName: string,
    message: unknown,
    callback: (response: unknown) => void,
  ) => void;
  onConnectNative?: (hostName: string) => ChromePort;
}

function createFakeChrome(hooks: FakeChromeHooks = {}) {
  let nextTabId = 100;
  let nextGroupId = 10;
  const tabs = new Map<number, ChromeTab>();
  const groups = new Map<
    number,
    { color: ChromeTabGroupColor; title?: string }
  >();
  const localStore = new Map<string, unknown>();
  const sessionStore = new Map<string, unknown>();
  const removedTabIds: number[] = [];
  const ungroupedTabIds: number[] = [];
  const groupUpdates: Array<{
    groupId: number;
    color?: ChromeTabGroupColor;
    title?: string;
  }> = [];
  const debuggerAttachedTabs = new Set<number>();
  const debuggerAttachCalls: number[] = [];
  const debuggerDetachCalls: number[] = [];

  const onInstalled = new FakeEvent<[{ reason: string }]>();
  const onStartup = new FakeEvent<[]>();
  const onMessage = new FakeEvent<
    [unknown, ChromeMessageSender, (response?: unknown) => void]
  >();
  const onAlarm = new FakeEvent<[{ name: string }]>();
  const onCreated = new FakeEvent<[ChromeTab]>();
  const onRemoved = new FakeEvent<
    [number, { windowId: number; isWindowClosing: boolean }]
  >();
  const onUpdated = new FakeEvent<
    [number, { url?: string; status?: string; groupId?: number }, ChromeTab]
  >();
  const onActivated = new FakeEvent<[{ tabId: number; windowId: number }]>();
  const onFocusChanged = new FakeEvent<[number]>();
  const onGroupRemoved = new FakeEvent<
    [{ id: number; color: ChromeTabGroupColor; windowId: number }]
  >();
  const onDebuggerEvent = new FakeEvent<[ChromeDebuggee, string, unknown]>();
  const onDebuggerDetach = new FakeEvent<[ChromeDebuggee, string]>();

  const api: ChromeApi = {
    runtime: {
      id: EXTENSION_ID,
      getURL: (path) => `chrome-extension://${EXTENSION_ID}/${path}`,
      getManifest: () => ({ version: "0.1.1", name: "Linger" }),
      getPlatformInfo: async () => ({ os: "mac" }),
      sendMessage: async () => ({}),
      sendNativeMessage: (hostName, message, callback) => {
        if (hooks.onSendNativeMessage) {
          hooks.onSendNativeMessage(hostName, message, callback);
          return;
        }
        queueMicrotask(() => callback({ ok: true }));
      },
      connectNative: (hostName) => {
        if (hooks.onConnectNative) {
          return hooks.onConnectNative(hostName);
        }
        throw new Error("Native host unavailable");
      },
      onInstalled,
      onStartup,
      onMessage,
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
        if (hooks.onTabsCreate) {
          const override = hooks.onTabsCreate(props);
          if (override) return await override;
        }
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
        if (hooks.onTabsGet) {
          const override = hooks.onTabsGet(tabId);
          if (override) return await override;
        }
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`Missing tab ${String(tabId)}`);
        return tab;
      },
      query: async () => [...tabs.values()],
      update: async (tabId, props) => {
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
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          removedTabIds.push(id);
          tabs.delete(id);
        }
      },
      group: async (options) => {
        if (hooks.onTabsGroup) {
          const override = hooks.onTabsGroup(options);
          if (override) return await override;
        }
        const assigned = options.groupId ?? ++nextGroupId;
        for (const id of Array.isArray(options.tabIds)
          ? options.tabIds
          : [options.tabIds]) {
          const existing = tabs.get(id);
          if (existing) tabs.set(id, { ...existing, groupId: assigned });
        }
        return assigned;
      },
      ungroup: async (tabIds) => {
        if (hooks.onTabsUngroup) {
          const override = hooks.onTabsUngroup(tabIds);
          if (override) {
            await override;
            return;
          }
        }
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          ungroupedTabIds.push(id);
          const existing = tabs.get(id);
          if (existing) tabs.set(id, { ...existing, groupId: -1 });
        }
      },
      onCreated,
      onRemoved,
      onUpdated,
      onActivated,
    },
    windows: {
      get: async (windowId) => ({
        id: windowId,
        type: "normal",
        state: "normal",
      }),
      getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
      getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
      getLastFocused: async () => ({ id: 1, type: "normal", state: "normal" }),
      create: async (props) => {
        const tab = await api.tabs.create({
          url: props?.url ?? "about:blank",
          active: props?.focused ?? true,
          windowId: 1,
        });
        return { id: 1, type: "normal", state: "normal", tabs: [tab] };
      },
      update: async (windowId) => ({
        id: windowId,
        type: "normal",
        state: "normal",
      }),
      onFocusChanged,
    },
    tabGroups: {
      update: async (groupId, props) => {
        groupUpdates.push({ groupId, ...props });
        const current = groups.get(groupId) ?? { color: "grey" as const };
        groups.set(groupId, {
          color: props.color ?? current.color,
          title: props.title ?? current.title,
        });
        return {
          id: groupId,
          color: props.color ?? current.color,
          title: props.title ?? current.title,
          windowId: 1,
        };
      },
      query: async () =>
        [...groups.entries()].map(([id, g]) => ({
          id,
          color: g.color,
          title: g.title,
          windowId: 1,
        })),
      onRemoved: onGroupRemoved,
    },
    debugger: {
      attach: async (target, version) => {
        if (hooks.onDebuggerAttach) {
          const override = hooks.onDebuggerAttach(target, version);
          if (override) {
            await override;
            return;
          }
        }
        if (target.tabId !== undefined) {
          debuggerAttachCalls.push(target.tabId);
          debuggerAttachedTabs.add(target.tabId);
        }
      },
      detach: async (target) => {
        if (hooks.onDebuggerDetach) {
          const override = hooks.onDebuggerDetach(target);
          if (override) {
            await override;
            return;
          }
        }
        if (target.tabId !== undefined) {
          debuggerDetachCalls.push(target.tabId);
          debuggerAttachedTabs.delete(target.tabId);
        }
      },
      sendCommand: async (target, method, params) => {
        if (hooks.onDebuggerSendCommand) {
          const override = hooks.onDebuggerSendCommand(target, method, params);
          if (override) return await override;
        }
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "script-1" };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "main-frame" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 42 };
        }
        return {};
      },
      getTargets: async () => [],
      onEvent: onDebuggerEvent,
      onDetach: onDebuggerDetach,
    },
    storage: {
      local: {
        get: async (keys) => {
          const out: Record<string, unknown> = {};
          if (keys == null) {
            for (const [key, val] of localStore) out[key] = val;
            return out;
          }
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) {
            if (typeof key === "string" && localStore.has(key)) {
              out[key] = localStore.get(key);
            }
          }
          return out;
        },
        set: async (items) => {
          for (const [key, val] of Object.entries(items)) {
            localStore.set(key, val);
          }
        },
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            localStore.delete(key);
          }
        },
      },
      session: {
        get: async (keys) => {
          const out: Record<string, unknown> = {};
          if (keys == null) {
            for (const [key, val] of sessionStore) out[key] = val;
            return out;
          }
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) {
            if (typeof key === "string" && sessionStore.has(key)) {
              out[key] = sessionStore.get(key);
            }
          }
          return out;
        },
        set: async (items) => {
          for (const [key, val] of Object.entries(items)) {
            sessionStore.set(key, val);
          }
        },
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            sessionStore.delete(key);
          }
        },
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => true,
      onAlarm,
    },
  };

  return {
    api,
    tabs,
    groups,
    localStore,
    sessionStore,
    removedTabIds,
    ungroupedTabIds,
    groupUpdates,
    debuggerAttachedTabs,
    debuggerAttachCalls,
    debuggerDetachCalls,
    events: {
      onInstalled,
      onStartup,
      onMessage,
      onAlarm,
      onCreated,
      onRemoved,
      onUpdated,
      onActivated,
      onFocusChanged,
      onGroupRemoved,
      onDebuggerEvent,
      onDebuggerDetach,
    },
  };
}

function createFakePort(): {
  port: ChromePort;
  onMessage: FakeEvent<[unknown]>;
  onDisconnect: FakeEvent<[ChromePort]>;
  posted: unknown[];
  disconnects: number;
  failNextPost: boolean;
} {
  const onMessage = new FakeEvent<[unknown]>();
  const onDisconnect = new FakeEvent<[ChromePort]>();
  const state = {
    posted: [] as unknown[],
    disconnects: 0,
    failNextPost: false,
  };
  const port: ChromePort = {
    name: "com.heylinger.computer",
    postMessage: (msg) => {
      if (state.failNextPost) {
        state.failNextPost = false;
        throw new Error("port disconnected");
      }
      state.posted.push(msg);
    },
    disconnect: () => {
      state.disconnects += 1;
      onDisconnect.emit(port);
    },
    onMessage,
    onDisconnect,
  };
  return {
    port,
    onMessage,
    onDisconnect,
    get posted() {
      return state.posted;
    },
    get disconnects() {
      return state.disconnects;
    },
    get failNextPost() {
      return state.failNextPost;
    },
    set failNextPost(value: boolean) {
      state.failNextPost = value;
    },
  };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("chrome-extension property invariants (7d1d74fa8, 470eed7f0)", () => {
  describe("ws-early-close-and-idempotent-session-cleanup (7d1d74fa8)", () => {
    it("never retains closed sessions in status(), rejects on early close, and runs cleanup at most once", async () => {
      const scenarioArb = fc.constantFrom(
        "already_closed" as const,
        "close_during_tab_create" as const,
        "tab_create_rejects" as const,
        "close_after_attach" as const,
        "revoke_during_open" as const,
      );

      await fc.assert(
        fc.asyncProperty(
          scenarioArb,
          fc.integer({ min: 1, max: 5 }),
          fc.boolean(),
          async (scenario, repeatCloses, background) => {
            const channel = new FakeChannel();
            if (scenario === "already_closed") {
              channel.closed = true;
            }
            let resolveOpen: ((ch: RelayChannel) => void) | undefined;
            const chrome = createFakeChrome({
              onTabsCreate: (props) => {
                if (scenario === "tab_create_rejects") {
                  return Promise.reject(new Error("tab creation failed"));
                }
                if (scenario === "close_during_tab_create") {
                  return (async () => {
                    const tab: ChromeTab = {
                      id: 777,
                      windowId: props.windowId ?? 1,
                      url: props.url ?? "about:blank",
                      active: props.active ?? true,
                    };
                    chrome.tabs.set(777, tab);
                    channel.close();
                    return tab;
                  })();
                }
                return undefined;
              },
            });
            const listeners = new ChromeListeners();
            const registry = new TabRegistry(chrome.api, listeners);
            const groups = new TabGroupManager(chrome.api, registry, listeners);
            await Promise.all([registry.ready, groups.ready]);

            const orphanSpy = vi.spyOn(groups, "orphan");
            const releaseAllSpy = vi.spyOn(registry, "releaseAll");
            const broker = new ConnectionBroker(
              chrome.api,
              registry,
              groups,
              listeners,
              async () => {
                if (scenario === "revoke_during_open") {
                  return await new Promise<RelayChannel>((resolve) => {
                    resolveOpen = resolve;
                  });
                }
                return channel;
              },
            );

            const connectPromise = broker.connectDirect(
              "ws://127.0.0.1:41999/relay",
              {
                grantId: "grant-1",
                clientName: "Agent",
                background,
              },
            );

            if (scenario === "revoke_during_open") {
              await Promise.resolve();
              broker.disconnectGrant("grant-1", "Revoked mid-open");
              resolveOpen?.(channel);
            }

            if (scenario === "close_after_attach") {
              const sessionId = await connectPromise;
              expect(broker.status().map((s) => s.id)).toEqual([sessionId]);
              for (let i = 0; i < repeatCloses; i += 1) {
                channel.close();
                broker.disconnectSession(sessionId);
                broker.disconnectAll();
              }
              await new Promise((resolve) => setTimeout(resolve, 0));
              expect(broker.status()).toEqual([]);
              expect(releaseAllSpy).toHaveBeenCalledTimes(1);
              expect(orphanSpy).toHaveBeenCalledTimes(1);
            } else {
              await expect(connectPromise).rejects.toThrow();
              for (let i = 0; i < repeatCloses; i += 1) {
                channel.close();
                broker.disconnectAll();
              }
              await new Promise((resolve) => setTimeout(resolve, 0));
              expect(broker.status()).toEqual([]);
              expect(releaseAllSpy.mock.calls.length).toBeLessThanOrEqual(1);
              expect(orphanSpy.mock.calls.length).toBeLessThanOrEqual(1);
              if (scenario === "close_during_tab_create") {
                expect(chrome.removedTabIds).toContain(777);
              }
            }
          },
        ),
        { numRuns: 60 },
      );
    });
  });

  describe("ws-channel-closing-ready-state-guard (7d1d74fa8)", () => {
    it("marks channels constructed from CLOSING/CLOSED sockets closed immediately and rejects open() on closing/closed transitions", async () => {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      fc.assert(
        fc.property(fc.constantFrom(0, 1, 2, 3), (readyState) => {
          const ws = new FakeWebSocket();
          ws.readyState = readyState;
          const channel = new WebSocketChannel(ws as unknown as WebSocket);
          if (readyState >= FakeWebSocket.CLOSING) {
            expect(channel.closed).toBe(true);
            expect(ws.onmessage).toBeNull();
            expect(ws.onclose).toBeNull();
            expect(ws.onerror).toBeNull();
          } else {
            expect(channel.closed).toBe(false);
            expect(ws.onmessage).not.toBeNull();
            channel.close();
          }
        }),
        { numRuns: 40 },
      );

      const transitionArb = fc.constantFrom(
        "open_then_closing" as const,
        "open_then_closed" as const,
        "close_before_open" as const,
        "error_before_open" as const,
        "stay_open" as const,
      );

      await fc.assert(
        fc.asyncProperty(transitionArb, async (transition) => {
          class TransitionWebSocket extends FakeWebSocket {
            constructor(_url?: string) {
              super();
              this.readyState = FakeWebSocket.CONNECTING;
              queueMicrotask(() => {
                if (transition === "close_before_open") {
                  this.readyState = FakeWebSocket.CLOSED;
                  this.onclose?.();
                } else if (transition === "error_before_open") {
                  this.readyState = FakeWebSocket.CLOSED;
                  this.onerror?.();
                } else {
                  this.readyState = FakeWebSocket.OPEN;
                  this.onopen?.();
                  if (transition === "open_then_closing") {
                    this.readyState = FakeWebSocket.CLOSING;
                  } else if (transition === "open_then_closed") {
                    this.readyState = FakeWebSocket.CLOSED;
                    this.onclose?.();
                  }
                }
              });
            }
          }

          vi.stubGlobal("WebSocket", TransitionWebSocket);
          if (transition === "stay_open") {
            const channel = await WebSocketChannel.open(
              "ws://127.0.0.1:41999/ok",
            );
            expect(channel.closed).toBe(false);
            channel.close();
          } else {
            await expect(
              WebSocketChannel.open("ws://127.0.0.1:41999/fail"),
            ).rejects.toThrow(/Failed to connect to MCP relay/);
          }
        }),
        { numRuns: 40 },
      );
    });
  });

  describe("oopif-session-scoped-cdp-execution-contexts (7d1d74fa8)", () => {
    it("isolates overlay execution context IDs per CDP session across colliding IDs, clears, and target detaches", () => {
      const sessionIdArb = fc.constantFrom(
        undefined,
        "oopif-a",
        "oopif-b",
        "oopif-c",
      );
      const contextIdArb = fc.integer({ min: 1, max: 4 });

      const opArb = fc.oneof(
        fc.record({
          kind: fc.constant("created" as const),
          sessionId: sessionIdArb,
          contextId: contextIdArb,
          isOverlayWorld: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant("destroyed" as const),
          sessionId: sessionIdArb,
          contextId: contextIdArb,
        }),
        fc.record({
          kind: fc.constant("cleared" as const),
          sessionId: sessionIdArb,
        }),
        fc.record({
          kind: fc.constant("detached" as const),
          sessionId: sessionIdArb,
          detachedSessionId: fc.constantFrom("oopif-a", "oopif-b", "oopif-c"),
        }),
      );

      fc.assert(
        fc.property(fc.array(opArb, { minLength: 1, maxLength: 60 }), (ops) => {
          const chrome = createFakeChrome();
          const overlay = new TabOverlay(chrome.api, 1);
          const model = new Map<string | undefined, Set<number>>();

          for (const op of ops) {
            if (op.kind === "created") {
              const intercepted = overlay.interceptEvent(
                "Runtime.executionContextCreated",
                {
                  context: {
                    id: op.contextId,
                    name: op.isOverlayWorld
                      ? "linger-control-overlay"
                      : "page-world",
                    auxData: { frameId: "frame-1" },
                  },
                },
                op.sessionId,
              );
              expect(intercepted).toBe(op.isOverlayWorld);
              if (op.isOverlayWorld) {
                let set = model.get(op.sessionId);
                if (!set) {
                  set = new Set<number>();
                  model.set(op.sessionId, set);
                }
                set.add(op.contextId);
              }
            } else if (op.kind === "destroyed") {
              const intercepted = overlay.interceptEvent(
                "Runtime.executionContextDestroyed",
                { executionContextId: op.contextId },
                op.sessionId,
              );
              const set = model.get(op.sessionId);
              const expected = set?.has(op.contextId) ?? false;
              expect(intercepted).toBe(expected);
              if (set) {
                set.delete(op.contextId);
                if (set.size === 0) model.delete(op.sessionId);
              }
            } else if (op.kind === "cleared") {
              const intercepted = overlay.interceptEvent(
                "Runtime.executionContextsCleared",
                {},
                op.sessionId,
              );
              expect(intercepted).toBe(false);
              model.delete(op.sessionId);
            } else {
              const intercepted = overlay.interceptEvent(
                "Target.detachedFromTarget",
                { sessionId: op.detachedSessionId },
                op.sessionId,
              );
              expect(intercepted).toBe(false);
              model.delete(op.detachedSessionId);
            }
          }

          // Probe every remaining context in every session to prove no cross-session corruption occurred.
          for (const sid of [undefined, "oopif-a", "oopif-b", "oopif-c"]) {
            for (let cid = 1; cid <= 4; cid += 1) {
              const expected = model.get(sid)?.has(cid) ?? false;
              expect(
                overlay.interceptEvent(
                  "Runtime.executionContextDestroyed",
                  { executionContextId: cid },
                  sid,
                ),
              ).toBe(expected);
            }
          }
          overlay.stopHeartbeat();
        }),
        { numRuns: 150 },
      );
    });
  });

  describe("service-worker-offline-discovery-refresh-state (7d1d74fa8)", () => {
    it("retries hello on alarm when daemonReachable is false, refreshes timestamp on push, and bounds getManageState when discovery stalls", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 0, max: 12_000 }),
          fc.boolean(),
          fc.boolean(),
          async (advanceAfterPushMs, helloStalls, hasActiveSession) => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
            const fakePort = createFakePort();
            let helloCount = 0;
            let currentHelloMode: "fail" | "ok" | "stall" = "fail";

            const chrome = createFakeChrome({
              onConnectNative: () => fakePort.port,
              onSendNativeMessage: (_host, message, callback) => {
                const payload = message as Record<string, unknown>;
                if (payload["type"] === "hello") {
                  helloCount += 1;
                  if (currentHelloMode === "fail") {
                    queueMicrotask(() => callback({ ok: false }));
                  } else if (currentHelloMode === "ok") {
                    queueMicrotask(() => callback({ ok: true }));
                  }
                  // "stall": intentionally never calls callback
                  return;
                }
                queueMicrotask(() => callback({ ok: true }));
              },
            });

            chrome.localStore.set("lingerGrants", [
              {
                grantId: "grant-live",
                computerId: "comp-1",
                computerName: "My Mac",
                approvedAt: "2026-01-01T00:00:00.000Z",
              },
            ]);

            const activeChannel = new FakeChannel();
            new LingerExtensionController(
              chrome.api,
              async () => activeChannel,
            );

            // Let initial bootstrap hello (which fails -> daemonReachable = false) complete.
            await vi.advanceTimersByTimeAsync(10);
            expect(helloCount).toBe(1);

            // Alarm tick while port is connected but daemonReachable is false must NOT short-circuit.
            currentHelloMode = "ok";
            chrome.events.onAlarm.emit({ name: NATIVE_RECONNECT_ALARM });
            await vi.advanceTimersByTimeAsync(10);
            expect(helloCount).toBe(2);

            // Native push refreshes lastNativeDiscoveryAt (and optionally attaches an active session).
            if (hasActiveSession) {
              fakePort.onMessage.emit({
                event: "attach_relay",
                grant_id: "grant-live",
                computer_id: "comp-1",
                ticket: "ticket-1",
                relay_url: "ws://127.0.0.1:41999/relay",
                client_name: "Agent",
                background: true,
              });
            } else {
              fakePort.onMessage.emit({
                event: "open_pairing",
                pairing: {
                  request_id: "req-1",
                  code: "123456",
                  computer_id: "comp-1",
                  computer_name: "My Mac",
                  expires_at: "2026-01-01T01:00:00.000Z",
                },
              });
            }
            await vi.advanceTimersByTimeAsync(10);

            const pushTimestampMs = Date.now() - 10;
            const helloBeforeManage = helloCount;
            await vi.advanceTimersByTimeAsync(advanceAfterPushMs);
            currentHelloMode = helloStalls ? "stall" : "ok";

            let manageResponse: Record<string, unknown> | undefined;
            const sender: ChromeMessageSender = {
              id: EXTENSION_ID,
              frameId: 0,
              url: chrome.api.runtime.getURL("popup.html"),
            };
            chrome.events.onMessage.emit(
              { type: "getManageState" },
              sender,
              (resp) => {
                manageResponse = resp as Record<string, unknown>;
              },
            );

            const expectedStale = Date.now() - pushTimestampMs >= 5_000;
            if (!expectedStale || !helloStalls || hasActiveSession) {
              await vi.advanceTimersByTimeAsync(20);
              expect(manageResponse).toBeDefined();
            } else {
              // Stale + stalled hello + idle: completes within MANAGE_STATE_REFRESH_TIMEOUT_MS (1500ms).
              await vi.advanceTimersByTimeAsync(1_550);
              expect(manageResponse).toBeDefined();
            }

            expect(manageResponse?.["ok"]).toBe(true);
            if (!expectedStale) {
              expect(helloCount).toBe(helloBeforeManage);
            } else {
              expect(helloCount).toBe(helloBeforeManage + 1);
            }

            // Clean up persistent port keepalive interval and active channel.
            activeChannel.close();
            fakePort.port.disconnect();
            vi.useRealTimers();
          },
        ),
        { numRuns: 30 },
      );
    });
  });

  describe("chrome-ext-cdp-method-and-url-policy (470eed7f0)", () => {
    it("enforces navigation URL, CDP method/domain/targetId, and loopback relay URL boundaries", () => {
      const controlCharArb = fc.constantFrom(
        "\x00",
        "\x07",
        "\n",
        "\r",
        "\t",
        "\x1f",
        "\x7f",
      );

      // Navigation URLs: valid http/https, about:blank, empty/undefined
      const validNavUrlArb = fc.oneof(
        fc.constant(undefined),
        fc.constant(""),
        fc.constant("about:blank"),
        fc.webUrl({ validSchemes: ["http", "https"] }),
      );
      fc.assert(
        fc.property(validNavUrlArb, (url) => {
          expect(() => assertAllowedNavigationUrl(url)).not.toThrow();
        }),
        { numRuns: 150 },
      );

      const disallowedNavUrlArb = fc.oneof(
        fc.constantFrom(
          "chrome://settings",
          "chrome-extension://abc/page.html",
          "file:///etc/passwd",
          "javascript:alert(1)",
          "data:text/html,<h1>x</h1>",
          "blob:https://example.com/uuid",
          "ftp://example.com/file",
          "not-a-url",
        ),
        fc
          .tuple(fc.webUrl({ validSchemes: ["http", "https"] }), controlCharArb)
          .map(([url, ctrl]) => `${url}${ctrl}`),
        fc.constantFrom(123, null, {}, []),
      );
      fc.assert(
        fc.property(disallowedNavUrlArb, (url) => {
          expect(() => assertAllowedNavigationUrl(url)).toThrow();
        }),
        { numRuns: 150 },
      );

      // CDP methods
      const blockedMethods = [
        "Network.getCookies",
        "Network.getAllCookies",
        "Network.setCookie",
        "Browser.close",
        "Browser.setDownloadBehavior",
        "Page.setDownloadBehavior",
        "Target.createTarget",
        "Target.attachToBrowserTarget",
        "Target.getTargets",
      ];
      const blockedDomains = [
        "Extensions.",
        "Storage.",
        "SystemInfo.",
        "Tracing.",
      ];

      const invalidCdpMethodArb = fc.oneof(
        fc.constantFrom(...blockedMethods),
        fc
          .tuple(
            fc.constantFrom(...blockedDomains),
            fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,15}$/),
          )
          .map(([prefix, name]) => `${prefix}${name}`),
        fc
          .string({ minLength: 0, maxLength: 40 })
          .filter(
            (s) => !/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(s),
          ),
      );
      fc.assert(
        fc.property(invalidCdpMethodArb, (method) => {
          expect(() => assertAllowedCdpMethod(method)).toThrow();
        }),
        { numRuns: 200 },
      );

      fc.assert(
        fc.property(fc.string({ minLength: 0, maxLength: 32 }), (targetId) => {
          expect(() =>
            assertAllowedCdpMethod("Target.getTargetInfo", { targetId }),
          ).toThrow();
          expect(() =>
            assertAllowedCdpMethod("Target.getTargetInfo", {}),
          ).not.toThrow();
        }),
        { numRuns: 60 },
      );

      // Loopback relay URLs
      const validRelayUrlArb = fc
        .tuple(
          fc.constantFrom("ws:", "wss:"),
          fc.constantFrom("127.0.0.1", "[::1]"),
          fc.integer({ min: 1, max: 65535 }),
          fc.stringMatching(/^\/[A-Za-z0-9/_-]{0,40}$/),
        )
        .map(
          ([proto, host, port, pathname]) =>
            `${proto}//${host}:${port}${pathname}`,
        );

      fc.assert(
        fc.property(validRelayUrlArb, (url) => {
          expect(validateLoopbackRelayUrl(url)).toBeNull();
        }),
        { numRuns: 150 },
      );

      const invalidRelayUrlArb = fc.oneof(
        fc.constant(null),
        fc.constant(""),
        fc.constant(`ws://127.0.0.1:9222/${"a".repeat(4100)}`),
        fc
          .tuple(validRelayUrlArb, controlCharArb)
          .map(([url, ctrl]) => `${url}${ctrl}`),
        fc
          .tuple(
            fc.constantFrom("ws:", "wss:"),
            fc.stringMatching(/^[a-z]{1,8}$/),
            fc.constantFrom("127.0.0.1", "[::1]"),
          )
          .map(([proto, user, host]) => `${proto}//${user}:pw@${host}:9222/x`),
        fc
          .constantFrom("http:", "https:", "ftp:")
          .map((proto) => `${proto}//127.0.0.1:9222/x`),
        fc
          .constantFrom(
            "localhost",
            "127.0.0.2",
            "0.0.0.0",
            "example.com",
            "192.168.1.5",
          )
          .map((host) => `ws://${host}:9222/x`),
      );
      fc.assert(
        fc.property(invalidRelayUrlArb, (url) => {
          expect(validateLoopbackRelayUrl(url)).not.toBeNull();
        }),
        { numRuns: 200 },
      );
    });
  });

  describe("chrome-ext-ws-close-reason-utf8-cap-and-frame-validation (470eed7f0)", () => {
    it("truncates Unicode close reasons to <= 123 UTF-8 bytes without splitting surrogates and closes cleanly on malformed/binary frames", async () => {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const encoder = new TextEncoder();

      const unicodeChunkArb = fc.constantFrom(
        "a",
        "Z",
        " ",
        "\u00e9",
        "\u03b1",
        "\u4e2d",
        "\u6587",
        "\u{1F512}",
        "\u{1F680}",
        "\u{1D11E}",
      );
      const unicodeReasonArb = fc
        .array(unicodeChunkArb, { minLength: 1, maxLength: 180 })
        .map((chunks) => chunks.join(""));

      fc.assert(
        fc.property(
          unicodeReasonArb,
          fc.boolean(),
          fc.integer({ min: 1, max: 4 }),
          (reason, throwOnClose, extraCloses) => {
            const ws = new FakeWebSocket();
            ws.throwOnClose = throwOnClose;
            const channel = new WebSocketChannel(ws as unknown as WebSocket);
            const onClose = vi.fn();
            channel.onClose = onClose;

            for (let i = 0; i < extraCloses; i += 1) {
              channel.close(reason);
            }

            expect(channel.closed).toBe(true);
            expect(onClose).toHaveBeenCalledTimes(1);
            const sentReason = ws.closeCalls[0]?.reason ?? "";
            expect(encoder.encode(sentReason).byteLength).toBeLessThanOrEqual(
              123,
            );
            expect(hasLoneSurrogate(sentReason)).toBe(false);
            expect(reason.startsWith(sentReason)).toBe(true);
          },
        ),
        { numRuns: 200 },
      );

      const malformedFrameArb = fc.oneof(
        fc.constant(new Uint8Array([1, 2, 3])),
        fc.constant(new ArrayBuffer(8)),
        fc.constant("{not valid json"),
        fc.constantFrom("null", "true", "42", '"hello"', "[]"),
        fc.constant(JSON.stringify({ id: 1 })),
        fc.constant(JSON.stringify({ id: 1, method: "" })),
        fc.constant(JSON.stringify({ id: 1, method: "m".repeat(129) })),
        fc
          .constantFrom("1", null, true, {}, [])
          .map((badId) =>
            JSON.stringify({ id: badId, method: "chrome.tabs.create" }),
          ),
        fc.constantFrom({}, "params", 123, null, true).map((badParams) =>
          JSON.stringify({
            id: 1,
            method: "chrome.tabs.create",
            params: badParams,
          }),
        ),
      );

      await fc.assert(
        fc.asyncProperty(malformedFrameArb, async (frame) => {
          const ws = new FakeWebSocket();
          const channel = new WebSocketChannel(ws as unknown as WebSocket);
          const onClose = vi.fn();
          const onCommand = vi.fn(async () => ({}));
          channel.onClose = onClose;
          channel.onCommand = onCommand;

          ws.onmessage?.({ data: frame });
          await Promise.resolve();

          expect(channel.closed).toBe(true);
          expect(onClose).toHaveBeenCalledTimes(1);
          expect(onCommand).not.toHaveBeenCalled();
          // Subsequent close attempts remain idempotent.
          channel.close("again");
          expect(onClose).toHaveBeenCalledTimes(1);
        }),
        { numRuns: 100 },
      );
    });
  });

  describe("chrome-ext-native-push-event-schema-and-stale-port-isolation (470eed7f0)", () => {
    it("forwards only schema-valid push events and drops all messages from superseded ports", () => {
      const safeStr = (maxLen: number) =>
        fc
          .stringMatching(/^[A-Za-z0-9._:/-]{1,24}$/)
          .filter((s) => s.length <= maxLen);
      const ctrlCharArb = fc.constantFrom(
        "\x00",
        "\x07",
        "\n",
        "\r",
        "\x1b",
        "\x7f",
      );

      const validPushArb = fc.oneof(
        fc.record({
          event: fc.constant("disconnect_grant" as const),
          grant_id: safeStr(512),
          computer_id: fc.option(safeStr(512), { nil: undefined }),
        }),
        fc.record({
          event: fc.constant("attach_relay" as const),
          grant_id: safeStr(512),
          ticket: safeStr(2048),
          relay_url: safeStr(4096),
          client_name: safeStr(256),
          background: fc.boolean(),
        }),
        fc.record({
          event: fc.constant("open_pairing" as const),
          pairing: fc.record({
            request_id: safeStr(512),
            code: safeStr(128),
            computer_id: safeStr(512),
            computer_name: safeStr(512),
            expires_at: safeStr(128),
          }),
        }),
      );

      const invalidPushArb = fc.oneof(
        fc.constantFrom(null, undefined, 42, "string", [], true),
        fc.record({
          event: fc.constant("unknown_event"),
          grant_id: safeStr(32),
        }),
        fc.record({
          event: fc.constant("disconnect_grant"),
          grant_id: fc.constant(""),
        }),
        fc.tuple(safeStr(16), ctrlCharArb).map(([s, c]) => ({
          event: "disconnect_grant",
          grant_id: `${s}${c}`,
        })),
        fc.constant({ event: "disconnect_grant", grant_id: "g".repeat(513) }),
        fc.record({
          event: fc.constant("attach_relay"),
          grant_id: safeStr(32),
          ticket: safeStr(32),
          relay_url: safeStr(32),
          client_name: fc.constant("c".repeat(257)),
          background: fc.constant(true),
        }),
        fc.record({
          event: fc.constant("attach_relay"),
          grant_id: safeStr(32),
          ticket: safeStr(32),
          relay_url: safeStr(32),
          client_name: safeStr(32),
          background: fc.constant("true"),
        }),
        fc.record({
          event: fc.constant("open_pairing"),
          pairing: fc.constant([]),
        }),
        fc.tuple(safeStr(16), ctrlCharArb).map(([s, c]) => ({
          event: "open_pairing",
          pairing: {
            request_id: `${s}${c}`,
            code: "123456",
            computer_id: "comp-1",
            computer_name: "Mac",
            expires_at: "2026-01-01T00:00:00Z",
          },
        })),
      );

      fc.assert(
        fc.property(
          fc.array(fc.oneof(validPushArb, invalidPushArb), {
            minLength: 1,
            maxLength: 20,
          }),
          fc.integer({ min: 1, max: 4 }),
          (messages, portRotations) => {
            const ports: ReturnType<typeof createFakePort>[] = [];
            const received: NativePushEvent[] = [];
            const chrome = createFakeChrome({
              onConnectNative: () => {
                const created = createFakePort();
                ports.push(created);
                return created.port;
              },
            });
            const bridge = new NativeBridge(chrome.api, {
              onPushEvent: (event) => {
                received.push(event);
              },
            });

            try {
              for (let r = 0; r < portRotations; r += 1) {
                if (ports.length > 0) {
                  ports[ports.length - 1]!.failNextPost = true;
                }
                bridge.ensureSubscribed({
                  installationId: `inst-${String(r)}`,
                  grantIds: [`g-${String(r)}`],
                  fileAccess: true,
                });
              }

              const activePort = ports[ports.length - 1]!;
              const stalePorts = ports.slice(0, -1);

              // Any valid message on a superseded port must be dropped.
              for (const stale of stalePorts) {
                stale.onMessage.emit({
                  event: "disconnect_grant",
                  grant_id: "should-be-dropped",
                });
              }
              expect(received).toHaveLength(0);

              let expectedCount = 0;
              for (const raw of messages) {
                activePort.onMessage.emit(raw);
                const isValid =
                  typeof raw === "object" &&
                  raw !== null &&
                  !Array.isArray(raw) &&
                  (raw["event"] === "disconnect_grant" ||
                    raw["event"] === "attach_relay" ||
                    raw["event"] === "open_pairing") &&
                  !invalidCheck(raw);
                if (isValid) expectedCount += 1;
              }
              expect(received).toHaveLength(expectedCount);
            } finally {
              bridge.disconnectPort();
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe("chrome-ext-client-session-command-argument-validation (470eed7f0)", () => {
    it("rejects untrusted relay arguments across debugger.attach, debugger.sendCommand, tabs.create, and tabs.remove", async () => {
      const chrome = createFakeChrome();
      const listeners = new ChromeListeners();
      const registry = new TabRegistry(chrome.api, listeners);
      await registry.ready;
      const channel = new FakeChannel();
      const session = new ClientSession(chrome.api, channel, registry, {
        grantId: "grant-1",
        clientName: "Agent",
        background: true,
      });

      const ownedTab: ChromeTab = {
        id: 500,
        windowId: 1,
        url: "https://example.com",
        active: true,
      };
      chrome.tabs.set(500, ownedTab);
      registry.claim(ownedTab, session, { announce: false });

      const otherChannel = new FakeChannel();
      const otherSession = new ClientSession(
        chrome.api,
        otherChannel,
        registry,
        {
          grantId: "grant-2",
          clientName: "Other",
          background: true,
        },
      );
      const unownedTab: ChromeTab = {
        id: 501,
        windowId: 1,
        url: "https://example.org",
        active: false,
      };
      chrome.tabs.set(501, unownedTab);
      registry.claim(unownedTab, otherSession, { announce: false });

      const badTargetArb = fc.oneof(
        fc.constantFrom(null, undefined, 500, "500", [], true),
        fc.constant({ tabId: 500, targetId: "foreign-target" }),
        fc.constant({ tabId: 500, extensionId: "other-ext" }),
        fc.constant({ tabId: 501 }),
        fc.constant({ tabId: 500.5 }),
        fc.constant({ tabId: -1 }),
        fc.constant({ tabId: "500" }),
      );

      await fc.assert(
        fc.asyncProperty(badTargetArb, async (badTarget) => {
          await expect(
            channel.onCommand!("chrome.debugger.attach", [badTarget, "1.3"]),
          ).rejects.toThrow();
          await expect(
            channel.onCommand!("chrome.debugger.sendCommand", [
              badTarget,
              "Runtime.evaluate",
              { expression: "1+1" },
            ]),
          ).rejects.toThrow();
        }),
        { numRuns: 60 },
      );

      const badCdpParamsArb = fc.constantFrom(null, [], "str", 123, true);
      await fc.assert(
        fc.asyncProperty(badCdpParamsArb, async (badParams) => {
          await expect(
            channel.onCommand!("chrome.debugger.sendCommand", [
              { tabId: 500 },
              "Runtime.evaluate",
              badParams,
            ]),
          ).rejects.toThrow(/CDP params must be a JSON object/);
        }),
        { numRuns: 20 },
      );

      const badRemoveBatchArb = fc.oneof(
        fc.constant([]),
        fc
          .integer({ min: 65, max: 90 })
          .map((len) => Array.from({ length: len }, () => 500)),
        fc.constantFrom(-1, 1.5, NaN, "500", null, undefined, 501),
        fc.constant([500, 501]),
        fc.constant([500, 500.2]),
      );

      await fc.assert(
        fc.asyncProperty(badRemoveBatchArb, async (badIds) => {
          const removedBefore = chrome.removedTabIds.length;
          await expect(
            channel.onCommand!("chrome.tabs.remove", [badIds]),
          ).rejects.toThrow();
          expect(chrome.removedTabIds.length).toBe(removedBefore);
        }),
        { numRuns: 60 },
      );

      const badCreateInputArb = fc.oneof(
        fc.constantFrom(null, [], "https://example.com", 42),
        fc.constant({ url: "chrome://settings" }),
        fc.constant({ url: "file:///etc/passwd" }),
        fc.constant({ url: "javascript:alert(1)" }),
        fc.constant({ url: "https://example.com", active: "yes" }),
      );
      await fc.assert(
        fc.asyncProperty(badCreateInputArb, async (badInput) => {
          await expect(
            channel.onCommand!("chrome.tabs.create", [badInput]),
          ).rejects.toThrow();
        }),
        { numRuns: 40 },
      );

      await registry.releaseAll(session);
      await registry.releaseAll(otherSession);
    });
  });

  describe("chrome-ext-sender-trust-and-message-field-sanitization (470eed7f0)", () => {
    it("rejects untrusted senders, subframes, owned-tab senders, wrong pages, and control-char or oversized fields", async () => {
      const nativeCalls: unknown[] = [];
      const fakePort = createFakePort();
      const relayChannel = new FakeChannel();
      const chrome = createFakeChrome({
        onConnectNative: () => fakePort.port,
        onSendNativeMessage: (_host, message, callback) => {
          nativeCalls.push(message);
          queueMicrotask(() => callback({ ok: true }));
        },
      });
      chrome.localStore.set("lingerGrants", [
        {
          grantId: "grant-owned",
          computerId: "comp-1",
          computerName: "My Mac",
          approvedAt: "2026-01-01T00:00:00.000Z",
        },
      ]);
      new LingerExtensionController(chrome.api, async () => relayChannel);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Attach an owned tab so we can verify Agent-controlled tab senders are rejected too.
      fakePort.onMessage.emit({
        event: "attach_relay",
        grant_id: "grant-owned",
        computer_id: "comp-1",
        ticket: "ticket-owned",
        relay_url: "ws://127.0.0.1:41999/relay",
        client_name: "Agent",
        background: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const ownedTabId = [...chrome.tabs.keys()][0];
      expect(typeof ownedTabId).toBe("number");
      const baselineNativeCalls = nativeCalls.length;

      const sendRuntime = (
        message: unknown,
        sender: ChromeMessageSender,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          chrome.events.onMessage.emit(message, sender, (response) => {
            resolve((response ?? {}) as Record<string, unknown>);
          });
        });

      const untrustedSenderArb = fc.oneof(
        fc.constant<ChromeMessageSender>({
          id: undefined,
          frameId: 0,
          url: chrome.api.runtime.getURL("manage.html"),
        }),
        fc.stringMatching(/^[a-z]{8,16}$/).map(
          (foreignId): ChromeMessageSender => ({
            id: foreignId,
            frameId: 0,
            url: chrome.api.runtime.getURL("manage.html"),
          }),
        ),
        fc.integer({ min: 1, max: 50 }).map(
          (subFrameId): ChromeMessageSender => ({
            id: EXTENSION_ID,
            frameId: subFrameId,
            url: chrome.api.runtime.getURL("manage.html"),
          }),
        ),
        fc.constant<ChromeMessageSender>({
          id: EXTENSION_ID,
          frameId: 0,
          url: chrome.api.runtime.getURL("manage.html"),
          tab: { id: ownedTabId, windowId: 1 },
        }),
        fc
          .constantFrom(
            "https://evil.example/manage.html",
            chrome.api.runtime.getURL("pair.html"),
            chrome.api.runtime.getURL("manage.html.evil"),
            "",
          )
          .map(
            (url): ChromeMessageSender => ({
              id: EXTENSION_ID,
              frameId: 0,
              url,
            }),
          ),
      );

      try {
        await fc.assert(
          fc.asyncProperty(untrustedSenderArb, async (sender) => {
            const resp = await sendRuntime(
              { type: "revokeGrant", grantId: "grant-1" },
              sender,
            );
            expect(resp["ok"]).toBe(false);
          }),
          { numRuns: 80 },
        );

        const ctrlArb = fc.constantFrom("\x00", "\n", "\r", "\x1b", "\x7f");
        const unsafeFieldArb = fc.oneof(
          fc
            .tuple(fc.stringMatching(/^[a-z0-9]{1,10}$/), ctrlArb)
            .map(([s, c]) => `${s}${c}`),
          fc.integer({ min: 513, max: 600 }).map((len) => "a".repeat(len)),
        );

        const trustedManageSender: ChromeMessageSender = {
          id: EXTENSION_ID,
          frameId: 0,
          url: chrome.api.runtime.getURL("manage.html"),
        };
        const trustedPairSender: ChromeMessageSender = {
          id: EXTENSION_ID,
          frameId: 0,
          url: chrome.api.runtime.getURL("pair.html"),
        };

        await fc.assert(
          fc.asyncProperty(unsafeFieldArb, async (badValue) => {
            const r1 = await sendRuntime(
              { type: "revokeGrant", grantId: badValue },
              trustedManageSender,
            );
            expect(r1["ok"]).toBe(false);
            const r2 = await sendRuntime(
              { type: "inspectPairing", requestId: badValue },
              trustedPairSender,
            );
            expect(r2["ok"]).toBe(false);
          }),
          { numRuns: 80 },
        );

        expect(nativeCalls.length).toBe(baselineNativeCalls);
      } finally {
        relayChannel.close();
        fakePort.port.disconnect();
      }
    });
  });

  describe("chrome-ext-owned-tab-epoch-and-group-registry-races (470eed7f0)", () => {
    it("unwinds superseded or disposed attaches and suppresses delayed reannounce timers after dispose or session close", async () => {
      const interruptPointArb = fc.constantFrom(
        "during_attach" as const,
        "during_overlay" as const,
      );
      const interruptActionArb = fc.constantFrom(
        "dispose" as const,
        "detach" as const,
        "did_detach_target_closed" as const,
      );

      await fc.assert(
        fc.asyncProperty(
          interruptPointArb,
          interruptActionArb,
          async (point, action) => {
            let releaseGate: (() => void) | undefined;
            const gate = new Promise<void>((resolve) => {
              releaseGate = resolve;
            });
            let gateTriggered = false;

            const chrome = createFakeChrome({
              onDebuggerAttach: (target) => {
                if (point === "during_attach" && !gateTriggered) {
                  gateTriggered = true;
                  return gate.then(() => {
                    if (target.tabId !== undefined) {
                      chrome.debuggerAttachCalls.push(target.tabId);
                      chrome.debuggerAttachedTabs.add(target.tabId);
                    }
                  });
                }
                return undefined;
              },
              onDebuggerSendCommand: (_target, method) => {
                if (
                  point === "during_overlay" &&
                  method === "Page.addScriptToEvaluateOnNewDocument" &&
                  !gateTriggered
                ) {
                  gateTriggered = true;
                  return gate.then(() => ({ identifier: "script-late" }));
                }
                return undefined;
              },
            });

            const tabData: ChromeTab = {
              id: 300,
              windowId: 1,
              url: "https://example.com",
              active: true,
            };
            chrome.tabs.set(300, tabData);

            const session: OwnedTabSession = {
              closed: false,
              tabClaimed: vi.fn(),
              tabReleased: vi.fn(),
              tabClosed: vi.fn(),
              debuggerDetached: vi.fn(),
              cdpEvent: vi.fn(),
              userRequestedStop: vi.fn(),
            };
            const owned = new OwnedTab(chrome.api, tabData, session, false);

            const attachPromise = owned.attach("1.3");
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            let interruptPromise: Promise<void> = Promise.resolve();
            if (action === "dispose") {
              interruptPromise = owned.dispose();
            } else if (action === "detach") {
              interruptPromise = owned.detach();
            } else {
              owned.didDetachDebugger("target_closed");
            }

            releaseGate?.();
            await Promise.all([attachPromise, interruptPromise]);

            expect(owned.isAttached).toBe(false);
            expect(chrome.debuggerAttachedTabs.has(300)).toBe(false);
            await owned.dispose();
          },
        ),
        { numRuns: 40 },
      );

      // Reannounce timer must never fire after dispose() or session.closed = true.
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("dispose" as const, "session_close" as const),
          fc.integer({ min: 0, max: 140 }),
          async (stopKind, delayBeforeStopMs) => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
            const chrome = createFakeChrome();
            const tabData: ChromeTab = {
              id: 301,
              windowId: 1,
              url: "https://example.com",
              active: true,
            };
            chrome.tabs.set(301, tabData);

            const claimed = vi.fn();
            const session = {
              closed: false,
              tabClaimed: claimed,
              tabReleased: vi.fn(),
              tabClosed: vi.fn(),
              debuggerDetached: vi.fn(),
              cdpEvent: vi.fn(),
              userRequestedStop: vi.fn(),
            };
            const owned = new OwnedTab(chrome.api, tabData, session, false);
            await owned.attach("1.3");
            claimed.mockClear();

            owned.didDetachDebugger("target_closed");
            await vi.advanceTimersByTimeAsync(delayBeforeStopMs);

            if (stopKind === "dispose") {
              await owned.dispose();
            } else {
              session.closed = true;
            }

            await vi.advanceTimersByTimeAsync(300);
            expect(claimed).not.toHaveBeenCalled();
            await owned.dispose();
            vi.useRealTimers();
          },
        ),
        { numRuns: 30 },
      );
    });
  });

  describe("chrome-ext-tab-group-manager-closed-session-isolation (470eed7f0)", () => {
    it("serializes group mutations per instance without cross-instance blocking and ungroups/orphans tabs for closed sessions", async () => {
      // Cross-instance isolation: blocked mgrA never blocks mgrB.
      let releaseA: (() => void) | undefined;
      const gateA = new Promise<number>((resolve) => {
        releaseA = () => resolve(99);
      });
      const chromeA = createFakeChrome({ onTabsGroup: () => gateA });
      const listenersA = new ChromeListeners();
      const regA = new TabRegistry(chromeA.api, listenersA);
      const mgrA = new TabGroupManager(chromeA.api, regA, listenersA);

      const chromeB = createFakeChrome();
      const listenersB = new ChromeListeners();
      const regB = new TabRegistry(chromeB.api, listenersB);
      const mgrB = new TabGroupManager(chromeB.api, regB, listenersB);
      await Promise.all([regA.ready, mgrA.ready, regB.ready, mgrB.ready]);

      const sessA: OwnedTabSession = {
        closed: false,
        tabClaimed: () => {},
        tabReleased: () => {},
        tabClosed: () => {},
        debuggerDetached: () => {},
        cdpEvent: () => {},
        userRequestedStop: () => {},
      };
      const sessB: OwnedTabSession = {
        closed: false,
        tabClaimed: () => {},
        tabReleased: () => {},
        tabClosed: () => {},
        debuggerDetached: () => {},
        cdpEvent: () => {},
        userRequestedStop: () => {},
      };
      mgrA.register(sessA);
      mgrB.register(sessB);

      const tabA: ChromeTab = { id: 1, windowId: 1, url: "https://a.test" };
      const tabB: ChromeTab = { id: 2, windowId: 1, url: "https://b.test" };
      chromeA.tabs.set(1, tabA);
      chromeB.tabs.set(2, tabB);

      regA.claim(tabA, sessA, { announce: false });
      regB.claim(tabB, sessB, { announce: false });

      // Wait a few microtasks: mgrB must finish updating its group while mgrA is still blocked on gateA!
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(chromeB.groupUpdates.length).toBeGreaterThanOrEqual(1);
      expect(chromeA.groupUpdates.length).toBe(0);
      releaseA?.();
      await Promise.resolve();
      await regA.releaseAll(sessA);
      await regB.releaseAll(sessB);

      // Closed/unregistered session mid-group-creation never leaves an active colored group.
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("session_closed" as const, "orphaned" as const),
          fc.boolean(),
          async (closeKind, ungroupFails) => {
            let releaseGroup: ((id: number) => void) | undefined;
            let markGroupStarted: (() => void) | undefined;
            const groupStarted = new Promise<void>((resolve) => {
              markGroupStarted = resolve;
            });
            const chrome = createFakeChrome({
              onTabsGroup: () => {
                markGroupStarted?.();
                return new Promise<number>((resolve) => {
                  releaseGroup = resolve;
                });
              },
              onTabsUngroup: ungroupFails
                ? () => Promise.reject(new Error("tab already closing"))
                : undefined,
            });
            const listeners = new ChromeListeners();
            const registry = new TabRegistry(chrome.api, listeners);
            const mgr = new TabGroupManager(chrome.api, registry, listeners);
            await Promise.all([registry.ready, mgr.ready]);

            const session = {
              closed: false,
              tabClaimed: () => {},
              tabReleased: () => {},
              tabClosed: () => {},
              debuggerDetached: () => {},
              cdpEvent: () => {},
              userRequestedStop: () => {},
            };
            mgr.register(session, { color: "purple", title: "Linger" });
            const tab: ChromeTab = {
              id: 55,
              windowId: 1,
              url: "https://example.com",
            };
            chrome.tabs.set(55, tab);

            registry.claim(tab, session, { announce: false });
            await groupStarted;

            let orphanPromise: Promise<void> | undefined;
            if (closeKind === "session_closed") {
              session.closed = true;
            } else {
              orphanPromise = mgr.orphan(session, [55]);
            }

            releaseGroup?.(42);
            await orphanPromise;
            for (let i = 0; i < 10; i += 1) {
              await Promise.resolve();
            }

            if (ungroupFails) {
              expect(
                chrome.groupUpdates.some(
                  (u) => u.groupId === 42 && u.color === "grey",
                ),
              ).toBe(true);
            } else {
              expect(chrome.ungroupedTabIds).toContain(55);
            }
            expect(
              chrome.groupUpdates.some(
                (u) => u.groupId === 42 && u.color === "purple",
              ),
            ).toBe(false);
            await registry.releaseAll(session);
          },
        ),
        { numRuns: 30 },
      );
    });
  });

  describe("chrome-ext-tab-registry-transfer-reverification (470eed7f0)", () => {
    it("never claims a non-debuggable, reserved, closed-session, missing, or competing-owned tab after release await", async () => {
      const interferenceArb = fc.constantFrom(
        "clean" as const,
        "navigate_chrome" as const,
        "navigate_file" as const,
        "navigate_pending_restricted" as const,
        "reserve_tab" as const,
        "close_target_session" as const,
        "competing_claim" as const,
        "tab_removed" as const,
      );

      await fc.assert(
        fc.asyncProperty(interferenceArb, async (interference) => {
          const releaseHook: { run?: () => void } = {};
          const postReleaseHook: { run?: () => void } = {};
          const chrome = createFakeChrome({
            onDebuggerDetach: async (target) => {
              if (target.tabId !== undefined) {
                chrome.debuggerAttachedTabs.delete(target.tabId);
              }
              releaseHook.run?.();
            },
            onTabsGet: (tabId) => {
              if (tabId === 900 && postReleaseHook.run) {
                const run = postReleaseHook.run;
                postReleaseHook.run = undefined;
                run();
              }
              return undefined;
            },
          });
          const listeners = new ChromeListeners();
          const registry = new TabRegistry(chrome.api, listeners);
          await registry.ready;

          const makeSession = () => ({
            closed: false,
            tabClaimed: vi.fn(),
            tabReleased: vi.fn(),
            tabClosed: vi.fn(),
            debuggerDetached: vi.fn(),
            cdpEvent: vi.fn(),
            userRequestedStop: vi.fn(),
          });
          const sessionA = makeSession();
          const sessionB = makeSession();
          const sessionC = makeSession();

          const initialTab: ChromeTab = {
            id: 900,
            windowId: 1,
            url: "https://example.com",
            active: true,
          };
          chrome.tabs.set(900, initialTab);
          registry.claim(initialTab, sessionA, { announce: false });
          await registry.ownedTab(900)!.attach("1.3");

          let detachClaimThrew = false;
          releaseHook.run = () => {
            switch (interference) {
              case "navigate_chrome":
                chrome.tabs.set(900, {
                  ...initialTab,
                  url: "chrome://settings",
                });
                break;
              case "navigate_file":
                chrome.tabs.set(900, {
                  ...initialTab,
                  url: "file:///etc/passwd",
                });
                break;
              case "navigate_pending_restricted":
                chrome.tabs.set(900, {
                  ...initialTab,
                  pendingUrl: "chrome-extension://other/page.html",
                });
                break;
              case "reserve_tab":
                void registry.reserve(900);
                break;
              case "close_target_session":
                sessionB.closed = true;
                break;
              case "competing_claim":
                // Claiming while the previous debugger is still detaching must be rejected.
                try {
                  registry.claim(initialTab, sessionC, { announce: false });
                } catch {
                  detachClaimThrew = true;
                }
                break;
              case "tab_removed":
                chrome.tabs.delete(900);
                break;
              case "clean":
                break;
            }
          };
          if (interference === "competing_claim") {
            // Once release() finishes detaching, a competing session claims during tabs.get().
            postReleaseHook.run = () => {
              registry.claim(initialTab, sessionC, { announce: false });
            };
          }

          await registry.transfer(initialTab, sessionB, {
            announce: false,
            createdByExtension: false,
          });

          if (interference === "clean") {
            expect(registry.ownerOf(900)).toBe(sessionB);
          } else {
            expect(registry.ownerOf(900)).not.toBe(sessionB);
            if (interference === "competing_claim") {
              expect(detachClaimThrew).toBe(true);
              expect(registry.ownerOf(900)).toBe(sessionC);
            } else {
              expect(registry.ownerOf(900)).toBeUndefined();
            }
          }

          await registry.releaseAll(sessionA);
          await registry.releaseAll(sessionB);
          await registry.releaseAll(sessionC);
        }),
        { numRuns: 60 },
      );
    });
  });
});

function hasCtrl(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function invalidCheck(msg: Record<string, unknown>): boolean {
  const isSafe = (v: unknown, max: number) =>
    typeof v === "string" && v.length > 0 && v.length <= max && !hasCtrl(v);
  if (msg["computer_id"] !== undefined && !isSafe(msg["computer_id"], 512)) {
    return true;
  }
  if (msg["event"] === "disconnect_grant") {
    return !isSafe(msg["grant_id"], 512);
  }
  if (msg["event"] === "attach_relay") {
    return (
      !isSafe(msg["grant_id"], 512) ||
      !isSafe(msg["ticket"], 2048) ||
      !isSafe(msg["relay_url"], 4096) ||
      !isSafe(msg["client_name"], 256) ||
      typeof msg["background"] !== "boolean"
    );
  }
  if (msg["event"] === "open_pairing") {
    const p = msg["pairing"];
    if (typeof p !== "object" || p === null || Array.isArray(p)) return true;
    const rec = p as Record<string, unknown>;
    return (
      !isSafe(rec["request_id"], 512) ||
      !isSafe(rec["code"], 128) ||
      !isSafe(rec["computer_id"], 512) ||
      !isSafe(rec["computer_name"], 512) ||
      !isSafe(rec["expires_at"], 128)
    );
  }
  return true;
}
