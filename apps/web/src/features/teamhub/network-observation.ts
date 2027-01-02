import type { components } from "@linger/wire-contracts/teamhub-public/types";
import type { Middleware } from "openapi-fetch";

export type ActivityEvent = components["schemas"]["NetworkActivityEvent"];
export type ActivitySnapshotResponse =
  components["schemas"]["NetworkActivitySnapshot"];
export const activityPath = "/v0/local/network-activity";
const clients = new WeakMap<object, boolean>();
const records: ActivityEvent[] = [];
let epoch = 0;
let sequence = 0;
export function browserRecords(clear = false) {
  if (clear) {
    records.length = 0;
    epoch++;
  }
  const cutoff = Date.now() - 900_000;
  while (records.length && records[0]!.at < cutoff) records.shift();
  return records.slice();
}
export function isLocalClient(api: object) {
  return clients.get(api) === true && local(globalThis.location?.hostname);
}
function local(host: string | undefined) {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}
function target(host: string) {
  if (local(host)) return host;
  return "…";
}
// Browser transports expose the intended origin, not the connected peer.
// Treat a remote or proxied deployment as unknown. Keep no URLs or payloads.
export function observeBrowser(
  url: URL,
  source: string,
  kind = "unknown",
  room?: string,
) {
  const id = "browser-" + String(++sequence);
  const generation = epoch;
  const host = target(url.hostname);
  const boundary = local(url.hostname) ? "local" : "unknown";
  return (state: string, sent = 0, received = 0, estimated = false) => {
    if (epoch !== generation && source !== "stream") return;
    const at = Date.now();
    if (records.length >= 2000) records.shift();
    records.push({
      id,
      at,
      source,
      kind,
      target: host,
      state,
      boundary,
      sent,
      received,
      estimated,
      ...(room ? { room } : {}),
    });
  };
}
// openapi-fetch awaits even synchronous onRequest hooks. Start observation
// inside its fetch callback so dispatch, cancellation and silent authentication
// still happen in the caller's original stack.
export function observeApi(base: URL) {
  const pending = new WeakMap<Request, ReturnType<typeof observeBrowser>>();
  const prefix = base.pathname.replace(/\/$/u, "");
  function start(request: Request) {
    const path = new URL(request.url).pathname.slice(prefix.length);
    if (path === activityPath) return;
    if (path === "/v0/auth/login" || path === "/v0/auth/logout")
      browserRecords(true);
    const source = path.startsWith("/v0/auth/")
      ? "login"
      : path.startsWith("/v0/me/phone")
        ? "pairing"
        : path.includes("/attachments")
          ? "attachment"
          : "sync";
    const room = /^\/v0\/rooms\/([a-f0-9-]{36})(?:\/|$)/iu.exec(path)?.[1];
    const record = observeBrowser(base, source, "unknown", room);
    pending.set(request, record);
    record("active");
  }
  const middleware: Middleware = {
    async onResponse({ request, response, schemaPath }) {
      const length = Number(response.headers.get("content-length"));
      pending.get(request)?.(
        response.redirected ? "redirect" : response.ok ? "complete" : "failed",
        0,
        Number.isSafeInteger(length) && length > 0 ? length : 0,
        true,
      );
      if (response.status === 401) browserRecords(true);
      if (
        response.ok &&
        request.method === "GET" &&
        schemaPath === activityPath
      ) {
        try {
          const raw: unknown = await response.clone().json();
          const { normalizeNetworkActivitySnapshot } =
            await import("./network-activity-normalize");
          const normalized = normalizeNetworkActivitySnapshot(raw);
          const headers = new Headers(response.headers);
          headers.delete("content-length");
          headers.set("content-type", "application/json");
          return new Response(JSON.stringify(normalized), {
            headers,
            status: response.status,
            statusText: response.statusText,
          });
        } catch {
          // Leave non-JSON responses untouched.
        }
      }
      return undefined;
    },
    onError({ request }) {
      pending.get(request)?.(
        request.signal.aborted ? "cancelled" : "failed",
        0,
        0,
        true,
      );
    },
  };
  return {
    start,
    register(api: object) {
      clients.set(api, local(base.hostname));
      return middleware;
    },
  };
}
