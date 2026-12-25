import { describe, expect, it, vi } from "vitest";

import type { RelayChannel } from "../src/channel.js";
import { ChromeListeners } from "../src/chrome-listeners.js";
import type {
  ChromeApi,
  ChromeEvent,
  ChromeTab,
  ChromeTabGroupColor,
} from "../src/chrome-types.js";
import { ConnectionBroker } from "../src/connection-broker.js";
import { ExtensionStore } from "../src/storage.js";
import { TabGroupManager } from "../src/tab-group-manager.js";
import { TabRegistry } from "../src/tab-registry.js";

class FakeEvent<TArgs extends unknown[]> implements ChromeEvent<TArgs> {
  readonly #listeners = new Set<(...args: TArgs) => void>();

  get size(): number {
    return this.#listeners.size;
  }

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

function createFakeChrome() {
  let nextTabId = 100;
  let nextGroupId = 10;
  const tabs = new Map<number, ChromeTab>();
  const groups = new Map<
    number,
    { color: ChromeTabGroupColor; title?: string }
  >();
  const groupWindows = new Map<number, number>();
  const attachedTabs = new Set<number>();
  const tabIcons = new Map<number, Record<string, string>>();
  let globalIcon: Record<string, string> | undefined;
  const badgeTexts = new Map<number, string>();
  const sentCommands: Array<{
    tabId?: number;
    method: string;
    params?: Record<string, unknown>;
  }> = [];
  const windowFocusUpdates: Array<{ windowId: number; focused?: boolean }> = [];
  const onCreated = new FakeEvent<[ChromeTab]>();
  const onRemoved = new FakeEvent<
    [number, { windowId: number; isWindowClosing: boolean }]
  >();
  const onUpdated = new FakeEvent<
    [number, { url?: string; groupId?: number }, ChromeTab]
  >();
  const onActivated = new FakeEvent<[{ tabId: number; windowId: number }]>();
  const onFocusChanged = new FakeEvent<[number]>();
  const onWindowRemoved = new FakeEvent<[number]>();
  const onGroupRemoved = new FakeEvent<
    [{ id: number; color: ChromeTabGroupColor; windowId: number }]
  >();
  const onDebuggerEvent = new FakeEvent<
    [{ tabId?: number; sessionId?: string }, string, unknown]
  >();
  const onDebuggerDetach = new FakeEvent<[{ tabId?: number }, string]>();
  const localStore = new Map<string, unknown>();
  const sessionStore = new Map<string, unknown>();
  let tabsGetCalls = 0;
  let windowsGetCalls = 0;

  const api: ChromeApi = {
    runtime: {
      id: "dlcekmdooeiimphejbclfcgfcgdamaee",
      getURL: (p) => `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
      getManifest: () => ({ version: "0.1.0", name: "Linger" }),
      getPlatformInfo: async () => ({ os: "mac" }),
      sendMessage: async () => ({}),
      sendNativeMessage: vi.fn(),
      connectNative: vi.fn(),
      onInstalled: new FakeEvent<[{ reason: string }]>(),
      onStartup: new FakeEvent<[]>(),
      onMessage: new FakeEvent(),
    },
    extension: {
      isAllowedFileSchemeAccess: async () => true,
    },
    action: {
      setIcon: async ({ tabId, path }) => {
        if (tabId !== undefined) tabIcons.set(tabId, path);
        else globalIcon = path;
      },
      setBadgeText: async ({ tabId, text }) => {
        if (tabId !== undefined) badgeTexts.set(tabId, text);
      },
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
      onClicked: new FakeEvent<[ChromeTab]>(),
    },
    tabs: {
      create: async (props) => {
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
        tabsGetCalls += 1;
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`Missing tab ${String(tabId)}`);
        return tab;
      },
      query: async (queryInfo) =>
        [...tabs.values()].filter(
          (tab) =>
            queryInfo.windowId === undefined ||
            tab.windowId === queryInfo.windowId,
        ),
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
          tabs.delete(id);
        }
      },
      group: async ({ groupId, tabIds }) => {
        const assigned = groupId ?? ++nextGroupId;
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const existing = tabs.get(id);
          if (existing) {
            tabs.set(id, { ...existing, groupId: assigned });
            if (existing.windowId !== undefined) {
              groupWindows.set(assigned, existing.windowId);
            }
          }
        }
        if (!groups.has(assigned)) {
          groups.set(assigned, { color: "blue" });
        }
        return assigned;
      },
      ungroup: async (tabIds) => {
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
      query: async (queryInfo) => {
        const result: Array<{
          id: number;
          color: ChromeTabGroupColor;
          title?: string;
          windowId: number;
        }> = [];
        for (const [id, info] of groups.entries()) {
          const windowId = groupWindows.get(id) ?? 1;
          if (
            queryInfo.windowId !== undefined &&
            windowId !== queryInfo.windowId
          ) {
            continue;
          }
          const hasTabs = [...tabs.values()].some((tab) => tab.groupId === id);
          if (!hasTabs) continue;
          result.push({ id, windowId, ...info });
        }
        return result;
      },
      update: async (groupId, props) => {
        const prev = groups.get(groupId) ?? {
          color: "blue" as ChromeTabGroupColor,
        };
        const next = {
          color: props.color ?? prev.color,
          title: props.title ?? prev.title,
        };
        groups.set(groupId, next);
        return {
          id: groupId,
          windowId: groupWindows.get(groupId) ?? 1,
          ...next,
        };
      },
      onRemoved: onGroupRemoved,
    },
    windows: {
      get: async (windowId) => {
        windowsGetCalls += 1;
        return {
          id: windowId,
          type: "normal",
          state: "normal",
          focused: false,
        };
      },
      getCurrent: async () => ({
        id: 1,
        type: "normal",
        state: "normal",
        focused: false,
      }),
      getLastFocused: async () => ({
        id: 1,
        type: "normal",
        state: "normal",
        focused: false,
      }),
      getAll: async () => [
        { id: 1, type: "normal", state: "normal", focused: false },
      ],
      update: async (windowId, props) => {
        windowFocusUpdates.push({ windowId, focused: props.focused });
        return {
          id: windowId,
          type: "normal",
          state: "normal",
          focused: props.focused,
        };
      },
      onFocusChanged,
      onRemoved: onWindowRemoved,
    },
    debugger: {
      attach: async (target) => {
        if (target.tabId !== undefined) attachedTabs.add(target.tabId);
      },
      detach: async (target) => {
        if (target.tabId !== undefined) attachedTabs.delete(target.tabId);
      },
      sendCommand: async (target, method, params) => {
        sentCommands.push({ tabId: target.tabId, method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "overlay-script-1" };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-main" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 77 };
        }
        return { method, ok: true };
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

  return {
    api,
    tabs,
    groups,
    attachedTabs,
    tabIcons,
    getGlobalIcon: () => globalIcon,
    badgeTexts,
    sentCommands,
    windowFocusUpdates,
    onCreated,
    onRemoved,
    onUpdated,
    onActivated,
    onFocusChanged,
    onWindowRemoved,
    onDebuggerEvent,
    onDebuggerDetach,
    getTabsGetCalls: () => tabsGetCalls,
    getWindowsGetCalls: () => windowsGetCalls,
  };
}

describe("ConnectionBroker", () => {
  it("attaches directly in the background without stealing focus and isolates multi-agent tabs", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41001/extension/a", {
      grantId: "grant-1",
      clientName: "Agent Alpha",
      background: true,
    });
    await broker.connectDirect("ws://127.0.0.1:41002/extension/b", {
      grantId: "grant-1",
      clientName: "Agent Beta",
      background: true,
    });

    // Background direct connects never focus Chrome windows.
    expect(fake.windowFocusUpdates).toEqual([]);
    expect(broker.status()).toHaveLength(2);
    const [alpha, beta] = broker.status();
    expect(alpha!.tabIds).toHaveLength(1);
    expect(beta!.tabIds).toHaveLength(1);
    const alphaTabId = alpha!.tabIds[0]!;
    const betaTabId = beta!.tabIds[0]!;
    expect(alphaTabId).not.toBe(betaTabId);
    expect(fake.tabs.get(alphaTabId)?.active).toBe(false);
    expect(fake.tabs.get(betaTabId)?.active).toBe(false);

    // Concurrent Agent sessions in the same window share one clean purple
    // `LingerX Assistant` tab group while keeping strict per-session tab ownership
    // isolation.
    let sharedGroupId: number | undefined;
    await vi.waitFor(() => {
      const alphaGroupId = fake.tabs.get(alphaTabId)?.groupId;
      const betaGroupId = fake.tabs.get(betaTabId)?.groupId;
      expect(alphaGroupId).toBeDefined();
      expect(betaGroupId).toBe(alphaGroupId);
      sharedGroupId = alphaGroupId;
      expect(fake.groups.get(sharedGroupId!)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
    });

    // Agent Alpha cannot touch Agent Beta's tab.
    await expect(
      channels[0]!.onCommand!("chrome.debugger.attach", [
        { tabId: betaTabId },
        "1.3",
      ]),
    ).rejects.toThrow(/not owned by this client/u);

    // Agent Alpha can attach and send allowed CDP commands on its own tab.
    await channels[0]!.onCommand!("chrome.debugger.attach", [
      { tabId: alphaTabId },
      "1.3",
    ]);
    expect(fake.attachedTabs.has(alphaTabId)).toBe(true);
    expect(fake.badgeTexts.get(alphaTabId)).toBe("");
    expect(fake.tabIcons.get(alphaTabId)?.["16"]).toBe(
      "icons/icon-active-16.png",
    );
    expect(fake.getGlobalIcon()?.["16"]).toBe("icons/icon-active-16.png");
    expect(
      fake.sentCommands.some(
        (cmd) =>
          cmd.tabId === alphaTabId &&
          cmd.method === "Page.addScriptToEvaluateOnNewDocument",
      ),
    ).toBe(true);

    // Mouse events (including flattened CDP sessions used by Playwright) drive
    // the in-page virtual cursor; background tabs update instantly without
    // awaiting animation arrival.
    const beforeMouse = fake.sentCommands.length;
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 240, y: 180, button: "left", clickCount: 1 },
    ]);
    const mouseCmds = fake.sentCommands.slice(beforeMouse);
    expect(
      mouseCmds.some(
        (cmd) =>
          cmd.method === "Runtime.evaluate" &&
          typeof cmd.params?.["expression"] === "string" &&
          cmd.params["expression"].includes(
            "__lingerCursorMove(240, 180, false)",
          ) &&
          cmd.params["awaitPromise"] === false,
      ),
    ).toBe(true);
    expect(
      mouseCmds.some(
        (cmd) =>
          cmd.method === "Runtime.evaluate" &&
          typeof cmd.params?.["expression"] === "string" &&
          cmd.params["expression"].includes(
            '__lingerCursorClick("mousePressed", 240, 180)',
          ),
      ),
    ).toBe(true);
    expect(
      mouseCmds.some((cmd) => cmd.method === "Input.dispatchMouseEvent"),
    ).toBe(true);

    // Persisted cursor coordinates survive navigation onto new documents.
    const beforeNavContext = fake.sentCommands.length;
    const eventsBeforeWorld = channels[0]!.events.length;
    fake.onDebuggerEvent.emit(
      { tabId: alphaTabId },
      "Runtime.executionContextCreated",
      { context: { id: 88, name: "linger-control-overlay" } },
    );
    await vi.waitFor(() => {
      const navSyncs = fake.sentCommands.slice(beforeNavContext);
      expect(
        navSyncs.some(
          (cmd) =>
            cmd.method === "Runtime.evaluate" &&
            cmd.params?.["contextId"] === 88 &&
            typeof cmd.params["expression"] === "string" &&
            cmd.params["expression"].includes(
              "__lingerCursorSync(240, 180, true)",
            ),
        ),
      ).toBe(true);
    });
    fake.onDebuggerEvent.emit(
      { tabId: alphaTabId },
      "Runtime.executionContextDestroyed",
      { executionContextId: 88 },
    );
    expect(channels[0]!.events.length).toBe(eventsBeforeWorld);

    // Active visible tabs animate the virtual cursor and await arrival before
    // dispatching CDP mouse events, and pipelined mouseMoved + mousePressed +
    // mouseReleased stay strictly FIFO so mouseReleased never overtakes press.
    fake.tabs.set(alphaTabId, { ...fake.tabs.get(alphaTabId)!, active: true });
    fake.onActivated.emit({ tabId: alphaTabId, windowId: 1 });
    const beforeActiveMove = fake.sentCommands.length;
    await Promise.all([
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId, sessionId: "pw-page-session-1" },
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 640, y: 120, button: "none", buttons: 0 },
      ]),
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId, sessionId: "pw-page-session-1" },
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          x: 640,
          y: 120,
          button: "left",
          buttons: 1,
          clickCount: 1,
        },
      ]),
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId, sessionId: "pw-page-session-1" },
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x: 640,
          y: 120,
          button: "left",
          buttons: 0,
          clickCount: 1,
        },
      ]),
    ]);
    const activeMoveCmds = fake.sentCommands.slice(beforeActiveMove);
    expect(
      activeMoveCmds.some(
        (cmd) =>
          cmd.method === "Runtime.evaluate" &&
          typeof cmd.params?.["expression"] === "string" &&
          cmd.params["expression"].includes(
            "__lingerCursorMove(640, 120, true)",
          ) &&
          cmd.params["awaitPromise"] === true,
      ),
    ).toBe(true);
    const dispatchedMouseTypes = activeMoveCmds
      .filter((cmd) => cmd.method === "Input.dispatchMouseEvent")
      .map((cmd) => cmd.params?.["type"]);
    expect(dispatchedMouseTypes).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
    ]);

    // Mouse wheel drives the upright scroll indicator (with deltaY), keyboard
    // input triggers text/key states, and DOM/AX inspection triggers observe.
    const beforeActions = fake.sentCommands.length;
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.dispatchMouseEvent",
      { type: "mouseWheel", x: 640, y: 200, deltaX: 0, deltaY: 180 },
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.insertText",
      { text: "hello" },
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.dispatchKeyEvent",
      { type: "keyDown", key: "Enter" },
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Accessibility.getFullAXTree",
      {},
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Page.navigate",
      { url: "https://example.com/next" },
    ]);
    const actionCmds = fake.sentCommands.slice(beforeActions);
    expect(
      actionCmds.some(
        (cmd) =>
          cmd.method === "Runtime.evaluate" &&
          typeof cmd.params?.["expression"] === "string" &&
          cmd.params["expression"].includes(
            '__lingerCursorClick("mouseWheel", 640, 200, 180)',
          ),
      ),
    ).toBe(true);
    for (const expectedAction of [
      '"text"',
      '"key"',
      '"observe"',
      '"navigate"',
    ]) {
      expect(
        actionCmds.some(
          (cmd) =>
            cmd.method === "Runtime.evaluate" &&
            typeof cmd.params?.["expression"] === "string" &&
            cmd.params["expression"].includes(
              `__lingerCursorAction(${expectedAction}`,
            ),
        ),
      ).toBe(true);
    }

    // Dragging (mouseMoved while pressed) forwards dragging=true without
    // awaiting animation arrival so multi-step drags never stall.
    const beforeDrag = fake.sentCommands.length;
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 100, y: 100, button: "left", clickCount: 1 },
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: 260, y: 160, button: "left", buttons: 1 },
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "pw-page-session-1" },
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: 260, y: 160, button: "left", clickCount: 1 },
    ]);
    const dragCmds = fake.sentCommands.slice(beforeDrag);
    expect(
      dragCmds.some(
        (cmd) =>
          cmd.method === "Runtime.evaluate" &&
          typeof cmd.params?.["expression"] === "string" &&
          cmd.params["expression"].includes(
            "__lingerCursorMove(260, 160, false, true)",
          ) &&
          cmd.params["awaitPromise"] === false,
      ),
    ).toBe(true);

    // Screenshots temporarily hide and restore the viewport overlay inside its
    // isolated world so website globals cannot interfere.
    const beforeShot = fake.sentCommands.length;
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId },
      "Page.captureScreenshot",
      { format: "png" },
    ]);
    const shotCmds = fake.sentCommands.slice(beforeShot);
    expect(shotCmds.map((cmd) => cmd.method)).toEqual([
      "Runtime.evaluate",
      "Page.captureScreenshot",
      "Runtime.evaluate",
    ]);
    expect(shotCmds[0]?.params?.["contextId"]).toBe(77);
    expect(shotCmds[2]?.params?.["contextId"]).toBe(77);

    // In-viewport CSS-scaled screenshots (clip.scale < 1) strip clip before
    // calling Chrome and rescale offscreen so Chrome never shrinks the live tab.
    const origSendCommand = fake.api.debugger.sendCommand;
    const drawImage = vi.fn();
    const bitmapClose = vi.fn();
    vi.stubGlobal("createImageBitmap", async () => ({
      width: 2800,
      height: 1554,
      close: bitmapClose,
    }));
    vi.stubGlobal(
      "OffscreenCanvas",
      class FakeOffscreenCanvas {
        readonly width: number;
        readonly height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return { drawImage };
        }
        async convertToBlob() {
          return new Blob([new Uint8Array([1, 2, 3, 4])], {
            type: "image/jpeg",
          });
        }
      },
    );
    const wrappedSend: ChromeApi["debugger"]["sendCommand"] = async (
      target,
      method,
      params,
    ) => {
      if (method === "Runtime.evaluate" && params?.["returnByValue"] === true) {
        fake.sentCommands.push({ tabId: target.tabId, method, params });
        return {
          result: {
            value: { x: 0, y: 0, width: 1400, height: 777, scale: 1, dpr: 2 },
          },
        };
      }
      if (method === "Page.captureScreenshot") {
        fake.sentCommands.push({ tabId: target.tabId, method, params });
        return { data: btoa("raw-retina-jpeg") };
      }
      return await origSendCommand(target, method, params);
    };
    (
      fake.api.debugger as { sendCommand: ChromeApi["debugger"]["sendCommand"] }
    ).sendCommand = wrappedSend;
    try {
      const beforeScaledShot = fake.sentCommands.length;
      const rescaled = (await channels[0]!.onCommand!(
        "chrome.debugger.sendCommand",
        [
          { tabId: alphaTabId },
          "Page.captureScreenshot",
          {
            format: "jpeg",
            quality: 90,
            clip: { x: 0, y: 0, width: 1400, height: 777, scale: 0.5 },
            captureBeyondViewport: false,
          },
        ],
      )) as { data?: string };
      const scaledShotCmd = fake.sentCommands
        .slice(beforeScaledShot)
        .find((cmd) => cmd.method === "Page.captureScreenshot");
      expect(scaledShotCmd?.params).toEqual({ format: "jpeg", quality: 90 });
      expect(drawImage).toHaveBeenCalledWith(
        expect.anything(),
        0,
        0,
        2800,
        1554,
        0,
        0,
        1400,
        777,
      );
      expect(bitmapClose).toHaveBeenCalledTimes(1);
      expect(rescaled.data).toBe(btoa("\x01\x02\x03\x04"));
    } finally {
      (
        fake.api.debugger as {
          sendCommand: ChromeApi["debugger"]["sendCommand"];
        }
      ).sendCommand = origSendCommand;
      vi.unstubAllGlobals();
    }

    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId },
        "Storage.setCookies",
        {},
      ]),
    ).rejects.toThrow(/not allowed/u);

    // Non-flattened auto-attach and Target.sendMessageToTarget are rejected
    // before reaching chrome.debugger.sendCommand, whereas flattened child
    // sessions still traverse assertAllowedCdpMethod for every inner command.
    const beforePolicyCommands = fake.sentCommands.length;
    const attach = { autoAttach: true, waitForDebuggerOnStart: false };
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId },
        "Target.setAutoAttach",
        { ...attach, flatten: false },
      ]),
    ).rejects.toThrow(/flatten/u);
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId },
        "Target.sendMessageToTarget",
        {
          sessionId: "child-session-1",
          message: JSON.stringify({ id: 1, method: "Network.getAllCookies" }),
        },
      ]),
    ).rejects.toThrow(/not allowed/u);
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId, sessionId: "child-session-1" },
        "Network.getAllCookies",
        {},
      ]),
    ).rejects.toThrow(/not allowed/u);
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: alphaTabId, sessionId: "child-session-1" },
        "Browser.close",
        {},
      ]),
    ).rejects.toThrow(/not allowed/u);
    expect(fake.sentCommands).toHaveLength(beforePolicyCommands);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId },
      "Target.setAutoAttach",
      { ...attach, flatten: true },
    ]);
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: alphaTabId, sessionId: "child-session-1" },
      "Runtime.evaluate",
      { expression: "1 + 1" },
    ]);
    expect(fake.sentCommands.slice(beforePolicyCommands)).toEqual([
      {
        tabId: alphaTabId,
        method: "Target.setAutoAttach",
        params: {
          filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
          ...attach,
          flatten: true,
        },
      },
      {
        tabId: alphaTabId,
        method: "Runtime.evaluate",
        params: { expression: "1 + 1" },
      },
    ]);

    // Popups opened from Alpha's tab inherit Alpha's session.
    const popupTab: ChromeTab = {
      id: 999,
      windowId: 1,
      url: "https://example.com/popup",
      openerTabId: alphaTabId,
    };
    fake.tabs.set(999, popupTab);
    fake.onCreated.emit(popupTab);
    expect(broker.status()[0]!.tabIds).toContain(999);

    // Clicking Chrome's native Cancel bar (`canceled_by_user`) detaches the
    // debugger first, then fires onDetach; Alpha's session closes, dims its
    // toolbar dot, and ungroups Alpha's remaining tab while keeping the shared
    // Linger group purple for Beta.
    fake.attachedTabs.delete(alphaTabId);
    fake.onDebuggerDetach.emit({ tabId: alphaTabId }, "canceled_by_user");
    expect(broker.status()).toHaveLength(1);
    expect(fake.tabIcons.get(alphaTabId)?.["16"]).toBe(
      "icons/icon-idle-16.png",
    );
    await vi.waitFor(() => {
      expect(fake.groups.get(sharedGroupId!)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
    });

    // Revoking the grant closes the remaining Agent session and dims the shared
    // group to grey once no active sessions remain.
    expect(broker.disconnectGrant("grant-1")).toBe(1);
    expect(broker.status()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(fake.groups.get(sharedGroupId!)).toEqual({
        color: "grey",
        title: "LingerX Assistant",
      });
    });
    expect(fake.attachedTabs.size).toBe(0);
    expect(fake.getGlobalIcon()?.["16"]).toBe("icons/icon-idle-16.png");
  });

  it("blocks restricted URLs on tabs.create, releases tabs on restricted navigation, and preserves user-dragged tabs on revoke", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    const sessionId = await broker.connectDirect(
      "ws://127.0.0.1:41010/extension/a",
      {
        grantId: "grant-sec",
        clientName: "Agent Sec",
        background: true,
      },
    );
    expect(typeof sessionId).toBe("string");
    expect(sessionId.startsWith("sess-")).toBe(true);

    const initialTabId = broker.status()[0]!.tabIds[0]!;
    let sharedGroupId = 0;
    await vi.waitFor(() => {
      const groupId = fake.tabs.get(initialTabId)?.groupId;
      expect(groupId).toBeDefined();
      expect(fake.groups.get(groupId!)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
      sharedGroupId = groupId!;
    });

    // Agent cannot open restricted extension/chrome/file URLs via tabs.create.
    await expect(
      channels[0]!.onCommand!("chrome.tabs.create", [
        {
          url: "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/pair.html",
        },
      ]),
    ).rejects.toThrow(/not allowed/u);
    await expect(
      channels[0]!.onCommand!("chrome.tabs.create", [
        { url: "file:///etc/passwd" },
      ]),
    ).rejects.toThrow(/not allowed/u);

    // User drags their own existing tab into the Linger tab group.
    const userTab: ChromeTab = {
      id: 777,
      windowId: 1,
      url: "https://docs.example.com/draft",
      groupId: sharedGroupId,
    };
    fake.tabs.set(777, userTab);
    fake.onUpdated.emit(777, { groupId: sharedGroupId }, userTab);
    await vi.waitFor(() => {
      expect(broker.status()[0]!.tabIds).toContain(777);
    });

    // Navigating an Agent tab onto a restricted URL immediately releases ownership.
    const agentTab = fake.tabs.get(initialTabId)!;
    const restrictedTab = { ...agentTab, url: "chrome://settings" };
    fake.tabs.set(initialTabId, restrictedTab);
    fake.onUpdated.emit(
      initialTabId,
      { url: "chrome://settings" },
      restrictedTab,
    );
    await vi.waitFor(() => {
      expect(broker.status()[0]!.tabIds).not.toContain(initialTabId);
    });

    // Revoking the grant must NOT close the user's dragged tab (777); it only
    // detaches and ungroups it.
    expect(broker.disconnectGrant("grant-sec")).toBe(1);
    await vi.waitFor(() => {
      expect(fake.tabs.has(777)).toBe(true);
      expect(fake.tabs.get(777)?.groupId).toBe(-1);
    });
  });

  it("falls back to Chrome native clip when offscreen rescaling fails on a partial screenshot", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );
    await broker.connectDirect("ws://127.0.0.1:41011/extension/b", {
      grantId: "grant-crop",
      clientName: "Agent Crop",
      background: true,
    });
    const tabId = broker.status()[0]!.tabIds[0]!;
    await channels[0]!.onCommand!("chrome.debugger.attach", [{ tabId }, "1.3"]);

    const origSendCommand = fake.api.debugger.sendCommand;
    vi.stubGlobal("OffscreenCanvas", class FakeOffscreenCanvas {});
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("decode failed");
    });
    const shotCalls: Array<Record<string, unknown> | undefined> = [];
    (
      fake.api.debugger as { sendCommand: ChromeApi["debugger"]["sendCommand"] }
    ).sendCommand = async (target, method, params) => {
      if (method === "Runtime.evaluate" && params?.["returnByValue"] === true) {
        return {
          result: {
            value: { x: 0, y: 0, width: 1400, height: 777, scale: 1, dpr: 2 },
          },
        };
      }
      if (method === "Page.captureScreenshot") {
        shotCalls.push(params);
        return { data: btoa(params?.["clip"] ? "cropped" : "full") };
      }
      return await origSendCommand(target, method, params);
    };
    try {
      const result = (await channels[0]!.onCommand!(
        "chrome.debugger.sendCommand",
        [
          { tabId },
          "Page.captureScreenshot",
          {
            format: "png",
            clip: { x: 100, y: 50, width: 300, height: 200, scale: 0.5 },
            captureBeyondViewport: false,
          },
        ],
      )) as { data?: string };
      expect(shotCalls).toHaveLength(2);
      expect(shotCalls[0]?.["clip"]).toBeUndefined();
      expect(shotCalls[1]?.["clip"]).toEqual({
        x: 100,
        y: 50,
        width: 300,
        height: 200,
        scale: 0.5,
      });
      expect(result.data).toBe(btoa("cropped"));
    } finally {
      (
        fake.api.debugger as {
          sendCommand: ChromeApi["debugger"]["sendCommand"];
        }
      ).sendCommand = origSendCommand;
      vi.unstubAllGlobals();
    }
  });

  it("serializes ExtensionStore writes, shares installation ID, and preserves distinct grants per computer", async () => {
    const fake = createFakeChrome();
    const store = new ExtensionStore(fake.api);

    const [idA, idB] = await Promise.all([
      store.getOrCreateInstallationId(),
      store.getOrCreateInstallationId(),
    ]);
    expect(idA).toBe(idB);
    expect(idA.length).toBe(32);

    await Promise.all([
      store.saveGrant({
        grantId: "grant-owner-1",
        computerId: "comp-shared",
        computerName: "Shared Mac",
        approvedAt: "2026-01-01T00:00:00Z",
      }),
      store.saveGrant({
        grantId: "grant-owner-2",
        computerId: "comp-shared",
        computerName: "Shared Mac",
        approvedAt: "2026-01-02T00:00:00Z",
      }),
    ]);
    const grants = await store.listGrants();
    expect(grants.map((g) => g.grantId).sort()).toEqual([
      "grant-owner-1",
      "grant-owner-2",
    ]);

    const revoked = await store.revokeGrantAtomic("grant-owner-1");
    expect(revoked).toEqual({
      grantId: "grant-owner-1",
      computerId: "comp-shared",
    });
    expect((await store.listGrants()).map((g) => g.grantId)).toEqual([
      "grant-owner-2",
    ]);
    expect(await store.listPendingRevocations()).toEqual([
      { grantId: "grant-owner-1", computerId: "comp-shared" },
    ]);
    await store.clearPendingRevocation("grant-owner-1");
    expect(await store.listPendingRevocations()).toEqual([]);
  });

  it("never deadlocks captureScreenshot or mouse dispatch during an open JS dialog or hanging Runtime.evaluate", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41020/extension/dialog", {
      grantId: "grant-dialog",
      clientName: "Agent Dialog",
      background: true,
    });
    const tabId = broker.status()[0]!.tabIds[0]!;
    fake.tabs.set(tabId, { ...fake.tabs.get(tabId)!, active: true });
    fake.onActivated.emit({ tabId, windowId: 1 });
    await channels[0]!.onCommand!("chrome.debugger.attach", [{ tabId }, "1.3"]);

    // Simulate a renderer whose Runtime.evaluate hangs forever (e.g. alert() modal or frozen tab).
    const origSendCommand = fake.api.debugger.sendCommand;
    let evalCallsWhileHung = 0;
    (
      fake.api.debugger as { sendCommand: ChromeApi["debugger"]["sendCommand"] }
    ).sendCommand = async (target, method, params) => {
      if (method === "Runtime.evaluate") {
        evalCallsWhileHung += 1;
        return await new Promise<unknown>(() => {});
      }
      if (method === "Page.captureScreenshot") {
        fake.sentCommands.push({ tabId: target.tabId, method, params });
        return { data: btoa("dialog-shot") };
      }
      return await origSendCommand(target, method, params);
    };

    try {
      // 1. Open JS dialog: overlay Runtime.evaluate calls must be skipped completely.
      fake.onDebuggerEvent.emit({ tabId }, "Page.javascriptDialogOpening", {
        type: "alert",
        message: "Paused",
      });
      expect(
        channels[0]!.events.some(
          (e) =>
            e.method === "chrome.debugger.onEvent" &&
            e.params[1] === "Page.javascriptDialogOpening",
        ),
      ).toBe(true);

      const dialogStart = Date.now();
      const dialogShot = (await channels[0]!.onCommand!(
        "chrome.debugger.sendCommand",
        [{ tabId }, "Page.captureScreenshot", { format: "jpeg" }],
      )) as { data?: string };
      await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 120, y: 140, buttons: 0 },
      ]);
      await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: 120, y: 140, button: "left", clickCount: 1 },
      ]);
      expect(Date.now() - dialogStart).toBeLessThan(1_000);
      expect(dialogShot.data).toBe(btoa("dialog-shot"));
      expect(evalCallsWhileHung).toBe(0);

      // 2. Dialog closed, but renderer still hangs on Runtime.evaluate:
      // bounded 300ms timeout must release both captureScreenshot and mouse dispatch (< 1000ms each).
      fake.onDebuggerEvent.emit({ tabId }, "Page.javascriptDialogClosed", {
        result: true,
        userInput: "",
      });

      const hungShotStart = Date.now();
      const hungShot = (await channels[0]!.onCommand!(
        "chrome.debugger.sendCommand",
        [{ tabId }, "Page.captureScreenshot", { format: "jpeg" }],
      )) as { data?: string };
      expect(Date.now() - hungShotStart).toBeLessThan(1_000);
      expect(hungShot.data).toBe(btoa("dialog-shot"));
      expect(evalCallsWhileHung).toBeGreaterThan(0);

      const hungMouseStart = Date.now();
      await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 300, y: 220, buttons: 0 },
      ]);
      expect(Date.now() - hungMouseStart).toBeLessThan(1_000);
    } finally {
      (
        fake.api.debugger as {
          sendCommand: ChromeApi["debugger"]["sendCommand"];
        }
      ).sendCommand = origSendCommand;
      broker.disconnectAll("test cleanup");
    }
  });

  it("executes a 10-step drag rapidly with zero Chrome IPCs and no awaitPromise stall", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41021/extension/drag", {
      grantId: "grant-drag",
      clientName: "Agent Drag",
      background: true,
    });
    const tabId = broker.status()[0]!.tabIds[0]!;
    fake.tabs.set(tabId, { ...fake.tabs.get(tabId)!, active: true });
    fake.onActivated.emit({ tabId, windowId: 1 });
    await channels[0]!.onCommand!("chrome.debugger.attach", [{ tabId }, "1.3"]);

    // Any unexpected awaitPromise=true stalls each step by 400ms and is also asserted absent below.
    const origSendCommand = fake.api.debugger.sendCommand;
    (
      fake.api.debugger as { sendCommand: ChromeApi["debugger"]["sendCommand"] }
    ).sendCommand = async (target, method, params) => {
      if (method === "Runtime.evaluate" && params?.["awaitPromise"] === true) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return await origSendCommand(target, method, params);
    };

    try {
      const tabsGetsBefore = fake.getTabsGetCalls();
      const windowsGetsBefore = fake.getWindowsGetCalls();
      const beforeDragCmds = fake.sentCommands.length;
      const start = Date.now();

      await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: 100, y: 100, button: "left", clickCount: 1 },
      ]);
      for (let step = 1; step <= 10; step += 1) {
        await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
          { tabId },
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            x: 100 + step * 15,
            y: 100 + step * 5,
            button: "left",
            buttons: 1,
          },
        ]);
      }
      await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x: 250,
          y: 150,
          button: "left",
          clickCount: 1,
        },
      ]);

      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(1_000);
      expect(fake.getTabsGetCalls()).toBe(tabsGetsBefore);
      expect(fake.getWindowsGetCalls()).toBe(windowsGetsBefore);

      const evalCmds = fake.sentCommands
        .slice(beforeDragCmds)
        .filter((cmd) => cmd.method === "Runtime.evaluate");
      expect(
        evalCmds.some((cmd) => cmd.params?.["awaitPromise"] === true),
      ).toBe(false);
    } finally {
      (
        fake.api.debugger as {
          sendCommand: ChromeApi["debugger"]["sendCommand"];
        }
      ).sendCommand = origSendCommand;
      broker.disconnectAll("test cleanup");
    }
  });

  it("uses Page.startScreencast fast-path for full-viewport JPEG captures and falls back cleanly on timeout", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41022/extension/screencast", {
      grantId: "grant-sc",
      clientName: "Agent Screencast",
      background: true,
    });
    const tabId = broker.status()[0]!.tabIds[0]!;
    await channels[0]!.onCommand!("chrome.debugger.attach", [{ tabId }, "1.3"]);

    const origSendCommand = fake.api.debugger.sendCommand;
    let emitFrame = true;
    (
      fake.api.debugger as { sendCommand: ChromeApi["debugger"]["sendCommand"] }
    ).sendCommand = async (target, method, params) => {
      if (method === "Runtime.evaluate" && params?.["returnByValue"] === true) {
        fake.sentCommands.push({ tabId: target.tabId, method, params });
        return {
          result: {
            value: { x: 0, y: 0, width: 1280, height: 720, scale: 1, dpr: 2 },
          },
        };
      }
      if (method === "Page.startScreencast") {
        fake.sentCommands.push({ tabId: target.tabId, method, params });
        if (emitFrame) {
          queueMicrotask(() => {
            fake.onDebuggerEvent.emit(
              { tabId, sessionId: target.sessionId },
              "Page.screencastFrame",
              { data: btoa("fast-jpeg-frame"), sessionId: 42 },
            );
          });
        }
        return {};
      }
      if (method === "Page.captureScreenshot") {
        fake.sentCommands.push({ tabId: target.tabId, method, params });
        return { data: btoa("fallback-jpeg-frame") };
      }
      return await origSendCommand(target, method, params);
    };

    try {
      // 1. Fast-path succeeds on first screencast frame, acks, stops screencast, and skips captureScreenshot.
      const beforeFast = fake.sentCommands.length;
      const eventsBeforeFast = channels[0]!.events.length;
      const fast = (await channels[0]!.onCommand!(
        "chrome.debugger.sendCommand",
        [
          { tabId, sessionId: "pw-session-sc" },
          "Page.captureScreenshot",
          { format: "jpeg", quality: 75 },
        ],
      )) as { data?: string };
      expect(fast.data).toBe(btoa("fast-jpeg-frame"));
      const fastCmds = fake.sentCommands.slice(beforeFast);
      expect(
        fastCmds.find((cmd) => cmd.method === "Page.startScreencast")?.params,
      ).toEqual({
        format: "jpeg",
        quality: 75,
        everyNthFrame: 1,
        maxWidth: 2560,
        maxHeight: 1440,
      });
      expect(
        fastCmds.find((cmd) => cmd.method === "Page.screencastFrameAck")
          ?.params,
      ).toEqual({ sessionId: 42 });
      expect(fastCmds.some((cmd) => cmd.method === "Page.stopScreencast")).toBe(
        true,
      );
      expect(
        fastCmds.some((cmd) => cmd.method === "Page.captureScreenshot"),
      ).toBe(false);
      // Internal screencast frames must never leak to Playwright.
      expect(
        channels[0]!.events
          .slice(eventsBeforeFast)
          .some((e) => e.params[1] === "Page.screencastFrame"),
      ).toBe(false);

      // 2. Static tab produces no frame -> 450ms timeout stops screencast and falls back to captureScreenshot.
      emitFrame = false;
      const beforeFallback = fake.sentCommands.length;
      const fallback = (await channels[0]!.onCommand!(
        "chrome.debugger.sendCommand",
        [{ tabId }, "Page.captureScreenshot", { format: "jpeg" }],
      )) as { data?: string };
      expect(fallback.data).toBe(btoa("fallback-jpeg-frame"));
      const fallbackCmds = fake.sentCommands.slice(beforeFallback);
      expect(
        fallbackCmds.find((cmd) => cmd.method === "Page.startScreencast")
          ?.params,
      ).toEqual({
        format: "jpeg",
        quality: 80,
        everyNthFrame: 1,
        maxWidth: 2560,
        maxHeight: 1440,
      });
      expect(
        fallbackCmds.some((cmd) => cmd.method === "Page.stopScreencast"),
      ).toBe(true);
      expect(
        fallbackCmds.some((cmd) => cmd.method === "Page.captureScreenshot"),
      ).toBe(true);

      // 3. Full-page captures stay on Page.captureScreenshot and never invoke startScreencast.
      emitFrame = true;
      const beforeFullPage = fake.sentCommands.length;
      await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Page.captureScreenshot",
        { format: "jpeg", captureBeyondViewport: true },
      ]);
      const fullPageCmds = fake.sentCommands.slice(beforeFullPage);
      expect(
        fullPageCmds.some((cmd) => cmd.method === "Page.startScreencast"),
      ).toBe(false);
      expect(
        fullPageCmds.some((cmd) => cmd.method === "Page.captureScreenshot"),
      ).toBe(true);
    } finally {
      (
        fake.api.debugger as {
          sendCommand: ChromeApi["debugger"]["sendCommand"];
        }
      ).sendCommand = origSendCommand;
      broker.disconnectAll("test cleanup");
    }
  });

  it("preserves user-opened child tabs on revoke, waits for cold-start about:blank commit, and detaches if disposed mid-attach", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    // 1. Cold-start connectFromTab where tabs.update returns stale connect.html
    // and commits about:blank asynchronously via tabs.onUpdated.
    const connectTabId = 410;
    const connectUrl =
      "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/connect.html?ticket=t1";
    fake.tabs.set(connectTabId, {
      id: connectTabId,
      windowId: 1,
      url: connectUrl,
      active: true,
    });
    const origUpdate = fake.api.tabs.update;
    (
      fake.api.tabs as {
        update: ChromeApi["tabs"]["update"];
      }
    ).update = async (tabId, props) => {
      if (tabId === connectTabId && props.url === "about:blank") {
        // Simulate real Chrome returning the not-yet-committed URL synchronously.
        setTimeout(() => {
          const committed: ChromeTab = {
            ...fake.tabs.get(connectTabId)!,
            url: "about:blank",
          };
          fake.tabs.set(connectTabId, committed);
          fake.onUpdated.emit(connectTabId, { url: "about:blank" }, committed);
        }, 15);
        return fake.tabs.get(connectTabId)!;
      }
      return await origUpdate(tabId, props);
    };

    try {
      await broker.connectFromTab(
        connectTabId,
        "ws://127.0.0.1:41055/extension/cold",
        {
          grantId: "grant-cold",
          clientName: "Cold Agent",
          background: false,
        },
      );
      expect(broker.status()).toHaveLength(1);
      expect(broker.status()[0]?.tabIds).toContain(connectTabId);
    } finally {
      (
        fake.api.tabs as {
          update: ChromeApi["tabs"]["update"];
        }
      ).update = origUpdate;
    }

    // 2. Child tab created via openerTabId (e.g. user Cmd+click in Agent tab)
    // is detached/ungrouped on revoke but NEVER closed.
    const childTabId = 411;
    const childTab: ChromeTab = {
      id: childTabId,
      windowId: 1,
      url: "https://example.com/user-form",
      openerTabId: connectTabId,
      active: true,
    };
    fake.tabs.set(childTabId, childTab);
    fake.onCreated.emit(childTab);
    expect(broker.status()[0]?.tabIds).toContain(childTabId);

    // 3. Disposing while OwnedTab.attach() is awaiting tabs.get after
    // debugger.attach must still call debugger.detach so no tab stays attached.
    let releaseTabsGet: (() => void) | undefined;
    let tabsGetEntered: (() => void) | undefined;
    const tabsGetEnteredPromise = new Promise<void>((resolve) => {
      tabsGetEntered = resolve;
    });
    const origGet = fake.api.tabs.get;
    let interceptPostAttachGet = false;
    (
      fake.api.tabs as {
        get: ChromeApi["tabs"]["get"];
      }
    ).get = async (tabId) => {
      if (tabId === childTabId && interceptPostAttachGet) {
        interceptPostAttachGet = false;
        tabsGetEntered?.();
        await new Promise<void>((resolve) => {
          releaseTabsGet = resolve;
        });
      }
      return await origGet(tabId);
    };

    try {
      const origAttach = fake.api.debugger.attach;
      (
        fake.api.debugger as {
          attach: ChromeApi["debugger"]["attach"];
        }
      ).attach = async (target, version) => {
        await origAttach(target, version);
        if (target.tabId === childTabId) {
          interceptPostAttachGet = true;
        }
      };
      const attachPromise = channels[0]!.onCommand!("chrome.debugger.attach", [
        { tabId: childTabId },
        "1.3",
      ]);
      await tabsGetEnteredPromise;
      expect(fake.attachedTabs.has(childTabId)).toBe(true);

      // Revoke while attach is suspended between debugger.attach and tabs.get.
      broker.disconnectGrant("grant-cold", "Revoked by user");
      releaseTabsGet?.();
      await attachPromise.catch(() => {});

      await vi.waitFor(() => {
        expect(fake.attachedTabs.has(childTabId)).toBe(false);
        // Extension-created connect tab closes on revoke; child tab survives.
        expect(fake.tabs.has(connectTabId)).toBe(false);
        expect(fake.tabs.has(childTabId)).toBe(true);
      });
    } finally {
      (
        fake.api.tabs as {
          get: ChromeApi["tabs"]["get"];
        }
      ).get = origGet;
      broker.disconnectAll("test cleanup");
    }
  });

  it("creates follow-up agent tabs inside the session's existing window", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    const createdWithWindowIds: Array<number | undefined> = [];
    const origCreate = fake.api.tabs.create;
    let firstCreate = true;
    (
      fake.api.tabs as {
        create: ChromeApi["tabs"]["create"];
      }
    ).create = async (props) => {
      createdWithWindowIds.push(props.windowId);
      const tab = await origCreate(props);
      if (firstCreate) {
        firstCreate = false;
        const inWindow2: ChromeTab = { ...tab, windowId: 2 };
        fake.tabs.set(tab.id!, inWindow2);
        return inWindow2;
      }
      return tab;
    };

    try {
      await broker.connectDirect("ws://127.0.0.1:41055/extension/win", {
        grantId: "grant-win",
        clientName: "Agent Win",
        background: true,
      });
      const secondTab = (await channels[0]!.onCommand!("chrome.tabs.create", [
        { url: "https://example.com/second" },
      ])) as ChromeTab;
      expect(secondTab.windowId).toBe(2);
      expect(createdWithWindowIds).toEqual([1, 2]);
    } finally {
      (
        fake.api.tabs as {
          create: ChromeApi["tabs"]["create"];
        }
      ).create = origCreate;
      broker.disconnectAll("test cleanup");
    }
  });

  it("re-checks live tab group, pendingUrl, and session state after pendingGroupChanges", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41056/extension/race", {
      grantId: "grant-race",
      clientName: "Agent Race",
      background: true,
    });

    const ownedTabId = broker.status()[0]!.tabIds[0]!;
    let lingerGroupId = 0;
    await vi.waitFor(() => {
      const g = fake.tabs.get(ownedTabId)?.groupId;
      expect(g).toBeDefined();
      lingerGroupId = g!;
    });

    // Gate a pending group mutation so #onTabChangedGroup yields before re-reading live state.
    let releaseUngroup: (() => void) | undefined;
    let markBlockerEntered: (() => void) | undefined;
    const blockerEntered = new Promise<void>((resolve) => {
      markBlockerEntered = resolve;
    });
    const origUngroup = fake.api.tabs.ungroup;
    const ungroupedTabs: number[] = [];
    (
      fake.api.tabs as {
        ungroup: ChromeApi["tabs"]["ungroup"];
      }
    ).ungroup = async (tabIds) => {
      const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
      ungroupedTabs.push(...ids);
      if (ids.includes(888)) {
        await new Promise<void>((resolve) => {
          releaseUngroup = resolve;
          markBlockerEntered?.();
        });
      }
      await origUngroup(tabIds);
    };

    try {
      // Hold pendingGroupChanges open until the gated ungroup actually enters.
      const blocker = groups.ungroup(888);
      await blockerEntered;

      // 1. Tab dragged into Linger group, then dragged back out before pendingGroupChanges resolves.
      const bouncedTab: ChromeTab = {
        id: 501,
        windowId: 1,
        url: "https://example.com/bounced",
        groupId: lingerGroupId,
      };
      fake.tabs.set(501, bouncedTab);
      fake.onUpdated.emit(501, { groupId: lingerGroupId }, bouncedTab);
      // User drags it out of the group while pendingGroupChanges is still blocked.
      fake.tabs.set(501, { ...bouncedTab, groupId: -1 });

      // 2. Tab dragged into Linger group, then begins navigating to a restricted pendingUrl.
      const restrictedTab: ChromeTab = {
        id: 502,
        windowId: 1,
        url: "https://example.com/before",
        groupId: lingerGroupId,
      };
      fake.tabs.set(502, restrictedTab);
      fake.onUpdated.emit(502, { groupId: lingerGroupId }, restrictedTab);
      fake.tabs.set(502, {
        ...restrictedTab,
        url: "",
        pendingUrl: "chrome-untrusted://terminal",
      });

      releaseUngroup?.();
      await blocker;

      await vi.waitFor(() => {
        expect(ungroupedTabs).toContain(502);
      });
      expect(registry.ownerOf(501)).toBeUndefined();
      expect(registry.ownerOf(502)).toBeUndefined();

      // 3. Child tab opened from an owned tab with restricted pendingUrl is never claimed.
      const childPendingRestricted: ChromeTab = {
        id: 503,
        windowId: 1,
        url: "",
        pendingUrl: "chrome://settings",
        openerTabId: ownedTabId,
      };
      fake.tabs.set(503, childPendingRestricted);
      fake.onCreated.emit(childPendingRestricted);
      expect(registry.ownerOf(503)).toBeUndefined();

      // 4. Transfer to a closed session does not claim the tab.
      const targetSession = registry.ownerOf(ownedTabId)!;
      broker.disconnectAll("closing session");
      expect(targetSession.closed).toBe(true);
      const lateTab: ChromeTab = {
        id: 504,
        windowId: 1,
        url: "https://example.com/late",
      };
      fake.tabs.set(504, lateTab);
      await registry.transfer(lateTab, targetSession);
      expect(registry.ownerOf(504)).toBeUndefined();
    } finally {
      (
        fake.api.tabs as {
          ungroup: ChromeApi["tabs"]["ungroup"];
        }
      ).ungroup = origUngroup;
      broker.disconnectAll("test cleanup");
    }
  });

  it("validates RPC params, cleans up waitForDebuggableTab listeners on revoke, avoids orphaned purple groups on close race, and guards transfer/attach races", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    // 1. ClientSession rejects malformed RPC parameter shapes.
    await broker.connectDirect("ws://127.0.0.1:41020/extension/val", {
      grantId: "grant-val",
      clientName: "Agent Val",
      background: true,
    });
    const tabId = broker.status()[0]!.tabIds[0]!;
    await expect(
      channels[0]!.onCommand!("chrome.debugger.attach", [{ tabId }, 123]),
    ).rejects.toThrow(/protocol version/u);
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId },
        "Page.navigate",
        "not-an-object",
      ]),
    ).rejects.toThrow(/JSON object/u);
    await expect(
      channels[0]!.onCommand!("chrome.tabs.remove", [[-1]]),
    ).rejects.toThrow(/non-negative integer/u);
    await expect(
      channels[0]!.onCommand!("chrome.tabs.remove", [
        Array.from({ length: 65 }, (_, i) => i + 1),
      ]),
    ).rejects.toThrow(/Invalid tab id list/u);

    // 2. TabRegistry.transfer() does not throw or claim if the tab becomes restricted mid-transfer.
    const secondTab: ChromeTab = {
      id: 610,
      windowId: 1,
      url: "https://example.com/start",
    };
    fake.tabs.set(610, secondTab);
    const session = registry.ownerOf(tabId)!;
    const origGet = fake.api.tabs.get;
    (fake.api.tabs as { get: ChromeApi["tabs"]["get"] }).get = async (id) => {
      if (id === 610) {
        return { id: 610, windowId: 1, url: "chrome://settings" };
      }
      return await origGet(id);
    };
    await registry.transfer(secondTab, session);
    expect(registry.ownerOf(610)).toBeUndefined();
    (fake.api.tabs as { get: ChromeApi["tabs"]["get"] }).get = origGet;

    broker.disconnectAll("cleanup-1");

    // 3. connectFromTab cleans up tabs.onUpdated/onRemoved listeners immediately if grant is revoked mid-wait.
    const connectTabId = 710;
    fake.tabs.set(connectTabId, {
      id: connectTabId,
      windowId: 1,
      url: "chrome-extension://ext/connect.html",
    });
    const origUpdate = fake.api.tabs.update;
    let releaseWaitCheck!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      releaseWaitCheck = resolve;
    });
    (fake.api.tabs as { update: ChromeApi["tabs"]["update"] }).update = async (
      id,
    ) => {
      releaseWaitCheck();
      return {
        id,
        windowId: 1,
        url: "chrome-extension://ext/connect.html",
      };
    };
    const addUpdatedSpy = vi.spyOn(fake.api.tabs.onUpdated, "addListener");
    const removeUpdatedSpy = vi.spyOn(
      fake.api.tabs.onUpdated,
      "removeListener",
    );
    const addRemovedSpy = vi.spyOn(fake.api.tabs.onRemoved, "addListener");
    const removeRemovedSpy = vi.spyOn(
      fake.api.tabs.onRemoved,
      "removeListener",
    );
    const connectPromise = broker.connectFromTab(
      connectTabId,
      "ws://127.0.0.1:41021/extension/wait",
      {
        grantId: "grant-wait-revoke",
        clientName: "Agent Wait",
        background: true,
      },
    );
    await waitStarted;
    await vi.waitFor(() => {
      expect(addUpdatedSpy).toHaveBeenCalled();
      expect(addRemovedSpy).toHaveBeenCalled();
    });
    broker.disconnectGrant("grant-wait-revoke");
    await expect(connectPromise).rejects.toThrow(/Session closed/u);
    expect(removeUpdatedSpy).toHaveBeenCalledTimes(
      addUpdatedSpy.mock.calls.length,
    );
    expect(removeRemovedSpy).toHaveBeenCalledTimes(
      addRemovedSpy.mock.calls.length,
    );
    addUpdatedSpy.mockRestore();
    removeUpdatedSpy.mockRestore();
    addRemovedSpy.mockRestore();
    removeRemovedSpy.mockRestore();
    (fake.api.tabs as { update: ChromeApi["tabs"]["update"] }).update =
      origUpdate;

    // 4. Closing a session while tabs.group() is awaiting does NOT leave an orphaned purple group.
    let releaseGroup!: () => void;
    const groupEntered = new Promise<void>((resolve) => {
      const origGroup = fake.api.tabs.group;
      (fake.api.tabs as { group: ChromeApi["tabs"]["group"] }).group = async (
        opts,
      ) => {
        resolve();
        await new Promise<void>((done) => {
          releaseGroup = done;
        });
        return await origGroup(opts);
      };
    });
    await broker.connectDirect("ws://127.0.0.1:41022/extension/race", {
      grantId: "grant-group-race",
      clientName: "Agent Race",
      background: true,
    });
    await groupEntered;
    broker.disconnectGrant("grant-group-race");
    releaseGroup();
    await new Promise((r) => setTimeout(r, 20));
    const purpleGroups = [...fake.groups.values()].filter(
      (g) => g.color === "purple",
    );
    expect(purpleGroups).toEqual([]);
  });

  it("never leaks zombie sessions, ChromeListeners, or keepalive timers when a RelayChannel closes before or during attach", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeChrome();
      const getPlatformInfoSpy = vi.spyOn(fake.api.runtime, "getPlatformInfo");
      const setTitleSpy = vi.spyOn(fake.api.action, "setTitle");
      const listeners = new ChromeListeners();
      const registry = new TabRegistry(fake.api, listeners);
      const groups = new TabGroupManager(fake.api, registry, listeners);
      await Promise.all([registry.ready, groups.ready]);

      // 1. Pre-closed RelayChannel passed into connectDirect must reject
      // cleanly with zero leaked sessions, tabs, listeners, or keepalive timers.
      const preClosedChannel = new FakeChannel();
      preClosedChannel.close();
      const broker = new ConnectionBroker(
        fake.api,
        registry,
        groups,
        listeners,
        async () => preClosedChannel,
      );

      await expect(
        broker.connectDirect("ws://127.0.0.1:41030/extension/preclosed", {
          grantId: "grant-preclosed",
          clientName: "Zombie Agent",
          background: true,
        }),
      ).rejects.toThrow(/closed before session attached/u);

      expect(broker.status()).toEqual([]);
      expect(fake.tabs.size).toBe(0);
      expect(fake.onCreated.size).toBe(0);
      expect(fake.onDebuggerEvent.size).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(getPlatformInfoSpy).not.toHaveBeenCalled();

      // 1b. Pre-closed RelayChannel passed into connectFromTab must also reject
      // cleanly with zero leaked sessions, reservations, or timers.
      const connectTabId = 777;
      fake.tabs.set(connectTabId, {
        id: connectTabId,
        windowId: 1,
        url: "chrome-extension://ext/connect.html",
      });
      await expect(
        broker.connectFromTab(
          connectTabId,
          "ws://127.0.0.1:41030/extension/preclosed-tab",
          {
            grantId: "grant-preclosed-tab",
            clientName: "Zombie Tab Agent",
            background: true,
          },
        ),
      ).rejects.toThrow(/closed before session attached/u);
      expect(broker.status()).toEqual([]);
      expect(registry.isReserved(connectTabId)).toBe(false);
      expect(fake.onCreated.size).toBe(0);
      expect(fake.onDebuggerEvent.size).toBe(0);
      fake.tabs.delete(connectTabId);

      // 2. Channel that flips closed=true silently (without firing onClose)
      // while acquireInitialTab is awaiting must still clean up #sessions,
      // remove the created tab, disable listeners, reset badge, orphan groups,
      // and stop the 20s keepalive timer.
      const orphanSpy = vi.spyOn(groups, "orphan");
      const silentChannel: RelayChannel = {
        closed: false,
        sendEvent: () => {},
        close: () => {
          (silentChannel as { closed: boolean }).closed = true;
        },
      };
      const origCreate = fake.api.tabs.create;
      (fake.api.tabs as { create: ChromeApi["tabs"]["create"] }).create =
        async (props) => {
          const tab = await origCreate(props);
          // Mark channel closed without invoking onClose (emulating missed close).
          (silentChannel as { closed: boolean }).closed = true;
          return tab;
        };

      const broker2 = new ConnectionBroker(
        fake.api,
        registry,
        groups,
        listeners,
        async () => silentChannel,
      );
      await expect(
        broker2.connectDirect("ws://127.0.0.1:41031/extension/silent-close", {
          grantId: "grant-silent",
          clientName: "Silent Close Agent",
          background: true,
        }),
      ).rejects.toThrow(/Session closed while opening initial tab/u);
      (fake.api.tabs as { create: ChromeApi["tabs"]["create"] }).create =
        origCreate;

      expect(broker2.status()).toEqual([]);
      expect(fake.tabs.size).toBe(0);
      expect(fake.onCreated.size).toBe(0);
      expect(fake.onDebuggerEvent.size).toBe(0);
      expect(setTitleSpy).toHaveBeenLastCalledWith({ title: "Linger" });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(orphanSpy).toHaveBeenCalledOnce();
      expect(getPlatformInfoSpy).not.toHaveBeenCalled();
      orphanSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards OOPIF executionContextDestroyed and primary executionContextsCleared events to Playwright", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41032/extension/oopif", {
      grantId: "grant-oopif",
      clientName: "OOPIF Agent",
      background: true,
    });
    const tabId = broker.status()[0]!.tabIds[0]!;
    await channels[0]!.onCommand!("chrome.debugger.attach", [{ tabId }, "1.3"]);

    // Overlay mounted with executionContextId 77 on the primary session.
    // An OOPIF destroying its own context id 77 must be forwarded to Playwright.
    const beforeOopif = channels[0]!.events.length;
    fake.onDebuggerEvent.emit(
      { tabId, sessionId: "oopif-stripe-1" },
      "Runtime.executionContextDestroyed",
      { executionContextId: 77 },
    );
    expect(channels[0]!.events.slice(beforeOopif)).toEqual([
      {
        method: "chrome.debugger.onEvent",
        params: [
          { tabId, sessionId: "oopif-stripe-1" },
          "Runtime.executionContextDestroyed",
          { executionContextId: 77 },
        ],
      },
    ]);

    // Main document navigation emits Runtime.executionContextsCleared: it must
    // be forwarded to Playwright AND purge stale overlay context id 77 so a
    // subsequent page context destroy with id 77 is also forwarded.
    const beforeCleared = channels[0]!.events.length;
    fake.onDebuggerEvent.emit(
      { tabId },
      "Runtime.executionContextsCleared",
      {},
    );
    fake.onDebuggerEvent.emit({ tabId }, "Runtime.executionContextDestroyed", {
      executionContextId: 77,
    });
    expect(channels[0]!.events.slice(beforeCleared)).toEqual([
      {
        method: "chrome.debugger.onEvent",
        params: [{ tabId }, "Runtime.executionContextsCleared", {}],
      },
      {
        method: "chrome.debugger.onEvent",
        params: [
          { tabId },
          "Runtime.executionContextDestroyed",
          { executionContextId: 77 },
        ],
      },
    ]);

    broker.disconnectAll("cleanup");
  });

  it("keeps connectFromTab reserved until claim, respects pendingUrl in waitForDebuggableTab, and preserves takeover locks across close", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    const connectTabId = 700;
    fake.tabs.set(connectTabId, {
      id: connectTabId,
      windowId: 1,
      url: fake.api.runtime.getURL("connect.html"),
    });

    let reservedDuringUpdate = false;
    let resolveUpdate!: (tab: ChromeTab) => void;
    const origUpdate = fake.api.tabs.update;
    (
      fake.api.tabs as {
        update: typeof fake.api.tabs.update;
      }
    ).update = async (tabId, props) => {
      if (tabId === connectTabId) {
        reservedDuringUpdate = registry.isReserved(connectTabId);
        return await new Promise<ChromeTab>((resolve) => {
          resolveUpdate = resolve;
        });
      }
      return await origUpdate(tabId, props);
    };

    const connectPromise = broker.connectFromTab(
      connectTabId,
      "ws://127.0.0.1:41090/extension/cft",
      {
        grantId: "grant-cft",
        clientName: "Cold Agent",
        background: true,
      },
    );

    await vi.waitFor(() => {
      expect(typeof resolveUpdate).toBe("function");
    });
    expect(reservedDuringUpdate).toBe(true);
    expect(registry.isReserved(connectTabId)).toBe(true);

    // A concurrent connectFromTab on the same tab must fail without clearing the reservation.
    await expect(
      broker.connectFromTab(
        connectTabId,
        "ws://127.0.0.1:41090/extension/cft2",
        {
          grantId: "grant-cft-2",
          clientName: "Other Agent",
          background: true,
        },
      ),
    ).rejects.toThrow(/already has a connection in progress/u);
    expect(registry.isReserved(connectTabId)).toBe(true);

    // Return a tab whose url is about:blank but pendingUrl is chrome://settings:
    // waitForDebuggableTab must keep waiting (and keep the tab reserved) instead
    // of handing a restricted tab to registry.claim().
    const pendingRestricted: ChromeTab = {
      id: connectTabId,
      windowId: 1,
      url: "about:blank",
      pendingUrl: "chrome://settings",
    };
    fake.tabs.set(connectTabId, pendingRestricted);
    resolveUpdate(pendingRestricted);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(registry.isReserved(connectTabId)).toBe(true);
    expect(registry.ownerOf(connectTabId)).toBeUndefined();

    // Once navigation commits to clean about:blank, connectFromTab claims atomically.
    const cleanTab: ChromeTab = {
      id: connectTabId,
      windowId: 1,
      url: "about:blank",
    };
    fake.tabs.set(connectTabId, cleanTab);
    fake.onUpdated.emit(connectTabId, { url: "about:blank" }, cleanTab);

    const sessionId = await connectPromise;
    expect(registry.isReserved(connectTabId)).toBe(false);
    expect(registry.ownerOf(connectTabId)).toBeDefined();

    // ClientSession enforces CDP policy: arbitrary universal-access worlds and
    // Target.sendMessageToTarget are rejected, while Playwright's own utility
    // world request is downgraded to grantUniveralAccess: false.
    await channels[0]!.onCommand!("chrome.debugger.attach", [
      { tabId: connectTabId },
      "1.3",
    ]);
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: connectTabId },
        "Target.sendMessageToTarget",
        { targetId: "other", message: "{}" },
      ]),
    ).rejects.toThrow(/not allowed/u);
    await expect(
      channels[0]!.onCommand!("chrome.debugger.sendCommand", [
        { tabId: connectTabId },
        "Page.createIsolatedWorld",
        { frameId: "f1", grantUniveralAccess: true, worldName: "evil" },
      ]),
    ).rejects.toThrow(/not allowed/u);

    const beforePwWorld = fake.sentCommands.length;
    await channels[0]!.onCommand!("chrome.debugger.sendCommand", [
      { tabId: connectTabId },
      "Page.createIsolatedWorld",
      {
        frameId: "f1",
        grantUniveralAccess: true,
        worldName: "__playwright_utility_world_page@0123456789abcdef",
      },
    ]);
    const forwardedPwWorld = fake.sentCommands
      .slice(beforePwWorld)
      .find((c) => c.method === "Page.createIsolatedWorld");
    expect(forwardedPwWorld?.params?.["grantUniveralAccess"]).toBe(false);

    // Takeover lock remains intact across mid-await session close: a second
    // takeover call must wait for the first in-flight pause to settle instead
    // of interleaving.
    let releaseDetach!: () => void;
    const origDetach = fake.api.debugger.detach;
    (fake.api.debugger as { detach: typeof fake.api.debugger.detach }).detach =
      async (target) => {
        await new Promise<void>((resolve) => {
          releaseDetach = resolve;
        });
        return await origDetach(target);
      };

    const firstTakeover = broker
      .startHumanTakeover(sessionId, { durationSec: 10, focusTab: false })
      .catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(typeof releaseDetach).toBe("function");
    });

    // Close session while firstTakeover is suspended on debugger.detach().
    broker.disconnectSession(sessionId, "Closed mid-takeover");

    let secondResolved = false;
    const secondTakeover = broker
      .resumeHumanTakeover(sessionId)
      .catch((error: unknown) => error)
      .finally(() => {
        secondResolved = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(secondResolved).toBe(false);

    releaseDetach();
    await firstTakeover;
    await secondTakeover;
    expect(secondResolved).toBe(true);
  });

  it("ungroups only tabs belonging to shared groups in TabGroupManager.orphan and evicts closed windows from TabRegistry", async () => {
    const fake = createFakeChrome();
    const ungroupedCalls: number[][] = [];
    const origUngroup = fake.api.tabs.ungroup;
    (fake.api.tabs as { ungroup: typeof fake.api.tabs.ungroup }).ungroup =
      async (tabIds) => {
        ungroupedCalls.push(Array.isArray(tabIds) ? [...tabIds] : [tabIds]);
        return await origUngroup(tabIds);
      };

    const listeners = new ChromeListeners();
    listeners.setEnabled(true);
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);

    const makeSession = () => ({
      closed: false,
      tabClaimed: () => {},
      tabReleased: () => {},
      tabClosed: () => {},
      debuggerDetached: () => {},
      cdpEvent: () => {},
      userRequestedStop: () => {},
    });

    const sessionA = makeSession();
    const sessionB = makeSession();
    groups.register(sessionA, { color: "purple", title: "Linger" });
    groups.register(sessionB, { color: "purple", title: "Linger" });

    // Window 1: Session A (tab 1) and Session B (tab 3) share a group.
    // Window 2: Session A (tab 2) exclusively owns its own group.
    const tab1: ChromeTab = { id: 1, windowId: 1, url: "https://a.example" };
    const tab2: ChromeTab = { id: 2, windowId: 2, url: "https://b.example" };
    const tab3: ChromeTab = { id: 3, windowId: 1, url: "https://c.example" };
    fake.tabs.set(1, tab1);
    fake.tabs.set(2, tab2);
    fake.tabs.set(3, tab3);

    registry.claim(tab1, sessionA, { announce: false });
    registry.claim(tab2, sessionA, { announce: false });
    registry.claim(tab3, sessionB, { announce: false });

    await vi.waitFor(() => {
      expect(fake.tabs.get(1)?.groupId).toBeDefined();
      expect(fake.tabs.get(2)?.groupId).toBeDefined();
      expect(fake.tabs.get(3)?.groupId).toBeDefined();
    });
    const win1GroupId = fake.tabs.get(1)!.groupId!;
    const win2GroupId = fake.tabs.get(2)!.groupId!;
    expect(fake.tabs.get(3)!.groupId).toBe(win1GroupId);
    expect(win2GroupId).not.toBe(win1GroupId);

    // Stopping Session A must ONLY ungroup tab 1 (in shared Window 1 group),
    // leaving tab 2 intact inside Window 2's dimmed grey orphan group.
    await registry.releaseAll(sessionA);
    await groups.orphan(sessionA, [1, 2]);

    expect(ungroupedCalls).toEqual([[1]]);
    expect(fake.tabs.get(1)?.groupId).toBe(-1);
    expect(fake.tabs.get(2)?.groupId).toBe(win2GroupId);
    expect(fake.groups.get(win2GroupId)?.color).toBe("grey");
    expect(fake.groups.get(win1GroupId)?.color).toBe("purple");

    // TabRegistry evicts closed windows on windows.onRemoved so re-activating
    // that windowId queries chrome.windows.get again rather than hitting stale cache.
    const getsBeforeRemove = fake.getWindowsGetCalls();
    fake.onActivated.emit({ tabId: 3, windowId: 2 });
    await Promise.resolve();
    expect(fake.getWindowsGetCalls()).toBe(getsBeforeRemove);

    fake.onWindowRemoved.emit(2);
    fake.onActivated.emit({ tabId: 3, windowId: 2 });
    await vi.waitFor(() => {
      expect(fake.getWindowsGetCalls()).toBeGreaterThan(getsBeforeRemove);
    });

    // Also verify #refreshAllWindowVisibility prunes windows absent from windows.getAll().
    const getsBeforeFocus = fake.getWindowsGetCalls();
    fake.onFocusChanged.emit(1);
    await vi.waitFor(() => {
      fake.onActivated.emit({ tabId: 3, windowId: 2 });
      expect(fake.getWindowsGetCalls()).toBeGreaterThan(getsBeforeFocus);
    });

    await registry.releaseAll(sessionB);
  });

  it("retries a failed group lookup before choosing a window", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await groups.ready;
    fake.tabs.set(601, { id: 601, windowId: 1, groupId: 72 });
    fake.groups.set(72, { title: "Linger", color: "grey" });
    const query = vi
      .spyOn(fake.api.tabGroups, "query")
      .mockRejectedValueOnce(new Error("busy"));
    expect(await groups.findPreferredGroup()).toEqual({
      windowId: 1,
      groupId: 72,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["en-US", "Linger", "grey", "LingerX Assistant"],
    ["zh-CN", "Linger", "purple", "LingerX \u52a9\u624b"],
    ["zh-CN", "LingerX Assistant", "grey", "LingerX \u52a9\u624b"],
    ["en-US", "LingerX \u52a9\u624b", "purple", "LingerX Assistant"],
  ] as const)(
    "reuses restored %s / %s groups without claiming personal tabs",
    async (language, title, color, expected) => {
      vi.stubGlobal("navigator", { language });
      const fake = createFakeChrome();
      const personal = {
        id: 601,
        windowId: 1,
        url: "https://example.org",
        groupId: -1,
        active: true,
      };
      const restored = { ...personal, id: 602, groupId: 72, active: false };
      fake.tabs.set(601, personal);
      fake.tabs.set(602, restored);
      fake.groups.set(72, { title, color });
      const listeners = new ChromeListeners();
      const registry = new TabRegistry(fake.api, listeners);
      const groups = new TabGroupManager(fake.api, registry, listeners);
      const channel = new FakeChannel();
      const broker = new ConnectionBroker(
        fake.api,
        registry,
        groups,
        listeners,
        async () => channel,
      );
      try {
        await broker.connectDirect("ws://127.0.0.1:41051/extension/1", {
          grantId: "grant-reuse",
          clientName: "Agent",
          background: true,
          tabGroup: { title: "Linger" },
        });
        const tabId = broker.status()[0]!.tabIds[0]!;
        await vi.waitFor(() => expect(fake.tabs.get(tabId)?.groupId).toBe(72));
        expect(fake.groups.size).toBe(1);
        expect(fake.groups.get(72)).toEqual({
          color: "purple",
          title: expected,
        });
        expect(fake.tabs.get(601)).toEqual(personal);
        expect(fake.tabs.get(602)).toEqual(restored);
        expect(registry.ownerOf(601)).toBeUndefined();
        expect(registry.ownerOf(602)).toBeUndefined();
      } finally {
        channel.close();
        vi.unstubAllGlobals();
      }
    },
  );

  it("reuses the same Linger tab and tab group across idle disconnects, SW restarts, multi-window focus shifts, and concurrent sessions without hijacking user tabs", async () => {
    const fake = createFakeChrome();
    let focusedWindowId = 1;
    (
      fake.api.windows as {
        getLastFocused: ChromeApi["windows"]["getLastFocused"];
        getAll: ChromeApi["windows"]["getAll"];
      }
    ).getLastFocused = async () => ({
      id: focusedWindowId,
      type: "normal",
      state: "normal",
      focused: true,
    });
    (
      fake.api.windows as {
        getAll: ChromeApi["windows"]["getAll"];
      }
    ).getAll = async () => [
      {
        id: 1,
        type: "normal",
        state: "normal",
        focused: focusedWindowId === 1,
      },
      {
        id: 2,
        type: "normal",
        state: "normal",
        focused: focusedWindowId === 2,
      },
    ];

    const listeners1 = new ChromeListeners();
    const registry1 = new TabRegistry(fake.api, listeners1);
    const groups1 = new TabGroupManager(fake.api, registry1, listeners1);
    await Promise.all([registry1.ready, groups1.ready]);

    const channels: FakeChannel[] = [];
    const broker1 = new ConnectionBroker(
      fake.api,
      registry1,
      groups1,
      listeners1,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    // 1. Session 1 creates an extension tab in Window 1 and navigates to a real page.
    await broker1.connectDirect("ws://127.0.0.1:41051/extension/1", {
      grantId: "grant-reuse",
      clientName: "Agent 1",
      background: true,
    });
    const tab1Id = broker1.status()[0]!.tabIds[0]!;
    let group1Id = 0;
    await vi.waitFor(() => {
      const gid = fake.tabs.get(tab1Id)?.groupId;
      expect(gid).toBeDefined();
      expect(fake.groups.get(gid!)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
      group1Id = gid!;
    });
    const navigatedTab = {
      ...fake.tabs.get(tab1Id)!,
      url: "https://example.com/task-1",
    };
    fake.tabs.set(tab1Id, navigatedTab);

    // Session 1 ends normally (e.g., 10-minute idle expiry or room switch):
    // tab stays open in the dimmed grey Linger group.
    channels[0]!.close();
    await vi.waitFor(() => {
      expect(fake.groups.get(group1Id)).toEqual({
        color: "grey",
        title: "LingerX Assistant",
      });
    });
    expect(fake.tabs.has(tab1Id)).toBe(true);

    // 2. User focuses Chrome Window 2, then Session 2 connects:
    // MUST pick Window 1 (where the Linger group lives), reuse tab1Id in the
    // SAME group1Id, and re-illuminate group1Id back to purple without creating
    // a new tab or duplicate Linger group.
    focusedWindowId = 2;
    await broker1.connectDirect("ws://127.0.0.1:41052/extension/2", {
      grantId: "grant-reuse",
      clientName: "Agent 2",
      background: true,
    });
    expect(broker1.status()).toHaveLength(1);
    expect(broker1.status()[0]!.tabIds).toEqual([tab1Id]);
    expect(fake.tabs.size).toBe(1);
    await vi.waitFor(() => {
      expect(fake.groups.get(group1Id)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
    });
    expect(fake.groups.size).toBe(1);

    // 3. Simulate an MV3 Service Worker cold restart while Session 2 disconnects:
    // instantiate fresh Registry + TabGroupManager + Broker over the same storage.session.
    channels[1]!.close();
    await vi.waitFor(() => {
      expect(fake.groups.get(group1Id)).toEqual({
        color: "grey",
        title: "LingerX Assistant",
      });
    });

    const listeners2 = new ChromeListeners();
    const registry2 = new TabRegistry(fake.api, listeners2);
    const groups2 = new TabGroupManager(fake.api, registry2, listeners2);
    await Promise.all([registry2.ready, groups2.ready]);
    const broker2 = new ConnectionBroker(
      fake.api,
      registry2,
      groups2,
      listeners2,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    // 4. Two Agents connect concurrently after the SW restart while 1 idle Linger
    // tab exists: one reuses tab1Id, the second opens a fresh tab in the SAME
    // Window 1 and SAME group1Id (zero race, zero duplicate group).
    await Promise.all([
      broker2.connectDirect("ws://127.0.0.1:41053/extension/3a", {
        grantId: "grant-reuse",
        clientName: "Agent 3A",
        background: true,
      }),
      broker2.connectDirect("ws://127.0.0.1:41054/extension/3b", {
        grantId: "grant-reuse",
        clientName: "Agent 3B",
        background: true,
      }),
    ]);
    expect(broker2.status()).toHaveLength(2);
    const activeTabIds = broker2.status().flatMap((s) => s.tabIds);
    expect(activeTabIds).toContain(tab1Id);
    expect(new Set(activeTabIds).size).toBe(2);
    const secondTabId = activeTabIds.find((id) => id !== tab1Id)!;
    expect(fake.tabs.get(secondTabId)?.windowId).toBe(1);
    await vi.waitFor(() => {
      expect(fake.tabs.get(tab1Id)?.groupId).toBe(group1Id);
      expect(fake.tabs.get(secondTabId)?.groupId).toBe(group1Id);
      expect(fake.groups.get(group1Id)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
    });
    expect(fake.groups.size).toBe(1);

    // 4b. When one concurrent session closes while another session stays active
    // in the same Linger group, the closed session's extension-created tab stays
    // inside the Linger group (never ejected onto the user's tab strip) and is
    // immediately reused by the next connecting session.
    const secondTabNav = {
      ...fake.tabs.get(secondTabId)!,
      url: "https://example.com/concurrent-done",
    };
    fake.tabs.set(secondTabId, secondTabNav);
    const secondSessionIdx = broker2
      .status()
      .findIndex((s) => s.tabIds.includes(secondTabId));
    const channelForSecond = channels[channels.length - 2 + secondSessionIdx]!;
    channelForSecond.close();
    await vi.waitFor(() => {
      expect(broker2.status()).toHaveLength(1);
      expect(fake.tabs.get(secondTabId)?.groupId).toBe(group1Id);
      expect(fake.groups.get(group1Id)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
    });
    await broker2.connectDirect("ws://127.0.0.1:41054/extension/3c", {
      grantId: "grant-reuse",
      clientName: "Agent 3C",
      background: true,
    });
    expect(broker2.status()).toHaveLength(2);
    expect(broker2.status().flatMap((s) => s.tabIds)).toContain(secondTabId);
    expect(fake.tabs.size).toBe(2);

    // 5. Close both extension tabs and leave only a user-created tab inside the
    // grey Linger group: a new session MUST NOT hijack the user's tab; it opens
    // a fresh extension tab inside the same group1Id instead.
    broker2.disconnectAll("cleanup");
    await vi.waitFor(() => {
      expect(broker2.status()).toHaveLength(0);
    });
    fake.tabs.delete(tab1Id);
    fake.onRemoved.emit(tab1Id, { windowId: 1, isWindowClosing: false });
    fake.tabs.delete(secondTabId);
    fake.onRemoved.emit(secondTabId, { windowId: 1, isWindowClosing: false });
    const userOwnedTab: ChromeTab = {
      id: 888,
      windowId: 1,
      url: "https://mail.example.com/inbox",
      groupId: group1Id,
    };
    fake.tabs.set(888, userOwnedTab);

    await broker2.connectDirect("ws://127.0.0.1:41055/extension/4", {
      grantId: "grant-reuse",
      clientName: "Agent 4",
      background: true,
    });
    const agent4TabId = broker2.status()[0]!.tabIds[0]!;
    expect(agent4TabId).not.toBe(888);
    expect(fake.tabs.get(agent4TabId)?.windowId).toBe(1);
    await vi.waitFor(() => {
      expect(fake.tabs.get(agent4TabId)?.groupId).toBe(group1Id);
      expect(fake.groups.get(group1Id)).toEqual({
        color: "purple",
        title: "LingerX Assistant",
      });
    });
    expect(fake.groups.size).toBe(1);
    broker2.disconnectAll("test cleanup");
  });

  it("isolates idle extension tabs per grant, clears on disconnectGrant, and reconciles tabs dragged out while idle", async () => {
    const fake = createFakeChrome();
    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);
    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    // 1. Grant A opens a tab and navigates to a page, then disconnects cleanly.
    await broker.connectDirect("ws://127.0.0.1:41061/extension/grant-a-1", {
      grantId: "grant-a",
      clientName: "Grant A",
      background: true,
    });
    const tabAId = broker.status()[0]!.tabIds[0]!;
    await vi.waitFor(() => {
      expect(fake.tabs.get(tabAId)?.groupId).toBeGreaterThan(0);
    });
    const groupId = fake.tabs.get(tabAId)!.groupId!;
    fake.tabs.set(tabAId, {
      ...fake.tabs.get(tabAId)!,
      url: "https://private.example.com/a",
    });
    channels[0]!.close();
    await vi.waitFor(() => {
      expect(broker.status()).toHaveLength(0);
      expect(fake.groups.get(groupId)?.color).toBe("grey");
    });
    expect(registry.isManagedTabForGrant(tabAId, "grant-a")).toBe(true);
    expect(registry.isManagedTabForGrant(tabAId, "grant-b")).toBe(false);

    // 2. Grant B connects while tabAId sits idle in the same Linger group:
    // MUST NOT reuse Grant A's tab across grants.
    await broker.connectDirect("ws://127.0.0.1:41062/extension/grant-b-1", {
      grantId: "grant-b",
      clientName: "Grant B",
      background: true,
    });
    const tabBId = broker.status()[0]!.tabIds[0]!;
    expect(tabBId).not.toBe(tabAId);
    fake.tabs.set(tabBId, {
      ...fake.tabs.get(tabBId)!,
      url: "https://private.example.com/b",
    });

    // 3. Two sessions active in the same group, then disconnectAll closes both
    // synchronously: group MUST still dim to grey without racing orphan().
    await broker.connectDirect("ws://127.0.0.1:41063/extension/grant-a-2", {
      grantId: "grant-a",
      clientName: "Grant A2",
      background: true,
    });
    expect(broker.status()).toHaveLength(2);
    expect(broker.status().flatMap((s) => s.tabIds)).toContain(tabAId);
    broker.disconnectAll("shutdown");
    await vi.waitFor(() => {
      expect(broker.status()).toHaveLength(0);
      expect(fake.groups.get(groupId)).toEqual({
        color: "grey",
        title: "LingerX Assistant",
      });
    });

    // 4. While ChromeListeners is disabled (0 active sessions), user drags
    // tabAId out of the Linger group (groupId: -1) so no onUpdated listener runs.
    // Next connect for Grant A MUST reconcile managed tabs, forget tabAId, and
    // open a fresh tab instead of reusing tabAId.
    fake.tabs.set(tabAId, { ...fake.tabs.get(tabAId)!, groupId: -1 });
    await broker.connectDirect("ws://127.0.0.1:41064/extension/grant-a-3", {
      grantId: "grant-a",
      clientName: "Grant A3",
      background: true,
    });
    expect(registry.isManagedTabForGrant(tabAId, "grant-a")).toBe(false);
    const tabA3Id = broker.status()[0]!.tabIds[0]!;
    expect(tabA3Id).not.toBe(tabAId);
    expect(tabA3Id).not.toBe(tabBId);

    // 5. Revoking Grant B forgets Grant B's idle managed tab so a later
    // reconnect under Grant B cannot reuse it.
    broker.disconnectGrant("grant-b", "Grant revoked");
    expect(registry.isManagedTabForGrant(tabBId, "grant-b")).toBe(false);
    broker.disconnectAll("cleanup");
  });

  it("excludes tabs mid-dispose from idle reuse until debugger detach settles", async () => {
    const fake = createFakeChrome();
    let releaseDetach!: () => void;
    let blockDetach = false;
    const origDetach = fake.api.debugger.detach;
    fake.api.debugger.detach = async (target) => {
      if (blockDetach) {
        await new Promise<void>((resolve) => {
          releaseDetach = resolve;
        });
      }
      await origDetach(target);
    };

    const listeners = new ChromeListeners();
    const registry = new TabRegistry(fake.api, listeners);
    const groups = new TabGroupManager(fake.api, registry, listeners);
    await Promise.all([registry.ready, groups.ready]);
    const channels: FakeChannel[] = [];
    const broker = new ConnectionBroker(
      fake.api,
      registry,
      groups,
      listeners,
      async () => {
        const ch = new FakeChannel();
        channels.push(ch);
        return ch;
      },
    );

    await broker.connectDirect("ws://127.0.0.1:41071/extension/dispose-1", {
      grantId: "grant-dispose",
      clientName: "Dispose 1",
      background: true,
    });
    const tab1Id = broker.status()[0]!.tabIds[0]!;
    await vi.waitFor(() => {
      expect(fake.tabs.get(tab1Id)?.groupId).toBeGreaterThan(0);
    });
    // Attach debugger so dispose() awaits chrome.debugger.detach().
    await channels[0]!.onCommand!("chrome.debugger.attach", [
      { tabId: tab1Id },
      "1.3",
    ]);
    fake.tabs.set(tab1Id, {
      ...fake.tabs.get(tab1Id)!,
      url: "https://example.com/disposing",
    });

    blockDetach = true;
    channels[0]!.close();
    await vi.waitFor(() => {
      expect(registry.isDisposing(tab1Id)).toBe(true);
    });

    // While tab1Id is mid-dispose, a concurrent connect MUST NOT reclaim it.
    await broker.connectDirect("ws://127.0.0.1:41072/extension/dispose-2", {
      grantId: "grant-dispose",
      clientName: "Dispose 2",
      background: true,
    });
    const tab2Id = broker.status()[0]!.tabIds[0]!;
    expect(tab2Id).not.toBe(tab1Id);

    releaseDetach();
    await vi.waitFor(() => {
      expect(registry.isDisposing(tab1Id)).toBe(false);
    });
    broker.disconnectAll("cleanup");
  });
});
