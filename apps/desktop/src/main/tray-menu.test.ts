import { describe, expect, it } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { translator } from "../i18n/language.js";
import { trayMenu, updateNotice, type TrayMenuState } from "./tray-menu.js";
import type { AnnouncedUpdate } from "./updater.js";

const en = translator("en");
const menu = (state: TrayMenuState) => trayMenu(state, en);
const notice = (update: AnnouncedUpdate) => updateNotice(update, en);

describe("trayMenu", () => {
  it("leads with the status, offers running tasks shortcut when busy, and ends with quit", () => {
    const items = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: true,
      enrolled: true,
    });
    expect(items[0]).toEqual({ kind: "label", label: "Running 2 Tasks" });
    expect(items[1]).toEqual({
      kind: "action",
      action: "open-action-center-running",
      label: "View Running Tasks (2)…",
    });
    expect(items).toContainEqual({
      kind: "action",
      action: "toggle-prevent-sleep",
      label: "Keep Awake While Idle",
      checked: true,
    });
    const actions = items.flatMap((i) => (i.kind === "action" ? i.action : []));
    expect(actions).toEqual([
      "open-action-center-running",
      "open",
      "quick-panel",
      "quick-note",
      "enroll",
      "toggle-prevent-sleep",
      "mobile-companion",
      "toggle-hud-island",
      "show-logs",
      "save-diagnostics",
      "quit",
    ]);
  });

  it("offers Action Center next to New Note when enrolled and idle, and omits it before setup completes", () => {
    const idleItems = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    const open = idleItems.findIndex(
      (item) => item.kind === "action" && item.action === "open",
    );
    expect(idleItems[open + 1]).toEqual({
      kind: "action",
      action: "quick-panel",
      label: "Quick Ask Another Me",
    });
    expect(idleItems[open + 2]).toEqual({
      kind: "action",
      action: "quick-note",
      label: "New Note",
    });
    expect(idleItems[open + 3]).toEqual({
      kind: "action",
      action: "open-action-center",
      label: "Action Center…",
    });
    expect(
      idleItems.filter(
        (item) =>
          item.kind === "action" && item.action === "open-action-center",
      ),
    ).toHaveLength(1);

    const setupItems = menu({
      status: { tone: "setup", label: "Not Connected", running: 0 },
      preventSleep: false,
      enrolled: false,
    });
    expect(
      setupItems.some(
        (item) =>
          item.kind === "action" && item.action === "open-action-center",
      ),
    ).toBe(false);
  });

  it("offers Send Diagnostics only while a receiver is set up", () => {
    const actions = (canSendDiagnostics: boolean) =>
      menu({
        status: { tone: "error", label: "Offline", running: 0 },
        preventSleep: false,
        enrolled: true,
        canSendDiagnostics,
      }).flatMap((i) => (i.kind === "action" ? i.action : []));
    expect(actions(false)).not.toContain("send-diagnostics");
    expect(actions(true)).toEqual(
      expect.arrayContaining(["save-diagnostics", "send-diagnostics"]),
    );
  });

  it("connects an unenrolled computer and reconnects an enrolled one", () => {
    const label = (enrolled: boolean) =>
      menu({
        status: { tone: "setup", label: "Not Connected", running: 0 },
        preventSleep: false,
        enrolled,
      }).find((i) => i.kind === "action" && i.action === "enroll");
    expect(label(false)).toMatchObject({ label: "Connect This Computer…" });
    expect(label(true)).toMatchObject({ label: "Reconnect This Computer" });
  });

  it("offers a downloaded update and says when it waits for tasks", () => {
    const items = (waiting: boolean) =>
      menu({
        status: { tone: "busy", label: "Running 1 Task", running: 1 },
        preventSleep: false,
        enrolled: true,
        update: { kind: waiting ? "waiting" : "ready", version: "0.17.0" },
      }).slice(0, 3);
    expect(items(false)[1]).toEqual({
      kind: "action",
      action: "open-action-center-running",
      label: "View Running Task (1)…",
    });
    expect(items(false)[2]).toEqual({
      kind: "action",
      action: "install-update",
      label: "Restart to Update (0.17.0)",
    });
    expect(items(true)[2]).toEqual({
      kind: "label",
      label: "Waiting for Idle to Auto-Update (0.17.0)",
    });
  });

  it("shows a download in progress", () => {
    const items = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "downloading", version: "0.17.0" },
    });
    expect(items[1]).toEqual({
      kind: "label",
      label: "Downloading Update 0.17.0…",
    });
  });

  it("says why an update failed and offers to try again", () => {
    const items = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "failed", error: `Couldn't unpack ${"x".repeat(200)}` },
    });
    expect(items[1]).toMatchObject({ kind: "label" });
    const label = (items[1] as { label: string }).label;
    expect(label.startsWith("Update Failed: Couldn't unpack")).toBe(true);
    expect(label.length).toBe("Update Failed: ".length + 80);
    expect(items[2]).toEqual({
      kind: "action",
      action: "check-update",
      label: "Try Updating Again",
    });
  });

  it("offers Check for Updates while idle, shows Checking while checking, and omits update items when updater state is absent", () => {
    const idleItems = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "idle" },
    });
    expect(idleItems[1]).toEqual({
      kind: "action",
      action: "check-update",
      label: "Check for Updates…",
    });

    const checkingItems = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "checking" },
    });
    expect(checkingItems[1]).toEqual({
      kind: "label",
      label: "Checking for Updates…",
    });

    const absentItems = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    expect(absentItems[1]).toEqual({ kind: "separator" });
  });

  it("links a release this installation cannot apply itself", () => {
    const item = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: {
        kind: "available",
        version: "0.17.0",
        url: "https://github.com/oldwinter/linger/releases/tag/v0.17.0",
      },
    })[1];
    expect(item).toEqual({
      kind: "action",
      action: "install-update",
      label: "Download LingerX 0.17.0…",
    });
  });

  it("shows a Computer Use submenu with Stop Using <App> and Stop All when 2+ apps are active", () => {
    const notes = {
      bundleId: "com.apple.Notes",
      appName: "Notes",
      pid: 101,
      windowIds: [42],
    };
    const safari = {
      bundleId: "com.apple.Safari",
      appName: "Safari",
      pid: 202,
      windowIds: [77, 78],
    };

    const single = menu({
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      preventSleep: false,
      enrolled: true,
      computerUseApps: [notes],
    });
    expect(single[2]).toEqual({
      kind: "submenu",
      label: "Computer Use",
      icon: "computer-use",
      items: [
        {
          kind: "action",
          action: "stop-computer-use-app",
          label: "Stop Using Notes",
          app: notes,
        },
      ],
    });

    const multi = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: false,
      enrolled: true,
      computerUseApps: [notes, safari],
    });
    expect(multi[2]).toEqual({
      kind: "submenu",
      label: "Computer Use",
      icon: "computer-use",
      items: [
        {
          kind: "action",
          action: "stop-computer-use-app",
          label: "Stop Using Notes",
          app: notes,
        },
        {
          kind: "action",
          action: "stop-computer-use-app",
          label: "Stop Using Safari",
          app: safari,
        },
        { kind: "separator" },
        {
          kind: "action",
          action: "stop-all-computer-use",
          label: "Stop All Computer Use",
        },
      ],
    });
  });

  it("offers Dynamic Island HUD toggle and 1-click Reset HUD to Top Center when visible or repositioned", () => {
    const hidden = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      hudIslandVisible: false,
      hudIslandCustomPosition: false,
    });
    expect(hidden).toContainEqual({
      kind: "action",
      action: "toggle-hud-island",
      label: "Dynamic Island HUD",
      checked: false,
    });
    expect(
      hidden.some(
        (i) => i.kind === "action" && i.action === "reset-hud-island-position",
      ),
    ).toBe(false);

    const visible = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      hudIslandVisible: true,
      hudIslandCustomPosition: true,
    });
    expect(visible).toContainEqual({
      kind: "action",
      action: "toggle-hud-island",
      label: "Dynamic Island HUD",
      checked: true,
    });
    expect(visible).toContainEqual({
      kind: "action",
      action: "reset-hud-island-position",
      label: "Reset HUD to Top Center",
    });

    const zh = translator("zh-CN");
    const visibleZh = trayMenu(
      {
        status: { tone: "online", label: zhCN.status.idle, running: 0 },
        preventSleep: false,
        enrolled: true,
        hudIslandVisible: true,
      },
      zh,
    );
    expect(visibleZh).toContainEqual({
      kind: "action",
      action: "toggle-hud-island",
      label: zhCN.tray.hudIsland,
      checked: true,
    });
    expect(visibleZh).toContainEqual({
      kind: "action",
      action: "reset-hud-island-position",
      label: zhCN.tray.resetHudPosition,
    });
  });
});

describe("updateNotice", () => {
  it("names what clicking it does", () => {
    expect(notice({ kind: "ready", version: "0.17.0" })).toEqual({
      title: "Update ready",
      body: "LingerX 0.17.0 is downloaded. Click to restart LingerX and update.",
    });
    expect(
      notice({ kind: "available", version: "0.17.0", url: "https://x" }),
    ).toEqual({
      title: "Update available",
      body: "LingerX 0.17.0 is available. Click to open its download page.",
    });
  });
});

describe("the tray in Chinese", () => {
  it("labels the menu and the notifications from the catalog", () => {
    const zh = translator("zh-CN");
    const items = trayMenu(
      {
        status: { tone: "online", label: zhCN.status.idle, running: 0 },
        preventSleep: false,
        enrolled: true,
        update: { kind: "ready", version: "0.17.0" },
      },
      zh,
    );
    expect(items).toContainEqual({
      kind: "action",
      action: "quick-note",
      label: zhCN.tray.newNote,
    });
    expect(items).toContainEqual({
      kind: "action",
      action: "open-action-center",
      label: zhCN.tray.actionCenter,
    });
    expect(items).toContainEqual({
      kind: "action",
      action: "toggle-prevent-sleep",
      label: zhCN.tray.preventSleep,
      checked: false,
    });
    expect(items).toContainEqual({
      kind: "action",
      action: "quit",
      label: zhCN.tray.quit,
    });
    expect(items).toContainEqual({
      kind: "action",
      action: "install-update",
      label: zhCN.tray.restartToUpdate.replace("{version}", "0.17.0"),
    });
    expect(updateNotice({ kind: "ready", version: "0.17.0" }, zh)).toEqual({
      title: zhCN.tray.readyTitle,
      body: zhCN.tray.ready.replace("{version}", "0.17.0"),
    });

    const busyZh = trayMenu(
      {
        status: {
          tone: "busy",
          label: zhCN.status.running.other.replace("{count}", "2"),
          running: 2,
        },
        preventSleep: false,
        enrolled: true,
      },
      zh,
    );
    expect(busyZh[1]).toEqual({
      kind: "action",
      action: "open-action-center-running",
      label: zhCN.tray.viewRunningTasks.other.replace("{count}", "2"),
    });

    const idleZh = trayMenu(
      {
        status: { tone: "online", label: zhCN.status.idle, running: 0 },
        preventSleep: false,
        enrolled: true,
        update: { kind: "idle" },
      },
      zh,
    );
    expect(idleZh).toContainEqual({
      kind: "action",
      action: "check-update",
      label: zhCN.tray.checkForUpdates,
    });
  });

  it("distinguishes service updates (web/backend) from client major updates (shell) in EN and zh-CN", () => {
    const zh = translator("zh-CN");
    for (const scope of ["web", "backend"] as const) {
      expect(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "ready", version: "0.1.10-v2test.1", scope },
        })[1],
      ).toEqual({
        kind: "action",
        action: "install-update",
        label: "Update Services",
      });
      expect(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "downloading", version: "0.1.10-v2test.1", scope },
        })[1],
      ).toEqual({
        kind: "label",
        label: "Downloading Service Update…",
      });
      expect(
        menu({
          status: { tone: "busy", label: "Running 1 Task", running: 1 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "waiting", version: "0.1.10-v2test.1", scope },
        })[2],
      ).toEqual({
        kind: "label",
        label: "Waiting for Idle to Auto-Update Services",
      });
      expect(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "installing", version: "0.1.10-v2test.1", scope },
        })[1],
      ).toEqual({
        kind: "label",
        label: "Updating Services…",
      });
      expect(
        trayMenu(
          {
            status: { tone: "online", label: zhCN.status.idle, running: 0 },
            preventSleep: false,
            enrolled: true,
            update: { kind: "ready", version: "0.1.10-v2test.1", scope },
          },
          zh,
        )[1],
      ).toEqual({
        kind: "action",
        action: "install-update",
        label: zhCN.tray.updateServices,
      });
    }

    // Shell major updates keep Restart to Update wording.
    expect(
      menu({
        status: { tone: "online", label: "Online", running: 0 },
        preventSleep: false,
        enrolled: true,
        update: { kind: "ready", version: "0.2.0", scope: "shell" },
      })[1],
    ).toEqual({
      kind: "action",
      action: "install-update",
      label: "Restart to Update (0.2.0)",
    });

    // Waiting state offers both immediate force-install and cancel-wait actions.
    const waitingShell = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "waiting", version: "0.3.4" },
    });
    expect(waitingShell.slice(2, 5)).toEqual([
      { kind: "label", label: "Waiting for Idle to Auto-Update (0.3.4)" },
      {
        kind: "action",
        action: "install-update-now",
        label: "Stop Tasks & Update Now (0.3.4)",
      },
      {
        kind: "action",
        action: "cancel-update-wait",
        label: "Cancel Waiting",
      },
    ]);

    const waitingService = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "waiting", version: "0.3.4", scope: "backend" },
    });
    expect(waitingService.slice(2, 5)).toEqual([
      { kind: "label", label: "Waiting for Idle to Auto-Update Services" },
      {
        kind: "action",
        action: "install-update-now",
        label: "Stop Tasks & Update Services Now",
      },
      {
        kind: "action",
        action: "cancel-update-wait",
        label: "Cancel Waiting",
      },
    ]);

    // When auto-install-when-idle is explicitly disabled, waiting copy reflects manual queue.
    const manualWaitingShell = menu({
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      preventSleep: false,
      enrolled: true,
      autoInstallUpdatesWhenIdle: false,
      update: { kind: "waiting", version: "0.3.4" },
    });
    expect(manualWaitingShell[2]).toEqual({
      kind: "label",
      label: "Updating to 0.3.4 When Tasks Finish",
    });

    const zhAutoWaiting = trayMenu(
      {
        status: { tone: "busy", label: "Running 1 Task", running: 1 },
        preventSleep: false,
        enrolled: true,
        update: { kind: "waiting", version: "0.3.4" },
      },
      zh,
    );
    expect(zhAutoWaiting[2]).toEqual({
      kind: "label",
      label: zhCN.tray.autoWaiting.replace("{version}", "0.3.4"),
    });
  });

  it("shows deferred background engine status and drain/cancel/force actions across phases", () => {
    const zh = translator("zh-CN");

    const pendingItems = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: false,
      enrolled: true,
      deferredUpgrade: {
        phase: "pending",
        mode: "natural_idle",
        runningVersion: "0.16.19",
        targetVersion: "0.16.20",
        activeOperations: 2,
        activeModelInvokes: 0,
        pendingComponents: ["backend", "daemon"],
      },
    });
    expect(pendingItems).toContainEqual({
      kind: "label",
      label: "Engine 0.16.20 Ready (2 Active Tasks)",
    });
    expect(pendingItems).toContainEqual({
      kind: "action",
      action: "drain-background-engine",
      label: "Drain & Switch Engine After Current Tasks",
    });
    expect(pendingItems).toContainEqual({
      kind: "action",
      action: "force-switch-background-engine",
      label: "Stop Tasks & Switch Engine Now…",
    });

    const drainingItems = menu({
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      preventSleep: false,
      enrolled: true,
      deferredUpgrade: {
        phase: "pending",
        mode: "draining",
        runningVersion: "0.16.19",
        targetVersion: "0.16.20",
        activeOperations: 1,
        activeModelInvokes: 0,
        pendingComponents: ["daemon"],
      },
    });
    expect(drainingItems).toContainEqual({
      kind: "label",
      label: "Draining to Switch Engine (0.16.20)…",
    });
    expect(drainingItems).toContainEqual({
      kind: "action",
      action: "cancel-background-engine-drain",
      label: "Keep Allowing New Tasks Until Idle",
    });

    const switchingItems = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      deferredUpgrade: {
        phase: "switching",
        mode: "natural_idle",
        targetVersion: "0.16.20",
        activeOperations: 0,
        activeModelInvokes: 0,
        pendingComponents: ["daemon"],
      },
    });
    expect(switchingItems).toContainEqual({
      kind: "label",
      label: "Switching Background Engine (0.16.20)…",
    });
    expect(
      switchingItems.some(
        (i) =>
          i.kind === "action" && i.action === "force-switch-background-engine",
      ),
    ).toBe(false);

    const failedItems = trayMenu(
      {
        status: { tone: "online", label: zhCN.status.idle, running: 0 },
        preventSleep: false,
        enrolled: true,
        deferredUpgrade: {
          phase: "failed",
          mode: "natural_idle",
          targetVersion: "0.16.20",
          activeOperations: 0,
          activeModelInvokes: 0,
          pendingComponents: ["daemon"],
          error: "switch failed",
        },
      },
      zh,
    );
    expect(failedItems).toContainEqual({
      kind: "label",
      label: zhCN.tray.deferredEngineFailed,
    });
    expect(failedItems).toContainEqual({
      kind: "action",
      action: "drain-background-engine",
      label: zhCN.tray.deferredEngineDrainAction,
    });
  });
});
