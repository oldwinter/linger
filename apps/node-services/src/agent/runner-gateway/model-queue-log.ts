import { logAgentEvent } from "../observability/agent-log.js";
import type {
  BatchDecision,
  Concurrency,
  LatencySample,
  LimitChange,
  ProbeFailure,
} from "./adaptive-limit.js";
import type { ModelEndpointView } from "./model-queue-health.js";

export function logModelQueueLimitChanged(
  endpoint: ModelEndpointView,
  change: LimitChange,
  ceiling: number | undefined,
): void {
  logAgentEvent("info", "model_queue.limit_changed", {
    computer_id: endpoint.computerId,
    runtime_type: endpoint.runtimeType,
    from: change.from,
    to: change.to,
    reason: change.reason,
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(change.ratio === undefined || !Number.isFinite(change.ratio)
      ? {}
      : { ratio: Math.round(change.ratio * 100) / 100 }),
  });
}

export function logModelQueueProbeFailed(
  endpoint: ModelEndpointView,
  limit: number,
  failure: ProbeFailure,
  ceiling: number | undefined,
): void {
  logAgentEvent("info", "model_queue.probe_stopped", {
    computer_id: endpoint.computerId,
    runtime_type: endpoint.runtimeType,
    limit,
    probing: failure.probing,
    outcome: "failed",
    reason: failure.reason,
    ...(ceiling === undefined ? {} : { ceiling }),
    ...(failure.ratio === undefined || !Number.isFinite(failure.ratio)
      ? {}
      : { ratio: Math.round(failure.ratio * 100) / 100 }),
  });
}

export function logModelQueueLatencySampled(
  endpoint: ModelEndpointView,
  latency: LatencySample,
  concurrency: Concurrency,
  stats: {
    readonly active: number;
    readonly waiting: number;
    readonly limit: number;
    readonly probing?: number;
    readonly ceiling?: number;
  },
): void {
  logAgentEvent("debug", "model_queue.latency_sampled", {
    computer_id: endpoint.computerId,
    runtime_type: endpoint.runtimeType,
    source: latency.source,
    ms_per_thousand: Math.round(latency.perThousand),
    ...(latency.baseline === undefined
      ? {}
      : { baseline_ms_per_thousand: Math.round(latency.baseline) }),
    ...(latency.window === undefined
      ? {}
      : { window_ms_per_thousand: Math.round(latency.window) }),
    concurrency: Math.round(concurrency.mean * 10) / 10,
    peak_concurrency: concurrency.peak,
    active: stats.active,
    waiting: stats.waiting,
    limit: stats.limit,
    ...(stats.probing === undefined ? {} : { probing: stats.probing }),
    ...(stats.ceiling === undefined ? {} : { ceiling: stats.ceiling }),
  });
}

export function logModelQueueBatchObserved(
  endpoint: ModelEndpointView,
  cohort: {
    readonly mode: string;
    readonly batchKey: string;
    readonly concurrency: number;
    readonly completed: number;
  },
  wallMs: number,
  decision: BatchDecision,
  limit: number,
): void {
  logAgentEvent("debug", "model_queue.batch_observed", {
    computer_id: endpoint.computerId,
    runtime_type: endpoint.runtimeType,
    mode: cohort.mode,
    batch_key: cohort.batchKey,
    concurrency: cohort.concurrency,
    sample_count: cohort.completed,
    wall_ms: wallMs,
    outcome: decision.outcome,
    ...(decision.batchTps === undefined
      ? {}
      : { batch_tps: Math.round(decision.batchTps * 10) / 10 }),
    ...(decision.baselineTps === undefined
      ? {}
      : { baseline_tps: Math.round(decision.baselineTps * 10) / 10 }),
    ...(decision.ratio === undefined || !Number.isFinite(decision.ratio)
      ? {}
      : { ratio: Math.round(decision.ratio * 100) / 100 }),
    limit,
  });
}

export function logModelQueueFinished(
  endpoint: ModelEndpointView,
  work: { readonly kind: string; readonly key: string },
  result: { readonly outcome: string; readonly usage?: unknown },
  queuedMs: number,
  runMs: number,
  limit: number | undefined,
): void {
  logAgentEvent("info", "model_queue.finished", {
    kind: work.kind,
    key: work.key.slice(0, 200),
    computer_id: endpoint.computerId,
    runtime_type: endpoint.runtimeType,
    outcome: result.outcome,
    queued_ms: queuedMs,
    run_ms: runMs,
    limit,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  });
}
