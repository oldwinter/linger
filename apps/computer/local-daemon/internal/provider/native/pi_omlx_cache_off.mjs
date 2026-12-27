import { channel as diagnosticsChannel } from "node:diagnostics_channel";

const omlxCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_OFF;

const OMLX_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

function isStrictLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return false;
    }
    return !parsed.pathname.startsWith("/p/");
  } catch {
    return false;
  }
}

function hasStrictLoopbackTarget(event, ctx) {
  const candidates = [
    event?.url,
    event?.baseUrl,
    event?.baseURL,
    ctx?.model?.baseUrl,
    ctx?.model?.baseURL,
  ].filter((v) => typeof v === "string" && v.trim() !== "");
  return (
    candidates.length > 0 && candidates.every((c) => isStrictLoopbackUrl(c))
  );
}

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
      host === "localhost" || host === "::1" || host === "127.0.0.1";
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
  pi.on("before_provider_headers", (event, ctx) => {
    if (
      event?.headers &&
      typeof event.headers === "object" &&
      hasStrictLoopbackTarget(event, ctx)
    ) {
      event.headers["X-oMLX-Cache-Store"] = "off";
      if (omlxCacheOff) {
        event.headers["X-oMLX-Cache"] = "off";
      }
    }
  });

  const requestStates = new WeakMap();
  const inFlight = new Set();
  const pendingByOrigin = new Map();
  const lastByOrigin = new Map();
  const listeners = [];

  const unsubscribeAll = () => {
    for (const remove of listeners.splice(0)) remove();
  };
  const maybeUnsubscribe = () => {
    if (
      inFlight.size === 0 &&
      pendingByOrigin.size === 0 &&
      lastByOrigin.size === 0
    ) {
      unsubscribeAll();
    }
  };
  const finishStream = (state, request) => {
    if (!state || state.ended) return;
    state.ended = true;
    if (request) requestStates.delete(request);
    inFlight.delete(state);
    if (state.requestId) {
      try {
        state.send(
          "linger.omlx_request",
          JSON.stringify({ state: "ended", requestId: state.requestId }),
        );
      } catch {
        /* Best effort. */
      }
    }
    maybeUnsubscribe();
  };
  const ensureListeners = () => {
    if (listeners.length > 0) return;
    const listen = (name, handler) => {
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
    };
    listen("client:sendHeaders", ({ request }) => {
      if (!request || request.method !== "POST") return;
      const path = String(request.path ?? "").split("?", 1)[0];
      if (!/\/(chat\/completions|messages|responses)$/.test(path)) return;
      const origin = String(request.origin ?? "");
      const queue = pendingByOrigin.get(origin);
      let cfg;
      if (queue && queue.length > 0) {
        cfg = queue.shift();
        if (queue.length === 0) pendingByOrigin.delete(origin);
      } else {
        cfg = lastByOrigin.get(origin);
      }
      if (!cfg) return;
      const state = {
        origin: cfg.origin,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        send: cfg.send,
        requestId: "",
        ended: false,
      };
      requestStates.set(request, state);
      inFlight.add(state);
    });
    listen("request:headers", ({ request, response }) => {
      const state = requestStates.get(request);
      if (!state || state.ended || state.requestId) return;
      const reqId = sanitizeRequestId(
        readHeaderValue(response?.headers, "x-omlx-request-id"),
      );
      if (!reqId) return;
      state.requestId = reqId;
      state.send(
        "linger.omlx_request",
        JSON.stringify({
          state: "started",
          requestId: reqId,
          model: state.model,
          baseUrl: state.baseUrl,
        }),
      );
    });
    listen("request:trailers", ({ request }) => {
      const state = requestStates.get(request);
      if (state) finishStream(state, request);
    });
    listen("request:error", ({ request }) => {
      const state = requestStates.get(request);
      if (state) finishStream(state, request);
    });
  };
  const resetConfigs = () => {
    pendingByOrigin.clear();
    lastByOrigin.clear();
    maybeUnsubscribe();
  };
  const shutdownAll = () => {
    pendingByOrigin.clear();
    lastByOrigin.clear();
    for (const state of [...inFlight]) finishStream(state);
    unsubscribeAll();
  };
  pi.on("agent_end", resetConfigs);
  pi.on("session_shutdown", shutdownAll);
  pi.on("message_end", (event) => {
    if (event?.message?.role === "assistant") resetConfigs();
  });
  pi.on("before_provider_request", (event, ctx) => {
    const baseRaw = ctx?.model?.baseUrl ?? ctx?.model?.baseURL;
    if (!hasStrictLoopbackTarget(event, ctx)) return;
    const parsed = isLoopbackHttpBase(baseRaw);
    if (!parsed || typeof ctx?.ui?.setStatus !== "function") return;
    const cfg = {
      origin: parsed.origin,
      baseUrl: parsed.origin,
      model: typeof ctx?.model?.id === "string" ? ctx.model.id.trim() : "",
      send: ctx.ui.setStatus.bind(ctx.ui),
    };
    const queue = pendingByOrigin.get(cfg.origin) ?? [];
    queue.push(cfg);
    pendingByOrigin.set(cfg.origin, queue);
    lastByOrigin.set(cfg.origin, cfg);
    ensureListeners();
  });
}
