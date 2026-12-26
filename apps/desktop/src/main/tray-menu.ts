import type { Translate } from "../i18n/language.js";
import type {
  CoreModuleId,
  DeferredBackgroundUpgradeState,
  DesktopAppMode,
  DesktopInterfaceMode,
  DesktopResourceHealth,
  DesktopSettings,
  PowerAwakeMode,
  PowerAwakeStateSnapshot,
  UpdateScope,
  WorldRadioDesktopState,
} from "../shared/api.js";
import type { ComputerUseApp } from "./computer-daemon.js";
import {
  sanitizeTrayText,
  type LiveNeedsYouPreviewItem,
  type LiveRunningPreviewItem,
  type LiveTerminalPreviewItem,
  type LiveTrayActivitySnapshot,
} from "./pocket-handoff.js";
import type { StatusSummary } from "./status.js";
import { trayMessages as m } from "./tray.messages.js";
import {
  sanitizeFiniteTimestamp,
  sanitizeNonNegativeInt,
  sanitizeNonNegativeNumber,
} from "./tray-sanitize.js";
import type { AnnouncedUpdate, UpdateState } from "./updater.js";

export const ACTION_CENTER_NAVIGATE_PATH = "/__action-center";
export const ACTION_CENTER_RUNNING_NAVIGATE_PATH =
  "/__action-center?tab=running";
export const ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH =
  "/__action-center?tab=needs-you";
export const TERMINAL_WORKSPACE_NAVIGATE_PATH = "/__terminals";
export const NETWORK_ACTIVITY_NAVIGATE_PATH = "/settings/network";
export const RESOURCES_NAVIGATE_PATH = "/settings/resources";
export const LOCAL_MODEL_CHECKUP_NAVIGATE_PATH = "/settings/models/checkup";
export const PINNED_CARDS_NAVIGATE_PATH = "/library/pinned-cards";
export const SETTINGS_NAVIGATE_PATH = "/settings";
export const POWER_AWAKE_SETTINGS_NAVIGATE_PATH =
  "/settings/general#power-awake";
export const ABOUT_NAVIGATE_PATH = "/settings/about";
export const EVOLUTION_ATLAS_NAVIGATE_PATH = "/evolution";

const MAX_SUBMENU_LABEL_CHARS = 40;
const MAX_TERMINALS_SUBMENU_ITEMS = 8;

export type TrayUpdateState = UpdateState & {
  readonly scope?: UpdateScope;
};

// Single source of truth for macOS menu bar SF Symbols (all macOS 12+ /
// SF Symbols 3.0 compatible). TrayMenuIconName derives from these keys so a
// menu icon can never be declared without a corresponding SF Symbol mapping.
export const TRAY_MENU_SF_SYMBOLS = {
  "needs-you": "bell.badge",
  running: "waveform.path.ecg",
  "live-center": "bolt.horizontal.circle",
  "open-app": "macwindow",
  "quick-ask": "sparkles",
  "point-chat": "viewfinder",
  "quick-note": "square.and.pencil",
  "quick-dispatch": "paperplane",
  privacy: "lock.shield",
  "privacy-alert": "exclamationmark.shield",
  resources: "memorychip",
  "resources-alert": "exclamationmark.triangle",
  "local-model-checkup": "cpu",
  "local-model-checkup-alert": "exclamationmark.triangle",
  airgap: "airplane",
  terminal: "terminal",
  "pinned-cards": "rectangle.on.rectangle",
  "close-all": "xmark.rectangle",
  "keep-online": "cup.and.saucer",
  "power-awake-active": "sun.max",
  "power-awake-paused": "moon.zzz",
  "power-awake-low-battery": "battery.25",
  "hud-island": "capsule.inset.filled",
  "reset-position": "arrow.counterclockwise",
  "interface-simple": "leaf",
  "interface-expert": "slider.horizontal.3",
  "gateway-mode": "server.rack",
  "gateway-start": "play.circle",
  "gateway-stop": "stop.circle",
  "gateway-copy-url": "link",
  "return-full-mode": "arrow.uturn.backward.circle",
  "upgrade-full-mode": "arrow.up.circle",
  reconnect: "arrow.clockwise",
  "mobile-companion": "iphone",
  "pair-phone": "qrcode",
  "world-radio": "dot.radiowaves.left.and.right",
  "radio-play": "play.circle",
  "radio-pause": "pause.circle",
  "radio-next": "forward.end",
  decision: "hand.raised",
  tracking: "clock",
  "failed-run": "exclamationmark.circle",
  room: "bubble.left.and.bubble.right",
  stop: "stop.circle",
  "stop-all": "xmark.octagon",
  "engine-drain": "hourglass",
  "force-switch": "bolt.circle",
  cancel: "xmark.circle",
  about: "info.circle",
  "evolution-atlas": "map",
  onboarding: "sparkles.rectangle.stack",
  update: "arrow.triangle.2.circlepath",
  settings: "gearshape",
  logs: "doc.text",
  "copy-logs": "doc.on.doc",
  diagnostics: "wrench.and.screwdriver",
  "send-diagnostics": "paperplane",
  quit: "power",
} as const satisfies Record<string, string>;

export const FALLBACK_TRAY_MENU_SF_SYMBOL = "circle";

export type TrayMenuSfSymbolIconName = keyof typeof TRAY_MENU_SF_SYMBOLS;
export type TrayMenuIconName = "computer-use" | TrayMenuSfSymbolIconName;

export type TrayMenuBadge =
  | { readonly type: "alerts"; readonly count: number }
  | { readonly type: "none"; readonly content: string };

export interface TrayTerminalTarget {
  readonly computerId: string;
  readonly address: string;
}

export type TrayAction =
  | "enroll"
  | "open"
  | "open-action-center"
  | "open-action-center-needs-you"
  | "open-action-center-running"
  | "open-room"
  | "open-terminal"
  | "open-terminal-workspace"
  | "open-network-activity"
  | "open-resource-manager"
  | "run-resource-relief"
  | "open-local-model-checkup"
  | "toggle-airgap"
  | "open-pinned-cards"
  | "close-all-pinned-cards"
  | "quick-panel"
  | "point-chat"
  | "quick-dispatch"
  | "quick-note"
  | "mobile-companion"
  | "pair-phone"
  | "world-radio-toggle"
  | "world-radio-next"
  | "world-radio-open-stage"
  | "toggle-hud-island"
  | "reset-hud-island-position"
  | "toggle-prevent-sleep"
  | "toggle-power-awake-pause"
  | "set-power-awake-mode"
  | "toggle-power-awake-low-battery"
  | "open-power-awake-settings"
  | "set-interface-mode"
  | "enter-gateway-mode"
  | "exit-gateway-mode"
  | "upgrade-standalone-to-full"
  | "open-gateway-console"
  | "start-unified-gateway"
  | "stop-unified-gateway"
  | "copy-gateway-base-url"
  | "stop-computer-use-app"
  | "stop-all-computer-use"
  | "open-about"
  | "open-evolution-atlas"
  | "open-onboarding"
  | "open-settings"
  | "install-update"
  | "install-update-now"
  | "cancel-update-wait"
  | "check-update"
  | "drain-background-engine"
  | "cancel-background-engine-drain"
  | "force-switch-background-engine"
  | "show-logs"
  | "copy-recent-logs"
  | "save-diagnostics"
  | "send-diagnostics"
  | "quit";

export type TrayMenuItem =
  | {
      // Non-interactive status or section header (rendered disabled without an icon).
      readonly kind: "label";
      readonly label: string;
      readonly sublabel?: string;
    }
  | { readonly kind: "separator" }
  | {
      readonly kind: "action";
      readonly action: TrayAction;
      readonly label: string;
      readonly sublabel?: string;
      // Required on every interactive menu action so newly added tray items
      // cannot omit an icon.
      readonly icon: TrayMenuIconName;
      readonly accelerator?: string;
      readonly badge?: TrayMenuBadge;
      readonly checked?: boolean;
      readonly radio?: boolean;
      readonly disabled?: boolean;
      readonly app?: ComputerUseApp;
      readonly computerId?: string;
      readonly roomId?: string;
      readonly terminal?: TrayTerminalTarget;
      readonly interfaceMode?: DesktopInterfaceMode;
      readonly powerAwakeMode?: PowerAwakeMode;
    }
  | {
      readonly kind: "submenu";
      readonly label: string;
      readonly sublabel?: string;
      // Required on every submenu entry so every interactive row keeps a uniform
      // icon column on macOS.
      readonly icon: TrayMenuIconName;
      readonly badge?: TrayMenuBadge;
      readonly items: readonly TrayMenuItem[];
    };

export interface TrayMenuState {
  readonly status: StatusSummary;
  readonly preventSleep: boolean;
  readonly closedLid?: DesktopSettings["closedLid"];
  // Active smart power-awake guard status shared across Full & Gateway modes.
  readonly powerAwake?: PowerAwakeStateSnapshot;
  readonly enrolled: boolean;
  readonly platform?: NodeJS.Platform;
  readonly now?: number;
  readonly appVersion?: string;
  // Unified tenant-wide live activity from the Main-process aggregator.
  readonly activity?: LiveTrayActivitySnapshot;
  // Active desktop apps controlled by Computer Use.
  readonly computerUseApps?: readonly ComputerUseApp[];
  // The updater's progress; a failure says why, since it is otherwise only
  // in the log.
  readonly update?: TrayUpdateState;
  // A diagnostics server is set up, so reports can be sent from here.
  readonly canSendDiagnostics?: boolean;
  // Whether the Dynamic Island HUD is currently enabled/shown.
  readonly hudIslandVisible?: boolean;
  // Whether the user dragged the Dynamic Island HUD to a custom position.
  readonly hudIslandCustomPosition?: boolean;
  // Whether downloaded updates automatically install once tasks stay idle.
  readonly autoInstallUpdatesWhenIdle?: boolean;
  // Deferred background engine switch state after a zero-interrupt shell restart.
  readonly deferredUpgrade?: DeferredBackgroundUpgradeState;
  // Currently configured global shortcuts (null when disabled).
  readonly quickPanelAccelerator?: string | null;
  readonly quickNoteAccelerator?: string | null;
  readonly pointChatEnabled?: boolean;
  readonly pointChatAccelerator?: string | null;
  // Number of open desktop floating pinned-card windows.
  readonly pinnedCardCount?: number;
  // Active account interface mode synced from the main window; null when the
  // main window is unloaded or signed out so other accounts are never mutated.
  readonly interfaceMode?: DesktopInterfaceMode | null;
  // Labs World Radio live playback & feature state (submenu shown only when labEnabled).
  readonly worldRadio?: WorldRadioDesktopState;
  readonly worldRadioToggleAccelerator?: string | null;
  readonly worldRadioNextAccelerator?: string | null;
  // Pure Local Air-Gapped Mode state and blocked attempt count.
  readonly airgapEnabled?: boolean;
  readonly airgapBlockedCount?: number;
  // Built-in Core Modules currently turned off in Settings > Modules.
  readonly disabledCoreModules?: readonly CoreModuleId[];
  // Lightweight host memory and orphan health summary (zero process scans).
  readonly resourceHealth?: DesktopResourceHealth;
  // Machine-level desktop mode ("full" | "gateway") and Unified Gateway summary.
  readonly appMode?: DesktopAppMode;
  readonly gatewayInstallKind?: "managed" | "standalone";
  readonly gatewayStatus?: {
    readonly running: boolean;
    readonly port: number;
    readonly baseUrl: string;
    readonly loadedModelCount: number;
  };
}

export interface TrayCounts {
  readonly needsYouCount: number;
  readonly runningCount: number;
}

export function resolveTrayCounts(
  status: StatusSummary,
  activity?: LiveTrayActivitySnapshot,
): TrayCounts {
  const isOnline = status.tone === "online" || status.tone === "busy";
  if (!isOnline) {
    return { needsYouCount: 0, runningCount: 0 };
  }
  const localRunning = sanitizeNonNegativeInt(status.running);
  if (!activity) {
    return { needsYouCount: 0, runningCount: localRunning };
  }
  return {
    needsYouCount: sanitizeNonNegativeInt(activity.needsYouCount),
    runningCount: Math.max(
      sanitizeNonNegativeInt(activity.runningCount),
      localRunning,
    ),
  };
}

// Formats the compact dual-count macOS menu bar title beside the tray icon.
export function trayTitle(input: {
  readonly status: StatusSummary;
  readonly activity?: LiveTrayActivitySnapshot;
  readonly appMode?: DesktopAppMode;
}): string {
  if (input.appMode === "gateway") return "";
  const { needsYouCount, runningCount } = resolveTrayCounts(
    input.status,
    input.activity,
  );
  if (needsYouCount > 0 && runningCount > 0) {
    return `${needsYouCount} · ${runningCount}`;
  }
  if (needsYouCount > 0) {
    return `• ${needsYouCount}`;
  }
  if (runningCount > 0) {
    return String(runningCount);
  }
  return "";
}

// Formats the cross-platform hover tooltip with dual counts or status details.
export function trayToolTip(
  input: {
    readonly status: StatusSummary;
    readonly activity?: LiveTrayActivitySnapshot;
    readonly computerUseApps?: readonly ComputerUseApp[];
    readonly unreadCount?: number;
    readonly appMode?: DesktopAppMode;
    readonly gatewayInstallKind?: "managed" | "standalone";
    readonly gatewayStatus?: TrayMenuState["gatewayStatus"];
  },
  t: Translate,
): string {
  if (input.appMode === "gateway") {
    const gw = input.gatewayStatus;
    const standalone = input.gatewayInstallKind === "standalone";
    if (gw?.running) {
      return t(
        standalone
          ? m.standaloneGatewayModeTooltipRunning
          : m.gatewayModeTooltipRunning,
        { port: standalone ? String(gw.port) : gw.port },
      );
    }
    return t(
      standalone
        ? m.standaloneGatewayModeTooltipStopped
        : m.gatewayModeTooltipStopped,
    );
  }
  const firstApp = input.computerUseApps?.[0];
  if (firstApp) {
    return t(m.tooltipComputerUse, {
      app: firstApp.appName || firstApp.bundleId,
    });
  }
  const { needsYouCount, runningCount } = resolveTrayCounts(
    input.status,
    input.activity,
  );
  const isOnline =
    input.status.tone === "online" || input.status.tone === "busy";
  if (isOnline) {
    if (needsYouCount > 0 && runningCount > 0) {
      return t(m.tooltipNeedsYouAndRunning, {
        needsYou: needsYouCount,
        running: runningCount,
      });
    }
    if (needsYouCount > 0) {
      return t(m.tooltipNeedsYou, { count: needsYouCount });
    }
    if (runningCount > 0) {
      return t(m.tooltipRunning, { count: runningCount });
    }
  }
  const base = t(m.tooltip, { status: input.status.label });
  const pending = sanitizeNonNegativeInt(input.unreadCount);
  return pending > 0
    ? `${base} · ${t(m.unreadMentions, { count: pending })}`
    : base;
}

function resolveAnotherMeName(
  activity?: LiveTrayActivitySnapshot,
): string | undefined {
  const clean = sanitizeTrayText(activity?.anotherMeName, 24);
  if (!clean || clean === "Another Me") return undefined;
  return clean;
}

function statusHeaderLabel(
  status: StatusSummary,
  counts: TrayCounts,
  t: Translate,
): string {
  const isOnline = status.tone === "online" || status.tone === "busy";
  if (!isOnline) return status.label;
  if (counts.needsYouCount > 0 && counts.runningCount > 0) {
    return t(m.statusActiveBoth, {
      needsYou: counts.needsYouCount,
      running: counts.runningCount,
    });
  }
  if (counts.needsYouCount > 0) {
    return t(m.statusNeedsYouOnly, { count: counts.needsYouCount });
  }
  if (counts.runningCount > 0) {
    return t(m.statusRunningOnly, { count: counts.runningCount });
  }
  return status.label;
}

function formatElapsed(
  startedAt: string | undefined,
  now: number,
  t: Translate,
): string | undefined {
  if (!startedAt || !Number.isFinite(now)) return undefined;
  const parsed = Date.parse(startedAt);
  if (!Number.isFinite(parsed)) return undefined;
  const diffSec = Math.max(0, Math.floor((now - parsed) / 1_000));
  if (diffSec < 60) return t(m.elapsedSeconds, { count: Math.max(1, diffSec) });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t(m.elapsedMinutes, { count: diffMin });
  return t(m.elapsedHours, { count: Math.floor(diffMin / 60) });
}

function riskLabel(riskTier: "low" | "medium" | "high", t: Translate): string {
  if (riskTier === "high") return t(m.riskHigh);
  if (riskTier === "medium") return t(m.riskMedium);
  return t(m.riskLow);
}

function formatNeedsYouItem(
  item: LiveNeedsYouPreviewItem,
  t: Translate,
): TrayMenuItem {
  const label =
    sanitizeTrayText(item.title, MAX_SUBMENU_LABEL_CHARS) || item.id;
  switch (item.kind) {
    case "decision": {
      const parts = [
        sanitizeTrayText(item.requesterName, 20),
        item.roomName && item.roomName !== item.requesterName
          ? sanitizeTrayText(item.roomName, 20)
          : "",
        riskLabel(item.riskTier, t),
      ].filter(Boolean);
      return {
        kind: "action",
        action: item.roomId ? "open-room" : "open-action-center-needs-you",
        icon: "decision",
        label,
        ...(parts.length > 0 ? { sublabel: parts.join(" · ") } : {}),
        ...(item.roomId ? { roomId: item.roomId } : {}),
      };
    }
    case "terminal": {
      const machine =
        sanitizeTrayText(item.machine, 20) ||
        (item.isRemote ? undefined : t(m.terminalMachineLocal));
      const sublabel = [machine, t(m.terminalStatusBlocked)]
        .filter(Boolean)
        .join(" · ");
      return {
        kind: "action",
        action: item.terminal
          ? "open-terminal"
          : item.roomId
            ? "open-room"
            : "open-action-center-needs-you",
        icon: "terminal",
        label,
        ...(sublabel ? { sublabel } : {}),
        ...(item.terminal ? { terminal: item.terminal } : {}),
        ...(item.roomId ? { roomId: item.roomId } : {}),
      };
    }
    case "tracking": {
      const sublabel = item.overdue
        ? t(m.trackingOverdue)
        : sanitizeTrayText(item.dueText, 24) || t(m.trackingDueSoon);
      return {
        kind: "action",
        action: "open-action-center-needs-you",
        icon: "tracking",
        label,
        sublabel,
      };
    }
    case "failed_room": {
      const parts = [
        sanitizeTrayText(item.agentName, 20),
        t(m.failedRunSubtitle),
      ].filter(Boolean);
      return {
        kind: "action",
        action: "open-room",
        icon: "failed-run",
        label,
        ...(parts.length > 0 ? { sublabel: parts.join(" · ") } : {}),
        roomId: item.roomId,
      };
    }
  }
}

function formatRunningItem(
  item: LiveRunningPreviewItem,
  now: number,
  t: Translate,
): TrayMenuItem {
  const label =
    sanitizeTrayText(item.title, MAX_SUBMENU_LABEL_CHARS) || item.id;
  switch (item.kind) {
    case "task": {
      const elapsed = formatElapsed(item.startedAt, now, t);
      const statusPart =
        item.status === "waiting_for_approval"
          ? t(m.waitingApprovalSubtitle)
          : elapsed;
      const parts = [
        sanitizeTrayText(item.assigneeName, 20),
        statusPart,
      ].filter(Boolean);
      return {
        kind: "action",
        action: "open-room",
        icon: "running",
        label,
        ...(parts.length > 0 ? { sublabel: parts.join(" · ") } : {}),
        roomId: item.roomId,
      };
    }
    case "room":
      return {
        kind: "action",
        action: "open-room",
        icon: "room",
        label,
        sublabel: t(m.activeRoomSubtitle),
        roomId: item.roomId,
      };
    case "terminal": {
      const machine =
        sanitizeTrayText(item.machine, 20) ||
        (item.isRemote ? undefined : t(m.terminalMachineLocal));
      const sublabel = [machine, t(m.terminalStatusWorking)]
        .filter(Boolean)
        .join(" · ");
      return {
        kind: "action",
        action: item.terminal
          ? "open-terminal"
          : item.roomId
            ? "open-room"
            : "open-terminal-workspace",
        icon: "terminal",
        label,
        ...(sublabel ? { sublabel } : {}),
        ...(item.terminal ? { terminal: item.terminal } : {}),
        ...(item.roomId ? { roomId: item.roomId } : {}),
      };
    }
  }
}

function formatTerminalSubmenuItem(
  term: LiveTerminalPreviewItem,
  t: Translate,
): TrayMenuItem {
  const label =
    sanitizeTrayText(term.label, MAX_SUBMENU_LABEL_CHARS) || term.address;
  const statusLabel =
    term.status === "blocked"
      ? t(m.terminalStatusBlocked)
      : t(m.terminalStatusWorking);
  const machine =
    sanitizeTrayText(term.machine, 20) ||
    (term.isRemote ? undefined : t(m.terminalMachineLocal));
  const sublabel = [machine, statusLabel].filter(Boolean).join(" · ");
  return {
    kind: "action",
    action: term.computerId ? "open-terminal" : "open-terminal-workspace",
    icon: "terminal",
    label,
    ...(sublabel ? { sublabel } : {}),
    ...(term.computerId
      ? { terminal: { computerId: term.computerId, address: term.address } }
      : {}),
  };
}

function privacyNetworkItem(
  state: TrayMenuState,
  isMac: boolean,
  t: Translate,
): TrayMenuItem {
  const privacy = state.activity?.networkPrivacy;
  const pendingApprovals = sanitizeNonNegativeInt(privacy?.pendingApprovals);
  const offDeviceBytes = sanitizeNonNegativeNumber(privacy?.offDeviceBytes);
  if (privacy?.available && pendingApprovals > 0) {
    return {
      kind: "action",
      action: "open-network-activity",
      icon: "privacy-alert",
      label: isMac
        ? t(m.privacyNetwork)
        : t(m.privacyNetworkPending, { count: pendingApprovals }),
      sublabel: t(m.privacyNetworkSublabelPending, {
        count: pendingApprovals,
      }),
      ...(isMac
        ? {
            badge: {
              type: "alerts" as const,
              count: pendingApprovals,
            },
          }
        : {}),
    };
  }
  if (privacy?.available && privacy.localOnly) {
    return {
      kind: "action",
      action: "open-network-activity",
      icon: "privacy",
      label: isMac ? t(m.privacyNetwork) : t(m.privacyNetworkLocalQuiet),
      sublabel: t(m.privacyNetworkSublabelLocal),
    };
  }
  if (privacy?.available && offDeviceBytes > 0) {
    return {
      kind: "action",
      action: "open-network-activity",
      icon: "privacy",
      label: t(m.privacyNetwork),
      sublabel: t(m.privacyNetworkSublabelActive),
    };
  }
  return {
    kind: "action",
    action: "open-network-activity",
    icon: "privacy",
    label: t(m.privacyNetwork),
  };
}

function formatTrayGbValue(bytes: number): string {
  const gb = sanitizeNonNegativeNumber(bytes) / 1024 ** 3;
  return gb.toFixed(1);
}

function formatTrayGb(bytes: number): string {
  return `${formatTrayGbValue(bytes)} GB`;
}

export function formatTrayMemorySize(bytes: number): string {
  const safe = sanitizeNonNegativeNumber(bytes);
  if (safe <= 0) return "0 MB";
  const gib = safe / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  const mib = safe / 1024 ** 2;
  if (mib >= 1) return `${Math.round(mib)} MB`;
  return "< 1 MB";
}

function resourceManagerItem(
  state: TrayMenuState,
  isMac: boolean,
  t: Translate,
): TrayMenuItem {
  const health = state.resourceHealth;
  if (!health) {
    return {
      kind: "submenu",
      icon: "resources",
      label: t(m.resourcesMenu),
      items: [
        {
          kind: "action",
          action: "run-resource-relief",
          icon: "reconnect",
          label: t(m.resourcesQuickRelief),
        },
        {
          kind: "action",
          action: "open-resource-manager",
          icon: "resources",
          label: t(m.resourcesOpenManager),
        },
      ],
    };
  }

  const used = formatTrayGbValue(health.hostRamUsedBytes);
  const total = formatTrayGb(health.hostRamTotalBytes);
  const swap = formatTrayGb(health.hostSwapUsedBytes);
  const lingerX = formatTrayMemorySize(health.totalLingerXMemoryBytes);
  const reclaimableBytes = sanitizeNonNegativeNumber(
    health.reclaimableEstimateBytes,
  );
  const orphans = sanitizeNonNegativeInt(health.knownOrphanCount);
  const activeOps = sanitizeNonNegativeInt(health.activeOperationsCount);
  const loadedModels = sanitizeNonNegativeInt(health.loadedModelsCount);

  const subItems: TrayMenuItem[] = [
    {
      kind: "label",
      label: t(m.resourcesSummaryHost, { used, total, swap }),
      sublabel: t(m.resourcesSummaryLingerX, {
        lingerX,
        activeOps,
        loadedModels,
      }),
    },
    { kind: "separator" },
    {
      kind: "action",
      action: "run-resource-relief",
      icon: "reconnect",
      label:
        reclaimableBytes > 0
          ? t(m.resourcesQuickReliefWithSize, {
              size: formatTrayMemorySize(reclaimableBytes),
            })
          : t(m.resourcesQuickRelief),
    },
    {
      kind: "action",
      action: "open-resource-manager",
      icon: "resources",
      label: t(m.resourcesOpenManager),
    },
  ];

  const isCritical = health.hostMemoryPressure === "critical";
  const isWarning = health.hostMemoryPressure === "warning";
  const elevated = isCritical || isWarning || orphans > 0;

  if (isCritical) {
    return {
      kind: "submenu",
      icon: "resources-alert",
      label: t(m.resourcesMenuCritical, { used, total }),
      sublabel: t(m.resourcesSublabelCritical, { swap }),
      ...(isMac
        ? { badge: { type: "alerts" as const, count: Math.max(1, orphans) } }
        : {}),
      items: subItems,
    };
  }

  if (elevated) {
    return {
      kind: "submenu",
      icon: "resources-alert",
      label: t(m.resourcesMenuTight, { used, total }),
      sublabel:
        orphans > 0
          ? t(m.resourcesSublabelOrphans, { count: orphans })
          : reclaimableBytes > 0
            ? t(m.resourcesSublabelReclaimable, {
                size: formatTrayMemorySize(reclaimableBytes),
              })
            : t(m.resourcesSublabelPressure),
      ...(isMac && orphans > 0
        ? { badge: { type: "alerts" as const, count: orphans } }
        : {}),
      items: subItems,
    };
  }

  return {
    kind: "submenu",
    icon: "resources",
    label: isMac
      ? t(m.resourcesMenuNormalMac, { used, total })
      : t(m.resourcesMenuNormalFull, { used, total }),
    sublabel: t(m.resourcesSublabelNormal, { lingerX }),
    items: subItems,
  };
}

function powerAwakeSubmenu(state: TrayMenuState, t: Translate): TrayMenuItem {
  const powerAwake = state.powerAwake;
  const effectiveState = powerAwake?.effectiveState ?? "idle";
  const mode: PowerAwakeMode = powerAwake?.mode ?? "prevent-app-suspension";
  const pauseOnLowBattery = powerAwake?.pauseOnLowBattery ?? true;
  const keepOnlineActive = Boolean(
    powerAwake?.keepOnlineActive || state.preventSleep,
  );

  let icon: TrayMenuIconName = "power-awake-active";
  let label = t(m.powerAwakeMenuIdle);
  let sublabel: string | undefined = t(m.powerAwakeSublabelIdle);

  switch (effectiveState) {
    case "blocking":
      icon = "power-awake-active";
      label = t(m.powerAwakeMenuActive);
      sublabel =
        powerAwake?.blockingMode === "prevent-display-sleep"
          ? t(m.powerAwakeSublabelBlockingDisplay)
          : t(m.powerAwakeSublabelBlockingSleep);
      break;
    case "paused_manual":
      icon = "power-awake-paused";
      label = t(m.powerAwakeMenuPaused);
      sublabel = keepOnlineActive
        ? t(m.powerAwakePausedKeepOnline)
        : t(m.powerAwakeClickToResume);
      break;
    case "paused_low_battery":
      icon = "power-awake-low-battery";
      label = t(m.powerAwakeMenuLowBattery);
      sublabel = keepOnlineActive ? t(m.powerAwakePausedKeepOnline) : undefined;
      break;
    case "off":
      if (keepOnlineActive) {
        icon = "keep-online";
        label = t(m.powerAwakeMenuKeepOnline);
        sublabel = undefined;
      } else {
        icon = "power-awake-paused";
        label = t(m.powerAwakeMenuOff);
        sublabel = undefined;
      }
      break;
    case "idle":
      if (keepOnlineActive) {
        icon = "keep-online";
        label = t(m.powerAwakeMenuKeepOnline);
        sublabel = t(m.preventSleepSublabel);
      } else {
        icon = "power-awake-active";
        label = t(m.powerAwakeMenuIdle);
        sublabel = t(m.powerAwakeSublabelIdle);
      }
      break;
  }

  const activePauseSection: TrayMenuItem[] =
    effectiveState === "blocking" || effectiveState === "paused_manual"
      ? [
          {
            kind: "action",
            action: "toggle-power-awake-pause",
            icon:
              effectiveState === "blocking"
                ? "power-awake-paused"
                : "power-awake-active",
            label:
              effectiveState === "blocking"
                ? t(m.powerAwakeActionPauseRun)
                : t(m.powerAwakeActionResumeRun),
          },
        ]
      : [];

  const modeSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "set-power-awake-mode",
      icon: "power-awake-active",
      label: t(m.powerAwakeModeSleep),
      radio: true,
      checked: mode === "prevent-app-suspension",
      powerAwakeMode: "prevent-app-suspension",
    },
    {
      kind: "action",
      action: "set-power-awake-mode",
      icon: "power-awake-active",
      label: t(m.powerAwakeModeDisplay),
      radio: true,
      checked: mode === "prevent-display-sleep",
      powerAwakeMode: "prevent-display-sleep",
    },
    {
      kind: "action",
      action: "set-power-awake-mode",
      icon: "power-awake-paused",
      label: t(m.powerAwakeModeOff),
      radio: true,
      checked: mode === "off",
      powerAwakeMode: "off",
    },
  ];

  const optionsSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "toggle-power-awake-low-battery",
      icon: "power-awake-low-battery",
      label: t(m.powerAwakeLowBatteryToggle),
      checked: pauseOnLowBattery,
      ...(mode === "off" ? { disabled: true } : {}),
    },
    {
      kind: "action",
      action: "toggle-prevent-sleep",
      icon: "keep-online",
      label: t(
        state.closedLid === "failed"
          ? state.preventSleep
            ? m.closedLidFailed
            : m.powerRestoreFailed
          : state.closedLid === "starting"
            ? m.closedLidStarting
            : state.closedLid
              ? m.closedLid
              : m.preventSleep,
      ),
      sublabel: t(m.preventSleepSublabel),
      checked: state.preventSleep,
    },
  ];

  const settingsSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "open-power-awake-settings",
      icon: "settings",
      label: t(m.powerAwakeSettingsLink),
    },
  ];

  return {
    kind: "submenu",
    icon,
    label,
    ...(sublabel ? { sublabel } : {}),
    items: joinMenuSections([
      activePauseSection,
      modeSection,
      optionsSection,
      settingsSection,
    ]),
  };
}

function localModelCheckupItem(
  state: TrayMenuState,
  isMac: boolean,
  t: Translate,
): TrayMenuItem | null {
  const checkup = state.activity?.localModelCheckup;
  if (!checkup) return null;
  const computerField = checkup.computerId
    ? { computerId: checkup.computerId }
    : {};

  const regressedCount = sanitizeNonNegativeInt(checkup.regressedCount);
  const actionableCount = sanitizeNonNegativeInt(checkup.actionableCount);

  if (checkup.severity === "regressed") {
    const alertCount = Math.max(1, regressedCount);
    return {
      kind: "action",
      action: "open-local-model-checkup",
      icon: "local-model-checkup-alert",
      label: isMac ? t(m.localModelCheckup) : t(m.localModelCheckupRegressed),
      sublabel: t(m.localModelCheckupSublabelRegressed),
      ...(isMac
        ? { badge: { type: "alerts" as const, count: alertCount } }
        : {}),
      ...computerField,
    };
  }

  if (checkup.severity === "critical") {
    const alertCount = Math.max(1, actionableCount);
    return {
      kind: "action",
      action: "open-local-model-checkup",
      icon: "local-model-checkup-alert",
      label: isMac ? t(m.localModelCheckup) : t(m.localModelCheckupCritical),
      sublabel: t(m.localModelCheckupSublabelCritical),
      ...(isMac
        ? { badge: { type: "alerts" as const, count: alertCount } }
        : {}),
      ...computerField,
    };
  }

  if (checkup.severity === "advisory" && actionableCount > 0) {
    return {
      kind: "action",
      action: "open-local-model-checkup",
      icon: "local-model-checkup",
      label: isMac
        ? t(m.localModelCheckup)
        : t(m.localModelCheckupAdvisory, { count: actionableCount }),
      sublabel: t(m.localModelCheckupSublabelAdvisory, {
        count: actionableCount,
      }),
      ...computerField,
    };
  }

  return null;
}

function terminalsMenuItem(
  state: TrayMenuState,
  isMac: boolean,
  t: Translate,
): TrayMenuItem {
  const terminals = state.activity?.terminals ?? [];
  if (terminals.length === 0) {
    return {
      kind: "action",
      action: "open-terminal-workspace",
      icon: "terminal",
      label: t(m.terminalsMenu),
      accelerator: "Control+`",
    };
  }
  const blockedCount = terminals.filter(
    (item) => item.status === "blocked",
  ).length;
  const badge: TrayMenuBadge =
    blockedCount > 0
      ? { type: "alerts", count: blockedCount }
      : { type: "none", content: String(terminals.length) };
  return {
    kind: "submenu",
    icon: "terminal",
    label: isMac
      ? t(m.terminalsMenu)
      : t(m.terminalsMenuWithCount, { count: terminals.length }),
    ...(isMac ? { badge } : {}),
    items: [
      ...terminals
        .slice(0, MAX_TERMINALS_SUBMENU_ITEMS)
        .map((term) => formatTerminalSubmenuItem(term, t)),
      { kind: "separator" },
      {
        kind: "action",
        action: "open-terminal-workspace",
        icon: "terminal",
        label: t(m.openTerminalWorkspace),
        accelerator: "Control+`",
      },
    ],
  };
}

function worldRadioSubmenu(
  state: TrayMenuState,
  t: Translate,
): TrayMenuItem | undefined {
  const radio = state.worldRadio;
  if (!radio?.labEnabled) return undefined;

  const items: TrayMenuItem[] = [];
  if (radio.playing || radio.buffering) {
    const stationParts = [
      sanitizeTrayText(radio.city, 20),
      sanitizeTrayText(radio.stationName, 28),
    ].filter(Boolean);
    const station = stationParts.join(" · ") || t(m.worldRadioLocalAmbient);
    const sublabel = sanitizeTrayText(radio.icyTitle, 40) || undefined;
    items.push(
      {
        kind: "label",
        label: t(m.worldRadioNowPlaying, { station }),
        ...(sublabel ? { sublabel } : {}),
      },
      { kind: "separator" },
    );
  }

  items.push(
    {
      kind: "action",
      action: "world-radio-toggle",
      icon: radio.playing ? "radio-pause" : "radio-play",
      label: radio.playing ? t(m.worldRadioPause) : t(m.worldRadioPlay),
      ...(state.worldRadioToggleAccelerator
        ? { accelerator: state.worldRadioToggleAccelerator }
        : {}),
    },
    {
      kind: "action",
      action: "world-radio-next",
      icon: "radio-next",
      label: t(m.worldRadioRoamNext),
      ...(state.worldRadioNextAccelerator
        ? { accelerator: state.worldRadioNextAccelerator }
        : {}),
    },
    { kind: "separator" },
    {
      kind: "action",
      action: "world-radio-open-stage",
      icon: "world-radio",
      label: t(m.worldRadioOpenStage),
    },
  );

  return {
    kind: "submenu",
    icon: "world-radio",
    label: t(m.worldRadioMenu),
    items,
  };
}

function airgapModeItem(state: TrayMenuState, t: Translate): TrayMenuItem {
  const enabled = Boolean(state.airgapEnabled);
  const blocked = sanitizeNonNegativeInt(state.airgapBlockedCount);
  return {
    kind: "action",
    action: "toggle-airgap",
    icon: "airgap",
    label: t(m.airgapMode),
    checked: enabled,
    ...(enabled
      ? {
          sublabel:
            blocked > 0
              ? t(m.airgapSublabelBlocked, { count: blocked })
              : t(m.airgapSublabelActive),
        }
      : {}),
  };
}

function joinMenuSections(
  sections: readonly (readonly TrayMenuItem[])[],
): TrayMenuItem[] {
  const result: TrayMenuItem[] = [];
  for (const section of sections) {
    if (section.length === 0) continue;
    if (result.length > 0) result.push({ kind: "separator" });
    result.push(...section);
  }
  return result;
}

function powerAwakeMenuItem(
  powerAwake: PowerAwakeStateSnapshot | undefined,
  t: Translate,
  isMac: boolean,
): TrayMenuItem | null {
  if (!powerAwake) return null;
  switch (powerAwake.effectiveState) {
    case "blocking":
      return {
        kind: "action",
        action: "toggle-power-awake-pause",
        icon: "power-awake-active",
        label: t(m.powerAwakeRunning),
        sublabel: t(m.powerAwakeClickToPause),
      };
    case "paused_manual": {
      const keepOnlineSuffix = powerAwake.keepOnlineActive
        ? t(m.powerAwakePausedKeepOnline)
        : undefined;
      return {
        kind: "action",
        action: "toggle-power-awake-pause",
        icon: "power-awake-paused",
        // Electron only renders `sublabel` natively on macOS; inline the Keep
        // Online notice on Linux/Windows so users still see accurate state.
        label:
          !isMac && keepOnlineSuffix
            ? `${t(m.powerAwakePaused)} · ${keepOnlineSuffix}`
            : t(m.powerAwakePaused),
        sublabel: keepOnlineSuffix ?? t(m.powerAwakeClickToResume),
      };
    }
    case "paused_low_battery": {
      const keepOnlineSuffix = powerAwake.keepOnlineActive
        ? t(m.powerAwakePausedKeepOnline)
        : undefined;
      return {
        kind: "action",
        action: "open-power-awake-settings",
        icon: "power-awake-low-battery",
        label:
          !isMac && keepOnlineSuffix
            ? `${t(m.powerAwakeLowBattery)} · ${keepOnlineSuffix}`
            : t(m.powerAwakeLowBattery),
        sublabel: keepOnlineSuffix ?? t(m.powerAwakeOpenSettings),
      };
    }
    case "idle":
    case "off":
      return null;
  }
}

function liveStatusSublabel(
  state: TrayMenuState,
  t: Translate,
): string | undefined {
  const firstApp = state.computerUseApps?.[0];
  if (firstApp) {
    const appName = sanitizeTrayText(firstApp.appName || firstApp.bundleId, 24);
    return appName ? `${t(m.computerUse)} · ${appName}` : t(m.computerUse);
  }
  const deferred = state.deferredUpgrade;
  if (deferred && deferred.phase !== "idle") {
    const version = deferred.targetVersion ?? "";
    if (deferred.phase === "switching") {
      return t(m.deferredEngineSwitching, { version });
    }
    if (deferred.phase === "failed") {
      return t(m.deferredEngineFailed);
    }
    const activeCount =
      sanitizeNonNegativeInt(deferred.activeOperations) +
      sanitizeNonNegativeInt(deferred.activeModelInvokes);
    return deferred.mode === "draining"
      ? t(m.deferredEngineDraining, { version })
      : activeCount > 0
        ? t(m.deferredEnginePending, { version, count: activeCount })
        : t(m.deferredEngineIdlePending, { version });
  }
  const health = state.resourceHealth;
  if (health?.hostMemoryPressure === "critical") {
    return t(m.liveStatusMemoryCritical, {
      used: formatTrayGbValue(health.hostRamUsedBytes),
      total: formatTrayGb(health.hostRamTotalBytes),
    });
  }
  if (state.powerAwake?.effectiveState === "blocking") {
    return t(m.powerAwakeRunning);
  }
  if (state.powerAwake?.effectiveState === "paused_manual") {
    return t(m.powerAwakePaused);
  }
  if (state.powerAwake?.effectiveState === "paused_low_battery") {
    return t(m.powerAwakeLowBattery);
  }
  if (health) {
    return t(m.liveStatusMemoryNormal, {
      used: formatTrayGbValue(health.hostRamUsedBytes),
      total: formatTrayGb(health.hostRamTotalBytes),
    });
  }
  return undefined;
}

function liveStatusSubmenu(
  state: TrayMenuState,
  counts: TrayCounts,
  anotherMeName: string | undefined,
  needsConnectionAttention: boolean,
  isMac: boolean,
  now: number,
  disabled: ReadonlySet<CoreModuleId>,
  t: Translate,
): TrayMenuItem {
  const statusItems: TrayMenuItem[] = [];

  if (needsConnectionAttention) {
    statusItems.push({
      kind: "action",
      action: "enroll",
      icon: "reconnect",
      label: state.enrolled ? t(m.reconnect) : t(m.connect),
    });
  }

  if (counts.needsYouCount > 0) {
    const previewItems = (state.activity?.needsYouItems ?? []).map((item) =>
      formatNeedsYouItem(item, t),
    );
    statusItems.push({
      kind: "submenu",
      icon: "needs-you",
      label: isMac
        ? t(m.needsYouMenu)
        : t(m.needsYouMenuWithCount, { count: counts.needsYouCount }),
      ...(isMac
        ? { badge: { type: "alerts", count: counts.needsYouCount } }
        : {}),
      items: [
        ...previewItems,
        ...(previewItems.length > 0 ? [{ kind: "separator" as const }] : []),
        {
          kind: "action",
          action: "open-action-center-needs-you",
          icon: "live-center",
          label: t(m.viewAllNeedsYou),
          accelerator: "CommandOrControl+.",
        },
      ],
    });
  }

  if (counts.runningCount > 0) {
    const previewItems = (state.activity?.runningItems ?? []).map((item) =>
      formatRunningItem(item, now, t),
    );
    const bodyItems: TrayMenuItem[] =
      previewItems.length > 0
        ? previewItems
        : [
            {
              kind: "action",
              action: "open-action-center-running",
              icon: "running",
              label: t(m.localRunningFallback, { count: counts.runningCount }),
            },
          ];
    statusItems.push({
      kind: "submenu",
      icon: "running",
      label: isMac
        ? t(m.runningMenu)
        : t(m.runningMenuWithCount, { count: counts.runningCount }),
      ...(isMac
        ? { badge: { type: "none", content: String(counts.runningCount) } }
        : {}),
      items: [
        ...bodyItems,
        { kind: "separator" },
        {
          kind: "action",
          action: "open-action-center-running",
          icon: "live-center",
          label: t(m.viewAllRunning),
        },
      ],
    });
  }

  if (
    counts.needsYouCount === 0 &&
    counts.runningCount === 0 &&
    state.enrolled &&
    state.status.tone !== "setup"
  ) {
    statusItems.push({
      kind: "action",
      action: "open-action-center",
      icon: "live-center",
      label: t(m.actionCenter),
      accelerator: "CommandOrControl+.",
    });
  }

  statusItems.push(...computerUseItems(state.computerUseApps, t));
  const awakeItem = powerAwakeMenuItem(state.powerAwake, t, isMac);
  if (awakeItem) statusItems.push(awakeItem);

  const deferredItems = deferredUpgradeItems(state.deferredUpgrade, t);

  const pinnedCount = sanitizeNonNegativeInt(state.pinnedCardCount);
  const liveToolsItems: TrayMenuItem[] = [
    ...(!disabled.has("terminal-workspace")
      ? [terminalsMenuItem(state, isMac, t)]
      : []),
    ...(!disabled.has("quick-capture")
      ? [
          {
            kind: "action" as const,
            action: "quick-dispatch" as const,
            icon: "quick-dispatch" as const,
            label: anotherMeName
              ? t(m.quickDispatchNamed, { name: anotherMeName })
              : t(m.quickDispatchDefault),
          },
        ]
      : []),
    {
      kind: "action",
      action: "open-pinned-cards",
      icon: "pinned-cards",
      label: t(m.pinnedCardsWall),
    },
    ...(pinnedCount > 0
      ? [
          {
            kind: "action" as const,
            action: "close-all-pinned-cards" as const,
            icon: "close-all" as const,
            label: t(m.closeAllPinnedCards, { count: pinnedCount }),
          },
        ]
      : []),
  ];

  const icon: TrayMenuIconName = state.computerUseApps?.length
    ? "computer-use"
    : needsConnectionAttention
      ? "reconnect"
      : counts.needsYouCount > 0
        ? "needs-you"
        : counts.runningCount > 0
          ? "running"
          : "live-center";

  const badge: TrayMenuBadge | undefined = isMac
    ? counts.needsYouCount > 0
      ? { type: "alerts", count: counts.needsYouCount }
      : counts.runningCount > 0
        ? { type: "none", content: String(counts.runningCount) }
        : undefined
    : undefined;

  const sublabel = liveStatusSublabel(state, t);

  return {
    kind: "submenu",
    icon,
    label: statusHeaderLabel(state.status, counts, t),
    ...(sublabel ? { sublabel } : {}),
    ...(badge ? { badge } : {}),
    items: joinMenuSections([statusItems, deferredItems, liveToolsItems]),
  };
}

function mobileCompanionSubmenu(t: Translate): TrayMenuItem {
  return {
    kind: "submenu",
    icon: "mobile-companion",
    label: t(m.mobileCompanionMenu),
    items: [
      {
        kind: "action",
        action: "pair-phone",
        icon: "pair-phone",
        label: t(m.mobileCompanionQuickPair),
      },
      {
        kind: "action",
        action: "mobile-companion",
        icon: "mobile-companion",
        label: t(m.mobileCompanionOpenWindow),
      },
    ],
  };
}

function safetyAndModesSubmenu(
  state: TrayMenuState,
  isMac: boolean,
  disabled: ReadonlySet<CoreModuleId>,
  t: Translate,
): TrayMenuItem {
  const radioSubmenu = worldRadioSubmenu(state, t);
  const checkupItem = localModelCheckupItem(state, isMac, t);

  const privacy = state.activity?.networkPrivacy;
  const privacyPending = privacy?.available
    ? sanitizeNonNegativeInt(privacy.pendingApprovals)
    : 0;
  const airgapEnabled = Boolean(state.airgapEnabled);
  const airgapBlocked = sanitizeNonNegativeInt(state.airgapBlockedCount);
  const health = state.resourceHealth;
  const resourceOrphans = health
    ? sanitizeNonNegativeInt(health.knownOrphanCount)
    : 0;
  const resourceCritical = health?.hostMemoryPressure === "critical";
  const resourceElevated = Boolean(
    health && (health.hostMemoryPressure !== "normal" || resourceOrphans > 0),
  );
  const resourceAlertCount = resourceCritical
    ? Math.max(1, resourceOrphans)
    : resourceOrphans;
  const checkup = state.activity?.localModelCheckup;
  const checkupUrgentCount =
    checkup?.severity === "regressed"
      ? Math.max(1, sanitizeNonNegativeInt(checkup.regressedCount))
      : checkup?.severity === "critical"
        ? Math.max(1, sanitizeNonNegativeInt(checkup.actionableCount))
        : 0;
  const urgentAlertCount =
    privacyPending + resourceAlertCount + checkupUrgentCount;

  const icon: TrayMenuIconName =
    privacyPending > 0
      ? "privacy-alert"
      : airgapEnabled
        ? "airgap"
        : resourceElevated || checkupUrgentCount > 0
          ? "resources-alert"
          : "privacy";

  const sublabel =
    privacyPending > 0
      ? t(m.privacyNetworkSublabelPending, { count: privacyPending })
      : airgapEnabled
        ? airgapBlocked > 0
          ? t(m.airgapSublabelBlocked, { count: airgapBlocked })
          : t(m.airgapSublabelActive)
        : resourceCritical && health
          ? t(m.resourcesSublabelCritical, {
              swap: formatTrayGb(health.hostSwapUsedBytes),
            })
          : resourceElevated
            ? resourceOrphans > 0
              ? t(m.resourcesSublabelOrphans, { count: resourceOrphans })
              : t(m.resourcesSublabelPressure)
            : checkup?.severity === "regressed"
              ? t(m.localModelCheckupSublabelRegressed)
              : checkup?.severity === "critical"
                ? t(m.localModelCheckupSublabelCritical)
                : undefined;

  const safetySection: TrayMenuItem[] = [
    airgapModeItem(state, t),
    privacyNetworkItem(state, isMac, t),
    resourceManagerItem(state, isMac, t),
    powerAwakeSubmenu(state, t),
    ...(checkupItem ? [checkupItem] : []),
  ];

  const devicesAndSurfacesSection: TrayMenuItem[] = [
    ...(!disabled.has("hud-island")
      ? [
          {
            kind: "action" as const,
            action: "toggle-hud-island" as const,
            icon: "hud-island" as const,
            label: t(m.hudIsland),
            checked: Boolean(state.hudIslandVisible),
          },
        ]
      : []),
    ...(!disabled.has("hud-island") &&
    (state.hudIslandVisible || state.hudIslandCustomPosition)
      ? [
          {
            kind: "action" as const,
            action: "reset-hud-island-position" as const,
            icon: "reset-position" as const,
            label: t(m.resetHudPosition),
          },
        ]
      : []),
    ...(!disabled.has("companion-mesh") ? [mobileCompanionSubmenu(t)] : []),
    ...(radioSubmenu ? [radioSubmenu] : []),
  ];

  const interfaceModeSection: TrayMenuItem[] =
    state.interfaceMode === "simple" || state.interfaceMode === "expert"
      ? [
          {
            kind: "action",
            action: "set-interface-mode",
            icon: "interface-simple",
            label: t(m.interfaceModeSimple),
            radio: true,
            checked:
              state.appMode !== "gateway" && state.interfaceMode === "simple",
            interfaceMode: "simple",
          },
          {
            kind: "action",
            action: "set-interface-mode",
            icon: "interface-expert",
            label: t(m.interfaceModeExpert),
            radio: true,
            checked:
              state.appMode !== "gateway" && state.interfaceMode === "expert",
            interfaceMode: "expert",
          },
          {
            kind: "action",
            action: "enter-gateway-mode",
            icon: "gateway-mode",
            label: t(m.interfaceModeGateway),
            radio: true,
            checked: state.appMode === "gateway",
          },
        ]
      : [
          {
            kind: "label",
            label: t(m.interfaceModeUnavailable),
          },
          {
            kind: "action",
            action: "enter-gateway-mode",
            icon: "gateway-mode",
            label: t(m.interfaceModeGateway),
            radio: true,
            checked: state.appMode === "gateway",
          },
        ];

  return {
    kind: "submenu",
    icon,
    label: t(m.safetyAndModes),
    ...(sublabel ? { sublabel } : {}),
    ...(isMac && urgentAlertCount > 0
      ? { badge: { type: "alerts", count: urgentAlertCount } }
      : {}),
    items: joinMenuSections([
      safetySection,
      devicesAndSurfacesSection,
      interfaceModeSection,
    ]),
  };
}

function updateSummarySublabel(
  update: TrayMenuState["update"],
  autoInstallUpdatesWhenIdle: boolean | undefined,
  t: Translate,
): string | undefined {
  if (!update || update.kind === "idle") return undefined;
  const isServiceUpdate = update.scope === "web" || update.scope === "backend";
  const autoInstallEnabled = autoInstallUpdatesWhenIdle !== false;
  switch (update.kind) {
    case "ready":
      return isServiceUpdate
        ? t(m.updateServices)
        : t(m.restartToUpdate, { version: update.version });
    case "available":
      return t(m.download, { version: update.version });
    case "waiting":
      return isServiceUpdate
        ? t(autoInstallEnabled ? m.serviceAutoWaiting : m.serviceWaiting)
        : t(autoInstallEnabled ? m.autoWaiting : m.waiting, {
            version: update.version,
          });
    case "downloading":
      return isServiceUpdate
        ? t(m.serviceDownloading)
        : t(m.downloading, { version: update.version });
    case "checking":
      return t(m.checkingForUpdates);
    case "installing":
      return isServiceUpdate ? t(m.serviceInstalling) : undefined;
    case "failed":
      return t(
        update.phase === "check" ? m.checkForUpdatesAgain : m.tryUpdatingAgain,
      );
  }
}

function settingsAndDiagnosticsSubmenu(
  state: TrayMenuState,
  elevateConnectionAction: boolean,
  t: Translate,
): TrayMenuItem {
  const updateNeedsAttention =
    state.update?.kind === "ready" ||
    state.update?.kind === "available" ||
    state.update?.kind === "waiting" ||
    state.update?.kind === "failed";
  const sublabel = updateSummarySublabel(
    state.update,
    state.autoInstallUpdatesWhenIdle,
    t,
  );

  const settingsAndUpdatesSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "open-settings",
      icon: "settings",
      label: t(m.settings),
      accelerator: "CommandOrControl+,",
    },
    ...updateItems(state.update, state.autoInstallUpdatesWhenIdle, t),
    ...(!elevateConnectionAction
      ? [
          {
            kind: "action" as const,
            action: "enroll" as const,
            icon: "reconnect" as const,
            label: state.enrolled ? t(m.reconnect) : t(m.connect),
          },
        ]
      : []),
  ];

  const aboutAndGuidesSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "open-about",
      icon: "about",
      label: t(m.about),
      ...(state.appVersion ? { sublabel: `v${state.appVersion}` } : {}),
    },
    {
      kind: "action",
      action: "open-evolution-atlas",
      icon: "evolution-atlas",
      label: t(m.evolutionAtlas),
    },
    {
      kind: "action",
      action: "open-onboarding",
      icon: "onboarding",
      label: t(m.gettingStarted),
    },
  ];

  const diagnosticsSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "show-logs",
      icon: "logs",
      label: t(m.showLogs),
    },
    {
      kind: "action",
      action: "copy-recent-logs",
      icon: "copy-logs",
      label: t(m.copyRecentLogs),
    },
    {
      kind: "action",
      action: "save-diagnostics",
      icon: "diagnostics",
      label: t(m.saveDiagnostics),
    },
    ...(state.canSendDiagnostics
      ? [
          {
            kind: "action" as const,
            action: "send-diagnostics" as const,
            icon: "send-diagnostics" as const,
            label: t(m.sendDiagnostics),
          },
        ]
      : []),
  ];

  return {
    kind: "submenu",
    icon: updateNeedsAttention ? "update" : "settings",
    label: t(m.settingsAndDiagnostics),
    ...(sublabel ? { sublabel } : {}),
    items: joinMenuSections([
      settingsAndUpdatesSection,
      aboutAndGuidesSection,
      diagnosticsSection,
    ]),
  };
}

function gatewayModeTrayMenu(
  state: TrayMenuState,
  isMac: boolean,
  t: Translate,
): TrayMenuItem[] {
  const gw = state.gatewayStatus;
  const isStandalone = state.gatewayInstallKind === "standalone";
  const running = Boolean(gw?.running);
  const port = gw?.port ?? 23333;
  const baseUrl = gw?.baseUrl || `http://127.0.0.1:${port}/v1`;
  const loadedCount = sanitizeNonNegativeInt(gw?.loadedModelCount);

  const baseSublabel = isStandalone
    ? loadedCount > 0
      ? t(m.standaloneGatewayModeSublabelLoaded, { count: loadedCount })
      : t(m.standaloneGatewayModeSublabelZeroDb)
    : loadedCount > 0
      ? t(m.gatewayModeSublabelLoaded, { count: loadedCount })
      : t(m.gatewayModeSublabelLowMem);
  const awakeHeaderSuffix =
    state.powerAwake?.effectiveState === "blocking"
      ? t(m.powerAwakeShortActive)
      : state.powerAwake?.effectiveState === "paused_manual"
        ? t(m.powerAwakeShortPaused)
        : state.powerAwake?.effectiveState === "paused_low_battery"
          ? t(m.powerAwakeShortLowBattery)
          : undefined;
  const headerSection: TrayMenuItem[] = [
    {
      kind: "label",
      label: isStandalone
        ? running
          ? t(m.standaloneGatewayModeStatusRunning, { port: String(port) })
          : t(m.standaloneGatewayModeStatusStopped)
        : running
          ? t(m.gatewayModeStatusRunning, { port })
          : t(m.gatewayModeStatusStopped),
      sublabel: awakeHeaderSuffix
        ? `${baseSublabel} · ${awakeHeaderSuffix}`
        : baseSublabel,
    },
  ];

  const primarySection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "open-gateway-console",
      icon: "open-app",
      label: t(m.openGatewayConsole),
    },
    running
      ? {
          kind: "action",
          action: "stop-unified-gateway",
          icon: "gateway-stop",
          label: t(m.stopUnifiedGateway),
        }
      : {
          kind: "action",
          action: "start-unified-gateway",
          icon: "gateway-start",
          label: t(m.startUnifiedGateway),
        },
    {
      kind: "action",
      action: "copy-gateway-base-url",
      icon: "gateway-copy-url",
      label: t(m.copyGatewayBaseUrl),
      sublabel: baseUrl,
    },
  ];

  const airgapEnabled = Boolean(state.airgapEnabled);
  const airgapBlocked = sanitizeNonNegativeInt(state.airgapBlockedCount);
  const gatewayHealth = state.resourceHealth;
  const gatewayOrphans = gatewayHealth
    ? sanitizeNonNegativeInt(gatewayHealth.knownOrphanCount)
    : 0;
  const gatewayResourceCritical =
    gatewayHealth?.hostMemoryPressure === "critical";
  const gatewayResourceAlertCount = gatewayResourceCritical
    ? Math.max(1, gatewayOrphans)
    : gatewayOrphans;
  const gatewayAwakeItem = powerAwakeMenuItem(
    state.powerAwake,
    t,
    (state.platform ?? process.platform) === "darwin",
  );
  const modesSubmenu: TrayMenuItem = {
    kind: "submenu",
    icon: airgapEnabled
      ? "airgap"
      : gatewayResourceCritical || gatewayOrphans > 0
        ? "resources-alert"
        : "gateway-mode",
    label: t(m.safetyAndModes),
    ...(airgapEnabled
      ? {
          sublabel:
            airgapBlocked > 0
              ? t(m.airgapSublabelBlocked, { count: airgapBlocked })
              : t(m.airgapSublabelActive),
        }
      : gatewayResourceCritical && gatewayHealth
        ? {
            sublabel: t(m.resourcesSublabelCritical, {
              swap: formatTrayGb(gatewayHealth.hostSwapUsedBytes),
            }),
          }
        : state.powerAwake?.effectiveState === "blocking"
          ? { sublabel: t(m.powerAwakeRunning) }
          : state.powerAwake?.effectiveState === "paused_manual"
            ? { sublabel: t(m.powerAwakePaused) }
            : state.powerAwake?.effectiveState === "paused_low_battery"
              ? { sublabel: t(m.powerAwakeLowBattery) }
              : {}),
    ...(isMac && gatewayResourceAlertCount > 0
      ? { badge: { type: "alerts" as const, count: gatewayResourceAlertCount } }
      : {}),
    items: joinMenuSections([
      [
        airgapModeItem(state, t),
        resourceManagerItem(state, isMac, t),
        powerAwakeSubmenu(state, t),
        ...(gatewayAwakeItem ? [gatewayAwakeItem] : []),
      ],
      isStandalone
        ? [
            {
              kind: "action",
              action: "open-gateway-console",
              icon: "gateway-mode",
              label: t(m.standaloneGatewayModeMenuItem),
              radio: true,
              checked: true,
            },
          ]
        : [
            {
              kind: "action",
              action: "set-interface-mode",
              icon: "interface-simple",
              label: t(m.interfaceModeSimple),
              radio: true,
              checked: false,
              interfaceMode: "simple",
            },
            {
              kind: "action",
              action: "set-interface-mode",
              icon: "interface-expert",
              label: t(m.interfaceModeExpert),
              radio: true,
              checked: false,
              interfaceMode: "expert",
            },
            {
              kind: "action",
              action: "open-gateway-console",
              icon: "gateway-mode",
              label: t(m.interfaceModeGateway),
              radio: true,
              checked: true,
            },
          ],
    ]),
  };

  const modeSection: TrayMenuItem[] = [
    modesSubmenu,
    isStandalone
      ? {
          kind: "action",
          action: "upgrade-standalone-to-full",
          icon: "upgrade-full-mode",
          label: t(m.upgradeToFullLinger),
        }
      : {
          kind: "action",
          action: "exit-gateway-mode",
          icon: "return-full-mode",
          label: t(m.returnToFullLinger),
        },
  ];

  const footerSection: TrayMenuItem[] = [
    {
      kind: "action",
      action: "save-diagnostics",
      icon: "diagnostics",
      label: t(m.saveDiagnostics),
    },
    {
      kind: "action",
      action: "quit",
      icon: "quit",
      label: t(m.quit),
      ...(isMac ? { accelerator: "Command+Q" } : {}),
    },
  ];

  return joinMenuSections([
    headerSection,
    primarySection,
    modeSection,
    footerSection,
  ]);
}

// Builds the slimmed native tray menu template (at most 8 top-level items):
// 1) Live status & activity summary submenu
// 2) High-frequency launch & quick capture (Open / Quick Ask / Point & Chat / New Note)
// 3) Safety & Modes submenu (airgap, privacy, resources, power, surfaces, companion, mode)
// 4) Settings & Diagnostics submenu + Quit
export const trayMenu = (
  state: TrayMenuState,
  t: Translate,
): TrayMenuItem[] => {
  const isMac = (state.platform ?? process.platform) === "darwin";
  if (state.appMode === "gateway") {
    return gatewayModeTrayMenu(state, isMac, t);
  }
  const now = sanitizeFiniteTimestamp(state.now);
  const disabledModules = new Set<CoreModuleId>(
    state.disabledCoreModules ?? [],
  );
  const counts = resolveTrayCounts(state.status, state.activity);
  const anotherMeName = resolveAnotherMeName(state.activity);
  const needsConnectionAttention =
    !state.enrolled ||
    state.status.tone === "setup" ||
    state.status.tone === "offline" ||
    state.status.tone === "error";

  // Group 1: Live status & pending activity summary (1 top-level row).
  const group1: TrayMenuItem[] = [
    liveStatusSubmenu(
      state,
      counts,
      anotherMeName,
      needsConnectionAttention,
      isMac,
      now,
      disabledModules,
      t,
    ),
  ];

  // Group 2: Primary launch & quick capture (1–4 top-level rows).
  const group2: TrayMenuItem[] = [
    { kind: "action", action: "open", icon: "open-app", label: t(m.open) },
    ...(!disabledModules.has("quick-capture")
      ? [
          {
            kind: "action" as const,
            action: "quick-panel" as const,
            icon: "quick-ask" as const,
            label: anotherMeName
              ? t(m.quickAskNamed, { name: anotherMeName })
              : t(m.quickAskDefault),
            ...(state.quickPanelAccelerator
              ? { accelerator: state.quickPanelAccelerator }
              : {}),
          },
          ...(state.pointChatEnabled === true ||
          (state.pointChatEnabled === undefined &&
            state.pointChatAccelerator !== undefined)
            ? [
                {
                  kind: "action" as const,
                  action: "point-chat" as const,
                  icon: "point-chat" as const,
                  label: t(m.pointChat),
                  ...(state.pointChatAccelerator
                    ? { accelerator: state.pointChatAccelerator }
                    : {}),
                },
              ]
            : []),
          {
            kind: "action" as const,
            action: "quick-note" as const,
            icon: "quick-note" as const,
            label: t(m.newNote),
            ...(state.quickNoteAccelerator
              ? { accelerator: state.quickNoteAccelerator }
              : {}),
          },
        ]
      : []),
  ];

  // Group 3: Safety, privacy, power, devices & interface modes (1 top-level row).
  const group3: TrayMenuItem[] = [
    safetyAndModesSubmenu(state, isMac, disabledModules, t),
  ];

  // Group 4: Settings, updates, diagnostics & quit (2 top-level rows).
  const group4: TrayMenuItem[] = [
    settingsAndDiagnosticsSubmenu(state, needsConnectionAttention, t),
    {
      kind: "action",
      action: "quit",
      icon: "quit",
      label: t(m.quit),
      ...(isMac ? { accelerator: "Command+Q" } : {}),
    },
  ];

  return joinMenuSections([group1, group2, group3, group4]);
};

function computerUseItems(
  apps: TrayMenuState["computerUseApps"],
  t: Translate,
): TrayMenuItem[] {
  if (!apps || apps.length === 0) return [];
  const entries: TrayMenuItem[] = apps.map((app) => ({
    kind: "action",
    action: "stop-computer-use-app",
    icon: "stop",
    label: t(m.stopUsingApp, { app: app.appName || app.bundleId }),
    app,
  }));
  if (apps.length > 1) {
    entries.push(
      { kind: "separator" },
      {
        kind: "action",
        action: "stop-all-computer-use",
        icon: "stop-all",
        label: t(m.stopAllComputerUse),
      },
    );
  }
  return [
    {
      kind: "submenu",
      label: t(m.computerUse),
      icon: "computer-use",
      items: entries,
    },
  ];
}

function deferredUpgradeItems(
  deferred: TrayMenuState["deferredUpgrade"],
  t: Translate,
): TrayMenuItem[] {
  if (!deferred || deferred.phase === "idle") return [];
  const version = deferred.targetVersion ?? "";
  const activeCount =
    sanitizeNonNegativeInt(deferred.activeOperations) +
    sanitizeNonNegativeInt(deferred.activeModelInvokes);
  if (deferred.phase === "switching") {
    return [
      {
        kind: "label",
        label: t(m.deferredEngineSwitching, { version }),
      },
    ];
  }
  if (deferred.phase === "failed") {
    return [
      {
        kind: "label",
        label: t(m.deferredEngineFailed),
      },
      {
        kind: "action",
        action: "drain-background-engine",
        icon: "engine-drain",
        label: t(m.deferredEngineDrainAction),
      },
      {
        kind: "action",
        action: "force-switch-background-engine",
        icon: "force-switch",
        label: t(m.deferredEngineForceAction),
      },
    ];
  }
  const statusLabel =
    deferred.mode === "draining"
      ? t(m.deferredEngineDraining, { version })
      : activeCount > 0
        ? t(m.deferredEnginePending, { version, count: activeCount })
        : t(m.deferredEngineIdlePending, { version });
  return [
    { kind: "label", label: statusLabel },
    deferred.mode === "draining"
      ? {
          kind: "action",
          action: "cancel-background-engine-drain",
          icon: "cancel",
          label: t(m.deferredEngineCancelDrainAction),
        }
      : {
          kind: "action",
          action: "drain-background-engine",
          icon: "engine-drain",
          label: t(m.deferredEngineDrainAction),
        },
    {
      kind: "action",
      action: "force-switch-background-engine",
      icon: "force-switch",
      label: t(m.deferredEngineForceAction),
    },
  ];
}

const updateItems = (
  update: TrayMenuState["update"],
  autoInstallUpdatesWhenIdle: boolean | undefined,
  t: Translate,
): TrayMenuItem[] => {
  const isServiceUpdate =
    update?.scope === "web" || update?.scope === "backend";
  const autoInstallEnabled = autoInstallUpdatesWhenIdle !== false;
  switch (update?.kind) {
    case "idle":
      return [
        {
          kind: "action",
          action: "check-update",
          icon: "update",
          label: t(m.checkForUpdates),
        },
      ];
    case "checking":
      return [
        {
          kind: "label",
          label: t(m.checkingForUpdates),
        },
      ];
    case "downloading":
      return [
        {
          kind: "label",
          label: isServiceUpdate
            ? t(m.serviceDownloading)
            : t(m.downloading, { version: update.version }),
        },
      ];
    case "ready":
      return [
        {
          kind: "action",
          action: "install-update",
          icon: "update",
          label: isServiceUpdate
            ? t(m.updateServices)
            : t(m.restartToUpdate, { version: update.version }),
        },
      ];
    case "waiting":
      return [
        {
          kind: "label",
          label: isServiceUpdate
            ? t(autoInstallEnabled ? m.serviceAutoWaiting : m.serviceWaiting)
            : t(autoInstallEnabled ? m.autoWaiting : m.waiting, {
                version: update.version,
              }),
        },
        {
          kind: "action",
          action: "install-update-now",
          icon: "update",
          label: isServiceUpdate
            ? t(m.stopTasksAndUpdateServicesNow)
            : t(m.stopTasksAndUpdateNow, { version: update.version }),
        },
        {
          kind: "action",
          action: "cancel-update-wait",
          icon: "cancel",
          label: t(m.cancelUpdateWait),
        },
      ];
    case "installing":
      return isServiceUpdate
        ? [{ kind: "label", label: t(m.serviceInstalling) }]
        : [];
    case "available":
      return [
        {
          kind: "action",
          action: "install-update",
          icon: "update",
          label: t(m.download, { version: update.version }),
        },
      ];
    case "failed": {
      const isCheckFailure = update.phase === "check";
      return [
        {
          kind: "label",
          label: t(isCheckFailure ? m.updateCheckFailed : m.updateFailed),
        },
        {
          kind: "action",
          action: "check-update",
          icon: "update",
          label: t(
            isCheckFailure ? m.checkForUpdatesAgain : m.tryUpdatingAgain,
          ),
        },
      ];
    }
    default:
      return [];
  }
};

// The notification for an update once it is ready or available; clicking it
// does what the tray's update item does.
export function updateNotice(
  update: AnnouncedUpdate,
  t: Translate,
): {
  title: string;
  body: string;
} {
  const values = { version: update.version };
  if (update.kind === "available")
    return { title: t(m.availableTitle), body: t(m.available, values) };
  return { title: t(m.readyTitle), body: t(m.ready, values) };
}
