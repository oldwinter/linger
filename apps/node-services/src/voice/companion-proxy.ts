import { randomBytes } from "node:crypto";

import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";

export const VOICE_COMPANION_PREFIX = "/v1/voice-companion";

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

  const incoming = new URL(options.request.url);
  const upstreamUrl = new URL(
    `${incoming.pathname}${incoming.search}`,
    `http://127.0.0.1:${target.port}`,
  );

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
  const body = hasBody ? await options.request.arrayBuffer() : undefined;
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: options.request.signal,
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
      error,
    });
    return errorJson(
      502,
      "VOICE_COMPANION_UPSTREAM_FAILED",
      "Could not reach local Voice Companion worker",
    );
  }
}
