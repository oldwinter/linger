import {
  managedPiModelSource,
  normalizeDshModelId,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import { admissionLimit } from "../../model-tasks.js";
import type { AdaptiveLimit } from "./adaptive-limit.js";
import type { HostAdmissionGate } from "./host-admission.js";
import type {
  ModelQueueAdmissionBlock,
  ModelQueueHealth,
  ModelQueueLaneHealth,
  ModelQueueWaitingItem,
} from "../../companion-health.js";

export interface ModelQueueAdmissionWaiterView {
  readonly kind: string;
  readonly priority: number;
  readonly isResume: boolean;
  readonly botId?: string;
}

export interface ModelQueueAdmissionState {
  readonly endpoint: ModelEndpointView;
  readonly active: number;
  readonly waiting: readonly ModelQueueAdmissionWaiterView[];
  readonly paused: boolean;
  readonly nextExpiry: number;
  readonly limit: AdaptiveLimit;
  readonly concurrencyCap: number;
  readonly gate?: ModelQueueGateView;
  readonly hostAdmission?: HostAdmissionGate;
  readonly hostLoad?: {
    readonly active: number;
    readonly suspended: number;
    readonly activeInteractive: number;
  };
  readonly desiredConcurrency?: number;
  readonly botActive?: ReadonlyMap<string, number>;
}

export interface ModelQueueRuntimeWaiterView {
  readonly key: string;
  readonly kind: string;
  readonly enqueuedAt: number;
  readonly priority: () => number;
  readonly signal?: AbortSignal;
  readonly chain?: AbortSignal;
  readonly resumeLeaseId?: symbol;
  readonly botId?: string;
}

export interface ModelQueueRuntimeStateView {
  readonly endpoint: ModelEndpointView;
  readonly active: number;
  readonly suspended: number;
  readonly activeInteractiveLeases: ReadonlySet<symbol>;
  readonly waiting: readonly ModelQueueRuntimeWaiterView[];
  readonly places: { readonly nextExpiry: number };
}

export function buildModelQueueAdmissionBlock(
  input: ModelQueueAdmissionState & { readonly now: number },
): ModelQueueAdmissionBlock | undefined {
  const { now, waiting, active: running } = input;
  if (waiting.length === 0) return undefined;
  if (input.paused) {
    return {
      reason: "user_paused",
      running,
      waiting: waiting.length,
      recovery_condition: "The user resumes this model lane",
    };
  }
  const gate = input.gate;
  if (gate && (gate.cooldownUntil > now || gate.halfOpenPending)) {
    return {
      reason: "overload_cooldown",
      running,
      waiting: waiting.length,
      ...(gate.cooldownUntil > now
        ? { recovery_at: new Date(gate.cooldownUntil).toISOString() }
        : {}),
      recovery_condition:
        "The provider cooldown expires and its recovery probe succeeds",
    };
  }
  const hostDecision =
    input.hostAdmission !== undefined && input.hostLoad !== undefined
      ? input.hostAdmission.canAdmit(
          input.endpoint.computerId,
          {
            kind: waiting[0]!.kind,
            priority: waiting[0]!.priority,
            isResume: waiting[0]!.isResume,
          },
          input.hostLoad,
          now,
        )
      : undefined;
  if (hostDecision && !hostDecision.allowed) {
    const hostTier = input.hostAdmission!.effectiveTier(
      input.endpoint.computerId,
      now,
    );
    const recoveryAt =
      input.hostAdmission?.stalenessExpiryAt(input.endpoint.computerId, now) ??
      Infinity;
    return {
      reason: hostDecision.reason,
      running,
      waiting: waiting.length,
      ...(Number.isFinite(recoveryAt)
        ? { recovery_at: new Date(recoveryAt).toISOString() }
        : {}),
      recovery_condition: `Host memory pressure returns to normal from ${hostTier}`,
    };
  }
  const firstWaiter = waiting[0]!;
  const botActive = firstWaiter.botId
    ? (input.botActive?.get(firstWaiter.botId) ?? 0)
    : 0;
  if (
    input.desiredConcurrency !== undefined &&
    firstWaiter.botId !== undefined &&
    botActive >= input.desiredConcurrency
  ) {
    return {
      reason: "concurrency_limit",
      running: botActive,
      waiting: waiting.length,
      recovery_condition: `A running worker for Bot ${firstWaiter.botId} completes or the desired concurrency (${input.desiredConcurrency}) is raised`,
    };
  }
  if (running >= input.concurrencyCap) {
    return {
      reason: "concurrency_limit",
      running,
      waiting: waiting.length,
      recovery_condition: `A running lease completes or the configured limit (${input.limit.value}) is raised`,
    };
  }
  if (input.nextExpiry > now && Number.isFinite(input.nextExpiry)) {
    return {
      reason: "local_model_quiet_window",
      running,
      waiting: waiting.length,
      recovery_at: new Date(input.nextExpiry).toISOString(),
      recovery_condition: "The local model foreground quiet window expires",
    };
  }
  return undefined;
}

export interface ModelEndpointView {
  readonly computerId: string;
  readonly runtimeType: string;
  readonly model?: string;
}

/** Whether a Pi Runtime model ID belongs to the BYOK model source. */
export function isByokModelId(id: string | undefined): boolean {
  return managedPiModelSource(id) === "byok";
}

/** The Pi provider behind a BYOK model ID. A self-hosted server has its own, so
 * it shares no place, limit, or cooldown with the BYOK account. */
export function byokProvider(id: string | undefined): string | undefined {
  if (!id || !isByokModelId(id)) return undefined;
  const provider = id.trim().split("/", 1)[0];
  // The legacy selector "localmodels/localmodels-byok" names the BYOK account.
  return provider === "localmodels" ? "localmodels-byok" : provider;
}

/** Whether a DeepSeek Harness model ID explicitly targets DeepSeek cloud,
 * a managed ExternalGateway proxy (`extgw-*`), or BYOK cloud routing. */
export function isExplicitCloudOrProxyDshModelId(
  id: string | undefined,
): boolean {
  const normalized = normalizeDshModelId(id).toLowerCase();
  if (!normalized) return false;
  return (
    normalized.startsWith("deepseek-official/") ||
    normalized.startsWith("extgw-") ||
    isByokModelId(normalized)
  );
}

export function endpointModelLane(
  endpoint: ModelEndpointView,
): string | undefined {
  if (!endpoint.model) return undefined;
  if (endpoint.runtimeType === "dsh") {
    const normalized = normalizeDshModelId(endpoint.model);
    if (!normalized || normalized === "dsh-default") return undefined;
    if (isExplicitCloudOrProxyDshModelId(normalized)) {
      return "cloud";
    }
    // Keep non-cloud dsh provider/model endpoints on their own per-model lane
    // without inferring locality from provider name so cloud passthrough never
    // shares endpoint state or drain limits with verified loopback dsh routes.
    return `model:${normalized.toLowerCase()}`;
  }
  if (endpoint.runtimeType !== "pi") return undefined;
  const byok = byokProvider(endpoint.model);
  if (byok) return byok;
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
  readonly waiting: readonly ModelQueueWaitingItem[];
  readonly places: { readonly nextExpiry: number };
  readonly paused: boolean;
  readonly admissionBlock?: ModelQueueAdmissionBlock;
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
  readonly desiredConcurrency?: number;
  readonly botActive?: ReadonlyMap<string, number>;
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
    const passthrough = Boolean(limit?.range.passthrough);
    const mode = passthrough
      ? ("passthrough" as const)
      : ("protected" as const);
    const activeLeases = state?.active ?? 0;
    const suspendedLeases = state?.suspended ?? 0;
    const queueDepth = passthrough ? 0 : (state?.waiting.length ?? 0);
    const concurrencyLimit = passthrough ? 0 : (limit?.value ?? 0);
    const concurrencyMax = passthrough
      ? 0
      : (limit?.range.max ?? concurrencyLimit);
    const probingConcurrency = passthrough ? null : (limit?.probing ?? null);

    const gateCooldownMs =
      !passthrough && gate && gate.cooldownUntil > now
        ? Math.max(0, Math.round(gate.cooldownUntil - now))
        : 0;
    const limitCooldownMs =
      !passthrough && limit ? limit.cooldownRemainingMs(now) : 0;
    const cooldownRemainingMs = Math.max(gateCooldownMs, limitCooldownMs);
    const overloadCooldownActive =
      !passthrough &&
      (cooldownRemainingMs > 0 || Boolean(gate?.halfOpenPending));

    const nextExpiry = passthrough
      ? Infinity
      : (state?.places.nextExpiry ?? Infinity);
    const quietRemainingMs =
      Number.isFinite(nextExpiry) && nextExpiry > now
        ? Math.max(0, Math.round(nextExpiry - now))
        : 0;
    const quietWindowActive = quietRemainingMs > 0;
    const admissionBlock = passthrough ? undefined : state?.admissionBlock;

    totalActiveLeases += activeLeases;
    totalWaiting += queueDepth;

    lanes.push({
      computer_id: endpoint.computerId,
      runtime_type: endpoint.runtimeType,
      ...(endpoint.model ? { model: endpoint.model } : {}),
      mode,
      active_leases: activeLeases,
      suspended_leases: suspendedLeases,
      queue_depth: queueDepth,
      concurrency_limit: concurrencyLimit,
      concurrency_max: concurrencyMax,
      ...(!passthrough && input.desiredConcurrency !== undefined
        ? { desired_concurrency: input.desiredConcurrency }
        : {}),
      probing_concurrency: probingConcurrency,
      overload_cooldown_active: overloadCooldownActive,
      cooldown_remaining_ms: cooldownRemainingMs,
      quiet_window_active: quietWindowActive,
      quiet_window_remaining_ms: quietRemainingMs,
      paused: passthrough ? false : (state?.paused ?? false),
      ...(admissionBlock ? { admission_block: admissionBlock } : {}),
      waiting_items: passthrough ? [] : (state?.waiting ?? []),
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

export function buildModelQueueHealth(options: {
  readonly now: number;
  readonly computerId?: string;
  readonly states: ReadonlyMap<string, ModelQueueRuntimeStateView>;
  readonly paused: ReadonlySet<string>;
  readonly limits: ReadonlyMap<string, AdaptiveLimit>;
  readonly limitEndpoints: ReadonlyMap<string, ModelEndpointView>;
  readonly gates: ReadonlyMap<string, ModelQueueGateView>;
  readonly hostAdmission?: HostAdmissionGate;
  readonly desiredConcurrency?: number;
  readonly botActive?: ReadonlyMap<string, number>;
}): ModelQueueHealth {
  const hostLoad = (computerId: string) => {
    let active = 0;
    let suspended = 0;
    let activeInteractive = 0;
    for (const state of options.states.values()) {
      if (state.endpoint.computerId !== computerId) continue;
      active += state.active;
      suspended += state.suspended;
      activeInteractive += state.activeInteractiveLeases.size;
    }
    return { active, suspended, activeInteractive };
  };
  const endpoints = new Map<string, ModelQueueEndpointStateView>();
  for (const [key, state] of options.states) {
    const waiting = state.waiting.filter(
      (waiter) => !waiter.signal?.aborted && !waiter.chain?.aborted,
    );
    const limit = options.limits.get(key);
    if (!limit) continue;
    const passthrough = Boolean(limit.range.passthrough);
    endpoints.set(key, {
      endpoint: state.endpoint,
      active: state.active,
      suspended: state.suspended,
      waiting: passthrough
        ? []
        : waiting.map((waiter) => ({
            key: waiter.key,
            kind: waiter.kind,
            priority: waiter.priority(),
            waiting_ms: Math.max(
              0,
              Math.round(options.now - waiter.enqueuedAt),
            ),
          })),
      places: state.places,
      paused: passthrough ? false : options.paused.has(key),
      admissionBlock: passthrough
        ? undefined
        : buildModelQueueAdmissionBlock({
            now: options.now,
            endpoint: state.endpoint,
            active: state.active,
            waiting: waiting.map((waiter) => ({
              kind: waiter.kind,
              priority: waiter.priority(),
              isResume: waiter.resumeLeaseId !== undefined,
              ...(waiter.botId ? { botId: waiter.botId } : {}),
            })),
            paused: options.paused.has(key),
            nextExpiry: state.places.nextExpiry,
            limit,
            concurrencyCap:
              waiting.length > 0
                ? admissionLimit(
                    limit.value,
                    waiting[0]!.priority(),
                    waiting[0]!.kind,
                    limit.range.pinned,
                  )
                : limit.value,
            ...(options.gates.has(key) ? { gate: options.gates.get(key) } : {}),
            ...(options.hostAdmission
              ? {
                  hostAdmission: options.hostAdmission,
                  hostLoad: hostLoad(state.endpoint.computerId),
                }
              : {}),
            ...(options.desiredConcurrency !== undefined
              ? { desiredConcurrency: options.desiredConcurrency }
              : {}),
            ...(options.botActive ? { botActive: options.botActive } : {}),
          }),
    });
  }
  return buildModelQueueHealthSummary({
    now: options.now,
    computerId: options.computerId,
    endpoints,
    limits: options.limits,
    limitEndpoints: options.limitEndpoints,
    gates: options.gates,
    ...(options.desiredConcurrency !== undefined
      ? { desiredConcurrency: options.desiredConcurrency }
      : {}),
    ...(options.botActive ? { botActive: options.botActive } : {}),
  });
}
