import os from "node:os";
import path from "node:path";

import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Notification,
  safeStorage,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import { LOCAL_MODEL_ID_PATTERN } from "@linger/service-kit/local-model-id";
import { z } from "zod";

import {
  GATEWAY_MODE_IPC,
  IPC,
  type ComputerStatus,
  type DesktopAboutInfo,
  type DesktopAboutLinkTarget,
  type DesktopAboutPathTarget,
  type DesktopSettings,
  type DesktopUpdateOpenPanelPayload,
  type DesktopUpdateState,
  type DesktopVersionInfo,
  type GatewayConsoleSettings,
  type GatewayConsoleSettingsPatch,
  type LocalAccountSignIn,
  type WorkspaceGrantView,
} from "../shared/api.js";
import { LANGUAGES } from "../i18n/language.js";
import type { AgentPackagesHost } from "./agent-packages.js";
import type { ArtifactFilesHost } from "./artifact-files.js";
import type { ArtifactFoldersHost } from "./artifact-folders.js";
import type { BundleStoreModule } from "./bundle-store.js";
import type { BundleUpdaterModule } from "./bundle-updater.js";
import {
  registerDeferredUpgradeIpc,
  runRollbackToPreviousVersion,
} from "./desktop-ipc-deferred.js";
import {
  registerAirgapAndCoreModulesIpc,
  subscribeOptionalBusEvents,
  type DesktopAirgapHost,
} from "./desktop-ipc-airgap.js";
import { registerGatewayModeIpcHandlers } from "./desktop-ipc-gateway-mode.js";
import type { GatewayModeController } from "./gateway-mode-controller.js";
import {
  registerDeveloperModeIpc,
  type DesktopDeveloperModeHost,
} from "./desktop-ipc-developer-mode.js";
import { registerIntranetTunnelIpc } from "./desktop-ipc-intranet-tunnel-lingerx.js";
import { registerDeviceAuditIpc } from "./desktop-ipc-device-audit-lingerx.js";
import { registerRelayChainIpc } from "./desktop-ipc-relay-chain-lingerx.js";
import { registerPowerAwakeIpc } from "./desktop-ipc-power-awake.js";
import {
  type DockVisibilityLingerxModule,
  registerDockVisibilityIpc,
} from "./dock-visibility-lingerx.js";
import { registerWatchPipIpc } from "./watch-pip-lingerx/ipc.js";
import type { WatchPipModule } from "./watch-pip-lingerx/module.js";
import {
  type HapticsLingerxModule,
  registerHapticsIpc,
} from "./haptics-lingerx.js";
import type { PowerAwakeLingerxModule } from "./power-awake-lingerx.js";
import { DEVELOPER_CDP_HOST } from "../shared/developer-mode-api.js";
import { registerWrappedIpc } from "./desktop-ipc-wrapped.js";
import { registerRearviewIpcHandlers } from "./desktop-ipc-rearview-lingerx.js";
import { registerPointChatDesktopIpc } from "./point-chat/ipc.js";
import { registerTeachTaskIpc } from "./teach-task/ipc.js";
import { registerGlobalDictationIpc } from "./global-dictation-lingerx/ipc.js";
import { registerMeetingCallDetectorIpc } from "./meeting-call-detector-lingerx/ipc.js";
import type { BundledPiPrewarmHost } from "./bundled-pi-prewarm.js";
import type { ChangelogReader } from "./changelog.js";
import {
  createElectronCompanionVaultKeyStore,
  registerCompanionVaultIpc,
  type CompanionAirGapAdapter,
  type CompanionVaultKeysHost,
  type ManualVirtualNetHostsSyncRequest,
  type ManualVirtualNetHostsSyncResult,
} from "./companion-vault-keys.js";
import { validateManualVirtualNetHosts } from "./companion/network.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  THEME_PREFERENCES,
  allowLoopbackUpdateFeed,
  configuredUpdateChannel,
  configuredUpdateFeedUrl,
  configuredUpdateMirrorUrl,
  isAutoCheckUpdatesEnabled,
  isAutoDownloadUpdatesEnabled,
  isAutoInstallUpdatesWhenIdle,
  isUpdateFeedOverriddenByEnv,
  type WorkspaceGrant,
} from "./config.js";
import { ConnectorOAuth } from "./connector-oauth.js";
import {
  registerAgentPackagesIpcHandlers,
  registerLocalVaultsIpcHandlers,
  type DesktopLocalVaultsIpcHost,
} from "./desktop-ipc-local-vaults.js";
import type { DiagnosticsModule } from "./diagnostics.js";
import type { DriverUpdaterHost } from "./driver-updater.js";
import type { EnrollmentModule } from "./enrollment.js";
import {
  isValidGlobalAccelerator,
  isValidReasoningEffortPreference,
  type GlobalShortcutModule,
} from "./global-shortcut.js";
import type { HerdrCoreBridgeHost } from "./herdr-core/module.js";
import type { IMessageModule } from "./imessage.js";
import type { LanguageModule } from "./language.js";
import type { LocalModelsStorageHost } from "./local-models-storage.js";
import {
  registerStorageIpc,
  type VaultMirrorStorageHost,
} from "./vault-mirror-storage.js";
import {
  executeMagpieInstall,
  getMagpieInstallSpec,
  MAGPIE_RELEASES_URL,
} from "./magpie-install-gate.js";
import type { PluginMarketplace } from "./plugin-marketplace.js";
import type { LocalPluginImporterHost } from "./local-plugins.js";
import type { LocalServerModule } from "./local-server.js";
import type { Module, ModuleContext } from "./modules.js";
import {
  DESKTOP_ABOUT_EXTERNAL_URLS,
  DESKTOP_ABOUT_LINK_TARGETS,
} from "./upstream-attribution.js";
import {
  hasForbiddenObjectKeys,
  rejectForbiddenKeys,
  sanitizeErrorForRenderer,
} from "./desktop-ipc-sanitizers.js";
import { hasControlChars, sameOrigin, SHELL_ORIGIN } from "./navigation.js";
import { registerOnboardingLxDesktopIpc } from "./onboarding-lx/ipc.js";
import {
  registerOptionalPacksIpc,
  type OptionalPackManager,
} from "./optional-packs/index.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import { applyShellTheme } from "./shell-theme.js";
import type { SetupTelemetryHost } from "./setup-telemetry.js";
import {
  readDesktopPermissionOverview,
  runDesktopPermissionStep,
  type DesktopPermissionHost,
} from "./system-permissions.js";
import type { DesktopTrayHost } from "./tray.js";
import { buildUpdateGuardReport } from "./update-guard-report.js";
import {
  assertCanUpdateCustomSources,
  isValidUpdateFeedUrlInput,
} from "./update-feed-policy.js";
import {
  CONFIGURED_UPDATE_CHANNELS,
  DEFAULT_FEED_URL,
  DESKTOP_RELEASE_CHANNELS,
  isValidUpdateMirrorUrl,
  resolveBundleUpdateChannel,
  resolveDesktopReleaseChannel,
} from "./update-manifest.js";
import {
  cancelDownloadingDesktopUpdate,
  cancelWaitingDesktopUpdate,
  checkDesktopUpdates,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  openDesktopUpdateDownloadPage,
  resetPendingDesktopUpdates,
  shellUpdateView,
} from "./update-state.js";
import type { UpdaterModule } from "./updater.js";
import { resolveEffectiveAppVersion } from "./v2-runtime-helpers.js";
import type { WindowManagerModule } from "./window-manager.js";
import type { WorkspaceGrantsModule } from "./workspace-grants.js";
import type { MobileCompanionState } from "../shared/mobile-companion.js";
import type { TailscaleMeshState } from "../shared/tailscale-mesh.js";
import {
  pinnedCardIdInput,
  pinnedCardOpenInput,
  pinnedCardUpdateInput,
} from "./pinned-cards-ipc-schema.js";
import type { DesktopPinnedCardsHost } from "./pinned-cards.js";
import { registerAtlasVideosIpc } from "./atlas-videos/gateway-reader.js";
import { registerWorldRadioIpc } from "./world-radio/ipc.js";
import { registerSoulGrowthIpc } from "./desktop-ipc-soul-growth-lingerx.js";

export interface DesktopMobileCompanionHost {
  state(): MobileCompanionState;
  runCommand(rawCommand: unknown): Promise<MobileCompanionState>;
  show(): void;
  refreshManualVirtualNetHosts?(): Promise<void> | void;
}

export interface DesktopTailscaleMeshHost {
  state(): TailscaleMeshState;
  runCommand(rawCommand: unknown): Promise<TailscaleMeshState>;
  refreshManualVirtualNetHosts?(): Promise<TailscaleMeshState | void> | void;
}

export interface DesktopAboutHost {
  readonly userDataDir: string;
  readonly logsDir: string;
  readonly updatesDir: string;
  readonly localHomeDir?: () => string | undefined;
  readonly isPackaged?: boolean;
  readonly revealPath?: (targetPath: string) => Promise<void>;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly restartApp?: () => Promise<boolean | void>;
}

const noControlChars = (value: string): boolean => !hasControlChars(value);

const grantIdInput = z
  .string()
  .min(1)
  .max(128)
  .refine(noControlChars, "Invalid grant id");
// Electron's badge is a count on the app icon, so it takes only a small
// non-negative integer.
const badgeCountInput = z.number().int().min(0).max(1_000_000);
const languageInput = z.enum(LANGUAGES);
const themePreferenceInput = z.enum(THEME_PREFERENCES);
const interfaceModeInput = z.enum(["simple", "expert"]).nullable();
const interfaceModeValueInput = z.enum(["simple", "expert"]);
const channelInput = z.enum(CONFIGURED_UPDATE_CHANNELS);
const desktopReleaseChannelInput = z.enum(DESKTOP_RELEASE_CHANNELS);
const updateCheckIntervalMinutesInput = z.union([
  z.literal(60),
  z.literal(360),
  z.literal(720),
  z.literal(1440),
]);
const updateFeedUrlPatchInput = z.union([
  z.null(),
  z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(noControlChars, "Invalid update feed URL")
    .refine(
      (raw) => isValidUpdateFeedUrlInput(raw, allowLoopbackUpdateFeed()),
      "Update feed URL must be a public https URL",
    ),
]);
const updateMirrorUrlPatchInput = z.union([
  z.null(),
  z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(noControlChars, "Invalid update mirror URL")
    .refine(
      isValidUpdateMirrorUrl,
      "Update mirror URL must be a public https URL",
    ),
]);
const updatePreferencesPatchInput = z
  .object({
    channel: desktopReleaseChannelInput.optional(),
    autoCheckUpdates: z.boolean().optional(),
    updateCheckIntervalMinutes: updateCheckIntervalMinutesInput.optional(),
    autoDownloadUpdates: z.boolean().optional(),
    autoInstallUpdatesWhenIdle: z.boolean().optional(),
    updateFeedUrl: updateFeedUrlPatchInput.optional(),
    updateMirrorUrl: updateMirrorUrlPatchInput.optional(),
  })
  .strict();
const aboutPathTargetInput = z.enum(["config", "logs", "localHome", "updates"]);
const aboutLinkTargetInput = z.enum(DESKTOP_ABOUT_LINK_TARGETS);
const changelogVersionInput = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/);
const voiceWindowFrameNameInput = z
  .string()
  .min(1)
  .max(128)
  .refine(noControlChars, "Invalid frame name");
const voiceWindowBoundsInput = z
  .object({
    expanded: z.boolean(),
    width: z.number().finite().int().min(240).max(4096),
    height: z.number().finite().int().min(48).max(4096),
  })
  .strict();
// The server address is not settable from the SPA: a page served by one
// server must not be able to repoint the app. It changes on app://offline.
const settingsPatchInput = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(noControlChars, "Invalid display name")
      .optional(),
    preventSleep: z.boolean().optional(),
    autoInstallUpdatesWhenIdle: z.boolean().optional(),
  })
  .strict();

const shortcutBindingPatchInput = z
  .object({
    enabled: z.boolean().optional(),
    accelerator: z
      .union([
        z.null(),
        z
          .string()
          .trim()
          .min(1)
          .max(64)
          .refine(isValidGlobalAccelerator, "Invalid shortcut accelerator"),
      ])
      .optional(),
  })
  .strict();

const shortcutsPatchInput = shortcutBindingPatchInput
  .extend({
    quickPanel: shortcutBindingPatchInput.optional(),
    quickAskReasoningEffort: z
      .union([
        z.null(),
        z
          .string()
          .trim()
          .min(1)
          .max(20)
          .refine(
            isValidReasoningEffortPreference,
            "Invalid Quick Ask reasoning effort",
          ),
      ])
      .optional(),
    worldRadioNext: shortcutBindingPatchInput.optional(),
    worldRadioToggle: shortcutBindingPatchInput.optional(),
  })
  .strict();

const worktreeOpenInput = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine(noControlChars, "Path must not contain control characters"),
    app: z.enum(["vscode", "cursor", "finder"]),
  })
  .strict();

const promptablePermissionId = z.enum([
  "screen_recording",
  "accessibility",
  "microphone",
  "automation",
  "folders",
]);
const extendedPermissionId = z.enum([
  "screen_recording",
  "accessibility",
  "microphone",
  "automation",
  "folders",
  "full_disk",
  "app_management",
]);
const permissionStepInput = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("prompt"),
      subject: z.literal("linger"),
      permission: promptablePermissionId,
    })
    .strict(),
  z
    .object({
      action: z.literal("open_settings"),
      subject: z.enum(["linger", "computer_use"]),
      permission: extendedPermissionId,
    })
    .strict(),
  z
    .object({ action: z.literal("relaunch"), subject: z.literal("linger") })
    .strict(),
]);

const driverInstallRequestInput = z
  .object({
    gpuName: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(noControlChars, "Invalid GPU name")
      .optional(),
    requiredCuda: z
      .string()
      .trim()
      .regex(/^\d+(?:\.\d+){0,2}$/)
      .optional(),
    resumeModelId: z.string().trim().regex(LOCAL_MODEL_ID_PATTERN).optional(),
  })
  .strict();

const desktopCommandInput = (label: string) =>
  z
    .unknown()
    .refine(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).length <= 16 &&
        !hasForbiddenObjectKeys(value),
      `Invalid ${label}`,
    )
    .pipe(
      z
        .object({
          op: z
            .string()
            .min(1)
            .max(64)
            .refine(noControlChars, "Invalid operation"),
        })
        .passthrough(),
    );
const mobileCompanionCommandInput = desktopCommandInput(
  "mobile companion command",
);
const tailscaleMeshCommandInput = desktopCommandInput("Tailscale Mesh command");
const artifactFolderOpenInput = z
  .object({
    publicationGroupId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    rootPath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((value) => !value.includes("\0")),
    roomId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .optional(),
  })
  .strict();

const artifactFileInput = z
  .object({
    documentId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    versionId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .optional(),
    filename: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((value) => !value.includes("\0")),
    mediaType: z.string().trim().max(256).optional(),
  })
  .strict();

const artifactFileDownloadInput = artifactFileInput
  .extend({
    saveCopy: z.boolean().optional(),
  })
  .strict();

const artifactExportFormatInput = z.enum(["md", "docx", "pptx", "pdf", "png"]);

const artifactFileSaveExportInput = z
  .object({
    filename: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((value) => !value.includes("\0")),
    bytes: z.instanceof(Uint8Array),
    format: artifactExportFormatInput,
  })
  .strict();

const artifactFileExportPdfInput = z
  .object({
    filename: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((value) => !value.includes("\0")),
    html: z
      .string()
      .min(1)
      .max(10 * 1024 * 1024),
  })
  .strict();

const artifactFileRevealExportInput = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"));

const piPrewarmReasonInput = z.enum(["byok", "local", "pi"]);
const setupTelemetryDecisionInput = z.enum(["share", "dismiss"]);
const imessagePatchInput = z
  .object({
    enabled: z.boolean().optional(),
    // The module checks each handle; this only bounds the input.
    handles: z.array(z.string().max(320)).max(50).optional(),
  })
  .strict();
const imessageActionInput = z.enum([
  "request_automation",
  "open_full_disk_settings",
  "open_automation_settings",
  "open_messages",
  "retry_install",
  "start_pairing",
]);

const view = (grant: WorkspaceGrant): WorkspaceGrantView => ({ ...grant });

/** The part of Electron's `app` that the unread badge uses; Windows has none. */
export interface DesktopBadgeHost {
  setBadgeCount(count: number): boolean;
}

// The page learns what the tray shows; Install opens a release page itself,
// so its URL stays in the main process.
// The preload API handlers. Every call must come from a frame on
// the configured server origin; inputs are validated with zod.
export class DesktopIpcModule implements Module {
  readonly name = "DesktopIpc";
  readonly dependsOn: readonly string[];
  readonly stopDependsOn = [
    "WindowManager",
    "GlobalShortcut",
    "Tray",
    "LocalServer",
    "MobileCompanion",
    "TailscaleMesh",
    "BundleStore",
    "BundleUpdater",
    "ReleaseOrchestrator",
    "HerdrCoreBridge",
    "PinnedCards",
    "WorldRadio",
    "WatchPip",
  ];
  readonly #badge: DesktopBadgeHost | undefined;
  readonly #defaultDisplayName: string;
  readonly #shellVersion: string | undefined;
  readonly #tunnelControlToken: (() => string | undefined) | undefined;
  readonly #isLocalMode: (() => Promise<boolean> | boolean) | undefined;
  // Whether the IMessage module runs (macOS only).
  readonly #imessage: boolean;
  // Set on macOS only.
  readonly #permissions: DesktopPermissionHost | undefined;
  readonly #tray: DesktopTrayHost | undefined;
  readonly #driverUpdater: DriverUpdaterHost | undefined;
  readonly #herdrCoreBridge: HerdrCoreBridgeHost | undefined;
  readonly #localModelsStorage: LocalModelsStorageHost | undefined;
  readonly #vaultMirrorStorage: VaultMirrorStorageHost | undefined;
  readonly #artifactFiles: ArtifactFilesHost | undefined;
  readonly #agentPackages: AgentPackagesHost | undefined;
  readonly #artifactFolders: ArtifactFoldersHost | undefined;
  readonly #marketplace: PluginMarketplace | undefined;
  readonly #localPluginImporter: LocalPluginImporterHost | undefined;
  readonly #piPrewarmer: BundledPiPrewarmHost | undefined;
  readonly #changelog: ChangelogReader | undefined;
  readonly #mobileCompanion: DesktopMobileCompanionHost | undefined;
  readonly #tailscaleMesh: DesktopTailscaleMeshHost | undefined;
  readonly #pinnedCards: DesktopPinnedCardsHost | undefined;
  readonly #aboutHost: DesktopAboutHost | undefined;
  readonly #optionalPacks: OptionalPackManager | undefined;
  readonly #companionVaultKeys: CompanionVaultKeysHost | undefined;
  readonly #companionAirGap: CompanionAirGapAdapter | undefined;
  readonly #syncManualVirtualNetHosts:
    | ((
        hosts: readonly string[],
        request?: ManualVirtualNetHostsSyncRequest,
      ) =>
        | Promise<ManualVirtualNetHostsSyncResult | void>
        | ManualVirtualNetHostsSyncResult
        | void)
    | undefined;
  readonly #localVaultsHost: DesktopLocalVaultsIpcHost | undefined;
  readonly #developerModeHost: DesktopDeveloperModeHost | undefined;
  readonly #setupTelemetry: SetupTelemetryHost | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: {
    badge?: DesktopBadgeHost;
    defaultDisplayName: string;
    shellVersion?: string;
    tunnelControlToken?: () => string | undefined;
    isLocalMode?: () => Promise<boolean> | boolean;
    permissions?: DesktopPermissionHost;
    tray?: DesktopTrayHost;
    driverUpdater?: DriverUpdaterHost;
    herdrCoreBridge?: HerdrCoreBridgeHost;
    localModelsStorage?: LocalModelsStorageHost;
    vaultMirrorStorage?: VaultMirrorStorageHost;
    artifactFiles?: ArtifactFilesHost;
    agentPackages?: AgentPackagesHost;
    artifactFolders?: ArtifactFoldersHost;
    marketplace?: PluginMarketplace;
    localPluginImporter?: LocalPluginImporterHost;
    piPrewarmer?: BundledPiPrewarmHost;
    changelog?: ChangelogReader;
    mobileCompanion?: DesktopMobileCompanionHost;
    tailscaleMesh?: DesktopTailscaleMeshHost;
    pinnedCards?: DesktopPinnedCardsHost;
    aboutHost?: DesktopAboutHost;
    optionalPacks?: OptionalPackManager;
    companionVaultKeys?: CompanionVaultKeysHost;
    companionAirGap?: CompanionAirGapAdapter;
    syncManualVirtualNetHosts?: (
      hosts: readonly string[],
      request?: ManualVirtualNetHostsSyncRequest,
    ) =>
      | Promise<ManualVirtualNetHostsSyncResult | void>
      | ManualVirtualNetHostsSyncResult
      | void;
    localVaultsHost?: DesktopLocalVaultsIpcHost;
    developerModeHost?: DesktopDeveloperModeHost;
    setupTelemetry?: SetupTelemetryHost;
    imessage?: boolean;
  }) {
    this.#badge = options.badge;
    this.#defaultDisplayName = options.defaultDisplayName;
    this.#shellVersion = options.shellVersion;
    this.#tunnelControlToken = options.tunnelControlToken;
    this.#isLocalMode = options.isLocalMode;
    this.#imessage = options.imessage ?? false;
    this.dependsOn = [
      "Enrollment",
      "PowerGuard",
      "ComputerDaemon",
      "Diagnostics",
      "WorkspaceGrants",
      "Updater",
      "Language",
      ...(this.#imessage ? ["IMessage"] : []),
    ];
    this.#permissions = options.permissions;
    this.#tray = options.tray;
    this.#driverUpdater = options.driverUpdater;
    this.#herdrCoreBridge = options.herdrCoreBridge;
    this.#localModelsStorage = options.localModelsStorage;
    this.#vaultMirrorStorage = options.vaultMirrorStorage;
    this.#artifactFiles = options.artifactFiles;
    this.#agentPackages = options.agentPackages;
    this.#artifactFolders = options.artifactFolders;
    this.#marketplace = options.marketplace;
    this.#localPluginImporter = options.localPluginImporter;
    this.#piPrewarmer = options.piPrewarmer;
    this.#changelog = options.changelog;
    this.#mobileCompanion = options.mobileCompanion;
    this.#tailscaleMesh = options.tailscaleMesh;
    this.#pinnedCards = options.pinnedCards;
    this.#aboutHost = options.aboutHost;
    this.#optionalPacks = options.optionalPacks;
    this.#companionVaultKeys = options.companionVaultKeys;
    this.#companionAirGap = options.companionAirGap;
    this.#syncManualVirtualNetHosts = options.syncManualVirtualNetHosts;
    this.#localVaultsHost = options.localVaultsHost;
    this.#developerModeHost = options.developerModeHost;
    this.#setupTelemetry = options.setupTelemetry;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const optionalModule = <T extends Module>(name: string): T | undefined => {
      try {
        return ctx.get<T>(name);
      } catch {
        return undefined;
      }
    };
    const daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    const enrollment = ctx.get<EnrollmentModule>("Enrollment");
    const grants = ctx.get<WorkspaceGrantsModule>("WorkspaceGrants");
    const windows = ctx.get<WindowManagerModule>("WindowManager");
    const power = ctx.get<PowerGuardModule>("PowerGuard");
    const dockVisibility =
      optionalModule<DockVisibilityLingerxModule>("DockVisibility");
    const haptics = optionalModule<HapticsLingerxModule>("Haptics");
    const powerAwake =
      optionalModule<PowerAwakeLingerxModule>("PowerAwakeGuard");
    const watchPip = optionalModule<WatchPipModule>("WatchPip");
    const localServer = optionalModule<LocalServerModule>("LocalServer");
    const updater = ctx.get<UpdaterModule>("Updater");
    const language = ctx.get<LanguageModule>("Language");
    const diagnostics = ctx.get<DiagnosticsModule>("Diagnostics");

    const oauth = new ConnectorOAuth();
    ipcMain.handle(IPC.connectorOAuthPrepare, (event: IpcMainInvokeEvent) => {
      const contents = windows.webContents();
      const origin = ctx.config.get().serverUrl;
      const frameOrigin = event.senderFrame?.origin;
      if (
        !contents ||
        contents.isDestroyed?.() ||
        !contents.mainFrame ||
        !origin ||
        event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        (typeof frameOrigin === "string" && !sameOrigin(frameOrigin, origin)) ||
        !sameOrigin(contents.getURL(), origin)
      ) {
        throw new Error("Not allowed");
      }
      return oauth.prepare((account) => {
        const activeServer = ctx.config.get().serverUrl;
        if (
          contents.isDestroyed() ||
          !activeServer ||
          !sameOrigin(activeServer, origin) ||
          !sameOrigin(contents.getURL(), origin) ||
          contents !== windows.webContents()
        )
          return;
        windows.show();
        if (process.platform === "darwin") app.focus({ steal: true });
        contents.send(IPC.connectorOAuthReturn, account);
      });
    });
    this.#unsubscribe.push(() => {
      ipcMain.removeHandler(IPC.connectorOAuthPrepare);
      oauth.stop();
    });

    const status = (): ComputerStatus => {
      const computerId = ctx.config.get().computerId;
      return {
        bridge: daemon.connection(),
        runtime: daemon.state(),
        ...(computerId ? { computerId } : {}),
        activeOperations: daemon.running(),
        preventSleep:
          power.active() || Boolean(powerAwake?.snapshot().blocking),
      };
    };
    const settings = (): DesktopSettings => {
      const config = ctx.config.get();
      return {
        serverUrl: config.serverUrl ?? "",
        displayName: config.displayName ?? this.#defaultDisplayName,
        preventSleep: power.alwaysOn(),
        autoInstallUpdatesWhenIdle: isAutoInstallUpdatesWhenIdle(config),
        closedLid: power.closedLid,
      };
    };
    const isFromMainSpa = (event: IpcMainInvokeEvent): boolean => {
      const serverUrl = ctx.config.get().serverUrl;
      const origin = event.senderFrame?.origin;
      const contents = windows.webContents();
      return Boolean(
        serverUrl &&
        origin &&
        sameOrigin(origin, serverUrl) &&
        contents &&
        !contents.isDestroyed?.() &&
        contents.mainFrame &&
        event.sender === contents &&
        event.senderFrame === contents.mainFrame &&
        (typeof contents.getURL !== "function" ||
          sameOrigin(contents.getURL(), serverUrl)),
      );
    };
    const isFromGatewayConsole = (event: IpcMainInvokeEvent): boolean => {
      const gwContents = windows.gatewayWebContents?.();
      if (
        !gwContents ||
        gwContents.isDestroyed?.() ||
        !gwContents.mainFrame ||
        event.sender !== gwContents ||
        event.senderFrame !== gwContents.mainFrame
      ) {
        return false;
      }
      const frameOrigin = event.senderFrame?.origin;
      if (frameOrigin !== SHELL_ORIGIN) return false;
      const url =
        typeof gwContents.getURL === "function" ? gwContents.getURL() : "";
      return (
        url === `${SHELL_ORIGIN}/gateway.html` ||
        url === `${SHELL_ORIGIN}/gateway`
      );
    };
    const handle = (
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ): void => {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args) => {
        if (!isFromMainSpa(event)) {
          ctx.log.warn("ipc.rejected_origin", { channel });
          throw new Error("Not allowed");
        }
        return handler(...args);
      });
      this.#unsubscribe.push(() => ipcMain.removeHandler(channel));
    };
    const handleMainOrGateway = (
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ): void => {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args) => {
        if (!isFromMainSpa(event) && !isFromGatewayConsole(event)) {
          ctx.log.warn("ipc.rejected_origin", { channel });
          throw new Error("Not allowed");
        }
        return handler(...args);
      });
      this.#unsubscribe.push(() => ipcMain.removeHandler(channel));
    };
    const handleGatewayOnly = (
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ): void => {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args) => {
        if (!isFromGatewayConsole(event)) {
          ctx.log.warn("ipc.rejected_origin", { channel });
          throw new Error("Not allowed");
        }
        return handler(...args);
      });
      this.#unsubscribe.push(() => ipcMain.removeHandler(channel));
    };

    handle(IPC.computerStatus, () => status());
    handle(IPC.computerEnroll, () => enrollment.enroll());
    handle(IPC.computerUnenroll, () => enrollment.unenroll());
    handle(IPC.workspacePick, async () => {
      const grant = await grants.pick();
      return grant ? view(grant) : null;
    });
    handle(IPC.workspaceList, () => grants.list().map(view));
    handle(IPC.workspaceRevoke, (grantId) => {
      grants.revoke(grantIdInput.parse(grantId));
    });
    const bundleStore = optionalModule<BundleStoreModule>("BundleStore");
    const bundleUpdater = optionalModule<BundleUpdaterModule>("BundleUpdater");
    const orchestrator = optionalModule<ReleaseOrchestratorModule>(
      "ReleaseOrchestrator",
    );

    handle(IPC.settingsGet, () => settings());
    handle(IPC.settingsSet, (patch) => {
      const parsed = settingsPatchInput.parse(patch);
      const before = settings().displayName;
      if (parsed.displayName !== undefined) {
        ctx.config.update({ displayName: parsed.displayName });
        // The daemon announces the name; a new name restarts it when idle.
        if (settings().displayName !== before) ctx.bus.emit("computer.renamed");
      }
      if (parsed.preventSleep !== undefined)
        power.setAlwaysOn(parsed.preventSleep);
      if (parsed.autoInstallUpdatesWhenIdle !== undefined) {
        const previousAutoInstall = isAutoInstallUpdatesWhenIdle(
          ctx.config.get(),
        );
        ctx.config.update({
          autoInstallUpdatesWhenIdle: parsed.autoInstallUpdatesWhenIdle,
        });
        if (parsed.autoInstallUpdatesWhenIdle !== previousAutoInstall) {
          updater.onAutoInstallPreferenceChanged?.(
            parsed.autoInstallUpdatesWhenIdle,
          );
          orchestrator?.onAutoInstallPreferenceChanged?.(
            parsed.autoInstallUpdatesWhenIdle,
          );
          pushSettings();
        }
      }
      return settings();
    });
    handle(IPC.notificationsBadge, (count) => {
      const unread = badgeCountInput.parse(count);
      this.#badge?.setBadgeCount(unread);
      this.#tray?.setUnreadCount(unread);
    });

    // Origin is already checked. Local activity also requires the installed server.
    handle(
      IPC.localAccountAvailable,
      () => localServer?.servesWindow() ?? Promise.resolve(false),
    );
    const owns = () =>
      localServer?.ownsWindow(ctx.config.get().serverUrl) ??
      Promise.resolve(false);
    handle(IPC.localServerOwned, owns);
    registerIntranetTunnelIpc(handle, {
      owns,
      serverUrl: () => ctx.config.get().serverUrl,
      token: () => this.#tunnelControlToken?.(),
    });
    const relayStorageDir = () =>
      this.#aboutHost?.localHomeDir?.() ??
      localServer?.home ??
      (typeof app?.getPath === "function"
        ? app.getPath("userData")
        : undefined);
    const relayChainController = registerRelayChainIpc(handle, {
      owns,
      serverUrl: () => ctx.config.get().serverUrl,
      token: () => this.#tunnelControlToken?.(),
      storageDir: relayStorageDir,
      getSafeStorage: () => safeStorage,
    });
    const syncRelayChainSecrets = () => {
      void relayChainController.rehydrateSecrets().catch(() => undefined);
    };
    this.#unsubscribe.push(
      ctx.bus.on("local-server.changed", syncRelayChainSecrets),
      ctx.bus.on("server.changed", syncRelayChainSecrets),
    );
    syncRelayChainSecrets();
    registerDeviceAuditIpc(handle, {
      owns,
      serverUrl: () => ctx.config.get().serverUrl,
      token: () => this.#tunnelControlToken?.(),
      storageDir: relayStorageDir,
    });
    handle(IPC.networkActivity, (clear) =>
      daemon.networkActivity.read(clear, owns),
    );
    registerOptionalPacksIpc(handle, this.#optionalPacks, owns);
    handle(IPC.localAccountSignIn, async (): Promise<LocalAccountSignIn> => {
      if (!localServer) {
        return {
          ok: false,
          message: "This window is not showing the LingerX on this computer.",
        };
      }
      try {
        await localServer.signInWithAccount(ctx.config.get().serverUrl);
        ctx.log.info("local_server.account_signed_in", {});
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn("local_server.account_sign_in_failed", { error: message });
        return { ok: false, message: sanitizeErrorForRenderer(error) };
      }
    });
    handle(IPC.localAccountSyncEmail, async (): Promise<void> => {
      if (!localServer) return;
      try {
        await localServer.syncAccountEmail();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn("local_server.account_email_sync_failed", {
          error: message,
        });
      }
    });
    handle(
      IPC.localAccountSyncPassword,
      async (password: unknown): Promise<void> => {
        if (
          !localServer ||
          typeof password !== "string" ||
          !password ||
          password.length > 4096
        )
          return;
        try {
          await localServer.syncAccountPassword(password);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          ctx.log.warn("local_server.account_password_sync_failed", {
            error: message,
          });
        }
      },
    );

    // The language picked in the page's Settings, and current shell language
    // so first-run Web windows inherit the desktop's detected locale.
    handle(IPC.languageGet, () => language.current());
    handle(IPC.languageSet, (tag) => {
      language.choose(languageInput.parse(tag));
    });
    // Sync appearance preference to Electron's nativeTheme.themeSource so
    // titlebars and auxiliary windows match manual light/dark overrides.
    handle(IPC.themeGet, () => ctx.config.get().theme ?? "system");
    handle(IPC.themeSet, (preference) => {
      const next = themePreferenceInput.parse(preference);
      ctx.config.update({ theme: next });
      applyShellTheme(next);
    });
    handle(IPC.interfaceModeReport, (mode) => {
      this.#tray?.setInterfaceMode?.(interfaceModeInput.parse(mode));
    });
    handle(IPC.interfaceModePeekPending, () => {
      return windows.peekPendingPreferredInterfaceMode?.() ?? null;
    });
    handle(IPC.interfaceModeAckPending, (mode) => {
      windows.ackPendingPreferredInterfaceMode?.(
        interfaceModeValueInput.parse(mode),
      );
    });
    handle(IPC.interfaceModeConsumePending, () => {
      return windows.consumePendingPreferredInterfaceMode?.() ?? null;
    });
    handle(IPC.voiceWindowSetBounds, (frameName, bounds) =>
      windows.setVoiceWindowBounds(
        voiceWindowFrameNameInput.parse(frameName),
        voiceWindowBoundsInput.parse(bounds),
      ),
    );
    // The same save as the tray's; the page learns only whether it worked.
    handle(IPC.diagnosticsSave, async () => {
      let failureMessage: string | undefined;
      try {
        await diagnostics.save();
      } catch (error) {
        ctx.log.warn("ipc.diagnostics_failed", { error: String(error) });
        failureMessage = sanitizeErrorForRenderer(error);
      }
      if (failureMessage !== undefined) {
        throw new Error(failureMessage);
      }
    });
    const resolveLocalMode = (): Promise<boolean> | boolean => {
      if (this.#isLocalMode) return this.#isLocalMode();
      if (typeof localServer?.hasLocalInstance === "function") {
        return localServer.hasLocalInstance(ctx.config.get());
      }
      return true;
    };

    let stopped = false;
    let pushUpdateSeq = 0;
    let sourceChangeSeq = 0;
    let updateCheckSeq = 0;
    let sourceRecheckFailure:
      | Extract<DesktopUpdateState, { kind: "failed" }>
      | undefined;

    const computeMergedUpdateState = (
      localMode: boolean,
    ): DesktopUpdateState => {
      const merged = mergeDesktopUpdateState({
        shellState: shellUpdateView(
          updater.state(),
          updater.downloadProgress?.(),
        ),
        orchestratorState: localMode ? orchestrator?.state() : undefined,
        bundleState: localMode ? bundleUpdater?.state() : undefined,
        bundleLastCheckSucceeded: localMode
          ? bundleUpdater?.lastCheckSucceeded()
          : undefined,
        hasCustomV2Feed: Boolean(configuredUpdateFeedUrl(ctx.config.get())),
      });
      if (
        sourceRecheckFailure &&
        (merged.kind === "idle" || merged.kind === "checking")
      ) {
        return sourceRecheckFailure;
      }
      return merged;
    };

    const triggerSourceChangeRecheck = (
      seq: number,
      checkSeq: number,
      localMode: boolean,
    ): void => {
      const isCurrent = (): boolean =>
        !stopped && seq === sourceChangeSeq && checkSeq === updateCheckSeq;
      if (!isCurrent()) return;
      const runRecheck = async (): Promise<void> => {
        if (localMode && orchestrator?.waitForPureLocalmodelsApply) {
          await orchestrator.waitForPureLocalmodelsApply();
          if (!isCurrent()) return;
        }
        await checkDesktopUpdates({
          updater,
          ...(localMode ? { bundleUpdater } : {}),
          shouldContinue: isCurrent,
        });
      };
      void runRecheck().catch((error) => {
        if (!isCurrent()) return;
        const sanitized = sanitizeErrorForRenderer(error);
        ctx.log.warn("ipc.update_source_recheck_failed", {
          error: sanitized,
        });
        const current = computeMergedUpdateState(localMode);
        if (current.kind !== "idle" && current.kind !== "checking") return;
        const failure: Extract<DesktopUpdateState, { kind: "failed" }> = {
          kind: "failed",
          phase: "check",
          error: sanitized,
        };
        sourceRecheckFailure = failure;
        pushUpdateSeq += 1;
        sendToWindow(IPC.updateStateEvent, failure);
      });
    };

    const mergedUpdateState = async (): Promise<DesktopUpdateState> => {
      if (!orchestrator && !bundleUpdater) {
        return computeMergedUpdateState(false);
      }
      return computeMergedUpdateState(Boolean(await resolveLocalMode()));
    };

    const versionInfo = async (): Promise<DesktopVersionInfo> => {
      const cfg = ctx.config.get();
      const shellVersion = this.#shellVersion ?? app.getVersion();
      const localMode = Boolean(await resolveLocalMode());
      const appVersion = await resolveEffectiveAppVersion({
        isLocalMode: () => localMode,
        shellVersion,
        readCurrentVersion: async () =>
          (await bundleStore?.readCurrent())?.appVersion,
      });
      const notice = localMode ? orchestrator?.rollbackNotice() : undefined;
      const completed = localMode
        ? orchestrator?.completedUpdate?.()
        : undefined;
      const showCompleted =
        completed && cfg.lastSeenChangelogVersion !== completed.version
          ? completed
          : undefined;
      return {
        shellVersion,
        appVersion,
        channel: cfg.updateChannel ?? "stable",
        ...(cfg.lastSeenChangelogVersion
          ? { lastSeenChangelogVersion: cfg.lastSeenChangelogVersion }
          : {}),
        ...(showCompleted ? { completedUpdate: showCompleted } : {}),
        ...(notice ? { rollbackNotice: notice } : {}),
      };
    };

    const resolveAboutPaths = (): DesktopAboutInfo["paths"] => {
      const userData =
        this.#aboutHost?.userDataDir ??
        (typeof app?.getPath === "function" ? app.getPath("userData") : "");
      const logsDir =
        this.#aboutHost?.logsDir ??
        (userData ? path.join(userData, "logs") : "");
      const updatesDir =
        this.#aboutHost?.updatesDir ??
        (userData ? path.join(userData, "updates") : "");
      const localHome =
        this.#aboutHost?.localHomeDir?.() ?? localServer?.home ?? undefined;
      return {
        userData,
        configFile: userData ? path.join(userData, "config.json") : "",
        logsDir,
        updatesDir,
        ...(localHome ? { localHome } : {}),
      };
    };

    const aboutInfo = async (): Promise<DesktopAboutInfo> => {
      const cfg = ctx.config.get();
      const current = await bundleStore?.readCurrent();
      const notice = orchestrator?.rollbackNotice();
      const shellVersion =
        this.#shellVersion ??
        (typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0");
      const daemonState = status();
      const ownsLocal =
        typeof localServer?.ownsWindow === "function"
          ? await localServer.ownsWindow().catch(() => Boolean(cfg.localServer))
          : Boolean(cfg.localServer);
      const updaterDiag =
        typeof updater.diagnostics === "function"
          ? updater.diagnostics()
          : {
              consecutiveFailures: 0,
              suppressedFailures: 0,
              escalated: false,
            };
      const feedFromEnv = isUpdateFeedOverriddenByEnv();
      const effectiveFeed = configuredUpdateFeedUrl(cfg) ?? DEFAULT_FEED_URL;
      const mirrorUrl = configuredUpdateMirrorUrl(cfg);
      const platform: DesktopAboutInfo["platform"] =
        process.platform === "darwin" ||
        process.platform === "win32" ||
        process.platform === "linux"
          ? process.platform
          : "linux";
      return {
        shellVersion,
        appVersion: current?.appVersion ?? shellVersion,
        electronVersion: process.versions.electron ?? "",
        nodeVersion: process.versions.node ?? "",
        chromeVersion: process.versions.chrome ?? "",
        platform,
        arch: process.arch,
        osRelease: os.release(),
        isPackaged: this.#aboutHost?.isPackaged ?? Boolean(app?.isPackaged),
        channel: resolveDesktopReleaseChannel(configuredUpdateChannel(cfg)),
        autoCheckUpdates: isAutoCheckUpdatesEnabled(cfg),
        updateCheckIntervalMinutes: cfg.updateCheckIntervalMinutes ?? 60,
        autoDownloadUpdates: isAutoDownloadUpdatesEnabled(cfg),
        autoInstallUpdatesWhenIdle: isAutoInstallUpdatesWhenIdle(cfg),
        updateFeedUrl: effectiveFeed,
        defaultUpdateFeedUrl: DEFAULT_FEED_URL,
        ...(cfg.updateFeedUrl
          ? { customUpdateFeedUrl: cfg.updateFeedUrl }
          : {}),
        updateFeedFromEnv: feedFromEnv,
        ...(mirrorUrl ? { updateMirrorUrl: mirrorUrl } : {}),
        ...(cfg.serverUrl ? { serverUrl: cfg.serverUrl } : {}),
        serverMode: ownsLocal ? "local" : "remote",
        ...(cfg.computerId ? { computerId: cfg.computerId } : {}),
        ...(cfg.installId ? { installId: cfg.installId } : {}),
        daemonRuntime: daemonState.runtime,
        daemonBridge: daemonState.bridge,
        activeOperations: daemonState.activeOperations,
        paths: resolveAboutPaths(),
        updateDiagnostics: {
          ...updaterDiag,
          ...(cfg.lastUpdateInstall
            ? {
                lastUpdateInstall: {
                  version: cfg.lastUpdateInstall.version,
                  installedAt: cfg.lastUpdateInstall.installedAt,
                  ...(cfg.lastUpdateInstall.forced !== undefined
                    ? { forced: cfg.lastUpdateInstall.forced }
                    : {}),
                  ...(cfg.lastUpdateInstall.recoveredAt
                    ? { recoveredAt: cfg.lastUpdateInstall.recoveredAt }
                    : {}),
                },
              }
            : {}),
        },
        ...(notice ? { rollbackNotice: notice } : {}),
        canRestartApp: typeof this.#aboutHost?.restartApp === "function",
      };
    };

    const UPDATE_OPEN_PANEL_TTL_MS = 60_000;
    let readyUpdatePanelContents: unknown = null;
    let pendingUpdateOpenPanel: {
      readonly payload: DesktopUpdateOpenPanelPayload;
      readonly queuedAt: number;
    } | null = null;
    const observedUpdatePanelContents = new WeakSet<object>();
    const observeUpdatePanelReset = (contents: unknown): void => {
      const emitter = contents as
        | {
            on?: (
              event: string,
              listener: (...args: unknown[]) => void,
            ) => void;
          }
        | undefined;
      if (
        !emitter ||
        typeof emitter.on !== "function" ||
        observedUpdatePanelContents.has(emitter)
      ) {
        return;
      }
      observedUpdatePanelContents.add(emitter);
      emitter.on(
        "did-start-navigation",
        (
          _event: unknown,
          _url: unknown,
          isInPlace: unknown,
          isMainFrame: unknown,
        ) => {
          if (
            isMainFrame !== false &&
            isInPlace !== true &&
            readyUpdatePanelContents === contents
          ) {
            readyUpdatePanelContents = null;
          }
        },
      );
      emitter.on("render-process-gone", () => {
        if (readyUpdatePanelContents === contents) {
          readyUpdatePanelContents = null;
        }
      });
      emitter.on("destroyed", () => {
        if (readyUpdatePanelContents === contents) {
          readyUpdatePanelContents = null;
        }
      });
    };

    handle(
      IPC.updateConsumePendingOpenPanel,
      (): DesktopUpdateOpenPanelPayload | null => {
        const contents = windows.webContents();
        readyUpdatePanelContents = contents ?? null;
        if (contents) {
          observeUpdatePanelReset(contents);
        }
        const pending = pendingUpdateOpenPanel;
        pendingUpdateOpenPanel = null;
        if (!pending) return null;
        if (Date.now() - pending.queuedAt > UPDATE_OPEN_PANEL_TTL_MS) {
          return null;
        }
        return pending.payload;
      },
    );

    const hasEffectiveUpdateInstall = (localMode: boolean): boolean => {
      const shellKind = updater.state().kind;
      if (
        shellKind === "available" ||
        shellKind === "ready" ||
        shellKind === "waiting"
      ) {
        return true;
      }
      if (localMode) {
        const orchKind = orchestrator?.state().kind;
        if (orchKind === "ready" || orchKind === "waiting") {
          return true;
        }
        if (
          shellKind !== "checking" &&
          shellKind !== "downloading" &&
          shellKind !== "failed" &&
          bundleUpdater?.state().kind === "shell-required"
        ) {
          return true;
        }
      }
      return false;
    };

    handle(IPC.updateState, () => mergedUpdateState());
    handle(IPC.updateInstall, async () => {
      const localMode = Boolean(await resolveLocalMode());
      if (hasEffectiveUpdateInstall(localMode)) {
        updateCheckSeq += 1;
        sourceRecheckFailure = undefined;
      }
      await installDesktopUpdate({
        updater,
        ...(localMode ? { orchestrator, bundleUpdater } : {}),
        userInitiated: true,
      });
    });
    handle(IPC.updateInstallNow, async () => {
      const localMode = Boolean(await resolveLocalMode());
      if (hasEffectiveUpdateInstall(localMode)) {
        updateCheckSeq += 1;
        sourceRecheckFailure = undefined;
      }
      await installDesktopUpdate({
        updater,
        ...(localMode ? { orchestrator, bundleUpdater } : {}),
        force: true,
        userInitiated: true,
      });
    });
    handle(IPC.updateCancelWait, () => {
      cancelWaitingDesktopUpdate({ updater, orchestrator });
    });
    handle(IPC.updateCancelDownload, async () => {
      const shellKind = updater.state().kind;
      if (
        (shellKind === "downloading" || shellKind === "checking") &&
        typeof updater.cancelDownload === "function"
      ) {
        updateCheckSeq += 1;
        sourceRecheckFailure = undefined;
      }
      await cancelDownloadingDesktopUpdate({ updater });
    });
    handle(IPC.updateOpenDownloadPage, async () => {
      const localMode = Boolean(await resolveLocalMode());
      await openDesktopUpdateDownloadPage({
        updater,
        ...(localMode ? { bundleUpdater } : {}),
      });
    });
    handle(IPC.updateDownload, async () => {
      updateCheckSeq += 1;
      sourceRecheckFailure = undefined;
      const shellState = updater.state();
      const shellWantsDownload =
        (shellState.kind === "available" && shellState.downloadPending) ||
        (shellState.kind === "failed" && shellState.phase === "download");
      if (shellWantsDownload && typeof updater.download === "function") {
        await updater.download();
        return;
      }
      const localMode = Boolean(await resolveLocalMode());
      const bundleState = localMode ? bundleUpdater?.state() : undefined;
      if (bundleState?.kind === "failed" && bundleState.phase === "download") {
        await checkDesktopUpdates({
          updater,
          ...(localMode ? { bundleUpdater } : {}),
        });
        if (localMode) {
          await orchestrator?.waitForStaging?.();
        }
        return;
      }
      if (typeof updater.download === "function") {
        await updater.download();
        return;
      }
      await installDesktopUpdate({
        updater,
        ...(localMode ? { orchestrator, bundleUpdater } : {}),
        userInitiated: true,
      });
    });
    handle(IPC.updateCheck, async () => {
      updateCheckSeq += 1;
      sourceRecheckFailure = undefined;
      const localMode = Boolean(await resolveLocalMode());
      await checkDesktopUpdates({
        updater,
        ...(localMode ? { bundleUpdater } : {}),
      });
      if (localMode) {
        await orchestrator?.waitForStaging?.();
      }
    });
    handle(IPC.updateInfo, () => versionInfo());
    handle(IPC.updateSetChannel, async (channel) => {
      const parsed = channelInput.parse(channel);
      const previous = ctx.config.get().updateChannel ?? "stable";
      ctx.config.update({ updateChannel: parsed });
      if (parsed !== previous) {
        ctx.bus.emit("update.channel_changed", parsed);
      }
      const seq = ++sourceChangeSeq;
      const checkSeq = ++updateCheckSeq;
      sourceRecheckFailure = undefined;
      resetPendingDesktopUpdates({
        updater,
        bundleUpdater,
        orchestrator,
        recheckShell: false,
        recheckBundle: false,
      });
      this.#optionalPacks?.invalidateManifest();
      const localMode = Boolean(await resolveLocalMode());
      triggerSourceChangeRecheck(seq, checkSeq, localMode);
      return versionInfo();
    });
    handle(IPC.updateSetPreferences, async (patch) => {
      const parsed = updatePreferencesPatchInput.parse(patch);
      await assertCanUpdateCustomSources(parsed, owns);
      const before = ctx.config.get();
      const nextPatch: Record<string, unknown> = {};
      for (const [key, value] of [
        ["updateChannel", parsed.channel],
        ["autoCheckUpdates", parsed.autoCheckUpdates],
        ["updateCheckIntervalMinutes", parsed.updateCheckIntervalMinutes],
        ["autoDownloadUpdates", parsed.autoDownloadUpdates],
        ["autoInstallUpdatesWhenIdle", parsed.autoInstallUpdatesWhenIdle],
        ["updateFeedUrl", parsed.updateFeedUrl],
        ["updateMirrorUrl", parsed.updateMirrorUrl],
      ] as const) {
        if (value !== undefined) nextPatch[key] = value ?? undefined;
      }
      const updated = ctx.config.update(nextPatch);
      const prevChannel = before.updateChannel ?? "stable";
      const nextChannel = updated.updateChannel ?? "stable";
      if (nextChannel !== prevChannel) {
        ctx.bus.emit("update.channel_changed", nextChannel);
      }
      const sourceChanged =
        before.updateChannel !== updated.updateChannel ||
        before.updateFeedUrl !== updated.updateFeedUrl ||
        before.updateMirrorUrl !== updated.updateMirrorUrl;
      let changeSeq: number | undefined;
      let changeCheckSeq: number | undefined;
      if (sourceChanged) {
        changeSeq = ++sourceChangeSeq;
        changeCheckSeq = ++updateCheckSeq;
        sourceRecheckFailure = undefined;
        resetPendingDesktopUpdates({
          updater,
          bundleUpdater,
          orchestrator,
          recheckShell: false,
          recheckBundle: false,
        });
        this.#optionalPacks?.invalidateManifest();
      } else {
        updater.onUpdatePreferencesChanged?.({
          recheck: false,
          resetPending: false,
        });
        bundleUpdater?.onPreferencesChanged?.({
          recheck: false,
          resetPending: false,
        });
      }
      if (parsed.autoInstallUpdatesWhenIdle !== undefined) {
        orchestrator?.onAutoInstallPreferenceChanged?.(
          parsed.autoInstallUpdatesWhenIdle,
        );
        sendToWindow(IPC.settingsEvent, settings());
      }
      if (
        sourceChanged &&
        changeSeq !== undefined &&
        changeCheckSeq !== undefined
      ) {
        const localMode = Boolean(await resolveLocalMode());
        triggerSourceChangeRecheck(changeSeq, changeCheckSeq, localMode);
      }
      return aboutInfo();
    });
    handle(IPC.updateReloadPage, () => {
      windows.webContents()?.reloadIgnoringCache();
    });
    handle(IPC.updateDismissRollback, () => {
      orchestrator?.dismissRollbackNotice();
    });
    handle(IPC.updateChangelog, async () => {
      if (!this.#changelog) return null;
      const cfg = ctx.config.get();
      return this.#changelog.getChangelog({
        feedUrl: configuredUpdateFeedUrl(cfg) ?? DEFAULT_FEED_URL,
        channel: resolveBundleUpdateChannel(configuredUpdateChannel(cfg)),
      });
    });
    handle(IPC.updateMarkChangelogSeen, async (version) => {
      const parsed = changelogVersionInput.parse(version);
      ctx.config.update({ lastSeenChangelogVersion: parsed });
      orchestrator?.dismissCompletedUpdate?.(parsed);
      return versionInfo();
    });
    handle(IPC.updateGetGuardReport, async () => {
      const shellVersion = this.#shellVersion ?? app.getVersion();
      const activeOperations =
        daemon.running() +
        (typeof daemon.modelInvokes === "function" ? daemon.modelInvokes() : 0);
      const voiceIdle =
        typeof windows.hasVoiceWindow === "function"
          ? !windows.hasVoiceWindow()
          : true;
      return buildUpdateGuardReport({
        config: ctx.config.get(),
        shellVersion,
        bundleStore,
        attachTelemetry:
          typeof daemon.getLastAttachTelemetry === "function"
            ? daemon.getLastAttachTelemetry()
            : undefined,
        updaterState: updater.state(),
        bundleUpdaterState: bundleUpdater?.state(),
        orchestratorState: orchestrator?.state(),
        orchestratorTransitioning: orchestrator?.isTransitioning() ?? false,
        rollbackInProgress:
          typeof updater.isRollingBack === "function"
            ? updater.isRollingBack()
            : false,
        activeOperations,
        voiceIdle,
      });
    });
    handle(IPC.updateRollbackToVersion, async (...args) => {
      if (args.some((arg) => arg !== undefined)) {
        ctx.log.warn("ipc.rollback_rejected_arguments", {
          arg_count: args.length,
        });
        throw new Error("Rollback arguments are not allowed");
      }
      return runRollbackToPreviousVersion(
        ctx,
        updater,
        sanitizeErrorForRenderer,
      );
    });
    const offDeferredUpgrade = registerDeferredUpgradeIpc({
      ctx,
      daemon,
      optionalModule,
      handle,
      sendToWindow: (channel, payload) => sendToWindow(channel, payload),
    });
    handle(IPC.aboutInfo, () => aboutInfo());
    handle(IPC.aboutRevealPath, async (rawTarget) => {
      const target: DesktopAboutPathTarget =
        aboutPathTargetInput.parse(rawTarget);
      const paths = resolveAboutPaths();
      const resolved =
        target === "config"
          ? paths.userData
          : target === "logs"
            ? paths.logsDir
            : target === "updates"
              ? paths.updatesDir
              : paths.localHome;
      if (!resolved) {
        throw new Error("Path is not available on this installation");
      }
      if (this.#aboutHost?.revealPath) {
        await this.#aboutHost.revealPath(resolved);
        return;
      }
      if (typeof shell?.openPath === "function") {
        const errorText = await shell.openPath(resolved);
        if (errorText) throw new Error(errorText);
      }
    });
    handle(IPC.aboutOpenExternal, async (rawTarget) => {
      const target: DesktopAboutLinkTarget =
        aboutLinkTargetInput.parse(rawTarget);
      const url = DESKTOP_ABOUT_EXTERNAL_URLS[target];
      if (this.#aboutHost?.openExternal) {
        await this.#aboutHost.openExternal(url);
        return;
      }
      if (typeof shell?.openExternal === "function") {
        await shell.openExternal(url);
      }
    });
    handle(IPC.aboutRestartApp, async () => {
      if (!this.#aboutHost?.restartApp) {
        throw new Error("Restart is not available in this session");
      }
      return await this.#aboutHost.restartApp();
    });

    const permissions = this.#permissions;
    if (permissions) {
      handle(IPC.permissionAct, (step) =>
        runDesktopPermissionStep(permissions, permissionStepInput.parse(step)),
      );
      handle(IPC.permissionOverview, () =>
        readDesktopPermissionOverview(permissions),
      );
    }

    const driverUpdater = this.#driverUpdater;
    if (driverUpdater) {
      handle(IPC.driverUpdateCapabilities, () => driverUpdater.capabilities());
      handle(IPC.driverUpdateOpenNvidiaApp, () =>
        driverUpdater.openNvidiaApp(),
      );
      handle(IPC.driverUpdateOpenDownload, () =>
        driverUpdater.openOfficialDownload(),
      );
      handle(IPC.driverUpdateOpenGuide, () => driverUpdater.openGuide());
      handle(IPC.driverUpdateInstallState, () => driverUpdater.installState());
      handle(IPC.driverUpdateStartInstall, (request) =>
        driverUpdater.startInstall(driverInstallRequestInput.parse(request)),
      );
      handle(IPC.driverUpdateClearState, () => {
        driverUpdater.clearInstallState();
      });
    }

    const handleMainFrame = handle;

    const herdrCoreBridge = this.#herdrCoreBridge;
    if (herdrCoreBridge) {
      // Restrict bridge bearer token & host core startup strictly to the app's main frame.
      handleMainFrame(IPC.herdrCoreGetBridge, () =>
        herdrCoreBridge.getConnectionInfo(),
      );
      handleMainFrame(IPC.herdrCoreDetect, () => herdrCoreBridge.detect());
      handleMainFrame(IPC.herdrCoreStartServer, () =>
        herdrCoreBridge.startServer(),
      );
      if (herdrCoreBridge.openWorktreeInApp) {
        const openWorktree =
          herdrCoreBridge.openWorktreeInApp.bind(herdrCoreBridge);
        handleMainFrame(IPC.herdrCoreOpenWorktreeInApp, (request) => {
          const parsed = worktreeOpenInput.safeParse(request);
          if (!parsed.success) {
            return {
              ok: false,
              code: "INVALID_PATH",
              message: "Invalid worktree open request.",
            } as const;
          }
          return openWorktree(parsed.data);
        });
      }
    }

    handleMainFrame(IPC.voiceWindowShowMain, () => {
      windows.show();
      if (process.platform === "darwin") app.focus({ steal: true });
    });

    handleMainFrame(IPC.windowShowAndFocus, () => {
      windows.show();
      if (process.platform === "darwin") app.focus({ steal: true });
    });

    const globalShortcut =
      optionalModule<GlobalShortcutModule>("GlobalShortcut");
    if (globalShortcut) {
      handleMainFrame(IPC.shortcutsGet, () => globalShortcut.state());
      handleMainFrame(IPC.shortcutsSet, (patch) =>
        globalShortcut.update(shortcutsPatchInput.parse(patch)),
      );
    }

    registerStorageIpc({
      handleMainFrame,
      localModelsStorage: this.#localModelsStorage,
      vaultMirrorStorage: this.#vaultMirrorStorage,
    });

    const handleParsed = <T>(
      channel: string,
      schema: z.ZodType<T>,
      run: (data: T) => unknown,
    ): void => {
      handleMainFrame(channel, (request) => {
        const parsed = schema.safeParse(request);
        return parsed.success
          ? run(parsed.data)
          : ({ ok: false, code: "INVALID_REQUEST" } as const);
      });
    };

    const artifactFolders = this.#artifactFolders;
    if (artifactFolders) {
      handleParsed(IPC.artifactFoldersOpen, artifactFolderOpenInput, (data) =>
        artifactFolders.openFolder(data),
      );
      if (artifactFolders.downloadZip) {
        const downloadZip = artifactFolders.downloadZip.bind(artifactFolders);
        handleParsed(
          IPC.artifactFoldersDownloadZip,
          artifactFolderOpenInput,
          downloadZip,
        );
      }
      if (artifactFolders.revealZip) {
        const revealZip = artifactFolders.revealZip.bind(artifactFolders);
        handleParsed(
          IPC.artifactFoldersRevealZip,
          artifactFolderOpenInput,
          revealZip,
        );
      }
    }

    const artifactFiles = this.#artifactFiles;
    if (artifactFiles) {
      handleParsed(IPC.artifactFilesOpenDefault, artifactFileInput, (data) =>
        artifactFiles.openWithDefaultApp(data),
      );
      handleParsed(
        IPC.artifactFilesDownload,
        artifactFileDownloadInput,
        (data) => artifactFiles.downloadFile(data),
      );
      handleParsed(IPC.artifactFilesReveal, artifactFileInput, (data) =>
        artifactFiles.revealInFolder(data),
      );
      if (artifactFiles.saveExportedFile) {
        const saveExportedFile =
          artifactFiles.saveExportedFile.bind(artifactFiles);
        handleParsed(
          IPC.artifactFilesSaveExport,
          artifactFileSaveExportInput,
          saveExportedFile,
        );
      }
      if (artifactFiles.exportHtmlToPdf) {
        const exportHtmlToPdf =
          artifactFiles.exportHtmlToPdf.bind(artifactFiles);
        handleParsed(
          IPC.artifactFilesExportPdf,
          artifactFileExportPdfInput,
          exportHtmlToPdf,
        );
      }
      if (artifactFiles.revealExportedFile) {
        const revealExportedFile =
          artifactFiles.revealExportedFile.bind(artifactFiles);
        handleParsed(
          IPC.artifactFilesRevealExport,
          artifactFileRevealExportInput,
          revealExportedFile,
        );
      }
    }

    const refreshVirtualNetModules = async (): Promise<void> => {
      const companion =
        this.#mobileCompanion ??
        optionalModule<DesktopMobileCompanionHost & Module>("MobileCompanion");
      const mesh =
        this.#tailscaleMesh ??
        optionalModule<DesktopTailscaleMeshHost & Module>("TailscaleMesh");
      await Promise.allSettled([
        Promise.resolve(companion?.refreshManualVirtualNetHosts?.()),
        Promise.resolve(mesh?.refreshManualVirtualNetHosts?.()),
      ]);
    };

    let manualVirtualNetHostsEpoch = 0;
    let startupSyncRunId = 0;

    registerCompanionVaultIpc({
      handle: handleMainFrame,
      ctx,
      store:
        this.#companionVaultKeys ??
        createElectronCompanionVaultKeyStore({
          getApp: () => app,
          getDialog: () => dialog,
          getSafeStorage: () => safeStorage,
          getWindow: () => windows.window(),
          log: ctx.log,
        }),
      ...(this.#companionAirGap ? { airGap: this.#companionAirGap } : {}),
      ...(this.#syncManualVirtualNetHosts
        ? { syncManualVirtualNetHosts: this.#syncManualVirtualNetHosts }
        : {}),
      onManualVirtualNetHostsWritten: () => {
        manualVirtualNetHostsEpoch += 1;
      },
      onManualVirtualNetHostsChanged: () => refreshVirtualNetModules(),
    });

    if (this.#syncManualVirtualNetHosts) {
      const sameHosts = (a: readonly string[], b: readonly string[]): boolean =>
        a.length === b.length && a.every((item, idx) => item === b[idx]);
      const syncSavedManualHosts = (): void => {
        const companionCfg = ctx.config.get().companion;
        const saved = companionCfg?.manualVirtualNetHosts;
        const hadSaved = saved !== undefined;
        const hasPendingSync =
          companionCfg?.manualVirtualNetHostsPendingSync === true;
        const hostsToSync = saved ?? [];
        const startEpoch = manualVirtualNetHostsEpoch;
        const runId = ++startupSyncRunId;
        void Promise.resolve(
          this.#syncManualVirtualNetHosts?.(hostsToSync, {
            mode: "startup",
            hasPendingSync,
          }),
        )
          .then(async (result) => {
            if (!result || !result.ok) return;
            // Discard stale startup responses if a newer startup pass started
            // or the user saved manual hosts locally while GET/PATCH was in flight.
            if (
              runId !== startupSyncRunId ||
              manualVirtualNetHostsEpoch !== startEpoch
            ) {
              return;
            }
            const latestCompanion = ctx.config.get().companion;
            const latestSaved = latestCompanion?.manualVirtualNetHosts;
            const latestPending =
              latestCompanion?.manualVirtualNetHostsPendingSync === true;
            if (hasPendingSync) {
              if (latestPending && sameHosts(latestSaved ?? [], hostsToSync)) {
                ctx.config.update({
                  companion: {
                    ...latestCompanion,
                    manualVirtualNetHosts: [...hostsToSync],
                    manualVirtualNetHostsPendingSync: undefined,
                  },
                });
              }
              return;
            }
            if (
              !latestPending &&
              result.skippedPush &&
              Array.isArray(result.remoteHosts) &&
              (hadSaved
                ? sameHosts(latestSaved ?? [], hostsToSync)
                : latestSaved === undefined)
            ) {
              const validated = validateManualVirtualNetHosts(
                result.remoteHosts,
              );
              if (
                validated.ok &&
                (latestSaved === undefined
                  ? validated.hosts.length > 0
                  : !sameHosts(latestSaved, validated.hosts))
              ) {
                ctx.config.update({
                  companion: {
                    ...latestCompanion,
                    manualVirtualNetHosts: [...validated.hosts],
                    manualVirtualNetHostsPendingSync: undefined,
                  },
                });
                await refreshVirtualNetModules();
              }
            }
          })
          .catch(() => undefined);
      };
      this.#unsubscribe.push(
        ctx.bus.on("local-server.changed", syncSavedManualHosts),
        ctx.bus.on("server.changed", syncSavedManualHosts),
      );
      syncSavedManualHosts();
    }

    registerAgentPackagesIpcHandlers(handleMainFrame, this.#agentPackages);

    const piPrewarmer = this.#piPrewarmer;
    if (piPrewarmer)
      handleMainFrame(IPC.piRuntimePrewarm, (reason) =>
        piPrewarmer.prewarm(`settings:${piPrewarmReasonInput.parse(reason)}`),
      );

    handleMainFrame(IPC.localGatewayGetInstallSpec, () =>
      getMagpieInstallSpec(),
    );
    handleMainFrame(IPC.localGatewayInstallMagpie, (request) =>
      executeMagpieInstall(rejectForbiddenKeys(request), {
        confirmWithSponsor: async (spec) => {
          const detailLines = [
            `Command: ${spec.homebrewCommand.join(" ")}`,
            "",
            "Before installing, confirm that you accept:",
            ...spec.disclosures.map((d) => `- ${d.title}: ${d.summary}`),
          ];
          const res = await dialog.showMessageBox({
            type: "question",
            buttons: ["Cancel", "Install Magpie"],
            defaultId: 0,
            cancelId: 0,
            title: "Install Magpie Local Gateway",
            message: "Allow LingerX to install Magpie via Homebrew cask?",
            detail: detailLines.join("\n"),
            noLink: true,
          });
          return res.response === 1;
        },
        openReleasesUrl: async (url) => {
          if (url !== MAGPIE_RELEASES_URL) {
            throw new Error("Refused non-official Magpie releases URL");
          }
          await shell.openExternal(MAGPIE_RELEASES_URL);
        },
      }),
    );

    const mobileCompanion = this.#mobileCompanion;
    if (mobileCompanion) {
      handleMainFrame(IPC.mobileCompanionState, () => mobileCompanion.state());
      handleMainFrame(IPC.mobileCompanionRun, (command) =>
        mobileCompanion.runCommand(mobileCompanionCommandInput.parse(command)),
      );
      handleMainFrame(IPC.mobileCompanionOpenWindow, () => {
        mobileCompanion.show();
      });
    }

    const tailscaleMesh = this.#tailscaleMesh;
    if (tailscaleMesh) {
      handleMainFrame(IPC.tailscaleMeshState, () => tailscaleMesh.state());
      handleMainFrame(IPC.tailscaleMeshRun, (command) =>
        tailscaleMesh.runCommand(tailscaleMeshCommandInput.parse(command)),
      );
    }

    const pinnedCards = this.#pinnedCards;
    if (pinnedCards) {
      handleMainFrame(IPC.pinnedCardsList, () => pinnedCards.list());
      handleMainFrame(IPC.pinnedCardsOpen, (request) =>
        pinnedCards.open(
          pinnedCardOpenInput.parse(rejectForbiddenKeys(request)),
        ),
      );
      handleMainFrame(IPC.pinnedCardsUpdate, (widgetId, patch) =>
        pinnedCards.update(
          pinnedCardIdInput.parse(widgetId),
          pinnedCardUpdateInput.parse(rejectForbiddenKeys(patch)),
        ),
      );
      handleMainFrame(IPC.pinnedCardsClose, (widgetId) =>
        pinnedCards.close(pinnedCardIdInput.parse(widgetId)),
      );
      handleMainFrame(IPC.pinnedCardsCloseAll, () => pinnedCards.closeAll());
    }

    const sendToWindow = (channel: string, payload: unknown): boolean => {
      const contents = windows.webContents();
      const serverUrl = ctx.config.get().serverUrl;
      const currentOrigin = contents?.getURL?.() || contents?.mainFrame?.origin;
      if (
        contents &&
        !contents.isDestroyed?.() &&
        serverUrl &&
        currentOrigin &&
        sameOrigin(currentOrigin, serverUrl)
      ) {
        try {
          contents.send(channel, payload);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };

    const sendToGatewayConsole = (
      channel: string,
      payload: unknown,
    ): boolean => {
      const gwContents = windows.gatewayWebContents?.();
      if (!gwContents || gwContents.isDestroyed?.()) return false;
      const url =
        typeof gwContents.getURL === "function" ? gwContents.getURL() : "";
      if (
        url !== `${SHELL_ORIGIN}/gateway.html` &&
        url !== `${SHELL_ORIGIN}/gateway`
      ) {
        return false;
      }
      try {
        gwContents.send(channel, payload);
        return true;
      } catch {
        return false;
      }
    };
    const sendToWindowAndGateway = (
      channel: string,
      payload: unknown,
    ): boolean => {
      const sentMain = sendToWindow(channel, payload);
      const sentGw = sendToGatewayConsole(channel, payload);
      return sentMain || sentGw;
    };

    const gatewayModeController = optionalModule<GatewayModeController>(
      "GatewayModeController",
    );
    const airgapModule = optionalModule<DesktopAirgapHost>("AirgapController");
    const getConsoleSettings = async (): Promise<GatewayConsoleSettings> => {
      const cfg = ctx.config.get();
      const current = await bundleStore?.readCurrent().catch(() => undefined);
      const shellVersion =
        this.#shellVersion ??
        (typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0");
      const airgapState = airgapModule?.getState();
      const gwStatus = await this.#localVaultsHost?.unifiedGateway
        ?.getStatus()
        .catch(() => undefined);
      const lang = language.current();
      return {
        theme: cfg.gatewayConsole?.theme ?? "system",
        language: lang === "zh-CN" ? "zh-CN" : "en",
        autoStartGateway: cfg.gatewayConsole?.autoStartGateway ?? true,
        idleUnloadTtlSec: gwStatus?.idleUnloadTtlSec ?? 0,
        airgapEnabled: airgapState?.enabled ?? false,
        airgapBlockedCount: airgapState?.blockedCount ?? 0,
        appVersion: current?.appVersion ?? shellVersion,
        platform: process.platform,
      };
    };
    const updateConsoleSettings = async (
      patch: GatewayConsoleSettingsPatch,
    ): Promise<GatewayConsoleSettings> => {
      const prev = ctx.config.get().gatewayConsole ?? {
        autoStartGateway: true,
        theme: "system" as const,
      };
      if (patch.theme !== undefined || patch.autoStartGateway !== undefined) {
        ctx.config.update({
          gatewayConsole: {
            autoStartGateway:
              patch.autoStartGateway ?? prev.autoStartGateway ?? true,
            theme: patch.theme ?? prev.theme ?? "system",
          },
        });
      }
      if (patch.theme !== undefined) {
        applyShellTheme(patch.theme);
      }
      if (patch.language !== undefined) {
        language.choose(patch.language);
      }
      if (patch.idleUnloadTtlSec !== undefined) {
        await this.#localVaultsHost?.unifiedGateway?.updateConfig({
          idleUnloadTtlSec: patch.idleUnloadTtlSec,
        });
      }
      return getConsoleSettings();
    };
    const setupTelemetry = this.#setupTelemetry;
    if (setupTelemetry) {
      void setupTelemetry.recordBaselineIfMissing().catch((error) => {
        ctx.log.warn("setup_telemetry.baseline_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      handleMainFrame(IPC.setupTelemetryState, () => setupTelemetry.getState());
      handleMainFrame(IPC.setupTelemetryRespond, (decision) =>
        setupTelemetry.respond(setupTelemetryDecisionInput.parse(decision)),
      );
    }

    if (this.#imessage) {
      const imessage = ctx.get<IMessageModule>("IMessage");
      handleMainFrame(IPC.imessageStatus, () => imessage.refresh());
      handleMainFrame(IPC.imessageSet, (patch) =>
        imessage.set(imessagePatchInput.parse(patch)),
      );
      handleMainFrame(IPC.imessageAct, (action) =>
        imessage.act(imessageActionInput.parse(action)),
      );
      this.#unsubscribe.push(
        ctx.bus.on("imessage.changed", (next) => {
          sendToWindow(IPC.imessageStatusEvent, next);
        }),
      );
    }
    const localPluginImporter = this.#localPluginImporter;
    if (localPluginImporter) {
      const checkComputer = (expectedId: unknown) => () => {
        if (
          typeof expectedId !== "string" ||
          !expectedId ||
          ctx.config.get().computerId !== expectedId
        ) {
          throw new Error(
            "The selected Computer changed. Select this Computer and try again.",
          );
        }
      };
      handleMainFrame(IPC.pluginImportZip, (expectedId) =>
        localPluginImporter.importZip(checkComputer(expectedId)),
      );
      const marketplace = this.#marketplace;
      if (marketplace)
        handleMainFrame(IPC.pluginMarketplace, (expectedId, input) =>
          marketplace.run(input, checkComputer(expectedId)),
        );
    }
    const push = (): void => {
      sendToWindow(IPC.computerStatusEvent, status());
    };
    const pushUpdate = (): void => {
      const seq = ++pushUpdateSeq;
      if (!orchestrator && !bundleUpdater) {
        sendToWindow(IPC.updateStateEvent, computeMergedUpdateState(false));
        return;
      }
      const modeOrPromise = resolveLocalMode();
      if (typeof modeOrPromise === "boolean") {
        sendToWindow(
          IPC.updateStateEvent,
          computeMergedUpdateState(modeOrPromise),
        );
        return;
      }
      void modeOrPromise
        .then((localMode) => {
          if (stopped || seq !== pushUpdateSeq) return;
          sendToWindow(
            IPC.updateStateEvent,
            computeMergedUpdateState(Boolean(localMode)),
          );
        })
        .catch((error) => {
          ctx.log.warn("ipc.push_update_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    };
    const pushUpdateClearingSourceFailure = (): void => {
      sourceRecheckFailure = undefined;
      pushUpdate();
    };
    const pushSettings = (): void => {
      sendToWindow(IPC.settingsEvent, settings());
    };
    this.#unsubscribe.push(
      () => {
        stopped = true;
      },
      ctx.bus.on("computer.connection", push),
      ctx.bus.on("runtime.state", push),
      ctx.bus.on("runtime.activity", push),
      ctx.bus.on("power.changed", () => {
        push();
        pushSettings();
      }),
      ctx.bus.on("power-awake.changed", () => {
        push();
      }),
      ctx.bus.on("computer.renamed", pushSettings),
      ctx.bus.on("computer.changed", push),
      ctx.bus.on("update.changed", pushUpdateClearingSourceFailure),
      ctx.bus.on("update.progress", pushUpdate),
      ctx.bus.on("update.open_panel", (payload) => {
        const contents = windows.webContents();
        if (
          contents &&
          contents === readyUpdatePanelContents &&
          sendToWindow(IPC.updateOpenPanelEvent, payload)
        ) {
          return;
        }
        if (contents === readyUpdatePanelContents) {
          readyUpdatePanelContents = null;
        }
        pendingUpdateOpenPanel = { payload, queuedAt: Date.now() };
      }),
      () => {
        readyUpdatePanelContents = null;
        pendingUpdateOpenPanel = null;
      },
      ctx.bus.on("bundle.update_changed", pushUpdateClearingSourceFailure),
      ctx.bus.on("server.changed", pushUpdateClearingSourceFailure),
      offDeferredUpgrade,
      ctx.bus.on("pocket-note.updated", (payload) =>
        sendToWindow(IPC.pocketNoteUpdated, payload),
      ),
      ...registerAirgapAndCoreModulesIpc(
        ctx,
        handleMainFrame,
        sendToWindow,
        handleMainOrGateway,
        sendToWindowAndGateway,
      ),
      registerGatewayModeIpcHandlers({
        handleMainOrGateway,
        handleGatewayOnly,
        rejectForbiddenKeys,
        controller: gatewayModeController,
        unifiedGateway: this.#localVaultsHost?.unifiedGateway,
        getConsoleSettings,
        updateConsoleSettings,
        copyClipboard: async (text) => {
          try {
            await clipboard.writeText(text);
            return true;
          } catch {
            return false;
          }
        },
        saveDiagnostics: async () => {
          await diagnostics.save();
        },
      }),
      ...(gatewayModeController
        ? [
            ctx.bus.on("gateway-mode.changed", () =>
              sendToWindowAndGateway(
                GATEWAY_MODE_IPC.changedEvent,
                gatewayModeController.getState(),
              ),
            ),
          ]
        : []),
      ...(() => {
        registerWrappedIpc(handleMainFrame, () => app.getPath("userData"));
        return [];
      })(),
      ...subscribeOptionalBusEvents(ctx.bus, sendToWindow, [
        [
          Boolean(globalShortcut),
          "shortcuts.changed",
          IPC.shortcutsEvent,
          () => globalShortcut!.state(),
        ],
        [
          Boolean(driverUpdater),
          "driver-update.changed",
          IPC.driverUpdateInstallStateEvent,
          () => driverUpdater!.installState(),
        ],
        [
          Boolean(mobileCompanion),
          "mobile-companion.changed",
          IPC.mobileCompanionStateEvent,
          () => mobileCompanion!.state(),
        ],
        [
          Boolean(tailscaleMesh),
          "tailscale-mesh.changed",
          IPC.tailscaleMeshStateEvent,
          () => tailscaleMesh!.state(),
        ],
        [
          Boolean(pinnedCards),
          "pinned-cards.changed",
          IPC.pinnedCardsStateEvent,
          () => pinnedCards!.list(),
        ],
      ]),
    );
    // LingerX onboarding-lx
    registerOnboardingLxDesktopIpc(handle, ctx);
    this.#unsubscribe.push(
      registerPointChatDesktopIpc({
        handle: handleMainFrame,
        sendToWindow,
        ctx,
      }),
      ...(this.#localVaultsHost?.openKitchen
        ? [
            ctx.bus.on("point-chat.state-changed", () => {
              void this.#localVaultsHost?.openKitchen
                ?.syncPrivacyExclusions()
                .catch(() => undefined);
            }),
          ]
        : []),
      registerLocalVaultsIpcHandlers(
        handleMainFrame,
        sendToWindow,
        rejectForbiddenKeys,
        this.#localVaultsHost,
        () => windows.webContents(),
        () => safeStorage,
        handleMainOrGateway,
        gatewayModeController
          ? {
              begin: () => gatewayModeController.beginResourceSnapshotSync(),
              apply: (snapshot, seq) => {
                gatewayModeController.syncResourceSnapshot(snapshot, seq);
              },
            }
          : undefined,
      ),
      registerTeachTaskIpc(handleMainFrame, sendToWindow, ctx),
      registerGlobalDictationIpc({
        handle: handleMainFrame,
        sendToWindow,
        ctx,
        ...(this.#permissions ? { permissions: this.#permissions } : {}),
      }),
      registerMeetingCallDetectorIpc({
        handle: handleMainFrame,
        sendToWindow,
        ctx,
      }),
      registerWorldRadioIpc({ handle: handleMainFrame, sendToWindow, ctx }),
      registerAtlasVideosIpc({ handle: handleMainFrame, ctx }),
      registerDeveloperModeIpc(
        ctx,
        handleMainFrame,
        sendToWindow,
        this.#developerModeHost ?? {
          initialCdpRuntime: {
            active: false,
            host: DEVELOPER_CDP_HOST,
            source: "disabled",
            bindState: "inactive",
          },
          openDevTools: () => windows.openDevTools(),
        },
      ),
      registerPowerAwakeIpc({
        ctx,
        powerAwake,
        handleMainFrame,
        handleMainOrGateway,
        sendToWindowAndGateway,
        rejectForbiddenKeys,
        getMainWebContents: () => windows.webContents(),
      }),
      registerDockVisibilityIpc({
        ctx,
        dockVisibility,
        handleMainFrame,
        sendToWindow,
        rejectForbiddenKeys,
      }),
      registerHapticsIpc({
        ctx,
        haptics,
        handleMainFrame,
        sendToWindow,
      }),
      registerWatchPipIpc({
        ctx,
        watchPip,
        handleMainFrame,
        sendToWindow,
        rejectForbiddenKeys,
      }),
      registerSoulGrowthIpc(
        handleMainFrame,
        () => app.getPath("userData"),
        ctx,
        undefined,
        localServer,
      ),
      registerRearviewIpcHandlers({
        handleMainFrame,
        rejectForbiddenKeys,
        getRearviewDir: () =>
          process.env.LINGER_REARVIEW_DIR?.trim() ||
          path.join(app.getPath("userData"), "rearview"),
        notifyMilestone: (milestone) => {
          try {
            if (
              typeof Notification?.isSupported === "function" &&
              Notification.isSupported()
            ) {
              const notification = new Notification({
                title: "Rearview Trail Milestone",
                body: `Your local execution trail reached ${milestone} entries. Freeze a public snapshot in Settings whenever you want to review it.`,
                silent: true,
              });
              notification.show();
            }
          } catch {
            // Graceful fallback when native notifications are unavailable.
          }
        },
        openPath: (targetPath) => shell.openPath(targetPath),
        showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
      }),
    );
  }

  async stop(): Promise<void> {
    this.#tray?.setInterfaceMode?.(null);
    this.#artifactFiles?.dispose();
    this.#artifactFolders?.dispose();
    for (const off of this.#unsubscribe.splice(0)) off();
  }
}
