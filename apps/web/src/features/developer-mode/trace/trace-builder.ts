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
  RunTraceStatus,
  RunTraceView,
  TraceExportOptions,
  TraceRedactedField,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
} from "./trace-types";

export const MAX_SPAN_PAYLOAD_BYTES = 64 * 1024;
const MAX_STRING_LEAF_CHARS = 32 * 1024;

const SECRET_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|cookie|credential|api[_-]?key|apikey|authorization|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|jwt)/i;

const NON_SECRET_KEY_NAMES = new Set([
  "credentialsredacted",
  "redactedfields",
  "redacted",
  "input",
  "output",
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

const IDENTIFIER_KEY_NAMES = new Set([
  "runid",
  "roomid",
  "messageid",
  "clientid",
  "installid",
  "computerid",
  "tenantid",
  "threadid",
  "turnid",
  "toolcallid",
  "outputid",
  "activityid",
  "traceid",
  "actorid",
  "agentactorid",
  "accountid",
  "serverurl",
  "updatefeedurl",
  "defaultupdatefeedurl",
  "paths",
  "userdata",
  "configfile",
  "logsdir",
  "updatesdir",
  "localhome",
]);

const LOCAL_MODEL_HINT_RE =
  /(?:^|[:/_-])(?:ollama|omlx|mlx|llama\.cpp|lmstudio|gguf|q4_k|q8_0|local)(?:$|[:/_-])/i;

export function redactTraceText(text: string): string {
  let out = text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/giu, "$1: [REDACTED]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
    .replace(
      /\b(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{3,})?/gu,
      "[REDACTED]",
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b/gu,
      "[REDACTED]",
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/gu,
      "[REDACTED]",
    )
    .replace(
      /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*[^\s,;]+/giu,
      "$1=[REDACTED]",
    );
  out = redactDiagnosticText(out);
  out = out
    .replace(
      /(?:\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|\/(?:private\/)?tmp|\/private\/var|\/var\/(?:lib|folders))(?:\/[^\s"'`<>]*)?/gu,
      "[REDACTED_PATH]",
    )
    .replace(/[A-Za-z]:\\Users\\[^\s"'`<>]*/gu, "[REDACTED_PATH]");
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
    const collapsed = key.toLowerCase().replaceAll(/[-_]/g, "");
    if (!NON_SECRET_KEY_NAMES.has(collapsed) && SECRET_KEY_RE.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = redactTracePayload(item, depth + 1);
    }
  }
  return result;
}

function estimateUtf8Bytes(text: string): number {
  return text.length * 2;
}

function clipBoundedPayload(
  value: unknown,
  maxBytes = MAX_SPAN_PAYLOAD_BYTES,
): { readonly value: unknown; readonly truncated: boolean } {
  if (value === undefined) return { value: undefined, truncated: false };
  if (typeof value === "string") {
    if (
      value.length <= MAX_STRING_LEAF_CHARS &&
      estimateUtf8Bytes(value) <= maxBytes
    ) {
      return { value, truncated: false };
    }
    const maxChars = Math.min(MAX_STRING_LEAF_CHARS, Math.floor(maxBytes / 2));
    return {
      value: `${value.slice(0, maxChars)}\n...[TRUNCATED]`,
      truncated: true,
    };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { value: "[UNSERIALIZABLE_PAYLOAD]", truncated: true };
  }
  if (serialized.length <= maxBytes) {
    return { value, truncated: false };
  }
  const preview = serialized.slice(0, Math.min(maxBytes, 16 * 1024));
  return {
    value: {
      truncated: true,
      original_bytes: serialized.length,
      preview: `${preview}...[TRUNCATED]`,
    },
    truncated: true,
  };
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

function inferToolSpanKindFromRecord(
  record: TeamHubMessageActivityRecord,
): TraceSpanKind {
  const payload = nativePayload(record);
  const invocation = asObject(payload?.invocation);
  const server = stringValue(invocation?.server);
  if (server || record.native_type.includes("mcp_tool_call")) {
    return "mcp_call";
  }
  const toolName = (
    stringValue(invocation?.tool) ??
    record.tool_name ??
    ""
  ).toLowerCase();
  if (
    toolName.startsWith("mcp:") ||
    toolName.startsWith("mcp_") ||
    record.native_type.includes("mcp")
  ) {
    return "mcp_call";
  }
  if (
    toolName.includes("retriev") ||
    toolName.includes("knowledge") ||
    toolName.includes("wiki") ||
    toolName.includes("memory")
  ) {
    return "retrieval";
  }
  return "tool_call";
}

function inferLiveActivitySpanKind(kind: string): TraceSpanKind {
  switch (kind) {
    case "mcp":
      return "mcp_call";
    case "retrieval":
    case "search":
      return "retrieval";
    default:
      return "tool_call";
  }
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
    return steps.map((step, index) => {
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
      const boundedRaw = clipBoundedPayload(redactTracePayload(step));
      return {
        id: `model-step:${step.sequence}:${index}`,
        parentId,
        kind: "model_request",
        name: step.model
          ? `#${step.sequence} (${redactTraceText(step.model)})`
          : `#${step.sequence}`,
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(step.model ? { model: redactTraceText(step.model) } : {}),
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
        rawPayload: boundedRaw.value,
        ...(boundedRaw.truncated ? { truncated: true } : {}),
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
  const boundedRaw = clipBoundedPayload(redactTracePayload(usageEvent));
  return [
    {
      id: "model-step:1:0",
      parentId,
      kind: "model_request",
      name: usageEvent.model
        ? `#1 (${redactTraceText(usageEvent.model)})`
        : "#1",
      status: "ok",
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(endedAtMs !== undefined ? { endedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(usageEvent.model ? { model: redactTraceText(usageEvent.model) } : {}),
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
      rawPayload: boundedRaw.value,
      ...(boundedRaw.truncated ? { truncated: true } : {}),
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
  readonly activityLoadError?: boolean;
  readonly eventsLoadError?: boolean;
  readonly clientId?: string;
}

export function buildRunTraceView(input: BuildRunTraceInput): RunTraceView {
  const rootId = `turn:${input.traceId}`;
  const events = input.presentationEvents ?? [];
  const usageEvent = latestRuntimeUsageEvent(events);
  const stoppedEvent = runtimeStoppedEvent(events);
  const children: TraceSpan[] = [];
  let anyTruncated = Boolean(
    input.activityLog?.truncated || input.activityLog?.instructions?.truncated,
  );

  // Determine run status strictly from explicit evidence (P1-7: never fabricate "completed").
  const hasOutputDelivery = events.some(
    (record) => record.event.type === "presentation.output_created",
  );
  const hasNativeRecords =
    input.activityLog?.status === "available" &&
    input.activityLog.records.length > 0;
  const activityUnavailable =
    input.activityLog !== undefined && input.activityLog.status !== "available";

  // 1. Model request step spans from usage.updated.
  const modelSpans = buildModelRequestSpans(usageEvent, rootId);
  children.push(...modelSpans);

  // 2. Native runtime records (reasoning, tools, MCP, compaction) with deterministic unique span IDs (P1-8).
  const seenToolIds = new Set<string>();
  const toolIdOccurrence = new Map<string, number>();
  let nativeToolCount = 0;
  let nativeToolErrorCount = 0;

  const nativeRecords =
    input.activityLog?.status === "available" ? input.activityLog.records : [];
  const indexed = indexToolCalls(nativeRecords);
  const provisionalRunActive = !stoppedEvent && input.runStatus === "active";

  for (const entry of indexed) {
    const { record, result, position } = entry;
    if (record.category === "tool_call") {
      nativeToolCount += 1;
      if (record.tool_call_id) seenToolIds.add(record.tool_call_id);
      const occKey = record.tool_call_id ?? `pos:${position}`;
      const occ = (toolIdOccurrence.get(occKey) ?? 0) + 1;
      toolIdOccurrence.set(occKey, occ);

      const kind = inferToolSpanKindFromRecord(record);
      const payload = nativePayload(record);
      const invocation = asObject(payload?.invocation);
      const server = stringValue(invocation?.server);
      const toolName =
        stringValue(invocation?.tool) ?? record.tool_name ?? "tool";
      const displayName = redactTraceText(
        server ? `${server}.${toolName}` : toolName,
      );
      const startedAtMs = parseMs(record.timestamp);
      const endedAtMs = parseMs(result?.timestamp);
      const durationMs = pairDurationMs(record, result);
      const failed = result
        ? nativeToolResultFailed(result)
        : nativeToolResultFailed(record);

      // P1-8: Missing tool result must NEVER be marked "ok".
      const spanStatus: TraceSpanStatus = failed
        ? "error"
        : result !== undefined
          ? "ok"
          : provisionalRunActive
            ? "running"
            : "incomplete";
      if (spanStatus === "error") nativeToolErrorCount += 1;

      const redacted = [
        ...mapRedactedFields(record.redacted_fields),
        ...mapRedactedFields(result?.redacted_fields),
      ];
      const boundedInput = clipBoundedPayload(extractToolInput(record));
      const boundedOutput = result
        ? clipBoundedPayload(
            redactTracePayload(nativeOutput(result) ?? result.native_record),
          )
        : { value: undefined, truncated: false };
      const boundedRaw = clipBoundedPayload(
        redactTracePayload(result ? { call: record, result } : record),
      );
      const spanTruncated =
        boundedInput.truncated ||
        boundedOutput.truncated ||
        boundedRaw.truncated;
      if (spanTruncated) anyTruncated = true;

      children.push({
        id: record.tool_call_id
          ? `native-tool:${record.tool_call_id}#${occ}`
          : `native-tool:ord:${record.ordinal}:pos:${position}`,
        parentId: rootId,
        kind,
        name: displayName,
        status: spanStatus,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(boundedInput.value !== undefined
          ? { inputPreview: boundedInput.value }
          : {}),
        ...(boundedOutput.value !== undefined
          ? { outputPreview: boundedOutput.value }
          : {}),
        metadata: {
          ordinal: record.ordinal,
          nativeType: record.native_type,
          ...(record.tool_call_id ? { toolCallId: record.tool_call_id } : {}),
          ...(server ? { mcpServer: server } : {}),
          ...(result === undefined ? { missingResult: true } : {}),
        },
        ...(redacted.length > 0 ? { redactedFields: redacted } : {}),
        rawPayload: boundedRaw.value,
        ...(spanTruncated ? { truncated: true } : {}),
        children: [],
      });
    } else if (record.category === "reasoning") {
      const startedAtMs = parseMs(record.timestamp);
      const redacted = mapRedactedFields(record.redacted_fields);
      const boundedOutput = clipBoundedPayload(
        redactTracePayload(record.native_record),
      );
      if (boundedOutput.truncated) anyTruncated = true;
      children.push({
        id: `native-reasoning:${record.ordinal}:${position}`,
        parentId: rootId,
        kind: "reasoning",
        name: `#${record.ordinal}`,
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        outputPreview: boundedOutput.value,
        ...(redacted.length > 0 ? { redactedFields: redacted } : {}),
        rawPayload: boundedOutput.value,
        ...(boundedOutput.truncated ? { truncated: true } : {}),
        children: [],
      });
    } else if (record.category === "compaction") {
      const info = extractCompactionInfo(record);
      const startedAtMs = parseMs(record.timestamp);
      const boundedOutput = info.summary
        ? clipBoundedPayload(redactTraceText(info.summary))
        : { value: undefined, truncated: false };
      const boundedRaw = clipBoundedPayload(redactTracePayload(record));
      const spanTruncated = boundedOutput.truncated || boundedRaw.truncated;
      if (spanTruncated) anyTruncated = true;
      children.push({
        id: `native-compaction:${record.ordinal}:${position}`,
        parentId: rootId,
        kind: "compaction",
        name: `#${record.ordinal}`,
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
        ...(boundedOutput.value !== undefined
          ? { outputPreview: boundedOutput.value }
          : {}),
        rawPayload: boundedRaw.value,
        ...(spanTruncated ? { truncated: true } : {}),
        children: [],
      });
    }
  }

  // 3. Presentation events for live/non-transcript activities, delivery, and failures.
  // When native tool records are already present, avoid double-counting opaque
  // hashed local-computer activity IDs against native tool_calls (P1-8).
  const activityStarts = new Map<
    string,
    {
      readonly kind: TraceSpanKind;
      readonly rawKind: string;
      readonly name: string;
      readonly startedAtMs?: number;
      readonly content?: unknown;
      detail?: string;
      endedAtMs?: number;
      outcome?: "completed" | "succeeded" | "failed" | "canceled" | "declined";
      truncated?: boolean;
    }
  >();

  for (const record of events) {
    const ev = record.event;
    const evTimeMs = parseMs(record.created_at);
    if (ev.type === "activity.started") {
      if (seenToolIds.has(ev.activity_id)) continue;
      const isToolLikeActivity =
        ev.kind === "tool" ||
        ev.kind === "command" ||
        ev.kind === "read" ||
        ev.kind === "file_change" ||
        ev.kind === "search" ||
        ev.kind === "browse" ||
        ev.kind === "image";
      if (nativeToolCount > 0 && isToolLikeActivity) {
        continue;
      }
      const boundedContent = ev.content
        ? clipBoundedPayload(redactTracePayload(ev.content))
        : { value: undefined, truncated: false };
      if (boundedContent.truncated) anyTruncated = true;
      activityStarts.set(ev.activity_id, {
        kind: inferLiveActivitySpanKind(ev.kind),
        rawKind: ev.kind,
        name: redactTraceText(ev.title),
        startedAtMs: evTimeMs,
        content: boundedContent.value,
        truncated: boundedContent.truncated,
      });
    } else if (ev.type === "activity.updated") {
      const existing = activityStarts.get(ev.activity_id);
      if (existing && ev.detail) {
        const boundedDetail = clipBoundedPayload(redactTraceText(ev.detail));
        if (boundedDetail.truncated) {
          existing.truncated = true;
          anyTruncated = true;
        }
        existing.detail =
          typeof boundedDetail.value === "string"
            ? boundedDetail.value
            : JSON.stringify(boundedDetail.value);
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
        name: ev.output_kind,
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
        name: ev.failure?.code ?? "failed",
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

  let liveToolCount = 0;
  let liveToolErrorCount = 0;
  for (const [activityId, act] of activityStarts) {
    const durationMs =
      act.startedAtMs !== undefined && act.endedAtMs !== undefined
        ? Math.max(0, act.endedAtMs - act.startedAtMs)
        : undefined;
    const status = mapOutcomeStatus(act.outcome);
    liveToolCount += 1;
    if (status === "error") liveToolErrorCount += 1;
    children.push({
      id: `live-activity:${activityId}`,
      parentId: rootId,
      kind: act.kind,
      name: act.name,
      status,
      ...(act.startedAtMs !== undefined
        ? { startedAtMs: act.startedAtMs }
        : {}),
      ...(act.endedAtMs !== undefined ? { endedAtMs: act.endedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(act.content !== undefined ? { inputPreview: act.content } : {}),
      ...(act.detail !== undefined ? { outputPreview: act.detail } : {}),
      metadata: { activityId, activityKind: act.rawKind },
      ...(act.truncated ? { truncated: true } : {}),
      children: [],
    });
  }

  // Compute turn-scoped timing BEFORE adding session-level prompt_assembly (P1-8:
  // excludes previous-day session_meta timestamps so a 2s turn stays 2s).
  const turnStartCandidates = [
    parseMs(input.runCreatedAt),
    usageEvent?.started_at_unix_ms,
    ...events.map((ev) => parseMs(ev.created_at)),
    ...children.map((c) => c.startedAtMs),
  ].filter((v): v is number => v !== undefined);
  const turnEndCandidates = [
    parseMs(input.runUpdatedAt),
    usageEvent?.responded_at_unix_ms,
    ...events.map((ev) => parseMs(ev.created_at)),
    ...children.map((c) => c.endedAtMs ?? c.startedAtMs),
  ].filter((v): v is number => v !== undefined);

  const startedAtMs =
    turnStartCandidates.length > 0
      ? Math.min(...turnStartCandidates)
      : undefined;
  const endedAtMs =
    turnEndCandidates.length > 0 ? Math.max(...turnEndCandidates) : undefined;
  const totalDurationMs =
    startedAtMs !== undefined && endedAtMs !== undefined
      ? Math.max(0, endedAtMs - startedAtMs)
      : undefined;

  // 4. Prompt assembly / sanitized Instructions block span.
  // Keep timestamp only when it falls within the turn window (never let day-0
  // session_meta timestamps skew the waterfall or total duration).
  const instructions = input.activityLog?.instructions;
  const instructionsStatus = instructions
    ? instructions.status === "available"
      ? "available"
      : "unavailable"
    : "omitted";
  if (instructions) {
    const blocks = instructions.blocks ?? [];
    const totalChars = blocks.reduce((acc, b) => acc + b.text.length, 0);
    const turnInstructionTs = blocks
      .filter((b) => b.record_type !== "session_meta")
      .map((b) => parseMs(b.timestamp))
      .find(
        (ts): ts is number =>
          ts !== undefined &&
          (startedAtMs === undefined || ts >= startedAtMs - 5_000),
      );
    const boundedInput = clipBoundedPayload(
      blocks.map((block) => ({
        record_ordinal: block.record_ordinal,
        record_type: block.record_type,
        field: block.field,
        text: redactTraceText(block.text),
      })),
    );
    const boundedRaw = clipBoundedPayload(redactTracePayload(instructions));
    const spanTruncated =
      Boolean(instructions.truncated) ||
      boundedInput.truncated ||
      boundedRaw.truncated;
    if (spanTruncated) anyTruncated = true;

    children.push({
      id: `${rootId}:prompt`,
      parentId: rootId,
      kind: "prompt_assembly",
      name: `${blocks.length}`,
      status: instructions.status === "available" ? "ok" : "incomplete",
      ...(turnInstructionTs !== undefined
        ? { startedAtMs: turnInstructionTs }
        : startedAtMs !== undefined
          ? { startedAtMs }
          : {}),
      inputPreview: boundedInput.value,
      metadata: {
        status: instructions.status,
        source: instructions.source,
        blockCount: blocks.length,
        totalChars,
        ...(instructions.truncated ? { truncated: true } : {}),
        ...(instructions.reason ? { reason: instructions.reason } : {}),
      },
      rawPayload: boundedRaw.value,
      ...(spanTruncated ? { truncated: true } : {}),
      children: [],
    });
  }

  // Resolve final RunTraceStatus strictly from explicit evidence (P1-7).
  const status: RunTraceStatus = (() => {
    if (stoppedEvent?.outcome === "failed") return "failed";
    if (stoppedEvent?.outcome === "canceled") return "canceled";
    if (stoppedEvent?.outcome === "completed") return "completed";
    if (input.runStatus === "completed") return "completed";
    if (input.runStatus === "aborted") return "failed";
    if (input.runStatus === "active") return "running";
    if (input.activityLoadError || input.eventsLoadError) {
      return children.some((c) => c.status === "error")
        ? "failed"
        : "unavailable";
    }
    if (children.some((c) => c.status === "error")) return "failed";
    if (hasOutputDelivery) return "completed";
    if (activityUnavailable && events.length === 0) return "unavailable";
    if (!hasNativeRecords && events.length === 0) return "unknown";
    return "unknown";
  })();

  // Reconcile any lingering `running` child spans once the run is terminal (P1-8).
  const reconciledChildren: TraceSpan[] = children.map((child) => {
    if (child.status !== "running") return child;
    if (status === "canceled") return { ...child, status: "canceled" };
    if (status === "failed" || status === "completed") {
      return { ...child, status: "incomplete" };
    }
    return child;
  });

  reconciledChildren.sort((a, b) => {
    // Keep prompt_assembly first when tied at turn start.
    const left = a.startedAtMs ?? Number.MAX_SAFE_INTEGER;
    const right = b.startedAtMs ?? Number.MAX_SAFE_INTEGER;
    if (left !== right) return left - right;
    if (a.kind === "prompt_assembly" && b.kind !== "prompt_assembly") return -1;
    if (b.kind === "prompt_assembly" && a.kind !== "prompt_assembly") return 1;
    return a.id.localeCompare(b.id);
  });

  const ttftMs =
    usageEvent?.started_at_unix_ms !== undefined &&
    usageEvent.first_item_at_unix_ms !== undefined
      ? Math.max(
          0,
          usageEvent.first_item_at_unix_ms - usageEvent.started_at_unix_ms,
        )
      : undefined;

  const counts = usageEvent?.cumulative_usage ?? usageEvent?.last_usage;
  const rawModel = usageEvent?.model ?? modelSpans[0]?.model;
  const model = rawModel ? redactTraceText(rawModel) : undefined;
  const runtimeType =
    input.activityLog?.provider_kind &&
    input.activityLog.provider_kind !== "unknown"
      ? input.activityLog.provider_kind
      : stoppedEvent?.failure?.runtime_type;
  const isLocalModel = Boolean(model && LOCAL_MODEL_HINT_RE.test(model));

  const observedToolCount =
    nativeToolCount > 0 ? nativeToolCount : liveToolCount;
  const observedToolErrorCount =
    nativeToolCount > 0 ? nativeToolErrorCount : liveToolErrorCount;

  const totals = {
    input: Math.max(0, counts?.input ?? 0),
    cacheRead: Math.max(0, counts?.cache_read ?? 0),
    cacheWrite: Math.max(0, counts?.cache_write ?? 0),
    output: Math.max(0, counts?.output ?? 0),
    reasoning: Math.max(0, counts?.reasoning ?? 0),
    requestCount: Math.max(usageEvent?.request_count ?? 0, modelSpans.length),
    toolCount: Math.max(usageEvent?.tool_count ?? 0, observedToolCount),
    toolErrorCount: Math.max(
      usageEvent?.tool_error_count ?? 0,
      observedToolErrorCount,
    ),
    ...(isLocalModel ? { estimatedCostUsd: "local_free" as const } : {}),
  };

  const rootStatus: TraceSpanStatus =
    status === "failed"
      ? "error"
      : status === "canceled"
        ? "canceled"
        : status === "running"
          ? "running"
          : status === "completed"
            ? "ok"
            : "unknown";

  const rootSpan: TraceSpan = {
    id: rootId,
    parentId: null,
    kind: "turn",
    name: redactTraceText(input.agentName),
    status: rootStatus,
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
      agentName: redactTraceText(input.agentName),
      ...(runtimeType ? { runtimeType } : {}),
      instructionsStatus,
      spanCount: reconciledChildren.length,
      ...(anyTruncated ? { truncated: true } : {}),
    },
    ...(anyTruncated ? { truncated: true } : {}),
    children: reconciledChildren,
  };

  return {
    traceId: input.traceId,
    roomId: input.roomId,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    agentName: redactTraceText(input.agentName),
    ...(runtimeType ? { runtimeType } : {}),
    ...(model ? { model } : {}),
    status,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    totals,
    instructionsStatus,
    ...(anyTruncated ? { truncated: true } : {}),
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

function collectKnownIdentifiers(trace: RunTraceView): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length >= 4) {
      ids.add(value.trim());
    }
  };
  add(trace.traceId);
  add(trace.roomId);
  add(trace.messageId);
  add(trace.clientId);
  for (const span of flattenTraceSpans(trace.rootSpan)) {
    if (span.metadata) {
      for (const [k, v] of Object.entries(span.metadata)) {
        const collapsed = k.toLowerCase().replaceAll(/[-_]/g, "");
        if (IDENTIFIER_KEY_NAMES.has(collapsed)) {
          add(v);
        }
      }
    }
  }
  return [...ids].sort((a, b) => b.length - a.length);
}

function scrubIdentifierStrings(
  text: string,
  knownIds: readonly string[],
): string {
  let out = text;
  for (const id of knownIds) {
    if (id.length >= 4 && out.includes(id)) {
      out = out.replaceAll(id, "[REDACTED_ID]");
    }
  }
  return out;
}

function stripIdentifiersDeep(
  value: unknown,
  knownIds: readonly string[],
  depth = 0,
): unknown {
  if (depth > 16) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") {
    return scrubIdentifierStrings(value, knownIds);
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripIdentifiersDeep(item, knownIds, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const collapsed = key.toLowerCase().replaceAll(/[-_]/g, "");
    if (IDENTIFIER_KEY_NAMES.has(collapsed)) {
      continue;
    }
    out[key] = stripIdentifiersDeep(item, knownIds, depth + 1);
  }
  return out;
}

function anonymizeSpanTree(
  root: TraceSpan,
  knownIds: readonly string[],
): TraceSpan {
  const idMap = new Map<string, string>();
  let nextNum = 1;
  const assignIds = (span: TraceSpan) => {
    idMap.set(span.id, `span-${nextNum}`);
    nextNum += 1;
    for (const child of span.children) {
      assignIds(child);
    }
  };
  assignIds(root);

  const transform = (span: TraceSpan): TraceSpan => ({
    ...span,
    id: idMap.get(span.id) ?? "span-0",
    parentId: span.parentId ? (idMap.get(span.parentId) ?? null) : null,
    name: scrubIdentifierStrings(span.name, knownIds),
    ...(span.inputPreview !== undefined
      ? { inputPreview: stripIdentifiersDeep(span.inputPreview, knownIds) }
      : {}),
    ...(span.outputPreview !== undefined
      ? { outputPreview: stripIdentifiersDeep(span.outputPreview, knownIds) }
      : {}),
    ...(span.metadata !== undefined
      ? {
          metadata: stripIdentifiersDeep(span.metadata, knownIds) as Record<
            string,
            unknown
          >,
        }
      : {}),
    ...(span.rawPayload !== undefined
      ? { rawPayload: stripIdentifiersDeep(span.rawPayload, knownIds) }
      : {}),
    children: span.children.map(transform),
  });

  return transform(root);
}

/**
 * Exports a strictly redacted JSON document for a trace (P1-3, P1-4).
 * - Default (`includeIdentifiers: false`) strips all local/room/run/message/
 *   tool/turn identifiers recursively and renumbers all span IDs (`span-1..N`).
 * - Redacts the ENTIRE exported structure while preserving primitive types
 *   such as `safety.credentials_redacted === true`.
 */
export function buildExportableTraceJson(
  trace: RunTraceView,
  options: TraceExportOptions = { includeIdentifiers: false },
) {
  const knownIds = options.includeIdentifiers
    ? []
    : collectKnownIdentifiers(trace);
  const preparedRoot = options.includeIdentifiers
    ? trace.rootSpan
    : anonymizeSpanTree(trace.rootSpan, knownIds);

  const rawExport = {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    safety: {
      read_only: true,
      replayed_actions: false,
      credentials_redacted: true,
      identifiers_included: options.includeIdentifiers,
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
      agent: trace.agentName,
      ...(trace.runtimeType ? { runtime_type: trace.runtimeType } : {}),
      ...(trace.model ? { model: trace.model } : {}),
      status: trace.status,
      ...(trace.totalDurationMs !== undefined
        ? { total_duration_ms: trace.totalDurationMs }
        : {}),
      ...(trace.ttftMs !== undefined ? { ttft_ms: trace.ttftMs } : {}),
      instructions_status: trace.instructionsStatus,
      ...(trace.truncated ? { truncated: true } : {}),
      totals: trace.totals,
      root_span: preparedRoot,
    },
  };

  return redactTracePayload(rawExport) as typeof rawExport;
}

export interface DebugSnapshotAboutInput {
  readonly appVersion?: string;
  readonly shellVersion?: string;
  readonly electronVersion?: string;
  readonly chromeVersion?: string;
  readonly nodeVersion?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly serverMode?: string;
  readonly daemonRuntime?: string;
  readonly daemonBridge?: string;
  readonly activeOperations?: number;
}

export interface BuildDebugSnapshotInput {
  readonly includeIdentifiers?: boolean;
  readonly clientId?: string;
  readonly developerMode: {
    readonly enabled: boolean;
    readonly isDesktop: boolean;
    readonly cdpEnabled: boolean;
    readonly cdpPort: number;
    readonly cdpRuntime: {
      readonly active: boolean;
      readonly host: string;
      readonly port?: number;
      readonly source: string;
      readonly bindState: string;
    };
  };
  readonly airgapEnabled: boolean;
  readonly about?: DebugSnapshotAboutInput | null;
  readonly recentTraceCount: number;
  readonly failedRuns: ReadonlyArray<{
    readonly run_id: string;
    readonly agent?: { readonly display_name?: string };
    readonly status: string;
    readonly stop_reason?: string;
    readonly failure?: {
      readonly code?: string;
      readonly detail?: string;
      readonly runtime_type?: string;
    };
    readonly updated_at?: string;
  }>;
}

/**
 * Builds a strictly allowlisted and recursively redacted Debug Panel snapshot
 * (P1-3, P1-4). Omits local paths, server URLs, install/computer/client/run IDs
 * unless `includeIdentifiers: true` is explicitly passed.
 */
export function buildExportableDebugSnapshot(input: BuildDebugSnapshotInput) {
  const includeIds = Boolean(input.includeIdentifiers);
  const knownIds: string[] = [];
  if (!includeIds) {
    if (input.clientId && input.clientId.length >= 4) {
      knownIds.push(input.clientId);
    }
    for (const run of input.failedRuns) {
      if (run.run_id && run.run_id.length >= 4) knownIds.push(run.run_id);
    }
  }

  // Strict allowlist of non-sensitive runtime metadata from Desktop About.
  const safeAbout = input.about
    ? {
        ...(input.about.appVersion
          ? { app_version: input.about.appVersion }
          : {}),
        ...(input.about.shellVersion
          ? { shell_version: input.about.shellVersion }
          : {}),
        ...(input.about.electronVersion
          ? { electron_version: input.about.electronVersion }
          : {}),
        ...(input.about.chromeVersion
          ? { chrome_version: input.about.chromeVersion }
          : {}),
        ...(input.about.nodeVersion
          ? { node_version: input.about.nodeVersion }
          : {}),
        ...(input.about.platform ? { platform: input.about.platform } : {}),
        ...(input.about.arch ? { arch: input.about.arch } : {}),
        ...(input.about.serverMode
          ? { server_mode: input.about.serverMode }
          : {}),
        ...(input.about.daemonRuntime
          ? { daemon_runtime: input.about.daemonRuntime }
          : {}),
        ...(input.about.daemonBridge
          ? { daemon_bridge: input.about.daemonBridge }
          : {}),
        ...(input.about.activeOperations !== undefined
          ? { active_operations: input.about.activeOperations }
          : {}),
      }
    : null;

  const rawSnapshot = {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    safety: {
      read_only: true,
      credentials_redacted: true,
      identifiers_included: includeIds,
    },
    ...(includeIds && input.clientId ? { client_id: input.clientId } : {}),
    developer_mode: {
      enabled: input.developerMode.enabled,
      is_desktop: input.developerMode.isDesktop,
      cdp_enabled: input.developerMode.cdpEnabled,
      cdp_port: input.developerMode.cdpPort,
      cdp_runtime: {
        active: input.developerMode.cdpRuntime.active,
        host: input.developerMode.cdpRuntime.host,
        ...(input.developerMode.cdpRuntime.port !== undefined
          ? { port: input.developerMode.cdpRuntime.port }
          : {}),
        source: input.developerMode.cdpRuntime.source,
        bind_state: input.developerMode.cdpRuntime.bindState,
      },
    },
    airgap_enabled: input.airgapEnabled,
    about: safeAbout,
    recent_trace_count: input.recentTraceCount,
    failed_run_count: input.failedRuns.length,
    recent_failed_runs: input.failedRuns.slice(0, 10).map((run, index) => ({
      ...(includeIds ? { run_id: run.run_id } : { index: index + 1 }),
      ...(run.agent?.display_name ? { agent: run.agent.display_name } : {}),
      status: run.status,
      ...(run.stop_reason ? { stop_reason: run.stop_reason } : {}),
      ...(run.failure
        ? {
            failure: {
              ...(run.failure.code ? { code: run.failure.code } : {}),
              ...(run.failure.detail ? { detail: run.failure.detail } : {}),
              ...(run.failure.runtime_type
                ? { runtime_type: run.failure.runtime_type }
                : {}),
            },
          }
        : {}),
      ...(run.updated_at ? { updated_at: run.updated_at } : {}),
    })),
  };

  const sanitized = includeIds
    ? rawSnapshot
    : stripIdentifiersDeep(rawSnapshot, knownIds);
  return redactTracePayload(sanitized) as typeof rawSnapshot;
}
