import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";

const LIVEKIT_CREDENTIAL_TTL_MS = 2 * 60 * 60 * 1000;
const LIVEKIT_CREDENTIAL_MAX_ENTRIES = 256;

const ALLOWED_LIVEKIT_HTTP_PATHS: ReadonlySet<string> = new Set([
  "/rtc",
  "/rtc/validate",
]);

const ALLOWED_LIVEKIT_WS_PATHS: ReadonlySet<string> = new Set(["/rtc"]);

interface IssuedLiveKitCredential {
  readonly digest: Buffer;
  readonly deviceId: string;
  readonly expiresAt: number;
}

/**
 * Tracks LiveKit credentials issued via authenticated Companion voice-session
 * requests, binding each credential to its paired deviceId using keyed
 * HMAC-SHA256 digests so unauthenticated callers and revoked devices cannot
 * reach the local LiveKit signaling server.
 */
export class LiveKitCredentialRegistry {
  readonly #hmacKey = randomBytes(32);
  readonly #entries = new Map<string, IssuedLiveKitCredential>();

  #digest(credential: string): Buffer {
    return createHmac("sha256", this.#hmacKey).update(credential).digest();
  }

  #prune(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) {
        this.#entries.delete(key);
      }
    }
  }

  register(
    credential: string,
    deviceId: string,
    ttlMs = LIVEKIT_CREDENTIAL_TTL_MS,
  ): void {
    const trimmed = credential.trim();
    if (!trimmed || !deviceId) return;
    const now = Date.now();
    this.#prune(now);
    const digest = this.#digest(trimmed);
    const key = digest.toString("hex");
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= LIVEKIT_CREDENTIAL_MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) {
        this.#entries.delete(oldest);
      }
    }
    this.#entries.set(key, {
      digest,
      deviceId,
      expiresAt: now + ttlMs,
    });
  }

  verify(
    rawToken: string,
    isDeviceActive: (deviceId: string) => boolean,
  ): string | undefined {
    const trimmed = rawToken.trim();
    if (!trimmed) return undefined;
    const now = Date.now();
    const candidate = this.#digest(trimmed);
    const key = candidate.toString("hex");
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (
      entry.expiresAt <= now ||
      entry.digest.length !== candidate.length ||
      !timingSafeEqual(entry.digest, candidate)
    ) {
      this.#entries.delete(key);
      return undefined;
    }
    if (!isDeviceActive(entry.deviceId)) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry.deviceId;
  }

  revokeDevice(deviceId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.deviceId === deviceId) {
        this.#entries.delete(key);
      }
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}

export interface LiveKitProxyDeps {
  readonly tls: boolean;
  readonly getTargetUrl: () => string | undefined;
  readonly setTargetUrl: (url: string) => void;
  readonly authenticateBearer: (req: IncomingMessage) => string | undefined;
  readonly registerIssuedCredential?: (
    credential: string,
    deviceId: string,
  ) => void;
  readonly verifyAccessToken: (token: string) => string | undefined;
  readonly buildUpstreamHeaders: (
    req: IncomingMessage,
    upstreamHost: string,
    extra: Record<string, string | undefined>,
  ) => OutgoingHttpHeaders;
  readonly trackConnection: (conn: {
    deviceId: string;
    kind: "http" | "ws";
    destroy: () => void;
  }) => number;
  readonly untrackConnection: (connId: number) => void;
  readonly writeError: (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
  ) => void;
  readonly rejectUpgrade: (
    socket: Duplex,
    status: number,
    reason: string,
  ) => void;
}

export function isVoiceCredentialsRoute(
  method: string | undefined,
  pathname: string,
  statusCode: number | undefined,
  contentType: string,
): boolean {
  return (
    (method ?? "GET").toUpperCase() === "POST" &&
    /^\/v0\/voice-sessions\/[^/]+\/connection-credentials$/u.test(pathname) &&
    statusCode !== undefined &&
    statusCode >= 200 &&
    statusCode < 300 &&
    contentType.toLowerCase().includes("application/json")
  );
}

export function resolveLoopbackLiveKitTarget(
  raw: string | undefined,
): URL | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const scheme = parsed.protocol.toLowerCase();
    if (
      scheme !== "ws:" &&
      scheme !== "wss:" &&
      scheme !== "http:" &&
      scheme !== "https:"
    ) {
      return undefined;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function rewriteLoopbackLiveKitCredentials(
  rawBody: Buffer,
  requestHost: string | undefined,
  tls: boolean,
  onTargetDiscovered: (targetUrl: string) => void,
  onCredentialIssued?: (credential: string) => void,
): Buffer {
  const trimmedHost = requestHost?.trim();
  if (!trimmedHost) return rawBody;
  try {
    const parsed = JSON.parse(rawBody.toString("utf8")) as Record<
      string,
      unknown
    >;
    const endpoint =
      typeof parsed.endpoint === "string" ? parsed.endpoint.trim() : "";
    if (!endpoint) return rawBody;
    const endpointUrl = new URL(endpoint);
    const host = endpointUrl.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    const isLoopback =
      host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!isLoopback) return rawBody;
    const scheme = endpointUrl.protocol.toLowerCase();
    if (scheme !== "ws:" && scheme !== "wss:") return rawBody;

    onTargetDiscovered(`${scheme}//${endpointUrl.host}`);
    if (typeof parsed.credential === "string" && parsed.credential.trim()) {
      onCredentialIssued?.(parsed.credential.trim());
    }
    const proxyScheme = tls ? "wss:" : "ws:";
    const basePath = endpointUrl.pathname.replace(/\/+$/u, "");
    parsed.endpoint = `${proxyScheme}//${trimmedHost}/companion/v1/livekit-rtc${basePath}`;
    return Buffer.from(JSON.stringify(parsed), "utf8");
  } catch {
    return rawBody;
  }
}

export function pipeRewrittenVoiceCredentials(
  reply: IncomingMessage,
  res: ServerResponse,
  outHeaders: OutgoingHttpHeaders,
  requestHost: string | undefined,
  cleanup: () => void,
  deps: Pick<
    LiveKitProxyDeps,
    "tls" | "setTargetUrl" | "writeError" | "registerIssuedCredential"
  >,
  deviceId?: string,
): void {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 64 * 1024;
  let overflowed = false;
  reply.on("data", (chunk: Buffer) => {
    total += chunk.length;
    if (total <= maxBytes) {
      chunks.push(chunk);
    } else {
      overflowed = true;
    }
  });
  reply.on("end", () => {
    cleanup();
    if (res.destroyed || res.headersSent) return;
    if (overflowed) {
      deps.writeError(
        res,
        502,
        "UPSTREAM_ERROR",
        "Voice credential response exceeded size limit.",
      );
      return;
    }
    const raw = Buffer.concat(chunks);
    const rewritten = rewriteLoopbackLiveKitCredentials(
      raw,
      requestHost,
      deps.tls,
      deps.setTargetUrl,
      deviceId
        ? (credential) => deps.registerIssuedCredential?.(credential, deviceId)
        : undefined,
    );
    delete outHeaders["transfer-encoding"];
    outHeaders["content-length"] = Buffer.byteLength(rewritten);
    res.writeHead(reply.statusCode ?? 200, reply.statusMessage, outHeaders);
    res.end(rewritten);
  });
  reply.on("error", () => {
    cleanup();
    if (!res.destroyed) res.destroy();
  });
}

function resolveAllowedLiveKitSubPath(
  pathname: string,
  allowedPaths: ReadonlySet<string>,
): string | undefined {
  if (
    !pathname.startsWith("/companion/v1/livekit-rtc") ||
    pathname.includes("..") ||
    pathname.includes("\\") ||
    pathname.includes("%") ||
    pathname.includes("\0")
  ) {
    return undefined;
  }
  const subPath = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  return allowedPaths.has(subPath) ? subPath : undefined;
}

function authenticateLiveKitProxyRequest(
  req: IncomingMessage,
  search: string,
  deps: Pick<LiveKitProxyDeps, "authenticateBearer" | "verifyAccessToken">,
): string | undefined {
  const deviceId = deps.authenticateBearer(req);
  if (deviceId) return deviceId;
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search,
  );
  const accessToken = params.get("access_token")?.trim();
  if (!accessToken) {
    return undefined;
  }
  return deps.verifyAccessToken(accessToken);
}

export function handleLiveKitHttpProxy(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  search: string,
  deps: LiveKitProxyDeps,
): void {
  const deviceId = authenticateLiveKitProxyRequest(req, search, deps);
  if (!deviceId) {
    deps.writeError(
      res,
      401,
      "UNAUTHORIZED",
      "Valid companion token or issued LiveKit access_token required.",
    );
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    deps.writeError(
      res,
      405,
      "METHOD_NOT_ALLOWED",
      "Only GET requests are allowed on the LiveKit signaling proxy.",
    );
    return;
  }
  const subPath = resolveAllowedLiveKitSubPath(
    pathname,
    ALLOWED_LIVEKIT_HTTP_PATHS,
  );
  if (!subPath) {
    deps.writeError(
      res,
      403,
      "FORBIDDEN_PATH",
      "Only LiveKit /rtc and /rtc/validate endpoints are accessible.",
    );
    return;
  }
  const target = resolveLoopbackLiveKitTarget(deps.getTargetUrl());
  if (!target) {
    deps.writeError(
      res,
      503,
      "LIVEKIT_UNAVAILABLE",
      "Local LiveKit signaling server is not configured.",
    );
    return;
  }
  const isHttps = target.protocol === "https:" || target.protocol === "wss:";
  const requester = isHttps ? https.request : http.request;
  const upstreamHeaders = deps.buildUpstreamHeaders(req, target.host, {});
  const upstreamReq = requester({
    protocol: isHttps ? "https:" : "http:",
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: "GET",
    path: `${subPath}${search}`,
    headers: upstreamHeaders,
  });
  const connId = deps.trackConnection({
    deviceId,
    kind: "http",
    destroy: () => {
      upstreamReq.destroy();
      if (!res.destroyed) res.destroy();
    },
  });
  const cleanup = (): void => deps.untrackConnection(connId);
  upstreamReq.on("response", (reply) => {
    const outHeaders: OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(reply.headers)) {
      if (k.toLowerCase() === "set-cookie" || v === undefined) continue;
      outHeaders[k.toLowerCase()] = v;
    }
    res.writeHead(reply.statusCode ?? 502, reply.statusMessage, outHeaders);
    reply.pipe(res);
    reply.on("end", cleanup);
    reply.on("close", cleanup);
    reply.on("error", () => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
  });
  upstreamReq.on("error", () => {
    cleanup();
    if (!res.headersSent) {
      deps.writeError(
        res,
        502,
        "UPSTREAM_ERROR",
        "Upstream LiveKit signaling request failed.",
      );
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.on("close", () => {
    cleanup();
    if (!res.writableEnded) upstreamReq.destroy();
  });
  upstreamReq.end();
}

export function handleLiveKitUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  pathname: string,
  search: string,
  deps: LiveKitProxyDeps,
): void {
  const deviceId = authenticateLiveKitProxyRequest(req, search, deps);
  if (!deviceId) {
    deps.rejectUpgrade(socket, 401, "Unauthorized");
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    deps.rejectUpgrade(socket, 405, "Method Not Allowed");
    return;
  }
  const subPath = resolveAllowedLiveKitSubPath(
    pathname,
    ALLOWED_LIVEKIT_WS_PATHS,
  );
  if (!subPath) {
    deps.rejectUpgrade(socket, 403, "Forbidden");
    return;
  }
  const target = resolveLoopbackLiveKitTarget(deps.getTargetUrl());
  if (!target) {
    deps.rejectUpgrade(socket, 503, "Service Unavailable");
    return;
  }
  if (socket.destroyed) return;

  const isHttps = target.protocol === "https:" || target.protocol === "wss:";
  const requester = isHttps ? https.request : http.request;
  const upstreamHeaders = deps.buildUpstreamHeaders(req, target.host, {
    connection: "Upgrade",
    upgrade: "websocket",
  });

  const upstreamReq = requester({
    protocol: isHttps ? "https:" : "http:",
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: "GET",
    path: `${subPath}${search}`,
    headers: upstreamHeaders,
    agent: false,
  });

  let upstreamSocketRef: Duplex | undefined;
  let upgraded = false;
  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    deps.untrackConnection(connId);
  };
  const teardown = (): void => {
    cleanup();
    if (!upstreamReq.destroyed) upstreamReq.destroy();
    if (upstreamSocketRef && !upstreamSocketRef.destroyed) {
      upstreamSocketRef.destroy();
    }
    if (!socket.destroyed) socket.destroy();
  };
  const connId = deps.trackConnection({
    deviceId,
    kind: "ws",
    destroy: teardown,
  });
  socket.once("close", teardown);
  socket.once("error", teardown);

  upstreamReq.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
    if (cleanedUp || socket.destroyed) {
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      teardown();
      return;
    }
    upgraded = true;
    upstreamSocketRef = upstreamSocket;
    const lines = [
      `HTTP/1.1 101 ${reply.statusMessage || "Switching Protocols"}`,
    ];
    for (let i = 0; i < reply.rawHeaders.length; i += 2) {
      const name = reply.rawHeaders[i]!;
      const value = reply.rawHeaders[i + 1]!;
      if (name.toLowerCase() === "set-cookie") continue;
      lines.push(`${name}: ${value}`);
    }
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    upstreamSocket.once("close", teardown);
    upstreamSocket.once("error", teardown);
  });
  upstreamReq.on("response", (reply) => {
    reply.resume();
    if (cleanedUp) return;
    cleanup();
    deps.rejectUpgrade(
      socket,
      reply.statusCode ?? 502,
      reply.statusMessage ?? "Bad Gateway",
    );
  });
  upstreamReq.on("error", () => {
    if (cleanedUp) return;
    cleanup();
    deps.rejectUpgrade(socket, 502, "Bad Gateway");
  });
  upstreamReq.once("close", () => {
    if (!upgraded && !cleanedUp) teardown();
  });
  upstreamReq.end();
}
