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
  HerdrCoreMachine,
  HerdrCorePermissionMode,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
  HerdrCoreTerminalForeground,
  HerdrCoreTerminalHealth,
  HerdrCoreTerminalHealthKind,
  HerdrCoreTerminalHealthWindowKind,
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

function readOptionalString(value: unknown): string | null | undefined {
  if (typeof value === "string") return value;
  if (value === null) return null;
  return undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readOptionalNumber(value: unknown): number | null | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value === null) return null;
  return undefined;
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

export function normalizeTerminalStatus(
  value: unknown,
): HerdrCoreTerminalStatus | null {
  if (!isRecord(value)) return null;
  const state = readOptionalString(value.state);
  const status = readOptionalString(value.status);
  const msg = readOptionalString(value.msg);
  const kind = readOptionalString(value.kind);
  const app = readOptionalString(value.app);
  const title = readOptionalString(value.title);
  const progress = readOptionalNumber(value.progress);
  const detail = readOptionalString(value.detail);
  return {
    ...(state !== undefined ? { state } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(msg !== undefined ? { msg } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(app !== undefined ? { app } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function normalizeTerminalForeground(
  value: unknown,
): HerdrCoreTerminalForeground | null {
  if (!isRecord(value)) return null;
  const pid = readOptionalNumber(value.pid);
  const name = readOptionalString(value.name);
  const cwd = readOptionalString(value.cwd);
  const command = readOptionalString(value.command);
  const argv =
    value.argv === null
      ? null
      : Array.isArray(value.argv)
        ? value.argv.filter((item): item is string => typeof item === "string")
        : undefined;
  return {
    ...(pid !== undefined ? { pid } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(argv !== undefined ? { argv } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(command !== undefined ? { command } : {}),
  };
}

const VALID_HEALTH_KINDS = new Set<HerdrCoreTerminalHealthKind>([
  "ok",
  "disconnected",
  "usage_limit",
]);

const VALID_HEALTH_WINDOW_KINDS = new Set<HerdrCoreTerminalHealthWindowKind>([
  "session",
  "5h",
  "daily",
  "weekly",
  "monthly",
]);

export function normalizeTerminalHealth(
  value: unknown,
): HerdrCoreTerminalHealth | null {
  if (!isRecord(value)) return null;
  const kind = readString(value.kind) as
    | HerdrCoreTerminalHealthKind
    | undefined;
  if (!kind || !VALID_HEALTH_KINDS.has(kind)) return null;
  const resetAt = readString(value.reset_at);
  const rawWindowKind = readString(value.window_kind) as
    | HerdrCoreTerminalHealthWindowKind
    | undefined;
  const windowKind =
    rawWindowKind && VALID_HEALTH_WINDOW_KINDS.has(rawWindowKind)
      ? rawWindowKind
      : undefined;
  const resumeCmd = readString(value.resume_cmd);
  const message = readString(value.message);
  return {
    kind,
    ...(resetAt !== undefined ? { reset_at: resetAt } : {}),
    ...(windowKind !== undefined ? { window_kind: windowKind } : {}),
    ...(resumeCmd !== undefined ? { resume_cmd: resumeCmd } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function isTerminalLike(value: unknown): value is HerdrCoreTerminal {
  return (
    isRecord(value) &&
    typeof value.address === "string" &&
    value.address.trim().length > 0 &&
    typeof value.state === "string"
  );
}

function isMachineLike(value: unknown): value is HerdrCoreMachine {
  return (
    isRecord(value) && typeof value.name === "string" && value.name.length > 0
  );
}

const VALID_PERMISSION_MODES = new Set<HerdrCorePermissionMode>([
  "ask",
  "auto",
  "bypass",
]);

function readPermissionMode(
  value: unknown,
): HerdrCorePermissionMode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim() as HerdrCorePermissionMode;
  return VALID_PERMISSION_MODES.has(trimmed) ? trimmed : undefined;
}

export function normalizeHerdrCoreTerminal(
  value: unknown,
): HerdrCoreTerminal | null {
  if (!isRecord(value)) return null;
  const raw: Record<string, unknown> = value;
  if (!isTerminalLike(value)) return null;
  const name = readOptionalString(raw.name);
  const title = readString(raw.title);
  const template = readOptionalString(raw.template);
  const reason = readOptionalString(raw.reason);
  const parent = readOptionalString(raw.parent);
  const foregroundCwd = readOptionalString(raw.foreground_cwd);
  const machine = readOptionalString(raw.machine);
  const permissionMode = readPermissionMode(raw.permission_mode);
  return {
    ...value,
    cwd: readString(raw.cwd) ?? "",
    labels: normalizeLabels(raw.labels),
    cols: readNumber(raw.cols) ?? 80,
    rows: readNumber(raw.rows) ?? 24,
    created_ms: readNumber(raw.created_ms) ?? 0,
    ...(raw.name !== undefined ? { name: name ?? null } : {}),
    ...(raw.title !== undefined ? { title: title ?? "" } : {}),
    ...(raw.template !== undefined ? { template: template ?? null } : {}),
    ...(raw.reason !== undefined ? { reason: reason ?? null } : {}),
    ...(raw.parent !== undefined ? { parent: parent ?? null } : {}),
    ...(raw.foreground_cwd !== undefined
      ? { foreground_cwd: foregroundCwd ?? null }
      : {}),
    ...(raw.machine !== undefined ? { machine: machine ?? null } : {}),
    ...(typeof raw.muted === "boolean" ? { muted: raw.muted } : {}),
    ...(typeof raw.pinned === "boolean" ? { pinned: raw.pinned } : {}),
    ...(typeof raw.sleeping === "boolean" ? { sleeping: raw.sleeping } : {}),
    ...(permissionMode !== undefined
      ? { permission_mode: permissionMode }
      : {}),
    ...(raw.status !== undefined
      ? {
          status:
            raw.status === null ? null : normalizeTerminalStatus(raw.status),
        }
      : {}),
    ...(raw.foreground !== undefined
      ? {
          foreground:
            raw.foreground === null
              ? null
              : normalizeTerminalForeground(raw.foreground),
        }
      : {}),
    ...(raw.health !== undefined
      ? {
          health:
            raw.health === null ? null : normalizeTerminalHealth(raw.health),
        }
      : {}),
  };
}

function normalizeTerminalList(value: unknown): HerdrCoreTerminal[] {
  if (!Array.isArray(value)) return [];
  const out: HerdrCoreTerminal[] = [];
  for (const entry of value) {
    const normalized = normalizeHerdrCoreTerminal(entry);
    if (normalized) out.push(normalized);
  }
  return out;
}

function normalizeMachineList(value: unknown): HerdrCoreMachine[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isMachineLike);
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
  for (const term of normalizeTerminalList(snapshot?.terminals)) {
    if (!options.includeFinished && term.state !== "live") continue;
    byAddress.set(term.address, term);
  }
  if (options.includeFinished && prev) {
    for (const existing of normalizeTerminalList(prev.terminals)) {
      if (existing.state === "finished" && !byAddress.has(existing.address)) {
        byAddress.set(existing.address, existing);
      }
    }
  }
  return {
    terminals: [...byAddress.values()],
    machines: normalizeMachineList(prev?.machines),
    hidden_finished:
      typeof prev?.hidden_finished === "number" &&
      Number.isFinite(prev.hidden_finished)
        ? prev.hidden_finished
        : 0,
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
    const created = normalizeHerdrCoreTerminal(event.data);
    if (!created) {
      return { next: prev, needsRefetch: true };
    }
    if (!options.includeFinished && created.state !== "live") {
      return { next: prev };
    }
    const baseTerminals = normalizeTerminalList(prev?.terminals);
    const idx = baseTerminals.findIndex((t) => t.address === created.address);
    const terminals =
      idx >= 0
        ? baseTerminals.map((t, i) => (i === idx ? created : t))
        : [...baseTerminals, created];
    return {
      next: {
        terminals,
        machines: normalizeMachineList(prev?.machines),
        hidden_finished: prev?.hidden_finished ?? 0,
      },
    };
  }

  if (!address || !prev) {
    return { next: prev, needsRefetch: Boolean(address) };
  }

  const prevTerminals = normalizeTerminalList(prev.terminals);
  const index = prevTerminals.findIndex((t) => t.address === address);

  if (event.type === "removed") {
    if (index === -1) {
      if (options.includeFinished) return { next: prev };
      return {
        next: {
          ...prev,
          terminals: prevTerminals,
          machines: normalizeMachineList(prev.machines),
          hidden_finished: Math.max(0, (prev.hidden_finished ?? 0) - 1),
        },
      };
    }
    return {
      next: {
        ...prev,
        terminals: prevTerminals.filter((t) => t.address !== address),
        machines: normalizeMachineList(prev.machines),
      },
    };
  }

  if (index === -1) {
    // Unknown terminal mutated before we observed its creation -> reconcile once.
    return { next: prev, needsRefetch: true };
  }

  const existing = prevTerminals[index]!;
  let updated: HerdrCoreTerminal | null = null;

  switch (event.type) {
    case "status": {
      const nextStatus =
        data && "status" in data
          ? data.status === null
            ? null
            : isRecord(data.status)
              ? normalizeTerminalStatus(data.status)
              : existing.status
          : existing.status;
      const statusMs =
        readNumber(data?.status_ms) ??
        (nextStatus ? Date.now() : (existing.status_ms ?? null));
      const reported =
        typeof data?.reported === "boolean"
          ? data.reported
          : existing.reported || nextStatus !== null;
      const hasHealth = Boolean(data && "health" in data);
      const nextHealth = hasHealth
        ? data!.health === null
          ? null
          : normalizeTerminalHealth(data!.health)
        : existing.health;
      const permMode = readPermissionMode(data?.permission_mode);
      updated = {
        ...existing,
        status: nextStatus,
        status_ms: statusMs,
        reported,
        ...(hasHealth ? { health: nextHealth } : {}),
        ...(typeof data?.muted === "boolean" ? { muted: data.muted } : {}),
        ...(typeof data?.pinned === "boolean" ? { pinned: data.pinned } : {}),
        ...(typeof data?.sleeping === "boolean"
          ? { sleeping: data.sleeping }
          : {}),
        ...(permMode !== undefined ? { permission_mode: permMode } : {}),
      };
      break;
    }
    case "turn": {
      const turn = readNumber(data?.turn);
      const stateWord = readString(data?.state);
      const nextStatus: HerdrCoreTerminalStatus | null =
        data && "status" in data
          ? data.status === null
            ? null
            : isRecord(data.status)
              ? normalizeTerminalStatus(data.status)
              : (existing.status ?? null)
          : stateWord
            ? { ...(existing.status ?? {}), state: stateWord }
            : (existing.status ?? null);
      const hasHealth = Boolean(data && "health" in data);
      const nextHealth = hasHealth
        ? data!.health === null
          ? null
          : normalizeTerminalHealth(data!.health)
        : existing.health;
      const permMode = readPermissionMode(data?.permission_mode);
      updated = {
        ...existing,
        ...(turn !== undefined ? { turn } : {}),
        status: nextStatus,
        ...(hasHealth ? { health: nextHealth } : {}),
        ...(typeof data?.sleeping === "boolean"
          ? { sleeping: data.sleeping }
          : {}),
        ...(permMode !== undefined ? { permission_mode: permMode } : {}),
      };
      break;
    }
    case "health": {
      const nextHealth =
        data && "health" in data
          ? data.health === null
            ? null
            : normalizeTerminalHealth(data.health)
          : normalizeTerminalHealth(data);
      updated = {
        ...existing,
        health: nextHealth,
        ...(typeof data?.sleeping === "boolean"
          ? { sleeping: data.sleeping }
          : {}),
      };
      break;
    }
    case "sleep":
    case "mutes":
    case "pins":
    case "permission_mode":
    case "metadata": {
      const permMode = readPermissionMode(data?.permission_mode ?? data?.mode);
      if (
        typeof data?.muted === "boolean" ||
        typeof data?.pinned === "boolean" ||
        typeof data?.sleeping === "boolean" ||
        permMode !== undefined
      ) {
        updated = {
          ...existing,
          ...(typeof data?.muted === "boolean" ? { muted: data.muted } : {}),
          ...(typeof data?.pinned === "boolean" ? { pinned: data.pinned } : {}),
          ...(typeof data?.sleeping === "boolean"
            ? { sleeping: data.sleeping }
            : {}),
          ...(permMode !== undefined ? { permission_mode: permMode } : {}),
        };
      }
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
        const fg = normalizeTerminalForeground(data);
        if (fg) {
          updated = {
            ...existing,
            foreground: fg,
            ...(typeof fg.cwd === "string" ? { foreground_cwd: fg.cwd } : {}),
          };
        }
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
          ? (readNumber(data.exit_code) ?? null)
          : existing.exit_code;
      const signal =
        data && "signal" in data
          ? (readNumber(data.signal) ?? null)
          : existing.signal;
      const reason =
        data && "reason" in data
          ? (readString(data.reason) ?? null)
          : existing.reason;
      if (!options.includeFinished) {
        return {
          next: {
            ...prev,
            terminals: prevTerminals.filter((t) => t.address !== address),
            machines: normalizeMachineList(prev.machines),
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
        health: null,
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
      machines: normalizeMachineList(prev.machines),
      terminals: prevTerminals.map((term, i) => (i === index ? updated : term)),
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
  hiddenFinished = 0,
): HerdrCoreStatusResponse | undefined {
  if (!prev) return prev;
  let liveCount = 0;
  let finishedCount = hiddenFinished;
  let blockedCount = 0;
  let workingCount = 0;
  for (const term of Array.isArray(terminals) ? terminals : []) {
    if (!isTerminalLike(term)) continue;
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
    prev.finished_count === finishedCount
  ) {
    return prev;
  }
  return {
    ...prev,
    live_count: liveCount,
    blocked_count: blockedCount,
    working_count: workingCount,
    finished_count: finishedCount,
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
    if (
      !enabled ||
      !teamHubEvents ||
      client.transportMode !== "teamhub_relay" ||
      state === "connected"
    )
      return;
    return teamHubEvents.subscribeSignals((signal) => {
      if (
        (signal.type === "resource.invalidated" &&
          signal.hint.resource === "herdr-core" &&
          (!signal.hint.id || signal.hint.id === computerId)) ||
        signal.type === "stream.resync"
      ) {
        void queryClient.invalidateQueries({
          queryKey: [
            "herdr-core",
            "terminals",
            computerId,
            client.transportMode,
            includeFinished,
          ],
          exact: true,
        });
        void queryClient.invalidateQueries({
          queryKey: ["herdr-core", "status", computerId, client.transportMode],
          exact: true,
        });
      }
    });
  }, [
    client.transportMode,
    computerId,
    enabled,
    includeFinished,
    queryClient,
    teamHubEvents,
    state,
  ]);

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
    let hasSnapshot = false;
    let watchdog: number | undefined;
    let reconciliation: AbortController | undefined;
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
        (prev) =>
          deriveStatusFromTerminals(
            prev,
            next.terminals,
            includeFinished ? 0 : next.hidden_finished,
          ),
      );
    };

    const stopStream = () => {
      window.clearTimeout(watchdog);
      reconciliation?.abort();
      reconciliation = undefined;
      const previous = activeController;
      activeController = null;
      connected = false;
      previous?.abort();
    };

    // A list request started before a patch must never commit after it, even
    // when a transport ignores abort. Cancelling the Query also stops its retryer.
    const cancelReads = () => {
      let pending = false;
      for (const queryKey of [terminalsQueryKey, statusQueryKey]) {
        if (queryClient.getQueryState(queryKey)?.fetchStatus === "fetching") {
          pending = true;
          void queryClient.cancelQueries(
            { queryKey, exact: true },
            { revert: true },
          );
        }
      }
      return pending;
    };

    // hc snapshots contain only live terminals. On recovery refresh metadata and
    // finished history, leaving live rows under stream ownership throughout.
    const reconcile = () => {
      reconciliation?.abort();
      const controller = new AbortController();
      reconciliation = controller;
      const { signal } = controller;
      void Promise.all([
        client.getStatus(signal),
        client.listTerminals({ all: includeFinished }, signal),
      ])
        .then(([status, list]) => {
          if (signal.aborted) return;
          reconciliation = undefined;
          const current =
            queryClient.getQueryData<HerdrCoreTerminalsResponse>(
              terminalsQueryKey,
            );
          if (!current) return;
          const currentTerminals = normalizeTerminalList(current.terminals);
          const next = applyHerdrCoreSnapshot(
            list,
            {
              seq: 0,
              terminals: currentTerminals.filter(
                (term) => term.state === "live",
              ),
            },
            { includeFinished },
          );
          queryClient.setQueryData(terminalsQueryKey, next);
          queryClient.setQueryData(
            statusQueryKey,
            deriveStatusFromTerminals(
              status,
              next.terminals,
              includeFinished ? 0 : next.hidden_finished,
            ),
          );
        })
        .catch(() => {
          if (!signal.aborted) {
            stopStream();
            scheduleReconnect();
          }
        });
    };

    const openStream = () => {
      if (cancelled || unsupported) return;
      clearRetryTimer();
      stopStream();
      const controller = new AbortController();
      activeController = controller;
      let lastSeq: number | undefined;
      setState(retryAttempt > 0 ? "reconnecting" : "connecting");
      const disconnected = (error?: unknown) => {
        if (cancelled || activeController !== controller) return;
        stopStream();
        if (
          error instanceof HerdrCoreApiError &&
          error.kind === "not_implemented"
        ) {
          unsupported = true;
          setState("unsupported");
          return;
        }
        scheduleReconnect();
      };
      const armWatchdog = () => {
        window.clearTimeout(watchdog);
        // Allow two missed hc heartbeats plus scheduling jitter.
        watchdog = window.setTimeout(disconnected, connected ? 35_000 : 20_000);
      };
      armWatchdog();
      void subscribeFn(
        {
          onMessage: (message) => {
            if (cancelled || activeController !== controller) return;
            if (message.kind === "heartbeat") {
              if (connected) armWatchdog();
              return;
            }
            if (!connected && message.kind !== "snapshot") return;
            const seq =
              message.kind === "snapshot"
                ? message.snapshot.seq
                : message.kind === "missed"
                  ? message.missed.seq
                  : message.event.seq;
            if (lastSeq !== undefined && seq <= lastSeq) return;
            lastSeq = seq;
            const pending = cancelReads();
            if (message.kind !== "event") {
              const snapshot =
                message.kind === "snapshot" ? message.snapshot : message.missed;
              if (!snapshot.terminals) {
                disconnected();
                return;
              }
              const refresh =
                pending || hasSnapshot || message.kind === "missed";
              hasSnapshot = true;
              connected = true;
              retryAttempt = 0;
              setState("connected");
              armWatchdog();
              const terminals = snapshot.terminals;
              const updated =
                queryClient.setQueryData<HerdrCoreTerminalsResponse>(
                  terminalsQueryKey,
                  (prev) =>
                    applyHerdrCoreSnapshot(
                      prev,
                      { seq, terminals },
                      { includeFinished },
                    ),
                );
              syncStatusCounts(updated);
              if (refresh) reconcile();
              return;
            }
            armWatchdog();
            const ev = message.event;
            const prev =
              queryClient.getQueryData<HerdrCoreTerminalsResponse>(
                terminalsQueryKey,
              );
            const applied = applyHerdrCoreEvent(prev, ev, { includeFinished });
            if (applied.next !== prev) {
              queryClient.setQueryData(terminalsQueryKey, applied.next);
              syncStatusCounts(applied.next);
            } else if (pending) {
              // Keep counters current even for metadata-only events.
              syncStatusCounts(prev);
            }
            if (applied.needsRefetch) {
              void queryClient.invalidateQueries({
                queryKey: terminalsQueryKey,
                exact: true,
              });
            }
            if (
              pending ||
              (reconciliation &&
                ["created", "removed", "finished"].includes(ev.type)) ||
              ["restarted", "lost", "machine"].includes(ev.type)
            )
              reconcile();
            if (applied.docChanged === "herdr-app") {
              void queryClient.invalidateQueries({
                queryKey: [
                  "herdr-core",
                  "doc",
                  "herdr-app",
                  computerId,
                  client.transportMode,
                ],
                exact: true,
              });
            }
          },
        },
        controller.signal,
      ).then(() => disconnected(), disconnected);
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
      openStream();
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
      stopStream();
    };
  }, [client, computerId, enabled, includeFinished, queryClient]);

  return state;
}
