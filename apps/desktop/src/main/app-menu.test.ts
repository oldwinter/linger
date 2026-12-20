import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { translator } from "../i18n/language.js";
import { AppMenuModule, buildMacAppMenuTemplate } from "./app-menu.js";
import { LanguageModule } from "./language.js";
import { EventBus } from "./modules.js";
import { stubModule, testHost } from "./test-support.js";
import { ACTION_CENTER_NAVIGATE_PATH } from "./tray-menu.js";
import type { UpdateState } from "./updater.js";

function submenuOf(
  template: readonly MenuItemConstructorOptions[],
  index: number,
): readonly MenuItemConstructorOptions[] {
  const submenu = template[index]?.submenu;
  return Array.isArray(submenu) ? submenu : [];
}

describe("buildMacAppMenuTemplate", () => {
  it("builds Apple HIG macOS menus (LingerX/File/Edit/View/Window & Devices/Help) without developer items or duplicate Evolution Atlas", () => {
    const actions = {
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      openAbout: vi.fn(),
      openEvolutionAtlas: vi.fn(),
      openOnboarding: vi.fn(),
      openSettings: vi.fn(),
      openActionCenter: vi.fn(),
      newHelper: vi.fn(),
      quickAsk: vi.fn(),
      showMainWindow: vi.fn(),
      newNote: vi.fn(),
      reconnect: vi.fn(),
      togglePreventSleep: vi.fn(),
      mobileCompanion: vi.fn(),
      toggleHudIsland: vi.fn(),
      resetHudPosition: vi.fn(),
      showLogs: vi.fn(),
      saveDiagnostics: vi.fn(),
      quit: vi.fn(),
    };
    const template = buildMacAppMenuTemplate({
      update: { kind: "idle" },
      actions,
      t: translator("en"),
      enrolled: true,
      preventSleep: true,
      hudIslandVisible: true,
      hudIslandCustomPosition: true,
    });

    expect(template.map((menu) => menu.label)).toEqual([
      "LingerX",
      "File",
      "Edit",
      "View",
      "Window & Devices",
      "Help",
    ]);

    const allLabels = template.flatMap((menu) =>
      Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.label) : [],
    );
    expect(allLabels).not.toContain("Toggle Developer Tools");
    expect(allLabels).not.toContain("Force Reload");
    expect(allLabels).not.toContain("Learn More");
    // Evolution Atlas appears exactly once across the entire menu bar (inside Help).
    expect(
      allLabels.filter((label) => label === "Evolution Atlas"),
    ).toHaveLength(1);

    // LingerX app menu keeps strictly Apple HIG items only.
    const appSubmenu = submenuOf(template, 0);
    expect(
      appSubmenu
        .filter((item) => item.type !== "separator")
        .map((item) => item.label),
    ).toEqual([
      "About LingerX",
      "Check for Updates…",
      "Settings…",
      "Services",
      "Hide LingerX",
      "Hide Others",
      "Show All",
      "Quit LingerX",
    ]);
    expect(
      appSubmenu.find((item) => item.label === "Evolution Atlas"),
    ).toBeUndefined();

    const aboutItem = appSubmenu.find((item) => item.label === "About LingerX");
    aboutItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.openAbout).toHaveBeenCalledOnce();

    const settingsItem = appSubmenu.find((item) => item.label === "Settings…");
    expect(settingsItem?.accelerator).toBe("CommandOrControl+,");
    settingsItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.openSettings).toHaveBeenCalledOnce();

    const checkItem = appSubmenu.find(
      (item) => item.label === "Check for Updates…",
    );
    checkItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.checkForUpdates).toHaveBeenCalledOnce();

    const quitItem = appSubmenu.find((item) => item.label === "Quit LingerX");
    expect(quitItem?.role).toBeUndefined();
    expect(quitItem?.accelerator).toBe("Command+Q");
    quitItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.quit).toHaveBeenCalledOnce();

    // File menu owns creation & quick capture entries.
    const fileSubmenu = submenuOf(template, 1);
    expect(fileSubmenu.map((item) => item.label)).toEqual([
      "New Helper…",
      "Quick Ask Another Me",
      "New Note",
    ]);
    fileSubmenu[0]?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.newHelper).toHaveBeenCalledOnce();
    fileSubmenu[1]?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.quickAsk).toHaveBeenCalledOnce();
    fileSubmenu[2]?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.newNote).toHaveBeenCalledOnce();

    // View menu (index 3).
    const viewSubmenu = submenuOf(template, 3);
    const actionCenterItem = viewSubmenu.find(
      (item) => item.label === "Action Center",
    );
    expect(actionCenterItem).toBeDefined();
    expect(actionCenterItem?.accelerator).toBeUndefined();
    actionCenterItem?.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(actions.openActionCenter).toHaveBeenCalledOnce();
    expect(viewSubmenu.map((item) => item.role)).toContain("reload");
    expect(viewSubmenu.map((item) => item.role)).toContain("resetZoom");
    expect(viewSubmenu.map((item) => item.role)).toContain("zoomIn");
    expect(viewSubmenu.map((item) => item.role)).toContain("zoomOut");
    expect(viewSubmenu.map((item) => item.role)).toContain("togglefullscreen");

    // Window & Devices menu (index 4).
    const windowSubmenu = submenuOf(template, 4);
    const showMain = windowSubmenu.find(
      (item) => item.label === "Show Main Window",
    );
    expect(showMain).toBeDefined();
    showMain?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.showMainWindow).toHaveBeenCalledOnce();

    const keepOnline = windowSubmenu.find(
      (item) => item.label === "Keep Online",
    );
    expect(keepOnline).toMatchObject({ type: "checkbox", checked: true });
    keepOnline?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.togglePreventSleep).toHaveBeenCalledOnce();

    const hudToggle = windowSubmenu.find(
      (item) => item.label === "Dynamic Island HUD",
    );
    expect(hudToggle).toMatchObject({ type: "checkbox", checked: true });
    hudToggle?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.toggleHudIsland).toHaveBeenCalledOnce();

    const companion = windowSubmenu.find(
      (item) => item.label === "Mobile Companion…",
    );
    expect(companion).toBeDefined();
    companion?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.mobileCompanion).toHaveBeenCalledOnce();

    // Help menu (index 5) holds the sole Evolution Atlas, Onboarding Guide, and diagnostics.
    const helpSubmenu = submenuOf(template, 5);
    expect(helpSubmenu.map((item) => item.label)).toEqual([
      "Evolution Atlas",
      "Onboarding Guide…",
      undefined,
      "Show Logs",
      "Save Diagnostics…",
    ]);
    helpSubmenu[0]?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.openEvolutionAtlas).toHaveBeenCalledOnce();
    helpSubmenu[1]?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.openOnboarding).toHaveBeenCalledOnce();
  });

  it("localizes every menu in zh-CN and switches update action when ready", () => {
    const actions = {
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      openEvolutionAtlas: vi.fn(),
      openOnboarding: vi.fn(),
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
      zhCN.appMenu.file,
      zhCN.appMenu.edit,
      zhCN.appMenu.view,
      zhCN.appMenu.windowAndDevices,
      zhCN.appMenu.help,
    ]);

    const allZhLabels = template.flatMap((menu) =>
      Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.label) : [],
    );
    expect(
      allZhLabels.filter((label) => label === zhCN.appMenu.evolutionAtlas),
    ).toHaveLength(1);

    const appSubmenu = submenuOf(template, 0);
    const restartItem = appSubmenu.find(
      (item) =>
        item.label === zhCN.tray.restartToUpdate.replace("{version}", "0.18.0"),
    );
    expect(restartItem).toBeDefined();
    restartItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.installUpdate).toHaveBeenCalledOnce();

    const viewSubmenu = submenuOf(template, 3);
    expect(
      viewSubmenu.find((item) => item.label === zhCN.appMenu.actionCenter),
    ).toBeDefined();

    const helpSubmenu = submenuOf(template, 5);
    expect(
      helpSubmenu.find((item) => item.label === zhCN.appMenu.evolutionAtlas),
    ).toBeDefined();
    expect(
      helpSubmenu.find((item) => item.label === zhCN.tray.gettingStarted),
    ).toBeDefined();
  });

  it("uses Check for Updates Again for phase: 'check' failures and Try Updating Again for download/install failures", () => {
    const actions = {
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      openAbout: vi.fn(),
      openEvolutionAtlas: vi.fn(),
      openSettings: vi.fn(),
      openActionCenter: vi.fn(),
      showMainWindow: vi.fn(),
      newNote: vi.fn(),
      mobileCompanion: vi.fn(),
      showLogs: vi.fn(),
      saveDiagnostics: vi.fn(),
      quit: vi.fn(),
    };

    const enCheckTemplate = buildMacAppMenuTemplate({
      update: {
        kind: "failed",
        phase: "check",
        error:
          "Error: Refusing direct update connection to restricted IP address",
      },
      actions,
      t: translator("en"),
    });
    const enCheckItem = submenuOf(enCheckTemplate, 0).find(
      (item) => item.label === "Check for Updates Again",
    );
    expect(enCheckItem).toBeDefined();
    expect(
      submenuOf(enCheckTemplate, 0).find(
        (item) => item.label === "Try Updating Again",
      ),
    ).toBeUndefined();
    enCheckItem?.click?.(undefined as never, undefined, undefined as never);
    expect(actions.checkForUpdates).toHaveBeenCalledOnce();

    const zhCheckTemplate = buildMacAppMenuTemplate({
      update: {
        kind: "failed",
        phase: "check",
        error: "network error",
      },
      actions,
      t: translator("zh-CN"),
    });
    expect(
      submenuOf(zhCheckTemplate, 0).find(
        (item) => item.label === zhCN.tray.checkForUpdatesAgain,
      ),
    ).toBeDefined();

    const downloadFailedTemplate = buildMacAppMenuTemplate({
      update: {
        kind: "failed",
        phase: "download",
        version: "0.8.0",
        error: "checksum mismatch",
      },
      actions,
      t: translator("en"),
    });
    expect(
      submenuOf(downloadFailedTemplate, 0).find(
        (item) => item.label === "Try Updating Again",
      ),
    ).toBeDefined();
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
      "File",
      "Edit",
      "View",
      "Window & Devices",
      "Help",
    ]);

    // Switching language rebuilds the menu in zh-CN.
    language.choose("zh-CN");
    expect(applied).toHaveLength(2);
    expect(applied[1]?.[1]?.label).toBe(zhCN.appMenu.file);
    expect(applied[1]?.[2]?.label).toBe(zhCN.appMenu.edit);
    expect(applied[1]?.[4]?.label).toBe(zhCN.appMenu.windowAndDevices);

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

  it("subscribes to bundle.update_changed, merges V2 update state, and routes V2 check & install actions", async () => {
    const applied: MenuItemConstructorOptions[][] = [];
    let shellState: UpdateState = { kind: "idle" };
    let bundleState:
      | { kind: "idle" }
      | {
          kind: "downloading";
          version: string;
          bytesDownloaded: number;
          bytesTotal: number;
          changedModules: readonly string[];
        }
      | { kind: "shell-required"; minShellVersion: string } = { kind: "idle" };
    let orchestratorState:
      | { kind: "idle" }
      | {
          kind: "ready";
          version: string;
          diff: {
            scope: "web" | "backend";
            action: "reload-web" | "restart-services";
          };
        } = { kind: "idle" };

    const shellCheck = vi.fn(async () => {});
    const shellInstall = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const bundleCheck = vi.fn(async () => {});
    const applyStaged = vi.fn(async () => true);
    const bus = new EventBus();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const menuModule = new AppMenuModule({
      platform: "darwin",
      setMenu: (template) => applied.push(template),
      quit: vi.fn(),
    });

    const host = testHost(
      [
        stubModule("Config"),
        language,
        {
          ...stubModule("Updater"),
          state: () => shellState,
          check: shellCheck,
          install: shellInstall,
          openDownloadPage,
        } as never,
        {
          ...stubModule("BundleUpdater"),
          state: () => bundleState,
          lastCheckSucceeded: () => true,
          check: bundleCheck,
        } as never,
        {
          ...stubModule("ReleaseOrchestrator"),
          state: () => orchestratorState,
          applyStaged,
        } as never,
        { ...stubModule("QuickNote"), show: vi.fn() } as never,
        { ...stubModule("MobileCompanion"), show: vi.fn() } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          openLogs: vi.fn(),
          save: vi.fn(),
        } as never,
        menuModule,
      ],
      {},
      bus,
    );

    await host.start();
    expect(applied).toHaveLength(1);

    // Clicking Check for Updates invokes both Shell Updater and V2 BundleUpdater.
    const checkItem = submenuOf(applied[0]!, 0).find(
      (item) => item.label === "Check for Updates…",
    );
    expect(checkItem).toBeDefined();
    checkItem?.click?.(undefined as never, undefined, undefined as never);
    expect(shellCheck).toHaveBeenCalledOnce();
    expect(bundleCheck).toHaveBeenCalledOnce();

    // V2 service download state updates via bundle.update_changed.
    bundleState = {
      kind: "downloading",
      version: "0.20.0",
      bytesDownloaded: 50,
      bytesTotal: 100,
      changedModules: ["web"],
    };
    bus.emit("bundle.update_changed", "downloading");
    expect(applied).toHaveLength(2);
    const downloadingItem = submenuOf(applied[1]!, 0).find(
      (item) => item.label === "Downloading Service Update…",
    );
    expect(downloadingItem).toBeDefined();
    expect(downloadingItem?.enabled).toBe(false);

    // V2 orchestrator ready state shows "Update Services" and routes to applyStaged().
    bundleState = { kind: "idle" };
    orchestratorState = {
      kind: "ready",
      version: "0.20.0",
      diff: { scope: "backend", action: "restart-services" },
    };
    bus.emit("bundle.update_changed", "staged");
    expect(applied).toHaveLength(3);
    const updateServicesItem = submenuOf(applied[2]!, 0).find(
      (item) => item.label === "Update Services",
    );
    expect(updateServicesItem).toBeDefined();
    updateServicesItem?.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(applyStaged).toHaveBeenCalledOnce();
    expect(shellInstall).not.toHaveBeenCalled();

    // V2 shell-required state shows Download and opens the Shell download page.
    orchestratorState = { kind: "idle" };
    bundleState = { kind: "shell-required", minShellVersion: "0.21.0" };
    bus.emit("bundle.update_changed", "shell-required");
    expect(applied).toHaveLength(4);
    const downloadItem = submenuOf(applied[3]!, 0).find(
      (item) => item.label === "Download LingerX 0.21.0…",
    );
    expect(downloadItem).toBeDefined();
    downloadItem?.click?.(undefined as never, undefined, undefined as never);
    expect(openDownloadPage).toHaveBeenCalledWith("0.21.0");

    // Stop unsubscribes bundle.update_changed as well.
    await host.stop("quit");
    shellState = { kind: "idle" };
    bus.emit("bundle.update_changed", "idle");
    expect(applied).toHaveLength(4);
  });

  it("rebuilds when shortcuts.changed fires so the Quick Note accelerator stays in sync", async () => {
    const applied: MenuItemConstructorOptions[][] = [];
    let shortcutState = {
      enabled: true,
      accelerator: "CommandOrControl+Alt+Shift+N",
      defaultAccelerator: "CommandOrControl+Alt+Shift+N",
      registered: true,
      conflict: false,
    };
    const bus = new EventBus();
    const host = testHost(
      [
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
        {
          ...stubModule("GlobalShortcut"),
          state: () => shortcutState,
        } as never,
        new AppMenuModule({
          platform: "darwin",
          setMenu: (template) => applied.push(template),
          quit: vi.fn(),
        }),
      ],
      {},
      bus,
    );

    await host.start();
    const firstQuickNote = submenuOf(applied[0]!, 1).find(
      (item) => item.label === "New Note",
    );
    expect(firstQuickNote?.accelerator).toBe("CommandOrControl+Alt+Shift+N");

    shortcutState = {
      ...shortcutState,
      accelerator: "CommandOrControl+Alt+K",
    };
    bus.emit("shortcuts.changed");
    const updatedQuickNote = submenuOf(applied[1]!, 1).find(
      (item) => item.label === "New Note",
    );
    expect(updatedQuickNote?.accelerator).toBe("CommandOrControl+Alt+K");

    shortcutState = { ...shortcutState, enabled: false };
    bus.emit("shortcuts.changed");
    const disabledQuickNote = submenuOf(applied[2]!, 1).find(
      (item) => item.label === "New Note",
    );
    expect(disabledQuickNote?.accelerator).toBeUndefined();

    await host.stop("quit");
  });

  it("shows the main window and routes Settings and Action Center through WindowManager.navigate", async () => {
    const applied: MenuItemConstructorOptions[][] = [];
    const show = vi.fn();
    const navigate = vi.fn();
    const focusApp = vi.fn();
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
      {
        ...stubModule("WindowManager"),
        show,
        navigate,
      } as never,
      new AppMenuModule({
        platform: "darwin",
        setMenu: (template) => applied.push(template),
        focusApp,
        quit: vi.fn(),
      }),
    ]);

    await host.start();
    const settingsItem = submenuOf(applied[0]!, 0).find(
      (item) => item.label === "Settings…",
    );
    settingsItem?.click?.(undefined as never, undefined, undefined as never);
    expect(show).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenLastCalledWith("/settings");

    const actionCenterItem = submenuOf(applied[0]!, 3).find(
      (item) => item.label === "Action Center",
    );
    actionCenterItem?.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(show).toHaveBeenCalledTimes(2);
    expect(focusApp).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith(ACTION_CENTER_NAVIGATE_PATH);

    const onboardingOpened = vi.fn();
    host.ctx.bus.on("onboarding-lx.open", onboardingOpened);
    const onboardingItem = submenuOf(applied[0]!, 5).find(
      (item) => item.label === "Onboarding Guide…",
    );
    expect(onboardingItem).toBeDefined();
    onboardingItem?.click?.(undefined as never, undefined, undefined as never);
    expect(focusApp).toHaveBeenCalledTimes(3);
    expect(onboardingOpened).toHaveBeenCalledWith({ mode: "revisit" });

    await host.stop("quit");
  });

  it("exposes Stop Tasks & Update Now and Cancel Waiting while waiting for tasks", () => {
    const installUpdateNow = vi.fn();
    const cancelUpdateWait = vi.fn();
    const template = buildMacAppMenuTemplate({
      update: { kind: "waiting", version: "0.3.4" },
      actions: {
        checkForUpdates: vi.fn(),
        installUpdate: vi.fn(),
        installUpdateNow,
        cancelUpdateWait,
        newNote: vi.fn(),
        mobileCompanion: vi.fn(),
        showLogs: vi.fn(),
        saveDiagnostics: vi.fn(),
        quit: vi.fn(),
      },
      t: translator("en"),
    });
    const appSubmenu = submenuOf(template, 0);
    const waitingItem = appSubmenu.find(
      (item) => item.label === "Updating to 0.3.4 When Tasks Finish",
    );
    expect(waitingItem?.enabled).toBe(false);

    const forceItem = appSubmenu.find(
      (item) => item.label === "Stop Tasks & Update Now (0.3.4)",
    );
    expect(forceItem).toBeDefined();
    forceItem?.click?.(undefined as never, undefined, undefined as never);
    expect(installUpdateNow).toHaveBeenCalledOnce();

    const cancelItem = appSubmenu.find(
      (item) => item.label === "Cancel Waiting",
    );
    expect(cancelItem).toBeDefined();
    cancelItem?.click?.(undefined as never, undefined, undefined as never);
    expect(cancelUpdateWait).toHaveBeenCalledOnce();
  });

  it("skips rebuilding macOS application menu across repeated bundle downloading progress events", async () => {
    const setMenu = vi.fn();
    let bundleState:
      | { readonly kind: "idle" }
      | {
          readonly kind: "downloading";
          readonly version: string;
          readonly changedModules: readonly ("web" | "backend")[];
          readonly bytesDownloaded: number;
          readonly bytesTotal: number;
        }
      | {
          readonly kind: "staged";
          readonly version: string;
          readonly changedModules: readonly ("web" | "backend")[];
        } = { kind: "idle" };
    const bus = new EventBus();
    const menuModule = new AppMenuModule({
      platform: "darwin",
      setMenu,
      quit: vi.fn(),
    });
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
          check: vi.fn(),
          install: vi.fn(),
        } as never,
        {
          ...stubModule("BundleUpdater"),
          state: () => bundleState,
          lastCheckSucceeded: () => true,
        } as never,
        { ...stubModule("QuickNote"), show: vi.fn() } as never,
        { ...stubModule("MobileCompanion"), show: vi.fn() } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          openLogs: vi.fn(),
          save: vi.fn(),
        } as never,
        menuModule,
      ],
      {},
      bus,
    );

    await host.start();
    setMenu.mockClear();

    for (let i = 0; i < 500; i += 1) {
      bundleState = {
        kind: "downloading",
        version: "0.2.40",
        changedModules: ["web"],
        bytesDownloaded: (i + 1) * 16_384,
        bytesTotal: 500 * 16_384,
      };
      bus.emit("bundle.update_changed", "downloading");
    }
    expect(setMenu).toHaveBeenCalledTimes(1);

    // Changing kind/label triggers a rebuild again.
    bundleState = {
      kind: "staged",
      version: "0.2.40",
      changedModules: ["web"],
    };
    bus.emit("bundle.update_changed", "staged");
    expect(setMenu).toHaveBeenCalledTimes(2);

    await host.stop("quit");
  });

  it("rebuilds the macOS app menu only once across 500 downloading shell progress updates", async () => {
    const setMenu = vi.fn();
    let shellState:
      | { readonly kind: "idle" }
      | {
          readonly kind: "downloading";
          readonly version: string;
          readonly progress: {
            readonly bytesDownloaded: number;
            readonly bytesTotal: number;
            readonly bytesPerSecond: number;
          };
        }
      | { readonly kind: "ready"; readonly version: string } = { kind: "idle" };
    const bus = new EventBus();
    const menuModule = new AppMenuModule({
      platform: "darwin",
      setMenu,
      quit: vi.fn(),
    });
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        {
          ...stubModule("Updater"),
          state: () => shellState,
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
        menuModule,
      ],
      {},
      bus,
    );

    await host.start();
    setMenu.mockClear();

    for (let i = 0; i < 500; i += 1) {
      shellState = {
        kind: "downloading",
        version: "0.3.6",
        progress: {
          bytesDownloaded: (i + 1) * 16_384,
          bytesTotal: 500 * 16_384,
          bytesPerSecond: 65_536,
        },
      };
      bus.emit("update.changed", "downloading");
    }
    expect(setMenu).toHaveBeenCalledTimes(1);

    shellState = { kind: "ready", version: "0.3.6" };
    bus.emit("update.changed", "ready");
    expect(setMenu).toHaveBeenCalledTimes(2);

    await host.stop("quit");
  });

  it("exposes Desktop HUD Island toggle and Reset HUD Position items in macOS app menu and syncs on hud-island.changed", async () => {
    const applied: MenuItemConstructorOptions[][] = [];
    let hudEnabled = false;
    let hudCustomPos = false;
    const toggle = vi.fn(() => {
      hudEnabled = !hudEnabled;
      bus.emit("hud-island.changed");
    });
    const resetPosition = vi.fn(() => {
      hudCustomPos = false;
      bus.emit("hud-island.changed");
    });

    const bus = new EventBus();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const host = testHost(
      [
        stubModule("Config"),
        language,
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
          check: vi.fn(),
          install: vi.fn(),
        } as never,
        { ...stubModule("QuickNote"), show: vi.fn() } as never,
        { ...stubModule("MobileCompanion"), show: vi.fn() } as never,
        {
          ...stubModule("HudIsland"),
          isEnabled: () => hudEnabled,
          hasCustomPosition: () => hudCustomPos,
          toggle,
          resetPosition,
        } as never,
        {
          ...stubModule("Diagnostics"),
          uploadUrl: () => undefined,
          openLogs: vi.fn(),
          save: vi.fn(),
        } as never,
        new AppMenuModule({
          platform: "darwin",
          setMenu: (template) => applied.push(template),
          quit: vi.fn(),
        }),
      ],
      {},
      bus,
    );

    await host.start();

    // Initially hidden: toggle checkbox is unchecked and reset item is omitted
    // inside Window & Devices (index 4).
    const windowDevices0 = submenuOf(applied[0]!, 4);
    const hudToggle0 = windowDevices0.find(
      (item) => item.label === "Dynamic Island HUD",
    );
    expect(hudToggle0?.type).toBe("checkbox");
    expect(hudToggle0?.checked).toBe(false);
    expect(
      windowDevices0.find((item) => item.label === "Reset HUD to Top Center"),
    ).toBeUndefined();

    // Toggling from the macOS app menu restores HUD and exposes Reset HUD Position.
    hudToggle0?.click?.(undefined as never, undefined, undefined as never);
    expect(toggle).toHaveBeenCalledOnce();
    const windowDevices1 = submenuOf(applied[applied.length - 1]!, 4);
    const hudToggle1 = windowDevices1.find(
      (item) => item.label === "Dynamic Island HUD",
    );
    expect(hudToggle1?.checked).toBe(true);
    const resetItem1 = windowDevices1.find(
      (item) => item.label === "Reset HUD to Top Center",
    );
    expect(resetItem1).toBeDefined();
    resetItem1?.click?.(undefined as never, undefined, undefined as never);
    expect(resetPosition).toHaveBeenCalledOnce();

    // Switching to zh-CN localizes both HUD items cleanly.
    language.choose("zh-CN");
    const windowDevicesZh = submenuOf(applied[applied.length - 1]!, 4);
    expect(
      windowDevicesZh.find((item) => item.label === zhCN.tray.hudIsland),
    ).toBeDefined();
    expect(
      windowDevicesZh.find((item) => item.label === zhCN.tray.resetHudPosition),
    ).toBeDefined();

    await host.stop("quit");
  });

  it("raises the main window and emits update.open_panel when Check for Updates is clicked from macOS App Menu", async () => {
    const applied: MenuItemConstructorOptions[][] = [];
    const show = vi.fn();
    const focusApp = vi.fn();
    const check = vi.fn(async () => {});
    const openedPanels: unknown[] = [];
    const bus = new EventBus();
    bus.on("update.open_panel", (payload) => openedPanels.push(payload));

    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        {
          ...stubModule("Updater"),
          state: () => ({ kind: "idle" }),
          check,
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
        {
          ...stubModule("WindowManager"),
          show,
        } as never,
        new AppMenuModule({
          platform: "darwin",
          setMenu: (template) => applied.push(template),
          focusApp,
          quit: vi.fn(),
        }),
      ],
      {},
      bus,
    );

    await host.start();
    const checkItem = submenuOf(applied[0]!, 0).find(
      (item) => item.label === "Check for Updates…",
    );
    expect(checkItem).toBeDefined();
    checkItem?.click?.(undefined as never, undefined, undefined as never);

    expect(show).toHaveBeenCalledOnce();
    expect(focusApp).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(openedPanels).toEqual([{ source: "app-menu", checkStarted: true }]);

    await host.stop("quit");
  });
});
