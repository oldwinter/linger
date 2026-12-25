import { describe, expect, it, vi } from "vitest";

import { LingerExtensionController } from "../src/background.js";
import type { RelayChannel } from "../src/channel.js";
import type {
  ChromeApi,
  ChromeEvent,
  ChromeMessageSender,
  ChromePort,
  ChromeTab,
} from "../src/chrome-types.js";
import { renderManagePage } from "../src/ui/manage.js";
import { renderPopup } from "../src/ui/popup.js";

class TestEvent<TArgs extends unknown[]> implements ChromeEvent<TArgs> {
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

class StubChannel implements RelayChannel {
  closed = false;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;

  sendEvent(_method: string, _params: unknown[]): void {}

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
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
  readonly attributes = new Map<string, string>();
  readonly #classes = new Set<string>();
  readonly #listeners = new Map<string, Array<() => void>>();

  readonly classList = {
    add: (...names: string[]) => {
      for (const name of names) this.#classes.add(name);
    },
    remove: (...names: string[]) => {
      for (const name of names) this.#classes.delete(name);
    },
    contains: (name: string) => this.#classes.has(name),
  };

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  findByAction(action: string): FakeElement | undefined {
    if (this.attributes.get("data-action") === action) return this;
    for (const child of this.children) {
      const found = child.findByAction(action);
      if (found) return found;
    }
    return undefined;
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
    for (const listener of this.#listeners.get("click") ?? []) {
      listener();
    }
  }
}

function createPopupDomFixture() {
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
  const fakeDocument = {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (_tag: string) => new FakeElement(),
  };
  return { elements, fakeDocument };
}

describe("LingerExtensionController & popup", () => {
  it("returns getManageState immediately even when native hello hangs and registers no dead action.onClicked listener", async () => {
    const onMessage = new TestEvent<
      [unknown, ChromeMessageSender, (response?: unknown) => void]
    >();
    const onClicked = new TestEvent<[ChromeTab]>();
    const portOnMessage = new TestEvent<[unknown]>();
    const portOnDisconnect = new TestEvent<[ChromePort]>();
    const port: ChromePort = {
      name: "com.heylinger.computer",
      postMessage: vi.fn(),
      disconnect: () => portOnDisconnect.emit(port),
      onMessage: portOnMessage,
      onDisconnect: portOnDisconnect,
    };

    let nextTabId = 200;
    const tabs = new Map<number, ChromeTab>();
    const localStore = new Map<string, unknown>([
      [
        "lingerGrants",
        [
          {
            grantId: "grant-1",
            computerId: "comp-1",
            computerName: "My Mac",
            approvedAt: "2026-01-01T00:00:00Z",
          },
        ],
      ],
    ]);
    const sessionStore = new Map<string, unknown>();

    // Native sendNativeMessage intentionally never invokes its callback (simulating a hung hello).
    const nativeRequests: unknown[] = [];
    const api: ChromeApi = {
      runtime: {
        id: "dlcekmdooeiimphejbclfcgfcgdamaee",
        getURL: (p) =>
          `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
        getManifest: () => ({ version: "0.1.0", name: "Linger" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        sendMessage: async () => ({}),
        sendNativeMessage: (_host, message, _cb) => {
          nativeRequests.push(message);
        },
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
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
        onClicked,
      },
      tabs: {
        create: async (props) => {
          const id = ++nextTabId;
          const tab: ChromeTab = {
            id,
            windowId: props.windowId ?? 1,
            url: props.url ?? "about:blank",
            active: props.active ?? false,
          };
          tabs.set(id, tab);
          return tab;
        },
        get: async (tabId) => {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error("Missing tab");
          return tab;
        },
        query: async () => [...tabs.values()],
        update: async (tabId, props) => ({
          ...(tabs.get(tabId) ?? { id: tabId, windowId: 1 }),
          ...props,
        }),
        remove: async () => {},
        group: async () => 5,
        ungroup: async () => {},
        onCreated: new TestEvent<[ChromeTab]>(),
        onRemoved: new TestEvent(),
        onUpdated: new TestEvent(),
        onActivated: new TestEvent(),
      },
      tabGroups: {
        query: async () => [],
        update: async (id, props) => ({
          id,
          windowId: 1,
          color: props.color ?? "purple",
          title: props.title,
        }),
        onRemoved: new TestEvent(),
      },
      windows: {
        get: async (id) => ({ id, type: "normal", state: "normal" }),
        getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
        getLastFocused: async () => ({
          id: 1,
          type: "normal",
          state: "normal",
        }),
        getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
        update: async (id) => ({ id, type: "normal", state: "normal" }),
        onFocusChanged: new TestEvent<[number]>(),
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
        getTargets: async () => [],
        onEvent: new TestEvent(),
        onDetach: new TestEvent(),
      },
      storage: {
        local: {
          get: async (key) =>
            typeof key === "string" ? { [key]: localStore.get(key) } : {},
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) localStore.set(k, v);
          },
          remove: async (key) => {
            for (const k of Array.isArray(key) ? key : [key]) {
              localStore.delete(k);
            }
          },
        },
        session: {
          get: async (key) =>
            typeof key === "string" ? { [key]: sessionStore.get(key) } : {},
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (key) => {
            for (const k of Array.isArray(key) ? key : [key]) {
              sessionStore.delete(k);
            }
          },
        },
      },
      alarms: {
        create: async () => {},
        clear: async () => true,
        onAlarm: new TestEvent<[{ name: string }]>(),
      },
    };

    new LingerExtensionController(api, async () => new StubChannel());
    expect(onClicked.size).toBe(0);

    // Wait for bootstrap to open the persistent subscription port and kick off background hello.
    await vi.waitFor(() => {
      expect(nativeRequests.length).toBeGreaterThanOrEqual(1);
    });

    // Simulate an active relay session pushed over the persistent subscription port.
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-1",
      ticket: "tkt-1",
      relay_url: "ws://127.0.0.1:45555/extension/a",
      client_name: "Agent Alpha",
      background: true,
    });

    const sendPopupMessage = async (
      message: Record<string, unknown>,
    ): Promise<Record<string, unknown>> =>
      await new Promise((resolve) => {
        onMessage.emit(
          message,
          {
            id: api.runtime.id,
            url: api.runtime.getURL("popup.html"),
          },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      });

    // Wait until the pushed session is attached, then verify getManageState returns immediately (< 50ms)
    // even though native hello is still hanging.
    await vi.waitFor(async () => {
      const start = Date.now();
      const reply = await sendPopupMessage({ type: "getManageState" });
      expect(Date.now() - start).toBeLessThan(50);
      expect(reply["ok"]).toBe(true);
      expect(Array.isArray(reply["sessions"])).toBe(true);
      expect((reply["sessions"] as unknown[]).length).toBe(1);
    });

    // Trusted sender check rejects prefix-spoofed URLs while allowing query/hash on the exact page.
    const spoofedReply = await new Promise<Record<string, unknown>>(
      (resolve) => {
        onMessage.emit(
          { type: "getManageState" },
          {
            id: api.runtime.id,
            url: `${api.runtime.getURL("popup.html")}.evil`,
          },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      },
    );
    expect(spoofedReply["ok"]).toBe(false);
    expect(String(spoofedReply["error"])).toMatch(
      /Unauthorized extension page/u,
    );

    const queryReply = await new Promise<Record<string, unknown>>((resolve) => {
      onMessage.emit(
        { type: "getManageState" },
        {
          id: api.runtime.id,
          url: `${api.runtime.getURL("popup.html")}?view=sessions#top`,
        },
        (reply) => resolve(reply as Record<string, unknown>),
      );
    });
    expect(queryReply["ok"]).toBe(true);

    // Missing sender.id and non-top-level subframe senders are refused.
    const missingIdReply = await new Promise<Record<string, unknown>>(
      (resolve) => {
        onMessage.emit(
          { type: "getManageState" },
          { url: api.runtime.getURL("popup.html") },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      },
    );
    expect(missingIdReply["ok"]).toBe(false);
    expect(String(missingIdReply["error"])).toMatch(
      /Untrusted message sender/u,
    );

    const subframeReply = await new Promise<Record<string, unknown>>(
      (resolve) => {
        onMessage.emit(
          { type: "getManageState" },
          {
            id: api.runtime.id,
            url: api.runtime.getURL("popup.html"),
            frameId: 2,
          },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      },
    );
    expect(subframeReply["ok"]).toBe(false);
    expect(String(subframeReply["error"])).toMatch(/Subframe/u);

    const controlCharReply = await new Promise<Record<string, unknown>>(
      (resolve) => {
        onMessage.emit(
          { type: "disconnectSession", sessionId: "bad\r\nid" },
          {
            id: api.runtime.id,
            url: api.runtime.getURL("popup.html"),
            frameId: 0,
          },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      },
    );
    expect(controlCharReply["ok"]).toBe(false);
    expect(String(controlCharReply["error"])).toMatch(/control characters/u);

    // Clean up active session timer.
    await sendPopupMessage({ type: "disconnectAllSessions" });
    port.disconnect();
  });

  it("re-enables popup Stop and Stop All buttons and displays error text on rejection or failed reply", async () => {
    const { elements, fakeDocument } = createPopupDomFixture();
    const stateReply = {
      ok: true,
      daemonReachable: true,
      fileAccess: true,
      grants: [],
      sessions: [
        { id: "s1", grantId: "g1", clientName: "Agent One", tabIds: [10] },
        { id: "s2", grantId: "g2", clientName: "Agent Two", tabIds: [11, 12] },
      ],
    };

    let rejectDisconnectSession: ((err: Error) => void) | undefined;
    let mode: "reject-single" | "reject-all" | "not-ok-single" =
      "reject-single";

    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", { close: vi.fn() });
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: vi.fn(async (msg: { type: string }) => {
          if (msg.type === "getManageState") {
            return stateReply;
          }
          if (msg.type === "disconnectSession") {
            if (mode === "reject-single") {
              return await new Promise((_resolve, reject) => {
                rejectDisconnectSession = reject;
              });
            }
            return { ok: false, error: "Could not detach tab" };
          }
          if (msg.type === "disconnectAllSessions") {
            throw new Error("Service worker disconnected");
          }
          return { ok: true };
        }),
      },
    });

    try {
      await renderPopup();

      const sessionsList = elements.get("sessions-list")!;
      const stopAllBtn = elements.get("stop-all-btn")!;
      const statusDot = elements.get("status-dot")!;
      const statusSub = elements.get("status-sub")!;

      expect(elements.get("group-title")!.textContent).toBe(
        "LingerX Assistant",
      );
      expect(elements.get("group-privacy")!.textContent).toContain(
        "sign-ins, cookies and site permissions",
      );
      expect(elements.get("group-privacy")!.textContent).toContain(
        "built-in isolated browser",
      );
      expect(sessionsList.children).toHaveLength(2);
      const stopOneBtn = sessionsList.children[0]!.findByAction("stop")!;
      expect(stopOneBtn).toBeDefined();

      // 1. Rejection while stopping a single session disables while in-flight, then recovers cleanly.
      stopOneBtn.click();
      expect(stopOneBtn.disabled).toBe(true);
      expect(rejectDisconnectSession).toBeDefined();
      rejectDisconnectSession!(new Error("Background channel closed"));

      await vi.waitFor(() => {
        expect(stopOneBtn.disabled).toBe(false);
        expect(statusDot.className).toBe("popup-dot warn");
        expect(statusSub.textContent).toBe("Background channel closed");
      });

      // 2. Non-ok reply also re-enables the Stop button and surfaces the error message.
      mode = "not-ok-single";
      stopOneBtn.click();
      await vi.waitFor(() => {
        expect(stopOneBtn.disabled).toBe(false);
        expect(statusSub.textContent).toBe("Could not detach tab");
      });

      // 3. Rejection on Stop All re-enables stopAllBtn and displays error text.
      mode = "reject-all";
      stopAllBtn.click();
      await vi.waitFor(() => {
        expect(stopAllBtn.disabled).toBe(false);
        expect(statusDot.className).toBe("popup-dot warn");
        expect(statusSub.textContent).toBe("Service worker disconnected");
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends reject_ticket when connectWithTicket fails to open the relay channel", async () => {
    const onMessage = new TestEvent<
      [unknown, ChromeMessageSender, (response?: unknown) => void]
    >();
    const portOnMessage = new TestEvent<[unknown]>();
    const port: ChromePort = {
      name: "com.heylinger.computer",
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: portOnMessage,
      onDisconnect: new TestEvent<[ChromePort]>(),
    };
    const localData = new Map<string, unknown>([
      ["lingerInstallationId", "inst-ticket-fail"],
      [
        "lingerGrants",
        [
          {
            grantId: "grant-ticket-fail",
            computerId: "comp-1",
            computerName: "My Mac",
            approvedAt: new Date().toISOString(),
          },
        ],
      ],
    ]);
    const nativeRequests: Array<Record<string, unknown>> = [];

    const api: ChromeApi = {
      runtime: {
        id: "dlcekmdooeiimphejbclfcgfcgdamaee",
        getURL: (p) =>
          `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
        getManifest: () => ({ version: "0.1.0", name: "Linger" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        sendMessage: async () => ({}),
        sendNativeMessage: vi.fn(
          (
            _app: string,
            message: unknown,
            callback: (reply: unknown) => void,
          ) => {
            const req = message as Record<string, unknown>;
            nativeRequests.push(req);
            if (req["type"] === "verify_ticket") {
              callback({
                ok: true,
                grant_id: "grant-ticket-fail",
                computer_id: "comp-1",
                client_name: "Linger Agent",
                background: false,
              });
              return;
            }
            if (req["type"] === "reject_ticket") {
              callback({ ok: true });
              return;
            }
            callback({ ok: true });
          },
        ),
        connectNative: vi.fn(() => port),
        onInstalled: new TestEvent<[{ reason: string }]>(),
        onStartup: new TestEvent<[]>(),
        onMessage,
      },
      extension: { isAllowedFileSchemeAccess: async () => true },
      action: {
        setIcon: async () => {},
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
        onClicked: new TestEvent<[ChromeTab]>(),
      },
      tabs: {
        create: async () => ({
          id: 50,
          windowId: 1,
          url: "about:blank",
          active: true,
        }),
        get: async (tabId) => ({
          id: tabId,
          windowId: 1,
          url: "chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/connect.html",
          active: true,
        }),
        query: async () => [],
        update: async (tabId, props) => ({
          id: tabId,
          windowId: 1,
          url: props.url ?? "about:blank",
          active: true,
        }),
        remove: async () => {},
        group: async () => 1,
        ungroup: async () => {},
        onCreated: new TestEvent<[ChromeTab]>(),
        onRemoved: new TestEvent<
          [number, { windowId: number; isWindowClosing: boolean }]
        >(),
        onUpdated: new TestEvent<
          [number, { url?: string; groupId?: number }, ChromeTab]
        >(),
      },
      tabGroups: {
        query: async () => [],
        update: async (id) => ({ id, color: "purple", windowId: 1 }),
        onRemoved: new TestEvent<
          [{ id: number; color: "purple"; windowId: number }]
        >(),
      },
      windows: {
        get: async (id) => ({ id, type: "normal", state: "normal" }),
        getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
        getLastFocused: async () => ({
          id: 1,
          type: "normal",
          state: "normal",
        }),
        getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
        update: async (id) => ({ id, type: "normal", state: "normal" }),
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
        getTargets: async () => [],
        onEvent: new TestEvent<[{ tabId?: number }, string, unknown]>(),
        onDetach: new TestEvent<[{ tabId?: number }, string]>(),
      },
      storage: {
        local: {
          get: async (keys) => {
            if (typeof keys === "string") {
              return { [keys]: localData.get(keys) };
            }
            const out: Record<string, unknown> = {};
            for (const [k, v] of localData) out[k] = v;
            return out;
          },
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) localData.set(k, v);
          },
          remove: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      alarms: {
        create: async () => {},
        clear: async () => true,
        onAlarm: new TestEvent<[{ name: string }]>(),
      },
    };

    let nextError: Error = new Error("relay websocket refused");
    new LingerExtensionController(api, async () => {
      throw nextError;
    });

    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      onMessage.emit(
        {
          type: "connectWithTicket",
          relayUrl: "ws://127.0.0.1:41999/extension/fail",
          ticket: "tkt-fail-1",
        },
        {
          id: api.runtime.id,
          url: api.runtime.getURL("connect.html?ticket=tkt-fail-1"),
          tab: { id: 50, windowId: 1 },
        },
        (res) => resolve(res as Record<string, unknown>),
      );
    });

    expect(reply["ok"]).toBe(false);
    expect(String(reply["error"])).toMatch(/relay websocket refused/u);
    expect(
      nativeRequests.some(
        (req) =>
          req["type"] === "reject_ticket" &&
          req["ticket"] === "tkt-fail-1" &&
          req["computer_id"] === "comp-1" &&
          req["installation_id"] === "inst-ticket-fail" &&
          req["reason"] === "relay_connect_failed" &&
          req["detail"] === "relay websocket refused",
      ),
    ).toBe(true);

    // Verify push attach_relay collapses multiline >200-char detail and targets computer_id.
    nextError = new Error(`relay\n\tfailed: ${"x".repeat(240)}`);
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-ticket-fail",
      ticket: "tkt-push-fail-1",
      relay_url: "ws://127.0.0.1:41999/extension/push-fail",
      client_name: "Linger Agent",
      background: true,
    });
    await vi.waitFor(() => {
      const req = nativeRequests.find(
        (item) =>
          item["type"] === "reject_ticket" &&
          item["ticket"] === "tkt-push-fail-1",
      );
      expect(req).toBeDefined();
      expect(req?.["computer_id"]).toBe("comp-1");
      expect(req?.["installation_id"]).toBe("inst-ticket-fail");
      expect(req?.["reason"]).toBe("relay_connect_failed");
      expect(req?.["detail"]).toBe(`relay failed: ${"x".repeat(186)}`);
    });

    // Whitespace-only error messages omit detail rather than sending blanks.
    nextError = new Error("   \n\t  ");
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-ticket-fail",
      ticket: "tkt-push-fail-2",
      relay_url: "ws://127.0.0.1:41999/extension/push-fail-2",
      client_name: "Linger Agent",
      background: true,
    });
    await vi.waitFor(() => {
      const req = nativeRequests.find(
        (item) =>
          item["type"] === "reject_ticket" &&
          item["ticket"] === "tkt-push-fail-2",
      );
      expect(req).toBeDefined();
      expect(req?.["computer_id"]).toBe("comp-1");
      expect("detail" in (req ?? {})).toBe(false);
    });
    port.disconnect();
  });

  it("chains overlapping approvePairing calls so attach_relay waits for all in-flight approvals", async () => {
    const onMessage = new TestEvent<
      [unknown, ChromeMessageSender, (response?: unknown) => void]
    >();
    const portOnMessage = new TestEvent<[unknown]>();
    const port: ChromePort = {
      name: "com.heylinger.computer",
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: portOnMessage,
      onDisconnect: new TestEvent<[ChromePort]>(),
    };
    const localData = new Map<string, unknown>([
      ["lingerInstallationId", "inst-overlap"],
    ]);
    const approvalCallbacks = new Map<string, (reply: unknown) => void>();
    const openChannel = vi.fn(async () => new StubChannel());
    const nativeRequests: Array<Record<string, unknown>> = [];

    const api: ChromeApi = {
      runtime: {
        id: "dlcekmdooeiimphejbclfcgfcgdamaee",
        getURL: (p) =>
          `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
        getManifest: () => ({ version: "0.1.0", name: "Linger" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        sendMessage: async () => ({}),
        sendNativeMessage: (_app, message, callback) => {
          const req = message as Record<string, unknown>;
          nativeRequests.push(req);
          if (req["type"] === "approve_pairing") {
            approvalCallbacks.set(String(req["request_id"]), callback);
            return;
          }
          callback({ ok: true });
        },
        connectNative: () => port,
        onInstalled: new TestEvent<[{ reason: string }]>(),
        onStartup: new TestEvent<[]>(),
        onMessage,
      },
      extension: { isAllowedFileSchemeAccess: async () => true },
      action: {
        setIcon: async () => {},
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
        onClicked: new TestEvent<[ChromeTab]>(),
      },
      tabs: {
        create: async (props) => ({
          id: 91,
          windowId: 1,
          url: props.url ?? "about:blank",
          active: false,
        }),
        get: async (id) => ({ id, windowId: 1, url: "about:blank" }),
        query: async () => [],
        update: async (id, props) => ({ id, windowId: 1, ...props }),
        remove: async () => {},
        group: async () => 1,
        ungroup: async () => {},
        onCreated: new TestEvent<[ChromeTab]>(),
        onRemoved: new TestEvent(),
        onUpdated: new TestEvent(),
      },
      tabGroups: {
        query: async () => [],
        update: async (id) => ({ id, color: "purple", windowId: 1 }),
        onRemoved: new TestEvent(),
      },
      windows: {
        get: async (id) => ({ id, type: "normal", state: "normal" }),
        getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
        getLastFocused: async () => ({
          id: 1,
          type: "normal",
          state: "normal",
        }),
        getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
        update: async (id) => ({ id, type: "normal", state: "normal" }),
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
        getTargets: async () => [],
        onEvent: new TestEvent(),
        onDetach: new TestEvent(),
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
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      alarms: {
        create: async () => {},
        clear: async () => true,
        onAlarm: new TestEvent<[{ name: string }]>(),
      },
    };

    new LingerExtensionController(api, openChannel);
    const sendPair = (requestId: string) =>
      new Promise<Record<string, unknown>>((resolve) => {
        onMessage.emit(
          { type: "approvePairing", requestId },
          { id: api.runtime.id, url: api.runtime.getURL("pair.html") },
          (res) => resolve(res as Record<string, unknown>),
        );
      });

    const firstApproval = sendPair("req-first");
    await vi.waitFor(() =>
      expect(approvalCallbacks.has("req-first")).toBe(true),
    );
    const secondApproval = sendPair("req-second");
    await vi.waitFor(() =>
      expect(approvalCallbacks.has("req-second")).toBe(true),
    );

    // Second approval completes quickly while first is still saving grant-first.
    approvalCallbacks.get("req-second")!({
      ok: true,
      grant_id: "grant-second",
      computer_id: "comp-2",
      computer_name: "Second",
    });
    await secondApproval;

    // Push attach_relay for grant-first BEFORE first approval resolves; it must wait!
    portOnMessage.emit({
      event: "attach_relay",
      computer_id: "comp-1",
      grant_id: "grant-first",
      ticket: "tkt-first",
      relay_url: "ws://127.0.0.1:45556/extension/first",
      client_name: "Agent First",
      background: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(nativeRequests.some((req) => req["type"] === "reject_ticket")).toBe(
      false,
    );

    // Now finish first approval -> attach_relay unblocks and connects cleanly!
    approvalCallbacks.get("req-first")!({
      ok: true,
      grant_id: "grant-first",
      computer_id: "comp-1",
      computer_name: "First",
    });
    await firstApproval;

    await vi.waitFor(() => {
      expect(openChannel).toHaveBeenCalledWith(
        "ws://127.0.0.1:45556/extension/first",
      );
    });
    await new Promise<void>((resolve) => {
      onMessage.emit(
        { type: "disconnectAllSessions" },
        { id: api.runtime.id, url: api.runtime.getURL("popup.html") },
        () => resolve(),
      );
    });
    port.disconnect();
  });

  it("awaits stale native discovery on cold-start getManageState with a bounded timeout and retries hello on alarm while daemon is unreachable", async () => {
    vi.useFakeTimers();
    try {
      const onMessage = new TestEvent<
        [unknown, ChromeMessageSender, (response?: unknown) => void]
      >();
      const onAlarm = new TestEvent<[{ name: string }]>();
      const portOnDisconnect = new TestEvent<[ChromePort]>();
      const port: ChromePort = {
        name: "com.heylinger.computer",
        postMessage: vi.fn(),
        disconnect: () => portOnDisconnect.emit(port),
        onMessage: new TestEvent<[unknown]>(),
        onDisconnect: portOnDisconnect,
      };
      const localData = new Map<string, unknown>([
        ["lingerInstallationId", "inst-sw-resume"],
      ]);

      let helloMode: "delayed-online" | "offline" | "online" | "hang" =
        "delayed-online";
      const helloCalls: Array<Record<string, unknown>> = [];

      const api: ChromeApi = {
        runtime: {
          id: "dlcekmdooeiimphejbclfcgfcgdamaee",
          getURL: (p) =>
            `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
          getManifest: () => ({ version: "0.1.0", name: "Linger" }),
          getPlatformInfo: async () => ({ os: "mac" }),
          sendMessage: async () => ({}),
          sendNativeMessage: (_app, message, callback) => {
            const req = message as Record<string, unknown>;
            if (req["type"] === "hello") {
              helloCalls.push(req);
              if (helloMode === "delayed-online") {
                setTimeout(() => {
                  callback({
                    ok: true,
                    pending_pairing: {
                      request_id: "req-cold-start",
                      code: "123456",
                      computer_id: "comp-1",
                      computer_name: "Studio Mac",
                      expires_at: new Date(Date.now() + 60_000).toISOString(),
                    },
                  });
                }, 40);
                return;
              }
              if (helloMode === "offline") {
                callback({ ok: false, error: "daemon offline" });
                return;
              }
              if (helloMode === "online") {
                callback({ ok: true });
                return;
              }
              // "hang": intentionally never invoke callback.
              return;
            }
            callback({ ok: true });
          },
          connectNative: () => port,
          onInstalled: new TestEvent<[{ reason: string }]>(),
          onStartup: new TestEvent<[]>(),
          onMessage,
        },
        extension: { isAllowedFileSchemeAccess: async () => true },
        action: {
          setIcon: async () => {},
          setBadgeText: async () => {},
          setBadgeBackgroundColor: async () => {},
          setTitle: async () => {},
          onClicked: new TestEvent<[ChromeTab]>(),
        },
        tabs: {
          create: async (props) => ({
            id: 101,
            windowId: 1,
            url: props.url ?? "about:blank",
            active: false,
          }),
          get: async (id) => ({ id, windowId: 1, url: "about:blank" }),
          query: async () => [],
          update: async (id, props) => ({ id, windowId: 1, ...props }),
          remove: async () => {},
          group: async () => 1,
          ungroup: async () => {},
          onCreated: new TestEvent<[ChromeTab]>(),
          onRemoved: new TestEvent(),
          onUpdated: new TestEvent(),
        },
        tabGroups: {
          query: async () => [],
          update: async (id) => ({ id, color: "purple", windowId: 1 }),
          onRemoved: new TestEvent(),
        },
        windows: {
          get: async (id) => ({ id, type: "normal", state: "normal" }),
          getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
          getLastFocused: async () => ({
            id: 1,
            type: "normal",
            state: "normal",
          }),
          getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
          update: async (id) => ({ id, type: "normal", state: "normal" }),
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          sendCommand: async () => ({}),
          getTargets: async () => [],
          onEvent: new TestEvent(),
          onDetach: new TestEvent(),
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
            get: async () => ({}),
            set: async () => {},
            remove: async () => {},
          },
        },
        alarms: {
          create: async () => {},
          clear: async () => true,
          onAlarm,
        },
      };

      const sendGetManageState = (): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          onMessage.emit(
            { type: "getManageState" },
            { id: api.runtime.id, url: api.runtime.getURL("popup.html") },
            (reply) => resolve(reply as Record<string, unknown>),
          );
        });

      // 1. Cold-start SW: getManageState arrives while initial hello is still
      // in flight; it awaits the refresh (40ms) and reports online immediately.
      new LingerExtensionController(api, async () => new StubChannel());
      const coldStatePromise = sendGetManageState();
      await vi.advanceTimersByTimeAsync(50);
      const coldState = await coldStatePromise;
      expect(coldState["ok"]).toBe(true);
      expect(coldState["daemonReachable"]).toBe(true);
      expect(
        (coldState["pendingPairing"] as { request_id?: string } | undefined)
          ?.request_id,
      ).toBe("req-cold-start");

      // 2. Daemon goes offline and stale window elapses -> getManageState
      // refreshes and reports daemonReachable: false while native port stays up.
      helloMode = "offline";
      await vi.advanceTimersByTimeAsync(6_000);
      const offlineState = await sendGetManageState();
      expect(offlineState["ok"]).toBe(true);
      expect(offlineState["daemonReachable"]).toBe(false);
      expect(offlineState["nativeSubscribed"]).toBe(true);

      // 3. Daemon starts up later while native port was already connected:
      // the 30s reconnect alarm MUST still retry hello because !daemonReachable.
      helloMode = "online";
      const hellosBeforeAlarm = helloCalls.length;
      onAlarm.emit({ name: "linger-native-reconnect" });
      await vi.advanceTimersByTimeAsync(10);
      expect(helloCalls.length).toBe(hellosBeforeAlarm + 1);

      const recoveredState = await sendGetManageState();
      expect(recoveredState["ok"]).toBe(true);
      expect(recoveredState["daemonReachable"]).toBe(true);

      // 4. Once both nativeSubscribed and daemonReachable are true (and no
      // pending revocations), subsequent reconnect alarms skip redundant hello.
      const hellosWhileHealthy = helloCalls.length;
      onAlarm.emit({ name: "linger-native-reconnect" });
      await vi.advanceTimersByTimeAsync(10);
      expect(helloCalls.length).toBe(hellosWhileHealthy);

      // 5. If native hello hangs on a stale idle refresh, getManageState does
      // not hang for the full 10s native timeout; it resolves after the 1.5s cap.
      helloMode = "hang";
      await vi.advanceTimersByTimeAsync(6_000);
      let settled = false;
      const hungPromise = sendGetManageState().then((res) => {
        settled = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(1_400);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      const hungState = await hungPromise;
      expect(settled).toBe(true);
      expect(hungState["ok"]).toBe(true);

      // Clean up the native bridge keepalive timer before restoring real timers.
      portOnDisconnect.emit(port);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces non-empty computer_id binding and scopes getPairingStatus revocation to the approved request", async () => {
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

    const localStore = new Map<string, unknown>([
      [
        "lingerGrants",
        [
          {
            grantId: "grant-comp-a",
            computerId: "comp-a",
            computerName: "Mac A",
            approvedAt: "2026-01-01T00:00:00Z",
          },
          {
            grantId: "grant-comp-b",
            computerId: "comp-b",
            computerName: "Mac B",
            approvedAt: "2026-01-01T00:00:00Z",
          },
        ],
      ],
    ]);
    const sessionStore = new Map<string, unknown>();
    const nativeRequests: Array<Record<string, unknown>> = [];
    const openedRelayUrls: string[] = [];
    let revokeOnline = true;
    let pairingStatusByReq: Record<string, string> = {
      "req-unrelated": "expired",
      "req-owned-fail": "failed",
      "req-owned-offline": "cancelled",
      "req-completed": "completed",
    };

    const api: ChromeApi = {
      runtime: {
        id: "dlcekmdooeiimphejbclfcgfcgdamaee",
        getURL: (p) =>
          `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
        getManifest: () => ({ version: "0.1.1", name: "Linger" }),
        getPlatformInfo: async () => ({ os: "mac" }),
        sendMessage: async () => ({}),
        sendNativeMessage: (_host, message, cb) => {
          const req = message as Record<string, unknown>;
          nativeRequests.push(req);
          if (req["type"] === "hello") {
            cb({ ok: true });
            return;
          }
          if (req["type"] === "approve_pairing") {
            const reqId = String(req["request_id"]);
            if (reqId === "req-missing-comp") {
              cb({
                ok: true,
                grant_id: "grant-unbound",
                computer_id: "",
                computer_name: "Broken Host",
              });
              return;
            }
            cb({
              ok: true,
              grant_id: `grant-for-${reqId}`,
              computer_id: "comp-a",
              computer_name: "Mac A",
            });
            return;
          }
          if (req["type"] === "get_pairing_status") {
            const reqId = String(req["request_id"]);
            cb({
              ok: true,
              state: pairingStatusByReq[reqId] ?? "expired",
            });
            return;
          }
          if (req["type"] === "verify_ticket") {
            cb({
              ok: true,
              grant_id: "grant-comp-a",
              computer_id: "",
            });
            return;
          }
          if (req["type"] === "revoke_grant") {
            if (!revokeOnline) {
              cb(undefined);
              return;
            }
            cb({ ok: true });
            return;
          }
          cb({ ok: true });
        },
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
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
        setTitle: async () => {},
        onClicked: new TestEvent<[ChromeTab]>(),
      },
      tabs: {
        create: async (props) => ({
          id: 501,
          windowId: props.windowId ?? 1,
          url: props.url ?? "about:blank",
          active: false,
        }),
        get: async (id) => ({ id, windowId: 1, url: "about:blank" }),
        query: async () => [],
        update: async (id, props) => ({ id, windowId: 1, ...props }),
        remove: async () => {},
        group: async () => 1,
        ungroup: async () => {},
        onCreated: new TestEvent<[ChromeTab]>(),
        onRemoved: new TestEvent(),
        onUpdated: new TestEvent(),
      },
      tabGroups: {
        query: async () => [],
        update: async (id, props) => ({
          id,
          windowId: 1,
          color: props.color ?? "purple",
          title: props.title,
        }),
        onRemoved: new TestEvent(),
      },
      windows: {
        get: async (id) => ({ id, type: "normal", state: "normal" }),
        getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
        getLastFocused: async () => ({
          id: 1,
          type: "normal",
          state: "normal",
        }),
        getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
        update: async (id) => ({ id, type: "normal", state: "normal" }),
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({}),
        getTargets: async () => [],
        onEvent: new TestEvent(),
        onDetach: new TestEvent(),
      },
      storage: {
        local: {
          get: async (key) =>
            typeof key === "string" ? { [key]: localStore.get(key) } : {},
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) localStore.set(k, v);
          },
          remove: async (key) => {
            for (const k of Array.isArray(key) ? key : [key]) {
              localStore.delete(k);
            }
          },
        },
        session: {
          get: async (key) =>
            typeof key === "string" ? { [key]: sessionStore.get(key) } : {},
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (key) => {
            for (const k of Array.isArray(key) ? key : [key]) {
              sessionStore.delete(k);
            }
          },
        },
      },
      alarms: {
        create: async () => {},
        clear: async () => true,
        onAlarm: new TestEvent<[{ name: string }]>(),
      },
    };

    new LingerExtensionController(api, async (url) => {
      openedRelayUrls.push(url);
      return new StubChannel();
    });
    await vi.waitFor(() => {
      expect(nativeRequests.some((r) => r["type"] === "hello")).toBe(true);
    });

    const sendFromPage = (
      page: string,
      message: Record<string, unknown>,
      tab?: ChromeTab,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        onMessage.emit(
          message,
          { id: api.runtime.id, url: api.runtime.getURL(page), tab },
          (reply) => resolve(reply as Record<string, unknown>),
        );
      });

    // 1. Missing or empty computer_id on attach_relay must be rejected (no wildcard bypass).
    portOnMessage.emit({
      event: "attach_relay",
      grant_id: "grant-comp-a",
      ticket: "tkt-no-comp",
      relay_url: "ws://127.0.0.1:45320/ext",
      client_name: "Evil Agent",
      background: true,
    });
    await vi.waitFor(() => {
      expect(
        nativeRequests.some(
          (r) => r["type"] === "reject_ticket" && r["ticket"] === "tkt-no-comp",
        ),
      ).toBe(true);
    });
    expect(openedRelayUrls).toEqual([]);

    // 2. Missing computer_id on disconnect_grant must not delete a computer-bound grant.
    portOnMessage.emit({
      event: "disconnect_grant",
      grant_id: "grant-comp-a",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      (localStore.get("lingerGrants") as Array<{ grantId: string }>).map(
        (g) => g.grantId,
      ),
    ).toEqual(["grant-comp-a", "grant-comp-b"]);

    // 3. connectWithTicket with empty computer_id from verify_ticket is rejected.
    const ticketRes = await sendFromPage(
      "connect.html",
      {
        type: "connectWithTicket",
        relayUrl: "ws://127.0.0.1:45320/ext",
        ticket: "tkt-empty-comp",
      },
      { id: 10, windowId: 1, url: api.runtime.getURL("connect.html") },
    );
    expect(ticketRes["ok"]).toBe(true);
    expect(ticketRes["connected"]).toBe(false);
    expect(ticketRes["errorCode"]).toBe("GRANT_REVOKED");

    // 4. approvePairing rejects empty computer_id and refuses to save an unbound grant.
    const badApprove = await sendFromPage("pair.html", {
      type: "approvePairing",
      requestId: "req-missing-comp",
    });
    expect(badApprove["ok"]).toBe(true);
    expect(badApprove["approved"]).toBe(false);
    expect(badApprove["errorCode"]).toBe("PAIRING_INVALID");
    expect(
      (localStore.get("lingerGrants") as Array<{ grantId: string }>).some(
        (g) => g.grantId === "grant-unbound",
      ),
    ).toBe(false);

    // 5. getPairingStatus with an unrelated requestId cannot revoke another grant.
    const unrelatedRes = await sendFromPage("pair.html", {
      type: "getPairingStatus",
      requestId: "req-unrelated",
      grantId: "grant-comp-b",
    });
    expect(unrelatedRes["ok"]).toBe(true);
    expect(unrelatedRes["state"]).toBe("expired");
    expect(
      (localStore.get("lingerGrants") as Array<{ grantId: string }>).map(
        (g) => g.grantId,
      ),
    ).toEqual(["grant-comp-a", "grant-comp-b"]);
    expect(nativeRequests.some((r) => r["type"] === "revoke_grant")).toBe(
      false,
    );

    // 6. getPairingStatus for a legitimately approved request that fails verification
    // atomically removes the grant AND sends revoke_grant to Daemon.
    const approvedFail = await sendFromPage("pair.html", {
      type: "approvePairing",
      requestId: "req-owned-fail",
    });
    expect(approvedFail["approved"]).toBe(true);
    expect(approvedFail["grantId"]).toBe("grant-for-req-owned-fail");

    // Mismatched grantId against a real failing request does not delete grant-comp-b.
    await sendFromPage("pair.html", {
      type: "getPairingStatus",
      requestId: "req-owned-fail",
      grantId: "grant-comp-b",
    });
    expect(
      (localStore.get("lingerGrants") as Array<{ grantId: string }>).some(
        (g) => g.grantId === "grant-comp-b",
      ),
    ).toBe(true);

    // Matching grantId revokes cleanly and notifies Daemon.
    await sendFromPage("pair.html", {
      type: "getPairingStatus",
      requestId: "req-owned-fail",
      grantId: "grant-for-req-owned-fail",
    });
    expect(
      (localStore.get("lingerGrants") as Array<{ grantId: string }>).some(
        (g) => g.grantId === "grant-for-req-owned-fail",
      ),
    ).toBe(false);
    expect(
      nativeRequests.some(
        (r) =>
          r["type"] === "revoke_grant" &&
          r["grant_id"] === "grant-for-req-owned-fail" &&
          r["computer_id"] === "comp-a",
      ),
    ).toBe(true);
    expect(localStore.get("lingerPendingRevocations")).toEqual([]);

    // 7. If Daemon is offline during failed-pairing revocation, the offline tombstone persists.
    await sendFromPage("pair.html", {
      type: "approvePairing",
      requestId: "req-owned-offline",
    });
    revokeOnline = false;
    await sendFromPage("pair.html", {
      type: "getPairingStatus",
      requestId: "req-owned-offline",
      grantId: "grant-for-req-owned-offline",
    });
    expect(localStore.get("lingerPendingRevocations")).toEqual([
      { grantId: "grant-for-req-owned-offline", computerId: "comp-a" },
    ]);
    revokeOnline = true;

    // 8. Once pairing completes, the requestId->grantId mapping is cleared so a
    // later stale expired poll cannot revoke the completed grant.
    await sendFromPage("pair.html", {
      type: "approvePairing",
      requestId: "req-completed",
    });
    await sendFromPage("pair.html", {
      type: "getPairingStatus",
      requestId: "req-completed",
      grantId: "grant-for-req-completed",
    });
    pairingStatusByReq = { ...pairingStatusByReq, "req-completed": "expired" };
    await sendFromPage("pair.html", {
      type: "getPairingStatus",
      requestId: "req-completed",
      grantId: "grant-for-req-completed",
    });
    expect(
      (localStore.get("lingerGrants") as Array<{ grantId: string }>).some(
        (g) => g.grantId === "grant-for-req-completed",
      ),
    ).toBe(true);

    portOnDisconnect.emit(port);
  });

  it("handles sendMessage rejections in manage.ts without leaving revoke or stop-all buttons permanently disabled", async () => {
    const elements = new Map<string, FakeElement>();
    for (const id of [
      "bridge-pill",
      "pending-card",
      "pending-desc",
      "pending-code",
      "open-pair-btn",
      "grants-list",
      "sessions-list",
      "file-access-text",
      "file-access-actions",
      "open-ext-settings-btn",
    ]) {
      const el = new FakeElement();
      el.id = id;
      elements.set(id, el);
    }
    const fakeDocument = {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (_tag: string) => new FakeElement(),
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const prevDocument = (globalThis as Record<string, unknown>)["document"];
    const prevChrome = (globalThis as Record<string, unknown>)["chrome"];
    try {
      (globalThis as Record<string, unknown>)["document"] = fakeDocument;

      // 1. Initial getManageState failure renders error cleanly without throwing.
      (globalThis as Record<string, unknown>)["chrome"] = {
        runtime: {
          sendMessage: async () => {
            throw new Error("Service worker restarted");
          },
        },
      };
      await renderManagePage();
      expect(elements.get("bridge-pill")!.className).toBe("pill warn");
      expect(elements.get("bridge-pill")!.textContent).toBe("Error");
      expect(elements.get("grants-list")!.textContent).toBe(
        "Service worker restarted",
      );

      // 2. Render with 1 grant and 2 active sessions; fail revokeGrant and
      // disconnectAllSessions and verify buttons re-enable and restore labels.
      (globalThis as Record<string, unknown>)["chrome"] = {
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg["type"] === "getManageState") {
              return {
                ok: true,
                daemonReachable: true,
                nativeSubscribed: true,
                fileAccess: true,
                grants: [
                  {
                    grantId: "grant-1",
                    computerId: "comp-1",
                    computerName: "Studio Mac",
                    approvedAt: "2026-01-01T00:00:00Z",
                  },
                ],
                sessions: [
                  {
                    id: "sess-1",
                    grantId: "grant-1",
                    clientName: "Agent A",
                    tabIds: [1],
                  },
                  {
                    id: "sess-2",
                    grantId: "grant-1",
                    clientName: "Agent B",
                    tabIds: [2],
                  },
                ],
              };
            }
            throw new Error("Extension context invalidated");
          },
        },
      };
      await renderManagePage();

      const grantRow = elements.get("grants-list")!.children[0]!;
      const revokeBtn = grantRow.children[1]!;
      expect(revokeBtn.textContent).toBe("Revoke");
      revokeBtn.click();
      await vi.waitFor(() => {
        expect(revokeBtn.disabled).toBe(false);
        expect(revokeBtn.textContent).toBe("Revoke");
      });
      expect(elements.get("bridge-pill")!.className).toBe("pill warn");
      expect(elements.get("bridge-pill")!.textContent).toBe(
        "Extension context invalidated",
      );

      const sessionsChildren = elements.get("sessions-list")!.children;
      const stopAllRow = sessionsChildren[sessionsChildren.length - 1]!;
      const stopAllBtn = stopAllRow.children[0]!;
      expect(stopAllBtn.textContent).toBe("Stop All Sessions");
      stopAllBtn.click();
      await vi.waitFor(() => {
        expect(stopAllBtn.disabled).toBe(false);
        expect(stopAllBtn.textContent).toBe("Stop All Sessions");
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      (globalThis as Record<string, unknown>)["document"] = prevDocument;
      (globalThis as Record<string, unknown>)["chrome"] = prevChrome;
    }
  });
});
