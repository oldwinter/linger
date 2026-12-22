import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { modelSourceQueryKey } from "./model-source-queries";

type Schemas = components["schemas"];
export type LocalModelsView = Schemas["LocalModelsView"];
export type LocalModelView = Schemas["LocalModelView"];
export type LocalModel = Schemas["LocalModel"];
export type LocalModelPool = Schemas["LocalModelPool"];
export type LocalModelHost = Schemas["LocalModelHost"];
export type LocalModelStorage = Schemas["LocalModelStorage"];
export type LocalModelStorageFile = Schemas["LocalModelStorageFile"];
export type LocalModelEngineUpdate = Schemas["LocalModelEngineUpdate"];
export type LocalModelActionRequest = Schemas["LocalModelActionRequest"];
export type LocalModelAction = LocalModelActionRequest["action"];
export type LocalModelsRefreshAccepted = Schemas["LocalModelsRefreshAccepted"];
export type LocalMultimodalStatusView = Schemas["LocalMultimodalStatusView"];
export type LocalMultimodalArbiterStatus =
  Schemas["LocalMultimodalArbiterStatus"];
export type LocalMultimodalImageStatus = Schemas["LocalMultimodalImageStatus"];
export type LocalMultimodalVideoStatus = Schemas["LocalMultimodalVideoStatus"];
export type LocalMultimodalOcrStatus = Schemas["LocalMultimodalOcrStatus"];
export type LocalMultimodalEngineView = Schemas["LocalMultimodalEngineView"];
export type LocalMultimodalModelView = Schemas["LocalMultimodalModelView"];
export type LocalMultimodalJobStatus = Schemas["LocalMultimodalJobStatus"];
export type LocalMultimodalError = Schemas["LocalMultimodalError"];
export type LocalMultimodalActionRequest =
  Schemas["LocalMultimodalActionRequest"];
export type LocalMultimodalActionResponse =
  Schemas["LocalMultimodalActionResponse"];
export type HubSearchFitGrade = Schemas["HubSearchFitGrade"];
export type HubSearchMemoryBudget = Schemas["HubSearchMemoryBudget"];
export type HubSearchResult = Schemas["HubSearchResult"];
export type HubSearchWarning = Schemas["HubSearchWarning"];
export type LocalModelsHubSearchResponse =
  Schemas["LocalModelsHubSearchResponse"];

const localModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
export const localModelsHubSearchPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/hub-search";
const localMultimodalStatusPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-status";
const localMultimodalActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-actions";
const localModelActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";

/** Every Computer's local-models view of a Tenant: the prefix a computers hint refreshes. */
export function tenantLocalModelsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-models"] as const;
}

export function localModelsQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalModelsQueryKey(tenantId), computerId] as const;
}

export function localMultimodalStatusQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "multimodal-status",
  ] as const;
}

/** Invalidates the Computer's inventory, library, and model-source queries after an offline refusal. */
export function invalidateOfflineComputer(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: localComputersQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: localModelsQueryKey(tenantId, computerId),
    }),
    queryClient.invalidateQueries({
      queryKey: modelSourceQueryKey(tenantId, computerId),
    }),
  ]);
}

/**
 * One Computer's model library as it last reported it. A local-models hint
 * with the Computer ID refreshes it while a download or load runs.
 */
export function localModelsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localModelsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localModelsQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function hasActiveMultimodalJob(
  status: LocalMultimodalStatusView | undefined,
): boolean {
  if (!status?.available) return false;
  const engineBusy = (status.engines ?? []).some(
    (eng) =>
      eng.state === "installing" ||
      eng.state === "uninstalling" ||
      eng.job?.status === "running",
  );
  if (engineBusy) return true;
  return (status.models ?? []).some(
    (mdl) =>
      mdl.state === "downloading" ||
      mdl.state === "removing" ||
      mdl.job?.status === "running",
  );
}

/**
 * Live local multimodal engine and 24 GiB unified-memory MemoryArbiter status
 * from an online owned Local Computer. Polls faster while an engine install or
 * model download is running.
 */
export function localMultimodalStatusQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localMultimodalStatusPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localMultimodalStatusQueryKey(tenantId, computerId),
    refetchInterval: (query) =>
      hasActiveMultimodalJob(query.state.data) ? 1_500 : 10_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 1_000,
  });
}

export function localMultimodalActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-multimodal-action", computerId] as const;
}

/** Installs/uninstalls a non-LLM engine or downloads/removes a non-LLM model. */
export function actOnLocalComputerMultimodal(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalMultimodalActionRequest,
) {
  return teamHubData(
    client.api.POST(localMultimodalActionPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

/** Identifies pending memory/model refreshes for one Computer. */
export function localModelsRefreshMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-models-refresh", computerId] as const;
}

/** Asks the Computer to recheck free memory and report a fresh snapshot. */
export function refreshLocalComputerModels(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(localModelsPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}

/** Identifies pending actions of one Computer, so each row can show its own. */
export function localModelActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-model-action", computerId] as const;
}

export interface LocalModelActionInput {
  action: LocalModelAction;
  deferUntilIdle?: boolean;
  force?: boolean;
  forceTerminate?: boolean;
  modelId: string;
  unloadFirst?: string[];
}

/** Asks the Computer to start an action; the outcome arrives as a new snapshot. */
export type HubSearchModality =
  | "all"
  | "llm"
  | "vlm"
  | "embedding"
  | "reranker"
  | "asr"
  | "tts"
  | "ocr"
  | "image"
  | "video";

export interface LocalModelsHubSearchQueryInput {
  readonly query: string;
  readonly hub: "all" | "huggingface" | "modelscope";
  readonly format:
    | "auto"
    | "compatible"
    | "gguf"
    | "mlx"
    | "omlx"
    | "onnx"
    | "sherpa-onnx"
    | "all";
  readonly modality?: HubSearchModality;
  readonly limit?: number;
}

export function localModelsHubSearchQueryKey(
  tenantId: string,
  computerId: string,
  input: LocalModelsHubSearchQueryInput,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "hub-search",
    input.hub,
    input.format,
    input.modality ?? "all",
    input.query,
    input.limit ?? 20,
  ] as const;
}

export function localModelsHubSearchQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  input: LocalModelsHubSearchQueryInput,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localModelsHubSearchPath, {
          params: {
            path: { computerId, tenantId },
            query: {
              q: input.query,
              hub: input.hub,
              format: input.format,
              ...(input.modality && input.modality !== "all"
                ? { modality: input.modality }
                : {}),
              limit: input.limit ?? 20,
            },
          },
          signal,
        }),
      ),
    queryKey: localModelsHubSearchQueryKey(tenantId, computerId, input),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });
}

export function actOnLocalComputerModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  {
    action,
    deferUntilIdle,
    force,
    forceTerminate,
    modelId,
    unloadFirst,
  }: LocalModelActionInput,
) {
  const body: LocalModelActionRequest = {
    action,
    ...(unloadFirst?.length ? { unload_first: unloadFirst } : {}),
    ...(force ? { force: true } : {}),
    ...(deferUntilIdle ? { defer_until_idle: true } : {}),
    ...(forceTerminate ? { force_terminate: true } : {}),
  };
  return teamHubData(
    client.api.POST(localModelActionPath, {
      body,
      params: { path: { computerId, modelId, tenantId } },
    }),
  );
}
