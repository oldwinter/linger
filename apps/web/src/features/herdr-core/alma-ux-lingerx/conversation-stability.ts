import { useEffect, useMemo, useState } from "react";

import type { HerdrCoreConversation, HerdrCoreTerminal } from "../types";

export const EMPTY_PAGE_GRACE_MS = 10_000;
export const OPTIMISTIC_BUBBLE_EXPIRY_MS = 20_000;

export interface ConversationEntryIdentity {
  readonly id?: string;
  readonly kind?: string;
  readonly text?: string;
}

export interface OptimisticSentBubble {
  readonly id: string;
  readonly text: string;
  readonly normalizedText: string;
  readonly sentAfterEntryId: string | null;
  readonly createdAtMs: number;
}

export function normalizeConversationText(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

let optimisticCounter = 0;

/**
 * Invariant I8 (PM-367): Anchors an optimistic sent user bubble to the exact
 * last entry ID present at send time (`sentAfterEntryId`), rather than a fixed
 * trailing slice window.
 */
export function createOptimisticBubble(
  text: string,
  entries: readonly ConversationEntryIdentity[],
  nowMs: number = Date.now(),
): OptimisticSentBubble {
  let sentAfterEntryId: string | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const id = entries[i]?.id;
    if (typeof id === "string" && id.length > 0) {
      sentAfterEntryId = id;
      break;
    }
  }
  optimisticCounter += 1;
  return {
    id: `optimistic-${nowMs}-${optimisticCounter}`,
    text,
    normalizedText: normalizeConversationText(text),
    sentAfterEntryId,
    createdAtMs: nowMs,
  };
}

/**
 * Reconciles pending optimistic bubbles strictly 1-to-1 against ALL user
 * entries appearing after each bubble's `sentAfterEntryId` (never capped to the
 * last 20 lines) and expires bubbles older than `OPTIMISTIC_BUBBLE_EXPIRY_MS`.
 */
export function reconcileOptimisticBubbles(
  bubbles: readonly OptimisticSentBubble[],
  entries: readonly ConversationEntryIdentity[],
  nowMs: number = Date.now(),
): OptimisticSentBubble[] {
  if (bubbles.length === 0) return [];

  const indexById = new Map<string, number>();
  entries.forEach((entry, idx) => {
    if (typeof entry.id === "string" && entry.id.length > 0) {
      indexById.set(entry.id, idx);
    }
  });

  const claimedEntryIndices = new Set<number>();
  const remaining: OptimisticSentBubble[] = [];

  for (const bubble of bubbles) {
    if (nowMs - bubble.createdAtMs >= OPTIMISTIC_BUBBLE_EXPIRY_MS) {
      continue;
    }
    const anchorIndex =
      bubble.sentAfterEntryId !== null
        ? (indexById.get(bubble.sentAfterEntryId) ?? -1)
        : -1;
    const scanStart = anchorIndex + 1;

    let matchedIdx = -1;
    for (let i = scanStart; i < entries.length; i += 1) {
      if (claimedEntryIndices.has(i)) continue;
      const entry = entries[i];
      if (!entry || entry.kind !== "user") continue;
      const candidateText =
        typeof entry.text === "string"
          ? normalizeConversationText(entry.text)
          : "";
      if (candidateText === bubble.normalizedText) {
        matchedIdx = i;
        break;
      }
    }

    if (matchedIdx >= 0) {
      claimedEntryIndices.add(matchedIdx);
    } else {
      remaining.push(bubble);
    }
  }

  return remaining;
}

export interface EmptyGraceState {
  readonly sessionKey: string;
  readonly retainedConversation: HerdrCoreConversation | null;
  readonly emptySinceMs: number | null;
}

export interface EmptyGraceTransition {
  readonly state: EmptyGraceState;
  readonly displayedConversation: HerdrCoreConversation | null;
  readonly isRetainingEmptyGrace: boolean;
}

/**
 * Pure state machine for Invariant I9 (PM-400): retains the last non-empty
 * conversation for up to `EMPTY_PAGE_GRACE_MS` (10s) across transient empty
 * polls or `read_failed` rewrites during compaction, and resets immediately on
 * `address` / `session` switch.
 */
export function advanceEmptyGraceState(
  prev: EmptyGraceState,
  input: {
    readonly sessionKey: string;
    readonly incomingConversation: HerdrCoreConversation | null;
    readonly hasExplicitPlainTranscript?: boolean;
    readonly isTransientError: boolean;
    readonly nowMs: number;
  },
): EmptyGraceTransition {
  const {
    sessionKey,
    incomingConversation,
    hasExplicitPlainTranscript = false,
    isTransientError,
    nowMs,
  } = input;

  if (prev.sessionKey !== sessionKey) {
    const hasEntries = Boolean(
      incomingConversation &&
      Array.isArray(incomingConversation.entries) &&
      incomingConversation.entries.length > 0,
    );
    const nextConv = hasEntries ? incomingConversation : null;
    return {
      state: {
        sessionKey,
        retainedConversation: nextConv,
        emptySinceMs: null,
      },
      displayedConversation: nextConv,
      isRetainingEmptyGrace: false,
    };
  }

  const incomingHasEntries = Boolean(
    incomingConversation &&
    Array.isArray(incomingConversation.entries) &&
    incomingConversation.entries.length > 0,
  );

  if (incomingHasEntries && incomingConversation) {
    return {
      state: {
        sessionKey,
        retainedConversation: incomingConversation,
        emptySinceMs: null,
      },
      displayedConversation: incomingConversation,
      isRetainingEmptyGrace: false,
    };
  }

  // If the terminal explicitly transitioned back to non-empty plain terminal
  // output with no conversation object at all (e.g. coding assistant exited
  // back to shell), do not hold stale conversation entries.
  if (hasExplicitPlainTranscript && !isTransientError) {
    return {
      state: {
        sessionKey,
        retainedConversation: null,
        emptySinceMs: null,
      },
      displayedConversation: null,
      isRetainingEmptyGrace: false,
    };
  }

  if (prev.retainedConversation) {
    const emptySinceMs = prev.emptySinceMs ?? nowMs;
    const elapsed = nowMs - emptySinceMs;
    if (elapsed < EMPTY_PAGE_GRACE_MS) {
      return {
        state: {
          sessionKey,
          retainedConversation: prev.retainedConversation,
          emptySinceMs,
        },
        displayedConversation: prev.retainedConversation,
        isRetainingEmptyGrace: true,
      };
    }
    return {
      state: {
        sessionKey,
        retainedConversation: null,
        emptySinceMs: null,
      },
      displayedConversation: null,
      isRetainingEmptyGrace: false,
    };
  }

  return {
    state: {
      sessionKey,
      retainedConversation: null,
      emptySinceMs: isTransientError ? prev.emptySinceMs : null,
    },
    displayedConversation: null,
    isRetainingEmptyGrace: false,
  };
}

/**
 * React hook implementing Invariant I9 (10s empty-page grace guard) with
 * automatic timer expiration if empty polls continue for 10 continuous seconds.
 */
export function useConversationEmptyGrace(options: {
  readonly sessionKey: string;
  readonly incomingConversation: HerdrCoreConversation | null;
  readonly hasExplicitPlainTranscript?: boolean;
  readonly isTransientError: boolean;
}): {
  readonly conversation: HerdrCoreConversation | null;
  readonly isRetainingEmptyGrace: boolean;
} {
  const {
    sessionKey,
    incomingConversation,
    hasExplicitPlainTranscript = false,
    isTransientError,
  } = options;
  const [committedState, setCommittedState] = useState<EmptyGraceState>({
    sessionKey,
    retainedConversation: null,
    emptySinceMs: null,
  });
  const [, setGraceTick] = useState(0);

  const nowMs = Date.now();
  const transition = advanceEmptyGraceState(committedState, {
    sessionKey,
    incomingConversation,
    hasExplicitPlainTranscript,
    isTransientError,
    nowMs,
  });

  const nextSessionKey = transition.state.sessionKey;
  const nextRetained = transition.state.retainedConversation;
  const nextEmptySinceMs = transition.state.emptySinceMs;
  useEffect(() => {
    if (
      committedState.sessionKey !== nextSessionKey ||
      committedState.retainedConversation !== nextRetained ||
      committedState.emptySinceMs !== nextEmptySinceMs
    ) {
      setCommittedState({
        sessionKey: nextSessionKey,
        retainedConversation: nextRetained,
        emptySinceMs: nextEmptySinceMs,
      });
    }
  }, [
    committedState.emptySinceMs,
    committedState.retainedConversation,
    committedState.sessionKey,
    nextEmptySinceMs,
    nextRetained,
    nextSessionKey,
  ]);

  useEffect(() => {
    if (nextEmptySinceMs === null) return;
    const remaining = Math.max(
      0,
      EMPTY_PAGE_GRACE_MS - (Date.now() - nextEmptySinceMs),
    );
    const timer = window.setTimeout(() => {
      setGraceTick((value) => value + 1);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [nextEmptySinceMs, sessionKey]);

  return {
    conversation: transition.displayedConversation,
    isRetainingEmptyGrace: transition.isRetainingEmptyGrace,
  };
}

function shallowRecordEqual(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function shallowStringArrayEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Invariant I10 (PM-381): Structural field equality for a single pane's
 * terminal record so polling updates to unrelated terminals never invalidate
 * the active pane's props or trigger conversation re-renders.
 */
export function areTerminalPaneFieldsEqual(
  a: HerdrCoreTerminal | null | undefined,
  b: HerdrCoreTerminal | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.address === b.address &&
    a.machine === b.machine &&
    a.name === b.name &&
    a.state === b.state &&
    a.cwd === b.cwd &&
    a.foreground_cwd === b.foreground_cwd &&
    a.coding_assistant === b.coding_assistant &&
    shallowStringArrayEqual(a.argv, b.argv) &&
    a.parent === b.parent &&
    a.template === b.template &&
    a.title === b.title &&
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.created_ms === b.created_ms &&
    a.exit_code === b.exit_code &&
    a.signal === b.signal &&
    a.reason === b.reason &&
    a.pid === b.pid &&
    a.keep === b.keep &&
    a.reported === b.reported &&
    a.turn === b.turn &&
    a.status_ms === b.status_ms &&
    a.status?.state === b.status?.state &&
    a.status?.status === b.status?.status &&
    a.status?.msg === b.status?.msg &&
    a.status?.kind === b.status?.kind &&
    a.status?.app === b.status?.app &&
    a.status?.title === b.status?.title &&
    a.status?.progress === b.status?.progress &&
    a.status?.detail === b.status?.detail &&
    a.foreground?.pid === b.foreground?.pid &&
    a.foreground?.name === b.foreground?.name &&
    shallowStringArrayEqual(a.foreground?.argv, b.foreground?.argv) &&
    a.foreground?.cwd === b.foreground?.cwd &&
    a.foreground?.command === b.foreground?.command &&
    a.health?.kind === b.health?.kind &&
    a.health?.reset_at === b.health?.reset_at &&
    a.health?.window_kind === b.health?.window_kind &&
    a.health?.resume_cmd === b.health?.resume_cmd &&
    a.health?.message === b.health?.message &&
    Boolean(a.muted) === Boolean(b.muted) &&
    Boolean(a.pinned) === Boolean(b.pinned) &&
    Boolean(a.sleeping) === Boolean(b.sleeping) &&
    a.permission_mode === b.permission_mode &&
    shallowRecordEqual(a.labels, b.labels)
  );
}

/**
 * Stabilizes a selected terminal reference across parent list updates using
 * `areTerminalPaneFieldsEqual`, enabling zero-rerender isolation (I10).
 */
export function useStableTerminal(
  terminal: HerdrCoreTerminal | null,
): HerdrCoreTerminal | null {
  const [stable, setStable] = useState<HerdrCoreTerminal | null>(terminal);
  const unchanged = areTerminalPaneFieldsEqual(stable, terminal);

  useEffect(() => {
    if (!unchanged) {
      setStable(terminal);
    }
  }, [unchanged, terminal]);

  return unchanged ? stable : terminal;
}

/**
 * Stabilizes a map of terminals by pane ID so only panes whose own terminal
 * fields actually changed receive a new object reference.
 */
export function useStableTerminalLookup(
  terminals: readonly HerdrCoreTerminal[],
  getKey: (terminal: HerdrCoreTerminal) => string,
): Map<string, HerdrCoreTerminal> {
  const [committed, setCommitted] = useState<Map<string, HerdrCoreTerminal>>(
    () => {
      const initial = new Map<string, HerdrCoreTerminal>();
      for (const term of terminals) {
        initial.set(getKey(term), term);
      }
      return initial;
    },
  );

  const { nextByKey, changed } = useMemo(() => {
    const map = new Map<string, HerdrCoreTerminal>();
    let didChange = committed.size !== terminals.length;
    for (const term of terminals) {
      const key = getKey(term);
      const prev = committed.get(key);
      if (prev && areTerminalPaneFieldsEqual(prev, term)) {
        map.set(key, prev);
      } else {
        map.set(key, term);
        didChange = true;
      }
    }
    return { nextByKey: map, changed: didChange };
  }, [committed, getKey, terminals]);

  useEffect(() => {
    if (changed) {
      setCommitted(nextByKey);
    }
  }, [changed, nextByKey]);

  return changed ? nextByKey : committed;
}
