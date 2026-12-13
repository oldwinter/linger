import { randomUUID } from "node:crypto";

import {
  session,
  type BrowserWindow,
  type Session,
  type WebContents,
} from "electron";

import {
  DEFAULT_POINT_CHAT_SETTINGS,
  POINT_CHAT_IPC,
  type PointChatAgentOption,
  type PointChatBounds,
  type PointChatCaptureMode,
  type PointChatCardState,
  type PointChatHoverPayload,
  type PointChatPlatform,
  type PointChatSettings,
  type PointChatSettingsPatch,
  type PointChatSettingsState,
  type PointChatStage,
  type PointChatTargetCapture,
  type PointChatTurnMessage,
} from "../../shared/point-chat.js";
import {
  attachAirgapSessionGuard,
  isDesktopAirgapEnabled,
} from "../airgap-guard.js";
import { headlessDisplay } from "../headless.js";
import type { LanguageModule } from "../language.js";
import type { Module, ModuleContext } from "../modules.js";
import { onShellThemeChange } from "../shell-theme.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import {
  buildOptimisticTurnMessage,
  buildTargetCaptureRecord,
  projectCaptureForCardState,
  type SanitizedPointChatCaptureFields,
} from "./context-envelope.js";
import * as ch from "./controller-helpers.js";
import type {
  LocalCapturePreview,
  OverlayEntry,
} from "./controller-helpers.js";
import {
  FALLBACK_POINT_CHAT_WORK_AREA,
  POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_WIDTH,
  POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_WIDTH,
  computeAnchoredCardBounds,
  normalizePointChatPlatform,
  pointChatCardShadowInset,
  pointChatCardSurface,
  pointChatCardUsesTransparency,
  type PointChatAnchorPlacement,
} from "./geometry.js";
import {
  registerPointChatWindowIpc,
  type PointChatDesktopHost,
} from "./ipc.js";
import {
  installPointChatPermissionHandlers,
  servePointChatProtocolRequest,
} from "./panel-helpers.js";
import {
  loadPointNativeBridge,
  type PointNativeBridge,
  type PointNativeBridgeLoadOptions,
} from "./native-bridge-types.js";
import {
  AppIconCache,
  type CroppedScreenshot,
  type ScreenCropDeps,
} from "./screen-crop.js";
import {
  PointChatService,
  type PointChatActiveRunInfo,
  type PointChatWatchSnapshot,
} from "./service.js";
import { resolvePointChatLocalePayload } from "./shell-assets.js";

export const POINT_CHAT_PARTITION = "linger-point-chat";
const CAPTURE_HIDE_DELAY_MS = 18;
const OPTIMISTIC_PENDING_GRACE_MS = 6_000;
const DICTATION_ARM_WINDOW_MS = 10_000;
const MAX_HOVER_CACHE = 16;

export interface PointChatControllerOptions {
  readonly overlayPreload: string;
  readonly cardPreload: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly permissions?: DesktopPermissionHost;
  readonly platform?: NodeJS.Platform;
  readonly fetcher?: typeof fetch;
  readonly nativeBridge?: PointNativeBridge;
  readonly nativeBridgeOptions?: PointNativeBridgeLoadOptions;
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
  #sessionGen = 0;
  #commitInFlight = false;
  #submitInFlight = false;
  #submitSeq = 0;
  #repointing = false;
  #preRepointStage: "composer" | "chat" = "composer";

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
  #sideChatAgentActorId: string | null = null;
  #activeHoverToken: string | null = null;
  #activeHoverDisplayId: string | null = null;
  #lastHover: PointChatHoverPayload | null = null;
  readonly #hoverByToken = new Map<string, PointChatHoverPayload>();
  #pendingRunSinceMs: number | null = null;
  #pendingRunMinAgentMsgs = 0;
  #dictationArmedUntil = 0;
  readonly #localCapturePreviews: LocalCapturePreview[] = [];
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
      ch.createPointChatServiceForModule({
        ctx,
        sessionCookie: this.#options.sessionCookie,
        isAirgapEnabled: () => this.#isAirgapEnabled(),
        ...(this.#options.fetcher ? { fetcher: this.#options.fetcher } : {}),
        now: this.#now,
        uuid: this.#uuid,
      });

    this.#nativeBridge =
      this.#options.nativeBridge ??
      (await loadPointNativeBridge({
        ...this.#options.nativeBridgeOptions,
        log: ctx.log,
        excludePid: process.pid,
      }));

    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    this.#installPermissionHandlers(pages);

    const unregisterIpc = registerPointChatWindowIpc({
      isOverlaySender: (event) =>
        ch.isVerifiedPointChatSender(
          this.#overlayEntryBySender(event.sender)?.window.webContents,
          event,
          "/overlay",
        ),
      isCardSender: (event) =>
        ch.isVerifiedPointChatSender(
          this.#cardWindow?.webContents,
          event,
          "/chat",
        ),
      getOverlayStateForSender: (event) =>
        this.#overlayEntryBySender(event.sender)?.state ?? null,
      hoverAt: (input) => this.#handleHoverAt(input),
      adjustScope: (input) => this.#handleAdjustScope(input),
      commitElement: (input) => this.#handleCommitElement(input),
      commitRegion: (input) => this.#handleCommitRegion(input),
      openPermission: (kind) => this.#openPermission(kind),
      cancel: () => this.#handleOverlayCancel(),
      getCardState: () => this.getCardState(),
      selectAgent: (actorId) => this.#handleSelectAgent(actorId),
      toggleOption: (patch) => this.#handleToggleOption(patch),
      submit: (input) => this.#handleSubmit(input),
      cancelRun: () => this.#handleCancelRun(),
      repoint: () => this.#handleRepoint(),
      openInMain: () => this.#handleOpenInMain(),
      signIn: () => this.#handleSignIn(),
      armDictation: () => this.#handleArmDictation(),
      openExternalUrl: (url) =>
        ch.openExternalPointChatUrl(url, this.#isAirgapEnabled()),
      transcribeWav: (input) =>
        this.#service
          ? this.#service.transcribeWav(input)
          : Promise.resolve({
              ok: false as const,
              error: "Voice transcription is unavailable.",
            }),
      resizeCard: (size) =>
        this.#applyCardMorph(
          this.#stage === "chat" ? "chat" : "composer",
          size.height,
          size.width,
        ),
      close: () => this.cancelSession(),
    });

    const detachScreenListeners = ch.attachScreenTopologyListeners(() => {
      this.#handleDisplayTopologyChanged();
    });

    this.#unsubscribe.push(
      unregisterIpc,
      detachScreenListeners,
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
        ch.broadcastLanguageToPointChatWindows(
          this.#overlays,
          this.#cardWindow,
          resolvePointChatLocalePayload(
            ctx.get<LanguageModule>("Language").current(),
          ),
        );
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
    const next = ch.mergePointChatSettingsPatch(this.#readSettings(), patch);
    this.#includeScreenshot = next.includeScreenshot;
    this.#includeSurrounding = next.includeSurroundingContext;
    if (this.#stage === "idle" || this.#stage === "picking") {
      this.#selectedAgentActorId = next.defaultAgentActorId;
    }
    this.#ctx?.config.update({ pointChat: next });
    if (!next.enabled && this.#stage !== "idle") {
      this.cancelSession();
    }
    ch.syncGlobalPointChatShortcut(this.#ctx);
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
    const saved = this.#readSettings();
    if (!saved.enabled) {
      return {
        ok: false,
        error: "Point & Chat is disabled in Settings.",
      };
    }
    if (headlessDisplay()) {
      return { ok: false, error: "No display available." };
    }

    this.#sessionGen += 1;
    this.#commitInFlight = false;
    this.#submitInFlight = false;
    this.#repointing = false;
    ch.hideQuickPanelWindows(this.#ctx);
    this.#stopWatching();
    this.#destroyCardWindow();
    this.#destroyAllOverlays();

    this.#includeScreenshot = saved.includeScreenshot;
    this.#includeSurrounding = saved.includeSurroundingContext;
    this.#selectedAgentActorId = saved.defaultAgentActorId;
    this.#resetTransientSessionState("picking");

    this.#openPickingOverlays();
    void this.#nativeBridge?.warmup?.().catch(() => undefined);
    void this.#refreshAgents(false);
    this.#ctx.bus.emit("point-chat.state-changed");
    return { ok: true };
  }

  cancelSession(): void {
    this.#sessionGen += 1;
    this.#commitInFlight = false;
    this.#submitInFlight = false;
    this.#repointing = false;
    this.#stopWatching();
    this.#destroyAllOverlays();
    this.#destroyCardWindow();
    this.#resetTransientSessionState("idle");
    this.#ctx?.bus.emit("point-chat.state-changed");
  }

  #handleOverlayCancel(): void {
    if (
      this.#repointing &&
      this.#cardWindow &&
      !this.#cardWindow.isDestroyed() &&
      (this.#sideChatId || this.#capture)
    ) {
      this.#repointing = false;
      this.#sessionGen += 1;
      this.#commitInFlight = false;
      this.#clearHoverState();
      this.#destroyAllOverlays();
      this.#stage = this.#sideChatId ? "chat" : this.#preRepointStage;
      this.#cardWindow.show();
      this.#cardWindow.focus();
      this.#pushCardState();
      this.#ctx?.bus.emit("point-chat.state-changed");
      return;
    }
    this.cancelSession();
  }

  getCardState(): PointChatCardState {
    const perms = this.#probePermissions();
    const isTextOnly = this.#selectedAgent()?.supportsVision === false;
    const capture = projectCaptureForCardState({
      capture: this.#capture,
      isTextOnly,
      includeScreenshot: this.#includeScreenshot,
      screenshot: this.#pendingScreenshot,
    });

    return {
      stage: this.#stage,
      theme: ch.currentThemeKind(),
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
    this.#sideChatAgentActorId = null;
    this.#submitInFlight = false;
    this.#repointing = false;
    this.#clearHoverState();
    this.#pendingRunSinceMs = null;
    this.#pendingRunMinAgentMsgs = 0;
    this.#dictationArmedUntil = 0;
    this.#localCapturePreviews.length = 0;
    this.#messages = [];
    this.#activeRun = null;
    this.#error = null;
  }

  #clearHoverState(): void {
    this.#activeHoverToken = null;
    this.#activeHoverDisplayId = null;
    this.#lastHover = null;
    this.#hoverByToken.clear();
  }

  #rememberHover(payload: PointChatHoverPayload): void {
    this.#lastHover = payload;
    this.#activeHoverToken = payload.token ?? null;
    if (payload.token) {
      if (this.#hoverByToken.size >= MAX_HOVER_CACHE) {
        const oldest = this.#hoverByToken.keys().next().value;
        if (oldest !== undefined) this.#hoverByToken.delete(oldest);
      }
      this.#hoverByToken.set(payload.token, payload);
    }
  }

  #readSettings(): PointChatSettings {
    return ch.readPointChatSettingsFromContext(this.#ctx);
  }

  #isAirgapEnabled(): boolean {
    return this.#options.isAirgapEnabled?.() ?? isDesktopAirgapEnabled();
  }

  #probePermissions() {
    return ch.probeDesktopPermissions(
      this.#platform,
      this.#options.permissions,
    );
  }

  async #openPermission(
    kind: "accessibility" | "screen_recording" | "microphone",
  ): Promise<void> {
    await ch.openDesktopPermission(
      this.#platform,
      this.#options.permissions,
      kind,
    );
    this.#broadcastOverlayStates();
    this.#pushCardState();
  }

  #openPickingOverlays(): void {
    ch.createPickingOverlayWindows({
      platform: this.#platform,
      preload: this.#options.overlayPreload,
      session: this.#session(),
      perms: this.#probePermissions(),
      overlays: this.#overlays,
      isStopping: () => this.#stopping,
    });
  }

  #isPickingGen(gen: number): boolean {
    return (
      gen === this.#sessionGen &&
      !this.#stopping &&
      this.#stage === "picking" &&
      !this.#commitInFlight
    );
  }

  async #handleHoverAt(input: {
    readonly x: number;
    readonly y: number;
  }): Promise<PointChatHoverPayload | null> {
    if (!this.#isPickingGen(this.#sessionGen)) return null;
    const gen = this.#sessionGen;
    this.#activeHoverDisplayId = ch.focusOverlayAtPoint(
      this.#overlays,
      this.#activeHoverDisplayId,
      input.x,
      input.y,
    );
    const hit = await this.#nativeBridge?.hitTest(input.x, input.y, {
      excludePid: process.pid,
    });
    if (!this.#isPickingGen(gen)) return null;
    if (!hit?.found) {
      this.#activeHoverToken = null;
      this.#lastHover = null;
      this.#updateHoverAcrossOverlays(null);
      return null;
    }
    const payload = ch.buildHoverPayload(
      hit,
      await this.#iconCache.getIconDataUrl(hit.appPath),
    );
    if (!this.#isPickingGen(gen)) return null;
    this.#rememberHover(payload);
    this.#updateHoverAcrossOverlays(payload);
    return payload;
  }

  async #handleAdjustScope(input: {
    readonly token?: string;
    readonly delta: -1 | 1;
  }): Promise<PointChatHoverPayload | null> {
    if (!this.#isPickingGen(this.#sessionGen)) return null;
    const effectiveToken = input.token || this.#activeHoverToken;
    if (!effectiveToken) return null;
    const gen = this.#sessionGen;
    const hit = await this.#nativeBridge?.adjustScope(
      effectiveToken,
      input.delta,
    );
    if (!this.#isPickingGen(gen) || !hit?.found) return null;
    const payload = ch.buildHoverPayload(
      hit,
      await this.#iconCache.getIconDataUrl(hit.appPath),
    );
    if (!this.#isPickingGen(gen)) return null;
    this.#rememberHover(payload);
    this.#updateHoverAcrossOverlays(payload);
    return payload;
  }

  #updateHoverAcrossOverlays(hover: PointChatHoverPayload | null): void {
    ch.sendOverlayStatesToAll(this.#overlays, (state) => ({ ...state, hover }));
  }

  async #handleCommitElement(input: {
    token?: string;
    x: number;
    y: number;
    bounds: PointChatBounds;
    mode: "element" | "window";
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this.#stage !== "picking" || this.#stopping || this.#commitInFlight) {
      return { ok: false, error: "Selection is no longer active." };
    }
    const gen = this.#sessionGen;
    this.#commitInFlight = true;
    const matchedHover =
      (input.token ? this.#hoverByToken.get(input.token) : undefined) ??
      this.#lastHover;
    const hoverWasSecure = matchedHover?.isSecure === true;

    try {
      const inspected = await this.#nativeBridge?.inspect({
        ...(input.token ? { token: input.token } : {}),
        x: input.x,
        y: input.y,
        excludePid: process.pid,
      });
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }

      const mode: PointChatCaptureMode = inspected?.mode ?? input.mode;
      const isSecure = inspected
        ? inspected.isSecure || hoverWasSecure
        : hoverWasSecure;
      const suppressScreenshotReason:
        | PointChatTargetCapture["screenshotUnavailableReason"]
        | undefined =
        !inspected && mode === "element"
          ? isSecure
            ? "secure_field"
            : "capture_failed"
          : undefined;

      const sanitized = ch.sanitizeInspectedElement({
        inspected,
        matchedHover,
        mode,
        isSecure,
      });
      const appIconDataUrl =
        (await this.#iconCache.getIconDataUrl(inspected?.appPath)) ??
        matchedHover?.appIconDataUrl;
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }

      return await this.#finalizeCommit({
        gen,
        mode,
        bounds: inspected?.bounds ?? input.bounds,
        sanitized,
        appIconDataUrl,
        scopeDepth: inspected?.scopeDepth ?? matchedHover?.scopeDepth ?? 0,
        maxScopeDepth:
          inspected?.maxScopeDepth ?? matchedHover?.maxScopeDepth ?? 0,
        ...(suppressScreenshotReason ? { suppressScreenshotReason } : {}),
      });
    } finally {
      if (gen === this.#sessionGen) {
        this.#commitInFlight = false;
      }
    }
  }

  async #handleCommitRegion(input: {
    bounds: PointChatBounds;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this.#stage !== "picking" || this.#stopping || this.#commitInFlight) {
      return { ok: false, error: "Selection is no longer active." };
    }
    const gen = this.#sessionGen;
    this.#commitInFlight = true;
    try {
      const hint = await this.#nativeBridge?.windowAt?.(
        Math.round(input.bounds.x + input.bounds.width / 2),
        Math.round(input.bounds.y + input.bounds.height / 2),
        { excludePid: process.pid },
      );
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }
      const sanitized = ch.sanitizeRegionCaptureHint(hint, input.bounds);
      const appIconDataUrl = await this.#iconCache.getIconDataUrl(
        hint?.appPath,
      );
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }

      return await this.#finalizeCommit({
        gen,
        mode: "region",
        bounds: input.bounds,
        sanitized,
        appIconDataUrl,
        scopeDepth: 0,
        maxScopeDepth: 0,
      });
    } finally {
      if (gen === this.#sessionGen) {
        this.#commitInFlight = false;
      }
    }
  }

  async #finalizeCommit(input: {
    readonly gen: number;
    readonly mode: PointChatCaptureMode;
    readonly bounds: PointChatBounds;
    readonly sanitized: SanitizedPointChatCaptureFields;
    readonly appIconDataUrl?: string;
    readonly scopeDepth: number;
    readonly maxScopeDepth: number;
    readonly suppressScreenshotReason?: PointChatTargetCapture["screenshotUnavailableReason"];
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this.#stopping || input.gen !== this.#sessionGen) {
      return { ok: false, error: "Session cancelled." };
    }
    const { targetDisplay, targetDisplayId } =
      ch.pruneOverlaysOutsideTargetDisplay(this.#overlays, input.bounds);

    const targetOverlay = this.#overlays.get(targetDisplayId);
    const perms = this.#probePermissions();
    const { screenshot, unavailableReason: screenshotUnavailableReason } =
      await ch.captureCommitScreenshot({
        platform: this.#platform,
        bounds: input.bounds,
        mode: input.mode,
        isSecure: input.sanitized.isSecure,
        suppressReason: input.suppressScreenshotReason,
        includeScreenshot: this.#includeScreenshot,
        isTextOnly: this.#selectedAgent()?.supportsVision === false,
        perms,
        hideDelayMs: this.#captureHideDelayMs,
        targetOverlay,
        deps: this.#options.screenCropDeps,
        isAborted: () => this.#stopping || input.gen !== this.#sessionGen,
      });

    if (this.#stopping || input.gen !== this.#sessionGen) {
      return { ok: false, error: "Session cancelled." };
    }

    this.#repointing = false;
    this.#clearHoverState();
    ch.lockTargetOverlayWindow(targetOverlay, perms, input.bounds, input.mode);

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
    this.#openOrAnchorCardWindow(
      input.bounds,
      targetDisplay.workArea,
      nextStage,
    );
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

    this.#cardWindow = ch.createPointChatCardWindow({
      platform: this.#platform,
      bounds: anchored.bounds,
      preload: this.#options.cardPreload,
      session: this.#session(),
      isCurrent: (w) => this.#cardWindow === w,
      isStopping: () => this.#stopping,
      getCardState: () => this.getCardState(),
      onClosed: (w) => {
        if (this.#cardWindow !== w) return;
        this.#cardWindow = undefined;
        this.#sessionGen += 1;
        this.#commitInFlight = false;
        this.#repointing = false;
        this.#stopWatching();
        this.#destroyAllOverlays();
        this.#resetTransientSessionState("idle");
        this.#ctx?.bus.emit("point-chat.state-changed");
      },
    });
  }

  async #refreshAgents(forceRefresh: boolean): Promise<void> {
    if (!this.#service) return;
    const gen = this.#sessionGen;
    const resolved = await this.#service.resolveAgents({ forceRefresh });
    if (this.#stopping || gen !== this.#sessionGen) return;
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
    const anotherMe =
      this.#agents.find((a) => a.isAnotherMe) ?? this.#agents[0]!;
    if (
      this.#selectedAgentActorId === "another-me" ||
      !this.#agents.some((a) => a.actorId === this.#selectedAgentActorId)
    ) {
      this.#selectedAgentActorId = anotherMe.actorId;
    }
  }

  #selectedAgent(): PointChatAgentOption | undefined {
    return ch.resolveSelectedAgentOption(
      this.#agents,
      this.#selectedAgentActorId,
    );
  }

  #resolveCanonicalActorId(actorId: string): string {
    return ch.resolveCanonicalAgentActorId(this.#agents, actorId);
  }

  #unbindActiveSideChat(incrementGen: boolean): void {
    if (incrementGen) {
      this.#sessionGen += 1;
      this.#submitInFlight = false;
    }
    this.#stopWatching();
    this.#sideChatId = null;
    this.#parentRoomId = null;
    this.#sideChatAgentActorId = null;
    this.#messages = [];
    this.#activeRun = null;
    this.#pendingRunSinceMs = null;
    this.#pendingRunMinAgentMsgs = 0;
    this.#localCapturePreviews.length = 0;
    this.#pendingTurnCapture = Boolean(this.#capture);
  }

  #recordLocalPreview(
    capture: PointChatTargetCapture | null,
    prompt: string,
    screenshotPreviewUrl?: string,
    messageId?: string,
  ): void {
    if (!capture) return;
    this.#localCapturePreviews.push(
      ch.buildLocalCapturePreviewEntry({
        capture,
        prompt,
        ...(screenshotPreviewUrl ? { screenshotPreviewUrl } : {}),
        ...(messageId ? { messageId } : {}),
      }),
    );
  }

  async #handleSelectAgent(actorId: string): Promise<void> {
    const nextCanonical = this.#resolveCanonicalActorId(actorId);
    this.#selectedAgentActorId = actorId;
    if (this.#selectedAgent()?.supportsVision === false) {
      this.#includeScreenshot = false;
    }
    if (
      this.#sideChatId &&
      this.#sideChatAgentActorId !== null &&
      nextCanonical !== this.#sideChatAgentActorId
    ) {
      this.#unbindActiveSideChat(true);
    }
    this.#error = null;
    this.#pushCardState();
  }

  async #handleToggleOption(patch: {
    includeScreenshot?: boolean;
    includeSurrounding?: boolean;
  }): Promise<void> {
    const gen = this.#sessionGen;
    if (patch.includeScreenshot !== undefined) {
      this.#includeScreenshot =
        this.#selectedAgent()?.supportsVision === false
          ? false
          : patch.includeScreenshot;
      if (
        this.#includeScreenshot &&
        !this.#pendingScreenshot &&
        this.#capture &&
        !this.#capture.isSecure
      ) {
        await this.#captureScreenshotOnDemand(gen);
        if (this.#stopping || gen !== this.#sessionGen) return;
      }
    }
    if (patch.includeSurrounding !== undefined) {
      this.#includeSurrounding = patch.includeSurrounding;
    }
    this.#pushCardState();
  }

  async #captureScreenshotOnDemand(gen: number): Promise<void> {
    const capture = this.#capture;
    if (!capture) return;
    const outcome = await ch.captureScreenshotOnDemandForCard({
      capture,
      platform: this.#platform,
      screenRecordingGranted: this.#probePermissions().screenRecordingGranted,
      hideDelayMs: this.#captureHideDelayMs,
      overlays: this.#overlays,
      cardWindow: this.#cardWindow,
      deps: this.#options.screenCropDeps,
      isAborted: () => this.#stopping || gen !== this.#sessionGen,
    });
    if (outcome.kind === "permission_denied") {
      this.#capture = {
        ...capture,
        screenshotUnavailableReason: "permission_denied",
      };
      return;
    }
    if (
      this.#stopping ||
      gen !== this.#sessionGen ||
      this.#capture?.captureId !== capture.captureId
    ) {
      return;
    }
    const shot = outcome.shot;
    this.#pendingScreenshot = shot ?? this.#pendingScreenshot;
    this.#capture = shot
      ? {
          ...this.#capture,
          screenshotDataUrl: shot.dataUrl,
          screenshotByteLength: shot.byteLength,
          screenshotUnavailableReason: undefined,
        }
      : { ...this.#capture, screenshotUnavailableReason: "capture_failed" };
  }

  async #handleSubmit(input: {
    prompt: string;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const prompt = input.prompt.trim();
    if (!prompt) return { ok: false, error: "Enter a question first." };
    if (!this.#service) {
      return { ok: false, error: "Point & Chat service is unavailable." };
    }
    if (this.#stopping || this.#submitInFlight) {
      return {
        ok: false,
        error: "A message is already being sent. Please wait.",
      };
    }

    const gen = this.#sessionGen;
    const submitSeq = ++this.#submitSeq;
    const selected = this.#selectedAgent();
    if (this.#isAirgapEnabled() && (!selected || selected.blockedByAirgap)) {
      const msg =
        "Air-Gapped Mode blocks cloud agents. Select a local model agent instead.";
      this.#error = { code: "AIRGAP_CLOUD_BLOCKED", message: msg };
      this.#pushCardState();
      return { ok: false, error: msg };
    }

    this.#submitInFlight = true;
    const isStaleSubmit = (): boolean =>
      this.#stopping ||
      gen !== this.#sessionGen ||
      submitSeq !== this.#submitSeq;

    try {
      const canonicalSelectedId = this.#resolveCanonicalActorId(
        this.#selectedAgentActorId,
      );
      if (
        this.#sideChatId &&
        this.#sideChatAgentActorId !== null &&
        canonicalSelectedId !== this.#sideChatAgentActorId
      ) {
        this.#unbindActiveSideChat(false);
      }

      const captureSnapshot = this.#capture;
      const { attachment, screenshotPreviewUrl, envelope } =
        ch.prepareSubmitPayload({
          capture: captureSnapshot,
          includeScreenshot: this.#includeScreenshot,
          includeSurrounding: this.#includeSurrounding,
          selectedAgent: selected,
          pendingScreenshot: this.#pendingScreenshot,
        });

      const prev = {
        stage: this.#stage,
        messages: this.#messages,
        pendingTurnCapture: this.#pendingTurnCapture,
        pendingRunSinceMs: this.#pendingRunSinceMs,
        pendingRunMinAgentMsgs: this.#pendingRunMinAgentMsgs,
      };
      const wasComposer = prev.stage === "composer";
      if (wasComposer) {
        this.#stage = "chat";
        this.#morphCardToExpanded();
      }

      const rollbackSubmit = (
        code: string,
        message: string,
      ): { readonly ok: false; readonly error: string } => {
        if (isStaleSubmit()) return { ok: false, error: "Session cancelled." };
        this.#messages = prev.messages;
        this.#pendingTurnCapture = prev.pendingTurnCapture;
        this.#pendingRunSinceMs = prev.pendingRunSinceMs;
        this.#pendingRunMinAgentMsgs = prev.pendingRunMinAgentMsgs;
        this.#activeRun = null;
        if (wasComposer) {
          this.#stage = "composer";
          this.#applyCardMorph(
            "composer",
            POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
            POINT_CHAT_CARD_COMPACT_WIDTH,
          );
        }
        this.#error = { code, message };
        this.#pushCardState();
        return { ok: false, error: message };
      };

      this.#error = null;
      this.#pendingRunSinceMs = this.#now();
      this.#pendingRunMinAgentMsgs = prev.messages.filter(
        (m) => m.role === "agent",
      ).length;
      this.#activeRun = ch.createPendingSubmitRun();
      this.#messages = [
        ...this.#messages,
        buildOptimisticTurnMessage({
          id: `local-${this.#uuid()}`,
          createdAt: new Date(this.#now()).toISOString(),
          prompt,
          capture: captureSnapshot,
          includeCaptureSummary: this.#pendingTurnCapture,
          ...(screenshotPreviewUrl
            ? { screenshotDataUrl: screenshotPreviewUrl }
            : {}),
        }),
      ];
      this.#pushCardState();

      if (!this.#sideChatId) {
        if (!envelope) {
          return rollbackSubmit(
            "NO_CAPTURE",
            "Select a target on screen first.",
          );
        }
        const res = await this.#service.startSideChatTurn({
          actorId: this.#selectedAgentActorId,
          prompt,
          envelope,
          ...(attachment ? { attachment } : {}),
          ...(captureSnapshot
            ? { title: `${captureSnapshot.appName}: ${captureSnapshot.label}` }
            : {}),
        });
        if (isStaleSubmit()) return { ok: false, error: "Session cancelled." };
        if (!res.ok || !res.sideChatId) {
          return rollbackSubmit(
            res.code ?? "SUBMIT_FAILED",
            res.error ?? "Failed to send message.",
          );
        }
        this.#sideChatId = res.sideChatId;
        this.#parentRoomId = res.parentRoomId ?? null;
        this.#sideChatAgentActorId =
          res.resolvedActorId ?? selected?.actorId ?? canonicalSelectedId;
        this.#pendingTurnCapture = false;
        this.#pendingScreenshot = null;
        this.#recordLocalPreview(
          captureSnapshot,
          prompt,
          screenshotPreviewUrl,
          res.messageId,
        );
        this.#startWatching(res.sideChatId, gen);
        this.#pushCardState();
        return { ok: true };
      }

      const followUp = await this.#service.sendFollowUpTurn({
        sideChatId: this.#sideChatId,
        actorId: this.#selectedAgentActorId,
        prompt,
        ...(prev.pendingTurnCapture && envelope ? { envelope } : {}),
        ...(prev.pendingTurnCapture && attachment ? { attachment } : {}),
      });
      if (isStaleSubmit()) return { ok: false, error: "Session cancelled." };
      if (!followUp.ok) {
        return rollbackSubmit(
          followUp.code ?? "FOLLOWUP_FAILED",
          followUp.error ?? "Failed to send follow-up.",
        );
      }
      if (prev.pendingTurnCapture) {
        this.#pendingScreenshot = null;
        this.#recordLocalPreview(
          captureSnapshot,
          prompt,
          screenshotPreviewUrl,
          followUp.messageId,
        );
      }
      this.#pendingTurnCapture = false;
      this.#startWatching(this.#sideChatId, gen);
      this.#pushCardState();
      return { ok: true };
    } finally {
      if (gen === this.#sessionGen && submitSeq === this.#submitSeq) {
        this.#submitInFlight = false;
      }
    }
  }

  async #handleCancelRun(): Promise<void> {
    if (!this.#service || !this.#sideChatId || !this.#activeRun) return;
    const gen = this.#sessionGen;
    const sideChatId = this.#sideChatId;
    const run = this.#activeRun;
    if (run.runId === "pending") {
      this.#activeRun = null;
      this.#pendingRunSinceMs = null;
      this.#pushCardState();
      return;
    }
    const cancelled = await this.#service.cancelRun(sideChatId, run.runId);
    if (
      this.#stopping ||
      gen !== this.#sessionGen ||
      this.#sideChatId !== sideChatId
    ) {
      return;
    }
    if (cancelled) {
      if (this.#activeRun?.runId === run.runId) {
        this.#activeRun = null;
      }
      this.#pendingRunSinceMs = null;
      if (this.#error?.code === "RUN_CANCEL_FAILED") {
        this.#error = null;
      }
    } else {
      this.#error = {
        code: "RUN_CANCEL_FAILED",
        message: "Could not stop the active Agent run. Try again.",
      };
    }
    this.#pushCardState();
  }

  async #handleRepoint(): Promise<void> {
    if (this.#stopping || this.#moduleSuspended) return;
    const hadCard = Boolean(
      this.#cardWindow &&
      !this.#cardWindow.isDestroyed() &&
      (this.#sideChatId || this.#capture),
    );
    this.#preRepointStage = this.#sideChatId ? "chat" : "composer";
    this.#repointing = hadCard;
    this.#sessionGen += 1;
    this.#commitInFlight = false;
    this.#submitInFlight = false;
    this.#clearHoverState();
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
    const gen = this.#sessionGen;
    const sideChatId = this.#sideChatId;
    const parentRoomId = this.#parentRoomId;
    if (sideChatId && parentRoomId && this.#service) {
      const promoted = await this.#service.promoteSideChat({
        parentRoomId,
        sideChatId,
      });
      if (this.#stopping || gen !== this.#sessionGen) {
        return { ok: false, error: "Session cancelled." };
      }
      if (!promoted.ok) {
        const msg = promoted.error ?? "Could not open conversation in LingerX.";
        this.#error = { code: "OPEN_IN_MAIN_FAILED", message: msg };
        this.#pushCardState();
        return { ok: false, error: msg };
      }
    }
    if (sideChatId) this.#openMainWindow(sideChatId);
    else this.#openMainWindow();
    this.cancelSession();
    return { ok: true };
  }

  #handleSignIn(): void {
    this.#openMainWindow();
    this.cancelSession();
  }

  #handleArmDictation(): boolean {
    if (
      this.#stopping ||
      this.#moduleSuspended ||
      (this.#stage !== "composer" && this.#stage !== "chat")
    ) {
      return false;
    }
    this.#dictationArmedUntil = this.#now() + DICTATION_ARM_WINDOW_MS;
    return true;
  }

  #handleDisplayTopologyChanged(): void {
    if (this.#stopping || this.#stage === "idle") return;
    if (this.#stage === "picking") {
      this.#sessionGen += 1;
      this.#commitInFlight = false;
      this.#clearHoverState();
      this.#destroyAllOverlays();
      this.#openPickingOverlays();
      return;
    }
    ch.reconcileActiveCardDisplays({
      platform: this.#platform,
      stage: this.#stage,
      overlays: this.#overlays,
      cardWindow: this.#cardWindow,
      capture: this.#capture,
      placement: this.#cardAnchorPlacement,
      onWorkAreaUpdated: (workArea) => {
        this.#cardWorkArea = workArea;
      },
    });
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
    ch.applyMorphBoundsToWindow({
      win: this.#cardWindow,
      platform: this.#platform,
      placement: this.#cardAnchorPlacement,
      workArea: this.#cardWorkArea,
      stage,
      targetHeight,
      ...(targetWidth !== undefined ? { targetWidth } : {}),
    });
  }

  #startWatching(sideChatId: string, gen: number): void {
    if (!this.#service) return;
    this.#stopWatching();
    const controller = new AbortController();
    this.#watchAbort = controller;
    void this.#service
      .watchSideChat({
        sideChatId,
        signal: controller.signal,
        isExpectingRun: () =>
          !this.#stopping &&
          gen === this.#sessionGen &&
          this.#sideChatId === sideChatId &&
          this.#activeRun?.runId === "pending" &&
          this.#pendingRunSinceMs !== null &&
          this.#now() - this.#pendingRunSinceMs < OPTIMISTIC_PENDING_GRACE_MS,
        onUpdate: (snapshot) =>
          this.#applyWatchSnapshot(sideChatId, snapshot, gen),
      })
      .catch(() => undefined);
  }

  #applyWatchSnapshot(
    sideChatId: string,
    snapshot: PointChatWatchSnapshot,
    gen: number,
  ): void {
    if (
      this.#stopping ||
      gen !== this.#sessionGen ||
      this.#sideChatId !== sideChatId
    ) {
      return;
    }
    if (snapshot.messages.length > 0) {
      this.#messages = ch.enrichMessagesWithLocalPreviews(
        snapshot.messages,
        this.#localCapturePreviews,
      );
    }
    const reconciled = ch.reconcileWatchRunState({
      snapshot,
      currentActiveRun: this.#activeRun,
      currentError: this.#error,
      pendingRunSinceMs: this.#pendingRunSinceMs,
      pendingRunMinAgentMsgs: this.#pendingRunMinAgentMsgs,
      agentMsgCount: this.#messages.filter((m) => m.role === "agent").length,
      nowMs: this.#now(),
      graceMs: OPTIMISTIC_PENDING_GRACE_MS,
    });
    this.#activeRun = reconciled.activeRun;
    this.#pendingRunSinceMs = reconciled.pendingRunSinceMs;
    this.#error = reconciled.error;
    this.#pushCardState();
  }

  #stopWatching(): void {
    this.#watchAbort?.abort();
    this.#watchAbort = undefined;
  }

  #openMainWindow(roomId?: string): void {
    ch.openRoomInDesktopMainWindow({
      ctx: this.#ctx,
      ...(roomId ? { roomId } : {}),
      openInMainWindow: this.#options.openInMainWindow,
      showMainWindowForSignIn: this.#options.showMainWindowForSignIn,
    });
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
    const theme = ch.currentThemeKind();
    ch.sendOverlayStatesToAll(this.#overlays, (state) => ({
      ...state,
      theme,
      accessibilityGranted: perms.accessibilityGranted,
      screenRecordingGranted: perms.screenRecordingGranted,
    }));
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

  #session(): Session {
    return attachAirgapSessionGuard(
      session.fromPartition(POINT_CHAT_PARTITION),
      "point-chat",
      "shell",
    );
  }

  #installPermissionHandlers(pages: Session): void {
    installPointChatPermissionHandlers(pages, {
      platform: this.#platform,
      permissions: this.#options.permissions,
      isActiveForAudio: (webContents) =>
        !this.#stopping &&
        !this.#moduleSuspended &&
        Boolean(webContents && webContents === this.#cardWindow?.webContents),
      currentStage: () => this.#stage,
      isDictationArmed: () =>
        this.#dictationArmedUntil > 0 &&
        this.#now() <= this.#dictationArmedUntil,
    });
  }

  #serve(request: Request): Response {
    const language = this.#ctx!.get<LanguageModule>("Language").current();
    return servePointChatProtocolRequest(request, language);
  }
}
