import {
  managedPiModelSource,
  normalizeDshModelId,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";
import { admissionLimit, RunPriority } from "../../model-tasks.js";
import type { AdaptiveLimit, ConcurrencyRange } from "./adaptive-limit.js";
import {
  apiModelQueueConcurrency,
  DEFAULT_API_MODEL_QUEUE_CONCURRENCY,
  PASSTHROUGH_MODEL_QUEUE_CONCURRENCY,
} from "./model-queue-config.js";
import {
  byokProvider,
  endpointKey,
  isByokModelId,
  isExplicitCloudOrProxyDshModelId,
  type ModelEndpointView,
} from "./model-queue-health.js";
import { resolveForegroundQuietMs } from "./standby-policy.js";

export type { LocalModelsSnapshot };

export interface ModelWork {
  /** Lowest first; see model-tasks. A raised Run priority re-ranks the wait. */
  readonly priority: number | RunPriority;
  /** A call kind, a Run kind or compaction. */
  readonly kind: string;
  /** Names the work in the log. */
  readonly key: string;
  /** Bot/agent whose desired worker concurrency this call consumes. */
  readonly botId?: string;
  /** The conversation or chain whose prompt prefix this work can reuse. */
  readonly affinity?: string;
  /** Comparable background workload key for BYOK batch throughput probing. */
  readonly batchKey?: string;
  /** A chain's steps share this signal, which aborts when the chain ends. */
  readonly chain?: AbortSignal;
  /** Skip queueing instead of waiting or preempting when the endpoint has a single busy or cooling-down slot. */
  readonly skipWhenSingleSlotBusy?: boolean;
  /** Shared foreground warm-hold group (for example a Live conversation and its rolling summary). */
  readonly warmGroup?: string;
  /** Allows reusing an idle warm place owned by the same `warmGroup` without extending its original expiry. */
  readonly shareWarmGroup?: boolean;
}

export const CONSTRAINED_LOCAL_VRAM_MAX_BYTES = 16 * 1024 ** 3;

type EndpointConcurrencyModel = Pick<
  {
    readonly link?: string;
    readonly concurrency?: number;
    readonly concurrencyFixed?: boolean;
  },
  "link" | "concurrency" | "concurrencyFixed"
> & {
  readonly id?: string;
  readonly isDefault?: boolean;
};

function isValidConcurrency(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1;
}

function pinnedLocalConcurrency(limit: number): ConcurrencyRange {
  return { initial: limit, max: limit, pinned: true };
}

function isLocalPiModelId(modelId: string | undefined): boolean {
  if (!modelId || isByokModelId(modelId)) return false;
  return (
    managedPiModelSource(modelId) === "local" ||
    modelId.startsWith("localmodels-library/") ||
    modelId.startsWith("localmodels/") ||
    modelId.startsWith("local/")
  );
}

function dshModelLeaf(modelId: string | undefined): string {
  const normalized = normalizeDshModelId(modelId);
  const slash = normalized.indexOf("/");
  if (slash > 0 && slash < normalized.length - 1) {
    return normalized.slice(slash + 1).trim();
  }
  return normalized;
}

function resolveEffectiveDshTargetModel(
  models:
    | readonly { readonly id?: string; readonly isDefault?: boolean }[]
    | undefined,
  targetModel: string | undefined,
): string | undefined {
  const normalizedTarget = normalizeDshModelId(targetModel);
  if (normalizedTarget && normalizedTarget !== "dsh-default") {
    return normalizedTarget;
  }
  const fallback =
    models?.find((model) => model.isDefault)?.id ??
    (models?.length === 1 ? models[0]?.id : undefined);
  const normalizedFallback = normalizeDshModelId(fallback);
  return normalizedFallback && normalizedFallback !== "dsh-default"
    ? normalizedFallback
    : undefined;
}

function matchesDshCatalogModel(
  catalogId: string | undefined,
  effectiveTarget: string,
): boolean {
  if (!catalogId) return false;
  return (
    normalizeDshModelId(catalogId).toLowerCase() ===
      effectiveTarget.toLowerCase() ||
    sameLocalPiModel(catalogId, effectiveTarget)
  );
}

function matchesDshLocalModelRow(
  row: LocalModelsSnapshot["models"][number],
  target: string | undefined,
): boolean {
  if (!target || isExplicitCloudOrProxyDshModelId(target)) return false;
  if (sameLocalPiModel(row.pi_model, target) || row.id === target) {
    return true;
  }
  const leaf = dshModelLeaf(target).toLowerCase();
  if (!leaf) return false;
  if (row.id.trim().toLowerCase() === leaf) {
    return true;
  }
  const piLeaf = dshModelLeaf(row.pi_model).toLowerCase();
  return piLeaf !== "" && piLeaf === leaf;
}

/**
 * Classifies whether a model endpoint represents a protected local model
 * (VRAM/unified-memory bounded) versus a cloud or proxy endpoint that must
 * pass through with zero cross-conversation queueing.
 *
 * Cloud and proxy runtimes (`codex`, `claude`, `antigravity`, `gemini`,
 * `cursor`, `opencode`, `hermes`, and cloud/Magpie/remote `dsh` routes) pass
 * through without queueing. `dsh` enters local VRAM protection ONLY when the
 * Daemon verified a loopback route in the catalog (`link === "api"`); never
 * infer locality from provider name or model leaf name.
 */
export function isLocalProtectedPiEndpoint(
  runtimeType: string | undefined,
  models: readonly EndpointConcurrencyModel[] | undefined,
  localModels?: LocalModelsSnapshot,
  targetModel?: string,
): boolean {
  if (runtimeType === "dsh") {
    const effectiveTarget = resolveEffectiveDshTargetModel(models, targetModel);
    if (!effectiveTarget || isExplicitCloudOrProxyDshModelId(effectiveTarget)) {
      return false;
    }
    const matchedCatalog = models?.find((model) =>
      matchesDshCatalogModel(model.id, effectiveTarget),
    );
    return matchedCatalog?.link === "api";
  }
  if (runtimeType !== undefined && runtimeType !== "pi") {
    return false;
  }
  if (models?.length && models.every(({ link }) => link === "subscription")) {
    return false;
  }
  const defaultModel = models?.length
    ? (models.find((model) => model.isDefault) ??
      (models.every((model) => isByokModelId(model.id))
        ? models[0]
        : undefined))
    : undefined;
  const targetIsLocal = isLocalPiModelId(targetModel);
  const targetIsByok = isByokModelId(targetModel);
  if (
    targetIsByok ||
    (!targetIsLocal && defaultModel && isByokModelId(defaultModel.id))
  ) {
    return false;
  }
  if (targetIsLocal) {
    return true;
  }
  const localCatalog = models?.filter(
    (model) =>
      model.link !== "subscription" &&
      !isByokModelId(model.id) &&
      (!model.concurrencyFixed || isLocalPiModelId(model.id)),
  );
  const libraryRows = localModels?.available ? localModels.models : undefined;
  if (targetModel !== undefined && targetModel !== "pi-default") {
    const matchedLocal = localCatalog?.find((model) =>
      sameLocalPiModel(model.id, targetModel),
    );
    if (
      matchedLocal &&
      (isLocalPiModelId(matchedLocal.id) ||
        isValidConcurrency(matchedLocal.concurrency))
    ) {
      return true;
    }
    const matchedRow = libraryRows?.find(
      (row) =>
        row.state === "loaded" && sameLocalPiModel(row.pi_model, targetModel),
    );
    return matchedRow !== undefined;
  }
  if (defaultModel && isLocalPiModelId(defaultModel.id)) {
    return true;
  }
  if (
    localCatalog?.some(
      (model) =>
        isLocalPiModelId(model.id) ||
        isValidConcurrency(model.concurrency) ||
        (runtimeType === "pi" && model.id === "pi-default"),
    )
  ) {
    return true;
  }
  if (libraryRows?.length) {
    const modelIds = new Set(
      localCatalog?.map((model) => normalizeLocalPiModel(model.id)),
    );
    return libraryRows.some(
      (row) =>
        (row.state === "loaded" || row.state === "loading") &&
        (!models?.length ||
          (row.pi_model !== undefined &&
            modelIds.has(normalizeLocalPiModel(row.pi_model)))),
    );
  }
  return false;
}

/** Returns the endpoint's concurrency policy: unlimited passthrough for cloud
 * and proxy endpoints, or protected concurrency for local Pi models. */
export function endpointConcurrency(
  models: readonly EndpointConcurrencyModel[] | undefined,
  localModels?: LocalModelsSnapshot,
  targetModel?: string,
  apiInitialConcurrency?: number,
  runtimeType?: string,
): ConcurrencyRange {
  if (runtimeType === undefined || runtimeType === "pi") {
    const provider = byokProvider(targetModel);
    if (provider && provider !== "localmodels-byok") {
      const sameProvider = (id: string | undefined) =>
        byokProvider(id) === provider;
      const defaultModel = models?.find((model) => model.isDefault);
      const selfHostedModel =
        models?.find((model) => model.id === targetModel) ??
        (defaultModel && sameProvider(defaultModel.id)
          ? defaultModel
          : undefined) ??
        models?.find((model) => sameProvider(model.id));
      if (isValidConcurrency(selfHostedModel?.concurrency)) {
        return {
          initial: selfHostedModel.concurrency,
          max: selfHostedModel.concurrency,
          fixed: true,
        };
      }
      return PASSTHROUGH_MODEL_QUEUE_CONCURRENCY;
    }
  }
  if (
    !isLocalProtectedPiEndpoint(runtimeType, models, localModels, targetModel)
  ) {
    return PASSTHROUGH_MODEL_QUEUE_CONCURRENCY;
  }
  if (runtimeType === "dsh") {
    const effectiveTarget = resolveEffectiveDshTargetModel(models, targetModel);
    const matchedCatalog = effectiveTarget
      ? models?.find((model) =>
          matchesDshCatalogModel(model.id, effectiveTarget),
        )
      : undefined;
    if (isValidConcurrency(matchedCatalog?.concurrency)) {
      return pinnedLocalConcurrency(matchedCatalog.concurrency);
    }
    const matchedRow =
      effectiveTarget && localModels?.available
        ? localModels.models.find(
            (row) =>
              row.state === "loaded" &&
              matchesDshLocalModelRow(row, effectiveTarget),
          )
        : undefined;
    if (isValidConcurrency(matchedRow?.concurrency)) {
      return pinnedLocalConcurrency(matchedRow.concurrency);
    }
    return apiInitialConcurrency === undefined
      ? DEFAULT_API_MODEL_QUEUE_CONCURRENCY
      : apiModelQueueConcurrency(apiInitialConcurrency);
  }
  const targetIsLocal = isLocalPiModelId(targetModel);
  const localCatalog = models?.filter(
    (model) =>
      model.link !== "subscription" &&
      !isByokModelId(model.id) &&
      (!model.concurrencyFixed || isLocalPiModelId(model.id)),
  );
  if (targetIsLocal) {
    const matchedLocal = localCatalog?.find((model) =>
      sameLocalPiModel(model.id, targetModel),
    );
    if (isValidConcurrency(matchedLocal?.concurrency)) {
      return pinnedLocalConcurrency(matchedLocal.concurrency);
    }
    const libraryRows = localModels?.available ? localModels.models : undefined;
    const matchedRow = libraryRows?.find(
      (row) =>
        row.state === "loaded" && sameLocalPiModel(row.pi_model, targetModel),
    );
    if (isValidConcurrency(matchedRow?.concurrency)) {
      return pinnedLocalConcurrency(matchedRow.concurrency);
    }
    if (
      normalizeLocalPiModel(targetModel) !== "localmodels/localmodels-agent"
    ) {
      return apiInitialConcurrency === undefined
        ? DEFAULT_API_MODEL_QUEUE_CONCURRENCY
        : apiModelQueueConcurrency(apiInitialConcurrency);
    }
  }
  const explicitConcurrencies =
    localCatalog
      ?.map((model) => model.concurrency)
      .filter(isValidConcurrency) ?? [];
  if (explicitConcurrencies.length > 0) {
    return pinnedLocalConcurrency(Math.min(...explicitConcurrencies));
  }
  const libraryRows = localModels?.available ? localModels.models : undefined;
  if (libraryRows?.length) {
    const modelIds = new Set(
      localCatalog?.map((model) => normalizeLocalPiModel(model.id)),
    );
    const loadedConcurrencies = libraryRows
      .filter(
        (row) =>
          row.state === "loaded" &&
          (!models?.length ||
            (row.pi_model &&
              modelIds.has(normalizeLocalPiModel(row.pi_model)))),
      )
      .map((row) => row.concurrency)
      .filter(isValidConcurrency);
    if (loadedConcurrencies.length > 0) {
      return pinnedLocalConcurrency(Math.min(...loadedConcurrencies));
    }
  }
  return apiInitialConcurrency === undefined
    ? DEFAULT_API_MODEL_QUEUE_CONCURRENCY
    : apiModelQueueConcurrency(apiInitialConcurrency);
}

export const CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS = 20_000;
export interface EndpointLocality {
  readonly singleSlotForegroundHoldMs?: number;
  readonly foregroundHoldMs: number;
  readonly modelIdentity?: string;
  readonly hasLoadedModel?: boolean;
}

export interface LocalityModel {
  readonly link?: string;
  readonly isDefault?: boolean;
  readonly id?: string;
}

/** Whether two endpoints map to the same model-queue lane. */
export function sameModelEndpoint(
  a: ModelEndpointView,
  b: ModelEndpointView,
): boolean {
  return endpointKey(a) === endpointKey(b);
}

/** Identifies the serving model across catalog refreshes, including unloads
 * and replacements at the same concurrency and GPU memory size. */
export function endpointLocality(
  models: readonly LocalityModel[] | undefined,
  localModels?: LocalModelsSnapshot,
  targetModel?: string,
  runtimeType?: string,
): EndpointLocality {
  const effectiveDshTarget =
    runtimeType === "dsh"
      ? resolveEffectiveDshTargetModel(models, targetModel)
      : undefined;
  const model =
    runtimeType === "dsh"
      ? effectiveDshTarget
        ? models?.find((entry) =>
            matchesDshCatalogModel(entry.id, effectiveDshTarget),
          )
        : (models?.find(({ isDefault }) => isDefault) ?? models?.[0])
      : targetModel
        ? models?.find(
            (entry) =>
              entry.id === targetModel ||
              sameLocalPiModel(entry.id, targetModel),
          )
        : (models?.find(({ isDefault }) => isDefault) ?? models?.[0]);
  const modelId =
    runtimeType === "dsh"
      ? (effectiveDshTarget ?? model?.id ?? targetModel)
      : (model?.id ?? targetModel);
  const isLocalDsh =
    runtimeType === "dsh" &&
    !isExplicitCloudOrProxyDshModelId(modelId) &&
    model?.link === "api";
  const managedLocal =
    managedPiModelSource(modelId) === "local" ||
    Boolean(modelId?.startsWith("localmodels-library/"));
  if (
    (!isLocalDsh && model?.link === "subscription") ||
    (runtimeType === "dsh" && !isLocalDsh)
  )
    return { foregroundHoldMs: 0, modelIdentity: modelId };
  if (isByokModelId(modelId) || (!localModels?.available && managedLocal))
    return {
      foregroundHoldMs: 0,
      singleSlotForegroundHoldMs: CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS,
      modelIdentity: modelId,
    };
  if (!localModels?.available) {
    return { foregroundHoldMs: 0, modelIdentity: modelId };
  }

  const selected = localModels.models.find((row) =>
    runtimeType === "dsh"
      ? matchesDshLocalModelRow(row, modelId)
      : sameLocalPiModel(row.pi_model, modelId),
  );
  if (
    !selected &&
    !isLocalDsh &&
    managedPiModelSource(modelId) !== "local" &&
    !modelId?.startsWith("localmodels-library/")
  ) {
    return { foregroundHoldMs: 0, modelIdentity: modelId };
  }

  // A concrete selector must never inherit a different loaded model's cache.
  const concreteTarget =
    targetModel &&
    normalizeLocalPiModel(targetModel) !== "localmodels/localmodels-agent";
  const rows =
    selected?.state === "loaded"
      ? [selected]
      : localModels.models
          .filter((row) => !concreteTarget && row.state === "loaded")
          .sort((a, b) => a.id.localeCompare(b.id));
  const constrained = rows.some((row) => {
    const pool = localModels.pools.find(({ id, kind }) =>
      row.pool ? id === row.pool : kind === "gpu" || kind === "unified",
    );
    // Match the unified pool's 80% RAM budget when its capacity is missing.
    const totalBytes =
      pool?.total_bytes ||
      (row.pool === "unified" || pool?.kind === "unified"
        ? Math.floor((localModels.host?.ram_total_bytes ?? 0) * 0.8)
        : (localModels.host?.gpus.find(
            ({ index }) => !row.pool || row.pool === `gpu:${index}`,
          )?.total_bytes ?? 0));
    return totalBytes > 0 && totalBytes <= CONSTRAINED_LOCAL_VRAM_MAX_BYTES;
  });
  const foregroundHoldMs = resolveForegroundQuietMs(localModels, constrained);
  return {
    foregroundHoldMs,
    ...(foregroundHoldMs === 0
      ? { singleSlotForegroundHoldMs: CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS }
      : {}),
    hasLoadedModel: rows.length > 0,
    modelIdentity: JSON.stringify([
      normalizeLocalPiModel(modelId),
      ...rows.map((row) => [
        row.id,
        normalizeLocalPiModel(row.pi_model),
        row.pool,
        row.endpoint?.base_url,
      ]),
    ]),
  };
}

export interface QueueWaiterHelperView {
  readonly kind: string;
  readonly signal?: AbortSignal;
  readonly chain?: AbortSignal;
  readonly priority: () => number;
  readonly onQueuePosition?: (queueAhead: number) => void;
  lastQueueAhead: number;
}

export function safeNotifyQueuePosition(
  waiter: QueueWaiterHelperView,
  ahead: number,
): void {
  if (!waiter.onQueuePosition || ahead === waiter.lastQueueAhead) return;
  waiter.lastQueueAhead = ahead;
  try {
    waiter.onQueuePosition(ahead);
  } catch {
    // Queue position observers are advisory and must never break admission.
  }
}

export function isWaiterAborted(waiter: QueueWaiterHelperView): boolean {
  return Boolean(waiter.signal?.aborted || waiter.chain?.aborted);
}

export function waiterCap(
  limit: AdaptiveLimit,
  waiter: QueueWaiterHelperView,
): number {
  return admissionLimit(
    limit.value,
    waiter.priority(),
    waiter.kind,
    limit.range.pinned,
  );
}

export function priorityOf(work: ModelWork): number {
  return work.priority instanceof RunPriority
    ? work.priority.value
    : work.priority;
}
