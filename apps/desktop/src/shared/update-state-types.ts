export type UpdateScope = "shell" | "backend" | "web" | "localmodels";

export type UpdateActionKind =
  | "reload-page"
  | "restart-services"
  | "restart-app"
  | "download-shell"
  | "hot-swap-localmodels";

export type DesktopUpdateWaitingReason =
  | "active_tasks"
  | "voice_active"
  | "breaking_update"
  | "unsafe_runtime_path"
  | "platform_unsupported"
  | "incompatible_protocol"
  | "incompatible_backend"
  | "daemon_not_detachable"
  | "desktop_owned_runtime_proxy";

export type DeferredBackgroundUpgradeMode = "natural_idle" | "draining";

export type DeferredBackgroundUpgradePhase =
  | "idle"
  | "pending"
  | "switching"
  | "failed";

export interface DeferredBackgroundUpgradeState {
  readonly phase: DeferredBackgroundUpgradePhase;
  readonly mode: DeferredBackgroundUpgradeMode;
  readonly runningVersion?: string;
  readonly targetVersion?: string;
  readonly activeOperations: number;
  readonly activeModelInvokes: number;
  readonly pendingComponents: readonly ("backend" | "daemon" | "seed")[];
  readonly debounceEndsAt?: string;
  readonly error?: string;
}

export type DesktopUpdateFailurePhase = "check" | "download" | "install";

export type DesktopUpdateFailureCode =
  | "network"
  | "server"
  | "locked"
  | "disk_full"
  | "permission"
  | "unknown";

export type DesktopUpdateErrorKind =
  | "network"
  | "verification"
  | "http"
  | "unknown";

export interface DesktopUpdateOpenPanelPayload {
  readonly source: "app-menu" | "tray";
  readonly checkStarted?: boolean;
}

export interface DesktopUpdateFailedState {
  readonly kind: "failed";
  readonly error: string;
  readonly phase?: DesktopUpdateFailurePhase;
  readonly errorCode?: DesktopUpdateFailureCode;
  readonly lockingApps?: readonly string[];
  readonly failedVersion?: string;
  readonly version?: string;
  readonly errorKind?: DesktopUpdateErrorKind;
  readonly resumedBytes?: number;
  readonly bytesTotal?: number;
  readonly attempts?: number;
}

export interface DesktopUpdateDownloadProgress {
  readonly bytesDownloaded: number;
  readonly bytesTotal: number;
  readonly bytesPerSecond?: number;
  readonly changedModules?: readonly string[];
  readonly resumedBytes?: number;
  readonly retrying?: boolean;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly errorKind?: DesktopUpdateErrorKind;
  readonly errorMessage?: string;
}

// The updater's progress as the page sees it; the same states the tray shows.
export type DesktopUpdateState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | {
      readonly kind:
        | "downloading"
        | "ready"
        | "waiting"
        | "installing"
        | "available";
      readonly version: string;
      readonly scope?: UpdateScope;
      readonly action?: UpdateActionKind;
      readonly waitingReason?: DesktopUpdateWaitingReason;
      readonly downloadPending?: boolean;
      readonly packageSize?: number;
      readonly progress?: DesktopUpdateDownloadProgress;
    }
  | DesktopUpdateFailedState;
