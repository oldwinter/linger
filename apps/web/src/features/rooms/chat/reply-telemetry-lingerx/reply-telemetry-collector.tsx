import { useEffect, useMemo } from "react";

import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

import {
  collectPersistedRunReplyTargets,
  isEligibleReplyTelemetryMessage,
} from "./reply-telemetry-persisted-sync";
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
const KNOWN_NATIVE_ENGINES = new Set([
  "llama.cpp",
  "polystrata",
  "omlx",
  "mlx",
  "pi",
  "claude",
  "codex",
  "anthropic",
  "openai",
  "byok",
]);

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
  const hasCumulativeCounts =
    usageEvent.cumulative_usage.input > 0 ||
    usageEvent.cumulative_usage.output > 0 ||
    usageEvent.cumulative_usage.cache_read > 0 ||
    usageEvent.cumulative_usage.cache_write > 0;
  const steps = usageEvent.steps ?? [];
  const isUsedOnlyCounts = (counts: {
    readonly input: number;
    readonly output: number;
    readonly cache_read: number;
    readonly cache_write: number;
  }): boolean =>
    counts.input > 0 &&
    counts.output <= 0 &&
    counts.cache_read <= 0 &&
    counts.cache_write <= 0;
  const hasSuspectUsedOnlyStep = steps.some((step) =>
    isUsedOnlyCounts(step.usage),
  );
  const isLastContextUsed = usageEvent.last_usage_source === "context_used";
  const isLastNativeStep = usageEvent.last_usage_source === "native_step";
  const normalizedEngine = usageEvent.engine?.trim().toLowerCase() ?? "";
  const isKnownNative =
    isLastNativeStep ||
    (normalizedEngine !== "" && KNOWN_NATIVE_ENGINES.has(normalizedEngine));

  // Separate explicit cumulative consumption provenance from last-step
  // occupancy (`last_usage_source`) and conservatively suppress ambiguous
  // legacy Agent Service payloads (which omit `cumulative_usage_source` and
  // wrote ACP context_used occupancy directly into `steps` and
  // `cumulative_usage`, producing false 8192 or 8342 totals — including when
  // step 1 was shifted out after 32 retained steps).
  let isContextUsedOnly: boolean;
  if (usageEvent.cumulative_usage_source !== undefined) {
    isContextUsedOnly = usageEvent.cumulative_usage_source === "context_used";
  } else {
    const isPureContextUsedNew = !hasCumulativeCounts && isLastContextUsed;
    const isLegacyPureContextUsed =
      isLastContextUsed &&
      usageEvent.cumulative_usage.output <= 0 &&
      usageEvent.cumulative_usage.cache_read <= 0 &&
      usageEvent.cumulative_usage.cache_write <= 0;
    const isLegacyLastUsedOnlyContext =
      isLastContextUsed && isUsedOnlyCounts(usageEvent.last_usage);
    const isLegacyNonNativeWithSuspectStep =
      !isKnownNative && hasSuspectUsedOnlyStep;
    const isLegacyNonNativeTruncatedSteps =
      !isKnownNative &&
      ((steps.length > 0 && usageEvent.request_count > steps.length) ||
        (steps.length === 0 && usageEvent.request_count > 1));
    isContextUsedOnly =
      isPureContextUsedNew ||
      isLegacyPureContextUsed ||
      isLegacyLastUsedOnlyContext ||
      isLegacyNonNativeWithSuspectStep ||
      isLegacyNonNativeTruncatedSteps;
  }

  const counts =
    hasCumulativeCounts || isContextUsedOnly
      ? usageEvent.cumulative_usage
      : usageEvent.last_usage;

  const inputTokens = Math.max(0, counts.input);
  const outputTokens = Math.max(0, counts.output);
  const cacheReadTokens = Math.max(0, counts.cache_read);
  const cacheWriteTokens = Math.max(0, counts.cache_write);
  const reasoningTokens = Math.max(0, counts.reasoning ?? 0);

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

  const boundTruncatedMessageId =
    usageEvent.truncated_reason === "max_tokens" &&
    typeof usageEvent.truncated_message_id === "string" &&
    usageEvent.truncated_message_id.trim().length > 0
      ? usageEvent.truncated_message_id.trim()
      : undefined;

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
    ...(boundTruncatedMessageId !== undefined
      ? { truncated_reason: "max_tokens" as const }
      : {}),
    final,
    run_id: runStatus.run_id,
  };

  return hasRenderableReplyTelemetry(telemetry) ? telemetry : undefined;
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

  if (runStatuses.length === 0 && messages.length === 0) {
    return [];
  }

  const messageById = new Map<string, TeamHubMessage>();
  for (const message of messages) {
    messageById.set(message.id, message);
  }
  const persistedTargetByRunId = collectPersistedRunReplyTargets(messages);

  const observations: RoomRunTelemetryObservation[] = [];
  const handledRunIds = new Set<string>();

  for (const runStatus of runStatuses) {
    handledRunIds.add(runStatus.run_id);
    const rawRecords =
      runtimePresentationEventsByRunStatusId[runStatus.id] ?? [];
    const persistedTarget = persistedTargetByRunId.get(runStatus.run_id);
    const isRunTerminal =
      runStatus.status === "completed" || runStatus.status === "aborted";
    if (rawRecords.length === 0 && !persistedTarget && !isRunTerminal) continue;

    const sortedRecords = sortRecordsByOrdinal(rawRecords);

    let latestUsageRecord: TeamHubRuntimePresentationEventRecord | undefined;
    for (let i = sortedRecords.length - 1; i >= 0; i -= 1) {
      const candidate = sortedRecords[i];
      if (candidate?.event.type === "usage.updated") {
        latestUsageRecord = candidate;
        break;
      }
    }

    // Walk presentation outputs in ascending event_ordinal order to track:
    // - confirmed visible targets (with known room_seq in `messages`),
    // - parked unloaded targets (absent from the loaded page -> unknown room_seq),
    // - explicitly proven superseded message IDs (seen earlier in the same stream).
    const continuingMessageIds = new Set<string>();
    const provenSupersededMessageIds = new Set<string>();
    let confirmedTargetMessageId: string | undefined;
    let confirmedTargetRoomSeq: number | undefined;
    let confirmedOutputOrdinal: bigint | undefined;
    let parkedTargetMessageId: string | undefined;
    let parkedOutputOrdinal: bigint | undefined;
    let latestOutputOrdinal: bigint | undefined;
    let supersededByOtherRoom = false;
    let targetMarkedContinuing = false;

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
          if (confirmedTargetMessageId === record.message_id) {
            confirmedTargetMessageId = undefined;
            confirmedTargetRoomSeq = undefined;
            confirmedOutputOrdinal = undefined;
            targetMarkedContinuing = true;
          }
          if (parkedTargetMessageId === record.message_id) {
            parkedTargetMessageId = undefined;
            parkedOutputOrdinal = undefined;
            targetMarkedContinuing = true;
          }
        }
        continue;
      }

      if (record.message_room_id && record.message_room_id !== roomId) {
        if (confirmedTargetMessageId) {
          provenSupersededMessageIds.add(confirmedTargetMessageId);
        }
        confirmedTargetMessageId = undefined;
        confirmedTargetRoomSeq = undefined;
        confirmedOutputOrdinal = undefined;
        parkedTargetMessageId = undefined;
        parkedOutputOrdinal = undefined;
        supersededByOtherRoom = true;
        targetMarkedContinuing = false;
        continue;
      }

      if (!record.message_id) {
        continue;
      }

      const candidate = messageById.get(record.message_id);
      if (!candidate) {
        // Output message is absent from the currently loaded `messages` page
        // (unknown room_seq). Park it instead of treating it as a cross-room
        // move OR letting it blindly hide an established persisted target B.
        if (!continuingMessageIds.has(record.message_id)) {
          if (
            confirmedTargetMessageId &&
            confirmedTargetMessageId !== record.message_id
          ) {
            provenSupersededMessageIds.add(confirmedTargetMessageId);
          }
          parkedTargetMessageId = record.message_id;
          parkedOutputOrdinal = recordOrdinal;
          supersededByOtherRoom = false;
          targetMarkedContinuing = false;
        }
        continue;
      }
      if (candidate.continues) {
        continuingMessageIds.add(record.message_id);
        if (confirmedTargetMessageId === record.message_id) {
          confirmedTargetMessageId = undefined;
          confirmedTargetRoomSeq = undefined;
          confirmedOutputOrdinal = undefined;
          targetMarkedContinuing = true;
        }
        if (parkedTargetMessageId === record.message_id) {
          parkedTargetMessageId = undefined;
          parkedOutputOrdinal = undefined;
          targetMarkedContinuing = true;
        }
        continue;
      }
      if (
        isEligibleReplyTelemetryMessage(candidate) &&
        !continuingMessageIds.has(record.message_id)
      ) {
        if (
          confirmedTargetMessageId &&
          confirmedTargetMessageId !== record.message_id
        ) {
          provenSupersededMessageIds.add(confirmedTargetMessageId);
        }
        confirmedTargetMessageId = record.message_id;
        confirmedTargetRoomSeq = candidate.room_seq;
        confirmedOutputOrdinal = recordOrdinal;
        parkedTargetMessageId = undefined;
        parkedOutputOrdinal = undefined;
        supersededByOtherRoom = false;
        targetMarkedContinuing = false;
      }
    }

    // Reconcile confirmed visible outputs, parked unknown-seq outputs, and any
    // persisted target in `messages`.
    let targetMessageId = confirmedTargetMessageId;
    let targetRoomSeq = confirmedTargetRoomSeq;
    let targetOutputOrdinal = confirmedOutputOrdinal;
    let targetVisibleInMessages = confirmedTargetMessageId !== undefined;
    let hasTargetUpdate =
      confirmedTargetMessageId !== undefined ||
      supersededByOtherRoom ||
      targetMarkedContinuing;
    let overriddenByNewerPersistedTarget = false;

    const persistedEligible =
      persistedTarget !== undefined &&
      !continuingMessageIds.has(persistedTarget.messageId) &&
      !provenSupersededMessageIds.has(persistedTarget.messageId);

    if (parkedTargetMessageId !== undefined) {
      if (persistedEligible) {
        // An unloaded output with unknown room_seq MUST NOT hide or overwrite a
        // persisted target with a known room_seq (unless that persisted target
        // was explicitly superseded earlier in this same output stream). Keep
        // the persisted target active and park the unknown-seq output.
        targetMessageId = persistedTarget.messageId;
        targetRoomSeq = persistedTarget.roomSeq;
        targetOutputOrdinal =
          confirmedTargetMessageId === persistedTarget.messageId
            ? confirmedOutputOrdinal
            : undefined;
        targetVisibleInMessages = true;
        hasTargetUpdate = true;
      } else {
        // Either no eligible persisted target exists on this page, or the only
        // persisted target was explicitly superseded earlier in `sortedRecords`
        // (e.g. out-a(2) followed by out-b(4) on a missing-page replay).
        targetMessageId = parkedTargetMessageId;
        targetRoomSeq = undefined;
        targetOutputOrdinal = parkedOutputOrdinal ?? latestOutputOrdinal;
        targetVisibleInMessages = false;
        hasTargetUpdate = true;
      }
    } else if (persistedEligible) {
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
        targetOutputOrdinal = undefined;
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
    const liveTruncatedMessageId =
      latestUsageRecord &&
      latestUsageRecord.event.type === "usage.updated" &&
      latestUsageRecord.event.truncated_reason === "max_tokens" &&
      typeof latestUsageRecord.event.truncated_message_id === "string" &&
      latestUsageRecord.event.truncated_message_id.trim().length > 0
        ? latestUsageRecord.event.truncated_message_id.trim()
        : undefined;
    const rawUsageTelemetry =
      latestUsageRecord && latestUsageRecord.event.type === "usage.updated"
        ? buildReplyTelemetryFromUsageEvent(latestUsageRecord.event, runStatus)
        : undefined;

    // Always forward raw live usage telemetry and its exact event_ordinal
    // unmodified to the store so the store's live ordinal track never drops a
    // higher ordinal (e.g. #3=100) or mistakes persisted 210 for live #3.
    const usageTelemetry = rawUsageTelemetry;

    const effectiveOutputOrdinal =
      targetOutputOrdinal ??
      (supersededByOtherRoom || targetMarkedContinuing
        ? latestOutputOrdinal
        : undefined);

    const persistedTruncatedMessageId = persistedTarget?.truncatedMessageId;

    let entry: LiveReplyTelemetryEntry | undefined;
    if (targetMessageId && targetVisibleInMessages && usageTelemetry) {
      const targetLiveUsage =
        usageTelemetry.truncated_reason === "max_tokens" &&
        liveTruncatedMessageId !== targetMessageId
          ? (() => {
              const { truncated_reason: _omitted, ...rest } = usageTelemetry;
              return hasRenderableReplyTelemetry(rest) ? rest : undefined;
            })()
          : usageTelemetry;
      const entryTelemetry =
        overriddenByNewerPersistedTarget && persistedTarget
          ? mergeReplyTelemetry(persistedTarget.telemetry, targetLiveUsage)
          : targetLiveUsage;
      if (
        entryTelemetry &&
        (!overriddenByNewerPersistedTarget ||
          !persistedTarget ||
          entryTelemetry !== persistedTarget.telemetry)
      ) {
        entry = {
          messageId: targetMessageId,
          roomId,
          telemetry: entryTelemetry,
          ...(usageOrdinal !== undefined ? { eventOrdinal: usageOrdinal } : {}),
          ...(effectiveOutputOrdinal !== undefined
            ? { outputOrdinal: effectiveOutputOrdinal }
            : {}),
          ...(targetRoomSeq !== undefined ? { targetRoomSeq } : {}),
        };
      }
    }

    const persistedBaselineOnly =
      persistedTarget !== undefined &&
      rawRecords.length === 0 &&
      usageTelemetry === undefined &&
      !isRunTerminal;

    if (
      entry ||
      usageTelemetry ||
      hasTargetUpdate ||
      parkedTargetMessageId !== undefined ||
      persistedTarget !== undefined ||
      isRunTerminal ||
      supersededByOtherRoom ||
      targetMarkedContinuing ||
      effectiveOutputOrdinal !== undefined
    ) {
      observations.push({
        roomId,
        runId: runStatus.run_id,
        ...(targetMessageId !== undefined ? { targetMessageId } : {}),
        ...(effectiveOutputOrdinal !== undefined
          ? { outputOrdinal: effectiveOutputOrdinal }
          : {}),
        ...(targetRoomSeq !== undefined ? { targetRoomSeq } : {}),
        ...(parkedTargetMessageId !== undefined &&
        parkedTargetMessageId !== targetMessageId
          ? {
              parkedTargetMessageId,
              ...(parkedOutputOrdinal !== undefined
                ? { parkedOutputOrdinal }
                : {}),
            }
          : {}),
        ...(provenSupersededMessageIds.size > 0
          ? {
              provenSupersededMessageIds: Array.from(
                provenSupersededMessageIds,
              ),
            }
          : {}),
        ...(hasTargetUpdate ? { hasTargetUpdate: true } : {}),
        ...(usageOrdinal !== undefined ? { usageOrdinal } : {}),
        ...(usageTelemetry !== undefined ? { usageTelemetry } : {}),
        ...(liveTruncatedMessageId !== undefined
          ? { liveTruncatedMessageId }
          : {}),
        ...(persistedTarget !== undefined
          ? { persistedBaselineTelemetry: persistedTarget.telemetry }
          : {}),
        ...(persistedTruncatedMessageId !== undefined
          ? { persistedTruncatedMessageId }
          : {}),
        ...(persistedBaselineOnly ? { persistedBaselineOnly: true } : {}),
        ...(isRunTerminal ? { runFinal: true } : {}),
        ...(supersededByOtherRoom ? { supersededByOtherRoom: true } : {}),
        ...(targetMarkedContinuing ? { targetMarkedContinuing: true } : {}),
        ...(entry !== undefined ? { entry } : {}),
      });
    }
  }

  // Seed persisted target & usage baseline for any Run present in `messages`
  // whose Run status is not yet in `runStatuses` so a later target switch to B
  // still inherits the persisted 210 tok baseline and known room_seq even if A
  // scrolls off-page before B arrives.
  for (const [runId, persistedTarget] of persistedTargetByRunId.entries()) {
    if (handledRunIds.has(runId)) continue;
    observations.push({
      roomId,
      runId,
      targetMessageId: persistedTarget.messageId,
      ...(persistedTarget.roomSeq !== undefined
        ? { targetRoomSeq: persistedTarget.roomSeq }
        : {}),
      hasTargetUpdate: true,
      persistedBaselineTelemetry: persistedTarget.telemetry,
      ...(persistedTarget.telemetry.truncated_reason === "max_tokens"
        ? { persistedTruncatedMessageId: persistedTarget.messageId }
        : {}),
      persistedBaselineOnly: true,
    });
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
