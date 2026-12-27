import {
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  dialog,
  nativeImage,
  nativeTheme,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";

import mark16 from "../../resources/tray/mark-16.png";
import mark32 from "../../resources/tray/mark-32.png";
import tile16 from "../../resources/tray/tile-16.png";
import tile32 from "../../resources/tray/tile-32.png";
import {
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  IPC,
  type DesktopAppMode,
  type DesktopInterfaceMode,
} from "../shared/api.js";
import { countGatewayModeBusyItems } from "../shared/gateway-mode-api.js";
import { DEFAULT_POINT_CHAT_ACCELERATOR } from "../shared/point-chat.js";
import type { BundleUpdaterModule } from "./bundle-updater.js";
import type {
  ComputerDaemonModule,
  ComputerUseApp,
} from "./computer-daemon.js";
import {
  configuredUpdateFeedUrl,
  isStandaloneGatewayInstall,
} from "./config.js";
import type { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";
import { sendWithPrompts } from "./diagnostics-upload.js";
import { EnrollmentError, type EnrollmentModule } from "./enrollment.js";
import type { GlobalShortcutModule } from "./global-shortcut.js";
import { headlessDisplay } from "./headless.js";
import type { HudIslandModule } from "./hud-island.js";
import type { LanguageModule } from "./language.js";
import { probeLinuxStatusNotifierHost } from "./linux-tray-probe.js";
import type { AirgapController } from "./airgap-controller.js";
import type { CoreModulesController } from "./core-modules-controller.js";
import type { GatewayModeController } from "./gateway-mode-controller.js";
import type { MobileCompanionModule } from "./mobile-companion.js";
import type { Module, ModuleContext } from "./modules.js";
import type { PinnedCardsModule } from "./pinned-cards.js";
import type {
  LiveTrayActivitySnapshot,
  PocketHandoffModule,
} from "./pocket-handoff.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { PowerAwakeLingerxModule } from "./power-awake-lingerx.js";
import type { PointChatController } from "./point-chat/controller.js";
import type { QuickNoteModule } from "./quick-note.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import type { ResourceManagerBridge } from "./resource-manager.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";
import type { SetupWindowModule } from "./setup-window.js";
import type { StatusModule, StatusTone } from "./status.js";
import {
  renderComputerUseBadgeIcon,
  renderTrayIcon,
  type TrayArtwork,
} from "./tray-icon.js";
import {
  ABOUT_NAVIGATE_PATH,
  EVOLUTION_ATLAS_NAVIGATE_PATH,
  ACTION_CENTER_NAVIGATE_PATH,
  ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH,
  ACTION_CENTER_RUNNING_NAVIGATE_PATH,
  FALLBACK_TRAY_MENU_SF_SYMBOL,
  LOCAL_MODEL_CHECKUP_NAVIGATE_PATH,
  NETWORK_ACTIVITY_NAVIGATE_PATH,
  RESOURCES_NAVIGATE_PATH,
  PINNED_CARDS_NAVIGATE_PATH,
  POWER_AWAKE_SETTINGS_NAVIGATE_PATH,
  SETTINGS_NAVIGATE_PATH,
  TERMINAL_WORKSPACE_NAVIGATE_PATH,
  TRAY_MENU_SF_SYMBOLS,
  formatTrayMemorySize,
  resolveTrayCounts,
  trayMenu,
  trayTitle,
  trayToolTip,
  type TrayAction,
  type TrayMenuIconName,
  type TrayMenuItem,
  type TrayTerminalTarget,
  type TrayUpdateState,
} from "./tray-menu.js";
import { trayMessages } from "./tray.messages.js";
import { sanitizeNonNegativeInt } from "./tray-sanitize.js";
import {
  cancelWaitingDesktopUpdate,
  checkDesktopUpdates,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  shellUpdateView,
  toTrayUpdateState,
  trayUpdateSignature,
} from "./update-state.js";
import type { UpdaterModule } from "./updater.js";
import type { WindowManagerModule } from "./window-manager.js";
import type { WorldRadioModule } from "./world-radio/index.js";

declare const __DESKTOP_VERSION__: string | undefined;

export interface TrayOptions {
  // Owned by the app lifecycle.
  readonly quit: () => void;
  // Whether local server mode is active; when false (remote server), local
  // V2 bundle/orchestrator update states and install actions are ignored.
  readonly isLocalMode?: () => Promise<boolean> | boolean;
  // Linux-only probe for a registered StatusNotifierHost; defaults to
  // probing org.kde.StatusNotifierWatcher over the session D-Bus.
  readonly probeLinuxTray?: typeof probeLinuxStatusNotifierHost;
  // Optional overrides for unit tests.
  readonly writeClipboard?: (text: string) => void;
  readonly showNotification?: (title: string, body: string) => void;
  readonly appVersion?: string;
  readonly now?: () => number;
}

// Host methods invoked by DesktopIpcModule to push SPA state to the tray.
export interface DesktopTrayHost {
  setUnreadCount(count: number): void;
  setInterfaceMode?(mode: DesktopInterfaceMode | null): void;
}

const BUSY_FRAME_MS = 400;
const MENU_SHOW_STALE_MS = 3_000;
const RESOURCE_HEALTH_POLL_INTERVAL_MS = 15_000;
const RESOURCE_HEALTH_CACHE_MAX_AGE_MS = 5_000;

const ARTWORK: Record<number, TrayArtwork> = {
  1: { mark: Buffer.from(mark16), tile: Buffer.from(tile16) },
  2: { mark: Buffer.from(mark32), tile: Buffer.from(tile32) },
};

const icon = (
  tone: StatusTone,
  frame: number,
  computerUseActive: boolean,
  needsYouActive: boolean,
  darkMenuBar: boolean,
): NativeImage => {
  const isMac = process.platform === "darwin";
  const useTemplate = isMac && !computerUseActive;
  const image = nativeImage.createEmpty();
  for (const scale of [1, 2]) {
    image.addRepresentation({
      scaleFactor: scale,
      buffer: renderTrayIcon({
        tone,
        frame,
        size: 16 * scale,
        template: isMac,
        artwork: ARTWORK[scale]!,
        computerUseActive,
        needsYouActive,
        darkMenuBar,
      }),
    });
  }
  if (useTemplate) image.setTemplateImage(true);
  return image;
};

const computerUseBadgeIcon = (): NativeImage => {
  const image = nativeImage.createEmpty();
  for (const scale of [1, 2]) {
    image.addRepresentation({
      scaleFactor: scale,
      buffer: renderComputerUseBadgeIcon(16 * scale),
    });
  }
  return image;
};

// The system tray. Native NSMenu on macOS with SF Symbols, badges, sublabels,
// and dual Needs You / Running counters; smooth cross-platform degradation on
// Windows and Linux.
export class TrayModule implements Module, DesktopTrayHost {
  readonly name = "Tray";
  readonly dependsOn = [
    "ComputerDaemon",
    "Status",
    "PowerGuard",
    "Enrollment",
    "QuickNote",
    "Updater",
    "Diagnostics",
    "Language",
  ];
  readonly stopDependsOn = [
    "WindowManager",
    "SetupWindow",
    "MobileCompanion",
    "HudIsland",
    "LocalServer",
    "WorldRadio",
    "PointChat",
  ];
  readonly #options: TrayOptions;
  #ctx: ModuleContext | undefined;
  #tray: Tray | undefined;
  #unreadCount = 0;
  #interfaceMode: DesktopInterfaceMode | null = null;
  #lastTitle: string | undefined;
  #lastToolTip: string | undefined;
  #lastIconKey: string | undefined;
  #lastMenuSignature: string | undefined;
  #lastUpdateSignature: string | undefined;
  #started = false;
  #localMode = true;
  #localModeSeq = 0;
  #frame = 0;
  #animation: NodeJS.Timeout | undefined;
  #resourceHealthTimer: NodeJS.Timeout | undefined;
  #menuOpen = false;
  #pendingMenuRefresh = false;
  readonly #icons = new Map<string, NativeImage>();
  readonly #menuIcons = new Map<string, NativeImage | null>();
  readonly #lostTrays = new WeakSet<Tray>();
  #computerUseBadge: NativeImage | undefined;
  #resourceManager: ResourceManagerBridge | undefined;
  #unifiedGateway: UnifiedGatewayBridge | undefined;
  #cachedGatewayStatus:
    | {
        readonly running: boolean;
        readonly port: number;
        readonly baseUrl: string;
        readonly loadedModelCount: number;
      }
    | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: TrayOptions) {
    this.#options = options;
  }

  setResourceManager(bridge: ResourceManagerBridge): void {
    this.#resourceManager = bridge;
    if (this.#started) this.#startResourceHealthPolling();
  }

  setUnifiedGateway(bridge: UnifiedGatewayBridge): void {
    this.#unifiedGateway = bridge;
  }

  refreshResourceHealth(): void {
    if (this.#started) this.#refresh();
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = false;
    this.#menuOpen = false;
    this.#pendingMenuRefresh = false;
    this.#lastTitle = undefined;
    this.#lastToolTip = undefined;
    this.#lastIconKey = undefined;
    this.#lastMenuSignature = undefined;
    this.#lastUpdateSignature = undefined;
    let createdTray: Tray | undefined;
    try {
      if (headlessDisplay()) throw new Error("No display");
      createdTray = new Tray(this.#icon().image);
      createdTray.setToolTip("LingerX");
      // Windows and Linux open the window on click; macOS shows the menu.
      if (process.platform !== "darwin")
        createdTray.on("click", () => this.#openApp());
      this.#watchTrayDestroy(createdTray);
      this.#tray = createdTray;
    } catch (error) {
      if (
        createdTray &&
        !(
          typeof createdTray.isDestroyed === "function" &&
          createdTray.isDestroyed()
        )
      ) {
        try {
          createdTray.destroy();
        } catch {
          // Best-effort cleanup after partial tray initialization failure.
        }
      }
      ctx.log.warn("tray.unavailable", { error: String(error) });
      ctx.bus.emit("tray.unavailable");
    }
    this.#started = true;
    const onThemeUpdated = (): void => {
      if (!this.#activeTray()) {
        this.#stopAnimation();
        return;
      }
      if (this.#computerUseApps().length > 0) this.#refresh();
    };
    nativeTheme.on("updated", onThemeUpdated);
    const onUpdateChanged = (): void => {
      if (!this.#activeTray()) {
        this.#stopAnimation();
        return;
      }
      const update = this.#mergedUpdateState();
      if (trayUpdateSignature(update) === this.#lastUpdateSignature) return;
      this.#refresh(update);
    };
    this.#unsubscribe.push(
      ctx.bus.on("status.changed", () => this.#refresh()),
      ctx.bus.on("computer_use.changed", () => this.#refresh()),
      ctx.bus.on("power.changed", () => this.#refresh()),
      ctx.bus.on("power-awake.changed", () => this.#refresh()),
      ctx.bus.on("update.changed", onUpdateChanged),
      ctx.bus.on("bundle.update_changed", onUpdateChanged),
      ctx.bus.on("deferred-upgrade.changed", () => this.#refresh()),
      ctx.bus.on("hud-island.changed", () => this.#refresh()),
      ctx.bus.on("airgap.changed", () => this.#refresh()),
      ctx.bus.on("core-modules.changed", () => this.#refresh()),
      ctx.bus.on("gateway-mode.changed", () => {
        void this.#refreshGatewayStatus().finally(() => this.#refresh());
      }),
      ctx.bus.on("server.changed", () => this.#syncLocalMode(true)),
      ctx.bus.on("language.changed", () => this.#refresh()),
      ctx.bus.on("pocket-handoff.updated", () => this.#refresh()),
      ctx.bus.on("shortcuts.changed", () => this.#refresh()),
      ctx.bus.on("point-chat.state-changed", () => this.#refresh()),
      ctx.bus.on("pinned-cards.changed", () => this.#refresh()),
      ctx.bus.on("world-radio.state-changed", () => this.#refresh()),
      ctx.bus.on("server.changed", () => {
        this.#interfaceMode = null;
        this.#refresh();
      }),
      ctx.bus.on("interface-mode.changed", (mode) => {
        if (this.#interfaceMode === mode) return;
        this.#interfaceMode = mode;
        this.#refresh();
      }),
      () => {
        if (typeof nativeTheme.off === "function") {
          nativeTheme.off("updated", onThemeUpdated);
        } else if (typeof nativeTheme.removeListener === "function") {
          nativeTheme.removeListener("updated", onThemeUpdated);
        }
      },
    );
    this.#startResourceHealthPolling();
    this.#syncLocalMode(false);
    this.#refresh();
  }

  #startResourceHealthPolling(): void {
    if (!this.#resourceManager || !this.#activeTray()) return;
    if (!this.#resourceManager.getCachedHealth()) {
      void this.#resourceManager
        .getHealth({ maxAgeMs: RESOURCE_HEALTH_CACHE_MAX_AGE_MS })
        .catch(() => undefined);
    }
    if (this.#resourceHealthTimer) return;
    this.#resourceHealthTimer = setInterval(() => {
      if (!this.#started || !this.#activeTray()) return;
      void this.#resourceManager
        ?.getHealth({ maxAgeMs: RESOURCE_HEALTH_CACHE_MAX_AGE_MS })
        .catch(() => undefined);
    }, RESOURCE_HEALTH_POLL_INTERVAL_MS);
    this.#resourceHealthTimer.unref?.();
  }

  #stopResourceHealthPolling(): void {
    if (this.#resourceHealthTimer) {
      clearInterval(this.#resourceHealthTimer);
      this.#resourceHealthTimer = undefined;
    }
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#menuOpen = false;
    this.#pendingMenuRefresh = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#stopAnimation();
    this.#stopResourceHealthPolling();
    this.#interfaceMode = null;
    this.#lastTitle = undefined;
    this.#lastToolTip = undefined;
    this.#lastIconKey = undefined;
    this.#lastMenuSignature = undefined;
    this.#lastUpdateSignature = undefined;
    const tray = this.#activeTray();
    this.#tray = undefined;
    if (tray) {
      tray.destroy();
      this.#notifyTrayLost(tray);
    }
    this.#icons.clear();
    this.#menuIcons.clear();
    this.#computerUseBadge = undefined;
  }

  setUnreadCount(count: number): void {
    this.#unreadCount = sanitizeNonNegativeInt(count);
    this.#applyToolTip();
  }

  setInterfaceMode(mode: DesktopInterfaceMode | null): void {
    if (this.#interfaceMode === mode) return;
    this.#interfaceMode = mode;
    this.#ctx?.bus.emit("interface-mode.changed", mode);
    if (this.#started) this.#refresh();
  }

  // Synchronous liveness check used right before hiding the macOS Dock icon so
  // a tray destroyed on the same call stack cannot strand the app without any
  // visible entry point.
  isAvailableSync(): boolean {
    if (this.#started && !this.#activeTray()) return false;
    if (process.platform === "darwin") return Boolean(this.#activeTray());
    return true;
  }

  // Live check for whether a visible system tray can reopen a hidden window.
  // Probed on demand rather than cached at startup so Linux sessions that start
  // Linger before the panel/AppIndicator extension (or toggle the panel later)
  // always observe current StatusNotifierHost availability.
  async checkAvailable(): Promise<boolean> {
    if (this.#started && !this.#activeTray()) return false;
    if (process.platform === "darwin") return Boolean(this.#activeTray());
    if (process.platform !== "linux") return true;
    try {
      const probe =
        this.#options.probeLinuxTray ?? probeLinuxStatusNotifierHost;
      const status = await probe();
      if (status === "registered") return true;
      this.#ctx?.log.warn("tray.linux_host_unavailable", { reason: status });
    } catch {
      this.#ctx?.log.warn("tray.linux_host_unavailable", {
        reason: "probe_failed",
      });
    }
    return false;
  }

  #status() {
    return this.#ctx!.get<StatusModule>("Status").current();
  }

  #activity(): LiveTrayActivitySnapshot | undefined {
    const handoff = this.#optional<PocketHandoffModule>("PocketHandoff");
    if (!handoff || typeof handoff.snapshot !== "function") return undefined;
    return handoff.snapshot().trayActivity;
  }

  #appVersion(): string | undefined {
    if (this.#options.appVersion) return this.#options.appVersion;
    if (typeof __DESKTOP_VERSION__ === "string" && __DESKTOP_VERSION__) {
      return __DESKTOP_VERSION__;
    }
    try {
      const v = app?.getVersion?.();
      return v || undefined;
    } catch {
      return undefined;
    }
  }

  #watchTrayDestroy(tray: Tray): void {
    const originalDestroy = tray.destroy;
    if (typeof originalDestroy !== "function") return;
    try {
      const notifyLost = (): void => {
        this.#notifyTrayLost(tray);
      };
      tray.destroy = new Proxy(originalDestroy, {
        apply(target, thisArg, argArray) {
          try {
            return Reflect.apply(target, thisArg ?? tray, argArray);
          } finally {
            notifyLost();
          }
        },
      });
    } catch {
      // Fall back to #activeTray() + DockVisibility liveness watch if native
      // Tray instance refuses property wrapping.
    }
  }

  #notifyTrayLost(tray: Tray): void {
    if (this.#tray === tray) {
      this.#tray = undefined;
      this.#stopResourceHealthPolling();
    }
    if (this.#lostTrays.has(tray)) return;
    this.#lostTrays.add(tray);
    this.#stopAnimation();
    this.#ctx?.bus.emit("tray.unavailable");
  }

  #activeTray(): Tray | undefined {
    const tray = this.#tray;
    if (!tray) return undefined;
    if (typeof tray.isDestroyed === "function" && tray.isDestroyed()) {
      this.#notifyTrayLost(tray);
      return undefined;
    }
    return tray;
  }

  #stopAnimation(): void {
    if (this.#animation) {
      clearInterval(this.#animation);
      this.#animation = undefined;
    }
    this.#frame = 0;
  }

  #gatewayInstallKind(): "managed" | "standalone" {
    const controller = this.#optional<GatewayModeController>(
      "GatewayModeController",
    );
    const kind = controller?.getState().installKind;
    if (kind === "standalone" || kind === "managed") return kind;
    const config = this.#ctx?.config.get();
    return config && isStandaloneGatewayInstall(config)
      ? "standalone"
      : "managed";
  }

  #appMode(): DesktopAppMode {
    const controller = this.#optional<GatewayModeController>(
      "GatewayModeController",
    );
    if (controller) return controller.getState().appMode;
    return this.#ctx?.config.get().appMode ?? "full";
  }

  async #refreshGatewayStatus(): Promise<void> {
    if (!this.#unifiedGateway) return;
    try {
      const s = await this.#unifiedGateway.getStatus();
      this.#cachedGatewayStatus = {
        running: s.running,
        port: s.boundPort ?? s.port,
        baseUrl: s.baseUrl,
        loadedModelCount: s.loadedModelCount,
      };
    } catch {
      // Best-effort status cache for tray rendering.
    }
  }

  // Shows the compact dual Needs You / Running count beside the macOS menu bar icon.
  #applyTitle(): void {
    const tray = this.#activeTray();
    if (!tray || process.platform !== "darwin") return;
    if (typeof tray.setTitle !== "function") return;
    const title = trayTitle({
      status: this.#status(),
      activity: this.#activity(),
      appMode: this.#appMode(),
    });
    if (title === this.#lastTitle) return;
    this.#lastTitle = title;
    if (title) {
      tray.setTitle(title, { fontType: "monospacedDigit" });
    } else {
      tray.setTitle("");
    }
  }

  #applyToolTip(): void {
    const tray = this.#activeTray();
    if (!tray) return;
    const text = trayToolTip(
      {
        status: this.#status(),
        activity: this.#activity(),
        computerUseApps: this.#computerUseApps(),
        unreadCount: this.#unreadCount,
        appMode: this.#appMode(),
        gatewayInstallKind: this.#gatewayInstallKind(),
        ...(this.#cachedGatewayStatus
          ? { gatewayStatus: this.#cachedGatewayStatus }
          : {}),
      },
      this.#t,
    );
    if (text === this.#lastToolTip) return;
    this.#lastToolTip = text;
    tray.setToolTip(text);
  }

  #computerUseApps(): readonly ComputerUseApp[] {
    return this.#ctx!.get<ComputerDaemonModule>(
      "ComputerDaemon",
    ).computerUseApps();
  }

  #badge(): NativeImage {
    this.#computerUseBadge ??= computerUseBadgeIcon();
    return this.#computerUseBadge;
  }

  #createSfSymbolImage(symbol: string): {
    readonly image: NativeImage | null;
    readonly error?: string;
  } {
    try {
      const candidate = nativeImage.createMenuSymbol(symbol);
      if (
        candidate &&
        (typeof candidate.isEmpty !== "function" || !candidate.isEmpty())
      ) {
        return { image: candidate };
      }
      return { image: null };
    } catch (error) {
      return {
        image: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  #menuIcon(name: TrayMenuIconName | undefined): NativeImage | undefined {
    if (!name) return undefined;
    if (name === "computer-use") return this.#badge();
    if (process.platform !== "darwin") return undefined;
    if (typeof nativeImage.createMenuSymbol !== "function") return undefined;
    if (this.#menuIcons.has(name)) {
      return this.#menuIcons.get(name) ?? undefined;
    }
    const symbol: string = TRAY_MENU_SF_SYMBOLS[name];
    const primary = this.#createSfSymbolImage(symbol);
    let image = primary.image;
    if (!image) {
      this.#ctx?.log.warn("tray.menu_symbol_unavailable", {
        icon: name,
        symbol,
        ...(primary.error !== undefined ? { error: primary.error } : {}),
      });
      if (symbol !== FALLBACK_TRAY_MENU_SF_SYMBOL) {
        image = this.#createSfSymbolImage(FALLBACK_TRAY_MENU_SF_SYMBOL).image;
      }
    }
    this.#menuIcons.set(name, image);
    return image ?? undefined;
  }

  #refresh(precomputedUpdate?: TrayUpdateState): void {
    const tray = this.#activeTray();
    if (!tray) {
      this.#stopAnimation();
      return;
    }
    const update = precomputedUpdate ?? this.#mergedUpdateState();
    this.#lastUpdateSignature = trayUpdateSignature(update);
    const status = this.#status();
    const activity = this.#activity();
    const counts = resolveTrayCounts(status, activity);
    const computerUseActive = this.#computerUseApps().length > 0;
    const animate =
      (status.tone === "busy" || counts.runningCount > 0) &&
      !computerUseActive &&
      process.platform !== "darwin";
    if (animate && !this.#animation) {
      this.#animation = setInterval(() => {
        const liveTray = this.#activeTray();
        if (!liveTray) {
          this.#stopAnimation();
          return;
        }
        this.#frame = (this.#frame + 1) % 3;
        const next = this.#icon();
        this.#lastIconKey = next.key;
        liveTray.setImage(next.image);
      }, BUSY_FRAME_MS);
      this.#animation.unref?.();
    } else if (!animate && this.#animation) {
      this.#stopAnimation();
    }
    const currentIcon = this.#icon();
    if (currentIcon.key !== this.#lastIconKey) {
      this.#lastIconKey = currentIcon.key;
      tray.setImage(currentIcon.image);
    }
    this.#applyTitle();
    this.#applyToolTip();
    this.#applyContextMenu(update);
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #icon(): { readonly key: string; readonly image: NativeImage } {
    const status = this.#status();
    const activity = this.#activity();
    const counts = resolveTrayCounts(status, activity);
    const tone: StatusTone =
      status.tone === "online" && counts.runningCount > 0
        ? "busy"
        : status.tone;
    const computerUseActive = this.#computerUseApps().length > 0;
    const needsYouActive =
      (status.tone === "online" || status.tone === "busy") &&
      counts.needsYouCount > 0;
    const darkMenuBar = nativeTheme.shouldUseDarkColors;
    const frame =
      tone === "busy" && !computerUseActive && process.platform !== "darwin"
        ? this.#frame
        : 0;
    const key = `${tone}:${frame}:${computerUseActive ? 1 : 0}:${needsYouActive ? 1 : 0}:${darkMenuBar ? 1 : 0}`;
    let image = this.#icons.get(key);
    if (!image) {
      image = icon(tone, frame, computerUseActive, needsYouActive, darkMenuBar);
      this.#icons.set(key, image);
    }
    return { key, image };
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx!.get<T>(name);
    } catch {
      return undefined;
    }
  }

  #resolveLocalMode(): Promise<boolean> | boolean {
    return this.#options.isLocalMode ? this.#options.isLocalMode() : true;
  }

  #syncLocalMode(refreshAfter: boolean): void {
    const seq = ++this.#localModeSeq;
    const result = this.#resolveLocalMode();
    if (typeof result === "boolean") {
      this.#localMode = result;
      if (refreshAfter) this.#refresh();
      return;
    }
    void result
      .then((localMode) => {
        if (!this.#started || seq !== this.#localModeSeq) return;
        this.#localMode = Boolean(localMode);
        this.#refresh();
      })
      .catch((error) => {
        this.#ctx?.log.warn("tray.local_mode_check_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  #mergedUpdateState(): TrayUpdateState {
    const shellRawState = this.#ctx!.get<UpdaterModule>("Updater").state();
    const localMode = this.#localMode;
    const bundleUpdater = localMode
      ? this.#optional<BundleUpdaterModule>("BundleUpdater")
      : undefined;
    const orchestrator = localMode
      ? this.#optional<ReleaseOrchestratorModule>("ReleaseOrchestrator")
      : undefined;
    return toTrayUpdateState(
      mergeDesktopUpdateState({
        shellState: shellUpdateView(shellRawState),
        orchestratorState: orchestrator?.state(),
        bundleState: bundleUpdater?.state(),
        bundleLastCheckSucceeded: bundleUpdater?.lastCheckSucceeded(),
        hasCustomV2Feed: Boolean(
          configuredUpdateFeedUrl(this.#ctx!.config.get()),
        ),
      }),
      shellRawState,
    );
  }

  #menuItems(precomputedUpdate?: TrayUpdateState): TrayMenuItem[] {
    const power = this.#ctx!.get<PowerGuardModule>("PowerGuard");
    const powerAwake =
      this.#optional<PowerAwakeLingerxModule>("PowerAwakeGuard")?.snapshot();
    const hudIsland = this.#optional<HudIslandModule>("HudIsland");
    const shortcutsModule =
      this.#optional<GlobalShortcutModule>("GlobalShortcut");
    const shortcuts = shortcutsModule?.state();
    const pointChat = this.#optional<PointChatController>("PointChat");
    const pointChatShortcut = shortcutsModule?.pointChatShortcutState?.();
    const worldRadio = this.#optional<WorldRadioModule>("WorldRadio")?.state();
    const worldRadioShortcuts = worldRadio?.labEnabled
      ? shortcutsModule?.worldRadioShortcutsState?.()
      : undefined;
    const pinnedCards = this.#optional<PinnedCardsModule>("PinnedCards");
    const airgap = this.#optional<AirgapController>("AirgapController");
    const coreModules = this.#optional<CoreModulesController>(
      "CoreModulesController",
    );
    const airgapState = airgap?.getState();
    const config = this.#ctx!.config.get();
    const status = this.#status();
    const update = precomputedUpdate ?? this.#mergedUpdateState();
    const deferredUpgrade =
      this.#optional<DeferredBackgroundUpgradeCoordinator>(
        "DeferredBackgroundUpgrade",
      )?.state();
    const appVersion = this.#appVersion();
    return trayMenu(
      {
        status,
        preventSleep: power.alwaysOn(),
        closedLid: power.closedLid,
        ...(powerAwake ? { powerAwake } : {}),
        enrolled: !!config.computerId,
        platform: process.platform,
        now: this.#options.now?.() ?? Date.now(),
        ...(appVersion ? { appVersion } : {}),
        activity: this.#activity(),
        computerUseApps: this.#computerUseApps(),
        update,
        ...(deferredUpgrade ? { deferredUpgrade } : {}),
        canSendDiagnostics:
          !!this.#ctx!.get<DiagnosticsModule>("Diagnostics").uploadUrl(),
        hudIslandVisible: hudIsland?.isEnabled() ?? false,
        hudIslandCustomPosition: hudIsland?.hasCustomPosition() ?? false,
        autoInstallUpdatesWhenIdle: config.autoInstallUpdatesWhenIdle,
        quickPanelAccelerator: shortcuts?.quickPanel
          ? shortcuts.quickPanel.enabled
            ? shortcuts.quickPanel.accelerator
            : null
          : DEFAULT_QUICK_PANEL_ACCELERATOR,
        quickNoteAccelerator: shortcuts
          ? shortcuts.enabled
            ? shortcuts.accelerator
            : null
          : DEFAULT_QUICK_NOTE_ACCELERATOR,
        ...(pointChat
          ? {
              pointChatEnabled: config.pointChat?.enabled !== false,
              pointChatAccelerator: pointChatShortcut
                ? pointChatShortcut.enabled
                  ? pointChatShortcut.accelerator
                  : null
                : config.pointChat?.enabled === false
                  ? null
                  : (config.pointChat?.shortcut ??
                    DEFAULT_POINT_CHAT_ACCELERATOR),
            }
          : {}),
        pinnedCardCount: pinnedCards?.list?.()?.items?.length ?? 0,
        interfaceMode: this.#interfaceMode,
        ...(worldRadio ? { worldRadio } : {}),
        ...(worldRadioShortcuts
          ? {
              worldRadioToggleAccelerator: worldRadioShortcuts.toggle.enabled
                ? worldRadioShortcuts.toggle.accelerator
                : null,
              worldRadioNextAccelerator: worldRadioShortcuts.next.enabled
                ? worldRadioShortcuts.next.accelerator
                : null,
            }
          : {}),
        airgapEnabled: airgapState?.enabled ?? false,
        airgapBlockedCount: airgapState?.blockedCount ?? 0,
        disabledCoreModules: coreModules?.getDisabledIds() ?? [],
        ...(this.#resourceManager?.getCachedHealth()
          ? { resourceHealth: this.#resourceManager.getCachedHealth() }
          : {}),
        appMode: this.#appMode(),
        gatewayInstallKind: this.#gatewayInstallKind(),
        ...(this.#cachedGatewayStatus
          ? { gatewayStatus: this.#cachedGatewayStatus }
          : {}),
      },
      this.#t,
    );
  }

  #applyContextMenu(precomputedUpdate?: TrayUpdateState): void {
    const tray = this.#activeTray();
    if (!tray) return;
    if (this.#menuOpen) {
      this.#pendingMenuRefresh = true;
      return;
    }
    const items = this.#menuItems(precomputedUpdate);
    const signature = JSON.stringify(items);
    if (signature === this.#lastMenuSignature) return;
    this.#lastMenuSignature = signature;
    const menu = Menu.buildFromTemplate(items.map((item) => this.#item(item)));
    if (typeof menu?.on === "function") {
      menu.on("menu-will-show", () => {
        this.#menuOpen = true;
        if (this.#appMode() === "gateway") {
          void this.#refreshGatewayStatus().then(() => this.#refresh());
          void this.#resourceManager
            ?.getHealth({ maxAgeMs: RESOURCE_HEALTH_CACHE_MAX_AGE_MS })
            .catch(() => undefined);
          return;
        }
        void this.#optional<PocketHandoffModule>("PocketHandoff")
          ?.refreshIfStale?.(MENU_SHOW_STALE_MS)
          .catch(() => undefined);
        void this.#resourceManager
          ?.getHealth({ maxAgeMs: RESOURCE_HEALTH_CACHE_MAX_AGE_MS })
          .catch(() => undefined);
      });
      menu.on("menu-will-close", () => {
        this.#menuOpen = false;
        if (this.#pendingMenuRefresh) {
          this.#pendingMenuRefresh = false;
          this.#refresh();
        }
      });
    }
    tray.setContextMenu(menu);
  }

  #item(item: TrayMenuItem): MenuItemConstructorOptions {
    const isMac = process.platform === "darwin";
    if (item.kind === "separator") return { type: "separator" };
    if (item.kind === "label") {
      return {
        label: item.label,
        enabled: false,
        ...(isMac && item.sublabel ? { sublabel: item.sublabel } : {}),
      };
    }
    if (item.kind === "submenu") {
      const iconImage = this.#menuIcon(item.icon);
      return {
        label: item.label,
        ...(isMac && item.sublabel ? { sublabel: item.sublabel } : {}),
        ...(iconImage ? { icon: iconImage } : {}),
        ...(isMac && item.badge ? { badge: item.badge } : {}),
        submenu: item.items.map((child) => this.#item(child)),
      };
    }
    // On macOS, AppKit NSMenu keeps a dedicated leading state column for
    // checkmarks/radio bullets alongside the icon column, so toggle items keep
    // their SF Symbol and stay vertically aligned with sibling rows.
    const iconImage = this.#menuIcon(item.icon);
    return {
      label: item.label,
      ...(isMac && item.sublabel ? { sublabel: item.sublabel } : {}),
      ...(iconImage ? { icon: iconImage } : {}),
      ...(isMac && item.badge ? { badge: item.badge } : {}),
      ...(item.accelerator
        ? {
            accelerator: item.accelerator,
            ...(isMac
              ? { acceleratorWorksWhenHidden: false }
              : { registerAccelerator: false }),
          }
        : {}),
      ...(item.radio
        ? { type: "radio" as const, checked: Boolean(item.checked) }
        : item.checked !== undefined
          ? { type: "checkbox" as const, checked: item.checked }
          : {}),
      ...(item.disabled ? { enabled: false } : {}),
      click: () => this.#run(item),
    };
  }

  #openApp(): void {
    const ctx = this.#ctx;
    if (!ctx) return;
    const setup = this.#optional<SetupWindowModule>("SetupWindow");
    const windows = this.#optional<WindowManagerModule>("WindowManager");
    // While SetupWindow waits behind LocalServer startup I/O, an already
    // enrolled computer can open the main window immediately; an unenrolled
    // computer queues SetupWindow.showApp() until SetupWindow finishes start().
    if (setup) {
      if (
        typeof setup.isStarted === "function" &&
        !setup.isStarted() &&
        ctx.config.get().computerId &&
        windows
      ) {
        windows.show();
        return;
      }
      setup.showApp();
      return;
    }
    windows?.show();
  }

  #navigateMain(targetPath: string): void {
    this.#openApp();
    const windows = this.#optional<WindowManagerModule>("WindowManager");
    if (typeof windows?.navigate === "function") {
      windows.navigate(targetPath);
      return;
    }
    const contents = windows?.webContents?.();
    if (contents && !contents.isDestroyed?.()) {
      contents.send(IPC.windowNavigate, targetPath);
    }
  }

  #openRoom(roomId: string | undefined): void {
    const tenantId = this.#ctx?.config.get().tenantId;
    if (roomId && tenantId) {
      this.#navigateMain(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}`,
      );
      return;
    }
    this.#navigateMain(ACTION_CENTER_NAVIGATE_PATH);
  }

  #openTerminal(terminal: TrayTerminalTarget | undefined): void {
    const tenantId = this.#ctx?.config.get().tenantId;
    if (terminal && tenantId) {
      const query = new URLSearchParams({
        computerId: terminal.computerId,
        address: terminal.address,
      });
      this.#navigateMain(
        `/t/${encodeURIComponent(tenantId)}/terminal?${query.toString()}`,
      );
      return;
    }
    this.#navigateMain(TERMINAL_WORKSPACE_NAVIGATE_PATH);
  }

  #setInterfaceMode(mode: DesktopInterfaceMode | undefined): void {
    if (!mode) return;
    if (this.#appMode() === "gateway") {
      const controller = this.#optional<GatewayModeController>(
        "GatewayModeController",
      );
      if (controller) {
        void controller.exit({ preferredInterfaceMode: mode });
      }
      return;
    }
    if (this.#interfaceMode === null) return;
    const windows = this.#optional<WindowManagerModule>("WindowManager");
    const contents = windows?.webContents?.();
    if (!contents || contents.isDestroyed?.()) return;
    contents.send(IPC.interfaceModeSetEvent, mode);
    this.#interfaceMode = mode;
    this.#refresh();
  }

  async #upgradeStandaloneToFullFromTray(): Promise<void> {
    const controller = this.#optional<GatewayModeController>(
      "GatewayModeController",
    );
    if (!controller) return;
    const win = this.#optional<WindowManagerModule>("WindowManager")?.window();
    const confirmOptions = {
      type: "info" as const,
      buttons: [
        this.#t(trayMessages.upgradeToFullConfirmOk),
        this.#t(trayMessages.upgradeToFullConfirmCancel),
      ],
      defaultId: 0,
      cancelId: 1,
      message: this.#t(trayMessages.upgradeToFullConfirmTitle),
      detail: this.#t(trayMessages.upgradeToFullConfirmDetail),
    };
    const { response } = await (win && !win.isDestroyed() && win.isVisible()
      ? dialog.showMessageBox(win, confirmOptions)
      : dialog.showMessageBox(confirmOptions));
    if (response !== 0) return;
    await controller.upgradeStandaloneToFull();
  }

  async #enterGatewayModeFromTray(): Promise<void> {
    const controller = this.#optional<GatewayModeController>(
      "GatewayModeController",
    );
    if (!controller) return;
    const busy = controller.checkBusy();
    if (busy.busy) {
      const count = countGatewayModeBusyItems(busy);
      const win =
        this.#optional<WindowManagerModule>("WindowManager")?.window();
      const confirmOptions = {
        type: "warning" as const,
        buttons: [
          this.#t(trayMessages.gatewayModeBusyConfirm),
          this.#t(trayMessages.gatewayModeBusyCancel),
        ],
        defaultId: 1,
        cancelId: 1,
        message: this.#t(trayMessages.gatewayModeBusyTitle),
        detail: this.#t(trayMessages.gatewayModeBusyDetail, { count }),
      };
      const { response } = await (win && !win.isDestroyed() && win.isVisible()
        ? dialog.showMessageBox(win, confirmOptions)
        : dialog.showMessageBox(confirmOptions));
      if (response !== 0) return;
      await controller.enter({ force: true });
      return;
    }
    await controller.enter();
  }

  #notify(title: string, body: string): void {
    if (this.#options.showNotification) {
      this.#options.showNotification(title, body);
      return;
    }
    try {
      if (
        typeof Notification?.isSupported === "function" &&
        !Notification.isSupported()
      ) {
        return;
      }
      new Notification({ title, body }).show();
    } catch {
      // Notifications are optional best-effort feedback.
    }
  }

  async #copyRecentLogs(): Promise<void> {
    const ctx = this.#ctx;
    if (!ctx) return;
    try {
      const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");
      const text =
        typeof diagnostics.readRecentLogs === "function"
          ? await diagnostics.readRecentLogs()
          : null;
      if (!text) {
        this.#notify(
          this.#t(trayMessages.copyRecentLogs),
          this.#t(trayMessages.logsCopyEmptyBody),
        );
        return;
      }
      const write =
        this.#options.writeClipboard ??
        ((value: string) => clipboard.writeText(value));
      write(text);
      this.#notify(
        this.#t(trayMessages.logsCopiedTitle),
        this.#t(trayMessages.logsCopiedBody),
      );
    } catch (error) {
      ctx.log.warn("tray.copy_logs_failed", { error: String(error) });
      this.#notify(
        this.#t(trayMessages.copyRecentLogs),
        this.#t(trayMessages.logsCopyFailedBody),
      );
    }
  }

  async #runResourceRelief(): Promise<void> {
    const manager = this.#resourceManager;
    if (!manager) return;
    try {
      const result = await manager.runAction({ action: "one_click_relief" });
      if (result.ok) {
        const reclaimedBytes =
          typeof result.reclaimedBytesEstimate === "number" &&
          Number.isFinite(result.reclaimedBytesEstimate) &&
          result.reclaimedBytesEstimate > 0
            ? result.reclaimedBytesEstimate
            : 0;
        if (reclaimedBytes > 0) {
          this.#notify(
            this.#t(trayMessages.resourcesReliefDoneTitle),
            this.#t(trayMessages.resourcesReliefDoneBody, {
              size: formatTrayMemorySize(reclaimedBytes),
            }),
          );
        } else {
          this.#notify(
            this.#t(trayMessages.resourcesReliefDoneTitle),
            this.#t(trayMessages.resourcesReliefCleanBody),
          );
        }
      } else {
        this.#notify(
          this.#t(trayMessages.resourcesReliefFailedTitle),
          this.#t(trayMessages.resourcesReliefFailedBody),
        );
      }
    } catch (error) {
      this.#ctx?.log.warn("tray.resource_relief_failed", {
        error: String(error),
      });
      this.#notify(
        this.#t(trayMessages.resourcesReliefFailedTitle),
        this.#t(trayMessages.resourcesReliefFailedBody),
      );
    } finally {
      await manager.getHealth().catch(() => undefined);
      this.#refresh();
    }
  }

  #run(item: Extract<TrayMenuItem, { readonly kind: "action" }>): void {
    const ctx = this.#ctx!;
    const action: TrayAction = item.action;
    switch (action) {
      case "enroll":
        // A new computer goes through setup; a connected one re-enrolls.
        if (ctx.config.get().computerId) void this.#enroll();
        else this.#optional<SetupWindowModule>("SetupWindow")?.show();
        break;
      case "open":
        this.#openApp();
        break;
      case "open-action-center":
        this.#navigateMain(ACTION_CENTER_NAVIGATE_PATH);
        break;
      case "open-action-center-needs-you":
        this.#navigateMain(ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH);
        break;
      case "open-action-center-running":
        this.#navigateMain(ACTION_CENTER_RUNNING_NAVIGATE_PATH);
        break;
      case "open-room":
        this.#openRoom(item.roomId);
        break;
      case "open-terminal":
        this.#openTerminal(item.terminal);
        break;
      case "open-terminal-workspace":
        this.#navigateMain(TERMINAL_WORKSPACE_NAVIGATE_PATH);
        break;
      case "open-network-activity":
        this.#navigateMain(NETWORK_ACTIVITY_NAVIGATE_PATH);
        break;
      case "open-resource-manager":
        if (this.#appMode() === "gateway") {
          this.#optional<WindowManagerModule>(
            "WindowManager",
          )?.showGatewayConsole({
            navigate: { tab: "resources" },
          });
        } else {
          this.#navigateMain(RESOURCES_NAVIGATE_PATH);
        }
        break;
      case "run-resource-relief":
        void this.#runResourceRelief();
        break;
      case "open-local-model-checkup":
        this.#navigateMain(
          item.computerId
            ? `${LOCAL_MODEL_CHECKUP_NAVIGATE_PATH}?computer=${encodeURIComponent(item.computerId)}`
            : LOCAL_MODEL_CHECKUP_NAVIGATE_PATH,
        );
        break;
      case "toggle-airgap": {
        const airgap = this.#optional<AirgapController>("AirgapController");
        if (airgap) {
          void airgap.setEnabled(!airgap.isEnabled(), "tray");
        }
        break;
      }
      case "open-pinned-cards":
        this.#navigateMain(PINNED_CARDS_NAVIGATE_PATH);
        break;
      case "close-all-pinned-cards":
        this.#optional<PinnedCardsModule>("PinnedCards")?.closeAll();
        break;
      case "quick-panel":
        ctx.get<QuickNoteModule>("QuickNote").show("ask");
        break;
      case "point-chat":
        void this.#optional<PointChatController>("PointChat")?.startSession();
        break;
      case "quick-dispatch":
        ctx.get<QuickNoteModule>("QuickNote").show("dispatch");
        break;
      case "quick-note":
        ctx.get<QuickNoteModule>("QuickNote").show("note");
        break;
      case "mobile-companion":
        this.#optional<MobileCompanionModule>("MobileCompanion")?.show();
        break;
      case "pair-phone":
        ctx.bus.emit("onboarding-lx.open", {
          mode: "revisit",
          surface: "pair_phone",
        });
        break;
      case "world-radio-toggle":
        this.#optional<WorldRadioModule>("WorldRadio")?.dispatchCommand({
          action: "toggle",
        });
        break;
      case "world-radio-next":
        this.#optional<WorldRadioModule>("WorldRadio")?.dispatchCommand({
          action: "next",
        });
        break;
      case "world-radio-open-stage":
        this.#optional<WorldRadioModule>("WorldRadio")?.dispatchCommand({
          action: "open_stage",
        });
        break;
      case "toggle-hud-island":
        this.#optional<HudIslandModule>("HudIsland")?.toggle();
        break;
      case "reset-hud-island-position":
        this.#optional<HudIslandModule>("HudIsland")?.resetPosition();
        break;
      case "toggle-prevent-sleep": {
        const power = ctx.get<PowerGuardModule>("PowerGuard");
        power.setAlwaysOn(!power.alwaysOn());
        break;
      }
      case "toggle-power-awake-pause": {
        const powerAwake =
          this.#optional<PowerAwakeLingerxModule>("PowerAwakeGuard");
        if (powerAwake) {
          const snap = powerAwake.snapshot();
          powerAwake.setTemporaryPause(!snap.temporarilyPaused);
        }
        break;
      }
      case "set-power-awake-mode": {
        const powerAwake =
          this.#optional<PowerAwakeLingerxModule>("PowerAwakeGuard");
        if (powerAwake && item.powerAwakeMode) {
          powerAwake.updatePreferences({ mode: item.powerAwakeMode });
        }
        break;
      }
      case "toggle-power-awake-low-battery": {
        const powerAwake =
          this.#optional<PowerAwakeLingerxModule>("PowerAwakeGuard");
        if (powerAwake) {
          const snap = powerAwake.snapshot();
          powerAwake.updatePreferences({
            pauseOnLowBattery: !snap.pauseOnLowBattery,
          });
        }
        break;
      }
      case "open-power-awake-settings": {
        if (this.#appMode() === "gateway") {
          this.#optional<WindowManagerModule>(
            "WindowManager",
          )?.showGatewayConsole({
            navigate: { tab: "settings", focusSection: "power-awake" },
          });
        } else {
          this.#navigateMain(POWER_AWAKE_SETTINGS_NAVIGATE_PATH);
        }
        break;
      }
      case "set-interface-mode":
        this.#setInterfaceMode(item.interfaceMode);
        break;
      case "enter-gateway-mode":
        void this.#enterGatewayModeFromTray();
        break;
      case "exit-gateway-mode": {
        const controller = this.#optional<GatewayModeController>(
          "GatewayModeController",
        );
        if (controller) void controller.exit();
        break;
      }
      case "upgrade-standalone-to-full":
        void this.#upgradeStandaloneToFullFromTray();
        break;
      case "open-gateway-console":
        this.#optional<WindowManagerModule>(
          "WindowManager",
        )?.showGatewayConsole();
        break;
      case "start-unified-gateway":
        void this.#unifiedGateway
          ?.start()
          .then(() => this.#refreshGatewayStatus())
          .finally(() => this.#refresh());
        break;
      case "stop-unified-gateway":
        void this.#unifiedGateway
          ?.stop()
          .then(() => this.#refreshGatewayStatus())
          .finally(() => this.#refresh());
        break;
      case "copy-gateway-base-url": {
        const url =
          this.#cachedGatewayStatus?.baseUrl ?? "http://127.0.0.1:23333/v1";
        const write =
          this.#options.writeClipboard ??
          ((value: string) => clipboard.writeText(value));
        write(url);
        this.#notify(
          this.#t(trayMessages.gatewayBaseUrlCopiedTitle),
          this.#t(trayMessages.gatewayBaseUrlCopiedBody, { url }),
        );
        break;
      }
      case "stop-computer-use-app":
        if (item.app)
          ctx
            .get<ComputerDaemonModule>("ComputerDaemon")
            .stopComputerUseApp(item.app);
        break;
      case "stop-all-computer-use":
        ctx.get<ComputerDaemonModule>("ComputerDaemon").stopAllComputerUse();
        break;
      case "open-about":
        this.#navigateMain(ABOUT_NAVIGATE_PATH);
        break;
      case "open-evolution-atlas":
        this.#navigateMain(EVOLUTION_ATLAS_NAVIGATE_PATH);
        break;
      case "open-onboarding":
        ctx.bus.emit("onboarding-lx.open", { mode: "revisit" });
        break;
      case "open-settings":
        this.#navigateMain(SETTINGS_NAVIGATE_PATH);
        break;
      case "install-update": {
        const updater = ctx.get<UpdaterModule>("Updater");
        const orchestrator = this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        );
        const bundleUpdater =
          this.#optional<BundleUpdaterModule>("BundleUpdater");
        const runInstall = (localMode: boolean): Promise<void> => {
          if (!this.#started) return Promise.resolve();
          this.#localMode = localMode;
          return installDesktopUpdate({
            updater,
            ...(localMode ? { orchestrator, bundleUpdater } : {}),
            userInitiated: true,
          });
        };
        const resolved = this.#resolveLocalMode();
        const pending =
          typeof resolved === "boolean"
            ? runInstall(resolved)
            : resolved.then((localMode) => runInstall(Boolean(localMode)));
        void pending.catch((error: unknown) =>
          ctx.log.warn("tray.update_install_failed", {
            error: String(error),
          }),
        );
        break;
      }
      case "install-update-now": {
        const updater = ctx.get<UpdaterModule>("Updater");
        const orchestrator = this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        );
        const bundleUpdater =
          this.#optional<BundleUpdaterModule>("BundleUpdater");
        const runInstallNow = (localMode: boolean): Promise<void> => {
          if (!this.#started) return Promise.resolve();
          this.#localMode = localMode;
          return installDesktopUpdate({
            updater,
            ...(localMode ? { orchestrator, bundleUpdater } : {}),
            force: true,
            userInitiated: true,
          });
        };
        const resolved = this.#resolveLocalMode();
        const pending =
          typeof resolved === "boolean"
            ? runInstallNow(resolved)
            : resolved.then((localMode) => runInstallNow(Boolean(localMode)));
        void pending.catch((error: unknown) =>
          ctx.log.warn("tray.update_install_failed", {
            error: String(error),
          }),
        );
        break;
      }
      case "cancel-update-wait": {
        const updater = ctx.get<UpdaterModule>("Updater");
        const orchestrator = this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        );
        cancelWaitingDesktopUpdate({ updater, orchestrator });
        break;
      }
      case "check-update": {
        this.#openApp();
        ctx.bus.emit("update.open_panel", {
          source: "tray",
          checkStarted: true,
        });
        const runCheck = (localMode: boolean): Promise<void> => {
          if (!this.#started) return Promise.resolve();
          this.#localMode = localMode;
          return checkDesktopUpdates({
            updater: ctx.get<UpdaterModule>("Updater"),
            ...(localMode
              ? {
                  bundleUpdater:
                    this.#optional<BundleUpdaterModule>("BundleUpdater"),
                }
              : {}),
          });
        };
        const resolved = this.#resolveLocalMode();
        const pending =
          typeof resolved === "boolean"
            ? runCheck(resolved)
            : resolved.then((localMode) => runCheck(Boolean(localMode)));
        void pending.catch((error: unknown) =>
          ctx.log.warn("tray.update_check_failed", { error: String(error) }),
        );
        break;
      }
      case "drain-background-engine":
        this.#optional<DeferredBackgroundUpgradeCoordinator>(
          "DeferredBackgroundUpgrade",
        )?.requestDrainAndSwitch();
        break;
      case "cancel-background-engine-drain":
        this.#optional<DeferredBackgroundUpgradeCoordinator>(
          "DeferredBackgroundUpgrade",
        )?.cancelDrain();
        break;
      case "force-switch-background-engine": {
        const coordinator =
          this.#optional<DeferredBackgroundUpgradeCoordinator>(
            "DeferredBackgroundUpgrade",
          );
        if (!coordinator) break;
        const current = coordinator.state();
        const win =
          this.#optional<WindowManagerModule>("WindowManager")?.window();
        const confirmOptions = {
          type: "warning" as const,
          buttons: [
            this.#t(trayMessages.deferredEngineForceConfirmOk),
            this.#t(trayMessages.deferredEngineForceConfirmCancel),
          ],
          defaultId: 1,
          cancelId: 1,
          message: this.#t(trayMessages.deferredEngineForceConfirmTitle),
          detail: this.#t(trayMessages.deferredEngineForceConfirmDetail, {
            version: current.targetVersion ?? "",
          }),
        };
        void (
          win && !win.isDestroyed() && win.isVisible()
            ? dialog.showMessageBox(win, confirmOptions)
            : dialog.showMessageBox(confirmOptions)
        ).then(({ response }) => {
          if (response === 0) {
            void coordinator.forceSwitchNow();
          }
        });
        break;
      }
      case "show-logs":
      case "save-diagnostics": {
        const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");
        void (
          action === "show-logs" ? diagnostics.openLogs() : diagnostics.save()
        ).catch((error: unknown) =>
          ctx.log.warn("tray.diagnostics_failed", { error: String(error) }),
        );
        break;
      }
      case "copy-recent-logs":
        void this.#copyRecentLogs();
        break;
      case "send-diagnostics":
        void sendWithPrompts(
          ctx.get<DiagnosticsModule>("Diagnostics").sender,
          diagnosticsDialogs(
            () =>
              this.#optional<WindowManagerModule>("WindowManager")?.window(),
            this.#t,
          ),
        );
        break;
      case "quit":
        this.#options.quit();
        break;
    }
  }

  async #enroll(): Promise<void> {
    const ctx = this.#ctx!;
    const windows = this.#optional<WindowManagerModule>("WindowManager");
    windows?.show();
    try {
      await ctx.get<EnrollmentModule>("Enrollment").enroll();
    } catch (error) {
      ctx.log.warn("tray.enroll_failed", { error: String(error) });
      const signedOut =
        error instanceof EnrollmentError && error.code === "NOT_SIGNED_IN";
      const window = windows?.window();
      const options = {
        type: "warning" as const,
        message: signedOut
          ? this.#t(trayMessages.signInFirst)
          : this.#t(trayMessages.enrollFailed),
        detail: signedOut
          ? this.#t(trayMessages.signInFirstDetail)
          : error instanceof Error
            ? error.message
            : String(error),
      };
      await (window && !window.isDestroyed?.()
        ? dialog.showMessageBox(window, options)
        : dialog.showMessageBox(options));
    }
  }
}
