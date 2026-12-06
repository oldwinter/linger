import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

import { isRestrictedNetworkHost } from "./update-manifest.js";

// The same limit as fetch.
const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// A connection that sends nothing for this long fails the request.
const IDLE_TIMEOUT_MS = 5 * 60_000;
const FORWARDED_HEADERS = [
  "content-length",
  "content-type",
  "etag",
  "last-modified",
] as const;

export interface UpdateFetchOptions {
  readonly signal?: AbortSignal;
}

function assertAllowedUpdateUrl(
  url: URL,
  requireHttps: boolean,
  forbidRestrictedRedirect = false,
): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported protocol ${url.protocol}`);
  }
  if (requireHttps && url.protocol !== "https:") {
    throw new Error(`Refusing HTTPS downgrade redirect to ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("Refusing update URL with embedded credentials");
  }
  if (forbidRestrictedRedirect && isRestrictedNetworkHost(url.hostname)) {
    throw new Error(`Refusing update redirect to restricted host`);
  }
}

function copySafeHeaders(
  incoming: http.IncomingHttpHeaders,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const raw = incoming[name];
    if (typeof raw === "string" && raw.length > 0) {
      headers[name] = raw;
    } else if (Array.isArray(raw) && raw.length > 0 && raw[0]) {
      headers[name] = raw.join(", ");
    }
  }
  return headers;
}

/**
 * GETs an update feed file through Node's own HTTP client instead of the
 * global fetch, following redirects like fetch does while refusing HTTPS->HTTP
 * protocol downgrades, SSRF redirects to private/loopback hosts, and embedded
 * credentials. The undici behind fetch in Electron's Node (7.x) throws an
 * uncaught `assert(!this.paused)` from the socket's 'end' event when a
 * `Connection: close` response ends while a slow consumer has paused its
 * parser, which Electron shows as a main-process crash dialog. node:http pauses
 * the socket instead and reports a dropped connection as an error on the body.
 * A non-2xx response has no body.
 */
export async function updateFetch(
  url: URL,
  options: UpdateFetchOptions = {},
): Promise<Response> {
  const signal = options.signal;
  let target = url;
  let requireHttps = url.protocol === "https:";
  const initialRestricted = isRestrictedNetworkHost(url.hostname);
  assertAllowedUpdateUrl(target, requireHttps);
  for (let redirects = 0; ; redirects += 1) {
    signal?.throwIfAborted();
    const response = await get(target, signal);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (REDIRECTS.has(status) && location) {
      response.destroy();
      if (redirects >= MAX_REDIRECTS)
        throw new Error(`${url.pathname} redirected too many times`);
      const next = new URL(location, target);
      if (target.protocol === "https:") requireHttps = true;
      assertAllowedUpdateUrl(next, requireHttps, !initialRestricted);
      target = next;
      continue;
    }
    if (status < 200 || status > 599) {
      response.destroy();
      throw new Error(`${target.pathname} returned ${status}`);
    }
    const hasBody = status < 300 && status !== 204 && status !== 205;
    if (!hasBody) response.destroy();
    return new Response(
      hasBody ? (Readable.toWeb(response) as ReadableStream) : null,
      {
        status,
        statusText: response.statusMessage,
        headers: copySafeHeaders(response.headers),
      },
    );
  }
}

function get(url: URL, signal?: AbortSignal): Promise<http.IncomingMessage> {
  const client =
    url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
  if (!client)
    return Promise.reject(new Error(`Unsupported protocol ${url.protocol}`));
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeResponse: http.IncomingMessage | undefined;
    const removeAbort = () => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const request = client.get(
      url,
      { headers: { accept: "*/*", "user-agent": "Linger" } },
      (response) => {
        activeResponse = response;
        if (signal && onAbort) {
          response.once("close", removeAbort);
          response.once("end", removeAbort);
          response.once("error", removeAbort);
        }
        settled = true;
        resolve(response);
      },
    );
    const onAbort = signal
      ? () => {
          const reason =
            signal.reason instanceof Error
              ? signal.reason
              : new Error("Aborted");
          activeResponse?.destroy(reason);
          request.destroy(reason);
        }
      : undefined;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    request.on("error", (error) => {
      removeAbort();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    // Also bounds a stalled body: destroying the request ends its response
    // with an error.
    request.setTimeout(IDLE_TIMEOUT_MS, () =>
      request.destroy(new Error(`${url.pathname} timed out`)),
    );
  });
}
