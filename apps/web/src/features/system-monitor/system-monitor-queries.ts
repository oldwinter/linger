import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  openEventStream,
  type EventSourceFactory,
  type PageActivity,
} from "@/features/teamhub/event-stream";
import { teamHubData, teamHubUrl } from "@/features/teamhub/teamhub-api";
import { reportTeamHubAuthenticationRequired } from "@/features/teamhub/teamhub-authentication";
import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Schemas = components["schemas"];
export type SystemTelemetryView = Schemas["SystemTelemetryView"];
export type SystemTelemetrySnapshot = Schemas["SystemTelemetrySnapshot"];
export type SystemTelemetryHardware = Schemas["SystemTelemetryHardware"];
export type SystemTelemetryMemory = Schemas["SystemTelemetryMemory"];
export type SystemTelemetryInference = Schemas["SystemTelemetryInference"];
export type SystemTelemetryRequest = Schemas["SystemTelemetryRequest"];
export type SystemTelemetrySlot = Schemas["SystemTelemetrySlot"];
export type SystemTelemetryLoadedModel = Schemas["SystemTelemetryLoadedModel"];
export type SystemTelemetryBottleneck = Schemas["SystemTelemetryBottleneck"];
export type SystemTelemetryCpuCluster = Schemas["SystemTelemetryCpuCluster"];
export type SystemTelemetryThermal = Schemas["SystemTelemetryThermal"];
export type SystemTelemetryHistorySample =
  Schemas["SystemTelemetryHistorySample"];
export type SystemTelemetryEvent = Schemas["SystemTelemetryEvent"];
export type SystemTelemetryEventKind = Schemas["SystemTelemetryEventKind"];
export type SystemTelemetryEventSeverity =
  Schemas["SystemTelemetryEventSeverity"];
export type LocalModelPerfRollup = Schemas["LocalModelPerfRollup"];
export type LocalPerfRollupResponse = Schemas["LocalPerfRollupResponse"];
export type LocalBenchmarkRunStatus = Schemas["LocalBenchmarkRunStatus"];
export type LocalBenchmarkReport = Schemas["LocalBenchmarkReport"];
export type LocalBenchmarkStartRequest = Schemas["LocalBenchmarkStartRequest"];
export type BenchmarkAxis = Schemas["BenchmarkAxis"];
export type BenchmarkHardwareClass = Schemas["BenchmarkHardwareClass"];
export type BenchmarkBadge = Schemas["BenchmarkBadge"];
export type BenchmarkSubmissionInput = Schemas["BenchmarkSubmissionInput"];
export type BenchmarkSubmitResponse = Schemas["BenchmarkSubmitResponse"];
export type BenchmarkLeaderboardResponse =
  Schemas["BenchmarkLeaderboardResponse"];
export type BenchmarkRecommendationResponse =
  Schemas["BenchmarkRecommendationResponse"];

export const systemTelemetryPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry";
export const systemTelemetryStreamPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry/stream";
export const systemTelemetryPerfRollupPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry/perf-rollup";
export const localBenchmarkRunsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-benchmarks/runs";
export const localBenchmarkCurrentPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-benchmarks/runs/current";
export const localBenchmarkCancelPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-benchmarks/runs/cancel";
export const localBenchmarkSubmissionsPath = "/v0/local-benchmarks/submissions";
export const localBenchmarkLeaderboardPath = "/v0/local-benchmarks/leaderboard";
export const localBenchmarkRecommendationsPath =
  "/v0/local-benchmarks/recommendations";

const MAX_HISTORY_SAMPLES = 150;
const MAX_INCIDENT_EVENTS = 64;

export function systemTelemetryQueryKey(tenantId: string, computerId: string) {
  return ["teamhub", tenantId, "system-telemetry", computerId] as const;
}

export function systemTelemetryQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(systemTelemetryPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: systemTelemetryQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function localPerfRollupQueryKey(
  tenantId: string,
  computerId: string,
  window: "7d" | "30d",
) {
  return [
    "teamhub",
    tenantId,
    "system-telemetry-perf-rollup",
    computerId,
    window,
  ] as const;
}

export function localPerfRollupQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  window: "7d" | "30d",
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(systemTelemetryPerfRollupPath, {
          params: { path: { computerId, tenantId }, query: { window } },
          signal,
        }),
      ),
    queryKey: localPerfRollupQueryKey(tenantId, computerId, window),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 15_000,
  });
}

export function localBenchmarkRunQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-benchmark-run", computerId] as const;
}

export function localBenchmarkRunQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localBenchmarkCurrentPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localBenchmarkRunQueryKey(tenantId, computerId),
    refetchInterval: (query) =>
      query.state.data?.state === "running" ? 1_500 : false,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function startLocalBenchmarkRun(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalBenchmarkStartRequest,
) {
  return teamHubData(
    client.api.POST(localBenchmarkRunsPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function cancelLocalBenchmarkRun(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runId?: string,
) {
  return teamHubData(
    client.api.POST(localBenchmarkCancelPath, {
      body: runId ? { run_id: runId } : {},
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function submitLocalBenchmarkResult(
  client: TeamHubClient,
  body: BenchmarkSubmissionInput,
) {
  return teamHubData(
    client.api.POST(localBenchmarkSubmissionsPath, {
      body,
    }),
  );
}

export interface BenchmarkLeaderboardQueryInput {
  readonly axis: BenchmarkAxis;
  readonly hardwareClass?: BenchmarkHardwareClass;
  readonly modelId?: string;
  readonly limit?: number;
}

export function benchmarkLeaderboardQueryOptions(
  client: TeamHubClient,
  input: BenchmarkLeaderboardQueryInput,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localBenchmarkLeaderboardPath, {
          params: {
            query: {
              axis: input.axis,
              ...(input.hardwareClass
                ? { hardware_class: input.hardwareClass }
                : {}),
              ...(input.modelId ? { model_id: input.modelId } : {}),
              limit: input.limit ?? 10,
            },
          },
          signal,
        }),
      ),
    queryKey: [
      "teamhub",
      "local-benchmarks",
      "leaderboard",
      input.axis,
      input.hardwareClass ?? "all",
      input.modelId ?? "",
      input.limit ?? 10,
    ] as const,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
}

export interface BenchmarkRecommendationsQueryInput {
  readonly gpuModel?: string;
  readonly memoryGb?: number;
  readonly hardwareClass?: BenchmarkHardwareClass;
  readonly modelId?: string;
  readonly decodeTokS?: number;
  readonly toksPerWatt?: number;
  readonly stabilityScore?: number;
  readonly agentCompositeScore?: number;
}

export function benchmarkRecommendationsQueryOptions(
  client: TeamHubClient,
  input: BenchmarkRecommendationsQueryInput,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localBenchmarkRecommendationsPath, {
          params: {
            query: {
              ...(input.gpuModel ? { gpu_model: input.gpuModel } : {}),
              ...(input.memoryGb && input.memoryGb > 0
                ? { memory_gb: input.memoryGb }
                : {}),
              ...(input.hardwareClass
                ? { hardware_class: input.hardwareClass }
                : {}),
              ...(input.modelId ? { model_id: input.modelId } : {}),
              ...(input.decodeTokS != null
                ? { decode_tok_s: input.decodeTokS }
                : {}),
              ...(input.toksPerWatt != null
                ? { tok_s_per_watt: input.toksPerWatt }
                : {}),
              ...(input.stabilityScore != null
                ? { stability_score: input.stabilityScore }
                : {}),
              ...(input.agentCompositeScore != null
                ? { agent_composite_score: input.agentCompositeScore }
                : {}),
            },
          },
          signal,
        }),
      ),
    queryKey: [
      "teamhub",
      "local-benchmarks",
      "recommendations",
      input.gpuModel ?? "",
      input.memoryGb ?? 0,
      input.hardwareClass ?? "",
      input.modelId ?? "",
      input.decodeTokS ?? null,
      input.toksPerWatt ?? null,
      input.stabilityScore ?? null,
      input.agentCompositeScore ?? null,
    ] as const,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
}

export type SystemTelemetryStreamStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "paused"
  | "offline";

export interface SystemTelemetryStreamState {
  readonly view: SystemTelemetryView | null;
  readonly status: SystemTelemetryStreamStatus;
  readonly error: string | null;
}

export interface UseSystemTelemetryStreamOptions {
  readonly tenantId: string;
  readonly computerId: string;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly retryToken: number;
  readonly baseUrl?: string;
  readonly pageActivity?: PageActivity;
  readonly eventSourceFactory?: EventSourceFactory;
}

function parseTelemetryEvent(data: string): SystemTelemetryView | null {
  try {
    const parsed: unknown = JSON.parse(data);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "computer_id" in parsed &&
      "online" in parsed &&
      "supported" in parsed
    ) {
      return parsed as SystemTelemetryView;
    }
    return null;
  } catch {
    return null;
  }
}

function synthesizeHistorySample(
  snap: SystemTelemetrySnapshot,
): SystemTelemetryHistorySample {
  const parsedTs = Date.parse(snap.observed_at);
  const tsMs =
    Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();
  const totalBytes = snap.hardware.memory.total_bytes;
  const memPct =
    totalBytes > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round((snap.hardware.memory.used_bytes / totalBytes) * 1000) /
              10,
          ),
        )
      : 0;
  return {
    timestamp_ms: tsMs,
    decode_tok_s: snap.inference.decode_tok_s,
    prefill_tok_s: snap.inference.prefill_tok_s,
    ttft_ms: snap.inference.ttft_live_ms ?? null,
    memory_used_pct: memPct,
    swap_used_bytes: snap.hardware.memory.swap_used_bytes ?? null,
    gpu_util_pct: snap.hardware.gpu.util_pct ?? null,
    system_power_w:
      snap.hardware.power.package_w ?? snap.hardware.power.gpu_w ?? null,
    gpu_temp_c:
      snap.hardware.thermal.gpu_temp_c ??
      snap.hardware.thermal.soc_temp_c ??
      null,
    active_slots: snap.inference.active_slots,
  };
}

/**
 * Merges an incoming SSE telemetry frame (which may carry `history_delta: true`
 * and `events_delta: true`) into the client's accumulated 5-min history window
 * and 64-entry incident event ring.
 */
export function mergeTelemetryViewDelta(
  previous: SystemTelemetryView | null,
  incoming: SystemTelemetryView,
): SystemTelemetryView {
  const prevTel = previous?.telemetry;
  const nextTel = incoming.telemetry;
  if (!nextTel) {
    return incoming;
  }

  let mergedHistory: SystemTelemetryHistorySample[];
  if (Array.isArray(nextTel.history)) {
    if (nextTel.history_delta && prevTel?.history?.length) {
      const byTs = new Map<number, SystemTelemetryHistorySample>();
      for (const sample of prevTel.history) {
        byTs.set(sample.timestamp_ms, sample);
      }
      for (const sample of nextTel.history) {
        byTs.set(sample.timestamp_ms, sample);
      }
      mergedHistory = [...byTs.values()]
        .sort((a, b) => a.timestamp_ms - b.timestamp_ms)
        .slice(-MAX_HISTORY_SAMPLES);
    } else {
      mergedHistory = nextTel.history.slice(-MAX_HISTORY_SAMPLES);
    }
  } else {
    // Graceful client-side rolling fallback for older Daemons without history[].
    const prior = prevTel?.history ?? [];
    const synthetic = synthesizeHistorySample(nextTel);
    const last = prior[prior.length - 1];
    mergedHistory =
      last && last.timestamp_ms === synthetic.timestamp_ms
        ? prior
        : [...prior, synthetic].slice(-MAX_HISTORY_SAMPLES);
  }

  let mergedEvents: SystemTelemetryEvent[];
  if (Array.isArray(nextTel.events)) {
    if (nextTel.events_delta && prevTel?.events?.length) {
      const seen = new Set(prevTel.events.map((ev) => ev.id));
      const appended = nextTel.events.filter((ev) => !seen.has(ev.id));
      mergedEvents = [...prevTel.events, ...appended].slice(
        -MAX_INCIDENT_EVENTS,
      );
    } else {
      mergedEvents = nextTel.events.slice(-MAX_INCIDENT_EVENTS);
    }
  } else {
    mergedEvents = prevTel?.events ?? [];
  }

  return {
    ...incoming,
    telemetry: {
      ...nextTel,
      history: mergedHistory,
      history_delta: false,
      events: mergedEvents,
      events_delta: false,
    },
  };
}

/**
 * Streams live SystemTelemetryView snapshots over TeamHub SSE.
 * Depends strictly on resource identity and stream lifecycle flags so
 * unrelated UI rerenders never recreate the EventSource connection.
 */
export function useSystemTelemetryStream({
  baseUrl,
  computerId,
  enabled,
  eventSourceFactory,
  pageActivity,
  paused,
  retryToken,
  tenantId,
}: UseSystemTelemetryStreamOptions): SystemTelemetryStreamState {
  const [streamRecord, setStreamRecord] = useState<{
    readonly targetKey: string;
    readonly view: SystemTelemetryView | null;
    readonly status: SystemTelemetryStreamStatus;
    readonly error: string | null;
  }>({
    targetKey: `${tenantId}:${computerId}`,
    view: null,
    status: paused ? "paused" : "connecting",
    error: null,
  });

  const targetKey = `${tenantId}:${computerId}`;

  useEffect(() => {
    if (!enabled || paused) {
      return;
    }

    const resolvedBase = resolveTeamHubBaseUrl(baseUrl);
    const url = teamHubUrl(resolvedBase, systemTelemetryStreamPath, {
      path: { computerId, tenantId },
    });

    const close = openEventStream(
      {
        eventSourceFactory,
        pageActivity,
        reconnectDelayMs: 1_500,
        maximumReconnectDelayMs: 15_000,
      },
      {
        closedMessage: "System telemetry stream disconnected.",
        events: {
          telemetry(data, connection) {
            const view = parseTelemetryEvent(data);
            if (!view) return;
            connection.resetBackoff();
            setStreamRecord((current) => ({
              targetKey,
              view: mergeTelemetryViewDelta(
                current.targetKey === targetKey ? current.view : null,
                view,
              ),
              status: view.online ? "live" : "offline",
              error: null,
            }));
          },
        },
        onError(error) {
          setStreamRecord((current) => ({
            targetKey,
            view: current.targetKey === targetKey ? current.view : null,
            status: "reconnecting",
            error: error.message,
          }));
        },
        onOpen() {
          setStreamRecord((current) => ({
            targetKey,
            view: current.targetKey === targetKey ? current.view : null,
            status:
              current.targetKey === targetKey && current.view
                ? current.view.online
                  ? "live"
                  : "offline"
                : "connecting",
            error: null,
          }));
        },
        onSessionExpired: reportTeamHubAuthenticationRequired,
        onWaiting(state) {
          setStreamRecord((current) => ({
            targetKey,
            view: current.targetKey === targetKey ? current.view : null,
            status: state === "offline" ? "offline" : "reconnecting",
            error: current.targetKey === targetKey ? current.error : null,
          }));
        },
        prepare() {
          return url;
        },
      },
    );

    return () => {
      close();
    };
  }, [
    baseUrl,
    computerId,
    enabled,
    eventSourceFactory,
    pageActivity,
    paused,
    retryToken,
    targetKey,
    tenantId,
  ]);

  if (streamRecord.targetKey !== targetKey) {
    return {
      view: null,
      status: paused ? "paused" : enabled ? "connecting" : "offline",
      error: null,
    };
  }

  return {
    view: streamRecord.view,
    status: paused ? "paused" : enabled ? streamRecord.status : "offline",
    error: paused ? null : streamRecord.error,
  };
}
