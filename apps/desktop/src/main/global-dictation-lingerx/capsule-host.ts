// Thin Electron BrowserWindow adapter for the Global Dictation non-activating
// bottom-center floating preview capsule (`app://global-dictation/`).

import {
  BrowserWindow,
  ipcMain,
  screen,
  session,
  type IpcMainEvent,
  type RenderProcessGoneDetails,
} from "electron";

import {
  SOURCE_LANGUAGE,
  translator,
  type Language,
} from "../../i18n/language.js";
import { localizePage, resolvePageMessages } from "../../i18n/page.js";
import { GLOBAL_DICTATION_CAPSULE_IPC } from "../../shared/global-dictation-api.js";
import capsuleHtml from "../../shell/global-dictation-capsule-lingerx.html";
import { globalDictationCapsuleMessages } from "../../shell/global-dictation-capsule-lingerx.messages.js";
import messagesHtml from "../../shell/messages.html";
import { attachAirgapSessionGuard } from "../airgap-guard.js";
import { markTransientOverlayWindow } from "../dock-visibility-lingerx.js";
import { headlessDisplay } from "../headless.js";
import type { Logger } from "../log.js";
import type { VoiceWindowArea, VoiceWindowPlatform } from "../voice-window.js";
import {
  dictationCapsuleBounds,
  dictationCapsuleLevel,
  dictationCapsuleWindowOptions,
  type GlobalDictationCapsulePayload,
  type GlobalDictationCapsuleView,
} from "./capsule-window.js";

export const GLOBAL_DICTATION_CAPSULE_URL = "app://global-dictation/";
export const GLOBAL_DICTATION_CAPSULE_PARTITION = "linger-global-dictation";

export interface ElectronDictationCapsuleCallbacks {
  readonly onToggleExpand: () => void;
  readonly onCancel: () => void;
  readonly onCopyLast: () => void;
}

export interface ElectronDictationCapsuleOptions {
  readonly preloadPath: string;
  readonly platform?: VoiceWindowPlatform;
  readonly initialLanguage?: Language;
  readonly callbacks: ElectronDictationCapsuleCallbacks;
  readonly log?: Logger;
}

export class ElectronDictationCapsuleView implements GlobalDictationCapsuleView {
  readonly #preloadPath: string;
  readonly #platform: VoiceWindowPlatform;
  readonly #callbacks: ElectronDictationCapsuleCallbacks;
  readonly #log?: Logger;

  #window: BrowserWindow | null = null;
  #detachWindowListeners: (() => void) | null = null;
  #visible = false;
  #expanded = false;
  #ready = false;
  #language: Language;
  #loadedLanguage: Language;
  #pendingPayload: GlobalDictationCapsulePayload | null = null;
  #protocolRegistered = false;
  #ipcBound = false;
  #screenBound = false;
  #destroyed = false;

  readonly #onToggleExpand = (event: IpcMainEvent): void => {
    if (!this.#isCapsuleSender(event)) return;
    this.#callbacks.onToggleExpand();
  };
  readonly #onCancel = (event: IpcMainEvent): void => {
    if (!this.#isCapsuleSender(event)) return;
    this.#callbacks.onCancel();
  };
  readonly #onCopyLast = (event: IpcMainEvent): void => {
    if (!this.#isCapsuleSender(event)) return;
    this.#callbacks.onCopyLast();
  };
  readonly #onDisplayChange = (): void => {
    this.#reposition();
  };

  constructor(options: ElectronDictationCapsuleOptions) {
    this.#preloadPath = options.preloadPath;
    this.#platform = options.platform ?? process.platform;
    this.#language = options.initialLanguage ?? SOURCE_LANGUAGE;
    this.#loadedLanguage = this.#language;
    this.#callbacks = options.callbacks;
    this.#log = options.log;
  }

  showInactive(payload: GlobalDictationCapsulePayload): void {
    if (this.#destroyed || headlessDisplay()) return;
    this.#expanded = payload.expanded;
    this.#pendingPayload = payload;
    const win = this.#ensureWindow();
    if (!win) return;
    this.#reposition();
    win.setAlwaysOnTop(true, dictationCapsuleLevel(this.#platform));
    if (!this.#visible) {
      win.showInactive();
      this.#visible = true;
    }
    this.#sendPayload(payload);
  }

  update(payload: GlobalDictationCapsulePayload): void {
    if (this.#destroyed || !this.#window || this.#window.isDestroyed()) return;
    const expandedChanged = this.#expanded !== payload.expanded;
    this.#expanded = payload.expanded;
    this.#pendingPayload = payload;
    if (expandedChanged) {
      this.#reposition();
    }
    this.#sendPayload(payload);
  }

  setExpanded(expanded: boolean): void {
    this.#expanded = expanded;
    this.#reposition();
  }

  setLanguage(language: Language): void {
    if (this.#destroyed) return;
    this.#language = language;
    if (!this.#window || this.#window.isDestroyed()) return;
    this.#window.setTitle(
      translator(language)(globalDictationCapsuleMessages.pageTitle),
    );
    if (!this.#ready) return;
    this.#loadedLanguage = language;
    this.#window.webContents.send(
      GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
      resolvePageMessages(globalDictationCapsuleMessages, language),
    );
  }

  hide(): void {
    this.#visible = false;
    this.#pendingPayload = null;
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.hide();
    }
  }

  isVisible(): boolean {
    return (
      this.#visible &&
      this.#window !== null &&
      !this.#window.isDestroyed() &&
      this.#window.isVisible()
    );
  }

  destroy(): void {
    this.#destroyed = true;
    this.#visible = false;
    this.#ready = false;
    this.#pendingPayload = null;
    this.#unbindIpc();
    this.#unbindScreen();
    this.#detachWindowListeners?.();
    this.#detachWindowListeners = null;
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.destroy();
    }
    this.#window = null;
    if (this.#protocolRegistered) {
      this.#protocolRegistered = false;
      try {
        const part = session.fromPartition(GLOBAL_DICTATION_CAPSULE_PARTITION, {
          cache: false,
        });
        part.protocol.unhandle("app");
      } catch {
        // Ignore teardown errors if Electron app already exited.
      }
    }
  }

  #isCapsuleSender(event: IpcMainEvent): boolean {
    if (!this.#window || this.#window.isDestroyed()) return false;
    const wc = this.#window.webContents;
    if (event.sender !== wc || event.senderFrame !== wc.mainFrame) {
      return false;
    }
    const url = typeof wc.getURL === "function" ? wc.getURL() : "";
    return url.startsWith(GLOBAL_DICTATION_CAPSULE_URL);
  }

  #activeWorkArea(): VoiceWindowArea {
    try {
      const point = screen.getCursorScreenPoint();
      return screen.getDisplayNearestPoint(point).workArea;
    } catch {
      return screen.getPrimaryDisplay().workArea;
    }
  }

  #ensureSessionProtocol(): void {
    if (this.#protocolRegistered) return;
    const part = session.fromPartition(GLOBAL_DICTATION_CAPSULE_PARTITION, {
      cache: false,
    });
    attachAirgapSessionGuard(part);
    part.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    part.setPermissionCheckHandler(() => false);
    part.protocol.handle("app", (request) => {
      try {
        const parsed = new URL(request.url);
        if (parsed.hostname !== "global-dictation") {
          return new Response("Not found", { status: 404 });
        }
        const language = this.#language;
        this.#loadedLanguage = language;
        const localizedHtml = localizePage(
          capsuleHtml,
          messagesHtml,
          globalDictationCapsuleMessages,
          language,
        );
        return new Response(localizedHtml, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
          },
        });
      } catch {
        return new Response("Bad request", { status: 400 });
      }
    });
    this.#protocolRegistered = true;
  }

  #ensureWindow(): BrowserWindow | null {
    if (this.#window && !this.#window.isDestroyed()) {
      return this.#window;
    }
    this.#ensureSessionProtocol();
    this.#bindIpc();
    this.#bindScreen();

    const workArea = this.#activeWorkArea();
    const opts = dictationCapsuleWindowOptions(
      this.#platform,
      this.#preloadPath,
      GLOBAL_DICTATION_CAPSULE_PARTITION,
      workArea,
      undefined,
      translator(this.#language)(globalDictationCapsuleMessages.pageTitle),
    );
    const win = new BrowserWindow(opts);
    markTransientOverlayWindow(win);
    win.setAlwaysOnTop(true, dictationCapsuleLevel(this.#platform));
    if (this.#platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    win.setMenuBarVisibility(false);

    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const preventNavigation = (event: Electron.Event): void =>
      event.preventDefault();
    const onDidFinishLoad = (): void => {
      if (
        this.#destroyed ||
        this.#window !== win ||
        win.isDestroyed() ||
        wc.isDestroyed()
      ) {
        return;
      }
      this.#ready = true;
      if (this.#language !== this.#loadedLanguage) {
        this.#loadedLanguage = this.#language;
        win.setTitle(
          translator(this.#language)(globalDictationCapsuleMessages.pageTitle),
        );
        wc.send(
          GLOBAL_DICTATION_CAPSULE_IPC.languageChanged,
          resolvePageMessages(globalDictationCapsuleMessages, this.#language),
        );
      }
      if (this.#pendingPayload) {
        wc.send(GLOBAL_DICTATION_CAPSULE_IPC.stateEvent, this.#pendingPayload);
      }
    };
    const detachListeners = (): void => {
      if (this.#detachWindowListeners === detachListeners) {
        this.#detachWindowListeners = null;
      }
      if (!wc.isDestroyed()) {
        wc.removeListener("will-navigate", preventNavigation);
        wc.removeListener("will-attach-webview", preventNavigation);
        wc.removeListener("did-finish-load", onDidFinishLoad);
        wc.removeListener("render-process-gone", onRenderProcessGone);
      }
      if (!win.isDestroyed()) {
        win.removeListener("closed", onClosed);
      }
    };
    const onRenderProcessGone = (
      _event: Electron.Event,
      details?: RenderProcessGoneDetails,
    ): void => {
      if (this.#destroyed || this.#window !== win) return;
      this.#log?.warn("global_dictation.capsule_render_process_gone", {
        reason: details?.reason ?? "unknown",
        ...(typeof details?.exitCode === "number"
          ? { exit_code: details.exitCode }
          : {}),
      });
      detachListeners();
      this.#window = null;
      this.#visible = false;
      this.#ready = false;
      this.#pendingPayload = null;
      if (!win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          // Ignore teardown errors on an already failing BrowserWindow.
        }
      }
    };
    const onClosed = (): void => {
      detachListeners();
      if (this.#window === win) {
        this.#window = null;
        this.#visible = false;
        this.#ready = false;
        this.#pendingPayload = null;
      }
    };

    wc.on("will-navigate", preventNavigation);
    wc.on("will-attach-webview", preventNavigation);
    wc.once("did-finish-load", onDidFinishLoad);
    wc.on("render-process-gone", onRenderProcessGone);
    win.once("closed", onClosed);
    this.#detachWindowListeners = detachListeners;

    this.#window = win;
    void win.loadURL(GLOBAL_DICTATION_CAPSULE_URL).catch(() => undefined);
    return win;
  }

  #reposition(): void {
    if (!this.#window || this.#window.isDestroyed()) return;
    const workArea = this.#activeWorkArea();
    const bounds = dictationCapsuleBounds(
      this.#expanded,
      this.#platform,
      workArea,
    );
    this.#window.setBounds(bounds);
  }

  #sendPayload(payload: GlobalDictationCapsulePayload): void {
    if (!this.#ready || !this.#window || this.#window.isDestroyed()) return;
    this.#window.webContents.send(
      GLOBAL_DICTATION_CAPSULE_IPC.stateEvent,
      payload,
    );
  }

  #bindIpc(): void {
    if (this.#ipcBound) return;
    ipcMain.on(GLOBAL_DICTATION_CAPSULE_IPC.toggleExpand, this.#onToggleExpand);
    ipcMain.on(GLOBAL_DICTATION_CAPSULE_IPC.cancel, this.#onCancel);
    ipcMain.on(GLOBAL_DICTATION_CAPSULE_IPC.copyLast, this.#onCopyLast);
    this.#ipcBound = true;
  }

  #unbindIpc(): void {
    if (!this.#ipcBound) return;
    ipcMain.off(
      GLOBAL_DICTATION_CAPSULE_IPC.toggleExpand,
      this.#onToggleExpand,
    );
    ipcMain.off(GLOBAL_DICTATION_CAPSULE_IPC.cancel, this.#onCancel);
    ipcMain.off(GLOBAL_DICTATION_CAPSULE_IPC.copyLast, this.#onCopyLast);
    this.#ipcBound = false;
  }

  #bindScreen(): void {
    if (this.#screenBound) return;
    screen.on("display-added", this.#onDisplayChange);
    screen.on("display-removed", this.#onDisplayChange);
    screen.on("display-metrics-changed", this.#onDisplayChange);
    this.#screenBound = true;
  }

  #unbindScreen(): void {
    if (!this.#screenBound) return;
    screen.off("display-added", this.#onDisplayChange);
    screen.off("display-removed", this.#onDisplayChange);
    screen.off("display-metrics-changed", this.#onDisplayChange);
    this.#screenBound = false;
  }
}
