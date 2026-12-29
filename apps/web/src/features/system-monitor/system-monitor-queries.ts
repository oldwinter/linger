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

import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  asString,
} from "./system-monitor-format";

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

function requiredFinite(value: unknown, fallback = 0): number {
  return asFiniteNumber(value) ?? fallback;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function requiredString(value: unknown, fallback = ""): string {
  return asString(value, fallback);
}

function normalizeMemory(raw: unknown): SystemTelemetryMemory {
  const mem = asRecord(raw);
  const pressure = mem?.memory_pressure;
  const pinnedSource = mem?.pinned_retrieval_source;
  return {
    total_bytes: requiredFinite(mem?.total_bytes, 0),
    used_bytes: requiredFinite(mem?.used_bytes, 0),
    recommended_working_set_bytes: asFiniteNumber(
      mem?.recommended_working_set_bytes,
    ),
    model_weights_bytes: requiredFinite(mem?.model_weights_bytes, 0),
    kv_cache_bytes: requiredFinite(mem?.kv_cache_bytes, 0),
    compute_buffer_bytes: requiredFinite(mem?.compute_buffer_bytes, 0),
    pinned_retrieval_bytes: asFiniteNumber(mem?.pinned_retrieval_bytes),
    pinned_retrieval_source:
      pinnedSource === "measured" ||
      pinnedSource === "estimated" ||
      pinnedSource === "unavailable"
        ? pinnedSource
        : null,
    multimodal_bytes: asFiniteNumber(mem?.multimodal_bytes),
    voice_bytes: asFiniteNumber(mem?.voice_bytes),
    os_wired_bytes: asFiniteNumber(mem?.os_wired_bytes),
    active_apps_bytes: requiredFinite(mem?.active_apps_bytes, 0),
    compressed_bytes: asFiniteNumber(mem?.compressed_bytes),
    free_headroom_bytes: requiredFinite(mem?.free_headroom_bytes, 0),
    vram_total_bytes: asFiniteNumber(mem?.vram_total_bytes),
    vram_used_bytes: asFiniteNumber(mem?.vram_used_bytes),
    vram_free_bytes: asFiniteNumber(mem?.vram_free_bytes),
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
    swap_used_bytes: asFiniteNumber(mem?.swap_used_bytes),
    swap_total_bytes: asFiniteNumber(mem?.swap_total_bytes),
    swap_io_mb_s: asFiniteNumber(mem?.swap_io_mb_s),
  };
}

function normalizeBandwidth(
  raw: unknown,
): SystemTelemetryHardware["bandwidth"] {
  const bw = asRecord(raw);
  const source = bw?.source;
  return {
    effective_decode_gb_s: asFiniteNumber(bw?.effective_decode_gb_s),
    theoretical_gb_s: asFiniteNumber(bw?.theoretical_gb_s),
    utilization_pct: asFiniteNumber(bw?.utilization_pct),
    source:
      source === "estimated" || source === "spec" || source === "unavailable"
        ? source
        : "unavailable",
  };
}

function normalizeDisk(raw: unknown): SystemTelemetryHardware["disk"] {
  const disk = asRecord(raw);
  return {
    total_bytes: asFiniteNumber(disk?.total_bytes),
    free_bytes: asFiniteNumber(disk?.free_bytes),
    model_cache_bytes: asFiniteNumber(disk?.model_cache_bytes),
    read_mb_s: asFiniteNumber(disk?.read_mb_s),
    write_mb_s: asFiniteNumber(disk?.write_mb_s),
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
            id: asNonEmptyString(cluster.id) ?? `cluster-${index}`,
            name: requiredString(cluster.name, ""),
            kind:
              kind === "super" ||
              kind === "performance" ||
              kind === "efficiency" ||
              kind === "generic"
                ? kind
                : "generic",
            cores: requiredFinite(cluster.cores, 0),
            load_pct: asFiniteNumber(cluster.load_pct),
            freq_ghz: asFiniteNumber(cluster.freq_ghz),
          };
        })
    : [];
  return {
    total_cores: requiredFinite(cpu?.total_cores, 0),
    logical_threads: asFiniteNumber(cpu?.logical_threads),
    load_pct: asFiniteNumber(cpu?.load_pct),
    ...(loadAvg ? { load_avg: loadAvg } : {}),
    clusters,
  };
}

function normalizeGpu(raw: unknown): SystemTelemetryHardware["gpu"] {
  const gpu = asRecord(raw);
  return {
    util_pct: asFiniteNumber(gpu?.util_pct),
    renderer_pct: asFiniteNumber(gpu?.renderer_pct),
    tiler_pct: asFiniteNumber(gpu?.tiler_pct),
    alloc_system_bytes: asFiniteNumber(gpu?.alloc_system_bytes),
    in_use_system_bytes: asFiniteNumber(gpu?.in_use_system_bytes),
    freq_mhz: asFiniteNumber(gpu?.freq_mhz),
    max_freq_mhz: asFiniteNumber(gpu?.max_freq_mhz),
    ane_util_pct: asFiniteNumber(gpu?.ane_util_pct),
  };
}

function normalizePower(raw: unknown): SystemTelemetryHardware["power"] {
  const power = asRecord(raw);
  return {
    package_w: asFiniteNumber(power?.package_w),
    limit_w: asFiniteNumber(power?.limit_w),
    cpu_w: asFiniteNumber(power?.cpu_w),
    gpu_w: asFiniteNumber(power?.gpu_w),
    ane_w: asFiniteNumber(power?.ane_w),
  };
}

function normalizeThermal(raw: unknown): SystemTelemetryThermal {
  const thermal = asRecord(raw);
  const state = thermal?.state;
  return {
    soc_temp_c: asFiniteNumber(thermal?.soc_temp_c),
    gpu_temp_c: asFiniteNumber(thermal?.gpu_temp_c),
    throttle_temp_c: asFiniteNumber(thermal?.throttle_temp_c),
    state:
      state === "nominal" ||
      state === "fair" ||
      state === "serious" ||
      state === "critical"
        ? state
        : null,
    throttling: thermal?.throttling === true,
    cpu_speed_limit_pct: asFiniteNumber(thermal?.cpu_speed_limit_pct),
    throttle_reason: optionalString(thermal?.throttle_reason),
    fan_rpm: asFiniteNumber(thermal?.fan_rpm),
    fan_max_rpm: asFiniteNumber(thermal?.fan_max_rpm),
    fan_pct: asFiniteNumber(thermal?.fan_pct),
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
    gpu_core_count: asFiniteNumber(hw?.gpu_core_count),
    ane_cores: asFiniteNumber(hw?.ane_cores),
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
    kind: (asNonEmptyString(bn?.kind) ??
      "idle") as SystemTelemetryBottleneck["kind"],
    severity:
      sev === "healthy" ||
      sev === "info" ||
      sev === "warning" ||
      sev === "critical"
        ? sev
        : "healthy",
    dominant_factor_pct: asFiniteNumber(bn?.dominant_factor_pct),
    reason_code: requiredString(bn?.reason_code, "idle"),
  };
}

function normalizeLoadedModel(raw: unknown): SystemTelemetryLoadedModel | null {
  const model = asRecord(raw);
  if (!model) {
    return null;
  }
  const status = model.status;
  return {
    id: requiredString(model.id, ""),
    name: requiredString(model.name, ""),
    engine: requiredString(
      model.engine,
      "",
    ) as SystemTelemetryLoadedModel["engine"],
    quant: requiredString(model.quant, ""),
    vram_bytes: requiredFinite(model.vram_bytes, 0),
    kv_bytes: asFiniteNumber(model.kv_bytes),
    ram_bytes: asFiniteNumber(model.ram_bytes),
    context_window: requiredFinite(model.context_window, 0),
    slots: requiredFinite(model.slots, 0),
    active_slots: requiredFinite(model.active_slots, 0),
    keep_alive_remaining_sec: asFiniteNumber(model.keep_alive_remaining_sec),
    status:
      status === "serving" ||
      status === "prefilling" ||
      status === "decoding" ||
      status === "idle"
        ? status
        : "idle",
    warm_decode_tok_s: asFiniteNumber(model.warm_decode_tok_s),
    warm_prefill_tok_s: asFiniteNumber(model.warm_prefill_tok_s),
    trained_context_tokens: asFiniteNumber(model.trained_context_tokens),
    kv_cache_usage_ratio: asFiniteNumber(model.kv_cache_usage_ratio),
    requests_deferred: asFiniteNumber(model.requests_deferred),
    hot_cache_used_bytes: asFiniteNumber(model.hot_cache_used_bytes),
    hot_cache_max_bytes: asFiniteNumber(model.hot_cache_max_bytes),
    paged_ssd_cache_used_bytes: asFiniteNumber(
      model.paged_ssd_cache_used_bytes,
    ),
    paged_ssd_cache_max_bytes: asFiniteNumber(model.paged_ssd_cache_max_bytes),
    cache_efficiency: asFiniteNumber(model.cache_efficiency),
    avg_prefill_tps: asFiniteNumber(model.avg_prefill_tps),
    avg_generation_tps: asFiniteNumber(model.avg_generation_tps),
    ane_prefill_available: optionalBoolean(model.ane_prefill_available),
    native_kernel_active: optionalBoolean(model.native_kernel_active),
    custom_kernels_available: asFiniteNumber(model.custom_kernels_available),
    custom_kernels_total: asFiniteNumber(model.custom_kernels_total),
    waiting_requests: asFiniteNumber(model.waiting_requests),
    prefilling_requests: asFiniteNumber(model.prefilling_requests),
    generating_requests: asFiniteNumber(model.generating_requests),
    preflight_rejections: asFiniteNumber(model.preflight_rejections),
    oldest_active_seconds: asFiniteNumber(model.oldest_active_seconds),
    stalled: optionalBoolean(model.stalled),
    memory_guard_mode: optionalString(model.memory_guard_mode),
    memory_guard_gb: asFiniteNumber(model.memory_guard_gb),
    memory_pressure_level: optionalString(model.memory_pressure_level),
  };
}

function normalizeSlot(
  raw: unknown,
  index: number,
): SystemTelemetrySlot | null {
  const slot = asRecord(raw);
  if (!slot) {
    return null;
  }
  return {
    id: requiredFinite(slot.id, index),
    model_id: requiredString(slot.model_id, ""),
    busy: slot.busy === true,
    n_ctx: asFiniteNumber(slot.n_ctx),
    prompt_tokens: asFiniteNumber(slot.prompt_tokens),
    prompt_processed: asFiniteNumber(slot.prompt_processed),
    cached_prompt_tokens: asFiniteNumber(slot.cached_prompt_tokens),
    decoded_tokens: asFiniteNumber(slot.decoded_tokens),
    live_decode_tok_s: asFiniteNumber(slot.live_decode_tok_s),
    client: optionalString(slot.client),
  };
}

function normalizeRequest(
  raw: unknown,
  index: number,
): SystemTelemetryRequest | null {
  const req = asRecord(raw);
  if (!req) {
    return null;
  }
  return {
    id: asNonEmptyString(req.id) ?? `req-${index}`,
    client: requiredString(req.client, ""),
    model_id: requiredString(req.model_id, ""),
    model_name: requiredString(req.model_name, ""),
    stage: requiredString(req.stage, "") as SystemTelemetryRequest["stage"],
    slot_id: asFiniteNumber(req.slot_id),
    prompt_tokens: requiredFinite(req.prompt_tokens, 0),
    prompt_processed: requiredFinite(req.prompt_processed, 0),
    cached_prompt_tokens: requiredFinite(req.cached_prompt_tokens, 0),
    decoded_tokens: requiredFinite(req.decoded_tokens, 0),
    ttft_ms: asFiniteNumber(req.ttft_ms),
    gateway_ms: requiredFinite(req.gateway_ms, 0),
    prefill_ms: requiredFinite(req.prefill_ms, 0),
    decode_ms: requiredFinite(req.decode_ms, 0),
    live_decode_tok_s: asFiniteNumber(req.live_decode_tok_s),
    context_used_pct: asFiniteNumber(req.context_used_pct),
    started_at_ms: requiredFinite(req.started_at_ms, 0),
    completed_at_ms: asFiniteNumber(req.completed_at_ms),
  };
}

function normalizeHistorySample(
  raw: unknown,
): SystemTelemetryHistorySample | null {
  const sample = asRecord(raw);
  if (!sample) {
    return null;
  }
  return {
    timestamp_ms: requiredFinite(sample.timestamp_ms, 0),
    decode_tok_s: requiredFinite(sample.decode_tok_s, 0),
    prefill_tok_s: requiredFinite(sample.prefill_tok_s, 0),
    ttft_ms: asFiniteNumber(sample.ttft_ms),
    memory_used_pct: requiredFinite(sample.memory_used_pct, 0),
    swap_used_bytes: asFiniteNumber(sample.swap_used_bytes),
    gpu_util_pct: asFiniteNumber(sample.gpu_util_pct),
    system_power_w: asFiniteNumber(sample.system_power_w),
    gpu_temp_c: asFiniteNumber(sample.gpu_temp_c),
    active_slots: requiredFinite(sample.active_slots, 0),
  };
}

function normalizeEvent(
  raw: unknown,
  index: number,
): SystemTelemetryEvent | null {
  const ev = asRecord(raw);
  if (!ev) {
    return null;
  }
  const severity = ev.severity;
  return {
    id: asNonEmptyString(ev.id) ?? `event-${index}`,
    timestamp_ms: requiredFinite(ev.timestamp_ms, 0),
    kind: requiredString(ev.kind, "") as SystemTelemetryEvent["kind"],
    severity:
      severity === "info" || severity === "warn" || severity === "error"
        ? severity
        : "info",
    model_id: optionalString(ev.model_id),
    subsystem: requiredString(ev.subsystem, ""),
    summary: requiredString(ev.summary, ""),
    detail: asRecord(ev.detail),
  };
}

function normalizeInference(raw: unknown): SystemTelemetryInference {
  const inf = asRecord(raw);
  const loadedModels: SystemTelemetryLoadedModel[] = Array.isArray(
    inf?.loaded_models,
  )
    ? inf.loaded_models
        .map((item) => normalizeLoadedModel(item))
        .filter((item): item is SystemTelemetryLoadedModel => item !== null)
    : [];
  const slots: SystemTelemetrySlot[] = Array.isArray(inf?.slots)
    ? inf.slots
        .map((item, index) => normalizeSlot(item, index))
        .filter((item): item is SystemTelemetrySlot => item !== null)
    : [];
  const requests: SystemTelemetryRequest[] = Array.isArray(inf?.requests)
    ? inf.requests
        .map((item, index) => normalizeRequest(item, index))
        .filter((item): item is SystemTelemetryRequest => item !== null)
    : [];
  return {
    ttft_live_ms: asFiniteNumber(inf?.ttft_live_ms),
    ttft_p50_ms: asFiniteNumber(inf?.ttft_p50_ms),
    ttft_p95_ms: asFiniteNumber(inf?.ttft_p95_ms),
    prefill_tok_s: requiredFinite(inf?.prefill_tok_s, 0),
    decode_tok_s: requiredFinite(inf?.decode_tok_s, 0),
    theoretical_decode_ceiling_tok_s: asFiniteNumber(
      inf?.theoretical_decode_ceiling_tok_s,
    ),
    bandwidth_efficiency_pct: asFiniteNumber(inf?.bandwidth_efficiency_pct),
    active_requests_count: requiredFinite(inf?.active_requests_count, 0),
    queued_requests_count: requiredFinite(inf?.queued_requests_count, 0),
    requests_deferred: asFiniteNumber(inf?.requests_deferred),
    active_slots: requiredFinite(inf?.active_slots, 0),
    total_slots: requiredFinite(inf?.total_slots, 0),
    kv_cache_used_pct: asFiniteNumber(inf?.kv_cache_used_pct),
    kv_cache_usage_ratio: asFiniteNumber(inf?.kv_cache_usage_ratio),
    kv_cache_tokens_used: requiredFinite(inf?.kv_cache_tokens_used, 0),
    kv_cache_tokens_capacity: requiredFinite(inf?.kv_cache_tokens_capacity, 0),
    prefix_cache_hit_rate_pct: asFiniteNumber(inf?.prefix_cache_hit_rate_pct),
    total_tokens_session: requiredFinite(inf?.total_tokens_session, 0),
    loaded_models: loadedModels,
    slots,
    requests,
    bottleneck: normalizeBottleneck(inf?.bottleneck),
  };
}

/**
 * Normalizes a partial or null-nested system telemetry snapshot at the API/SSE
 * boundary so missing hardware sensors or malformed values never crash the UI.
 */
export function normalizeSystemTelemetrySnapshot(
  raw: unknown,
): SystemTelemetrySnapshot {
  const snap = asRecord(raw);
  const history = Array.isArray(snap?.history)
    ? snap.history
        .map((item) => normalizeHistorySample(item))
        .filter((item): item is SystemTelemetryHistorySample => item !== null)
    : undefined;
  const events = Array.isArray(snap?.events)
    ? snap.events
        .map((item, index) => normalizeEvent(item, index))
        .filter((item): item is SystemTelemetryEvent => item !== null)
    : undefined;
  return {
    observed_at: requiredString(snap?.observed_at, ""),
    sample_interval_ms: asFiniteNumber(snap?.sample_interval_ms),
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
  const rec = asRecord(view);
  if (!rec) {
    return view;
  }
  const rawTelemetry = asRecord(rec.telemetry);
  return {
    computer_id: requiredString(rec.computer_id, ""),
    display_name: requiredString(rec.display_name, ""),
    viewer_is_owner: rec.viewer_is_owner === true,
    online: rec.online === true,
    supported: rec.supported === true,
    telemetry: rawTelemetry
      ? normalizeSystemTelemetrySnapshot(rawTelemetry)
      : null,
  };
}

function parseTelemetryEvent(data: string): SystemTelemetryView | null {
  try {
    const parsed: unknown = JSON.parse(data);
    const rec = asRecord(parsed);
    if (rec && "computer_id" in rec && "online" in rec && "supported" in rec) {
      return normalizeSystemTelemetryView(
        rec as unknown as SystemTelemetryView,
      );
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
  const totalBytes = asFiniteNumber(memory?.total_bytes) ?? 0;
  const usedBytes = asFiniteNumber(memory?.used_bytes) ?? 0;
  const memPct =
    totalBytes > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((usedBytes / totalBytes) * 1000) / 10),
        )
      : 0;
  return {
    timestamp_ms: tsMs,
    decode_tok_s: asFiniteNumber(inference?.decode_tok_s) ?? 0,
    prefill_tok_s: asFiniteNumber(inference?.prefill_tok_s) ?? 0,
    ttft_ms: asFiniteNumber(inference?.ttft_live_ms),
    memory_used_pct: memPct,
    swap_used_bytes: asFiniteNumber(memory?.swap_used_bytes),
    gpu_util_pct: asFiniteNumber(hardware?.gpu?.util_pct),
    system_power_w:
      asFiniteNumber(hardware?.power?.package_w) ??
      asFiniteNumber(hardware?.power?.gpu_w),
    gpu_temp_c:
      asFiniteNumber(hardware?.thermal?.gpu_temp_c) ??
      asFiniteNumber(hardware?.thermal?.soc_temp_c),
    active_slots: asFiniteNumber(inference?.active_slots) ?? 0,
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

  const normalizedPrevHistory = Array.isArray(prevTel?.history)
    ? prevTel.history
        .map((sample) => normalizeHistorySample(sample))
        .filter(
          (sample): sample is SystemTelemetryHistorySample => sample !== null,
        )
    : [];
  const normalizedPrevEvents = Array.isArray(prevTel?.events)
    ? prevTel.events
        .map((ev, index) => normalizeEvent(ev, index))
        .filter((ev): ev is SystemTelemetryEvent => ev !== null)
    : [];

  let mergedHistory: SystemTelemetryHistorySample[];
  if (Array.isArray(nextTel.history)) {
    if (nextTel.history_delta && normalizedPrevHistory.length > 0) {
      const byTs = new Map<number, SystemTelemetryHistorySample>();
      for (const sample of normalizedPrevHistory) {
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
    const synthetic = synthesizeHistorySample(nextTel);
    const last = normalizedPrevHistory[normalizedPrevHistory.length - 1];
    mergedHistory =
      last && last.timestamp_ms === synthetic.timestamp_ms
        ? normalizedPrevHistory
        : [...normalizedPrevHistory, synthetic].slice(-MAX_HISTORY_SAMPLES);
  }

  let mergedEvents: SystemTelemetryEvent[];
  if (Array.isArray(nextTel.events)) {
    if (nextTel.events_delta && normalizedPrevEvents.length > 0) {
      const seen = new Set(normalizedPrevEvents.map((ev) => ev.id));
      const appended = nextTel.events.filter((ev) => !seen.has(ev.id));
      mergedEvents = [...normalizedPrevEvents, ...appended].slice(
        -MAX_INCIDENT_EVENTS,
      );
    } else {
      mergedEvents = nextTel.events.slice(-MAX_INCIDENT_EVENTS);
    }
  } else {
    mergedEvents = normalizedPrevEvents;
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
