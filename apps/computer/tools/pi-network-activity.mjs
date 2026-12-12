import { randomUUID } from "node:crypto";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { isIP } from "node:net";

// Only the managed Pi model request is in scope. Undici publishes byte chunks
// without teeing streams, patching fetch or changing the transport. The local
// daemon consumes these status frames and never relays them to TeamHub.
export function registerNetworkObservation(pi) {
  if (typeof pi?.on !== "function") return;
  const requests = new WeakMap();
  let active;
  const listeners = [];
  function listen(name, handler) {
    const channel = diagnosticsChannel("undici:" + name);
    const safe = (event) => {
      // Diagnostics subscribers must never throw into an application request.
      try {
        handler(event);
      } catch {
        /* Best effort. */
      }
    };
    channel.subscribe(safe);
    listeners.push(() => channel.unsubscribe(safe));
  }
  function flush(entry, state) {
    if (!entry || entry.scope !== active) return;
    const { id, peer, sent, received } = entry;
    entry.sent = entry.received = 0;
    entry.at = Date.now();
    active.send(
      "linger.network",
      JSON.stringify({ id, peer, sent, received, state }),
    );
  }
  function chunk({ request, chunk }, field) {
    const entry = requests.get(request);
    if (!entry || !Number.isSafeInteger(chunk?.byteLength)) return;
    entry[field] += chunk.byteLength;
    if (Date.now() - entry.at >= 200) flush(entry, field);
  }
  function stop() {
    active = undefined;
    for (const remove of listeners.splice(0)) remove();
  }
  pi.on("agent_end", stop);
  pi.on("session_shutdown", stop);
  pi.on("before_provider_request", (_event, ctx) => {
    stop();
    const base = ctx?.model?.baseUrl ?? ctx?.model?.baseURL;
    if (!base || typeof ctx?.ui?.setStatus !== "function") return;
    let url;
    try {
      url = new URL(base);
    } catch {
      return;
    }
    // Capability proxies already measure their outbound leg after Airlock.
    if (url.pathname.startsWith("/p/")) return;
    active = { origin: url.origin, send: ctx.ui.setStatus.bind(ctx.ui) };
    listen("client:sendHeaders", ({ request, socket }) => {
      if (
        !active ||
        request.origin !== active.origin ||
        request.method !== "POST"
      )
        return;
      const path = request.path.split("?", 1)[0];
      if (!/\/(chat\/completions|messages|responses)$/.test(path)) return;
      const peer = socket.remoteAddress;
      if (!isIP(peer)) return;
      const entry = {
        scope: active,
        id: randomUUID(),
        peer,
        sent: 0,
        received: 0,
        at: Date.now(),
        state: "complete",
      };
      requests.set(request, entry);
      flush(entry, "active");
    });
    listen("request:bodyChunkSent", (e) => chunk(e, "sent"));
    listen("request:bodySent", ({ request }) =>
      flush(requests.get(request), "sent"),
    );
    listen("request:bodyChunkReceived", (e) => chunk(e, "received"));
    listen("request:headers", ({ request, response }) => {
      const entry = requests.get(request);
      if (entry)
        entry.state =
          response.statusCode >= 400
            ? "failed"
            : response.statusCode >= 300
              ? "redirect"
              : "complete";
    });
    listen("request:trailers", ({ request }) =>
      flush(requests.get(request), requests.get(request)?.state),
    );
    listen("request:error", ({ request }) =>
      flush(requests.get(request), "failed"),
    );
  });
}
