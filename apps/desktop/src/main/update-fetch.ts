import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

// The same limit as fetch.
const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// A connection that sends nothing for this long fails the request.
const IDLE_TIMEOUT_MS = 5 * 60_000;

export interface UpdateFetchOptions {
  readonly signal?: AbortSignal;
}

function assertAllowedUpdateUrl(url: URL, requireHttps: boolean): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported protocol ${url.protocol}`);
  }
  if (requireHttps && url.protocol !== "https:") {
    throw new Error(`Refusing HTTPS downgrade redirect to ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("Refusing update URL with embedded credentials");
  }
}

/**
 * GETs an update feed file through Node's own HTTP client instead of the
 * global fetch, following redirects like fetch does while refusing HTTPS->HTTP
 * protocol downgrades and embedded credentials. The undici behind fetch
 * in Electron's Node (7.x) throws an uncaught `assert(!this.paused)` from the
 * socket's 'end' event when a `Connection: close` response ends while a slow
 * consumer has paused its parser, which Electron shows as a main-process
 * crash dialog. node:http pauses the socket instead and reports a dropped
 * connection as an error on the body. A non-2xx response has no body.
 */
export async function updateFetch(
  url: URL,
  options: UpdateFetchOptions = {},
): Promise<Response> {
  const signal = options.signal;
  let target = url;
  let requireHttps = url.protocol === "https:";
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
      assertAllowedUpdateUrl(next, requireHttps);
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
      { status, statusText: response.statusMessage },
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
    const request = client.get(
      url,
      { headers: { accept: "*/*", "user-agent": "Linger" } },
      (response) => {
        if (signal && onAbort) {
          response.once("close", () =>
            signal.removeEventListener("abort", onAbort),
          );
          response.once("end", () =>
            signal.removeEventListener("abort", onAbort),
          );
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
          request.destroy(reason);
        }
      : undefined;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    request.on("error", (error) => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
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
