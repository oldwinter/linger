import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import {
  teamHubData,
  idempotencyHeader as withIdempotencyHeader,
} from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";

import { localModelsQueryKey } from "../local-models-queries";
import {
  normalizeLocalHealthOverview,
  normalizeLocalHealthReport,
  normalizeTenantLocalHealthSummary,
} from "./checkup-normalize";

type Schemas = components["schemas"];

export type LocalHealthSummarySeverity = Schemas["LocalHealthSummarySeverity"];
export type LocalHealthStatus = Schemas["LocalHealthStatus"];
export type LocalHealthEngineKind = Schemas["LocalHealthEngineKind"];
export type LocalHealthRuleId = Schemas["LocalHealthRuleId"];
export type LocalHealthFindingSeverity = Schemas["LocalHealthFindingSeverity"];
export type LocalHealthConfidence = Schemas["LocalHealthConfidence"];
export type LocalHealthImpactCategory = Schemas["LocalHealthImpactCategory"];
export type LocalHealthActionKind = Schemas["LocalHealthActionKind"];
export type LocalHealthRiskLevel = Schemas["LocalHealthRiskLevel"];
export type LocalHealthApplyPolicy = Schemas["LocalHealthApplyPolicy"];
export type LocalHealthParamLayer = Schemas["LocalHealthParamLayer"];
export type LocalHealthSnapshotStatus = Schemas["LocalHealthSnapshotStatus"];
export type LocalHealthDeltaDirection = Schemas["LocalHealthDeltaDirection"];
export type LocalHealthVerificationVerdict =
  Schemas["LocalHealthVerificationVerdict"];
export type LocalHealthPolicyMode = Schemas["LocalHealthPolicyMode"];
export type LocalHealthDismissAction = Schemas["LocalHealthDismissAction"];
export type LocalHealthApplyConflictErrorCode =
  Schemas["LocalHealthApplyConflictErrorCode"];
export type LocalHealthRollbackConflictErrorCode =
  Schemas["LocalHealthRollbackConflictErrorCode"];
export type LocalHealthSamplingProgress =
  Schemas["LocalHealthSamplingProgress"];
export type LocalHealthWindowMetrics = Schemas["LocalHealthWindowMetrics"];
export type LocalHealthEvidenceMetric = Schemas["LocalHealthEvidenceMetric"];
export type LocalHealthExternalHolder = Schemas["LocalHealthExternalHolder"];
export type LocalHealthParamDiff = Schemas["LocalHealthParamDiff"];
export type LocalHealthManualCommand = Schemas["LocalHealthManualCommand"];
export type LocalHealthFinding = Schemas["LocalHealthFinding"];
export type LocalHealthReportSummary = Schemas["LocalHealthReportSummary"];
export type LocalHealthReport = Schemas["LocalHealthReport"];
export type LocalHealthTuningSnapshot = Schemas["LocalHealthTuningSnapshot"];
export type LocalHealthMetricDelta = Schemas["LocalHealthMetricDelta"];
export type LocalHealthVerification = Schemas["LocalHealthVerification"];
export type LocalHealthPolicy = Schemas["LocalHealthPolicy"];
export type LocalHealthPolicyPatch = Schemas["LocalHealthPolicyPatch"];
export type LocalHealthComputerSummary = Schemas["LocalHealthComputerSummary"];
export type TenantLocalHealthSummaryResponse =
  Schemas["TenantLocalHealthSummaryResponse"];
export type LocalHealthOverviewResponse =
  Schemas["LocalHealthOverviewResponse"];
export type RunLocalHealthCheckupRequest =
  Schemas["RunLocalHealthCheckupRequest"];
export type RunLocalHealthCheckupResponse =
  Schemas["RunLocalHealthCheckupResponse"];
export type ApplyLocalHealthTuningRequest =
  Schemas["ApplyLocalHealthTuningRequest"];
export type ApplyLocalHealthTuningResponse =
  Schemas["ApplyLocalHealthTuningResponse"];
export type RollbackLocalHealthTuningRequest =
  Schemas["RollbackLocalHealthTuningRequest"];
export type RollbackLocalHealthTuningResponse =
  Schemas["RollbackLocalHealthTuningResponse"];
export type DismissLocalHealthFindingRequest =
  Schemas["DismissLocalHealthFindingRequest"];
export type DismissLocalHealthFindingResponse =
  Schemas["DismissLocalHealthFindingResponse"];
export type UpdateLocalHealthPolicyResponse =
  Schemas["UpdateLocalHealthPolicyResponse"];

const tenantSummaryPath = "/v0/tenants/{tenantId}/local-health/summary";
const computerOverviewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health";
const computerRunPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health/run";
const computerApplyPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health/apply";
const computerRollbackPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health/rollback";
const computerDismissPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health/dismiss";
const computerPolicyPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health/policy";

/**
 * Nested under `localModelsQueryKey(tenantId, computerId)` so existing
 * `local-models` and `computers` SSE hints refresh health checkup state
 * without modifying the initial bundle graph.
 */
export function localHealthCheckupQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "health-checkup",
  ] as const;
}

export function tenantLocalHealthSummaryQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-health-summary"] as const;
}

function isGracefullyUnsupportedError(error: unknown): boolean {
  if (error instanceof TeamHubTransportError) return true;
  if (error instanceof TeamHubError) {
    return (
      error.status === 404 ||
      error.status === 405 ||
      error.status === 501 ||
      error.status === 502 ||
      error.status === 503
    );
  }
  return false;
}

/**
 * Lightweight tenant-wide local health rollup for L1 ambient surfaces.
 * Silently resolves to `null` when speaking to an older server or Daemon.
 */
export function tenantLocalHealthSummaryQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async ({
      signal,
    }): Promise<TenantLocalHealthSummaryResponse | null> => {
      if (typeof client?.api?.GET !== "function") return null;
      try {
        const data = await teamHubData(
          client.api.GET(tenantSummaryPath, {
            params: { path: { tenantId } },
            signal,
          }),
        );
        return normalizeTenantLocalHealthSummary(data);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        if (isGracefullyUnsupportedError(error)) return null;
        return null;
      }
    },
    queryKey: tenantLocalHealthSummaryQueryKey(tenantId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 45_000,
  });
}

/**
 * Full per-computer local model health overview, latest report, verification
 * ledger, snapshots, and policy. Degrades to `null` on legacy 404/501 servers.
 */
export function localHealthOverviewQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: async ({
      signal,
    }): Promise<LocalHealthOverviewResponse | null> => {
      if (typeof client?.api?.GET !== "function") return null;
      try {
        const data = await teamHubData(
          client.api.GET(computerOverviewPath, {
            params: { path: { computerId, tenantId } },
            signal,
          }),
        );
        return normalizeLocalHealthOverview(data);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        if (
          error instanceof TeamHubError &&
          (error.status === 404 || error.status === 405 || error.status === 501)
        ) {
          return null;
        }
        throw error;
      }
    },
    queryKey: localHealthCheckupQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 15_000,
  });
}

export async function runLocalHealthCheckup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: RunLocalHealthCheckupRequest = {},
): Promise<RunLocalHealthCheckupResponse> {
  const response = await teamHubData(
    client.api.POST(computerRunPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
  const normalizedOverview =
    normalizeLocalHealthOverview(response?.overview) ?? response.overview;
  const normalizedReport =
    normalizeLocalHealthReport(response?.report) ?? response.report;
  return {
    overview: normalizedOverview,
    report: normalizedReport,
  };
}

export function applyLocalHealthTuning(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: ApplyLocalHealthTuningRequest,
): Promise<ApplyLocalHealthTuningResponse> {
  return teamHubData(
    client.api.POST(computerApplyPath, {
      body,
      headers: withIdempotencyHeader(body.idempotency_key),
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function rollbackLocalHealthTuning(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: RollbackLocalHealthTuningRequest,
): Promise<RollbackLocalHealthTuningResponse> {
  return teamHubData(
    client.api.POST(computerRollbackPath, {
      body,
      headers: withIdempotencyHeader(body.idempotency_key),
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function dismissLocalHealthFinding(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: DismissLocalHealthFindingRequest,
): Promise<DismissLocalHealthFindingResponse> {
  return teamHubData(
    client.api.POST(computerDismissPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function updateLocalHealthPolicy(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalHealthPolicyPatch,
): Promise<UpdateLocalHealthPolicyResponse> {
  return teamHubData(
    client.api.PATCH(computerPolicyPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function createLocalHealthIdempotencyKey(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${random}`;
}

export function invalidateLocalHealthQueries(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  options?: { includeLocalModels?: boolean },
) {
  const tasks: Promise<void>[] = [
    queryClient.invalidateQueries({
      queryKey: localHealthCheckupQueryKey(tenantId, computerId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantLocalHealthSummaryQueryKey(tenantId),
    }),
  ];
  if (options?.includeLocalModels) {
    tasks.push(
      queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      }),
    );
  }
  return Promise.all(tasks);
}
