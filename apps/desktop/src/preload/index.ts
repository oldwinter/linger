import { contextBridge, ipcRenderer } from "electron";

import {
  GATEWAY_MODE_IPC,
  IPC,
  framelessVoiceIslandInset,
  supportsFramelessVoiceIsland,
  type ArtifactPreviewViewState,
  type ComputerStatus,
  type DeferredBackgroundUpgradeState,
  type DesktopAirgapState,
  type DesktopCoreModulesState,
  type DesktopDeepLinkEvent,
  type DesktopDeveloperModeState,
  type DesktopDriverInstallState,
  type DesktopGatewayModeState,
  type DesktopInterfaceMode,
  type DesktopPocketNoteUpdateEvent,
  type DesktopQuickNoteShortcutState,
  type DesktopSettings,
  type DesktopRuntimeHealthRecheckResult,
  type DesktopUpdateOpenPanelPayload,
  type DesktopUpdateState,
  type DockVisibilityStateSnapshot,
  type GlobalDictationStateSnapshot,
  type HapticsStateSnapshot,
  type IMessageStatus,
  type LingerDesktopApi,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorStateSnapshot,
  type OpenKitchenSnapshot,
  type PowerAwakeStateSnapshot,
  type PreviewViewState,
  type WatchPipDesktopState,
} from "../shared/api.js";
import type { MobileCompanionState } from "../shared/mobile-companion.js";
import type {
  OnboardingLxDesktopState,
  OnboardingLxOpenRequest,
} from "../shared/onboarding-lx.js";
import type { TailscaleMeshState } from "../shared/tailscale-mesh.js";
import type {
  WorldRadioCommand,
  WorldRadioPowerEvent,
} from "../shared/world-radio.js";
import {
  POINT_CHAT_IPC,
  type PointChatSettingsState,
} from "../shared/point-chat.js";
import {
  TEACH_TASK_IPC,
  type TeachTaskSessionSnapshot,
} from "../shared/teach-task.js";
import { WRAPPED_IPC } from "../shared/wrapped.js";
import { createSoulGrowthPreloadApi } from "../shared/soul-growth-lingerx.js";
import { createDeviceAuditPreloadApi } from "../shared/device-audit-lingerx.js";
import { createRelayChainPreloadApi } from "../shared/relay-chain-lingerx.js";
import { createLocalModelsUxPreloadApi } from "../shared/local-models-ux-api.js";
import { REARVIEW_IPC } from "../shared/rearview-lingerx.js";

// Sandboxed preload: exposes only window.lingerDesktop, never ipcRenderer.
declare const __DESKTOP_VERSION__: string;

const api: LingerDesktopApi = {
  version: __DESKTOP_VERSION__,
  platform: process.platform as LingerDesktopApi["platform"],
  computer: {
    getStatus: () => ipcRenderer.invoke(IPC.computerStatus),
    onStatus: (callback) => {
      const listener = (_event: unknown, status: ComputerStatus): void =>
        callback(status);
      ipcRenderer.on(IPC.computerStatusEvent, listener);
      return () => {
        ipcRenderer.off(IPC.computerStatusEvent, listener);
      };
    },
    enroll: () => ipcRenderer.invoke(IPC.computerEnroll),
    unenroll: () => ipcRenderer.invoke(IPC.computerUnenroll),
    recheckRuntimeHealth: (): Promise<DesktopRuntimeHealthRecheckResult> =>
      ipcRenderer.invoke(IPC.computerRuntimeHealthRecheck),
  },
  workspace: {
    pick: () => ipcRenderer.invoke(IPC.workspacePick),
    list: () => ipcRenderer.invoke(IPC.workspaceList),
    revoke: (grantId) => ipcRenderer.invoke(IPC.workspaceRevoke, grantId),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch) => ipcRenderer.invoke(IPC.settingsSet, patch),
    onChange: (callback) => {
      const listener = (_event: unknown, settings: DesktopSettings): void =>
        callback(settings);
      ipcRenderer.on(IPC.settingsEvent, listener);
      return () => {
        ipcRenderer.off(IPC.settingsEvent, listener);
      };
    },
  },
  notifications: {
    setBadgeCount: (count) => ipcRenderer.invoke(IPC.notificationsBadge, count),
  },
  window: {
    showAndFocus: () => ipcRenderer.invoke(IPC.windowShowAndFocus),
    onNavigate: (callback) => {
      const listener = (_event: unknown, targetPath: string): void =>
        callback(targetPath);
      ipcRenderer.on(IPC.windowNavigate, listener);
      return () => {
        ipcRenderer.off(IPC.windowNavigate, listener);
      };
    },
  },
  shortcuts: {
    get: () => ipcRenderer.invoke(IPC.shortcutsGet),
    set: (patch) => ipcRenderer.invoke(IPC.shortcutsSet, patch),
    onChange: (callback) => {
      const listener = (
        _event: unknown,
        state: DesktopQuickNoteShortcutState,
      ): void => callback(state);
      ipcRenderer.on(IPC.shortcutsEvent, listener);
      return () => {
        ipcRenderer.off(IPC.shortcutsEvent, listener);
      };
    },
  },
  pocketNotes: {
    onUpdated: (callback) => {
      const listener = (
        _event: unknown,
        payload: DesktopPocketNoteUpdateEvent,
      ): void => callback(payload);
      ipcRenderer.on(IPC.pocketNoteUpdated, listener);
      return () => {
        ipcRenderer.off(IPC.pocketNoteUpdated, listener);
      };
    },
  },
  localAccount: {
    available: () => ipcRenderer.invoke(IPC.localAccountAvailable),
    signIn: () => ipcRenderer.invoke(IPC.localAccountSignIn),
    syncEmail: () => ipcRenderer.invoke(IPC.localAccountSyncEmail),
    syncPassword: (password) =>
      ipcRenderer.invoke(IPC.localAccountSyncPassword, password),
  },
  networkActivity: (clear) => ipcRenderer.invoke(IPC.networkActivity, clear),
  optionalPacks: {
    getSnapshot: () => ipcRenderer.invoke(IPC.optionalPacksSnapshot),
    previewInstall: (packId) =>
      ipcRenderer.invoke(IPC.optionalPacksPreview, packId),
    install: (packId, confirmed) =>
      ipcRenderer.invoke(IPC.optionalPacksInstall, { packId, confirmed }),
    cancel: (packId) => ipcRenderer.invoke(IPC.optionalPacksCancel, packId),
  },
  intranetTunnel: {
    get: () => ipcRenderer.invoke(IPC.intranetTunnelGet),
    set: (settings) => ipcRenderer.invoke(IPC.intranetTunnelSet, settings),
  },
  relayChain: createRelayChainPreloadApi(ipcRenderer),
  deviceAudit: createDeviceAuditPreloadApi(ipcRenderer),
  localServer: {
    owned: () => ipcRenderer.invoke(IPC.localServerOwned),
  },
  update: {
    getState: () => ipcRenderer.invoke(IPC.updateState),
    onState: (callback) => {
      const listener = (_event: unknown, state: DesktopUpdateState): void =>
        callback(state);
      ipcRenderer.on(IPC.updateStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.updateStateEvent, listener);
      };
    },
    onOpenPanel: (callback) => {
      const listener = (
        _event: unknown,
        payload: DesktopUpdateOpenPanelPayload,
      ): void => callback(payload);
      ipcRenderer.on(IPC.updateOpenPanelEvent, listener);
      return () => {
        ipcRenderer.off(IPC.updateOpenPanelEvent, listener);
      };
    },
    consumePendingOpenPanel: () =>
      ipcRenderer.invoke(IPC.updateConsumePendingOpenPanel),
    install: () => ipcRenderer.invoke(IPC.updateInstall),
    installNow: () => ipcRenderer.invoke(IPC.updateInstallNow),
    cancelWait: () => ipcRenderer.invoke(IPC.updateCancelWait),
    cancelDownload: () => ipcRenderer.invoke(IPC.updateCancelDownload),
    openDownloadPage: () => ipcRenderer.invoke(IPC.updateOpenDownloadPage),
    download: () => ipcRenderer.invoke(IPC.updateDownload),
    check: () => ipcRenderer.invoke(IPC.updateCheck),
    getInfo: () => ipcRenderer.invoke(IPC.updateInfo),
    setChannel: (channel) => ipcRenderer.invoke(IPC.updateSetChannel, channel),
    setPreferences: (patch) =>
      ipcRenderer.invoke(IPC.updateSetPreferences, patch),
    reloadPage: () => ipcRenderer.invoke(IPC.updateReloadPage),
    dismissRollbackNotice: () => ipcRenderer.invoke(IPC.updateDismissRollback),
    getChangelog: () => ipcRenderer.invoke(IPC.updateChangelog),
    markChangelogSeen: (version) =>
      ipcRenderer.invoke(IPC.updateMarkChangelogSeen, version),
    getGuardReport: () => ipcRenderer.invoke(IPC.updateGetGuardReport),
    rollbackToPreviousVersion: () =>
      ipcRenderer.invoke(IPC.updateRollbackToVersion),
    getDeferredBackgroundUpgrade: () =>
      ipcRenderer.invoke(IPC.updateDeferredState),
    onDeferredBackgroundUpgrade: (callback) => {
      const listener = (
        _event: unknown,
        state: DeferredBackgroundUpgradeState,
      ): void => callback(state);
      ipcRenderer.on(IPC.updateDeferredStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.updateDeferredStateEvent, listener);
      };
    },
    drainAndSwitchBackgroundEngine: () =>
      ipcRenderer.invoke(IPC.updateDeferredDrain),
    cancelBackgroundEngineDrain: () =>
      ipcRenderer.invoke(IPC.updateDeferredCancelDrain),
    forceSwitchBackgroundEngine: () =>
      ipcRenderer.invoke(IPC.updateDeferredForceSwitch),
  },
  about: {
    getInfo: () => ipcRenderer.invoke(IPC.aboutInfo),
    revealPath: (target) => ipcRenderer.invoke(IPC.aboutRevealPath, target),
    openExternal: (target) => ipcRenderer.invoke(IPC.aboutOpenExternal, target),
    restartApp: () => ipcRenderer.invoke(IPC.aboutRestartApp),
  },
  connectorOAuth: {
    prepare: () => ipcRenderer.invoke(IPC.connectorOAuthPrepare),
    onReturn: (callback) => {
      const listener = (_event: unknown, account?: string): void =>
        callback(account);
      ipcRenderer.on(IPC.connectorOAuthReturn, listener);
      return () => ipcRenderer.off(IPC.connectorOAuthReturn, listener);
    },
  },
  previewLocalImage: (rawPath) =>
    ipcRenderer.invoke(IPC.previewLocalImage, rawPath),
  previewSetZoom: (id, factor) =>
    ipcRenderer.invoke(IPC.previewSetZoom, id, factor),
  preview: {
    onFrameRefused: (callback) => {
      const listener = (_event: unknown, name: string, url: string): void =>
        callback(name, url);
      ipcRenderer.on(IPC.previewFrameRefused, listener);
      return () => ipcRenderer.off(IPC.previewFrameRefused, listener);
    },
    view: {
      open: (id, url, envId) =>
        ipcRenderer.invoke(IPC.previewOpen, id, url, envId),
      place: (id, bounds) => ipcRenderer.invoke(IPC.previewPlace, id, bounds),
      hide: (id) => ipcRenderer.invoke(IPC.previewHide, id),
      command: (id, command) =>
        ipcRenderer.invoke(IPC.previewCommand, id, command),
      close: (id) => ipcRenderer.invoke(IPC.previewClose, id),
      onState: (callback) => {
        const listener = (
          _event: unknown,
          id: string,
          state: PreviewViewState,
        ): void => callback(id, state);
        ipcRenderer.on(IPC.previewState, listener);
        return () => ipcRenderer.off(IPC.previewState, listener);
      },
    },
  },
  voiceWindow: {
    floats: true,
    framelessIsland: supportsFramelessVoiceIsland(process.platform),
    framelessIslandInset: framelessVoiceIslandInset(process.platform),
    onClosed: (callback) => {
      const listener = (_event: unknown, frameName: string): void =>
        callback(frameName);
      ipcRenderer.on(IPC.voiceWindowClosed, listener);
      return () => ipcRenderer.off(IPC.voiceWindowClosed, listener);
    },
    setBounds: (frameName, bounds) =>
      ipcRenderer.invoke(IPC.voiceWindowSetBounds, frameName, bounds),
    showMainWindow: () => ipcRenderer.invoke(IPC.voiceWindowShowMain),
  },
  language: {
    get: () => ipcRenderer.invoke(IPC.languageGet),
    set: (language) => ipcRenderer.invoke(IPC.languageSet, language),
  },
  theme: {
    get: () => ipcRenderer.invoke(IPC.themeGet),
    set: (preference) => ipcRenderer.invoke(IPC.themeSet, preference),
  },
  interfaceMode: {
    report: (mode) => ipcRenderer.invoke(IPC.interfaceModeReport, mode),
    peekPending: () => ipcRenderer.invoke(IPC.interfaceModePeekPending),
    ackPending: (mode) => ipcRenderer.invoke(IPC.interfaceModeAckPending, mode),
    consumePending: () => ipcRenderer.invoke(IPC.interfaceModeConsumePending),
    onSet: (callback) => {
      const listener = (_event: unknown, mode: DesktopInterfaceMode): void =>
        callback(mode);
      ipcRenderer.on(IPC.interfaceModeSetEvent, listener);
      return () => {
        ipcRenderer.off(IPC.interfaceModeSetEvent, listener);
      };
    },
  },
  mobileCompanion: {
    getState: () => ipcRenderer.invoke(IPC.mobileCompanionState),
    onState: (callback) => {
      const listener = (_event: unknown, state: MobileCompanionState): void =>
        callback(state);
      ipcRenderer.on(IPC.mobileCompanionStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.mobileCompanionStateEvent, listener);
      };
    },
    run: (command) => ipcRenderer.invoke(IPC.mobileCompanionRun, command),
    openWindow: () => ipcRenderer.invoke(IPC.mobileCompanionOpenWindow),
  },
  tailscaleMesh: {
    getState: () => ipcRenderer.invoke(IPC.tailscaleMeshState),
    onState: (callback) => {
      const listener = (_event: unknown, state: TailscaleMeshState): void =>
        callback(state);
      ipcRenderer.on(IPC.tailscaleMeshStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.tailscaleMeshStateEvent, listener);
      };
    },
    run: (command) => ipcRenderer.invoke(IPC.tailscaleMeshRun, command),
  },
  airgap: {
    getState: () => ipcRenderer.invoke(IPC.airgapState),
    setEnabled: (enabled, source) =>
      ipcRenderer.invoke(IPC.airgapSet, { enabled, source }),
    onState: (callback) => {
      const listener = (_event: unknown, state: DesktopAirgapState): void =>
        callback(state);
      ipcRenderer.on(IPC.airgapStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.airgapStateEvent, listener);
      };
    },
  },
  coreModules: {
    getState: () => ipcRenderer.invoke(IPC.coreModulesState),
    setEnabled: (moduleId, enabled) =>
      ipcRenderer.invoke(IPC.coreModulesSet, { moduleId, enabled }),
    resetDefaults: () => ipcRenderer.invoke(IPC.coreModulesReset),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        state: DesktopCoreModulesState,
      ): void => callback(state);
      ipcRenderer.on(IPC.coreModulesStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.coreModulesStateEvent, listener);
      };
    },
  },
  diagnostics: {
    save: () => ipcRenderer.invoke(IPC.diagnosticsSave),
  },
  setupTelemetry: {
    getState: () => ipcRenderer.invoke(IPC.setupTelemetryState),
    respond: (decision) =>
      ipcRenderer.invoke(IPC.setupTelemetryRespond, decision),
  },
  driverUpdate: {
    getCapabilities: () => ipcRenderer.invoke(IPC.driverUpdateCapabilities),
    openNvidiaApp: () => ipcRenderer.invoke(IPC.driverUpdateOpenNvidiaApp),
    openOfficialDownload: () =>
      ipcRenderer.invoke(IPC.driverUpdateOpenDownload),
    openGuide: () => ipcRenderer.invoke(IPC.driverUpdateOpenGuide),
    getInstallState: () => ipcRenderer.invoke(IPC.driverUpdateInstallState),
    onInstallState: (callback) => {
      const listener = (
        _event: unknown,
        state: DesktopDriverInstallState,
      ): void => callback(state);
      ipcRenderer.on(IPC.driverUpdateInstallStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.driverUpdateInstallStateEvent, listener);
      };
    },
    startInstall: (request) =>
      ipcRenderer.invoke(IPC.driverUpdateStartInstall, request),
    clearInstallState: () => ipcRenderer.invoke(IPC.driverUpdateClearState),
  },
  herdrCore: {
    getBridge: () => ipcRenderer.invoke(IPC.herdrCoreGetBridge),
    detect: () => ipcRenderer.invoke(IPC.herdrCoreDetect),
    startServer: () => ipcRenderer.invoke(IPC.herdrCoreStartServer),
    openWorktreeInApp: (request) =>
      ipcRenderer.invoke(IPC.herdrCoreOpenWorktreeInApp, request),
  },
  localModelsStorage: {
    openFolder: () => ipcRenderer.invoke(IPC.localModelsStorageOpenFolder),
    revealPath: (targetPath) =>
      ipcRenderer.invoke(IPC.localModelsStorageRevealPath, targetPath),
  },
  vaultMirror: {
    openFolder: (targetDir) =>
      ipcRenderer.invoke(IPC.vaultMirrorOpenFolder, targetDir),
    revealPath: (targetPath) =>
      ipcRenderer.invoke(IPC.vaultMirrorRevealPath, targetPath),
    openInObsidian: (targetDir) =>
      ipcRenderer.invoke(IPC.vaultMirrorOpenInObsidian, targetDir),
  },
  artifactFolders: {
    openFolder: (request) =>
      ipcRenderer.invoke(IPC.artifactFoldersOpen, request),
    downloadZip: (request) =>
      ipcRenderer.invoke(IPC.artifactFoldersDownloadZip, request),
    revealZip: (request) =>
      ipcRenderer.invoke(IPC.artifactFoldersRevealZip, request),
  },
  artifactFiles: {
    openWithDefaultApp: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesOpenDefault, request),
    downloadFile: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesDownload, request),
    revealInFolder: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesReveal, request),
    saveExportedFile: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesSaveExport, request),
    exportHtmlToPdf: (request) =>
      ipcRenderer.invoke(IPC.artifactFilesExportPdf, request),
    revealExportedFile: (savedPath) =>
      ipcRenderer.invoke(IPC.artifactFilesRevealExport, savedPath),
  },
  agentPackages: {
    savePackage: (request) => ipcRenderer.invoke(IPC.agentPackageSave, request),
    revealSavedPackage: (savedPath) =>
      ipcRenderer.invoke(IPC.agentPackageReveal, savedPath),
  },
  artifactPreview: {
    open: (request) => ipcRenderer.invoke(IPC.artifactPreviewOpen, request),
    place: (id, bounds) =>
      ipcRenderer.invoke(IPC.artifactPreviewPlace, id, bounds),
    hide: (id) => ipcRenderer.invoke(IPC.artifactPreviewHide, id),
    reload: (id) => ipcRenderer.invoke(IPC.artifactPreviewReload, id),
    close: (id) => ipcRenderer.invoke(IPC.artifactPreviewClose, id),
    setOverlay: (id, spec) =>
      ipcRenderer.invoke(IPC.artifactPreviewSetOverlay, id, spec),
    writeClipboard: (request) =>
      ipcRenderer.invoke(IPC.artifactPreviewWriteClipboard, request),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        id: string,
        state: ArtifactPreviewViewState,
      ): void => callback(id, state);
      ipcRenderer.on(IPC.artifactPreviewState, listener);
      return () => ipcRenderer.off(IPC.artifactPreviewState, listener);
    },
    onAction: (callback) => {
      const listener = (_event: unknown, id: string, actionId: string): void =>
        callback(id, actionId);
      ipcRenderer.on(IPC.artifactPreviewAction, listener);
      return () => ipcRenderer.off(IPC.artifactPreviewAction, listener);
    },
  },
  piRuntime: {
    prewarm: (reason) => ipcRenderer.invoke(IPC.piRuntimePrewarm, reason),
  },
  localGateway: {
    getInstallSpec: () => ipcRenderer.invoke(IPC.localGatewayGetInstallSpec),
    installMagpie: (request) =>
      ipcRenderer.invoke(IPC.localGatewayInstallMagpie, request),
  },
  companion: {
    hasCachedVaultKey: () => ipcRenderer.invoke(IPC.companionHasCachedVaultKey),
    storeVaultKey: (request) =>
      ipcRenderer.invoke(IPC.companionStoreVaultKey, request),
    loadVaultKey: () => ipcRenderer.invoke(IPC.companionLoadVaultKey),
    clearVaultKey: () => ipcRenderer.invoke(IPC.companionClearVaultKey),
    saveRecoveryKit: (request) =>
      ipcRenderer.invoke(IPC.companionSaveRecoveryKit, request),
    getSettings: () => ipcRenderer.invoke(IPC.companionGetSettings),
    updateSettings: (patch) =>
      ipcRenderer.invoke(IPC.companionUpdateSettings, patch),
  },
  fileOrganizer: (request) => ipcRenderer.invoke(IPC.fileOrganizer, request),
  localVaults: {
    list: () => ipcRenderer.invoke(IPC.localVaultsList),
    pickAndMount: (options) =>
      ipcRenderer.invoke(IPC.localVaultsPickAndMount, options),
    unmount: (vaultId) => ipcRenderer.invoke(IPC.localVaultsUnmount, vaultId),
    updateAccess: (request) =>
      ipcRenderer.invoke(IPC.localVaultsUpdateAccess, request),
    reindex: (request) => ipcRenderer.invoke(IPC.localVaultsReindex, request),
    readSource: (request) =>
      ipcRenderer.invoke(IPC.localVaultsReadSource, request),
    search: (request) => ipcRenderer.invoke(IPC.localVaultsSearch, request),
    openInObsidian: (request) =>
      ipcRenderer.invoke(IPC.localVaultsOpenInObsidian, request),
    revealFile: (request) =>
      ipcRenderer.invoke(IPC.localVaultsRevealFile, request),
    getCliStatus: () => ipcRenderer.invoke(IPC.localVaultsCliStatus),
    installCli: () => ipcRenderer.invoke(IPC.localVaultsCliInstall),
  },
  credentialVault: {
    status: () => ipcRenderer.invoke(IPC.credentialVaultStatus),
    list: (filter) => ipcRenderer.invoke(IPC.credentialVaultList, filter),
    save: (input) => ipcRenderer.invoke(IPC.credentialVaultSave, input),
    reveal: (vaultRef) =>
      ipcRenderer.invoke(IPC.credentialVaultReveal, vaultRef),
    delete: (vaultRef) =>
      ipcRenderer.invoke(IPC.credentialVaultDelete, vaultRef),
    clearAll: () => ipcRenderer.invoke(IPC.credentialVaultClearAll),
    submitSecureForm: (request) =>
      ipcRenderer.invoke(IPC.credentialVaultSubmitSecureForm, request),
  },
  deepLink: {
    consumePending: () => ipcRenderer.invoke(IPC.deepLinkConsumePending),
    onEvent: (callback) => {
      const listener = (_event: unknown, payload: DesktopDeepLinkEvent): void =>
        callback(payload);
      ipcRenderer.on(IPC.deepLinkEvent, listener);
      return () => {
        ipcRenderer.off(IPC.deepLinkEvent, listener);
      };
    },
  },
  pinnedCards: {
    list: () => ipcRenderer.invoke(IPC.pinnedCardsList),
    open: (request) => ipcRenderer.invoke(IPC.pinnedCardsOpen, request),
    update: (widgetId, patch) =>
      ipcRenderer.invoke(IPC.pinnedCardsUpdate, widgetId, patch),
    close: (widgetId) => ipcRenderer.invoke(IPC.pinnedCardsClose, widgetId),
    closeAll: () => ipcRenderer.invoke(IPC.pinnedCardsCloseAll),
    onChange: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, state: unknown) => {
        callback(state as Parameters<typeof callback>[0]);
      };
      ipcRenderer.on(IPC.pinnedCardsStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.pinnedCardsStateEvent, listener);
      };
    },
  },
  plugins: {
    marketplace: (computerId, request) =>
      ipcRenderer.invoke(IPC.pluginMarketplace, computerId, request),
    importZip: (computerId) =>
      ipcRenderer.invoke(IPC.pluginImportZip, computerId),
  },
  ...(process.platform === "darwin"
    ? {
        permissions: {
          act: (step) => ipcRenderer.invoke(IPC.permissionAct, step),
          getOverview: () => ipcRenderer.invoke(IPC.permissionOverview),
        },
        imessage: {
          getStatus: () => ipcRenderer.invoke(IPC.imessageStatus),
          onStatus: (callback) => {
            const listener = (_event: unknown, status: IMessageStatus): void =>
              callback(status);
            ipcRenderer.on(IPC.imessageStatusEvent, listener);
            return () => {
              ipcRenderer.off(IPC.imessageStatusEvent, listener);
            };
          },
          set: (patch) => ipcRenderer.invoke(IPC.imessageSet, patch),
          act: (action) => ipcRenderer.invoke(IPC.imessageAct, action),
        },
        dockVisibility: {
          getState: () => ipcRenderer.invoke(IPC.dockVisibilityGetState),
          update: (patch) =>
            ipcRenderer.invoke(IPC.dockVisibilityUpdate, patch),
          onState: (callback) => {
            const listener = (
              _event: unknown,
              state: DockVisibilityStateSnapshot,
            ): void => callback(state);
            ipcRenderer.on(IPC.dockVisibilityStateEvent, listener);
            return () => {
              ipcRenderer.off(IPC.dockVisibilityStateEvent, listener);
            };
          },
        },
        haptics: {
          getState: () => ipcRenderer.invoke(IPC.hapticsGetState),
          setMode: (mode) => ipcRenderer.invoke(IPC.hapticsSetMode, mode),
          tick: (sequence) =>
            ipcRenderer
              .invoke(IPC.hapticsTick, sequence)
              .catch(() => undefined),
          onState: (callback) => {
            const listener = (
              _event: unknown,
              state: HapticsStateSnapshot,
            ): void => callback(state);
            ipcRenderer.on(IPC.hapticsStateEvent, listener);
            return () => {
              ipcRenderer.off(IPC.hapticsStateEvent, listener);
            };
          },
        },
      }
    : {}),
  // LingerX onboarding-lx
  onboardingLx: {
    getState: () => ipcRenderer.invoke(IPC.onboardingLxState),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        state: OnboardingLxDesktopState,
      ): void => callback(state);
      ipcRenderer.on(IPC.onboardingLxStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.onboardingLxStateEvent, listener);
      };
    },
    onOpen: (callback) => {
      const listener = (
        _event: unknown,
        request: OnboardingLxOpenRequest,
      ): void => callback(request);
      ipcRenderer.on(IPC.onboardingLxOpenEvent, listener);
      return () => {
        ipcRenderer.off(IPC.onboardingLxOpenEvent, listener);
      };
    },
    open: (options) => ipcRenderer.invoke(IPC.onboardingLxOpen, options),
    refreshRadar: () => ipcRenderer.invoke(IPC.onboardingLxRefreshRadar),
    setQuickPanelShortcut: (accelerator) =>
      ipcRenderer.invoke(IPC.onboardingLxSetQuickPanelShortcut, accelerator),
    tryQuickPanel: () => ipcRenderer.invoke(IPC.onboardingLxTryQuickPanel),
    setOpenAtLogin: (on) =>
      ipcRenderer.invoke(IPC.onboardingLxSetOpenAtLogin, on),
    setHudIsland: (on) => ipcRenderer.invoke(IPC.onboardingLxSetHudIsland, on),
    pickReadOnlyFolder: () =>
      ipcRenderer.invoke(IPC.onboardingLxPickReadOnlyFolder),
    updateState: (patch) =>
      ipcRenderer.invoke(IPC.onboardingLxUpdateState, patch),
    cancelBackgroundDownload: () =>
      ipcRenderer.invoke(IPC.onboardingLxCancelBackgroundDownload),
    startQuickPhonePairing: () =>
      ipcRenderer.invoke(IPC.onboardingLxQuickPhoneStart),
    stopQuickPhonePairing: () =>
      ipcRenderer.invoke(IPC.onboardingLxQuickPhoneStop),
    getQuickPhonePairingState: () =>
      ipcRenderer.invoke(IPC.onboardingLxQuickPhoneState),
  },
  worldRadio: {
    getBridge: () => ipcRenderer.invoke(IPC.worldRadioGetBridge),
    syncState: (state) => ipcRenderer.invoke(IPC.worldRadioSyncState, state),
    notifyBreakRecall: (payload) =>
      ipcRenderer.invoke(IPC.worldRadioNotifyRecall, payload),
    onCommand: (callback) => {
      const listener = (_event: unknown, command: WorldRadioCommand): void =>
        callback(command);
      ipcRenderer.on(IPC.worldRadioCommandEvent, listener);
      return () => {
        ipcRenderer.off(IPC.worldRadioCommandEvent, listener);
      };
    },
    onPowerEvent: (callback) => {
      const listener = (_event: unknown, event: WorldRadioPowerEvent): void =>
        callback(event);
      ipcRenderer.on(IPC.worldRadioPowerEvent, listener);
      return () => {
        ipcRenderer.off(IPC.worldRadioPowerEvent, listener);
      };
    },
  },
  atlasVideos: {
    getBridge: () => ipcRenderer.invoke(IPC.atlasVideosGetBridge),
  },
  pointChat: {
    getSettings: () => ipcRenderer.invoke(POINT_CHAT_IPC.getSettings),
    updateSettings: (patch) =>
      ipcRenderer.invoke(POINT_CHAT_IPC.updateSettings, patch),
    startSession: () => ipcRenderer.invoke(POINT_CHAT_IPC.startSession),
    onSettingsChanged: (callback) => {
      const listener = (_event: unknown, state: PointChatSettingsState): void =>
        callback(state);
      ipcRenderer.on(POINT_CHAT_IPC.settingsChanged, listener);
      return () => {
        ipcRenderer.off(POINT_CHAT_IPC.settingsChanged, listener);
      };
    },
  },
  openKitchen: {
    getState: (options) => ipcRenderer.invoke(IPC.openKitchenGetState, options),
    subscribe: (callback) => {
      const listener = (_event: unknown, snapshot: OpenKitchenSnapshot): void =>
        callback(snapshot);
      ipcRenderer.on(IPC.openKitchenEvent, listener);
      void ipcRenderer.invoke(IPC.openKitchenSubscribe);
      return () => {
        ipcRenderer.off(IPC.openKitchenEvent, listener);
        void ipcRenderer.invoke(IPC.openKitchenUnsubscribe);
      };
    },
    setWatching: (sessionId, watching) =>
      ipcRenderer.invoke(IPC.openKitchenSetWatching, { sessionId, watching }),
    startTakeover: (sessionId) =>
      ipcRenderer.invoke(IPC.openKitchenStartTakeover, sessionId),
    resumeTakeover: (sessionId) =>
      ipcRenderer.invoke(IPC.openKitchenResumeTakeover, sessionId),
    sendTakeoverInput: (sessionId, input) =>
      ipcRenderer.invoke(IPC.openKitchenSendInput, { sessionId, input }),
    stopSession: (sessionId) =>
      ipcRenderer.invoke(IPC.openKitchenStopSession, sessionId),
    listProfileSites: (envId) =>
      ipcRenderer.invoke(IPC.openKitchenListProfileSites, envId),
    clearSiteSession: (domain, envId) =>
      ipcRenderer.invoke(IPC.openKitchenClearSiteSession, domain, envId),
    clearAllSessions: (envId) =>
      ipcRenderer.invoke(IPC.openKitchenClearAllSessions, envId),
    listEnvironments: () => ipcRenderer.invoke(IPC.openKitchenListEnvironments),
    createEnvironment: (input) =>
      ipcRenderer.invoke(IPC.openKitchenCreateEnvironment, input),
    updateEnvironment: (input) =>
      ipcRenderer.invoke(IPC.openKitchenUpdateEnvironment, input),
    deleteEnvironment: (id) =>
      ipcRenderer.invoke(IPC.openKitchenDeleteEnvironment, id),
    previewCookieImport: (input) =>
      ipcRenderer.invoke(IPC.openKitchenPreviewCookieImport, input),
    importCookies: (input) =>
      ipcRenderer.invoke(IPC.openKitchenImportCookies, input),
  },
  resources: {
    getHealth: () => ipcRenderer.invoke(IPC.resourcesGetHealth),
    getSnapshot: () => ipcRenderer.invoke(IPC.resourcesGetSnapshot),
    runAction: (request) => ipcRenderer.invoke(IPC.resourcesRunAction, request),
    getPolicy: () => ipcRenderer.invoke(IPC.resourcesGetPolicy),
    setPolicy: (policy) => ipcRenderer.invoke(IPC.resourcesSetPolicy, policy),
    exportSnapshot: () => ipcRenderer.invoke(IPC.resourcesExportSnapshot),
  },
  storageManager: {
    getSummary: (request) =>
      ipcRenderer.invoke(IPC.storageManagerGetSummary, request),
    cleanup: (request) =>
      ipcRenderer.invoke(IPC.storageManagerCleanup, request),
    openFolder: (request) =>
      ipcRenderer.invoke(IPC.storageManagerOpenFolder, request),
  },
  assistantWorkspaces: {
    getDropInbox: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesGetDropInbox, request),
    configureDropInbox: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesConfigureDropInbox, request),
    getSummary: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesGetSummary, request),
    pickAndSetDefaultRoot: () =>
      ipcRenderer.invoke(IPC.assistantWorkspacesPickAndSetDefaultRoot),
    resetDefaultRoot: () =>
      ipcRenderer.invoke(IPC.assistantWorkspacesResetDefaultRoot),
    pickAndSetAssistantOverride: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesPickAndSetOverride, request),
    clearAssistantOverride: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesClearOverride, request),
    openFolder: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesOpenFolder, request),
    migrateLegacyOutputs: (request) =>
      ipcRenderer.invoke(IPC.assistantWorkspacesMigrateLegacy, request),
  },
  unifiedGateway: {
    getStatus: () => ipcRenderer.invoke(IPC.unifiedGatewayStatus),
    getSecret: () => ipcRenderer.invoke(IPC.unifiedGatewaySecret),
    start: () => ipcRenderer.invoke(IPC.unifiedGatewayStart),
    stop: () => ipcRenderer.invoke(IPC.unifiedGatewayStop),
    updateConfig: (patch) =>
      ipcRenderer.invoke(IPC.unifiedGatewayUpdateConfig, patch),
    rotateKey: () => ipcRenderer.invoke(IPC.unifiedGatewayRotateKey),
    listModels: () => ipcRenderer.invoke(IPC.unifiedGatewayModels),
    loadModel: (modelId) =>
      ipcRenderer.invoke(IPC.unifiedGatewayLoadModel, modelId),
    unloadModel: (modelId) =>
      ipcRenderer.invoke(IPC.unifiedGatewayUnloadModel, modelId),
    getMetrics: () => ipcRenderer.invoke(IPC.unifiedGatewayMetrics),
  },
  localModelsUx: createLocalModelsUxPreloadApi(ipcRenderer),
  gatewayMode: {
    getState: () => ipcRenderer.invoke(GATEWAY_MODE_IPC.getState),
    checkBusy: () => ipcRenderer.invoke(GATEWAY_MODE_IPC.checkBusy),
    enter: (options) => ipcRenderer.invoke(GATEWAY_MODE_IPC.enter, options),
    exit: (options) => ipcRenderer.invoke(GATEWAY_MODE_IPC.exit, options),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        state: DesktopGatewayModeState,
      ): void => callback(state);
      ipcRenderer.on(GATEWAY_MODE_IPC.changedEvent, listener);
      return () => {
        ipcRenderer.off(GATEWAY_MODE_IPC.changedEvent, listener);
      };
    },
  },
  teachTask: {
    getState: () => ipcRenderer.invoke(TEACH_TASK_IPC.getState),
    startSession: (options) =>
      ipcRenderer.invoke(TEACH_TASK_IPC.startSession, options),
    pauseSession: () => ipcRenderer.invoke(TEACH_TASK_IPC.pauseSession),
    resumeSession: () => ipcRenderer.invoke(TEACH_TASK_IPC.resumeSession),
    stopSession: () => ipcRenderer.invoke(TEACH_TASK_IPC.stopSession),
    discardSession: () => ipcRenderer.invoke(TEACH_TASK_IPC.discardSession),
    attachPreviewView: (previewId) =>
      ipcRenderer.invoke(TEACH_TASK_IPC.attachPreviewView, previewId),
    captureNativePoint: (point) =>
      ipcRenderer.invoke(TEACH_TASK_IPC.captureNativePoint, point),
    recordManualStep: (step) =>
      ipcRenderer.invoke(TEACH_TASK_IPC.recordManualStep, step),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        snapshot: TeachTaskSessionSnapshot,
      ): void => callback(snapshot);
      ipcRenderer.on(TEACH_TASK_IPC.stateEvent, listener);
      return () => {
        ipcRenderer.off(TEACH_TASK_IPC.stateEvent, listener);
      };
    },
  },
  wrapped: {
    setWallpaper: (request) =>
      ipcRenderer.invoke(WRAPPED_IPC.setWallpaper, request),
  },
  rearview: {
    status: () => ipcRenderer.invoke(REARVIEW_IPC.status),
    entries: (request) => ipcRenderer.invoke(REARVIEW_IPC.entries, request),
    entry: (request) => ipcRenderer.invoke(REARVIEW_IPC.entry, request),
    stats: () => ipcRenderer.invoke(REARVIEW_IPC.stats),
    freeze: (request) => ipcRenderer.invoke(REARVIEW_IPC.freeze, request),
    ack: (request) => ipcRenderer.invoke(REARVIEW_IPC.ack, request),
    openSnapshotsFolder: (request) =>
      ipcRenderer.invoke(REARVIEW_IPC.openSnapshotsFolder, request),
  },
  developerMode: {
    getState: () => ipcRenderer.invoke(IPC.developerModeGetState),
    update: (patch) => ipcRenderer.invoke(IPC.developerModeUpdate, patch),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        state: DesktopDeveloperModeState,
      ): void => callback(state);
      ipcRenderer.on(IPC.developerModeStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.developerModeStateEvent, listener);
      };
    },
    openDevTools: () => ipcRenderer.invoke(IPC.developerModeOpenDevTools),
  },
  powerAwake: {
    getState: () => ipcRenderer.invoke(IPC.powerAwakeGetState),
    update: (patch) => ipcRenderer.invoke(IPC.powerAwakeUpdate, patch),
    setTemporaryPause: (paused) =>
      ipcRenderer.invoke(IPC.powerAwakeSetTemporaryPause, paused),
    syncActiveRuns: (runIds) =>
      ipcRenderer.invoke(IPC.powerAwakeSyncActiveRuns, runIds),
    onState: (callback) => {
      const listener = (
        _event: unknown,
        state: PowerAwakeStateSnapshot,
      ): void => callback(state);
      ipcRenderer.on(IPC.powerAwakeStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.powerAwakeStateEvent, listener);
      };
    },
  },
  watchPip: {
    getState: () => ipcRenderer.invoke(IPC.watchPipGetState),
    updatePreferences: (patch) =>
      ipcRenderer.invoke(IPC.watchPipUpdatePreferences, patch),
    open: (sessionId) => ipcRenderer.invoke(IPC.watchPipOpen, sessionId),
    close: (sessionId) => ipcRenderer.invoke(IPC.watchPipClose, sessionId),
    resetPosition: () => ipcRenderer.invoke(IPC.watchPipResetPosition),
    setExpandedModalSession: (sessionId) =>
      ipcRenderer.invoke(IPC.watchPipSetExpandedModalSession, sessionId),
    onState: (callback) => {
      const listener = (_event: unknown, state: WatchPipDesktopState): void =>
        callback(state);
      ipcRenderer.on(IPC.watchPipStateEvent, listener);
      return () => {
        ipcRenderer.off(IPC.watchPipStateEvent, listener);
      };
    },
  },
  soulGrowth: createSoulGrowthPreloadApi(ipcRenderer),
  globalDictation: {
    getSettings: () => ipcRenderer.invoke(IPC.globalDictationGetSettings),
    updateSettings: (patch) =>
      ipcRenderer.invoke(IPC.globalDictationUpdateSettings, patch),
    getState: () => ipcRenderer.invoke(IPC.globalDictationGetState),
    subscribeState: (listener) => {
      const handler = (
        _event: unknown,
        state: GlobalDictationStateSnapshot,
      ): void => listener(state);
      ipcRenderer.on(IPC.globalDictationStateEvent, handler);
      return () => {
        ipcRenderer.off(IPC.globalDictationStateEvent, handler);
      };
    },
    startTestSession: () =>
      ipcRenderer.invoke(IPC.globalDictationStartTestSession),
    stopTestSession: () =>
      ipcRenderer.invoke(IPC.globalDictationStopTestSession),
    cancelSession: () => ipcRenderer.invoke(IPC.globalDictationCancelSession),
    copyLastDictation: () =>
      ipcRenderer.invoke(IPC.globalDictationCopyLastDictation),
    clearLastDictation: () =>
      ipcRenderer.invoke(IPC.globalDictationClearLastDictation),
    openAccessibilitySettings: () =>
      ipcRenderer.invoke(IPC.globalDictationOpenAccessibilitySettings),
    setPreviewExpanded: (expanded) =>
      ipcRenderer.invoke(IPC.globalDictationSetPreviewExpanded, expanded),
  },
  meetingCallDetector: {
    getSettings: () => ipcRenderer.invoke(IPC.meetingCallDetectorGetSettings),
    updateSettings: (patch) =>
      ipcRenderer.invoke(IPC.meetingCallDetectorUpdateSettings, patch),
    getState: () => ipcRenderer.invoke(IPC.meetingCallDetectorGetState),
    getCapability: () =>
      ipcRenderer.invoke(IPC.meetingCallDetectorGetCapability),
    reportMeetingNoteContext: (context) =>
      ipcRenderer.invoke(IPC.meetingCallDetectorReportContext, context),
    startNow: (countdownId) =>
      ipcRenderer.invoke(IPC.meetingCallDetectorStartNow, countdownId),
    skipCurrentCall: (countdownId) =>
      ipcRenderer.invoke(IPC.meetingCallDetectorSkipCurrentCall, countdownId),
    subscribeState: (listener) => {
      const handler = (
        _event: unknown,
        state: MeetingCallDetectorStateSnapshot,
      ): void => listener(state);
      ipcRenderer.on(IPC.meetingCallDetectorStateEvent, handler);
      return () => {
        ipcRenderer.off(IPC.meetingCallDetectorStateEvent, handler);
      };
    },
    subscribeEvents: (listener) => {
      const handler = (
        _event: unknown,
        event: MeetingCallDetectorEvent,
      ): void => listener(event);
      ipcRenderer.on(IPC.meetingCallDetectorEvent, handler);
      return () => {
        ipcRenderer.off(IPC.meetingCallDetectorEvent, handler);
      };
    },
  },
};

contextBridge.exposeInMainWorld("lingerDesktop", api);

// Only full-height desktop views need to clear native window controls.
if (process.platform === "darwin" || process.platform === "win32") {
  const chrome = process.platform === "darwin" ? "inset" : "overlay";
  // The root element may not exist yet when the preload runs.
  const mark = (): void =>
    document.documentElement?.setAttribute("data-desktop-chrome", chrome);
  mark();
  document.addEventListener("DOMContentLoaded", mark, { once: true });
}
