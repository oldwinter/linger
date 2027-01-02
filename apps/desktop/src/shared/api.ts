import type {
  MarketplaceRequest,
  MarketplaceResult,
} from "@linger/service-kit/plugin-marketplace";
// Contract between the remote SPA (through preload) and the main process.
// The SPA detects the desktop shell with `typeof window.lingerDesktop`.

import type { FileOrganizer } from "@linger/service-kit/file-organizer";
import type {
  DesktopAirgapApi,
  DesktopCoreModulesApi,
} from "./airgap-core-modules.js";
export * from "./airgap-core-modules.js";
import type {
  DesktopDriverActionResult,
  DesktopDriverCapabilities,
  DesktopDriverInstallRequest,
  DesktopDriverInstallState,
} from "@linger/service-kit/nvidia-driver";
import type {
  DesktopDeepLinkApi,
  DesktopLocalVaultsApi,
} from "./local-vaults-api.js";
import type { DesktopCredentialVaultApi } from "./credential-vault-api.js";
export type * from "./credential-vault-api.js";
import type {
  MobileCompanionCommand,
  MobileCompanionState,
} from "./mobile-companion.js";
import type { DesktopOptionalPacksApi } from "./optional-packs-api.js";
import {
  OPEN_KITCHEN_IPC,
  type DesktopOpenKitchenApi,
} from "./open-kitchen-api.js";
import { WATCH_PIP_IPC, type DesktopWatchPipApi } from "./watch-pip-api.js";
import {
  RESOURCE_MANAGER_IPC,
  type DesktopResourcesApi,
} from "./resource-manager-api.js";
import {
  ASSISTANT_WORKSPACES_IPC,
  type DesktopAssistantWorkspacesApi,
} from "./assistant-workspaces-api.js";
import {
  STORAGE_MANAGER_IPC,
  type DesktopStorageManagerApi,
} from "./storage-manager-api.js";
import {
  UNIFIED_GATEWAY_IPC,
  type DesktopUnifiedGatewayApi,
} from "./unified-gateway-api.js";
import {
  LOCAL_MODELS_UX_IPC,
  type DesktopLocalModelsUxApi,
} from "./local-models-ux-api.js";
import { type DesktopGatewayModeApi } from "./gateway-mode-api.js";
export type * from "./local-vaults-api.js";
export type * from "./open-kitchen-api.js";
export type * from "./watch-pip-api.js";
export type * from "./resource-manager-api.js";
export type * from "./assistant-workspaces-api.js";
export type * from "./storage-manager-api.js";
export type * from "./unified-gateway-api.js";
export type * from "./local-models-ux-api.js";
export { ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS } from "./assistant-workspaces-api.js";
export type * from "./gateway-mode-api.js";
export { GATEWAY_MODE_IPC } from "./gateway-mode-api.js";
export { ALLOWED_RESTART_CORE_SERVICES } from "./resource-manager-api.js";
export {
  ALLOWED_STORAGE_FOLDER_TARGETS,
  STORAGE_CLEANUP_CATEGORIES,
} from "./storage-manager-api.js";
export type * from "./update-state-types.js";
import type {
  DeferredBackgroundUpgradeState,
  DesktopUpdateOpenPanelPayload,
  DesktopUpdateState,
  UpdateScope,
} from "./update-state-types.js";
export type {
  DesktopOptionalPacksApi,
  InstallAuditComponent,
  InstallAuditManifest,
  InstallAuditMirrorAttempt,
  InstallAuditNetworkEvent,
  InstallAuditRecord,
  OptionalPackArchiveFormat,
  OptionalPackDownloadAuditEvent,
  OptionalPackDownloadPlan,
  OptionalPackId,
  OptionalPacksSnapshot,
  OptionalPackState,
  OptionalPackStatus,
  PackageProfile,
} from "./optional-packs-api.js";
import type { DesktopOnboardingLxApi } from "./onboarding-lx.js";
import type {
  DesktopTailscaleMeshApi,
  TailscaleMeshCommand,
  TailscaleMeshConfigState,
  TailscaleMeshInviteState,
  TailscaleMeshMode,
  TailscaleMeshState,
  TailscalePeerView,
  TailscaleStatusView,
} from "./tailscale-mesh.js";
export type {
  DesktopTailscaleMeshApi,
  TailscaleMeshCommand,
  TailscaleMeshConfigState,
  TailscaleMeshInviteState,
  TailscaleMeshMode,
  TailscaleMeshState,
  TailscalePeerView,
  TailscaleStatusView,
};
import type {
  DesktopPinnedCardOpenRequest,
  DesktopPinnedCardOpenResult,
  DesktopPinnedCardState,
  DesktopPinnedCardUpdatePatch,
  DesktopPinnedCardWindowView,
  DesktopPinnedCardsApi,
  PinnedCardSizePreset,
} from "./pinned-cards.js";
export type {
  DesktopPinnedCardOpenRequest,
  DesktopPinnedCardOpenResult,
  DesktopPinnedCardState,
  DesktopPinnedCardUpdatePatch,
  DesktopPinnedCardWindowView,
  DesktopPinnedCardsApi,
  PinnedCardSizePreset,
};
import {
  ATLAS_VIDEOS_IPC,
  type DesktopAtlasVideosApi,
} from "./atlas-videos.js";
export type * from "./atlas-videos.js";
import {
  DEVELOPER_MODE_IPC,
  type DesktopDeveloperModeApi,
} from "./developer-mode-api.js";
export * from "./developer-mode-api.js";
import {
  DOCK_VISIBILITY_IPC,
  type DesktopDockVisibilityApi,
} from "./dock-visibility-api.js";
export * from "./dock-visibility-api.js";
import { HAPTICS_IPC, type DesktopHapticsApi } from "./haptics-api.js";
export * from "./haptics-api.js";
import {
  POWER_AWAKE_IPC,
  type DesktopPowerAwakeApi,
} from "./power-awake-api.js";
export * from "./power-awake-api.js";
import { WORLD_RADIO_IPC, type WorldRadioDesktopApi } from "./world-radio.js";
export type * from "./world-radio.js";
import {
  GLOBAL_DICTATION_IPC,
  type DesktopGlobalDictationApi,
} from "./global-dictation-api.js";
export * from "./global-dictation-api.js";
import {
  MEETING_CALL_DETECTOR_IPC,
  type DesktopMeetingCallDetectorApi,
} from "./meeting-call-detector-api.js";
export * from "./meeting-call-detector-api.js";
import {
  DEVICE_AUDIT_IPC,
  type DesktopDeviceAuditApi,
} from "./device-audit-lingerx.js";
export * from "./device-audit-lingerx.js";
import {
  RELAY_CHAIN_IPC,
  type DesktopRelayChainApi,
} from "./relay-chain-lingerx.js";
export * from "./relay-chain-lingerx.js";

export type DesktopThemePreference = "system" | "light" | "dark";
export type DesktopInterfaceMode = "simple" | "expert";

export interface DesktopMobileCompanionApi {
  getState(): Promise<MobileCompanionState>;
  onState(callback: (state: MobileCompanionState) => void): () => void;
  run(command: MobileCompanionCommand): Promise<MobileCompanionState>;
  openWindow(): Promise<void>;
}

export type {
  DesktopDriverActionResult,
  DesktopDriverCapabilities,
  DesktopDriverInstallRequest,
  DesktopDriverInstallState,
};

export type RuntimeState =
  | "stopped"
  | "starting"
  | "ready"
  | "draining"
  | "crashed";

export interface ComputerStatus {
  readonly bridge: string;
  readonly runtime: RuntimeState;
  readonly computerId?: string;
  readonly activeOperations: number;
  readonly preventSleep: boolean;
}

export interface DesktopRuntimeHealthRecheckResult {
  readonly queued: boolean;
  readonly outboundMessages: boolean;
}

export interface WorkspaceGrantView {
  readonly grantId: string;
  readonly path: string;
  readonly label: string;
  readonly access: "read_write" | "read_only";
  readonly createdAt: string;
}

export interface DesktopSettings {
  readonly serverUrl: string;
  readonly displayName: string;
  readonly preventSleep: boolean;
  readonly autoInstallUpdatesWhenIdle: boolean;
  readonly closedLid?: "off" | "starting" | "active" | "failed";
}

export const DEFAULT_QUICK_NOTE_ACCELERATOR = "CommandOrControl+Alt+Shift+N";
export const DEFAULT_QUICK_PANEL_ACCELERATOR = "CommandOrControl+Alt+Space";
export const DEFAULT_WORLD_RADIO_NEXT_ACCELERATOR =
  "CommandOrControl+Alt+Shift+R";
export const DEFAULT_WORLD_RADIO_TOGGLE_ACCELERATOR =
  "CommandOrControl+Alt+Shift+P";
export const DEFAULT_QUICK_ASK_REASONING_EFFORT = "low";

const REASONING_EFFORT_PREFERENCE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/u;

/** Validates a Quick Ask reasoning effort preference: `"default"` (follow
 * Another Me) or a valid runtime reasoning effort token. */
export function isValidReasoningEffortPreference(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "default" || REASONING_EFFORT_PREFERENCE_RE.test(trimmed);
}

export interface DesktopGlobalShortcutBindingState {
  readonly enabled: boolean;
  readonly accelerator: string;
  readonly defaultAccelerator: string;
  readonly registered: boolean;
  readonly conflict: boolean;
}

export interface DesktopGlobalShortcutBindingPatch {
  readonly enabled?: boolean;
  // Pass null to reset the accelerator back to the non-conflicting default.
  readonly accelerator?: string | null;
}

export interface DesktopQuickNoteShortcutState extends DesktopGlobalShortcutBindingState {
  readonly quickPanel: DesktopGlobalShortcutBindingState;
  readonly quickAskReasoningEffort: string;
  readonly worldRadioNext?: DesktopGlobalShortcutBindingState;
  readonly worldRadioToggle?: DesktopGlobalShortcutBindingState;
}

export interface DesktopQuickNoteShortcutPatch extends DesktopGlobalShortcutBindingPatch {
  readonly quickPanel?: DesktopGlobalShortcutBindingPatch;
  // Pass "default" or null to follow Another Me's primary reasoning effort.
  readonly quickAskReasoningEffort?: string | null;
  readonly worldRadioNext?: DesktopGlobalShortcutBindingPatch;
  readonly worldRadioToggle?: DesktopGlobalShortcutBindingPatch;
}

export interface DesktopPocketNoteUpdateEvent {
  readonly tenantId: string;
  readonly date: string;
  readonly updatedAt?: string;
}

// Signing in with the owner account of the Linger this app installed; the
// password stays in the main process.
export type LocalAccountSignIn =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export type LocalModelsStorageErrorCode =
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "OUTSIDE_ROOT"
  | "INVALID_PATH"
  | "OPEN_FAILED";

export type LocalModelsStorageActionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: LocalModelsStorageErrorCode;
      readonly message?: string;
    };

export type VaultMirrorStorageActionResult = LocalModelsStorageActionResult;

export type DesktopPluginImportResult =
  | {
      readonly ok: true;
      readonly pluginId: string;
      readonly name: string;
    }
  | {
      readonly ok: false;
      readonly canceled?: boolean;
      readonly message?: string;
    };

export type DesktopPermissionId =
  | "screen_recording"
  | "accessibility"
  | "microphone";

export type DesktopExtendedPermissionId =
  | DesktopPermissionId
  | "automation"
  | "folders"
  | "full_disk"
  | "app_management";

export type DesktopPromptablePermissionId =
  | DesktopPermissionId
  | "automation"
  | "folders";

export type DesktopPermissionStateValue =
  | "granted"
  | "denied"
  | "not_determined"
  | "unknown";

export type DesktopSigningMode =
  | "developer-id"
  | "self-signed"
  | "adhoc"
  | "unknown";

export interface DesktopSigningInfo {
  readonly mode: DesktopSigningMode;
  readonly stableIdentity: boolean;
  readonly authority?: string;
  readonly teamIdentifier?: string;
}

export interface DesktopPermissionOverviewEntry {
  readonly id: DesktopExtendedPermissionId;
  readonly state: DesktopPermissionStateValue;
  readonly prompt: "available" | "settings_only";
  readonly relaunch_required: boolean;
}

export interface DesktopPermissionOverview {
  readonly signing: DesktopSigningInfo;
  readonly permissions: readonly DesktopPermissionOverviewEntry[];
}

// A permission step this app takes on its own Mac. Linger is this app, so
// every step for it runs here; CuaDriver's own prompt and restart belong to
// the daemon, so only its System Settings pane opens from here.
export type DesktopPermissionStep =
  | {
      readonly action: "prompt";
      readonly subject: "linger";
      readonly permission: DesktopPromptablePermissionId;
    }
  | {
      readonly action: "open_settings";
      readonly subject: "linger" | "computer_use";
      readonly permission: DesktopExtendedPermissionId;
    }
  | { readonly action: "relaunch"; readonly subject: "linger" };

export type UpdateChannel = "stable" | "beta" | "canary";
export type DesktopReleaseChannel = "stable" | "daily" | "latest";
export type ConfiguredUpdateChannel = DesktopReleaseChannel | UpdateChannel;
export type UpdateCheckIntervalMinutes = 60 | 360 | 720 | 1440;

export type DesktopChangelogIcon =
  | "sparkles"
  | "zap"
  | "message"
  | "cpu"
  | "shield"
  | "wrench"
  | "layout"
  | "plug";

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
  readonly icon: DesktopChangelogIcon;
  readonly title: string;
  readonly summary: string;
  readonly image?: string;
  readonly module?: DesktopChangelogModule;
  readonly actionPath?: string;
}

export interface DesktopChangelogLocaleBlock {
  readonly headline: string;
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

export interface DesktopVersionInfo {
  readonly shellVersion: string;
  readonly appVersion: string;
  readonly channel: ConfiguredUpdateChannel;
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

export interface SetupTelemetryState {
  readonly eligible: boolean;
}

export type SetupTelemetryDecision = "share" | "dismiss";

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
  readonly channel: ConfiguredUpdateChannel;
  readonly upgradedFrom?: string;
  readonly lastSeenChangelogVersion?: string;
  readonly lastInstall?: {
    readonly version: string;
    readonly previousVersion?: string;
    readonly installedAt: string;
    readonly recoveredAt?: string;
    readonly forced: boolean;
    readonly interruptedRuns: number;
    readonly mode?: UpdateScope;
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
      readonly scope: UpdateScope;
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
  readonly updateCheckIntervalMinutes: UpdateCheckIntervalMinutes;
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
  readonly daemonRuntime: RuntimeState;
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
  readonly updateCheckIntervalMinutes?: UpdateCheckIntervalMinutes;
  readonly autoDownloadUpdates?: boolean;
  readonly autoInstallUpdatesWhenIdle?: boolean;
  readonly updateFeedUrl?: string | null;
  readonly updateMirrorUrl?: string | null;
}

// A rectangle in the page's CSS pixels, relative to its viewport.
export interface PreviewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type LocalImagePreview =
  | { readonly ok: true; readonly dataUrl: string }
  | { readonly ok: false };

export type PreviewLoadErrorKind =
  | "network"
  | "dns"
  | "certificate"
  | "timeout"
  | "unknown";

export interface PreviewLoadError {
  readonly code: number;
  readonly description: string;
  readonly kind: PreviewLoadErrorKind;
  readonly url: string;
}

// Reported after each navigation, loading state change, or main-frame load
// failure of a view. The page learns the address, loading flag, and error
// classification, never the view's content.
export interface PreviewViewState {
  readonly zoomFactor?: number;
  readonly url: string;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly loading?: boolean;
  readonly error?: PreviewLoadError | null;
}

export interface ArtifactPreviewOpenRequest {
  readonly id: string;
  readonly url: string;
  readonly filename: string;
  /** Document version ID used by main to verify remote isolated preview origins directly against the trusted server. */
  readonly documentVersionId?: string;
}

export type ArtifactPreviewOpenResult =
  | { readonly status: "opened" }
  | { readonly status: "capacity_exceeded" }
  | { readonly status: "failed"; readonly message: string };

export type ArtifactPreviewFailureReason =
  | "http_error"
  | "load_error"
  | "crashed";

export type ArtifactPreviewViewState =
  | { readonly status: "loading"; readonly url: string }
  | { readonly status: "ready"; readonly url: string }
  | { readonly status: "suspended"; readonly url: string }
  | { readonly status: "resumed"; readonly url: string }
  | {
      readonly status: "failed";
      readonly url: string;
      readonly reason: ArtifactPreviewFailureReason;
      readonly httpStatus?: number;
      readonly errorCode?: number;
      readonly errorDescription?: string;
    };

export type ArtifactPreviewOverlayIcon =
  | "open-default"
  | "download"
  | "reveal"
  | "retry"
  | "cancel"
  | "spinner";

export type ArtifactPreviewOverlayMenuIcon =
  | ArtifactPreviewOverlayIcon
  | "open-document"
  | "copy-link"
  | "rename"
  | "duplicate"
  | "history"
  | "delete";

export interface ArtifactPreviewOverlayButton {
  readonly id: string;
  readonly icon: ArtifactPreviewOverlayIcon;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface ArtifactPreviewMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: ArtifactPreviewOverlayMenuIcon;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly separatorBefore?: boolean;
}

export interface ArtifactPreviewOverlaySpec {
  readonly buttons: readonly ArtifactPreviewOverlayButton[];
  readonly moreLabel?: string;
  readonly menuItems: readonly ArtifactPreviewMenuItem[];
  readonly keepVisible?: boolean;
  readonly dark?: boolean;
}

export interface ArtifactClipboardWriteRequest {
  readonly text: string;
  readonly html?: string;
}

export type PreviewCommand = "back" | "forward" | "reload";

export interface PreviewViewApi {
  // Creates the view, hidden, or loads url in an existing one (optionally
  // scoped to a named isolated browser environment partition).
  open(id: string, url: string, envId?: string): Promise<void>;
  // Shows the view over bounds.
  place(id: string, bounds: PreviewBounds): Promise<void>;
  // Hides the view, such as while a menu or dialog covers the panel.
  hide(id: string): Promise<void>;
  command(id: string, command: PreviewCommand): Promise<void>;
  close(id: string): Promise<void>;
  onState(callback: (id: string, state: PreviewViewState) => void): () => void;
}

export interface VoiceWindowBoundsResult {
  readonly applied: boolean;
  readonly bounds?: {
    readonly height: number;
    readonly width: number;
  };
}

export type ArtifactFolderActionCode =
  | "INVALID_REQUEST"
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "INVALID_ARCHIVE"
  | "CANCELLED"
  | "OPEN_FAILED";

export type ArtifactFolderActionResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly redownloaded?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: ArtifactFolderActionCode;
      readonly message?: string;
    };

export type ArtifactFileActionCode =
  | "INVALID_REQUEST"
  | "NOT_AVAILABLE"
  | "NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "FILE_TOO_LARGE"
  | "EXECUTABLE_BLOCKED"
  | "CANCELLED"
  | "OPEN_FAILED";

export interface ArtifactFileRequest {
  readonly documentId: string;
  readonly versionId?: string;
  readonly filename: string;
  readonly mediaType?: string;
}

export interface DownloadArtifactFileRequest extends ArtifactFileRequest {
  readonly saveCopy?: boolean;
}

export type ArtifactExportFormat = "md" | "docx" | "pptx" | "pdf" | "png";

export interface SaveExportedArtifactRequest {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly format: ArtifactExportFormat;
}

export interface ExportArtifactHtmlToPdfRequest {
  readonly filename: string;
  readonly html: string;
}

export type ArtifactFileActionResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly cached?: boolean;
      readonly redownloaded?: boolean;
      readonly sizeBytes?: number;
    }
  | {
      readonly ok: false;
      readonly code: ArtifactFileActionCode;
      readonly message?: string;
      readonly path?: string;
    };

export type IMessageRuntimeState =
  | "missing"
  | "installing"
  | "ready"
  | "failed";

export type IMessageRuntimeError =
  | "download_failed"
  | "checksum_mismatch"
  | "extract_failed"
  | "executable_missing";

export type IMessageBridgeState =
  | "stopped"
  | "starting"
  | "running"
  | "signed_out"
  | "no_another_me"
  | "error";

export type IMessagePermissionState = "granted" | "denied" | "unknown";

// Chatting with Another Me from Messages on this Mac. `ready` holds when it
// is enabled, imsg is installed, every check passes and a handle is set.
export interface IMessageStatus {
  readonly enabled: boolean;
  readonly handles: readonly string[];
  readonly runtime: IMessageRuntimeState;
  readonly runtimeError?: IMessageRuntimeError;
  // `messagesNotSetUp`: Messages was never used on this Mac.
  readonly fullDisk: IMessagePermissionState | "messagesNotSetUp";
  readonly messagesAutomation: IMessagePermissionState;
  readonly iMessageSignedIn: "yes" | "no" | "unknown";
  readonly iMessageAccount?: string;
  readonly ready: boolean;
  readonly bridge: IMessageBridgeState;
  // A one-time code the person texts from their phone; the handle it arrives
  // from is added. Present only until it is used or expires.
  readonly pairing?: IMessagePairing;
}

export interface IMessagePairing {
  readonly code: string;
  readonly expiresAt: string;
  // The code came back from this Mac's own Apple ID, so it could not pair.
  readonly sameAppleId?: boolean;
}

export interface IMessagePatch {
  readonly enabled?: boolean;
  readonly handles?: readonly string[];
}

export type IMessageSetResult =
  | { readonly ok: true; readonly status: IMessageStatus }
  | {
      readonly ok: false;
      readonly code: "invalid_handle" | "too_many_handles";
      readonly message: string;
    };

export type IMessageAction =
  | "request_automation"
  | "open_full_disk_settings"
  | "open_automation_settings"
  | "open_messages"
  | "retry_install"
  | "start_pairing";

export type DesktopAgentPackageSaveCode =
  | "CANCELLED"
  | "INVALID_REQUEST"
  | "FILE_TOO_LARGE"
  | "SAVE_FAILED";

export interface DesktopAgentPackageSaveRequest {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

export type DesktopAgentPackageSaveResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly filename: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: DesktopAgentPackageSaveCode;
      readonly message?: string;
    };

export type DesktopAgentPackageRevealResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "NOT_ALLOWED" | "NOT_FOUND" | "OPEN_FAILED";
      readonly message?: string;
    };

export interface DesktopAgentPackagesApi {
  savePackage(
    request: DesktopAgentPackageSaveRequest,
  ): Promise<DesktopAgentPackageSaveResult>;
  revealSavedPackage(
    savedPath: string,
  ): Promise<DesktopAgentPackageRevealResult>;
}

export interface LingerDesktopApi {
  readonly intranetTunnel?: import("@linger/service-kit/intranet-tunnel").IntranetTunnelBridge;
  readonly relayChain?: DesktopRelayChainApi;
  readonly deviceAudit?: DesktopDeviceAuditApi;
  readonly version: string;
  readonly platform: "darwin" | "win32" | "linux";
  readonly computer: {
    getStatus(): Promise<ComputerStatus>;
    onStatus(callback: (status: ComputerStatus) => void): () => void;
    enroll(): Promise<{ computerId: string }>;
    unenroll(): Promise<void>;
    recheckRuntimeHealth(): Promise<DesktopRuntimeHealthRecheckResult>;
  };
  readonly workspace: {
    pick(): Promise<WorkspaceGrantView | null>;
    list(): Promise<WorkspaceGrantView[]>;
    revoke(grantId: string): Promise<void>;
  };
  readonly settings: {
    get(): Promise<DesktopSettings>;
    set(patch: {
      displayName?: string;
      preventSleep?: boolean;
      autoInstallUpdatesWhenIdle?: boolean;
    }): Promise<DesktopSettings>;
    onChange(callback: (settings: DesktopSettings) => void): () => void;
  };
  // The app icon's unread mention count; zero clears the badge.
  readonly notifications: {
    setBadgeCount(count: number): Promise<void>;
  };
  // Main-window wake & native menu navigation bridge.
  readonly window?: {
    showAndFocus(): Promise<void>;
    onNavigate?(callback: (path: string) => void): () => void;
  };
  // Configurable global desktop shortcuts (such as Quick Note capture).
  readonly shortcuts?: {
    get(): Promise<DesktopQuickNoteShortcutState>;
    set(
      patch: DesktopQuickNoteShortcutPatch,
    ): Promise<DesktopQuickNoteShortcutState>;
    onChange(
      callback: (state: DesktopQuickNoteShortcutState) => void,
    ): () => void;
  };
  // Desktop Quick Note save notifications so the main window refreshes Pocket Notes.
  readonly pocketNotes?: {
    onUpdated(
      callback: (event: DesktopPocketNoteUpdateEvent) => void,
    ): () => void;
  };
  // The owner account of the Linger installed on this computer.
  readonly localAccount: {
    // Whether the window shows that Linger; false for any other server.
    available(): Promise<boolean>;
    signIn(): Promise<LocalAccountSignIn>;
    // Refreshes local-account.json with the owner email verified directly from
    // the installed TeamHub server (never accepts an email from the renderer).
    syncEmail?(): Promise<void>;
    // Updates local-account.json with a changed password only after the
    // installed TeamHub server verifies it.
    syncPassword?(password: string): Promise<void>;
  };
  // Whether the window is pointed at this app's own local installation,
  // independent of startup/resume readiness.
  readonly networkActivity?: (
    clear: boolean,
  ) => Promise<{ updates: unknown[]; daemon: unknown[] | null } | null>;
  readonly optionalPacks?: DesktopOptionalPacksApi;
  readonly localServer: {
    owned(): Promise<boolean>;
  };
  // The app's own updates, as in the tray.
  readonly update: {
    getState(): Promise<DesktopUpdateState>;
    onState(callback: (state: DesktopUpdateState) => void): () => void;
    onOpenPanel?(
      callback: (payload: DesktopUpdateOpenPanelPayload) => void,
    ): () => void;
    consumePendingOpenPanel?(): Promise<DesktopUpdateOpenPanelPayload | null>;
    // Restart to Update, or open the release page of an update this
    // installation cannot apply itself.
    install(): Promise<void>;
    // Stop running tasks and apply a staged/waiting update immediately.
    installNow?(): Promise<void>;
    // Cancel a deferred "waiting for tasks" update and return to ready.
    cancelWait?(): Promise<void>;
    // Cancel an active shell update check or download and remove its partial file.
    cancelDownload?(): Promise<void>;
    // Open the validated release download page in the system browser.
    openDownloadPage?(): Promise<void>;
    // Download an available update when automatic downloads are turned off.
    download?(): Promise<void>;
    // Try Again after a failure.
    check(): Promise<void>;
    // V2 modular incremental update controls.
    getInfo?(): Promise<DesktopVersionInfo>;
    setChannel?(channel: ConfiguredUpdateChannel): Promise<DesktopVersionInfo>;
    setPreferences?(
      patch: DesktopUpdatePreferencesPatch,
    ): Promise<DesktopAboutInfo>;
    reloadPage?(): Promise<void>;
    dismissRollbackNotice?(): Promise<void>;
    // Structured bilingual release notes feed and What's New read tracking.
    getChangelog?(): Promise<DesktopChangelogFeed | null>;
    markChangelogSeen?(version: string): Promise<DesktopVersionInfo>;
    // Post-upgrade guard report & verified 1-click previous-version rollback.
    getGuardReport?(): Promise<DesktopUpdateGuardReport>;
    rollbackToPreviousVersion?(): Promise<DesktopRollbackResult>;
    // Deferred background engine upgrade coordination after zero-interrupt shell restart.
    getDeferredBackgroundUpgrade?(): Promise<DeferredBackgroundUpgradeState>;
    onDeferredBackgroundUpgrade?(
      callback: (state: DeferredBackgroundUpgradeState) => void,
    ): () => void;
    drainAndSwitchBackgroundEngine?(): Promise<void>;
    cancelBackgroundEngineDrain?(): Promise<void>;
    forceSwitchBackgroundEngine?(): Promise<void>;
  };
  // Advanced runtime info, paths, links, and update controls for Settings › About.
  readonly about?: {
    getInfo(): Promise<DesktopAboutInfo>;
    revealPath(target: DesktopAboutPathTarget): Promise<void>;
    openExternal(target: DesktopAboutLinkTarget): Promise<void>;
    restartApp(): Promise<boolean | void>;
  };
  readonly connectorOAuth: {
    prepare(): Promise<string>;
    onReturn(callback: (connectedAccountId?: string) => void): () => void;
  };
  previewLocalImage(rawPath: string): Promise<LocalImagePreview>;
  previewSetZoom(id: string, factor: number): Promise<void>;
  readonly preview: {
    // The link preview panel's frame, named PREVIEW_FRAME_PREFIX + an id,
    // refused to be framed; url is the page that refused. Web builds without
    // `view` support use it.
    onFrameRefused(
      callback: (frameName: string, url: string) => void,
    ): () => void;
    // Native previews: each is a browser view the app lays over the panel,
    // keyed by an id the page picks. A top-level page ignores framing rules
    // and keeps its sign-ins in the app's own preview session. Older apps
    // lack it, so the page frames sites instead.
    readonly view: PreviewViewApi;
  };
  // The page floats its Voice Mode and Recording windows in a window of their
  // own opened with `window.open("")`; present only when this app allows that,
  // so an older app keeps them in the page. On platforms where native
  // transparent capsules are supported (macOS and Windows), `framelessIsland`
  // is true and Voice Mode opens a non-resizable frameless capsule sized
  // through `setBounds`; other platforms and Recording keep a titled window.
  // `showMainWindow` restores and focuses the main window when a floating
  // voice window navigates it (such as opening Settings › Voice).
  readonly voiceWindow: {
    readonly floats: true;
    readonly framelessIsland: boolean;
    // Transparent outer padding (in CSS px per side) reserved for CSS drop
    // shadows on platforms using frameless transparent capsules (macOS and
    // Windows), where native window shadows and OS corner masks are disabled
    // to avoid outer dark border lines and DWM frame artifacts.
    readonly framelessIslandInset: number;
    // Fired when the floating voice window closes directly (user or WM close,
    // not main-process teardown), with the frame name passed to `window.open`.
    onClosed(callback: (frameName: string) => void): () => void;
    // Programmatically resizes the frameless Voice Mode capsule (keeping the
    // transparent window non-resizable throughout to stay within Electron's
    // supported transparent-window contract).
    setBounds(
      frameName: string,
      bounds: {
        readonly expanded: boolean;
        readonly height: number;
        readonly width: number;
      },
    ): Promise<VoiceWindowBoundsResult>;
    // Restores and focuses the main window behind a floating voice window.
    showMainWindow?(): Promise<void>;
  };
  // The page reports the language the person chose in Settings › Language,
  // and again on every change, so the app's menus, tray, notifications and
  // own windows follow it. `get()` returns the shell's active language so
  // first-run Web windows inherit the desktop's detected locale.
  readonly language: {
    get?(): Promise<string>;
    set(language: string): Promise<void>;
  };
  // Appearance preference ("system" | "light" | "dark") synced to Electron's
  // nativeTheme.themeSource so titlebars and auxiliary windows match the SPA.
  readonly theme?: {
    get(): Promise<DesktopThemePreference>;
    set(preference: DesktopThemePreference): Promise<void>;
  };
  // Active account interface mode ("simple" | "expert") synced with the tray
  // while the main window is mounted; null clears the active account binding.
  readonly interfaceMode?: {
    report(mode: DesktopInterfaceMode | null): Promise<void>;
    onSet(callback: (mode: DesktopInterfaceMode) => void): () => void;
    peekPending?(): Promise<DesktopInterfaceMode | null>;
    ackPending?(mode: DesktopInterfaceMode): Promise<void>;
    consumePending?(): Promise<DesktopInterfaceMode | null>;
  };
  // Local LAN/Tailscale Mobile Companion pairing and device management bridge.
  readonly mobileCompanion?: DesktopMobileCompanionApi;
  // Tailscale Hub-and-Spoke multi-device mesh hosting and remote Hub joining.
  readonly tailscaleMesh?: DesktopTailscaleMeshApi;
  // Pure Local Air-Gapped Mode control and live enforcement status.
  readonly airgap?: DesktopAirgapApi;
  // Built-in Core Modules runtime lifecycle control.
  readonly coreModules?: DesktopCoreModulesApi;
  // The tray's Save Diagnostics…: writes the bundle and shows it in its
  // folder. Older apps lack it, so the page shows no entry for it there.
  readonly diagnostics: {
    save(): Promise<void>;
  };
  // One-time post-update anonymous setup telemetry opt-in. Older desktop apps
  // lack it, so the page skips prompting when absent.
  readonly setupTelemetry?: {
    getState(): Promise<SetupTelemetryState>;
    respond(decision: SetupTelemetryDecision): Promise<void>;
  };
  // macOS only.
  readonly permissions?: {
    act(step: DesktopPermissionStep): Promise<void>;
    getOverview?(): Promise<DesktopPermissionOverview>;
  };
  // Native NVIDIA driver update helpers (Windows / Linux). Older desktop apps
  // lack it, so the page falls back to direct browser links and copyable steps.
  readonly driverUpdate?: {
    getCapabilities(): Promise<DesktopDriverCapabilities>;
    openNvidiaApp(): Promise<DesktopDriverActionResult>;
    openOfficialDownload(): Promise<DesktopDriverActionResult>;
    openGuide(): Promise<DesktopDriverActionResult>;
    getInstallState(): Promise<DesktopDriverInstallState>;
    onInstallState(
      callback: (state: DesktopDriverInstallState) => void,
    ): () => void;
    startInstall(
      request: DesktopDriverInstallRequest,
    ): Promise<DesktopDriverActionResult>;
    clearInstallState?(): Promise<void>;
  };
  // Local direct herdr-core bridge (sub-ms loopback HTTP + WS attach).
  // Older desktop builds lack it, so Web falls back to the TeamHub API path.
  readonly herdrCore?: DesktopHerdrCoreApi;
  // Local model storage folder opener and file revealer scoped strictly to the
  // main-process-resolved models directory. Older desktop apps lack it, so the
  // page falls back to copy-only path display.
  readonly localModelsStorage?: {
    openFolder(): Promise<LocalModelsStorageActionResult>;
    revealPath(targetPath: string): Promise<LocalModelsStorageActionResult>;
  };
  // Scoped folder opener, file revealer, and Obsidian vault opener pinned to
  // `<localHome>/data/vault-mirror`.
  readonly vaultMirror?: {
    openFolder(targetDir?: string): Promise<VaultMirrorStorageActionResult>;
    revealPath(targetPath: string): Promise<VaultMirrorStorageActionResult>;
    openInObsidian(targetDir: string): Promise<VaultMirrorStorageActionResult>;
  };
  // Downloads (when not already cached) and reveals a published artifact_tree
  // folder inside the OS file manager (Finder / Explorer / xdg-open). All cache
  // paths are fixed inside the main process.
  readonly artifactFolders?: {
    openFolder(request: {
      readonly publicationGroupId: string;
      readonly rootPath: string;
      readonly roomId?: string;
    }): Promise<ArtifactFolderActionResult>;
    downloadZip?(request: {
      readonly publicationGroupId: string;
      readonly rootPath: string;
      readonly roomId?: string;
    }): Promise<ArtifactFolderActionResult>;
    revealZip?(request: {
      readonly publicationGroupId: string;
      readonly rootPath: string;
      readonly roomId?: string;
    }): Promise<ArtifactFolderActionResult>;
  };
  // Opens individual output files in the OS default application (excluding
  // executable scripts/installers), downloads them to the user's Downloads
  // folder, and reveals downloaded files in Finder / Explorer.
  readonly artifactFiles?: {
    openWithDefaultApp(
      request: ArtifactFileRequest,
    ): Promise<ArtifactFileActionResult>;
    downloadFile(
      request: DownloadArtifactFileRequest,
    ): Promise<ArtifactFileActionResult>;
    revealInFolder(
      request: ArtifactFileRequest,
    ): Promise<ArtifactFileActionResult>;
    saveExportedFile?(
      request: SaveExportedArtifactRequest,
    ): Promise<ArtifactFileActionResult>;
    exportHtmlToPdf?(
      request: ExportArtifactHtmlToPdfRequest,
    ): Promise<ArtifactFileActionResult>;
    revealExportedFile?(savedPath: string): Promise<ArtifactFileActionResult>;
  };
  // Native Save As dialog & session-scoped Reveal in Finder / Explorer for
  // exported Agent packages (.linger-agent.zip / .linger-backup.enc).
  readonly agentPackages?: DesktopAgentPackagesApi;
  // Isolated top-level WebContentsView host for HTML document previews
  // (ephemeral in-memory per-preview session, main-frame per-document
  // permission prompts, explicit display source picker, download handling,
  // and load/HTTP error reporting). Older desktop apps lack it and keep the
  // iframe renderer.
  readonly artifactPreview?: {
    open(
      request: ArtifactPreviewOpenRequest,
    ): Promise<ArtifactPreviewOpenResult>;
    place(id: string, bounds: PreviewBounds): Promise<void>;
    hide(id: string): Promise<void>;
    reload(id: string): Promise<void>;
    close(id: string): Promise<void>;
    setOverlay?(
      id: string,
      spec: ArtifactPreviewOverlaySpec | null,
    ): Promise<void>;
    writeClipboard?(request: ArtifactClipboardWriteRequest): Promise<boolean>;
    onState(
      callback: (id: string, state: ArtifactPreviewViewState) => void,
    ): () => void;
    onAction?(callback: (id: string, actionId: string) => void): () => void;
  };
  // Silently prewarms the bundled Pi CLI once when the user opens a Pi-backed
  // Settings › Models tab for this computer. Older desktop apps lack it, so
  // the page treats it as an optional hint.
  readonly piRuntime?: {
    prewarm(reason: "byok" | "local" | "pi"): Promise<void>;
  };
  // Isolated zero-preload floating windows for personal pinned live cards (max 3).
  readonly pinnedCards?: DesktopPinnedCardsApi;
  readonly localGateway?: DesktopLocalGatewayApi;
  // LingerX Companion vault keystore (Electron safeStorage), 24-word Recovery
  // Kit export, and local sync preferences. Older desktop builds lack it.
  readonly companion?: DesktopCompanionApi;
  // Native Obsidian Vault & Markdown folder mounting, instant local search,
  // verified Obsidian/Finder open, and local `linger` CLI PATH integration.
  readonly fileOrganizer?: FileOrganizer;
  readonly localVaults?: DesktopLocalVaultsApi;
  // Local Fill-Not-Reveal Credential Vault (Electron safeStorage + local-daemon
  // AES-256-GCM store & zero-plaintext DOM injection).
  readonly credentialVault?: DesktopCredentialVaultApi;
  // Dual-scheme (`linger://` + `lingerx://`) deep-link intake with cold/warm
  // buffering and strict anti-injection sanitization.
  readonly deepLink?: DesktopDeepLinkApi;
  // macOS only.
  readonly imessage?: {
    // Checks again before answering.
    getStatus(): Promise<IMessageStatus>;
    onStatus(callback: (status: IMessageStatus) => void): () => void;
    set(patch: IMessagePatch): Promise<IMessageSetResult>;
    act(action: IMessageAction): Promise<IMessageStatus>;
  };
  // Native local plugin `.zip` importer: opens a file picker in the main
  // process, validates the manifest, and writes owner-only (`0600`) metadata
  // under `~/.lingerx/plugins/<id>/manifest.json`.
  readonly plugins?: {
    marketplace?(
      computerId: string,
      request: MarketplaceRequest,
    ): Promise<MarketplaceResult>;
    importZip(computerId: string): Promise<DesktopPluginImportResult>;
  };
  // LingerX onboarding-lx
  readonly onboardingLx?: DesktopOnboardingLxApi;
  readonly worldRadio?: WorldRadioDesktopApi;
  readonly atlasVideos?: DesktopAtlasVideosApi;
  readonly pointChat?: import("./point-chat.js").DesktopPointChatApi;
  readonly openKitchen?: DesktopOpenKitchenApi;
  readonly watchPip?: DesktopWatchPipApi;
  readonly resources?: DesktopResourcesApi;
  readonly storageManager?: DesktopStorageManagerApi;
  readonly assistantWorkspaces?: DesktopAssistantWorkspacesApi;
  readonly unifiedGateway?: DesktopUnifiedGatewayApi;
  readonly localModelsUx?: DesktopLocalModelsUxApi;
  readonly gatewayMode?: DesktopGatewayModeApi;
  readonly teachTask?: import("./teach-task.js").DesktopTeachTaskApi;
  readonly wrapped?: import("./wrapped.js").DesktopWrappedApi;
  readonly rearview?: import("./rearview-lingerx.js").DesktopRearviewApi;
  readonly developerMode?: DesktopDeveloperModeApi;
  readonly dockVisibility?: DesktopDockVisibilityApi;
  readonly haptics?: DesktopHapticsApi;
  readonly powerAwake?: DesktopPowerAwakeApi;
  readonly soulGrowth?: import("./soul-growth-lingerx.js").DesktopSoulGrowthApi;
  readonly globalDictation?: DesktopGlobalDictationApi;
  readonly meetingCallDetector?: DesktopMeetingCallDetectorApi;
}

export interface DesktopLocalGatewayDisclosure {
  readonly id: "posthog_telemetry" | "macos_keychain_discovery" | "auto_update";
  readonly title: string;
  readonly summary: string;
}

export interface DesktopLocalGatewayInstallSpec {
  readonly sponsorConfirmationRequired: true;
  readonly homebrewCask: "homebrew/cask/magpie";
  readonly homebrewCommand: readonly [
    "brew",
    "install",
    "--cask",
    "homebrew/cask/magpie",
  ];
  readonly releasesUrl: "https://github.com/yetone/magpie-releases";
  readonly shellPipeAllowed: false;
  readonly disclosures: readonly DesktopLocalGatewayDisclosure[];
}

export interface DesktopLocalGatewayInstallRequest {
  readonly method: "homebrew_cask" | "open_releases";
  readonly sponsorConfirmed: boolean;
  readonly acknowledgedDisclosures: readonly string[];
}

export interface DesktopLocalGatewayInstallResult {
  readonly ok: boolean;
  readonly method: "homebrew_cask" | "open_releases";
  readonly status:
    | "installed"
    | "opened_releases"
    | "cancelled"
    | "rejected"
    | "unsupported_platform"
    | "failed";
  readonly code?: string;
  readonly message: string;
  readonly releasesUrl: "https://github.com/yetone/magpie-releases";
}

export interface DesktopLocalGatewayApi {
  getInstallSpec(): Promise<DesktopLocalGatewayInstallSpec>;
  installMagpie(
    request: DesktopLocalGatewayInstallRequest,
  ): Promise<DesktopLocalGatewayInstallResult>;
}

export type DesktopCompanionVaultKeyErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_KEY_LENGTH"
  | "SAFE_STORAGE_UNAVAILABLE"
  | "NOT_FOUND"
  | "DECRYPT_FAILED"
  | "STORAGE_FAILED"
  | "CLEAR_FAILED";

export interface DesktopCompanionStoreVaultKeyRequest {
  /** 32-byte Vault Master Key as raw Uint8Array, base64/base64url, or 64-char hex. */
  readonly vaultMasterKey: Uint8Array | string;
  readonly vaultId?: string;
  /** Optional signed offline entitlement token; pass null to clear a cached token. */
  readonly offlineEntitlement?: string | null;
}

export type DesktopCompanionStoreVaultKeyResult =
  | {
      readonly ok: true;
      readonly encryptionAvailable: true;
      readonly vaultId?: string;
      readonly hasCachedEntitlement: boolean;
      readonly updatedAt: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_REQUEST"
        | "INVALID_KEY_LENGTH"
        | "SAFE_STORAGE_UNAVAILABLE"
        | "STORAGE_FAILED";
      readonly encryptionAvailable: boolean;
      readonly message: string;
    };

export type DesktopCompanionLoadVaultKeyResult =
  | {
      readonly ok: true;
      readonly encryptionAvailable: true;
      readonly vaultMasterKey: Uint8Array;
      readonly vaultMasterKeyBase64: string;
      readonly vaultId?: string;
      readonly offlineEntitlement?: string;
      readonly updatedAt?: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "NOT_FOUND"
        | "SAFE_STORAGE_UNAVAILABLE"
        | "DECRYPT_FAILED";
      readonly encryptionAvailable: boolean;
      readonly message?: string;
    };

export type DesktopCompanionClearVaultKeyResult =
  | {
      readonly ok: true;
      readonly clearedVaultKey: boolean;
      readonly clearedEntitlement: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "CLEAR_FAILED";
      readonly message: string;
    };

export interface DesktopCompanionRecoveryKitRequest {
  /** Exactly 24 recovery words as an array or whitespace-separated phrase. */
  readonly recoveryPhrase: readonly string[] | string;
  readonly vaultId: string;
  readonly companionEndpoint?: string;
  readonly accountLabel?: string;
  readonly createdAt?: string;
}

export type DesktopCompanionSaveRecoveryKitCode =
  | "CANCELLED"
  | "INVALID_REQUEST"
  | "SAVE_FAILED";

export type DesktopCompanionSaveRecoveryKitResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly filename: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: DesktopCompanionSaveRecoveryKitCode;
      readonly message?: string;
    };

export interface DesktopCompanionSettings {
  readonly companionEndpoint?: string;
  readonly companionAutoSync: boolean;
  readonly effectiveAutoSync: boolean;
  readonly airGapped: boolean;
  readonly encryptionAvailable: boolean;
  readonly hasCachedVaultKey: boolean;
  readonly hasCachedEntitlement: boolean;
  readonly vaultId?: string;
  readonly updatedAt?: string;
  readonly degradedReason?: string;
  readonly manualVirtualNetHosts?: readonly string[];
}

export interface DesktopCompanionSettingsPatch {
  readonly companionEndpoint?: string | null;
  readonly companionAutoSync?: boolean;
  readonly manualVirtualNetHosts?: readonly string[] | string | null;
}

export interface DesktopCompanionApi {
  hasCachedVaultKey(): Promise<boolean>;
  storeVaultKey(
    request: DesktopCompanionStoreVaultKeyRequest,
  ): Promise<DesktopCompanionStoreVaultKeyResult>;
  loadVaultKey(): Promise<DesktopCompanionLoadVaultKeyResult>;
  clearVaultKey(): Promise<DesktopCompanionClearVaultKeyResult>;
  saveRecoveryKit(
    request: DesktopCompanionRecoveryKitRequest,
  ): Promise<DesktopCompanionSaveRecoveryKitResult>;
  getSettings(): Promise<DesktopCompanionSettings>;
  updateSettings(
    patch: DesktopCompanionSettingsPatch,
  ): Promise<DesktopCompanionSettings>;
}

export interface DesktopHerdrCoreDetection {
  readonly installed: boolean;
  readonly running: boolean;
  readonly binaryPath: string | null;
  readonly socketPath: string | null;
  readonly session: string;
  readonly platform: string;
  readonly sharedCore: boolean;
  readonly version: string | null;
  readonly installHint: string;
}

export interface DesktopHerdrCoreBridgeInfo {
  readonly running: boolean;
  readonly baseUrl: string | null;
  readonly wsBaseUrl: string | null;
  readonly token: string | null;
  readonly detection: DesktopHerdrCoreDetection;
}

export interface DesktopHerdrCoreStartResult {
  readonly ok: boolean;
  readonly detection: DesktopHerdrCoreDetection;
  readonly error?: string;
}

export type DesktopWorktreeOpenApp = "vscode" | "cursor" | "finder";

export interface DesktopWorktreeOpenRequest {
  readonly path: string;
  readonly app: DesktopWorktreeOpenApp;
}

export type DesktopWorktreeOpenErrorCode =
  | "INVALID_PATH"
  | "PATH_NOT_ALLOWED"
  | "UNSUPPORTED_APP"
  | "NOT_FOUND"
  | "APP_NOT_FOUND"
  | "NOT_AVAILABLE"
  | "OPEN_FAILED";

export type DesktopWorktreeOpenResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: DesktopWorktreeOpenErrorCode;
      readonly message?: string;
    };

export interface DesktopHerdrCoreApi {
  getBridge(): Promise<DesktopHerdrCoreBridgeInfo>;
  detect(): Promise<DesktopHerdrCoreDetection>;
  startServer(): Promise<DesktopHerdrCoreStartResult>;
  openWorktreeInApp?(
    request: DesktopWorktreeOpenRequest,
  ): Promise<DesktopWorktreeOpenResult>;
}

// Frameless transparent Voice Mode capsules are enabled on macOS and Windows,
// where Electron's transparent non-resizable window + programmatic setBounds
// path renders the floating pill cleanly. Linux stays on the framed window path
// because transparent windows depend on an active X11/Wayland compositor.
export function supportsFramelessVoiceIsland(platform: string): boolean {
  return platform === "darwin" || platform === "win32";
}

// Transparent outer buffer per side on supported frameless capsule platforms
// (macOS and Windows) so CSS renders the pill's soft drop shadow while native
// window shadows and OS corner masks stay disabled (preventing macOS's 1 px
// dark window outline and Windows DWM rectangular artifacts).
export const VOICE_ISLAND_SHADOW_INSET = 16;

export function framelessVoiceIslandInset(platform: string): number {
  return supportsFramelessVoiceIsland(platform) ? VOICE_ISLAND_SHADOW_INSET : 0;
}

export const IPC = {
  intranetTunnelGet: "intranet-tunnel.get",
  intranetTunnelSet: "intranet-tunnel.set",
  computerStatus: "computer.status",
  computerStatusEvent: "computer.status.event",
  computerEnroll: "computer.enroll",
  computerUnenroll: "computer.unenroll",
  computerRuntimeHealthRecheck: "computer.runtime-health.recheck",
  workspacePick: "workspace.pick",
  workspaceList: "workspace.list",
  workspaceRevoke: "workspace.revoke",
  settingsGet: "settings.get",
  settingsSet: "settings.set",
  settingsEvent: "settings.event",
  shortcutsGet: "shortcuts.get",
  shortcutsSet: "shortcuts.set",
  shortcutsEvent: "shortcuts.event",
  windowShowAndFocus: "window.show-and-focus",
  windowNavigate: "window.navigate",
  pocketNoteUpdated: "pocket-note.updated",
  notificationsBadge: "notifications.badge",
  permissionAct: "permission.act",
  permissionOverview: "permission.overview",
  driverUpdateCapabilities: "driver-update.capabilities",
  driverUpdateOpenNvidiaApp: "driver-update.open-nvidia-app",
  driverUpdateOpenDownload: "driver-update.open-download",
  driverUpdateOpenGuide: "driver-update.open-guide",
  driverUpdateInstallState: "driver-update.install-state",
  driverUpdateInstallStateEvent: "driver-update.install-state.event",
  driverUpdateStartInstall: "driver-update.start-install",
  driverUpdateClearState: "driver-update.clear-state",
  herdrCoreGetBridge: "herdr-core.get-bridge",
  herdrCoreDetect: "herdr-core.detect",
  herdrCoreStartServer: "herdr-core.start-server",
  herdrCoreOpenWorktreeInApp: "herdr-core.open-worktree-in-app",
  localModelsStorageOpenFolder: "local-models-storage.open-folder",
  localModelsStorageRevealPath: "local-models-storage.reveal-path",
  vaultMirrorOpenFolder: "vault-mirror.open-folder",
  vaultMirrorRevealPath: "vault-mirror.reveal-path",
  vaultMirrorOpenInObsidian: "vault-mirror.open-in-obsidian",
  artifactFoldersOpen: "artifact-folders.open",
  artifactFoldersDownloadZip: "artifact-folders.download-zip",
  artifactFoldersRevealZip: "artifact-folders.reveal-zip",
  artifactFilesOpenDefault: "artifact-files.open-default",
  artifactFilesDownload: "artifact-files.download",
  artifactFilesReveal: "artifact-files.reveal",
  artifactFilesSaveExport: "artifact-files.save-export",
  artifactFilesExportPdf: "artifact-files.export-pdf",
  artifactFilesRevealExport: "artifact-files.reveal-export",
  agentPackageSave: "agent-package.save",
  agentPackageReveal: "agent-package.reveal",
  artifactPreviewOpen: "artifact-preview.open",
  artifactPreviewPlace: "artifact-preview.place",
  artifactPreviewHide: "artifact-preview.hide",
  artifactPreviewReload: "artifact-preview.reload",
  artifactPreviewClose: "artifact-preview.close",
  artifactPreviewSetOverlay: "artifact-preview.set-overlay",
  artifactPreviewWriteClipboard: "artifact-preview.write-clipboard",
  artifactPreviewState: "artifact-preview.state",
  artifactPreviewAction: "artifact-preview.action",
  piRuntimePrewarm: "pi-runtime.prewarm",
  imessageStatus: "imessage.status",
  imessageStatusEvent: "imessage.status.event",
  imessageSet: "imessage.set",
  imessageAct: "imessage.act",
  pluginMarketplace: "plugin.marketplace",
  pluginImportZip: "plugin.import-zip",
  localAccountAvailable: "local-account.available",
  localAccountSignIn: "local-account.sign-in",
  localAccountSyncEmail: "local-account.sync-email",
  localAccountSyncPassword: "local-account.sync-password",
  localServerOwned: "local-server.owned",
  networkActivity: "network.activity",
  optionalPacksSnapshot: "optional-packs.snapshot",
  optionalPacksPreview: "optional-packs.preview",
  optionalPacksInstall: "optional-packs.install",
  optionalPacksCancel: "optional-packs.cancel",
  updateState: "update.state",
  updateStateEvent: "update.state.event",
  updateOpenPanelEvent: "update.open-panel.event",
  updateConsumePendingOpenPanel: "update.consume-pending-open-panel",
  updateInstall: "update.install",
  updateInstallNow: "update.install-now",
  updateCancelWait: "update.cancel-wait",
  updateCancelDownload: "update.cancel-download",
  updateOpenDownloadPage: "update.open-download-page",
  updateDownload: "update.download",
  updateCheck: "update.check",
  updateInfo: "update.info",
  updateSetChannel: "update.set-channel",
  updateSetPreferences: "update.set-preferences",
  updateReloadPage: "update.reload-page",
  updateDismissRollback: "update.dismiss-rollback",
  updateChangelog: "update.changelog",
  updateMarkChangelogSeen: "update.mark-changelog-seen",
  updateGetGuardReport: "update:get-guard-report",
  updateRollbackToVersion: "update:rollback-to-version",
  updateDeferredState: "update.deferred-state",
  updateDeferredStateEvent: "update.deferred-state.event",
  updateDeferredDrain: "update.deferred-drain",
  updateDeferredCancelDrain: "update.deferred-cancel-drain",
  updateDeferredForceSwitch: "update.deferred-force-switch",
  aboutInfo: "about.info",
  aboutRevealPath: "about.reveal-path",
  aboutOpenExternal: "about.open-external",
  aboutRestartApp: "about.restart-app",
  connectorOAuthPrepare: "connector-oauth.prepare",
  connectorOAuthReturn: "connector-oauth.return",
  previewFrameRefused: "preview.frame-refused",
  previewLocalImage: "preview.local-image",
  previewSetZoom: "preview.set-zoom",
  previewOpen: "preview.open",
  previewPlace: "preview.place",
  previewHide: "preview.hide",
  previewCommand: "preview.command",
  previewClose: "preview.close",
  previewState: "preview.state",
  voiceWindowClosed: "voice-window.closed",
  voiceWindowSetBounds: "voice-window.set-bounds",
  voiceWindowShowMain: "voice-window.show-main",
  languageGet: "language.get",
  languageSet: "language.set",
  themeGet: "theme.get",
  themeSet: "theme.set",
  interfaceModeReport: "interface-mode.report",
  interfaceModeSetEvent: "interface-mode.set.event",
  interfaceModePeekPending: "interface-mode.peek-pending",
  interfaceModeAckPending: "interface-mode.ack-pending",
  interfaceModeConsumePending: "interface-mode.consume-pending",
  mobileCompanionState: "desktop.mobile-companion.state",
  mobileCompanionStateEvent: "desktop.mobile-companion.state.event",
  mobileCompanionRun: "desktop.mobile-companion.run",
  mobileCompanionOpenWindow: "desktop.mobile-companion.open-window",
  tailscaleMeshState: "desktop.tailscale-mesh.state",
  tailscaleMeshStateEvent: "desktop.tailscale-mesh.state.event",
  tailscaleMeshRun: "desktop.tailscale-mesh.run",
  diagnosticsSave: "diagnostics.save",
  pinnedCardsList: "pinned-cards.list",
  pinnedCardsOpen: "pinned-cards.open",
  pinnedCardsUpdate: "pinned-cards.update",
  pinnedCardsClose: "pinned-cards.close",
  pinnedCardsCloseAll: "pinned-cards.close-all",
  pinnedCardsStateEvent: "pinned-cards.state.event",
  localGatewayGetInstallSpec: "local-gateway.get-install-spec",
  localGatewayInstallMagpie: "local-gateway.install-magpie",
  // LingerX onboarding-lx
  onboardingLxOpen: "onboarding-lx.open",
  onboardingLxOpenEvent: "onboarding-lx.open.event",
  onboardingLxState: "onboarding-lx.state",
  onboardingLxStateEvent: "onboarding-lx.state.event",
  onboardingLxRefreshRadar: "onboarding-lx.refresh-radar",
  onboardingLxSetQuickPanelShortcut: "onboarding-lx.set-quick-panel-shortcut",
  onboardingLxTryQuickPanel: "onboarding-lx.try-quick-panel",
  onboardingLxSetOpenAtLogin: "onboarding-lx.set-open-at-login",
  onboardingLxSetHudIsland: "onboarding-lx.set-hud-island",
  onboardingLxPickReadOnlyFolder: "onboarding-lx.pick-read-only-folder",
  onboardingLxUpdateState: "onboarding-lx.update-state",
  onboardingLxCancelBackgroundDownload:
    "onboarding-lx.cancel-background-download",
  onboardingLxQuickPhoneStart: "onboarding-lx.quick-phone.start",
  onboardingLxQuickPhoneStop: "onboarding-lx.quick-phone.stop",
  onboardingLxQuickPhoneState: "onboarding-lx.quick-phone.state",
  companionHasCachedVaultKey: "companion.has-cached-vault-key",
  companionStoreVaultKey: "companion.store-vault-key",
  companionLoadVaultKey: "companion.load-vault-key",
  companionClearVaultKey: "companion.clear-vault-key",
  companionSaveRecoveryKit: "companion.save-recovery-kit",
  companionGetSettings: "companion.get-settings",
  companionUpdateSettings: "companion.update-settings",
  ...WORLD_RADIO_IPC,
  ...ATLAS_VIDEOS_IPC,
  airgapState: "desktop.airgap.state",
  airgapSet: "desktop.airgap.set",
  airgapStateEvent: "desktop.airgap.state.event",
  coreModulesState: "desktop.core-modules.state",
  coreModulesSet: "desktop.core-modules.set",
  coreModulesReset: "desktop.core-modules.reset",
  coreModulesStateEvent: "desktop.core-modules.state.event",
  fileOrganizer: "desktop.file-organizer",
  localVaultsList: "local-vaults.list",
  localVaultsPickAndMount: "local-vaults.pick-and-mount",
  localVaultsUnmount: "local-vaults.unmount",
  localVaultsUpdateAccess: "local-vaults.update-access",
  localVaultsReindex: "local-vaults.reindex",
  localVaultsReadSource: "local-vaults.read-source",
  localVaultsSearch: "local-vaults.search",
  localVaultsOpenInObsidian: "local-vaults.open-in-obsidian",
  localVaultsRevealFile: "local-vaults.reveal-file",
  localVaultsCliStatus: "local-vaults.cli-status",
  localVaultsCliInstall: "local-vaults.cli-install",
  deepLinkConsumePending: "deep-link.consume-pending",
  deepLinkEvent: "deep-link.event",
  ...OPEN_KITCHEN_IPC,
  ...WATCH_PIP_IPC,
  credentialVaultStatus: "credential-vault.status",
  credentialVaultList: "credential-vault.list",
  credentialVaultSave: "credential-vault.save",
  credentialVaultReveal: "credential-vault.reveal",
  credentialVaultDelete: "credential-vault.delete",
  credentialVaultClearAll: "credential-vault.clear-all",
  credentialVaultSubmitSecureForm: "credential-vault.submit-secure-form",
  ...RESOURCE_MANAGER_IPC,
  ...STORAGE_MANAGER_IPC,
  ...ASSISTANT_WORKSPACES_IPC,
  ...UNIFIED_GATEWAY_IPC,
  ...LOCAL_MODELS_UX_IPC,
  ...DEVELOPER_MODE_IPC,
  ...DOCK_VISIBILITY_IPC,
  ...HAPTICS_IPC,
  ...POWER_AWAKE_IPC,
  ...GLOBAL_DICTATION_IPC,
  ...MEETING_CALL_DETECTOR_IPC,
  ...RELAY_CHAIN_IPC,
  ...DEVICE_AUDIT_IPC,
  setupTelemetryState: "setup-telemetry.state",
  setupTelemetryRespond: "setup-telemetry.respond",
} as const;
