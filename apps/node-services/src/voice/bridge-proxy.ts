import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { UpgradeHandler } from "../http-host.js";
import { sanitizeErrorForLog } from "./sanitize-error.js";
import {
  isSafeBridgePhoneId,
  isValidLoopbackPort,
} from "./voice-hardening-lingerx.js";

export const VOICE_BRIDGE_PATH = "/v1/voice-bridge";
/** The Bridge refuses larger messages; one phone audio message is 4.8 KB. */
export const MAX_BRIDGE_MESSAGE_BYTES = 64 * 1024;
export const BRIDGE_CONNECT_TIMEOUT_MS = 5_000;
/** Hard cap on queued outbound bytes per proxied socket before tearing down a stalled peer. */
export const MAX_BRIDGE_BUFFERED_BYTES = 1024 * 1024;
/** Grace period for a peer to answer a WebSocket Close frame before forceful termination. */
export const BRIDGE_CLOSE_GRACE_MS = 2_000;

export interface ProxyVoiceBridgeOptions {
  readonly credential: string | undefined;
  readonly target: () => { port: number; token: string } | undefined;
  readonly logger: JsonLogger;
  /** Open relayed and connecting sockets, so the role can end them when it stops. */
  readonly sockets: Set<{ terminate(): void }>;
  readonly connectTimeoutMs?: number;
  readonly closeGraceMs?: number;
  readonly maxBufferedBytes?: number;
}

const noop = () => undefined;

/**
 * Relays the Mobile Gateway's Voice Bridge socket to the Bridge worker, one
 * message for one message, keeping binary and text apart. Only TeamHub's
 * node-services credential opens it; the worker sees only this process's
 * per-run token and the phone the Gateway named.
 */
export function proxyVoiceBridge(
  options: ProxyVoiceBridgeOptions,
): UpgradeHandler {
  const connectTimeoutMs =
    options.connectTimeoutMs ?? BRIDGE_CONNECT_TIMEOUT_MS;
  const closeGraceMs = options.closeGraceMs ?? BRIDGE_CLOSE_GRACE_MS;
  const maxBufferedBytes =
    options.maxBufferedBytes ?? MAX_BRIDGE_BUFFERED_BYTES;
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BRIDGE_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  return (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (
      !options.credential ||
      !hasBearerToken(request.headers.authorization, options.credential)
    ) {
      reject(socket, 401, "Unauthorized", "WWW-Authenticate: Bearer\r\n");
      return;
    }
    const target = options.target();
    if (!target) {
      reject(socket, 503, "Service Unavailable");
      return;
    }
    if (!isValidLoopbackPort(target.port)) {
      options.logger.log("warn", "voice.bridge_invalid_target", {
        reason: "invalid_port",
      });
      reject(socket, 502, "Bad Gateway");
      return;
    }
    const secrets = [target.token, options.credential];
    const phoneId = request.headers["x-linger-phone-id"];
    if (phoneId !== undefined && !isSafeBridgePhoneId(phoneId)) {
      reject(socket, 400, "Bad Request");
      return;
    }
    let upstream: WebSocket;
    try {
      upstream = new WebSocket(
        `ws://127.0.0.1:${target.port}${VOICE_BRIDGE_PATH}`,
        {
          headers: {
            authorization: `Bearer ${target.token}`,
            ...(phoneId !== undefined ? { "x-linger-phone-id": phoneId } : {}),
          },
          handshakeTimeout: connectTimeoutMs,
          maxPayload: MAX_BRIDGE_MESSAGE_BYTES,
          perMessageDeflate: false,
        },
      );
    } catch (error) {
      options.logger.log("warn", "voice.bridge_unreachable", {
        error: sanitizeErrorForLog(error, secrets),
      });
      reject(socket, 502, "Bad Gateway");
      return;
    }

    let settled = false;
    let upgraded = false;

    const detachPendingListeners = () => {
      socket.off("error", onSocketError);
      socket.off("end", onSocketClose);
      socket.off("close", onSocketClose);
      socket.off("readable", noop);
      upstream.off("unexpected-response", onUnexpectedResponse);
      upstream.off("error", onUpstreamError);
      upstream.off("close", onUpstreamClose);
      upstream.off("open", onUpstreamOpen);
    };

    const abortPending = (status?: number, reason?: string) => {
      if (settled) return;
      settled = true;
      options.sockets.delete(pendingHandle);
      detachPendingListeners();
      // Keep a no-op error handler while tearing down so an async ECONNRESET
      // or handshake abort never turns into an uncaught exception.
      upstream.on("error", noop);
      if (
        upstream.readyState === WebSocket.CONNECTING ||
        upstream.readyState === WebSocket.OPEN
      ) {
        upstream.terminate();
      }
      if (status !== undefined && reason !== undefined) {
        reject(socket, status, reason);
      } else if (!socket.destroyed) {
        socket.destroy();
      }
    };

    const pendingHandle = {
      terminate() {
        abortPending();
      },
    };
    options.sockets.add(pendingHandle);

    const onSocketError = () => {
      abortPending();
    };
    const onSocketClose = () => {
      if (!upgraded) {
        abortPending();
      }
    };
    const onUnexpectedResponse = (
      _request: unknown,
      response: IncomingMessage,
    ) => {
      const status = response.statusCode ?? 502;
      response.on("error", noop);
      response.resume();
      abortPending(
        status === 400 ? 400 : 502,
        status === 400 ? "Bad Request" : "Bad Gateway",
      );
    };
    const onUpstreamError = (error: Error) => {
      if (settled) return;
      options.logger.log("warn", "voice.bridge_unreachable", {
        error: sanitizeErrorForLog(error, secrets),
      });
      abortPending(502, "Bad Gateway");
    };
    const onUpstreamClose = () => {
      if (!upgraded) {
        abortPending(502, "Bad Gateway");
      }
    };
    const onUpstreamOpen = () => {
      if (settled) return;
      if (socket.destroyed || upstream.readyState !== WebSocket.OPEN) {
        settled = true;
        options.sockets.delete(pendingHandle);
        detachPendingListeners();
        upstream.on("error", noop);
        if (upstream.readyState === WebSocket.OPEN) {
          closeWithGrace(upstream, 1001, closeGraceMs);
        } else {
          upstream.terminate();
        }
        return;
      }
      try {
        server.handleUpgrade(request, socket, head, (downstream) => {
          upgraded = true;
          settled = true;
          options.sockets.delete(pendingHandle);
          detachPendingListeners();
          relay(downstream, upstream, options.sockets, options.logger, {
            closeGraceMs,
            maxBufferedBytes,
            secrets,
          });
        });
        if (!upgraded && !settled) {
          settled = true;
          options.sockets.delete(pendingHandle);
          detachPendingListeners();
          upstream.on("error", noop);
          upstream.terminate();
        }
      } catch (error) {
        options.logger.log("warn", "voice.bridge_upgrade_failed", {
          error: sanitizeErrorForLog(error, secrets),
        });
        abortPending(400, "Bad Request");
      }
    };

    socket.on("error", onSocketError);
    socket.once("end", onSocketClose);
    socket.once("close", onSocketClose);
    // Start reading from the paused upgrade socket without consuming bytes so
    // FIN/RST from a departing client fires end/close while upstream connects.
    socket.on("readable", noop);
    upstream.once("unexpected-response", onUnexpectedResponse);
    upstream.once("error", onUpstreamError);
    upstream.once("close", onUpstreamClose);
    upstream.once("open", onUpstreamOpen);
  };
}

function relay(
  downstream: WebSocket,
  upstream: WebSocket,
  sockets: Set<{ terminate(): void }>,
  logger: JsonLogger,
  config: {
    readonly closeGraceMs: number;
    readonly maxBufferedBytes: number;
    readonly secrets: readonly (string | undefined)[];
  },
) {
  if (
    downstream.readyState !== WebSocket.OPEN ||
    upstream.readyState !== WebSocket.OPEN
  ) {
    downstream.on("error", noop);
    upstream.on("error", noop);
    if (downstream.readyState !== WebSocket.CLOSED) downstream.terminate();
    if (upstream.readyState !== WebSocket.CLOSED) upstream.terminate();
    return;
  }

  let closed = false;
  let downstreamClosed = false;
  let upstreamClosed = false;
  const graceTimers = new Set<NodeJS.Timeout>();

  const clearGraceTimers = () => {
    for (const timer of graceTimers) clearTimeout(timer);
    graceTimers.clear();
  };

  const closePeer = (peer: WebSocket, code: number) => {
    if (peer.readyState === WebSocket.OPEN) {
      const timer = closeWithGrace(
        peer,
        sendableCode(code),
        config.closeGraceMs,
        (t) => graceTimers.delete(t),
      );
      if (timer) {
        graceTimers.add(timer);
      }
    } else if (peer.readyState === WebSocket.CONNECTING) {
      peer.terminate();
    }
  };

  const detachMessageListeners = () => {
    downstream.off("message", onDownstreamMessage);
    upstream.off("message", onUpstreamMessage);
  };

  const terminateBoth = () => {
    closed = true;
    sockets.delete(pair);
    detachMessageListeners();
    clearGraceTimers();
    if (downstream.readyState !== WebSocket.CLOSED) downstream.terminate();
    if (upstream.readyState !== WebSocket.CLOSED) upstream.terminate();
  };

  const pair = { terminate: terminateBoth };
  sockets.add(pair);

  const forwardMessage = (to: WebSocket, data: RawData, isBinary: boolean) => {
    if (closed || to.readyState !== WebSocket.OPEN) return;
    const frameBytes = rawDataByteLength(data);
    if (to.bufferedAmount + frameBytes > config.maxBufferedBytes) {
      logger.log("warn", "voice.bridge_backpressure_exceeded", {
        bufferedBytes: to.bufferedAmount,
        frameBytes,
        maxBufferedBytes: config.maxBufferedBytes,
      });
      closed = true;
      sockets.delete(pair);
      detachMessageListeners();
      closePeer(downstream, 1011);
      closePeer(upstream, 1011);
      return;
    }
    try {
      to.send(data, { binary: isBinary }, (error) => {
        if (error) {
          logger.log("warn", "voice.bridge_send_failed", {
            error: sanitizeErrorForLog(error, config.secrets),
          });
          terminateBoth();
        }
      });
    } catch (error) {
      logger.log("warn", "voice.bridge_send_failed", {
        error: sanitizeErrorForLog(error, config.secrets),
      });
      terminateBoth();
    }
  };

  const onDownstreamMessage = (data: RawData, isBinary: boolean) => {
    forwardMessage(upstream, data, isBinary);
  };
  const onUpstreamMessage = (data: RawData, isBinary: boolean) => {
    forwardMessage(downstream, data, isBinary);
  };

  const onClose =
    (side: "downstream" | "upstream", to: WebSocket) => (code: number) => {
      if (side === "downstream") downstreamClosed = true;
      else upstreamClosed = true;
      closed = true;
      sockets.delete(pair);
      detachMessageListeners();
      if (downstreamClosed && upstreamClosed) {
        clearGraceTimers();
        return;
      }
      closePeer(to, code);
    };

  const onError = (error: Error) => {
    logger.log("warn", "voice.bridge_socket_error", {
      error: sanitizeErrorForLog(error, config.secrets),
    });
    terminateBoth();
  };

  downstream.on("message", onDownstreamMessage);
  upstream.on("message", onUpstreamMessage);
  downstream.once("close", onClose("downstream", upstream));
  upstream.once("close", onClose("upstream", downstream));
  downstream.on("error", onError);
  upstream.on("error", onError);
}

function closeWithGrace(
  socket: WebSocket,
  code: number,
  graceMs: number,
  onClear?: (timer: NodeJS.Timeout) => void,
): NodeJS.Timeout | undefined {
  try {
    socket.close(code);
  } catch {
    socket.terminate();
    return undefined;
  }
  const timer = setTimeout(() => {
    onClear?.(timer);
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
  }, graceMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  socket.once("close", () => {
    clearTimeout(timer);
    onClear?.(timer);
  });
  return timer;
}

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) total += chunk.byteLength;
    return total;
  }
  return data.byteLength;
}

/** Codes such as 1005 and 1006 describe a missing close frame. */
function sendableCode(code: number) {
  return (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1000;
}

function reject(socket: Duplex, status: number, reason: string, extra = "") {
  if (socket.destroyed) return;
  if (socket.listenerCount("error") === 0) {
    socket.on("error", () => socket.destroy());
  }
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`,
  );
}
