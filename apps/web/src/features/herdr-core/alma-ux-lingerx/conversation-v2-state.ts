import { useCallback, useEffect, useRef, useState } from "react";

import {
  HerdrCoreApiError,
  VALID_HERDR_IMAGE_NAME_RE,
  type HerdrCoreClient,
} from "../api";
import type {
  HerdrCoreConversationAgentV2,
  HerdrCoreConversationItem,
  HerdrCoreConversationPageResponse,
  HerdrCoreConversationPendingSubagent,
  HerdrCoreConversationQueuedMessage,
  HerdrCoreConversationSettings,
  HerdrCoreConversationTodo,
  HerdrCoreStatusResponse,
} from "../types";
import { EMPTY_PAGE_GRACE_MS } from "./conversation-stability";

export const FEATURE_CONVERSATION_V2 = "herdr_core_conversation_v2";
export const CONVERSATION_V2_PAGE_LIMIT = 60;
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 15_000;

export function hasConversationV2Feature(
  status: HerdrCoreStatusResponse | null | undefined,
): boolean {
  return Boolean(
    Array.isArray(status?.features) &&
    status.features.includes(FEATURE_CONVERSATION_V2),
  );
}

export function isValidHerdrImageName(
  name: string | null | undefined,
): boolean {
  return (
    typeof name === "string" && VALID_HERDR_IMAGE_NAME_RE.test(name.trim())
  );
}

/**
 * Formats context token counts compactly for `tabular-nums` display
 * (e.g., `48200` -> `"48.2k"`, `1250000` -> `"1.25M"`, `850` -> `"850"`).
 */
export function formatContextTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  const rounded = Math.floor(tokens);
  if (rounded >= 1_000_000) {
    return `${(rounded / 1_000_000).toFixed(2).replace(/\.?0+$/u, "")}M`;
  }
  if (rounded >= 1_000) {
    return `${(rounded / 1_000).toFixed(1).replace(/\.0$/u, "")}k`;
  }
  return String(rounded);
}

/**
 * Merges incoming streaming or catch-up items into existing items:
 * updates matching `id` entries in place and appends unseen items in order.
 */
export function mergeConversationItemsAppend(
  existing: readonly HerdrCoreConversationItem[],
  incoming: readonly HerdrCoreConversationItem[],
): HerdrCoreConversationItem[] {
  if (incoming.length === 0) return [...existing];
  if (existing.length === 0) {
    const seen = new Map<string, number>();
    const deduped: HerdrCoreConversationItem[] = [];
    for (const item of incoming) {
      const idx = seen.get(item.id);
      if (idx !== undefined) {
        deduped[idx] = item;
      } else {
        seen.set(item.id, deduped.length);
        deduped.push(item);
      }
    }
    return deduped;
  }

  const next = [...existing];
  const indexById = new Map<string, number>();
  for (let i = 0; i < next.length; i += 1) {
    indexById.set(next[i]!.id, i);
  }
  for (const item of incoming) {
    const idx = indexById.get(item.id);
    if (idx !== undefined) {
      next[idx] = item;
    } else {
      indexById.set(item.id, next.length);
      next.push(item);
    }
  }
  return next;
}

/**
 * Prepends an earlier page of items before `existing`, skipping any duplicate
 * IDs already present in `existing` or duplicated within `older`.
 */
export function mergeConversationItemsPrepend(
  older: readonly HerdrCoreConversationItem[],
  existing: readonly HerdrCoreConversationItem[],
): {
  readonly items: HerdrCoreConversationItem[];
  readonly addedCount: number;
} {
  if (older.length === 0) {
    return { items: [...existing], addedCount: 0 };
  }
  const existingIds = new Set<string>(existing.map((item) => item.id));
  const seenOlder = new Set<string>();
  const prefix: HerdrCoreConversationItem[] = [];
  for (const item of older) {
    if (existingIds.has(item.id) || seenOlder.has(item.id)) continue;
    seenOlder.add(item.id);
    prefix.push(item);
  }
  if (prefix.length === 0) {
    return { items: [...existing], addedCount: 0 };
  }
  return {
    items: [...prefix, ...existing],
    addedCount: prefix.length,
  };
}

/**
 * Splits items into settled historical turns (memoized, rarely invalidated)
 * and the active trailing turn starting at the last `user` item (Invariant I10).
 */
export function splitSettledAndLiveItems(
  items: readonly HerdrCoreConversationItem[],
): {
  readonly settled: readonly HerdrCoreConversationItem[];
  readonly live: readonly HerdrCoreConversationItem[];
  readonly liveStartIndex: number;
} {
  if (items.length <= 1) {
    return { settled: [], live: items, liveStartIndex: 0 };
  }
  let splitIndex = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.kind === "user") {
      splitIndex = i;
      break;
    }
  }
  if (splitIndex <= 0) {
    return { settled: [], live: items, liveStartIndex: 0 };
  }
  return {
    settled: items.slice(0, splitIndex),
    live: items.slice(splitIndex),
    liveStartIndex: splitIndex,
  };
}

const EMPTY_ITEMS: readonly HerdrCoreConversationItem[] = [];
const MAX_RETRY_AFTER_MS = 60_000;

function deriveStableSettledAndLive(
  prevSettled: readonly HerdrCoreConversationItem[],
  nextItems: readonly HerdrCoreConversationItem[],
): {
  readonly settledItems: readonly HerdrCoreConversationItem[];
  readonly liveItems: readonly HerdrCoreConversationItem[];
  readonly liveStartIndex: number;
} {
  const split = splitSettledAndLiveItems(nextItems);
  const settledUnchanged =
    prevSettled.length === split.settled.length &&
    prevSettled.every((item, idx) => item === split.settled[idx]);
  return {
    settledItems: settledUnchanged ? prevSettled : split.settled,
    liveItems: split.live,
    liveStartIndex: split.liveStartIndex,
  };
}

export type ConversationV2Mode =
  | "disabled"
  | "loading"
  | "active"
  | "unsupported";

export type ConversationV2StreamStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface ConversationV2State {
  readonly mode: ConversationV2Mode;
  readonly streamStatus: ConversationV2StreamStatus;
  readonly agent?: HerdrCoreConversationAgentV2;
  readonly sessionId?: string;
  readonly sessionGeneration: number;
  readonly start: number;
  readonly end: number;
  readonly hasMore: boolean;
  readonly items: readonly HerdrCoreConversationItem[];
  readonly settledItems: readonly HerdrCoreConversationItem[];
  readonly liveItems: readonly HerdrCoreConversationItem[];
  readonly liveStartIndex: number;
  readonly todos: readonly HerdrCoreConversationTodo[];
  readonly queued: readonly HerdrCoreConversationQueuedMessage[];
  readonly settings?: HerdrCoreConversationSettings;
  readonly pendingSubagents: readonly HerdrCoreConversationPendingSubagent[];
  readonly isLoadingEarlier: boolean;
  readonly isRefreshing: boolean;
  readonly isRetainingEmptyGrace: boolean;
  readonly error: string | null;
}

const EMPTY_STATE: ConversationV2State = {
  mode: "disabled",
  streamStatus: "idle",
  sessionGeneration: 0,
  start: 0,
  end: 0,
  hasMore: false,
  items: EMPTY_ITEMS,
  settledItems: EMPTY_ITEMS,
  liveItems: EMPTY_ITEMS,
  liveStartIndex: 0,
  todos: [],
  queued: [],
  pendingSubagents: [],
  isLoadingEarlier: false,
  isRefreshing: false,
  isRetainingEmptyGrace: false,
  error: null,
};

export interface UseConversationV2StreamOptions {
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly createdMs: number;
  readonly enabled: boolean;
  readonly autoRefresh: boolean;
}

export interface UseConversationV2StreamResult extends ConversationV2State {
  /** True once v2 is active and should replace legacy 2.5s/5s polling. */
  readonly isV2Active: boolean;
  /** True when legacy fallback polling should run instead of v2. */
  readonly shouldUseLegacyFallback: boolean;
  readonly loadEarlier: (onBeforePrepend?: () => void) => Promise<number>;
  readonly refresh: () => Promise<void>;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function readApiErrorStatus(error: unknown): number | undefined {
  if (error instanceof HerdrCoreApiError) return error.status;
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return undefined;
}

function readApiRetryAfterMs(error: unknown): number | undefined {
  if (
    error &&
    typeof error === "object" &&
    "retryAfterSeconds" in error &&
    typeof (error as { retryAfterSeconds?: unknown }).retryAfterSeconds ===
      "number"
  ) {
    const secs = (error as { retryAfterSeconds: number }).retryAfterSeconds;
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(secs * 1_000, MAX_RETRY_AFTER_MS);
    }
  }
  return undefined;
}

function isNonRetryableStreamError(error: unknown): boolean {
  const status = readApiErrorStatus(error);
  return status === 400 || status === 401 || status === 403;
}

function isUnsupportedApiError(error: unknown): boolean {
  return (
    error instanceof HerdrCoreApiError &&
    (error.kind === "not_implemented" ||
      error.status === 501 ||
      error.status === 404)
  );
}

/**
 * Manages the full Wave B2 v2 conversation lifecycle:
 * - Initial byte-offset page fetch (`limit=60`)
 * - Graceful fallback to legacy mode when `!supported` or older daemon
 * - 350ms authenticated SSE incremental stream covering all 7 event types
 * - Bounded backoff reconnect with `since=<lastEnd>` catch-up & truncation reload
 * - Upward `before=<start>` pagination with synchronous duplicate-load lock
 * - Strict `AbortController` teardown + `requestEpochRef` cross-terminal isolation
 * - Invariant I9 10s empty-page grace window cleared immediately on switch or `session_changed`
 */
export function useConversationV2Stream({
  client,
  address,
  createdMs,
  enabled,
  autoRefresh,
}: UseConversationV2StreamOptions): UseConversationV2StreamResult {
  const canUseV2 = enabled && typeof client.getConversation === "function";

  const [state, setState] = useState<ConversationV2State>(() => ({
    ...EMPTY_STATE,
    mode: canUseV2 ? "loading" : "disabled",
  }));

  const requestEpochRef = useRef(0);
  const startRef = useRef(0);
  const endRef = useRef(0);
  const sessionIdRef = useRef<string | undefined>(undefined);
  const itemsRef = useRef<readonly HerdrCoreConversationItem[]>([]);
  const retainedItemsRef = useRef<readonly HerdrCoreConversationItem[]>([]);
  const emptyGraceTimerRef = useRef<number | null>(null);
  const loadingEarlierLockRef = useRef(false);
  const activeAbortRef = useRef<AbortController | null>(null);
  const earlierAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const resumeStreamRef = useRef<(() => void) | null>(null);
  const reloadAfterSessionChangeRef = useRef<(() => Promise<void>) | null>(
    null,
  );
  const prevAutoRefreshRef = useRef(autoRefresh);
  const autoRefreshRef = useRef(autoRefresh);

  useEffect(() => {
    autoRefreshRef.current = autoRefresh;
  }, [autoRefresh]);

  const clearEmptyGraceTimer = useCallback(() => {
    if (emptyGraceTimerRef.current !== null) {
      window.clearTimeout(emptyGraceTimerRef.current);
      emptyGraceTimerRef.current = null;
    }
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const commitNonEmptyItems = useCallback(
    (nextItems: readonly HerdrCoreConversationItem[]) => {
      itemsRef.current = nextItems;
      if (nextItems.length > 0) {
        retainedItemsRef.current = nextItems;
        clearEmptyGraceTimer();
      }
    },
    [clearEmptyGraceTimer],
  );

  const applyInitialPage = useCallback(
    (page: HerdrCoreConversationPageResponse, epoch: number): boolean => {
      if (requestEpochRef.current !== epoch) return false;
      if (!page.supported) {
        retainedItemsRef.current = [];
        itemsRef.current = [];
        clearEmptyGraceTimer();
        setState({
          ...EMPTY_STATE,
          mode: "unsupported",
        });
        return false;
      }

      startRef.current = page.start;
      endRef.current = page.end;
      sessionIdRef.current = page.session_id;

      const incomingItems = page.items ?? [];
      let displayedItems: readonly HerdrCoreConversationItem[] = incomingItems;
      let retainingGrace = false;

      if (incomingItems.length > 0) {
        commitNonEmptyItems(incomingItems);
      } else if (retainedItemsRef.current.length > 0) {
        displayedItems = retainedItemsRef.current;
        retainingGrace = true;
        if (emptyGraceTimerRef.current === null) {
          emptyGraceTimerRef.current = window.setTimeout(() => {
            emptyGraceTimerRef.current = null;
            if (requestEpochRef.current !== epoch) return;
            retainedItemsRef.current = [];
            itemsRef.current = [];
            setState((prev) => ({
              ...prev,
              items: EMPTY_ITEMS,
              settledItems: EMPTY_ITEMS,
              liveItems: EMPTY_ITEMS,
              liveStartIndex: 0,
              isRetainingEmptyGrace: false,
            }));
          }, EMPTY_PAGE_GRACE_MS);
        }
      } else {
        itemsRef.current = [];
        retainedItemsRef.current = [];
        clearEmptyGraceTimer();
      }

      setState((prev) => {
        const split = deriveStableSettledAndLive(
          prev.settledItems,
          displayedItems,
        );
        return {
          mode: "active",
          streamStatus: prev.streamStatus,
          agent: page.agent,
          sessionId: page.session_id,
          sessionGeneration: prev.sessionGeneration,
          start: page.start,
          end: page.end,
          hasMore: page.has_more,
          items: displayedItems,
          settledItems: split.settledItems,
          liveItems: split.liveItems,
          liveStartIndex: split.liveStartIndex,
          todos: page.todos ?? [],
          queued: page.queued ?? [],
          settings: page.settings,
          pendingSubagents: page.pending_subagents ?? [],
          isLoadingEarlier: false,
          isRefreshing: false,
          isRetainingEmptyGrace: retainingGrace,
          error: null,
        };
      });
      return true;
    },
    [clearEmptyGraceTimer, commitNonEmptyItems],
  );

  // Main lifecycle keyed strictly on [computerId, transportMode, address, createdMs, canUseV2].
  useEffect(() => {
    requestEpochRef.current += 1;
    const epoch = requestEpochRef.current;

    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    earlierAbortRef.current?.abort();
    earlierAbortRef.current = null;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    loadingEarlierLockRef.current = false;
    clearReconnectTimer();
    clearEmptyGraceTimer();
    startRef.current = 0;
    endRef.current = 0;
    sessionIdRef.current = undefined;
    itemsRef.current = [];
    retainedItemsRef.current = [];

    if (!canUseV2 || !client.getConversation) {
      setState({ ...EMPTY_STATE, mode: "disabled" });
      return;
    }

    setState({ ...EMPTY_STATE, mode: "loading" });
    let retryAttempt = 0;

    const scheduleReconnect = (overrideDelayMs?: number) => {
      if (requestEpochRef.current !== epoch) return;
      if (!autoRefreshRef.current) {
        clearReconnectTimer();
        if (refreshAbortRef.current === null) {
          setState((prev) =>
            prev.isRefreshing ? { ...prev, isRefreshing: false } : prev,
          );
        }
        return;
      }
      clearReconnectTimer();
      const delay =
        overrideDelayMs !== undefined
          ? overrideDelayMs
          : Math.min(
              MAX_RECONNECT_DELAY_MS,
              INITIAL_RECONNECT_DELAY_MS * 2 ** retryAttempt,
            );
      if (overrideDelayMs === undefined) {
        retryAttempt = Math.min(retryAttempt + 1, 6);
      }
      setState((prev) =>
        prev.mode === "active"
          ? {
              ...prev,
              streamStatus: "reconnecting",
              isRefreshing:
                refreshAbortRef.current === null ? false : prev.isRefreshing,
            }
          : prev,
      );
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (requestEpochRef.current !== epoch || !autoRefreshRef.current)
          return;
        void catchUpAndStream();
      }, delay);
    };

    const handleStreamError = (error: unknown) => {
      if (isUnsupportedApiError(error)) {
        retainedItemsRef.current = [];
        itemsRef.current = [];
        clearEmptyGraceTimer();
        clearReconnectTimer();
        setState({ ...EMPTY_STATE, mode: "unsupported" });
        return;
      }
      if (isNonRetryableStreamError(error)) {
        clearReconnectTimer();
        setState((prev) =>
          prev.mode === "active"
            ? {
                ...prev,
                streamStatus: "idle",
                isRefreshing: false,
                error: error instanceof Error ? error.message : String(error),
              }
            : prev,
        );
        return;
      }
      if (readApiErrorStatus(error) === 429) {
        const retryAfterMs = readApiRetryAfterMs(error);
        if (retryAfterMs !== undefined) {
          scheduleReconnect(retryAfterMs);
        } else {
          clearReconnectTimer();
          setState((prev) =>
            prev.mode === "active"
              ? { ...prev, streamStatus: "idle", isRefreshing: false }
              : prev,
          );
        }
        return;
      }
      scheduleReconnect();
    };

    const reloadAfterSessionChange = async () => {
      if (requestEpochRef.current !== epoch || !client.getConversation) return;
      activeAbortRef.current?.abort();
      earlierAbortRef.current?.abort();
      earlierAbortRef.current = null;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      loadingEarlierLockRef.current = false;
      clearReconnectTimer();
      clearEmptyGraceTimer();
      retainedItemsRef.current = [];
      itemsRef.current = [];
      startRef.current = 0;
      endRef.current = 0;
      sessionIdRef.current = undefined;
      // The new page can be slow or fail. Drop the previous session immediately,
      // including queued messages, child tools, optimistic bubbles and cursors.
      setState((prev) => ({
        ...EMPTY_STATE,
        mode: "active",
        streamStatus: autoRefreshRef.current ? "connecting" : "idle",
        sessionGeneration: prev.sessionGeneration + 1,
      }));

      const controller = new AbortController();
      activeAbortRef.current = controller;
      try {
        const page = await client.getConversation(
          { address, limit: CONVERSATION_V2_PAGE_LIMIT },
          controller.signal,
        );
        if (requestEpochRef.current !== epoch || controller.signal.aborted) {
          return;
        }
        const active = applyInitialPage(page, epoch);
        if (active && autoRefreshRef.current) {
          retryAttempt = 0;
          void openStream();
        }
      } catch (error) {
        if (isAbortError(error) || requestEpochRef.current !== epoch) return;
        handleStreamError(error);
      } finally {
        if (requestEpochRef.current === epoch) {
          setState((prev) => {
            const clearRefreshing =
              prev.isRefreshing && refreshAbortRef.current === null;
            const clearLoadingEarlier =
              prev.isLoadingEarlier && earlierAbortRef.current === null;
            if (!clearRefreshing && !clearLoadingEarlier) return prev;
            return {
              ...prev,
              isRefreshing: clearRefreshing ? false : prev.isRefreshing,
              isLoadingEarlier: clearLoadingEarlier
                ? false
                : prev.isLoadingEarlier,
            };
          });
        }
      }
    };

    const catchUpAndStream = async () => {
      if (requestEpochRef.current !== epoch || !client.getConversation) return;
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      const lastEnd = endRef.current;
      const prevSessionId = sessionIdRef.current;

      try {
        const page = await client.getConversation(
          lastEnd === 0 && !prevSessionId
            ? { address, limit: CONVERSATION_V2_PAGE_LIMIT }
            : { address, since: lastEnd, limit: 200 },
          controller.signal,
        );
        if (requestEpochRef.current !== epoch || controller.signal.aborted) {
          return;
        }
        if (!page.supported) {
          retainedItemsRef.current = [];
          itemsRef.current = [];
          clearEmptyGraceTimer();
          setState({ ...EMPTY_STATE, mode: "unsupported" });
          return;
        }

        if (lastEnd === 0 && !prevSessionId) {
          if (applyInitialPage(page, epoch) && autoRefreshRef.current)
            void openStream();
          return;
        }

        const truncatedOrSwitched =
          (Boolean(page.session_id) &&
            Boolean(prevSessionId) &&
            page.session_id !== prevSessionId) ||
          page.end < lastEnd;

        if (truncatedOrSwitched) {
          await reloadAfterSessionChange();
          return;
        }

        if (page.end > endRef.current) {
          endRef.current = page.end;
        }
        if (page.session_id) {
          sessionIdRef.current = page.session_id;
        }
        const merged = mergeConversationItemsAppend(
          itemsRef.current,
          page.items ?? [],
        );
        if (merged.length > 0) {
          commitNonEmptyItems(merged);
        }
        setState((prev) => {
          const nextItems = merged.length > 0 ? merged : prev.items;
          const split = deriveStableSettledAndLive(
            prev.settledItems,
            nextItems,
          );
          return {
            ...prev,
            mode: "active",
            agent: page.agent ?? prev.agent,
            sessionId: page.session_id ?? prev.sessionId,
            end: Math.max(prev.end, page.end),
            items: nextItems,
            settledItems: split.settledItems,
            liveItems: split.liveItems,
            liveStartIndex: split.liveStartIndex,
            todos: page.todos ?? prev.todos,
            queued: page.queued ?? prev.queued,
            settings: page.settings ?? prev.settings,
            pendingSubagents: page.pending_subagents ?? prev.pendingSubagents,
            isRefreshing:
              refreshAbortRef.current === null ? false : prev.isRefreshing,
            isRetainingEmptyGrace:
              merged.length > 0 ? false : prev.isRetainingEmptyGrace,
            error: null,
          };
        });

        if (autoRefreshRef.current) {
          void openStream();
        }
      } catch (error) {
        if (isAbortError(error) || requestEpochRef.current !== epoch) return;
        handleStreamError(error);
      }
    };

    const openStream = async () => {
      if (
        requestEpochRef.current !== epoch ||
        !autoRefreshRef.current ||
        typeof client.subscribeConversationStream !== "function"
      ) {
        return;
      }
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;

      setState((prev) =>
        prev.mode === "active"
          ? {
              ...prev,
              streamStatus: retryAttempt > 0 ? "reconnecting" : "connecting",
            }
          : prev,
      );

      let sessionSwitchTriggered = false;
      try {
        await client.subscribeConversationStream(
          { address, from: endRef.current },
          {
            onOpen: () => {
              if (
                requestEpochRef.current !== epoch ||
                controller.signal.aborted
              ) {
                return;
              }
              retryAttempt = 0;
              setState((prev) =>
                prev.mode === "active"
                  ? { ...prev, streamStatus: "connected", error: null }
                  : prev,
              );
            },
            onMessage: (message) => {
              if (
                requestEpochRef.current !== epoch ||
                controller.signal.aborted
              ) {
                return;
              }
              // The stream's first poll may already refer to a different session
              // than the HTTP page, before any session_changed event is possible.
              if (
                (message.kind === "items" ||
                  (message.kind === "tick" &&
                    message.data.supported !== false)) &&
                sessionIdRef.current &&
                message.data.session_id &&
                message.data.session_id !== sessionIdRef.current
              ) {
                sessionSwitchTriggered = true;
                void reloadAfterSessionChange();
                return;
              }
              switch (message.kind) {
                case "items": {
                  const data = message.data;
                  if (data.end > endRef.current) {
                    endRef.current = data.end;
                  }
                  if (data.session_id) {
                    sessionIdRef.current = data.session_id;
                  }
                  const nextItems = mergeConversationItemsAppend(
                    itemsRef.current,
                    data.items,
                  );
                  if (nextItems.length > 0) {
                    commitNonEmptyItems(nextItems);
                  }
                  setState((prev) => {
                    const displayed =
                      nextItems.length > 0 ? nextItems : prev.items;
                    const split = deriveStableSettledAndLive(
                      prev.settledItems,
                      displayed,
                    );
                    return {
                      ...prev,
                      mode: "active",
                      streamStatus: "connected",
                      agent: data.agent ?? prev.agent,
                      sessionId: data.session_id ?? prev.sessionId,
                      end: Math.max(prev.end, data.end),
                      hasMore: prev.hasMore,
                      items: displayed,
                      settledItems: split.settledItems,
                      liveItems: split.liveItems,
                      liveStartIndex: split.liveStartIndex,
                      isRetainingEmptyGrace:
                        nextItems.length > 0
                          ? false
                          : prev.isRetainingEmptyGrace,
                      error: null,
                    };
                  });
                  break;
                }
                case "todos":
                  setState((prev) => ({
                    ...prev,
                    streamStatus: "connected",
                    todos: message.todos,
                  }));
                  break;
                case "queued":
                  setState((prev) => ({
                    ...prev,
                    streamStatus: "connected",
                    queued: message.queued,
                  }));
                  break;
                case "settings":
                  setState((prev) => ({
                    ...prev,
                    streamStatus: "connected",
                    settings: message.settings,
                  }));
                  break;
                case "subagents":
                  setState((prev) => ({
                    ...prev,
                    streamStatus: "connected",
                    pendingSubagents: message.pending_subagents,
                  }));
                  break;
                case "session_changed":
                  sessionSwitchTriggered = true;
                  controller.abort();
                  void reloadAfterSessionChange();
                  break;
                case "tick":
                  if (message.data.supported === false) {
                    sessionSwitchTriggered = true;
                    controller.abort();
                    retainedItemsRef.current = [];
                    itemsRef.current = [];
                    clearEmptyGraceTimer();
                    setState({ ...EMPTY_STATE, mode: "unsupported" });
                    return;
                  }
                  if (message.data.session_id)
                    sessionIdRef.current = message.data.session_id;
                  if (
                    typeof message.data.offset === "number" &&
                    message.data.offset > endRef.current
                  ) {
                    endRef.current = message.data.offset;
                  }
                  setState((prev) =>
                    prev.mode === "active"
                      ? {
                          ...prev,
                          streamStatus: "connected",
                          agent: message.data.agent ?? prev.agent,
                          sessionId: message.data.session_id ?? prev.sessionId,
                        }
                      : prev,
                  );
                  break;
              }
            },
          },
          controller.signal,
        );

        if (
          requestEpochRef.current === epoch &&
          !controller.signal.aborted &&
          !sessionSwitchTriggered
        ) {
          scheduleReconnect();
        }
      } catch (error) {
        if (
          sessionSwitchTriggered ||
          isAbortError(error) ||
          requestEpochRef.current !== epoch
        ) {
          return;
        }
        handleStreamError(error);
      }
    };

    const startInitialLoad = async () => {
      const controller = new AbortController();
      activeAbortRef.current = controller;
      try {
        const page = await client.getConversation!(
          { address, limit: CONVERSATION_V2_PAGE_LIMIT },
          controller.signal,
        );
        if (requestEpochRef.current !== epoch || controller.signal.aborted) {
          return;
        }
        const active = applyInitialPage(page, epoch);
        if (active && autoRefreshRef.current) {
          void openStream();
        }
      } catch (error) {
        if (isAbortError(error) || requestEpochRef.current !== epoch) return;
        if (isUnsupportedApiError(error)) {
          setState({ ...EMPTY_STATE, mode: "unsupported" });
          return;
        }
        setState((prev) => ({
          ...prev,
          mode: "unsupported",
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    };

    resumeStreamRef.current = () => {
      if (requestEpochRef.current !== epoch || !autoRefreshRef.current) return;
      retryAttempt = 0;
      void catchUpAndStream();
    };
    reloadAfterSessionChangeRef.current = reloadAfterSessionChange;

    void startInitialLoad();

    return () => {
      requestEpochRef.current += 1;
      resumeStreamRef.current = null;
      reloadAfterSessionChangeRef.current = null;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      earlierAbortRef.current?.abort();
      earlierAbortRef.current = null;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      loadingEarlierLockRef.current = false;
      clearReconnectTimer();
      clearEmptyGraceTimer();
    };
  }, [
    address,
    applyInitialPage,
    canUseV2,
    clearEmptyGraceTimer,
    clearReconnectTimer,
    client,
    client.computerId,
    client.transportMode,
    commitNonEmptyItems,
    createdMs,
  ]);

  // Pause/resume SSE cleanly when user toggles Auto-refresh without resetting loaded pages.
  useEffect(() => {
    const wasAutoRefresh = prevAutoRefreshRef.current;
    prevAutoRefreshRef.current = autoRefresh;
    if (wasAutoRefresh === autoRefresh || state.mode !== "active") return;
    if (!autoRefresh) {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      clearReconnectTimer();
      setState((prev) =>
        prev.streamStatus === "idle" ? prev : { ...prev, streamStatus: "idle" },
      );
      return;
    }
    resumeStreamRef.current?.();
  }, [autoRefresh, clearReconnectTimer, state.mode]);

  const loadEarlier = useCallback(
    async (onBeforePrepend?: () => void): Promise<number> => {
      if (
        loadingEarlierLockRef.current ||
        state.mode !== "active" ||
        !state.hasMore ||
        typeof client.getConversation !== "function"
      ) {
        return 0;
      }
      const epoch = requestEpochRef.current;
      const prevStart = startRef.current;
      const expectedSessionId = sessionIdRef.current;
      loadingEarlierLockRef.current = true;
      earlierAbortRef.current?.abort();
      const controller = new AbortController();
      earlierAbortRef.current = controller;
      setState((prev) => ({ ...prev, isLoadingEarlier: true }));

      try {
        const page = await client.getConversation(
          {
            address,
            before: prevStart,
            limit: CONVERSATION_V2_PAGE_LIMIT,
          },
          controller.signal,
        );
        if (
          requestEpochRef.current !== epoch ||
          controller.signal.aborted ||
          (expectedSessionId &&
            page.session_id &&
            page.session_id !== expectedSessionId)
        ) {
          return 0;
        }
        const merged = mergeConversationItemsPrepend(
          page.items ?? [],
          itemsRef.current,
        );
        const nextStart = Math.min(prevStart, page.start);
        const nextHasMore =
          page.has_more && (page.start < prevStart || merged.addedCount > 0);
        startRef.current = nextStart;
        if (merged.items.length > 0) {
          commitNonEmptyItems(merged.items);
        }
        // Capture current scroll geometry synchronously immediately before
        // committing the prepended items so useLayoutEffect restores scrollTop
        // on the exact commit without microtask race.
        if (merged.addedCount > 0) {
          onBeforePrepend?.();
        }
        setState((prev) => {
          const split = deriveStableSettledAndLive(
            prev.settledItems,
            merged.items,
          );
          return {
            ...prev,
            start: nextStart,
            hasMore: nextHasMore,
            items: merged.items,
            settledItems: split.settledItems,
            liveItems: split.liveItems,
            liveStartIndex: split.liveStartIndex,
            isLoadingEarlier: false,
          };
        });
        return merged.addedCount;
      } catch {
        return 0;
      } finally {
        if (earlierAbortRef.current === controller) {
          earlierAbortRef.current = null;
          loadingEarlierLockRef.current = false;
          if (requestEpochRef.current === epoch) {
            setState((prev) =>
              prev.isLoadingEarlier
                ? { ...prev, isLoadingEarlier: false }
                : prev,
            );
          }
        }
      }
    },
    [address, client, commitNonEmptyItems, state.hasMore, state.mode],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (typeof client.getConversation !== "function" || !canUseV2) return;
    const epoch = requestEpochRef.current;
    const requestedSince = endRef.current;
    const requestedSessionId = sessionIdRef.current;
    setState((prev) => ({ ...prev, isRefreshing: true }));
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      const page = await client.getConversation(
        requestedSince > 0
          ? { address, since: requestedSince, limit: 200 }
          : { address, limit: CONVERSATION_V2_PAGE_LIMIT },
        controller.signal,
      );
      if (requestEpochRef.current !== epoch || controller.signal.aborted) {
        return;
      }
      if (!page.supported) {
        retainedItemsRef.current = [];
        itemsRef.current = [];
        clearEmptyGraceTimer();
        setState({ ...EMPTY_STATE, mode: "unsupported" });
        return;
      }
      const sessionSwitched =
        Boolean(requestedSessionId) &&
        Boolean(page.session_id) &&
        page.session_id !== requestedSessionId;
      const truncated = requestedSince > 0 && page.end < requestedSince;
      if (truncated || sessionSwitched) {
        if (reloadAfterSessionChangeRef.current) {
          await reloadAfterSessionChangeRef.current();
        }
        return;
      }
      if (requestedSince === 0) {
        applyInitialPage(page, epoch);
        return;
      }
      if (page.end > endRef.current) {
        endRef.current = page.end;
      }
      const merged = mergeConversationItemsAppend(
        itemsRef.current,
        page.items ?? [],
      );
      if (merged.length > 0) commitNonEmptyItems(merged);
      setState((prev) => {
        const nextItems = merged.length > 0 ? merged : prev.items;
        const split = deriveStableSettledAndLive(prev.settledItems, nextItems);
        return {
          ...prev,
          mode: "active",
          agent: page.agent ?? prev.agent,
          sessionId: page.session_id ?? prev.sessionId,
          end: Math.max(prev.end, page.end),
          items: nextItems,
          settledItems: split.settledItems,
          liveItems: split.liveItems,
          liveStartIndex: split.liveStartIndex,
          todos: page.todos ?? prev.todos,
          queued: page.queued ?? prev.queued,
          settings: page.settings ?? prev.settings,
          pendingSubagents: page.pending_subagents ?? prev.pendingSubagents,
          isRefreshing: false,
          isRetainingEmptyGrace:
            merged.length > 0 ? false : prev.isRetainingEmptyGrace,
          error: null,
        };
      });
    } catch (error) {
      if (isAbortError(error)) return;
      if (requestEpochRef.current === epoch) {
        if (isUnsupportedApiError(error)) {
          setState({ ...EMPTY_STATE, mode: "unsupported" });
        } else {
          setState((prev) => ({ ...prev, isRefreshing: false }));
        }
      }
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
      }
      if (
        requestEpochRef.current === epoch &&
        refreshAbortRef.current === null
      ) {
        setState((prev) =>
          prev.isRefreshing ? { ...prev, isRefreshing: false } : prev,
        );
      }
    }
  }, [
    address,
    applyInitialPage,
    canUseV2,
    clearEmptyGraceTimer,
    client,
    commitNonEmptyItems,
  ]);

  const isV2Active = state.mode === "active";
  const shouldUseLegacyFallback =
    !canUseV2 || state.mode === "disabled" || state.mode === "unsupported";

  return {
    ...state,
    isV2Active,
    shouldUseLegacyFallback,
    loadEarlier,
    refresh,
  };
}
