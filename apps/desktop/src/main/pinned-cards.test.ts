import type { BrowserWindowConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: vi.fn(),
  nativeTheme: {
    shouldUseDarkColors: false,
    on: vi.fn(),
    off: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
  },
  session: {
    fromPartition: vi.fn(),
  },
}));

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import {
  MAX_PINNED_CARD_HTML_BYTES,
  MAX_PINNED_CARD_WINDOWS,
  PINNED_CARD_DIMENSIONS,
} from "../shared/pinned-cards.js";
import { pinnedCardOpenInput } from "./pinned-cards-ipc-schema.js";
import {
  PINNED_CARD_CSP,
  PINNED_CARD_ORIGIN,
  PinnedCardWindowManager,
  applyPinnedCardSecurityHeaders,
  buildPinnedCardDocument,
  isAllowedPinnedCardRequestUrl,
  parsePinnedCardDeepLink,
  type PinnedCardSessionLike,
  type PinnedCardSourceTarget,
  type PinnedCardWindowHandle,
} from "./pinned-cards.js";

function createFakeSession() {
  let protocolHandler:
    | ((request: Request) => Response | Promise<Response>)
    | undefined;
  let beforeRequest:
    | ((
        details: { readonly url: string },
        callback: (response: { cancel?: boolean }) => void,
      ) => void)
    | null = null;
  let headersReceived:
    | ((
        details: {
          readonly url: string;
          readonly responseHeaders?: Record<string, string[]>;
        },
        callback: (response: {
          responseHeaders?: Record<string, string[]>;
        }) => void,
      ) => void)
    | null = null;
  let permRequest:
    | ((
        wc: unknown,
        permission: string,
        cb: (granted: boolean) => void,
      ) => void)
    | null = null;
  let permCheck: ((wc: unknown, permission: string) => boolean) | null = null;
  const unhandle = vi.fn(() => {
    protocolHandler = undefined;
  });

  const ses: PinnedCardSessionLike = {
    protocol: {
      handle: vi.fn((_scheme, handler) => {
        protocolHandler = handler;
      }),
      unhandle,
    },
    webRequest: {
      onBeforeRequest: vi.fn((listener) => {
        beforeRequest = listener;
      }),
      onHeadersReceived: vi.fn((listener) => {
        headersReceived = listener;
      }),
    },
    setPermissionRequestHandler: vi.fn((handler) => {
      permRequest = handler;
    }),
    setPermissionCheckHandler: vi.fn((handler) => {
      permCheck = handler;
    }),
  };

  return {
    ses,
    unhandle,
    getProtocolHandler: () => protocolHandler,
    getBeforeRequest: () => beforeRequest,
    getHeadersReceived: () => headersReceived,
    getPermRequest: () => permRequest,
    getPermCheck: () => permCheck,
  };
}

function createFakeWindow() {
  let destroyed = false;
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const wcListeners = new Map<string, ((...args: unknown[]) => void)[]>();
  let windowOpenHandler:
    | ((details: { readonly url: string }) => { action: "deny" })
    | undefined;

  const handle: PinnedCardWindowHandle = {
    loadURL: vi.fn(async () => undefined),
    show: vi.fn(),
    focus: vi.fn(),
    setTitle: vi.fn(),
    setSize: vi.fn(),
    setOpacity: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setBackgroundColor: vi.fn(),
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    once: vi.fn((event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    }),
    on: vi.fn((event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    }),
    webContents: {
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const list = wcListeners.get(event) ?? [];
        list.push(listener);
        wcListeners.set(event, list);
      }),
      setWindowOpenHandler: vi.fn((handler) => {
        windowOpenHandler = handler;
      }),
    },
  };

  return {
    handle,
    emitClosed: () => {
      destroyed = true;
      for (const fn of listeners.get("closed") ?? []) fn();
    },
    emitWillNavigate: (url: string) => {
      const event = { preventDefault: vi.fn() };
      for (const fn of wcListeners.get("will-navigate") ?? []) fn(event, url);
      return event;
    },
    emitWillRedirect: (url: string) => {
      const event = { preventDefault: vi.fn() };
      for (const fn of wcListeners.get("will-redirect") ?? []) fn(event, url);
      return event;
    },
    emitWillAttachWebview: () => {
      const event = { preventDefault: vi.fn() };
      for (const fn of wcListeners.get("will-attach-webview") ?? []) fn(event);
      return event;
    },
    invokeWindowOpen: (url: string) => windowOpenHandler?.({ url }),
  };
}

describe("pinned-cards security helpers", () => {
  it("parses only strict lingerx://room/:roomId?message=:messageId deep links", () => {
    expect(
      parsePinnedCardDeepLink("lingerx://room/room_abc-123?message=msg_99"),
    ).toEqual({ roomId: "room_abc-123", messageId: "msg_99" });

    for (const bad of [
      "",
      "https://example.com/room/r1?message=m1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "lingerx://other/room_1?message=msg_1",
      "lingerx://room/room_1/extra?message=msg_1",
      "lingerx://room/../admin?message=msg_1",
      "lingerx://room/room_1",
      "lingerx://room/room_1?message=msg_1&extra=1",
      "lingerx://user:pass@room/room_1?message=msg_1",
      "lingerx://room/room_1?message=msg_1#frag",
      "lingerx://room/room_1?message=bad%20id",
    ]) {
      expect(parsePinnedCardDeepLink(bad), bad).toBeNull();
    }
  });

  it("allows only app://pinned-card/<id>, data:, and blob: request URLs", () => {
    expect(isAllowedPinnedCardRequestUrl(`${PINNED_CARD_ORIGIN}/pw_123`)).toBe(
      true,
    );
    expect(isAllowedPinnedCardRequestUrl("data:image/png;base64,AA==")).toBe(
      true,
    );
    expect(isAllowedPinnedCardRequestUrl("blob:null/1234")).toBe(true);

    for (const blocked of [
      "https://evil.example/exfil",
      "http://127.0.0.1:8000/v1/chat/completions",
      "ws://127.0.0.1:3000",
      "file:///Users/test/.ssh/id_rsa",
      "app://hud-island/",
      "app://pinned-card/a/b",
      "app://pinned-card/",
      "data:text/html,<script>alert(1)</script>",
      "data:application/javascript,alert(1)",
    ]) {
      expect(isAllowedPinnedCardRequestUrl(blocked), blocked).toBe(false);
    }
  });

  it("forces strict CSP, nosniff, no-referrer, and no-store headers", () => {
    const headers = applyPinnedCardSecurityHeaders({
      "content-security-policy": ["default-src *"],
      "X-Custom": ["keep"],
    });
    expect(headers["Content-Security-Policy"]).toEqual([PINNED_CARD_CSP]);
    expect(PINNED_CARD_CSP).toContain("connect-src 'none'");
    expect(PINNED_CARD_CSP).toContain("default-src 'none'");
    expect(PINNED_CARD_CSP).toContain("frame-src 'none'");
    expect(headers["X-Content-Type-Options"]).toEqual(["nosniff"]);
    expect(headers["Referrer-Policy"]).toEqual(["no-referrer"]);
    expect(headers["Cache-Control"]).toEqual(["no-store"]);
    expect(headers["X-Custom"]).toEqual(["keep"]);
  });

  it("escapes title in generated document while embedding CSP meta and localizing chrome copy", () => {
    const doc = buildPinnedCardDocument({
      title: `<script>alert("x")</script>`,
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      htmlFragment: "<div>ok</div>",
    });
    expect(doc).toContain('<html lang="en">');
    expect(doc).toContain(`content="${PINNED_CARD_CSP}"`);
    expect(doc).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(doc).toContain('href="lingerx://room/room_1?message=msg_1"');
    expect(doc).toContain(">Open in Room</a>");

    const zhDoc = buildPinnedCardDocument(
      {
        title: "Focus Timer",
        sourceRoomId: "room_1",
        sourceMessageId: "msg_1",
        htmlFragment: "<div>ok</div>",
      },
      "zh-CN",
    );
    expect(zhDoc).toContain('<html lang="zh-CN">');
    expect(zhDoc).toContain(`>${zhCN.pinnedCards.openInRoom}</a>`);
    expect(zhDoc).not.toContain(">Open in Room</a>");
  });
});

describe("PinnedCardWindowManager", () => {
  function setup() {
    const fakeSes = createFakeSession();
    const createdOptions: BrowserWindowConstructorOptions[] = [];
    const createdWindows: ReturnType<typeof createFakeWindow>[] = [];
    const openedSources: PinnedCardSourceTarget[] = [];
    const changes: number[] = [];

    const manager = new PinnedCardWindowManager({
      headless: false,
      getSession: () => fakeSes.ses,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      getBackgroundColor: () => "#ffffff",
      createWindow: (options) => {
        createdOptions.push(options);
        const win = createFakeWindow();
        createdWindows.push(win);
        return win.handle;
      },
      onOpenSource: (target) => openedSources.push(target),
      onChange: (state) => changes.push(state.items.length),
    });
    manager.start();
    return {
      manager,
      fakeSes,
      createdOptions,
      createdWindows,
      openedSources,
      changes,
    };
  }

  it("creates zero-preload sandboxed windows with hardened session guards", async () => {
    const { manager, fakeSes, createdOptions } = setup();

    const result = await manager.open({
      widgetId: "pw_1",
      sourceRoomId: "room_a",
      sourceMessageId: "msg_1",
      title: "Focus Timer",
      htmlFragment: "<p>25:00</p>",
      sizePreset: "medium",
      opacity: 0.85,
    });
    expect(result.ok).toBe(true);
    expect(createdOptions).toHaveLength(1);
    const prefs = createdOptions[0]!.webPreferences!;
    expect("preload" in prefs).toBe(false);
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.webSecurity).toBe(true);
    expect(prefs.webviewTag).toBe(false);
    expect(createdOptions[0]!.width).toBe(PINNED_CARD_DIMENSIONS.medium.width);
    expect(createdOptions[0]!.height).toBe(
      PINNED_CARD_DIMENSIONS.medium.height,
    );

    // Permissions denied.
    const permCb = vi.fn();
    fakeSes.getPermRequest()?.(null, "media", permCb);
    expect(permCb).toHaveBeenCalledWith(false);
    expect(fakeSes.getPermCheck()?.(null, "notifications")).toBe(false);

    // Outbound request blocked; own app URL allowed.
    const blockedCb = vi.fn();
    fakeSes.getBeforeRequest()?.(
      { url: "https://evil.example/leak" },
      blockedCb,
    );
    expect(blockedCb).toHaveBeenCalledWith({ cancel: true });
    const allowedCb = vi.fn();
    fakeSes.getBeforeRequest()?.(
      { url: `${PINNED_CARD_ORIGIN}/pw_1` },
      allowedCb,
    );
    expect(allowedCb).toHaveBeenCalledWith({ cancel: false });

    // Response headers always enforce connect-src 'none'.
    const headerCb = vi.fn();
    fakeSes.getHeadersReceived()?.(
      { url: `${PINNED_CARD_ORIGIN}/pw_1`, responseHeaders: {} },
      headerCb,
    );
    expect(
      headerCb.mock.calls[0]![0].responseHeaders["Content-Security-Policy"],
    ).toEqual([PINNED_CARD_CSP]);

    // Protocol serves registered card and 404s unknown cards.
    const okRes = await fakeSes.getProtocolHandler()!(
      new Request(`${PINNED_CARD_ORIGIN}/pw_1`),
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Content-Security-Policy")).toBe(PINNED_CARD_CSP);
    expect(await okRes.text()).toContain("<p>25:00</p>");

    const missingRes = await fakeSes.getProtocolHandler()!(
      new Request(`${PINNED_CARD_ORIGIN}/pw_unknown`),
    );
    expect(missingRes.status).toBe(404);
  });

  it("enforces hard cap of 3 active windows and supports atomic replacement", async () => {
    const { manager, createdWindows } = setup();
    for (let i = 1; i <= MAX_PINNED_CARD_WINDOWS; i += 1) {
      const res = await manager.open({
        widgetId: `pw_${i}`,
        sourceRoomId: "room_1",
        sourceMessageId: `msg_${i}`,
        title: `Card ${i}`,
        htmlFragment: `<div>${i}</div>`,
      });
      expect(res.ok).toBe(true);
    }

    // Reopening an existing card updates in place without hitting the cap.
    const updated = await manager.open({
      widgetId: "pw_2",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_2",
      title: "Card 2 Updated",
      htmlFragment: "<div>2b</div>",
    });
    expect(updated.ok).toBe(true);
    expect(manager.list().items).toHaveLength(3);

    // 4th distinct card is rejected.
    const fourth = await manager.open({
      widgetId: "pw_4",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_4",
      title: "Card 4",
      htmlFragment: "<div>4</div>",
    });
    expect(fourth).toMatchObject({
      ok: false,
      code: "PINNED_CARD_LIMIT_REACHED",
      maxWindows: 3,
      activeIds: ["pw_1", "pw_2", "pw_3"],
    });

    // Explicit replacement destroys old window and opens new one.
    const replaced = await manager.open({
      widgetId: "pw_4",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_4",
      title: "Card 4",
      htmlFragment: "<div>4</div>",
      replaceWidgetId: "pw_1",
    });
    expect(replaced.ok).toBe(true);
    expect(createdWindows[0]!.handle.destroy).toHaveBeenCalledTimes(1);
    expect(manager.list().items.map((c) => c.widgetId)).toEqual([
      "pw_2",
      "pw_3",
      "pw_4",
    ]);
  });

  it("blocks popups, redirects, webviews, and foreign/unbound navigations while allowing bound source deep link", async () => {
    const { manager, createdWindows, openedSources } = setup();
    await manager.open({
      widgetId: "pw_1",
      sourceRoomId: "room_owner",
      sourceMessageId: "msg_owner",
      title: "Tracker",
      htmlFragment: "<div>ok</div>",
    });
    const win = createdWindows[0]!;

    // Arbitrary external navigation prevented and ignored.
    const extEvt = win.emitWillNavigate("https://evil.example");
    expect(extEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(openedSources).toHaveLength(0);

    // Cross-room/message deep link prevented and ignored (bound to own source).
    const crossEvt = win.emitWillNavigate(
      "lingerx://room/room_other?message=msg_other",
    );
    expect(crossEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(openedSources).toHaveLength(0);

    // Redirect & webview attach always prevented.
    expect(
      win.emitWillRedirect("https://evil.example").preventDefault,
    ).toHaveBeenCalledTimes(1);
    expect(win.emitWillAttachWebview().preventDefault).toHaveBeenCalledTimes(1);

    // Popup denied, even for bound link (which delegates jump-back without opening a popup).
    expect(win.invokeWindowOpen("https://evil.example")).toEqual({
      action: "deny",
    });
    expect(openedSources).toHaveLength(0);

    // Bound source deep link navigates main app while still cancelling floating window navigation.
    const boundEvt = win.emitWillNavigate(
      "lingerx://room/room_owner?message=msg_owner",
    );
    expect(boundEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(openedSources).toEqual([
      { roomId: "room_owner", messageId: "msg_owner" },
    ]);
  });

  it("rejects oversized HTML fragments, clamps opacity, and tears down cleanly on stop", async () => {
    const { manager, fakeSes, createdWindows } = setup();
    const tooBig = await manager.open({
      widgetId: "pw_big",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Big",
      htmlFragment: "a".repeat(MAX_PINNED_CARD_HTML_BYTES + 1),
    });
    expect(tooBig).toMatchObject({ ok: false, code: "PAYLOAD_TOO_LARGE" });

    await manager.open({
      widgetId: "pw_ok",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Small",
      htmlFragment: "<div>hi</div>",
      opacity: 0.1,
    });
    expect(manager.list().items[0]!.opacity).toBe(0.5);

    const patched = await manager.update("pw_ok", {
      sizePreset: "wide",
      opacity: 2.5,
      alwaysOnTop: false,
    });
    expect(patched).toMatchObject({
      sizePreset: "wide",
      opacity: 1,
      alwaysOnTop: false,
    });

    manager.stop();
    expect(createdWindows[0]!.handle.destroy).toHaveBeenCalledTimes(1);
    expect(manager.list().items).toHaveLength(0);
    expect(fakeSes.unhandle).toHaveBeenCalledWith("app");
    expect(fakeSes.getBeforeRequest()).toBeNull();
    expect(fakeSes.getHeadersReceived()).toBeNull();
    expect(fakeSes.getPermRequest()).toBeNull();
    expect(fakeSes.getPermCheck()).toBeNull();
  });

  it("frees a slot when the user closes a floating card window directly", async () => {
    const { manager, createdWindows } = setup();
    await manager.open({
      widgetId: "pw_1",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Card 1",
      htmlFragment: "<div>1</div>",
    });
    expect(manager.list().items).toHaveLength(1);
    createdWindows[0]!.emitClosed();
    expect(manager.list().items).toHaveLength(0);
  });

  it("serves localized zh-CN chrome HTML when getLanguage reports zh-CN", async () => {
    const fakeSes = createFakeSession();
    const manager = new PinnedCardWindowManager({
      headless: false,
      getLanguage: () => "zh-CN",
      getSession: () => fakeSes.ses,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      getBackgroundColor: () => "#ffffff",
      createWindow: () => createFakeWindow().handle,
    });
    manager.start();

    await manager.open({
      widgetId: "pw_zh",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Daily Card",
      htmlFragment: "<p>hello</p>",
    });
    const res = await fakeSes.getProtocolHandler()!(
      new Request(`${PINNED_CARD_ORIGIN}/pw_zh`),
    );
    const html = await res.text();
    expect(html).toContain('<html lang="zh-CN">');
    expect(html).toContain(`>${zhCN.pinnedCards.openInRoom}</a>`);
  });

  it("guards against window destruction during async loadURL in open() and update()", async () => {
    const fakeSes = createFakeSession();
    const createdWindows: ReturnType<typeof createFakeWindow>[] = [];
    const manager = new PinnedCardWindowManager({
      headless: false,
      getSession: () => fakeSes.ses,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      getBackgroundColor: () => "#ffffff",
      createWindow: () => {
        const win = createFakeWindow();
        createdWindows.push(win);
        return win.handle;
      },
    });
    manager.start();

    // 1. Existing card destroyed while re-open loadURL() is in flight.
    await manager.open({
      widgetId: "pw_race_existing",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Race Card",
      htmlFragment: "<div>v1</div>",
    });
    const existingWin = createdWindows[0]!;
    let releaseReload!: () => void;
    vi.mocked(existingWin.handle.loadURL).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseReload = resolve;
        }),
    );
    vi.mocked(existingWin.handle.show).mockImplementation(() => {
      if (existingWin.handle.isDestroyed()) {
        throw new TypeError("Object has been destroyed");
      }
    });
    vi.mocked(existingWin.handle.focus).mockImplementation(() => {
      if (existingWin.handle.isDestroyed()) {
        throw new TypeError("Object has been destroyed");
      }
    });

    const reopenPromise = manager.open({
      widgetId: "pw_race_existing",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Race Card v2",
      htmlFragment: "<div>v2</div>",
    });
    // User closes the window before loadURL resolves.
    existingWin.emitClosed();
    releaseReload();

    const reopenResult = await reopenPromise;
    expect(reopenResult).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    expect(existingWin.handle.show).not.toHaveBeenCalled();
    expect(existingWin.handle.focus).not.toHaveBeenCalled();
    expect(manager.list().items).toHaveLength(0);

    // 2. Existing card destroyed while update() loadURL() is in flight.
    await manager.open({
      widgetId: "pw_race_update",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_2",
      title: "Update Card",
      htmlFragment: "<div>v1</div>",
    });
    const updateWin = createdWindows[1]!;
    let releaseUpdate!: () => void;
    vi.mocked(updateWin.handle.loadURL).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseUpdate = resolve;
        }),
    );
    const updatePromise = manager.update("pw_race_update", {
      htmlFragment: "<div>v2</div>",
    });
    updateWin.emitClosed();
    releaseUpdate();

    expect(await updatePromise).toBeNull();
    expect(manager.list().items).toHaveLength(0);

    // 3. New card destroyed while initial loadURL() is in flight.
    let releaseInitial!: () => void;
    const manager2 = new PinnedCardWindowManager({
      headless: false,
      getSession: () => fakeSes.ses,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      getBackgroundColor: () => "#ffffff",
      createWindow: () => {
        const win = createFakeWindow();
        vi.mocked(win.handle.loadURL).mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseInitial = resolve;
            }),
        );
        createdWindows.push(win);
        return win.handle;
      },
    });
    manager2.start();
    const initialPromise = manager2.open({
      widgetId: "pw_race_new",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_3",
      title: "New Card",
      htmlFragment: "<div>v1</div>",
    });
    createdWindows[2]!.emitClosed();
    releaseInitial();

    expect(await initialPromise).toMatchObject({
      ok: false,
      code: "UNAVAILABLE",
    });
    expect(manager2.list().items).toHaveLength(0);
  });

  it("supports standalone Live Panels without source Room/Message while still rejecting partial source pairs", async () => {
    const fakeSes = createFakeSession();
    const openedSources: unknown[] = [];
    const manager = new PinnedCardWindowManager({
      headless: false,
      getSession: () => fakeSes.ses,
      getWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      getBackgroundColor: () => "#ffffff",
      onOpenSource: (target) => openedSources.push(target),
      createWindow: () => createFakeWindow().handle,
    });
    manager.start();

    // Reject partial source IDs (room set without message).
    const partial = await manager.open({
      widgetId: "lp_partial",
      sourceRoomId: "room_1",
      sourceMessageId: "",
      title: "Partial",
      htmlFragment: "<div>bad</div>",
    });
    expect(partial).toMatchObject({ ok: false, code: "INVALID_PINNED_CARD" });

    // Accept standalone Live Panel (both sourceRoomId and sourceMessageId empty).
    const standalone = await manager.open({
      widgetId: "lp_todo_1",
      sourceRoomId: "",
      sourceMessageId: "",
      title: "Daily To-Do List",
      htmlFragment: "<div>Checklist</div>",
      sizePreset: "medium",
    });
    expect(standalone.ok).toBe(true);
    const res = await fakeSes.getProtocolHandler()!(
      new Request(`${PINNED_CARD_ORIGIN}/lp_todo_1`),
    );
    const html = await res.text();
    expect(res.headers.get("Content-Security-Policy")).toBe(PINNED_CARD_CSP);
    expect(html).toContain("Daily To-Do List");
    expect(html).not.toContain("lingerx://room/");
    expect(openedSources).toHaveLength(0);
  });

  it("validates standalone Live Panel empty source pairs in desktop IPC schema (#1497)", () => {
    const standalone = pinnedCardOpenInput.safeParse({
      widgetId: "lp_todo_1",
      sourceRoomId: "",
      sourceMessageId: "",
      title: "Daily To-Do List",
      htmlFragment: "<div>Checklist</div>",
      sizePreset: "medium",
    });
    expect(standalone.success).toBe(true);

    const sourced = pinnedCardOpenInput.safeParse({
      widgetId: "pw_1",
      sourceRoomId: "room_1",
      sourceMessageId: "msg_1",
      title: "Room Widget",
      htmlFragment: "<div>Widget</div>",
    });
    expect(sourced.success).toBe(true);

    const partialRoomOnly = pinnedCardOpenInput.safeParse({
      widgetId: "lp_partial_1",
      sourceRoomId: "room_1",
      sourceMessageId: "",
      title: "Partial",
      htmlFragment: "<div>Bad</div>",
    });
    expect(partialRoomOnly.success).toBe(false);

    const partialMsgOnly = pinnedCardOpenInput.safeParse({
      widgetId: "lp_partial_2",
      sourceRoomId: "",
      sourceMessageId: "msg_1",
      title: "Partial",
      htmlFragment: "<div>Bad</div>",
    });
    expect(partialMsgOnly.success).toBe(false);

    const invalidChars = pinnedCardOpenInput.safeParse({
      widgetId: "lp_bad",
      sourceRoomId: "../escape",
      sourceMessageId: "msg_1",
      title: "Bad",
      htmlFragment: "<div>Bad</div>",
    });
    expect(invalidChars.success).toBe(false);
  });
});
