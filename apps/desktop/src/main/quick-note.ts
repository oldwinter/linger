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
  type QuickPanelMode,
  type QuickPanelPromoteResult,
  type QuickPanelRecentItem,
  type QuickPanelRunStatus,
} from "../shared/quick-note.js";
import messagesHtml from "../shell/messages.html";
import quickNoteHtml from "../shell/quick-note.html";
import { quickNoteMessages } from "../shell/quick-note.messages.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import {
  BLUR_DISMISS_GRACE_MS,
  clampQuickPanelContentHeight,
  FALLBACK_QUICK_PANEL_WORK_AREA,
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
  readonly sideChatId: string;
  readonly anotherMeRoomId: string;
  title: string;
  reasoningEffortOverride?: string;
}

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
  #closeTimer: NodeJS.Timeout | undefined;
  #autoClosePending = false;
  #autoClosePaused = false;
  #submitQueue: Promise<unknown> = Promise.resolve();
  #cachedAnotherMeRoomId: string | undefined;
  #cachedAnotherMeName = DEFAULT_ANOTHER_ME_NAME;
  #pollTimer: NodeJS.Timeout | undefined;
  #pollInFlight = false;
  #pollTarget: ActivePollTarget | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: QuickNoteOptions) {
    this.#options = options;
    this.#fetch = options.fetcher ?? ((...args) => fetch(...args));
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#moduleSuspended = Boolean(
      ctx.config.get().coreModules?.disabledIds?.includes("quick-capture"),
    );
    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    const fromCapture = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
      event.sender === this.#window?.webContents &&
      !!event.senderFrame?.url.startsWith(QUICK_NOTE_URL);

    const cancel = (event: IpcMainEvent): void => {
      if (!fromCapture(event)) return;
      this.#close();
    };
    const cancelAutoClose = (event: IpcMainEvent): void => {
      if (!fromCapture(event)) return;
      this.#autoClosePending = false;
      this.#autoClosePaused = false;
      this.#clearCloseTimer();
    };
    const setAutoClosePaused = (event: IpcMainEvent, paused: unknown): void => {
      if (!fromCapture(event) || typeof paused !== "boolean") return;
      this.#autoClosePaused = paused;
      if (paused) {
        this.#clearCloseTimer();
      } else if (this.#autoClosePending) {
        this.#armCloseTimer();
      }
    };
    const askStopPolling = (event: IpcMainEvent): void => {
      if (!fromCapture(event)) return;
      this.#stopAskPolling();
    };
    const openRoom = (event: IpcMainEvent, roomId: unknown): void => {
      if (!fromCapture(event)) return;
      const parsed = safeIdInput.safeParse(roomId);
      if (!parsed.success) return;
      this.#openRoomInMainWindow(parsed.data);
      this.#close();
    };
    const startPointChat = (event: IpcMainEvent): void => {
      if (!fromCapture(event)) return;
      this.#close();
      try {
        const pointChat = this.#ctx?.get<
          Module & { startSession?: () => Promise<unknown> }
        >("PointChat");
        void pointChat?.startSession?.();
      } catch {
        // PointChat module may be absent in isolated tests.
      }
    };
    const resize = (event: IpcMainEvent, height: unknown): void => {
      if (!fromCapture(event) || typeof height !== "number") return;
      if (!Number.isFinite(height)) return;
      const win = this.#window;
      if (!win || win.isDestroyed()) return;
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
    };

    ipcMain.handle(
      QUICK_NOTE_IPC.submit,
      (event: IpcMainInvokeEvent, text: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#submit(text);
      },
    );
    ipcMain.handle(QUICK_NOTE_IPC.getContext, (event: IpcMainInvokeEvent) => {
      if (!fromCapture(event)) throw new Error("Not allowed");
      return this.#getContext();
    });
    ipcMain.handle(
      QUICK_NOTE_IPC.setAskEffort,
      (event: IpcMainInvokeEvent, effort: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#setAskEffort(effort);
      },
    );
    ipcMain.handle(
      QUICK_NOTE_IPC.askStart,
      (event: IpcMainInvokeEvent, input: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#askStart(input);
      },
    );
    ipcMain.handle(
      QUICK_NOTE_IPC.askFollowUp,
      (event: IpcMainInvokeEvent, input: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#askFollowUp(input);
      },
    );
    ipcMain.handle(
      QUICK_NOTE_IPC.askOpenRecent,
      (event: IpcMainInvokeEvent, sideChatId: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#askOpenRecent(sideChatId);
      },
    );
    ipcMain.handle(
      QUICK_NOTE_IPC.askPromote,
      (event: IpcMainInvokeEvent, sideChatId: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#askPromote(sideChatId);
      },
    );
    ipcMain.handle(
      QUICK_NOTE_IPC.dispatch,
      (event: IpcMainInvokeEvent, prompt: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#dispatch(prompt);
      },
    );

    ipcMain.on(QUICK_NOTE_IPC.cancel, cancel);
    ipcMain.on(QUICK_NOTE_IPC.cancelAutoClose, cancelAutoClose);
    ipcMain.on(QUICK_NOTE_IPC.setAutoClosePaused, setAutoClosePaused);
    ipcMain.on(QUICK_NOTE_IPC.askStopPolling, askStopPolling);
    ipcMain.on(QUICK_NOTE_IPC.openRoom, openRoom);
    ipcMain.on(QUICK_NOTE_IPC.startPointChat, startPointChat);
    ipcMain.on(QUICK_NOTE_IPC.resize, resize);

    this.#unsubscribe.push(
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.submit),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.getContext),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.setAskEffort),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.askStart),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.askFollowUp),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.askOpenRecent),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.askPromote),
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.dispatch),
      () => ipcMain.removeListener(QUICK_NOTE_IPC.cancel, cancel),
      () =>
        ipcMain.removeListener(QUICK_NOTE_IPC.cancelAutoClose, cancelAutoClose),
      () =>
        ipcMain.removeListener(
          QUICK_NOTE_IPC.setAutoClosePaused,
          setAutoClosePaused,
        ),
      () =>
        ipcMain.removeListener(QUICK_NOTE_IPC.askStopPolling, askStopPolling),
      () => ipcMain.removeListener(QUICK_NOTE_IPC.openRoom, openRoom),
      () =>
        ipcMain.removeListener(QUICK_NOTE_IPC.startPointChat, startPointChat),
      () => ipcMain.removeListener(QUICK_NOTE_IPC.resize, resize),
      () => pages.protocol.unhandle("app"),
      onShellThemeChange((colors) => {
        if (
          this.#window &&
          !this.#window.isDestroyed() &&
          !quickPanelUsesTransparency(this.#platform)
        ) {
          this.#window.setBackgroundColor(colors.content);
        }
      }),
      ctx.bus.on("language.changed", () => {
        if (this.#window && !this.#window.isDestroyed()) {
          const currentLanguage = ctx.get<LanguageModule>("Language").current();
          this.#window.setTitle(this.#titleForMode(this.#mode));
          this.#window.webContents.send(
            QUICK_NOTE_IPC.languageChanged,
            resolvePageMessages(quickNoteMessages, currentLanguage),
          );
        }
      }),
    );
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#stopAskPolling();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#resetAutoClose();
    this.#window?.destroy();
    this.#window = undefined;
  }

  setModuleSuspended(suspended: boolean): void {
    if (this.#moduleSuspended === suspended) return;
    this.#moduleSuspended = suspended;
    if (suspended) {
      this.#stopAskPolling();
      this.#resetAutoClose();
      this.#window?.destroy();
      this.#window = undefined;
    }
  }

  isWindowAlive(): boolean {
    return Boolean(this.#window && !this.#window.isDestroyed());
  }

  toggle(mode: QuickPanelMode = "ask"): void {
    if (this.#moduleSuspended) return;
    if (
      this.#window &&
      !this.#window.isDestroyed() &&
      this.#window.isVisible?.() &&
      this.#window.isFocused?.() &&
      this.#mode === mode
    ) {
      this.#close();
      return;
    }
    this.show(mode);
  }

  show(mode: QuickPanelMode = "note"): void {
    if (!this.#ctx || this.#stopping || this.#moduleSuspended) return;
    this.#mode = mode;
    this.#resetAutoClose();
    this.#ctx.bus.emit("quick-panel.shown", mode);
    if (this.#window && !this.#window.isDestroyed()) {
      const wasHidden =
        typeof this.#window.isVisible === "function" &&
        !this.#window.isVisible();
      if (wasHidden) {
        this.#repositionToCursorDisplay(this.#window);
      }
      this.#lastShownAt = this.#now();
      this.#window.setTitle(this.#titleForMode(mode));
      this.#window.webContents.send(QUICK_NOTE_IPC.modeChanged, mode);
      this.#window.show();
      this.#window.focus();
      return;
    }
    const baseOptions = quickPanelWindowOptions(
      this.#platform,
      QUICK_PANEL_DEFAULT_HEIGHT,
      this.#titleForMode(mode),
      currentShellColors().content,
    );
    const inset = quickPanelShadowInset(this.#platform);
    const workArea = this.#cursorWorkArea();
    const pos = quickPanelPosition(
      {
        width: baseOptions.width ?? QUICK_PANEL_WIDTH,
        height: baseOptions.height ?? QUICK_PANEL_DEFAULT_HEIGHT,
      },
      workArea,
      inset,
    );
    const window = new BrowserWindow({
      ...baseOptions,
      x: pos.x,
      y: pos.y,
      webPreferences: {
        preload: this.#options.preload,
        session: this.#session(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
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
        window.webContents.send(QUICK_NOTE_IPC.modeChanged, this.#mode);
      }
    });
    window.once("ready-to-show", () => {
      if (this.#stopping || window.isDestroyed()) return;
      this.#lastShownAt = this.#now();
      window.show();
      window.focus();
    });
    window.on("blur", () => {
      this.#handleBlur(window);
    });
    window.on("closed", () => {
      if (this.#window === window) this.#window = undefined;
      this.#stopAskPolling();
      this.#resetAutoClose();
    });
    this.#window = window;
    void window.loadURL(QUICK_NOTE_URL).catch(() => undefined);
  }

  #cursorWorkArea(): QuickPanelWorkArea {
    try {
      const point = screen?.getCursorScreenPoint?.();
      const display =
        (point ? screen?.getDisplayNearestPoint?.(point) : undefined) ??
        screen?.getPrimaryDisplay?.();
      return display?.workArea ?? FALLBACK_QUICK_PANEL_WORK_AREA;
    } catch {
      return FALLBACK_QUICK_PANEL_WORK_AREA;
    }
  }

  #workAreaForBounds(bounds: QuickPanelWorkArea): QuickPanelWorkArea {
    try {
      const display =
        screen?.getDisplayMatching?.(bounds) ?? screen?.getPrimaryDisplay?.();
      return display?.workArea ?? FALLBACK_QUICK_PANEL_WORK_AREA;
    } catch {
      return FALLBACK_QUICK_PANEL_WORK_AREA;
    }
  }

  #repositionToCursorDisplay(win: BrowserWindow): void {
    if (
      typeof win.getBounds !== "function" ||
      typeof win.setBounds !== "function"
    ) {
      return;
    }
    const current = win.getBounds();
    const workArea = this.#cursorWorkArea();
    const pos = quickPanelPosition(
      { width: current.width, height: current.height },
      workArea,
      quickPanelShadowInset(this.#platform),
    );
    win.setBounds({
      x: pos.x,
      y: pos.y,
      width: current.width,
      height: current.height,
    });
  }

  #handleBlur(win: BrowserWindow): void {
    if (this.#stopping || this.#window !== win || win.isDestroyed()) return;
    if (this.#now() - this.#lastShownAt < BLUR_DISMISS_GRACE_MS) return;
    this.#stopAskPolling();
    this.#resetAutoClose();
    if (typeof win.hide === "function") {
      win.hide();
    } else {
      win.close();
    }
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
      return {
        ok: false,
        reason: "not_connected",
        message: this.#t(quickNoteMessages.notConnected),
      };
    }
    const cookie = await this.#options.sessionCookie(serverUrl);
    if (!cookie) {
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

      this.#cachedAnotherMeRoomId = roomId;
      this.#cachedAnotherMeName = anotherMeName;

      let recentQuickAsks: readonly QuickPanelRecentItem[] = [];
      if (roomId) {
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
      return {
        connected: true,
        signedIn: true,
        anotherMeAvailable: Boolean(this.#cachedAnotherMeRoomId),
        anotherMeName: this.#cachedAnotherMeName,
        ...(this.#cachedAnotherMeRoomId
          ? { anotherMeRoomId: this.#cachedAnotherMeRoomId }
          : {}),
        allowedReasoningEfforts: [],
        askReasoningEffort,
        recentQuickAsks: [],
        error: this.#t(quickNoteMessages.askFailed),
      };
    }
  }

  async #ensureAnotherMeRoomId(
    auth: AuthSession,
  ): Promise<
    | { readonly ok: true; readonly roomId: string }
    | { readonly ok: false; readonly message: string }
  > {
    if (this.#cachedAnotherMeRoomId) {
      return { ok: true, roomId: this.#cachedAnotherMeRoomId };
    }
    const res = await this.#request(
      auth,
      `/v0/tenants/${encodeURIComponent(auth.tenantId)}/another-me`,
    );
    if (res.status === 401) {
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
    this.#cachedAnotherMeRoomId = anotherMe.room_id;
    return { ok: true, roomId: anotherMe.room_id };
  }

  async #askStart(rawInput: unknown): Promise<QuickPanelAskResult> {
    const parsed = askStartInput.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: this.#t(quickNoteMessages.empty) };
    }
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth);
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
        sideChatId: created.id,
        anotherMeRoomId: roomResult.roomId,
        title: created.title,
        ...(created.reasoning_effort_override
          ? { reasoningEffortOverride: created.reasoning_effort_override }
          : {}),
      };
      const snapshot = await this.#fetchAskSnapshot(auth, target, "queued");
      this.#startAskPolling(target);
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
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth);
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
        this.#pollTarget?.sideChatId === parsed.data.sideChatId
          ? this.#pollTarget
          : {
              sideChatId: parsed.data.sideChatId,
              anotherMeRoomId: roomResult.roomId,
              title: this.#pollTarget?.title ?? DEFAULT_ANOTHER_ME_NAME,
            };
      const snapshot = await this.#fetchAskSnapshot(auth, target, "queued");
      this.#startAskPolling(target);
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
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth);
      if (!roomResult.ok) {
        return { ok: false, message: roomResult.message };
      }
      const target: ActivePollTarget = {
        sideChatId: parsed.data,
        anotherMeRoomId: roomResult.roomId,
        title: DEFAULT_ANOTHER_ME_NAME,
      };
      const snapshot = await this.#fetchAskSnapshot(auth, target, "idle");
      if (snapshot.runStatus !== "idle" && snapshot.runStatus !== "failed") {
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
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth);
      if (!roomResult.ok) {
        return { ok: false, message: roomResult.message };
      }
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
      this.#openRoomInMainWindow(parsed.data);
      this.#close();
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
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) {
      return { ok: false, message: authResult.message };
    }
    const { auth } = authResult;
    try {
      const roomResult = await this.#ensureAnotherMeRoomId(auth);
      if (!roomResult.ok) {
        return { ok: false, message: roomResult.message };
      }
      // Dispatch creates a regular visible Side Chat with no reasoning effort
      // override so it runs directly on Another Me's primary model and harness.
      const body: SideChatCreateRequest = {
        initial_prompt: parsed.data,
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
        return {
          ok: false,
          message: this.#t(quickNoteMessages.dispatchFailed),
        };
      }
      const created = (await res.json()) as SideChatSummary;
      this.#ctx?.log.info("quick_panel.task_dispatched", {
        sideChatId: created.id,
      });
      this.#closeSoon();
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
    if (this.#stopping || !this.#window || this.#window.isDestroyed()) return;
    this.#pollTarget = target;
    this.#pollTimer = setInterval(() => {
      void this.#pollOnce();
    }, ASK_POLL_INTERVAL_MS);
    this.#pollTimer.unref?.();
  }

  async #pollOnce(): Promise<void> {
    if (
      this.#pollInFlight ||
      this.#stopping ||
      !this.#pollTarget ||
      !this.#window ||
      this.#window.isDestroyed()
    ) {
      return;
    }
    const target = this.#pollTarget;
    this.#pollInFlight = true;
    try {
      const authResult = await this.#resolveAuth();
      if (!authResult.ok) {
        this.#stopAskPolling();
        return;
      }
      const snapshot = await this.#fetchAskSnapshot(
        authResult.auth,
        target,
        "idle",
      );
      if (
        this.#stopping ||
        this.#pollTarget?.sideChatId !== target.sideChatId ||
        !this.#window ||
        this.#window.isDestroyed()
      ) {
        return;
      }
      this.#window.webContents.send(QUICK_NOTE_IPC.askSnapshot, snapshot);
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

  async #appendToToday(note: string): Promise<QuickNoteResult> {
    const ctx = this.#ctx!;
    const authResult = await this.#resolveAuth();
    if (!authResult.ok) return { ok: false, message: authResult.message };
    const { auth } = authResult;
    const base = `/v0/tenants/${encodeURIComponent(auth.tenantId)}/me/pocket-notes`;
    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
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
    if (this.#stopping || !this.#window || this.#window.isDestroyed()) return;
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
      !this.#window ||
      this.#window.isDestroyed()
    ) {
      return;
    }
    this.#closeTimer = setTimeout(() => {
      this.#closeTimer = undefined;
      this.#autoClosePending = false;
      this.#autoClosePaused = false;
      if (this.#stopping) return;
      this.#window?.close();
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
    this.#window?.close();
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
