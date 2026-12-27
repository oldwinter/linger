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

const findSubmenuDeep = (
  items: readonly TrayMenuItem[],
  label: string,
): Extract<TrayMenuItem, { readonly kind: "submenu" }> | undefined =>
  flattenItems(items).find(
    (item): item is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
      item.kind === "submenu" && item.label === label,
  );

const topLevelNonSeparators = (
  items: readonly TrayMenuItem[],
): Array<Exclude<TrayMenuItem, { readonly kind: "separator" }>> =>
  items.filter(
    (item): item is Exclude<TrayMenuItem, { readonly kind: "separator" }> =>
      item.kind !== "separator",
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

describe("trayMenu (Wave 3B slimmed <= 8 top-level layout)", () => {
  it("keeps top level <= 8 items with clear groups: live status, quick capture, Safety & Modes, Settings & Diagnostics, and Quit", () => {
    const items = menu({
      status: { tone: "busy", label: "Running 2 Tasks", running: 2 },
      preventSleep: true,
      enrolled: true,
      appVersion: "0.16.20",
      quickPanelAccelerator: "CommandOrControl+Alt+Space",
      quickNoteAccelerator: "CommandOrControl+Alt+Shift+N",
      pointChatEnabled: true,
      pointChatAccelerator: "CommandOrControl+Alt+Shift+Space",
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

    const topLevel = topLevelNonSeparators(items);
    expect(topLevel.length).toBeLessThanOrEqual(8);
    expect(topLevel.map((i) => i.label)).toEqual([
      "Online · 2 Need You · 5 Running",
      "Open LingerX",
      "Quick Ask Linger",
      "Point & Chat",
      "New Note",
      "Safety & Modes",
      "Settings & Diagnostics",
      "Quit LingerX",
    ]);

    const statusSub = findSubmenu(items, "Online · 2 Need You · 5 Running");
    expect(statusSub?.badge).toEqual({ type: "alerts", count: 2 });
    expect(statusSub?.icon).toBe("needs-you");

    const needsYouSub = findSubmenu(statusSub!.items, "Needs You");
    expect(needsYouSub?.badge).toEqual({ type: "alerts", count: 2 });
    expect(needsYouSub?.icon).toBe("needs-you");

    const runningSub = findSubmenu(statusSub!.items, "Running Tasks");
    expect(runningSub?.badge).toEqual({ type: "none", content: "5" });
    expect(runningSub?.icon).toBe("running");

    expect(statusSub!.items).toContainEqual({
      kind: "action",
      action: "quick-dispatch",
      icon: "quick-dispatch",
      label: "Quick Dispatch to Linger",
    });
    expect(statusSub!.items).toContainEqual(
      expect.objectContaining({
        action: "open-terminal-workspace",
        label: "Terminal Workspace",
      }),
    );

    // High-frequency icons & right-aligned accelerators stay at top level.
    const quickAsk = items.find(
      (i) => i.kind === "action" && i.action === "quick-panel",
    );
    expect(quickAsk).toMatchObject({
      label: "Quick Ask Linger",
      icon: "quick-ask",
      accelerator: "CommandOrControl+Alt+Space",
    });
    const pointChat = items.find(
      (i) => i.kind === "action" && i.action === "point-chat",
    );
    expect(pointChat).toMatchObject({
      label: "Point & Chat",
      icon: "point-chat",
      accelerator: "CommandOrControl+Alt+Shift+Space",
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

    // Safety & Modes consolidates airgap, privacy, resources, power, surfaces,
    // a single Mobile Companion submenu (no duplicate sibling Pair Phone row),
    // and mode radios.
    const safetySub = findSubmenu(items, "Safety & Modes");
    expect(safetySub).toBeDefined();
    expect(safetySub?.icon).toBe("privacy");
    expect(findSubmenu(items, "Devices & Tools")).toBeUndefined();
    expect(
      safetySub!.items.filter(
        (i) =>
          (i.kind === "submenu" && i.label === "Mobile Companion") ||
          (i.kind === "action" &&
            (i.action === "pair-phone" || i.action === "mobile-companion")),
      ),
    ).toHaveLength(1);
    expect(
      flattenItems(items).filter(
        (i) => i.kind === "action" && i.action === "pair-phone",
      ),
    ).toHaveLength(1);
    expect(
      flattenItems(items).filter(
        (i) => i.kind === "action" && i.action === "mobile-companion",
      ),
    ).toHaveLength(1);
    expect(
      flattenItems(items).some(
        (i) =>
          (i.kind === "action" && i.label.includes("Pair Phone")) ||
          (i.kind === "submenu" && i.label === "Devices & Tools"),
      ),
    ).toBe(false);
    const powerAwakeSub = safetySub!.items.find(
      (i): i is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
        i.kind === "submenu" && i.label.startsWith("Keep Awake"),
    );
    expect(powerAwakeSub).toBeDefined();
    expect(powerAwakeSub!.items).toContainEqual({
      kind: "action",
      action: "toggle-prevent-sleep",
      icon: "keep-online",
      label: "Keep Online",
      sublabel: "Prevent sleep even while idle",
      checked: true,
    });
    expect(safetySub!.items).toContainEqual({
      kind: "submenu",
      icon: "mobile-companion",
      label: "Mobile Companion",
      items: [
        {
          kind: "action",
          action: "pair-phone",
          icon: "pair-phone",
          label: "Quick QR Pairing…",
        },
        {
          kind: "action",
          action: "mobile-companion",
          icon: "mobile-companion",
          label: "Open Mobile Companion…",
        },
      ],
    });
    expect(safetySub!.items).toContainEqual({
      kind: "action",
      action: "set-interface-mode",
      icon: "interface-simple",
      label: "Everyday Mode",
      radio: true,
      checked: false,
      interfaceMode: "simple",
    });
    expect(safetySub!.items).toContainEqual({
      kind: "action",
      action: "set-interface-mode",
      icon: "interface-expert",
      label: "Engineering Mode",
      radio: true,
      checked: true,
      interfaceMode: "expert",
    });

    // Settings & Diagnostics holds Settings, Updates, About/Atlas/Guide, and Logs.
    const settingsDiagSub = findSubmenu(items, "Settings & Diagnostics");
    expect(settingsDiagSub).toBeDefined();
    expect(settingsDiagSub?.icon).toBe("settings");
    expect(settingsDiagSub!.items).toContainEqual({
      kind: "action",
      action: "open-settings",
      icon: "settings",
      label: "Settings…",
      accelerator: "CommandOrControl+,",
    });
    expect(settingsDiagSub!.items).toContainEqual({
      kind: "action",
      action: "open-about",
      icon: "about",
      label: "About LingerX",
      sublabel: "v0.16.20",
    });
    expect(settingsDiagSub!.items).toContainEqual({
      kind: "action",
      action: "open-evolution-atlas",
      icon: "evolution-atlas",
      label: "Evolution Atlas",
    });
    expect(settingsDiagSub!.items).toContainEqual({
      kind: "action",
      action: "open-onboarding",
      icon: "onboarding",
      label: "Onboarding Guide…",
    });

    const quitItem = items.at(-1);
    expect(quitItem).toEqual({
      kind: "action",
      action: "quit",
      icon: "quit",
      label: "Quit LingerX",
      accelerator: "Command+Q",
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

  it("shows Live Center single entry inside live status submenu when idle and enrolled, and omits it before setup completes", () => {
    const idleItems = menu({
      status: { tone: "online", label: "Online · Idle", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    const idleStatusSub = findSubmenu(idleItems, "Online · Idle");
    expect(idleStatusSub?.icon).toBe("live-center");
    expect(idleStatusSub?.items[0]).toEqual({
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
    // Connection action is elevated to Group 1 live status submenu when unenrolled or offline.
    const setupStatusSub = findSubmenu(setupItems, "Not Connected");
    expect(setupStatusSub?.icon).toBe("reconnect");
    expect(setupStatusSub?.items[0]).toEqual({
      kind: "action",
      action: "enroll",
      icon: "reconnect",
      label: "Connect This Computer…",
    });
    // Not duplicated inside Safety & Modes or Settings & Diagnostics when already elevated.
    const safetySub = findSubmenu(setupItems, "Safety & Modes");
    const settingsSub = findSubmenu(setupItems, "Settings & Diagnostics");
    expect(
      safetySub?.items.some(
        (i) => i.kind === "action" && i.action === "enroll",
      ),
    ).toBe(false);
    expect(
      settingsSub?.items.some(
        (i) => i.kind === "action" && i.action === "enroll",
      ),
    ).toBe(false);
  });

  it("elevates Reconnect This Computer into Group 1 on error/offline and tucks it into Settings & Diagnostics when healthy", () => {
    const offlineItems = menu({
      status: { tone: "offline", label: "Offline · Reconnecting", running: 0 },
      preventSleep: false,
      enrolled: true,
    });
    const offlineStatusSub = findSubmenu(
      offlineItems,
      "Offline · Reconnecting",
    );
    expect(offlineStatusSub?.items[0]).toEqual({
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
    const onlineStatusSub = findSubmenu(onlineItems, "Online · Idle");
    expect(
      onlineStatusSub?.items.some(
        (i) => i.kind === "action" && i.action === "enroll",
      ),
    ).toBe(false);
    const settingsSub = findSubmenu(onlineItems, "Settings & Diagnostics");
    expect(settingsSub?.items).toContainEqual({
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

    const needsSub = findSubmenuDeep(macItems, "Needs You");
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

    const runSub = findSubmenuDeep(macItems, "Running Tasks");
    expect(runSub?.items[0]).toMatchObject({
      kind: "action",
      action: "open-room",
      roomId: "room-linger",
      sublabel: "Linger · 34m",
    });

    const termSub = findSubmenuDeep(macItems, "Terminal Workspace");
    expect(termSub?.badge).toEqual({ type: "alerts", count: 1 });
    expect(termSub?.items[0]).toMatchObject({
      kind: "action",
      action: "open-terminal",
      terminal: { computerId: "cmp-2", address: "t1" },
    });

    const safetySub = findSubmenu(macItems, "Safety & Modes");
    expect(safetySub).toMatchObject({
      icon: "privacy-alert",
      badge: { type: "alerts", count: 2 },
      sublabel: "2 outbound requests awaiting approval",
    });
    const privacyItem = flattenItems(macItems).find(
      (i) => i.kind === "action" && i.action === "open-network-activity",
    );
    expect(privacyItem).toMatchObject({
      icon: "privacy-alert",
      badge: { type: "alerts", count: 2 },
    });

    const liveStatusSub = findSubmenu(
      macItems,
      "Online · 3 Need You · 2 Running",
    );
    expect(liveStatusSub?.items).toContainEqual({
      kind: "action",
      action: "close-all-pinned-cards",
      icon: "close-all",
      label: "Close All Pinned Cards (2)",
    });
    expect(safetySub?.items).toContainEqual({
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
    expect(findSubmenuDeep(winItems, "Needs You (3)")?.badge).toBeUndefined();
    expect(
      findSubmenuDeep(winItems, "Running Tasks (2)")?.badge,
    ).toBeUndefined();
    expect(
      findSubmenuDeep(winItems, "Terminal Workspace (2)")?.badge,
    ).toBeUndefined();
    const winPrivacy = flattenItems(winItems).find(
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
      sublabel: "Prevent sleep even while idle",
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

  it("preserves all 7 update states and autoInstallUpdatesWhenIdle copy inside Settings & Diagnostics", () => {
    const findUpdateSlice = (items: readonly TrayMenuItem[]) => {
      const settingsSub = findSubmenu(items, "Settings & Diagnostics")!;
      const settingsIdx = settingsSub.items.findIndex(
        (i) => i.kind === "action" && i.action === "open-settings",
      );
      const endIdx = settingsSub.items.findIndex(
        (i, idx) =>
          idx > settingsIdx &&
          (i.kind === "separator" ||
            (i.kind === "action" && i.action === "enroll")),
      );
      return settingsSub.items.slice(settingsIdx + 1, endIdx);
    };

    const readyMenu = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "ready", version: "0.20.0" },
    });
    expect(findSubmenu(readyMenu, "Settings & Diagnostics")).toMatchObject({
      icon: "update",
      sublabel: "Restart to Update (0.20.0)",
    });

    const idleMenu = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: { kind: "idle" },
    });
    const idleSettingsSub = findSubmenu(idleMenu, "Settings & Diagnostics");
    expect(idleSettingsSub?.icon).toBe("settings");
    expect(idleSettingsSub?.sublabel).toBeUndefined();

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
        update: {
          kind: "failed",
          phase: "install",
          errorCode: "unknown",
          error: `Couldn't unpack ${"x".repeat(200)}`,
        },
      }),
    );
    expect(failedSlice[0]).toEqual({
      kind: "label",
      label: "Update Failed",
    });
    expect(failedSlice[1]).toEqual({
      kind: "action",
      action: "check-update",
      icon: "update",
      label: "Try Updating Again",
    });

    const checkFailedSlice = findUpdateSlice(
      menu({
        status: { tone: "online", label: "Online", running: 0 },
        preventSleep: false,
        enrolled: true,
        update: {
          kind: "failed",
          phase: "check",
          errorCode: "network",
          error: "net::ERR_INTERNET_DISCONNECTED",
        },
      }),
    );
    expect(checkFailedSlice[0]).toEqual({
      kind: "label",
      label: "Couldn't Check for Updates",
    });
    expect(checkFailedSlice[1]).toEqual({
      kind: "action",
      action: "check-update",
      icon: "update",
      label: "Check for Updates Again",
    });
    expect(JSON.stringify(checkFailedSlice)).not.toContain("ERR_INTERNET");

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
    expect(findSubmenu(single, "Online · 1 Running")).toMatchObject({
      icon: "computer-use",
      sublabel: "Computer Use · Notes",
    });
    expect(findSubmenuDeep(single, "Computer Use")).toEqual({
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
    expect(findSubmenuDeep(multi, "Computer Use")).toEqual({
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

  it("offers Dynamic Island HUD toggle and Reset HUD inside Safety & Modes when visible or repositioned", () => {
    const hidden = menu({
      status: { tone: "online", label: "Online", running: 0 },
      preventSleep: false,
      enrolled: true,
      hudIslandVisible: false,
      hudIslandCustomPosition: false,
    });
    expect(findSubmenu(hidden, "Safety & Modes")?.items).toContainEqual({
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
    expect(findSubmenu(visible, "Safety & Modes")?.items).toContainEqual({
      kind: "action",
      action: "toggle-hud-island",
      icon: "hud-island",
      label: "Dynamic Island HUD",
      checked: true,
    });
    expect(findSubmenu(visible, "Safety & Modes")?.items).toContainEqual({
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
    expect(items[0]).toMatchObject({
      kind: "submenu",
      label: zhCN.tray.statusActiveBoth
        .replace("{needsYou}", "2")
        .replace("{running}", "3"),
    });
    expect(topLevelNonSeparators(items).length).toBeLessThanOrEqual(8);
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "submenu",
        label: zhCN.tray.safetyAndModes,
      }),
    );
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "submenu",
        label: zhCN.tray.settingsAndDiagnostics,
      }),
    );
    expect(
      all.some(
        (i) =>
          "label" in i &&
          (i.label.includes("\u8fde\u63a5\u624b\u673a") ||
            i.label.includes("\u8bbe\u5907\u4e0e\u5de5\u5177")),
      ),
    ).toBe(false);
    expect(
      all.filter((i) => i.kind === "action" && i.action === "pair-phone"),
    ).toHaveLength(1);
    expect(
      all.filter((i) => i.kind === "action" && i.action === "mobile-companion"),
    ).toHaveLength(1);
    expect(all).toContainEqual({
      kind: "submenu",
      icon: "mobile-companion",
      label: zhCN.tray.mobileCompanionMenu,
      items: [
        {
          kind: "action",
          action: "pair-phone",
          icon: "pair-phone",
          label: zhCN.tray.mobileCompanionQuickPair,
        },
        {
          kind: "action",
          action: "mobile-companion",
          icon: "mobile-companion",
          label: zhCN.tray.mobileCompanionOpenWindow,
        },
      ],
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

  it("renders Safety & Modes local model checkup dynamically without ever polluting trayTitle dual counts", () => {
    const online = {
      tone: "online" as const,
      label: "Online · Idle",
      running: 0,
    };

    // 1. Healthy / collecting / none -> item is completely absent from Safety & Modes.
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
        flattenItems(items).find(
          (i) => i.kind === "action" && i.action === "open-local-model-checkup",
        ),
      ).toBeUndefined();
    }

    // 2. Advisory -> appears inside Safety & Modes with NO macOS alert badge; trayTitle stays empty.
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
    const advisoryItem = flattenItems(macAdvisory).find(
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
    expect(findSubmenu(macAdvisory, "Safety & Modes")?.badge).toBeUndefined();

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
      flattenItems(macCritical).find(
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
      flattenItems(macRegressed).find(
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
      flattenItems(winAdvisory).find(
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
      flattenItems(zhRegressed).find(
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
    const pendingFlat = flattenItems(pendingItems);
    expect(pendingFlat).toContainEqual({
      kind: "label",
      label: "Engine 0.16.20 Ready (2 Active Tasks)",
    });
    expect(pendingFlat).toContainEqual({
      kind: "action",
      action: "drain-background-engine",
      icon: "engine-drain",
      label: "Drain & Switch Engine After Current Tasks",
    });
    expect(pendingFlat).toContainEqual({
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
    const drainingFlat = flattenItems(drainingItems);
    expect(drainingFlat).toContainEqual({
      kind: "label",
      label: "Draining to Switch Engine (0.16.20)…",
    });
    expect(drainingFlat).toContainEqual({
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
    const switchingFlat = flattenItems(switchingItems);
    expect(switchingFlat).toContainEqual({
      kind: "label",
      label: "Switching Background Engine (0.16.20)…",
    });
    expect(
      switchingFlat.some(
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
    const failedFlat = flattenItems(failedItems);
    expect(failedFlat).toContainEqual({
      kind: "label",
      label: zhCN.tray.deferredEngineFailed,
    });
    expect(failedFlat).toContainEqual({
      kind: "action",
      action: "drain-background-engine",
      icon: "engine-drain",
      label: zhCN.tray.deferredEngineDrainAction,
    });
  });

  it("adds a restrained World Radio submenu inside Safety & Modes ONLY when labEnabled is true and never clutters Group 1", () => {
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
    const offSafety = findSubmenu(offItems, "Safety & Modes")!;
    expect(findSubmenu(offSafety.items, "World Radio")).toBeUndefined();
    expect(
      flattenItems(offItems).some(
        (item) => item.kind === "submenu" && item.label === "World Radio",
      ),
    ).toBe(false);

    // Enabled & playing: submenu inside Safety & Modes only (Group 1 stays clean).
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

    const onSafety = findSubmenu(onItems, "Safety & Modes")!;
    const radioSubmenu = findSubmenu(onSafety.items, "World Radio");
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
      findSubmenu(pausedItems, "Safety & Modes")!.items,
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

    const statusSub = findSubmenu(items, "Online · Idle");
    expect(statusSub).toBeDefined();
    expect(
      statusSub?.items.some(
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
        pointChatEnabled: true,
        pointChatAccelerator: "CommandOrControl+Alt+Shift+Space",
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
    {
      name: "gateway mode running with loaded models",
      state: {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        appMode: "gateway",
        gatewayStatus: {
          running: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 2,
        },
        airgapEnabled: false,
      },
    },
    {
      name: "gateway mode stopped with airgap enabled",
      state: {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        appMode: "gateway",
        gatewayStatus: {
          running: false,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 0,
        },
        airgapEnabled: true,
        airgapBlockedCount: 3,
      },
    },
    {
      name: "full mode with active power-awake guard blocking",
      state: {
        status: { tone: "busy", label: "Running 1 Task", running: 1 },
        preventSleep: false,
        enrolled: true,
        powerAwake: {
          mode: "prevent-app-suspension",
          pauseOnLowBattery: true,
          lowBatteryThresholdPercent: 20,
          effectiveState: "blocking",
          blocking: true,
          blockingMode: "prevent-app-suspension",
          activeRunCount: 1,
          temporarilyPaused: false,
          battery: {
            supported: true,
            onBattery: false,
            percent: 90,
            isLow: false,
          },
          debouncingRelease: false,
        },
      },
    },
    {
      name: "full mode with power-awake temporarily paused for run",
      state: {
        status: { tone: "busy", label: "Running 1 Task", running: 1 },
        preventSleep: false,
        enrolled: true,
        powerAwake: {
          mode: "prevent-display-sleep",
          pauseOnLowBattery: true,
          lowBatteryThresholdPercent: 20,
          effectiveState: "paused_manual",
          blocking: false,
          blockingMode: null,
          activeRunCount: 1,
          temporarilyPaused: true,
          battery: {
            supported: true,
            onBattery: false,
            percent: 75,
            isLow: false,
          },
          debouncingRelease: false,
        },
      },
    },
    {
      name: "gateway mode with power-awake paused on low battery",
      state: {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        appMode: "gateway",
        gatewayStatus: {
          running: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 1,
        },
        airgapEnabled: false,
        powerAwake: {
          mode: "prevent-app-suspension",
          pauseOnLowBattery: true,
          lowBatteryThresholdPercent: 20,
          effectiveState: "paused_low_battery",
          blocking: false,
          blockingMode: null,
          activeRunCount: 1,
          temporarilyPaused: false,
          battery: {
            supported: true,
            onBattery: true,
            percent: 15,
            isLow: true,
          },
          debouncingRelease: false,
        },
      },
    },
    {
      name: "standalone zero-DB gateway mode with upgrade to full action",
      state: {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: false,
        appMode: "gateway",
        gatewayInstallKind: "standalone",
        gatewayStatus: {
          running: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 0,
        },
        airgapEnabled: false,
      },
    },
  ];

  it("assigns a valid icon to every action and submenu across all state combinations, enforces <= 8 top-level items, eliminates duplicate Pair Phone, and leaves zero dead SF Symbols", () => {
    const observedIcons = new Set<TrayMenuIconName>();

    const assertCleanSeparators = (
      list: readonly TrayMenuItem[],
      context: string,
    ): void => {
      expect(list.length, `Empty menu in ${context}`).toBeGreaterThan(0);
      expect(list[0]?.kind, `Leading separator in ${context}`).not.toBe(
        "separator",
      );
      expect(list.at(-1)?.kind, `Trailing separator in ${context}`).not.toBe(
        "separator",
      );
      for (let i = 1; i < list.length; i += 1) {
        expect(
          list[i - 1]?.kind === "separator" && list[i]?.kind === "separator",
          `Consecutive separator in ${context}`,
        ).toBe(false);
      }
      for (const child of list) {
        if (child.kind === "submenu") {
          assertCleanSeparators(child.items, `${context} > ${child.label}`);
        }
      }
    };

    for (const scenario of stateMatrix) {
      for (const platform of ["darwin", "win32", "linux"] as const) {
        for (const t of [en, zh] as const) {
          const tree = trayMenu({ ...scenario.state, platform }, t);
          const topLevelCount = topLevelNonSeparators(tree).length;
          expect(
            topLevelCount,
            `Top-level tray menu exceeded 8 items (${topLevelCount}) in "${scenario.name}" (${platform})`,
          ).toBeLessThanOrEqual(8);
          assertCleanSeparators(tree, `${scenario.name} (${platform})`);

          const all = flattenItems(tree);
          const mobileCompanionMatches = all.filter(
            (i) => i.kind === "action" && i.action === "mobile-companion",
          );
          const quickPairMatches = all.filter(
            (i) => i.kind === "action" && i.action === "pair-phone",
          );
          const isGatewayMode = scenario.state.appMode === "gateway";
          const companionDisabled =
            isGatewayMode ||
            (scenario.state.disabledCoreModules?.includes("companion-mesh") ??
              false);
          expect(mobileCompanionMatches).toHaveLength(
            companionDisabled ? 0 : 1,
          );
          expect(quickPairMatches).toHaveLength(companionDisabled ? 0 : 1);
          // Safety & Modes exposes at most one Mobile Companion submenu row
          // (no duplicate adjacent Pair Phone / Mobile Companion siblings).
          const safetyMenu = tree.find(
            (i): i is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
              i.kind === "submenu" &&
              (i.label === "Safety & Modes" ||
                i.label === zhCN.tray.safetyAndModes),
          );
          expect(safetyMenu).toBeDefined();
          const directMobileEntries = safetyMenu!.items.filter(
            (i) =>
              (i.kind === "submenu" && i.icon === "mobile-companion") ||
              (i.kind === "action" &&
                (i.action === "pair-phone" || i.action === "mobile-companion")),
          );
          expect(directMobileEntries).toHaveLength(companionDisabled ? 0 : 1);
          expect(
            all.some(
              (i) =>
                "label" in i &&
                (i.label.includes("Pair Phone") ||
                  i.label.includes("\u8fde\u63a5\u624b\u673a") ||
                  i.label.includes("Devices & Tools") ||
                  i.label.includes("\u8bbe\u5907\u4e0e\u5de5\u5177")),
            ),
          ).toBe(false);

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

describe("trayMenu consolidated Keep Awake & Memory submenus (Plan A, Full & Gateway modes)", () => {
  const baseBattery = {
    supported: true,
    onBattery: false,
    percent: 85,
    isLow: false,
  } as const;

  it("keeps liveStatusSubmenu quiet when idle/off while always exposing persistent Keep Awake & Power submenu with 3-mode radio controls in Full & Gateway modes", () => {
    for (const appMode of ["full", "gateway"] as const) {
      for (const effectiveState of ["idle", "off"] as const) {
        const items = menu({
          status: { tone: "online", label: "Online · Idle", running: 0 },
          preventSleep: false,
          enrolled: true,
          appMode,
          powerAwake: {
            mode: effectiveState === "off" ? "off" : "prevent-app-suspension",
            pauseOnLowBattery: true,
            lowBatteryThresholdPercent: 20,
            effectiveState,
            blocking: false,
            blockingMode: null,
            activeRunCount: 0,
            temporarilyPaused: false,
            battery: baseBattery,
            debouncingRelease: false,
          },
        });
        expect(topLevelNonSeparators(items).length).toBeLessThanOrEqual(8);

        // Quick single-run pause item stays absent when idle/off.
        const all = flattenItems(items);
        expect(
          all.some(
            (i) =>
              i.kind === "action" && i.action === "toggle-power-awake-pause",
          ),
        ).toBe(false);

        // Persistent Keep Awake & Power submenu lives inside Safety & Modes.
        const safetySub = findSubmenu(items, "Safety & Modes");
        expect(safetySub).toBeDefined();
        const powerAwakeSub = safetySub!.items.find(
          (i): i is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
            i.kind === "submenu" &&
            i.label ===
              (effectiveState === "off"
                ? "Keep Awake · Off"
                : "Keep Awake · Auto"),
        );
        expect(powerAwakeSub).toBeDefined();
        const radioModes = powerAwakeSub!.items.filter(
          (i) => i.kind === "action" && i.action === "set-power-awake-mode",
        );
        expect(radioModes).toHaveLength(3);
        expect(
          radioModes.filter((i) => i.kind === "action" && i.checked),
        ).toHaveLength(1);

        const lowBattToggle = powerAwakeSub!.items.find(
          (i) =>
            i.kind === "action" &&
            i.action === "toggle-power-awake-low-battery",
        );
        expect(lowBattToggle).toMatchObject({
          kind: "action",
          checked: true,
          ...(effectiveState === "off" ? { disabled: true } : {}),
        });
        expect(
          powerAwakeSub!.items.some(
            (i) => i.kind === "action" && i.action === "toggle-prevent-sleep",
          ),
        ).toBe(true);
        expect(
          powerAwakeSub!.items.some(
            (i) =>
              i.kind === "action" && i.action === "open-power-awake-settings",
          ),
        ).toBe(true);
      }
    }
  });

  it("surfaces liveStatusSublabel memory summaries and critical alert badges even when orphan count is 0 (Full & Gateway)", () => {
    const GIB = 1024 ** 3;
    const MIB = 1024 ** 2;

    // Idle normal: first-row sublabel shows Memory X.X / Y.Y GB.
    const normalItems = trayMenu(
      {
        platform: "darwin",
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        resourceHealth: {
          daemonReachable: true,
          sampledAtMs: 1_765_000_000_000,
          hostRamTotalBytes: 24 * GIB,
          hostRamUsedBytes: 17.5 * GIB,
          hostRamAvailableBytes: 6.5 * GIB,
          hostSwapUsedBytes: 0.4 * GIB,
          hostSwapTotalBytes: 8 * GIB,
          hostCompressedBytes: 1.1 * GIB,
          hostMemoryPressure: "normal",
          loadAvg: [1.2, 1.1, 1.0],
          activeOperationsCount: 1,
          parkedResidentsCount: 0,
          loadedModelsCount: 1,
          knownOrphanCount: 0,
          knownOrphanBytes: 0,
          reclaimableEstimateBytes: 0,
          backpressureActive: false,
          electronMemoryBytes: 300 * MIB,
          nativeServicesMemoryBytes: 200 * MIB,
          totalLingerXMemoryBytes: 1.8 * GIB,
        },
      },
      zh,
    );
    const topStatusNormal = normalItems[0];
    expect(topStatusNormal?.kind).toBe("submenu");
    if (topStatusNormal?.kind === "submenu") {
      expect(topStatusNormal.sublabel).toBe(
        zhCN.tray.liveStatusMemoryNormal
          .replace("{used}", "17.5")
          .replace("{total}", "24.0 GB"),
      );
    }

    // Critical with 0 orphans: alerts badge MUST still appear on both Safety & Modes and Memory submenu.
    for (const appMode of ["full", "gateway"] as const) {
      const critItems = trayMenu(
        {
          platform: "darwin",
          appMode,
          status: { tone: "online", label: "Online · Idle", running: 0 },
          preventSleep: false,
          enrolled: true,
          resourceHealth: {
            daemonReachable: true,
            sampledAtMs: 1_765_000_010_000,
            hostRamTotalBytes: 24 * GIB,
            hostRamUsedBytes: 22.8 * GIB,
            hostRamAvailableBytes: 1.2 * GIB,
            hostSwapUsedBytes: 8.6 * GIB,
            hostSwapTotalBytes: 12 * GIB,
            hostCompressedBytes: 2.5 * GIB,
            hostMemoryPressure: "critical",
            loadAvg: [4.2, 3.8, 3.1],
            activeOperationsCount: 2,
            parkedResidentsCount: 1,
            loadedModelsCount: 1,
            knownOrphanCount: 0,
            knownOrphanBytes: 0,
            reclaimableEstimateBytes: 1.2 * GIB,
            backpressureActive: true,
            electronMemoryBytes: 400 * MIB,
            nativeServicesMemoryBytes: 300 * MIB,
            totalLingerXMemoryBytes: 2.4 * GIB,
          },
        },
        en,
      );
      expect(topLevelNonSeparators(critItems).length).toBeLessThanOrEqual(8);
      if (appMode === "full") {
        const topStatus = critItems[0];
        expect(topStatus?.kind).toBe("submenu");
        if (topStatus?.kind === "submenu") {
          expect(topStatus.sublabel).toBe("Memory Critical · 22.8 / 24.0 GB");
        }
      }
      const safetySub = findSubmenu(critItems, "Safety & Modes");
      expect(safetySub?.icon).toBe("resources-alert");
      expect(safetySub?.badge).toEqual({ type: "alerts", count: 1 });
      const memSub = safetySub!.items.find(
        (i): i is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
          i.kind === "submenu" &&
          i.label === "Memory Critical · 22.8 / 24.0 GB",
      );
      expect(memSub).toBeDefined();
      expect(memSub?.badge).toEqual({ type: "alerts", count: 1 });
      expect(memSub?.sublabel).toBe("Swap 8.6 GB · Relief recommended");
      expect(memSub?.items[0]).toMatchObject({
        kind: "label",
        label: "Host 22.8 / 24.0 GB · Swap 8.6 GB",
        sublabel: "LingerX 2.4 GB · 2 running · 1 local models",
      });
      expect(memSub?.items[2]).toMatchObject({
        kind: "action",
        action: "run-resource-relief",
        label: "Free Background Memory (~1.2 GB)",
      });
    }
  });

  it("shows interactive icon-equipped awake status items when blocking or paused in Full and Gateway modes", () => {
    const fullBlocking = menu({
      status: { tone: "busy", label: "Running 1 Task", running: 1 },
      preventSleep: false,
      enrolled: true,
      appMode: "full",
      powerAwake: {
        mode: "prevent-app-suspension",
        pauseOnLowBattery: true,
        lowBatteryThresholdPercent: 20,
        effectiveState: "blocking",
        blocking: true,
        blockingMode: "prevent-app-suspension",
        activeRunCount: 1,
        temporarilyPaused: false,
        battery: baseBattery,
        debouncingRelease: false,
      },
    });
    expect(flattenItems(fullBlocking)).toContainEqual({
      kind: "action",
      action: "toggle-power-awake-pause",
      icon: "power-awake-active",
      label: "Running · Awake",
      sublabel: "Click to pause for this run",
    });

    const gatewayBlockingZh = trayMenu(
      {
        platform: "darwin",
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        appMode: "gateway",
        gatewayStatus: {
          running: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 1,
        },
        powerAwake: {
          mode: "prevent-app-suspension",
          pauseOnLowBattery: true,
          lowBatteryThresholdPercent: 20,
          effectiveState: "blocking",
          blocking: true,
          blockingMode: "prevent-app-suspension",
          activeRunCount: 2,
          temporarilyPaused: false,
          battery: baseBattery,
          debouncingRelease: false,
        },
      },
      zh,
    );
    expect(topLevelNonSeparators(gatewayBlockingZh).length).toBeLessThanOrEqual(
      8,
    );
    expect(flattenItems(gatewayBlockingZh)).toContainEqual({
      kind: "action",
      action: "toggle-power-awake-pause",
      icon: "power-awake-active",
      label: zhCN.tray.powerAwakeRunning,
      sublabel: zhCN.tray.powerAwakeClickToPause,
    });

    // Cross-platform Keep Online notice: macOS uses native sublabel while
    // Linux/Windows inline the suffix into label (since Electron omits sublabel).
    const pausedKeepOnlineState = {
      mode: "prevent-app-suspension" as const,
      pauseOnLowBattery: true,
      lowBatteryThresholdPercent: 20,
      effectiveState: "paused_manual" as const,
      blocking: false,
      blockingMode: null,
      activeRunCount: 1,
      temporarilyPaused: true,
      battery: baseBattery,
      debouncingRelease: false,
      keepOnlineActive: true,
    };
    const macPausedMenu = trayMenu(
      {
        status: { tone: "busy", label: "Running", running: 1 },
        preventSleep: true,
        enrolled: true,
        platform: "darwin",
        powerAwake: pausedKeepOnlineState,
      },
      en,
    );
    expect(flattenItems(macPausedMenu)).toContainEqual({
      kind: "action",
      action: "toggle-power-awake-pause",
      icon: "power-awake-paused",
      label: "Awake Paused for Run",
      sublabel: "Keep Online is still active",
    });

    const linuxPausedMenu = trayMenu(
      {
        status: { tone: "busy", label: "Running", running: 1 },
        preventSleep: true,
        enrolled: true,
        platform: "linux",
        powerAwake: pausedKeepOnlineState,
      },
      en,
    );
    expect(flattenItems(linuxPausedMenu)).toContainEqual({
      kind: "action",
      action: "toggle-power-awake-pause",
      icon: "power-awake-paused",
      label: "Awake Paused for Run · Keep Online is still active",
      sublabel: "Keep Online is still active",
    });

    const linuxLowBatteryMenu = trayMenu(
      {
        status: { tone: "busy", label: "Running", running: 1 },
        preventSleep: true,
        enrolled: true,
        platform: "linux",
        powerAwake: {
          ...pausedKeepOnlineState,
          effectiveState: "paused_low_battery",
          temporarilyPaused: false,
        },
      },
      en,
    );
    expect(flattenItems(linuxLowBatteryMenu)).toContainEqual({
      kind: "action",
      action: "open-power-awake-settings",
      icon: "power-awake-low-battery",
      label: "Low Battery · Awake Paused · Keep Online is still active",
      sublabel: "Keep Online is still active",
    });
  });

  it("renders honest Zero-DB standalone gateway tray menu with valid SF Symbols and upgrade entry", () => {
    const standaloneEn = trayMenu(
      {
        platform: "darwin",
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: false,
        appMode: "gateway",
        gatewayInstallKind: "standalone",
        gatewayStatus: {
          running: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 0,
        },
      },
      en,
    );
    expect(topLevelNonSeparators(standaloneEn).length).toBeLessThanOrEqual(8);
    expect(standaloneEn[0]).toMatchObject({
      kind: "label",
      label: "Standalone Gateway · Running :23333",
      sublabel: "Zero local database · Local models only",
    });
    const allItems = flattenItems(standaloneEn);
    expect(allItems).toContainEqual({
      kind: "action",
      action: "upgrade-standalone-to-full",
      icon: "upgrade-full-mode",
      label: "Set up full LingerX…",
    });
    expect(allItems).toContainEqual({
      kind: "action",
      action: "open-gateway-console",
      icon: "gateway-mode",
      label: "Standalone Gateway Mode",
      radio: true,
      checked: true,
    });
    // Must not offer Simple/Expert interface switching or Return to Full before full install.
    expect(
      allItems.some(
        (i) =>
          i.kind === "action" &&
          (i.action === "set-interface-mode" ||
            i.action === "exit-gateway-mode"),
      ),
    ).toBe(false);
    // Every interactive row must carry a registered SF Symbol icon.
    for (const item of allItems) {
      if (item.kind === "action" || item.kind === "submenu") {
        expect(item.icon).toBeTruthy();
        if (item.icon !== "computer-use") {
          expect(TRAY_MENU_SF_SYMBOLS[item.icon]).toBeTruthy();
        }
      }
    }

    const standaloneZh = trayMenu(
      {
        platform: "darwin",
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: false,
        appMode: "gateway",
        gatewayInstallKind: "standalone",
        gatewayStatus: {
          running: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          loadedModelCount: 1,
        },
      },
      zh,
    );
    expect(standaloneZh[0]).toMatchObject({
      kind: "label",
      label: zhCN.tray.standaloneGatewayModeStatusRunning.replace(
        "{port}",
        "23333",
      ),
      sublabel: zhCN.tray.standaloneGatewayModeSublabelLoaded.other.replace(
        "{count}",
        "1",
      ),
    });
    expect(flattenItems(standaloneZh)).toContainEqual({
      kind: "action",
      action: "upgrade-standalone-to-full",
      icon: "upgrade-full-mode",
      label: zhCN.tray.upgradeToFullLinger,
    });
    expect(
      trayToolTip(
        {
          status: { tone: "online", label: "Online", running: 0 },
          appMode: "gateway",
          gatewayInstallKind: "standalone",
          gatewayStatus: {
            running: true,
            port: 23333,
            baseUrl: "http://127.0.0.1:23333/v1",
            loadedModelCount: 0,
          },
        },
        zh,
      ),
    ).toBe(
      zhCN.tray.standaloneGatewayModeTooltipRunning.replace("{port}", "23333"),
    );
  });
});
