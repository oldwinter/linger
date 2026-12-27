import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import {
  JSONRPC_ERROR,
  MAX_MCP_BODY_BYTES,
  formatLoopbackUrlHost,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  isValidHttpAuthToken,
  jsonRpcError,
  normalizeLoopbackHost,
  timingSafeTokenEqual,
  type JsonRpcResponse,
} from "./protocol.js";

export interface McpHttpTransportOptions {
  readonly host: string;
  readonly port: number;
  readonly authToken: string;
  readonly readOnly: boolean;
  readonly signal?: AbortSignal;
}

export interface RunningMcpHttpServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly healthUrl: string;
  readonly authToken: string;
  readonly close: () => Promise<void>;
}

export interface McpHttpMessageOutcome {
  readonly kind: "response" | "accepted" | "bad_request";
  readonly payload?: JsonRpcResponse | readonly JsonRpcResponse[];
}

export type McpHttpMessageHandler = (
  rawJson: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<McpHttpMessageOutcome>;

const BODY_READ_TIMEOUT_MS = 15_000;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const serialized = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(serialized, "utf8")),
    ...extraHeaders,
  });
  res.end(serialized);
}

function sendEmpty(
  res: ServerResponse,
  statusCode: number,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "content-length": "0",
    ...extraHeaders,
  });
  res.end();
}

function isJsonContentType(header: string | string[] | undefined): boolean {
  if (typeof header !== "string") return false;
  const mediaType = header.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function extractBearerToken(
  header: string | string[] | undefined,
): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = /^Bearer ([\x21-\x7e]+)$/u.exec(header.trim());
  return match?.[1];
}

type ReadBodyOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too_large" }
  | { readonly kind: "aborted" }
  | { readonly kind: "timeout" };

async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<ReadBodyOutcome> {
  if (signal.aborted) {
    return { kind: "aborted" };
  }

  const rawContentLength = req.headers["content-length"];
  if (
    typeof rawContentLength === "string" &&
    /^\d+$/u.test(rawContentLength.trim())
  ) {
    const declared = Number(rawContentLength.trim());
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return { kind: "too_large" };
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  return await new Promise<ReadBodyOutcome>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAbort);
    };

    const finish = (outcome: ReadBodyOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => {
      req.pause();
      finish({ kind: "aborted" });
    };

    const timer = setTimeout(() => {
      req.pause();
      finish({ kind: "timeout" });
    }, BODY_READ_TIMEOUT_MS);

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finish({ kind: "too_large" });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      finish({ kind: "ok", text: Buffer.concat(chunks).toString("utf8") });
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal.aborted) {
        resolve({ kind: "aborted" });
        return;
      }
      reject(err);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.once("aborted", onAbort);
  });
}

export async function startMcpHttpServer(
  handleHttpMessage: McpHttpMessageHandler,
  options: McpHttpTransportOptions,
): Promise<RunningMcpHttpServer> {
  const normalizedHost = normalizeLoopbackHost(options.host);
  if (!normalizedHost) {
    throw new Error(
      `Refusing non-loopback MCP HTTP bind host "${options.host}"; only 127.0.0.1, ::1, and localhost are allowed.`,
    );
  }
  if (!isValidHttpAuthToken(options.authToken)) {
    throw new Error(
      "Refusing to start MCP HTTP server without a valid authToken (8 to 512 printable ASCII characters without whitespace).",
    );
  }

  const serverShutdownController = new AbortController();
  const onExternalAbort = () => {
    serverShutdownController.abort();
  };
  if (options.signal?.aborted) {
    serverShutdownController.abort();
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  const sockets = new Set<Socket>();
  const activeRequests = new Set<Promise<void>>();

  const server: Server = createServer((req, res) => {
    const task = handleRequest(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        sendJson(
          res,
          500,
          jsonRpcError(
            null,
            JSONRPC_ERROR.INTERNAL_ERROR,
            "Internal MCP HTTP server error.",
          ),
        );
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    });
    activeRequests.add(task);
    void task.finally(() => {
      activeRequests.delete(task);
    });
  });

  server.headersTimeout = 15_000;
  // Long-running governed calls (e.g. `wait approval`) are bounded by their
  // own timeout and cancelled immediately on client disconnect or shutdown.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 5_000;

  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    // 1. Strict Host header validation (DNS rebinding defense).
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: "forbidden_host" });
      return;
    }

    // 2. Strict Origin header validation (CSRF / cross-site browser defense).
    if (!isAllowedLoopbackOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: "forbidden_origin" });
      return;
    }

    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?", 1)[0] ?? "/";
    const method = (req.method ?? "GET").toUpperCase();

    // 3. Lightweight loopback health check (no secrets exposed).
    if (pathname === "/healthz") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return;
      }
      sendJson(res, 200, {
        status: "ok",
        transport: "http",
        read_only: options.readOnly,
      });
      return;
    }

    if (pathname !== "/mcp") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
      return;
    }

    // 4. Constant-time Bearer token authentication.
    const providedToken = extractBearerToken(req.headers.authorization);
    if (
      providedToken === undefined ||
      !timingSafeTokenEqual(providedToken, options.authToken)
    ) {
      sendJson(
        res,
        401,
        { error: "unauthorized" },
        { "www-authenticate": 'Bearer realm="lingerx-mcp"' },
      );
      return;
    }

    // 5. Strict Content-Type check.
    if (!isJsonContentType(req.headers["content-type"])) {
      sendJson(res, 415, {
        error: "unsupported_media_type",
        expected: "application/json",
      });
      return;
    }

    const reqController = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableFinished) {
        reqController.abort();
      }
    };
    res.once("close", abortIfDisconnected);
    req.once("aborted", abortIfDisconnected);

    const combinedSignal = AbortSignal.any([
      serverShutdownController.signal,
      reqController.signal,
    ]);

    try {
      // 6. Hard 1 MiB request body cap.
      const bodyOutcome = await readBoundedBody(
        req,
        MAX_MCP_BODY_BYTES,
        combinedSignal,
      );
      if (bodyOutcome.kind === "aborted") {
        return;
      }
      if (bodyOutcome.kind === "timeout") {
        sendJson(
          res,
          408,
          { error: "request_timeout" },
          { connection: "close" },
        );
        return;
      }
      if (bodyOutcome.kind === "too_large") {
        sendJson(
          res,
          413,
          { error: "payload_too_large", max_bytes: MAX_MCP_BODY_BYTES },
          { connection: "close" },
        );
        return;
      }

      // 7. Dispatch JSON-RPC 2.0 request/notification/batch with combined abort signal.
      const outcome = await handleHttpMessage(bodyOutcome.text, {
        signal: combinedSignal,
      });
      if (combinedSignal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      if (outcome.kind === "accepted") {
        sendEmpty(res, 202);
        return;
      }
      if (outcome.kind === "bad_request") {
        sendJson(res, 400, outcome.payload);
        return;
      }
      sendJson(res, 200, outcome.payload);
    } finally {
      res.removeListener("close", abortIfDisconnected);
      req.removeListener("aborted", abortIfDisconnected);
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(options.port, normalizedHost);
    });
  } catch (error) {
    options.signal?.removeEventListener("abort", onExternalAbort);
    throw error;
  }

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    options.signal?.removeEventListener("abort", onExternalAbort);
    server.close();
    throw new Error("Failed to determine bound MCP HTTP loopback address.");
  }

  const displayHost = formatLoopbackUrlHost(normalizedHost);
  const baseUrl = `http://${displayHost}:${addr.port}`;

  let closePromise: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      options.signal?.removeEventListener("abort", onExternalAbort);
      serverShutdownController.abort();
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await Promise.allSettled([serverClosed, ...activeRequests]);
    })();
    return closePromise;
  };

  return {
    host: normalizedHost,
    port: addr.port,
    url: `${baseUrl}/mcp`,
    healthUrl: `${baseUrl}/healthz`,
    authToken: options.authToken,
    close,
  };
}
