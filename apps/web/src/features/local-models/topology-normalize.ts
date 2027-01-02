import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { formatSafeUiError, stripAnsiEscapes } from "@/lib/safe-error-detail";

type Schemas = components["schemas"];
type LocalAiCompanionDecisionHealth = Schemas["LocalAiCompanionDecisionHealth"];
type LocalAiCompanionHealthSummary = Schemas["LocalAiCompanionHealthSummary"];
type LocalAiCompanionRetrievalHealth =
  Schemas["LocalAiCompanionRetrievalHealth"];
type LocalAiModelQueueHealth = Schemas["LocalAiModelQueueHealth"];
type LocalAiModelQueueLaneHealth = Schemas["LocalAiModelQueueLaneHealth"];

export interface SafeLoadedChatEntry {
  readonly id: string;
  readonly key: string;
  readonly memoryBytes: number;
  readonly name: string;
}

export interface SafeTopologyMeshPeer {
  readonly display_name?: string;
  readonly free_vram_gb: number;
  readonly healthy: boolean;
  readonly id: string;
  readonly is_local: boolean;
  readonly total_vram_gb: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asNonNegFinite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeQueueLanes(
  rawLanes: unknown,
): LocalAiModelQueueLaneHealth[] {
  if (!Array.isArray(rawLanes)) return [];
  const lanes: LocalAiModelQueueLaneHealth[] = [];
  for (const item of rawLanes) {
    if (!isPlainObject(item)) continue;
    const mode =
      item.mode === "passthrough" || item.mode === "protected"
        ? item.mode
        : undefined;
    const model = asTrimmedString(item.model);
    const probingConcurrency =
      item.probing_concurrency === null
        ? null
        : typeof item.probing_concurrency === "number" &&
            Number.isFinite(item.probing_concurrency)
          ? item.probing_concurrency
          : undefined;
    lanes.push({
      active_leases: asNonNegFinite(item.active_leases),
      computer_id: asString(item.computer_id),
      concurrency_limit: asNonNegFinite(item.concurrency_limit),
      concurrency_max: asNonNegFinite(item.concurrency_max),
      cooldown_remaining_ms: asNonNegFinite(item.cooldown_remaining_ms),
      ...(mode ? { mode } : {}),
      ...(model ? { model } : {}),
      overload_cooldown_active: item.overload_cooldown_active === true,
      ...(probingConcurrency !== undefined
        ? { probing_concurrency: probingConcurrency }
        : {}),
      queue_depth: asNonNegFinite(item.queue_depth),
      quiet_window_active: item.quiet_window_active === true,
      quiet_window_remaining_ms: asNonNegFinite(item.quiet_window_remaining_ms),
      runtime_type: asString(item.runtime_type),
      suspended_leases: asNonNegFinite(item.suspended_leases),
    });
  }
  return lanes;
}

export function summarizeTopologyQueueLanes(rawLanes: unknown): {
  readonly hasOverloadCooldown: boolean;
  readonly hasQuietWindow: boolean;
  readonly passthroughActive: number;
  readonly passthroughLanes: readonly LocalAiModelQueueLaneHealth[];
  readonly protectedLocalActive: number;
  readonly protectedLocalCap: number;
  readonly protectedLocalLanes: readonly LocalAiModelQueueLaneHealth[];
  readonly protectedLocalQueued: number;
} {
  const queueLanes = normalizeQueueLanes(rawLanes);
  const passthroughLanes = queueLanes.filter(
    (lane) =>
      lane.mode === "passthrough" ||
      (lane.mode === undefined && lane.runtime_type !== "pi"),
  );
  const protectedLocalLanes = queueLanes.filter(
    (lane) =>
      lane.mode === "protected" ||
      (lane.mode === undefined && lane.runtime_type === "pi"),
  );
  return {
    hasOverloadCooldown: protectedLocalLanes.some(
      (lane) => lane.overload_cooldown_active,
    ),
    hasQuietWindow: protectedLocalLanes.some(
      (lane) => lane.quiet_window_active,
    ),
    passthroughActive: passthroughLanes.reduce(
      (sum, lane) => sum + lane.active_leases,
      0,
    ),
    passthroughLanes,
    protectedLocalActive: protectedLocalLanes.reduce(
      (sum, lane) => sum + lane.active_leases,
      0,
    ),
    protectedLocalCap: protectedLocalLanes.reduce(
      (sum, lane) => sum + lane.concurrency_limit,
      0,
    ),
    protectedLocalLanes,
    protectedLocalQueued: protectedLocalLanes.reduce(
      (sum, lane) => sum + lane.queue_depth,
      0,
    ),
  };
}

export function normalizeCompanionHealthSummary(
  raw: unknown,
): LocalAiCompanionHealthSummary | undefined {
  if (!isPlainObject(raw)) return undefined;
  const rawRetrieval = isPlainObject(raw.retrieval) ? raw.retrieval : {};
  const rawDecision = isPlainObject(raw.decision) ? raw.decision : {};
  const rawQueue = isPlainObject(raw.model_queue) ? raw.model_queue : {};

  const embeddingModel = asTrimmedString(rawRetrieval.embedding_model);
  const rerankModel = asTrimmedString(rawRetrieval.rerank_model);
  const retrieval: LocalAiCompanionRetrievalHealth = {
    available: rawRetrieval.available === true,
    circuit_open: rawRetrieval.circuit_open === true,
    consecutive_failures: asNonNegFinite(rawRetrieval.consecutive_failures),
    embedding_enabled: rawRetrieval.embedding_enabled === true,
    ...(embeddingModel ? { embedding_model: embeddingModel } : {}),
    enabled:
      typeof rawRetrieval.enabled === "boolean"
        ? rawRetrieval.enabled
        : rawRetrieval.embedding_enabled === true ||
          rawRetrieval.rerank_enabled === true,
    in_flight: asNonNegFinite(rawRetrieval.in_flight),
    rerank_enabled: rawRetrieval.rerank_enabled === true,
    ...(rerankModel ? { rerank_model: rerankModel } : {}),
  };

  const decisionModel = asTrimmedString(rawDecision.model);
  const decision: LocalAiCompanionDecisionHealth = {
    available: rawDecision.available === true,
    circuit_open: rawDecision.circuit_open === true,
    consecutive_failures: asNonNegFinite(rawDecision.consecutive_failures),
    enabled: rawDecision.enabled === true,
    in_flight: asNonNegFinite(rawDecision.in_flight),
    ...(decisionModel ? { model: decisionModel } : {}),
  };

  const modelQueue: LocalAiModelQueueHealth = {
    available: rawQueue.available === true,
    lanes: normalizeQueueLanes(rawQueue.lanes),
    total_active_leases: asNonNegFinite(rawQueue.total_active_leases),
    total_waiting: asNonNegFinite(rawQueue.total_waiting),
  };

  return {
    decision,
    model_queue: modelQueue,
    observed_at: asString(raw.observed_at),
    retrieval,
  };
}

export function extractLoadedChatSummary(rawModels: unknown): {
  readonly boundAgentNames: ReadonlySet<string>;
  readonly loadedBytes: number;
  readonly loadedModels: readonly SafeLoadedChatEntry[];
} {
  const boundAgentNames = new Set<string>();
  const loadedModels: SafeLoadedChatEntry[] = [];
  let loadedBytes = 0;
  if (!Array.isArray(rawModels)) {
    return { boundAgentNames, loadedBytes, loadedModels };
  }
  const seenKeys = new Map<string, number>();

  for (let i = 0; i < rawModels.length; i += 1) {
    const entry = rawModels[i];
    if (!isPlainObject(entry) || !isPlainObject(entry.model)) continue;
    if (entry.model.state !== "loaded") continue;
    const id = asTrimmedString(entry.model.id) ?? `loaded-${i}`;
    const name = asTrimmedString(entry.model.name) ?? id;
    const memoryBytes = asNonNegFinite(entry.model.memory_bytes);
    loadedBytes += memoryBytes;
    const count = seenKeys.get(id) ?? 0;
    seenKeys.set(id, count + 1);
    loadedModels.push({
      id,
      key: count === 0 ? id : `${id}#${count}`,
      memoryBytes,
      name,
    });
    if (Array.isArray(entry.used_by)) {
      for (const agent of entry.used_by) {
        if (!isPlainObject(agent)) continue;
        const label =
          asTrimmedString(agent.name) ?? asTrimmedString(agent.agent_id);
        if (label) {
          boundAgentNames.add(label);
        }
      }
    }
  }
  return { boundAgentNames, loadedBytes, loadedModels };
}

export function extractSafePlainObjects<T extends object>(raw: unknown): T[] {
  if (!Array.isArray(raw)) return [];
  const items: T[] = [];
  for (const entry of raw) {
    if (isPlainObject(entry)) {
      items.push(entry as unknown as T);
    }
  }
  return items;
}

export function extractSafeUnifiedPoolHolders<THolder extends object>(
  rawPools: unknown,
): THolder[] {
  if (!Array.isArray(rawPools)) return [];
  for (const pool of rawPools) {
    if (!isPlainObject(pool) || pool.kind !== "unified") continue;
    return extractSafePlainObjects<THolder>(pool.holders);
  }
  return [];
}

export function normalizeLocalModelsViewPools<
  TView extends { readonly pools?: readonly unknown[] },
>(view: TView): TView {
  if (!isPlainObject(view) || !Array.isArray(view.pools)) return view;
  let changed = false;
  const normalizedPools: unknown[] = [];
  for (const rawPool of view.pools) {
    if (!isPlainObject(rawPool)) {
      changed = true;
      continue;
    }
    const rawHolders = rawPool.holders;
    const safeHolders = Array.isArray(rawHolders)
      ? rawHolders.filter(isPlainObject)
      : [];
    const holdersChanged =
      !Array.isArray(rawHolders) || safeHolders.length !== rawHolders.length;

    const rawExternal = rawPool.external_holders;
    const safeExternal = Array.isArray(rawExternal)
      ? rawExternal.filter(isPlainObject)
      : undefined;
    const externalChanged =
      Array.isArray(rawExternal) && safeExternal?.length !== rawExternal.length;

    if (holdersChanged || externalChanged) {
      changed = true;
      normalizedPools.push({
        ...rawPool,
        ...(safeExternal !== undefined
          ? { external_holders: safeExternal }
          : {}),
        holders: safeHolders,
      });
    } else {
      normalizedPools.push(rawPool);
    }
  }
  if (!changed) return view;
  return {
    ...view,
    pools: normalizedPools,
  };
}

const LOCAL_MODEL_SYSCALL_TAIL_RE =
  /\b(?:connect|dial|listen|bind|accept|read|write|open|stat|unlink|mkdir|rename):\s+(?:no such file or directory|connection refused|connection reset by peer|permission denied|broken pipe|network is unreachable|host is down|no route to host|operation timed out|i\/o timeout|address already in use|not a socket|file exists|is a directory|not a directory|invalid argument)\b/iu;

function normalizeLocalModelErrorDetail(rawError: unknown): unknown {
  if (!isPlainObject(rawError) || !("detail" in rawError)) return rawError;
  const rawDetail = rawError.detail;
  if (rawDetail === undefined) return rawError;
  let safeDetail: string | undefined;
  if (typeof rawDetail === "string") {
    const stripped = stripAnsiEscapes(rawDetail).trim();
    if (stripped && !LOCAL_MODEL_SYSCALL_TAIL_RE.test(stripped)) {
      safeDetail = formatSafeUiError({ message: stripped }, "") || undefined;
    }
  }
  if (safeDetail === rawDetail) return rawError;
  const copy: Record<string, unknown> = { ...rawError };
  if (safeDetail !== undefined) copy.detail = safeDetail;
  else delete copy.detail;
  return copy;
}

export function normalizeLocalModelsView<
  TView extends {
    readonly models?: readonly unknown[];
    readonly pools?: readonly unknown[];
  },
>(view: TView): TView {
  const pooled = normalizeLocalModelsViewPools(view);
  if (!isPlainObject(pooled) || !Array.isArray(pooled.models)) return pooled;
  let changed = false;
  const normalizedModels = pooled.models.map((entry) => {
    if (!isPlainObject(entry) || !isPlainObject(entry.model)) return entry;
    const model = entry.model;
    const nextError = normalizeLocalModelErrorDetail(model.error);
    const engineUpdate = isPlainObject(model.engine_update)
      ? model.engine_update
      : undefined;
    const nextEngineError = engineUpdate
      ? normalizeLocalModelErrorDetail(engineUpdate.error)
      : undefined;
    const errorChanged = nextError !== model.error;
    const engineErrorChanged =
      engineUpdate !== undefined && nextEngineError !== engineUpdate.error;
    if (!errorChanged && !engineErrorChanged) return entry;
    changed = true;
    return {
      ...entry,
      model: {
        ...model,
        ...(errorChanged ? { error: nextError } : {}),
        ...(engineErrorChanged && engineUpdate
          ? { engine_update: { ...engineUpdate, error: nextEngineError } }
          : {}),
      },
    };
  });
  if (!changed) return pooled;
  return { ...pooled, models: normalizedModels };
}

export function extractSafeMeshPeers(
  rawPeers: unknown,
): SafeTopologyMeshPeer[] {
  if (!Array.isArray(rawPeers)) return [];
  const peers: SafeTopologyMeshPeer[] = [];
  for (let i = 0; i < rawPeers.length; i += 1) {
    const peer = rawPeers[i];
    if (!isPlainObject(peer)) continue;
    const id = asTrimmedString(peer.id) ?? `peer-${i}`;
    const displayName = asTrimmedString(peer.display_name);
    peers.push({
      ...(displayName ? { display_name: displayName } : {}),
      free_vram_gb: asNonNegFinite(peer.free_vram_gb),
      healthy: peer.healthy === true,
      id,
      is_local: peer.is_local === true,
      total_vram_gb: asNonNegFinite(peer.total_vram_gb),
    });
  }
  return peers;
}
