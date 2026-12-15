import { useEffect, useRef } from "react";

import type { AirlockAuditEvent } from "@/features/privacy-router/api";
import {
  ENTITY_CATEGORIES,
  type EntityCategory,
} from "@/features/privacy-router/entity-categories";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  aggregateAirlockMaskingEvents,
  recordVolatileAirlockRunReceipt,
  type AggregatedAirlockDelta,
} from "./volatile-airlock-store";

const RECENT_AGENT_REPLY_WINDOW_MS = 15_000;

function mergeDeltas(
  base: AggregatedAirlockDelta | null,
  incoming: AggregatedAirlockDelta,
): AggregatedAirlockDelta {
  if (!base) return incoming;
  const entityCounts: Partial<Record<EntityCategory, number>> = {
    ...base.entityCounts,
  };
  for (const cat of ENTITY_CATEGORIES) {
    const count = incoming.entityCounts[cat];
    if (typeof count === "number" && count > 0) {
      entityCounts[cat] = (entityCounts[cat] ?? 0) + count;
    }
  }
  return {
    totalMasked: base.totalMasked + incoming.totalMasked,
    totalRehydrated: base.totalRehydrated + incoming.totalRehydrated,
    requestCount: base.requestCount + incoming.requestCount,
    entityCounts,
    routeFrom: incoming.routeFrom ?? base.routeFrom,
    routeTo:
      incoming.routeTo && incoming.routeTo !== "local"
        ? incoming.routeTo
        : base.routeTo,
    engineUsed: incoming.engineUsed ?? base.engineUsed,
  };
}

/**
 * Attributes newly observed secret-free backend Airlock pseudonymization events
 * to newly arriving Agent conversation replies in this Room so users can see
 * real proxy protection (including secrets caught in Agent tool calls) without
 * misattributing historical events from earlier turns.
 */
export function useRoomAirlockReceiptAttribution({
  agentWorking,
  orderedMessages,
  recentEvents,
  roomId,
}: {
  readonly roomId: string;
  readonly agentWorking: boolean;
  readonly orderedMessages: readonly TeamHubMessage[];
  readonly recentEvents: readonly AirlockAuditEvent[] | undefined;
}): void {
  const scopeRoomIdRef = useRef<string>(roomId);
  const seenEventIdsRef = useRef<Set<string> | null>(null);
  const seenAgentMessageIdsRef = useRef<Set<string> | null>(null);
  const pendingDeltaRef = useRef<AggregatedAirlockDelta | null>(null);
  const lastAgentReplyRef = useRef<{
    readonly id: string;
    readonly observedAt: number;
  } | null>(null);

  useEffect(() => {
    if (scopeRoomIdRef.current === roomId) return;
    scopeRoomIdRef.current = roomId;
    seenEventIdsRef.current = null;
    seenAgentMessageIdsRef.current = null;
    pendingDeltaRef.current = null;
    lastAgentReplyRef.current = null;
  }, [roomId]);

  useEffect(() => {
    if (!recentEvents) return;
    if (seenEventIdsRef.current === null) {
      seenEventIdsRef.current = new Set(recentEvents.map((event) => event.id));
      return;
    }
    const fresh: AirlockAuditEvent[] = [];
    for (const event of recentEvents) {
      if (!seenEventIdsRef.current.has(event.id)) {
        seenEventIdsRef.current.add(event.id);
        fresh.push(event);
      }
    }
    const delta = aggregateAirlockMaskingEvents(fresh);
    if (!delta) return;

    const latestReply = lastAgentReplyRef.current;
    if (
      !agentWorking &&
      latestReply &&
      Date.now() - latestReply.observedAt <= RECENT_AGENT_REPLY_WINDOW_MS
    ) {
      recordVolatileAirlockRunReceipt({
        messageId: latestReply.id,
        roomId,
        ...delta,
      });
      return;
    }
    pendingDeltaRef.current = mergeDeltas(pendingDeltaRef.current, delta);
  }, [agentWorking, recentEvents, roomId]);

  useEffect(() => {
    const agentMessages = orderedMessages.filter(
      (message) =>
        message.author.kind === "agent" &&
        message.message_kind === "conversation",
    );
    if (seenAgentMessageIdsRef.current === null) {
      seenAgentMessageIdsRef.current = new Set(
        agentMessages.map((message) => message.id),
      );
      return;
    }
    let newest: TeamHubMessage | undefined;
    for (const message of agentMessages) {
      if (!seenAgentMessageIdsRef.current.has(message.id)) {
        seenAgentMessageIdsRef.current.add(message.id);
        newest = message;
      }
    }
    if (!newest) return;

    lastAgentReplyRef.current = {
      id: newest.id,
      observedAt: Date.now(),
    };
    if (pendingDeltaRef.current) {
      const toFlush = pendingDeltaRef.current;
      pendingDeltaRef.current = null;
      recordVolatileAirlockRunReceipt({
        messageId: newest.id,
        roomId,
        ...toFlush,
      });
    }
  }, [orderedMessages, roomId]);

  useEffect(() => {
    if (
      agentWorking ||
      !pendingDeltaRef.current ||
      !lastAgentReplyRef.current
    ) {
      return;
    }
    if (
      Date.now() - lastAgentReplyRef.current.observedAt >
      RECENT_AGENT_REPLY_WINDOW_MS
    ) {
      return;
    }
    const toFlush = pendingDeltaRef.current;
    pendingDeltaRef.current = null;
    recordVolatileAirlockRunReceipt({
      messageId: lastAgentReplyRef.current.id,
      roomId,
      ...toFlush,
    });
  }, [agentWorking, roomId]);
}
