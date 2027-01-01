import { useEffect, useState } from "react";

// The desktop app's updater (`window.lingerDesktop.update`), in the states
// its tray shows.
export type DesktopUpdateScope = "web" | "backend" | "shell";

export type DesktopUpdateActionKind =
  | "reload-page"
  | "restart-services"
  | "restart-app"
  | "download-shell";

export type DesktopUpdateErrorKind =
  | "network"
  | "verification"
  | "http"
  | "unknown";

export interface DesktopUpdateOpenPanelPayload {
  readonly source: "app-menu" | "tray";
  readonly checkStarted?: boolean;
}

export interface DesktopUpdateProgress {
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

export type DesktopChangelogModule =
  | "rooms"
  | "wiki"
  | "studio"
  | "briefing"
  | "models"
  | "voice"
  | "shortcuts"
  | "settings"
  | "apps"
  | "computers";

export interface DesktopChangelogHighlight {
  readonly icon?: string;
  readonly title: string;
  readonly summary: string;
  readonly image?: string;
  readonly module?: DesktopChangelogModule;
  readonly actionPath?: string;
}

export interface DesktopChangelogLocaleBlock {
  readonly headline: string;
  readonly summary?: string;
  readonly highlights: readonly DesktopChangelogHighlight[];
  readonly fixes: readonly string[];
}

export interface DesktopChangelogEntry {
  readonly version: string;
  readonly publishedAt: string;
  readonly zh: DesktopChangelogLocaleBlock;
  readonly en: DesktopChangelogLocaleBlock;
}

export interface DesktopChangelogFeed {
  readonly schema: 1;
  readonly generatedAt: string;
  readonly releases: readonly DesktopChangelogEntry[];
}

export type DesktopReleaseChannel = "stable" | "daily" | "latest";
export type DesktopUpdateCheckIntervalMinutes = 60 | 360 | 720 | 1440;
export type DesktopAboutPathTarget =
  | "config"
  | "logs"
  | "localHome"
  | "updates";
export type DesktopAboutLinkTarget =
  | "repo"
  | "releases"
  | "issues"
  | "upstream"
  | "license"
  | "notice";

export interface DesktopUpdateDiagnosticsSnapshot {
  readonly lastCheckedAt?: string;
  readonly lastSucceededAt?: string;
  readonly lastChannel?: DesktopReleaseChannel;
  readonly lastManifestUrl?: string;
  readonly consecutiveFailures: number;
  readonly suppressedFailures: number;
  readonly escalated: boolean;
  readonly lastError?: string;
  readonly lastErrorCategory?: string;
  readonly lastErrorHost?: string;
  readonly lastHttpStatus?: number;
  readonly lastUpdateInstall?: {
    readonly version: string;
    readonly installedAt: string;
    readonly forced?: boolean;
    readonly recoveredAt?: string;
  };
}

export interface DesktopAboutInfo {
  readonly shellVersion: string;
  readonly appVersion: string;
  readonly electronVersion: string;
  readonly nodeVersion: string;
  readonly chromeVersion: string;
  readonly platform: "darwin" | "win32" | "linux";
  readonly arch: string;
  readonly osRelease: string;
  readonly isPackaged: boolean;
  readonly channel: DesktopReleaseChannel;
  readonly autoCheckUpdates: boolean;
  readonly updateCheckIntervalMinutes: DesktopUpdateCheckIntervalMinutes;
  readonly autoDownloadUpdates: boolean;
  readonly autoInstallUpdatesWhenIdle: boolean;
  readonly updateFeedUrl: string;
  readonly defaultUpdateFeedUrl: string;
  readonly customUpdateFeedUrl?: string;
  readonly updateFeedFromEnv: boolean;
  readonly updateMirrorUrl?: string;
  readonly serverUrl?: string;
  readonly serverMode: "local" | "remote";
  readonly computerId?: string;
  readonly installId?: string;
  readonly daemonRuntime: string;
  readonly daemonBridge: string;
  readonly activeOperations: number;
  readonly paths: {
    readonly userData: string;
    readonly configFile: string;
    readonly logsDir: string;
    readonly updatesDir: string;
    readonly localHome?: string;
  };
  readonly updateDiagnostics: DesktopUpdateDiagnosticsSnapshot;
  readonly rollbackNotice?: {
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly reason: string;
  };
  readonly canRestartApp: boolean;
}

export interface DesktopUpdatePreferencesPatch {
  readonly channel?: DesktopReleaseChannel;
  readonly autoCheckUpdates?: boolean;
  readonly updateCheckIntervalMinutes?: DesktopUpdateCheckIntervalMinutes;
  readonly autoDownloadUpdates?: boolean;
  readonly autoInstallUpdatesWhenIdle?: boolean;
  readonly updateFeedUrl?: string | null;
  readonly updateMirrorUrl?: string | null;
}

export interface DesktopAboutApi {
  getInfo(): Promise<DesktopAboutInfo>;
  revealPath(target: DesktopAboutPathTarget): Promise<void>;
  openExternal(target: DesktopAboutLinkTarget): Promise<void>;
  restartApp(): Promise<boolean | void>;
}

export interface DesktopVersionInfo {
  readonly shellVersion?: string;
  readonly appVersion?: string;
  readonly channel?: "stable" | "daily" | "latest" | "beta" | "canary";
  readonly lastSeenChangelogVersion?: string;
  readonly completedUpdate?: {
    readonly version: string;
    readonly fromVersion?: string;
  };
  readonly rollbackNotice?: {
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly reason: string;
  };
}

export interface DesktopUpdateAttachTelemetry {
  readonly attached: boolean;
  readonly detachedDaemonsKept: number;
  readonly keptActiveOperations: number;
  readonly pendingBinaryRotation: boolean;
  readonly autoResumedTasks: number;
  readonly recordedAt?: string;
}

export interface DesktopUpdateRollbackHistoryItem {
  readonly timestamp: string;
  readonly failedVersion: string;
  readonly restoredVersion: string;
  readonly stage: "migrate" | "healthcheck" | "crash-watchdog";
  readonly changedModules: readonly ("web" | "backend")[];
  readonly failedServices: readonly string[];
  readonly reason: string;
  readonly rollbackSafe: boolean;
  readonly dbBackupAvailable: boolean;
  readonly dbRestored: boolean;
  readonly manualRecoveryRequired: boolean;
  readonly denylisted: boolean;
}

export type DesktopRollbackUnavailableReason =
  | "no_previous_release"
  | "rollback_unsafe"
  | "schema_incompatible"
  | "shell_incompatible"
  | "bundle_integrity_failed"
  | "previous_denylisted"
  | "update_in_progress"
  | "active_operations"
  | "not_available";

export interface DesktopUpdateRollbackCapability {
  readonly available: boolean;
  readonly rollbackSafe: boolean;
  readonly targetVersion?: string;
  readonly currentDbSchemaEpoch?: number;
  readonly targetDbSchemaEpoch?: number;
  readonly bundleVerified: boolean;
  readonly reason?: DesktopRollbackUnavailableReason;
  readonly manualRecoveryHint?: string;
}

export interface DesktopUpdateGuardReport {
  readonly currentVersion: string;
  readonly shellVersion: string;
  readonly channel: DesktopReleaseChannel | "beta" | "canary";
  readonly upgradedFrom?: string;
  readonly lastSeenChangelogVersion?: string;
  readonly lastInstall?: {
    readonly version: string;
    readonly previousVersion?: string;
    readonly installedAt: string;
    readonly recoveredAt?: string;
    readonly forced: boolean;
    readonly interruptedRuns: number;
    readonly mode?: DesktopUpdateScope;
  };
  readonly daemonTelemetry: DesktopUpdateAttachTelemetry;
  readonly rollback: DesktopUpdateRollbackCapability;
  readonly history: readonly DesktopUpdateRollbackHistoryItem[];
}

export type DesktopRollbackResult =
  | {
      readonly ok: true;
      readonly fromVersion: string;
      readonly toVersion: string;
      readonly scope: DesktopUpdateScope;
    }
  | {
      readonly ok: false;
      readonly code:
        | DesktopRollbackUnavailableReason
        | "invalid_request"
        | "rollback_failed";
      readonly message: string;
      readonly manualRecoveryHint?: string;
    };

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
      readonly scope?: DesktopUpdateScope;
      readonly action?: DesktopUpdateActionKind;
      readonly waitingReason?: DesktopUpdateWaitingReason;
      readonly downloadPending?: boolean;
      readonly packageSize?: number;
      readonly progress?: DesktopUpdateProgress;
    }
  | {
      readonly kind: "failed";
      readonly error: string;
      readonly phase?: DesktopUpdateFailurePhase;
      readonly errorCode?: DesktopUpdateFailureCode;
      readonly version?: string;
      readonly errorKind?: DesktopUpdateErrorKind;
      readonly resumedBytes?: number;
      readonly bytesTotal?: number;
      readonly attempts?: number;
      readonly lockingApps?: readonly string[];
      readonly failedVersion?: string;
    };

export interface DesktopUpdateApi {
  getState(): Promise<DesktopUpdateState>;
  getInfo?(): Promise<DesktopVersionInfo>;
  onState(callback: (state: DesktopUpdateState) => void): () => void;
  onOpenPanel?(
    callback: (payload: DesktopUpdateOpenPanelPayload) => void,
  ): () => void;
  consumePendingOpenPanel?(): Promise<DesktopUpdateOpenPanelPayload | null>;
  install(): Promise<void>;
  installNow?(): Promise<void>;
  cancelWait?(): Promise<void>;
  cancelDownload?(): Promise<void>;
  openDownloadPage?(): Promise<void>;
  download?(): Promise<void>;
  check(): Promise<void>;
  setPreferences?(
    patch: DesktopUpdatePreferencesPatch,
  ): Promise<DesktopAboutInfo>;
  reloadPage?(): Promise<void>;
  dismissRollbackNotice?(): Promise<void>;
  getChangelog?(): Promise<DesktopChangelogFeed | null>;
  markChangelogSeen?(version: string): Promise<DesktopVersionInfo>;
  getGuardReport?(): Promise<DesktopUpdateGuardReport>;
  rollbackToPreviousVersion?(): Promise<DesktopRollbackResult>;
  getDeferredBackgroundUpgrade?(): Promise<DeferredBackgroundUpgradeState>;
  onDeferredBackgroundUpgrade?(
    callback: (state: DeferredBackgroundUpgradeState) => void,
  ): () => void;
  drainAndSwitchBackgroundEngine?(): Promise<void>;
  cancelBackgroundEngineDrain?(): Promise<void>;
  forceSwitchBackgroundEngine?(): Promise<void>;
}

export interface DesktopShellUpdateHost {
  readonly version?: string;
  readonly update?: DesktopUpdateApi;
  readonly about?: DesktopAboutApi;
}

type DesktopShellApi = DesktopShellUpdateHost;

export interface DesktopUpdate {
  // The running desktop app's version.
  readonly version: string;
  // False in desktop builds that predate the updater IPC bridge.
  readonly hasBridge: boolean;
  // Undefined until the desktop answers, and in builds without an updater
  // bridge.
  readonly state: DesktopUpdateState | undefined;
  // Restart to Update, or open the download page when this installation
  // cannot apply the update itself.
  install(): void;
  // Stop running tasks and apply a staged/waiting update immediately.
  readonly installNow?: () => void;
  // Cancel waiting for running tasks and return the update to ready.
  readonly cancelWait?: () => void;
  // Cancel an active shell update download and remove its partial file.
  readonly cancelDownload?: () => void;
  // Open the release download page in the system browser.
  readonly openDownloadPage?: () => void;
  check(): Promise<void> | void;
}

export function normalizeVersion(version: unknown): string {
  return typeof version === "string" ? version.trim().replace(/^v/i, "") : "";
}

function desktopShellApi(): DesktopShellApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: DesktopShellApi }).lingerDesktop;
}

/**
 * The desktop app's version and update, or undefined in a browser. The
 * desktop's updater decides everything; the page only shows its state and
 * forwards the person's choice.
 */
export function useDesktopUpdate(): DesktopUpdate | undefined {
  const [shell] = useState(desktopShellApi);
  const [state, setState] = useState<DesktopUpdateState>();
  const [appVersion, setAppVersion] = useState<string>();
  const api = shell?.update;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const refreshVersion = () => {
      void api
        .getInfo?.()
        .then((info) => {
          if (active && info?.appVersion) setAppVersion(info.appVersion);
        })
        .catch(() => undefined);
    };
    void api
      .getState()
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => undefined);
    refreshVersion();
    const off = api.onState((next) => {
      setState(next);
      if (next.kind === "idle") refreshVersion();
    });
    return () => {
      active = false;
      off();
    };
  }, [api]);

  if (!shell?.version) return undefined;
  return {
    version: appVersion ?? shell.version,
    hasBridge: Boolean(api),
    state,
    // A failure arrives as the next state, which the menu shows.
    install: () => void api?.install().catch(() => undefined),
    ...(api?.installNow
      ? { installNow: () => void api.installNow?.().catch(() => undefined) }
      : {}),
    ...(api?.cancelWait
      ? { cancelWait: () => void api.cancelWait?.().catch(() => undefined) }
      : {}),
    ...(api?.cancelDownload
      ? {
          cancelDownload: () =>
            void api.cancelDownload?.().catch(() => undefined),
        }
      : {}),
    ...(api?.openDownloadPage
      ? {
          openDownloadPage: () =>
            void api.openDownloadPage?.().catch(() => undefined),
        }
      : {}),
    check: () => api?.check().catch(() => undefined),
  };
}
