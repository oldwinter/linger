export const LOCAL_MODELS_UX_IPC = {
  localModelsUxGetEngineLogs: "local-models-ux.get-engine-logs",
  localModelsUxResetDefaults: "local-models-ux.reset-defaults",
} as const;

export type LocalModelLogSourceId =
  | "llama-server"
  | "omlx"
  | "polystrata"
  | "local-daemon";

export interface LocalModelLogSourceInfo {
  readonly id: LocalModelLogSourceId;
  readonly label: string;
  readonly available: boolean;
  readonly sizeBytes?: number;
}

export interface LocalModelEngineLogsRequest {
  readonly source?: LocalModelLogSourceId;
  readonly lines?: number;
}

export interface LocalModelEngineLogsResponse {
  readonly available: boolean;
  readonly source: LocalModelLogSourceId;
  readonly sources: readonly LocalModelLogSourceInfo[];
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly redacted: true;
  readonly updatedAt: string;
  readonly error?: string;
}

export interface LocalModelResetDefaultsRequest {
  readonly modelId?: string;
}

export interface LocalModelResetDefaultsData {
  readonly restoredKeys: readonly string[];
  readonly restartedOmlx: boolean;
  readonly reloadedModelId?: string;
  readonly noop: boolean;
  readonly summary: string;
}

export type LocalModelResetDefaultsResult =
  | { readonly ok: true; readonly data: LocalModelResetDefaultsData }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface DesktopLocalModelsUxApi {
  getEngineLogs(
    request?: LocalModelEngineLogsRequest,
  ): Promise<LocalModelEngineLogsResponse>;
  resetDefaults(
    request?: LocalModelResetDefaultsRequest,
  ): Promise<LocalModelResetDefaultsResult>;
}
