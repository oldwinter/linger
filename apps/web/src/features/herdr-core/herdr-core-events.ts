import { isRecord } from "@linger/service-kit";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import type { TeamHubEventTransport } from "@/features/teamhub/event-transport";

export type { TeamHubEventTransport };

import { HerdrCoreApiError, type HerdrCoreClient } from "./api";
import { terminalStatusWord } from "./tree";
import type {
  HerdrCoreEventNotification,
  HerdrCoreEventSnapshot,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
  HerdrCoreTerminalForeground,
  HerdrCoreTerminalStatus,
  HerdrCoreTerminalsResponse,
} from "./types";

export type HerdrCoreEventsConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unsupported";

export interface ApplyHerdrCoreEventResult {
  readonly next: HerdrCoreTerminalsResponse | undefined;
  readonly needsRefetch?: boolean;
  readonly docChanged?: string;
}

const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 15_000;
const WAKE_CHECK_INTERVAL_MS = 5_000;
const WAKE_JUMP_THRESHOLD_MS = 15_000;

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeLabels(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      out[key] = entry;
    }
  }
  return out;
}

function isTerminalLike(value: unknown): value is HerdrCoreTerminal {
  return (
    isRecord(value) &&
    typeof value.address === "string" &&
    value.address.trim().length > 0 &&
    typeof value.state === "string"
  );
}

/**
 * Merges a fresh `events.subscribe` or `missed` snapshot into the cached
 * `HerdrCoreTerminalsResponse`, preserving known machines and (when
 * `includeFinished` is enabled) previously fetched finished terminals.
 */
export function applyHerdrCoreSnapshot(
  prev: HerdrCoreTerminalsResponse | undefined,
  snapshot: HerdrCoreEventSnapshot,
  options: { readonly includeFinished: boolean },
): HerdrCoreTerminalsResponse {
  const byAddress = new Map<string, HerdrCoreTerminal>();
  for (const term of snapshot.terminals) {
    if (!options.includeFinished && term.state !== "live") continue;
    byAddress.set(term.address, term);
  }
  if (options.includeFinished && prev) {
    for (const existing of prev.terminals) {
      if (existing.state === "finished" && !byAddress.has(existing.address)) {
        byAddress.set(existing.address, existing);
      }
    }
  }
  return {
    terminals: [...byAddress.values()],
    machines: prev?.machines ?? [],
    hidden_finished: prev?.hidden_finished ?? 0,
  };
}

/**
 * Applies a single ordered `herdr-core` incremental event onto the cached
 * terminals list without issuing an HTTP refetch on the hot status path.
 */
export function applyHerdrCoreEvent(
  prev: HerdrCoreTerminalsResponse | undefined,
  event: HerdrCoreEventNotification,
  options: { readonly includeFinished: boolean },
): ApplyHerdrCoreEventResult {
  const address = event.terminal?.trim() || "";
  const data = isRecord(event.data) ? event.data : undefined;

  if (event.type === "doc") {
    const docName = readString(data?.name);
    return { next: prev, docChanged: docName };
  }

  if (event.type === "restarted" || event.type === "lost") {
    return { next: prev, needsRefetch: true };
  }

  if (event.type === "created") {
    if (!isTerminalLike(event.data)) {
      return { next: prev, needsRefetch: true };
    }
    const created = event.data;
    if (!options.includeFinished && created.state !== "live") {
      return { next: prev };
    }
    const baseTerminals = prev?.terminals ?? [];
    const idx = baseTerminals.findIndex((t) => t.address === created.address);
    const terminals =
      idx >= 0
        ? baseTerminals.map((t, i) => (i === idx ? created : t))
        : [...baseTerminals, created];
    return {
      next: {
        terminals,
        machines: prev?.machines ?? [],
        hidden_finished: prev?.hidden_finished ?? 0,
      },
    };
  }

  if (!address || !prev) {
    return { next: prev, needsRefetch: Boolean(address) };
  }

  const index = prev.terminals.findIndex((t) => t.address === address);

  if (event.type === "removed") {
    if (index === -1) return { next: prev };
    return {
      next: {
        ...prev,
        terminals: prev.terminals.filter((t) => t.address !== address),
      },
    };
  }

  if (index === -1) {
    // Unknown terminal mutated before we observed its creation -> reconcile once.
    return { next: prev, needsRefetch: true };
  }

  const existing = prev.terminals[index]!;
  let updated: HerdrCoreTerminal | null = null;

  switch (event.type) {
    case "status": {
      const nextStatus =
        data && "status" in data
          ? ((data.status as HerdrCoreTerminalStatus | null) ?? null)
          : existing.status;
      const statusMs =
        readNumber(data?.status_ms) ??
        (nextStatus ? Date.now() : (existing.status_ms ?? null));
      const reported =
        typeof data?.reported === "boolean"
          ? data.reported
          : existing.reported || nextStatus !== null;
      updated = {
        ...existing,
        status: nextStatus,
        status_ms: statusMs,
        reported,
      };
      break;
    }
    case "turn": {
      const turn = readNumber(data?.turn);
      const stateWord = readString(data?.state);
      const nextStatus: HerdrCoreTerminalStatus | null = stateWord
        ? { ...(existing.status ?? {}), state: stateWord }
        : (existing.status ?? null);
      updated = {
        ...existing,
        ...(turn !== undefined ? { turn } : {}),
        status: nextStatus,
      };
      break;
    }
    case "title": {
      const title = readString(data?.title);
      if (title !== undefined) {
        updated = { ...existing, title };
      }
      break;
    }
    case "labels": {
      if (data && "labels" in data) {
        updated = { ...existing, labels: normalizeLabels(data.labels) };
      }
      break;
    }
    case "foreground": {
      if (data) {
        const fg = data as unknown as HerdrCoreTerminalForeground;
        updated = {
          ...existing,
          foreground: fg,
          ...(typeof fg.cwd === "string" ? { foreground_cwd: fg.cwd } : {}),
        };
      }
      break;
    }
    case "size": {
      const cols = readNumber(data?.cols);
      const rows = readNumber(data?.rows);
      if (cols !== undefined && rows !== undefined) {
        updated = { ...existing, cols, rows };
      }
      break;
    }
    case "keep": {
      if (typeof data?.keep === "boolean") {
        updated = { ...existing, keep: data.keep };
      }
      break;
    }
    case "finished": {
      const exitCode =
        data && "exit_code" in data
          ? ((data.exit_code as number | null) ?? null)
          : existing.exit_code;
      const signal =
        data && "signal" in data
          ? ((data.signal as number | null) ?? null)
          : existing.signal;
      const reason =
        data && "reason" in data
          ? ((data.reason as string | null) ?? null)
          : existing.reason;
      if (!options.includeFinished) {
        return {
          next: {
            ...prev,
            terminals: prev.terminals.filter((t) => t.address !== address),
            hidden_finished: (prev.hidden_finished ?? 0) + 1,
          },
        };
      }
      updated = {
        ...existing,
        state: "finished",
        exit_code: exitCode,
        signal,
        reason,
        status: null,
      };
      break;
    }
    default:
      return { next: prev };
  }

  if (!updated) {
    return { next: prev };
  }

  return {
    next: {
      ...prev,
      terminals: prev.terminals.map((term, i) =>
        i === index ? updated : term,
      ),
    },
  };
}

/**
 * Recomputes live/working/blocked/finished counters on `HerdrCoreStatusResponse`
 * directly from the current terminals list so status pills and headers stay
 * synchronized without 10s status polling.
 */
export function deriveStatusFromTerminals(
  prev: HerdrCoreStatusResponse | undefined,
  terminals: readonly HerdrCoreTerminal[],
): HerdrCoreStatusResponse | undefined {
  if (!prev) return prev;
  let liveCount = 0;
  let finishedCount = 0;
  let blockedCount = 0;
  let workingCount = 0;
  for (const term of terminals) {
    if (term.state === "live") {
      liveCount += 1;
      const word = terminalStatusWord(term);
      if (word === "blocked") blockedCount += 1;
      else if (word === "working") workingCount += 1;
    } else {
      finishedCount += 1;
    }
  }
  if (
    prev.live_count === liveCount &&
    prev.blocked_count === blockedCount &&
    prev.working_count === workingCount &&
    prev.finished_count >= finishedCount
  ) {
    return prev;
  }
  return {
    ...prev,
    live_count: liveCount,
    blocked_count: blockedCount,
    working_count: workingCount,
    finished_count: Math.max(prev.finished_count, finishedCount),
  };
}

export interface UseHerdrCoreEventsOptions {
  readonly client: HerdrCoreClient;
  readonly computerId: string;
  readonly enabled: boolean;
  readonly includeFinished: boolean;
  readonly queryClient: QueryClient;
  readonly teamHubEvents?: TeamHubEventTransport;
}

/**
 * Subscribes to `/herdr-core/events` SSE and applies incremental patches directly
 * to TanStack Query's terminals + status cache. Falls back transparently to
 * polling whenever the stream disconnects or the endpoint returns 404/501, and
 * reconnects immediately on `window.online` or laptop wake.
 */
export function useHerdrCoreEvents({
  client,
  computerId,
  enabled,
  includeFinished,
  queryClient,
  teamHubEvents,
}: UseHerdrCoreEventsOptions): HerdrCoreEventsConnectionState {
  const [state, setState] = useState<HerdrCoreEventsConnectionState>("idle");

  // Subscribe to TeamHub's global /v0/events "herdr-core" invalidation hints
  // as an instant wake signal when running through TeamHub relay.
  useEffect(() => {
    if (!enabled || !teamHubEvents) return;
    return teamHubEvents.subscribeSignals((signal) => {
      if (
        (signal.type === "resource.invalidated" &&
          signal.hint.resource === "herdr-core" &&
          (!signal.hint.id || signal.hint.id === computerId)) ||
        signal.type === "stream.resync"
      ) {
        void queryClient.invalidateQueries({
          queryKey: ["herdr-core", "terminals", computerId],
        });
        void queryClient.invalidateQueries({
          queryKey: ["herdr-core", "status", computerId],
        });
      }
    });
  }, [computerId, enabled, queryClient, teamHubEvents]);

  // Effect keyed strictly on resource identity (never UI callbacks).
  useEffect(() => {
    if (!enabled || typeof client.subscribeEvents !== "function") {
      setState("idle");
      return;
    }

    const subscribeFn = client.subscribeEvents;
    const terminalsQueryKey = [
      "herdr-core",
      "terminals",
      computerId,
      client.transportMode,
      includeFinished,
    ] as const;
    const statusQueryKey = [
      "herdr-core",
      "status",
      computerId,
      client.transportMode,
    ] as const;

    let cancelled = false;
    let unsupported = false;
    let connected = false;
    let lastSeq = 0;
    let retryAttempt = 0;
    let retryTimer: number | null = null;
    let activeController: AbortController | null = null;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const syncStatusCounts = (next: HerdrCoreTerminalsResponse | undefined) => {
      if (!next) return;
      queryClient.setQueryData<HerdrCoreStatusResponse>(
        statusQueryKey,
        (prev) => deriveStatusFromTerminals(prev, next.terminals),
      );
    };

    const openStream = () => {
      if (cancelled || unsupported) return;
      clearRetryTimer();
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      setState(retryAttempt > 0 ? "reconnecting" : "connecting");

      void subscribeFn(
        {
          onOpen: () => {
            if (cancelled || activeController !== controller) return;
            connected = true;
            retryAttempt = 0;
            setState("connected");
          },
          onMessage: (message) => {
            if (cancelled || activeController !== controller) return;
            if (message.kind === "heartbeat") return;
            if (message.kind === "snapshot") {
              lastSeq = message.snapshot.seq;
              const updated =
                queryClient.setQueryData<HerdrCoreTerminalsResponse>(
                  terminalsQueryKey,
                  (prev) =>
                    applyHerdrCoreSnapshot(prev, message.snapshot, {
                      includeFinished,
                    }),
                );
              syncStatusCounts(updated);
              return;
            }
            if (message.kind === "missed") {
              lastSeq = message.missed.seq;
              if (message.missed.terminals) {
                const updated =
                  queryClient.setQueryData<HerdrCoreTerminalsResponse>(
                    terminalsQueryKey,
                    (prev) =>
                      applyHerdrCoreSnapshot(
                        prev,
                        {
                          seq: message.missed.seq,
                          terminals: message.missed.terminals!,
                        },
                        { includeFinished },
                      ),
                  );
                syncStatusCounts(updated);
              } else {
                void queryClient.invalidateQueries({
                  queryKey: terminalsQueryKey,
                });
              }
              return;
            }
            const ev = message.event;
            if (ev.seq > 0 && ev.seq <= lastSeq) {
              return;
            }
            if (ev.seq > lastSeq) {
              lastSeq = ev.seq;
            }
            let needsRefetch = false;
            let docChanged: string | undefined;
            const updated =
              queryClient.setQueryData<HerdrCoreTerminalsResponse>(
                terminalsQueryKey,
                (prev) => {
                  const applied = applyHerdrCoreEvent(prev, ev, {
                    includeFinished,
                  });
                  needsRefetch = Boolean(applied.needsRefetch);
                  docChanged = applied.docChanged;
                  return applied.next;
                },
              );
            syncStatusCounts(updated);
            if (needsRefetch) {
              void queryClient.invalidateQueries({
                queryKey: terminalsQueryKey,
              });
            }
            if (docChanged === "herdr-app") {
              void queryClient.invalidateQueries({
                queryKey: ["herdr-core", "doc", "herdr-app", computerId],
              });
            }
          },
        },
        controller.signal,
      )
        .then(() => {
          if (cancelled || activeController !== controller) return;
          connected = false;
          scheduleReconnect();
        })
        .catch((error: unknown) => {
          if (cancelled || activeController !== controller) return;
          if (error instanceof Error && error.name === "AbortError") return;
          connected = false;
          if (
            error instanceof HerdrCoreApiError &&
            error.kind === "not_implemented"
          ) {
            unsupported = true;
            setState("unsupported");
            return;
          }
          scheduleReconnect();
        });
    };

    const scheduleReconnect = () => {
      if (cancelled || unsupported) return;
      retryAttempt += 1;
      setState("reconnecting");
      const delay = Math.min(
        MAX_RETRY_DELAY_MS,
        INITIAL_RETRY_DELAY_MS * 2 ** Math.min(retryAttempt - 1, 6),
      );
      clearRetryTimer();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        openStream();
      }, delay);
    };

    const triggerImmediateReconnect = (forceRestart = false) => {
      if (cancelled || unsupported) return;
      if (connected && !forceRestart) return;
      retryAttempt = 0;
      clearRetryTimer();
      openStream();
      void queryClient.invalidateQueries({
        queryKey: terminalsQueryKey,
      });
    };

    const handleOnline = () => {
      triggerImmediateReconnect(true);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && !connected) {
        triggerImmediateReconnect(false);
      }
    };

    // Wall-clock jump detector catches OS sleep/wake across Web and Electron.
    let lastTick = Date.now();
    const wakeInterval = window.setInterval(() => {
      const now = Date.now();
      const elapsed = now - lastTick;
      lastTick = now;
      if (elapsed > WAKE_JUMP_THRESHOLD_MS) {
        triggerImmediateReconnect(true);
      }
    }, WAKE_CHECK_INTERVAL_MS);

    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    openStream();

    return () => {
      cancelled = true;
      clearRetryTimer();
      window.clearInterval(wakeInterval);
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      activeController?.abort();
      activeController = null;
    };
  }, [client, computerId, enabled, includeFinished, queryClient]);

  return state;
}
