import { randomBytes } from "node:crypto";

import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";
import { readBodyWithLimit } from "../http-host.js";
import { sanitizeErrorForLog } from "./sanitize-error.js";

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

  const expectedOrigin = `http://127.0.0.1:${target.port}`;
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(
      `${incoming.pathname}${incoming.search}`,
      expectedOrigin,
    );
  } catch {
    return errorJson(400, "INVALID_REQUEST_URL", "Invalid request URL");
  }
  if (upstreamUrl.origin !== expectedOrigin) {
    return errorJson(400, "INVALID_REQUEST_URL", "Invalid request URL");
  }

  const headers = new Headers();
  headers.set("authorization", `Bearer ${target.token}`);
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
    const contentLengthHeader = options.request.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
        await options.request.body?.cancel().catch(() => undefined);
        return errorJson(
          413,
          "PAYLOAD_TOO_LARGE",
          "Voice Companion request body exceeds maximum size",
        );
      }
    }
    try {
      const buffered = await readBodyWithLimit(options.request, maxBodyBytes);
      if (buffered === undefined) {
        return errorJson(
          413,
          "PAYLOAD_TOO_LARGE",
          "Voice Companion request body exceeds maximum size",
        );
      }
      body = new Uint8Array(buffered);
    } catch (error) {
      options.logger.log("warn", "voice_companion.request_body_failed", {
        path: incoming.pathname,
        error: sanitizeErrorForLog(error, [target.token, options.credential]),
      });
      return errorJson(
        400,
        "INVALID_REQUEST_BODY",
        "Could not read Voice Companion request body",
      );
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const upstreamTimeoutMs =
    options.upstreamTimeoutMs ?? COMPANION_UPSTREAM_TIMEOUT_MS;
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
    const responseHeaders = new Headers();
    const upstreamType = upstream.headers.get("content-type");
    if (upstreamType) responseHeaders.set("content-type", upstreamType);
    const cacheControl = upstream.headers.get("cache-control");
    if (cacheControl) responseHeaders.set("cache-control", cacheControl);
    const acceptRanges = upstream.headers.get("accept-ranges");
    if (acceptRanges) responseHeaders.set("accept-ranges", acceptRanges);
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) responseHeaders.set("content-range", contentRange);
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) responseHeaders.set("content-length", contentLength);
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    options.logger.log("warn", "voice_companion.proxy_failed", {
      path: incoming.pathname,
      error: sanitizeErrorForLog(error, [target.token, options.credential]),
    });
    if (timeoutSignal.aborted && !options.request.signal?.aborted) {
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
