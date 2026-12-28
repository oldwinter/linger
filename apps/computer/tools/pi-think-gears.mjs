// Adaptive thinking-budget gears for local inference backends during active UI
// loops (staged alongside extensions/pi-mcp.mjs).

import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import {
  estimateContentCharsAndImages,
  extractUiExecObservationMeta,
  isPlainRecord,
  isUiExecToolName,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

export const THINKING_GEAR_REACTION_TOKENS = 96;

const REASONING_BUDGET_FIELDS = [
  "reasoning_budget",
  "reasoning_budget_tokens",
  "thinking_budget",
  "thinking_budget_tokens",
  "thinking_token_budget",
  "reasoning_token_budget",
];

const MAX_IDENTIFIED_PENDING = 256;
const MAX_ANON_PENDING = 512;

const WIRE_SCALAR_KEYS = new Set([
  "model",
  "max_tokens",
  "max_completion_tokens",
  "reasoning_effort",
  "enable_thinking",
  "thinking",
  "reasoning",
]);

const WIRE_OBJECT_KEYS = new Set([
  "response_format",
  "text",
  "thinking",
  "reasoning",
  "chat_template_kwargs",
]);

const INFERENCE_ENDPOINT_RE =
  /\/(?:chat\/completions|completions|messages|responses)$/iu;

function isJsonSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isRejectedBudgetStatus(status) {
  return status === 400 || status === 422;
}

function isRetryableTransportStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function isDisabledThinkingToken(value) {
  if (value === false) return true;
  if (typeof value !== "string") return false;
  const n = value.trim().toLowerCase();
  return n === "none" || n === "off" || n === "disabled" || n === "false";
}

function isNonPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value <= 0;
}

function hasExistingReasoningBudget(payload, negotiatedField) {
  if (negotiatedField in payload && payload[negotiatedField] !== undefined) {
    return true;
  }
  for (const field of REASONING_BUDGET_FIELDS) {
    if (field in payload && payload[field] !== undefined) return true;
  }
  for (const nested of [payload.thinking, payload.reasoning]) {
    if (
      isPlainRecord(nested) &&
      (nested.budget_tokens !== undefined ||
        nested.max_tokens !== undefined ||
        nested.budget !== undefined)
    ) {
      return true;
    }
  }
  return false;
}

function isThinkingDisabledInPayload(payload) {
  if (
    isDisabledThinkingToken(payload.reasoning_effort) ||
    payload.enable_thinking === false ||
    isDisabledThinkingToken(payload.thinking) ||
    isDisabledThinkingToken(payload.reasoning)
  ) {
    return true;
  }
  if (
    isPlainRecord(payload.chat_template_kwargs) &&
    (payload.chat_template_kwargs.enable_thinking === false ||
      payload.chat_template_kwargs.thinking === false)
  ) {
    return true;
  }
  for (const nested of [payload.thinking, payload.reasoning]) {
    if (
      isPlainRecord(nested) &&
      (nested.enabled === false ||
        isDisabledThinkingToken(nested.type) ||
        isDisabledThinkingToken(nested.effort) ||
        isNonPositiveFinite(nested.budget_tokens) ||
        isNonPositiveFinite(nested.max_tokens) ||
        isNonPositiveFinite(nested.budget))
    ) {
      return true;
    }
  }
  return false;
}

function isStructuredOutputFormat(format) {
  if (!isPlainRecord(format) || typeof format.type !== "string") return false;
  const type = format.type.trim().toLowerCase();
  return type === "json_schema" || type === "json_object";
}

function isStructuredOutputPayload(payload) {
  return (
    isStructuredOutputFormat(payload.response_format) ||
    (isPlainRecord(payload.text) &&
      isStructuredOutputFormat(payload.text.format))
  );
}

function resolveModelKey(model, event) {
  if (
    model &&
    typeof model.provider === "string" &&
    model.provider.trim() &&
    typeof model.id === "string" &&
    model.id.trim()
  ) {
    return `${model.provider.trim()}/${model.id.trim()}`;
  }
  const msg = event?.message;
  if (
    msg &&
    typeof msg.provider === "string" &&
    msg.provider.trim() &&
    typeof msg.model === "string" &&
    msg.model.trim()
  ) {
    return `${msg.provider.trim()}/${msg.model.trim()}`;
  }
  return "";
}

function parseTargetBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    const basePath = parsed.pathname.replace(/\/+/gu, "/").replace(/\/+$/u, "");
    return { origin: parsed.origin, basePath };
  } catch {
    return null;
  }
}

function matchesTargetPath(normPath, basePath) {
  return (
    !basePath || normPath === basePath || normPath.startsWith(`${basePath}/`)
  );
}

function uiResultNeedsPlanningGear(event) {
  if (!event || !isUiExecToolName(event.toolName) || event.isError) return true;
  const meta = extractUiExecObservationMeta(event);
  if (
    meta.errorCode ||
    meta.escalation ||
    meta.hasUnknownActions ||
    meta.stateReset
  ) {
    return true;
  }
  const { textBlocks } = estimateContentCharsAndImages(event.content);
  return textBlocks.some(
    (text) =>
      text.includes("### Modal state") ||
      text.includes("COMPUTER_BOT_WALL") ||
      text.includes('"pending_dialog":true') ||
      text.includes("AXSheet"),
  );
}

// Streaming depth-1 JSON top-level field extractor. Reads only top-level
// control fields (model, negotiated budget field, max_tokens, thinking/format
// controls) in O(1) memory while skipping nested arrays/objects (such as
// messages or images) without allocating strings or being fooled by prompt text.
function createTopLevelJsonScanner(budgetFields) {
  const decoder = new TextDecoder("utf-8");
  const fields = {};
  let mode = "start";
  let buf = "";
  let tooLong = false;
  let key = "";
  let capture = false;
  let escape = false;
  let inStr = false;
  let depth = 0;

  const parseInto = (targetKey, raw) => {
    try {
      fields[targetKey] = JSON.parse(raw);
    } catch {
      /* Ignore malformed values. */
    }
  };

  const feed = (text) => {
    for (let i = 0; i < text.length; i += 1) {
      if (mode === "done" || mode === "abort") return;
      const ch = text[i];
      if (mode === "start") {
        if (!isJsonSpace(ch)) mode = ch === "{" ? "key" : "abort";
      } else if (mode === "key") {
        if (isJsonSpace(ch)) continue;
        if (ch === "}") mode = "done";
        else if (ch === '"') {
          buf = "";
          tooLong = false;
          escape = false;
          mode = "keyStr";
        } else mode = "abort";
      } else if (mode === "keyStr") {
        if (escape) {
          if (!tooLong) buf += ch;
          escape = false;
        } else if (ch === "\\") {
          if (!tooLong) buf += ch;
          escape = true;
        } else if (ch === '"') {
          key = "";
          if (!tooLong) {
            try {
              key = JSON.parse(`"${buf}"`);
            } catch {
              key = "";
            }
          }
          mode = "colon";
        } else if (!tooLong) {
          if (buf.length < 256) buf += ch;
          else tooLong = true;
        }
      } else if (mode === "colon") {
        if (!isJsonSpace(ch)) mode = ch === ":" ? "val" : "abort";
      } else if (mode === "val") {
        if (isJsonSpace(ch)) continue;
        const wantScalar = WIRE_SCALAR_KEYS.has(key) || budgetFields.has(key);
        const wantObject = WIRE_OBJECT_KEYS.has(key);
        tooLong = false;
        if (ch === '"') {
          capture = wantScalar;
          buf = capture ? '"' : "";
          escape = false;
          mode = "valStr";
        } else if (ch === "{" || ch === "[") {
          capture = wantObject && ch === "{";
          buf = capture ? "{" : "";
          inStr = false;
          escape = false;
          depth = 1;
          mode = "nested";
        } else {
          capture = wantScalar;
          buf = capture ? ch : "";
          mode = "prim";
        }
      } else if (mode === "valStr") {
        if (escape) {
          if (capture && !tooLong) buf += ch;
          escape = false;
        } else if (ch === "\\") {
          if (capture && !tooLong) buf += ch;
          escape = true;
        } else if (ch === '"') {
          if (capture && !tooLong) parseInto(key, `${buf}"`);
          mode = "after";
        } else if (capture && !tooLong) {
          if (buf.length < 512) buf += ch;
          else tooLong = true;
        }
      } else if (mode === "nested") {
        if (capture && !tooLong) {
          if (buf.length < 4096) buf += ch;
          else tooLong = true;
        }
        if (inStr) {
          if (escape) escape = false;
          else if (ch === "\\") escape = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') {
          inStr = true;
        } else if (ch === "{" || ch === "[") {
          depth += 1;
        } else if (ch === "}" || ch === "]") {
          depth -= 1;
          if (depth === 0) {
            if (capture) {
              if (!tooLong) parseInto(key, buf);
              else if (
                (key === "response_format" || key === "text") &&
                (buf.includes('"json_schema"') || buf.includes('"json_object"'))
              ) {
                fields[key] =
                  key === "text"
                    ? { format: { type: "json_schema" } }
                    : { type: "json_schema" };
              }
            }
            mode = "after";
          }
        }
      } else if (mode === "prim") {
        if (ch === "," || ch === "}" || isJsonSpace(ch)) {
          if (capture && !tooLong && buf) parseInto(key, buf);
          mode = ch === "," ? "key" : ch === "}" ? "done" : "after";
        } else if (capture && !tooLong) {
          if (buf.length < 64) buf += ch;
          else tooLong = true;
        }
      } else if (mode === "after") {
        if (isJsonSpace(ch)) continue;
        mode = ch === "," ? "key" : ch === "}" ? "done" : "abort";
      }
    }
  };

  return {
    push(chunk) {
      if (mode === "done" || mode === "abort" || !chunk) return;
      if (typeof chunk === "string") feed(chunk);
      else if (ArrayBuffer.isView(chunk)) {
        feed(decoder.decode(chunk, { stream: true }));
      }
    },
    finish() {
      if (mode !== "done" && mode !== "abort") {
        const tail = decoder.decode();
        if (tail) feed(tail);
      }
      return fields;
    },
  };
}

function isInjectedWirePayload(fields, target) {
  if (!fields || fields[target.field] !== target.value) return false;
  if (
    target.payloadModel &&
    typeof fields.model === "string" &&
    fields.model !== target.payloadModel
  ) {
    return false;
  }
  return !(
    fields.max_tokens === 1 ||
    fields.max_completion_tokens === 1 ||
    isThinkingDisabledInPayload(fields) ||
    isStructuredOutputPayload(fields)
  );
}

// Process-wide undici diagnostics hub keyed by normalized HTTP origin. Uses
// WeakRef + FinalizationRegistry so abandoned harnesses leak zero listeners or
// memory while active sessions share one O(1)-dispatched subscription set.
const sharedUndiciTrackersByOrigin = new Map();
const sharedUndiciTrackedRequests = new WeakMap();
let sharedUndiciInFlightCount = 0;
let sharedUndiciUnsubscribers = [];

function maybeUnsubscribeSharedUndici() {
  if (
    sharedUndiciInFlightCount === 0 &&
    sharedUndiciTrackersByOrigin.size === 0
  ) {
    for (const remove of sharedUndiciUnsubscribers.splice(0)) remove();
  }
}

const sharedUndiciRegistry =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry(({ origin, ref }) => {
        const set = sharedUndiciTrackersByOrigin.get(origin);
        if (!set) return;
        set.delete(ref);
        if (set.size === 0) sharedUndiciTrackersByOrigin.delete(origin);
        maybeUnsubscribeSharedUndici();
      })
    : null;

function ensureSharedUndiciListeners() {
  if (sharedUndiciUnsubscribers.length > 0) return;
  const listen = (name, handler) => {
    const ch = diagnosticsChannel(`undici:${name}`);
    const safe = (ev) => {
      try {
        handler(ev);
      } catch {
        /* Diagnostics subscribers must never throw into HTTP requests. */
      }
    };
    ch.subscribe(safe);
    sharedUndiciUnsubscribers.push(() => ch.unsubscribe(safe));
  };

  listen("request:create", ({ request }) => {
    if (!request || request.method !== "POST") return;
    const origin = parseTargetBaseUrl(request.origin)?.origin ?? "";
    const refs = origin ? sharedUndiciTrackersByOrigin.get(origin) : undefined;
    if (!refs || refs.size === 0) return;
    const normPath = String(request.path ?? "")
      .split(/[?#]/u, 1)[0]
      .replace(/\/+/gu, "/")
      .replace(/\/+$/u, "");
    if (!INFERENCE_ENDPOINT_RE.test(normPath)) return;
    const matches = [];
    const budgetFields = new Set();
    for (const ref of [...refs]) {
      const tracker = ref.deref();
      if (!tracker) {
        refs.delete(ref);
        continue;
      }
      const match = tracker.matchRequest(origin, normPath);
      if (match) {
        matches.push(match);
        for (const field of match.budgetFields) budgetFields.add(field);
      }
    }
    if (refs.size === 0) sharedUndiciTrackersByOrigin.delete(origin);
    if (matches.length === 0) {
      maybeUnsubscribeSharedUndici();
      return;
    }
    sharedUndiciInFlightCount += 1;
    sharedUndiciTrackedRequests.set(request, {
      matches,
      scanner: createTopLevelJsonScanner(budgetFields),
      fields: null,
      bodyDone: false,
      statusCode: undefined,
    });
  });

  listen("request:bodyChunkSent", ({ request, chunk }) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (state && !state.bodyDone) state.scanner.push(chunk);
  });

  listen("request:bodySent", ({ request }) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state || state.bodyDone) return;
    state.bodyDone = true;
    state.fields = state.scanner.finish();
    if (state.statusCode !== undefined) {
      for (const m of state.matches)
        m.onEvaluate(state.fields, state.statusCode);
    }
  });

  listen("request:headers", ({ request, response }) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state) return;
    state.statusCode = response?.statusCode;
    if (state.bodyDone) {
      for (const m of state.matches)
        m.onEvaluate(state.fields, state.statusCode);
    }
  });

  const finishRequest = (request, isError) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state) return;
    if (!state.bodyDone) {
      state.bodyDone = true;
      state.fields = state.scanner.finish();
    }
    if (state.statusCode !== undefined) {
      for (const m of state.matches)
        m.onEvaluate(state.fields, state.statusCode);
    }
    for (const m of state.matches) {
      m.onFinish(state.fields, state.statusCode, isError);
    }
    sharedUndiciTrackedRequests.delete(request);
    sharedUndiciInFlightCount = Math.max(0, sharedUndiciInFlightCount - 1);
    maybeUnsubscribeSharedUndici();
  };

  listen("request:trailers", ({ request }) => finishRequest(request, false));
  listen("request:error", ({ request }) => finishRequest(request, true));
}

function registerOriginTracker(origin, ref, tracker) {
  let set = sharedUndiciTrackersByOrigin.get(origin);
  if (!set) {
    set = new Set();
    sharedUndiciTrackersByOrigin.set(origin, set);
  }
  if (!set.has(ref)) {
    set.add(ref);
    sharedUndiciRegistry?.register(tracker, { origin, ref }, ref);
  }
  ensureSharedUndiciListeners();
}

function unregisterOriginTracker(origin, ref) {
  const set = sharedUndiciTrackersByOrigin.get(origin);
  if (set) {
    set.delete(ref);
    if (set.size === 0) sharedUndiciTrackersByOrigin.delete(origin);
  }
  sharedUndiciRegistry?.unregister(ref);
  maybeUnsubscribeSharedUndici();
}

/**
 * Adaptive thinking-budget gear for local inference backends: leaves Turn 0,
 * non-UI Runs, thinking-disabled/structured turns, and error/modal/bot-wall
 * planning turns completely untouched (preserving configured reasoning_effort
 * and never sending a budget to cloud BYOK providers), and shifts consecutive
 * clean ui_exec reaction turns to 96 thinking tokens. Auto-disables per
 * (provider, model) on HTTP 400 or HTTP 422.
 */
export function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
  const activeUiFeatures = opts.activeUiFeatures ??
    deps.activeUiFeatures ?? { think_gears: true };
  const enabled = opts.enabled ?? activeUiFeatures.think_gears;
  if (!enabled || typeof pi?.on !== "function") return false;
  const reactionTokens =
    positiveInt(opts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
  const budget = opts.budget ?? deps.budget;
  if (
    typeof budget?.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/.test(budget.field) ||
    typeof budget.model !== "string" ||
    typeof deps.bindManagedOption !== "function"
  ) {
    return false;
  }

  const budgetFor = deps.bindManagedOption(budget, budget.model);
  let consecutiveCleanUiTurns = 0;
  let needsPlanning = true;
  let assistantStreaming = false;
  let activeAssistantEntry = null;
  const unsupportedModels = new Set();

  // Tier 1: Request-owned HTTP transport observation via the shared undici hub.
  const transportTargetsByOrigin = new Map();
  const transportObservedOrigins = new Set();
  let instanceInFlightUndici = 0;

  // Tier 2: Explicit hook identity correlation (requestId / request / payload).
  const identifiedById = new Map();
  const identifiedByObj = new WeakMap();

  // Tier 3: Lean anonymous hook-only fallback (used only when neither undici
  // transport nor explicit hook requestId is present, e.g. synthetic tests).
  const pending = [];

  const removeAnon = (entry) => {
    const idx = pending.indexOf(entry);
    if (idx >= 0) pending.splice(idx, 1);
  };

  const anonScope = (modelKey) =>
    modelKey ? pending.filter((e) => e.modelKey === modelKey) : pending;

  const commitTentative = (entry) => {
    if (
      entry?.injected &&
      entry.responseState === "tentative_rejected" &&
      entry.modelKey
    ) {
      unsupportedModels.add(entry.modelKey);
    }
  };

  const tracker = {
    matchRequest(origin, normPath) {
      const originTargets = transportTargetsByOrigin.get(origin);
      if (!originTargets || originTargets.size === 0) return null;
      const matchingTargets = [];
      const budgetFields = new Set();
      for (const target of originTargets.values()) {
        if (matchesTargetPath(normPath, target.basePath)) {
          matchingTargets.push(target);
          budgetFields.add(target.field);
          target.pendingErrorReleases = 0;
        }
      }
      if (matchingTargets.length === 0) return null;
      transportObservedOrigins.add(origin);
      for (const target of matchingTargets) {
        if (activeAssistantEntry?.modelKey === target.modelKey) {
          activeAssistantEntry = null;
        }
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          if (pending[i].modelKey === target.modelKey) pending.splice(i, 1);
        }
      }
      instanceInFlightUndici += 1;
      let evaluated = false;
      let released = false;
      return {
        budgetFields,
        onEvaluate(fields, statusCode) {
          if (evaluated || statusCode === undefined) return;
          evaluated = true;
          const matched = matchingTargets.find(
            (target) =>
              target.pendingInjections > 0 &&
              isInjectedWirePayload(fields, target),
          );
          if (!matched) return;
          if (isRejectedBudgetStatus(statusCode)) {
            unsupportedModels.add(matched.modelKey);
            if (!released) {
              released = true;
              matched.pendingInjections = Math.max(
                0,
                matched.pendingInjections - 1,
              );
            }
            return;
          }
          if (!isRetryableTransportStatus(statusCode) && !released) {
            released = true;
            matched.pendingInjections = Math.max(
              0,
              matched.pendingInjections - 1,
            );
          }
        },
        onFinish(fields, statusCode, isError) {
          instanceInFlightUndici = Math.max(0, instanceInFlightUndici - 1);
          if (isError && statusCode === undefined && !released) {
            const errored = matchingTargets.find(
              (target) =>
                target.pendingInjections > 0 &&
                (isInjectedWirePayload(fields, target) ||
                  Object.keys(fields ?? {}).length === 0),
            );
            if (errored) errored.pendingErrorReleases += 1;
          }
        },
      };
    },
  };
  const trackerRef = new WeakRef(tracker);

  const registerTransportTarget = (model, hint, payloadModel, injected) => {
    const parsedUrl = parseTargetBaseUrl(model?.baseUrl ?? model?.baseURL);
    if (!parsedUrl || !hint) return "";
    let originTargets = transportTargetsByOrigin.get(parsedUrl.origin);
    if (!originTargets) {
      originTargets = new Map();
      transportTargetsByOrigin.set(parsedUrl.origin, originTargets);
      registerOriginTracker(parsedUrl.origin, trackerRef, tracker);
    }
    let target = originTargets.get(hint.model);
    if (!target) {
      target = {
        basePath: parsedUrl.basePath,
        modelKey: hint.model,
        payloadModel,
        field: hint.field,
        value: reactionTokens,
        pendingInjections: 0,
        pendingErrorReleases: 0,
      };
      originTargets.set(hint.model, target);
    } else {
      target.basePath = parsedUrl.basePath;
      target.payloadModel = payloadModel;
      target.field = hint.field;
      target.value = reactionTokens;
    }
    if (injected) target.pendingInjections += 1;
    return parsedUrl.origin;
  };

  const findIdentified = (event) => {
    const reqId =
      typeof event?.requestId === "string" ? event.requestId.trim() : "";
    if (reqId)
      return { matched: true, entry: identifiedById.get(reqId) ?? null };
    for (const ref of [event?.request, event?.payload]) {
      if (ref && typeof ref === "object") {
        const entry = identifiedByObj.get(ref);
        if (entry) return { matched: true, entry };
      }
    }
    return { matched: false, entry: null };
  };

  const removeIdentified = (entry) => {
    if (!entry) return;
    if (entry.requestId) identifiedById.delete(entry.requestId);
    if (entry.requestObj) identifiedByObj.delete(entry.requestObj);
    if (entry.payloadObj) identifiedByObj.delete(entry.payloadObj);
  };

  const isModelBlocked = (modelKey) =>
    Boolean(
      modelKey &&
      (unsupportedModels.has(modelKey) ||
        (activeAssistantEntry?.injected &&
          activeAssistantEntry.modelKey === modelKey &&
          activeAssistantEntry.responseState === "tentative_rejected") ||
        pending.some(
          (e) =>
            e.modelKey === modelKey &&
            e.injected &&
            e.responseState === "tentative_rejected",
        )),
    );

  const countUnresolvedInjected = (source, modelKey) =>
    source.filter(
      (e) =>
        e.injected &&
        (e.responseState === "pending" ||
          e.responseState === "tentative_rejected"),
    ).length +
    (activeAssistantEntry?.injected &&
    (!modelKey || activeAssistantEntry.modelKey === modelKey) &&
    (activeAssistantEntry.responseState === "pending" ||
      activeAssistantEntry.responseState === "tentative_rejected")
      ? 1
      : 0);

  const reconcileSpeculativeOk = (modelKey) => {
    const source = anonScope(modelKey);
    const specEntries = source.filter(
      (e) => !e.injected && e.responseState === "ok" && e.okMayBeInjected,
    );
    let excess = specEntries.length - countUnresolvedInjected(source, modelKey);
    while (excess > 0) {
      const settled = specEntries.shift();
      if (!settled) break;
      if (settled.isWarmup) removeAnon(settled);
      else settled.okMayBeInjected = false;
      excess -= 1;
    }
  };

  const clearPending = ({ preserveWarmups = false } = {}) => {
    commitTentative(activeAssistantEntry);
    activeAssistantEntry = null;
    for (const entry of [...pending]) {
      commitTentative(entry);
      if (
        !preserveWarmups ||
        !entry.isWarmup ||
        entry.responseState !== "pending"
      ) {
        removeAnon(entry);
      }
    }
    if (!preserveWarmups) {
      identifiedById.clear();
      for (const origin of transportTargetsByOrigin.keys()) {
        unregisterOriginTracker(origin, trackerRef);
      }
      transportTargetsByOrigin.clear();
      transportObservedOrigins.clear();
    }
  };

  const consumeAnonForMessage = (modelKey, isError) => {
    const nonWarmups = anonScope(modelKey).filter((e) => !e.isWarmup);
    if (nonWarmups.length === 0) return null;
    const states = isError
      ? ["tentative_rejected", "rejected", "pending"]
      : ["ok", "pending", "tentative_rejected"];
    const entry =
      states
        .map((s) => nonWarmups.find((e) => e.responseState === s))
        .find(Boolean) ?? nonWarmups[0];
    removeAnon(entry);
    return entry;
  };

  pi.on("agent_start", () => {
    consecutiveCleanUiTurns = 0;
    needsPlanning = true;
    assistantStreaming = false;
    clearPending();
    return undefined;
  });

  for (const lifecycleEvent of [
    "agent_end",
    "agent_settled",
    "session_shutdown",
  ]) {
    pi.on(lifecycleEvent, () => {
      assistantStreaming = false;
      clearPending();
      return undefined;
    });
  }

  pi.on("message_start", (event, ctx) => {
    if (event?.message?.role !== "assistant") return undefined;
    const isError = event.message.stopReason === "error";
    assistantStreaming = !isError;
    const exact = findIdentified(event);
    if (exact.matched) {
      activeAssistantEntry = exact.entry;
      removeIdentified(exact.entry);
      return undefined;
    }
    activeAssistantEntry = consumeAnonForMessage(
      resolveModelKey(ctx?.model, event),
      isError,
    );
    return undefined;
  });

  pi.on("after_provider_response", (event, ctx) => {
    const rejected = isRejectedBudgetStatus(event?.status);
    const exact = findIdentified(event);
    if (exact.matched) {
      const entry = exact.entry;
      if (!entry) return undefined;
      if (rejected && entry.injected && entry.modelKey) {
        unsupportedModels.add(entry.modelKey);
      }
      if (entry.isWarmup) removeIdentified(entry);
      else entry.responseState = rejected ? "rejected" : "ok";
      return undefined;
    }

    const modelKey = resolveModelKey(ctx?.model, event);
    const source = anonScope(modelKey);
    if (source.length === 0) return undefined;

    if (rejected) {
      const first = source.find((e) => e.responseState === "pending");
      if (!first) return undefined;
      if (!first.injected) {
        if (first.isWarmup) removeAnon(first);
        else first.responseState = "rejected";
        return undefined;
      }
      const hasAmbiguous = source.some(
        (e) =>
          !e.injected &&
          (e.responseState === "pending" ||
            (e.responseState === "ok" && e.okMayBeInjected)),
      );
      if (hasAmbiguous) {
        first.responseState = "tentative_rejected";
        return undefined;
      }
      if (first.modelKey) unsupportedModels.add(first.modelKey);
      first.responseState = "rejected";
      reconcileSpeculativeOk(modelKey || first.modelKey);
      return undefined;
    }

    const canBeSpeculative =
      countUnresolvedInjected(source, modelKey) >
      source.filter(
        (e) => !e.injected && e.responseState === "ok" && e.okMayBeInjected,
      ).length;
    const pendingNonInjected = source.find(
      (e) => !e.injected && e.responseState === "pending",
    );
    if (pendingNonInjected) {
      if (pendingNonInjected.isWarmup && !canBeSpeculative) {
        removeAnon(pendingNonInjected);
      } else {
        pendingNonInjected.responseState = "ok";
        pendingNonInjected.okMayBeInjected = canBeSpeculative;
      }
      return undefined;
    }
    const pendingInjected = source.find(
      (e) => e.injected && e.responseState === "pending",
    );
    if (pendingInjected) {
      pendingInjected.responseState = "ok";
      reconcileSpeculativeOk(modelKey || pendingInjected.modelKey);
    }
    return undefined;
  });

  pi.on("message_end", (event, ctx) => {
    if (event?.message?.role !== "assistant") return undefined;
    assistantStreaming = false;
    const isError = event.message.stopReason === "error";
    const eventModelKey = resolveModelKey(ctx?.model, event);
    if (instanceInFlightUndici === 0) {
      for (const originTargets of transportTargetsByOrigin.values()) {
        for (const target of originTargets.values()) {
          if (
            (!eventModelKey || target.modelKey === eventModelKey) &&
            target.pendingErrorReleases > 0
          ) {
            target.pendingInjections = Math.max(
              0,
              target.pendingInjections - target.pendingErrorReleases,
            );
            target.pendingErrorReleases = 0;
          }
        }
      }
    }
    let entry = activeAssistantEntry;
    activeAssistantEntry = null;
    if (!entry) {
      const exact = findIdentified(event);
      if (exact.matched) {
        entry = exact.entry;
        removeIdentified(entry);
      } else {
        entry = consumeAnonForMessage(eventModelKey, isError);
      }
    }
    if (!entry) return undefined;

    const hasRejectedStatus =
      isError &&
      typeof event.message.errorMessage === "string" &&
      typeof deps.extractStructuredFieldsFromText === "function" &&
      (() => {
        const parsedState = { statusCode: undefined, tokens: new Set() };
        deps.extractStructuredFieldsFromText(
          event.message.errorMessage,
          parsedState,
        );
        return isRejectedBudgetStatus(parsedState.statusCode);
      })();

    const scopeKey = eventModelKey || entry.modelKey;
    if (
      hasRejectedStatus &&
      !entry.injected &&
      entry.okMayBeInjected &&
      !entry.identified
    ) {
      const pendingInjected = anonScope(scopeKey).find(
        (e) =>
          e.injected &&
          (e.responseState === "pending" ||
            e.responseState === "tentative_rejected"),
      );
      if (pendingInjected) {
        pending.push(entry);
        removeAnon(pendingInjected);
        entry = pendingInjected;
      }
    }

    if (isError) {
      if (
        entry.injected &&
        entry.modelKey &&
        (hasRejectedStatus ||
          entry.responseState === "rejected" ||
          entry.responseState === "tentative_rejected")
      ) {
        unsupportedModels.add(entry.modelKey);
      }
    } else if (entry.injected) {
      const source = anonScope(scopeKey);
      if (entry.responseState === "tentative_rejected") {
        const refuted =
          source.find(
            (e) =>
              !e.injected &&
              e.isWarmup &&
              (e.responseState === "pending" || e.okMayBeInjected),
          ) ??
          source.find(
            (e) =>
              !e.injected &&
              (e.responseState === "pending" || e.okMayBeInjected),
          );
        if (refuted) {
          if (refuted.isWarmup) removeAnon(refuted);
          else {
            refuted.okMayBeInjected = false;
            refuted.responseState = "rejected";
          }
        }
      } else if (entry.responseState === "pending") {
        const specWarmup = source.find(
          (e) =>
            !e.injected &&
            e.isWarmup &&
            e.responseState === "ok" &&
            e.okMayBeInjected,
        );
        if (specWarmup) {
          specWarmup.responseState = "pending";
          specWarmup.okMayBeInjected = false;
        }
      }
    }
    reconcileSpeculativeOk(scopeKey);
    return undefined;
  });

  pi.on("tool_result", (event) => {
    if (uiResultNeedsPlanningGear(event)) {
      needsPlanning = true;
      consecutiveCleanUiTurns = 0;
    } else {
      consecutiveCleanUiTurns += 1;
      needsPlanning = false;
    }
    if (!assistantStreaming) clearPending({ preserveWarmups: true });
    return undefined;
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!isPlainRecord(event?.payload)) return undefined;
    const requestId =
      typeof event.requestId === "string" ? event.requestId.trim() : "";
    const requestObj =
      event.request && typeof event.request === "object" ? event.request : null;
    const payloadObj = event.payload;
    const isWarmup =
      typeof deps.extractRequestMaxTokens === "function" &&
      deps.extractRequestMaxTokens(event.payload) === 1;
    const model = ctx?.model;
    const ctxModelKey = resolveModelKey(model, event);
    const hint = budgetFor(model);
    const payloadModel =
      typeof event.payload.model === "string" && event.payload.model.trim()
        ? event.payload.model.trim()
        : typeof model?.id === "string"
          ? model.id.trim()
          : "";

    const recordDecision = (injected, modelKey = ctxModelKey) => {
      const origin = hint
        ? registerTransportTarget(model, hint, payloadModel, injected)
        : "";
      if (requestId || requestObj) {
        const entry = {
          modelKey,
          injected,
          isWarmup,
          requestId,
          requestObj,
          payloadObj,
          identified: true,
          responseState: "pending",
          okMayBeInjected: false,
        };
        if (requestId) {
          if (
            !identifiedById.has(requestId) &&
            identifiedById.size >= MAX_IDENTIFIED_PENDING
          ) {
            const oldestKey = identifiedById.keys().next().value;
            if (oldestKey !== undefined) identifiedById.delete(oldestKey);
          }
          identifiedById.set(requestId, entry);
        }
        if (requestObj) identifiedByObj.set(requestObj, entry);
        if (payloadObj) identifiedByObj.set(payloadObj, entry);
        return;
      }
      if (origin && transportObservedOrigins.has(origin)) return;
      while (pending.length >= MAX_ANON_PENDING) {
        const drop =
          pending.find(
            (e) =>
              e.responseState !== "pending" &&
              e.responseState !== "tentative_rejected" &&
              !e.okMayBeInjected,
          ) ??
          pending.find((e) => !e.injected) ??
          pending[0];
        removeAnon(drop);
        commitTentative(drop);
      }
      pending.push({
        modelKey,
        injected,
        isWarmup,
        identified: false,
        responseState: "pending",
        okMayBeInjected: false,
      });
    };

    if (assistantStreaming || isWarmup) {
      recordDecision(false, hint?.model || ctxModelKey);
      return undefined;
    }
    if (!model?.reasoning || !hint || isModelBlocked(hint.model)) {
      recordDecision(false, hint?.model || ctxModelKey);
      return undefined;
    }
    if (
      hasExistingReasoningBudget(event.payload, hint.field) ||
      isThinkingDisabledInPayload(event.payload) ||
      isStructuredOutputPayload(event.payload) ||
      needsPlanning ||
      consecutiveCleanUiTurns < 1
    ) {
      recordDecision(false, hint.model);
      return undefined;
    }
    recordDecision(true, hint.model);
    return {
      ...event.payload,
      [hint.field]: reactionTokens,
    };
  });

  return true;
}
