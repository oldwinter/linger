import { randomUUID } from "node:crypto";

import {
  BrowserWindow, nativeTheme, screen, session,
  type Display, type IpcMainEvent, type IpcMainInvokeEvent, type Session, type WebContents,
} from "electron";

import {
  DEFAULT_POINT_CHAT_SETTINGS, POINT_CHAT_DEFAULT_SHORTCUT, POINT_CHAT_IPC,
  type PointChatAgentOption, type PointChatBounds, type PointChatCaptureMode,
  type PointChatCardState, type PointChatHoverPayload, type PointChatOverlayState,
  type PointChatPlatform, type PointChatSettings, type PointChatSettingsPatch,
  type PointChatSettingsState, type PointChatStage, type PointChatTargetCapture,
  type PointChatTurnMessage,
} from "../../shared/point-chat.js";
import { attachAirgapSessionGuard, isDesktopAirgapEnabled } from "../airgap-guard.js";
import { isValidGlobalAccelerator } from "../global-shortcut.js";
import { headlessDisplay } from "../headless.js";
import type { LanguageModule } from "../language.js";
import type { Module, ModuleContext } from "../modules.js";
import { shellGeistFontResponse } from "../shell-font.js";
import { currentShellColors, onShellThemeChange } from "../shell-theme.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import type { WindowManagerModule } from "../window-manager.js";
import {
  buildOptimisticTurnMessage,
  buildPointChatEnvelope,
  buildTargetCaptureRecord,
  sanitizePointChatCapture,
  type SanitizedPointChatCaptureFields,
} from "./context-envelope.js";
import {
  FALLBACK_POINT_CHAT_WORK_AREA, POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_WIDTH, POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_WIDTH, POINT_CHAT_MAX_DISPLAYS,
  buildPointCardWindowOptions, buildPointOverlayWindowOptions,
  computeAnchoredCardBounds, computeMorphedCardBounds, normalizePointChatPlatform,
  pointChatCardShadowInset, pointChatCardSurface, pointChatCardUsesTransparency,
  selectTargetDisplay, type PointChatAnchorPlacement,
} from "./geometry.js";
import {
  POINT_CHAT_CARD_URL, POINT_CHAT_OVERLAY_URL,
  registerPointChatWindowIpc, type PointChatDesktopHost,
} from "./ipc.js";
import {
  loadPointNativeBridge, type NativePointHit, type PointNativeBridge,
} from "./native-bridge-types.js";
import {
  AppIconCache, captureScreenRegion, type CroppedScreenshot, type ScreenCropDeps,
} from "./screen-crop.js";
import {
  PointChatService, type PointChatActiveRunInfo, type PointChatWatchSnapshot,
} from "./service.js";
import { getCardHtml, getOverlayHtml, resolvePointChatLocalePayload } from "./shell-assets.js";

export const POINT_CHAT_PARTITION = "linger-point-chat";
const QUICK_PANEL_URL_PREFIX = "app://quick-note/";
const CAPTURE_HIDE_DELAY_MS = 18;
const POINT_CHAT_CSP =
  "default-src 'none'; font-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'";

type DisplaySummary = Pick<Display, "id" | "bounds" | "workArea" | "scaleFactor">;

interface OverlayEntry {
  readonly displayId: string;
  readonly displayBounds: PointChatBounds;
  readonly workArea: PointChatBounds;
  readonly scaleFactor: number;
  readonly window: BrowserWindow;
  state: PointChatOverlayState;
}

interface PermissionSnapshot {
  readonly accessibilityGranted: boolean;
  readonly screenRecordingGranted: boolean;
  readonly screenRecordingRelaunchRequired: boolean;
}

export interface PointChatControllerOptions {
  readonly overlayPreload: string;
  readonly cardPreload: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly permissions?: DesktopPermissionHost;
  readonly platform?: NodeJS.Platform;
  readonly fetcher?: typeof fetch;
  readonly nativeBridge?: PointNativeBridge;
  readonly service?: PointChatService;
  readonly screenCropDeps?: ScreenCropDeps;
  readonly iconCache?: AppIconCache;
  readonly captureHideDelayMs?: number;
  readonly isAirgapEnabled?: () => boolean;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly openInMainWindow?: (roomId: string) => void;
  readonly showMainWindowForSignIn?: () => void;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function currentThemeKind(): "light" | "dark" {
  return nativeTheme?.shouldUseDarkColors ? "dark" : "light";
}

function hardenPanelWebContents(win: BrowserWindow): void {
  const contents = win.webContents;
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

function configurePanelLayer(
  win: BrowserWindow,
  platform: PointChatPlatform,
  macLevel: "floating" | "screen-saver",
): void {
  if (platform === "darwin") {
    win.setVisibleOnAllWorkspaces?.(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    win.setAlwaysOnTop?.(true, macLevel);
  } else {
    win.setMenuBarVisibility?.(false);
    win.setAlwaysOnTop?.(true, "pop-up-menu");
  }
}

function pickTargetDisplay(
  bounds: PointChatBounds,
  displays: readonly DisplaySummary[],
): DisplaySummary {
  const matched = selectTargetDisplay(bounds, displays);
  if (matched) return matched;
  return {
    id: 0,
    bounds: FALLBACK_POINT_CHAT_WORK_AREA,
    workArea: FALLBACK_POINT_CHAT_WORK_AREA,
    scaleFactor: 1,
  };
}

export class PointChatController implements Module, PointChatDesktopHost {
  readonly name = "PointChat";
  readonly dependsOn = ["Config", "Language"];
  readonly startAfter = ["AirgapController", "WindowManager", "QuickNote"];

  readonly #options: PointChatControllerOptions;
  readonly #platform: PointChatPlatform;
  readonly #captureHideDelayMs: number;
  readonly #iconCache: AppIconCache;
  readonly #now: () => number;
  readonly #uuid: () => string;

  #ctx: ModuleContext | undefined;
  #service: PointChatService | undefined;
  #nativeBridge: PointNativeBridge | undefined;
  #stopping = false;
  #moduleSuspended = false;
  #stage: PointChatStage = "idle";

  readonly #overlays = new Map<string, OverlayEntry>();
  #cardWindow: BrowserWindow | undefined;
  #cardAnchorPlacement: PointChatAnchorPlacement = "below";
  #cardWorkArea: PointChatBounds = FALLBACK_POINT_CHAT_WORK_AREA;

  #connected = false;
  #signedIn = false;
  #agents: readonly PointChatAgentOption[] = [];
  #selectedAgentActorId = DEFAULT_POINT_CHAT_SETTINGS.defaultAgentActorId;
  #includeScreenshot = DEFAULT_POINT_CHAT_SETTINGS.includeScreenshot;
  #includeSurrounding = DEFAULT_POINT_CHAT_SETTINGS.includeSurroundingContext;
  #capture: PointChatTargetCapture | null = null;
  #pendingScreenshot: CroppedScreenshot | null = null;
  #pendingTurnCapture = false;
  #sideChatId: string | null = null;
  #parentRoomId: string | null = null;
  #messages: readonly PointChatTurnMessage[] = [];
  #activeRun: PointChatActiveRunInfo | null = null;
  #error: { readonly code: string; readonly message: string } | null = null;
  #watchAbort: AbortController | undefined;
  #shortcutRegistered = false;
  #shortcutError: string | undefined;

  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: PointChatControllerOptions) {
    this.#options = options;
    this.#platform = normalizePointChatPlatform(
      options.platform ?? process.platform,
    );
    this.#captureHideDelayMs =
      options.captureHideDelayMs ?? CAPTURE_HIDE_DELAY_MS;
    this.#iconCache = options.iconCache ?? new AppIconCache();
    this.#now = options.now ?? (() => Date.now());
    this.#uuid = options.uuid ?? (() => randomUUID());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#moduleSuspended = Boolean(
      ctx.config.get().coreModules?.disabledIds?.includes("quick-capture"),
    );

    const saved = this.#readSettings();
    this.#includeScreenshot = saved.includeScreenshot;
    this.#includeSurrounding = saved.includeSurroundingContext;
    this.#selectedAgentActorId = saved.defaultAgentActorId;

    this.#service =
      this.#options.service ??
      new PointChatService({
        resolveConfig: () => {
          const cfg = ctx.config.get();
          return {
            ...(cfg.serverUrl ? { serverUrl: cfg.serverUrl } : {}),
            ...(cfg.tenantId ? { tenantId: cfg.tenantId } : {}),
          };
        },
        sessionCookie: this.#options.sessionCookie,
        isAirgapEnabled: () => this.#isAirgapEnabled(),
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        log: ctx.log,
        now: this.#now,
        uuid: this.#uuid,
      });

    this.#nativeBridge =
      this.#options.nativeBridge ??
      (await loadPointNativeBridge({ log: ctx.log, excludePid: process.pid }));

    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    this.#installPermissionHandlers(pages);

    const unregisterIpc = registerPointChatWindowIpc({
      isOverlaySender: (event) => this.#isOverlaySender(event),
      isCardSender: (event) => this.#isCardSender(event),
      getOverlayStateForSender: (event) =>
        this.#overlayEntryBySender(event.sender)?.state ?? null,
      hoverAt: (input) => this.#handleHoverAt(input),
      adjustScope: (input) => this.#handleAdjustScope(input),
      commitElement: (input) => this.#handleCommitElement(input),
      commitRegion: (input) => this.#handleCommitRegion(input),
      openPermission: (kind) => this.#openPermission(kind),
      cancel: () => this.cancelSession(),
      getCardState: () => this.getCardState(),
      selectAgent: (actorId) => this.#handleSelectAgent(actorId),
      toggleOption: (patch) => this.#handleToggleOption(patch),
      submit: (input) => this.#handleSubmit(input),
      cancelRun: () => this.#handleCancelRun(),
      repoint: () => this.#handleRepoint(),
      openInMain: () => this.#handleOpenInMain(),
      signIn: () => this.#handleSignIn(),
      transcribeWav: (input) => this.#handleTranscribeWav(input),
      resizeCard: (size) => this.#handleResizeCard(size),
      close: () => this.cancelSession(),
    });

    this.#unsubscribe.push(
      unregisterIpc,
      () => pages.protocol.unhandle("app"),
      () => pages.setPermissionCheckHandler?.(null),
      () => pages.setPermissionRequestHandler?.(null),
      onShellThemeChange((colors) => {
        if (
          this.#cardWindow &&
          !this.#cardWindow.isDestroyed() &&
          !pointChatCardUsesTransparency(this.#platform)
        ) {
          this.#cardWindow.setBackgroundColor(colors.content);
        }
        this.#broadcastOverlayStates();
        this.#pushCardState();
      }),
      ctx.bus.on("language.changed", () => {
        const payload = resolvePointChatLocalePayload(
          ctx.get<LanguageModule>("Language").current(),
        );
        for (const entry of this.#overlays.values()) {
          if (!entry.window.isDestroyed()) {
            entry.window.webContents.send(
              POINT_CHAT_IPC.overlayLanguageChanged,
              payload,
            );
          }
        }
        if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
          this.#cardWindow.webContents.send(
            POINT_CHAT_IPC.cardLanguageChanged,
            payload,
          );
        }
      }),
      ctx.bus.on("airgap.changed", () => {
        this.#service?.invalidateCache();
        if (this.#stage !== "idle") void this.#refreshAgents(true);
      }),
      ctx.bus.on("server.changed", () => this.#service?.invalidateCache()),
      ctx.bus.on("quick-panel.shown", () => {
        if (this.#stage === "picking") this.cancelSession();
      }),
    );
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.cancelSession();
    for (const off of this.#unsubscribe.splice(0)) off();
    await Promise.resolve(this.#nativeBridge?.dispose?.()).catch(
      () => undefined,
    );
    this.#nativeBridge = undefined;
    this.#iconCache.clear();
  }

  setModuleSuspended(suspended: boolean): void {
    if (this.#moduleSuspended === suspended) return;
    this.#moduleSuspended = suspended;
    if (suspended) this.cancelSession();
    this.#ctx?.bus.emit("point-chat.state-changed");
  }

  isActive(): boolean {
    return this.#stage !== "idle";
  }

  isWindowAlive(): boolean {
    return (
      this.#overlays.size > 0 ||
      Boolean(this.#cardWindow && !this.#cardWindow.isDestroyed())
    );
  }

  setShortcutRegistrationStatus(registered: boolean, error?: string): void {
    this.#shortcutRegistered = registered;
    this.#shortcutError = error;
  }

  getSettings(): PointChatSettingsState {
    return {
      settings: this.#readSettings(),
      shortcutRegistered: this.#shortcutRegistered,
      ...(this.#shortcutError ? { shortcutError: this.#shortcutError } : {}),
      coreModuleSuspended: this.#moduleSuspended,
    };
  }

  updateSettings(patch: PointChatSettingsPatch): PointChatSettingsState {
    const prev = this.#readSettings();
    let nextShortcut = prev.shortcut;
    if (patch.shortcut !== undefined) {
      const trimmed = patch.shortcut.trim();
      if (!isValidGlobalAccelerator(trimmed)) {
        throw new Error("Invalid Point & Chat shortcut accelerator");
      }
      nextShortcut = trimmed;
    }
    const next: PointChatSettings = {
      enabled: patch.enabled ?? prev.enabled,
      shortcut: nextShortcut,
      includeScreenshot: patch.includeScreenshot ?? prev.includeScreenshot,
      includeSurroundingContext:
        patch.includeSurroundingContext ?? prev.includeSurroundingContext,
      defaultAgentActorId:
        patch.defaultAgentActorId ?? prev.defaultAgentActorId,
    };
    this.#includeScreenshot = next.includeScreenshot;
    this.#includeSurrounding = next.includeSurroundingContext;
    if (this.#stage === "idle" || this.#stage === "picking") {
      this.#selectedAgentActorId = next.defaultAgentActorId;
    }
    this.#ctx?.config.update({ pointChat: next });
    this.#syncGlobalShortcutFromSettings();
    this.#ctx?.bus.emit("point-chat.state-changed");
    this.#ctx?.bus.emit("shortcuts.changed");
    return this.getSettings();
  }

  toggle(): void {
    if (this.#stage !== "idle") {
      this.cancelSession();
      return;
    }
    void this.startSession();
  }

  async startSession(): Promise<{
    readonly ok: boolean;
    readonly error?: string;
  }> {
    if (!this.#ctx || this.#stopping) {
      return { ok: false, error: "Point & Chat is not ready." };
    }
    if (this.#moduleSuspended) {
      return {
        ok: false,
        error: "Quick Capture is disabled in Settings > Modules.",
      };
    }
    if (headlessDisplay()) {
      return { ok: false, error: "No display available." };
    }

    this.#hideQuickPanelIfVisible();
    this.#stopWatching();
    this.#destroyCardWindow();
    this.#destroyAllOverlays();

    const saved = this.#readSettings();
    this.#includeScreenshot = saved.includeScreenshot;
    this.#includeSurrounding = saved.includeSurroundingContext;
    this.#selectedAgentActorId = saved.defaultAgentActorId;
    this.#resetTransientSessionState("picking");

    this.#openPickingOverlays();
    void this.#refreshAgents(false);
    this.#ctx.bus.emit("point-chat.state-changed");
    return { ok: true };
  }

  cancelSession(): void {
    this.#stopWatching();
    this.#destroyAllOverlays();
    this.#destroyCardWindow();
    this.#resetTransientSessionState("idle");
    this.#ctx?.bus.emit("point-chat.state-changed");
  }

  getCardState(): PointChatCardState {
    const perms = this.#probePermissions();
    const isTextOnly = this.#selectedAgent()?.supportsVision === false;
    const capture = this.#capture
      ? isTextOnly
        ? {
            ...this.#capture,
            screenshotDataUrl: undefined,
            screenshotByteLength: undefined,
            screenshotUnavailableReason: "text_only_model" as const,
          }
        : this.#capture
      : null;

    return {
      stage: this.#stage,
      theme: currentThemeKind(),
      platform: this.#platform,
      surface: pointChatCardSurface(this.#platform),
      shadowInset: pointChatCardShadowInset(this.#platform),
      connected: this.#connected,
      signedIn: this.#signedIn,
      airgapEnabled: this.#isAirgapEnabled(),
      accessibilityGranted: perms.accessibilityGranted,
      screenRecordingGranted: perms.screenRecordingGranted,
      screenRecordingRelaunchRequired: perms.screenRecordingRelaunchRequired,
      voiceAvailable: this.#connected && this.#signedIn,
      capture,
      includeScreenshot: isTextOnly ? false : this.#includeScreenshot,
      includeSurrounding: this.#includeSurrounding,
      agents: this.#agents,
      selectedAgentActorId: this.#selectedAgentActorId,
      sideChatId: this.#sideChatId,
      messages: this.#messages,
      activeRun: this.#activeRun,
      error: this.#error,
    };
  }

  #resetTransientSessionState(stage: PointChatStage): void {
    this.#stage = stage;
    this.#capture = null;
    this.#pendingScreenshot = null;
    this.#pendingTurnCapture = false;
    this.#sideChatId = null;
    this.#parentRoomId = null;
    this.#messages = [];
    this.#activeRun = null;
    this.#error = null;
  }

  #readSettings(): PointChatSettings {
    const s = this.#ctx?.config.get().pointChat;
    const d = DEFAULT_POINT_CHAT_SETTINGS;
    return {
      enabled: s?.enabled ?? d.enabled,
      shortcut: s?.shortcut ?? POINT_CHAT_DEFAULT_SHORTCUT,
      includeScreenshot: s?.includeScreenshot ?? d.includeScreenshot,
      includeSurroundingContext:
        s?.includeSurroundingContext ?? d.includeSurroundingContext,
      defaultAgentActorId: s?.defaultAgentActorId ?? d.defaultAgentActorId,
    };
  }

  #isAirgapEnabled(): boolean {
    return this.#options.isAirgapEnabled?.() ?? isDesktopAirgapEnabled();
  }

  #probePermissions(): PermissionSnapshot {
    if (this.#platform !== "darwin") {
      return {
        accessibilityGranted: true,
        screenRecordingGranted: true,
        screenRecordingRelaunchRequired: false,
      };
    }
    const entries = this.#options.permissions?.permissions.status() ?? [];
    const ax = entries.find((e) => e.id === "accessibility");
    const sr = entries.find((e) => e.id === "screen_recording");
    return {
      accessibilityGranted: ax?.state === "granted",
      screenRecordingGranted: sr?.state === "granted",
      screenRecordingRelaunchRequired: sr?.relaunch_required ?? false,
    };
  }

  async #openPermission(
    kind: "accessibility" | "screen_recording" | "microphone",
  ): Promise<void> {
    if (this.#platform !== "darwin") return;
    const host = this.#options.permissions?.permissions;
    if (!host) return;
    if (kind === "accessibility") {
      await host.prompt("accessibility");
      await host.openSettings("accessibility");
    } else if (kind === "screen_recording") {
      await host.openSettings("screen_recording");
    } else {
      await host.prompt("microphone");
    }
    this.#broadcastOverlayStates();
    this.#pushCardState();
  }

  #hideQuickPanelIfVisible(): void {
    try {
      const quickNote = this.#ctx?.get<Module & { hide?: () => void }>(
        "QuickNote",
      );
      quickNote?.hide?.();
    } catch {
      // QuickNote module may be absent in isolated tests.
    }
    try {
      for (const win of BrowserWindow.getAllWindows?.() ?? []) {
        if (win.isDestroyed?.()) continue;
        const url = win.webContents?.getURL?.() ?? "";
        if (url.startsWith(QUICK_PANEL_URL_PREFIX) && win.isVisible?.()) {
          win.hide?.();
        }
      }
    } catch {
      // Ignore if BrowserWindow.getAllWindows is unavailable in test mocks.
    }
  }

  #openPickingOverlays(): void {
    const listed = (screen.getAllDisplays?.() ?? []).slice(
      0,
      POINT_CHAT_MAX_DISPLAYS,
    );
    const displays: readonly DisplaySummary[] =
      listed.length > 0
        ? listed
        : [
            {
              id: 0,
              bounds: FALLBACK_POINT_CHAT_WORK_AREA,
              workArea: FALLBACK_POINT_CHAT_WORK_AREA,
              scaleFactor: 1,
            },
          ];

    let cursorDisplayId = String(displays[0]!.id);
    try {
      const cursor = screen.getCursorScreenPoint?.();
      if (cursor) {
        cursorDisplayId = String(
          screen.getDisplayNearestPoint?.(cursor)?.id ?? displays[0]!.id,
        );
      }
    } catch {
      // Default to first display.
    }

    const perms = this.#probePermissions();
    const theme = currentThemeKind();

    for (const display of displays) {
      const displayId = String(display.id);
      const win = new BrowserWindow({
        ...buildPointOverlayWindowOptions(this.#platform, display.bounds),
        webPreferences: {
          preload: this.#options.overlayPreload,
          session: this.#session(),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      configurePanelLayer(win, this.#platform, "screen-saver");
      hardenPanelWebContents(win);

      const entry: OverlayEntry = {
        displayId,
        displayBounds: { ...display.bounds },
        workArea: { ...display.workArea },
        scaleFactor: display.scaleFactor || 1,
        window: win,
        state: {
          active: true,
          stage: "picking",
          theme,
          platform: this.#platform,
          displayId,
          displayBounds: { ...display.bounds },
          scaleFactor: display.scaleFactor || 1,
          accessibilityGranted: perms.accessibilityGranted,
          screenRecordingGranted: perms.screenRecordingGranted,
          lockedBounds: null,
          lockedMode: null,
          hover: null,
        },
      };
      this.#overlays.set(displayId, entry);

      win.webContents.on("did-finish-load", () => {
        if (!win.isDestroyed()) {
          win.webContents.send(POINT_CHAT_IPC.overlayState, entry.state);
        }
      });
      win.once("ready-to-show", () => {
        if (this.#stopping || win.isDestroyed()) return;
        if (displayId === cursorDisplayId || typeof win.showInactive !== "function") {
          win.show();
        } else {
          win.showInactive();
        }
      });
      win.on("closed", () => {
        if (this.#overlays.get(displayId)?.window === win) {
          this.#overlays.delete(displayId);
        }
      });
      void win.loadURL(POINT_CHAT_OVERLAY_URL).catch(() => undefined);
    }
  }

  async #handleHoverAt(input: {
    readonly x: number;
    readonly y: number;
  }): Promise<PointChatHoverPayload | null> {
    if (this.#stage !== "picking") return null;
    const hit = await this.#nativeBridge?.hitTest(input.x, input.y, {
      excludePid: process.pid,
    });
    if (!hit?.found) {
      this.#updateHoverAcrossOverlays(null);
      return null;
    }
    const payload = await this.#toHoverPayload(hit);
    this.#updateHoverAcrossOverlays(payload);
    return payload;
  }

  async #handleAdjustScope(input: {
    readonly token: string;
    readonly delta: -1 | 1;
  }): Promise<PointChatHoverPayload | null> {
    if (this.#stage !== "picking") return null;
    const hit = await this.#nativeBridge?.adjustScope(input.token, input.delta);
    if (!hit?.found) return null;
    const payload = await this.#toHoverPayload(hit);
    this.#updateHoverAcrossOverlays(payload);
    return payload;
  }

  async #toHoverPayload(hit: NativePointHit): Promise<PointChatHoverPayload> {
    const appIconDataUrl = await this.#iconCache.getIconDataUrl(hit.appPath);
    return {
      found: hit.found,
      mode: hit.mode ?? "element",
      ...(hit.token ? { token: hit.token } : {}),
      bounds: hit.bounds,
      appName: hit.appName || "Screen",
      ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
      ...(appIconDataUrl ? { appIconDataUrl } : {}),
      ...(hit.windowTitle ? { windowTitle: hit.windowTitle } : {}),
      ...(hit.role ? { role: hit.role } : {}),
      label: hit.label || hit.appName || "Selected item",
      isSecure: hit.isSecure,
      scopeDepth: hit.scopeDepth,
      maxScopeDepth: hit.maxScopeDepth,
    };
  }

  #updateHoverAcrossOverlays(hover: PointChatHoverPayload | null): void {
    for (const entry of this.#overlays.values()) {
      entry.state = { ...entry.state, hover };
      if (!entry.window.isDestroyed()) {
        entry.window.webContents.send(POINT_CHAT_IPC.overlayState, entry.state);
      }
    }
  }

  async #handleCommitElement(input: {
    token?: string;
    x: number;
    y: number;
    bounds: PointChatBounds;
    mode: "element" | "window";
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this.#stage !== "picking" || this.#stopping) {
      return { ok: false, error: "Selection is no longer active." };
    }
    const inspected = await this.#nativeBridge?.inspect({
      ...(input.token ? { token: input.token } : {}),
      x: input.x,
      y: input.y,
      excludePid: process.pid,
    });
    const mode: PointChatCaptureMode = inspected?.mode ?? input.mode;
    const sanitized = sanitizePointChatCapture({
      mode,
      appName: inspected?.appName ?? "Screen",
      ...(inspected?.bundleId ? { bundleId: inspected.bundleId } : {}),
      ...(inspected?.windowTitle ? { windowTitle: inspected.windowTitle } : {}),
      ...(inspected?.browserUrl ? { browserUrl: inspected.browserUrl } : {}),
      ...(inspected?.role ? { role: inspected.role } : {}),
      ...(inspected?.subrole ? { subrole: inspected.subrole } : {}),
      label: inspected?.label ?? inspected?.appName ?? "Selected element",
      ...(inspected?.text ? { text: inspected.text } : {}),
      ...(inspected?.selectedText ? { selectedText: inspected.selectedText } : {}),
      ...(inspected?.surrounding ? { surrounding: inspected.surrounding } : {}),
      isSecure: inspected?.isSecure ?? false,
    });
    const appIconDataUrl = await this.#iconCache.getIconDataUrl(
      inspected?.appPath,
    );

    return this.#finalizeCommit({
      mode,
      bounds: inspected?.bounds ?? input.bounds,
      sanitized,
      appIconDataUrl,
      scopeDepth: inspected?.scopeDepth ?? 0,
      maxScopeDepth: inspected?.maxScopeDepth ?? 0,
    });
  }

  async #handleCommitRegion(input: {
    bounds: PointChatBounds;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this.#stage !== "picking" || this.#stopping) {
      return { ok: false, error: "Selection is no longer active." };
    }
    const hint = await this.#nativeBridge?.windowAt?.(
      Math.round(input.bounds.x + input.bounds.width / 2),
      Math.round(input.bounds.y + input.bounds.height / 2),
      { excludePid: process.pid },
    );
    const sanitized = sanitizePointChatCapture({
      mode: "region",
      appName: hint?.appName ?? "Screen Region",
      ...(hint?.bundleId ? { bundleId: hint.bundleId } : {}),
      ...(hint?.windowTitle ? { windowTitle: hint.windowTitle } : {}),
      label: `${Math.round(input.bounds.width)} \u00D7 ${Math.round(input.bounds.height)} region`,
      isSecure: false,
    });
    const appIconDataUrl = await this.#iconCache.getIconDataUrl(hint?.appPath);

    return this.#finalizeCommit({
      mode: "region",
      bounds: input.bounds,
      sanitized,
      appIconDataUrl,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
  }

  async #finalizeCommit(input: {
    readonly mode: PointChatCaptureMode;
    readonly bounds: PointChatBounds;
    readonly sanitized: SanitizedPointChatCaptureFields;
    readonly appIconDataUrl?: string;
    readonly scopeDepth: number;
    readonly maxScopeDepth: number;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const displays = [...this.#overlays.values()].map((e) => ({
      id: Number(e.displayId) || 0,
      bounds: e.displayBounds,
      workArea: e.workArea,
      scaleFactor: e.scaleFactor,
    }));
    const targetDisplay = pickTargetDisplay(input.bounds, displays);
    const targetDisplayId = String(targetDisplay.id);

    for (const [displayId, entry] of [...this.#overlays.entries()]) {
      if (displayId !== targetDisplayId) {
        if (!entry.window.isDestroyed()) entry.window.destroy();
        this.#overlays.delete(displayId);
      }
    }

    const targetOverlay = this.#overlays.get(targetDisplayId);
    const perms = this.#probePermissions();
    const isTextOnly = this.#selectedAgent()?.supportsVision === false;

    let screenshot: CroppedScreenshot | null = null;
    let screenshotUnavailableReason:
      | PointChatTargetCapture["screenshotUnavailableReason"]
      | undefined;

    if (input.sanitized.isSecure && input.mode !== "region") {
      screenshotUnavailableReason = "secure_field";
    } else if (!this.#includeScreenshot) {
      screenshotUnavailableReason = "disabled_by_user";
    } else if (isTextOnly) {
      screenshotUnavailableReason = "text_only_model";
    } else if (this.#platform === "darwin" && !perms.screenRecordingGranted) {
      screenshotUnavailableReason = "permission_denied";
    } else {
      if (targetOverlay && !targetOverlay.window.isDestroyed()) {
        targetOverlay.window.setOpacity?.(0);
        targetOverlay.window.hide?.();
      }
      await sleep(this.#captureHideDelayMs);
      try {
        screenshot = await captureScreenRegion(
          input.bounds,
          this.#options.screenCropDeps,
        );
        if (!screenshot) screenshotUnavailableReason = "capture_failed";
      } catch {
        screenshotUnavailableReason = "capture_failed";
      }
    }

    if (this.#stopping) return { ok: false, error: "Session cancelled." };

    if (targetOverlay && !targetOverlay.window.isDestroyed()) {
      targetOverlay.state = {
        ...targetOverlay.state,
        active: true,
        stage: "locked",
        theme: currentThemeKind(),
        accessibilityGranted: perms.accessibilityGranted,
        screenRecordingGranted: perms.screenRecordingGranted,
        lockedBounds: { ...input.bounds },
        lockedMode: input.mode,
        hover: null,
      };
      targetOverlay.window.setIgnoreMouseEvents?.(true);
      targetOverlay.window.setOpacity?.(1);
      if (typeof targetOverlay.window.showInactive === "function") {
        targetOverlay.window.showInactive();
      } else {
        targetOverlay.window.show();
      }
      targetOverlay.window.webContents.send(
        POINT_CHAT_IPC.overlayState,
        targetOverlay.state,
      );
    }

    this.#pendingScreenshot = screenshot;
    this.#pendingTurnCapture = true;
    this.#capture = buildTargetCaptureRecord({
      captureId: this.#uuid(),
      capturedAt: new Date(this.#now()).toISOString(),
      mode: input.mode,
      bounds: input.bounds,
      displayId: targetDisplayId,
      displayBounds: targetDisplay.bounds,
      sanitized: input.sanitized,
      ...(input.appIconDataUrl ? { appIconDataUrl: input.appIconDataUrl } : {}),
      scopeDepth: input.scopeDepth,
      maxScopeDepth: input.maxScopeDepth,
      ...(screenshot
        ? {
            screenshotDataUrl: screenshot.dataUrl,
            screenshotByteLength: screenshot.byteLength,
          }
        : {}),
      ...(screenshotUnavailableReason ? { screenshotUnavailableReason } : {}),
    });

    const nextStage: PointChatStage = this.#sideChatId ? "chat" : "composer";
    this.#stage = nextStage;
    this.#error = null;
    this.#openOrAnchorCardWindow(input.bounds, targetDisplay.workArea, nextStage);
    this.#pushCardState();
    this.#ctx?.bus.emit("point-chat.state-changed");
    return { ok: true };
  }

  #openOrAnchorCardWindow(
    targetBounds: PointChatBounds,
    workArea: PointChatBounds,
    stage: "composer" | "chat",
  ): void {
    const anchored = computeAnchoredCardBounds({
      target: targetBounds,
      workArea,
      stage,
      cardWidth:
        stage === "chat"
          ? POINT_CHAT_CARD_EXPANDED_WIDTH
          : POINT_CHAT_CARD_COMPACT_WIDTH,
      cardHeight:
        stage === "chat"
          ? POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT
          : POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
      shadowInset: pointChatCardShadowInset(this.#platform),
    });
    this.#cardAnchorPlacement = anchored.placement;
    this.#cardWorkArea = { ...workArea };

    if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
      this.#cardWindow.setBounds?.(anchored.bounds);
      this.#cardWindow.show();
      this.#cardWindow.focus();
      return;
    }

    const win = new BrowserWindow({
      ...buildPointCardWindowOptions(
        this.#platform,
        anchored.bounds,
        currentShellColors().content,
      ),
      webPreferences: {
        preload: this.#options.cardPreload,
        session: this.#session(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
    configurePanelLayer(win, this.#platform, "floating");
    hardenPanelWebContents(win);
    win.webContents.on("did-finish-load", () => {
      if (this.#cardWindow === win && !win.isDestroyed()) {
        win.webContents.send(POINT_CHAT_IPC.cardState, this.getCardState());
      }
    });
    win.once("ready-to-show", () => {
      if (this.#stopping || this.#cardWindow !== win || win.isDestroyed()) return;
      win.show();
      win.focus();
    });
    win.on("closed", () => {
      if (this.#cardWindow !== win) return;
      this.#cardWindow = undefined;
      this.#stopWatching();
      this.#destroyAllOverlays();
      this.#resetTransientSessionState("idle");
      this.#ctx?.bus.emit("point-chat.state-changed");
    });
    this.#cardWindow = win;
    void win.loadURL(POINT_CHAT_CARD_URL).catch(() => undefined);
  }

  async #refreshAgents(forceRefresh: boolean): Promise<void> {
    if (!this.#service) return;
    const resolved = await this.#service.resolveAgents({ forceRefresh });
    this.#connected = resolved.connected;
    this.#signedIn = resolved.signedIn;
    this.#agents = resolved.agents;
    if (resolved.error && !this.#error) {
      this.#error = resolved.error;
    } else if (!resolved.error && this.#error?.code === "AGENTS_LOAD_FAILED") {
      this.#error = null;
    }
    this.#reconcileSelectedAgent();
    this.#pushCardState();
  }

  #reconcileSelectedAgent(): void {
    if (this.#agents.length === 0) return;
    const anotherMe = this.#agents.find((a) => a.isAnotherMe) ?? this.#agents[0]!;
    if (
      this.#selectedAgentActorId === "another-me" ||
      !this.#agents.some((a) => a.actorId === this.#selectedAgentActorId)
    ) {
      this.#selectedAgentActorId = anotherMe.actorId;
    }
  }

  #selectedAgent(): PointChatAgentOption | undefined {
    if (this.#selectedAgentActorId === "another-me") {
      return this.#agents.find((a) => a.isAnotherMe) ?? this.#agents[0];
    }
    return this.#agents.find((a) => a.actorId === this.#selectedAgentActorId);
  }

  async #handleSelectAgent(actorId: string): Promise<void> {
    this.#selectedAgentActorId = actorId;
    if (this.#selectedAgent()?.supportsVision === false) {
      this.#includeScreenshot = false;
    }
    this.#error = null;
    this.#pushCardState();
  }

  async #handleToggleOption(patch: {
    includeScreenshot?: boolean;
    includeSurrounding?: boolean;
  }): Promise<void> {
    if (patch.includeScreenshot !== undefined) {
      this.#includeScreenshot =
        this.#selectedAgent()?.supportsVision === false
          ? false
          : patch.includeScreenshot;
    }
    if (patch.includeSurrounding !== undefined) {
      this.#includeSurrounding = patch.includeSurrounding;
    }
    this.#pushCardState();
  }

  async #handleSubmit(input: {
    prompt: string;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const prompt = input.prompt.trim();
    if (!prompt) return { ok: false, error: "Enter a question first." };
    if (!this.#service) {
      return { ok: false, error: "Point & Chat service is unavailable." };
    }

    const selected = this.#selectedAgent();
    if (this.#isAirgapEnabled() && selected?.blockedByAirgap) {
      const msg =
        "Air-Gapped Mode blocks cloud agents. Select a local model agent instead.";
      this.#error = { code: "AIRGAP_CLOUD_BLOCKED", message: msg };
      this.#pushCardState();
      return { ok: false, error: msg };
    }

    const attachable =
      this.#includeScreenshot &&
      selected?.supportsVision !== false &&
      this.#pendingScreenshot !== null &&
      !(this.#capture?.isSecure && this.#capture.mode !== "region");
    const attachment = attachable
      ? {
          bytes: this.#pendingScreenshot!.bytes,
          filename: this.#pendingScreenshot!.filename,
          mediaType: this.#pendingScreenshot!.mediaType,
        }
      : undefined;

    if (this.#stage === "composer") {
      this.#stage = "chat";
      this.#morphCardToExpanded();
    }

    const envelope = this.#capture
      ? buildPointChatEnvelope(this.#capture, {
          includeSurrounding: this.#includeSurrounding,
          screenshotAttached: Boolean(attachment),
        })
      : undefined;

    this.#error = null;
    this.#activeRun = {
      runId: "pending",
      status: "queued",
      activityKind: "thinking",
      activityLabel: "Thinking\u2026",
    };
    this.#messages = [
      ...this.#messages,
      buildOptimisticTurnMessage({
        id: `local-${this.#uuid()}`,
        createdAt: new Date(this.#now()).toISOString(),
        prompt,
        capture: this.#capture,
        includeCaptureSummary: this.#pendingTurnCapture,
        ...(attachable && this.#pendingScreenshot
          ? { screenshotDataUrl: this.#pendingScreenshot.dataUrl }
          : {}),
      }),
    ];
    this.#pushCardState();

    if (!this.#sideChatId) {
      if (!envelope) {
        return this.#failSubmit("NO_CAPTURE", "Select a target on screen first.");
      }
      const res = await this.#service.startSideChatTurn({
        actorId: this.#selectedAgentActorId,
        prompt,
        envelope,
        ...(attachment ? { attachment } : {}),
        ...(this.#capture
          ? { title: `${this.#capture.appName}: ${this.#capture.label}` }
          : {}),
      });
      if (!res.ok || !res.sideChatId) {
        return this.#failSubmit(
          res.code ?? "SUBMIT_FAILED",
          res.error ?? "Failed to send message.",
        );
      }
      this.#sideChatId = res.sideChatId;
      this.#parentRoomId = res.parentRoomId ?? null;
      this.#pendingTurnCapture = false;
      this.#startWatching(res.sideChatId);
      this.#pushCardState();
      return { ok: true };
    }

    const followUp = await this.#service.sendFollowUpTurn({
      sideChatId: this.#sideChatId,
      actorId: this.#selectedAgentActorId,
      prompt,
      ...(this.#pendingTurnCapture && envelope ? { envelope } : {}),
      ...(this.#pendingTurnCapture && attachment ? { attachment } : {}),
    });
    if (!followUp.ok) {
      return this.#failSubmit(
        followUp.code ?? "FOLLOWUP_FAILED",
        followUp.error ?? "Failed to send follow-up.",
      );
    }
    this.#pendingTurnCapture = false;
    this.#startWatching(this.#sideChatId);
    this.#pushCardState();
    return { ok: true };
  }

  #failSubmit(code: string, message: string): { readonly ok: false; readonly error: string } {
    this.#activeRun = null;
    this.#error = { code, message };
    this.#pushCardState();
    return { ok: false, error: message };
  }

  async #handleCancelRun(): Promise<void> {
    if (!this.#service || !this.#sideChatId || !this.#activeRun) return;
    if (this.#activeRun.runId !== "pending") {
      await this.#service.cancelRun(this.#sideChatId, this.#activeRun.runId);
    }
    this.#activeRun = null;
    this.#pushCardState();
  }

  async #handleRepoint(): Promise<void> {
    if (this.#stopping || this.#moduleSuspended) return;
    this.#destroyAllOverlays();
    if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
      this.#cardWindow.hide?.();
    }
    this.#stage = "picking";
    this.#openPickingOverlays();
    this.#ctx?.bus.emit("point-chat.state-changed");
  }

  async #handleOpenInMain(): Promise<{
    readonly ok: boolean;
    readonly error?: string;
  }> {
    const sideChatId = this.#sideChatId;
    const parentRoomId = this.#parentRoomId;
    if (sideChatId && parentRoomId && this.#service) {
      const promoted = await this.#service.promoteSideChat({
        parentRoomId,
        sideChatId,
      });
      if (!promoted.ok) {
        return {
          ok: false,
          error: promoted.error ?? "Could not open conversation in LingerX.",
        };
      }
    }
    if (sideChatId) this.#openRoomInMainWindow(sideChatId);
    else this.#showMainWindow();
    this.cancelSession();
    return { ok: true };
  }

  #handleSignIn(): void {
    this.#showMainWindow();
    this.cancelSession();
  }

  async #handleTranscribeWav(input: {
    audioWavBase64: string;
    language?: string;
  }): Promise<
    | { readonly ok: true; readonly transcript: string }
    | { readonly ok: false; readonly error: string }
  > {
    if (!this.#service) {
      return { ok: false, error: "Voice transcription is unavailable." };
    }
    return this.#service.transcribeWav(input);
  }

  #handleResizeCard(size: { width?: number; height: number }): void {
    this.#applyCardMorph(
      this.#stage === "chat" ? "chat" : "composer",
      size.height,
      size.width,
    );
  }

  #morphCardToExpanded(): void {
    this.#applyCardMorph(
      "chat",
      POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
      POINT_CHAT_CARD_EXPANDED_WIDTH,
    );
  }

  #applyCardMorph(
    stage: "composer" | "chat",
    targetHeight: number,
    targetWidth?: number,
  ): void {
    const win = this.#cardWindow;
    if (!win || win.isDestroyed() || typeof win.getBounds !== "function") return;
    const morphed = computeMorphedCardBounds({
      currentBounds: win.getBounds(),
      placement: this.#cardAnchorPlacement,
      ...(targetWidth !== undefined ? { targetWidth } : {}),
      targetHeight,
      stage,
      workArea: this.#cardWorkArea,
      shadowInset: pointChatCardShadowInset(this.#platform),
    });
    win.setBounds?.(morphed.bounds);
  }

  #startWatching(sideChatId: string): void {
    if (!this.#service) return;
    this.#stopWatching();
    const controller = new AbortController();
    this.#watchAbort = controller;
    void this.#service
      .watchSideChat({
        sideChatId,
        signal: controller.signal,
        onUpdate: (snapshot) => this.#applyWatchSnapshot(sideChatId, snapshot),
      })
      .catch(() => undefined);
  }

  #applyWatchSnapshot(
    sideChatId: string,
    snapshot: PointChatWatchSnapshot,
  ): void {
    if (this.#stopping || this.#sideChatId !== sideChatId) return;
    if (snapshot.messages.length > 0) this.#messages = snapshot.messages;
    this.#activeRun = snapshot.activeRun;
    if (snapshot.error) this.#error = snapshot.error;
    this.#pushCardState();
  }

  #stopWatching(): void {
    this.#watchAbort?.abort();
    this.#watchAbort = undefined;
  }

  #openRoomInMainWindow(roomId: string): void {
    if (this.#options.openInMainWindow) {
      this.#options.openInMainWindow(roomId);
      return;
    }
    const windows = this.#optionalWindowManager();
    windows?.show();
    const tenantId = this.#ctx?.config.get().tenantId;
    if (tenantId) {
      windows?.navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
      );
    }
  }

  #showMainWindow(): void {
    if (this.#options.showMainWindowForSignIn) {
      this.#options.showMainWindowForSignIn();
      return;
    }
    this.#optionalWindowManager()?.show();
  }

  #optionalWindowManager(): WindowManagerModule | undefined {
    try {
      return this.#ctx?.get<WindowManagerModule>("WindowManager");
    } catch {
      return undefined;
    }
  }

  #syncGlobalShortcutFromSettings(): void {
    try {
      const shortcuts = this.#ctx?.get<
        Module & { syncPointChatShortcut?: () => void }
      >("GlobalShortcut");
      shortcuts?.syncPointChatShortcut?.();
    } catch {
      // GlobalShortcut module may be absent in isolated tests.
    }
  }

  #destroyAllOverlays(): void {
    for (const entry of this.#overlays.values()) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    this.#overlays.clear();
  }

  #destroyCardWindow(): void {
    const win = this.#cardWindow;
    this.#cardWindow = undefined;
    if (win && !win.isDestroyed()) win.destroy();
  }

  #broadcastOverlayStates(): void {
    const perms = this.#probePermissions();
    const theme = currentThemeKind();
    for (const entry of this.#overlays.values()) {
      entry.state = {
        ...entry.state,
        theme,
        accessibilityGranted: perms.accessibilityGranted,
        screenRecordingGranted: perms.screenRecordingGranted,
      };
      if (!entry.window.isDestroyed()) {
        entry.window.webContents.send(POINT_CHAT_IPC.overlayState, entry.state);
      }
    }
  }

  #pushCardState(): void {
    if (!this.#cardWindow || this.#cardWindow.isDestroyed()) return;
    this.#cardWindow.webContents.send(
      POINT_CHAT_IPC.cardState,
      this.getCardState(),
    );
  }

  #overlayEntryBySender(sender: WebContents): OverlayEntry | undefined {
    return [...this.#overlays.values()].find(
      (e) => !e.window.isDestroyed() && e.window.webContents === sender,
    );
  }

  #isOverlaySender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return Boolean(
      this.#overlayEntryBySender(event.sender) &&
        event.senderFrame?.url.startsWith(POINT_CHAT_OVERLAY_URL),
    );
  }

  #isCardSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return Boolean(
      event.sender === this.#cardWindow?.webContents &&
        event.senderFrame?.url.startsWith(POINT_CHAT_CARD_URL),
    );
  }

  #session(): Session {
    return attachAirgapSessionGuard(
      session.fromPartition(POINT_CHAT_PARTITION),
      "point-chat",
      "shell",
    );
  }

  #installPermissionHandlers(pages: Session): void {
    const isAllowedAudioMedia = (
      webContents: WebContents | null,
      permission: string,
      requestingUrl: string,
      mediaTypes?: readonly string[],
    ): boolean =>
      !this.#stopping &&
      !this.#moduleSuspended &&
      permission === "media" &&
      Boolean(webContents && webContents === this.#cardWindow?.webContents) &&
      requestingUrl.startsWith(POINT_CHAT_CARD_URL) &&
      (this.#stage === "composer" || this.#stage === "chat") &&
      (!mediaTypes || mediaTypes.every((t) => t === "audio"));

    pages.setPermissionCheckHandler?.(
      (webContents, permission, requestingOrigin, details) => {
        const meta = details as
          | { mediaType?: string; requestingUrl?: string }
          | undefined;
        if (meta?.mediaType && meta.mediaType !== "audio") return false;
        const url =
          meta?.requestingUrl ||
          (requestingOrigin === "app://point-chat"
            ? POINT_CHAT_CARD_URL
            : requestingOrigin);
        return isAllowedAudioMedia(webContents, permission, url);
      },
    );

    pages.setPermissionRequestHandler?.(
      (webContents, permission, callback, details) => {
        const meta = details as
          | { mediaTypes?: readonly string[]; requestingUrl?: string }
          | undefined;
        if (
          !isAllowedAudioMedia(
            webContents,
            permission,
            meta?.requestingUrl ?? "",
            meta?.mediaTypes,
          )
        ) {
          callback(false);
          return;
        }
        if (this.#platform === "darwin" && this.#options.permissions) {
          const mic = this.#options.permissions.permissions
            .status()
            .find((p) => p.id === "microphone");
          if (mic && mic.state !== "granted") {
            void this.#options.permissions.permissions
              .prompt("microphone")
              .then((updated) =>
                callback(
                  updated.find((p) => p.id === "microphone")?.state ===
                    "granted",
                ),
              )
              .catch(() => callback(false));
            return;
          }
        }
        callback(true);
      },
    );
  }

  #serve(request: Request): Response {
    const url = new URL(request.url);
    if (url.host !== "point-chat") return new Response(null, { status: 404 });
    if (url.pathname === "/geist.woff2") return shellGeistFontResponse();
    const language = this.#ctx!.get<LanguageModule>("Language").current();
    if (url.pathname === "/overlay" || url.pathname === "/chat") {
      const html =
        url.pathname === "/overlay"
          ? getOverlayHtml(language)
          : getCardHtml(language);
      return new Response(html, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": POINT_CHAT_CSP,
        },
      });
    }
    return new Response(null, { status: 404 });
  }
}
