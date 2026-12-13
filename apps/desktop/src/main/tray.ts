import {
  Menu,
  Tray,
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
import { IPC } from "../shared/api.js";
import type { BundleUpdaterModule } from "./bundle-updater.js";
import type {
  ComputerDaemonModule,
  ComputerUseApp,
} from "./computer-daemon.js";
import { configuredUpdateFeedUrl } from "./config.js";
import type { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import { diagnosticsDialogs } from "./diagnostics-dialogs.js";
import { sendWithPrompts } from "./diagnostics-upload.js";
import { EnrollmentError, type EnrollmentModule } from "./enrollment.js";
import { headlessDisplay } from "./headless.js";
import type { HudIslandModule } from "./hud-island.js";
import type { LanguageModule } from "./language.js";
import type { MobileCompanionModule } from "./mobile-companion.js";
import type { Module, ModuleContext } from "./modules.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { QuickNoteModule } from "./quick-note.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import type { SetupWindowModule } from "./setup-window.js";
import type { StatusModule, StatusTone } from "./status.js";
import {
  renderComputerUseBadgeIcon,
  renderTrayIcon,
  type TrayArtwork,
} from "./tray-icon.js";
import {
  ACTION_CENTER_NAVIGATE_PATH,
  ACTION_CENTER_RUNNING_NAVIGATE_PATH,
  trayMenu,
  type TrayAction,
  type TrayMenuItem,
  type TrayUpdateState,
} from "./tray-menu.js";
import { probeLinuxStatusNotifierHost } from "./linux-tray-probe.js";
import { trayMessages } from "./tray.messages.js";
import {
  cancelWaitingDesktopUpdate,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  shellUpdateView,
  toTrayUpdateState,
  trayUpdateSignature,
} from "./update-state.js";
import type { UpdaterModule } from "./updater.js";
import type { WindowManagerModule } from "./window-manager.js";

export interface TrayOptions {
  // Owned by the app lifecycle.
  readonly quit: () => void;
  // Linux-only probe for a registered StatusNotifierHost; defaults to
  // probing org.kde.StatusNotifierWatcher over the session D-Bus.
  readonly probeLinuxTray?: typeof probeLinuxStatusNotifierHost;
}

// The unread count the SPA already sends for the badge, named in the tooltip.
export interface DesktopTrayHost {
  setUnreadCount(count: number): void;
}

const BUSY_FRAME_MS = 400;

const ARTWORK: Record<number, TrayArtwork> = {
  1: { mark: Buffer.from(mark16), tile: Buffer.from(tile16) },
  2: { mark: Buffer.from(mark32), tile: Buffer.from(tile32) },
};

const icon = (
  tone: StatusTone,
  frame: number,
  computerUseActive: boolean,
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

// The system tray. The same menu opens from the title bar status.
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
  ];
  readonly #options: TrayOptions;
  #ctx: ModuleContext | undefined;
  #tray: Tray | undefined;
  #unreadCount = 0;
  #lastTitle: string | undefined;
  #lastUpdateSignature: string | undefined;
  #started = false;
  #frame = 0;
  #animation: NodeJS.Timeout | undefined;
  readonly #icons = new Map<string, NativeImage>();
  #computerUseBadge: NativeImage | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: TrayOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = false;
    this.#lastTitle = undefined;
    this.#lastUpdateSignature = undefined;
    try {
      if (headlessDisplay()) throw new Error("No display");
      this.#tray = new Tray(this.#icon());
      this.#tray.setToolTip("LingerX");
      // Windows and Linux open the window on click; macOS shows the menu.
      if (process.platform !== "darwin")
        this.#tray.on("click", () => this.#openApp());
    } catch (error) {
      ctx.log.warn("tray.unavailable", { error: String(error) });
    }
    this.#started = true;
    const onThemeUpdated = (): void => {
      if (this.#computerUseApps().length > 0) this.#refresh();
    };
    nativeTheme.on("updated", onThemeUpdated);
    const onUpdateChanged = (): void => {
      const update = this.#mergedUpdateState();
      if (trayUpdateSignature(update) === this.#lastUpdateSignature) return;
      this.#refresh(update);
    };
    this.#unsubscribe.push(
      ctx.bus.on("status.changed", () => this.#refresh()),
      ctx.bus.on("computer_use.changed", () => this.#refresh()),
      ctx.bus.on("power.changed", () => this.#refresh()),
      ctx.bus.on("update.changed", onUpdateChanged),
      ctx.bus.on("bundle.update_changed", onUpdateChanged),
      ctx.bus.on("deferred-upgrade.changed", () => this.#refresh()),
      ctx.bus.on("hud-island.changed", () => this.#refresh()),
      ctx.bus.on("language.changed", () => this.#refresh()),
      () => {
        if (typeof nativeTheme.off === "function") {
          nativeTheme.off("updated", onThemeUpdated);
        } else if (typeof nativeTheme.removeListener === "function") {
          nativeTheme.removeListener("updated", onThemeUpdated);
        }
      },
    );
    this.#refresh();
  }

  async stop(): Promise<void> {
    this.#started = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    if (this.#animation) {
      clearInterval(this.#animation);
      this.#animation = undefined;
    }
    this.#frame = 0;
    this.#lastTitle = undefined;
    this.#lastUpdateSignature = undefined;
    this.#tray?.destroy();
    this.#tray = undefined;
    this.#icons.clear();
    this.#computerUseBadge = undefined;
  }

  setUnreadCount(count: number): void {
    this.#unreadCount = count;
    this.#applyToolTip();
  }

  // Live check for whether a visible system tray can reopen a hidden window.
  // Probed on demand rather than cached at startup so Linux sessions that start
  // Linger before the panel/AppIndicator extension (or toggle the panel later)
  // always observe current StatusNotifierHost availability.
  async checkAvailable(): Promise<boolean> {
    if (this.#started && !this.#tray) return false;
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

  // Shows the active running task count beside the macOS menu bar icon.
  #applyTitle(): void {
    if (!this.#tray || process.platform !== "darwin") return;
    if (typeof this.#tray.setTitle !== "function") return;
    const status = this.#status();
    const title =
      status.tone === "busy" && status.running > 0
        ? String(status.running)
        : "";
    if (title === this.#lastTitle) return;
    this.#lastTitle = title;
    if (title) {
      this.#tray.setTitle(title, { fontType: "monospacedDigit" });
    } else {
      this.#tray.setTitle("");
    }
  }

  // The status stays in the tooltip; the count is appended while there is one.
  #applyToolTip(): void {
    if (!this.#tray) return;
    const base = this.#t(trayMessages.tooltip, {
      status: this.#status().label,
    });
    const text =
      this.#unreadCount > 0
        ? `${base} · ${this.#t(trayMessages.unreadMentions, { count: this.#unreadCount })}`
        : base;
    this.#tray.setToolTip(text);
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

  #refresh(precomputedUpdate?: TrayUpdateState): void {
    const update = precomputedUpdate ?? this.#mergedUpdateState();
    this.#lastUpdateSignature = trayUpdateSignature(update);
    const tone = this.#status().tone;
    const computerUseActive = this.#computerUseApps().length > 0;
    const animate =
      tone === "busy" && !computerUseActive && process.platform !== "darwin";
    if (animate && !this.#animation) {
      this.#animation = setInterval(() => {
        this.#frame = (this.#frame + 1) % 3;
        this.#tray?.setImage(this.#icon());
      }, BUSY_FRAME_MS);
      this.#animation.unref?.();
    } else if (!animate && this.#animation) {
      clearInterval(this.#animation);
      this.#animation = undefined;
      this.#frame = 0;
    }
    if (!this.#tray) return;
    this.#tray.setImage(this.#icon());
    this.#applyTitle();
    this.#applyToolTip();
    this.#tray.setContextMenu(this.#menu(update));
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #icon(): NativeImage {
    const tone = this.#status().tone;
    const computerUseActive = this.#computerUseApps().length > 0;
    const darkMenuBar = nativeTheme.shouldUseDarkColors;
    const frame =
      tone === "busy" && !computerUseActive && process.platform !== "darwin"
        ? this.#frame
        : 0;
    const key = `${tone}:${frame}:${computerUseActive ? 1 : 0}:${darkMenuBar ? 1 : 0}`;
    let image = this.#icons.get(key);
    if (!image) {
      image = icon(tone, frame, computerUseActive, darkMenuBar);
      this.#icons.set(key, image);
    }
    return image;
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx!.get<T>(name);
    } catch {
      return undefined;
    }
  }

  #mergedUpdateState(): TrayUpdateState {
    const shellRawState = this.#ctx!.get<UpdaterModule>("Updater").state();
    const bundleUpdater = this.#optional<BundleUpdaterModule>("BundleUpdater");
    return toTrayUpdateState(
      mergeDesktopUpdateState({
        shellState: shellUpdateView(shellRawState),
        orchestratorState: this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        )?.state(),
        bundleState: bundleUpdater?.state(),
        bundleLastCheckSucceeded: bundleUpdater?.lastCheckSucceeded(),
        hasCustomV2Feed: Boolean(
          configuredUpdateFeedUrl(this.#ctx!.config.get()),
        ),
      }),
      shellRawState,
    );
  }

  #menu(precomputedUpdate?: TrayUpdateState): Menu {
    const power = this.#ctx!.get<PowerGuardModule>("PowerGuard");
    const hudIsland = this.#optional<HudIslandModule>("HudIsland");
    const status = this.#status();
    const update = precomputedUpdate ?? this.#mergedUpdateState();
    const deferredUpgrade =
      this.#optional<DeferredBackgroundUpgradeCoordinator>(
        "DeferredBackgroundUpgrade",
      )?.state();
    const items = trayMenu(
      {
        status,
        preventSleep: power.alwaysOn(),
        enrolled: !!this.#ctx!.config.get().computerId,
        computerUseApps: this.#computerUseApps(),
        update,
        ...(deferredUpgrade ? { deferredUpgrade } : {}),
        canSendDiagnostics:
          !!this.#ctx!.get<DiagnosticsModule>("Diagnostics").uploadUrl(),
        hudIslandVisible: hudIsland?.isEnabled() ?? false,
        hudIslandCustomPosition: hudIsland?.hasCustomPosition() ?? false,
      },
      this.#t,
    );
    return Menu.buildFromTemplate(items.map((item) => this.#item(item)));
  }

  #item(item: TrayMenuItem): MenuItemConstructorOptions {
    if (item.kind === "separator") return { type: "separator" };
    if (item.kind === "label") return { label: item.label, enabled: false };
    if (item.kind === "submenu") {
      return {
        label: item.label,
        ...(item.icon === "computer-use" ? { icon: this.#badge() } : {}),
        submenu: item.items.map((child) => this.#item(child)),
      };
    }
    return {
      label: item.label,
      ...(item.checked === undefined
        ? {}
        : { type: "checkbox" as const, checked: item.checked }),
      click: () => this.#run(item.action, item.app),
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

  #openActionCenter(path: string = ACTION_CENTER_NAVIGATE_PATH): void {
    this.#openApp();
    const windows = this.#optional<WindowManagerModule>("WindowManager");
    if (typeof windows?.navigate === "function") {
      windows.navigate(path);
      return;
    }
    const contents = windows?.webContents?.();
    if (contents && !contents.isDestroyed?.()) {
      contents.send(IPC.windowNavigate, path);
    }
  }

  #run(action: TrayAction, app?: ComputerUseApp): void {
    const ctx = this.#ctx!;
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
        this.#openActionCenter(ACTION_CENTER_NAVIGATE_PATH);
        break;
      case "open-action-center-running":
        this.#openActionCenter(ACTION_CENTER_RUNNING_NAVIGATE_PATH);
        break;
      case "quick-panel":
        ctx.get<QuickNoteModule>("QuickNote").show("ask");
        break;
      case "quick-note":
        ctx.get<QuickNoteModule>("QuickNote").show("note");
        break;
      case "mobile-companion":
        this.#optional<MobileCompanionModule>("MobileCompanion")?.show();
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
      case "stop-computer-use-app":
        if (app)
          ctx
            .get<ComputerDaemonModule>("ComputerDaemon")
            .stopComputerUseApp(app);
        break;
      case "stop-all-computer-use":
        ctx.get<ComputerDaemonModule>("ComputerDaemon").stopAllComputerUse();
        break;
      case "install-update": {
        const updater = ctx.get<UpdaterModule>("Updater");
        const orchestrator = this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        );
        const bundleUpdater =
          this.#optional<BundleUpdaterModule>("BundleUpdater");
        void installDesktopUpdate({
          updater,
          orchestrator,
          bundleUpdater,
          userInitiated: true,
        });
        break;
      }
      case "install-update-now": {
        const updater = ctx.get<UpdaterModule>("Updater");
        const orchestrator = this.#optional<ReleaseOrchestratorModule>(
          "ReleaseOrchestrator",
        );
        const bundleUpdater =
          this.#optional<BundleUpdaterModule>("BundleUpdater");
        void installDesktopUpdate({
          updater,
          orchestrator,
          bundleUpdater,
          force: true,
          userInitiated: true,
        });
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
      case "check-update":
        void ctx.get<UpdaterModule>("Updater").check();
        void this.#optional<BundleUpdaterModule>("BundleUpdater")?.check();
        break;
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
      await (window
        ? dialog.showMessageBox(window, options)
        : dialog.showMessageBox(options));
    }
  }
}
