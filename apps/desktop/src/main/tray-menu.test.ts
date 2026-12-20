import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { DEFAULT_WORLD_RADIO_STATE } from "../shared/world-radio.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { translator } from "../i18n/language.js";
import {
  summarizeLocalModelCheckup,
  type LiveTrayActivitySnapshot,
} from "./pocket-handoff.js";
import {
  FALLBACK_TRAY_MENU_SF_SYMBOL,
  TRAY_MENU_SF_SYMBOLS,
  trayMenu,
  trayTitle,
  trayToolTip,
  updateNotice,
  type TrayMenuIconName,
  type TrayMenuItem,
  type TrayMenuState,
} from "./tray-menu.js";
import type { AnnouncedUpdate } from "./updater.js";

const en = translator("en");
const zh = translator("zh-CN");
const menu = (state: TrayMenuState) =>
  trayMenu({ platform: "darwin", ...state }, en);
const notice = (update: AnnouncedUpdate) => updateNotice(update, en);

const flattenItems = (items: readonly TrayMenuItem[]): TrayMenuItem[] =>
  items.flatMap((item) =>
    item.kind === "submenu" ? [item, ...flattenItems(item.items)] : [item],
  );

const findSubmenu = (
  items: readonly TrayMenuItem[],
  label: string,
): Extract<TrayMenuItem, { readonly kind: "submenu" }> | undefined =>
  items.find(
    (item): item is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
      item.kind === "submenu" && item.label === label,
  );

const baseActivity = (
  overrides: Partial<LiveTrayActivitySnapshot> = {},
): LiveTrayActivitySnapshot => ({
  needsYouCount: 0,
  runningCount: 0,
  waitingWorkItemsCount: 0,
  needsYouItems: [],
  runningItems: [],
  terminals: [],
  herdrAvailable: false,
  networkPrivacy: {
    available: false,
    localOnly: true,
    pendingApprovals: 0,
    offDeviceBytes: 0,
  },
  ...overrides,
});

describe("trayTitle & trayToolTip", () => {
  it("formats dual counts on macOS menu bar cleanly across all count combinations", () => {
    const online = {
      tone: "online" as const,
      label: "Online · Idle",
      running: 0,
    };
    expect(trayTitle({ status: online })).toBe("");
    expect(
      trayTitle({
        status: online,
        activity: baseActivity({ needsYouCount: 3, runningCount: 14 }),
      }),
    ).toBe("3 · 14");
    expect(
      trayTitle({
        status: online,
        activity: baseActivity({ needsYouCount: 3, runningCount: 0 }),
      }),
    ).toBe("• 3");
    expect(
      trayTitle({
        status: online,
        activity: baseActivity({ needsYouCount: 0, runningCount: 14 }),
      }),
    ).toBe("14");
    expect(
      trayTitle({
        status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      }),
    ).toBe("2");
    // Offline / error / setup never leak stale numbers into the menu bar.
    expect(
      trayTitle({
        status: {
          tone: "offline",
          label: "Offline · Reconnecting",
          running: 0,
        },
        activity: baseActivity({ needsYouCount: 5, runningCount: 8 }),
      }),
    ).toBe("");
  });

  it("formats accurate tooltips for dual counts, Computer Use, and zh-CN", () => {
    const online = {
      tone: "online" as const,
      label: "Online · Idle",
      running: 0,
    };
    expect(
      trayToolTip(
        {
          status: online,
          activity: baseActivity({ needsYouCount: 3, runningCount: 14 }),
        },
        en,
      ),
    ).toBe("LingerX · 3 need you · 14 running");
    expect(
      trayToolTip(
        {
          status: online,
          activity: baseActivity({ needsYouCount: 3, runningCount: 14 }),
        },
        zh,
      ),
    ).toBe(
      zhCN.tray.tooltipNeedsYouAndRunning
        .replace("{needsYou}", "3")
        .replace("{running}", "14"),
    );
    expect(
      trayToolTip(
        {
          status: online,
          activity: baseActivity({ needsYouCount: 1, runningCount: 0 }),
        },
        en,
      ),
    ).toBe("LingerX · 1 item needs you");
    expect(
      trayToolTip(
        {
          status: online,
          activity: baseActivity({ needsYouCount: 0, runningCount: 4 }),
        },
        en,
      ),
    ).toBe("LingerX · 4 tasks running");
    expect(
      trayToolTip(
        {
          status: online,
          computerUseApps: [
            {
              bundleId: "com.apple.Safari",
              appName: "Safari",
              pid: 1,
              windowIds: [],
            },
          ],
        },
        en,
      ),
    ).toBe("LingerX · Controlling Safari…");
  });
});

describe("trayMenu (Plan 2 Raycast layout)", () => {
  it("groups live status, capture, desktop synergy, app & updates, diagnostics, and quit", () => {
    const items = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: true,
      enrolled: true,
      appVersion: "0.16.20",
      quickPanelAccelerator: "CommandOrControl+Alt+Space",
      quickNoteAccelerator: "CommandOrControl+Alt+Shift+N",
      update: { kind: "idle" },
      interfaceMode: "expert",
      activity: baseActivity({
        needsYouCount: 2,
        runningCount: 5,
        anotherMeName: "Linger",
        networkPrivacy: {
          available: true,
          localOnly: true,
          pendingApprovals: 0,
          offDeviceBytes: 0,
        },
      }),
    });

    expect(items[0]).toEqual({
      kind: "label",
      label: "Online · 2 Need You · 5 Running",
    });

    const needsYouSub = findSubmenu(items, "Needs You");
    expect(needsYouSub?.badge).toEqual({ type: "alerts", count: 2 });
    expect(needsYouSub?.icon).toBe("needs-you");

    const runningSub = findSubmenu(items, "Running Tasks");
    expect(runningSub?.badge).toEqual({ type: "none", content: "5" });
    expect(runningSub?.icon).toBe("running");

    // Top-level action order (Plan 2 efficiency flat layout).
    const topLevelLabels = items
      .filter((i) => i.kind !== "separator")
      .map((i) => i.label);
    expect(topLevelLabels).toEqual([
      "Online · 2 Need You · 5 Running",
      "Needs You",
      "Running Tasks",
      "Open LingerX",
      "Quick Ask Linger",
      "New Note",
      "Privacy & Network",
      "Memory & Tasks",
      "Air-Gapped Mode",
      "Devices & Tools",
      "About LingerX",
      "Evolution Atlas",
      "Check for Updates…",
      "Settings…",
      "Onboarding Guide…",
      "Logs & Diagnostics",
      "Quit LingerX",
    ]);

    // Raycast-style icons & right-aligned accelerators.
    const quickAsk = items.find(
      (i) => i.kind === "action" && i.action === "quick-panel",
    );
    expect(quickAsk).toMatchObject({
      label: "Quick Ask Linger",
      icon: "quick-ask",
      accelerator: "CommandOrControl+Alt+Space",
    });
    const newNote = items.find(
      (i) => i.kind === "action" && i.action === "quick-note",
    );
    expect(newNote).toMatchObject({
      label: "New Note",
      icon: "quick-note",
      accelerator: "CommandOrControl+Alt+Shift+N",
    });
    const openItem = items.find(
      (i) => i.kind === "action" && i.action === "open",
    );
    expect(openItem).toMatchObject({
      icon: "open-app",
      label: "Open LingerX",
    });

    const aboutItem = items.find(
      (i) => i.kind === "action" && i.action === "open-about",
    );
    expect(aboutItem).toMatchObject({
      icon: "about",
      sublabel: "v0.16.20",
    });
    const settingsItem = items.find(
      (i) => i.kind === "action" && i.action === "open-settings",
    );
    expect(settingsItem).toMatchObject({
      icon: "settings",
      accelerator: "CommandOrControl+,",
    });
    const quitItem = items.at(-1);
    expect(quitItem).toEqual({
      kind: "action",
      action: "quit",
      icon: "quit",
      label: "Quit LingerX",
      accelerator: "Command+Q",
    });

    // Devices & Tools submenu holds secondary toggles & interface mode radio pair.
    const devicesSub = findSubmenu(items, "Devices & Tools");
    expect(devicesSub).toBeDefined();
    expect(devicesSub!.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "pair-phone", label: "Pair Phone…" }),
        expect.objectContaining({
          action: "open-terminal-workspace",
          label: "Terminal Workspace",
        }),
      ]),
    );
    expect(devicesSub!.items).toContainEqual({
      kind: "action",
      action: "toggle-prevent-sleep",
      icon: "keep-online",
      label: "Keep Online",
      checked: true,
    });
    expect(devicesSub!.items).toContainEqual({
      kind: "action",
      action: "quick-dispatch",
      icon: "quick-dispatch",
      label: "Quick Dispatch to Linger",
    });
    expect(devicesSub!.items).toContainEqual({
      kind: "action",
      action: "set-interface-mode",
      icon: "interface-simple",
      label: "Simple Mode",
      radio: true,
      checked: false,
      interfaceMode: "simple",
    });
    expect(devicesSub!.items).toContainEqual({
      kind: "action",
      action: "set-interface-mode",
      icon: "interface-expert",
      label: "Expert Mode",
      radio: true,
      checked: true,
      interfaceMode: "expert",
    });
  });

  it("falls back to clean Quick Ask / Quick Dispatch copy when anotherMeName is absent or legacy placeholder", () => {
    for (const candidate of [undefined, "", "Another Me"]) {
      const items = menu({
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        activity: baseActivity(
          candidate !== undefined ? { anotherMeName: candidate } : {},
        ),
      });
      const all = flattenItems(items);
      const quickAsk = all.find(
        (i): i is Extract<TrayMenuItem, { readonly kind: "action" }> =>
          i.kind === "action" && i.action === "quick-panel",
      );
      const quickDispatch = all.find(
        (i): i is Extract<TrayMenuItem, { readonly kind: "action" }> =>
          i.kind === "action" && i.action === "quick-dispatch",
      );
      expect(quickAsk?.label).toBe("Quick Ask");
      expect(quickDispatch?.label).toBe("Quick Dispatch");
    }
  });

  it("shows Live Center single entry when idle and enrolled, and omits it before setup completes", () => {
    const idleItems = menu({
      status: { tone: "online", label: "Online · Idle", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    expect(idleItems[1]).toEqual({
      kind: "action",
      action: "open-action-center",
      icon: "live-center",
      label: "Live Center…",
      accelerator: "CommandOrControl+.",
    });

    const setupItems = menu({
      status: { tone: "setup", label: "Not Connected", running: 0 },
      preventSleep: false,
      enrolled: false,
    });
    expect(
      flattenItems(setupItems).some(
        (i) => i.kind === "action" && i.action === "open-action-center",
      ),
    ).toBe(false);
    // Connection action is elevated to Group 1 when unenrolled or offline.
    expect(setupItems[1]).toEqual({
      kind: "action",
      action: "enroll",
      icon: "reconnect",
      label: "Connect This Computer…",
    });
    // Not duplicated inside Devices & Tools when already elevated.
    const devicesSub = findSubmenu(setupItems, "Devices & Tools");
    expect(
      devicesSub?.items.some(
        (i) => i.kind === "action" && i.action === "enroll",
      ),
    ).toBe(false);
  });

  it("elevates Reconnect This Computer into Group 1 on error/offline and tucks it into Devices & Tools when healthy", () => {
    const offlineItems = menu({
      status: { tone: "offline", label: "Offline · Reconnecting", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    expect(offlineItems[1]).toEqual({
      kind: "action",
      action: "enroll",
      icon: "reconnect",
      label: "Reconnect This Computer",
    });

    const onlineItems = menu({
      status: { tone: "online", label: "Online · Idle", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    expect(
      onlineItems.some((i) => i.kind === "action" && i.action === "enroll"),
    ).toBe(false);
    const devicesSub = findSubmenu(onlineItems, "Devices & Tools");
    expect(devicesSub?.items).toContainEqual({
      kind: "action",
      action: "enroll",
      icon: "reconnect",
      label: "Reconnect This Computer",
    });
  });

  it("populates Needs You, Running Tasks, and Terminal Workspace submenus with sanitized jump items and non-macOS count labels", () => {
    const now = Date.parse("2026-12-13T08:00:00Z");
    const activity = baseActivity({
      needsYouCount: 3,
      runningCount: 2,
      needsYouItems: [
        {
          id: "decision:d1",
          kind: "decision",
          decisionId: "d1",
          roomId: "room-ops",
          title:
            "Approve very long deployment command sk-1234567890abcdef across production cluster",
          requesterName: "Ops",
          roomName: "Control",
          riskTier: "high",
        },
        {
          id: "terminal:t1",
          kind: "terminal",
          title: "codex",
          machine: "Mac mini",
          isRemote: true,
          terminal: { computerId: "cmp-2", address: "t1" },
        },
        {
          id: "tracking:tr1",
          kind: "tracking",
          title: "Ship tray menu redesign",
          overdue: true,
        },
      ],
      runningItems: [
        {
          id: "task:tk1",
          kind: "task",
          title: "Audit sidebar metrics",
          assigneeName: "Linger",
          startedAt: "2026-12-13T07:26:00Z",
          status: "running",
          roomId: "room-linger",
        },
        {
          id: "room:r2",
          kind: "room",
          title: "Architecture",
          roomId: "room-arch",
        },
      ],
      terminals: [
        {
          id: "t1",
          label: "codex",
          status: "blocked",
          machine: "Mac mini",
          isRemote: true,
          computerId: "cmp-2",
          address: "t1",
        },
        {
          id: "t2",
          label: "claude",
          status: "working",
          isRemote: false,
          computerId: "cmp-1",
          address: "t2",
        },
      ],
      networkPrivacy: {
        available: true,
        localOnly: false,
        pendingApprovals: 2,
        offDeviceBytes: 1024,
      },
    });

    const macItems = trayMenu(
      {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        platform: "darwin",
        now,
        pinnedCardCount: 2,
        activity,
      },
      en,
    );

    const needsSub = findSubmenu(macItems, "Needs You");
    expect(needsSub?.items[0]).toMatchObject({
      kind: "action",
      action: "open-room",
      roomId: "room-ops",
      sublabel: "Ops · Control · High risk",
    });
    const firstNeedsYou = needsSub?.items[0];
    expect(firstNeedsYou?.kind).toBe("action");
    if (firstNeedsYou?.kind === "action") {
      expect(firstNeedsYou.label.length).toBeLessThanOrEqual(40);
      expect(firstNeedsYou.label).not.toContain("sk-1234567890abcdef");
    }
    expect(needsSub?.items[1]).toMatchObject({
      kind: "action",
      action: "open-terminal",
      terminal: { computerId: "cmp-2", address: "t1" },
      sublabel: "Mac mini · Waiting for input",
    });
    expect(needsSub?.items[2]).toMatchObject({
      kind: "action",
      action: "open-action-center-needs-you",
      sublabel: "Overdue",
    });

    const runSub = findSubmenu(macItems, "Running Tasks");
    expect(runSub?.items[0]).toMatchObject({
      kind: "action",
      action: "open-room",
      roomId: "room-linger",
      sublabel: "Linger · 34m",
    });

    const termSub = findSubmenu(macItems, "Terminal Workspace");
    expect(termSub?.badge).toEqual({ type: "alerts", count: 1 });
    expect(termSub?.items[0]).toMatchObject({
      kind: "action",
      action: "open-terminal",
      terminal: { computerId: "cmp-2", address: "t1" },
    });

    const privacyItem = macItems.find(
      (i) => i.kind === "action" && i.action === "open-network-activity",
    );
    expect(privacyItem).toMatchObject({
      icon: "privacy-alert",
      badge: { type: "alerts", count: 2 },
    });

    const devicesSub = findSubmenu(macItems, "Devices & Tools");
    expect(devicesSub?.items).toContainEqual({
      kind: "action",
      action: "close-all-pinned-cards",
      icon: "close-all",
      label: "Close All Pinned Cards (2)",
    });
    expect(devicesSub?.items).toContainEqual({
      kind: "label",
      label: "Open window to switch mode",
    });

    // Non-macOS includes counts directly in labels and omits macOS badges.
    const winItems = trayMenu(
      {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        platform: "win32",
        now,
        activity,
      },
      en,
    );
    expect(findSubmenu(winItems, "Needs You (3)")?.badge).toBeUndefined();
    expect(findSubmenu(winItems, "Running Tasks (2)")?.badge).toBeUndefined();
    expect(
      findSubmenu(winItems, "Terminal Workspace (2)")?.badge,
    ).toBeUndefined();
    const winPrivacy = winItems.find(
      (i): i is Extract<TrayMenuItem, { readonly kind: "action" }> =>
        i.kind === "action" && i.action === "open-network-activity",
    );
    expect(winPrivacy?.label).toBe("Privacy & Network · 2 Approvals Pending");
  });

  it("warns to leave the lid open without unchecking idle protection", () => {
    expect(
      flattenItems(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: true,
          enrolled: true,
          closedLid: "failed",
        }),
      ),
    ).toContainEqual({
      kind: "action",
      action: "toggle-prevent-sleep",
      icon: "keep-online",
      checked: true,
      label: "Keep Online (Leave Lid Open)",
    });
  });

  it("offers Send Diagnostics only while a receiver is set up", () => {
    const actions = (canSendDiagnostics: boolean) =>
      flattenItems(
        menu({
          status: { tone: "error", label: "Offline", running: 0 },
          preventSleep: false,
          enrolled: true,
          canSendDiagnostics,
        }),
      ).flatMap((i) => (i.kind === "action" ? i.action : []));
    expect(actions(false)).not.toContain("send-diagnostics");
    expect(actions(true)).toEqual(
      expect.arrayContaining([
        "show-logs",
        "copy-recent-logs",
        "save-diagnostics",
        "send-diagnostics",
      ]),
    );
  });

  it("preserves all 7 update states and autoInstallUpdatesWhenIdle copy in Group 4", () => {
    const findUpdateSlice = (items: readonly TrayMenuItem[]) => {
      const atlasIdx = items.findIndex(
        (i) => i.kind === "action" && i.action === "open-evolution-atlas",
      );
      const settingsIdx = items.findIndex(
        (i) => i.kind === "action" && i.action === "open-settings",
      );
      return items.slice(atlasIdx + 1, settingsIdx);
    };

    expect(
      findUpdateSlice(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "idle" },
        }),
      ),
    ).toEqual([
      {
        kind: "action",
        action: "check-update",
        icon: "update",
        label: "Check for Updates…",
      },
    ]);

    expect(
      findUpdateSlice(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "checking" },
        }),
      ),
    ).toEqual([{ kind: "label", label: "Checking for Updates…" }]);

    expect(
      findUpdateSlice(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
        }),
      ),
    ).toEqual([]);

    expect(
      findUpdateSlice(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: { kind: "downloading", version: "0.17.0" },
        }),
      ),
    ).toEqual([{ kind: "label", label: "Downloading Update 0.17.0…" }]);

    expect(
      findUpdateSlice(
        menu({
          status: { tone: "online", label: "Online", running: 0 },
          preventSleep: false,
          enrolled: true,
          update: {
            kind: "available",
            version: "0.17.0",
            url: "https://github.com/oldwinter/linger/releases/tag/v0.17.0",
          },
        }),
      ),
    ).toEqual([
      {
        kind: "action",
        action: "install-update",
        icon: "update",
        label: "Download LingerX 0.17.0…",
      },
    ]);

    const failedSlice = findUpdateSlice(
      menu({
        status: { tone: "online", label: "Online", running: 0 },
        preventSleep: false,
        enrolled: true,
        update: { kind: "failed", error: `Couldn't unpack ${"x".repeat(200)}` },
      }),
    );
    expect(failedSlice[0]).toMatchObject({ kind: "label" });
    expect((failedSlice[0] as { label: string }).label.length).toBe(
      "Update Failed: ".length + 80,
    );
    expect(failedSlice[1]).toEqual({
      kind: "action",
      action: "check-update",
      icon: "update",
      label: "Try Updating Again",
    });

    const waitingShell = findUpdateSlice(
      menu({
        status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
        preventSleep: false,
        enrolled: true,
        update: { kind: "waiting", version: "0.3.4" },
      }),
    );
    expect(waitingShell).toEqual([
      { kind: "label", label: "Waiting for Idle to Auto-Update (0.3.4)" },
      {
        kind: "action",
        action: "install-update-now",
        icon: "update",
        label: "Stop Tasks & Update Now (0.3.4)",
      },
      {
        kind: "action",
        action: "cancel-update-wait",
        icon: "cancel",
        label: "Cancel Waiting",
      },
    ]);

    const manualWaitingShell = findUpdateSlice(
      menu({
        status: { tone: "busy", label: "Running 1 Task", running: 1 },
        preventSleep: false,
        enrolled: true,
        autoInstallUpdatesWhenIdle: false,
        update: { kind: "waiting", version: "0.3.4" },
      }),
    );
    expect(manualWaitingShell[0]).toEqual({
      kind: "label",
      label: "Updating to 0.3.4 When Tasks Finish",
    });

    for (const scope of ["web", "backend"] as const) {
      expect(
        findUpdateSlice(
          menu({
            status: { tone: "online", label: "Online", running: 0 },
            preventSleep: false,
            enrolled: true,
            update: { kind: "ready", version: "0.1.10-v2test.1", scope },
          }),
        ),
      ).toEqual([
        {
          kind: "action",
          action: "install-update",
          icon: "update",
          label: "Update Services",
        },
      ]);
      expect(
        findUpdateSlice(
          menu({
            status: { tone: "online", label: "Online", running: 0 },
            preventSleep: false,
            enrolled: true,
            update: { kind: "installing", version: "0.1.10-v2test.1", scope },
          }),
        ),
      ).toEqual([{ kind: "label", label: "Updating Services…" }]);
    }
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
    expect(findSubmenu(single, "Computer Use")).toEqual({
      kind: "submenu",
      label: "Computer Use",
      icon: "computer-use",
      items: [
        {
          kind: "action",
          action: "stop-computer-use-app",
          icon: "stop",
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
    expect(findSubmenu(multi, "Computer Use")).toEqual({
      kind: "submenu",
      label: "Computer Use",
      icon: "computer-use",
      items: [
        {
          kind: "action",
          action: "stop-computer-use-app",
          icon: "stop",
          label: "Stop Using Notes",
          app: notes,
        },
        {
          kind: "action",
          action: "stop-computer-use-app",
          icon: "stop",
          label: "Stop Using Safari",
          app: safari,
        },
        { kind: "separator" },
        {
          kind: "action",
          action: "stop-all-computer-use",
          icon: "stop-all",
          label: "Stop All Computer Use",
        },
      ],
    });
  });

  it("offers Dynamic Island HUD toggle and Reset HUD inside Devices & Tools when visible or repositioned", () => {
    const hidden = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      hudIslandVisible: false,
      hudIslandCustomPosition: false,
    });
    expect(findSubmenu(hidden, "Devices & Tools")?.items).toContainEqual({
      kind: "action",
      action: "toggle-hud-island",
      icon: "hud-island",
      label: "Dynamic Island HUD",
      checked: false,
    });
    expect(
      flattenItems(hidden).some(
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
    expect(findSubmenu(visible, "Devices & Tools")?.items).toContainEqual({
      kind: "action",
      action: "toggle-hud-island",
      icon: "hud-island",
      label: "Dynamic Island HUD",
      checked: true,
    });
    expect(findSubmenu(visible, "Devices & Tools")?.items).toContainEqual({
      kind: "action",
      action: "reset-hud-island-position",
      icon: "reset-position",
      label: "Reset HUD to Top Center",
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
  it("labels all menu sections and notifications from the zh-CN catalog", () => {
    const items = trayMenu(
      {
        platform: "darwin",
        status: { tone: "online", label: zhCN.status.idle, running: 0 },
        preventSleep: false,
        enrolled: true,
        hudIslandVisible: true,
        interfaceMode: "simple",
        update: { kind: "ready", version: "0.17.0" },
        activity: baseActivity({
          needsYouCount: 2,
          runningCount: 3,
          anotherMeName: "Linger",
        }),
      },
      zh,
    );
    const all = flattenItems(items);
    expect(items[0]).toEqual({
      kind: "label",
      label: zhCN.tray.statusActiveBoth
        .replace("{needsYou}", "2")
        .replace("{running}", "3"),
    });
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "action",
        action: "quick-panel",
        label: zhCN.tray.quickAskNamed.replace("{name}", "Linger"),
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "action",
        action: "quick-note",
        label: zhCN.tray.newNote,
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "action",
        action: "copy-recent-logs",
        label: zhCN.tray.copyRecentLogs,
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "action",
        action: "open-about",
        label: zhCN.tray.about,
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "action",
        action: "open-settings",
        label: zhCN.tray.settings,
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "action",
        action: "install-update",
        label: zhCN.tray.restartToUpdate.replace("{version}", "0.17.0"),
      }),
    );
    expect(all).toContainEqual({
      kind: "action",
      action: "set-interface-mode",
      icon: "interface-simple",
      label: zhCN.tray.interfaceModeSimple,
      radio: true,
      checked: true,
      interfaceMode: "simple",
    });
    expect(updateNotice({ kind: "ready", version: "0.17.0" }, zh)).toEqual({
      title: zhCN.tray.readyTitle,
      body: zhCN.tray.ready.replace("{version}", "0.17.0"),
    });
  });

  it("renders Group 3 local model checkup dynamically without ever polluting trayTitle dual counts", () => {
    const online = {
      tone: "online" as const,
      label: "Online · Idle",
      running: 0,
    };

    // 1. Healthy / collecting / none -> item is completely absent from Group 3.
    for (const severity of ["none", "collecting", "healthy"] as const) {
      const items = menu({
        status: online,
        preventSleep: false,
        enrolled: true,
        activity: baseActivity({
          localModelCheckup: {
            severity,
            actionableCount: 0,
            regressedCount: 0,
          },
        }),
      });
      expect(
        items.find(
          (i) => i.kind === "action" && i.action === "open-local-model-checkup",
        ),
      ).toBeUndefined();
    }

    // 2. Advisory -> appears in Group 3 with NO macOS alert badge; trayTitle stays empty.
    const advisoryActivity = baseActivity({
      needsYouCount: 0,
      runningCount: 0,
      localModelCheckup: {
        severity: "advisory",
        actionableCount: 2,
        regressedCount: 0,
        computerId: "cmp-mac-1",
      },
    });
    expect(trayTitle({ status: online, activity: advisoryActivity })).toBe("");
    const macAdvisory = menu({
      status: online,
      preventSleep: false,
      enrolled: true,
      activity: advisoryActivity,
    });
    const advisoryItem = macAdvisory.find(
      (i) => i.kind === "action" && i.action === "open-local-model-checkup",
    );
    expect(advisoryItem).toEqual({
      kind: "action",
      action: "open-local-model-checkup",
      icon: "local-model-checkup",
      label: "Local Model Checkup",
      sublabel: "2 tuning suggestions ready",
      computerId: "cmp-mac-1",
    });
    expect(
      advisoryItem && "badge" in advisoryItem ? advisoryItem.badge : undefined,
    ).toBeUndefined();

    // 3. Critical & Regressed -> carry macOS alerts badge locally, still ZERO impact on trayTitle!
    const criticalActivity = baseActivity({
      needsYouCount: 1,
      runningCount: 3,
      localModelCheckup: {
        severity: "critical",
        actionableCount: 2,
        regressedCount: 0,
        computerId: "cmp-mac-1",
      },
    });
    expect(trayTitle({ status: online, activity: criticalActivity })).toBe(
      "1 · 3",
    );
    const macCritical = menu({
      status: online,
      preventSleep: false,
      enrolled: true,
      activity: criticalActivity,
    });
    expect(
      macCritical.find(
        (i) => i.kind === "action" && i.action === "open-local-model-checkup",
      ),
    ).toMatchObject({
      icon: "local-model-checkup-alert",
      badge: { type: "alerts", count: 2 },
      sublabel: "Local inference bottleneck detected",
    });

    const regressedActivity = baseActivity({
      needsYouCount: 0,
      runningCount: 2,
      localModelCheckup: {
        severity: "regressed",
        actionableCount: 1,
        regressedCount: 1,
        computerId: "cmp-mac-2",
      },
    });
    expect(trayTitle({ status: online, activity: regressedActivity })).toBe(
      "2",
    );
    const macRegressed = menu({
      status: online,
      preventSleep: false,
      enrolled: true,
      activity: regressedActivity,
    });
    expect(
      macRegressed.find(
        (i) => i.kind === "action" && i.action === "open-local-model-checkup",
      ),
    ).toMatchObject({
      icon: "local-model-checkup-alert",
      badge: { type: "alerts", count: 1 },
      sublabel: "Recent tuning regressed · One-click rollback",
      computerId: "cmp-mac-2",
    });

    // Non-macOS omits badges and folds status into label.
    const winAdvisory = trayMenu(
      {
        status: online,
        preventSleep: false,
        enrolled: true,
        platform: "win32",
        activity: advisoryActivity,
      },
      en,
    );
    expect(
      winAdvisory.find(
        (i) => i.kind === "action" && i.action === "open-local-model-checkup",
      ),
    ).toMatchObject({
      label: "Local Model Checkup · 2 Suggestions",
    });

    // zh-CN translation check.
    const zhRegressed = trayMenu(
      {
        status: online,
        preventSleep: false,
        enrolled: true,
        platform: "darwin",
        activity: regressedActivity,
      },
      zh,
    );
    expect(
      zhRegressed.find(
        (i) => i.kind === "action" && i.action === "open-local-model-checkup",
      ),
    ).toMatchObject({
      label: zhCN.tray.localModelCheckup,
      sublabel: zhCN.tray.localModelCheckupSublabelRegressed,
    });
  });

  it("summarizes tenant local-health payloads safely with snooze respect and legacy degradation", () => {
    const now = 1_765_500_000_000;
    expect(summarizeLocalModelCheckup(undefined, now)).toBeUndefined();
    expect(summarizeLocalModelCheckup({}, now)).toBeUndefined();
    expect(
      summarizeLocalModelCheckup(
        {
          highest_severity: "healthy",
          actionable_count: 0,
          regressed_count: 0,
          computers: [],
        },
        now,
      ),
    ).toBeUndefined();

    // Snoozed advisory suppresses tray entry.
    expect(
      summarizeLocalModelCheckup(
        {
          highest_severity: "advisory",
          actionable_count: 2,
          regressed_count: 0,
          computers: [
            {
              actionable_finding_count: 2,
              computer_id: "cmp-1",
              computer_name: "Mac",
              engine_kind: "llamacpp",
              health_score: 75,
              min_sample_turns: 20,
              online: true,
              rollback_recommended: false,
              sample_turns: 40,
              snoozed_until_ms: now + 86_400_000,
              status: "advisory",
              supported: true,
              updated_at_ms: now,
              viewer_is_owner: true,
              writable: true,
            },
          ],
        },
        now,
      ),
    ).toBeUndefined();

    // Critical breaks through snooze and selects computerId.
    expect(
      summarizeLocalModelCheckup(
        {
          highest_severity: "critical",
          actionable_count: 1,
          regressed_count: 0,
          computers: [
            {
              actionable_finding_count: 1,
              computer_id: "cmp-crit",
              computer_name: "Mac Studio",
              engine_kind: "llamacpp",
              health_score: 52,
              min_sample_turns: 20,
              online: true,
              rollback_recommended: false,
              sample_turns: 80,
              snoozed_until_ms: now + 86_400_000,
              status: "critical",
              supported: true,
              updated_at_ms: now,
              viewer_is_owner: true,
              writable: true,
            },
          ],
        },
        now,
      ),
    ).toEqual({
      actionableCount: 1,
      computerId: "cmp-crit",
      regressedCount: 0,
      severity: "critical",
    });
  });

  it("shows deferred background engine status and drain/cancel/force actions across phases", () => {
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
      icon: "engine-drain",
      label: "Drain & Switch Engine After Current Tasks",
    });
    expect(pendingItems).toContainEqual({
      kind: "action",
      action: "force-switch-background-engine",
      icon: "force-switch",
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
      icon: "cancel",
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
      icon: "engine-drain",
      label: zhCN.tray.deferredEngineDrainAction,
    });
  });

  it("adds a restrained World Radio submenu inside Devices & Tools ONLY when labEnabled is true and never clutters Group 1", () => {
    const onlineStatus = {
      tone: "online" as const,
      label: "Online · Idle",
      running: 0,
    };

    // Disabled / omitted: no World Radio submenu anywhere.
    const offItems = menu({
      status: onlineStatus,
      preventSleep: false,
      enrolled: true,
      worldRadio: { ...DEFAULT_WORLD_RADIO_STATE, labEnabled: false },
    });
    const offDevices = findSubmenu(offItems, "Devices & Tools")!;
    expect(findSubmenu(offDevices.items, "World Radio")).toBeUndefined();
    expect(
      flattenItems(offItems).some(
        (item) => item.kind === "submenu" && item.label === "World Radio",
      ),
    ).toBe(false);

    // Enabled & playing: submenu inside Devices & Tools only (Group 1 stays clean).
    const onItems = menu({
      status: onlineStatus,
      preventSleep: false,
      enrolled: true,
      worldRadio: {
        ...DEFAULT_WORLD_RADIO_STATE,
        labEnabled: true,
        playing: true,
        stationId: "jp-jwave",
        stationName: "J-Wave 81.3",
        city: "Tokyo",
        countryCode: "JP",
        localTime: "03:14",
        icyTitle: "Late Night Tokyo",
      },
      worldRadioToggleAccelerator: "CommandOrControl+Alt+Shift+P",
      worldRadioNextAccelerator: "CommandOrControl+Alt+Shift+R",
    });
    // Group 1 (before first separator) never contains World Radio.
    const firstSepIdx = onItems.findIndex((item) => item.kind === "separator");
    const group1 = onItems.slice(0, firstSepIdx);
    expect(
      flattenItems(group1).some(
        (item) =>
          ("label" in item && item.label.includes("World Radio")) ||
          ("action" in item && item.action.startsWith("world-radio-")),
      ),
    ).toBe(false);

    const onDevices = findSubmenu(onItems, "Devices & Tools")!;
    const radioSubmenu = findSubmenu(onDevices.items, "World Radio");
    expect(radioSubmenu).toBeDefined();
    expect(radioSubmenu?.icon).toBe("world-radio");
    expect(radioSubmenu?.items).toEqual([
      {
        kind: "label",
        label: "Now Playing · Tokyo · J-Wave 81.3",
        sublabel: "Late Night Tokyo",
      },
      { kind: "separator" },
      {
        kind: "action",
        action: "world-radio-toggle",
        icon: "radio-pause",
        label: "Pause",
        accelerator: "CommandOrControl+Alt+Shift+P",
      },
      {
        kind: "action",
        action: "world-radio-next",
        icon: "radio-next",
        label: "Roam Next Station",
        accelerator: "CommandOrControl+Alt+Shift+R",
      },
      { kind: "separator" },
      {
        kind: "action",
        action: "world-radio-open-stage",
        icon: "world-radio",
        label: "Open Break Stage",
      },
    ]);

    // Paused while labEnabled: hides Now Playing line and offers Play.
    const pausedItems = menu({
      status: onlineStatus,
      preventSleep: false,
      enrolled: true,
      worldRadio: {
        ...DEFAULT_WORLD_RADIO_STATE,
        labEnabled: true,
        playing: false,
      },
    });
    const pausedRadio = findSubmenu(
      findSubmenu(pausedItems, "Devices & Tools")!.items,
      "World Radio",
    )!;
    expect(pausedRadio.items.some((item) => item.kind === "label")).toBe(false);
    expect(pausedRadio.items).toContainEqual({
      kind: "action",
      action: "world-radio-toggle",
      icon: "radio-play",
      label: "Play",
    });
  });

  it("handles state.activity with undefined terminals without throwing TypeError", () => {
    const partialActivity = {
      ...baseActivity(),
      terminals: undefined,
    } as unknown as LiveTrayActivitySnapshot;

    const items = menu({
      status: { tone: "online", label: "Online · Idle", running: 0 },
      preventSleep: false,
      enrolled: true,
      activity: partialActivity,
    });

    // No top-level Terminal Workspace when terminals is missing; falls back inside Devices & Tools.
    expect(findSubmenu(items, "Terminal Workspace")).toBeUndefined();
    const devices = findSubmenu(items, "Devices & Tools");
    expect(devices).toBeDefined();
    expect(
      devices?.items.some(
        (item) =>
          item.kind === "action" && item.action === "open-terminal-workspace",
      ),
    ).toBe(true);
  });
});

describe("trayMenu icon completeness and macOS SF Symbol invariants", () => {
  const SF_SYMBOL_NAME_PATTERN = /^[a-z0-9]+(\.[a-z0-9]+)*$/;

  const allIconNames = new Set<TrayMenuIconName>([
    "computer-use",
    ...(Object.keys(TRAY_MENU_SF_SYMBOLS) as Array<
      keyof typeof TRAY_MENU_SF_SYMBOLS
    >),
  ]);

  const stateMatrix: readonly {
    readonly name: string;
    readonly state: TrayMenuState;
  }[] = [
    {
      name: "idle enrolled with airgap OFF",
      state: {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        airgapEnabled: false,
        pointChatEnabled: true,
        interfaceMode: "simple",
        hudIslandVisible: false,
        canSendDiagnostics: true,
        update: { kind: "idle" },
      },
    },
    {
      name: "idle enrolled with airgap ON and blocked count",
      state: {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: true,
        closedLid: "failed",
        enrolled: true,
        airgapEnabled: true,
        airgapBlockedCount: 4,
        pointChatEnabled: true,
        interfaceMode: "expert",
        hudIslandVisible: true,
        hudIslandCustomPosition: true,
        pinnedCardCount: 3,
        worldRadio: {
          ...DEFAULT_WORLD_RADIO_STATE,
          labEnabled: true,
          playing: true,
          city: "Tokyo",
          stationName: "J-Wave 81.3",
          icyTitle: "Night Drive",
        },
        resourceHealth: {
          daemonReachable: true,
          sampledAtMs: 1_700_000_000_000,
          hostRamTotalBytes: 24 * 1024 ** 3,
          hostRamUsedBytes: 11.2 * 1024 ** 3,
          hostRamAvailableBytes: 12.8 * 1024 ** 3,
          hostSwapUsedBytes: 0,
          hostSwapTotalBytes: 0,
          hostCompressedBytes: 0,
          hostMemoryPressure: "normal",
          loadAvg: [1, 1, 1],
          activeOperationsCount: 0,
          parkedResidentsCount: 0,
          loadedModelsCount: 0,
          knownOrphanCount: 0,
          knownOrphanBytes: 0,
          reclaimableEstimateBytes: 0,
          backpressureActive: false,
          electronMemoryBytes: 100 * 1024 ** 2,
          nativeServicesMemoryBytes: 100 * 1024 ** 2,
          totalLingerXMemoryBytes: 200 * 1024 ** 2,
        },
        update: { kind: "available", version: "0.20.0", url: "https://x" },
      },
    },
    {
      name: "busy with needs-you, running items, terminals, computer-use, privacy alert, checkup alert, resource alert, and waiting update",
      state: {
        status: { tone: "busy", label: "Running 3 Tasks", running: 3 },
        preventSleep: true,
        enrolled: true,
        now: Date.parse("2026-12-20T12:00:00Z"),
        airgapEnabled: false,
        canSendDiagnostics: true,
        computerUseApps: [
          {
            bundleId: "com.apple.Safari",
            appName: "Safari",
            pid: 1,
            windowIds: [],
          },
          {
            bundleId: "com.apple.Notes",
            appName: "Notes",
            pid: 2,
            windowIds: [],
          },
        ],
        deferredUpgrade: {
          phase: "pending",
          mode: "natural_idle",
          runningVersion: "0.16.19",
          targetVersion: "0.16.20",
          activeOperations: 2,
          activeModelInvokes: 1,
          pendingComponents: ["daemon"],
        },
        update: { kind: "waiting", version: "0.20.0" },
        resourceHealth: {
          daemonReachable: true,
          sampledAtMs: 1_700_000_000_000,
          hostRamTotalBytes: 24 * 1024 ** 3,
          hostRamUsedBytes: 20.5 * 1024 ** 3,
          hostRamAvailableBytes: 3.5 * 1024 ** 3,
          hostSwapUsedBytes: 2 * 1024 ** 3,
          hostSwapTotalBytes: 4 * 1024 ** 3,
          hostCompressedBytes: 3 * 1024 ** 3,
          hostMemoryPressure: "warning",
          loadAvg: [4, 3, 2],
          activeOperationsCount: 3,
          parkedResidentsCount: 1,
          loadedModelsCount: 1,
          knownOrphanCount: 2,
          knownOrphanBytes: 512 * 1024 ** 2,
          reclaimableEstimateBytes: 512 * 1024 ** 2,
          backpressureActive: true,
          electronMemoryBytes: 300 * 1024 ** 2,
          nativeServicesMemoryBytes: 500 * 1024 ** 2,
          totalLingerXMemoryBytes: 800 * 1024 ** 2,
        },
        activity: baseActivity({
          needsYouCount: 4,
          runningCount: 3,
          anotherMeName: "Linger",
          needsYouItems: [
            {
              id: "d1",
              kind: "decision",
              decisionId: "d1",
              roomId: "room-1",
              title: "Approve release",
              requesterName: "Ops",
              riskTier: "high",
            },
            {
              id: "t1",
              kind: "terminal",
              title: "codex",
              machine: "Mac mini",
              isRemote: false,
              terminal: { computerId: "cmp-1", address: "main:0" },
            },
            {
              id: "tr1",
              kind: "tracking",
              title: "Follow up on PR",
              overdue: true,
            },
            {
              id: "fr1",
              kind: "failed_room",
              roomId: "room-2",
              title: "Nightly build",
              agentName: "Runner",
            },
          ],
          runningItems: [
            {
              id: "tk1",
              kind: "task",
              title: "Run checkup",
              assigneeName: "Linger",
              startedAt: "2026-12-20T11:45:00Z",
              status: "running",
              roomId: "room-3",
            },
            {
              id: "rm1",
              kind: "room",
              title: "Design review",
              roomId: "room-4",
            },
            {
              id: "rt1",
              kind: "terminal",
              title: "claude",
              isRemote: false,
              terminal: { computerId: "cmp-1", address: "main:1" },
            },
          ],
          terminals: [
            {
              id: "term-1",
              label: "codex",
              status: "blocked",
              isRemote: false,
              computerId: "cmp-1",
              address: "main:0",
            },
            {
              id: "term-2",
              label: "vitest",
              status: "working",
              isRemote: false,
              computerId: "cmp-1",
              address: "main:1",
            },
          ],
          networkPrivacy: {
            available: true,
            localOnly: false,
            pendingApprovals: 2,
            offDeviceBytes: 2048,
          },
          localModelCheckup: {
            severity: "critical",
            actionableCount: 2,
            regressedCount: 0,
            computerId: "cmp-1",
          },
        }),
      },
    },
    {
      name: "busy local fallback, paused world radio, advisory checkup, draining deferred upgrade, and failed update",
      state: {
        status: { tone: "busy", label: "Running 1 Task", running: 1 },
        preventSleep: false,
        enrolled: true,
        interfaceMode: null,
        deferredUpgrade: {
          phase: "pending",
          mode: "draining",
          runningVersion: "0.16.19",
          targetVersion: "0.16.20",
          activeOperations: 1,
          activeModelInvokes: 0,
          pendingComponents: ["backend"],
        },
        worldRadio: {
          ...DEFAULT_WORLD_RADIO_STATE,
          labEnabled: true,
          playing: false,
        },
        update: { kind: "failed", phase: "check", error: "timeout" },
        activity: baseActivity({
          needsYouCount: 0,
          runningCount: 1,
          runningItems: [],
          localModelCheckup: {
            severity: "advisory",
            actionableCount: 1,
            regressedCount: 0,
          },
        }),
      },
    },
    {
      name: "setup unenrolled offline with all optional core modules disabled",
      state: {
        status: { tone: "setup", label: "Not Connected", running: 0 },
        preventSleep: false,
        enrolled: false,
        airgapEnabled: false,
        disabledCoreModules: [
          "quick-capture",
          "terminal-workspace",
          "companion-mesh",
          "hud-island",
        ],
        update: { kind: "ready", version: "0.20.0" },
      },
    },
  ];

  it("assigns a valid icon to every action and submenu across all state combinations and leaves zero dead SF Symbols", () => {
    const observedIcons = new Set<TrayMenuIconName>();

    for (const scenario of stateMatrix) {
      for (const platform of ["darwin", "win32", "linux"] as const) {
        for (const t of [en, zh] as const) {
          const tree = trayMenu({ ...scenario.state, platform }, t);
          const all = flattenItems(tree);
          for (const item of all) {
            if (item.kind === "separator") continue;
            if (item.kind === "label") {
              // Only non-interactive status/section headers may omit icons.
              expect("action" in item).toBe(false);
              expect("items" in item).toBe(false);
              continue;
            }
            expect(
              item.icon,
              `Missing icon on ${item.kind} "${item.label}" in scenario "${scenario.name}" (${platform})`,
            ).toBeTruthy();
            expect(allIconNames.has(item.icon)).toBe(true);
            observedIcons.add(item.icon);
            if (item.icon !== "computer-use") {
              const symbol = TRAY_MENU_SF_SYMBOLS[item.icon];
              expect(symbol).toMatch(SF_SYMBOL_NAME_PATTERN);
            }
          }
        }
      }
    }

    expect(FALLBACK_TRAY_MENU_SF_SYMBOL).toMatch(SF_SYMBOL_NAME_PATTERN);

    // Every declared icon must be exercised by at least one state so dead
    // symbols (like an unused mapping) cannot linger unnoticed.
    const unusedIcons = [...allIconNames].filter(
      (name) => !observedIcons.has(name),
    );
    expect(unusedIcons).toEqual([]);
  });

  it.runIf(process.platform === "darwin")(
    "resolves every configured SF Symbol via native macOS AppKit NSImage and rejects invalid symbols",
    () => {
      const invalidSentinel = "linger.nonexistent.sf.symbol.sentinel";
      const uniqueSymbols = [
        ...new Set([
          ...Object.values(TRAY_MENU_SF_SYMBOLS),
          FALLBACK_TRAY_MENU_SF_SYMBOL,
        ]),
      ];
      const probeScript = [
        'ObjC.import("AppKit");',
        "function run(argv) {",
        "  const out = {};",
        "  for (let i = 0; i < argv.length; i++) {",
        "    const sym = argv[i];",
        "    const img = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(sym, $());",
        "    out[sym] = img && !img.isNil()",
        "      ? { ok: true, width: Number(img.size.width), height: Number(img.size.height) }",
        "      : { ok: false, width: 0, height: 0 };",
        "  }",
        "  return JSON.stringify(out);",
        "}",
      ].join("\n");

      const raw = execFileSync(
        "osascript",
        [
          "-l",
          "JavaScript",
          "-e",
          probeScript,
          ...uniqueSymbols,
          invalidSentinel,
        ],
        { encoding: "utf8", timeout: 10_000 },
      ).trim();

      const results = JSON.parse(raw) as Record<
        string,
        {
          readonly ok: boolean;
          readonly width: number;
          readonly height: number;
        }
      >;

      // Negative control guarantees the probe truly queries AppKit.
      expect(results[invalidSentinel]?.ok).toBe(false);

      const missingSymbols = uniqueSymbols.filter((sym) => {
        const entry = results[sym];
        return !entry || !entry.ok || entry.width <= 0 || entry.height <= 0;
      });
      expect(missingSymbols).toEqual([]);
    },
  );
});
