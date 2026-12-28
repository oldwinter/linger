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

import { finiteNumber } from "./system-monitor-format";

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
      ).then(normalizeSystemTelemetryView),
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requiredFinite(value: unknown, fallback = 0): number {
  return finiteNumber(value) ?? fallback;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function requiredString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeMemory(raw: unknown): SystemTelemetryMemory {
  const mem = asRecord(raw);
  const pressure = mem?.memory_pressure;
  const pinnedSource = mem?.pinned_retrieval_source;
  return {
    total_bytes: requiredFinite(mem?.total_bytes, 0),
    used_bytes: requiredFinite(mem?.used_bytes, 0),
    recommended_working_set_bytes: finiteNumber(
      mem?.recommended_working_set_bytes,
    ),
    model_weights_bytes: requiredFinite(mem?.model_weights_bytes, 0),
    kv_cache_bytes: requiredFinite(mem?.kv_cache_bytes, 0),
    compute_buffer_bytes: requiredFinite(mem?.compute_buffer_bytes, 0),
    pinned_retrieval_bytes: finiteNumber(mem?.pinned_retrieval_bytes),
    pinned_retrieval_source:
      pinnedSource === "measured" ||
      pinnedSource === "estimated" ||
      pinnedSource === "unavailable"
        ? pinnedSource
        : null,
    multimodal_bytes: finiteNumber(mem?.multimodal_bytes),
    voice_bytes: finiteNumber(mem?.voice_bytes),
    os_wired_bytes: finiteNumber(mem?.os_wired_bytes),
    active_apps_bytes: requiredFinite(mem?.active_apps_bytes, 0),
    compressed_bytes: finiteNumber(mem?.compressed_bytes),
    free_headroom_bytes: requiredFinite(mem?.free_headroom_bytes, 0),
    vram_total_bytes: finiteNumber(mem?.vram_total_bytes),
    vram_used_bytes: finiteNumber(mem?.vram_used_bytes),
    vram_free_bytes: finiteNumber(mem?.vram_free_bytes),
    system_ram_total_bytes: requiredFinite(mem?.system_ram_total_bytes, 0),
    system_ram_used_bytes: requiredFinite(mem?.system_ram_used_bytes, 0),
    system_ram_available_bytes: requiredFinite(
      mem?.system_ram_available_bytes,
      0,
    ),
    memory_pressure:
      pressure === "normal" || pressure === "warning" || pressure === "critical"
        ? pressure
        : null,
    swap_used_bytes: finiteNumber(mem?.swap_used_bytes),
    swap_total_bytes: finiteNumber(mem?.swap_total_bytes),
    swap_io_mb_s: finiteNumber(mem?.swap_io_mb_s),
  };
}

function normalizeBandwidth(
  raw: unknown,
): SystemTelemetryHardware["bandwidth"] {
  const bw = asRecord(raw);
  const source = bw?.source;
  return {
    effective_decode_gb_s: finiteNumber(bw?.effective_decode_gb_s),
    theoretical_gb_s: finiteNumber(bw?.theoretical_gb_s),
    utilization_pct: finiteNumber(bw?.utilization_pct),
    source:
      source === "estimated" || source === "spec" || source === "unavailable"
        ? source
        : "unavailable",
  };
}

function normalizeDisk(raw: unknown): SystemTelemetryHardware["disk"] {
  const disk = asRecord(raw);
  return {
    total_bytes: finiteNumber(disk?.total_bytes),
    free_bytes: finiteNumber(disk?.free_bytes),
    model_cache_bytes: finiteNumber(disk?.model_cache_bytes),
    read_mb_s: finiteNumber(disk?.read_mb_s),
    write_mb_s: finiteNumber(disk?.write_mb_s),
  };
}

function normalizeCpu(raw: unknown): SystemTelemetryHardware["cpu"] {
  const cpu = asRecord(raw);
  const rawLoadAvg = cpu?.load_avg;
  const loadAvg = Array.isArray(rawLoadAvg)
    ? rawLoadAvg.filter(
        (v): v is number => typeof v === "number" && Number.isFinite(v),
      )
    : undefined;
  const rawClusters = cpu?.clusters;
  const clusters: SystemTelemetryCpuCluster[] = Array.isArray(rawClusters)
    ? rawClusters
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null)
        .map((cluster, index) => {
          const kind = cluster.kind;
          return {
            id: requiredString(cluster.id, `cluster-${index}`),
            name: requiredString(cluster.name, ""),
            kind:
              kind === "super" ||
              kind === "performance" ||
              kind === "efficiency" ||
              kind === "generic"
                ? kind
                : "generic",
            cores: requiredFinite(cluster.cores, 0),
            load_pct: finiteNumber(cluster.load_pct),
            freq_ghz: finiteNumber(cluster.freq_ghz),
          };
        })
    : [];
  return {
    total_cores: requiredFinite(cpu?.total_cores, 0),
    logical_threads: finiteNumber(cpu?.logical_threads),
    load_pct: finiteNumber(cpu?.load_pct),
    ...(loadAvg ? { load_avg: loadAvg } : {}),
    clusters,
  };
}

function normalizeGpu(raw: unknown): SystemTelemetryHardware["gpu"] {
  const gpu = asRecord(raw);
  return {
    util_pct: finiteNumber(gpu?.util_pct),
    renderer_pct: finiteNumber(gpu?.renderer_pct),
    tiler_pct: finiteNumber(gpu?.tiler_pct),
    alloc_system_bytes: finiteNumber(gpu?.alloc_system_bytes),
    in_use_system_bytes: finiteNumber(gpu?.in_use_system_bytes),
    freq_mhz: finiteNumber(gpu?.freq_mhz),
    max_freq_mhz: finiteNumber(gpu?.max_freq_mhz),
    ane_util_pct: finiteNumber(gpu?.ane_util_pct),
  };
}

function normalizePower(raw: unknown): SystemTelemetryHardware["power"] {
  const power = asRecord(raw);
  return {
    package_w: finiteNumber(power?.package_w),
    limit_w: finiteNumber(power?.limit_w),
    cpu_w: finiteNumber(power?.cpu_w),
    gpu_w: finiteNumber(power?.gpu_w),
    ane_w: finiteNumber(power?.ane_w),
  };
}

function normalizeThermal(raw: unknown): SystemTelemetryThermal {
  const thermal = asRecord(raw);
  const state = thermal?.state;
  return {
    soc_temp_c: finiteNumber(thermal?.soc_temp_c),
    gpu_temp_c: finiteNumber(thermal?.gpu_temp_c),
    throttle_temp_c: finiteNumber(thermal?.throttle_temp_c),
    state:
      state === "nominal" ||
      state === "fair" ||
      state === "serious" ||
      state === "critical"
        ? state
        : null,
    throttling: thermal?.throttling === true,
    cpu_speed_limit_pct: finiteNumber(thermal?.cpu_speed_limit_pct),
    throttle_reason: optionalString(thermal?.throttle_reason),
    fan_rpm: finiteNumber(thermal?.fan_rpm),
    fan_max_rpm: finiteNumber(thermal?.fan_max_rpm),
    fan_pct: finiteNumber(thermal?.fan_pct),
  };
}

function normalizeHardware(raw: unknown): SystemTelemetryHardware {
  const hw = asRecord(raw);
  const archKind = hw?.architecture;
  const platform = hw?.platform;
  const cpuArch = hw?.arch;
  return {
    architecture:
      archKind === "uma" || archKind === "discrete" || archKind === "host"
        ? archKind
        : "host",
    platform:
      platform === "darwin" || platform === "linux" || platform === "windows"
        ? platform
        : "linux",
    arch: cpuArch === "arm64" || cpuArch === "x86_64" ? cpuArch : "x86_64",
    hostname: requiredString(hw?.hostname, ""),
    chip_name: requiredString(hw?.chip_name, ""),
    os_label: requiredString(hw?.os_label, ""),
    gpu_name: optionalString(hw?.gpu_name),
    gpu_core_count: finiteNumber(hw?.gpu_core_count),
    ane_cores: finiteNumber(hw?.ane_cores),
    memory: normalizeMemory(hw?.memory),
    bandwidth: normalizeBandwidth(hw?.bandwidth),
    disk: normalizeDisk(hw?.disk),
    cpu: normalizeCpu(hw?.cpu),
    gpu: normalizeGpu(hw?.gpu),
    power: normalizePower(hw?.power),
    thermal: normalizeThermal(hw?.thermal),
  };
}

function normalizeBottleneck(raw: unknown): SystemTelemetryBottleneck {
  const bn = asRecord(raw);
  const sev = bn?.severity;
  return {
    kind: (typeof bn?.kind === "string" && bn.kind
      ? bn.kind
      : "idle") as SystemTelemetryBottleneck["kind"],
    severity:
      sev === "healthy" ||
      sev === "info" ||
      sev === "warning" ||
      sev === "critical"
        ? sev
        : "healthy",
    dominant_factor_pct: finiteNumber(bn?.dominant_factor_pct),
    reason_code: requiredString(bn?.reason_code, "idle"),
  };
}

function normalizeInference(raw: unknown): SystemTelemetryInference {
  const inf = asRecord(raw);
  const loadedModels = Array.isArray(inf?.loaded_models)
    ? inf.loaded_models.filter((item): item is SystemTelemetryLoadedModel =>
        Boolean(item && typeof item === "object"),
      )
    : [];
  const slots = Array.isArray(inf?.slots)
    ? inf.slots.filter((item): item is SystemTelemetrySlot =>
        Boolean(item && typeof item === "object"),
      )
    : [];
  const requests = Array.isArray(inf?.requests)
    ? inf.requests.filter((item): item is SystemTelemetryRequest =>
        Boolean(item && typeof item === "object"),
      )
    : [];
  return {
    ttft_live_ms: finiteNumber(inf?.ttft_live_ms),
    ttft_p50_ms: finiteNumber(inf?.ttft_p50_ms),
    ttft_p95_ms: finiteNumber(inf?.ttft_p95_ms),
    prefill_tok_s: requiredFinite(inf?.prefill_tok_s, 0),
    decode_tok_s: requiredFinite(inf?.decode_tok_s, 0),
    theoretical_decode_ceiling_tok_s: finiteNumber(
      inf?.theoretical_decode_ceiling_tok_s,
    ),
    bandwidth_efficiency_pct: finiteNumber(inf?.bandwidth_efficiency_pct),
    active_requests_count: requiredFinite(inf?.active_requests_count, 0),
    queued_requests_count: requiredFinite(inf?.queued_requests_count, 0),
    requests_deferred: finiteNumber(inf?.requests_deferred),
    active_slots: requiredFinite(inf?.active_slots, 0),
    total_slots: requiredFinite(inf?.total_slots, 0),
    kv_cache_used_pct: finiteNumber(inf?.kv_cache_used_pct),
    kv_cache_usage_ratio: finiteNumber(inf?.kv_cache_usage_ratio),
    kv_cache_tokens_used: requiredFinite(inf?.kv_cache_tokens_used, 0),
    kv_cache_tokens_capacity: requiredFinite(inf?.kv_cache_tokens_capacity, 0),
    prefix_cache_hit_rate_pct: finiteNumber(inf?.prefix_cache_hit_rate_pct),
    total_tokens_session: requiredFinite(inf?.total_tokens_session, 0),
    loaded_models: loadedModels,
    slots,
    requests,
    bottleneck: normalizeBottleneck(inf?.bottleneck),
  };
}

/**
 * Normalizes a partial or null-nested system telemetry snapshot at the API/SSE
 * boundary so missing hardware sensors or warmup frames never crash the UI.
 */
export function normalizeSystemTelemetrySnapshot(
  raw: unknown,
): SystemTelemetrySnapshot {
  const snap = asRecord(raw);
  const history = Array.isArray(snap?.history)
    ? snap.history.filter((item): item is SystemTelemetryHistorySample =>
        Boolean(item && typeof item === "object"),
      )
    : undefined;
  const events = Array.isArray(snap?.events)
    ? snap.events.filter((item): item is SystemTelemetryEvent =>
        Boolean(item && typeof item === "object"),
      )
    : undefined;
  return {
    observed_at: requiredString(snap?.observed_at, ""),
    sample_interval_ms: finiteNumber(snap?.sample_interval_ms),
    hardware: normalizeHardware(snap?.hardware),
    inference: normalizeInference(snap?.inference),
    ...(history !== undefined ? { history } : {}),
    ...(typeof snap?.history_delta === "boolean"
      ? { history_delta: snap.history_delta }
      : {}),
    ...(events !== undefined ? { events } : {}),
    ...(typeof snap?.events_delta === "boolean"
      ? { events_delta: snap.events_delta }
      : {}),
  };
}

export function normalizeSystemTelemetryView(
  view: SystemTelemetryView,
): SystemTelemetryView {
  if (!view || typeof view !== "object") {
    return view;
  }
  const rawTelemetry = view.telemetry;
  if (!rawTelemetry || typeof rawTelemetry !== "object") {
    return {
      ...view,
      telemetry: null,
    };
  }
  return {
    ...view,
    telemetry: normalizeSystemTelemetrySnapshot(rawTelemetry),
  };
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
      return normalizeSystemTelemetryView(parsed as SystemTelemetryView);
    }
    return null;
  } catch {
    return null;
  }
}

function synthesizeHistorySample(
  snap: SystemTelemetrySnapshot,
): SystemTelemetryHistorySample {
  const parsedTs = Date.parse(snap?.observed_at ?? "");
  const tsMs =
    Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();
  const hardware = snap?.hardware;
  const memory = hardware?.memory;
  const inference = snap?.inference;
  const totalBytes = finiteNumber(memory?.total_bytes) ?? 0;
  const usedBytes = finiteNumber(memory?.used_bytes) ?? 0;
  const memPct =
    totalBytes > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((usedBytes / totalBytes) * 1000) / 10),
        )
      : 0;
  return {
    timestamp_ms: tsMs,
    decode_tok_s: finiteNumber(inference?.decode_tok_s) ?? 0,
    prefill_tok_s: finiteNumber(inference?.prefill_tok_s) ?? 0,
    ttft_ms: finiteNumber(inference?.ttft_live_ms),
    memory_used_pct: memPct,
    swap_used_bytes: finiteNumber(memory?.swap_used_bytes),
    gpu_util_pct: finiteNumber(hardware?.gpu?.util_pct),
    system_power_w:
      finiteNumber(hardware?.power?.package_w) ??
      finiteNumber(hardware?.power?.gpu_w),
    gpu_temp_c:
      finiteNumber(hardware?.thermal?.gpu_temp_c) ??
      finiteNumber(hardware?.thermal?.soc_temp_c),
    active_slots: finiteNumber(inference?.active_slots) ?? 0,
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
  const normalizedIncoming = normalizeSystemTelemetryView(incoming);
  const prevTel = previous?.telemetry;
  const nextTel = normalizedIncoming.telemetry;
  if (!nextTel) {
    return normalizedIncoming;
  }

  let mergedHistory: SystemTelemetryHistorySample[];
  if (Array.isArray(nextTel.history)) {
    if (nextTel.history_delta && prevTel?.history?.length) {
      const byTs = new Map<number, SystemTelemetryHistorySample>();
      for (const sample of prevTel.history) {
        if (sample && typeof sample === "object") {
          byTs.set(sample.timestamp_ms, sample);
        }
      }
      for (const sample of nextTel.history) {
        if (sample && typeof sample === "object") {
          byTs.set(sample.timestamp_ms, sample);
        }
      }
      mergedHistory = [...byTs.values()]
        .sort((a, b) => a.timestamp_ms - b.timestamp_ms)
        .slice(-MAX_HISTORY_SAMPLES);
    } else {
      mergedHistory = nextTel.history.slice(-MAX_HISTORY_SAMPLES);
    }
  } else {
    // Graceful client-side rolling fallback for older Daemons without history[].
    const prior = Array.isArray(prevTel?.history)
      ? prevTel.history.filter(
          (sample): sample is SystemTelemetryHistorySample =>
            Boolean(sample && typeof sample === "object"),
        )
      : [];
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
    mergedEvents = Array.isArray(prevTel?.events)
      ? prevTel.events.filter((ev): ev is SystemTelemetryEvent =>
          Boolean(ev && typeof ev === "object"),
        )
      : [];
  }

  return {
    ...normalizedIncoming,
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
