import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";

const rawConfig = JSON.parse(
  readFileSync(new URL("./structured.json", import.meta.url), "utf8"),
);
const isPlainObject =
  rawConfig !== null &&
  typeof rawConfig === "object" &&
  !Array.isArray(rawConfig);
const isEnvelope =
  isPlainObject &&
  (Object.keys(rawConfig).length === 0 ||
    "schema" in rawConfig ||
    "messages" in rawConfig ||
    "reasoning_budget_tokens" in rawConfig ||
    "temperature" in rawConfig ||
    "max_tokens" in rawConfig ||
    "disable_thinking" in rawConfig);
const {
  schema,
  messages,
  reasoning_budget_tokens: budget,
  temperature,
  max_tokens: maxTokens,
  disable_thinking: disableThinking,
} = isEnvelope ? rawConfig : { schema: rawConfig };
const omlxCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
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

const FIXED_TEMPERATURE_MODEL_RE =
  /(?:^|[/:])(?:o1|o3|o4|gpt-5|deepseek-reasoner|deepseek-v3-thinking|gemini-2\.0-flash-thinking|claude-3[-_.]7-sonnet|claude-(?:sonnet|opus|haiku)-4|claude-5)(?:[-_.\s:]|$)/iu;

const CLAUDE_MODEL_RE = /(?:^|[/:])claude(?:[-_.\s:]|$)/iu;

function isClaudeTemperatureBlocked(payload, payloadModel, requestedTemp) {
  if (!CLAUDE_MODEL_RE.test(payloadModel)) return false;
  if (typeof requestedTemp === "number" && requestedTemp > 1.0) {
    return true;
  }
  const thinkingType =
    payload.thinking && typeof payload.thinking === "object"
      ? String(payload.thinking.type ?? "").toLowerCase()
      : "";
  if (thinkingType === "enabled" || thinkingType === "adaptive") {
    return true;
  }
  if (typeof budget === "number" && budget > 0) {
    return true;
  }
  const effort =
    typeof payload.reasoning_effort === "string"
      ? payload.reasoning_effort.trim().toLowerCase()
      : "";
  if (effort && effort !== "none" && effort !== "off") {
    return true;
  }
  return false;
}

export default function registerStructuredOutputExtension(pi) {
  let startTracking;
  if (omlxCacheStoreOff || omlxCacheOff) {
    pi.on("before_provider_headers", (event, ctx) => {
      if (
        event?.headers &&
        typeof event.headers === "object" &&
        hasStrictLoopbackTarget(event, ctx)
      ) {
        if (omlxCacheStoreOff) {
          event.headers["X-oMLX-Cache-Store"] = "off";
        }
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
          !/\/(?:chat\/+completions|completions|messages|responses)$/iu.test(
            path,
          )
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
    startTracking = (event, ctx) => {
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
    };
  }
  let warmup;
  pi.on("before_provider_request", (event, ctx) => {
    startTracking?.(event, ctx);
    warmup = undefined;
    if (!event?.payload || typeof event.payload !== "object") {
      return undefined;
    }
    const payloadModel =
      typeof event.payload.model === "string" ? event.payload.model : "";
    const temperatureBlocked =
      FIXED_TEMPERATURE_MODEL_RE.test(payloadModel) ||
      isClaudeTemperatureBlocked(event.payload, payloadModel, temperature);
    const allowTemperature =
      typeof temperature === "number" &&
      Number.isFinite(temperature) &&
      !temperatureBlocked;
    const nextPayload = {
      ...event.payload,
      ...(messages ? { messages } : {}),
      ...(budget ? { reasoning_budget_tokens: budget } : {}),
      ...(allowTemperature ? { temperature } : {}),
    };
    if (temperatureBlocked) {
      delete nextPayload.temperature;
    }
    // Emit only a single token-cap field (matching whichever key the provider
    // payload already uses) clamped to the minimum of all positive ceilings so
    // an existing lower max_tokens or max_completion_tokens is never raised.
    if (
      typeof maxTokens === "number" &&
      Number.isFinite(maxTokens) &&
      maxTokens > 0
    ) {
      const cap = Math.trunc(maxTokens);
      const existingCompletion =
        typeof nextPayload.max_completion_tokens === "number" &&
        Number.isFinite(nextPayload.max_completion_tokens) &&
        nextPayload.max_completion_tokens > 0
          ? Math.trunc(nextPayload.max_completion_tokens)
          : undefined;
      const existingMax =
        typeof nextPayload.max_tokens === "number" &&
        Number.isFinite(nextPayload.max_tokens) &&
        nextPayload.max_tokens > 0
          ? Math.trunc(nextPayload.max_tokens)
          : undefined;
      let clamped = cap;
      if (existingCompletion !== undefined && existingCompletion < clamped) {
        clamped = existingCompletion;
      }
      if (existingMax !== undefined && existingMax < clamped) {
        clamped = existingMax;
      }
      if (existingCompletion !== undefined) {
        nextPayload.max_completion_tokens = clamped;
        delete nextPayload.max_tokens;
      } else {
        nextPayload.max_tokens = clamped;
        delete nextPayload.max_completion_tokens;
      }
    }
    if (disableThinking === true) {
      const existingKwargs =
        nextPayload.chat_template_kwargs &&
        typeof nextPayload.chat_template_kwargs === "object" &&
        !Array.isArray(nextPayload.chat_template_kwargs)
          ? nextPayload.chat_template_kwargs
          : {};
      nextPayload.chat_template_kwargs = {
        ...existingKwargs,
        enable_thinking: false,
      };
      nextPayload.enable_thinking = false;
      delete nextPayload.reasoning_effort;
    }
    // A warm-up only needs the model to read the prompt. It starts this
    // process, so its request is the first one. The environment holds the mark
    // because Pi reloads this module for every new session.
    if (process.env.LINGER_PI_WARMUP_READ_ONLY === "1") {
      delete process.env.LINGER_PI_WARMUP_READ_ONLY;
      delete nextPayload.max_completion_tokens;
      nextPayload.max_tokens = 1;
      warmup = "capped";
    }
    if (schema && typeof schema === "object") {
      nextPayload.response_format = {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema,
        },
      };
    }
    return nextPayload;
  });

  // Pi can mistake a length stop below the model's output limit for context
  // overflow. Only the intentional one-token stop should skip its retry.
  pi.on("message_end", ({ message }) => {
    if (warmup !== "capped" || message?.role !== "assistant") return;
    warmup =
      message.stopReason === "length" && message.usage?.output === 1
        ? "truncated"
        : undefined;
  });
  pi.on("session_before_compact", ({ reason, willRetry }) => {
    if (warmup === "truncated" && reason === "overflow" && willRetry) {
      warmup = undefined;
      return { cancel: true };
    }
    return undefined;
  });
  pi.on("agent_settled", () => {
    warmup = undefined;
    // A warm-up can settle without a request. Its mark must not cap a real turn.
    delete process.env.LINGER_PI_WARMUP_READ_ONLY;
  });
}
