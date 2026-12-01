import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { translator } from "../i18n/language.js";
import { AppMenuModule, buildMacAppMenuTemplate } from "./app-menu.js";
import { LanguageModule } from "./language.js";
import { EventBus } from "./modules.js";
import { stubModule, testHost } from "./test-support.js";
import type { UpdateState } from "./updater.js";

function submenuOf(
  template: readonly MenuItemConstructorOptions[],
  index: number,
): readonly MenuItemConstructorOptions[] {
  const submenu = template[index]?.submenu;
  return Array.isArray(submenu) ? submenu : [];
}

describe("buildMacAppMenuTemplate", () => {
  it("builds localized macOS menus without Electron developer items and routes Quit through quitGuard", () => {
    const actions = {
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      newNote: vi.fn(),
      mobileCompanion: vi.fn(),
      showLogs: vi.fn(),
      saveDiagnostics: vi.fn(),
      quit: vi.fn(),
    };
    const template = buildMacAppMenuTemplate({
      update: { kind: "idle" },
      actions,
      t: translator("en"),
    });

    expect(template.map((menu) => menu.label)).toEqual([
      "LingerX",
      "Edit",
      "Window",
      "Help",
    ]);

    const allLabels = template.flatMap((menu) =>
      Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.label) : [],
    );
    expect(allLabels).not.toContain("Toggle Developer Tools");
    expect(allLabels).not.toContain("Force Reload");
    expect(allLabels).not.toContain("Learn More");

    const appSubmenu = submenuOf(template, 0);
    const checkItem = appSubmenu.find(
      (item) => item.label === "Check for Updates…",
    );
    expect(checkItem).toBeDefined();
    checkItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.checkForUpdates).toHaveBeenCalledOnce();

    const quitItem = appSubmenu.find((item) => item.label === "Quit LingerX");
    expect(quitItem?.role).toBeUndefined();
    expect(quitItem?.accelerator).toBe("Command+Q");
    quitItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.quit).toHaveBeenCalledOnce();

    const helpSubmenu = submenuOf(template, 3);
    expect(helpSubmenu.map((item) => item.label)).toEqual([
      "Show Logs",
      "Save Diagnostics…",
    ]);
  });

  it("localizes every menu in zh-CN and switches update action when ready", () => {
    const actions = {
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      newNote: vi.fn(),
      mobileCompanion: vi.fn(),
      showLogs: vi.fn(),
      saveDiagnostics: vi.fn(),
      quit: vi.fn(),
    };
    const template = buildMacAppMenuTemplate({
      update: { kind: "ready", version: "0.18.0" },
      actions,
      t: translator("zh-CN"),
    });

    expect(template.map((menu) => menu.label)).toEqual([
      "LingerX",
      zhCN.appMenu.edit,
      zhCN.appMenu.window,
      zhCN.appMenu.help,
    ]);

    const appSubmenu = submenuOf(template, 0);
    const restartItem = appSubmenu.find(
      (item) =>
        item.label === zhCN.tray.restartToUpdate.replace("{version}", "0.18.0"),
    );
    expect(restartItem).toBeDefined();
    restartItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.installUpdate).toHaveBeenCalledOnce();
  });
});

describe("AppMenuModule", () => {
  it("installs on darwin and rebuilds on language.changed and update.changed", async () => {
    const applied: MenuItemConstructorOptions[][] = [];
    let updateState: UpdateState = { kind: "idle" };
    const check = vi.fn(async () => {});
    const install = vi.fn(async () => {});
    const showQuickNote = vi.fn();
    const showCompanion = vi.fn();
    const openLogs = vi.fn(async () => {});
    const saveDiagnostics = vi.fn(async () => "/tmp/diag.zip");
    const quit = vi.fn();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const bus = new EventBus();
    const menuModule = new AppMenuModule({
      platform: "darwin",
      setMenu: (template) => applied.push(template),
      quit,
    });

    const host = testHost(
      [
        stubModule("Config"),
        language,
        {
          ...stubModule("Updater"),
          state: () => updateState,
          check,
          install,
        } as never,
        { ...stubModule("QuickNote"), show: showQuickNote } as never,
        { ...stubModule("MobileCompanion"), show: showCompanion } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          openLogs,
          save: saveDiagnostics,
        } as never,
        menuModule,
      ],
      {},
      bus,
    );

    await host.start();
    expect(applied).toHaveLength(1);
    expect(applied[0]?.map((m) => m.label)).toEqual([
      "LingerX",
      "Edit",
      "Window",
      "Help",
    ]);

    // Switching language rebuilds the menu in zh-CN.
    language.choose("zh-CN");
    expect(applied).toHaveLength(2);
    expect(applied[1]?.[1]?.label).toBe(zhCN.appMenu.edit);

    // Update readiness rebuilds the menu with Restart to Update.
    updateState = { kind: "ready", version: "0.19.0" };
    bus.emit("update.changed", "ready");
    expect(applied).toHaveLength(3);
    const appSubmenu = submenuOf(applied[2]!, 0);
    const restart = appSubmenu.find(
      (item) =>
        item.label === zhCN.tray.restartToUpdate.replace("{version}", "0.19.0"),
    );
    expect(restart).toBeDefined();
    restart?.click?.(undefined as never, undefined, undefined as never);
    expect(install).toHaveBeenCalledOnce();

    // Stop unsubscribes listeners.
    await host.stop("quit");
    bus.emit("update.changed", "idle");
    expect(applied).toHaveLength(3);
  });

  it("does not install a macOS menu on non-darwin platforms", async () => {
    const setMenu = vi.fn();
    const host = testHost([
      stubModule("Config"),
      new LanguageModule({ systemLanguages: () => ["en-US"] }),
      {
        ...stubModule("Updater"),
        state: () => ({ kind: "idle" }),
        check: vi.fn(),
        install: vi.fn(),
      } as never,
      { ...stubModule("QuickNote"), show: vi.fn() } as never,
      { ...stubModule("MobileCompanion"), show: vi.fn() } as never,
      {
        ...stubModule("Diagnostics"),
        uploadUrl: () => undefined,
        openLogs: vi.fn(),
        save: vi.fn(),
      } as never,
      new AppMenuModule({
        platform: "linux",
        setMenu,
        quit: vi.fn(),
      }),
    ]);

    await host.start();
    expect(setMenu).not.toHaveBeenCalled();
    await host.stop("quit");
  });
});
