import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    readonly show = vi.fn(() => {
      if (this.destroyed) return;
      const wasVisible = this.visible;
      this.visible = true;
      if (!wasVisible) {
        this.emit("show");
      }
    });
    readonly showInactive = vi.fn(() => {
      if (this.destroyed) return;
      const wasVisible = this.visible;
      this.visible = true;
      if (!wasVisible) {
        this.emit("show");
      }
    });
    readonly hide = vi.fn(() => {
      if (this.destroyed) return;
      const wasVisible = this.visible;
      this.visible = false;
      if (wasVisible) {
        this.emit("hide");
      }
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

vi.mock("../airgap-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../airgap-guard.js")>();
  return {
    ...actual,
    attachAirgapSessionGuard: vi.fn(),
  };
});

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
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import { ElectronDictationCapsuleView } from "./capsule-host.js";
import {
  dictationCapsuleBounds,
  type GlobalDictationCapsulePayload,
} from "./capsule-window.js";
import {
  GlobalDictationController,
  type GlobalDictationEscapeHook,
} from "./controller.js";
import type { GlobalDictationFocusProbeResult } from "./platform-probes.js";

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

afterEach(() => {
  vi.useRealTimers();
});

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

    // destroy() removes all reload/load/visibility listeners cleanly and does not trigger external onClosed.
    capsule.destroy();
    expect(wc.listenerCount("did-start-loading")).toBe(0);
    expect(wc.listenerCount("did-start-navigation")).toBe(0);
    expect(wc.listenerCount("did-finish-load")).toBe(0);
    expect(wc.listenerCount("render-process-gone")).toBe(0);
    expect(win.listenerCount("show")).toBe(0);
    expect(win.listenerCount("hide")).toBe(0);
    expect(win.listenerCount("closed")).toBe(0);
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

describe("ElectronDictationCapsuleView + GlobalDictationController native visibility integration", () => {
  function createWiredIntegration(
    options: {
      readonly transcribeImpl?: (input: {
        readonly wav: Buffer;
        readonly partial: boolean;
        readonly signal: AbortSignal;
      }) => Promise<{
        readonly text: string;
        readonly transcriptionDestination: "local";
        readonly providerLabel: string;
      }>;
      readonly probeImpl?: (
        signal?: AbortSignal,
      ) => Promise<GlobalDictationFocusProbeResult>;
    } = {},
  ) {
    let activeEscapeCount = 0;
    let onEscapeCallback: (() => void) | undefined;
    const escapeHook: GlobalDictationEscapeHook = {
      register: vi.fn((cb) => {
        activeEscapeCount += 1;
        onEscapeCallback = cb;
      }),
      unregister: vi.fn(() => {
        activeEscapeCount -= 1;
        onEscapeCallback = undefined;
      }),
    };

    const captureCancelSpy = vi.fn();
    const captureStopSpy = vi.fn(async () => Buffer.from("RIFF_WAV"));
    const onVisibilityChangedSpy = vi.fn<(visible: boolean) => void>();
    const onClosedSpy = vi.fn<() => void>();

    const controllerRef: { current?: GlobalDictationController } = {};
    const capsuleView = new ElectronDictationCapsuleView({
      preloadPath: "/app/preload/capsule.cjs",
      platform: "darwin",
      callbacks: {
        onToggleExpand: () => {
          const currentController = controllerRef.current;
          if (!currentController) return;
          const current = currentController.getState();
          currentController.setPreviewExpanded(!current.previewExpanded);
        },
        onCancel: () => {
          void controllerRef.current?.cancelSession("user_escape");
        },
        onCopyLast: () => {
          void controllerRef.current?.copyLastDictation();
        },
        onVisibilityChanged: (visible) => {
          onVisibilityChangedSpy(visible);
          controllerRef.current?.handleCapsuleVisibilityChanged(visible);
        },
        onClosed: () => {
          onClosedSpy();
          controllerRef.current?.handleCapsuleClosed();
        },
      },
    });

    const controller = new GlobalDictationController({
      platform: "darwin",
      asrClient: {
        resolveRoute: vi.fn(async () => ({
          transcriptionDestination: "local" as const,
          providerLabel: "Local ASR",
        })),
        transcribe: vi.fn(
          options.transcribeImpl ??
            (async () => ({
              text: "dictated fallback sentence",
              transcriptionDestination: "local" as const,
              providerLabel: "Local ASR",
            })),
        ),
      },
      platformProbe: {
        platform: "darwin",
        secureInputProbeSupported: true,
        textInjectionSupported: true,
        probeFocusTarget: vi.fn(
          options.probeImpl ??
            (async () => ({
              status: "editable" as const,
              isSecureInput: false,
              appName: "Notes",
            })),
        ),
      },
      textInjector: {
        injectText: vi.fn(async () => ({
          ok: true as const,
          method: "paste_restore" as const,
        })),
      },
      clipboard: {
        readText: vi.fn(() => "original-clipboard"),
        writeText: vi.fn(),
      },
      audioCapture: {
        start: vi.fn(async () => ({
          stop: captureStopSpy,
          cancel: captureCancelSpy,
        })),
      },
      capsuleView,
      escapeHook,
      permissions: {
        permissions: {
          status: () => [
            {
              id: "screen_recording",
              state: "granted",
              relaunch_required: false,
            },
            {
              id: "accessibility",
              state: "granted",
              relaunch_required: false,
            },
            {
              id: "microphone",
              state: "granted",
              relaunch_required: false,
            },
          ],
          prompt: vi.fn(async () => []),
          openSettings: vi.fn(async () => []),
        },
        openExternal: vi.fn(async () => undefined),
        relaunch: vi.fn(),
      },
    });
    controllerRef.current = controller;

    const host = new ModuleHost([controller], {
      config: new ConfigStore(path.join(tempDirectory(), "config.json")),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      bus: new EventBus(),
    });

    return {
      controller,
      capsuleView,
      host,
      escapeHook,
      captureCancelSpy,
      onVisibilityChangedSpy,
      onClosedSpy,
      getActiveEscapeCount: () => activeEscapeCount,
      triggerEscape: () => {
        onEscapeCallback?.();
      },
    };
  }

  it("keeps listening alive across native hide/show, replays latest tick, supports expand and live ticks, and cancels cleanly on Escape", async () => {
    vi.useFakeTimers();
    const w = createWiredIntegration();
    await w.host.start();
    w.controller.updateSettings({ enabled: true, mode: "hands_free" });

    await w.controller.handleShortcutPress();
    expect(electronState.windows).toHaveLength(1);
    const win = electronState.windows[0]!;
    const wc = win.webContents;
    wc.emit("did-finish-load");

    expect(w.controller.getState().state).toBe("listening");
    expect(w.controller.getState().capsuleVisible).toBe(true);
    expect(w.capsuleView.isVisible()).toBe(true);
    expect(w.getActiveEscapeCount()).toBe(1);
    expect(w.onVisibilityChangedSpy).not.toHaveBeenCalled();

    // Native OS/space-switch hide without closing keeps active recording alive.
    wc.send.mockClear();
    win.hide();
    expect(w.onVisibilityChangedSpy).toHaveBeenCalledWith(false);
    expect(w.onClosedSpy).not.toHaveBeenCalled();
    expect(w.captureCancelSpy).not.toHaveBeenCalled();
    expect(w.controller.getState().state).toBe("listening");
    expect(w.controller.getState().capsuleVisible).toBe(false);
    expect(w.capsuleView.isVisible()).toBe(false);
    expect(w.getActiveEscapeCount()).toBe(1);

    // Advance one listening tick while natively hidden: timer advances without sending IPC.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.controller.getState().elapsedMs).toBe(1_000);
    expect(wc.send).not.toHaveBeenCalled();

    // Native show restores visibility and replays the latest listening payload.
    win.show();
    expect(w.onVisibilityChangedSpy).toHaveBeenCalledWith(true);
    expect(w.controller.getState().capsuleVisible).toBe(true);
    expect(w.capsuleView.isVisible()).toBe(true);
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      expect.objectContaining({
        state: "listening",
        elapsedMs: 1_000,
        expanded: false,
      }),
    );

    // Expanding after native hide -> tick -> show resizes bounds AND pushes expanded payload.
    win.setBounds.mockClear();
    wc.send.mockClear();
    electronState.ipcEmitter.emit(GLOBAL_DICTATION_CAPSULE_IPC.toggleExpand, {
      sender: wc,
      senderFrame: wc.mainFrame,
    });
    const expandedBounds = dictationCapsuleBounds(true, "darwin", {
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
    });
    expect(win.setBounds).toHaveBeenCalledWith(expandedBounds);
    expect(w.controller.getState().previewExpanded).toBe(true);
    expect(w.controller.getState().capsuleVisible).toBe(true);
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      expect.objectContaining({
        state: "listening",
        elapsedMs: 1_000,
        expanded: true,
      }),
    );

    // Subsequent live ticks continue pushing to the expanded capsule.
    wc.send.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      expect.objectContaining({
        state: "listening",
        elapsedMs: 2_000,
        expanded: true,
      }),
    );

    // Escape cancels listening cleanly and unregisters global Escape.
    w.triggerEscape();
    await vi.waitFor(() => {
      expect(w.controller.getState().state).toBe("idle");
    });
    expect(w.captureCancelSpy).toHaveBeenCalledTimes(1);
    expect(win.isVisible()).toBe(false);
    expect(w.capsuleView.isVisible()).toBe(false);
    expect(w.getActiveEscapeCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // A spurious native show while idle re-hides the window without leaking Escape.
    win.show();
    expect(win.isVisible()).toBe(false);
    expect(w.controller.getState().capsuleVisible).toBe(false);
    expect(w.getActiveEscapeCount()).toBe(0);

    await w.host.stop("quit");
  });

  it("unregisters Escape on native hide in fallback_memory_only, re-registers and expands on native show, and dismisses cleanly on Escape", async () => {
    const w = createWiredIntegration();
    await w.host.start();
    w.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
      autoInject: false,
    });

    await w.controller.handleShortcutPress();
    const win = electronState.windows[0]!;
    const wc = win.webContents;
    wc.emit("did-finish-load");
    await w.controller.handleShortcutRelease();

    expect(w.controller.getState().state).toBe("fallback_memory_only");
    expect(w.controller.getState().hasLastDictation).toBe(true);
    expect(w.controller.getState().capsuleVisible).toBe(true);
    expect(w.getActiveEscapeCount()).toBe(1);

    // Native hide without close immediately unregisters Escape while keeping RAM fallback intact.
    wc.send.mockClear();
    win.hide();
    expect(w.onVisibilityChangedSpy).toHaveBeenCalledWith(false);
    expect(w.onClosedSpy).not.toHaveBeenCalled();
    expect(w.controller.getState().state).toBe("fallback_memory_only");
    expect(w.controller.getState().capsuleVisible).toBe(false);
    expect(w.controller.getState().hasLastDictation).toBe(true);
    expect(w.getActiveEscapeCount()).toBe(0);

    // Pressing Escape while hidden does nothing and leaves hook unregistered.
    w.triggerEscape();
    expect(w.controller.getState().state).toBe("fallback_memory_only");
    expect(w.getActiveEscapeCount()).toBe(0);

    // Native show re-registers Escape and replays the latest fallback payload.
    win.show();
    expect(w.onVisibilityChangedSpy).toHaveBeenCalledWith(true);
    expect(w.controller.getState().capsuleVisible).toBe(true);
    expect(w.getActiveEscapeCount()).toBe(1);
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      expect.objectContaining({
        state: "fallback_memory_only",
        hasLastDictation: true,
        expanded: false,
      }),
    );

    // Expanding the re-shown fallback capsule updates bounds and renderer state.
    win.setBounds.mockClear();
    wc.send.mockClear();
    w.controller.setPreviewExpanded(true);
    expect(win.setBounds).toHaveBeenCalledWith(
      dictationCapsuleBounds(true, "darwin", {
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
      }),
    );
    expect(wc.send).toHaveBeenCalledWith(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      expect.objectContaining({
        state: "fallback_memory_only",
        hasLastDictation: true,
        expanded: true,
      }),
    );

    // Pressing Escape dismisses and hides the fallback capsule and unregisters Escape.
    w.triggerEscape();
    await vi.waitFor(() => {
      expect(w.controller.getState().state).toBe("idle");
    });
    expect(win.isVisible()).toBe(false);
    expect(w.capsuleView.isVisible()).toBe(false);
    expect(w.controller.getState().capsuleVisible).toBe(false);
    expect(w.controller.getState().hasLastDictation).toBe(true);
    expect(w.getActiveEscapeCount()).toBe(0);

    await w.host.stop("quit");
  });

  it("re-shows a natively hidden window on fallback entry and still aborts listening, transcribing, and injecting on explicit external closed", async () => {
    vi.useFakeTimers();

    // 1. Entering fallback_memory_only after native hide during listening calls win.showInactive() again.
    const wFallback = createWiredIntegration();
    await wFallback.host.start();
    wFallback.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
      autoInject: false,
    });
    await wFallback.controller.handleShortcutPress();
    const fallbackWin = electronState.windows[0]!;
    fallbackWin.hide();
    expect(fallbackWin.isVisible()).toBe(false);
    const showInactiveCallsBeforeFallback =
      fallbackWin.showInactive.mock.calls.length;
    await wFallback.controller.handleShortcutRelease();
    expect(fallbackWin.showInactive).toHaveBeenCalledTimes(
      showInactiveCallsBeforeFallback + 1,
    );
    expect(fallbackWin.isVisible()).toBe(true);
    expect(wFallback.controller.getState().state).toBe("fallback_memory_only");
    expect(wFallback.controller.getState().capsuleVisible).toBe(true);
    expect(wFallback.getActiveEscapeCount()).toBe(1);
    await wFallback.host.stop("quit");

    // 2. Explicit external closed (even after native hide) aborts listening cleanly.
    const wListen = createWiredIntegration();
    await wListen.host.start();
    wListen.controller.updateSettings({ enabled: true, mode: "hands_free" });
    await wListen.controller.handleShortcutPress();
    const listenWin = electronState.windows.at(-1)!;
    listenWin.hide();
    expect(wListen.controller.getState().state).toBe("listening");
    listenWin.destroyed = true;
    listenWin.emit("closed");
    expect(wListen.captureCancelSpy).toHaveBeenCalledTimes(1);
    expect(wListen.controller.getState().state).toBe("idle");
    expect(wListen.getActiveEscapeCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await wListen.host.stop("quit");

    // 3. Explicit external closed during transcribing aborts ASR and unregisters Escape.
    let transcribeSignal: AbortSignal | undefined;
    let resolveTranscribe!: (value: {
      readonly text: string;
      readonly transcriptionDestination: "local";
      readonly providerLabel: string;
    }) => void;
    const wTranscribe = createWiredIntegration({
      transcribeImpl: ({ signal }) =>
        new Promise((resolve) => {
          transcribeSignal = signal;
          resolveTranscribe = resolve;
        }),
    });
    await wTranscribe.host.start();
    wTranscribe.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
    });
    await wTranscribe.controller.handleShortcutPress();
    const transcribeWin = electronState.windows.at(-1)!;
    const transcribeRelease = wTranscribe.controller.handleShortcutRelease();
    await Promise.resolve();
    await Promise.resolve();
    expect(wTranscribe.controller.getState().state).toBe("transcribing");

    transcribeWin.destroyed = true;
    transcribeWin.emit("closed");
    expect(transcribeSignal?.aborted).toBe(true);
    expect(wTranscribe.controller.getState().state).toBe("idle");
    expect(wTranscribe.getActiveEscapeCount()).toBe(0);

    resolveTranscribe({
      text: "discarded",
      transcriptionDestination: "local",
      providerLabel: "Local ASR",
    });
    const transcribeOutcome = await transcribeRelease;
    expect(transcribeOutcome.ok).toBe(false);
    await wTranscribe.host.stop("quit");

    // 4. Explicit external closed during injecting aborts focus probe and unregisters Escape.
    let probeSignal: AbortSignal | undefined;
    let resolveProbe!: (value: GlobalDictationFocusProbeResult) => void;
    const wInject = createWiredIntegration({
      probeImpl: (signal) =>
        new Promise((resolve) => {
          probeSignal = signal;
          resolveProbe = resolve;
        }),
    });
    await wInject.host.start();
    wInject.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });
    await wInject.controller.handleShortcutPress();
    const injectWin = electronState.windows.at(-1)!;
    const injectRelease = wInject.controller.handleShortcutRelease();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(wInject.controller.getState().state).toBe("injecting");

    injectWin.destroyed = true;
    injectWin.emit("closed");
    expect(probeSignal?.aborted).toBe(true);
    expect(wInject.controller.getState().state).toBe("idle");
    expect(wInject.getActiveEscapeCount()).toBe(0);

    resolveProbe({
      status: "editable",
      isSecureInput: false,
      appName: "Notes",
    });
    const injectOutcome = await injectRelease;
    expect(injectOutcome.ok).toBe(false);
    await wInject.host.stop("quit");
  });
});
