import { useEffect, useMemo } from "react";

import { latestRuntimeUsageEvent } from "@/features/rooms/runtime-status/runtime-presentation-events";
import { isRunWorking } from "@/features/teamhub/run-status";
import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

import {
  hasRenderableReplyTelemetry,
  upsertMessageReplyTelemetry,
  type LiveReplyTelemetryEntry,
} from "./reply-telemetry-store";

const MIN_CLIENT_DECODE_MS = 50;
const MIN_CLIENT_DECODE_OUTPUT_TOKENS = 2;
const FALLBACK_MESSAGE_LEAD_MS = 2_000;
const FALLBACK_MESSAGE_TRAIL_MS = 15_000;

const LOCAL_ENGINES = new Set(["llama.cpp", "polystrata", "omlx", "mlx"]);

function isLocalModelName(model: string | undefined): boolean {
  if (!model) return false;
  const lower = model.trim().toLowerCase();
  return (
    lower === "pi-default" ||
    lower === "localmodels/localmodels-agent" ||
    lower.startsWith("localmodels-lib-") ||
    lower.startsWith("localmodels-library/") ||
    lower.startsWith("omlx/") ||
    lower.startsWith("mlx/")
  );
}

function inferLocalFlag(
  usageEvent: TeamHubUsageUpdatedEvent,
  model: string | undefined,
): boolean | undefined {
  if (typeof usageEvent.is_local === "boolean") {
    return usageEvent.is_local;
  }
  const engine = usageEvent.engine?.trim().toLowerCase();
  if (engine && LOCAL_ENGINES.has(engine)) {
    return true;
  }
  if (isLocalModelName(model)) {
    return true;
  }
  if (engine) {
    return false;
  }
  return undefined;
}

function deriveHonestSpeed(
  usageEvent: TeamHubUsageUpdatedEvent,
  cumulativeOutput: number,
): {
  readonly decodeMs?: number;
  readonly tokensPerSecond?: number;
} {
  const explicitDecode =
    typeof usageEvent.decode_ms === "number" &&
    Number.isFinite(usageEvent.decode_ms) &&
    usageEvent.decode_ms > 0
      ? Math.round(usageEvent.decode_ms)
      : undefined;
  const explicitTps =
    typeof usageEvent.tokens_per_second === "number" &&
    Number.isFinite(usageEvent.tokens_per_second) &&
    usageEvent.tokens_per_second > 0
      ? Math.round(usageEvent.tokens_per_second * 100) / 100
      : undefined;

  if (explicitDecode !== undefined || explicitTps !== undefined) {
    const derivedTps =
      explicitTps ??
      (explicitDecode !== undefined && cumulativeOutput > 0
        ? Math.round((cumulativeOutput / (explicitDecode / 1000)) * 100) / 100
        : undefined);
    return {
      ...(explicitDecode !== undefined ? { decodeMs: explicitDecode } : {}),
      ...(derivedTps !== undefined ? { tokensPerSecond: derivedTps } : {}),
    };
  }

  const steps = usageEvent.steps ?? [];
  if (steps.length > 0) {
    let weightedDecodeMs = 0;
    let weightedOutput = 0;
    for (const step of steps) {
      const stepOutput = Math.max(0, step.usage.output);
      if (
        typeof step.decode_ms === "number" &&
        Number.isFinite(step.decode_ms) &&
        step.decode_ms > 0 &&
        stepOutput > 0
      ) {
        weightedDecodeMs += step.decode_ms;
        weightedOutput += stepOutput;
        continue;
      }
      if (
        step.granularity === "delta" &&
        step.first_item_at_unix_ms !== undefined &&
        step.responded_at_unix_ms >= step.first_item_at_unix_ms
      ) {
        const deltaMs = step.responded_at_unix_ms - step.first_item_at_unix_ms;
        if (
          deltaMs >= MIN_CLIENT_DECODE_MS &&
          stepOutput >= MIN_CLIENT_DECODE_OUTPUT_TOKENS
        ) {
          weightedDecodeMs += deltaMs;
          weightedOutput += stepOutput;
        }
      }
    }
    if (weightedDecodeMs > 0 && weightedOutput > 0) {
      return {
        decodeMs: Math.round(weightedDecodeMs),
        tokensPerSecond:
          Math.round((weightedOutput / (weightedDecodeMs / 1000)) * 100) / 100,
      };
    }
    return {};
  }

  if (
    usageEvent.granularity === "delta" &&
    usageEvent.request_count <= 1 &&
    usageEvent.first_item_at_unix_ms !== undefined &&
    usageEvent.responded_at_unix_ms !== undefined &&
    usageEvent.responded_at_unix_ms >= usageEvent.first_item_at_unix_ms
  ) {
    const deltaMs =
      usageEvent.responded_at_unix_ms - usageEvent.first_item_at_unix_ms;
    if (
      deltaMs >= MIN_CLIENT_DECODE_MS &&
      cumulativeOutput >= MIN_CLIENT_DECODE_OUTPUT_TOKENS
    ) {
      return {
        decodeMs: Math.round(deltaMs),
        tokensPerSecond:
          Math.round((cumulativeOutput / (deltaMs / 1000)) * 100) / 100,
      };
    }
  }
  return {};
}

export function buildReplyTelemetryFromUsageEvent(
  usageEvent: TeamHubUsageUpdatedEvent,
  runStatus: TeamHubRunStatus,
): TeamHubMessageReplyTelemetry | undefined {
  const counts =
    usageEvent.cumulative_usage.input > 0 ||
    usageEvent.cumulative_usage.output > 0 ||
    usageEvent.cumulative_usage.cache_read > 0 ||
    usageEvent.cumulative_usage.cache_write > 0
      ? usageEvent.cumulative_usage
      : usageEvent.last_usage;

  const inputTokens = Math.max(0, counts.input);
  const outputTokens = Math.max(0, counts.output);
  const cacheReadTokens = Math.max(0, counts.cache_read);
  const cacheWriteTokens = Math.max(0, counts.cache_write);
  const reasoningTokens = Math.max(0, counts.reasoning ?? 0);
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = promptTotal + outputTokens;

  const startedMs = usageEvent.started_at_unix_ms;
  const firstItemMs = usageEvent.first_item_at_unix_ms;
  const respondedMs = usageEvent.responded_at_unix_ms;
  const durationMs =
    startedMs !== undefined &&
    respondedMs !== undefined &&
    respondedMs >= startedMs
      ? Math.round(respondedMs - startedMs)
      : undefined;
  const ttftMs =
    startedMs !== undefined &&
    firstItemMs !== undefined &&
    firstItemMs >= startedMs
      ? Math.round(firstItemMs - startedMs)
      : undefined;

  const speed = deriveHonestSpeed(usageEvent, outputTokens);

  let cacheHitRatio: number | undefined;
  if (promptTotal > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0)) {
    if (
      typeof usageEvent.cumulative_kv_hit_ratio === "number" &&
      Number.isFinite(usageEvent.cumulative_kv_hit_ratio)
    ) {
      cacheHitRatio = Math.min(
        1,
        Math.max(0, usageEvent.cumulative_kv_hit_ratio),
      );
    } else if (
      usageEvent.request_count <= 1 &&
      typeof usageEvent.kv_hit_ratio === "number" &&
      Number.isFinite(usageEvent.kv_hit_ratio)
    ) {
      cacheHitRatio = Math.min(1, Math.max(0, usageEvent.kv_hit_ratio));
    } else {
      cacheHitRatio = Math.min(1, Math.max(0, cacheReadTokens / promptTotal));
    }
  } else if (
    promptTotal > 0 &&
    typeof usageEvent.cumulative_kv_hit_ratio === "number" &&
    Number.isFinite(usageEvent.cumulative_kv_hit_ratio) &&
    usageEvent.cumulative_kv_hit_ratio > 0
  ) {
    cacheHitRatio = Math.min(1, usageEvent.cumulative_kv_hit_ratio);
  }

  const model = usageEvent.model?.trim() || undefined;
  const engine = usageEvent.engine?.trim() || undefined;
  const isLocal = inferLocalFlag(usageEvent, model);
  const final = usageEvent.final ?? !isRunWorking(runStatus);

  const telemetry: TeamHubMessageReplyTelemetry = {
    ...(model !== undefined ? { model } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(isLocal !== undefined ? { is_local: isLocal } : {}),
    ...(usageEvent.granularity !== undefined
      ? { granularity: usageEvent.granularity }
      : {}),
    ...(totalTokens > 0
      ? {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: totalTokens,
          ...(cacheReadTokens > 0
            ? { cache_read_tokens: cacheReadTokens }
            : {}),
          ...(cacheWriteTokens > 0
            ? { cache_write_tokens: cacheWriteTokens }
            : {}),
          ...(reasoningTokens > 0 ? { reasoning_tokens: reasoningTokens } : {}),
        }
      : {}),
    ...(cacheHitRatio !== undefined ? { cache_hit_ratio: cacheHitRatio } : {}),
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(ttftMs !== undefined ? { ttft_ms: ttftMs } : {}),
    ...(speed.decodeMs !== undefined ? { decode_ms: speed.decodeMs } : {}),
    ...(speed.tokensPerSecond !== undefined
      ? { tokens_per_second: speed.tokensPerSecond }
      : {}),
    ...(usageEvent.request_count > 0
      ? { step_count: usageEvent.request_count }
      : {}),
    ...(usageEvent.tool_count > 0 ? { tool_count: usageEvent.tool_count } : {}),
    final,
    run_id: runStatus.run_id,
  };

  return hasRenderableReplyTelemetry(telemetry) ? telemetry : undefined;
}

function isEligibleFinalReplyMessage(message: TeamHubMessage): boolean {
  return (
    message.author.kind === "agent" &&
    message.message_kind === "conversation" &&
    !message.card &&
    !message.continues
  );
}

export interface DeriveRoomReplyTelemetryInput {
  readonly roomId: string;
  readonly messages: readonly TeamHubMessage[];
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
}

/**
 * Pure aggregator that maps each Room Run's latest live `usage.updated`
 * presentation event onto the Run's final non-continuing Assistant reply,
 * closing the race window between `message.created` and `usage.updated(final)`.
 */
export function deriveRoomReplyTelemetry(
  input: DeriveRoomReplyTelemetryInput,
): readonly LiveReplyTelemetryEntry[] {
  const {
    messages,
    roomId,
    runStatuses,
    runtimePresentationEventsByRunStatusId,
  } = input;

  if (runStatuses.length === 0 || messages.length === 0) {
    return [];
  }

  const eligibleById = new Map<string, TeamHubMessage>();
  const eligibleMessages: TeamHubMessage[] = [];
  for (const message of messages) {
    if (isEligibleFinalReplyMessage(message)) {
      eligibleById.set(message.id, message);
      eligibleMessages.push(message);
    }
  }
  if (eligibleMessages.length === 0) {
    return [];
  }

  const entries: LiveReplyTelemetryEntry[] = [];
  const claimedMessageIds = new Set<string>();

  for (const runStatus of runStatuses) {
    const records = runtimePresentationEventsByRunStatusId[runStatus.id] ?? [];
    const usageEvent = latestRuntimeUsageEvent(records);
    if (!usageEvent) continue;

    // Prefer explicit output_created linkage to the LAST non-continuing reply.
    let targetMessageId: string | undefined;
    for (const record of records) {
      if (record.message_id && eligibleById.has(record.message_id)) {
        targetMessageId = record.message_id;
      }
    }

    if (!targetMessageId) {
      const runStartMs = Date.parse(runStatus.created_at);
      const runEndMs = Date.parse(
        runStatus.finished_at ?? runStatus.updated_at,
      );
      if (Number.isFinite(runStartMs) && Number.isFinite(runEndMs)) {
        for (let i = eligibleMessages.length - 1; i >= 0; i -= 1) {
          const candidate = eligibleMessages[i]!;
          if (candidate.author.id !== runStatus.agent.id) continue;
          if (claimedMessageIds.has(candidate.id)) continue;
          const createdMs = Date.parse(candidate.created_at);
          if (
            Number.isFinite(createdMs) &&
            createdMs >= runStartMs - FALLBACK_MESSAGE_LEAD_MS &&
            createdMs <= runEndMs + FALLBACK_MESSAGE_TRAIL_MS
          ) {
            targetMessageId = candidate.id;
            break;
          }
        }
      }
    }

    if (!targetMessageId) continue;
    claimedMessageIds.add(targetMessageId);

    const telemetry = buildReplyTelemetryFromUsageEvent(usageEvent, runStatus);
    if (!telemetry) continue;

    entries.push({
      messageId: targetMessageId,
      roomId,
      telemetry,
    });
  }

  return entries;
}

/**
 * Lazy-loaded zero-DOM subscriber that mirrors live `usage.updated` snapshots
 * from the Room's existing runtime presentation stream into the volatile
 * per-message Reply Telemetry store (zero extra network requests or polling).
 */
export function ReplyTelemetryCollector({
  messages,
  roomId,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
}: DeriveRoomReplyTelemetryInput) {
  const entries = useMemo(
    () =>
      deriveRoomReplyTelemetry({
        messages,
        roomId,
        runStatuses,
        runtimePresentationEventsByRunStatusId,
      }),
    [messages, roomId, runStatuses, runtimePresentationEventsByRunStatusId],
  );

  useEffect(() => {
    if (entries.length > 0) {
      upsertMessageReplyTelemetry(entries);
    }
  }, [entries]);

  return null;
}
