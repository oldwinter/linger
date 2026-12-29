import { useCallback, useEffect, useMemo, useState } from "react";

import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { useAnotherMeQuiet } from "./another-me-quiet";

const BODY_LIMIT = 160;
const MAX_DISMISSED_IDS = 32;

export const MAX_VISIBLE_ANOTHER_ME_ARRIVALS = 3;

export interface AnotherMeArrival {
  actorId: string;
  messageId: string;
  name: string;
  text: string;
}

export interface AnotherMeArrivalInput {
  agentActorId?: string;
  dismissedId?: string;
  /** Quiet hours or a pause already holds Another Me's notices. */
  held: boolean;
  /** The person is already in Another Me's chat. */
  here: boolean;
  latest?: {
    authorId: string;
    authorName: string;
    id: string;
    raw: string;
  };
  /** Undefined until the first reading, which only records where to start. */
  seenId: string | null | undefined;
}

/**
 * Another Me's new words, when the person is somewhere else in the app.
 * The first reading only marks the latest message, so opening the app never
 * replays an old one.
 */
export function anotherMeArrival(
  input: AnotherMeArrivalInput,
): AnotherMeArrival | undefined {
  const { agentActorId, latest } = input;
  if (
    input.seenId === undefined ||
    input.held ||
    input.here ||
    !agentActorId ||
    !latest ||
    latest.authorId !== agentActorId
  ) {
    return;
  }
  if (latest.id === input.seenId || latest.id === input.dismissedId) return;
  const text = markdownPlainText(latest.raw ?? "").trim();
  if (!text) return;
  return {
    actorId: agentActorId,
    messageId: latest.id,
    name: (latest.authorName ?? "").trim() || "Another Me",
    text: text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…` : text,
  };
}

/**
 * Prepends a new arrival to the active queue (newest first), deduplicating by
 * `messageId` and bounding the stack so consecutive arrivals never overlap or
 * flood the workspace.
 */
export function mergeAnotherMeArrivals(
  current: readonly AnotherMeArrival[],
  next: AnotherMeArrival | undefined,
  maxVisible = MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
): readonly AnotherMeArrival[] {
  if (!next) return current;
  const existingIndex = current.findIndex(
    (item) => item.messageId === next.messageId,
  );
  if (existingIndex !== -1) {
    const existing = current[existingIndex]!;
    if (
      existing.actorId === next.actorId &&
      existing.name === next.name &&
      existing.text === next.text
    ) {
      return current;
    }
    const updated = [...current];
    updated[existingIndex] = next;
    return updated;
  }
  return [next, ...current].slice(0, Math.max(1, maxVisible));
}

interface ArrivalScopeState {
  readonly dismissedIds: readonly string[];
  readonly queued: readonly AnotherMeArrival[];
  readonly scopeKey: string;
  readonly seenId: string | null | undefined;
}

function emptyScopeState(scopeKey: string): ArrivalScopeState {
  return {
    dismissedIds: [],
    queued: [],
    scopeKey,
    seenId: undefined,
  };
}

function appendDismissedIds(
  existing: readonly string[],
  ids: readonly string[],
): readonly string[] {
  if (ids.length === 0) return existing;
  const merged = [...existing];
  for (const id of ids) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged.length > MAX_DISMISSED_IDS
    ? merged.slice(-MAX_DISMISSED_IDS)
    : merged;
}

/** Watches Another Me's chat and surfaces new messages away from that room. */
export function useAnotherMeArrival({
  accountId,
  activeRoomId,
  agentActorId,
  anotherMeRoomId,
  rooms,
}: {
  accountId?: string;
  activeRoomId?: string;
  agentActorId?: string;
  anotherMeRoomId?: string;
  rooms: readonly TeamHubRoomListItem[] | undefined;
}) {
  const quiet = useAnotherMeQuiet(accountId);
  const scopeKey = `${accountId ?? ""}:${anotherMeRoomId ?? ""}`;
  const [state, setState] = useState<ArrivalScopeState>(() =>
    emptyScopeState(scopeKey),
  );
  const scoped =
    state.scopeKey === scopeKey ? state : emptyScopeState(scopeKey);
  const room = anotherMeRoomId
    ? rooms?.find((item) => item.id === anotherMeRoomId)
    : undefined;
  const latest = room?.latest_message;
  const latestId = latest?.id ?? null;
  const here = Boolean(anotherMeRoomId && activeRoomId === anotherMeRoomId);
  const held = quiet.until !== undefined;
  const hasRooms = Boolean(rooms);

  const dismissedSet = useMemo(
    () => new Set(scoped.dismissedIds),
    [scoped.dismissedIds],
  );

  const candidate = anotherMeArrival({
    agentActorId,
    dismissedId: latest && dismissedSet.has(latest.id) ? latest.id : undefined,
    held,
    here,
    latest: latest
      ? {
          authorId: latest.author?.id ?? "",
          authorName: latest.author?.display_name ?? "",
          id: latest.id,
          raw: latest.raw_message ?? "",
        }
      : undefined,
    seenId: scoped.seenId,
  });

  const candidateActorId = candidate?.actorId;
  const candidateMessageId = candidate?.messageId;
  const candidateName = candidate?.name;
  const candidateText = candidate?.text;

  useEffect(() => {
    if (!hasRooms || !anotherMeRoomId) return;
    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      if (current.seenId === undefined) {
        return { ...current, seenId: latestId };
      }
      if (here) {
        if (current.seenId === latestId && current.queued.length === 0) {
          return previous === current ? previous : current;
        }
        return {
          ...current,
          queued: [],
          seenId: latestId,
        };
      }
      if (
        candidateMessageId &&
        candidateActorId &&
        candidateName &&
        candidateText
      ) {
        const nextQueued = mergeAnotherMeArrivals(current.queued, {
          actorId: candidateActorId,
          messageId: candidateMessageId,
          name: candidateName,
          text: candidateText,
        });
        if (nextQueued === current.queued) {
          return previous === current ? previous : current;
        }
        return {
          ...current,
          queued: nextQueued,
        };
      }
      return previous === current ? previous : current;
    });
  }, [
    anotherMeRoomId,
    candidateActorId,
    candidateMessageId,
    candidateName,
    candidateText,
    hasRooms,
    here,
    latestId,
    scopeKey,
  ]);

  const arrivals = useMemo<readonly AnotherMeArrival[]>(() => {
    if (held || here) return [];
    const visibleQueued = scoped.queued.filter(
      (item) => !dismissedSet.has(item.messageId),
    );
    return mergeAnotherMeArrivals(visibleQueued, candidate);
  }, [candidate, dismissedSet, held, here, scoped.queued]);

  const arrival = arrivals[0];

  const dismiss = useCallback(
    (messageId?: string) => {
      const targetId = messageId ?? arrival?.messageId;
      if (!targetId) return;
      setState((previous) => {
        const current =
          previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
        return {
          ...current,
          dismissedIds: appendDismissedIds(current.dismissedIds, [targetId]),
          queued: current.queued.filter((item) => item.messageId !== targetId),
        };
      });
    },
    [arrival?.messageId, scopeKey],
  );

  const dismissAll = useCallback(() => {
    if (arrivals.length === 0) return;
    const ids = arrivals.map((item) => item.messageId);
    setState((previous) => {
      const current =
        previous.scopeKey === scopeKey ? previous : emptyScopeState(scopeKey);
      return {
        ...current,
        dismissedIds: appendDismissedIds(current.dismissedIds, ids),
        queued: [],
      };
    });
  }, [arrivals, scopeKey]);

  return {
    arrival,
    arrivals,
    dismiss,
    dismissAll,
  };
}
