import { contextBridge, ipcRenderer } from "electron";

import type { ResolvedPageMessages } from "../i18n/page.js";
import { IPC, type DesktopAirgapState } from "../shared/api.js";
import {
  GATEWAY_MODE_IPC,
  type DesktopGatewayModeExitOptions,
  type DesktopGatewayModeResult,
  type DesktopGatewayModeState,
  type GatewayConsoleNetworkEvent,
  type GatewayConsoleSettings,
  type GatewayConsoleSettingsPatch,
} from "../shared/gateway-mode-api.js";
import {
  POWER_AWAKE_IPC,
  type GatewayConsoleNavigateTarget,
  type GatewayConsolePowerAwakeApi,
  type PowerAwakeStateSnapshot,
} from "../shared/power-awake-api.js";
import {
  RESOURCE_MANAGER_IPC,
  type DesktopResourceActionRequest,
  type DesktopResourceActionResult,
  type DesktopResourceExportResult,
  type DesktopResourceHealth,
  type DesktopResourceSnapshot,
} from "../shared/resource-manager-api.js";
import {
  UNIFIED_GATEWAY_IPC,
  type DesktopUnifiedGatewayCatalogSnapshot,
  type DesktopUnifiedGatewayConfigPatch,
  type DesktopUnifiedGatewayMetrics,
  type DesktopUnifiedGatewayModelEntry,
  type DesktopUnifiedGatewayResult,
  type DesktopUnifiedGatewaySecret,
  type DesktopUnifiedGatewayStatus,
} from "../shared/unified-gateway-api.js";

export interface LingerGatewayConsoleApi {
  readonly gatewayMode: {
    getState(): Promise<DesktopGatewayModeState>;
    exit(
      options?: DesktopGatewayModeExitOptions,
    ): Promise<DesktopGatewayModeResult>;
    upgradeStandaloneToFull(): Promise<DesktopGatewayModeResult>;
    onState(callback: (state: DesktopGatewayModeState) => void): () => void;
  };
  readonly unifiedGateway: {
    getStatus(): Promise<DesktopUnifiedGatewayStatus>;
    getSecret(): Promise<
      DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
    >;
    start(): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
    stop(): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
    updateConfig(
      patch: DesktopUnifiedGatewayConfigPatch,
    ): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
    rotateKey(): Promise<
      DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
    >;
    listModels(): Promise<readonly DesktopUnifiedGatewayModelEntry[]>;
    loadModel(modelId: string): Promise<
      DesktopUnifiedGatewayResult<{
        readonly models: readonly DesktopUnifiedGatewayModelEntry[];
        readonly status: DesktopUnifiedGatewayStatus;
      }>
    >;
    unloadModel(modelId: string): Promise<
      DesktopUnifiedGatewayResult<{
        readonly models: readonly DesktopUnifiedGatewayModelEntry[];
        readonly status: DesktopUnifiedGatewayStatus;
      }>
    >;
    getCatalog(
      refresh?: boolean,
    ): Promise<DesktopUnifiedGatewayCatalogSnapshot>;
    downloadModel(
      modelId: string,
    ): Promise<
      DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>
    >;
    cancelModelDownload(
      modelId: string,
    ): Promise<
      DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>
    >;
    removeModel(modelId: string): Promise<
      DesktopUnifiedGatewayResult<{
        readonly catalog: DesktopUnifiedGatewayCatalogSnapshot;
        readonly models: readonly DesktopUnifiedGatewayModelEntry[];
        readonly status: DesktopUnifiedGatewayStatus;
      }>
    >;
    getMetrics(): Promise<DesktopUnifiedGatewayMetrics>;
  };
  readonly networkActivity: {
    getSnapshot(): Promise<readonly GatewayConsoleNetworkEvent[]>;
    clear(): Promise<void>;
  };
  readonly resources: {
    getSnapshot(): Promise<DesktopResourceSnapshot>;
    getHealth(): Promise<DesktopResourceHealth>;
    runAction(
      request: DesktopResourceActionRequest,
    ): Promise<DesktopResourceActionResult>;
    exportDiagnostics(): Promise<DesktopResourceExportResult>;
  };
  readonly airgap: {
    getState(): Promise<DesktopAirgapState>;
    setEnabled(
      enabled: boolean,
      source?: "ui" | "tray" | "cli" | "deeplink" | "runtime",
    ): Promise<DesktopAirgapState>;
    onState(callback: (state: DesktopAirgapState) => void): () => void;
  };
  readonly settings: {
    get(): Promise<GatewayConsoleSettings>;
    update(patch: GatewayConsoleSettingsPatch): Promise<GatewayConsoleSettings>;
    onLanguageChanged(
      callback: (payload: ResolvedPageMessages) => void,
    ): () => void;
    saveDiagnostics(): Promise<void>;
  };
  readonly clipboard: {
    writeText(text: string): Promise<boolean>;
  };
  readonly powerAwake: GatewayConsolePowerAwakeApi;
}

// Dedicated, least-privilege sandboxed preload loaded ONLY for
// `app://shell/gateway.html` in Gateway Mode. It exposes zero TeamHub session,
// chat, channel, or vault APIs and talks solely to vetted main-process handlers.
const api: LingerGatewayConsoleApi = {
  gatewayMode: {
    getState: () =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.getState,
      ) as Promise<DesktopGatewayModeState>,
    exit: (options) =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.exit,
        options,
      ) as Promise<DesktopGatewayModeResult>,
    upgradeStandaloneToFull: () =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.upgradeStandaloneToFull,
      ) as Promise<DesktopGatewayModeResult>,
    onState: (callback) => {
      const listener = (_event: unknown, state: DesktopGatewayModeState) =>
        callback(state);
      ipcRenderer.on(GATEWAY_MODE_IPC.changedEvent, listener);
      return () => ipcRenderer.off(GATEWAY_MODE_IPC.changedEvent, listener);
    },
  },
  unifiedGateway: {
    getStatus: () =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayStatus,
      ) as Promise<DesktopUnifiedGatewayStatus>,
    getSecret: () =>
      ipcRenderer.invoke(UNIFIED_GATEWAY_IPC.unifiedGatewaySecret) as Promise<
        DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
      >,
    start: () =>
      ipcRenderer.invoke(UNIFIED_GATEWAY_IPC.unifiedGatewayStart) as Promise<
        DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>
      >,
    stop: () =>
      ipcRenderer.invoke(UNIFIED_GATEWAY_IPC.unifiedGatewayStop) as Promise<
        DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>
      >,
    updateConfig: (patch) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayUpdateConfig,
        patch,
      ) as Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>,
    rotateKey: () =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayRotateKey,
      ) as Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>>,
    listModels: () =>
      ipcRenderer.invoke(UNIFIED_GATEWAY_IPC.unifiedGatewayModels) as Promise<
        readonly DesktopUnifiedGatewayModelEntry[]
      >,
    loadModel: (modelId) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayLoadModel,
        modelId,
      ) as Promise<
        DesktopUnifiedGatewayResult<{
          readonly models: readonly DesktopUnifiedGatewayModelEntry[];
          readonly status: DesktopUnifiedGatewayStatus;
        }>
      >,
    unloadModel: (modelId) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayUnloadModel,
        modelId,
      ) as Promise<
        DesktopUnifiedGatewayResult<{
          readonly models: readonly DesktopUnifiedGatewayModelEntry[];
          readonly status: DesktopUnifiedGatewayStatus;
        }>
      >,
    getCatalog: (refresh) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayCatalog,
        refresh,
      ) as Promise<DesktopUnifiedGatewayCatalogSnapshot>,
    downloadModel: (modelId) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayDownloadModel,
        modelId,
      ) as Promise<
        DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>
      >,
    cancelModelDownload: (modelId) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayCancelDownload,
        modelId,
      ) as Promise<
        DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>
      >,
    removeModel: (modelId) =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayRemoveModel,
        modelId,
      ) as Promise<
        DesktopUnifiedGatewayResult<{
          readonly catalog: DesktopUnifiedGatewayCatalogSnapshot;
          readonly models: readonly DesktopUnifiedGatewayModelEntry[];
          readonly status: DesktopUnifiedGatewayStatus;
        }>
      >,
    getMetrics: () =>
      ipcRenderer.invoke(
        UNIFIED_GATEWAY_IPC.unifiedGatewayMetrics,
      ) as Promise<DesktopUnifiedGatewayMetrics>,
  },
  networkActivity: {
    getSnapshot: () =>
      ipcRenderer.invoke(GATEWAY_MODE_IPC.consoleNetworkActivity) as Promise<
        readonly GatewayConsoleNetworkEvent[]
      >,
    clear: () =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.consoleClearNetworkActivity,
      ) as Promise<void>,
  },
  resources: {
    getSnapshot: () =>
      ipcRenderer.invoke(
        RESOURCE_MANAGER_IPC.resourcesGetSnapshot,
      ) as Promise<DesktopResourceSnapshot>,
    getHealth: () =>
      ipcRenderer.invoke(
        RESOURCE_MANAGER_IPC.resourcesGetHealth,
      ) as Promise<DesktopResourceHealth>,
    runAction: (request) =>
      ipcRenderer.invoke(
        RESOURCE_MANAGER_IPC.resourcesRunAction,
        request,
      ) as Promise<DesktopResourceActionResult>,
    exportDiagnostics: () =>
      ipcRenderer.invoke(
        RESOURCE_MANAGER_IPC.resourcesExportSnapshot,
      ) as Promise<DesktopResourceExportResult>,
  },
  airgap: {
    getState: () =>
      ipcRenderer.invoke(IPC.airgapState) as Promise<DesktopAirgapState>,
    setEnabled: (enabled, source = "ui") =>
      ipcRenderer.invoke(IPC.airgapSet, {
        enabled,
        source,
      }) as Promise<DesktopAirgapState>,
    onState: (callback) => {
      const listener = (_event: unknown, state: DesktopAirgapState) =>
        callback(state);
      ipcRenderer.on(IPC.airgapStateEvent, listener);
      return () => ipcRenderer.off(IPC.airgapStateEvent, listener);
    },
  },
  settings: {
    get: () =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.consoleGetSettings,
      ) as Promise<GatewayConsoleSettings>,
    update: (patch) =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.consoleUpdateSettings,
        patch,
      ) as Promise<GatewayConsoleSettings>,
    onLanguageChanged: (callback) => {
      const listener = (_event: unknown, payload: ResolvedPageMessages): void =>
        callback(payload);
      ipcRenderer.on(GATEWAY_MODE_IPC.consoleLanguageChanged, listener);
      return () =>
        ipcRenderer.off(GATEWAY_MODE_IPC.consoleLanguageChanged, listener);
    },
    saveDiagnostics: () =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.consoleSaveDiagnostics,
      ) as Promise<void>,
  },
  clipboard: {
    writeText: (text) =>
      ipcRenderer.invoke(
        GATEWAY_MODE_IPC.consoleCopyClipboard,
        text,
      ) as Promise<boolean>,
  },
  powerAwake: {
    getState: () =>
      ipcRenderer.invoke(
        POWER_AWAKE_IPC.powerAwakeGetState,
      ) as Promise<PowerAwakeStateSnapshot>,
    update: (patch) =>
      ipcRenderer.invoke(
        POWER_AWAKE_IPC.powerAwakeUpdate,
        patch,
      ) as Promise<PowerAwakeStateSnapshot>,
    setTemporaryPause: (paused) =>
      ipcRenderer.invoke(
        POWER_AWAKE_IPC.powerAwakeSetTemporaryPause,
        paused,
      ) as Promise<PowerAwakeStateSnapshot>,
    onState: (callback) => {
      const listener = (_event: unknown, state: PowerAwakeStateSnapshot) =>
        callback(state);
      ipcRenderer.on(POWER_AWAKE_IPC.powerAwakeStateEvent, listener);
      return () =>
        ipcRenderer.off(POWER_AWAKE_IPC.powerAwakeStateEvent, listener);
    },
    onNavigate: (callback) => {
      const listener = (
        _event: unknown,
        target: GatewayConsoleNavigateTarget,
      ) => callback(target);
      ipcRenderer.on(POWER_AWAKE_IPC.gatewayConsoleNavigate, listener);
      return () =>
        ipcRenderer.off(POWER_AWAKE_IPC.gatewayConsoleNavigate, listener);
    },
  },
};

contextBridge.exposeInMainWorld("lingerGatewayConsole", api);
