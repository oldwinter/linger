import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from "node:http";
import type { Socket } from "node:net";

export const MAX_REJECTED_BODY_DRAIN_BYTES = 64 * 1024;
export const DEFAULT_REJECTED_BODY_DRAIN_TIMEOUT_MS = 250;
const GRACEFUL_CLOSE_FORCE_DESTROY_MS = 250;

export interface RejectedBodyDrainOptions {
  readonly maxDrainBytes?: number;
  readonly timeoutMs?: number;
}

const pendingErrorResponses = new WeakSet<ServerResponse>();
const gracefulCloseScheduled = new WeakSet<Socket>();

function getConnectionHeaderValue(
  headers: OutgoingHttpHeaders,
): string | undefined {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "connection" && headers[key] !== undefined) {
      const value = headers[key];
      return Array.isArray(value) ? value.join(",") : String(value);
    }
  }
  return undefined;
}

function parseDeclaredContentLength(req: IncomingMessage): number | undefined {
  const raw = req.headers["content-length"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/u.test(trimmed)) return Number.POSITIVE_INFINITY;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function hasUnconsumedRequestBody(req: IncomingMessage | undefined): boolean {
  if (!req || (req.complete && req.readableEnded)) return false;
  if (
    req.readableLength > 0 ||
    req.headers["transfer-encoding"] !== undefined
  ) {
    return true;
  }
  const declared = parseDeclaredContentLength(req);
  return declared !== undefined && declared > 0;
}

function scheduleGracefulSocketClose(
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const socket = req.socket;
  if (!socket || socket.destroyed || gracefulCloseScheduled.has(socket)) return;
  gracefulCloseScheduled.add(socket);

  const onFinish = (): void => {
    if (socket.destroyed) return;
    if (!socket.writableEnded) {
      socket.end();
    }
    const forceCloseTimer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, GRACEFUL_CLOSE_FORCE_DESTROY_MS);
    forceCloseTimer.unref?.();
    socket.once("close", () => clearTimeout(forceCloseTimer));
  };

  if (res.writableFinished) {
    onFinish();
  } else {
    res.once("finish", onFinish);
  }
}

function writeJsonPayload(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Writes a JSON error response while safely handling unconsumed or unframed
 * request bodies on HTTP/1.1 keep-alive connections across Linux and macOS:
 * - Framed chunked or Content-Length bodies (<= 64 KiB within 250 ms) are
 *   drained to `end` before sending the error response with `Connection: close`
 *   so the peer finishes writing without hitting a BSD TCP RST / `socket hang up`.
 * - Oversized (> 64 KiB) or stalled (> 250 ms) rejected bodies stop draining
 *   (`req.pause()`), reply with `Connection: close`, and close gracefully.
 * - Seemingly bodyless rejected requests (such as `DELETE` sent by Node's
 *   `http.ClientRequest` with raw unframed trailing bytes and no `Content-Length`
 *   or `Transfer-Encoding`) also reply with `Connection: close` so keep-alive
 *   agents (including Node 26's `http.globalAgent`) never reuse a poisoned socket.
 */
export function writeErrorWithBoundedDrain(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: OutgoingHttpHeaders = {},
  details?: object,
  options: RejectedBodyDrainOptions = {},
): void {
  if (
    res.headersSent ||
    res.writableEnded ||
    res.destroyed ||
    pendingErrorResponses.has(res)
  ) {
    return;
  }

  const body = { error: { code, message, ...(details ? { details } : {}) } };
  const req = res.req;
  const explicitConnection = getConnectionHeaderValue(extraHeaders);
  const closeHeaders: OutgoingHttpHeaders = {
    connection: "close",
    ...extraHeaders,
  };

  if (explicitConnection !== undefined) {
    if (
      req &&
      !req.complete &&
      explicitConnection.toLowerCase().includes("close")
    ) {
      if (!req.destroyed) req.pause();
      scheduleGracefulSocketClose(req, res);
    }
    writeJsonPayload(res, status, body, extraHeaders);
    return;
  }

  if (!req || !hasUnconsumedRequestBody(req)) {
    if (req) {
      scheduleGracefulSocketClose(req, res);
    }
    writeJsonPayload(res, status, body, closeHeaders);
    return;
  }

  const maxDrainBytes = options.maxDrainBytes ?? MAX_REJECTED_BODY_DRAIN_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REJECTED_BODY_DRAIN_TIMEOUT_MS;

  const writeAndClose = (): void => {
    if (!req.destroyed) req.pause();
    scheduleGracefulSocketClose(req, res);
    writeJsonPayload(res, status, body, closeHeaders);
  };

  const declaredLength = parseDeclaredContentLength(req);
  if (
    req.aborted ||
    req.destroyed ||
    req.readableEnded ||
    (declaredLength !== undefined && declaredLength > maxDrainBytes)
  ) {
    writeAndClose();
    return;
  }

  pendingErrorResponses.add(res);
  let drainedBytes = 0;
  let finished = false;
  let timer: NodeJS.Timeout | undefined;

  const finishOnce = (cleanlyDrained: boolean): void => {
    if (finished) return;
    finished = true;
    pendingErrorResponses.delete(res);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    req.off("data", onData);
    req.off("end", onEnd);
    req.off("error", onTerminate);
    req.off("aborted", onTerminate);
    req.off("close", onTerminate);
    res.off("close", onTerminate);
    if (cleanlyDrained) {
      scheduleGracefulSocketClose(req, res);
      writeJsonPayload(res, status, body, closeHeaders);
    } else {
      writeAndClose();
    }
  };

  const onData = (chunk: Buffer | string): void => {
    drainedBytes +=
      typeof chunk === "string"
        ? Buffer.byteLength(chunk, "utf8")
        : chunk.length;
    if (drainedBytes > maxDrainBytes) {
      finishOnce(false);
    }
  };

  const onEnd = (): void => {
    finishOnce(req.complete);
  };

  const onTerminate = (): void => {
    finishOnce(false);
  };

  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => finishOnce(false), timeoutMs);
    timer.unref?.();
  }

  req.on("data", onData);
  req.on("end", onEnd);
  req.on("error", onTerminate);
  req.on("aborted", onTerminate);
  req.on("close", onTerminate);
  res.on("close", onTerminate);
  req.resume();
}
