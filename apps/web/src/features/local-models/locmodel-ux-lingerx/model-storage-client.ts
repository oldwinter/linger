/**
 * Typed access to the Desktop `localModelsUx` model-storage bridge (safe
 * Trash delete + models-folder relocation) over the daemon control socket.
 * Absent in a plain browser or an older Desktop build; callers must feature-
 * detect instead of assuming it exists.
 */

export type ModelRelocationPhase =
  | "preflight"
  | "copying"
  | "verifying"
  | "switching"
  | "cleaning"
  | "done"
  | "failed"
  | "cancelled";

export interface ModelRelocationStatus {
  readonly phase: ModelRelocationPhase;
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

export interface ModelStorageSnapshot {
  readonly modelsDir: string;
  readonly baseDir?: string;
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly busy: boolean;
  readonly busyDetail?: string;
  readonly relocation: ModelRelocationStatus;
}

export interface ModelRelocatePreflight {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly filesTotal: number;
  readonly bytesTotal: number;
  readonly freeBytes: number;
  readonly sameFilesystem: boolean;
  readonly requiresCopy: boolean;
}

export interface ModelTrashDeleteData {
  readonly modelId: string;
  readonly permanent: boolean;
  readonly trashed: boolean;
  readonly freedBytes: number;
  readonly warning?: string;
}

export type ModelStorageResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface DesktopModelStorageApi {
  readonly getModelStorage?: () => Promise<
    ModelStorageResult<ModelStorageSnapshot>
  >;
  readonly preflightRelocate?: (request: {
    readonly targetDir: string;
  }) => Promise<ModelStorageResult<ModelRelocatePreflight>>;
  readonly relocateModels?: (request: {
    readonly targetDir: string;
  }) => Promise<
    ModelStorageResult<{ readonly relocation: ModelRelocationStatus }>
  >;
  readonly cancelRelocateModels?: () => Promise<
    ModelStorageResult<{
      readonly cancelled: boolean;
      readonly relocation: ModelRelocationStatus;
    }>
  >;
  readonly trashDeleteModel?: (request: {
    readonly modelId: string;
    readonly permanent: boolean;
  }) => Promise<ModelStorageResult<ModelTrashDeleteData>>;
  readonly pickModelsDir?: () => Promise<{ readonly path: string | null }>;
}

export function getDesktopModelStorageApi():
  | DesktopModelStorageApi
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { localModelsUx?: DesktopModelStorageApi };
    }
  ).lingerDesktop?.localModelsUx;
}

/** True only when this Desktop build actually exposes the storage bridge. */
export function hasDesktopModelStorageApi(
  api: DesktopModelStorageApi | undefined = getDesktopModelStorageApi(),
): boolean {
  return (
    typeof api?.trashDeleteModel === "function" &&
    typeof api?.getModelStorage === "function"
  );
}
