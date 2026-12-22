import { useEffect, useMemo } from "react";

import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
} from "@/features/teamhub/teamhub-types";

import {
  hasRenderableReplyTelemetry,
  mergeReplyTelemetry,
  type RoomRunTelemetryObservation,
  syncRoomReplyTelemetry,
} from "./reply-telemetry-store";

export interface PersistedRunReplyTarget {
  readonly messageId: string;
  readonly roomSeq?: number;
  readonly createdAtMs: number;
  readonly telemetry: TeamHubMessageReplyTelemetry;
  readonly truncatedMessageId?: string;
}

export function isEligibleReplyTelemetryMessage(
  message: TeamHubMessage,
): boolean {
  return (
    message.author.kind === "agent" &&
    message.message_kind === "conversation" &&
    !message.card &&
    !message.continues
  );
}

/**
 * Collects the authoritative persisted target message and monotonic persisted
 * telemetry baseline per Run from the currently loaded Room messages.
 */
export function collectPersistedRunReplyTargets(
  messages: readonly TeamHubMessage[],
): Map<string, PersistedRunReplyTarget> {
  const byRunId = new Map<string, PersistedRunReplyTarget>();
  for (const message of messages) {
    if (!isEligibleReplyTelemetryMessage(message)) continue;
    const telemetry = message.reply_telemetry;
    const runId = telemetry?.run_id;
    if (!runId || !hasRenderableReplyTelemetry(telemetry)) continue;
    const createdAtMs = Date.parse(message.created_at);
    const normalizedCreatedAt = Number.isFinite(createdAtMs) ? createdAtMs : 0;
    const existing = byRunId.get(runId);
    const ownTruncatedMessageId =
      telemetry.truncated_reason === "max_tokens" ? message.id : undefined;
    if (!existing) {
      byRunId.set(runId, {
        createdAtMs: normalizedCreatedAt,
        messageId: message.id,
        ...(message.room_seq !== undefined
          ? { roomSeq: message.room_seq }
          : {}),
        telemetry,
        ...(ownTruncatedMessageId !== undefined
          ? { truncatedMessageId: ownTruncatedMessageId }
          : {}),
      });
      continue;
    }

    const combinedBaseline =
      mergeReplyTelemetry(existing.telemetry, telemetry) ?? telemetry;
    const incomingOutranksExisting =
      message.room_seq !== undefined && existing.roomSeq !== undefined
        ? message.room_seq > existing.roomSeq
        : message.room_seq !== undefined && existing.roomSeq === undefined
          ? true
          : message.room_seq === undefined && existing.roomSeq !== undefined
            ? false
            : normalizedCreatedAt >= existing.createdAtMs;

    if (incomingOutranksExisting) {
      byRunId.set(runId, {
        createdAtMs: normalizedCreatedAt,
        messageId: message.id,
        ...(message.room_seq !== undefined
          ? { roomSeq: message.room_seq }
          : {}),
        telemetry: combinedBaseline,
        ...(ownTruncatedMessageId !== undefined
          ? { truncatedMessageId: ownTruncatedMessageId }
          : {}),
      });
    } else if (combinedBaseline !== existing.telemetry) {
      byRunId.set(runId, {
        ...existing,
        telemetry: combinedBaseline,
      });
    }
  }
  return byRunId;
}

/**
 * Builds persisted-baseline-only store observations from loaded Room messages.
 */
export function derivePersistedReplyTelemetryObservations(
  roomId: string,
  messages: readonly TeamHubMessage[],
): readonly RoomRunTelemetryObservation[] {
  const persistedTargetByRunId = collectPersistedRunReplyTargets(messages);
  const observations: RoomRunTelemetryObservation[] = [];
  for (const [runId, persistedTarget] of persistedTargetByRunId.entries()) {
    observations.push({
      roomId,
      runId,
      targetMessageId: persistedTarget.messageId,
      ...(persistedTarget.roomSeq !== undefined
        ? { targetRoomSeq: persistedTarget.roomSeq }
        : {}),
      hasTargetUpdate: true,
      persistedBaselineTelemetry: persistedTarget.telemetry,
      ...(persistedTarget.truncatedMessageId !== undefined
        ? { persistedTruncatedMessageId: persistedTarget.truncatedMessageId }
        : {}),
      persistedBaselineOnly: true,
    });
  }
  return observations;
}

interface ReplyTelemetryPersistedBaselineSyncProps {
  readonly roomId: string;
  readonly messages: readonly TeamHubMessage[];
}

/**
 * Lightweight zero-DOM synchronizer mounted unconditionally in Room Chat
 * timelines (even when `runStatuses` is empty) so persisted `reply_telemetry`
 * snapshots always seed each Run's baseline target and token floor before a
 * message can scroll off-page or receive live `usage.updated` events.
 */
export function ReplyTelemetryPersistedBaselineSync({
  messages,
  roomId,
}: ReplyTelemetryPersistedBaselineSyncProps) {
  const observations = useMemo(
    () => derivePersistedReplyTelemetryObservations(roomId, messages),
    [messages, roomId],
  );

  useEffect(() => {
    if (observations.length === 0) return;
    syncRoomReplyTelemetry(roomId, observations);
  }, [observations, roomId]);

  return null;
}
