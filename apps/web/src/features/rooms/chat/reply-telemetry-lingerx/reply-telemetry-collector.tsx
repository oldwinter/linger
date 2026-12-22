import { useEffect, useMemo } from "react";

import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

import {
  hasRenderableReplyTelemetry,
  mergeReplyTelemetry,
  syncRoomReplyTelemetry,
  type LiveReplyTelemetryEntry,
  type RoomRunTelemetryObservation,
} from "./reply-telemetry-store";

const MIN_CLIENT_DECODE_MS = 50;
const MIN_CLIENT_DECODE_OUTPUT_TOKENS = 2;
const MAX_TELEMETRY_TPS = 1e7;
const MAX_TELEMETRY_DURATION_MS = 31_536_000_000;

const LOCAL_ENGINES = new Set(["llama.cpp", "polystrata", "omlx", "mlx"]);

function parseEventOrdinal(raw: string | undefined): bigint | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  try {
    return BigInt(trimmed);
  } catch {
    return undefined;
  }
}

function sortRecordsByOrdinal(
  records: readonly TeamHubRuntimePresentationEventRecord[],
): readonly TeamHubRuntimePresentationEventRecord[] {
  if (records.length <= 1) return records;
  return records
    .map((record, index) => ({
      index,
      ordinal: parseEventOrdinal(record.event_ordinal),
      record,
    }))
    .sort((left, right) => {
      if (left.ordinal !== undefined && right.ordinal !== undefined) {
        if (left.ordinal < right.ordinal) return -1;
        if (left.ordinal > right.ordinal) return 1;
      } else if (left.ordinal !== undefined) {
        return 1;
      } else if (right.ordinal !== undefined) {
        return -1;
      }
      return left.index - right.index;
    })
    .map((item) => item.record);
}

function sanitizeTokensPerSecond(raw: number | undefined): number | undefined {
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw <= 0 ||
    raw > MAX_TELEMETRY_TPS
  ) {
    return undefined;
  }
  const rounded = Math.round(raw * 100) / 100;
  return Number.isFinite(rounded) && rounded > 0 && rounded <= MAX_TELEMETRY_TPS
    ? rounded
    : undefined;
}

function sanitizeDurationMs(raw: number | undefined): number | undefined {
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw <= 0 ||
    raw > MAX_TELEMETRY_DURATION_MS
  ) {
    return undefined;
  }
  const rounded = Math.round(raw);
  return Number.isFinite(rounded) &&
    rounded > 0 &&
    rounded <= MAX_TELEMETRY_DURATION_MS
    ? rounded
    : undefined;
}

function sanitizeUnitRatio(raw: number | undefined): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return undefined;
  }
  return Math.min(1, Math.max(0, raw));
}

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
  const explicitDecode = sanitizeDurationMs(usageEvent.decode_ms);
  const explicitTps = sanitizeTokensPerSecond(usageEvent.tokens_per_second);

  if (explicitDecode !== undefined || explicitTps !== undefined) {
    const derivedTps =
      explicitTps ??
      (explicitDecode !== undefined && cumulativeOutput > 0
        ? sanitizeTokensPerSecond(cumulativeOutput / (explicitDecode / 1000))
        : undefined);
    return {
      ...(explicitDecode !== undefined ? { decodeMs: explicitDecode } : {}),
      ...(derivedTps !== undefined ? { tokensPerSecond: derivedTps } : {}),
    };
  }

  const steps = usageEvent.steps ?? [];
  if (steps.length > 0) {
    let observedDecodeMs = 0;
    let weightedDecodeMs = 0;
    let weightedOutput = 0;
    let weightedSteps = 0;
    let singleStepExplicitTps: number | undefined;

    for (const step of steps) {
      const stepOutput = Math.max(0, step.usage.output);
      const stepExplicitTps = sanitizeTokensPerSecond(step.tokens_per_second);
      const stepDecode = sanitizeDurationMs(step.decode_ms);
      if (stepDecode !== undefined && stepOutput > 0) {
        observedDecodeMs += stepDecode;
        weightedDecodeMs += stepDecode;
        weightedOutput += stepOutput;
        weightedSteps += 1;
        singleStepExplicitTps =
          weightedSteps === 1 ? stepExplicitTps : undefined;
        continue;
      }
      if (stepExplicitTps !== undefined && stepOutput > 0) {
        const inferredMs = (stepOutput / stepExplicitTps) * 1000;
        if (
          Number.isFinite(inferredMs) &&
          inferredMs > 0 &&
          inferredMs <= MAX_TELEMETRY_DURATION_MS
        ) {
          weightedDecodeMs += inferredMs;
          weightedOutput += stepOutput;
          weightedSteps += 1;
          singleStepExplicitTps =
            weightedSteps === 1 ? stepExplicitTps : undefined;
          continue;
        }
      }
      // Never infer client delta speed when a single-request turn ran tools
      // inside the same response window (e.g. legacy ACP turn-end usage).
      if (usageEvent.request_count <= 1 && usageEvent.tool_count > 0) {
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
          deltaMs <= MAX_TELEMETRY_DURATION_MS &&
          stepOutput >= MIN_CLIENT_DECODE_OUTPUT_TOKENS
        ) {
          observedDecodeMs += deltaMs;
          weightedDecodeMs += deltaMs;
          weightedOutput += stepOutput;
          weightedSteps += 1;
          singleStepExplicitTps = undefined;
        }
      }
    }
    if (weightedDecodeMs > 0 && weightedOutput > 0) {
      const decodeMs =
        observedDecodeMs > 0 ? sanitizeDurationMs(observedDecodeMs) : undefined;
      const tokensPerSecond =
        singleStepExplicitTps ??
        sanitizeTokensPerSecond(weightedOutput / (weightedDecodeMs / 1000));
      return {
        ...(decodeMs !== undefined ? { decodeMs } : {}),
        ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
      };
    }
    return {};
  }

  if (
    usageEvent.granularity === "delta" &&
    usageEvent.request_count <= 1 &&
    usageEvent.tool_count === 0 &&
    usageEvent.first_item_at_unix_ms !== undefined &&
    usageEvent.responded_at_unix_ms !== undefined &&
    usageEvent.responded_at_unix_ms >= usageEvent.first_item_at_unix_ms
  ) {
    const deltaMs =
      usageEvent.responded_at_unix_ms - usageEvent.first_item_at_unix_ms;
    if (
      deltaMs >= MIN_CLIENT_DECODE_MS &&
      deltaMs <= MAX_TELEMETRY_DURATION_MS &&
      cumulativeOutput >= MIN_CLIENT_DECODE_OUTPUT_TOKENS
    ) {
      const decodeMs = sanitizeDurationMs(deltaMs);
      const tokensPerSecond = sanitizeTokensPerSecond(
        cumulativeOutput / (deltaMs / 1000),
      );
      return {
        ...(decodeMs !== undefined ? { decodeMs } : {}),
        ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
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

  // Context-occupancy-only ACP readings (`context_used` with zero output/cache
  // counters) represent window occupancy, not turn consumption.
  const isContextUsedOnly =
    usageEvent.last_usage_source === "context_used" &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0;

  const promptTotal = isContextUsedOnly
    ? 0
    : inputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = isContextUsedOnly ? 0 : promptTotal + outputTokens;

  const startedMs = usageEvent.started_at_unix_ms;
  const firstItemMs = usageEvent.first_item_at_unix_ms;
  const respondedMs = usageEvent.responded_at_unix_ms;
  const durationMs =
    startedMs !== undefined &&
    respondedMs !== undefined &&
    respondedMs >= startedMs
      ? sanitizeDurationMs(respondedMs - startedMs)
      : undefined;
  const ttftMs =
    startedMs !== undefined &&
    firstItemMs !== undefined &&
    firstItemMs >= startedMs &&
    firstItemMs - startedMs <= MAX_TELEMETRY_DURATION_MS
      ? Math.round(firstItemMs - startedMs)
      : undefined;

  const speed = isContextUsedOnly
    ? {}
    : deriveHonestSpeed(usageEvent, outputTokens);

  let cacheHitRatio: number | undefined;
  if (!isContextUsedOnly) {
    if (promptTotal > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0)) {
      cacheHitRatio =
        sanitizeUnitRatio(usageEvent.cumulative_kv_hit_ratio) ??
        (usageEvent.request_count <= 1
          ? sanitizeUnitRatio(usageEvent.kv_hit_ratio)
          : undefined) ??
        sanitizeUnitRatio(cacheReadTokens / promptTotal);
    } else if (
      promptTotal > 0 &&
      typeof usageEvent.cumulative_kv_hit_ratio === "number" &&
      usageEvent.cumulative_kv_hit_ratio > 0
    ) {
      cacheHitRatio = sanitizeUnitRatio(usageEvent.cumulative_kv_hit_ratio);
    }
  }

  const model = usageEvent.model?.trim() || undefined;
  const engine = usageEvent.engine?.trim() || undefined;
  const isLocal = inferLocalFlag(usageEvent, model);
  const isRunTerminal =
    runStatus.status === "completed" || runStatus.status === "aborted";
  const final = usageEvent.final === true || isRunTerminal;

  const telemetry: TeamHubMessageReplyTelemetry = {
    ...(model !== undefined ? { model } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(isLocal !== undefined ? { is_local: isLocal } : {}),
    ...(usageEvent.granularity !== undefined
      ? { granularity: usageEvent.granularity }
      : {}),
    ...(!isContextUsedOnly && totalTokens > 0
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
 * Pure aggregator that produces per-Run telemetry observations with strict
 * monotonic output & usage ordinals from explicit `presentation.output_created`
 * linkage (never by fuzzy timestamp guessing across Runs).
 */
export function deriveRoomReplyTelemetryObservations(
  input: DeriveRoomReplyTelemetryInput,
): readonly RoomRunTelemetryObservation[] {
  const {
    messages,
    roomId,
    runStatuses,
    runtimePresentationEventsByRunStatusId,
  } = input;

  if (runStatuses.length === 0) {
    return [];
  }

  const messageById = new Map<string, TeamHubMessage>();
  const persistedTargetByRunId = new Map<
    string,
    {
      readonly messageId: string;
      readonly roomSeq?: number;
      readonly telemetry: TeamHubMessageReplyTelemetry;
    }
  >();
  for (const message of messages) {
    messageById.set(message.id, message);
    const persisted = message.reply_telemetry;
    if (
      persisted?.run_id &&
      hasRenderableReplyTelemetry(persisted) &&
      isEligibleFinalReplyMessage(message)
    ) {
      const prev = persistedTargetByRunId.get(persisted.run_id);
      const isNewer =
        !prev ||
        (message.room_seq !== undefined &&
          (prev.roomSeq === undefined || message.room_seq >= prev.roomSeq)) ||
        (message.room_seq === undefined && prev.roomSeq === undefined);
      if (isNewer) {
        persistedTargetByRunId.set(persisted.run_id, {
          messageId: message.id,
          ...(message.room_seq !== undefined
            ? { roomSeq: message.room_seq }
            : {}),
          telemetry: persisted,
        });
      }
    }
  }

  const observations: RoomRunTelemetryObservation[] = [];

  for (const runStatus of runStatuses) {
    const rawRecords =
      runtimePresentationEventsByRunStatusId[runStatus.id] ?? [];
    const persistedTarget = persistedTargetByRunId.get(runStatus.run_id);
    if (rawRecords.length === 0 && !persistedTarget) continue;

    const sortedRecords = sortRecordsByOrdinal(rawRecords);

    let latestUsageRecord: TeamHubRuntimePresentationEventRecord | undefined;
    for (let i = sortedRecords.length - 1; i >= 0; i -= 1) {
      const candidate = sortedRecords[i];
      if (candidate?.event.type === "usage.updated") {
        latestUsageRecord = candidate;
        break;
      }
    }

    // Walk presentation outputs in ascending event_ordinal order to track the
    // Run's globally latest non-continuing conversation message independently
    // from usage snapshots. Messages absent from the currently loaded page are
    // NEVER treated as cross-room moves (only an explicit `message_room_id !==
    // roomId` retracts for another room) so paginated replays cannot retract B.
    const continuingMessageIds = new Set<string>();
    let targetMessageId: string | undefined;
    let targetRoomSeq: number | undefined;
    let latestOutputOrdinal: bigint | undefined;
    let hasTargetUpdate = false;
    let supersededByOtherRoom = false;
    let targetMarkedContinuing = false;
    let targetVisibleInMessages = false;

    for (const record of sortedRecords) {
      if (record.event.type !== "presentation.output_created") continue;
      if (record.event.output_kind !== "message") continue;

      const recordOrdinal = parseEventOrdinal(record.event_ordinal);
      if (
        recordOrdinal !== undefined &&
        (latestOutputOrdinal === undefined ||
          recordOrdinal > latestOutputOrdinal)
      ) {
        latestOutputOrdinal = recordOrdinal;
      }

      if (record.event.continues) {
        if (record.message_id) {
          continuingMessageIds.add(record.message_id);
          if (targetMessageId === record.message_id) {
            targetMessageId = undefined;
            targetRoomSeq = undefined;
            targetVisibleInMessages = false;
            targetMarkedContinuing = true;
            hasTargetUpdate = true;
          }
        }
        continue;
      }

      if (record.message_room_id && record.message_room_id !== roomId) {
        targetMessageId = undefined;
        targetRoomSeq = undefined;
        targetVisibleInMessages = false;
        supersededByOtherRoom = true;
        targetMarkedContinuing = false;
        hasTargetUpdate = true;
        continue;
      }

      if (!record.message_id) {
        continue;
      }

      const candidate = messageById.get(record.message_id);
      if (!candidate) {
        // The output message is in this Room (or unspecified) and simply not
        // loaded in the current `messages` page. Preserve its messageId as the
        // target so missing-page replays never retract an established target B
        // and still suppress any older persisted message A.
        if (!continuingMessageIds.has(record.message_id)) {
          targetMessageId = record.message_id;
          targetRoomSeq = undefined;
          targetVisibleInMessages = false;
          supersededByOtherRoom = false;
          targetMarkedContinuing = false;
          hasTargetUpdate = true;
        }
        continue;
      }
      if (candidate.continues) {
        continuingMessageIds.add(record.message_id);
        if (targetMessageId === record.message_id) {
          targetMessageId = undefined;
          targetRoomSeq = undefined;
          targetVisibleInMessages = false;
          targetMarkedContinuing = true;
          hasTargetUpdate = true;
        }
        continue;
      }
      if (
        isEligibleFinalReplyMessage(candidate) &&
        !continuingMessageIds.has(record.message_id)
      ) {
        targetMessageId = record.message_id;
        targetRoomSeq = candidate.room_seq;
        targetVisibleInMessages = true;
        supersededByOtherRoom = false;
        targetMarkedContinuing = false;
        hasTargetUpdate = true;
      }
    }

    // Reconcile persisted targets present in the loaded Room messages so an
    // older stale event batch can never downgrade a persisted higher-seq target.
    let overriddenByNewerPersistedTarget = false;
    if (
      persistedTarget &&
      !continuingMessageIds.has(persistedTarget.messageId)
    ) {
      const persistedOutranksTarget =
        targetMessageId !== undefined &&
        targetRoomSeq !== undefined &&
        persistedTarget.roomSeq !== undefined &&
        persistedTarget.roomSeq > targetRoomSeq;
      if (!hasTargetUpdate || persistedOutranksTarget) {
        if (persistedOutranksTarget) {
          overriddenByNewerPersistedTarget = true;
        }
        targetMessageId = persistedTarget.messageId;
        targetRoomSeq = persistedTarget.roomSeq;
        targetVisibleInMessages = true;
        supersededByOtherRoom = false;
        targetMarkedContinuing = false;
        hasTargetUpdate = true;
      } else if (
        targetMessageId === persistedTarget.messageId &&
        targetRoomSeq === undefined &&
        persistedTarget.roomSeq !== undefined
      ) {
        targetRoomSeq = persistedTarget.roomSeq;
        targetVisibleInMessages = true;
      }
    }

    const usageOrdinal = latestUsageRecord
      ? parseEventOrdinal(latestUsageRecord.event_ordinal)
      : undefined;
    const rawUsageTelemetry =
      latestUsageRecord && latestUsageRecord.event.type === "usage.updated"
        ? buildReplyTelemetryFromUsageEvent(latestUsageRecord.event, runStatus)
        : undefined;
    // Never downgrade a newer persisted target (e.g. 210 tok) with usage from
    // an older stale batch (e.g. 100 tok) that only referenced an older seq.
    const usageTelemetry =
      overriddenByNewerPersistedTarget &&
      persistedTarget &&
      rawUsageTelemetry &&
      mergeReplyTelemetry(persistedTarget.telemetry, rawUsageTelemetry) ===
        persistedTarget.telemetry
        ? undefined
        : rawUsageTelemetry;

    let entry: LiveReplyTelemetryEntry | undefined;
    if (targetMessageId && targetVisibleInMessages && usageTelemetry) {
      entry = {
        messageId: targetMessageId,
        roomId,
        telemetry: usageTelemetry,
        ...(usageOrdinal !== undefined ? { eventOrdinal: usageOrdinal } : {}),
        ...(latestOutputOrdinal !== undefined
          ? { outputOrdinal: latestOutputOrdinal }
          : {}),
        ...(targetRoomSeq !== undefined ? { targetRoomSeq } : {}),
      };
    }

    if (
      entry ||
      usageTelemetry ||
      hasTargetUpdate ||
      supersededByOtherRoom ||
      targetMarkedContinuing ||
      latestOutputOrdinal !== undefined
    ) {
      observations.push({
        roomId,
        runId: runStatus.run_id,
        ...(targetMessageId !== undefined ? { targetMessageId } : {}),
        ...(latestOutputOrdinal !== undefined
          ? { outputOrdinal: latestOutputOrdinal }
          : {}),
        ...(targetRoomSeq !== undefined ? { targetRoomSeq } : {}),
        ...(hasTargetUpdate ? { hasTargetUpdate: true } : {}),
        ...(usageOrdinal !== undefined ? { usageOrdinal } : {}),
        ...(usageTelemetry !== undefined ? { usageTelemetry } : {}),
        ...(supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
        ...(targetMarkedContinuing ? { targetMarkedContinuing: true } : {}),
        ...(entry !== undefined ? { entry } : {}),
      });
    }
  }

  return observations;
}

/**
 * Pure aggregator that maps each Room Run's highest-ordinal `usage.updated`
 * presentation event strictly onto that Run's final non-continuing Assistant
 * reply via explicit `presentation.output_created` linkage (never by fuzzy
 * timestamp guessing across Runs).
 */
export function deriveRoomReplyTelemetry(
  input: DeriveRoomReplyTelemetryInput,
): readonly LiveReplyTelemetryEntry[] {
  const entries: LiveReplyTelemetryEntry[] = [];
  for (const obs of deriveRoomReplyTelemetryObservations(input)) {
    if (obs.entry) {
      entries.push(obs.entry);
    }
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
  const observations = useMemo(
    () =>
      deriveRoomReplyTelemetryObservations({
        messages,
        roomId,
        runStatuses,
        runtimePresentationEventsByRunStatusId,
      }),
    [messages, roomId, runStatuses, runtimePresentationEventsByRunStatusId],
  );

  useEffect(() => {
    syncRoomReplyTelemetry(roomId, observations);
  }, [observations, roomId]);

  return null;
}
