/**
 * Shared read-only health summary contracts across Node Services roles
 * (memory retrieval/decision clients and agent Runner Gateway ModelQueue)
 * without introducing cross-role runtime imports.
 */

export interface CompanionRetrievalHealth {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly embedding_enabled: boolean;
  readonly rerank_enabled: boolean;
  readonly embedding_model?: string;
  readonly rerank_model?: string;
  readonly circuit_open: boolean;
  readonly consecutive_failures: number;
  readonly in_flight: number;
}

export interface CompanionDecisionHealth {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly model?: string;
  readonly circuit_open: boolean;
  readonly consecutive_failures: number;
  readonly in_flight: number;
}

export interface MemoryCompanionHealth {
  readonly retrieval: CompanionRetrievalHealth;
  readonly decision: CompanionDecisionHealth;
}

export type ModelQueueLaneMode = "passthrough" | "protected";

export interface ModelQueueLaneHealth {
  readonly computer_id: string;
  readonly runtime_type: string;
  readonly model?: string;
  readonly mode?: ModelQueueLaneMode;
  readonly active_leases: number;
  readonly suspended_leases: number;
  readonly queue_depth: number;
  readonly concurrency_limit: number;
  readonly concurrency_max: number;
  readonly desired_concurrency?: number;
  readonly probing_concurrency: number | null;
  readonly overload_cooldown_active: boolean;
  readonly cooldown_remaining_ms: number;
  readonly quiet_window_active: boolean;
  readonly quiet_window_remaining_ms: number;
  readonly paused?: boolean;
  readonly admission_block?: ModelQueueAdmissionBlock;
  readonly waiting_items?: readonly ModelQueueWaitingItem[];
}

export type ModelQueueAdmissionBlockReason =
  | "user_paused"
  | "concurrency_limit"
  | "host_memory_pressure"
  | "overload_cooldown"
  | "local_model_quiet_window";

export interface ModelQueueAdmissionBlock {
  readonly reason: ModelQueueAdmissionBlockReason;
  readonly running: number;
  readonly waiting: number;
  readonly recovery_at?: string;
  readonly recovery_condition: string;
}

export interface ModelQueueWaitingItem {
  readonly key: string;
  readonly kind: string;
  readonly priority: number;
  readonly waiting_ms: number;
}

export interface ModelQueueControlEndpoint {
  readonly computer_id: string;
  readonly runtime_type: string;
  readonly model?: string;
}

export interface ModelQueueControls {
  pause(endpoint: ModelQueueControlEndpoint): boolean;
  resume(endpoint: ModelQueueControlEndpoint): boolean;
  cancel(endpoint: ModelQueueControlEndpoint, key: string): boolean;
}

export interface ModelQueueHealth {
  readonly available: boolean;
  readonly total_active_leases: number;
  readonly total_waiting: number;
  readonly lanes: readonly ModelQueueLaneHealth[];
}

export interface CompanionHealthSummary {
  readonly observed_at: string;
  readonly retrieval: CompanionRetrievalHealth;
  readonly decision: CompanionDecisionHealth;
  readonly model_queue: ModelQueueHealth;
}

export function unavailableRetrievalHealth(): CompanionRetrievalHealth {
  return {
    available: false,
    enabled: false,
    embedding_enabled: false,
    rerank_enabled: false,
    circuit_open: false,
    consecutive_failures: 0,
    in_flight: 0,
  };
}

export function unavailableDecisionHealth(): CompanionDecisionHealth {
  return {
    available: false,
    enabled: false,
    circuit_open: false,
    consecutive_failures: 0,
    in_flight: 0,
  };
}

export function unavailableModelQueueHealth(): ModelQueueHealth {
  return {
    available: false,
    total_active_leases: 0,
    total_waiting: 0,
    lanes: [],
  };
}
