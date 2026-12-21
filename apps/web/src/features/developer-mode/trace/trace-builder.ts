import { redactDiagnosticText } from "@/features/rooms/runtime-status/failure-diagnostics-package";
import {
  latestRuntimeUsageEvent,
  runtimeStoppedEvent,
} from "@/features/rooms/runtime-status/runtime-presentation-events";
import {
  asObject,
  extractCompactionInfo,
  indexToolCalls,
  nativeOutput,
  nativePayload,
  nativeToolResultFailed,
  pairDurationMs,
  stringValue,
} from "@/features/rooms/task-sidebar/adapters/native-activity-records";
import type {
  TeamHubMessageActivityLog,
  TeamHubMessageActivityRecord,
  TeamHubRuntimePresentationEventRecord,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

import type {
  RunTraceView,
  TraceExportOptions,
  TraceRedactedField,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
} from "./trace-types";

const SECRET_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|cookie|credential|api[_-]?key|apikey|authorization|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|jwt)/i;

const NON_SECRET_KEY_NAMES = new Set([
  "input",
  "output",
  "cache_read",
  "cache_write",
  "cacheread",
  "cachewrite",
  "reasoning",
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "pretokens",
  "posttokens",
  "tokens",
]);

const EXTRA_TOKEN_PATTERNS = [
  /\b(?:th_(?:agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
];

const LOCAL_MODEL_HINT_RE =
  /(?:^|[:/_-])(?:ollama|omlx|mlx|llama\.cpp|lmstudio|gguf|q4_k|q8_0|local)(?:$|[:/_-])/i;

export function redactTraceText(text: string): string {
  let out = redactDiagnosticText(text);
  for (const pattern of EXTRA_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

export function redactTracePayload(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") return redactTraceText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactTracePayload(item, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replaceAll("-", "_");
    if (
      !NON_SECRET_KEY_NAMES.has(normalized.replaceAll("_", "")) &&
      SECRET_KEY_RE.test(key)
    ) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = redactTracePayload(item, depth + 1);
    }
  }
  return result;
}

function parseMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function mapOutcomeStatus(
  outcome?: "completed" | "succeeded" | "failed" | "canceled" | "declined",
): TraceSpanStatus {
  switch (outcome) {
    case "completed":
    case "succeeded":
      return "ok";
    case "failed":
      return "error";
    case "canceled":
      return "canceled";
    case "declined":
      return "declined";
    default:
      return "running";
  }
}

function inferToolSpanKind(
  record?: TeamHubMessageActivityRecord,
  title?: string,
): TraceSpanKind {
  const payload = record ? nativePayload(record) : undefined;
  const invocation = asObject(payload?.invocation);
  const server = stringValue(invocation?.server);
  const name =
    stringValue(invocation?.tool) ?? record?.tool_name ?? title ?? "";
  if (
    server ||
    record?.native_type.includes("mcp_tool_call") ||
    /^mcp[:_]/i.test(name)
  ) {
    return "mcp_call";
  }
  if (/(?:memory|wiki|knowledge|search|retriev)/i.test(name)) {
    return "retrieval";
  }
  return "tool_call";
}

function extractToolInput(record: TeamHubMessageActivityRecord): unknown {
  const payload = nativePayload(record);
  const invocation = asObject(payload?.invocation);
  if (invocation) {
    return redactTracePayload({
      ...(invocation.server ? { server: invocation.server } : {}),
      ...(invocation.tool ? { tool: invocation.tool } : {}),
      ...(invocation.arguments !== undefined
        ? { arguments: invocation.arguments }
        : {}),
    });
  }
  if (payload?.input !== undefined) return redactTracePayload(payload.input);
  if (payload?.arguments !== undefined) {
    return redactTracePayload(payload.arguments);
  }
  if (payload?.args !== undefined) return redactTracePayload(payload.args);
  if (payload?.command !== undefined) {
    return redactTracePayload({ command: payload.command });
  }
  return redactTracePayload(payload ?? record.native_record);
}

function mapRedactedFields(
  fields: TeamHubMessageActivityRecord["redacted_fields"] | undefined,
): TraceRedactedField[] {
  if (!fields || fields.length === 0) return [];
  return fields.map((item) => ({
    path: item.path,
    reason: item.reason,
    ...(item.byte_count !== undefined ? { byteCount: item.byte_count } : {}),
  }));
}

function buildModelRequestSpans(
  usageEvent: TeamHubUsageUpdatedEvent | undefined,
  parentId: string,
): TraceSpan[] {
  if (!usageEvent) return [];
  const steps = usageEvent.steps ?? [];
  if (steps.length > 0) {
    return steps.map((step) => {
      const startedAtMs = step.started_at_unix_ms;
      const endedAtMs = step.responded_at_unix_ms;
      const durationMs =
        startedAtMs !== undefined && endedAtMs !== undefined
          ? Math.max(0, endedAtMs - startedAtMs)
          : undefined;
      const ttftMs =
        startedAtMs !== undefined && step.first_item_at_unix_ms !== undefined
          ? Math.max(0, step.first_item_at_unix_ms - startedAtMs)
          : undefined;
      return {
        id: `model-step-${step.sequence}`,
        parentId,
        kind: "model_request",
        name: step.model
          ? `Model request #${step.sequence} (${step.model})`
          : `Model request #${step.sequence}`,
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(step.model ? { model: step.model } : {}),
        tokens: {
          input: Math.max(0, step.usage.input),
          cacheRead: Math.max(0, step.usage.cache_read),
          cacheWrite: Math.max(0, step.usage.cache_write),
          output: Math.max(0, step.usage.output),
          ...(step.usage.reasoning !== undefined
            ? { reasoning: Math.max(0, step.usage.reasoning) }
            : {}),
        },
        ...(step.kv_hit_ratio !== undefined
          ? { kvHitRatio: step.kv_hit_ratio }
          : {}),
        ...(step.kv_degraded_reason
          ? { kvDegradedReason: step.kv_degraded_reason }
          : {}),
        metadata: {
          sequence: step.sequence,
          granularity: step.granularity,
          ...(step.cumulative_kv_hit_ratio !== undefined
            ? { cumulativeKvHitRatio: step.cumulative_kv_hit_ratio }
            : {}),
        },
        rawPayload: redactTracePayload(step),
        children: [],
      };
    });
  }

  const startedAtMs = usageEvent.started_at_unix_ms;
  const endedAtMs = usageEvent.responded_at_unix_ms;
  const durationMs =
    startedAtMs !== undefined && endedAtMs !== undefined
      ? Math.max(0, endedAtMs - startedAtMs)
      : undefined;
  const ttftMs =
    startedAtMs !== undefined && usageEvent.first_item_at_unix_ms !== undefined
      ? Math.max(0, usageEvent.first_item_at_unix_ms - startedAtMs)
      : undefined;
  const counts = usageEvent.cumulative_usage ?? usageEvent.last_usage;
  return [
    {
      id: "model-step-1",
      parentId,
      kind: "model_request",
      name: usageEvent.model
        ? `Model request (${usageEvent.model})`
        : "Model request",
      status: "ok",
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(endedAtMs !== undefined ? { endedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(usageEvent.model ? { model: usageEvent.model } : {}),
      tokens: {
        input: Math.max(0, counts.input),
        cacheRead: Math.max(0, counts.cache_read),
        cacheWrite: Math.max(0, counts.cache_write),
        output: Math.max(0, counts.output),
        ...(counts.reasoning !== undefined
          ? { reasoning: Math.max(0, counts.reasoning) }
          : {}),
      },
      ...(usageEvent.kv_hit_ratio !== undefined
        ? { kvHitRatio: usageEvent.kv_hit_ratio }
        : {}),
      ...(usageEvent.kv_degraded_reason
        ? { kvDegradedReason: usageEvent.kv_degraded_reason }
        : {}),
      rawPayload: redactTracePayload(usageEvent),
      children: [],
    },
  ];
}

export interface BuildRunTraceInput {
  readonly traceId: string;
  readonly roomId: string;
  readonly messageId?: string;
  readonly agentName: string;
  readonly runCreatedAt?: string;
  readonly runUpdatedAt?: string;
  readonly runStatus?: "active" | "completed" | "aborted";
  readonly presentationEvents?: readonly TeamHubRuntimePresentationEventRecord[];
  readonly activityLog?: TeamHubMessageActivityLog;
  readonly clientId?: string;
}

export function buildRunTraceView(input: BuildRunTraceInput): RunTraceView {
  const rootId = `turn:${input.traceId}`;
  const events = input.presentationEvents ?? [];
  const usageEvent = latestRuntimeUsageEvent(events);
  const stoppedEvent = runtimeStoppedEvent(events);
  const children: TraceSpan[] = [];

  // 1. Prompt assembly / sanitized Instructions block span.
  const instructions = input.activityLog?.instructions;
  const instructionsStatus = instructions
    ? instructions.status === "available"
      ? "available"
      : "unavailable"
    : "omitted";
  if (instructions) {
    const blocks = instructions.blocks ?? [];
    const totalChars = blocks.reduce((acc, b) => acc + b.text.length, 0);
    const firstTs = parseMs(blocks[0]?.timestamp);
    children.push({
      id: `${rootId}:prompt`,
      parentId: rootId,
      kind: "prompt_assembly",
      name:
        blocks.length === 1
          ? "Prompt & instructions (1 block)"
          : blocks.length > 1
            ? `Prompt & instructions (${blocks.length} blocks)`
            : "Prompt & instructions",
      status: instructions.status === "available" ? "ok" : "canceled",
      ...(firstTs !== undefined ? { startedAtMs: firstTs } : {}),
      inputPreview: blocks.map((block) => ({
        record_ordinal: block.record_ordinal,
        record_type: block.record_type,
        field: block.field,
        text: redactTraceText(block.text),
      })),
      metadata: {
        status: instructions.status,
        source: instructions.source,
        blockCount: blocks.length,
        totalChars,
        ...(instructions.reason ? { reason: instructions.reason } : {}),
      },
      rawPayload: redactTracePayload(instructions),
      children: [],
    });
  }

  // 2. Model request step spans from usage.updated.
  const modelSpans = buildModelRequestSpans(usageEvent, rootId);
  children.push(...modelSpans);

  // 3. Native runtime records (reasoning, tools, MCP, compaction) indexed with results.
  const seenToolIds = new Set<string>();
  const nativeRecords =
    input.activityLog?.status === "available" ? input.activityLog.records : [];
  const indexed = indexToolCalls(nativeRecords);
  for (const entry of indexed) {
    const { record, result, position } = entry;
    if (record.category === "tool_call") {
      if (record.tool_call_id) seenToolIds.add(record.tool_call_id);
      const kind = inferToolSpanKind(record);
      const payload = nativePayload(record);
      const invocation = asObject(payload?.invocation);
      const server = stringValue(invocation?.server);
      const toolName =
        stringValue(invocation?.tool) ?? record.tool_name ?? "tool";
      const displayName = server ? `${server}.${toolName}` : toolName;
      const startedAtMs = parseMs(record.timestamp);
      const endedAtMs = parseMs(result?.timestamp);
      const durationMs = pairDurationMs(record, result);
      const failed = nativeToolResultFailed(result ?? record);
      const redacted = [
        ...mapRedactedFields(record.redacted_fields),
        ...mapRedactedFields(result?.redacted_fields),
      ];
      children.push({
        id: `native-tool:${record.tool_call_id ?? position}`,
        parentId: rootId,
        kind,
        name: displayName,
        status: failed ? "error" : "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        inputPreview: extractToolInput(record),
        outputPreview: result
          ? redactTracePayload(nativeOutput(result) ?? result.native_record)
          : undefined,
        metadata: {
          ordinal: record.ordinal,
          nativeType: record.native_type,
          ...(record.tool_call_id ? { toolCallId: record.tool_call_id } : {}),
          ...(server ? { mcpServer: server } : {}),
        },
        ...(redacted.length > 0 ? { redactedFields: redacted } : {}),
        rawPayload: redactTracePayload(
          result ? { call: record, result } : record,
        ),
        children: [],
      });
    } else if (record.category === "reasoning") {
      const startedAtMs = parseMs(record.timestamp);
      const redacted = mapRedactedFields(record.redacted_fields);
      children.push({
        id: `native-reasoning:${record.ordinal}:${position}`,
        parentId: rootId,
        kind: "reasoning",
        name: "Reasoning step",
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        outputPreview: redactTracePayload(record.native_record),
        ...(redacted.length > 0 ? { redactedFields: redacted } : {}),
        rawPayload: redactTracePayload(record),
        children: [],
      });
    } else if (record.category === "compaction") {
      const info = extractCompactionInfo(record);
      const startedAtMs = parseMs(record.timestamp);
      children.push({
        id: `native-compaction:${record.ordinal}:${position}`,
        parentId: rootId,
        kind: "compaction",
        name: "Context compaction",
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        metadata: {
          ...(info.preTokens !== undefined
            ? { preTokens: info.preTokens }
            : {}),
          ...(info.postTokens !== undefined
            ? { postTokens: info.postTokens }
            : {}),
        },
        outputPreview: info.summary ? redactTraceText(info.summary) : undefined,
        rawPayload: redactTracePayload(record),
        children: [],
      });
    }
  }

  // 4. Presentation events for live/non-transcript activities, delivery, and failures.
  const activityStarts = new Map<
    string,
    {
      readonly kind: TraceSpanKind;
      readonly name: string;
      readonly startedAtMs?: number;
      readonly content?: unknown;
      detail?: string;
      endedAtMs?: number;
      outcome?: "completed" | "succeeded" | "failed" | "canceled" | "declined";
    }
  >();

  for (const record of events) {
    const ev = record.event;
    const evTimeMs = parseMs(record.created_at);
    if (ev.type === "activity.started") {
      if (seenToolIds.has(ev.activity_id)) continue;
      activityStarts.set(ev.activity_id, {
        kind: inferToolSpanKind(undefined, ev.title),
        name: redactTraceText(ev.title),
        startedAtMs: evTimeMs,
        content: ev.content ? redactTracePayload(ev.content) : undefined,
      });
    } else if (ev.type === "activity.updated") {
      const existing = activityStarts.get(ev.activity_id);
      if (existing && ev.detail) {
        existing.detail = redactTraceText(ev.detail);
      }
    } else if (ev.type === "activity.finished") {
      const existing = activityStarts.get(ev.activity_id);
      if (existing) {
        existing.endedAtMs = evTimeMs;
        existing.outcome = ev.outcome;
      }
    } else if (ev.type === "presentation.output_created") {
      children.push({
        id: `delivery:${record.event_ordinal}`,
        parentId: rootId,
        kind: "delivery",
        name: `Output delivered (${ev.output_kind})`,
        status: "ok",
        ...(evTimeMs !== undefined ? { startedAtMs: evTimeMs } : {}),
        metadata: {
          outputId: ev.output_id,
          outputKind: ev.output_kind,
          surface: ev.surface,
        },
        rawPayload: redactTracePayload(record),
        children: [],
      });
    } else if (
      ev.type === "status.changed" &&
      ev.status === "stopped" &&
      ev.outcome === "failed"
    ) {
      children.push({
        id: `error:${record.event_ordinal}`,
        parentId: rootId,
        kind: "error",
        name: ev.failure?.code
          ? `Run failed (${ev.failure.code})`
          : "Run failed",
        status: "error",
        ...(evTimeMs !== undefined ? { startedAtMs: evTimeMs } : {}),
        outputPreview: ev.failure?.detail
          ? redactTraceText(ev.failure.detail)
          : undefined,
        metadata: ev.failure
          ? {
              code: ev.failure.code,
              ...(ev.failure.runtime_type
                ? { runtimeType: ev.failure.runtime_type }
                : {}),
            }
          : undefined,
        rawPayload: redactTracePayload(record),
        children: [],
      });
    }
  }

  for (const [activityId, act] of activityStarts) {
    const durationMs =
      act.startedAtMs !== undefined && act.endedAtMs !== undefined
        ? Math.max(0, act.endedAtMs - act.startedAtMs)
        : undefined;
    children.push({
      id: `live-activity:${activityId}`,
      parentId: rootId,
      kind: act.kind,
      name: act.name,
      status: mapOutcomeStatus(act.outcome),
      ...(act.startedAtMs !== undefined
        ? { startedAtMs: act.startedAtMs }
        : {}),
      ...(act.endedAtMs !== undefined ? { endedAtMs: act.endedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(act.content !== undefined ? { inputPreview: act.content } : {}),
      ...(act.detail !== undefined ? { outputPreview: act.detail } : {}),
      metadata: { activityId },
      children: [],
    });
  }

  children.sort((a, b) => {
    const left = a.startedAtMs ?? Number.MAX_SAFE_INTEGER;
    const right = b.startedAtMs ?? Number.MAX_SAFE_INTEGER;
    if (left !== right) return left - right;
    return a.id.localeCompare(b.id);
  });

  // Compute aggregate timings and totals.
  const allStartCandidates = [
    parseMs(input.runCreatedAt),
    usageEvent?.started_at_unix_ms,
    ...children.map((c) => c.startedAtMs),
  ].filter((v): v is number => v !== undefined);
  const allEndCandidates = [
    parseMs(input.runUpdatedAt),
    usageEvent?.responded_at_unix_ms,
    ...children.map((c) => c.endedAtMs ?? c.startedAtMs),
  ].filter((v): v is number => v !== undefined);

  const startedAtMs =
    allStartCandidates.length > 0 ? Math.min(...allStartCandidates) : undefined;
  const endedAtMs =
    allEndCandidates.length > 0 ? Math.max(...allEndCandidates) : undefined;
  const totalDurationMs =
    startedAtMs !== undefined && endedAtMs !== undefined
      ? Math.max(0, endedAtMs - startedAtMs)
      : undefined;
  const ttftMs =
    usageEvent?.started_at_unix_ms !== undefined &&
    usageEvent.first_item_at_unix_ms !== undefined
      ? Math.max(
          0,
          usageEvent.first_item_at_unix_ms - usageEvent.started_at_unix_ms,
        )
      : undefined;

  const counts = usageEvent?.cumulative_usage ?? usageEvent?.last_usage;
  const model = usageEvent?.model ?? modelSpans[0]?.model;
  const runtimeType =
    input.activityLog?.provider_kind &&
    input.activityLog.provider_kind !== "unknown"
      ? input.activityLog.provider_kind
      : stoppedEvent?.failure?.runtime_type;
  const isLocalModel = Boolean(model && LOCAL_MODEL_HINT_RE.test(model));

  const status: RunTraceView["status"] =
    stoppedEvent?.outcome === "failed"
      ? "failed"
      : stoppedEvent?.outcome === "canceled"
        ? "canceled"
        : stoppedEvent?.outcome === "completed" ||
            input.runStatus === "completed"
          ? "completed"
          : input.runStatus === "aborted"
            ? "failed"
            : input.runStatus === "active"
              ? "running"
              : children.some((c) => c.status === "error")
                ? "failed"
                : "completed";

  const toolSpans = children.filter(
    (c) =>
      c.kind === "tool_call" || c.kind === "mcp_call" || c.kind === "retrieval",
  );
  const totals = {
    input: Math.max(0, counts?.input ?? 0),
    cacheRead: Math.max(0, counts?.cache_read ?? 0),
    cacheWrite: Math.max(0, counts?.cache_write ?? 0),
    output: Math.max(0, counts?.output ?? 0),
    reasoning: Math.max(0, counts?.reasoning ?? 0),
    requestCount: Math.max(usageEvent?.request_count ?? 0, modelSpans.length),
    toolCount: Math.max(usageEvent?.tool_count ?? 0, toolSpans.length),
    toolErrorCount: Math.max(
      usageEvent?.tool_error_count ?? 0,
      toolSpans.filter((c) => c.status === "error").length,
    ),
    ...(isLocalModel ? { estimatedCostUsd: "local_free" as const } : {}),
  };

  const rootSpan: TraceSpan = {
    id: rootId,
    parentId: null,
    kind: "turn",
    name: `${input.agentName} turn`,
    status:
      status === "failed"
        ? "error"
        : status === "canceled"
          ? "canceled"
          : status === "running"
            ? "running"
            : "ok",
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    ...(totalDurationMs !== undefined ? { durationMs: totalDurationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(model ? { model } : {}),
    tokens: {
      input: totals.input,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      output: totals.output,
      ...(totals.reasoning > 0 ? { reasoning: totals.reasoning } : {}),
    },
    ...(usageEvent?.cumulative_kv_hit_ratio !== undefined
      ? { kvHitRatio: usageEvent.cumulative_kv_hit_ratio }
      : usageEvent?.kv_hit_ratio !== undefined
        ? { kvHitRatio: usageEvent.kv_hit_ratio }
        : {}),
    metadata: {
      agentName: input.agentName,
      ...(runtimeType ? { runtimeType } : {}),
      instructionsStatus,
      spanCount: children.length,
    },
    children,
  };

  return {
    traceId: input.traceId,
    roomId: input.roomId,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    agentName: input.agentName,
    ...(runtimeType ? { runtimeType } : {}),
    ...(model ? { model } : {}),
    status,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    totals,
    instructionsStatus,
    rootSpan,
    ...(input.clientId ? { clientId: input.clientId } : {}),
  };
}

export function flattenTraceSpans(root: TraceSpan): TraceSpan[] {
  const result: TraceSpan[] = [];
  const visit = (span: TraceSpan) => {
    result.push(span);
    for (const child of span.children) {
      visit(child);
    }
  };
  visit(root);
  return result;
}

export function buildExportableTraceJson(
  trace: RunTraceView,
  options: TraceExportOptions = { includeIdentifiers: false },
) {
  return {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    safety: {
      read_only: true,
      replayed_actions: false,
      credentials_redacted: true,
    },
    trace: {
      ...(options.includeIdentifiers
        ? {
            trace_id: trace.traceId,
            room_id: trace.roomId,
            ...(trace.messageId ? { message_id: trace.messageId } : {}),
            ...(trace.clientId ? { client_id: trace.clientId } : {}),
          }
        : {}),
      agent: redactTraceText(trace.agentName),
      ...(trace.runtimeType ? { runtime_type: trace.runtimeType } : {}),
      ...(trace.model ? { model: trace.model } : {}),
      status: trace.status,
      ...(trace.totalDurationMs !== undefined
        ? { total_duration_ms: trace.totalDurationMs }
        : {}),
      ...(trace.ttftMs !== undefined ? { ttft_ms: trace.ttftMs } : {}),
      instructions_status: trace.instructionsStatus,
      totals: trace.totals,
      root_span: redactTracePayload(trace.rootSpan),
    },
  };
}
