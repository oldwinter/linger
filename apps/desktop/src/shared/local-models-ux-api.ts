export const LOCAL_MODELS_UX_IPC = {
  localModelsUxGetEngineLogs: "local-models-ux.get-engine-logs",
  localModelsUxResetDefaults: "local-models-ux.reset-defaults",
  localModelsUxGetModelStorage: "local-models-ux.get-model-storage",
  localModelsUxPreflightRelocate: "local-models-ux.preflight-relocate",
  localModelsUxRelocateModels: "local-models-ux.relocate-models",
  localModelsUxCancelRelocate: "local-models-ux.cancel-relocate",
  localModelsUxTrashDeleteModel: "local-models-ux.trash-delete-model",
  localModelsUxPickModelsDir: "local-models-ux.pick-models-dir",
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

export type LocalModelRelocationPhase =
  | "preflight"
  | "copying"
  | "verifying"
  | "switching"
  | "cleaning"
  | "done"
  | "failed"
  | "cancelled";

export interface LocalModelRelocationStatus {
  readonly phase: LocalModelRelocationPhase;
  readonly sourceDir?: string;
  readonly targetDir?: string;
  readonly filesTotal: number;
  readonly filesCopied: number;
  readonly bytesTotal: number;
  readonly bytesCopied: number;
  readonly currentFile?: string;
  readonly speedBps: number;
  readonly sameFilesystem: boolean;
  readonly warning?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface LocalModelStorageSnapshot {
  readonly modelsDir: string;
  readonly baseDir?: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly busy: boolean;
  readonly busyDetail?: string;
  readonly relocation: LocalModelRelocationStatus;
}

export interface LocalModelRelocatePreflight {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly filesTotal: number;
  readonly bytesTotal: number;
  readonly freeBytes: number;
  readonly sameFilesystem: boolean;
  readonly requiresCopy: boolean;
}

export interface LocalModelTrashDeleteRequest {
  readonly modelId: string;
  readonly permanent: boolean;
}

export interface LocalModelTrashDeleteData {
  readonly modelId: string;
  readonly permanent: boolean;
  readonly trashed: boolean;
  readonly freedBytes: number;
  readonly warning?: string;
}

export type LocalModelStorageResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface DesktopLocalModelsUxApi {
  getEngineLogs(
    request?: LocalModelEngineLogsRequest,
  ): Promise<LocalModelEngineLogsResponse>;
  resetDefaults(
    request?: LocalModelResetDefaultsRequest,
  ): Promise<LocalModelResetDefaultsResult>;
  getModelStorage(): Promise<
    LocalModelStorageResult<LocalModelStorageSnapshot>
  >;
  preflightRelocate(request: {
    readonly targetDir: string;
  }): Promise<LocalModelStorageResult<LocalModelRelocatePreflight>>;
  relocateModels(request: {
    readonly targetDir: string;
  }): Promise<
    LocalModelStorageResult<{ readonly relocation: LocalModelRelocationStatus }>
  >;
  cancelRelocateModels(): Promise<
    LocalModelStorageResult<{
      readonly cancelled: boolean;
      readonly relocation: LocalModelRelocationStatus;
    }>
  >;
  trashDeleteModel(
    request: LocalModelTrashDeleteRequest,
  ): Promise<LocalModelStorageResult<LocalModelTrashDeleteData>>;
  pickModelsDir(): Promise<{ readonly path: string | null }>;
}
