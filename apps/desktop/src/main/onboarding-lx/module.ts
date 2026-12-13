import {
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  IPC,
} from "../../shared/api.js";
import type {
  OnboardingLxDesktopState,
  OnboardingLxGrantedFolder,
  OnboardingLxOpenRequest,
  OnboardingLxPickFolderResult,
  OnboardingLxQuickPhonePairingState,
  OnboardingLxRadarSnapshot,
  OnboardingLxStatePatch,
} from "../../shared/onboarding-lx.js";
import type { GlobalShortcutModule } from "../global-shortcut.js";
import type { HudIslandModule } from "../hud-island.js";
import type { LocalServerModule } from "../local-server.js";
import type { MobileCompanionModule } from "../mobile-companion.js";
import type { Module, ModuleContext } from "../modules.js";
import type { QuickNoteModule } from "../quick-note.js";
import type { SetupCommandRunner } from "../setup-sources.js";
import type { WindowManagerModule } from "../window-manager.js";
import type { WorkspaceGrantsModule } from "../workspace-grants.js";
import {
  idleQuickPhonePairingState,
  QuickPhonePairingController,
} from "./quick-phone-pairing.js";
import {
  initialRadarSnapshot,
  scanLocalEnvironment,
  type RadarDependencies,
} from "./radar.js";
import { OnboardingBackgroundResumeController } from "./resume.js";
import { OnboardingLxStateStore } from "./state.js";

export interface OnboardingLxModuleOptions {
  readonly userData: string;
  readonly version: string;
  readonly home: string;
  readonly installerScript?: string;
  readonly daemonDirectory?: string;
  readonly daemonExecutable?: () => Promise<string | undefined>;
  readonly loginItem: {
    get(): boolean;
    set(on: boolean): void;
  };
  readonly scanRadar?: (
    deps: RadarDependencies,
  ) => Promise<OnboardingLxRadarSnapshot>;
  readonly resumeCommandRunner?: SetupCommandRunner;
  readonly quickPairingTimeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Pure headless native capability service for LingerX onboarding:
 * - Orca local environment radar (hardware, 8 CLIs, local engines, Ed25519 install audit)
 * - Cross-exit `.part` resumable background local-model download controller
 * - Native shortcut rehearsal, login-item, Dynamic Island HUD, and read-only folder grant IPC bridge
 *
 * Never spawns a separate BrowserWindow; Tray / bus open requests focus the main
 * window and signal the shared in-app onboarding layer via `IPC.onboardingLxOpenEvent`.
 */
export class OnboardingLxModule implements Module {
  readonly name = "OnboardingLx";
  readonly dependsOn = [
    "Config",
    "LocalServer",
    "WindowManager",
    "WorkspaceGrants",
  ];
  readonly startAfter = [
    "GlobalShortcut",
    "HudIsland",
    "QuickNote",
    "MobileCompanion",
  ];
  readonly stopDependsOn = ["MobileCompanion"];

  readonly #options: OnboardingLxModuleOptions;
  readonly #store: OnboardingLxStateStore;
  readonly #now: () => number;
  #ctx: ModuleContext | undefined;
  #resume: OnboardingBackgroundResumeController | undefined;
  #quickPhone: QuickPhonePairingController | undefined;
  #radar: OnboardingLxRadarSnapshot;
  #radarScanInFlight: Promise<void> | undefined;
  #hasScannedRadar = false;
  #stopping = false;
  #started = false;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: OnboardingLxModuleOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#store = new OnboardingLxStateStore(options.userData);
    this.#radar = initialRadarSnapshot({ now: this.#now });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    const local = ctx.get<LocalServerModule>("LocalServer");

    this.#resume = new OnboardingBackgroundResumeController({
      store: this.#store,
      onChange: () => this.#push(),
      ...(this.#options.resumeCommandRunner
        ? { runCommand: this.#options.resumeCommandRunner }
        : {}),
      ...(this.#options.installerScript
        ? { installerScript: this.#options.installerScript }
        : {}),
      home: () => local.home || this.#options.home,
      ...(this.#options.daemonDirectory
        ? { daemonDirectory: this.#options.daemonDirectory }
        : {}),
      now: this.#now,
    });

    this.#quickPhone = new QuickPhonePairingController({
      getCompanion: () =>
        this.#optional<MobileCompanionModule>("MobileCompanion"),
      isRelaySupported: () => Boolean(this.#ctx?.config.get().serverUrl),
      onPaired: (atIso) => {
        this.#store.markMilestone("phone_paired", atIso);
      },
      onChange: () => this.#push(),
      ...(this.#options.quickPairingTimeoutMs !== undefined
        ? { timeoutMs: this.#options.quickPairingTimeoutMs }
        : {}),
      now: this.#now,
    });

    const push = (): void => this.#push();
    this.#unsubscribe.push(
      ctx.bus.on("local-server.changed", () => {
        this.#resume?.syncFromLocalServer(local.status().backgroundModel);
        if (local.status().localModels.state === "checked") {
          void this.#refreshRadar();
        } else {
          push();
        }
      }),
      ctx.bus.on("shortcuts.changed", push),
      ctx.bus.on("hud-island.changed", push),
      ctx.bus.on("mobile-companion.changed", () => {
        this.#quickPhone?.onCompanionChanged();
      }),
      ctx.bus.on("grants.changed", () => {
        const grants = ctx.get<WorkspaceGrantsModule>("WorkspaceGrants").list();
        if (grants.length > 0) {
          this.#store.markMilestone(
            "folder_grant",
            new Date(this.#now()).toISOString(),
          );
        }
        push();
      }),
      ctx.bus.on("computer.changed", push),
      ctx.bus.on("quick-panel.shown", () => {
        this.#store.markMilestone(
          "quick_panel",
          new Date(this.#now()).toISOString(),
        );
        push();
      }),
      ctx.bus.on("onboarding-lx.open", (opts) => {
        this.openInMainWindow(opts);
      }),
    );

    this.#started = true;
    const existingPhones =
      this.#optional<MobileCompanionModule>("MobileCompanion")?.state().devices
        .length ?? 0;
    if (existingPhones > 0) {
      this.#store.markMilestone(
        "phone_paired",
        new Date(this.#now()).toISOString(),
      );
    }
    void this.#resume.resumeIfPending();
    void this.#refreshRadar();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#started = false;
    for (const off of this.#unsubscribe.splice(0)) off();
    await this.#quickPhone?.dispose();
    await this.#resume?.stop();
  }

  isStarted(): boolean {
    return this.#started && !this.#stopping;
  }

  openInMainWindow(options: OnboardingLxOpenRequest = {}): void {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) return;
    const windows = ctx.get<WindowManagerModule>("WindowManager");
    windows.show();
    const request: OnboardingLxOpenRequest = {
      mode: options.mode ?? "revisit",
      ...(options.step ? { step: options.step } : {}),
      ...(options.surface ? { surface: options.surface } : {}),
    };
    const contents = windows.webContents();
    if (contents && !contents.isDestroyed()) {
      contents.send(IPC.onboardingLxOpenEvent, request);
    }
    void this.#refreshRadar();
  }

  getState(): OnboardingLxDesktopState {
    if (!this.#hasScannedRadar && !this.#radarScanInFlight && this.#started) {
      void this.#refreshRadar();
    }
    return this.#buildState();
  }

  async refreshRadar(): Promise<OnboardingLxDesktopState> {
    await this.#refreshRadar();
    return this.#buildState();
  }

  setQuickPanelShortcut(accelerator: string | null): OnboardingLxDesktopState {
    const shortcuts = this.#optional<GlobalShortcutModule>("GlobalShortcut");
    shortcuts?.update({
      quickPanel: {
        enabled: true,
        accelerator,
      },
    });
    this.#push();
    return this.#buildState();
  }

  tryQuickPanel(): OnboardingLxDesktopState {
    const quickNote = this.#optional<QuickNoteModule>("QuickNote");
    if (quickNote && typeof quickNote.show === "function") {
      quickNote.show("ask");
    }
    this.#store.markMilestone(
      "quick_panel",
      new Date(this.#now()).toISOString(),
    );
    this.#push();
    return this.#buildState();
  }

  setOpenAtLogin(on: boolean): OnboardingLxDesktopState {
    this.#options.loginItem.set(on);
    this.#push();
    return this.#buildState();
  }

  setHudIsland(on: boolean): OnboardingLxDesktopState {
    const hud = this.#optional<HudIslandModule>("HudIsland");
    if (on) hud?.show();
    else hud?.hide();
    this.#push();
    return this.#buildState();
  }

  async pickReadOnlyFolder(): Promise<OnboardingLxPickFolderResult> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) {
      return { granted: null, state: this.#buildState() };
    }
    const grants = ctx.get<WorkspaceGrantsModule>("WorkspaceGrants");
    const picked = await grants.pick({ access: "read_only" });
    let granted: OnboardingLxGrantedFolder | null = null;
    if (picked) {
      granted = {
        grantId: picked.grantId,
        label: picked.label,
        path: picked.path,
        access: picked.access,
      };
      this.#store.markMilestone(
        "folder_grant",
        new Date(this.#now()).toISOString(),
      );
    }
    this.#push();
    return { granted, state: this.#buildState() };
  }

  updateState(patch: OnboardingLxStatePatch): OnboardingLxDesktopState {
    this.#store.applyPatch(patch);
    this.#push();
    return this.#buildState();
  }

  async cancelBackgroundDownload(): Promise<OnboardingLxDesktopState> {
    await this.#resume?.cancel();
    this.#push();
    return this.#buildState();
  }

  async startQuickPhonePairing(): Promise<OnboardingLxQuickPhonePairingState> {
    if (!this.#quickPhone) {
      return idleQuickPhonePairingState(
        Boolean(this.#ctx?.config.get().serverUrl),
      );
    }
    return this.#quickPhone.start();
  }

  async stopQuickPhonePairing(): Promise<OnboardingLxQuickPhonePairingState> {
    if (!this.#quickPhone) {
      return idleQuickPhonePairingState(
        Boolean(this.#ctx?.config.get().serverUrl),
      );
    }
    return this.#quickPhone.stop();
  }

  getQuickPhonePairingState(): OnboardingLxQuickPhonePairingState {
    return (
      this.#quickPhone?.getState() ??
      idleQuickPhonePairingState(Boolean(this.#ctx?.config.get().serverUrl))
    );
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx?.get<T>(name);
    } catch {
      return undefined;
    }
  }

  async #refreshRadar(): Promise<void> {
    if (this.#radarScanInFlight) return this.#radarScanInFlight;
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) return;
    const local = ctx.get<LocalServerModule>("LocalServer");
    const run = async (): Promise<void> => {
      const scanFn = this.#options.scanRadar ?? scanLocalEnvironment;
      const deps: RadarDependencies = {
        lingerHomeDir: local.home || this.#options.home,
        localModels: () => local.status().localModels,
        localRuntimes: () => local.status().runtimes,
        locationFreeBytes: () => local.status().location.freeBytes,
        ...(this.#options.daemonExecutable
          ? { daemonExecutable: this.#options.daemonExecutable }
          : {}),
        now: this.#now,
      };
      this.#radar = { ...this.#radar, scanning: true };
      this.#push();
      try {
        this.#radar = await scanFn(deps);
        this.#hasScannedRadar = true;
      } catch (error) {
        ctx.log.warn("onboarding_lx.radar_failed", { error: String(error) });
        this.#radar = { ...this.#radar, scanning: false };
      } finally {
        this.#push();
      }
    };
    const pending = run().finally(() => {
      if (this.#radarScanInFlight === pending) {
        this.#radarScanInFlight = undefined;
      }
    });
    this.#radarScanInFlight = pending;
    return pending;
  }

  #buildState(): OnboardingLxDesktopState {
    const ctx = this.#ctx;
    const cfg = ctx?.config.get();
    const platform: "darwin" | "win32" | "linux" =
      process.platform === "darwin" || process.platform === "win32"
        ? process.platform
        : "linux";
    const shortcuts =
      this.#optional<GlobalShortcutModule>("GlobalShortcut")?.state();
    const quickPanel = shortcuts?.quickPanel ?? {
      enabled: true,
      accelerator: DEFAULT_QUICK_PANEL_ACCELERATOR,
      defaultAccelerator: DEFAULT_QUICK_PANEL_ACCELERATOR,
      registered: true,
      conflict: false,
    };
    const hud = this.#optional<HudIslandModule>("HudIsland");
    const grants =
      this.#optional<WorkspaceGrantsModule>("WorkspaceGrants")?.list() ?? [];
    const persisted = this.#store.get();

    return {
      platform,
      version: this.#options.version,
      enrolled: Boolean(cfg?.computerId),
      openAtLogin: this.#options.loginItem.get(),
      hudIslandEnabled: hud?.isEnabled() ?? false,
      shortcuts: {
        quickPanel: {
          enabled: quickPanel.enabled,
          accelerator: quickPanel.accelerator,
          defaultAccelerator: quickPanel.defaultAccelerator,
          alternateAccelerator: "Alt+Space",
          registered: quickPanel.registered,
          conflict: quickPanel.conflict,
        },
        quickNoteAccelerator:
          shortcuts?.accelerator ?? DEFAULT_QUICK_NOTE_ACCELERATOR,
        platform,
      },
      radar: this.#radar,
      backgroundResume: this.#resume?.state() ?? null,
      grantedFolders: grants.map((grant) => ({
        grantId: grant.grantId,
        label: grant.label,
        path: grant.path,
        access: grant.access,
      })),
      ...(persisted.completedAt ? { completedAt: persisted.completedAt } : {}),
      ...(persisted.skippedAt ? { skippedAt: persisted.skippedAt } : {}),
      checklistDismissed: persisted.checklistDismissed === true,
      ...(persisted.interfaceMode
        ? { interfaceMode: persisted.interfaceMode }
        : {}),
      milestones: persisted.milestones ?? {},
      quickPhonePairing: this.getQuickPhonePairingState(),
    };
  }

  #push(): void {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) return;
    const windows = this.#optional<WindowManagerModule>("WindowManager");
    const contents = windows?.webContents();
    if (!contents || contents.isDestroyed()) return;
    contents.send(IPC.onboardingLxStateEvent, this.#buildState());
  }
}
