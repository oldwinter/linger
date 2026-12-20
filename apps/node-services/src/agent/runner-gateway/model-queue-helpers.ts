import {
  managedPiModelSource,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";
import { admissionLimit, RunPriority } from "../../model-tasks.js";
import type { AdaptiveLimit, ConcurrencyRange } from "./adaptive-limit.js";
import {
  apiModelQueueConcurrency,
  DEFAULT_API_MODEL_QUEUE_CONCURRENCY,
} from "./model-queue-config.js";
import {
  endpointKey,
  isByokModelId,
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
}

export const CONSTRAINED_LOCAL_VRAM_MAX_BYTES = 16 * 1024 ** 3;

const SUBSCRIPTION_CONCURRENCY: ConcurrencyRange = { initial: 10, max: 10 };
const BYOK_AUTO_CONCURRENCY: ConcurrencyRange = {
  initial: 1,
  max: 8,
  strategy: "batch_tps",
};

function isValidConcurrency(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1;
}

function pinnedLocalConcurrency(limit: number): ConcurrencyRange {
  return { initial: limit, max: limit, pinned: true };
}

/** Returns the endpoint's measured or adaptive concurrency range. */
export function endpointConcurrency(
  models:
    | readonly (Pick<
        {
          readonly link?: string;
          readonly concurrency?: number;
          readonly concurrencyFixed?: boolean;
        },
        "link" | "concurrency" | "concurrencyFixed"
      > & {
        readonly id?: string;
        readonly isDefault?: boolean;
      })[]
    | undefined,
  localModels?: LocalModelsSnapshot,
  targetModel?: string,
  apiInitialConcurrency?: number,
): ConcurrencyRange {
  if (models?.length && models.every(({ link }) => link === "subscription")) {
    return SUBSCRIPTION_CONCURRENCY;
  }
  const defaultModel = models?.length
    ? (models.find((model) => model.isDefault) ??
      (models.every((model) => isByokModelId(model.id))
        ? models[0]
        : undefined))
    : undefined;
  const targetIsLocal =
    targetModel !== undefined && managedPiModelSource(targetModel) === "local";
  const targetIsByok = isByokModelId(targetModel);
  if (
    targetIsByok ||
    (!targetIsLocal && defaultModel && isByokModelId(defaultModel.id))
  ) {
    const byokModel = targetIsByok
      ? (models?.find((model) => model.id === targetModel) ??
        (defaultModel && isByokModelId(defaultModel.id)
          ? defaultModel
          : undefined) ??
        models?.find((model) => isByokModelId(model.id)))
      : defaultModel;
    if (isValidConcurrency(byokModel?.concurrency)) {
      return {
        initial: byokModel.concurrency,
        max: byokModel.concurrency,
        fixed: true,
      };
    }
    return BYOK_AUTO_CONCURRENCY;
  }
  const localCatalog = models?.filter(
    (model) =>
      model.link !== "subscription" &&
      !isByokModelId(model.id) &&
      (!model.concurrencyFixed || managedPiModelSource(model.id) === "local"),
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

export interface EndpointLocality {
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
): EndpointLocality {
  const model = targetModel
    ? models?.find(
        (entry) =>
          entry.id === targetModel || sameLocalPiModel(entry.id, targetModel),
      )
    : (models?.find(({ isDefault }) => isDefault) ?? models?.[0]);
  const modelId = model?.id ?? targetModel;
  if (
    !localModels?.available ||
    model?.link === "subscription" ||
    isByokModelId(modelId)
  ) {
    return { foregroundHoldMs: 0, modelIdentity: modelId };
  }

  const selected = localModels.models.find((row) =>
    sameLocalPiModel(row.pi_model, modelId),
  );
  if (
    !selected &&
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
  return {
    foregroundHoldMs: resolveForegroundQuietMs(localModels, constrained),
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
