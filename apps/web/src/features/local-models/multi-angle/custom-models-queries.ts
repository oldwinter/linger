import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { localModelsQueryKey } from "../local-models-queries";
import {
  normalizeCustomModelInstallResponse,
  normalizeCustomModelList,
  normalizeCustomModelListResponse,
  normalizeCustomModelProbeResponse,
  normalizeCustomModelRemoveResponse,
} from "./custom-models-normalize";

type Schemas = components["schemas"];
export type LocalCustomModelCategory = Schemas["LocalCustomModelCategory"];
export type LocalCustomModelOrigin = Schemas["LocalCustomModelOrigin"];
export type LocalCustomModelSource = Schemas["LocalCustomModelSource"];
export type LocalCustomModelView = Schemas["LocalCustomModelView"];
export type LocalCustomModelListResponse =
  Schemas["LocalCustomModelListResponse"];
export type LocalCustomModelProbeRequest =
  Schemas["LocalCustomModelProbeRequest"];
export type LocalCustomModelProbeResponse =
  Schemas["LocalCustomModelProbeResponse"];
export type LocalCustomModelInstallRequest =
  Schemas["LocalCustomModelInstallRequest"];
export type LocalCustomModelInstallResponse =
  Schemas["LocalCustomModelInstallResponse"];
export type LocalCustomModelRemoveResponse =
  Schemas["LocalCustomModelRemoveResponse"];

export const localCustomModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/custom";
export const localCustomModelProbePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/custom/probe";
export const localCustomModelItemPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/custom/{modelId}";

export function localCustomModelsQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "custom-models",
  ] as const;
}

export function localCustomModelsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const data = await teamHubData(
        client.api.GET(localCustomModelsPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      );
      return normalizeCustomModelListResponse(data, computerId);
    },
    queryKey: localCustomModelsQueryKey(tenantId, computerId),
    refetchInterval: (query) => {
      const models = normalizeCustomModelList(query.state.data?.models);
      if (
        models.some(
          (item) => item.state === "downloading" || item.state === "removing",
        )
      ) {
        return 1_500;
      }
      return false;
    },
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 10_000,
  });
}

export async function probeLocalCustomModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalCustomModelProbeRequest,
  signal?: AbortSignal,
): Promise<LocalCustomModelProbeResponse> {
  const data = await teamHubData(
    client.api.POST(localCustomModelProbePath, {
      body,
      params: { path: { computerId, tenantId } },
      signal,
    }),
  );
  return normalizeCustomModelProbeResponse(data, computerId, body.repo_id);
}

export async function installLocalCustomModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalCustomModelInstallRequest,
): Promise<LocalCustomModelInstallResponse> {
  const data = await teamHubData(
    client.api.POST(localCustomModelsPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
  return normalizeCustomModelInstallResponse(data, computerId);
}

export async function removeLocalCustomModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  cancel?: boolean,
): Promise<LocalCustomModelRemoveResponse> {
  const data = await teamHubData(
    client.api.DELETE(localCustomModelItemPath, {
      params: {
        path: { computerId, modelId, tenantId },
        ...(cancel ? { query: { cancel: true } } : {}),
      },
    }),
  );
  return normalizeCustomModelRemoveResponse(data, computerId, modelId);
}
