export const UNIFIED_GATEWAY_IPC = {
  unifiedGatewayStatus: "unified-gateway.status",
  unifiedGatewaySecret: "unified-gateway.secret",
  unifiedGatewayStart: "unified-gateway.start",
  unifiedGatewayStop: "unified-gateway.stop",
  unifiedGatewayUpdateConfig: "unified-gateway.update-config",
  unifiedGatewayRotateKey: "unified-gateway.rotate-key",
  unifiedGatewayModels: "unified-gateway.models",
  unifiedGatewayLoadModel: "unified-gateway.load-model",
  unifiedGatewayUnloadModel: "unified-gateway.unload-model",
  unifiedGatewayCatalog: "unified-gateway.catalog",
  unifiedGatewayDownloadModel: "unified-gateway.download-model",
  unifiedGatewayCancelDownload: "unified-gateway.cancel-download",
  unifiedGatewayRemoveModel: "unified-gateway.remove-model",
  unifiedGatewayMetrics: "unified-gateway.metrics",
} as const;

export interface DesktopUnifiedGatewayEndpoints {
  readonly base: string;
  readonly openaiChat: string;
  readonly openaiResponses: string;
  readonly anthropicMessages: string;
  readonly openaiEmbeddings: string;
  readonly audioTranscriptions: string;
  readonly audioSpeech: string;
  readonly imagesGenerations?: string;
  readonly models: string;
}

export interface DesktopUnifiedGatewayStatus {
  readonly daemonReachable: boolean;
  readonly running: boolean;
  readonly enabled: boolean;
  readonly port: number;
  readonly boundPort?: number;
  readonly bindAddress?: string;
  readonly baseUrl: string;
  readonly endpoints: DesktopUnifiedGatewayEndpoints;
  readonly lanEnabled: boolean;
  readonly lanEffective: boolean;
  readonly lanAddresses: readonly string[];
  readonly lanBaseUrls: readonly string[];
  readonly airgapEnabled: boolean;
  readonly airgapLanSuspended: boolean;
  readonly allowUnauthenticatedLocalhost: boolean;
  readonly authRequiredEffective: boolean;
  readonly autoLoadIdle: boolean;
  readonly idleUnloadTtlSec: number;
  readonly activeRequests: number;
  readonly hasApiKey: boolean;
  readonly maskedApiKey: string;
  readonly keyRotatedAt?: string;
  readonly keyVersion?: number;
  readonly modelCount: number;
  readonly exposedModelCount: number;
  readonly loadedModelCount: number;
  readonly lastErrorCode?: string;
  readonly lastError?: string;
  readonly modelExposure: Readonly<Record<string, boolean>>;
  readonly updatedAt?: string;
}

export interface DesktopUnifiedGatewaySecret {
  readonly apiKey: string;
  readonly maskedKey: string;
  readonly rotatedAt?: string;
  readonly keyVersion?: number;
}

export interface DesktopUnifiedGatewayModelEntry {
  readonly id: string;
  readonly name: string;
  readonly kind?: string;
  readonly capabilities?: readonly string[];
  readonly piModel: string;
  readonly state: string;
  readonly engine?: string;
  readonly contextTokens?: number;
  readonly sizeBytes?: number;
  readonly vramBytes?: number;
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly efforts?: readonly string[];
  readonly voices?: readonly string[];
  readonly defaultVoice?: string;
  readonly maxConcurrency: number;
  readonly exposed: boolean;
  readonly activeRequests: number;
}

export interface DesktopUnifiedGatewayRequestMetric {
  readonly atMs: number;
  readonly protocol: string;
  readonly modelId: string;
  readonly boundary: string;
  readonly status: number;
  readonly durationMs: number;
  readonly ttftMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly state: string;
}

export interface DesktopUnifiedGatewayMetrics {
  readonly totalRequests: number;
  readonly activeRequests: number;
  readonly errorRequests: number;
  readonly blockedRequests: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly recent: readonly DesktopUnifiedGatewayRequestMetric[];
}

export interface DesktopUnifiedGatewayConfigPatch {
  readonly port?: number;
  readonly lanEnabled?: boolean;
  readonly allowUnauthenticatedLocalhost?: boolean;
  readonly autoLoadIdle?: boolean;
  readonly idleUnloadTtlSec?: number;
  readonly modelExposure?: Readonly<Record<string, boolean>>;
}

export type DesktopUnifiedGatewayResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly data?: T;
    };

export interface DesktopUnifiedGatewayCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly publisher?: string;
  readonly quant?: string;
  readonly engine?: string;
  readonly capabilities?: readonly string[];
  readonly contextTokens?: number;
  readonly downloadBytes?: number;
  readonly memoryBytes?: number;
  readonly fits: boolean;
  readonly recommended: boolean;
  readonly installed: boolean;
  readonly state: string;
  readonly downloadPercent?: number;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
  readonly speedBps?: number;
  readonly error?: string;
}

export interface DesktopUnifiedGatewayCatalogSnapshot {
  readonly available: boolean;
  readonly airgapBlocked: boolean;
  readonly reason?: string;
  readonly models: readonly DesktopUnifiedGatewayCatalogModel[];
}

export interface DesktopUnifiedGatewayApi {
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
  getCatalog?(refresh?: boolean): Promise<DesktopUnifiedGatewayCatalogSnapshot>;
  downloadModel?(
    modelId: string,
  ): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>>;
  cancelModelDownload?(
    modelId: string,
  ): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>>;
  removeModel?(modelId: string): Promise<
    DesktopUnifiedGatewayResult<{
      readonly catalog: DesktopUnifiedGatewayCatalogSnapshot;
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  >;
  getMetrics(): Promise<DesktopUnifiedGatewayMetrics>;
}
