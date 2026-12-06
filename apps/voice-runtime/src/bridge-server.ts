import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { hasBearerToken } from "@linger/service-kit/node";
import { WebSocketServer } from "ws";
import { VoiceBridge, type BridgeOptions } from "./bridge.js";
import {
  hasAsciiControlChars,
  isLoopbackHostHeader,
  sanitizeErrorForLog,
} from "./local-companion/loopback.js";

export const voiceBridgePath = "/v1/voice-bridge";
const phoneIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const bridgeHeadersTimeoutMs = 15_000;
const bridgeRequestTimeoutMs = 30_000;
const bridgeKeepAliveTimeoutMs = 10_000;
const bridgeMaxHeadersCount = 100;
const bridgeMaxConnections = 64;

/**
 * Serves the Voice Bridge socket and a health answer on one loopback port.
 * Only node-services, which proxies the Mobile Gateway's socket, holds the
 * per-process token.
 */
export async function startBridgeServer(
  options: BridgeOptions & { readonly port: number; readonly token: string },
) {
  if (!options.token.trim()) {
    throw new Error("VOICE_BRIDGE_TOKEN is required");
  }
  const bridge = new VoiceBridge(options);
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
  sockets.on("error", (error: unknown) => {
    options.logger.log("warn", "voice_bridge.ws_server_error", {
      error: sanitizeErrorForLog(error, [
        options.livekitApiSecret,
        options.token,
      ]),
    });
  });
  const server = createServer((request, response) => {
    const baseHeaders = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (
      !isLoopbackHostHeader(request.headers.host) ||
      request.headers.origin !== undefined
    ) {
      response.writeHead(403, baseHeaders).end();
      return;
    }
    response.writeHead(request.method === "GET" ? 200 : 405, baseHeaders).end();
  });
  server.headersTimeout = bridgeHeadersTimeoutMs;
  server.requestTimeout = bridgeRequestTimeoutMs;
  server.keepAliveTimeout = bridgeKeepAliveTimeoutMs;
  server.maxHeadersCount = bridgeMaxHeadersCount;
  server.maxConnections = bridgeMaxConnections;

  server.on(
    "upgrade",
    (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (
        !isLoopbackHostHeader(request.headers.host) ||
        request.headers.origin !== undefined
      ) {
        reject(socket, 403, "Forbidden");
        return;
      }
      const rawUrl = request.url ?? "/";
      if (
        !rawUrl.startsWith("/") ||
        rawUrl.startsWith("//") ||
        hasAsciiControlChars(rawUrl)
      ) {
        reject(socket, 400, "Bad Request");
        return;
      }
      let pathname: string;
      try {
        pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
      } catch {
        reject(socket, 400, "Bad Request");
        return;
      }
      if (pathname !== voiceBridgePath) {
        reject(socket, 404, "Not Found");
        return;
      }
      if (!hasBearerToken(request.headers.authorization, options.token)) {
        reject(socket, 401, "Unauthorized", "WWW-Authenticate: Bearer\r\n");
        return;
      }
      const phoneId = request.headers["x-linger-phone-id"];
      if (typeof phoneId !== "string" || !phoneIdPattern.test(phoneId)) {
        reject(socket, 400, "Bad Request");
        return;
      }
      sockets.handleUpgrade(request, socket, head, (webSocket) =>
        bridge.accept(webSocket, phoneId),
      );
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", (error: unknown) => {
    options.logger.log("warn", "voice_bridge.server_error", {
      error: sanitizeErrorForLog(error, [
        options.livekitApiSecret,
        options.token,
      ]),
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    bridge,
    async close() {
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await bridge.close();
      for (const client of sockets.clients) client.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      server.closeIdleConnections();
      server.closeAllConnections();
      await serverClosed;
    },
  };
}

function reject(socket: Duplex, status: number, reason: string, extra = "") {
  if (socket.destroyed) return;
  socket.on("error", () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`,
  );
}
