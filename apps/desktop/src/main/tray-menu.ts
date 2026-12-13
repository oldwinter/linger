import type { Translate } from "../i18n/language.js";
import type {
  DeferredBackgroundUpgradeState,
  UpdateScope,
} from "../shared/api.js";
import type { ComputerUseApp } from "./computer-daemon.js";
import type { StatusSummary } from "./status.js";
import { trayMessages as m } from "./tray.messages.js";
import type { AnnouncedUpdate, UpdateState } from "./updater.js";

export const ACTION_CENTER_NAVIGATE_PATH = "/__action-center";
export const ACTION_CENTER_RUNNING_NAVIGATE_PATH =
  "/__action-center?tab=running";

export type TrayUpdateState = UpdateState & {
  readonly scope?: UpdateScope;
};

export type TrayAction =
  | "enroll"
  | "open"
  | "open-action-center"
  | "open-action-center-running"
  | "quick-panel"
  | "quick-note"
  | "mobile-companion"
  | "toggle-hud-island"
  | "reset-hud-island-position"
  | "toggle-prevent-sleep"
  | "stop-computer-use-app"
  | "stop-all-computer-use"
  | "install-update"
  | "install-update-now"
  | "cancel-update-wait"
  | "check-update"
  | "drain-background-engine"
  | "cancel-background-engine-drain"
  | "force-switch-background-engine"
  | "show-logs"
  | "save-diagnostics"
  | "send-diagnostics"
  | "quit";

export type TrayMenuItem =
  | { readonly kind: "label"; readonly label: string }
  | { readonly kind: "separator" }
  | {
      readonly kind: "action";
      readonly action: TrayAction;
      readonly label: string;
      readonly checked?: boolean;
      readonly app?: ComputerUseApp;
    }
  | {
      readonly kind: "submenu";
      readonly label: string;
      readonly icon?: "computer-use";
      readonly items: readonly TrayMenuItem[];
    };

export interface TrayMenuState {
  readonly status: StatusSummary;
  readonly preventSleep: boolean;
  readonly enrolled: boolean;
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
}

// The tray menu. Items for features that do not exist yet
// (pause, approvals) are added with those features.
export const trayMenu = (
  state: TrayMenuState,
  t: Translate,
): TrayMenuItem[] => {
  const hasRunningTasks =
    state.status.tone === "busy" && state.status.running > 0;
  return [
    { kind: "label", label: state.status.label },
    ...(hasRunningTasks
      ? [
          {
            kind: "action" as const,
            action: "open-action-center-running" as const,
            label: t(m.viewRunningTasks, { count: state.status.running }),
          },
        ]
      : []),
    ...computerUseItems(state.computerUseApps, t),
    ...deferredUpgradeItems(state.deferredUpgrade, t),
    ...updateItems(state.update, state.autoInstallUpdatesWhenIdle, t),
    { kind: "separator" },
    { kind: "action", action: "open", label: t(m.open) },
    // Quick Ask / Dispatch / Capture without opening the main window.
    { kind: "action", action: "quick-panel", label: t(m.quickAsk) },
    { kind: "action", action: "quick-note", label: t(m.newNote) },
    ...(!hasRunningTasks && state.enrolled && state.status.tone !== "setup"
      ? [
          {
            kind: "action" as const,
            action: "open-action-center" as const,
            label: t(m.actionCenter),
          },
        ]
      : []),
    // Reconnecting re-enrolls the same computer, e.g. after its credential
    // was rejected or the server moved.
    {
      kind: "action",
      action: "enroll",
      label: state.enrolled ? t(m.reconnect) : t(m.connect),
    },
    {
      kind: "action",
      action: "toggle-prevent-sleep",
      label: t(m.preventSleep),
      checked: state.preventSleep,
    },
    {
      kind: "action",
      action: "mobile-companion",
      label: t(m.mobileCompanion),
    },
    {
      kind: "action",
      action: "toggle-hud-island",
      label: t(m.hudIsland),
      checked: Boolean(state.hudIslandVisible),
    },
    ...(state.hudIslandVisible || state.hudIslandCustomPosition
      ? [
          {
            kind: "action" as const,
            action: "reset-hud-island-position" as const,
            label: t(m.resetHudPosition),
          },
        ]
      : []),
    { kind: "separator" },
    // What to send when something goes wrong.
    { kind: "action", action: "show-logs", label: t(m.showLogs) },
    {
      kind: "action",
      action: "save-diagnostics",
      label: t(m.saveDiagnostics),
    },
    ...(state.canSendDiagnostics
      ? [
          {
            kind: "action" as const,
            action: "send-diagnostics" as const,
            label: t(m.sendDiagnostics),
          },
        ]
      : []),
    { kind: "separator" },
    // Tasks run in the app, so quitting takes the computer offline.
    { kind: "action", action: "quit", label: t(m.quit) },
  ];
};

// Long native errors would stretch the menu; the log has the full text.
const REASON_LENGTH = 80;

function computerUseItems(
  apps: TrayMenuState["computerUseApps"],
  t: Translate,
): TrayMenuItem[] {
  if (!apps || apps.length === 0) return [];
  const entries: TrayMenuItem[] = apps.map((app) => ({
    kind: "action",
    action: "stop-computer-use-app",
    label: t(m.stopUsingApp, { app: app.appName || app.bundleId }),
    app,
  }));
  if (apps.length > 1) {
    entries.push(
      { kind: "separator" },
      {
        kind: "action",
        action: "stop-all-computer-use",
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
  const activeCount = deferred.activeOperations + deferred.activeModelInvokes;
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
        label: t(m.deferredEngineDrainAction),
      },
      {
        kind: "action",
        action: "force-switch-background-engine",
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
          label: t(m.deferredEngineCancelDrainAction),
        }
      : {
          kind: "action",
          action: "drain-background-engine",
          label: t(m.deferredEngineDrainAction),
        },
    {
      kind: "action",
      action: "force-switch-background-engine",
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
          label: isServiceUpdate
            ? t(m.stopTasksAndUpdateServicesNow)
            : t(m.stopTasksAndUpdateNow, { version: update.version }),
        },
        {
          kind: "action",
          action: "cancel-update-wait",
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
          label: t(m.download, { version: update.version }),
        },
      ];
    case "failed": {
      const reason =
        update.error.length > REASON_LENGTH
          ? `${update.error.slice(0, REASON_LENGTH - 1)}…`
          : update.error;
      return [
        { kind: "label", label: t(m.updateFailed, { reason }) },
        {
          kind: "action",
          action: "check-update",
          label: t(m.tryUpdatingAgain),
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
