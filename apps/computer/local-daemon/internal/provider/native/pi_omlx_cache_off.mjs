import { channel as diagnosticsChannel } from "node:diagnostics_channel";

const omlxCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_OFF;

const OMLX_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

function isLoopbackHttpBase(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol !== "http:" ||
      !parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isLoopback =
      host === "localhost" ||
      host === "::1" ||
      /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
    if (!isLoopback || parsed.pathname.startsWith("/p/")) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function readHeaderValue(rawHeaders, targetLower) {
  if (!rawHeaders) return "";
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const k = Buffer.isBuffer(rawHeaders[i])
        ? rawHeaders[i].toString("latin1")
        : String(rawHeaders[i] ?? "");
      if (k.toLowerCase() === targetLower) {
        const v = Buffer.isBuffer(rawHeaders[i + 1])
          ? rawHeaders[i + 1].toString("utf8")
          : String(rawHeaders[i + 1] ?? "");
        return v.trim();
      }
    }
    return "";
  }
  if (typeof rawHeaders.get === "function") {
    return String(rawHeaders.get(targetLower) ?? "").trim();
  }
  if (typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.toLowerCase() === targetLower && typeof v === "string") {
        return v.trim();
      }
    }
  }
  return "";
}

function sanitizeRequestId(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    !OMLX_REQUEST_ID_RE.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

export default function registerOMLXCacheStoreOffExtension(pi) {
  pi.on("before_provider_headers", (event) => {
    if (event?.headers && typeof event.headers === "object") {
      event.headers["X-oMLX-Cache-Store"] = "off";
      if (omlxCacheOff) {
        event.headers["X-oMLX-Cache"] = "off";
      }
    }
  });

  const requests = new WeakMap();
  const listeners = [];
  let active;
  function stop() {
    if (active?.requestId) {
      try {
        active.send(
          "linger.omlx_request",
          JSON.stringify({ state: "ended", requestId: active.requestId }),
        );
      } catch {
        /* Best effort. */
      }
    }
    active = undefined;
    for (const remove of listeners.splice(0)) remove();
  }
  function listen(name, handler) {
    const ch = diagnosticsChannel("undici:" + name);
    const safe = (ev) => {
      try {
        handler(ev);
      } catch {
        /* Best effort. */
      }
    };
    ch.subscribe(safe);
    listeners.push(() => ch.unsubscribe(safe));
  }
  pi.on("agent_end", stop);
  pi.on("session_shutdown", stop);
  pi.on("message_end", (event) => {
    if (event?.message?.role === "assistant") stop();
  });
  pi.on("before_provider_request", (_event, ctx) => {
    stop();
    const baseRaw = ctx?.model?.baseUrl ?? ctx?.model?.baseURL;
    const parsed = isLoopbackHttpBase(baseRaw);
    if (!parsed || typeof ctx?.ui?.setStatus !== "function") return;
    active = {
      origin: parsed.origin,
      baseUrl: parsed.origin,
      model: typeof ctx?.model?.id === "string" ? ctx.model.id.trim() : "",
      send: ctx.ui.setStatus.bind(ctx.ui),
      requestId: "",
    };
    listen("client:sendHeaders", ({ request }) => {
      if (
        !active ||
        request.origin !== active.origin ||
        request.method !== "POST"
      )
        return;
      const path = String(request.path ?? "").split("?", 1)[0];
      if (!/\/(chat\/completions|messages|responses)$/.test(path)) return;
      requests.set(request, active);
    });
    listen("request:headers", ({ request, response }) => {
      const scope = requests.get(request);
      if (!scope || scope !== active) return;
      const reqId = sanitizeRequestId(
        readHeaderValue(response?.headers, "x-omlx-request-id"),
      );
      if (!reqId) return;
      scope.requestId = reqId;
      scope.send(
        "linger.omlx_request",
        JSON.stringify({
          state: "started",
          requestId: reqId,
          model: scope.model,
          baseUrl: scope.baseUrl,
        }),
      );
    });
    listen("request:trailers", ({ request }) => {
      if (requests.get(request) === active) stop();
    });
    listen("request:error", ({ request }) => {
      if (requests.get(request) === active) stop();
    });
  });
}
