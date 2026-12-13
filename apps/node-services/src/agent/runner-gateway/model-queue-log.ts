import { logAgentEvent } from "../observability/agent-log.js";
import type { LimitChange, ProbeFailure } from "./adaptive-limit.js";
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
    ...(change.ratio === undefined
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
    ...(failure.ratio === undefined
      ? {}
      : { ratio: Math.round(failure.ratio * 100) / 100 }),
  });
}
