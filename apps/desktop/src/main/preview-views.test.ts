import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const views: MockView[] = [];

  class MockContents extends EventEmitter {
    url = "";
    destroyed = false;
    openHandler:
      | ((details: { url: string; disposition: string }) => unknown)
      | undefined;
    readonly navigationHistory = {
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    };
    readonly loadURL = vi.fn(async (url: string) => {
      this.url = url;
    });
    zoom = 1;
    getZoomFactor = () => this.zoom;
    setZoomFactor = (factor: number) => {
      this.zoom = factor;
    };
    setVisualZoomLevelLimits = vi.fn(async () => undefined);
    readonly reload = vi.fn();
    readonly send = vi.fn();
    readonly close = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setWindowOpenHandler = vi.fn(
      (handler: MockContents["openHandler"]) => {
        this.openHandler = handler;
      },
    );
    readonly getUserAgent = vi.fn(
      () =>
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @linger/desktop/0.16.20 Chrome/152.0.7977.149 Electron/44.7.2 Safari/537.36",
    );
    readonly setUserAgent = vi.fn();
    getURL = () => this.url;
    isDestroyed = () => this.destroyed;
  }

  class MockPopup extends EventEmitter {
    readonly webContents = new MockContents();
    destroyed = false;
    readonly setTitle = vi.fn();
    readonly close = vi.fn(() => {
      this.destroyed = true;
      this.emit("closed");
    });
    isDestroyed = () => this.destroyed;
  }

  class MockView {
    readonly webContents = new MockContents();
    visible = true;
    readonly options: unknown;
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    readonly setVisible = vi.fn((visible: boolean) => {
      this.visible = visible;
    });
    constructor(options: unknown) {
      this.options = options;
      views.push(this);
    }
  }

  return { handlers, views, MockContents, MockPopup, MockView };
});

const previewSession = vi.hoisted(() => ({
  getUserAgent: vi.fn(
    () =>
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @linger/desktop/0.16.20 Chrome/152.0.7977.149 Electron/44.7.2 Safari/537.36",
  ),
  setUserAgent: vi.fn(),
  setPermissionRequestHandler: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
}));

vi.mock("electron", () => ({
  WebContentsView: state.MockView,
  ipcMain: {
    handle: (channel: string, run: (...args: unknown[]) => unknown) =>
      state.handlers.set(channel, run),
    removeHandler: (channel: string) => state.handlers.delete(channel),
  },
  session: { fromPartition: vi.fn(() => previewSession) },
}));

import { IPC } from "../shared/api.js";
import {
  PREVIEW_PARTITION,
  PreviewViews,
  classifyPreviewLoadError,
  previewUrl,
  sanitizePreviewUserAgent,
  windowBounds,
} from "./preview-views.js";
import { session } from "electron";

const server = "https://linger.example";

function setup() {
  const page = new state.MockContents();
  page.url = `${server}/rooms/a`;
  const mainFrame = {};
  Object.assign(page, { mainFrame, getZoomFactor: () => 1.25 });
  const content = {
    webContents: page,
    getBounds: () => ({ x: 0, y: 40, width: 1280, height: 780 }),
  };
  const window = {
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  };
  const warn = vi.fn();
  const previews = new PreviewViews({
    window: () => window as never,
    content: () => content as never,
    serverUrl: () => server,
    warn,
  });
  const remove = previews.register();
  const call = (channel: string, ...args: unknown[]) =>
    state.handlers.get(channel)!(
      { sender: page, senderFrame: mainFrame },
      ...args,
    );
  return { page, window, call, remove, mainFrame, previews, warn };
}

beforeEach(() => {
  state.handlers.clear();
  state.views.length = 0;
});

describe("preview helpers", () => {
  it("accepts only http and https URLs without credentials", () => {
    expect(previewUrl("https://github.com/a")).toBe("https://github.com/a");
    expect(previewUrl("http://10.0.0.5:6001")).toBe("http://10.0.0.5:6001/");
    expect(previewUrl("file:///etc/passwd")).toBeUndefined();
    expect(previewUrl("javascript:alert(1)")).toBeUndefined();
    expect(previewUrl("https://u:p@a.example/")).toBeUndefined();
    expect(previewUrl(42)).toBeUndefined();
  });

  it("maps page pixels to the window through the page's offset and zoom", () => {
    expect(
      windowBounds(
        { x: 800, y: 44, width: 400, height: 600 },
        { x: 0, y: 40 },
        1.25,
      ),
    ).toEqual({ x: 1000, y: 95, width: 500, height: 750 });
    expect(
      windowBounds({ x: 0, y: 0, width: -1, height: 1 }, { x: 0, y: 0 }, 1),
    ).toBeUndefined();
    expect(
      windowBounds(
        { x: Number.NaN, y: 0, width: 1, height: 1 },
        { x: 0, y: 0 },
        1,
      ),
    ).toBeUndefined();
  });

  it("strips Electron and Linger tokens from preview User-Agent strings", () => {
    expect(
      sanitizePreviewUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @linger/desktop/0.16.20 Chrome/152.0.7977.149 Electron/44.7.2 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.149 Safari/537.36",
    );
    expect(
      sanitizePreviewUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Linger Canary/0.2.8-canary.12 Chrome/152.0.0.0 Electron/44.7.2 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
    );
    expect(
      sanitizePreviewUserAgent(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Linger/0.2.8 Chrome/152.0.0.0 Electron/44.7.2 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
    );
  });

  it("classifies Chromium net errors into friendly categories", () => {
    expect(classifyPreviewLoadError(-105, "ERR_NAME_NOT_RESOLVED")).toBe("dns");
    expect(classifyPreviewLoadError(-106, "ERR_INTERNET_DISCONNECTED")).toBe(
      "network",
    );
    expect(classifyPreviewLoadError(-102, "ERR_CONNECTION_REFUSED")).toBe(
      "network",
    );
    expect(classifyPreviewLoadError(-202, "ERR_CERT_AUTHORITY_INVALID")).toBe(
      "certificate",
    );
    expect(classifyPreviewLoadError(-118, "ERR_CONNECTION_TIMED_OUT")).toBe(
      "timeout",
    );
    expect(classifyPreviewLoadError(-999, "ERR_SOMETHING_ELSE")).toBe(
      "unknown",
    );
  });
});

describe("PreviewViews", () => {
  it("opens a hidden view in the preview session and places it over the panel", async () => {
    const { call, window } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const view = state.views[0]!;
    expect(session.fromPartition).toHaveBeenCalledWith(PREVIEW_PARTITION);
    expect(previewSession.setUserAgent).toHaveBeenCalledWith(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.149 Safari/537.36",
    );
    expect(view.webContents.setUserAgent).toHaveBeenCalledWith(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.149 Safari/537.36",
    );
    expect(view.options).toMatchObject({
      webPreferences: { session: previewSession, sandbox: true },
    });
    expect(view.setVisible).toHaveBeenCalledWith(false);
    expect(window.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(view.webContents.loadURL).toHaveBeenCalledWith(
      "https://github.com/",
    );

    await call(IPC.previewPlace, "a", {
      x: 800,
      y: 4,
      width: 400,
      height: 600,
    });
    expect(view.setBounds).toHaveBeenCalledWith({
      x: 1000,
      y: 45,
      width: 500,
      height: 750,
    });
    expect(view.visible).toBe(true);

    await call(IPC.previewOpen, "a", "https://anthropic.com/");
    expect(state.views).toHaveLength(1);
    expect(view.webContents.loadURL).toHaveBeenLastCalledWith(
      "https://anthropic.com/",
    );
  });

  it("grants previewed sites no permission beyond clipboard writes", async () => {
    const { call } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const request = previewSession.setPermissionRequestHandler.mock
      .calls[0]![0] as (
      contents: unknown,
      permission: string,
      done: (allowed: boolean) => void,
    ) => void;
    const done = vi.fn();
    request(null, "media", done);
    request(null, "clipboard-sanitized-write", done);
    expect(done.mock.calls).toEqual([[false], [true]]);
  });

  it("refuses calls from anything but the Linger page's main frame", () => {
    const { page, mainFrame } = setup();
    const open = state.handlers.get(IPC.previewOpen)!;
    expect(() =>
      open({ sender: page, senderFrame: {} }, "a", "https://github.com/"),
    ).toThrow("Not allowed");
    page.url = "https://evil.example/";
    expect(() =>
      open(
        { sender: page, senderFrame: mainFrame },
        "a",
        "https://github.com/",
      ),
    ).toThrow("Not allowed");
    expect(state.views).toHaveLength(0);
  });

  it("refuses URLs a view may not load and more than eight views", async () => {
    const { call } = setup();
    expect(() => call(IPC.previewOpen, "a", "file:///etc/hosts")).toThrow();
    for (let index = 0; index < 8; index += 1)
      await call(IPC.previewOpen, `v${index}`, "https://github.com/");
    expect(() =>
      call(IPC.previewOpen, "one-more", "https://github.com/"),
    ).toThrow("Too many previews");
    expect(state.views).toHaveLength(8);
  });

  it("hides at once, so a following place shows the view again", async () => {
    const { call } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const view = state.views[0]!;
    const bounds = { x: 0, y: 0, width: 10, height: 10 };
    await call(IPC.previewPlace, "a", bounds);
    const hidden = call(IPC.previewHide, "a");
    await call(IPC.previewPlace, "a", bounds);
    await hidden;
    expect(view.visible).toBe(true);
  });

  it("keeps the view and its popups to http and https", async () => {
    const { call } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;
    for (const name of ["will-navigate", "will-redirect"]) {
      const blocked = { url: "zoommtg://join", preventDefault: vi.fn() };
      const allowed = { url: "https://github.com/x", preventDefault: vi.fn() };
      contents.emit(name, blocked);
      contents.emit(name, allowed);
      expect(blocked.preventDefault).toHaveBeenCalled();
      expect(allowed.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("loads new-tab links in place and opens at most two titled popups, closed with the view", async () => {
    const { call } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;
    expect(
      contents.openHandler!({
        url: "https://github.com/login",
        disposition: "foreground-tab",
      }),
    ).toEqual({ action: "deny" });
    expect(contents.loadURL).toHaveBeenLastCalledWith(
      "https://github.com/login",
    );
    expect(
      contents.openHandler!({
        url: "zoommtg://join",
        disposition: "new-window",
      }),
    ).toEqual({ action: "deny" });

    const popups = [new state.MockPopup(), new state.MockPopup()];
    for (const popup of popups) {
      expect(
        contents.openHandler!({
          url: "https://accounts.google.com/o/oauth2",
          disposition: "new-window",
        }),
      ).toMatchObject({
        action: "allow",
        overrideBrowserWindowOptions: { title: "accounts.google.com" },
      });
      contents.emit("did-create-window", popup);
    }
    expect(
      contents.openHandler!({
        url: "https://accounts.google.com/o/oauth2",
        disposition: "new-window",
      }),
    ).toEqual({ action: "deny" });

    const titled = { preventDefault: vi.fn() };
    popups[0]!.emit("page-title-updated", titled);
    expect(titled.preventDefault).toHaveBeenCalled();
    popups[0]!.webContents.url = "https://phish.example/";
    popups[0]!.webContents.emit("did-navigate");
    expect(popups[0]!.setTitle).toHaveBeenCalledWith("phish.example");

    await call(IPC.previewClose, "a");
    expect(popups.every((popup) => popup.close.mock.calls.length === 1)).toBe(
      true,
    );
  });

  it("reports each navigation to the page and runs toolbar commands", async () => {
    const { call, page } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;
    contents.emit("did-navigate");
    expect(page.send).toHaveBeenCalledWith(IPC.previewState, "a", {
      url: "https://github.com/",
      zoomFactor: 1,
      canGoBack: true,
      canGoForward: false,
      loading: true,
      error: null,
    });
    contents.emit("did-stop-loading");
    expect(page.send).toHaveBeenLastCalledWith(IPC.previewState, "a", {
      url: "https://github.com/",
      zoomFactor: 1,
      canGoBack: true,
      canGoForward: false,
      loading: false,
      error: null,
    });
    await call(IPC.previewCommand, "a", "back");
    expect(contents.navigationHistory.goBack).toHaveBeenCalled();
    await call(IPC.previewCommand, "a", "reload");
    expect(contents.reload).toHaveBeenCalledTimes(1);

    // Navigating to a slow URL reports the requested URL while loading instead
    // of snapping the address bar back to the previous page's committed URL.
    contents.loadURL.mockImplementationOnce(async () => undefined);
    await call(IPC.previewOpen, "a", "https://slow.example/page");
    expect(page.send).toHaveBeenLastCalledWith(
      IPC.previewState,
      "a",
      expect.objectContaining({
        url: "https://slow.example/page",
        loading: true,
        error: null,
      }),
    );
  });

  it("reports main-frame did-fail-load, hides the failed view, ignores ERR_ABORTED and chrome-error, and reloads the failed URL on retry", async () => {
    const { call, page } = setup();
    await call(IPC.previewOpen, "a", "https://bad.invalid/");
    const view = state.views[0]!;
    const contents = view.webContents;
    await call(IPC.previewPlace, "a", { x: 0, y: 0, width: 400, height: 600 });
    expect(view.visible).toBe(true);

    // Subframe failures and ERR_ABORTED (-3) must not mark the page as failed.
    contents.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "https://sub.invalid/",
      false,
    );
    contents.emit(
      "did-fail-load",
      {},
      -3,
      "ERR_ABORTED",
      "https://bad.invalid/",
      true,
    );
    expect(view.visible).toBe(true);

    // Real main-frame failure hides the blank view and reports structured error.
    contents.url = "chrome-error://chromewebdata/";
    contents.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "https://bad.invalid/",
      true,
    );
    expect(view.visible).toBe(false);
    expect(page.send).toHaveBeenLastCalledWith(IPC.previewState, "a", {
      url: "https://bad.invalid/",
      zoomFactor: 1,
      canGoBack: true,
      canGoForward: false,
      loading: false,
      error: {
        code: -105,
        description: "ERR_NAME_NOT_RESOLVED",
        kind: "dns",
        url: "https://bad.invalid/",
      },
    });

    // Late place calls and chrome-error navigations keep the failed view hidden.
    await call(IPC.previewPlace, "a", { x: 0, y: 0, width: 400, height: 600 });
    expect(view.visible).toBe(false);
    contents.emit("did-navigate");
    expect(page.send).toHaveBeenLastCalledWith(
      IPC.previewState,
      "a",
      expect.objectContaining({
        url: "https://bad.invalid/",
        error: expect.objectContaining({ code: -105, kind: "dns" }),
      }),
    );

    // Reloading from a failed page loads the original failed URL and clears error.
    await call(IPC.previewCommand, "a", "reload");
    expect(contents.loadURL).toHaveBeenLastCalledWith("https://bad.invalid/");
    expect(page.send).toHaveBeenLastCalledWith(IPC.previewState, "a", {
      url: "https://bad.invalid/",
      zoomFactor: 1,
      canGoBack: true,
      canGoForward: false,
      loading: true,
      error: null,
    });
    await call(IPC.previewPlace, "a", { x: 0, y: 0, width: 400, height: 600 });
    expect(view.visible).toBe(true);
  });

  it("isolates zoom, bounds IPC and shortcuts, and rejects subframes for both previews", () => {
    const { call, page, remove } = setup();
    call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;
    expect(contents.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 3);
    for (const bad of [Infinity, NaN, "2", null])
      expect(() => call(IPC.previewSetZoom, "a", bad)).toThrow();
    call(IPC.previewSetZoom, "a", 20);
    expect(contents.zoom).toBe(3);
    const event = { preventDefault: vi.fn() };
    const press = (key: string) =>
      contents.emit("before-input-event", event, {
        type: "keyDown",
        key,
        meta: true,
      });
    press("-");
    expect(contents.zoom).toBe(2.9);
    press("0");
    press("+");
    expect(contents.zoom).toBe(1.1);
    call(IPC.previewSetZoom, "a", -1);
    expect(contents.zoom).toBe(0.5);
    const frame = { sender: page, senderFrame: { origin: server } };
    expect(() =>
      state.handlers.get(IPC.previewSetZoom)!(frame, "a", 2),
    ).toThrow();
    expect(
      state.handlers.get(IPC.previewLocalImage)!(frame, "/private.png"),
    ).toEqual({ ok: false });
    page.url = "https://other.example";
    expect(() => call(IPC.previewSetZoom, "a", 1)).toThrow();
    expect(call(IPC.previewLocalImage, "/private.png")).toEqual({ ok: false });
    remove();
    expect(contents.listenerCount("before-input-event")).toBe(0);
    expect(state.handlers.has(IPC.previewLocalImage)).toBe(false);
  });

  it("reloads a crashed view once, not in a loop", async () => {
    const { call, warn } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("closes every view when its handlers are removed", async () => {
    const { call, remove } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    await call(IPC.previewOpen, "b", "https://anthropic.com/");
    remove();
    expect(state.views.every((view) => view.webContents.destroyed)).toBe(true);
    expect(state.handlers.size).toBe(0);
  });

  it("hardens preview popups, subframe navigation, control chars, and destroyed view cleanup", async () => {
    expect(previewUrl("https://github.com/\r\n")).toBeUndefined();
    expect(previewUrl("https://github.com/\0")).toBeUndefined();

    const { call, page, mainFrame } = setup();
    // Missing mainFrame is rejected.
    const savedMainFrame = (page as { mainFrame?: unknown }).mainFrame;
    (page as { mainFrame?: unknown }).mainFrame = undefined;
    expect(() =>
      state.handlers.get(IPC.previewOpen)!(
        { sender: page, senderFrame: undefined },
        "bad",
        "https://github.com/",
      ),
    ).toThrow("Not allowed");
    (page as { mainFrame?: unknown }).mainFrame = savedMainFrame;
    expect(savedMainFrame).toBe(mainFrame);

    await call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;

    // Subframe navigation to file:// or app:// is blocked; https:// and about:blank are allowed.
    const blockedFile = { preventDefault: vi.fn() };
    contents.emit("will-frame-navigate", {
      ...blockedFile,
      url: "file:///etc/passwd",
      isMainFrame: false,
    });
    expect(blockedFile.preventDefault).toHaveBeenCalledOnce();

    const blockedApp = { preventDefault: vi.fn() };
    contents.emit("will-frame-navigate", {
      ...blockedApp,
      url: "app://offline/reset",
      isMainFrame: false,
    });
    expect(blockedApp.preventDefault).toHaveBeenCalledOnce();

    const allowedWeb = { preventDefault: vi.fn() };
    contents.emit("will-frame-navigate", {
      ...allowedWeb,
      url: "https://cdn.github.com/frame",
      isMainFrame: false,
    });
    expect(allowedWeb.preventDefault).not.toHaveBeenCalled();

    // Script popups receive explicitly hardened webPreferences.
    expect(
      contents.openHandler!({
        url: "https://accounts.google.com/o/oauth2",
        disposition: "new-window",
      }),
    ).toMatchObject({
      action: "allow",
      overrideBrowserWindowOptions: {
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      },
    });

    // External destruction frees the preview slot and closes late orphaned popups.
    contents.destroyed = true;
    contents.emit("destroyed");
    const latePopup = new state.MockPopup();
    contents.emit("did-create-window", latePopup);
    expect(latePopup.close).toHaveBeenCalledOnce();

    // Reopening the same id creates a fresh view cleanly.
    await call(IPC.previewOpen, "a", "https://example.com/");
    expect(state.views).toHaveLength(2);
  });

  it("enforces bounds limits, popup burst cap, beforeunload neutralization, off-origin report guard, and listener cleanup", async () => {
    expect(
      windowBounds(
        { x: 0, y: 0, width: 100_000, height: 100 },
        { x: 0, y: 0 },
        1,
      ),
    ).toBeUndefined();
    expect(
      windowBounds(
        { x: -50_000, y: 0, width: 100, height: 100 },
        { x: 0, y: 0 },
        1,
      ),
    ).toBeUndefined();

    const { call, page, mainFrame } = setup();
    // Control chars in preview id are refused.
    expect(() =>
      state.handlers.get(IPC.previewOpen)!(
        { sender: page, senderFrame: mainFrame },
        "bad\nid",
        "https://github.com/",
      ),
    ).toThrow("Not allowed");

    await call(IPC.previewOpen, "a", "https://github.com/");
    const view = state.views[0]!;
    const contents = view.webContents;
    expect(view.options).toMatchObject({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
      },
    });

    // beforeunload traps are neutralized on both preview view and popups.
    const preventUnload = { preventDefault: vi.fn() };
    contents.emit("will-prevent-unload", preventUnload);
    expect(preventUnload.preventDefault).toHaveBeenCalledOnce();

    // Burst of > MAX_POPUPS did-create-window events immediately closes excess popups.
    const popups = [
      new state.MockPopup(),
      new state.MockPopup(),
      new state.MockPopup(),
    ];
    for (const popup of popups) {
      contents.emit("did-create-window", popup);
    }
    expect(popups[0]!.close).not.toHaveBeenCalled();
    expect(popups[1]!.close).not.toHaveBeenCalled();
    expect(popups[2]!.close).toHaveBeenCalledOnce();

    // Popup redirects also refresh window title with host.
    popups[0]!.webContents.url = "https://oauth.example.org/done";
    popups[0]!.webContents.emit("did-redirect-navigation");
    expect(popups[0]!.setTitle).toHaveBeenCalledWith("oauth.example.org");

    // Off-origin main page never receives previewState pushes.
    page.send.mockClear();
    page.url = "https://untrusted.example.net/";
    contents.emit("did-navigate");
    expect(page.send).not.toHaveBeenCalled();

    // Closing cleans up listeners so late events cannot send state or reload.
    page.url = `${server}/rooms/a`;
    await call(IPC.previewClose, "a");
    contents.destroyed = false;
    contents.emit("did-navigate");
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(page.send).not.toHaveBeenCalled();
    expect(contents.reload).not.toHaveBeenCalled();
  });

  it("cleans up popup tracking on closed without touching popup.webContents after BrowserWindow destruction", async () => {
    const { call } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const contents = state.views[0]!.webContents;

    // Simulate real Electron BrowserWindow where accessing `.webContents` after
    // `closed` throws `TypeError: Object has been destroyed`.
    const createElectronLikePopup = () => {
      const popup = new state.MockPopup();
      const capturedContents = popup.webContents;
      Object.defineProperty(popup, "webContents", {
        configurable: true,
        get() {
          if (this.destroyed) {
            throw new TypeError("Object has been destroyed");
          }
          return capturedContents;
        },
      });
      return { popup, capturedContents };
    };

    const first = createElectronLikePopup();
    const second = createElectronLikePopup();
    contents.emit("did-create-window", first.popup);
    contents.emit("did-create-window", second.popup);

    // At MAX_POPUPS (2), a third popup is denied.
    expect(
      contents.openHandler!({
        url: "https://accounts.google.com/o/oauth2",
        disposition: "new-window",
      }),
    ).toEqual({ action: "deny" });

    // Case 1: Both popup BrowserWindow and its WebContents are destroyed before `closed` fires.
    first.popup.destroyed = true;
    first.capturedContents.destroyed = true;
    expect(() => first.popup.emit("closed")).not.toThrow();

    // Popup slot was released so a new popup is allowed again.
    expect(
      contents.openHandler!({
        url: "https://accounts.google.com/o/oauth2",
        disposition: "new-window",
      }),
    ).toMatchObject({ action: "allow" });

    // Case 2: Popup BrowserWindow is destroyed (`popup.webContents` throws), while
    // captured WebContents is not yet flagged destroyed -> captured listeners still detach cleanly.
    second.popup.destroyed = true;
    expect(() => second.popup.emit("closed")).not.toThrow();
    expect(second.capturedContents.listenerCount("did-navigate")).toBe(0);
    expect(
      second.capturedContents.listenerCount("did-redirect-navigation"),
    ).toBe(0);
    expect(second.capturedContents.listenerCount("will-navigate")).toBe(0);
  });

  it("P1-2: cleans up a self-closing preview on destroyed without re-reading view.webContents getter", async () => {
    const { call, window, previews } = setup();
    await call(IPC.previewOpen, "a", "https://github.com/");
    const view = state.views[0]!;
    const capturedContents = view.webContents;

    // Attach a popup so we also verify popup teardown runs on the destroyed path.
    const popup = new state.MockPopup();
    capturedContents.emit("did-create-window", popup);

    // Simulate Electron v44 invalidated WebContentsView.webContents getter after destruction.
    let getterReadsAfterDestroy = 0;
    Object.defineProperty(view, "webContents", {
      configurable: true,
      get() {
        if (capturedContents.destroyed) {
          getterReadsAfterDestroy += 1;
          throw new TypeError("Object has been destroyed");
        }
        return capturedContents;
      },
    });

    capturedContents.destroyed = true;
    expect(() => capturedContents.emit("destroyed")).not.toThrow();

    expect(getterReadsAfterDestroy).toBe(0);
    expect(popup.close).toHaveBeenCalledOnce();
    expect(window.contentView.removeChildView).toHaveBeenCalledTimes(1);
    expect(window.contentView.removeChildView.mock.calls[0]?.[0]).toBe(view);
    expect(previews.getWebContents("a")).toBeNull();

    // Slot was freed cleanly and can be reopened without throwing.
    await call(IPC.previewOpen, "a", "https://example.com/");
    expect(state.views).toHaveLength(2);
    expect(previews.getWebContents("a")?.webContents).toBe(
      state.views[1]!.webContents,
    );
  });
});
