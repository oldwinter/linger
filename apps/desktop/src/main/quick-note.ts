import {
  BrowserWindow,
  ipcMain,
  screen,
  session,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Session,
} from "electron";
import { z } from "zod";

import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { attachAirgapSessionGuard } from "./airgap-guard.js";
import { localizePage, resolvePageMessages } from "../i18n/page.js";
import {
  DEFAULT_QUICK_ASK_REASONING_EFFORT,
  isValidReasoningEffortPreference,
  type DesktopQuickNoteShortcutPatch,
} from "../shared/api.js";
import {
  QUICK_NOTE_IPC,
  type QuickNoteResult,
  type QuickPanelAskMessage,
  type QuickPanelAskResult,
  type QuickPanelAskSnapshot,
  type QuickPanelContext,
  type QuickPanelDispatchResult,
  type QuickPanelDisplayState,
  type QuickPanelMode,
  type QuickPanelPromoteResult,
  type QuickPanelRecentItem,
  type QuickPanelRunStatus,
} from "../shared/quick-note.js";
import messagesHtml from "../shell/messages.html";
import quickNoteHtml from "../shell/quick-note.html";
import { quickNoteMessages } from "../shell/quick-note.messages.js";
import type { LanguageModule } from "./language.js";
import { markTransientOverlayWindow } from "./dock-visibility-lingerx.js";
import { QuickPanelForeground } from "./quick-panel-foreground.js";
import type { Module, ModuleContext } from "./modules.js";
import {
  BLUR_DISMISS_GRACE_MS,
  clampQuickPanelContentHeight,
  FALLBACK_QUICK_PANEL_WORK_AREA,
  hasPositiveWorkArea,
  QUICK_PANEL_DEFAULT_HEIGHT,
  QUICK_PANEL_MAX_HEIGHT,
  QUICK_PANEL_MIN_HEIGHT,
  QUICK_PANEL_SHADOW_INSET,
  QUICK_PANEL_WIDTH,
  quickPanelPlacedBounds,
  resolveQuickPanelDisplay,
  quickPanelPosition,
  quickPanelResizedBounds,
  quickPanelShadowInset,
  quickPanelUsesTransparency,
  quickPanelWindowOptions,
  type QuickPanelSize,
  type QuickPanelWorkArea,
} from "./quick-panel-window.js";
import { shellGeistFontResponse } from "./shell-font.js";
import { currentShellColors, onShellThemeChange } from "./shell-theme.js";
import type { WindowManagerModule } from "./window-manager.js";

export {
  BLUR_DISMISS_GRACE_MS,
  QUICK_PANEL_DEFAULT_HEIGHT,
  QUICK_PANEL_MAX_HEIGHT,
  QUICK_PANEL_MIN_HEIGHT,
  QUICK_PANEL_SHADOW_INSET,
  QUICK_PANEL_WIDTH,
  quickPanelPosition,
  quickPanelResizedBounds,
  quickPanelShadowInset,
  quickPanelUsesTransparency,
  quickPanelWindowOptions,
  type QuickPanelSize,
  type QuickPanelWorkArea,
};

type Schemas = components["schemas"];
type AnotherMe = Schemas["AnotherMe"];
type LocalComputerPage = Schemas["LocalComputerPage"];
type Message = Schemas["Message"];
type MessageCreateRequest = Schemas["MessageCreateRequest"];
type MessagePage = Schemas["MessagePage"];
type PocketNote = Schemas["PocketNote"];
type PocketNotePage = Schemas["PocketNotePage"];
type PocketNoteUpdateRequest = Schemas["PocketNoteUpdateRequest"];
type RoomRunStatus = Schemas["RoomRunStatus"];
type RoomRunStatusList = Schemas["RoomRunStatusList"];
type SideChatCreateRequest = Schemas["SideChatCreateRequest"];
type SideChatList = Schemas["SideChatList"];
type SideChatSummary = Schemas["SideChatSummary"];
type SideChatUpdateRequest = Schemas["SideChatUpdateRequest"];
type TenantAgentPage = Schemas["TenantAgentPage"];

export const QUICK_NOTE_URL = "app://quick-note/";
// Its own session: the capture window never sees the server's cookies.
const PARTITION = "linger-quick-note";
const REQUEST_TIMEOUT_MS = 30_000;
// Long enough to read the confirmation before the window goes away.
export const AUTO_CLOSE_MS = 1_600;
const MAXIMUM_NOTE_LENGTH = 20_000;
const MAXIMUM_PROMPT_LENGTH = 50_000;
const MAX_CONFLICT_RETRIES = 3;
const ASK_POLL_INTERVAL_MS = 900;
const MAX_RECENT_QUICK_ASKS = 5;
const DEFAULT_ANOTHER_ME_NAME = "Another Me";

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;

const noteInput = z.string().max(MAXIMUM_NOTE_LENGTH);
const promptInput = z.string().trim().min(1).max(MAXIMUM_PROMPT_LENGTH);
const safeIdInput = z.string().trim().regex(SAFE_ID_RE);
const effortInput = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .refine(isValidReasoningEffortPreference);
const askStartInput = z
  .object({
    prompt: promptInput,
    reasoningEffort: effortInput.optional(),
  })
  .strict();
const askFollowUpInput = z
  .object({
    sideChatId: safeIdInput,
    prompt: promptInput,
  })
  .strict();

export interface QuickNoteOptions {
  readonly preload: string;
  // Session cookie header of the signed-in web session, which the window
  // itself cannot see. Never logged.
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  // Optional override for opening a Room path in the main Desktop window.
  readonly openInMainWindow?: (roomId: string) => void;
  readonly fetcher?: typeof fetch;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

interface AuthSession {
  readonly serverUrl: string;
  readonly tenantId: string;
  readonly cookie: string;
}

type AuthLookupResult =
  | { readonly ok: true; readonly auth: AuthSession }
  | {
      readonly ok: false;
      readonly reason: "not_connected" | "not_signed_in";
      readonly message: string;
    };

interface ActivePollTarget {
  readonly scopeKey: string;
  readonly sideChatId: string;
  readonly anotherMeRoomId: string;
  title: string;
  reasoningEffortOverride?: string;
}

interface ScopedAnotherMeCache {
  readonly scopeKey: string;
  readonly roomId: string | undefined;
  readonly name: string;
}

const anotherMeScopeKey = (serverUrl: string, tenantId: string): string =>
  `${serverUrl}|${tenantId}`;

// The unified Quick Panel window (Ask Another Me, Dispatch Task, Quick Note).
// It runs in an isolated app://quick-note session and bridges TeamHub calls
// through the main process using the web session cookie.
export class QuickNoteModule implements Module {
  readonly name = "QuickNote";
  readonly dependsOn = ["Config", "Language"];
  readonly #options: QuickNoteOptions;
  readonly #fetch: typeof fetch;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  #ctx: ModuleContext | undefined;
  #window: BrowserWindow | undefined;
  #mode: QuickPanelMode = "note";
  #stopping = false;
  #moduleSuspended = false;
  #lastShownAt = 0;
  #showWhenReady = false;
  #focusedDisplayId: number | undefined;
  readonly #foreground: QuickPanelForeground;
  #focusRequest?: AbortController;
  #contentHeight = QUICK_PANEL_DEFAULT_HEIGHT;
  #closeTimer: NodeJS.Timeout | undefined;
  #autoClosePending = false;
  #autoClosePaused = false;
  #submitQueue: Promise<unknown> = Promise.resolve();
  #anotherMeCache: ScopedAnotherMeCache | undefined;
  #cacheEpoch = 0;
  #pollTimer: NodeJS.Timeout | undefined;
  #pollInFlight = false;
  #pollTarget: ActivePollTarget | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: QuickNoteOptions) {
    this.#options = options;
    this.#fetch = options.fetcher ?? ((...args) => fetch(...args));
    this.#platform = options.platform ?? process.platform;
    this.#foreground = new QuickPanelForeground(this.#platform);
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#invalidateAnotherMeCache();
    this.#moduleSuspended =
      ctx.config.get().appMode === "gateway" ||
      Boolean(
        ctx.config.get().coreModules?.disabledIds?.includes("quick-capture"),
      );
    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    const fromCapture = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
      const win = this.#liveWindow();
      return Boolean(
        win &&
        event.sender === win.webContents &&
        event.senderFrame?.url.startsWith(QUICK_NOTE_URL),
      );
    };

    const handle = <Args extends unknown[], Result>(
      channel: string,
      fn: (...args: Args) => Result,
    ): void => {
      ipcMain.handle(
        channel,
        (event: IpcMainInvokeEvent, ...args: unknown[]) => {
          if (!fromCapture(event)) throw new Error("Not allowed");
          return fn(...(args as Args));
        },
      );
      this.#unsubscribe.push(() => ipcMain.removeHandler(channel));
    };
    const on = <Args extends unknown[]>(
      channel: string,
      fn: (...args: Args) => void,
    ): void => {
      const listener = (event: IpcMainEvent, ...args: unknown[]): void => {
        if (!fromCapture(event)) return;
        fn(...(args as Args));
      };
      ipcMain.on(channel, listener);
      this.#unsubscribe.push(() => ipcMain.removeListener(channel, listener));
    };

    handle(QUICK_NOTE_IPC.submit, (text: unknown) => this.#submit(text));
    handle(QUICK_NOTE_IPC.getContext, () => this.#getContext());
    handle(QUICK_NOTE_IPC.getPlacement, () => this.#panelDisplay().state);
    handle(QUICK_NOTE_IPC.setPlacement, (choice: unknown) => {
      const win = this.#liveWindow();
      if (!win) return;
      this.#cancelFocusRequest();
      if (choice === "cursor" || choice === "focused") {
        ctx.config.update({ quickPanelPlacement: { mode: choice } });
      } else {
        const state = this.#panelDisplay().state;
        const { displays } = state;
        const index = displays.findIndex((display) => display.id === choice);
        const display = displays[index];
        if (!display) {
          this.#sendToWindow(win, QUICK_NOTE_IPC.placementChanged, state);
          return;
        }
        ctx.config.update({
          quickPanelPlacement: {
            mode: "fixed",
            fixedDisplayId: display.id,
            fixedDisplayIndex: index + 1,
            fixedDisplayLabel: display.label || undefined,
          },
        });
      }
      this.#syncForegroundProbe();
      this.#reposition(win);
    });
    const refreshPlacement = () => {
      const win = this.#liveWindow();
      if (!win?.isVisible() || this.#stopping) return;
      this.#snapshotFocus(win);
      this.#reposition(win);
    };
    screen.on?.("display-added", refreshPlacement);
    screen.on?.("display-removed", refreshPlacement);
    screen.on?.("display-metrics-changed", refreshPlacement);
    this.#unsubscribe.push(() => {
      screen.off?.("display-added", refreshPlacement);
      screen.off?.("display-removed", refreshPlacement);
      screen.off?.("display-metrics-changed", refreshPlacement);
    });
    handle(QUICK_NOTE_IPC.setAskEffort, (effort: unknown) =>
      this.#setAskEffort(effort),
    );
    handle(QUICK_NOTE_IPC.askStart, (input: unknown) => this.#askStart(input));
    handle(QUICK_NOTE_IPC.askFollowUp, (input: unknown) =>
      this.#askFollowUp(input),
    );
    handle(QUICK_NOTE_IPC.askOpenRecent, (sideChatId: unknown) =>
      this.#askOpenRecent(sideChatId),
    );
    handle(QUICK_NOTE_IPC.askPromote, (sideChatId: unknown) =>
      this.#askPromote(sideChatId),
    );
    handle(QUICK_NOTE_IPC.dispatch, (prompt: unknown) =>
      this.#dispatch(prompt),
    );

    on(QUICK_NOTE_IPC.cancel, () => this.#close());
    on(QUICK_NOTE_IPC.cancelAutoClose, () => this.#resetAutoClose());
    on(QUICK_NOTE_IPC.setAutoClosePaused, (paused: unknown) => {
      if (typeof paused !== "boolean") return;
      this.#autoClosePaused = paused;
      if (paused) {
        this.#clearCloseTimer();
      } else if (this.#autoClosePending) {
        this.#armCloseTimer();
      }
    });
    on(QUICK_NOTE_IPC.askStopPolling, () => this.#stopAskPolling());
    on(QUICK_NOTE_IPC.openRoom, (roomId: unknown) => {
      const parsed = safeIdInput.safeParse(roomId);
      if (!parsed.success) return;
      this.#openRoomInMainWindow(parsed.data);
      this.#close();
    });
    on(QUICK_NOTE_IPC.startPointChat, () => {
      this.#close();
      try {
        const pointChat = this.#ctx?.get<
          Module & { startSession?: () => Promise<unknown> }
        >("PointChat");
        void pointChat?.startSession?.();
      } catch {
        // PointChat module may be absent in isolated tests.
      }
    });
    on(QUICK_NOTE_IPC.resize, (height: unknown) => {
      if (typeof height !== "number" || !Number.isFinite(height)) return;
      const win = this.#liveWindow();
      if (!win) return;
      this.#contentHeight = clampQuickPanelContentHeight(height);
      const inset = quickPanelShadowInset(this.#platform);
      if (
        typeof win.getBounds === "function" &&
        typeof win.setBounds === "function"
      ) {
        const current = win.getBounds();
        const workArea = this.#workAreaForBounds(current);
        const next = quickPanelResizedBounds(current, height, workArea, inset);
        if (
          next.x !== current.x ||
          next.y !== current.y ||
          next.width !== current.width ||
          next.height !== current.height
        ) {
          win.setBounds(next);
        }
        return;
      }
      const pad = inset * 2;
      win.setContentSize?.(
        QUICK_PANEL_WIDTH + pad,
        clampQuickPanelContentHeight(height) + pad,
      );
    });

    const onServerChange = (): void => {
      this.#invalidateAnotherMeCache();
      this.#stopAskPolling();
    };
    this.#unsubscribe.push(
      () => pages.protocol.unhandle("app"),
      onShellThemeChange((colors) => {
        const win = this.#liveWindow();
        if (win && !quickPanelUsesTransparency(this.#platform)) {
          win.setBackgroundColor(colors.content);
        }
      }),
      ctx.bus.on("language.changed", () => {
        const win = this.#liveWindow();
        if (win) {
          const currentLanguage = ctx.get<LanguageModule>("Language").current();
          win.setTitle(this.#titleForMode(this.#mode));
          this.#sendToWindow(
            win,
            QUICK_NOTE_IPC.languageChanged,
            resolvePageMessages(quickNoteMessages, currentLanguage),
          );
        }
      }),
      ctx.bus.on("server.changed", onServerChange),
      ctx.bus.on("server.moved", onServerChange),
    );
    this.#syncForegroundProbe();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#cancelFocusRequest();
    this.#foreground.dispose();
    this.#invalidateAnotherMeCache();
    this.#stopAskPolling();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#resetAutoClose();
    this.#destroyWindow();
  }

  setModuleSuspended(suspended: boolean): void {
    if (this.#moduleSuspended === suspended) return;
    this.#moduleSuspended = suspended;
    this.#syncForegroundProbe();
    if (suspended) {
      this.#invalidateAnotherMeCache();
      this.#stopAskPolling();
      this.#resetAutoClose();
      this.#destroyWindow();
    }
  }

  isWindowAlive(): boolean {
    return Boolean(this.#liveWindow());
  }

  toggle(mode: QuickPanelMode = "ask"): void {
    if (this.#moduleSuspended) return;
    const win = this.#liveWindow();
    if (win && win.isVisible?.() && win.isFocused?.() && this.#mode === mode) {
      this.#close();
      return;
    }
    this.show(mode);
  }

  show(mode: QuickPanelMode = "note"): void {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) return;
    this.#cancelFocusRequest();
    const panelFocused = this.#snapshotFocus(this.#liveWindow());
    if (
      !panelFocused &&
      this.#focusedDisplayId === undefined &&
      this.#ctx.config.get().quickPanelPlacement?.mode === "focused"
    ) {
      void this.#showOnFocusedDisplay(mode);
      return;
    }
    this.#showWindow(mode);
  }

  hide(): void {
    // Point & Chat can take over before the probe or first paint finishes.
    this.#cancelFocusRequest();
    this.#showWhenReady = false;
    this.#stopAskPolling();
    this.#resetAutoClose();
    const win = this.#liveWindow();
    if (!win) return;
    if (typeof win.hide === "function") win.hide();
    else win.close();
  }

  #syncForegroundProbe(): void {
    if (
      !this.#moduleSuspended &&
      !this.#stopping &&
      this.#ctx?.config.get().quickPanelPlacement?.mode === "focused"
    ) {
      this.#foreground.prewarm();
    } else {
      this.#foreground.dispose();
    }
  }

  #cancelFocusRequest(): void {
    this.#focusRequest?.abort();
    this.#focusRequest = undefined;
  }

  async #showOnFocusedDisplay(mode: QuickPanelMode): Promise<void> {
    const request = new AbortController();
    this.#focusRequest = request;
    try {
      const bounds = await this.#foreground.foregroundWindowBounds(
        request.signal,
      );
      if (request.signal.aborted) return;
      if (bounds) {
        const dip =
          this.#platform === "win32"
            ? screen.screenToDipRect(null, bounds)
            : bounds;
        this.#focusedDisplayId = screen.getDisplayMatching(dip).id;
      }
    } catch {
      // Use cursor placement if the OS probe or pixel conversion fails.
    }
    if (request.signal.aborted) return;
    this.#focusRequest = undefined;
    this.#showWindow(mode);
  }

  #showWindow(mode: QuickPanelMode): void {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) return;
    const existing = this.#liveWindow();
    this.#showWhenReady = !existing;
    this.#mode = mode;
    this.#resetAutoClose();
    this.#ctx.bus.emit("quick-panel.shown", mode);
    if (existing) {
      this.#reposition(existing);
      this.#lastShownAt = this.#now();
      existing.setTitle(this.#titleForMode(mode));
      this.#sendToWindow(existing, QUICK_NOTE_IPC.modeChanged, mode);
      existing.show();
      existing.focus();
      return;
    }
    this.#contentHeight = QUICK_PANEL_DEFAULT_HEIGHT;
    const baseOptions = quickPanelWindowOptions(
      this.#platform,
      QUICK_PANEL_DEFAULT_HEIGHT,
      this.#titleForMode(mode),
      currentShellColors().content,
    );
    const inset = quickPanelShadowInset(this.#platform);
    const { workArea } = this.#panelDisplay();
    const window = new BrowserWindow({
      ...baseOptions,
      ...quickPanelPlacedBounds(this.#contentHeight, workArea, inset),
      webPreferences: {
        preload: this.#options.preload,
        session: this.#session(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
    markTransientOverlayWindow(window);
    if (this.#platform === "darwin") {
      window.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      window.setAlwaysOnTop?.(true, "floating");
    } else {
      window.setMenuBarVisibility?.(false);
      window.setAlwaysOnTop?.(true, "pop-up-menu");
    }
    const contents = window.webContents;
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-finish-load", () => {
      if (this.#window === window && !window.isDestroyed()) {
        this.#sendToWindow(window, QUICK_NOTE_IPC.modeChanged, this.#mode);
        this.#sendToWindow(
          window,
          QUICK_NOTE_IPC.placementChanged,
          this.#panelDisplay().state,
        );
      }
    });
    window.once("ready-to-show", () => {
      if (
        !this.#showWhenReady ||
        this.#stopping ||
        this.#window !== window ||
        window.isDestroyed()
      ) {
        return;
      }
      this.#lastShownAt = this.#now();
      this.#reposition(window);
      window.show();
      window.focus();
    });
    window.on("blur", () => {
      this.#handleBlur(window);
    });
    window.on("hide", () => {
      if (this.#window !== window) return;
      this.#showWhenReady = false;
      this.#cancelFocusRequest();
    });
    window.on("closed", () => {
      if (this.#window !== window) return;
      this.#cancelFocusRequest();
      this.#window = undefined;
      this.#stopAskPolling();
      this.#resetAutoClose();
    });
    this.#window = window;
    void window.loadURL(QUICK_NOTE_URL).catch(() => undefined);
  }

  #snapshotFocus(panel: BrowserWindow | undefined): boolean {
    // Capture before show or bus notifications can move focus to the panel.
    try {
      const focused = BrowserWindow.getFocusedWindow?.();
      if (focused && focused === panel && panel.isVisible()) return true;
      this.#focusedDisplayId =
        focused && focused !== panel && !focused.isDestroyed()
          ? screen.getDisplayMatching(focused.getBounds()).id
          : undefined;
    } catch {
      this.#focusedDisplayId = undefined;
    }
    return false;
  }

  #panelDisplay(): {
    workArea: QuickPanelWorkArea;
    state: QuickPanelDisplayState;
  } {
    const placement = this.#ctx?.config.get().quickPanelPlacement ?? {
      mode: "cursor",
    };
    const primary = screen.getPrimaryDisplay?.();
    let cursor;
    try {
      const point = screen.getCursorScreenPoint?.();
      if (point) cursor = screen.getDisplayNearestPoint?.(point);
    } catch {
      // Some window systems cannot expose global cursor coordinates.
    }
    return resolveQuickPanelDisplay(
      placement,
      screen.getAllDisplays?.() ?? [],
      cursor,
      primary,
      this.#focusedDisplayId,
    );
  }

  #workAreaForBounds(bounds: QuickPanelWorkArea): QuickPanelWorkArea {
    try {
      const display =
        screen?.getDisplayMatching?.(bounds) ?? screen?.getPrimaryDisplay?.();
      return hasPositiveWorkArea(display)
        ? display.workArea
        : this.#panelDisplay().workArea;
    } catch {
      return FALLBACK_QUICK_PANEL_WORK_AREA;
    }
  }

  #reposition(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const { workArea, state } = this.#panelDisplay();
    const bounds = quickPanelPlacedBounds(
      this.#contentHeight,
      workArea,
      quickPanelShadowInset(this.#platform),
    );
    this.#lastShownAt = this.#now();
    win.setBounds?.(bounds);
    this.#sendToWindow(win, QUICK_NOTE_IPC.placementChanged, state);
  }

  #handleBlur(win: BrowserWindow): void {
    if (this.#stopping || this.#window !== win || win.isDestroyed()) return;
    if (this.#now() - this.#lastShownAt < BLUR_DISMISS_GRACE_MS) return;
    this.hide();
  }

  #liveWindow(): BrowserWindow | undefined {
    const win = this.#window;
    if (!win) return undefined;
    if (win.isDestroyed()) {
      this.#window = undefined;
      this.#stopAskPolling();
      this.#resetAutoClose();
      return undefined;
    }
    return win;
  }

  #sendToWindow(win: BrowserWindow, channel: string, ...args: unknown[]): void {
    if (win.isDestroyed()) return;
    const contents = win.webContents;
    if (!contents || contents.isDestroyed?.()) return;
    contents.send(channel, ...args);
  }

  #closeWindow(): void {
    this.#cancelFocusRequest();
    const win = this.#liveWindow();
    if (win) win.close();
  }

  #destroyWindow(): void {
    this.#cancelFocusRequest();
    const win = this.#window;
    this.#window = undefined;
    if (win && !win.isDestroyed()) win.destroy();
  }

  #currentScopeKey(): string | undefined {
    const config = this.#ctx?.config.get();
    if (!config?.serverUrl || !config.tenantId) return undefined;
    return anotherMeScopeKey(config.serverUrl, config.tenantId);
  }

  #isScopeCurrent(scopeKey: string, epoch: number): boolean {
    return (
      !this.#stopping &&
      this.#cacheEpoch === epoch &&
      this.#currentScopeKey() === scopeKey
    );
  }

  #readAnotherMeCache(scopeKey: string): ScopedAnotherMeCache | undefined {
    return this.#anotherMeCache?.scopeKey === scopeKey
      ? this.#anotherMeCache
      : undefined;
  }

  #writeAnotherMeCache(
    scopeKey: string,
    epoch: number,
    roomId: string | undefined,
    name?: string,
  ): void {
    if (!this.#isScopeCurrent(scopeKey, epoch)) return;
    const prevName =
      this.#anotherMeCache?.scopeKey === scopeKey
        ? this.#anotherMeCache.name
        : DEFAULT_ANOTHER_ME_NAME;
    this.#anotherMeCache = { scopeKey, roomId, name: name ?? prevName };
  }

  #invalidateAnotherMeCache(): void {
    this.#cacheEpoch += 1;
    this.#anotherMeCache = undefined;
  }

  #titleForMode(mode: QuickPanelMode): string {
    switch (mode) {
      case "ask":
        return this.#t(quickNoteMessages.panelTitleAsk);
      case "dispatch":
        return this.#t(quickNoteMessages.panelTitleDispatch);
      case "note":
        return this.#t(quickNoteMessages.pageTitle);
    }
  }

  #configuredAskEffort(): string {
    const saved = this.#ctx?.config.get().shortcuts?.quickAskReasoningEffort;
    if (saved && isValidReasoningEffortPreference(saved)) {
      return saved.trim();
    }
    return DEFAULT_QUICK_ASK_REASONING_EFFORT;
  }

  #setAskEffort(value: unknown): { readonly askReasoningEffort: string } {
    const parsed = effortInput.safeParse(value);
    if (!parsed.success) {
      throw new Error("Invalid Quick Ask reasoning effort preference");
    }
    const next = parsed.data;
    const ctx = this.#ctx;
    if (ctx) {
      let updatedViaShortcutModule = false;
      try {
        const shortcuts = ctx.get<
          Module & {
            update(patch: DesktopQuickNoteShortcutPatch): unknown;
          }
        >("GlobalShortcut");
        shortcuts.update({ quickAskReasoningEffort: next });
        updatedViaShortcutModule = true;
      } catch {
        // Isolated test hosts may omit GlobalShortcutModule.
      }
      if (!updatedViaShortcutModule) {
        const prev = ctx.config.get().shortcuts;
        ctx.config.update({
          shortcuts: {
            quickNoteEnabled: prev?.quickNoteEnabled ?? true,
            ...(prev?.quickNoteAccelerator
              ? { quickNoteAccelerator: prev.quickNoteAccelerator }
              : {}),
            quickPanelEnabled: prev?.quickPanelEnabled ?? true,
            ...(prev?.quickPanelAccelerator
              ? { quickPanelAccelerator: prev.quickPanelAccelerator }
              : {}),
            quickAskReasoningEffort: next,
          },
        });
        ctx.bus.emit("shortcuts.changed");
      }
    }
    return { askReasoningEffort: next };
  }

  async #resolveAuth(): Promise<AuthLookupResult> {
    const ctx = this.#ctx!;
    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) {
      this.#invalidateAnotherMeCache();
      return {
        ok: false,
        reason: "not_connected",
        message: this.#t(quickNoteMessages.notConnected),
      };
    }
    const cookie = await this.#options.sessionCookie(serverUrl);
    if (!cookie) {
      this.#invalidateAnotherMeCache();
      return {
        ok: false,
        reason: "not_signed_in",
        message: this.#t(quickNoteMessages.notSignedIn),
      };
    }
    return { ok: true, auth: { serverUrl, tenantId, cookie } };
  }

  #request(
    auth: AuthSession,
    pathname: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> {
    return this.#fetch(new URL(pathname, auth.serverUrl), {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        cookie: auth.cookie,
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  async #getContext(): Promise<QuickPanelContext> {
    const askReasoningEffort = this.#configuredAskEffort();
    const epoch = this.#cacheEpoch;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return {
        connected: authResult.reason !== "not_connected",
        signedIn: false,
        anotherMeAvailable: false,
        anotherMeName: DEFAULT_ANOTHER_ME_NAME,
        allowedReasoningEfforts: [],
        askReasoningEffort,
        recentQuickAsks: [],
        error: authResult.message,
      };
    }
    const { auth } = authResult;
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    const encodedTenant = encodeURIComponent(auth.tenantId);
    try {
      const [anotherMeRes, agentsRes, computersRes] = await Promise.all([
        this.#request(auth, `/v0/tenants/${encodedTenant}/another-me`),
        this.#request(auth, `/v0/tenants/${encodedTenant}/agents`),
        this.#request(auth, `/v0/tenants/${encodedTenant}/local-computers`),
      ]);
      if (
        anotherMeRes.status === 401 ||
        agentsRes.status === 401 ||
        computersRes.status === 401
      ) {
        if (this.#isScopeCurrent(scopeKey, epoch)) {
          this.#invalidateAnotherMeCache();
        }
        return {
          connected: true,
          signedIn: false,
          anotherMeAvailable: false,
          anotherMeName: DEFAULT_ANOTHER_ME_NAME,
          allowedReasoningEfforts: [],
          askReasoningEffort,
          recentQuickAsks: [],
          error: this.#t(quickNoteMessages.sessionEnded),
        };
      }
      const anotherMe = anotherMeRes.ok
        ? ((await anotherMeRes.json()) as AnotherMe)
        : undefined;
      const roomId = anotherMe?.room_id;
      const actorId = anotherMe?.agent_actor_id;
      let anotherMeName = DEFAULT_ANOTHER_ME_NAME;
      let runtimeType: string | undefined;
      let model: string | undefined;
      let primaryReasoningEffort: string | undefined;
      let computerId: string | undefined;

      if (agentsRes.ok && actorId) {
        const agentsPage = (await agentsRes.json()) as Partial<TenantAgentPage>;
        const matched = agentsPage.items?.find(
          (item) => item.actor?.id === actorId,
        );
        if (matched) {
          anotherMeName = matched.actor.display_name || DEFAULT_ANOTHER_ME_NAME;
          model = matched.runtime?.model || undefined;
          primaryReasoningEffort = matched.runtime?.reasoning_effort;
          runtimeType = matched.runtime?.placement?.runtime_type;
          computerId = matched.runtime?.placement?.computer_id;
        }
      }

      let allowedReasoningEfforts: readonly string[] = [];
      if (computersRes.ok && runtimeType && model) {
        const computersPage =
          (await computersRes.json()) as Partial<LocalComputerPage>;
        const matchedComputer = computerId
          ? computersPage.items?.find((item) => item.computer_id === computerId)
          : computersPage.items?.[0];
        const matchedRuntime = matchedComputer?.runtimes?.find(
          (item) => item.type === runtimeType,
        );
        const matchedModel = matchedRuntime?.models?.find(
          (item) => item.id === model,
        );
        if (Array.isArray(matchedModel?.allowed_reasoning_effort)) {
          allowedReasoningEfforts = matchedModel.allowed_reasoning_effort;
        }
      }

      this.#writeAnotherMeCache(scopeKey, epoch, roomId, anotherMeName);

      let recentQuickAsks: readonly QuickPanelRecentItem[] = [];
      if (roomId && this.#isScopeCurrent(scopeKey, epoch)) {
        const recentRes = await this.#request(
          auth,
          `/v0/rooms/${encodeURIComponent(roomId)}/side-chats?ephemeral=only`,
        );
        if (recentRes.ok) {
          const list = (await recentRes.json()) as Partial<SideChatList>;
          recentQuickAsks = (list.items ?? [])
            .slice(0, MAX_RECENT_QUICK_ASKS)
            .map((item) => ({
              id: item.id,
              title: item.title,
              updatedAt: item.updated_at,
              runState: item.run_state,
              ...(item.latest_message?.raw_message
                ? { preview: item.latest_message.raw_message.slice(0, 120) }
                : {}),
            }));
        }
      }

      return {
        connected: true,
        signedIn: true,
        anotherMeAvailable: Boolean(roomId),
        anotherMeName,
        ...(roomId ? { anotherMeRoomId: roomId } : {}),
        ...(runtimeType ? { runtimeType } : {}),
        ...(model ? { model } : {}),
        ...(primaryReasoningEffort ? { primaryReasoningEffort } : {}),
        allowedReasoningEfforts,
        askReasoningEffort,
        recentQuickAsks,
        ...(!roomId
          ? { error: this.#t(quickNoteMessages.anotherMeUnavailable) }
          : {}),
      };
    } catch (error) {
      this.#ctx?.log.warn("quick_panel.context_failed", {
        error: String(error),
      });
      const cached = this.#isScopeCurrent(scopeKey, epoch)
        ? this.#readAnotherMeCache(scopeKey)
        : undefined;
      return {
        connected: true,
        signedIn: true,
        anotherMeAvailable: Boolean(cached?.roomId),
        anotherMeName: cached?.name ?? DEFAULT_ANOTHER_ME_NAME,
        ...(cached?.roomId ? { anotherMeRoomId: cached.roomId } : {}),
        allowedReasoningEfforts: [],
        askReasoningEffort,
        recentQuickAsks: [],
        error: this.#t(quickNoteMessages.askFailed),
      };
    }
  }

  async #ensureAnotherMeRoomId(
    auth: AuthSession,
    epoch: number,
  ): Promise<
    | { readonly ok: true; readonly roomId: string }
    | { readonly ok: false; readonly message: string }
  > {
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    if (!this.#isScopeCurrent(scopeKey, epoch)) {
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
    const cached = this.#readAnotherMeCache(scopeKey);
    if (cached?.roomId) {
      return { ok: true, roomId: cached.roomId };
    }
    const res = await this.#request(
      auth,
      `/v0/tenants/${encodeURIComponent(auth.tenantId)}/another-me`,
    );
    if (res.status === 401) {
      if (this.#isScopeCurrent(scopeKey, epoch)) {
        this.#invalidateAnotherMeCache();
      }
      return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
    }
    if (!res.ok) {
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
    const anotherMe = (await res.json()) as AnotherMe;
    if (!anotherMe.room_id) {
      return {
        ok: false,
        message: this.#t(quickNoteMessages.anotherMeUnavailable),
      };
    }
    if (!this.#isScopeCurrent(scopeKey, epoch)) {
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
    this.#writeAnotherMeCache(scopeKey, epoch, anotherMe.room_id);
    return { ok: true, roomId: anotherMe.room_id };
  }

  async #askStart(rawInput: unknown): Promise<QuickPanelAskResult> {
    const parsed = askStartInput.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: this.#t(quickNoteMessages.empty) };
    }
    const epoch = this.#cacheEpoch;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth, epoch);
      if (!roomResult.ok) {
        return { ok: false, message: roomResult.message };
      }
      const chosenEffort =
        parsed.data.reasoningEffort ?? this.#configuredAskEffort();
      const body: SideChatCreateRequest = {
        initial_prompt: parsed.data.prompt,
        ephemeral: true,
        ...(chosenEffort !== "default"
          ? { reasoning_effort_override: chosenEffort }
          : {}),
      };
      const res = await this.#request(
        auth,
        `/v0/rooms/${encodeURIComponent(roomResult.roomId)}/side-chats`,
        { method: "POST", body },
      );
      if (res.status === 401) {
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      }
      if (!res.ok) {
        return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
      }
      const created = (await res.json()) as SideChatSummary;
      this.#ctx?.log.info("quick_panel.ask_started", {
        sideChatId: created.id,
        effort: created.reasoning_effort_override ?? "default",
      });
      const target: ActivePollTarget = {
        scopeKey,
        sideChatId: created.id,
        anotherMeRoomId: roomResult.roomId,
        title: created.title,
        ...(created.reasoning_effort_override
          ? { reasoningEffortOverride: created.reasoning_effort_override }
          : {}),
      };
      const snapshot = await this.#fetchAskSnapshot(auth, target, "queued");
      if (this.#isScopeCurrent(scopeKey, epoch)) {
        this.#startAskPolling(target);
      }
      return { ok: true, snapshot };
    } catch (error) {
      this.#ctx?.log.warn("quick_panel.ask_start_failed", {
        error: String(error),
      });
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
  }

  async #askFollowUp(rawInput: unknown): Promise<QuickPanelAskResult> {
    const parsed = askFollowUpInput.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: this.#t(quickNoteMessages.empty) };
    }
    const epoch = this.#cacheEpoch;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth, epoch);
      if (!roomResult.ok) {
        return { ok: false, message: roomResult.message };
      }
      const msgBody: MessageCreateRequest = {
        raw_message: parsed.data.prompt,
        segments: [{ type: "text", content: parsed.data.prompt }],
      };
      const res = await this.#request(
        auth,
        `/v0/rooms/${encodeURIComponent(parsed.data.sideChatId)}/messages`,
        { method: "POST", body: msgBody },
      );
      if (res.status === 401) {
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      }
      if (!res.ok) {
        return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
      }
      const target: ActivePollTarget =
        this.#pollTarget?.scopeKey === scopeKey &&
        this.#pollTarget.sideChatId === parsed.data.sideChatId
          ? this.#pollTarget
          : {
              scopeKey,
              sideChatId: parsed.data.sideChatId,
              anotherMeRoomId: roomResult.roomId,
              title:
                this.#pollTarget?.scopeKey === scopeKey
                  ? this.#pollTarget.title
                  : DEFAULT_ANOTHER_ME_NAME,
            };
      const snapshot = await this.#fetchAskSnapshot(auth, target, "queued");
      if (this.#isScopeCurrent(scopeKey, epoch)) {
        this.#startAskPolling(target);
      }
      return { ok: true, snapshot };
    } catch (error) {
      this.#ctx?.log.warn("quick_panel.ask_followup_failed", {
        error: String(error),
      });
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
  }

  async #askOpenRecent(rawSideChatId: unknown): Promise<QuickPanelAskResult> {
    const parsed = safeIdInput.safeParse(rawSideChatId);
    if (!parsed.success) {
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
    const epoch = this.#cacheEpoch;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth, epoch);
      if (!roomResult.ok) {
        return { ok: false, message: roomResult.message };
      }
      const target: ActivePollTarget = {
        scopeKey,
        sideChatId: parsed.data,
        anotherMeRoomId: roomResult.roomId,
        title: DEFAULT_ANOTHER_ME_NAME,
      };
      const snapshot = await this.#fetchAskSnapshot(auth, target, "idle");
      if (
        this.#isScopeCurrent(scopeKey, epoch) &&
        snapshot.runStatus !== "idle" &&
        snapshot.runStatus !== "failed"
      ) {
        this.#startAskPolling(target);
      } else {
        this.#stopAskPolling();
      }
      return { ok: true, snapshot };
    } catch (error) {
      this.#ctx?.log.warn("quick_panel.ask_open_recent_failed", {
        error: String(error),
      });
      return { ok: false, message: this.#t(quickNoteMessages.askFailed) };
    }
  }

  async #askPromote(rawSideChatId: unknown): Promise<QuickPanelPromoteResult> {
    const parsed = safeIdInput.safeParse(rawSideChatId);
    if (!parsed.success) {
      return { ok: false, message: this.#t(quickNoteMessages.promoteFailed) };
    }
    const epoch = this.#cacheEpoch;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth, epoch);
      if (!roomResult.ok) return { ok: false, message: roomResult.message };
      this.#stopAskPolling();
      const body: SideChatUpdateRequest = { promote: true };
      const res = await this.#request(
        auth,
        `/v0/rooms/${encodeURIComponent(roomResult.roomId)}/side-chats/${encodeURIComponent(parsed.data)}`,
        { method: "PATCH", body },
      );
      if (res.status === 401) {
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      }
      if (!res.ok) {
        return { ok: false, message: this.#t(quickNoteMessages.promoteFailed) };
      }
      this.#ctx?.log.info("quick_panel.ask_promoted", {
        sideChatId: parsed.data,
      });
      if (this.#isScopeCurrent(scopeKey, epoch)) {
        this.#openRoomInMainWindow(parsed.data);
        this.#close();
      }
      return { ok: true };
    } catch (error) {
      this.#ctx?.log.warn("quick_panel.ask_promote_failed", {
        error: String(error),
      });
      return { ok: false, message: this.#t(quickNoteMessages.promoteFailed) };
    }
  }

  async #dispatch(rawPrompt: unknown): Promise<QuickPanelDispatchResult> {
    const parsed = promptInput.safeParse(rawPrompt);
    if (!parsed.success) {
      return { ok: false, message: this.#t(quickNoteMessages.empty) };
    }
    const epoch = this.#cacheEpoch;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    const scopeKey = anotherMeScopeKey(auth.serverUrl, auth.tenantId);
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth, epoch);
      if (!roomResult.ok) return { ok: false, message: roomResult.message };
      // Dispatch creates a regular visible Side Chat with no reasoning effort
      // override so it runs directly on Another Me's primary model and harness.
      const body: SideChatCreateRequest = { initial_prompt: parsed.data };
      const res = await this.#request(
        auth,
        `/v0/rooms/${encodeURIComponent(roomResult.roomId)}/side-chats`,
        { method: "POST", body },
      );
      if (res.status === 401) {
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      }
      if (!res.ok) {
        return {
          ok: false,
          message: this.#t(quickNoteMessages.dispatchFailed),
        };
      }
      const created = (await res.json()) as SideChatSummary;
      this.#ctx?.log.info("quick_panel.task_dispatched", {
        sideChatId: created.id,
      });
      if (this.#isScopeCurrent(scopeKey, epoch)) this.#closeSoon();
      return { ok: true, sideChatId: created.id, title: created.title };
    } catch (error) {
      this.#ctx?.log.warn("quick_panel.dispatch_failed", {
        error: String(error),
      });
      return { ok: false, message: this.#t(quickNoteMessages.dispatchFailed) };
    }
  }

  async #fetchAskSnapshot(
    auth: AuthSession,
    target: ActivePollTarget,
    fallbackStatus: QuickPanelRunStatus,
  ): Promise<QuickPanelAskSnapshot> {
    const encodedRoom = encodeURIComponent(target.sideChatId);
    const [messagesRes, statusesRes] = await Promise.all([
      this.#request(auth, `/v0/rooms/${encodedRoom}/messages`),
      this.#request(auth, `/v0/rooms/${encodedRoom}/run-statuses`),
    ]);
    let messages: QuickPanelAskMessage[] = [];
    if (messagesRes.ok) {
      const page = (await messagesRes.json()) as Partial<MessagePage>;
      messages = (page.items ?? [])
        .filter((msg) => msg.message_kind === "conversation")
        .map((msg) => toQuickPanelMessage(msg));
    }
    let runStatus: QuickPanelRunStatus = fallbackStatus;
    let error: string | undefined;
    let activityTitle: string | undefined;
    if (statusesRes.ok) {
      const list = (await statusesRes.json()) as Partial<RoomRunStatusList>;
      const derived = deriveRunStatus(list.items ?? [], fallbackStatus);
      runStatus = derived.runStatus;
      error = derived.error;
      activityTitle = derived.activityTitle;
    }
    return {
      sideChatId: target.sideChatId,
      title: target.title,
      ...(target.reasoningEffortOverride
        ? { reasoningEffortOverride: target.reasoningEffortOverride }
        : {}),
      runStatus,
      ...(activityTitle ? { activityTitle } : {}),
      ...(error ? { error } : {}),
      messages,
    };
  }

  #startAskPolling(target: ActivePollTarget): void {
    this.#stopAskPolling();
    if (this.#stopping || !this.#liveWindow()) return;
    this.#pollTarget = target;
    this.#pollTimer = setInterval(() => {
      void this.#pollOnce();
    }, ASK_POLL_INTERVAL_MS);
    this.#pollTimer.unref?.();
  }

  async #pollOnce(): Promise<void> {
    if (this.#pollInFlight || this.#stopping || !this.#pollTarget) return;
    if (!this.#liveWindow()) return;
    const target = this.#pollTarget;
    const epoch = this.#cacheEpoch;
    this.#pollInFlight = true;
    try {
      const authResult = await this.#resolveAuth();
      if (
        !authResult.ok ||
        !this.#isScopeCurrent(target.scopeKey, epoch) ||
        anotherMeScopeKey(
          authResult.auth.serverUrl,
          authResult.auth.tenantId,
        ) !== target.scopeKey
      ) {
        if (this.#pollTarget === target) this.#stopAskPolling();
        return;
      }
      const snapshot = await this.#fetchAskSnapshot(
        authResult.auth,
        target,
        "idle",
      );
      const win = this.#liveWindow();
      if (
        !this.#isScopeCurrent(target.scopeKey, epoch) ||
        this.#pollTarget !== target ||
        !win
      ) {
        return;
      }
      this.#sendToWindow(win, QUICK_NOTE_IPC.askSnapshot, snapshot);
      const hasAgentReply = snapshot.messages.some(
        (item) => item.authorKind === "agent",
      );
      if (
        snapshot.runStatus === "failed" ||
        (snapshot.runStatus === "idle" && hasAgentReply)
      ) {
        this.#stopAskPolling();
      }
    } catch {
      // Transient polling errors are retried on the next tick.
    } finally {
      this.#pollInFlight = false;
    }
  }

  #stopAskPolling(): void {
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
    this.#pollTarget = undefined;
  }

  #openRoomInMainWindow(roomId: string): void {
    if (this.#options.openInMainWindow) {
      this.#options.openInMainWindow(roomId);
      return;
    }
    const ctx = this.#ctx;
    if (!ctx) return;
    let windows: WindowManagerModule | undefined;
    try {
      windows = ctx.get<WindowManagerModule>("WindowManager");
    } catch {
      windows = undefined;
    }
    windows?.show();
    const tenantId = ctx.config.get().tenantId;
    if (tenantId) {
      windows?.navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
      );
    }
  }

  /**
   * Appends a sanitized note to today's Pocket Note using the same serialized
   * submit queue and conflict-retry path, without altering Quick Note window
   * visibility. Used by Point & Chat's zero-token quick action.
   *
   * Optional `beforeWrite` is invoked before auth and immediately before every
   * PUT (including 409 retries) so live privacy rule changes can abort in-flight
   * saves before any data is written.
   */
  savePocketNote(
    text: string,
    options?: {
      readonly beforeWrite?: () =>
        | { readonly allow: true }
        | { readonly allow: false; readonly message?: string };
    },
  ): Promise<QuickNoteResult> {
    const run = this.#submitQueue.then(async (): Promise<QuickNoteResult> => {
      if (!this.#ctx || this.#stopping) {
        return { ok: false, message: "Pocket Notes are unavailable." };
      }
      const parsed = noteInput.safeParse(text);
      if (!parsed.success) {
        return { ok: false, message: this.#t(quickNoteMessages.tooLong) };
      }
      const note = parsed.data.trim();
      if (!note) {
        return { ok: false, message: this.#t(quickNoteMessages.empty) };
      }
      const preQueueCheck = options?.beforeWrite?.();
      if (preQueueCheck && !preQueueCheck.allow) {
        return {
          ok: false,
          message:
            preQueueCheck.message ||
            "Protected content is blocked by local privacy guardrails.",
        };
      }
      try {
        return await this.#appendToToday(note, options?.beforeWrite);
      } catch (error) {
        this.#ctx?.log.warn("quick_note.external_save_failed", {
          error: String(error),
        });
        return { ok: false, message: this.#t(quickNoteMessages.saveFailed) };
      }
    });
    this.#submitQueue = run.catch(() => undefined);
    return run;
  }

  #submit(value: unknown): Promise<QuickNoteResult> {
    const run = this.#submitQueue.then(async (): Promise<QuickNoteResult> => {
      const parsed = noteInput.safeParse(value);
      if (!parsed.success)
        return { ok: false, message: this.#t(quickNoteMessages.tooLong) };
      const note = parsed.data.trim();
      if (!note)
        return { ok: false, message: this.#t(quickNoteMessages.empty) };
      try {
        const result = await this.#appendToToday(note);
        if (result.ok) this.#closeSoon();
        return result;
      } catch (error) {
        this.#ctx?.log.warn("quick_note.failed", { error: String(error) });
        return { ok: false, message: this.#t(quickNoteMessages.saveFailed) };
      }
    });
    this.#submitQueue = run.catch(() => undefined);
    return run;
  }

  async #appendToToday(
    note: string,
    beforeWrite?: () =>
      | { readonly allow: true }
      | { readonly allow: false; readonly message?: string },
  ): Promise<QuickNoteResult> {
    const ctx = this.#ctx!;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) return { ok: false, message: authResult.message };
    const { auth } = authResult;
    const base = `/v0/tenants/${encodeURIComponent(auth.tenantId)}/me/pocket-notes`;
    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      const preGetCheck = beforeWrite?.();
      if (preGetCheck && !preGetCheck.allow) {
        return {
          ok: false,
          message:
            preGetCheck.message ||
            "Protected content is blocked by local privacy guardrails.",
        };
      }
      const page = await this.#request(auth, base);
      if (page.status === 401)
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      if (!page.ok)
        return { ok: false, message: this.#t(quickNoteMessages.readFailed) };
      const body = (await page.json()) as PocketNotePage;
      if (typeof body.today !== "string" || !Array.isArray(body.items))
        return { ok: false, message: this.#t(quickNoteMessages.readFailed) };
      const todayItem = body.items.find((item) => item.date === body.today);
      const todayText = todayItem?.text ?? "";
      const expectedUpdatedAt =
        !todayItem || todayText === "" ? "" : todayItem.updated_at || undefined;
      const text = todayText ? `${todayText.trimEnd()}\n\n${note}` : note;
      if (text.length > MAXIMUM_NOTE_LENGTH)
        return {
          ok: false,
          message: this.#t(quickNoteMessages.tooLongForToday),
        };
      const prePutCheck = beforeWrite?.();
      if (prePutCheck && !prePutCheck.allow) {
        return {
          ok: false,
          message:
            prePutCheck.message ||
            "Protected content is blocked by local privacy guardrails.",
        };
      }
      const updateBody: PocketNoteUpdateRequest = {
        text,
        ...(expectedUpdatedAt !== undefined
          ? { expected_updated_at: expectedUpdatedAt }
          : {}),
      };
      const saved = await this.#request(auth, `${base}/today`, {
        method: "PUT",
        body: updateBody,
      });
      if (saved.status === 401)
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      if (saved.status === 409) {
        if (attempt < MAX_CONFLICT_RETRIES) continue;
        return {
          ok: false,
          message: this.#t(quickNoteMessages.conflictRetryFailed),
        };
      }
      if (!saved.ok)
        return { ok: false, message: this.#t(quickNoteMessages.saveFailed) };
      let updatedAt: string | undefined;
      let savedDate = body.today;
      try {
        const savedNote = (await saved.json()) as Partial<PocketNote>;
        if (typeof savedNote.date === "string" && savedNote.date)
          savedDate = savedNote.date;
        if (typeof savedNote.updated_at === "string" && savedNote.updated_at)
          updatedAt = savedNote.updated_at;
      } catch {
        // Older responses without a JSON body still saved successfully.
      }
      ctx.log.info("quick_note.saved", {});
      ctx.bus.emit("pocket-note.updated", {
        tenantId: auth.tenantId,
        date: savedDate,
        ...(updatedAt ? { updatedAt } : {}),
      });
      return { ok: true };
    }
    return {
      ok: false,
      message: this.#t(quickNoteMessages.conflictRetryFailed),
    };
  }

  #closeSoon(): void {
    this.#clearCloseTimer();
    if (this.#stopping || !this.#liveWindow()) return;
    this.#autoClosePending = true;
    if (this.#autoClosePaused) return;
    this.#armCloseTimer();
  }

  #armCloseTimer(): void {
    this.#clearCloseTimer();
    if (
      this.#stopping ||
      !this.#autoClosePending ||
      this.#autoClosePaused ||
      !this.#liveWindow()
    ) {
      return;
    }
    this.#closeTimer = setTimeout(() => {
      this.#closeTimer = undefined;
      this.#autoClosePending = false;
      this.#autoClosePaused = false;
      if (this.#stopping) return;
      this.#closeWindow();
    }, AUTO_CLOSE_MS);
    this.#closeTimer.unref?.();
  }

  #resetAutoClose(): void {
    this.#autoClosePending = false;
    this.#autoClosePaused = false;
    this.#clearCloseTimer();
  }

  #clearCloseTimer(): void {
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.#closeTimer = undefined;
  }

  #close(): void {
    this.#stopAskPolling();
    this.#resetAutoClose();
    this.#closeWindow();
  }

  #session(): Session {
    return attachAirgapSessionGuard(session.fromPartition(PARTITION));
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #serve(request: Request): Response {
    const url = new URL(request.url);
    if (url.host !== "quick-note") return new Response(null, { status: 404 });
    if (url.pathname === "/geist.woff2") return shellGeistFontResponse();
    if (url.pathname !== "/" && url.pathname !== "") {
      return new Response(null, { status: 404 });
    }
    const page = localizePage(
      quickNoteHtml,
      messagesHtml,
      quickNoteMessages,
      this.#ctx!.get<LanguageModule>("Language").current(),
    );
    return new Response(page, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}

function toQuickPanelMessage(msg: Message): QuickPanelAskMessage {
  return {
    id: msg.id,
    authorKind: msg.author?.kind === "agent" ? "agent" : "human",
    authorName: msg.author?.display_name || DEFAULT_ANOTHER_ME_NAME,
    body: msg.raw_message ?? "",
    createdAt: msg.created_at ?? "",
    ...(msg.card?.title ? { cardTitle: msg.card.title } : {}),
  };
}

function deriveRunStatus(
  runs: readonly RoomRunStatus[],
  fallback: QuickPanelRunStatus,
): {
  readonly runStatus: QuickPanelRunStatus;
  readonly activityTitle?: string;
  readonly error?: string;
} {
  if (runs.length === 0) {
    return { runStatus: fallback };
  }
  const active = runs.find((run) => !run.replied && run.status === "active");
  if (active) {
    if (active.queued) {
      return {
        runStatus: "queued",
        ...(active.visibility_title
          ? { activityTitle: active.visibility_title }
          : {}),
      };
    }
    return {
      runStatus: "working",
      ...(active.visibility_title
        ? { activityTitle: active.visibility_title }
        : {}),
    };
  }
  const failed = runs.find((run) => run.status === "aborted" || run.failure);
  if (failed && failed.failure) {
    return {
      runStatus: "failed",
      error: failed.failure.detail ?? failed.failure.code,
    };
  }
  return { runStatus: "idle" };
}
