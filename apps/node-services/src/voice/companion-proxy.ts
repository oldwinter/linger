import { randomBytes } from "node:crypto";

import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";
import { sanitizeErrorForLog } from "./sanitize-error.js";
import {
  clampTimeoutMs,
  isNullBodyStatus,
  isRedirectResponse,
  isValidLoopbackPort,
  readRequestBodyBounded,
  validateCompanionProxyPath,
} from "./voice-hardening-lingerx.js";

export const VOICE_COMPANION_PREFIX = "/v1/voice-companion";
/** Covers 10-second base64 WAV clips (~12 MiB) while bounding proxy heap usage. */
export const MAX_COMPANION_BODY_BYTES = 16 * 1024 * 1024;
/** Matches TeamHub's local AI proxy timeout so long synthesis does not hang forever. */
export const COMPANION_UPSTREAM_TIMEOUT_MS = 120_000;

export interface VoiceCompanionTarget {
  readonly port: number;
  readonly token: string;
}

export interface ProxyVoiceCompanionOptions {
  readonly request: Request;
  readonly credential: string | undefined;
  readonly target: () => VoiceCompanionTarget | undefined;
  readonly logger: JsonLogger;
  readonly fetchImpl?: typeof fetch;
  readonly upstreamTimeoutMs?: number;
  readonly maxBodyBytes?: number;
}

function errorJson(status: number, code: string, message: string): Response {
  return Response.json(
    {
      error: {
        code,
        message,
        request_id: `request_${randomBytes(16).toString("hex")}`,
      },
    },
    { status },
  );
}

/**
 * Authenticates a `node-services-internal` request on `/v1/voice-companion/*`
 * and forwards it over loopback to the supervised Voice Companion worker.
 */
export async function proxyVoiceCompanionRequest(
  options: ProxyVoiceCompanionOptions,
): Promise<Response> {
  if (
    !options.credential ||
    !hasBearerToken(
      options.request.headers.get("authorization") ?? undefined,
      options.credential,
    )
  ) {
    return errorJson(
      401,
      "UNAUTHENTICATED",
      "Service bearer token is required",
    );
  }

  const target = options.target();
  if (!target) {
    return errorJson(
      503,
      "VOICE_COMPANION_UNAVAILABLE",
      "Offline Voice Companion worker is starting or unavailable",
    );
  }

  let incoming: URL;
  try {
    incoming = new URL(options.request.url);
  } catch {
    return errorJson(400, "INVALID_REQUEST_URL", "Invalid request URL");
  }

  if (
    incoming.pathname !== VOICE_COMPANION_PREFIX &&
    !incoming.pathname.startsWith(`${VOICE_COMPANION_PREFIX}/`)
  ) {
    return errorJson(404, "NOT_FOUND", "Unknown Voice Companion endpoint");
  }

  if (!isValidLoopbackPort(target.port)) {
    return errorJson(
      502,
      "VOICE_COMPANION_UPSTREAM_FAILED",
      "Local Voice Companion worker target port is invalid",
    );
  }
  const expectedOrigin = `http://127.0.0.1:${target.port}`;
  const upstreamUrl = validateCompanionProxyPath(
    incoming,
    expectedOrigin,
    VOICE_COMPANION_PREFIX,
  );
  if (!upstreamUrl) {
    return errorJson(400, "INVALID_REQUEST_URL", "Invalid request URL");
  }

  if (options.request.signal?.aborted) {
    await options.request.body?.cancel().catch(() => undefined);
    return errorJson(499, "REQUEST_CANCELLED", "Request was cancelled");
  }

  const headers = new Headers();
  headers.set("authorization", `Bearer ${target.token}`);
  headers.set("accept-encoding", "identity");
  const contentType = options.request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const accept = options.request.headers.get("accept");
  if (accept) headers.set("accept", accept);
  const range = options.request.headers.get("range");
  if (range) headers.set("range", range);
  const ifRange = options.request.headers.get("if-range");
  if (ifRange) headers.set("if-range", ifRange);
  const requestId = options.request.headers.get("x-request-id");
  if (requestId) headers.set("x-request-id", requestId);

  const method = options.request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const maxBodyBytes = options.maxBodyBytes ?? MAX_COMPANION_BODY_BYTES;
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (hasBody) {
    const readResult = await readRequestBodyBounded(
      options.request,
      maxBodyBytes,
    );
    if (readResult.kind === "too_large") {
      return errorJson(
        413,
        "PAYLOAD_TOO_LARGE",
        "Voice Companion request body exceeds maximum size",
      );
    }
    if (readResult.kind === "aborted") {
      return errorJson(499, "REQUEST_CANCELLED", "Request was cancelled");
    }
    if (readResult.kind === "error") {
      options.logger.log("warn", "voice_companion.request_body_failed", {
        path: incoming.pathname,
        error: sanitizeErrorForLog(readResult.error, [
          target.token,
          options.credential,
        ]),
      });
      return errorJson(
        400,
        "INVALID_REQUEST_BODY",
        "Could not read Voice Companion request body",
      );
    }
    body = new Uint8Array(readResult.buffer);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const upstreamTimeoutMs = clampTimeoutMs(
    options.upstreamTimeoutMs,
    COMPANION_UPSTREAM_TIMEOUT_MS,
    1,
    300_000,
  );
  const timeoutSignal = AbortSignal.timeout(upstreamTimeoutMs);
  const signal = options.request.signal
    ? AbortSignal.any([options.request.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal,
    });
    if (isRedirectResponse(upstream)) {
      await upstream.body?.cancel().catch(() => undefined);
      return errorJson(
        502,
        "VOICE_COMPANION_UPSTREAM_REDIRECT",
        "Local Voice Companion worker attempted an HTTP redirect",
      );
    }
    const responseHeaders = new Headers();
    const upstreamType = upstream.headers.get("content-type");
    if (upstreamType) responseHeaders.set("content-type", upstreamType);
    const cacheControl = upstream.headers.get("cache-control");
    if (cacheControl) responseHeaders.set("cache-control", cacheControl);
    const acceptRanges = upstream.headers.get("accept-ranges");
    if (acceptRanges) responseHeaders.set("accept-ranges", acceptRanges);
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) responseHeaders.set("content-range", contentRange);
    if (!upstream.headers.has("content-encoding")) {
      const contentLength = upstream.headers.get("content-length");
      if (contentLength) responseHeaders.set("content-length", contentLength);
    }
    if (isNullBodyStatus(upstream.status)) {
      await upstream.body?.cancel().catch(() => undefined);
      return new Response(null, {
        status: upstream.status,
        headers: responseHeaders,
      });
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    if (options.request.signal?.aborted) {
      return errorJson(499, "REQUEST_CANCELLED", "Request was cancelled");
    }
    options.logger.log("warn", "voice_companion.proxy_failed", {
      path: incoming.pathname,
      error: sanitizeErrorForLog(error, [target.token, options.credential]),
    });
    if (timeoutSignal.aborted) {
      return errorJson(
        504,
        "VOICE_COMPANION_UPSTREAM_TIMEOUT",
        "Local Voice Companion worker timed out",
      );
    }
    return errorJson(
      502,
      "VOICE_COMPANION_UPSTREAM_FAILED",
      "Could not reach local Voice Companion worker",
    );
  }
}
