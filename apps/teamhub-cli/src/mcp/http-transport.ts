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
) => Promise<McpHttpMessageOutcome>;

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

async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too_large" }
> {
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

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (
      outcome:
        | { readonly kind: "ok"; readonly text: string }
        | { readonly kind: "too_large" },
    ) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        req.removeListener("error", onError);
        req.pause();
        finish({ kind: "too_large" });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      finish({ kind: "ok", text: Buffer.concat(chunks).toString("utf8") });
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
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

  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          jsonRpcError(
            null,
            JSONRPC_ERROR.INTERNAL_ERROR,
            "Internal MCP HTTP server error.",
          ),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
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

    // 6. Hard 1 MiB request body cap.
    const bodyOutcome = await readBoundedBody(req, MAX_MCP_BODY_BYTES);
    if (bodyOutcome.kind === "too_large") {
      sendJson(
        res,
        413,
        { error: "payload_too_large", max_bytes: MAX_MCP_BODY_BYTES },
        { connection: "close" },
      );
      return;
    }

    // 7. Dispatch JSON-RPC 2.0 request/notification/batch.
    const outcome = await handleHttpMessage(bodyOutcome.text);
    if (outcome.kind === "accepted") {
      sendEmpty(res, 202);
      return;
    }
    if (outcome.kind === "bad_request") {
      sendJson(res, 400, outcome.payload);
      return;
    }
    sendJson(res, 200, outcome.payload);
  };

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

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to determine bound MCP HTTP loopback address.");
  }

  const displayHost = formatLoopbackUrlHost(normalizedHost);
  const baseUrl = `http://${displayHost}:${addr.port}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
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
