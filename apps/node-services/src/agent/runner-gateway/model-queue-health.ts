import {
  managedPiModelSource,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { AdaptiveLimit } from "./adaptive-limit.js";
import type {
  ModelQueueHealth,
  ModelQueueLaneHealth,
} from "../../companion-health.js";

export interface ModelEndpointView {
  readonly computerId: string;
  readonly runtimeType: string;
  readonly model?: string;
}

/** Whether a Pi Runtime model ID belongs to the BYOK model source. */
export function isByokModelId(id: string | undefined): boolean {
  if (!id) return false;
  return (
    id === "localmodels-byok" ||
    id === "localmodels/localmodels-byok" ||
    id.startsWith("localmodels-byok/")
  );
}

export function endpointModelLane(
  endpoint: ModelEndpointView,
): string | undefined {
  if (endpoint.runtimeType !== "pi" || !endpoint.model) return undefined;
  if (isByokModelId(endpoint.model)) return "byok";
  if (managedPiModelSource(endpoint.model) === "local") {
    return `local:${normalizeLocalPiModel(endpoint.model)}`;
  }
  return undefined;
}

export function endpointKey(endpoint: ModelEndpointView): string {
  const lane = endpointModelLane(endpoint);
  return lane
    ? `${endpoint.computerId}\n${endpoint.runtimeType}\n${lane}`
    : `${endpoint.computerId}\n${endpoint.runtimeType}`;
}

export interface ModelQueueEndpointStateView {
  readonly endpoint: ModelEndpointView;
  readonly active: number;
  readonly suspended: number;
  readonly waiting: readonly unknown[];
  readonly places: { readonly nextExpiry: number };
}

export interface ModelQueueGateView {
  readonly cooldownUntil: number;
  readonly halfOpenPending: boolean;
}

export interface ModelQueueHealthInput {
  readonly now: number;
  readonly computerId?: string;
  readonly endpoints: ReadonlyMap<string, ModelQueueEndpointStateView>;
  readonly limits: ReadonlyMap<string, AdaptiveLimit>;
  readonly limitEndpoints: ReadonlyMap<string, ModelEndpointView>;
  readonly gates: ReadonlyMap<string, ModelQueueGateView>;
}

/** Builds a pure read-only health summary of ModelQueue lanes, caps, cooldowns, and quiet windows. */
export function buildModelQueueHealthSummary(
  input: ModelQueueHealthInput,
): ModelQueueHealth {
  const { now, endpoints, limits, limitEndpoints, gates } = input;
  const filterId = input.computerId?.trim() || undefined;
  const keys = new Set<string>([
    ...endpoints.keys(),
    ...limits.keys(),
    ...gates.keys(),
  ]);
  const lanes: ModelQueueLaneHealth[] = [];
  let totalActiveLeases = 0;
  let totalWaiting = 0;

  for (const key of keys) {
    const state = endpoints.get(key);
    const endpoint = state?.endpoint ?? limitEndpoints.get(key);
    if (!endpoint) continue;
    if (filterId && endpoint.computerId !== filterId) continue;

    const limit = limits.get(key);
    const gate = gates.get(key);
    const activeLeases = state?.active ?? 0;
    const suspendedLeases = state?.suspended ?? 0;
    const queueDepth = state?.waiting.length ?? 0;
    const concurrencyLimit = limit?.value ?? 0;
    const concurrencyMax = limit?.range.max ?? concurrencyLimit;
    const probingConcurrency = limit?.probing ?? null;

    const gateCooldownMs =
      gate && gate.cooldownUntil > now
        ? Math.max(0, Math.round(gate.cooldownUntil - now))
        : 0;
    const limitCooldownMs = limit ? limit.cooldownRemainingMs(now) : 0;
    const cooldownRemainingMs = Math.max(gateCooldownMs, limitCooldownMs);
    const overloadCooldownActive =
      cooldownRemainingMs > 0 || Boolean(gate?.halfOpenPending);

    const nextExpiry = state?.places.nextExpiry ?? Infinity;
    const quietRemainingMs =
      Number.isFinite(nextExpiry) && nextExpiry > now
        ? Math.max(0, Math.round(nextExpiry - now))
        : 0;
    const quietWindowActive = quietRemainingMs > 0;

    totalActiveLeases += activeLeases;
    totalWaiting += queueDepth;

    lanes.push({
      computer_id: endpoint.computerId,
      runtime_type: endpoint.runtimeType,
      ...(endpoint.model ? { model: endpoint.model } : {}),
      active_leases: activeLeases,
      suspended_leases: suspendedLeases,
      queue_depth: queueDepth,
      concurrency_limit: concurrencyLimit,
      concurrency_max: concurrencyMax,
      probing_concurrency: probingConcurrency,
      overload_cooldown_active: overloadCooldownActive,
      cooldown_remaining_ms: cooldownRemainingMs,
      quiet_window_active: quietWindowActive,
      quiet_window_remaining_ms: quietRemainingMs,
    });
  }

  lanes.sort((a, b) => {
    const activity =
      b.active_leases - a.active_leases ||
      b.queue_depth - a.queue_depth ||
      b.suspended_leases - a.suspended_leases;
    if (activity !== 0) return activity;
    if (a.computer_id !== b.computer_id) {
      return a.computer_id.localeCompare(b.computer_id);
    }
    if (a.runtime_type !== b.runtime_type) {
      return a.runtime_type.localeCompare(b.runtime_type);
    }
    return (a.model ?? "").localeCompare(b.model ?? "");
  });

  return {
    available: true,
    total_active_leases: totalActiveLeases,
    total_waiting: totalWaiting,
    lanes: lanes.slice(0, 128),
  };
}
