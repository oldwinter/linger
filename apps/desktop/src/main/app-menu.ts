import type { MenuItemConstructorOptions } from "electron";

import type { Translate } from "../i18n/language.js";
import { appMenuMessages as am } from "./app-menu.messages.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import type { LanguageModule } from "./language.js";
import type { MobileCompanionModule } from "./mobile-companion.js";
import type { Module, ModuleContext } from "./modules.js";
import type { QuickNoteModule } from "./quick-note.js";
import { trayMessages as tm } from "./tray.messages.js";
import type { UpdateState, UpdaterModule } from "./updater.js";

export interface AppMenuActions {
  readonly checkForUpdates: () => void;
  readonly installUpdate: () => void;
  readonly newNote: () => void;
  readonly mobileCompanion: () => void;
  readonly showLogs: () => void;
  readonly saveDiagnostics: () => void;
  readonly sendDiagnostics?: () => void;
  readonly quit: () => void;
}

export interface MacAppMenuOptions {
  readonly appName?: string;
  readonly update: UpdateState;
  readonly actions: AppMenuActions;
  readonly t: Translate;
}

function updateMenuItem(
  update: UpdateState,
  actions: AppMenuActions,
  t: Translate,
): MenuItemConstructorOptions {
  switch (update.kind) {
    case "ready":
      return {
        label: t(tm.restartToUpdate, { version: update.version }),
        click: () => actions.installUpdate(),
      };
    case "available":
      return {
        label: t(tm.download, { version: update.version }),
        click: () => actions.installUpdate(),
      };
    case "downloading":
      return {
        label: t(tm.downloading, { version: update.version }),
        enabled: false,
      };
    case "waiting":
      return {
        label: t(tm.waiting, { version: update.version }),
        enabled: false,
      };
    case "checking":
      return {
        label: t(tm.checkingForUpdates),
        enabled: false,
      };
    case "installing":
      return {
        label: t(tm.restartToUpdate, { version: update.version }),
        enabled: false,
      };
    case "failed":
      return {
        label: t(tm.tryUpdatingAgain),
        click: () => actions.checkForUpdates(),
      };
    case "idle":
      return {
        label: t(tm.checkForUpdates),
        click: () => actions.checkForUpdates(),
      };
  }
}

// Builds a localized native macOS Application Menu with LingerX actions and
// standard Edit/Window/Help menus, omitting Electron's default developer menu.
export function buildMacAppMenuTemplate({
  appName = "LingerX",
  update,
  actions,
  t,
}: MacAppMenuOptions): MenuItemConstructorOptions[] {
  const helpSubmenu: MenuItemConstructorOptions[] = [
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
        { role: "about", label: t(am.about) },
        { type: "separator" },
        updateMenuItem(update, actions, t),
        { type: "separator" },
        {
          label: t(tm.newNote),
          accelerator: "CommandOrControl+Shift+N",
          click: () => actions.newNote(),
        },
        {
          label: t(tm.mobileCompanion),
          click: () => actions.mobileCompanion(),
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
      label: t(am.window),
      submenu: [
        { role: "minimize", label: t(am.minimize) },
        { role: "zoom", label: t(am.zoom) },
        { role: "close", label: t(am.close) },
        { type: "separator" },
        { role: "front", label: t(am.bringAllToFront) },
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
  readonly sendDiagnostics?: () => void;
}

export class AppMenuModule implements Module {
  readonly name = "AppMenu";
  readonly dependsOn = [
    "Language",
    "Updater",
    "QuickNote",
    "MobileCompanion",
    "Diagnostics",
  ];
  readonly #options: AppMenuOptions;
  #ctx: ModuleContext | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: AppMenuOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const platform = this.#options.platform ?? process.platform;
    if (platform !== "darwin" || this.#options.headless?.()) return;
    this.#unsubscribe.push(
      ctx.bus.on("language.changed", () => this.#refresh()),
      ctx.bus.on("update.changed", () => this.#refresh()),
    );
    this.#refresh();
  }

  async stop(): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
  }

  #refresh(): void {
    const ctx = this.#ctx;
    if (!ctx) return;
    const t = ctx.get<LanguageModule>("Language").t;
    const updater = ctx.get<UpdaterModule>("Updater");
    const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");
    const canSend = Boolean(
      diagnostics.uploadUrl() && this.#options.sendDiagnostics,
    );
    const template = buildMacAppMenuTemplate({
      update: updater.state(),
      t,
      actions: {
        checkForUpdates: () => void updater.check(),
        installUpdate: () => void updater.install(),
        newNote: () => ctx.get<QuickNoteModule>("QuickNote").show(),
        mobileCompanion: () =>
          ctx.get<MobileCompanionModule>("MobileCompanion").show(),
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
