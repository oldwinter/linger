import {
  managedPiModelSource,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";
import { admissionLimit, RunPriority } from "../../model-tasks.js";
import type { AdaptiveLimit } from "./adaptive-limit.js";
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
  /** The conversation or chain whose prompt prefix this work can reuse. */
  readonly affinity?: string;
  /** Comparable background workload key for BYOK batch throughput probing. */
  readonly batchKey?: string;
  /** A chain's steps share this signal, which aborts when the chain ends. */
  readonly chain?: AbortSignal;
}

export const CONSTRAINED_LOCAL_VRAM_MAX_BYTES = 16 * 1024 ** 3;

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
