import { StringDecoder } from "node:string_decoder";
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
  type PaneHealthEvaluator,
} from "./pane-health.js";
import {
  formatPtyExhaustedMessage,
  isPtyExhaustedError,
  PTY_EXHAUSTED_CODE,
} from "./session-pty.js";
import type { HerdrCorePtyUsage, HerdrCoreTerminal } from "./types.js";

const MAX_ACTIVE_SSE_STREAMS = 16;
const MAX_PENDING_EVENT_FRAMES = 512;
const MAX_SSE_LINE_BUFFER_BYTES = 4 * 1024 * 1024;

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
  readonly readScreen?: (
    address: string,
    lines: number,
  ) => Promise<string | null>;
  readonly getTerminal?: (address: string) => Promise<HerdrCoreTerminal | null>;
  readonly validateIdentifier: (raw: unknown) => string | null;
  readonly writeError: (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    extraHeaders?: OutgoingHttpHeaders,
  ) => void;
}

export function mapRpcError(
  error: unknown,
  ptyUsage?: HerdrCorePtyUsage | null,
): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (isPtyExhaustedError(error)) {
    return {
      status: 503,
      code: PTY_EXHAUSTED_CODE,
      message: formatPtyExhaustedMessage(ptyUsage ?? null),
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

export async function handleHerdrCoreEventsSse({
  req,
  res,
  target,
  query,
  extraHeaders,
  activeSessions,
  sseStreams,
  paneHealth,
  readScreen,
  getTerminal,
  validateIdentifier,
  writeError,
}: HandleHerdrCoreEventsSseOptions): Promise<void> {
  const activeSseStreams = getActiveSseStreams(activeSessions);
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

  req.setTimeout(0);
  res.setTimeout(0);
  req.socket?.setTimeout(0);

  let eventChannel: number | null = null;
  let headersSent = false;
  let closed = false;
  let lineBuffer = "";
  let framedSession: HerdrCoreFramedSession | null = null;
  const decoder = new StringDecoder("utf8");
  let pendingBytes = 0;
  let heldCredit = 0;
  let backpressured = false;
  const preChannelFrames: HerdrCoreFrame[] = [];

  const writeSse = (chunk: string): void => {
    if (closed || !headersSent || res.writableEnded || res.destroyed) return;
    try {
      if (
        res.writableLength + Buffer.byteLength(chunk) >
        MAX_SSE_LINE_BUFFER_BYTES
      ) {
        teardown();
        return;
      }
      if (!res.write(chunk)) backpressured = true;
    } catch {
      teardown();
    }
  };

  const drain = () => {
    backpressured = false;
    if (closed || !framedSession || eventChannel === null || !heldCredit)
      return;
    const bytes = heldCredit;
    heldCredit = 0;
    framedSession.sendCredit(eventChannel, bytes);
  };

  let trackedTerminals = new Map<string, HerdrCoreTerminal>();

  const enrichTerminals = async (
    terminals: readonly HerdrCoreTerminal[],
  ): Promise<HerdrCoreTerminal[]> => {
    trackedTerminals = new Map(terminals.map((term) => [term.address, term]));
    if (!paneHealth) return [...terminals];
    const live = new Set<string>();
    const out: HerdrCoreTerminal[] = [];
    for (const term of terminals) {
      if (term.state === "live") {
        live.add(term.address);
        const evaluation = await paneHealth.evaluate(term, readScreen);
        out.push(applyPaneHealthToTerminal(term, evaluation));
      } else {
        out.push(term);
      }
    }
    paneHealth.prune(live);
    return out;
  };

  let eventQueue: Promise<void> = Promise.resolve();

  const enqueueEmit = (task: () => Promise<void>): void => {
    eventQueue = eventQueue.then(task).catch(() => undefined);
  };

  const emitRpcLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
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
      return;
    }
    if (parsed.method === "heartbeat") {
      enqueueEmit(async () => {
        writeSse("event: heartbeat\ndata: {}\n\n");
      });
      return;
    }
    if (parsed.method === "event" && parsed.params) {
      const paramsObj = parsed.params;
      const seq = paramsObj.seq;
      const idLine =
        typeof seq === "number" && Number.isFinite(seq) ? `id: ${seq}\n` : "";
      enqueueEmit(async () => {
        if (closed) return;
        let outgoing = paramsObj;
        const evType = typeof paramsObj.type === "string" ? paramsObj.type : "";
        const evTerminal =
          typeof paramsObj.terminal === "string" ? paramsObj.terminal : "";
        if (evType === "removed" && evTerminal) {
          trackedTerminals.delete(evTerminal);
        }
        if (
          paneHealth &&
          evTerminal &&
          (evType === "status" || evType === "turn" || evType === "created")
        ) {
          const term =
            trackedTerminals.get(evTerminal) ??
            (getTerminal
              ? await getTerminal(evTerminal).catch(() => null)
              : null);
          if (term && !closed) {
            const evaluation = await paneHealth.evaluate(term, readScreen);
            const rawData =
              paramsObj.data &&
              typeof paramsObj.data === "object" &&
              !Array.isArray(paramsObj.data)
                ? (paramsObj.data as Record<string, unknown>)
                : undefined;
            if (rawData) {
              outgoing = {
                ...paramsObj,
                data: {
                  ...rawData,
                  health: evaluation.health,
                },
              };
            }
          }
        }
        writeSse(
          `event: event\n${idLine}data: ${JSON.stringify(outgoing)}\n\n`,
        );
      });
      return;
    }
    if (parsed.method === "missed" && parsed.params) {
      const paramsObj = parsed.params;
      const seq = paramsObj.seq;
      const idLine =
        typeof seq === "number" && Number.isFinite(seq) ? `id: ${seq}\n` : "";
      enqueueEmit(async () => {
        if (closed) return;
        let outgoing = paramsObj;
        if (paneHealth && Array.isArray(paramsObj.terminals)) {
          const enriched = await enrichTerminals(
            paramsObj.terminals as readonly HerdrCoreTerminal[],
          );
          outgoing = { ...paramsObj, terminals: enriched };
        }
        writeSse(
          `event: missed\n${idLine}data: ${JSON.stringify(outgoing)}\n\n`,
        );
      });
    }
  };

  const handleChannelFrame = (
    session: HerdrCoreFramedSession,
    frame: HerdrCoreFrame,
  ): void => {
    if (closed || frame.channel !== eventChannel) return;
    if (frame.kind === FrameKind.CLOSE) {
      teardown();
      return;
    }
    if (frame.kind !== FrameKind.DATA) return;
    if (frame.payload.length > 0) {
      lineBuffer += decoder.write(frame.payload);
      if (Buffer.byteLength(lineBuffer, "utf8") > MAX_SSE_LINE_BUFFER_BYTES) {
        teardown();
        return;
      }
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        emitRpcLine(line);
        if (closed) return;
        nl = lineBuffer.indexOf("\n");
      }
      if (backpressured) {
        heldCredit += frame.payload.length;
        if (heldCredit > MAX_SSE_LINE_BUFFER_BYTES) teardown();
      } else {
        session.sendCredit(frame.channel, frame.payload.length);
      }
    }
  };

  const sseHandle = {
    close: () => teardown(),
  };

  const teardown = (): void => {
    if (closed) return;
    closed = true;
    preChannelFrames.length = 0;
    lineBuffer = "";
    res.off("drain", drain);
    activeSseStreams.delete(sseHandle);
    sseStreams?.delete(sseHandle);
    activeSessions.delete(sseHandle);
    if (framedSession) {
      if (eventChannel !== null) {
        framedSession.sendCloseChannel(eventChannel);
      }
      framedSession.close();
      framedSession = null;
    }
    if (headersSent && !res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Ignore teardown write errors.
      }
    }
  };

  activeSseStreams.add(sseHandle);
  sseStreams?.add(sseHandle);
  activeSessions.add(sseHandle);

  // Node 16+ emits req "close" as soon as a bodyless GET finishes reading;
  // detect client disconnects via res "close" and req "aborted" instead.
  req.once("aborted", teardown);
  res.once("close", teardown);
  res.on("drain", drain);

  try {
    const connected = await HerdrCoreFramedSession.connect(target, {
      onFrame: (frame) => {
        if (closed) return;
        if (eventChannel === null || !headersSent) {
          pendingBytes += frame.payload.length;
          if (
            preChannelFrames.length >= MAX_PENDING_EVENT_FRAMES ||
            pendingBytes > MAX_SSE_LINE_BUFFER_BYTES
          ) {
            teardown();
            if (!res.headersSent && !res.destroyed)
              writeError(
                res,
                502,
                "HERDR_CORE_ERROR",
                "Event backlog exceeded limit.",
                extraHeaders,
              );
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
        teardown();
      },
    });
    framedSession = connected.session;
    if (closed) {
      framedSession.close();
      return;
    }

    const sub = await framedSession.call<EventsSubscribeRpcResult>(
      "events.subscribe",
      params,
    );
    if (closed) return;
    if (
      typeof sub.channel !== "number" ||
      !Number.isSafeInteger(sub.seq) ||
      !Array.isArray(sub.terminals)
    ) {
      teardown();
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
    const terminals = await enrichTerminals(sub.terminals);
    if (closed) return;
    const snapshotPayload = { seq, terminals };
    writeSse(
      `event: snapshot\nid: ${seq}\ndata: ${JSON.stringify(snapshotPayload)}\n\n`,
    );

    for (const frame of preChannelFrames.splice(0)) {
      if (closed) return;
      handleChannelFrame(connected.session, frame);
    }
    // Only hc heartbeats prove liveness. Do not synthesize relay keepalives.
  } catch (error) {
    teardown();
    if (!res.headersSent && !res.destroyed) {
      const mapped = mapRpcError(error);
      writeError(res, mapped.status, mapped.code, mapped.message, extraHeaders);
    }
  }
}
