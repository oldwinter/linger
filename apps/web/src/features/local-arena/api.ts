import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";

import type {
  ComputeMeshSnapshot,
  GameModeYieldStatus,
  LeaderboardQueryParams,
  LeaderboardResponse,
  PeerRecommendationResponse,
  RecommendationQueryParams,
  SubmitBenchmarkInput,
  SubmitBenchmarkResponse,
} from "./types";

export const LOCAL_BENCHMARK_SUBMISSIONS_PATH =
  "/v0/local-benchmarks/submissions";
export const LOCAL_BENCHMARK_LEADERBOARD_PATH =
  "/v0/local-benchmarks/leaderboard";
export const LOCAL_BENCHMARK_RECOMMENDATIONS_PATH =
  "/v0/local-benchmarks/recommendations";

export class LocalArenaApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(options: {
    readonly status: number;
    readonly code: string;
    readonly message: string;
    readonly requestId?: string;
  }) {
    super(options.message);
    this.name = "LocalArenaApiError";
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
  }
}

export interface LocalArenaApi {
  getLeaderboard(
    params?: LeaderboardQueryParams,
    signal?: AbortSignal,
  ): Promise<LeaderboardResponse>;
  submitBenchmark(
    payload: SubmitBenchmarkInput,
    signal?: AbortSignal,
  ): Promise<SubmitBenchmarkResponse>;
  getRecommendations(
    params: RecommendationQueryParams,
    signal?: AbortSignal,
  ): Promise<PeerRecommendationResponse>;
  getComputeMeshStatus(
    computerId: string,
    signal?: AbortSignal,
  ): Promise<ComputeMeshSnapshot>;
  setGameModeEnabled(
    computerId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<GameModeYieldStatus>;
}

export interface CreateLocalArenaApiOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseErrorEnvelope(body: unknown, status: number): LocalArenaApiError {
  if (isRecord(body) && isRecord(body.error)) {
    const err = body.error;
    const code = typeof err.code === "string" ? err.code : "REQUEST_FAILED";
    const message =
      typeof err.message === "string"
        ? err.message
        : `Request failed with HTTP ${String(status)}`;
    const requestId =
      typeof err.request_id === "string" ? err.request_id : undefined;
    return new LocalArenaApiError({ code, message, requestId, status });
  }
  return new LocalArenaApiError({
    code: "REQUEST_FAILED",
    message: `Request failed with HTTP ${String(status)}`,
    status,
  });
}

function isLeaderboardResponse(value: unknown): value is LeaderboardResponse {
  return (
    isRecord(value) &&
    typeof value.axis === "string" &&
    typeof value.total === "number" &&
    Array.isArray(value.entries)
  );
}

function isSubmitBenchmarkResponse(
  value: unknown,
): value is SubmitBenchmarkResponse {
  return (
    isRecord(value) &&
    isRecord(value.submission) &&
    isRecord(value.percentiles) &&
    Array.isArray(value.badges)
  );
}

function isPeerRecommendationResponse(
  value: unknown,
): value is PeerRecommendationResponse {
  return (
    isRecord(value) &&
    typeof value.gpu_model === "string" &&
    typeof value.best_quant === "string" &&
    typeof value.median_decode_tok_s === "number"
  );
}

function isComputeMeshSnapshot(value: unknown): value is ComputeMeshSnapshot {
  return (
    isRecord(value) &&
    Array.isArray(value.peers) &&
    isRecord(value.game_mode) &&
    typeof value.is_local_fallback === "boolean"
  );
}

function isGameModeYieldStatus(value: unknown): value is GameModeYieldStatus {
  return (
    isRecord(value) &&
    typeof value.enabled === "boolean" &&
    typeof value.state === "string" &&
    typeof value.active_action === "string"
  );
}

function buildUrl(
  base: URL,
  path: string,
  searchParams?: Record<string, string | number | boolean | undefined>,
): string {
  const normalizedPath = path.startsWith("/") ? path.slice(1) : path;
  const target = new URL(normalizedPath, base);
  if (searchParams) {
    for (const [key, value] of Object.entries(searchParams)) {
      if (value === undefined || value === "") continue;
      target.searchParams.set(key, String(value));
    }
  }
  return target.toString();
}

export function createLocalArenaApi(
  options: CreateLocalArenaApiOptions = {},
): LocalArenaApi {
  const base = resolveTeamHubBaseUrl(options.baseUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  async function requestJson<T>(
    url: string,
    init: RequestInit,
    validate: (value: unknown) => value is T,
  ): Promise<T> {
    const response = await fetchFn(url, {
      credentials: "include",
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    const raw: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      throw parseErrorEnvelope(raw, response.status);
    }
    if (!validate(raw)) {
      throw new LocalArenaApiError({
        code: "INVALID_RESPONSE",
        message: "Server returned an unexpected Local Arena payload.",
        status: response.status,
      });
    }
    return raw;
  }

  return {
    getLeaderboard(params = {}, signal) {
      const url = buildUrl(base, LOCAL_BENCHMARK_LEADERBOARD_PATH, {
        axis: params.axis,
        hardware_class: params.hardwareClass,
        limit: params.limit,
        model_id: params.modelId,
        offset: params.offset,
        quant: params.quant,
      });
      return requestJson(url, { method: "GET", signal }, isLeaderboardResponse);
    },

    submitBenchmark(payload, signal) {
      const url = buildUrl(base, LOCAL_BENCHMARK_SUBMISSIONS_PATH);
      return requestJson(
        url,
        {
          body: JSON.stringify(payload),
          method: "POST",
          signal,
        },
        isSubmitBenchmarkResponse,
      );
    },

    getRecommendations(params, signal) {
      const url = buildUrl(base, LOCAL_BENCHMARK_RECOMMENDATIONS_PATH, {
        agent_composite_score: params.agentCompositeScore,
        bandwidth_efficiency_pct: params.bandwidthEfficiencyPct,
        decode_tok_s: params.decodeTokS,
        gpu_model: params.gpuModel,
        hardware_class: params.hardwareClass,
        json_schema_compliance_pct: params.jsonSchemaCompliancePct,
        memory_gb: params.memoryGb,
        model_id: params.modelId,
        stability_score: params.stabilityScore,
        thermal_throttled: params.thermalThrottled,
        tok_s_per_watt: params.toksPerWatt,
        tool_call_fidelity_pct: params.toolCallFidelityPct,
      });
      return requestJson(
        url,
        { method: "GET", signal },
        isPeerRecommendationResponse,
      );
    },

    getComputeMeshStatus(computerId, signal) {
      const encoded = encodeURIComponent(computerId);
      const url = buildUrl(base, `/v0/local-computers/${encoded}/compute-mesh`);
      return requestJson(url, { method: "GET", signal }, isComputeMeshSnapshot);
    },

    setGameModeEnabled(computerId, enabled, signal) {
      const encoded = encodeURIComponent(computerId);
      const url = buildUrl(
        base,
        `/v0/local-computers/${encoded}/compute-mesh/game-mode`,
      );
      return requestJson(
        url,
        {
          body: JSON.stringify({ enabled }),
          method: "PUT",
          signal,
        },
        isGameModeYieldStatus,
      );
    },
  };
}
