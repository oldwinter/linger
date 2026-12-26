import type { LocalModel } from "../local-models-queries";

export interface LocalModelRuntimePreset {
  readonly contextLength?: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly memoryGuardGb?: number;
  readonly hotCacheMaxSize?: string;
  readonly pagedSsdCacheMaxSize?: string;
  readonly updatedAt?: string;
}

export interface LocalModelPresetBounds {
  readonly contextLengthMin: number;
  readonly contextLengthMax: number;
  readonly temperatureMin: number;
  readonly temperatureMax: number;
  readonly maxTokensMin: number;
  readonly maxTokensMax: number;
  readonly memoryGuardGbMin?: number;
  readonly memoryGuardGbMax?: number;
  readonly hotCacheMaxMbMin?: number;
  readonly hotCacheMaxMbMax?: number;
  readonly pagedSsdCacheMaxGbMin?: number;
  readonly pagedSsdCacheMaxGbMax?: number;
}

export interface LocalModelPresetCapabilities {
  readonly engine: string;
  readonly managed: boolean;
  readonly readOnly: boolean;
  readonly supportsCommonParams: boolean;
  readonly supportsContext: boolean;
  readonly supportsTemperature: boolean;
  readonly supportsMaxTokens: boolean;
  readonly supportsMemoryGuard: boolean;
  readonly supportsHotCache: boolean;
  readonly supportsSsdCache: boolean;
  readonly supportsReloadApply: boolean;
  readonly bounds: LocalModelPresetBounds;
  readonly referenceConfig?: string;
  readonly referenceConfigHint?: string;
}

export interface LocalModelPresetView {
  readonly modelId: string;
  readonly modelState: string;
  readonly hasCustomPreset: boolean;
  readonly preset?: LocalModelRuntimePreset;
  readonly defaults: LocalModelRuntimePreset;
  readonly effective: LocalModelRuntimePreset;
  readonly capabilities: LocalModelPresetCapabilities;
  readonly clampedFields?: readonly string[];
}

export interface LocalModelPresetSaveData extends LocalModelPresetView {
  readonly appliedMode: "next_load" | "reloaded";
  readonly restartedOmlx: boolean;
  readonly reloadedModelId?: string;
}

export interface LocalModelPresetDeleteData {
  readonly modelId?: string;
  readonly deleted: boolean;
  readonly appliedMode: "next_load" | "reloaded";
  readonly restartedOmlx: boolean;
  readonly reloadedModelId?: string;
  readonly defaults: LocalModelRuntimePreset;
  readonly capabilities: LocalModelPresetCapabilities;
}

export type LocalModelPresetResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface DesktopModelPresetsApi {
  readonly getModelPreset?: (request: {
    readonly modelId: string;
    readonly engine?: string;
  }) => Promise<LocalModelPresetResult<LocalModelPresetView>>;
  readonly saveModelPreset?: (request: {
    readonly modelId: string;
    readonly engine?: string;
    readonly applyNow?: boolean;
    readonly preset: LocalModelRuntimePreset;
  }) => Promise<LocalModelPresetResult<LocalModelPresetSaveData>>;
  readonly deleteModelPreset?: (request?: {
    readonly modelId?: string;
    readonly engine?: string;
    readonly applyNow?: boolean;
  }) => Promise<LocalModelPresetResult<LocalModelPresetDeleteData>>;
}

export interface ModelPresetEngineHint {
  readonly engine?: string;
}

export function getDesktopModelPresetsApi():
  | DesktopModelPresetsApi
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { localModelsUx?: DesktopModelPresetsApi };
    }
  ).lingerDesktop?.localModelsUx;
}

export function hasDesktopModelPresetsApi(
  api: DesktopModelPresetsApi | undefined = getDesktopModelPresetsApi(),
): boolean {
  return (
    typeof api?.getModelPreset === "function" &&
    typeof api?.saveModelPreset === "function" &&
    typeof api?.deleteModelPreset === "function"
  );
}

/**
 * Extracts only the structured wire `engine` identifier for the daemon preset
 * query. Ownership (`managed` / `readOnly`) is ALWAYS resolved authoritatively
 * by the local daemon—never inferred from display labels or asserted by the UI.
 */
export function inferModelPresetEngineHint(
  model: Pick<LocalModel, "engine">,
): ModelPresetEngineHint {
  const structuredEngine = model.engine?.trim().toLowerCase();
  if (!structuredEngine) {
    return {};
  }
  return { engine: structuredEngine };
}
