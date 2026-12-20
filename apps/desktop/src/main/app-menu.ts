import type { MenuItemConstructorOptions } from "electron";

import type { Translate } from "../i18n/language.js";
import {
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  IPC,
} from "../shared/api.js";
import { appMenuMessages as am } from "./app-menu.messages.js";
import type { BundleUpdaterModule } from "./bundle-updater.js";
import { configuredUpdateFeedUrl } from "./config.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import type { EnrollmentModule } from "./enrollment.js";
import type { GlobalShortcutModule } from "./global-shortcut.js";
import type { HudIslandModule } from "./hud-island.js";
import type { LanguageModule } from "./language.js";
import type { MobileCompanionModule } from "./mobile-companion.js";
import type { Module, ModuleContext } from "./modules.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { QuickNoteModule } from "./quick-note.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import {
  ACTION_CENTER_NAVIGATE_PATH,
  type TrayUpdateState,
} from "./tray-menu.js";
import { trayMessages as tm } from "./tray.messages.js";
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

export interface AppMenuActions {
  readonly openAbout?: () => void;
  readonly openEvolutionAtlas?: () => void;
  readonly openOnboarding?: () => void;
  readonly openSettings?: () => void;
  readonly openActionCenter?: () => void;
  readonly newHelper?: () => void;
  readonly showMainWindow?: () => void;
  readonly checkForUpdates: () => void;
  readonly installUpdate: () => void;
  readonly installUpdateNow?: () => void;
  readonly cancelUpdateWait?: () => void;
  readonly quickAsk?: () => void;
  readonly newNote: () => void;
  readonly reconnect?: () => void;
  readonly togglePreventSleep?: () => void;
  readonly mobileCompanion: () => void;
  readonly toggleHudIsland?: () => void;
  readonly resetHudPosition?: () => void;
  readonly showLogs: () => void;
  readonly saveDiagnostics: () => void;
  readonly sendDiagnostics?: () => void;
  readonly quit: () => void;
}

export interface MacAppMenuOptions {
  readonly appName?: string;
  readonly update: TrayUpdateState;
  readonly actions: AppMenuActions;
  readonly t: Translate;
  readonly enrolled?: boolean;
  readonly preventSleep?: boolean;
  readonly hudIslandVisible?: boolean;
  readonly hudIslandCustomPosition?: boolean;
  readonly quickPanelAccelerator?: string | null;
  readonly quickNoteAccelerator?: string | null;
}

function updateMenuItems(
  update: TrayUpdateState,
  actions: AppMenuActions,
  t: Translate,
): MenuItemConstructorOptions[] {
  const isServiceUpdate = update.scope === "web" || update.scope === "backend";
  switch (update.kind) {
    case "ready":
      return [
        {
          label: isServiceUpdate
            ? t(tm.updateServices)
            : t(tm.restartToUpdate, { version: update.version }),
          click: () => actions.installUpdate(),
        },
      ];
    case "available":
      return [
        {
          label: t(tm.download, { version: update.version }),
          click: () => actions.installUpdate(),
        },
      ];
    case "downloading":
      return [
        {
          label: isServiceUpdate
            ? t(tm.serviceDownloading)
            : t(tm.downloading, { version: update.version }),
          enabled: false,
        },
      ];
    case "waiting":
      return [
        {
          label: isServiceUpdate
            ? t(tm.serviceWaiting)
            : t(tm.waiting, { version: update.version }),
          enabled: false,
        },
        ...(actions.installUpdateNow
          ? [
              {
                label: isServiceUpdate
                  ? t(tm.stopTasksAndUpdateServicesNow)
                  : t(tm.stopTasksAndUpdateNow, { version: update.version }),
                click: () => actions.installUpdateNow?.(),
              },
            ]
          : []),
        ...(actions.cancelUpdateWait
          ? [
              {
                label: t(tm.cancelUpdateWait),
                click: () => actions.cancelUpdateWait?.(),
              },
            ]
          : []),
      ];
    case "checking":
      return [
        {
          label: t(tm.checkingForUpdates),
          enabled: false,
        },
      ];
    case "installing":
      return [
        {
          label: isServiceUpdate
            ? t(tm.serviceInstalling)
            : t(tm.restartToUpdate, { version: update.version }),
          enabled: false,
        },
      ];
    case "failed":
      return [
        {
          label: t(
            update.phase === "check"
              ? tm.checkForUpdatesAgain
              : tm.tryUpdatingAgain,
          ),
          click: () => actions.checkForUpdates(),
        },
      ];
    case "idle":
      return [
        {
          label: t(tm.checkForUpdates),
          click: () => actions.checkForUpdates(),
        },
      ];
  }
}

// Builds a localized native macOS Application Menu organized per Apple HIG
// (LingerX / File / Edit / View / Window & Devices / Help), omitting Electron's
// developer items and eliminating duplicate Evolution Atlas entries.
export function buildMacAppMenuTemplate({
  appName = "LingerX",
  update,
  actions,
  t,
  enrolled = false,
  preventSleep = false,
  hudIslandVisible = false,
  hudIslandCustomPosition = false,
  quickPanelAccelerator = DEFAULT_QUICK_PANEL_ACCELERATOR,
  quickNoteAccelerator = DEFAULT_QUICK_NOTE_ACCELERATOR,
}: MacAppMenuOptions): MenuItemConstructorOptions[] {
  const fileSubmenu: MenuItemConstructorOptions[] = [
    ...(actions.newHelper
      ? [
          {
            label: t(am.newHelper),
            click: () => actions.newHelper?.(),
          },
        ]
      : []),
    ...(actions.quickAsk
      ? [
          {
            label: t(tm.quickAsk),
            ...(quickPanelAccelerator
              ? { accelerator: quickPanelAccelerator }
              : {}),
            click: () => actions.quickAsk?.(),
          },
        ]
      : []),
    {
      label: t(tm.newNote),
      ...(quickNoteAccelerator ? { accelerator: quickNoteAccelerator } : {}),
      click: () => actions.newNote(),
    },
  ];

  const deviceControlItems: MenuItemConstructorOptions[] = [
    ...(actions.togglePreventSleep
      ? [
          {
            type: "checkbox" as const,
            label: t(tm.preventSleep),
            checked: preventSleep,
            click: () => actions.togglePreventSleep?.(),
          },
        ]
      : []),
    ...(actions.toggleHudIsland
      ? [
          {
            type: "checkbox" as const,
            label: t(tm.hudIsland),
            checked: hudIslandVisible,
            click: () => actions.toggleHudIsland?.(),
          },
        ]
      : []),
    ...(actions.resetHudPosition &&
    (hudIslandVisible || hudIslandCustomPosition)
      ? [
          {
            label: t(tm.resetHudPosition),
            click: () => actions.resetHudPosition?.(),
          },
        ]
      : []),
    {
      label: t(tm.mobileCompanion),
      click: () => actions.mobileCompanion(),
    },
    ...(actions.reconnect
      ? [
          {
            label: enrolled ? t(tm.reconnect) : t(tm.connect),
            click: () => actions.reconnect?.(),
          },
        ]
      : []),
  ];

  const helpLeadItems: MenuItemConstructorOptions[] = [
    ...(actions.openEvolutionAtlas
      ? [
          {
            label: t(am.evolutionAtlas),
            click: () => actions.openEvolutionAtlas?.(),
          },
        ]
      : []),
    ...(actions.openOnboarding
      ? [
          {
            label: t(tm.gettingStarted),
            click: () => actions.openOnboarding?.(),
          },
        ]
      : []),
  ];

  const helpSubmenu: MenuItemConstructorOptions[] = [
    ...helpLeadItems,
    ...(helpLeadItems.length > 0 ? [{ type: "separator" as const }] : []),
    {
      label: t(tm.showLogs),
      click: () => actions.showLogs(),
    },
    {
      label: t(tm.saveDiagnostics),
      click: () => actions.saveDiagnostics(),
    },
    ...(actions.sendDiagnostics
      ? [
          {
            label: t(tm.sendDiagnostics),
            click: () => actions.sendDiagnostics?.(),
          },
        ]
      : []),
  ];

  return [
    {
      label: appName,
      submenu: [
        actions.openAbout
          ? {
              label: t(am.about),
              click: () => actions.openAbout?.(),
            }
          : { role: "about", label: t(am.about) },
        ...updateMenuItems(update, actions, t),
        { type: "separator" },
        {
          label: t(am.settings),
          accelerator: "CommandOrControl+,",
          click: () => actions.openSettings?.(),
        },
        { type: "separator" },
        { role: "services", label: t(am.services) },
        { type: "separator" },
        { role: "hide", label: t(am.hide) },
        { role: "hideOthers", label: t(am.hideOthers) },
        { role: "unhide", label: t(am.showAll) },
        { type: "separator" },
        {
          label: t(tm.quit),
          accelerator: "Command+Q",
          click: () => actions.quit(),
        },
      ],
    },
    {
      label: t(am.file),
      submenu: fileSubmenu,
    },
    {
      label: t(am.edit),
      submenu: [
        { role: "undo", label: t(am.undo) },
        { role: "redo", label: t(am.redo) },
        { type: "separator" },
        { role: "cut", label: t(am.cut) },
        { role: "copy", label: t(am.copy) },
        { role: "paste", label: t(am.paste) },
        { role: "pasteAndMatchStyle", label: t(am.pasteAndMatchStyle) },
        { role: "delete", label: t(am.delete) },
        { role: "selectAll", label: t(am.selectAll) },
      ],
    },
    {
      label: t(am.view),
      submenu: [
        // Cmd/Ctrl+. stays owned by the web renderer's Action Center shortcut
        // so NSMenu does not steal it from editable fields or shortcut rehearsal.
        {
          label: t(am.actionCenter),
          click: () => actions.openActionCenter?.(),
        },
        { type: "separator" },
        { role: "reload", label: t(am.reload) },
        { type: "separator" },
        { role: "resetZoom", label: t(am.actualSize) },
        { role: "zoomIn", label: t(am.zoomIn) },
        { role: "zoomOut", label: t(am.zoomOut) },
        { type: "separator" },
        { role: "togglefullscreen", label: t(am.toggleFullScreen) },
      ],
    },
    {
      label: t(am.windowAndDevices),
      submenu: [
        {
          label: t(am.showMainWindow),
          click: () => actions.showMainWindow?.(),
        },
        { type: "separator" },
        { role: "minimize", label: t(am.minimize) },
        { role: "zoom", label: t(am.zoom) },
        { role: "close", label: t(am.close) },
        { type: "separator" },
        { role: "front", label: t(am.bringAllToFront) },
        { type: "separator" },
        ...deviceControlItems,
      ],
    },
    {
      role: "help",
      label: t(am.help),
      submenu: helpSubmenu,
    },
  ];
}

export interface AppMenuOptions {
  readonly platform?: NodeJS.Platform;
  readonly headless?: () => boolean;
  readonly setMenu: (template: MenuItemConstructorOptions[]) => void;
  readonly quit: () => void;
  readonly focusApp?: () => void;
  readonly sendDiagnostics?: () => void;
}

export class AppMenuModule implements Module {
  readonly name = "AppMenu";
  readonly dependsOn = ["Language", "Updater", "QuickNote", "Diagnostics"];
  readonly stopDependsOn = [
    "MobileCompanion",
    "HudIsland",
    "WindowManager",
    "GlobalShortcut",
    "PowerGuard",
    "Enrollment",
  ];
  readonly #options: AppMenuOptions;
  #ctx: ModuleContext | undefined;
  #lastUpdateSignature: string | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: AppMenuOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#lastUpdateSignature = undefined;
    const platform = this.#options.platform ?? process.platform;
    if (platform !== "darwin" || this.#options.headless?.()) return;
    const onUpdateChanged = (): void => {
      const update = this.#mergedUpdateState();
      if (trayUpdateSignature(update) === this.#lastUpdateSignature) return;
      this.#refresh(update);
    };
    this.#unsubscribe.push(
      ctx.bus.on("language.changed", () => this.#refresh()),
      ctx.bus.on("update.changed", onUpdateChanged),
      ctx.bus.on("bundle.update_changed", onUpdateChanged),
      ctx.bus.on("shortcuts.changed", () => this.#refresh()),
      ctx.bus.on("power.changed", () => this.#refresh()),
      ctx.bus.on("hud-island.changed", () => this.#refresh()),
      ctx.bus.on("computer.changed", () => this.#refresh()),
    );
    this.#refresh();
  }

  async stop(): Promise<void> {
    this.#lastUpdateSignature = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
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

  #showMainWindow(): void {
    this.#optional<WindowManagerModule>("WindowManager")?.show();
    this.#options.focusApp?.();
  }

  #navigate(targetPath: string): void {
    this.#showMainWindow();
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

  #openAbout(): void {
    this.#navigate("/settings/about");
  }

  #openEvolutionAtlas(): void {
    this.#navigate("/evolution");
  }

  #openOnboarding(): void {
    this.#options.focusApp?.();
    this.#ctx?.bus.emit("onboarding-lx.open", { mode: "revisit" });
  }

  #openSettings(): void {
    this.#navigate("/settings");
  }

  #openActionCenter(): void {
    this.#navigate(ACTION_CENTER_NAVIGATE_PATH);
  }

  #openNewHelper(): void {
    this.#navigate("/helpers/new");
  }

  #refresh(precomputedUpdate?: TrayUpdateState): void {
    const ctx = this.#ctx;
    if (!ctx) return;
    const update = precomputedUpdate ?? this.#mergedUpdateState();
    this.#lastUpdateSignature = trayUpdateSignature(update);
    const t = ctx.get<LanguageModule>("Language").t;
    const updater = ctx.get<UpdaterModule>("Updater");
    const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");
    const power = this.#optional<PowerGuardModule>("PowerGuard");
    const hudIsland = this.#optional<HudIslandModule>("HudIsland");
    const enrollment = this.#optional<EnrollmentModule>("Enrollment");
    const shortcutState =
      this.#optional<GlobalShortcutModule>("GlobalShortcut")?.state();
    const canSend = Boolean(
      diagnostics.uploadUrl() && this.#options.sendDiagnostics,
    );
    const template = buildMacAppMenuTemplate({
      update,
      t,
      enrolled: Boolean(ctx.config.get().computerId),
      preventSleep: power?.alwaysOn() ?? false,
      hudIslandVisible: hudIsland?.isEnabled() ?? false,
      hudIslandCustomPosition: hudIsland?.hasCustomPosition() ?? false,
      quickPanelAccelerator: shortcutState?.quickPanel
        ? shortcutState.quickPanel.enabled
          ? shortcutState.quickPanel.accelerator
          : null
        : DEFAULT_QUICK_PANEL_ACCELERATOR,
      quickNoteAccelerator: shortcutState
        ? shortcutState.enabled
          ? shortcutState.accelerator
          : null
        : DEFAULT_QUICK_NOTE_ACCELERATOR,
      actions: {
        openAbout: () => this.#openAbout(),
        openEvolutionAtlas: () => this.#openEvolutionAtlas(),
        openOnboarding: () => this.#openOnboarding(),
        openSettings: () => this.#openSettings(),
        openActionCenter: () => this.#openActionCenter(),
        newHelper: () => this.#openNewHelper(),
        showMainWindow: () => this.#showMainWindow(),
        checkForUpdates: () => {
          this.#showMainWindow();
          ctx.bus.emit("update.open_panel", {
            source: "app-menu",
            checkStarted: true,
          });
          const bundleUpdater =
            this.#optional<BundleUpdaterModule>("BundleUpdater");
          if (bundleUpdater?.shouldManageUpdates) {
            void Promise.resolve(bundleUpdater.shouldManageUpdates()).then(
              (managed) => {
                if (managed) {
                  void bundleUpdater.check();
                } else {
                  void updater.check();
                }
              },
            );
            return;
          }
          void updater.check();
          void bundleUpdater?.check();
        },
        installUpdate: () => {
          void installDesktopUpdate({
            updater,
            orchestrator: this.#optional<ReleaseOrchestratorModule>(
              "ReleaseOrchestrator",
            ),
            bundleUpdater: this.#optional<BundleUpdaterModule>("BundleUpdater"),
            userInitiated: true,
          });
        },
        installUpdateNow: () => {
          void installDesktopUpdate({
            updater,
            orchestrator: this.#optional<ReleaseOrchestratorModule>(
              "ReleaseOrchestrator",
            ),
            bundleUpdater: this.#optional<BundleUpdaterModule>("BundleUpdater"),
            force: true,
            userInitiated: true,
          });
        },
        cancelUpdateWait: () => {
          cancelWaitingDesktopUpdate({
            updater,
            orchestrator: this.#optional<ReleaseOrchestratorModule>(
              "ReleaseOrchestrator",
            ),
          });
        },
        quickAsk: () => ctx.get<QuickNoteModule>("QuickNote").show("ask"),
        newNote: () => ctx.get<QuickNoteModule>("QuickNote").show("note"),
        ...(enrollment
          ? {
              reconnect: () =>
                void enrollment.enroll().catch((error: unknown) =>
                  ctx.log.warn("app_menu.enroll_failed", {
                    error: String(error),
                  }),
                ),
            }
          : {}),
        ...(power
          ? {
              togglePreventSleep: () => power.setAlwaysOn(!power.alwaysOn()),
            }
          : {}),
        mobileCompanion: () =>
          this.#optional<MobileCompanionModule>("MobileCompanion")?.show(),
        ...(hudIsland
          ? {
              toggleHudIsland: () => hudIsland.toggle(),
              resetHudPosition: () => hudIsland.resetPosition(),
            }
          : {}),
        showLogs: () =>
          void diagnostics.openLogs().catch((error: unknown) =>
            ctx.log.warn("app_menu.diagnostics_failed", {
              error: String(error),
            }),
          ),
        saveDiagnostics: () =>
          void diagnostics.save().catch((error: unknown) =>
            ctx.log.warn("app_menu.diagnostics_failed", {
              error: String(error),
            }),
          ),
        ...(canSend && this.#options.sendDiagnostics
          ? { sendDiagnostics: this.#options.sendDiagnostics }
          : {}),
        quit: this.#options.quit,
      },
    });
    this.#options.setMenu(template);
  }
}
