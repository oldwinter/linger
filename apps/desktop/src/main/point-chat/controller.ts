import { randomUUID } from "node:crypto";

import { screen, session, type BrowserWindow, type Session } from "electron";

import {
  DEFAULT_POINT_CHAT_SETTINGS,
  POINT_CHAT_IPC,
  strictestPointChatPrivacyPolicy,
  type PointChatAgentOption,
  type PointChatBounds,
  type PointChatCaptureMode,
  type PointChatCardInteractionState,
  type PointChatCardSize,
  type PointChatCardState,
  type PointChatHoverPayload,
  type PointChatLocalActionResult,
  type PointChatPlatform,
  type PointChatPrivacyExclusionPolicy,
  type PointChatReasoningEffort,
  type PointChatSettings,
  type PointChatSettingsPatch,
  type PointChatSettingsState,
  type PointChatStage,
  type PointChatTargetCapture,
  type PointChatTurnMessage,
  type RegionCaptureError,
} from "../../shared/point-chat.js";
import {
  attachAirgapSessionGuard,
  isDesktopAirgapEnabled,
} from "../airgap-guard.js";
import type { PointChatConfig } from "../config.js";
import { headlessDisplay } from "../headless.js";
import type { LanguageModule } from "../language.js";
import type { Module, ModuleContext } from "../modules.js";
import { onShellThemeChange } from "../shell-theme.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import {
  POINT_CHAT_BLOCKED_LABEL,
  POINT_CHAT_SECURE_LABEL,
  buildOptimisticTurnMessage,
  formatPointChatCaptureForPocketNote,
  isSecureFieldIndicator,
  matchCustomPrivacyExclusion,
  type SanitizedPointChatCaptureFields,
} from "./context-envelope.js";
import * as ch from "./controller-helpers.js";
import type {
  HoverIdentityRecord,
  LocalCapturePreview,
  OverlayEntry,
} from "./controller-helpers.js";
import {
  FALLBACK_POINT_CHAT_WORK_AREA,
  POINT_CHAT_BLUR_DISMISS_GRACE_MS,
  POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_WIDTH,
  POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_MIN_WIDTH,
  POINT_CHAT_CARD_EXPANDED_WIDTH,
  clampResizableChatCardSize,
  computeStage2WindowSizeBounds,
  isPointChatOpacitySupported,
  matchesRegionDisplay,
  normalizePointChatPlatform,
  pointChatCardShadowInset,
  pointChatCardUsesTransparency,
  resolveEffectivePointChatOpacity,
  shouldAutoClosePointChatOnBlur,
  type PointChatAnchorPlacement,
} from "./geometry.js";
import {
  registerPointChatWindowIpc,
  type PointChatDesktopHost,
} from "./ipc.js";
import {
  applyPointChatAlwaysOnTop,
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
const DEFAULT_RESIZE_PERSIST_DEBOUNCE_MS = 250;
const DICTATION_STARTING_GUARD_MS = 4_000;
const DEFAULT_BLUR_PROBE_TIMEOUT_MS = 120;

export interface PointChatClipboardWriter {
  writeText(text: string): void | Promise<void>;
  writeImageBuffer(
    bytes: Buffer,
    mediaType: "image/png" | "image/jpeg",
  ): void | Promise<void>;
}

function toPointChatConfig(settings: PointChatSettings): PointChatConfig {
  return {
    ...settings,
    quickActions: settings.quickActions.map((item) => ({ ...item })),
    privacyExclusions: settings.privacyExclusions.map((item) => ({ ...item })),
  };
}

export interface PointChatControllerOptions {
  readonly overlayPreload: string;
  readonly cardPreload: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly permissions?: DesktopPermissionHost;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetcher?: typeof fetch;
  readonly nativeBridge?: PointNativeBridge;
  readonly nativeBridgeOptions?: PointNativeBridgeLoadOptions;
  readonly service?: PointChatService;
  readonly screenCropDeps?: ScreenCropDeps;
  readonly iconCache?: AppIconCache;
  readonly clipboard?: PointChatClipboardWriter;
  readonly loadElectron?: () => Promise<
    Pick<typeof import("electron"), "clipboard" | "ClipboardItem">
  >;
  readonly captureHideDelayMs?: number;
  readonly blurDismissGraceMs?: number;
  readonly blurProbeTimeoutMs?: number;
  readonly resizePersistDebounceMs?: number;
  readonly isAirgapEnabled?: () => boolean;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly openInMainWindow?: (roomId: string) => void;
  readonly openSettingsInMainWindow?: () => void;
  readonly showMainWindowForSignIn?: () => void;
}

export class PointChatController implements Module, PointChatDesktopHost {
  readonly name = "PointChat";
  readonly dependsOn = ["Config", "Language"];
  readonly startAfter = ["AirgapController", "WindowManager", "QuickNote"];

  readonly #options: PointChatControllerOptions;
  readonly #platform: PointChatPlatform;
  readonly #opacitySupported: boolean;
  readonly #captureHideDelayMs: number;
  readonly #blurDismissGraceMs: number;
  readonly #blurProbeTimeoutMs: number;
  readonly #resizePersistDebounceMs: number;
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
  #cardPinned = DEFAULT_POINT_CHAT_SETTINGS.autoPin;
  #manuallyPinned = false;
  #cardShownAtMs = 0;
  #screenshotHideInFlight = false;
  #suppressResizePersist = false;
  #programmaticOuterSize: {
    readonly width: number;
    readonly height: number;
  } | null = null;
  #resizePersistTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingCardResize: PointChatCardSize | null = null;
  #privacyRulesVersion = 0;
  #sessionScreenshotOverridden = false;
  #sessionSurroundingOverridden = false;
  #dictationStartingUntilMs = 0;
  #localNoteLockToken: number | null = null;
  #localNoteSeq = 0;
  #blurQuerySeq = 0;
  readonly #pendingBlurQueries = new Map<
    string,
    {
      readonly resolve: (state: PointChatCardInteractionState | null) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  #cardInteraction = {
    hasDraft: false,
    popoverOpen: false,
    recording: false,
    hovered: false,
    focused: true,
  };

  #connected = false;
  #signedIn = false;
  #agents: readonly PointChatAgentOption[] = [];
  #agentsLoaded = false;
  #agentsRefreshEpoch = 0;
  #selectedAgentActorId = DEFAULT_POINT_CHAT_SETTINGS.defaultAgentActorId;
  #includeScreenshot = DEFAULT_POINT_CHAT_SETTINGS.includeScreenshot;
  #includeSurrounding = DEFAULT_POINT_CHAT_SETTINGS.includeSurroundingContext;
  #capture: PointChatTargetCapture | null = null;
  #captureIdentities: readonly HoverIdentityRecord[] = [];
  #captureIdentitiesComplete = true;
  #pendingScreenshot: CroppedScreenshot | null = null;
  #region: {
    display: ch.DisplaySummary;
    crop: PointChatBounds;
    error?: RegionCaptureError;
    before?: {
      shot: CroppedScreenshot;
      capture: PointChatTargetCapture;
      identities: readonly HoverIdentityRecord[];
      pending: boolean;
    };
  } | null = null;
  #pendingTurnCapture = false;
  #sideChatId: string | null = null;
  #parentRoomId: string | null = null;
  #sideChatAgentActorId: string | null = null;
  #sideChatReasoningEffort: PointChatReasoningEffort | null = null;
  #activeHoverToken: string | null = null;
  #activeHoverDisplayId: string | null = null;
  #hasPointerHover = false;
  #lastHover: PointChatHoverPayload | null = null;
  #lastHoverIdentity: HoverIdentityRecord | null = null;
  readonly #hoverByToken = new Map<string, PointChatHoverPayload>();
  readonly #hoverIdentityByToken = new Map<string, HoverIdentityRecord>();
  #captureWindowMeta: {
    readonly windowId?: number;
    readonly pid?: number;
  } | null = null;
  #pendingRunSinceMs: number | null = null;
  #pendingRunMinAgentMsgs = 0;
  #dictationArmedUntil = 0;
  readonly #localCapturePreviews: LocalCapturePreview[] = [];
  #messages: readonly PointChatTurnMessage[] = [];
  #activeRun: PointChatActiveRunInfo | null = null;
  #watchRunObservedSeq = 0;
  #lastWatchActiveRun: PointChatActiveRunInfo | null = null;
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
    this.#opacitySupported = isPointChatOpacitySupported(
      this.#platform,
      options.env,
    );
    this.#captureHideDelayMs =
      options.captureHideDelayMs ?? CAPTURE_HIDE_DELAY_MS;
    this.#blurDismissGraceMs =
      options.blurDismissGraceMs ?? POINT_CHAT_BLUR_DISMISS_GRACE_MS;
    this.#blurProbeTimeoutMs =
      options.blurProbeTimeoutMs ?? DEFAULT_BLUR_PROBE_TIMEOUT_MS;
    this.#resizePersistDebounceMs =
      options.resizePersistDebounceMs ?? DEFAULT_RESIZE_PERSIST_DEBOUNCE_MS;
    this.#iconCache = options.iconCache ?? new AppIconCache();
    this.#now = options.now ?? (() => Date.now());
    this.#uuid = options.uuid ?? (() => randomUUID());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#moduleSuspended =
      ctx.config.get().appMode === "gateway" ||
      Boolean(
        ctx.config.get().coreModules?.disabledIds?.includes("quick-capture"),
      );
    if (ctx.config.pointChatPrivacyExclusionsCorrupted?.()) {
      ctx.log.warn(
        "point-chat: corrupted privacyExclusions detected in config.json; valid rules were preserved and unverified screenshots will fail closed until saved cleanly",
      );
    }
    if (ctx.config.pointChatQuickActionsCorrupted?.()) {
      ctx.log.warn(
        "point-chat: corrupted quickActions entries in config.json were skipped while preserving valid actions",
      );
    }

    const saved = this.#readSettings();
    this.#includeScreenshot = saved.includeScreenshot;
    this.#includeSurrounding = saved.includeSurroundingContext;
    this.#selectedAgentActorId = saved.defaultAgentActorId;
    this.#agentsRefreshEpoch += 1;
    this.#agents = [];
    this.#agentsLoaded = false;
    this.#cardPinned = saved.autoPin;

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
        excludePids: ch.collectLingerExcludePids(),
      }));

    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    this.#installPermissionHandlers(pages);

    const unregisterIpc = registerPointChatWindowIpc({
      isOverlaySender: (event) =>
        ch.isVerifiedPointChatSender(
          ch.findOverlayBySender(this.#overlays, event.sender)?.window
            .webContents,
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
        ch.findOverlayBySender(this.#overlays, event.sender)?.state ?? null,
      hoverAt: (input) => this.#handleHoverAt(input),
      adjustScope: (input) => this.#handleAdjustScope(input),
      commitElement: (input) => this.#handleCommitElement(input),
      commitRegion: (input) => this.#handleCommitRegion(input),
      openPermission: (kind) => this.#openPermission(kind),
      cancel: () => this.#handleOverlayCancel(),
      getCardState: () => this.getCardState(),
      selectAgent: (actorId) => this.#handleSelectAgent(actorId),
      toggleOption: (patch) => this.#handleToggleOption(patch),
      setPinned: (pinned) => this.#handleSetPinned(pinned),
      setInteractionState: (state) => this.#handleSetInteractionState(state),
      resolveInteractionStateQuery: (requestId, state) =>
        this.#resolveInteractionStateQuery(requestId, state),
      submit: (input) => this.#handleSubmit(input),
      runLocalAction: (input) => this.#handleRunLocalAction(input),
      cancelRun: () => this.#handleCancelRun(),
      recaptureRegion: () => this.#recaptureRegion(),
      discardRecapture: () => this.#discardRecapture(),
      repoint: () => this.#handleRepoint(),
      openInMain: () => this.#handleOpenInMain(),
      openSettings: () => this.#handleOpenSettings(),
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
      resizeCard: (size) => {
        if (this.#stage === "chat") return;
        this.#applyCardMorph("composer", size.height, size.width);
      },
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
        this.#agentsRefreshEpoch += 1;
        this.#service?.invalidateCache();
        if (this.#stage !== "idle") void this.#refreshAgents(true);
      }),
      ctx.bus.on("server.changed", () => {
        this.#agentsRefreshEpoch += 1;
        this.#agents = [];
        this.#agentsLoaded = false;
        this.#service?.invalidateCache();
        if (this.#stage !== "idle") {
          this.#pushCardState();
          void this.#refreshAgents(true);
        }
      }),
      ctx.bus.on("quick-panel.shown", () => {
        if (this.#stage === "picking") this.cancelSession();
      }),
    );
  }

  async stop(): Promise<void> {
    this.#flushPendingCardResize();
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
    if (
      this.#stage === "idle" ||
      (patch.includeScreenshot !== undefined &&
        !this.#sessionScreenshotOverridden)
    ) {
      this.#includeScreenshot = next.includeScreenshot;
    }
    if (
      this.#stage === "idle" ||
      (patch.includeSurroundingContext !== undefined &&
        !this.#sessionSurroundingOverridden)
    ) {
      this.#includeSurrounding = next.includeSurroundingContext;
    }
    if (
      !this.#sideChatId &&
      (this.#stage === "idle" || this.#stage === "picking")
    ) {
      this.#selectedAgentActorId = next.defaultAgentActorId;
    }
    if (patch.autoPin !== undefined) {
      this.#cardPinned = next.autoPin;
      if (!next.autoPin) {
        this.#manuallyPinned = false;
      }
      if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
        applyPointChatAlwaysOnTop(
          this.#cardWindow,
          this.#platform,
          this.#cardPinned,
          "floating",
        );
      }
    }
    if (patch.rememberWindowSize === false) {
      this.#pendingCardResize = null;
      this.#clearResizePersistTimer();
    }
    this.#ctx?.config.update(
      { pointChat: toPointChatConfig(next) },
      {
        clearPointChatPrivacyExclusionsCorrupted:
          patch.privacyExclusions !== undefined,
        clearPointChatQuickActionsCorrupted: patch.quickActions !== undefined,
      },
    );
    if (patch.privacyExclusions !== undefined) {
      this.#privacyRulesVersion += 1;
      this.#reevaluateActiveCapturePrivacy();
      this.#scrubHistoricalPreviewsForCurrentPrivacy();
    }
    if (!next.enabled && this.#stage !== "idle") {
      this.cancelSession();
    } else if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
      this.#syncCardOpacity();
      this.#pushCardState();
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
    this.#sessionScreenshotOverridden = false;
    this.#sessionSurroundingOverridden = false;
    this.#selectedAgentActorId = saved.defaultAgentActorId;
    this.#agentsRefreshEpoch += 1;
    this.#agents = [];
    this.#agentsLoaded = false;
    this.#cardPinned = saved.autoPin;
    this.#manuallyPinned = false;
    this.#resetTransientSessionState("picking");

    this.#openPickingOverlays();
    const startGen = this.#sessionGen;
    void this.#nativeBridge?.beginSession?.().catch(() => undefined);
    this.#probeInitialCursorHover(startGen);
    void this.#refreshAgents(false);
    this.#ctx.bus.emit("point-chat.state-changed");
    return { ok: true };
  }

  cancelSession(): void {
    this.#flushPendingCardResize();
    this.#sessionGen += 1;
    this.#commitInFlight = false;
    this.#submitInFlight = false;
    this.#repointing = false;
    this.#clearResizePersistTimer();
    void this.#nativeBridge?.endSession?.().catch(() => undefined);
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
      void this.#nativeBridge?.endSession?.().catch(() => undefined);
      this.#stage = this.#sideChatId ? "chat" : this.#preRepointStage;
      this.#cardShownAtMs = this.#now();
      this.#cardInteraction.focused = true;
      this.#syncCardOpacity();
      this.#cardWindow.show();
      this.#cardWindow.focus();
      this.#pushCardState();
      this.#ctx?.bus.emit("point-chat.state-changed");
      return;
    }
    this.cancelSession();
  }

  getCardState(): PointChatCardState {
    const saved = this.#readSettings();
    const state = ch.buildPointChatCardState({
      stage: this.#stage,
      platform: this.#platform,
      connected: this.#connected,
      signedIn: this.#signedIn,
      airgapEnabled: this.#isAirgapEnabled(),
      perms: this.#probePermissions(),
      compactMode: saved.compactMode,
      pinned: this.#cardPinned,
      opacity: saved.opacity,
      opaqueOnHover: saved.opaqueOnHover,
      opacitySupported: this.#opacitySupported,
      reasoningEffort: saved.reasoningEffort,
      quickActions: saved.quickActions,
      smartActionOrdering: saved.smartActionOrdering,
      privacyRulesVersion: this.#privacyRulesVersion,
      capture: this.#capture,
      isTextOnly: this.#selectedAgent()?.supportsVision === false,
      includeScreenshot: this.#includeScreenshot,
      includeSurrounding: this.#includeSurrounding,
      pendingScreenshot: this.#pendingScreenshot,
      agents: this.#agents,
      agentsLoaded: this.#agentsLoaded,
      selectedAgentActorId: this.#selectedAgentActorId,
      sideChatId: this.#sideChatId,
      sideChatAgentActorId: this.#sideChatAgentActorId,
      sideChatReasoningEffort: this.#sideChatReasoningEffort,
      pendingTurnCapture: this.#pendingTurnCapture,
      messages: this.#messages,
      activeRun: this.#activeRun,
      error: this.#error,
    });
    return {
      ...state,
      regionPreview:
        this.#region &&
        state.includeScreenshot &&
        (this.#pendingScreenshot || this.#region.error)
          ? {
              busy: this.#screenshotHideInFlight,
              error: this.#region.error,
              beforeDataUrl: this.#region.before?.shot.dataUrl,
            }
          : null,
    };
  }

  #releaseBefore(): void {
    if (!this.#region?.before) return;
    this.#region.before.shot.bytes.fill(0);
    this.#region.before = undefined;
  }

  #clearFrames(): void {
    this.#releaseBefore();
    this.#region = null;
    this.#pendingScreenshot?.bytes.fill(0);
    this.#pendingScreenshot = null;
  }

  #resetTransientSessionState(stage: PointChatStage): void {
    this.#stage = stage;
    this.#capture = null;
    this.#captureIdentities = [];
    this.#captureIdentitiesComplete = true;
    this.#captureWindowMeta = null;
    this.#clearFrames();
    this.#pendingTurnCapture = false;
    this.#sideChatId = null;
    this.#parentRoomId = null;
    this.#sideChatAgentActorId = null;
    this.#sideChatReasoningEffort = null;
    this.#submitInFlight = false;
    this.#repointing = false;
    this.#manuallyPinned = false;
    this.#screenshotHideInFlight = false;
    this.#sessionScreenshotOverridden = false;
    this.#sessionSurroundingOverridden = false;
    this.#dictationStartingUntilMs = 0;
    this.#clearPendingBlurQueries();
    this.#programmaticOuterSize = null;
    this.#pendingCardResize = null;
    this.#cardInteraction = {
      hasDraft: false,
      popoverOpen: false,
      recording: false,
      hovered: false,
      focused: true,
    };
    this.#clearHoverState();
    this.#pendingRunSinceMs = null;
    this.#pendingRunMinAgentMsgs = 0;
    this.#dictationArmedUntil = 0;
    if (stage === "idle") {
      this.#agentsRefreshEpoch += 1;
      this.#agentsLoaded = false;
    }
    this.#localCapturePreviews.length = 0;
    this.#messages = [];
    this.#activeRun = null;
    this.#lastWatchActiveRun = null;
    this.#error = null;
  }

  #clearPendingBlurQueries(): void {
    for (const entry of this.#pendingBlurQueries.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.#pendingBlurQueries.clear();
  }

  #resolveInteractionStateQuery(
    requestId: string,
    state: PointChatCardInteractionState,
  ): void {
    const entry = this.#pendingBlurQueries.get(requestId);
    if (!entry) return;
    this.#pendingBlurQueries.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(state);
  }

  #queryCardInteractionState(
    win: BrowserWindow,
  ): Promise<PointChatCardInteractionState | null> {
    if (win.isDestroyed() || typeof win.webContents?.send !== "function") {
      return Promise.resolve(null);
    }
    const requestId = `blur_${++this.#blurQuerySeq}`;
    return new Promise<PointChatCardInteractionState | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.#pendingBlurQueries.delete(requestId)) return;
        resolve(null);
      }, this.#blurProbeTimeoutMs);
      timer.unref?.();
      this.#pendingBlurQueries.set(requestId, { resolve, timer });
      try {
        win.webContents.send(POINT_CHAT_IPC.cardQueryInteractionState, {
          requestId,
        });
      } catch {
        if (this.#pendingBlurQueries.delete(requestId)) {
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  }

  #clearHoverState(): void {
    this.#activeHoverToken = null;
    this.#activeHoverDisplayId = null;
    this.#hasPointerHover = false;
    this.#lastHover = null;
    this.#lastHoverIdentity = null;
    this.#hoverByToken.clear();
    this.#hoverIdentityByToken.clear();
  }

  #rememberHover(
    payload: PointChatHoverPayload,
    identity: HoverIdentityRecord,
  ): void {
    this.#lastHover = payload;
    this.#lastHoverIdentity = identity;
    this.#activeHoverToken = payload.token ?? null;
    if (payload.token) {
      if (this.#hoverByToken.size >= MAX_HOVER_CACHE) {
        const oldest = this.#hoverByToken.keys().next().value;
        if (oldest !== undefined) {
          this.#hoverByToken.delete(oldest);
          this.#hoverIdentityByToken.delete(oldest);
        }
      }
      this.#hoverByToken.set(payload.token, payload);
      this.#hoverIdentityByToken.set(payload.token, identity);
    }
  }

  #mergeCaptureIdentities(
    existing: readonly HoverIdentityRecord[],
    incoming: readonly HoverIdentityRecord[],
  ): readonly HoverIdentityRecord[] {
    if (incoming.length === 0) return existing;
    const byKey = new Map<string, HoverIdentityRecord>();
    const add = (id: HoverIdentityRecord): void => {
      const key = [
        id.windowId ?? "",
        id.pid ?? "",
        id.appName,
        id.bundleId ?? "",
        id.appPath ?? "",
      ].join("|");
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, id);
        return;
      }
      byKey.set(key, {
        ...prev,
        ...id,
        isSecure: prev.isSecure || id.isSecure,
        exclusionPolicy: strictestPointChatPrivacyPolicy(
          prev.exclusionPolicy,
          id.exclusionPolicy,
        ),
      });
    };
    for (const id of existing) add(id);
    for (const id of incoming) add(id);
    return [...byKey.values()];
  }

  #evaluateIdentitiesPrivacy(
    identities: readonly HoverIdentityRecord[],
    identitiesComplete: boolean,
    mode?: PointChatCaptureMode,
    basePolicy: PointChatPrivacyExclusionPolicy | null = null,
    baseSecure = false,
  ): {
    readonly effectivePolicy: PointChatPrivacyExclusionPolicy | null;
    readonly sensitive: boolean;
  } {
    const exclusions = this.#readSettings().privacyExclusions;
    let effectivePolicy: PointChatPrivacyExclusionPolicy | null = basePolicy;
    let sensitive = baseSecure;
    for (const identity of identities) {
      const matched = matchCustomPrivacyExclusion(identity, exclusions);
      effectivePolicy = strictestPointChatPrivacyPolicy(
        effectivePolicy,
        strictestPointChatPrivacyPolicy(matched, identity.exclusionPolicy),
      );
      if (
        effectivePolicy === "block_all" ||
        identity.isSecure ||
        isSecureFieldIndicator(identity)
      ) {
        sensitive = true;
      }
    }
    if (mode === "region" && !identitiesComplete && exclusions.length > 0) {
      effectivePolicy = strictestPointChatPrivacyPolicy(
        effectivePolicy,
        "no_screenshot",
      );
    }
    return { effectivePolicy, sensitive };
  }

  #evaluateActiveCapturePolicy(): {
    readonly effectivePolicy: PointChatPrivacyExclusionPolicy | null;
    readonly sensitive: boolean;
  } {
    const capture = this.#capture;
    if (!capture) return { effectivePolicy: null, sensitive: false };
    const identities: readonly HoverIdentityRecord[] =
      this.#captureIdentities.length > 0
        ? this.#captureIdentities
        : [
            {
              appName: capture.appName,
              ...(capture.bundleId ? { bundleId: capture.bundleId } : {}),
              ...(capture.windowTitle
                ? { windowTitle: capture.windowTitle }
                : {}),
              ...(capture.role ? { role: capture.role } : {}),
              ...(capture.subrole ? { subrole: capture.subrole } : {}),
              isSecure: capture.isSecure,
              exclusionPolicy: capture.privacyExclusionPolicy ?? null,
            },
          ];
    const before = this.#region?.before;
    return this.#evaluateIdentitiesPrivacy(
      before ? [...identities, ...before.identities] : identities,
      this.#captureIdentitiesComplete,
      capture.mode,
      capture.privacyExclusionPolicy ?? null,
      capture.isSecure,
    );
  }

  #findPreviewForMessage(
    msg: PointChatTurnMessage,
  ): LocalCapturePreview | undefined {
    if (!msg.captureSummary) return undefined;
    return this.#localCapturePreviews.find(
      (p) =>
        (p.messageId !== undefined && p.messageId === msg.id) ||
        (p.localId !== undefined && p.localId === msg.id),
    );
  }

  #sanitizeTurnMessagesForCurrentPrivacy(
    messages: readonly PointChatTurnMessage[],
  ): readonly PointChatTurnMessage[] {
    const exclusions = this.#readSettings().privacyExclusions;
    return messages.map((msg) => {
      if (!msg.captureSummary) return msg;
      const summary = msg.captureSummary;
      const preview = this.#findPreviewForMessage(msg);
      const summaryMatched = matchCustomPrivacyExclusion(
        { appName: summary.appName },
        exclusions,
      );
      const summarySensitive =
        Boolean(summary.isSecure) ||
        isSecureFieldIndicator({
          isSecure: summary.isSecure,
          appName: summary.appName,
          ...(summary.windowTitle ? { windowTitle: summary.windowTitle } : {}),
          ...(summary.role ? { role: summary.role } : {}),
        });

      let strictest: PointChatPrivacyExclusionPolicy | null =
        strictestPointChatPrivacyPolicy(
          summary.privacyExclusionPolicy ?? null,
          summaryMatched,
        );
      let sensitive = summarySensitive;
      let missingProvenanceWithRules = false;

      if (preview?.identities && preview.identities.length > 0) {
        const evalPreview = this.#evaluateIdentitiesPrivacy(
          preview.identities,
          preview.identitiesComplete !== false,
          summary.mode,
          strictest,
          sensitive,
        );
        strictest = evalPreview.effectivePolicy;
        sensitive = evalPreview.sensitive;
      } else if (exclusions.length > 0) {
        // Fail closed conservatively (strip both screenshot and text metadata)
        // when a message with captureSummary lacks explicit provenance under
        // active privacy exclusion rules.
        missingProvenanceWithRules = true;
      }

      const stripTextMeta =
        strictest === "block_all" || sensitive || missingProvenanceWithRules;
      const stripScreenshot = stripTextMeta || strictest === "no_screenshot";
      if (!stripScreenshot && !stripTextMeta) return msg;
      return {
        ...msg,
        captureSummary: {
          ...summary,
          screenshotAttached: false,
          screenshotDataUrl: undefined,
          ...(stripTextMeta
            ? {
                label:
                  strictest === "block_all" || missingProvenanceWithRules
                    ? POINT_CHAT_BLOCKED_LABEL
                    : POINT_CHAT_SECURE_LABEL,
                windowTitle: undefined,
                browserUrl: undefined,
                text: undefined,
                surrounding: undefined,
                isSecure: true,
                ...(strictest
                  ? { privacyExclusionPolicy: strictest }
                  : missingProvenanceWithRules
                    ? { privacyExclusionPolicy: "block_all" as const }
                    : {}),
              }
            : {}),
        },
      };
    });
  }

  #reevaluateActiveCapturePrivacy(): void {
    const capture = this.#capture;
    if (!capture) return;
    const { effectivePolicy, sensitive } = this.#evaluateActiveCapturePolicy();

    if (effectivePolicy === "block_all") {
      this.#clearFrames();
      this.#includeScreenshot = false;
      this.#capture = {
        ...capture,
        label: POINT_CHAT_BLOCKED_LABEL,
        windowTitle: undefined,
        browserUrl: undefined,
        role: undefined,
        subrole: undefined,
        text: "",
        selectedText: "",
        surrounding: undefined,
        isSecure: true,
        privacyExclusionPolicy: "block_all",
        screenshotDataUrl: undefined,
        screenshotByteLength: undefined,
        screenshotUnavailableReason: "secure_field",
      };
      this.#scrubHistoricalPreviewsForCurrentPrivacy();
      return;
    }

    if (effectivePolicy === "no_screenshot" || sensitive) {
      this.#clearFrames();
      this.#includeScreenshot = false;
      this.#capture = {
        ...capture,
        ...(sensitive
          ? {
              label: POINT_CHAT_SECURE_LABEL,
              windowTitle: undefined,
              browserUrl: undefined,
              text: "",
              selectedText: "",
              surrounding: undefined,
              isSecure: true,
            }
          : {}),
        ...(effectivePolicy ? { privacyExclusionPolicy: effectivePolicy } : {}),
        screenshotDataUrl: undefined,
        screenshotByteLength: undefined,
        screenshotUnavailableReason:
          effectivePolicy === "no_screenshot" && !sensitive
            ? "privacy_exclusion"
            : "secure_field",
      };
      this.#scrubHistoricalPreviewsForCurrentPrivacy();
    }
  }

  #scrubHistoricalPreviewsForCurrentPrivacy(): void {
    const exclusions = this.#readSettings().privacyExclusions;
    for (let i = 0; i < this.#localCapturePreviews.length; i += 1) {
      const entry = this.#localCapturePreviews[i]!;
      const evalEntry =
        entry.identities && entry.identities.length > 0
          ? this.#evaluateIdentitiesPrivacy(
              entry.identities,
              entry.identitiesComplete !== false,
            )
          : {
              effectivePolicy: matchCustomPrivacyExclusion(
                { appName: entry.appName },
                exclusions,
              ),
              sensitive: isSecureFieldIndicator({ appName: entry.appName }),
            };
      const missingProvenanceWithRules =
        (!entry.identities || entry.identities.length === 0) &&
        exclusions.length > 0;
      const stripTextMeta =
        evalEntry.effectivePolicy === "block_all" ||
        evalEntry.sensitive ||
        missingProvenanceWithRules;
      const stripShot =
        stripTextMeta || evalEntry.effectivePolicy === "no_screenshot";
      if (stripShot || stripTextMeta) {
        this.#localCapturePreviews[i] = {
          ...entry,
          ...(stripTextMeta
            ? {
                label:
                  evalEntry.effectivePolicy === "block_all" ||
                  missingProvenanceWithRules
                    ? POINT_CHAT_BLOCKED_LABEL
                    : POINT_CHAT_SECURE_LABEL,
              }
            : {}),
          screenshotDataUrl: undefined,
        };
      }
    }
    this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
      this.#messages,
    );
  }

  async #verifyRegionCaptureSafety(params: {
    readonly bounds: PointChatBounds;
    readonly mode: PointChatCaptureMode;
    readonly rulesVersionAtStart: number;
  }): Promise<ch.RegionCaptureVerificationResult> {
    const exclusions = this.#readSettings().privacyExclusions;
    const exclusionsCorrupted = Boolean(
      this.#ctx?.config.pointChatPrivacyExclusionsCorrupted?.(),
    );
    if (exclusionsCorrupted) {
      return { safe: false, reason: "privacy_exclusion" };
    }
    if (this.#privacyRulesVersion !== params.rulesVersionAtStart) {
      return { safe: false, reason: "privacy_exclusion" };
    }
    const probe = await ch.probeRegionWindowPrivacy({
      bounds: params.bounds,
      listVisibleWindows: this.#nativeBridge?.listVisibleWindows,
      windowAt: this.#nativeBridge?.windowAt,
      privacyExclusions: exclusions,
      exclusionsCorrupted,
      excludePid: process.pid,
      excludePids: ch.collectLingerExcludePids(),
    });
    if (this.#privacyRulesVersion !== params.rulesVersionAtStart) {
      return { safe: false, reason: "privacy_exclusion" };
    }
    if (probe.strictestPolicy === "block_all" || probe.anySecure) {
      return { safe: false, reason: "secure_field" };
    }
    if (probe.strictestPolicy === "no_screenshot") {
      return { safe: false, reason: "privacy_exclusion" };
    }
    // Fail-Closed unconditionally whenever complete same-frame visible-window
    // coverage cannot be proven or no approved window targets exist.
    if (
      probe.unverified ||
      probe.snapshotFingerprint === null ||
      probe.approvedWindows.length === 0
    ) {
      return {
        safe: false,
        reason: exclusions.length > 0 ? "privacy_exclusion" : "capture_failed",
      };
    }
    return {
      safe: true,
      primaryHit: probe.primaryHit,
      approvedWindows: probe.approvedWindows,
      intersectingIdentities: probe.intersectingIdentities,
    };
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

  #probeInitialCursorHover(gen: number): void {
    const warmup = this.#nativeBridge?.warmup?.().catch(() => undefined);
    const cursor = ch.readCurrentCursorScreenPoint();
    if (!cursor) return;
    void Promise.resolve(warmup).then(() => {
      if (!this.#isPickingGen(gen) || this.#hasPointerHover) return;
      void this.#runHoverProbe(gen, cursor);
    });
  }

  async #handleHoverAt(input: {
    readonly x: number;
    readonly y: number;
  }): Promise<PointChatHoverPayload | null> {
    if (!this.#isPickingGen(this.#sessionGen)) return null;
    this.#hasPointerHover = true;
    return this.#runHoverProbe(this.#sessionGen, input);
  }

  async #runHoverProbe(
    gen: number,
    input: { readonly x: number; readonly y: number },
  ): Promise<PointChatHoverPayload | null> {
    this.#activeHoverDisplayId = ch.focusOverlayAtPoint(
      this.#overlays,
      this.#activeHoverDisplayId,
      input.x,
      input.y,
    );
    const hit = await this.#nativeBridge?.hitTest(input.x, input.y, {
      excludePid: process.pid,
      excludePids: ch.collectLingerExcludePids(),
    });
    if (!this.#isPickingGen(gen)) return null;
    if (!hit?.found) {
      this.#activeHoverToken = null;
      this.#lastHover = null;
      this.#lastHoverIdentity = null;
      this.#updateHoverAcrossOverlays(null);
      return null;
    }
    const iconDataUrl = await this.#iconCache.getIconDataUrl(hit.appPath);
    if (!this.#isPickingGen(gen)) return null;
    // Read latest privacy exclusions AFTER awaiting the icon so hot-added
    // block_all rules take effect immediately on the hover payload.
    const exclusions = this.#readSettings().privacyExclusions;
    const identity = ch.buildHoverIdentityRecord(hit, exclusions);
    const payload = ch.buildHoverPayload(hit, iconDataUrl, exclusions);
    this.#rememberHover(payload, identity);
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
    const iconDataUrl = await this.#iconCache.getIconDataUrl(hit.appPath);
    if (!this.#isPickingGen(gen)) return null;
    const exclusions = this.#readSettings().privacyExclusions;
    const identity = ch.buildHoverIdentityRecord(hit, exclusions);
    const payload = ch.buildHoverPayload(hit, iconDataUrl, exclusions);
    this.#rememberHover(payload, identity);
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
    const rulesVersionAtStart = this.#privacyRulesVersion;
    this.#commitInFlight = true;
    const matchedHover =
      (input.token ? this.#hoverByToken.get(input.token) : undefined) ??
      this.#lastHover;
    const matchedHoverIdentity =
      (input.token ? this.#hoverIdentityByToken.get(input.token) : undefined) ??
      this.#lastHoverIdentity;
    const hoverWasSecure =
      matchedHover?.isSecure === true ||
      matchedHoverIdentity?.isSecure === true;

    try {
      const inspected = await this.#nativeBridge?.inspect({
        ...(input.token ? { token: input.token } : {}),
        x: input.x,
        y: input.y,
        excludePid: process.pid,
        excludePids: ch.collectLingerExcludePids(),
      });
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }
      if (
        inspected &&
        !inspected.found &&
        inspected.reason === "window_changed"
      ) {
        this.#clearHoverState();
        this.#updateHoverAcrossOverlays(null);
        return {
          ok: false,
          error: "Target window moved or closed. Please point again.",
        };
      }

      const appIconDataUrl =
        (await this.#iconCache.getIconDataUrl(
          inspected?.appPath ?? matchedHoverIdentity?.appPath,
        )) ?? matchedHover?.appIconDataUrl;
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }

      const exclusions = this.#readSettings().privacyExclusions;
      const resolved = ch.resolveCommitElementFields({
        inspected,
        matchedHover,
        matchedHoverIdentity,
        inputMode: input.mode,
        inputBounds: input.bounds,
        hoverWasSecure,
        privacyExclusions: exclusions,
      });
      const captureIdentity: HoverIdentityRecord = {
        appName:
          inspected?.appName ??
          matchedHoverIdentity?.appName ??
          matchedHover?.appName ??
          "Screen",
        ...((inspected?.bundleId ??
        matchedHoverIdentity?.bundleId ??
        matchedHover?.bundleId)
          ? {
              bundleId:
                inspected?.bundleId ??
                matchedHoverIdentity?.bundleId ??
                matchedHover?.bundleId,
            }
          : {}),
        ...((inspected?.appPath ?? matchedHoverIdentity?.appPath)
          ? { appPath: inspected?.appPath ?? matchedHoverIdentity?.appPath }
          : {}),
        ...((inspected?.windowTitle ??
        matchedHoverIdentity?.windowTitle ??
        matchedHover?.windowTitle)
          ? {
              windowTitle:
                inspected?.windowTitle ??
                matchedHoverIdentity?.windowTitle ??
                matchedHover?.windowTitle,
            }
          : {}),
        ...((inspected?.role ??
        matchedHoverIdentity?.role ??
        matchedHover?.role)
          ? {
              role:
                inspected?.role ??
                matchedHoverIdentity?.role ??
                matchedHover?.role,
            }
          : {}),
        ...((inspected?.subrole ?? matchedHoverIdentity?.subrole)
          ? { subrole: inspected?.subrole ?? matchedHoverIdentity?.subrole }
          : {}),
        ...(resolved.windowId !== undefined
          ? { windowId: resolved.windowId }
          : {}),
        ...(resolved.pid !== undefined ? { pid: resolved.pid } : {}),
        isSecure: resolved.sanitized.isSecure,
        exclusionPolicy: resolved.sanitized.privacyExclusionPolicy ?? null,
      };

      return await this.#finalizeCommit({
        gen,
        rulesVersionAtStart,
        ...resolved,
        captureIdentities: [captureIdentity],
        captureIdentitiesComplete: true,
        appIconDataUrl,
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
    const rulesVersionAtStart = this.#privacyRulesVersion;
    this.#commitInFlight = true;
    try {
      const exclusions = this.#readSettings().privacyExclusions;
      const exclusionsCorrupted = Boolean(
        this.#ctx?.config.pointChatPrivacyExclusionsCorrupted?.(),
      );
      const probe = await ch.probeRegionWindowPrivacy({
        bounds: input.bounds,
        listVisibleWindows: this.#nativeBridge?.listVisibleWindows,
        windowAt: this.#nativeBridge?.windowAt,
        privacyExclusions: exclusions,
        exclusionsCorrupted,
        excludePid: process.pid,
        excludePids: ch.collectLingerExcludePids(),
      });
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }
      const hint = probe.primaryHit;
      const appIconDataUrl = await this.#iconCache.getIconDataUrl(
        hint?.appPath,
      );
      if (gen !== this.#sessionGen || this.#stopping) {
        return { ok: false, error: "Session cancelled." };
      }
      const latestExclusions = this.#readSettings().privacyExclusions;
      const latestEval = this.#evaluateIdentitiesPrivacy(
        probe.intersectingIdentities,
        !probe.unverified,
        "region",
        probe.strictestPolicy,
        probe.anySecure,
      );
      const sanitized = ch.sanitizeRegionCaptureHint(
        hint,
        input.bounds,
        latestExclusions,
        {
          anySecure: latestEval.sensitive,
          strictestPolicy: latestEval.effectivePolicy,
        },
      );
      const captureIdentities: readonly HoverIdentityRecord[] =
        probe.intersectingIdentities.length > 0
          ? probe.intersectingIdentities
          : [
              {
                appName: hint?.appName ?? "Screen Region",
                ...(hint?.bundleId ? { bundleId: hint.bundleId } : {}),
                ...(hint?.appPath ? { appPath: hint.appPath } : {}),
                ...(hint?.windowTitle ? { windowTitle: hint.windowTitle } : {}),
                ...(hint?.role ? { role: hint.role } : {}),
                ...(hint?.subrole ? { subrole: hint.subrole } : {}),
                ...(hint?.windowId !== undefined
                  ? { windowId: hint.windowId }
                  : {}),
                ...(hint?.pid !== undefined ? { pid: hint.pid } : {}),
                isSecure: sanitized.isSecure,
                exclusionPolicy: sanitized.privacyExclusionPolicy ?? null,
              },
            ];

      let suppressScreenshotReason:
        | PointChatTargetCapture["screenshotUnavailableReason"]
        | undefined;
      if (
        sanitized.isSecure ||
        sanitized.privacyExclusionPolicy === "block_all"
      ) {
        suppressScreenshotReason = "secure_field";
      } else if (
        sanitized.privacyExclusionPolicy === "no_screenshot" ||
        exclusionsCorrupted
      ) {
        suppressScreenshotReason = "privacy_exclusion";
      } else if (probe.unverified || probe.snapshotFingerprint === null) {
        suppressScreenshotReason =
          latestExclusions.length > 0 ? "privacy_exclusion" : "capture_failed";
      }

      return await this.#finalizeCommit({
        gen,
        rulesVersionAtStart,
        mode: "region",
        bounds: input.bounds,
        sanitized,
        captureIdentities,
        captureIdentitiesComplete: !probe.unverified,
        appIconDataUrl,
        scopeDepth: 0,
        maxScopeDepth: 0,
        ...(hint?.windowId !== undefined ? { windowId: hint.windowId } : {}),
        ...(hint?.pid !== undefined ? { pid: hint.pid } : {}),
        ...(suppressScreenshotReason ? { suppressScreenshotReason } : {}),
      });
    } finally {
      if (gen === this.#sessionGen) {
        this.#commitInFlight = false;
      }
    }
  }

  async #finalizeCommit(input: {
    readonly gen: number;
    readonly rulesVersionAtStart: number;
    readonly mode: PointChatCaptureMode;
    readonly bounds: PointChatBounds;
    readonly sanitized: SanitizedPointChatCaptureFields;
    readonly captureIdentities: readonly HoverIdentityRecord[];
    readonly captureIdentitiesComplete: boolean;
    readonly appIconDataUrl?: string;
    readonly scopeDepth: number;
    readonly maxScopeDepth: number;
    readonly windowId?: number;
    readonly pid?: number;
    readonly suppressScreenshotReason?: PointChatTargetCapture["screenshotUnavailableReason"];
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    if (this.#stopping || input.gen !== this.#sessionGen) {
      return { ok: false, error: "Session cancelled." };
    }
    const rulesVersionAtStart = input.rulesVersionAtStart;
    const { targetDisplay, targetDisplayId } =
      ch.pruneOverlaysOutsideTargetDisplay(this.#overlays, input.bounds);

    const targetOverlay = this.#overlays.get(targetDisplayId);
    const perms = this.#probePermissions();
    const rulesDriftedBeforeShot =
      this.#privacyRulesVersion !== rulesVersionAtStart;
    const {
      screenshot: rawScreenshot,
      unavailableReason: rawReason,
      capturedIdentities,
    } = rulesDriftedBeforeShot
      ? {
          screenshot: null,
          unavailableReason: "privacy_exclusion" as const,
          capturedIdentities: undefined,
        }
      : await ch.captureCommitScreenshot({
          platform: this.#platform,
          bounds: input.bounds,
          mode: input.mode,
          isSecure: input.sanitized.isSecure,
          ...(input.sanitized.privacyExclusionPolicy
            ? {
                privacyExclusionPolicy: input.sanitized.privacyExclusionPolicy,
              }
            : {}),
          suppressReason: input.suppressScreenshotReason,
          includeScreenshot: this.#includeScreenshot,
          isTextOnly: this.#selectedAgent()?.supportsVision === false,
          perms,
          hideDelayMs: this.#captureHideDelayMs,
          targetOverlay,
          nativeWindowTarget: ch.buildNativeWindowCaptureTarget({
            captureWindow: this.#nativeBridge?.captureWindow,
            captureApprovedRegion: this.#nativeBridge?.captureApprovedRegion,
            windowId: input.windowId,
            pid: input.pid,
          }),
          verifyRegionTargets: () =>
            this.#verifyRegionCaptureSafety({
              bounds: input.bounds,
              mode: input.mode,
              rulesVersionAtStart,
            }),
          isAborted: () => this.#stopping || input.gen !== this.#sessionGen,
        });

    if (this.#stopping || input.gen !== this.#sessionGen) {
      rawScreenshot?.bytes.fill(0);
      return { ok: false, error: "Session cancelled." };
    }

    const rulesChangedMidCapture =
      this.#privacyRulesVersion !== rulesVersionAtStart;
    if (rulesChangedMidCapture) rawScreenshot?.bytes.fill(0);
    const screenshot = rulesChangedMidCapture ? null : rawScreenshot;
    const screenshotUnavailableReason = rulesChangedMidCapture
      ? "privacy_exclusion"
      : rawReason;

    this.#repointing = false;
    this.#clearHoverState();
    void this.#nativeBridge?.endSession?.().catch(() => undefined);
    ch.lockTargetOverlayWindow(targetOverlay, perms, input.bounds, input.mode);

    this.#clearFrames();
    this.#pendingScreenshot = screenshot;
    if (input.mode === "region") {
      this.#region = {
        display: {
          id: targetDisplay.id,
          scaleFactor: targetDisplay.scaleFactor,
          bounds: { ...targetDisplay.bounds },
          workArea: { ...targetDisplay.workArea },
        },
        crop: { ...input.bounds },
      };
    }
    this.#pendingTurnCapture = true;
    this.#captureIdentities = capturedIdentities
      ? this.#mergeCaptureIdentities(
          input.captureIdentities,
          capturedIdentities,
        )
      : input.captureIdentities;
    this.#captureIdentitiesComplete = input.captureIdentitiesComplete;
    this.#captureWindowMeta =
      input.windowId !== undefined || input.pid !== undefined
        ? { windowId: input.windowId, pid: input.pid }
        : null;
    this.#capture = ch.buildCommittedCapture({
      captureId: this.#uuid(),
      capturedAt: new Date(this.#now()).toISOString(),
      mode: input.mode,
      bounds: input.bounds,
      displayId: targetDisplayId,
      displayBounds: targetDisplay.bounds,
      sanitized: input.sanitized,
      appIconDataUrl: input.appIconDataUrl,
      scopeDepth: input.scopeDepth,
      maxScopeDepth: input.maxScopeDepth,
      screenshot,
      screenshotUnavailableReason,
    });
    if (rulesChangedMidCapture) {
      this.#reevaluateActiveCapturePrivacy();
    }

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
    const saved = this.#readSettings();
    const anchored = ch.resolveAnchoredCardLayout({
      target: targetBounds,
      workArea,
      stage,
      platform: this.#platform,
      compactMode: saved.compactMode,
      ...(stage === "chat" && saved.rememberWindowSize && saved.cardSize
        ? { rememberedChatSize: saved.cardSize }
        : {}),
    });
    this.#cardAnchorPlacement = anchored.placement;
    this.#cardWorkArea = { ...workArea };
    this.#cardShownAtMs = this.#now();
    this.#cardInteraction.focused = true;

    if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
      this.#recordProgrammaticOuterBounds(anchored.bounds);
      this.#withSuppressedResizePersist(() => {
        this.#configureCardWindowResizability(stage);
        this.#cardWindow?.setBounds?.(anchored.bounds);
      });
      applyPointChatAlwaysOnTop(
        this.#cardWindow,
        this.#platform,
        this.#cardPinned,
        "floating",
      );
      this.#syncCardOpacity();
      this.#cardWindow.show();
      this.#cardWindow.focus();
      return;
    }

    this.#recordProgrammaticOuterBounds(anchored.bounds);
    this.#cardWindow = ch.createPointChatCardWindow({
      platform: this.#platform,
      bounds: anchored.bounds,
      workArea,
      preload: this.#options.cardPreload,
      session: this.#session(),
      alwaysOnTop: this.#cardPinned,
      resizable: stage === "chat",
      initialOpacity: this.#effectiveCardOpacity(),
      isCurrent: (w) => this.#cardWindow === w,
      isStopping: () => this.#stopping,
      getCardState: () => this.getCardState(),
      onShown: () => {
        this.#cardShownAtMs = this.#now();
        this.#cardInteraction.focused = true;
        this.#syncCardOpacity();
      },
      onBlur: (w) => this.#handleCardBlur(w),
      onMove: (w) => this.#handleCardMove(w),
      onWillResize: (w) => this.#handleCardWillResize(w),
      onResize: (w) => this.#handleCardUserResize(w),
      onClosed: (w) => {
        if (this.#cardWindow !== w) return;
        this.#flushPendingCardResize();
        this.#clearResizePersistTimer();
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

  #effectiveCardOpacity(): number {
    const saved = this.#readSettings();
    return resolveEffectivePointChatOpacity({
      configuredOpacity: saved.opacity,
      opaqueOnHover: saved.opaqueOnHover,
      hovered: this.#cardInteraction.hovered,
      focused: this.#cardInteraction.focused,
      opacitySupported: this.#opacitySupported,
    });
  }

  #syncCardOpacity(): void {
    const win = this.#cardWindow;
    if (!win || win.isDestroyed()) return;
    if (!this.#opacitySupported) return;
    try {
      win.setOpacity?.(this.#effectiveCardOpacity());
    } catch {
      // Non-composited desktops degrade cleanly without error.
    }
  }

  #configureCardWindowResizability(stage: "composer" | "chat"): void {
    const win = this.#cardWindow;
    if (!win || win.isDestroyed()) return;
    const isChat = stage === "chat";
    win.setResizable?.(isChat);
    if (isChat) {
      const limits = computeStage2WindowSizeBounds(
        this.#cardWorkArea,
        pointChatCardShadowInset(this.#platform),
      );
      win.setMinimumSize?.(limits.minWidth, limits.minHeight);
      win.setMaximumSize?.(limits.maxWidth, limits.maxHeight);
    }
  }

  #withSuppressedResizePersist(fn: () => void): void {
    const prev = this.#suppressResizePersist;
    this.#suppressResizePersist = true;
    try {
      fn();
    } finally {
      this.#suppressResizePersist = prev;
    }
  }

  #recordProgrammaticOuterBounds(bounds: PointChatBounds | undefined): void {
    if (!bounds) return;
    this.#programmaticOuterSize = {
      width: bounds.width,
      height: bounds.height,
    };
  }

  #matchesProgrammaticOuterSize(outer: PointChatBounds): boolean {
    const expected = this.#programmaticOuterSize;
    if (!expected) return false;
    return outer.width === expected.width && outer.height === expected.height;
  }

  #handleCardWillResize(win: BrowserWindow): void {
    if (this.#stopping || this.#cardWindow !== win || win.isDestroyed()) {
      return;
    }
    // Electron emits `will-resize` strictly for interactive user drags (never
    // programmatic `setBounds`), so clear any programmatic clamp marker before
    // the ensuing `resize` callback fires.
    this.#programmaticOuterSize = null;
  }

  #clearResizePersistTimer(): void {
    if (this.#resizePersistTimer) {
      clearTimeout(this.#resizePersistTimer);
      this.#resizePersistTimer = undefined;
    }
  }

  #persistCardSizeNow(clamped: PointChatCardSize): void {
    if (this.#stopping) return;
    if (
      clamped.width < POINT_CHAT_CARD_EXPANDED_MIN_WIDTH ||
      clamped.height < POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT
    ) {
      // Never overwrite or wipe a legitimate user cardSize preference when a
      // tiny workArea temporarily clamps the window below Stage 2 minimums.
      return;
    }
    const latest = this.#readSettings();
    if (!latest.rememberWindowSize) return;
    if (
      latest.cardSize &&
      latest.cardSize.width === clamped.width &&
      latest.cardSize.height === clamped.height
    ) {
      return;
    }
    const next = ch.mergePointChatSettingsPatch(latest, {
      cardSize: clamped,
    });
    this.#ctx?.config.update({ pointChat: toPointChatConfig(next) });
    this.#ctx?.bus.emit("point-chat.state-changed");
  }

  #flushPendingCardResize(): void {
    const pending = this.#pendingCardResize;
    this.#pendingCardResize = null;
    this.#clearResizePersistTimer();
    if (!pending) return;
    this.#persistCardSizeNow(pending);
  }

  #syncCardDisplayBounds(win: BrowserWindow): PointChatBounds | null {
    if (typeof win.getBounds !== "function") return null;
    const outer = win.getBounds();
    const activeDisplay =
      screen.getDisplayMatching?.(outer) ??
      screen.getDisplayNearestPoint?.({
        x: Math.round(outer.x + outer.width / 2),
        y: Math.round(outer.y + outer.height / 2),
      }) ??
      screen.getPrimaryDisplay?.();
    if (activeDisplay?.workArea) {
      const nextWork = { ...activeDisplay.workArea };
      const workChanged =
        nextWork.x !== this.#cardWorkArea.x ||
        nextWork.y !== this.#cardWorkArea.y ||
        nextWork.width !== this.#cardWorkArea.width ||
        nextWork.height !== this.#cardWorkArea.height;
      if (workChanged) {
        this.#cardWorkArea = nextWork;
        if (this.#stage === "chat") {
          this.#configureCardWindowResizability("chat");
        }
      }
    }
    if (this.#stage === "chat") {
      const inset = pointChatCardShadowInset(this.#platform);
      const limits = computeStage2WindowSizeBounds(this.#cardWorkArea, inset);
      if (
        outer.width > limits.maxWidth ||
        outer.height > limits.maxHeight ||
        outer.width < limits.minWidth ||
        outer.height < limits.minHeight
      ) {
        const clampedW = Math.min(
          limits.maxWidth,
          Math.max(limits.minWidth, outer.width),
        );
        const clampedH = Math.min(
          limits.maxHeight,
          Math.max(limits.minHeight, outer.height),
        );
        const clampedX = Math.min(
          this.#cardWorkArea.x +
            Math.max(0, this.#cardWorkArea.width - clampedW),
          Math.max(this.#cardWorkArea.x, outer.x),
        );
        const clampedY = Math.min(
          this.#cardWorkArea.y +
            Math.max(0, this.#cardWorkArea.height - clampedH),
          Math.max(this.#cardWorkArea.y, outer.y),
        );
        const nextOuter = {
          x: clampedX,
          y: clampedY,
          width: clampedW,
          height: clampedH,
        };
        this.#recordProgrammaticOuterBounds(nextOuter);
        this.#withSuppressedResizePersist(() => {
          win.setBounds?.(nextOuter);
        });
        return nextOuter;
      }
    }
    return outer;
  }

  #handleCardMove(win: BrowserWindow): void {
    if (
      this.#stopping ||
      this.#suppressResizePersist ||
      this.#cardWindow !== win ||
      win.isDestroyed()
    ) {
      return;
    }
    this.#syncCardDisplayBounds(win);
  }

  #handleCardUserResize(win: BrowserWindow): void {
    if (
      this.#stopping ||
      this.#suppressResizePersist ||
      this.#cardWindow !== win ||
      win.isDestroyed() ||
      this.#stage !== "chat"
    ) {
      return;
    }
    if (typeof win.getBounds !== "function") return;
    const rawOuter = win.getBounds();
    if (this.#matchesProgrammaticOuterSize(rawOuter)) {
      // Async Electron resize callback produced by our own programmatic
      // move-clamp / morph / anchor setBounds call — never overwrite the
      // user's saved cardSize preference.
      return;
    }
    this.#programmaticOuterSize = null;
    const outer = this.#syncCardDisplayBounds(win);
    if (!outer) return;
    const saved = this.#readSettings();
    if (!saved.rememberWindowSize) return;
    const inset = pointChatCardShadowInset(this.#platform);
    const clamped = clampResizableChatCardSize(
      {
        width: outer.width - inset * 2,
        height: outer.height - inset * 2,
      },
      this.#cardWorkArea,
      inset,
    );
    this.#pendingCardResize = clamped;
    this.#clearResizePersistTimer();
    const persist = (): void => {
      this.#resizePersistTimer = undefined;
      const target = this.#pendingCardResize;
      this.#pendingCardResize = null;
      if (target) this.#persistCardSizeNow(target);
    };
    if (this.#resizePersistDebounceMs <= 0) {
      persist();
      return;
    }
    this.#resizePersistTimer = setTimeout(
      persist,
      this.#resizePersistDebounceMs,
    );
    this.#resizePersistTimer.unref?.();
  }

  #handleCardBlur(win: BrowserWindow): void {
    if (this.#stopping || this.#cardWindow !== win || win.isDestroyed()) return;
    this.#cardInteraction.focused = false;
    this.#syncCardOpacity();
    const evaluateAutoClose = (): boolean => {
      const saved = this.#readSettings();
      return shouldAutoClosePointChatOnBlur({
        mode: saved.autoCloseOnBlur,
        stage: this.#stage,
        hasActiveRun: Boolean(this.#activeRun || this.#submitInFlight),
        isRecording:
          this.#cardInteraction.recording ||
          this.#now() < this.#dictationStartingUntilMs,
        hasDraft: this.#cardInteraction.hasDraft,
        popoverOpen: this.#cardInteraction.popoverOpen,
        manuallyPinned: this.#manuallyPinned,
        screenshotHideInFlight: this.#screenshotHideInFlight,
        nowMs: this.#now(),
        shownAtMs: this.#cardShownAtMs,
        graceMs: this.#blurDismissGraceMs,
      });
    };
    if (!evaluateAutoClose()) return;
    const blurGen = this.#sessionGen;
    void this.#queryCardInteractionState(win).then((fresh) => {
      if (
        !fresh ||
        this.#stopping ||
        this.#sessionGen !== blurGen ||
        this.#cardWindow !== win ||
        win.isDestroyed()
      ) {
        return;
      }
      if (fresh.hasDraft !== undefined) {
        this.#cardInteraction.hasDraft = fresh.hasDraft;
      }
      if (fresh.popoverOpen !== undefined) {
        this.#cardInteraction.popoverOpen = fresh.popoverOpen;
      }
      if (fresh.recording !== undefined) {
        this.#cardInteraction.recording = fresh.recording;
        if (fresh.recording) {
          this.#dictationStartingUntilMs = Math.max(
            this.#dictationStartingUntilMs,
            this.#now() + DICTATION_STARTING_GUARD_MS,
          );
        }
      }
      if (fresh.hovered !== undefined) {
        this.#cardInteraction.hovered = fresh.hovered;
      }
      const winFocused =
        typeof win.isFocused === "function" ? win.isFocused() : false;
      if (winFocused || fresh.focused === true) {
        this.#cardInteraction.focused = true;
        this.#syncCardOpacity();
        return;
      }
      if (evaluateAutoClose()) {
        this.cancelSession();
      }
    });
  }

  async #handleSetPinned(pinned: boolean): Promise<void> {
    this.#cardPinned = pinned;
    this.#manuallyPinned = pinned;
    if (this.#cardWindow && !this.#cardWindow.isDestroyed()) {
      applyPointChatAlwaysOnTop(
        this.#cardWindow,
        this.#platform,
        pinned,
        "floating",
      );
    }
    const next = ch.mergePointChatSettingsPatch(this.#readSettings(), {
      autoPin: pinned,
    });
    this.#ctx?.config.update({ pointChat: toPointChatConfig(next) });
    this.#pushCardState();
    this.#ctx?.bus.emit("point-chat.state-changed");
  }

  #handleSetInteractionState(patch: PointChatCardInteractionState): void {
    if (patch.hasDraft !== undefined) {
      this.#cardInteraction.hasDraft = patch.hasDraft;
    }
    if (patch.popoverOpen !== undefined) {
      this.#cardInteraction.popoverOpen = patch.popoverOpen;
    }
    if (patch.recording !== undefined) {
      this.#cardInteraction.recording = patch.recording;
      this.#dictationStartingUntilMs = 0;
    }
    if (patch.hovered !== undefined) {
      this.#cardInteraction.hovered = patch.hovered;
    }
    if (patch.focused !== undefined) {
      this.#cardInteraction.focused = patch.focused;
    }
    this.#syncCardOpacity();
  }

  async #writeClipboardText(
    text: string,
    assertStillAllowed: () => boolean,
  ): Promise<"ok" | "blocked"> {
    if (this.#options.clipboard) {
      if (!assertStillAllowed()) return "blocked";
      await this.#options.clipboard.writeText(text);
      return "ok";
    }
    const loadElectron =
      this.#options.loadElectron ?? (() => import("electron"));
    const electron = await loadElectron();
    // Zero-async privacy re-verification immediately before clipboard write.
    if (!assertStillAllowed()) return "blocked";
    await electron.clipboard?.writeText(text);
    return "ok";
  }

  async #writeClipboardImage(
    bytes: Buffer,
    mediaType: "image/png" | "image/jpeg",
    assertStillAllowed: () => boolean,
  ): Promise<"ok" | "blocked"> {
    if (this.#options.clipboard) {
      if (!assertStillAllowed()) return "blocked";
      await this.#options.clipboard.writeImageBuffer(bytes, mediaType);
      return "ok";
    }
    const loadElectron =
      this.#options.loadElectron ?? (() => import("electron"));
    const electron = await loadElectron();
    const copied = new Uint8Array(bytes.byteLength);
    copied.set(bytes);
    const blob = new Blob([copied], { type: mediaType });
    const item = new electron.ClipboardItem({ [mediaType]: blob });
    // Zero-async privacy re-verification immediately before clipboard write.
    if (!assertStillAllowed()) return "blocked";
    await electron.clipboard?.write([item]);
    return "ok";
  }

  async #handleRunLocalAction(input: {
    readonly kind: "local_copy" | "local_note";
  }): Promise<PointChatLocalActionResult> {
    this.#reevaluateActiveCapturePrivacy();
    const capture = this.#capture;
    if (!capture) {
      return {
        ok: false,
        errorCode: "NO_CAPTURE",
        error: "Select a target on screen first.",
      };
    }
    if (capture.isSecure || capture.privacyExclusionPolicy === "block_all") {
      return {
        ok: false,
        errorCode: "PRIVACY_BLOCKED",
        error: "Protected content is blocked by local privacy guardrails.",
      };
    }

    const genAtLocalAction = this.#sessionGen;
    const rulesVersionAtLocalAction = this.#privacyRulesVersion;
    const identitiesAtLocalAction = [...this.#captureIdentities];
    const identitiesCompleteAtLocalAction = this.#captureIdentitiesComplete;
    const captureModeAtLocalAction = capture.mode;
    const assertLocalPrivacyStillAllowed = ():
      | { readonly allow: true }
      | { readonly allow: false; readonly message: string } => {
      if (
        this.#stopping ||
        this.#sessionGen !== genAtLocalAction ||
        this.#capture?.captureId !== capture.captureId
      ) {
        return {
          allow: false,
          message: "Select a target on screen first.",
        };
      }
      if (this.#privacyRulesVersion !== rulesVersionAtLocalAction) {
        this.#reevaluateActiveCapturePrivacy();
      }
      const latest = this.#evaluateIdentitiesPrivacy(
        identitiesAtLocalAction,
        identitiesCompleteAtLocalAction,
        captureModeAtLocalAction,
      );
      if (
        latest.effectivePolicy === "block_all" ||
        latest.sensitive ||
        this.#capture?.isSecure === true ||
        this.#capture?.privacyExclusionPolicy === "block_all"
      ) {
        this.#reevaluateActiveCapturePrivacy();
        return {
          allow: false,
          message: "Protected content is blocked by local privacy guardrails.",
        };
      }
      return { allow: true };
    };
    const assertLocalImageCopyStillAllowed = (): boolean => {
      const base = assertLocalPrivacyStillAllowed();
      if (!base.allow) return false;
      const corrupted = Boolean(
        this.#ctx?.config.pointChatPrivacyExclusionsCorrupted?.(),
      );
      const latest = this.#evaluateIdentitiesPrivacy(
        identitiesAtLocalAction,
        identitiesCompleteAtLocalAction,
        captureModeAtLocalAction,
      );
      if (
        corrupted ||
        latest.effectivePolicy === "no_screenshot" ||
        this.#capture?.privacyExclusionPolicy === "no_screenshot" ||
        !this.#pendingScreenshot
      ) {
        this.#reevaluateActiveCapturePrivacy();
        return false;
      }
      return true;
    };

    if (input.kind === "local_copy") {
      const sanitizedText = (capture.selectedText || capture.text || "").trim();
      if (sanitizedText) {
        const check = assertLocalPrivacyStillAllowed();
        if (!check.allow) {
          return {
            ok: false,
            errorCode: "PRIVACY_BLOCKED",
            error: check.message,
          };
        }
        try {
          const outcome = await this.#writeClipboardText(
            sanitizedText,
            () => assertLocalPrivacyStillAllowed().allow,
          );
          if (outcome === "blocked") {
            return {
              ok: false,
              errorCode: "PRIVACY_BLOCKED",
              error:
                "Protected content is blocked by local privacy guardrails.",
            };
          }
          return { ok: true, copiedKind: "text" };
        } catch {
          return {
            ok: false,
            errorCode: "COPY_FAILED",
            error: "Could not copy captured text.",
          };
        }
      }
      if (
        this.#pendingScreenshot &&
        capture.privacyExclusionPolicy !== "no_screenshot"
      ) {
        if (!assertLocalImageCopyStillAllowed()) {
          return {
            ok: false,
            errorCode: "PRIVACY_BLOCKED",
            error: "Protected content is blocked by local privacy guardrails.",
          };
        }
        try {
          const outcome = await this.#writeClipboardImage(
            this.#pendingScreenshot.bytes,
            this.#pendingScreenshot.mediaType,
            assertLocalImageCopyStillAllowed,
          );
          if (outcome === "blocked") {
            return {
              ok: false,
              errorCode: "PRIVACY_BLOCKED",
              error:
                "Protected content is blocked by local privacy guardrails.",
            };
          }
          return { ok: true, copiedKind: "image" };
        } catch {
          return {
            ok: false,
            errorCode: "COPY_FAILED",
            error: "Could not copy captured screenshot.",
          };
        }
      }
      return {
        ok: false,
        errorCode: "NO_COPYABLE_CONTENT",
        error: "No text or screenshot is available to copy.",
      };
    }

    // Zero-token local_note: serialize against double-click and cross-session
    // races with a monotonic request lock token, reuse QuickNoteModule / Pocket
    // Notes endpoint, and gate every queued GET/PUT/409 retry on live privacy.
    if (this.#localNoteLockToken !== null) {
      return {
        ok: false,
        errorCode: "NOTE_IN_FLIGHT",
        error: "Saving to Pocket Note is already in progress.",
      };
    }
    const noteBody = formatPointChatCaptureForPocketNote(capture);
    if (!noteBody) {
      return {
        ok: false,
        errorCode: "PRIVACY_BLOCKED",
        error: "Protected or empty capture cannot be saved.",
      };
    }

    const lockToken = ++this.#localNoteSeq;
    this.#localNoteLockToken = lockToken;
    let abortedByPrivacy = false;
    const beforeNoteWrite = ():
      | { readonly allow: true }
      | {
          readonly allow: false;
          readonly message: string;
          readonly error: string;
        } => {
      const verdict = assertLocalPrivacyStillAllowed();
      if (!verdict.allow) {
        abortedByPrivacy = true;
        return {
          allow: false,
          message: verdict.message,
          error: verdict.message,
        };
      }
      return { allow: true };
    };
    try {
      try {
        const quickNote = this.#ctx?.get<
          Module & {
            savePocketNote?: (
              text: string,
              options?: {
                readonly beforeWrite?: () =>
                  | { readonly allow: true }
                  | { readonly allow: false; readonly message?: string };
              },
            ) => Promise<{ readonly ok: boolean; readonly message?: string }>;
          }
        >("QuickNote");
        if (typeof quickNote?.savePocketNote === "function") {
          const res = await quickNote.savePocketNote(noteBody, {
            beforeWrite: beforeNoteWrite,
          });
          if (res.ok) return { ok: true };
          return {
            ok: false,
            errorCode: abortedByPrivacy
              ? "PRIVACY_BLOCKED"
              : "NOTE_SAVE_FAILED",
            error: res.message || "Could not save Pocket Note.",
          };
        }
      } catch {
        // QuickNote module may be absent in isolated tests; fall through to service.
      }

      if (!this.#service) {
        return {
          ok: false,
          errorCode: "NOTE_UNAVAILABLE",
          error: "Pocket Notes are unavailable.",
        };
      }
      const saved = await this.#service.appendPocketNote(
        noteBody,
        beforeNoteWrite,
      );
      if (!saved.ok) {
        return {
          ok: false,
          errorCode:
            abortedByPrivacy || saved.code === "PRIVACY_BLOCKED"
              ? "PRIVACY_BLOCKED"
              : "NOTE_SAVE_FAILED",
          error: saved.error,
        };
      }
      this.#ctx?.bus.emit("pocket-note.updated", {
        tenantId: saved.tenantId,
        date: saved.date,
        ...(saved.updatedAt ? { updatedAt: saved.updatedAt } : {}),
      });
      return { ok: true };
    } finally {
      if (this.#localNoteLockToken === lockToken) {
        this.#localNoteLockToken = null;
      }
    }
  }

  #handleOpenSettings(): void {
    ch.openPointChatSettingsInMainWindow({
      ctx: this.#ctx,
      openSettingsInMainWindow: this.#options.openSettingsInMainWindow,
    });
  }

  async #refreshAgents(forceRefresh: boolean): Promise<void> {
    if (!this.#service) return;
    const gen = this.#sessionGen;
    const epoch = this.#agentsRefreshEpoch;
    const resolved = await this.#service.resolveAgents({ forceRefresh });
    if (
      this.#stopping ||
      gen !== this.#sessionGen ||
      epoch !== this.#agentsRefreshEpoch
    ) {
      return;
    }
    this.#connected = resolved.connected;
    this.#signedIn = resolved.signedIn;
    this.#agents = resolved.agents;
    this.#agentsLoaded = resolved.connected && resolved.signedIn;
    if (resolved.error && !this.#error) {
      this.#error = resolved.error;
    } else if (!resolved.error && this.#error?.code === "AGENTS_LOAD_FAILED") {
      this.#error = null;
    }
    this.#selectedAgentActorId = ch.reconcileSelectedAgentActorId(
      this.#agents,
      this.#selectedAgentActorId,
      this.#sideChatId ? this.#sideChatAgentActorId : null,
    );
    this.#pushCardState();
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
      // A cancelled capture cannot restore the card from its stale session.
      if (this.#screenshotHideInFlight) {
        this.#screenshotHideInFlight = false;
        this.#syncCardOpacity();
        if (this.#cardWindow?.isVisible?.() === false) this.#cardWindow.show();
      }
    }
    this.#stopWatching();
    this.#sideChatId = null;
    this.#parentRoomId = null;
    this.#sideChatAgentActorId = null;
    this.#sideChatReasoningEffort = null;
    this.#messages = [];
    this.#activeRun = null;
    this.#lastWatchActiveRun = null;
    this.#pendingRunSinceMs = null;
    this.#pendingRunMinAgentMsgs = 0;
    this.#localCapturePreviews.length = 0;
    this.#pendingTurnCapture = Boolean(this.#capture);
  }

  #recordLocalPreview(
    localId: string,
    capture: PointChatTargetCapture | null,
    prompt: string,
    screenshotPreviewUrl?: string,
    messageId?: string,
    identities?: readonly HoverIdentityRecord[],
    identitiesComplete?: boolean,
  ): LocalCapturePreview | undefined {
    if (!capture) return undefined;
    const entry = ch.buildLocalCapturePreviewEntry({
      localId,
      capture,
      prompt,
      screenshotPreviewUrl,
      messageId,
      ...(identities ? { identities } : {}),
      ...(identitiesComplete !== undefined ? { identitiesComplete } : {}),
    });
    this.#localCapturePreviews.push(entry);
    return entry;
  }

  #bindPreviewServerMessageId(
    localId: string,
    messageId: string | undefined,
  ): void {
    if (!messageId) return;
    const entry = this.#localCapturePreviews.find((p) => p.localId === localId);
    if (entry) {
      entry.messageId = messageId;
    }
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
    if (this.#screenshotHideInFlight) return;
    const gen = this.#sessionGen;
    this.#reevaluateActiveCapturePrivacy();
    if (patch.includeScreenshot !== undefined) {
      this.#sessionScreenshotOverridden = true;
      const blockedByPolicy =
        this.#capture?.isSecure === true ||
        this.#capture?.privacyExclusionPolicy === "no_screenshot" ||
        this.#capture?.privacyExclusionPolicy === "block_all";
      this.#includeScreenshot =
        this.#selectedAgent()?.supportsVision === false || blockedByPolicy
          ? false
          : patch.includeScreenshot;
      if (
        this.#includeScreenshot &&
        !this.#pendingScreenshot &&
        this.#capture &&
        !this.#capture.isSecure &&
        !blockedByPolicy
      ) {
        await this.#captureScreenshotOnDemand(gen);
        if (this.#stopping || gen !== this.#sessionGen) return;
      }
    }
    if (patch.includeSurrounding !== undefined) {
      this.#sessionSurroundingOverridden = true;
      this.#includeSurrounding = patch.includeSurrounding;
    }
    this.#pushCardState();
  }

  async #recaptureRegion(): Promise<void> {
    if (
      !this.#region ||
      (!this.#pendingScreenshot && !this.#region.error) ||
      !this.#includeScreenshot ||
      this.#submitInFlight ||
      this.#screenshotHideInFlight ||
      (this.#stage !== "composer" && this.#stage !== "chat") ||
      this.#selectedAgent()?.supportsVision === false
    )
      return;
    const gen = this.#sessionGen;
    await this.#captureScreenshotOnDemand(gen);
    if (gen === this.#sessionGen) this.#pushCardState();
  }

  #discardRecapture(): void {
    const region = this.#region;
    if (
      !region?.before ||
      !this.#pendingTurnCapture ||
      this.#submitInFlight ||
      this.#screenshotHideInFlight ||
      (this.#stage !== "composer" && this.#stage !== "chat")
    )
      return;
    this.#pendingScreenshot?.bytes.fill(0);
    this.#pendingScreenshot = region.before.shot;
    this.#capture = region.before.capture;
    this.#captureIdentities = region.before.identities;
    this.#pendingTurnCapture = region.before.pending;
    region.before = undefined;
    this.#reevaluateActiveCapturePrivacy();
    this.#pushCardState();
  }

  async #captureScreenshotOnDemand(gen: number): Promise<void> {
    this.#reevaluateActiveCapturePrivacy();
    const capture = this.#capture;
    if (!capture) return;
    const rulesVersionAtStart = this.#privacyRulesVersion;
    const region = this.#region;
    const isAborted = () => this.#stopping || gen !== this.#sessionGen;
    // Check again at the native call boundary, after window enumeration and
    // before a multi-window retry. A stale descriptor needs a fresh selection.
    const canCaptureRegion = () => {
      if (isAborted() || !region || region !== this.#region) return false;
      if (
        !this.#includeScreenshot ||
        this.#selectedAgent()?.supportsVision === false
      )
        return false;
      if (
        region.error === "displayChanged" ||
        !matchesRegionDisplay(
          region.display,
          region.crop,
          screen.getAllDisplays?.() ?? [],
        )
      ) {
        region.error = "displayChanged";
      } else if (!this.#probePermissions().screenRecordingGranted) {
        region.error = "permissionDenied";
        if (!this.#pendingScreenshot)
          this.#capture = {
            ...capture,
            screenshotUnavailableReason: "permission_denied",
          };
      } else if (
        this.#privacyRulesVersion !== rulesVersionAtStart ||
        this.#ctx?.config.pointChatPrivacyExclusionsCorrupted?.()
      ) {
        region.error = "privacyBlocked";
      } else {
        region.error = undefined;
        return true;
      }
      return false;
    };
    if (capture.mode === "region" && !canCaptureRegion()) return;
    const restoreOpacity = this.#effectiveCardOpacity();
    this.#screenshotHideInFlight = true;
    if (region) this.#pushCardState();
    let appIconDataUrl = capture.appIconDataUrl;
    let outcome: Awaited<
      ReturnType<typeof ch.captureScreenshotOnDemandForCard>
    >;
    try {
      outcome = await ch.captureScreenshotOnDemandForCard({
        capture: region ? { ...capture, bounds: region.crop } : capture,
        platform: this.#platform,
        screenRecordingGranted: this.#probePermissions().screenRecordingGranted,
        hideDelayMs: this.#captureHideDelayMs,
        overlays: this.#overlays,
        cardWindow: this.#cardWindow,
        ...(this.#opacitySupported
          ? { cardRestoreOpacity: restoreOpacity }
          : {}),
        nativeWindowTarget: ch.buildNativeWindowCaptureTarget({
          captureWindow: this.#nativeBridge?.captureWindow,
          captureApprovedRegion: this.#nativeBridge?.captureApprovedRegion,
          windowId: this.#captureWindowMeta?.windowId,
          pid: this.#captureWindowMeta?.pid,
        }),
        verifyRegionTargets: () =>
          this.#verifyRegionCaptureSafety({
            bounds: region?.crop ?? capture.bounds,
            mode: capture.mode,
            rulesVersionAtStart,
          }),
        canCaptureRegion,
        isAborted,
      });
      if (
        region &&
        this.#pendingScreenshot &&
        outcome.kind === "captured" &&
        outcome.shot &&
        outcome.primaryHit?.appPath
      ) {
        appIconDataUrl =
          (await this.#iconCache.getIconDataUrl(outcome.primaryHit.appPath)) ??
          appIconDataUrl;
      }
    } finally {
      if (!isAborted()) {
        this.#screenshotHideInFlight = false;
        this.#cardShownAtMs = this.#now();
        this.#syncCardOpacity();
      }
    }
    if (
      this.#stopping ||
      gen !== this.#sessionGen ||
      this.#capture?.captureId !== capture.captureId
    ) {
      if (outcome.kind === "captured") outcome.shot?.bytes.fill(0);
      return;
    }
    if (region && !canCaptureRegion()) {
      if (outcome.kind === "captured") outcome.shot?.bytes.fill(0);
      return;
    }
    if (this.#privacyRulesVersion !== rulesVersionAtStart) {
      this.#reevaluateActiveCapturePrivacy();
      return;
    }
    if (outcome.kind === "blocked_by_policy") {
      if (region && this.#pendingScreenshot) {
        region.error =
          outcome.reason === "capture_failed"
            ? "captureFailed"
            : "privacyBlocked";
        return;
      }
      this.#includeScreenshot = false;
      this.#capture = {
        ...this.#capture,
        screenshotUnavailableReason:
          outcome.reason ??
          (capture.privacyExclusionPolicy === "no_screenshot"
            ? "privacy_exclusion"
            : "secure_field"),
      };
      return;
    }
    if (outcome.kind === "permission_denied") {
      if (region && this.#pendingScreenshot) {
        region.error = "permissionDenied";
        return;
      }
      this.#capture = {
        ...this.#capture,
        screenshotUnavailableReason: "permission_denied",
      };
      return;
    }
    if (region && outcome.shot && this.#pendingScreenshot) {
      if (!region.before) {
        region.before = {
          shot: this.#pendingScreenshot,
          capture,
          identities: this.#captureIdentities,
          pending: this.#pendingTurnCapture,
        };
      } else {
        this.#pendingScreenshot.bytes.fill(0);
      }
      this.#pendingScreenshot = outcome.shot;
      this.#pendingTurnCapture = true;
      this.#capture = ch.buildCommittedCapture({
        captureId: this.#uuid(),
        capturedAt: new Date(this.#now()).toISOString(),
        mode: "region",
        bounds: region.crop,
        displayId: capture.displayId,
        displayBounds: region.display.bounds,
        appIconDataUrl,
        sanitized: ch.sanitizeRegionCaptureHint(
          outcome.primaryHit,
          region.crop,
          this.#readSettings().privacyExclusions,
        ),
        scopeDepth: 0,
        maxScopeDepth: 0,
        screenshot: outcome.shot,
      });
      this.#captureIdentities = outcome.capturedIdentities ?? [];
      this.#reevaluateActiveCapturePrivacy();
      return;
    }
    if (outcome.capturedIdentities && outcome.capturedIdentities.length > 0) {
      this.#captureIdentities = this.#mergeCaptureIdentities(
        this.#captureIdentities,
        outcome.capturedIdentities,
      );
      this.#reevaluateActiveCapturePrivacy();
      const postPolicy = this.#capture?.privacyExclusionPolicy;
      if (
        this.#capture?.isSecure ||
        postPolicy === "block_all" ||
        postPolicy === "no_screenshot"
      ) {
        outcome.shot?.bytes.fill(0);
        return;
      }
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
    targetAgentActorId?: string;
    reasoningEffort?: PointChatReasoningEffort;
  }): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      return { ok: false, error: "Enter a question first." };
    }
    if (!this.#service) {
      return { ok: false, error: "Point & Chat service is unavailable." };
    }
    if (
      this.#stopping ||
      this.#submitInFlight ||
      this.#screenshotHideInFlight
    ) {
      return {
        ok: false,
        error: "A message is already being sent. Please wait.",
      };
    }

    // Re-evaluate latest privacy exclusions fail-closed and compute the full
    // effective submit plan BEFORE mutating any session or agent state.
    this.#reevaluateActiveCapturePrivacy();
    const rulesVersionAtSubmit = this.#privacyRulesVersion;

    const explicitTargetId = input.targetAgentActorId?.trim() || "";
    const effectiveActorId = explicitTargetId || this.#selectedAgentActorId;
    const selected = ch.resolveSelectedAgentOption(
      this.#agents,
      effectiveActorId,
    );
    // Any explicit targetAgentActorId MUST exist in the current Agent catalog
    // regardless of Air-Gap mode (never pass unknown IDs or fall back).
    if (explicitTargetId && !selected) {
      const msg =
        "The target Agent configured for this action is no longer available.";
      this.#error = { code: "AGENT_UNAVAILABLE", message: msg };
      this.#pushCardState();
      return { ok: false, error: msg };
    }
    if (
      this.#isAirgapEnabled() &&
      (!selected || selected.blockedByAirgap || !selected.isLocal)
    ) {
      const msg =
        "Air-Gapped Mode blocks cloud agents. Select a local model agent instead.";
      this.#error = { code: "AIRGAP_CLOUD_BLOCKED", message: msg };
      this.#pushCardState();
      return { ok: false, error: msg };
    }

    const saved = this.#readSettings();
    const effectiveReasoningEffort =
      input.reasoningEffort ?? saved.reasoningEffort;
    const canonicalSelectedId = this.#resolveCanonicalActorId(effectiveActorId);
    const willSwitchAgent = Boolean(
      this.#sideChatId &&
      this.#sideChatAgentActorId !== null &&
      canonicalSelectedId !== this.#sideChatAgentActorId,
    );
    const willSwitchEffort = Boolean(
      this.#sideChatId &&
      input.reasoningEffort !== undefined &&
      this.#sideChatReasoningEffort !== null &&
      effectiveReasoningEffort !== this.#sideChatReasoningEffort,
    );
    const willStartNewSideChat =
      !this.#sideChatId || willSwitchAgent || willSwitchEffort;
    const willIncludeCapture = willStartNewSideChat || this.#pendingTurnCapture;

    if (
      willIncludeCapture &&
      this.#capture?.privacyExclusionPolicy === "block_all"
    ) {
      const msg =
        "This app is blocked by your privacy exclusion list. Re-point to another target to continue.";
      this.#error = { code: "PRIVACY_EXCLUSION_BLOCKED", message: msg };
      this.#pushCardState();
      return { ok: false, error: msg };
    }

    const gen = this.#sessionGen;
    const submitSeq = ++this.#submitSeq;
    const prev = {
      stage: this.#stage,
      messages: this.#messages,
      activeRun: this.#activeRun,
      pendingTurnCapture: this.#pendingTurnCapture,
      pendingRunSinceMs: this.#pendingRunSinceMs,
      pendingRunMinAgentMsgs: this.#pendingRunMinAgentMsgs,
      selectedAgentActorId: this.#selectedAgentActorId,
      includeScreenshot: this.#includeScreenshot,
      sideChatId: this.#sideChatId,
      parentRoomId: this.#parentRoomId,
      sideChatAgentActorId: this.#sideChatAgentActorId,
      sideChatReasoningEffort: this.#sideChatReasoningEffort,
      localCapturePreviews: [...this.#localCapturePreviews],
    };
    const watchRunSeqAtSubmit = this.#watchRunObservedSeq;
    const optimisticLocalId = `local-${this.#uuid()}`;

    if (explicitTargetId) {
      this.#selectedAgentActorId = effectiveActorId;
      if (selected?.supportsVision === false) {
        this.#includeScreenshot = false;
      }
    }

    this.#submitInFlight = true;
    const isStaleSubmit = (): boolean =>
      this.#stopping ||
      gen !== this.#sessionGen ||
      submitSeq !== this.#submitSeq;

    try {
      const switchingExistingSideChat =
        Boolean(prev.sideChatId) && (willSwitchAgent || willSwitchEffort);
      if (switchingExistingSideChat) {
        // Pause watching the previous Side Chat during creation, but preserve
        // prev.sideChatId & prev.messages intact until the new session succeeds.
        this.#stopWatching();
      }

      const captureSnapshot = this.#capture;
      const captureIdentitiesSnapshot = [...this.#captureIdentities];
      const captureIdentitiesCompleteSnapshot = this.#captureIdentitiesComplete;
      const { attachment, screenshotPreviewUrl, envelope } =
        ch.prepareSubmitPayload({
          capture: captureSnapshot,
          includeScreenshot: this.#includeScreenshot,
          includeSurrounding: this.#includeSurrounding,
          selectedAgent: selected,
          pendingScreenshot: this.#pendingScreenshot,
        });

      const wasComposer = prev.stage === "composer";
      if (wasComposer) {
        this.#stage = "chat";
        this.#morphCardToExpanded();
      }

      const rollbackSubmit = (
        code: string,
        message: string,
      ): { readonly ok: false; readonly error: string } => {
        if (isStaleSubmit()) {
          return { ok: false, error: "Session cancelled." };
        }
        this.#selectedAgentActorId = prev.selectedAgentActorId;
        this.#includeScreenshot = prev.includeScreenshot;
        this.#sideChatId = prev.sideChatId;
        this.#parentRoomId = prev.parentRoomId;
        this.#sideChatAgentActorId = prev.sideChatAgentActorId;
        this.#sideChatReasoningEffort = prev.sideChatReasoningEffort;
        this.#pendingTurnCapture = prev.pendingTurnCapture;

        if (willStartNewSideChat) {
          // Session switch / new Side Chat failed: restore full prior session
          // history, capture previews, and prior activeRun intact.
          this.#localCapturePreviews.length = 0;
          this.#localCapturePreviews.push(...prev.localCapturePreviews);
          this.#scrubHistoricalPreviewsForCurrentPrivacy();
          this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
            prev.messages,
          );
          this.#pendingRunSinceMs = prev.pendingRunSinceMs;
          this.#pendingRunMinAgentMsgs = prev.pendingRunMinAgentMsgs;
          this.#activeRun = prev.activeRun;
          if (wasComposer) {
            this.#stage = "composer";
            this.#withSuppressedResizePersist(() => {
              this.#configureCardWindowResizability("composer");
              this.#applyCardMorph(
                "composer",
                saved.compactMode
                  ? POINT_CHAT_CARD_COMPACT_BAR_DEFAULT_HEIGHT
                  : POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
                POINT_CHAT_CARD_COMPACT_WIDTH,
              );
            });
          } else if (switchingExistingSideChat && prev.sideChatId) {
            this.#startWatching(prev.sideChatId, gen);
          }
        } else {
          // Same-session follow-up failed: never overwrite newer watch messages
          // with stale prev.messages. Remove only this failed optimistic entry
          // and its temporary preview, and keep live watch messages + activeRun.
          const previewIdx = this.#localCapturePreviews.findIndex(
            (p) => p.localId === optimisticLocalId,
          );
          if (previewIdx >= 0) {
            this.#localCapturePreviews.splice(previewIdx, 1);
          }
          this.#scrubHistoricalPreviewsForCurrentPrivacy();
          this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
            this.#messages.filter((m) => m.id !== optimisticLocalId),
          );
          if (this.#watchRunObservedSeq !== watchRunSeqAtSubmit) {
            this.#activeRun = this.#lastWatchActiveRun;
            this.#pendingRunSinceMs = null;
            this.#pendingRunMinAgentMsgs = this.#messages.filter(
              (m) => m.role === "agent",
            ).length;
          } else {
            this.#activeRun = prev.activeRun;
            this.#pendingRunSinceMs = prev.pendingRunSinceMs;
            this.#pendingRunMinAgentMsgs = prev.pendingRunMinAgentMsgs;
          }
        }
        this.#error = { code, message };
        this.#pushCardState();
        return { ok: false, error: message };
      };

      const checkPrivacyBeforeStep = (
        step: "create_side_chat" | "upload_attachment" | "post_message",
      ):
        | { readonly allow: true }
        | {
            readonly allow: false;
            readonly code: string;
            readonly error: string;
          } => {
        if (isStaleSubmit()) {
          return {
            allow: false,
            code: "SESSION_CANCELLED",
            error: "Session cancelled.",
          };
        }
        if (!willIncludeCapture) return { allow: true };
        if (this.#privacyRulesVersion === rulesVersionAtSubmit) {
          return { allow: true };
        }
        this.#reevaluateActiveCapturePrivacy();
        const latestEval = this.#evaluateIdentitiesPrivacy(
          captureIdentitiesSnapshot,
          captureIdentitiesCompleteSnapshot,
          captureSnapshot?.mode,
        );
        const latestPolicy = latestEval.effectivePolicy;
        const latestSecure =
          latestEval.sensitive || this.#capture?.isSecure === true;
        if (latestPolicy === "block_all") {
          return {
            allow: false,
            code: "PRIVACY_EXCLUSION_BLOCKED",
            error:
              "This app is blocked by your privacy exclusion list. Re-point to another target to continue.",
          };
        }
        if (
          (step === "upload_attachment" || step === "post_message") &&
          Boolean(attachment) &&
          (latestPolicy === "no_screenshot" || latestSecure)
        ) {
          return {
            allow: false,
            code: "PRIVACY_EXCLUSION_BLOCKED",
            error:
              "Screenshot attachment was blocked after your privacy exclusion list changed.",
          };
        }
        return { allow: true };
      };

      this.#error = null;
      this.#pendingRunSinceMs = this.#now();
      this.#pendingRunMinAgentMsgs = switchingExistingSideChat
        ? 0
        : prev.messages.filter((m) => m.role === "agent").length;
      this.#activeRun = ch.createPendingSubmitRun();
      if (switchingExistingSideChat) {
        this.#localCapturePreviews.length = 0;
      }
      if (willIncludeCapture && captureSnapshot) {
        this.#recordLocalPreview(
          optimisticLocalId,
          captureSnapshot,
          prompt,
          screenshotPreviewUrl,
          undefined,
          captureIdentitiesSnapshot,
          captureIdentitiesCompleteSnapshot,
        );
      }
      const optimisticMsg = buildOptimisticTurnMessage({
        id: optimisticLocalId,
        createdAt: new Date(this.#now()).toISOString(),
        prompt,
        capture: captureSnapshot,
        includeCaptureSummary: willIncludeCapture,
        ...(screenshotPreviewUrl
          ? { screenshotDataUrl: screenshotPreviewUrl }
          : {}),
      });
      this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
        switchingExistingSideChat
          ? [optimisticMsg]
          : [...this.#messages, optimisticMsg],
      );
      this.#pushCardState();

      try {
        if (willStartNewSideChat) {
          if (!envelope) {
            return rollbackSubmit(
              "NO_CAPTURE",
              "Select a target on screen first.",
            );
          }
          const safeTitle = captureSnapshot
            ? captureSnapshot.isSecure
              ? `${captureSnapshot.appName}: ${POINT_CHAT_SECURE_LABEL}`
              : `${captureSnapshot.appName}: ${captureSnapshot.label}`
            : undefined;
          const res = await this.#service.startSideChatTurn({
            actorId: effectiveActorId,
            explicitTarget: Boolean(explicitTargetId),
            prompt,
            envelope,
            reasoningEffort: effectiveReasoningEffort,
            beforeStep: checkPrivacyBeforeStep,
            ...(attachment ? { attachment } : {}),
            ...(safeTitle ? { title: safeTitle } : {}),
          });
          if (isStaleSubmit()) {
            return { ok: false, error: "Session cancelled." };
          }
          if (!res.ok || !res.sideChatId) {
            return rollbackSubmit(
              res.code ?? "SUBMIT_FAILED",
              res.error ?? "Failed to send message.",
            );
          }
          const lockedActorId =
            res.resolvedActorId ?? selected?.actorId ?? canonicalSelectedId;
          this.#sideChatId = res.sideChatId;
          this.#parentRoomId = res.parentRoomId ?? null;
          this.#sideChatAgentActorId = lockedActorId;
          this.#selectedAgentActorId = lockedActorId;
          this.#sideChatReasoningEffort = effectiveReasoningEffort;
          this.#lastWatchActiveRun = null;
          this.#pendingTurnCapture = false;
          this.#releaseBefore();
          this.#bindPreviewServerMessageId(optimisticLocalId, res.messageId);
          this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
            ch.enrichMessagesWithLocalPreviews(
              this.#messages,
              this.#localCapturePreviews,
            ),
          );
          if (this.#privacyRulesVersion !== rulesVersionAtSubmit) {
            this.#reevaluateActiveCapturePrivacy();
            this.#scrubHistoricalPreviewsForCurrentPrivacy();
          }
          this.#startWatching(res.sideChatId, gen);
          this.#pushCardState();
          return { ok: true };
        }

        const followUpActorId = this.#sideChatAgentActorId ?? effectiveActorId;
        const followUp = await this.#service.sendFollowUpTurn({
          sideChatId: this.#sideChatId!,
          actorId: followUpActorId,
          explicitTarget: Boolean(explicitTargetId),
          prompt,
          beforeStep: checkPrivacyBeforeStep,
          ...(prev.pendingTurnCapture && envelope ? { envelope } : {}),
          ...(prev.pendingTurnCapture && attachment ? { attachment } : {}),
        });
        if (isStaleSubmit()) {
          return { ok: false, error: "Session cancelled." };
        }
        if (!followUp.ok) {
          return rollbackSubmit(
            followUp.code ?? "FOLLOWUP_FAILED",
            followUp.error ?? "Failed to send follow-up.",
          );
        }
        if (prev.pendingTurnCapture) {
          this.#bindPreviewServerMessageId(
            optimisticLocalId,
            followUp.messageId,
          );
          this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
            ch.enrichMessagesWithLocalPreviews(
              this.#messages,
              this.#localCapturePreviews,
            ),
          );
        }
        this.#pendingTurnCapture = false;
        this.#releaseBefore();
        if (this.#privacyRulesVersion !== rulesVersionAtSubmit) {
          this.#reevaluateActiveCapturePrivacy();
          this.#scrubHistoricalPreviewsForCurrentPrivacy();
        }
        this.#startWatching(this.#sideChatId!, gen);
        this.#pushCardState();
        return { ok: true };
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : "Failed to send message.";
        return rollbackSubmit("SUBMIT_FAILED", message);
      }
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
    this.#screenshotHideInFlight = false;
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
    const repointGen = this.#sessionGen;
    void this.#nativeBridge?.beginSession?.().catch(() => undefined);
    this.#probeInitialCursorHover(repointGen);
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
    const now = this.#now();
    this.#dictationArmedUntil = now + DICTATION_ARM_WINDOW_MS;
    this.#dictationStartingUntilMs = now + DICTATION_STARTING_GUARD_MS;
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
    if (
      this.#region &&
      !matchesRegionDisplay(
        this.#region.display,
        this.#region.crop,
        screen.getAllDisplays?.() ?? [],
      )
    ) {
      this.#region.error = "displayChanged";
      this.#pushCardState();
    }
    this.#withSuppressedResizePersist(() => {
      const bounds = ch.reconcileActiveCardDisplays({
        platform: this.#platform,
        stage: this.#stage,
        overlays: this.#overlays,
        cardWindow: this.#cardWindow,
        capture: this.#capture,
        placement: this.#cardAnchorPlacement,
        onWorkAreaUpdated: (workArea) => {
          this.#cardWorkArea = workArea;
          if (this.#stage === "chat") {
            this.#configureCardWindowResizability("chat");
          }
        },
      });
      this.#recordProgrammaticOuterBounds(bounds);
    });
  }

  #morphCardToExpanded(): void {
    const saved = this.#readSettings();
    const inset = pointChatCardShadowInset(this.#platform);
    const remembered =
      saved.rememberWindowSize && saved.cardSize
        ? clampResizableChatCardSize(saved.cardSize, this.#cardWorkArea, inset)
        : undefined;
    this.#withSuppressedResizePersist(() => {
      this.#configureCardWindowResizability("chat");
      this.#applyCardMorph(
        "chat",
        remembered?.height ?? POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
        remembered?.width ?? POINT_CHAT_CARD_EXPANDED_WIDTH,
        Boolean(remembered),
      );
    });
  }

  #applyCardMorph(
    stage: "composer" | "chat",
    targetHeight: number,
    targetWidth?: number,
    allowUserResize = false,
  ): void {
    const saved = this.#readSettings();
    this.#withSuppressedResizePersist(() => {
      const bounds = ch.applyMorphBoundsToWindow({
        win: this.#cardWindow,
        platform: this.#platform,
        placement: this.#cardAnchorPlacement,
        workArea: this.#cardWorkArea,
        stage,
        targetHeight,
        ...(targetWidth !== undefined ? { targetWidth } : {}),
        ...(allowUserResize ? { allowUserResize: true } : {}),
        ...(stage === "composer" && saved.compactMode
          ? { compactMode: true }
          : {}),
      });
      this.#recordProgrammaticOuterBounds(bounds);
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
    if (snapshot.activeRunKnown !== false) {
      this.#watchRunObservedSeq += 1;
      this.#lastWatchActiveRun = snapshot.activeRun;
    }
    if (snapshot.messages.length > 0) {
      this.#messages = this.#sanitizeTurnMessagesForCurrentPrivacy(
        ch.enrichMessagesWithLocalPreviews(
          snapshot.messages,
          this.#localCapturePreviews,
        ),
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
    ch.destroyOverlayMap(this.#overlays);
  }

  #destroyCardWindow(): void {
    const win = this.#cardWindow;
    this.#cardWindow = undefined;
    this.#programmaticOuterSize = null;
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
