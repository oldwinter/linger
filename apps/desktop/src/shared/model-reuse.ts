import type {
  LocalModelStorageResult,
  LocalModelsUxPreloadBridge,
} from "./local-models-ux-api.js";

export type ModelReuseRequest =
  | { action: "add" | "list" | "pending" }
  | { action: "remove"; id: string }
  | { action: "cancel" | "confirm"; token: string };

export interface ModelReuseData {
  directories: { id: string; name: string; unavailable?: boolean }[];
  models: {
    id: string;
    name: string;
    source: string;
    format: string;
    bytes: number;
  }[];
  duplicates: number;
  pending?: {
    model: string;
    code: "vision_memory" | "vision_projector";
    token: string;
    released: true;
  }[];
}

export type ModelReuseApi = (
  request: ModelReuseRequest,
) => Promise<LocalModelStorageResult<ModelReuseData>>;

export function folderApi(
  ipc: LocalModelsUxPreloadBridge,
  channels: { reuseModels: string; localModelsUxPickModelsDir: string },
) {
  const reuseModels: ModelReuseApi = (request) =>
    ipc.invoke(channels.reuseModels, request) as ReturnType<ModelReuseApi>;
  return {
    reuseModels,
    pickModelsDir: () =>
      ipc.invoke(channels.localModelsUxPickModelsDir) as Promise<{
        readonly path: string | null;
      }>,
  };
}
