import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from "node:http";

import {
  FrameKind,
  HerdrCoreFramedSession,
  HerdrCoreRpcError,
  type HerdrCoreDialTarget,
  type HerdrCoreFrame,
} from "./protocol.js";
import {
  applyPaneHealthToTerminal,
  evaluateTerminalsBounded,
  type PaneHealthEvaluator,
  type PaneScreenReader,
} from "./pane-health.js";
import {
  formatPtyExhaustedMessage,
  isPtyExhaustedError,
  PTY_EXHAUSTED_CODE,
} from "./session-pty.js";
import type {
  HerdrCorePtyUsage,
  HerdrCoreStatusRecord,
  HerdrCoreTerminal,
} from "./types.js";

export const MAX_ACTIVE_SSE_STREAMS = 16;
const MAX_PENDING_EVENT_FRAMES = 512;
const MAX_SSE_LINE_BUFFER_BYTES = 4 * 1024 * 1024;
const SSE_SNAPSHOT_HEALTH_BUDGET_MS = 2_000;
const SSE_HEALTH_CONCURRENCY = 4;

interface EventsSubscribeRpcResult {
  readonly channel?: number | null;
  readonly seq: number;
  readonly terminals: readonly HerdrCoreTerminal[];
}

export interface HandleHerdrCoreEventsSseOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly target: HerdrCoreDialTarget;
  readonly query: URLSearchParams;
  readonly extraHeaders: OutgoingHttpHeaders;
  readonly activeSessions: Set<{ close: () => void }>;
  readonly sseStreams?: Set<{ close: () => void }>;
  readonly paneHealth?: PaneHealthEvaluator;
  readonly enrichTerminal?: (terminal: HerdrCoreTerminal) => HerdrCoreTerminal;
  readonly readScreen?: PaneScreenReader;
  readonly getTerminal?: (address: string) => Promise<HerdrCoreTerminal | null>;
  readonly snapshotHealthBudgetMs?: number;
  readonly validateIdentifier: (raw: unknown) => string | null;
  readonly writeError: (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    extraHeaders?: OutgoingHttpHeaders,
  ) => void;
}

export interface MapRpcErrorOptions {
  readonly allowPtyExhausted?: boolean;
  readonly ptyUsage?: HerdrCorePtyUsage | null;
}

export function mapRpcError(
  error: unknown,
  options?: MapRpcErrorOptions,
): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (options?.allowPtyExhausted && isPtyExhaustedError(error)) {
    return {
      status: 503,
      code: PTY_EXHAUSTED_CODE,
      message: formatPtyExhaustedMessage(options.ptyUsage ?? null),
    };
  }
  if (error instanceof HerdrCoreRpcError) {
    switch (error.kind) {
      case "not_found":
      case "machine_unknown":
        return { status: 404, code: "NOT_FOUND", message: error.message };
      case "blocked":
        return { status: 409, code: "BLOCKED", message: error.message };
      case "conflict":
      case "status_mismatch":
        return { status: 409, code: "CONFLICT", message: error.message };
      case "finished":
        return { status: 410, code: "FINISHED", message: error.message };
      case "invalid_params":
      case "usage":
        return { status: 400, code: "INVALID_REQUEST", message: error.message };
      case "unavailable":
      case "needs_update":
        return {
          status: 503,
          code: "HERDR_CORE_UNAVAILABLE",
          message: error.message,
        };
      default:
        return {
          status: 502,
          code: "HERDR_CORE_ERROR",
          message: error.message,
        };
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    status: 503,
    code: "HERDR_CORE_UNAVAILABLE",
    message,
  };
}

const activeStreamsByBridge = new WeakMap<
  Set<{ close: () => void }>,
  Set<{ close: () => void }>
>();

function getActiveSseStreams(
  activeSessions: Set<{ close: () => void }>,
): Set<{ close: () => void }> {
  let set = activeStreamsByBridge.get(activeSessions);
  if (!set) {
    set = new Set();
    activeStreamsByBridge.set(activeSessions, set);
  }
  return set;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function isSseStreamClosed(
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  return Boolean(
    res.destroyed ||
    res.writableEnded ||
    res.writableFinished ||
    req.aborted ||
    req.socket?.destroyed ||
    (req.destroyed && !req.complete),
  );
}

export async function handleHerdrCoreEventsSse({
  req,
  res,
  target,
  query,
  extraHeaders,
  activeSessions,
  sseStreams,
  paneHealth,
  enrichTerminal,
  readScreen,
  getTerminal,
  snapshotHealthBudgetMs = SSE_SNAPSHOT_HEALTH_BUDGET_MS,
  validateIdentifier,
  writeError,
}: HandleHerdrCoreEventsSseOptions): Promise<void> {
  if (isSseStreamClosed(req, res)) {
    return;
  }

  const activeSseStreams = sseStreams ?? getActiveSseStreams(activeSessions);
  if (activeSseStreams.size >= MAX_ACTIVE_SSE_STREAMS) {
    writeError(
      res,
      503,
      "TOO_MANY_STREAMS",
      "Too many active herdr-core event streams.",
      extraHeaders,
    );
    return;
  }

  const params: Record<string, unknown> = {};
  const rawTerminal = query.get("terminal");
  if (rawTerminal && rawTerminal.trim()) {
    const valid = validateIdentifier(rawTerminal);
    if (!valid) {
      writeError(
        res,
        400,
        "INVALID_REQUEST",
        "Invalid terminal filter.",
        extraHeaders,
      );
      return;
    }
    params.terminal = valid;
  }
  const rawChildrenOf = query.get("children_of");
  if (rawChildrenOf && rawChildrenOf.trim()) {
    const valid = validateIdentifier(rawChildrenOf);
    if (!valid) {
      writeError(
        res,
        400,
        "INVALID_REQUEST",
        "Invalid children_of filter.",
        extraHeaders,
      );
      return;
    }
    params.children_of = valid;
  }
  const isUnfiltered = !params.terminal && !params.children_of;

  req.setTimeout?.(0);
  res.setTimeout?.(0);
  req.socket?.setTimeout?.(0);

  const connectAbort = new AbortController();
  let eventChannel: number | null = null;
  let headersSent = false;
  let snapshotReady = false;
  let remoteClosedBeforeSnapshot = false;
  // aborted = hard teardown (client disconnect, OS resume, error, explicit close).
  // channelClosing = graceful remote FrameKind.CLOSE; drain already-queued events first.
  let aborted = false;
  let channelClosing = false;
  let rawLineBuf: Buffer = Buffer.alloc(0);
  let framedSession: HerdrCoreFramedSession | null = null;
  let pendingBytes = 0;
  let queuedCreditBytes = 0;
  let heldCredit = 0;
  let backpressured = false;
  const preChannelFrames: HerdrCoreFrame[] = [];

  const sendOrHoldCredit = (bytes: number): void => {
    if (bytes <= 0 || aborted || channelClosing) return;
    if (!framedSession || eventChannel === null) return;
    if (backpressured) {
      heldCredit += bytes;
      if (heldCredit > MAX_SSE_LINE_BUFFER_BYTES) {
        teardown(true, false);
      }
    } else {
      framedSession.sendCredit(eventChannel, bytes);
    }
  };

  const writeSse = (chunk: string): boolean => {
    if (aborted || !headersSent) {
      return false;
    }
    if (res.writableEnded || res.destroyed) {
      teardown(true, false);
      return false;
    }
    try {
      if (
        res.writableLength + Buffer.byteLength(chunk) >
        MAX_SSE_LINE_BUFFER_BYTES
      ) {
        teardown(true, false);
        return false;
      }
      if (!res.write(chunk)) backpressured = true;
      return true;
    } catch {
      teardown(true, false);
      return false;
    }
  };

  const drain = () => {
    backpressured = false;
    if (
      aborted ||
      channelClosing ||
      !framedSession ||
      eventChannel === null ||
      !heldCredit
    ) {
      return;
    }
    const bytes = heldCredit;
    heldCredit = 0;
    framedSession.sendCredit(eventChannel, bytes);
  };

  let trackedTerminals = new Map<string, HerdrCoreTerminal>();

  const updateTrackedTerminalFromEvent = (
    evType: string,
    evTerminal: string,
    rawData: Record<string, unknown> | undefined,
  ): HerdrCoreTerminal | undefined => {
    if (!evTerminal) return undefined;
    if (evType === "removed") {
      trackedTerminals.delete(evTerminal);
      paneHealth?.remove(evTerminal);
      return undefined;
    }
    if (evType === "finished") {
      const existing = trackedTerminals.get(evTerminal);
      if (existing) {
        trackedTerminals.set(evTerminal, {
          ...existing,
          state: "finished",
          status: null,
        });
      }
      paneHealth?.remove(evTerminal);
      return trackedTerminals.get(evTerminal);
    }
    if (evType === "created" && rawData) {
      const created = rawData as unknown as HerdrCoreTerminal;
      const addr =
        typeof created.address === "string" && created.address
          ? created.address
          : evTerminal;
      const normalized: HerdrCoreTerminal = {
        ...created,
        address: addr,
        state: typeof created.state === "string" ? created.state : "live",
      };
      trackedTerminals.set(addr, normalized);
      return normalized;
    }
    const existing = trackedTerminals.get(evTerminal);
    if (!existing) return undefined;
    if (evType === "status" && rawData) {
      const nextStatus =
        rawData.status === null
          ? null
          : (asObject(rawData.status) as HerdrCoreStatusRecord | undefined);
      const nextStatusMs =
        typeof rawData.status_ms === "number"
          ? rawData.status_ms
          : existing.status_ms;
      const updated: HerdrCoreTerminal = {
        ...existing,
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        status_ms: nextStatusMs,
      };
      trackedTerminals.set(evTerminal, updated);
      return updated;
    }
    if (evType === "turn" && rawData) {
      const nextTurn =
        typeof rawData.turn === "number" ? rawData.turn : existing.turn;
      const nextState =
        typeof rawData.state === "string" ? rawData.state : undefined;
      const updatedStatus: HerdrCoreStatusRecord | null | undefined = nextState
        ? { ...(existing.status ?? {}), state: nextState }
        : existing.status;
      const updated: HerdrCoreTerminal = {
        ...existing,
        turn: nextTurn,
        status: updatedStatus,
      };
      trackedTerminals.set(evTerminal, updated);
      return updated;
    }
    if (evType === "foreground" && rawData) {
      const updated: HerdrCoreTerminal = {
        ...existing,
        foreground: rawData,
      };
      trackedTerminals.set(evTerminal, updated);
      return updated;
    }
    return existing;
  };

  let eventQueue: Promise<void> = Promise.resolve();
  let pendingAsyncTasks = 0;

  const enqueueEmit = (task: () => Promise<void>): void => {
    pendingAsyncTasks += 1;
    eventQueue = eventQueue
      .then(task)
      .catch(() => undefined)
      .finally(() => {
        pendingAsyncTasks = Math.max(0, pendingAsyncTasks - 1);
      });
  };

  const effectiveReadScreen: PaneScreenReader | undefined =
    readScreen ??
    (paneHealth
      ? async (address: string, lines: number): Promise<string | null> => {
          if (aborted || !framedSession) return null;
          const readRes = await framedSession
            .call<{
              readonly text?: string;
            }>("terminal.read", { terminal: address, lines }, 1_500)
            .catch(() => null);
          return typeof readRes?.text === "string" ? readRes.text : null;
        }
      : undefined);

  const effectiveGetTerminal =
    getTerminal ??
    (paneHealth
      ? async (address: string): Promise<HerdrCoreTerminal | null> => {
          if (aborted || !framedSession) return null;
          return framedSession
            .call<HerdrCoreTerminal>(
              "terminal.get",
              { terminal: address },
              1_500,
            )
            .catch(() => null);
        }
      : undefined);

  const enrichTerminalsWithSession = async (
    terminals: readonly HerdrCoreTerminal[],
  ): Promise<HerdrCoreTerminal[]> => {
    trackedTerminals = new Map(terminals.map((term) => [term.address, term]));
    const applyUx = (
      list: readonly HerdrCoreTerminal[],
    ): HerdrCoreTerminal[] =>
      enrichTerminal ? list.map(enrichTerminal) : [...list];
    if (!paneHealth) return applyUx(terminals);
    if (isUnfiltered) {
      const live = new Set<string>();
      for (const term of terminals) {
        if (term.state === "live") live.add(term.address);
      }
      paneHealth.prune(live);
    }
    const evaluated = await evaluateTerminalsBounded({
      terminals,
      paneHealth,
      readScreen: effectiveReadScreen,
      totalBudgetMs: snapshotHealthBudgetMs,
      maxConcurrency: SSE_HEALTH_CONCURRENCY,
    });
    return applyUx(evaluated);
  };

  const releaseSyncOrQueuedCredit = (creditBytes: number): void => {
    if (creditBytes <= 0) return;
    if (pendingAsyncTasks === 0) {
      sendOrHoldCredit(creditBytes);
    } else {
      queuedCreditBytes += creditBytes;
      enqueueEmit(async () => {
        queuedCreditBytes = Math.max(0, queuedCreditBytes - creditBytes);
        sendOrHoldCredit(creditBytes);
      });
    }
  };

  const emitRpcLine = (rawLine: string, creditBytes: number): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      releaseSyncOrQueuedCredit(creditBytes);
      return;
    }
    let parsed: {
      readonly method?: unknown;
      readonly params?: Record<string, unknown>;
    };
    try {
      parsed = JSON.parse(trimmed) as {
        readonly method?: unknown;
        readonly params?: Record<string, unknown>;
      };
    } catch {
      releaseSyncOrQueuedCredit(creditBytes);
      return;
    }
    if (parsed.method === "heartbeat") {
      if (pendingAsyncTasks === 0) {
        if (!aborted && writeSse("event: heartbeat\ndata: {}\n\n")) {
          sendOrHoldCredit(creditBytes);
        }
      } else {
        queuedCreditBytes += creditBytes;
        enqueueEmit(async () => {
          queuedCreditBytes = Math.max(0, queuedCreditBytes - creditBytes);
          if (aborted) return;
          if (writeSse("event: heartbeat\ndata: {}\n\n")) {
            sendOrHoldCredit(creditBytes);
          }
        });
      }
      return;
    }
    if (parsed.method === "event" && parsed.params) {
      const paramsObj = parsed.params;
      const seq = paramsObj.seq;
      const idLine =
        typeof seq === "number" && Number.isFinite(seq) ? `id: ${seq}\n` : "";
      const evType = typeof paramsObj.type === "string" ? paramsObj.type : "";
      const evTerminal =
        typeof paramsObj.terminal === "string" ? paramsObj.terminal : "";
      const needsAsyncHealth =
        Boolean(paneHealth) &&
        Boolean(evTerminal) &&
        (evType === "status" || evType === "turn" || evType === "created");

      if (!needsAsyncHealth && pendingAsyncTasks === 0) {
        if (!aborted) {
          const rawData = asObject(paramsObj.data);
          updateTrackedTerminalFromEvent(evType, evTerminal, rawData);
          if (
            writeSse(
              `event: event\n${idLine}data: ${JSON.stringify(paramsObj)}\n\n`,
            )
          ) {
            sendOrHoldCredit(creditBytes);
          }
        }
        return;
      }

      queuedCreditBytes += creditBytes;
      enqueueEmit(async () => {
        queuedCreditBytes = Math.max(0, queuedCreditBytes - creditBytes);
        if (aborted) return;
        let outgoing = paramsObj;
        const rawData = asObject(paramsObj.data);
        let term = updateTrackedTerminalFromEvent(evType, evTerminal, rawData);

        if (needsAsyncHealth && paneHealth) {
          if (!term && effectiveGetTerminal) {
            const fetched = await effectiveGetTerminal(evTerminal).catch(
              () => null,
            );
            if (fetched) {
              trackedTerminals.set(evTerminal, fetched);
              term = fetched;
            }
          }
          if (term && term.state === "live" && !aborted) {
            const evaluation = await paneHealth.evaluate(
              term,
              effectiveReadScreen,
            );
            const applied = applyPaneHealthToTerminal(term, evaluation);
            trackedTerminals.set(evTerminal, applied);
            if (rawData) {
              const nextData: Record<string, unknown> = {
                ...rawData,
                health: evaluation.health,
              };
              if (evaluation.clearedBlocked && applied.status) {
                nextData.status = applied.status;
              }
              outgoing = {
                ...paramsObj,
                data: nextData,
              };
            }
          }
        }
        if (
          writeSse(
            `event: event\n${idLine}data: ${JSON.stringify(outgoing)}\n\n`,
          )
        ) {
          sendOrHoldCredit(creditBytes);
        }
      });
      return;
    }
    if (parsed.method === "missed" && parsed.params) {
      const paramsObj = parsed.params;
      const seq = paramsObj.seq;
      const idLine =
        typeof seq === "number" && Number.isFinite(seq) ? `id: ${seq}\n` : "";
      if (!paneHealth && pendingAsyncTasks === 0) {
        if (
          !aborted &&
          writeSse(
            `event: missed\n${idLine}data: ${JSON.stringify(paramsObj)}\n\n`,
          )
        ) {
          sendOrHoldCredit(creditBytes);
        }
        return;
      }
      queuedCreditBytes += creditBytes;
      enqueueEmit(async () => {
        queuedCreditBytes = Math.max(0, queuedCreditBytes - creditBytes);
        if (aborted) return;
        let outgoing = paramsObj;
        if (paneHealth && Array.isArray(paramsObj.terminals)) {
          const enriched = await enrichTerminalsWithSession(
            paramsObj.terminals as readonly HerdrCoreTerminal[],
          );
          if (aborted) return;
          outgoing = { ...paramsObj, terminals: enriched };
        }
        if (
          writeSse(
            `event: missed\n${idLine}data: ${JSON.stringify(outgoing)}\n\n`,
          )
        ) {
          sendOrHoldCredit(creditBytes);
        }
      });
      return;
    }
    releaseSyncOrQueuedCredit(creditBytes);
  };

  const finishGracefulClose = (): void => {
    if (aborted || channelClosing) return;
    channelClosing = true;
    if (rawLineBuf.length > 0) {
      const trailing = rawLineBuf.toString("utf8");
      rawLineBuf = Buffer.alloc(0);
      if (trailing.trim()) {
        emitRpcLine(trailing, 0);
      }
    }
    if (pendingAsyncTasks === 0) {
      teardown(false, false);
    } else {
      enqueueEmit(async () => {
        teardown(false, false);
      });
    }
  };

  const handleChannelFrame = (
    _session: HerdrCoreFramedSession,
    frame: HerdrCoreFrame,
  ): void => {
    if (aborted || channelClosing || frame.channel !== eventChannel) return;
    if (frame.kind === FrameKind.CLOSE) {
      finishGracefulClose();
      return;
    }
    if (frame.kind !== FrameKind.DATA) return;
    const frameBytes = frame.payload.length;
    if (frameBytes > 0) {
      rawLineBuf =
        rawLineBuf.length === 0
          ? frame.payload
          : Buffer.concat([rawLineBuf, frame.payload]);
      if (rawLineBuf.length + queuedCreditBytes > MAX_SSE_LINE_BUFFER_BYTES) {
        teardown(true, false);
        return;
      }
      // Credit is released ONLY for complete newline-delimited events after
      // they have been written to the SSE response; partial buffered fragments
      // remain uncredited until their completing newline arrives.
      let nl = rawLineBuf.indexOf(0x0a);
      while (nl !== -1) {
        const lineByteLen = nl + 1;
        const line = rawLineBuf.subarray(0, nl).toString("utf8");
        rawLineBuf = rawLineBuf.subarray(lineByteLen);
        emitRpcLine(line, lineByteLen);
        if (aborted) return;
        nl = rawLineBuf.indexOf(0x0a);
      }
    }
  };

  const sseHandle = {
    close: () => teardown(true, true),
  };

  const onAborted = (): void => teardown(true, false);
  const onResClose = (): void => teardown(true, false);
  const onResError = (): void => teardown(true, false);

  const teardown = (isAbort: boolean, emitReconnectError: boolean): void => {
    if (aborted) return;
    aborted = true;
    preChannelFrames.length = 0;
    rawLineBuf = Buffer.alloc(0);
    req.off?.("aborted", onAborted);
    res.off?.("close", onResClose);
    res.off?.("error", onResError);
    res.off?.("drain", drain);
    activeSseStreams.delete(sseHandle);
    activeSessions.delete(sseHandle);
    try {
      connectAbort.abort();
    } catch {
      // Ignore abort listener errors.
    }
    if (framedSession) {
      if (eventChannel !== null && isAbort) {
        framedSession.sendCloseChannel(eventChannel);
      }
      framedSession.close();
      framedSession = null;
    }
    if (!res.writableEnded && !res.destroyed) {
      if (headersSent) {
        try {
          res.end();
        } catch {
          // Ignore teardown write errors.
        }
      } else if (emitReconnectError) {
        // Never leave an in-flight HTTP subscriber hanging when OS resume or
        // bridge shutdown aborts before response headers were sent.
        try {
          writeError(
            res,
            503,
            "HERDR_CORE_RECONNECTING",
            "herdr-core event stream closed for reconnect.",
            extraHeaders,
          );
        } catch {
          res.destroy();
        }
      }
    }
  };

  activeSseStreams.add(sseHandle);
  activeSessions.add(sseHandle);

  // Node 16+ emits req "close" as soon as a bodyless GET finishes reading;
  // detect client disconnects via res "close", res "error", and req "aborted".
  req.once("aborted", onAborted);
  res.once("close", onResClose);
  res.once("error", onResError);
  res.on("drain", drain);

  try {
    const connected = await HerdrCoreFramedSession.connect(
      target,
      {
        onFrame: (frame) => {
          if (aborted || channelClosing) return;
          if (eventChannel === null || !snapshotReady) {
            pendingBytes += frame.payload.length;
            if (
              preChannelFrames.length >= MAX_PENDING_EVENT_FRAMES ||
              pendingBytes > MAX_SSE_LINE_BUFFER_BYTES
            ) {
              teardown(true, false);
              if (!res.headersSent && !res.destroyed) {
                writeError(
                  res,
                  502,
                  "HERDR_CORE_ERROR",
                  "Event backlog exceeded limit.",
                  extraHeaders,
                );
              }
              return;
            }
            preChannelFrames.push(frame);
            return;
          }
          if (framedSession) {
            handleChannelFrame(framedSession, frame);
          }
        },
        onClose: () => {
          if (aborted || channelClosing) return;
          if (!snapshotReady) {
            remoteClosedBeforeSnapshot = true;
            return;
          }
          finishGracefulClose();
        },
      },
      10_000,
      connectAbort.signal,
    );
    framedSession = connected.session;
    if (aborted) {
      framedSession.close();
      framedSession = null;
      return;
    }

    const sub = await framedSession.call<EventsSubscribeRpcResult>(
      "events.subscribe",
      params,
    );
    if (aborted) return;
    if (
      typeof sub.channel !== "number" ||
      !Number.isSafeInteger(sub.seq) ||
      !Array.isArray(sub.terminals)
    ) {
      teardown(true, false);
      if (!res.headersSent) {
        writeError(
          res,
          502,
          "HERDR_CORE_ERROR",
          "Invalid herdr-core events.subscribe response.",
          extraHeaders,
        );
      }
      return;
    }
    eventChannel = sub.channel;

    if (aborted || isSseStreamClosed(req, res)) {
      teardown(true, false);
      return;
    }

    res.writeHead(200, {
      ...extraHeaders,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.flushHeaders?.();
    headersSent = true;

    const { seq } = sub;
    const terminals = await enrichTerminalsWithSession(sub.terminals);
    if (aborted) return;
    const snapshotPayload = { seq, terminals };
    if (
      !writeSse(
        `event: snapshot\nid: ${seq}\ndata: ${JSON.stringify(snapshotPayload)}\n\n`,
      )
    ) {
      teardown(true, false);
      return;
    }
    snapshotReady = true;

    for (const frame of preChannelFrames.splice(0)) {
      if (aborted) return;
      handleChannelFrame(connected.session, frame);
    }
    if (remoteClosedBeforeSnapshot && !aborted && !channelClosing) {
      finishGracefulClose();
    }
    // Only hc heartbeats prove liveness. Do not synthesize relay keepalives.
  } catch (error) {
    const alreadyAborted = aborted;
    teardown(true, false);
    if (
      !alreadyAborted &&
      !res.headersSent &&
      !res.destroyed &&
      !res.writableEnded
    ) {
      const mapped = mapRpcError(error);
      writeError(res, mapped.status, mapped.code, mapped.message, extraHeaders);
    }
  }
}
