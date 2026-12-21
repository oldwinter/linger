export type TraceSpanKind =
  | "turn"
  | "prompt_assembly"
  | "model_request"
  | "reasoning"
  | "tool_call"
  | "mcp_call"
  | "retrieval"
  | "compaction"
  | "delivery"
  | "error";

export type TraceSpanStatus =
  | "running"
  | "ok"
  | "error"
  | "canceled"
  | "declined"
  | "incomplete"
  | "unknown";

export interface TraceTokenCounts {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning?: number;
}

export interface TraceRedactedField {
  readonly path: string;
  readonly reason: string;
  readonly byteCount?: number;
}

export interface TraceSpan {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: TraceSpanKind;
  readonly name: string;
  readonly status: TraceSpanStatus;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly durationMs?: number;
  readonly ttftMs?: number;
  readonly model?: string;
  readonly tokens?: TraceTokenCounts;
  readonly kvHitRatio?: number;
  readonly kvDegradedReason?: string;
  readonly inputPreview?: unknown;
  readonly outputPreview?: unknown;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly redactedFields?: readonly TraceRedactedField[];
  readonly rawPayload?: unknown;
  readonly truncated?: boolean;
  readonly children: readonly TraceSpan[];
}

export interface RunTraceTotals {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly reasoning: number;
  readonly requestCount: number;
  readonly toolCount: number;
  readonly toolErrorCount: number;
  readonly estimatedCostUsd?: number | "local_free";
}

export type RunTraceStatus =
  | "running"
  | "completed"
  | "failed"
  | "canceled"
  | "unknown"
  | "unavailable";

export interface RunTraceView {
  readonly traceId: string;
  readonly roomId: string;
  readonly messageId?: string;
  readonly agentName: string;
  readonly runtimeType?: string;
  readonly model?: string;
  readonly status: RunTraceStatus;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly totalDurationMs?: number;
  readonly ttftMs?: number;
  readonly totals: RunTraceTotals;
  readonly instructionsStatus: "available" | "unavailable" | "omitted";
  readonly truncated?: boolean;
  readonly rootSpan: TraceSpan;
  readonly clientId?: string;
}

export interface TraceExportOptions {
  readonly includeIdentifiers: boolean;
}
