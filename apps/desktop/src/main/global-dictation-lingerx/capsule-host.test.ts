import { beforeEach, describe, expect, it, vi } from "vitest";

const electronState = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  const windows: MockBrowserWindow[] = [];
  const ipcEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const protocolHandlers = new Map<string, (...args: unknown[]) => unknown>();

  class MockWebContents extends EventEmitter {
    destroyed = false;
    readonly mainFrame = {};
    readonly setWindowOpenHandler = vi.fn();
    readonly send = vi.fn();
    getURL = () => "app://global-dictation/";
    isDestroyed = () => this.destroyed;
  }

  class MockBrowserWindow extends EventEmitter {
    readonly #webContents = new MockWebContents();
    destroyed = false;
    visible = false;
    readonly setAlwaysOnTop = vi.fn();
    readonly setVisibleOnAllWorkspaces = vi.fn();
    readonly setMenuBarVisibility = vi.fn();
    readonly setTitle = vi.fn();
    readonly setBounds = vi.fn();
    readonly loadURL = vi.fn(async () => undefined);
    readonly showInactive = vi.fn(() => {
      this.visible = true;
    });
    readonly hide = vi.fn(() => {
      this.visible = false;
    });
    readonly destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.#webContents.destroyed = true;
      this.emit("closed");
    });

    constructor(readonly options: unknown) {
      super();
      windows.push(this);
    }

    get webContents(): MockWebContents {
      if (this.destroyed) {
        throw new TypeError("Object has been destroyed");
      }
      return this.#webContents;
    }

    isDestroyed = () => this.destroyed;
    isVisible = () => this.visible;
  }

  const fakeSession = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    protocol: {
      handle: vi.fn((scheme: string, fn: (...args: unknown[]) => unknown) => {
        protocolHandlers.set(scheme, fn);
      }),
      unhandle: vi.fn((scheme: string) => {
        protocolHandlers.delete(scheme);
      }),
    },
  };

  return {
    windows,
    ipcEmitter,
    screenEmitter,
    protocolHandlers,
    fakeSession,
    MockBrowserWindow,
  };
});

vi.mock("electron", () => ({
  BrowserWindow: electronState.MockBrowserWindow,
  ipcMain: {
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      electronState.ipcEmitter.on(channel, listener);
    }),
    off: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      electronState.ipcEmitter.off(channel, listener);
    }),
  },
  screen: Object.assign(electronState.screenEmitter, {
    getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 500 })),
    getDisplayNearestPoint: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
    getPrimaryDisplay: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
  }),
  session: {
    fromPartition: vi.fn(() => electronState.fakeSession),
  },
}));

vi.mock("../../shell/global-dictation-capsule-lingerx.html", () => ({
  default:
    '<!doctype html><html lang="en"><head><title data-t="pageTitle">LingerX Dictation</title></head><body><script></script></body></html>',
}));

vi.mock("../../shell/messages.html", () => ({
  default: "<script>const t = (k) => k;</script>",
}));

vi.mock("../airgap-guard.js", () => ({
  attachAirgapSessionGuard: vi.fn(),
}));

vi.mock("../dock-visibility-lingerx.js", () => ({
  markTransientOverlayWindow: vi.fn(),
}));

vi.mock("../headless.js", () => ({
  headlessDisplay: () => false,
}));

import zhCN from "../../i18n/locales/zh-CN.json" with { type: "json" };
import { resolvePageMessages } from "../../i18n/page.js";
import { GLOBAL_DICTATION_CAPSULE_IPC } from "../../shared/global-dictation-api.js";
import { globalDictationCapsuleMessages } from "../../shell/global-dictation-capsule-lingerx.messages.js";
import type { Logger } from "../log.js";
import { ElectronDictationCapsuleView } from "./capsule-host.js";
import type { GlobalDictationCapsulePayload } from "./capsule-window.js";

function samplePayload(
  overrides: Partial<GlobalDictationCapsulePayload> = {},
): GlobalDictationCapsulePayload {
  return {
    state: "listening",
    mode: "hold_to_talk",
    previewText: "hello",
    expanded: false,
    transcriptionDestination: "local",
    providerLabel: "Local ASR",
    elapsedMs: 1000,
    maxDurationMs: 300_000,
    blockedReason: null,
    noticeMessage: null,
    hasLastDictation: false,
    testSession: false,
    ...overrides,
  };
}

const IPC_CHANNELS = [
  GLOBAL_DICTATION_CAPSULE_IPC.toggleExpand,
  GLOBAL_DICTATION_CAPSULE_IPC.cancel,
  GLOBAL_DICTATION_CAPSULE_IPC.copyLast,
] as const;

const SCREEN_EVENTS = [
  "display-added",
  "display-removed",
  "display-metrics-changed",
] as const;

beforeEach(() => {
  electronState.windows.length = 0;
  electronState.ipcEmitter.removeAllListeners();
  electronState.protocolHandlers.clear();
  electronState.screenEmitter.removeAllListeners();
  vi.clearAllMocks();
});

describe("ElectronDictationCapsuleView render-process-gone recovery", () => {
  it("tears down the dead window on render-process-gone, clears stale pendingPayload, avoids duplicate IPC/screen listeners, and recreates cleanly", () => {
    const warn = vi.fn();
    const log: Logger = {
      info: vi.fn(),
      warn,
      error: vi.fn(),
    };
    const capsule = new ElectronDictationCapsuleView({
      preloadPath: "/app/preload/capsule.cjs",
      platform: "darwin",
      callbacks: {
        onToggleExpand: vi.fn(),
        onCancel: vi.fn(),
        onCopyLast: vi.fn(),
      },
      log,
    });

    const firstPayload = samplePayload({ previewText: "before crash" });
    capsule.showInactive(firstPayload);
    expect(electronState.windows).toHaveLength(1);
    const firstWin = electronState.windows[0]!;
    const firstWc = firstWin.webContents;
    for (const channel of IPC_CHANNELS) {
      expect(electronState.ipcEmitter.listenerCount(channel)).toBe(1);
    }
    for (const event of SCREEN_EVENTS) {
      expect(electronState.screenEmitter.listenerCount(event)).toBe(1);
    }

    // Crash BEFORE did-finish-load so pendingPayload is populated; render-process-gone must clear it.
    firstWc.emit("render-process-gone", {}, { reason: "crashed", exitCode: 9 });

    expect(warn).toHaveBeenCalledWith(
      "global_dictation.capsule_render_process_gone",
      { reason: "crashed", exit_code: 9 },
    );
    expect(firstWin.destroy).toHaveBeenCalledOnce();
    expect(capsule.isVisible()).toBe(false);
    // Late did-finish-load on the dead WebContents never delivers stale previewText.
    firstWc.emit("did-finish-load");
    expect(firstWc.send).not.toHaveBeenCalled();

    // update() while crashed is a safe no-op.
    expect(() =>
      capsule.update(samplePayload({ previewText: "during outage" })),
    ).not.toThrow();

    // Next showInactive() creates a fresh BrowserWindow cleanly without duplicating IPC/screen listeners.
    const nextPayload = samplePayload({ previewText: "after recovery" });
    capsule.showInactive(nextPayload);
    expect(electronState.windows).toHaveLength(2);
    const secondWin = electronState.windows[1]!;
    const secondWc = secondWin.webContents;
    expect(secondWin).not.toBe(firstWin);
    expect(secondWin.showInactive).toHaveBeenCalledOnce();
    for (const channel of IPC_CHANNELS) {
      expect(electronState.ipcEmitter.listenerCount(channel)).toBe(1);
    }
    for (const event of SCREEN_EVENTS) {
      expect(electronState.screenEmitter.listenerCount(event)).toBe(1);
    }
    secondWc.emit("did-finish-load");
    expect(capsule.isVisible()).toBe(true);
    expect(secondWc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      nextPayload,
    );

    // Matching window external `closed` clears state & pendingPayload and allows fresh recreation.
    secondWin.destroyed = true;
    secondWc.destroyed = true;
    secondWin.emit("closed");
    expect(capsule.isVisible()).toBe(false);
    secondWc.send.mockClear();
    secondWc.emit("did-finish-load");
    expect(secondWc.send).not.toHaveBeenCalled();

    const thirdPayload = samplePayload({ previewText: "after external close" });
    capsule.showInactive(thirdPayload);
    expect(electronState.windows).toHaveLength(3);
    const thirdWin = electronState.windows[2]!;
    const thirdWc = thirdWin.webContents;
    for (const channel of IPC_CHANNELS) {
      expect(electronState.ipcEmitter.listenerCount(channel)).toBe(1);
    }
    for (const event of SCREEN_EVENTS) {
      expect(electronState.screenEmitter.listenerCount(event)).toBe(1);
    }

    // destroy() detaches all IPC, screen, and WebContents listeners cleanly.
    capsule.destroy();
    expect(thirdWin.destroy).toHaveBeenCalledOnce();
    expect(thirdWc.listenerCount("render-process-gone")).toBe(0);
    for (const channel of IPC_CHANNELS) {
      expect(electronState.ipcEmitter.listenerCount(channel)).toBe(0);
    }
    for (const event of SCREEN_EVENTS) {
      expect(electronState.screenEmitter.listenerCount(event)).toBe(0);
    }
    // Subsequent showInactive() after explicit destroy() stays closed.
    capsule.showInactive(samplePayload());
    expect(electronState.windows).toHaveLength(3);
  });

  it("serves localized HTML for zh-CN, pushes live language updates, and syncs language switches during initial load", async () => {
    const capsule = new ElectronDictationCapsuleView({
      preloadPath: "/app/preload/capsule.cjs",
      platform: "darwin",
      initialLanguage: "zh-CN",
      callbacks: {
        onToggleExpand: vi.fn(),
        onCancel: vi.fn(),
        onCopyLast: vi.fn(),
      },
    });

    capsule.showInactive(samplePayload());
    expect(electronState.windows).toHaveLength(1);
    const win = electronState.windows[0]!;
    expect((win.options as { title?: string }).title).toBe(
      zhCN.globalDictationCapsule.pageTitle,
    );

    const appHandler = electronState.protocolHandlers.get("app");
    expect(appHandler).toBeDefined();
    const response = (await appHandler!(
      new Request("app://global-dictation/"),
    )) as Response;
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<html lang="zh-CN"');
    expect(html).toContain(
      zhCN.globalDictationCapsule.statusFallbackMemoryOnly,
    );

    // Language switch BEFORE did-finish-load is synced immediately on load.
    capsule.setLanguage("en");
    expect(win.setTitle).toHaveBeenCalledWith("LingerX Dictation");
    expect(win.webContents.send).not.toHaveBeenCalled();

    win.webContents.emit("did-finish-load");
    expect(win.webContents.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
      resolvePageMessages(globalDictationCapsuleMessages, "en"),
    );

    // Live language switch AFTER did-finish-load updates title and pushes messages immediately.
    win.webContents.send.mockClear();
    capsule.setLanguage("zh-CN");
    expect(win.setTitle).toHaveBeenCalledWith(
      zhCN.globalDictationCapsule.pageTitle,
    );
    expect(win.webContents.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
      resolvePageMessages(globalDictationCapsuleMessages, "zh-CN"),
    );

    capsule.destroy();
  });

  it("replays locale and latest fallback state on every reload, resets readiness during navigation, and detaches all listeners on destroy (P2-2)", async () => {
    const onClosed = vi.fn();
    const capsule = new ElectronDictationCapsuleView({
      preloadPath: "/app/preload/capsule.cjs",
      platform: "darwin",
      initialLanguage: "zh-CN",
      callbacks: {
        onToggleExpand: vi.fn(),
        onCancel: vi.fn(),
        onCopyLast: vi.fn(),
        onClosed,
      },
    });

    const fallbackPayload = samplePayload({
      state: "fallback_memory_only",
      expanded: true,
      hasLastDictation: true,
      blockedReason: "no_editable_target",
      noticeCode: "no_editable_target",
      noticeMessage:
        "No editable text field was detected. Copy your last dictation from memory.",
    });

    capsule.showInactive(fallbackPayload);
    const win = electronState.windows[0]!;
    const wc = win.webContents;

    // Initial load replays both language messages and fallback state.
    wc.emit("did-finish-load");
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
      resolvePageMessages(globalDictationCapsuleMessages, "zh-CN"),
    );
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      fallbackPayload,
    );

    // Reload starts -> readiness resets so intermediate updates do NOT fire into a reloading document.
    wc.send.mockClear();
    wc.emit("did-start-loading");
    const updatedFallback = samplePayload({
      ...fallbackPayload,
      elapsedMs: 14_000,
    });
    capsule.update(updatedFallback);
    capsule.setLanguage("en");
    expect(wc.send).not.toHaveBeenCalled();

    // Protocol handler serves freshly localized HTML on reload.
    const appHandler = electronState.protocolHandlers.get("app");
    const reloadedRes = (await appHandler!(
      new Request("app://global-dictation/"),
    )) as Response;
    const reloadedHtml = await reloadedRes.text();
    expect(reloadedHtml).toContain('<html lang="en"');

    // Second did-finish-load (after reload) deterministically replays BOTH current locale and latest fallback state.
    wc.emit("did-finish-load");
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
      resolvePageMessages(globalDictationCapsuleMessages, "en"),
    );
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      updatedFallback,
    );

    // A third reload via did-start-navigation + did-finish-load also replays expanded state changes cleanly.
    wc.send.mockClear();
    wc.emit("did-start-navigation", {}, "app://global-dictation/", false, true);
    capsule.setExpanded(false);
    expect(wc.send).not.toHaveBeenCalled();
    wc.emit("did-finish-load");
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
      resolvePageMessages(globalDictationCapsuleMessages, "en"),
    );
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      { ...updatedFallback, expanded: false },
    );

    // destroy() removes all reload/load listeners cleanly and does not trigger external onClosed.
    capsule.destroy();
    expect(wc.listenerCount("did-start-loading")).toBe(0);
    expect(wc.listenerCount("did-start-navigation")).toBe(0);
    expect(wc.listenerCount("did-finish-load")).toBe(0);
    expect(wc.listenerCount("render-process-gone")).toBe(0);
    expect(onClosed).not.toHaveBeenCalled();

    // External window close notifies onClosed once so Escape shortcut is released.
    const secondCapsule = new ElectronDictationCapsuleView({
      preloadPath: "/app/preload/capsule.cjs",
      platform: "darwin",
      callbacks: {
        onToggleExpand: vi.fn(),
        onCancel: vi.fn(),
        onCopyLast: vi.fn(),
        onClosed,
      },
    });
    secondCapsule.showInactive(fallbackPayload);
    const secondWin = electronState.windows[1]!;
    const secondWc = secondWin.webContents;
    secondWin.destroyed = true;
    secondWc.destroyed = true;
    secondWin.emit("closed");
    expect(onClosed).toHaveBeenCalledTimes(1);
    secondCapsule.destroy();
  });
});
