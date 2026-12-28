import { channel as diagnosticsChannel } from "node:diagnostics_channel";

const omlxCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_OFF;

const OMLX_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const OMLX_API_ENDPOINT_SUFFIX_RE =
  /\/+(?:chat\/+completions|completions|responses|messages|embeddings|models)$/iu;
const OMLX_TRAILING_V1_SEGMENT_RE = /\/+v1$/iu;

function normalizeOmlxBasePath(rawPathname) {
  return String(rawPathname ?? "")
    .replace(/\/+$/u, "")
    .replace(OMLX_API_ENDPOINT_SUFFIX_RE, "")
    .replace(/\/+$/u, "");
}

function canonicalizeOmlxUrlParts(origin, basePath) {
  const rootUrl = origin + basePath;
  if (OMLX_TRAILING_V1_SEGMENT_RE.test(basePath)) {
    const mountPath = basePath.replace(OMLX_TRAILING_V1_SEGMENT_RE, "");
    const publishedUrl = origin + mountPath + "/v1";
    return {
      origin,
      rootUrl,
      publishedUrl,
      baseUrl: publishedUrl,
    };
  }
  return {
    origin,
    rootUrl,
    publishedUrl: "",
    baseUrl: rootUrl,
  };
}

function parseStrictLoopbackOrigin(rawUrl) {
  const value = rawUrl instanceof URL ? rawUrl.href : rawUrl;
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.trim());
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return "";
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      return "";
    }
    if (/^\/+p(?:\/|$)/u.test(parsed.pathname)) {
      return "";
    }
    return parsed.origin;
  } catch {
    return "";
  }
}

function hasStrictLoopbackTarget(event, ctx) {
  const candidates = [
    event?.url,
    event?.baseUrl,
    event?.baseURL,
    ctx?.model?.baseUrl,
    ctx?.model?.baseURL,
  ]
    .map((v) => (v instanceof URL ? v.href : v))
    .filter((v) => typeof v === "string" && v.trim() !== "");
  if (candidates.length === 0) return false;
  let expectedOrigin = "";
  for (const candidate of candidates) {
    const origin = parseStrictLoopbackOrigin(candidate);
    if (!origin) return false;
    if (!expectedOrigin) {
      expectedOrigin = origin;
    } else if (origin !== expectedOrigin) {
      return false;
    }
  }
  return true;
}

function isLoopbackHttpBase(rawUrl) {
  const value = rawUrl instanceof URL ? rawUrl.href : rawUrl;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#")) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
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
    if (!isLoopback || /^\/+p(?:\/|$)/u.test(parsed.pathname)) {
      return undefined;
    }
    return canonicalizeOmlxUrlParts(
      parsed.origin,
      normalizeOmlxBasePath(parsed.pathname),
    );
  } catch {
    return undefined;
  }
}

function findMatchingOmlxEntries(entries, reqTarget) {
  if (!entries || entries.length === 0) {
    return { matches: [], matchedPublished: false };
  }
  // Pass 1: match normalized published URLs (only final /v1 normalized) across
  // all entries before falling back to raw-root matching.
  if (reqTarget.publishedUrl) {
    const barePublished = entries.filter(
      (entry) =>
        entry.publishedUrl === "" &&
        entry.rootUrl + "/v1" === reqTarget.publishedUrl,
    );
    if (barePublished.length > 0) {
      return { matches: barePublished, matchedPublished: true };
    }
    const exactPublished = entries.filter(
      (entry) =>
        entry.publishedUrl !== "" &&
        entry.publishedUrl === reqTarget.publishedUrl,
    );
    if (exactPublished.length > 0) {
      return { matches: exactPublished, matchedPublished: true };
    }
    const mountedV1BarePublished = entries.filter(
      (entry) => entry.rootUrl + "/v1" === reqTarget.publishedUrl,
    );
    if (mountedV1BarePublished.length > 0) {
      return { matches: mountedV1BarePublished, matchedPublished: true };
    }
  }
  // Pass 2: raw-root fallback only when Pass 1 finds no published match.
  const exactRoot = entries.filter(
    (entry) => entry.rootUrl === reqTarget.rootUrl,
  );
  if (exactRoot.length > 0) {
    return { matches: exactRoot, matchedPublished: false };
  }
  const bareOrigin = entries.filter((entry) => entry.rootUrl === entry.origin);
  return { matches: bareOrigin, matchedPublished: false };
}

function resolvePendingOmlxConfig(queue, reqTarget) {
  const { matches, matchedPublished } = findMatchingOmlxEntries(
    queue,
    reqTarget,
  );
  if (matches.length === 0) return undefined;
  const cfg = matches[0];
  const idx = queue.indexOf(cfg);
  if (idx >= 0) queue.splice(idx, 1);
  return {
    cfg,
    baseUrl:
      matchedPublished && cfg.rootUrl !== reqTarget.rootUrl
        ? reqTarget.publishedUrl
        : reqTarget.rootUrl,
  };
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
  const listeners = [];

  const unsubscribeAll = () => {
    for (const remove of listeners.splice(0)) remove();
  };
  const maybeUnsubscribe = () => {
    if (inFlight.size === 0 && pendingByOrigin.size === 0) {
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
    listen("request:create", ({ request }) => {
      if (!request || request.method !== "POST") return;
      const path = String(request.path ?? "")
        .split(/[?#]/u, 1)[0]
        .replace(/\/+$/u, "");
      if (
        !path.startsWith("/") ||
        !/\/(?:chat\/+completions|completions|messages|responses)$/iu.test(path)
      ) {
        return;
      }
      const origin = String(request.origin ?? "").replace(/\/+$/u, "");
      if (!origin) return;
      const reqTarget = isLoopbackHttpBase(origin + path);
      if (!reqTarget || reqTarget.origin !== origin) return;
      const queue = pendingByOrigin.get(origin);
      const resolved = resolvePendingOmlxConfig(queue, reqTarget);
      if (!resolved) return;
      const { cfg, baseUrl } = resolved;
      if (queue.length === 0) pendingByOrigin.delete(origin);
      const state = {
        origin: cfg.origin,
        baseUrl,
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
    maybeUnsubscribe();
  };
  const shutdownAll = () => {
    pendingByOrigin.clear();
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
    const baseTarget = isLoopbackHttpBase(baseRaw);
    if (!baseTarget || typeof ctx?.ui?.setStatus !== "function") return;
    let resolvedTarget = baseTarget;
    if (resolvedTarget.rootUrl === resolvedTarget.origin) {
      const eventTarget = isLoopbackHttpBase(
        event?.baseUrl ?? event?.baseURL ?? event?.url,
      );
      if (eventTarget && eventTarget.origin === baseTarget.origin) {
        resolvedTarget = eventTarget;
      }
    }
    const cfg = {
      origin: resolvedTarget.origin,
      rootUrl: resolvedTarget.rootUrl,
      publishedUrl: resolvedTarget.publishedUrl,
      model: typeof ctx?.model?.id === "string" ? ctx.model.id.trim() : "",
      send: ctx.ui.setStatus.bind(ctx.ui),
    };
    const queue = pendingByOrigin.get(cfg.origin) ?? [];
    queue.push(cfg);
    pendingByOrigin.set(cfg.origin, queue);
    ensureListeners();
  });
}
