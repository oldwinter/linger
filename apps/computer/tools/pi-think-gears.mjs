// Adaptive thinking-budget gears for local inference backends during active UI
// loops (staged alongside extensions/pi-mcp.mjs).

import { createHook, executionAsyncId, triggerAsyncId } from "node:async_hooks";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import {
  estimateContentCharsAndImages,
  extractUiExecObservationMeta,
  isPlainRecord,
  isUiExecToolName,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

export const THINKING_GEAR_REACTION_TOKENS = 96;

const ACCESSOR = Symbol("accessor");
const words = (s) => s.split(" ");
const BUDGET_PATHS = words(
  "reasoning_budget reasoning_budget_tokens thinking_budget thinking_budget_tokens thinking_token_budget reasoning_token_budget thinking.budget_tokens thinking.max_tokens thinking.budget reasoning.budget_tokens reasoning.max_tokens reasoning.budget",
);
const OFF_PATHS = words(
  "reasoning_effort enable_thinking chat_template_kwargs.enable_thinking chat_template_kwargs.thinking thinking reasoning thinking.enabled thinking.type thinking.effort reasoning.enabled reasoning.type reasoning.effort",
);
const MAX_TOKEN_PATHS = words(
  "max_completion_tokens max_tokens max_output_tokens maxTokens generationConfig.maxOutputTokens inferenceConfig.maxTokens",
);
const ASYNC_TYPES = new Set(["PROMISE", "Timeout", "Immediate", "Microtask"]);
const ENDPOINT_RE = /\/(?:chat\/completions|completions|messages|responses)$/iu;
const DISABLED_RE = /^(?:none|off|disabled|false)$/iu;
const STRUCTURED_RE = /^(?:json_schema|json_object)$/iu;
const PLANNING_RE =
  /### Modal state|COMPUTER_BOT_WALL|"pending_dialog":true|AXSheet/u;

const isRejected = (s) => s === 400 || s === 422;
const matchesPath = (p, b) => !b || p === b || p.startsWith(`${b}/`);
const cleanPath = (p) =>
  String(p ?? "")
    .replace(/[?#].*$/u, "")
    .replace(/\/+/gu, "/")
    .replace(/\/+$/u, "");
const isMatch = (v, re) =>
  v === ACCESSOR || (typeof v === "string" && re.test(v.trim()));
const isOff = (v) => v === false || isMatch(v, DISABLED_RE);
const idOf = (ev) =>
  typeof ev?.requestId === "string" ? ev.requestId.trim() : "";
const modelKeyOf = (ctx, ev) => {
  const p = (ctx?.model?.provider ?? ev?.message?.provider)?.trim?.();
  const m = (ctx?.model?.id ?? ev?.message?.model)?.trim?.();
  return p && m ? `${p}/${m}` : "";
};

// Reads own/inherited property descriptors along a dot-path without invoking
// getters so eligibility checks never evaluate or mutate stateful accessors.
function safePath(obj, dotPath) {
  let cur = obj;
  for (const key of dotPath.split(".")) {
    if (!isPlainRecord(cur)) return undefined;
    let val;
    for (let c = cur, d = 0; c && d < 8 && c !== Object.prototype; d += 1) {
      const desc = Object.getOwnPropertyDescriptor(c, key);
      if (desc) {
        val = "value" in desc ? desc.value : ACCESSOR;
        break;
      }
      c = Object.getPrototypeOf(c);
    }
    if (val === ACCESSOR) return ACCESSOR;
    cur = val;
  }
  return cur;
}

function isPayloadIneligible(p, field) {
  return (
    safePath(p, field) !== undefined ||
    BUDGET_PATHS.some((k) => safePath(p, k) !== undefined) ||
    OFF_PATHS.some((k) => isOff(safePath(p, k))) ||
    ["response_format.type", "text.format.type"].some((k) =>
      isMatch(safePath(p, k), STRUCTURED_RE),
    )
  );
}

function isWarmupPayload(p, extractMaxTokens) {
  for (const path of MAX_TOKEN_PATHS) {
    const v = safePath(p, path);
    if (v === ACCESSOR) return false;
    const n = positiveInt(v);
    if (n !== undefined) return n === 1;
  }
  return typeof extractMaxTokens === "function" && extractMaxTokens(p) === 1;
}

function parseBaseUrl(raw) {
  try {
    const u = new URL(typeof raw === "string" ? raw.trim() : "");
    return u.protocol === "http:" || u.protocol === "https:"
      ? { origin: u.origin, basePath: cleanPath(u.pathname) }
      : null;
  } catch {
    return null;
  }
}

function uiResultNeedsPlanning(ev) {
  if (!ev || !isUiExecToolName(ev.toolName) || ev.isError) return true;
  const m = extractUiExecObservationMeta(ev);
  if (m.errorCode || m.escalation || m.hasUnknownActions || m.stateReset)
    return true;
  return estimateContentCharsAndImages(ev.content).textBlocks.some((t) =>
    PLANNING_RE.test(t),
  );
}

function hasRejectedError(ev, extract) {
  const msg = ev?.message?.errorMessage;
  if (typeof msg !== "string" || typeof extract !== "function") return false;
  const state = { statusCode: undefined, tokens: new Set() };
  extract(msg, state);
  return isRejected(state.statusCode);
}

// Direct transport ownership for injected payloads only. Each injected payload
// attaches a non-enumerable toJSON() hook that mints a single-use attempt on
// every JSON.stringify call (including retries). Async lineage flows strictly
// from executionAsyncId() plus a single caller-frame return hop across async
// buildRequest(), so readiness signals, joined timers, and unhooked or excluded
// POSTs never claim or retire an injected attempt.
const trackersByOrigin = new Map();
const trackedRequests = new WeakMap();
const creatorById = new Map();
const attemptById = new Map();
const bubbledByPromise = new Map();
const asyncMaps = [creatorById, attemptById, bubbledByPromise];
let inFlightCount = 0;
let unsubscribers = [];
let lastAsyncId = 0;
let syncAttempt = null;

function setBounded(map, key, val, limit = 65536, evict = 8192) {
  if (!map.has(key) && map.size >= limit) {
    let left = evict;
    for (const k of map.keys()) {
      map.delete(k);
      if ((left -= 1) <= 0) break;
    }
  }
  map.set(key, val);
}

const asyncHook = createHook({
  init(id, type) {
    if (id > lastAsyncId) lastAsyncId = id;
    if (!ASYNC_TYPES.has(type)) return;
    const exec = executionAsyncId();
    if (exec <= 0) return;
    setBounded(creatorById, id, exec);
    const a = attemptById.get(exec);
    if (a && !a.claimed) setBounded(attemptById, id, a);
  },
  promiseResolve(id) {
    const exec = executionAsyncId();
    const a = exec > 0 ? attemptById.get(exec) : undefined;
    if (!a?.canBubble || a.claimed || id === exec || attemptById.has(id))
      return;
    if (!a.creators.has(creatorById.get(id))) return;
    // Single caller-frame return hop (buildRequest() -> makeRequest()); any
    // later promise resolved inside custom fetch callbacks is never tagged.
    a.canBubble = false;
    setBounded(bubbledByPromise, id, a);
    setBounded(attemptById, id, a);
  },
  before(id) {
    if (!bubbledByPromise.size) return;
    const trig = triggerAsyncId();
    const a = bubbledByPromise.get(trig);
    const c = a && !a.claimed ? creatorById.get(id) : undefined;
    if (c !== undefined && c === creatorById.get(trig)) {
      setBounded(attemptById, id, a);
      bubbledByPromise.delete(trig);
    }
  },
  destroy: (id) => asyncMaps.forEach((m) => m.delete(id)),
});

function teardownIfIdle() {
  if (inFlightCount > 0 || trackersByOrigin.size > 0 || !unsubscribers.length)
    return;
  for (const off of unsubscribers.splice(0)) off();
  asyncHook.disable();
  asyncMaps.forEach((m) => m.clear());
  syncAttempt = null;
}

function detachOriginRef(origin, ref, token) {
  const set = trackersByOrigin.get(origin);
  set?.delete(ref);
  if (set && !set.size) trackersByOrigin.delete(origin);
  if (token) trackerRegistry.unregister(token);
  teardownIfIdle();
}

const trackerRegistry = new FinalizationRegistry(({ origin, ref }) =>
  detachOriginRef(origin, ref),
);

function onUndiciCreate({ request }) {
  if (request?.method !== "POST") return;
  const origin = typeof request.origin === "string" ? request.origin : "";
  const refs = origin ? trackersByOrigin.get(origin) : undefined;
  const path = refs?.size ? cleanPath(request.path) : "";
  if (!path || !ENDPOINT_RE.test(path)) return;
  for (const ref of [...refs]) {
    const t = ref.deref();
    if (t) t.onOriginObserved(origin);
    else refs.delete(ref);
  }
  if (!refs.size) return detachOriginRef(origin);
  const exec = executionAsyncId();
  const a = exec > 0 ? attemptById.get(exec) : syncAttempt;
  if (a && a === syncAttempt) syncAttempt = null;
  if (!a || a.claimed || a.origin !== origin || !matchesPath(path, a.basePath))
    return;
  a.claimed = true;
  a.canBubble = false;
  inFlightCount += 1;
  trackedRequests.set(request, a);
}

function registerOriginTracker(origin, ref, tracker, token) {
  let set = trackersByOrigin.get(origin);
  if (!set) trackersByOrigin.set(origin, (set = new Set()));
  if (!set.has(ref)) {
    set.add(ref);
    trackerRegistry.register(tracker, { origin, ref }, token);
  }
  if (unsubscribers.length) return;
  asyncHook.enable();
  const listen = (name, fn) => {
    const ch = diagnosticsChannel(`undici:${name}`);
    const safe = (ev) => {
      try {
        fn(ev);
      } catch {
        /* Diagnostics subscribers must never throw into HTTP requests. */
      }
    };
    ch.subscribe(safe);
    unsubscribers.push(() => ch.unsubscribe(safe));
  };
  const onFinish = ({ request }) => {
    if (!trackedRequests.delete(request)) return;
    inFlightCount = Math.max(0, inFlightCount - 1);
    teardownIfIdle();
  };
  listen("request:create", onUndiciCreate);
  listen("request:headers", ({ request, response }) => {
    const a = trackedRequests.get(request);
    const s = response?.statusCode;
    if (!a || a.done || typeof s !== "number" || s < 200) return;
    a.done = true;
    if (isRejected(s)) a.ownerRef.deref()?.markUnsupported(a.modelKey);
  });
  for (const ch of ["request:trailers", "request:error"]) listen(ch, onFinish);
}

function attachSerializeHook(out, ownerRef, gen, parsed, modelKey, toJson) {
  const hookMark = Math.max(lastAsyncId, executionAsyncId());
  const orig = typeof toJson === "function" ? toJson : null;
  Object.defineProperty(out, "toJSON", {
    configurable: true,
    enumerable: false,
    writable: true,
    value() {
      if (unsubscribers.length && ownerRef.deref()?.isActiveGen(gen)) {
        const exec = executionAsyncId();
        const creators = new Set();
        for (let c = exec, d = 0; c > hookMark && d < 3; d += 1) {
          creators.add(c);
          c = creatorById.get(c) ?? 0;
        }
        const a = {
          ...parsed,
          ownerRef,
          modelKey,
          creators,
          canBubble: creators.size > 0,
          claimed: false,
          done: false,
        };
        if (exec > 0) setBounded(attemptById, exec, a);
        else {
          syncAttempt = a;
          queueMicrotask(() => {
            if (syncAttempt === a) syncAttempt = null;
          });
        }
      }
      return orig ? orig.call(this) : { ...this };
    },
  });
}

// Adaptive thinking-budget gear for local inference backends: leaves Turn 0,
// non-UI Runs, thinking-disabled/structured turns, and planning turns
// untouched, shifts clean ui_exec reaction turns to 96 tokens, and disables
// per (provider, model) on HTTP 400 or 422.
export function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
  const features = opts.activeUiFeatures ??
    deps.activeUiFeatures ?? { think_gears: true };
  const budget = opts.budget ?? deps.budget;
  if (
    !(opts.enabled ?? features.think_gears) ||
    typeof pi?.on !== "function" ||
    typeof budget?.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/.test(budget.field) ||
    typeof budget.model !== "string" ||
    typeof deps.bindManagedOption !== "function"
  ) {
    return false;
  }

  const reactionTokens =
    positiveInt(opts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
  const budgetFor = deps.bindManagedOption(budget, budget.model);
  let cleanUiTurns = 0;
  let needsPlanning = true;
  let streaming = false;
  let transportGen = 0;
  let active = null;
  const unsupported = new Set();
  const originTokens = new Map();
  // Hook-only fallback for non-HTTP synthetic tests; cleared on real undici
  // POSTs to an origin. States: p(ending), o(k), so(spec ok), r(ej), t(ent).
  const observedOrigins = new Set();
  const byId = new Map();
  const pending = [];

  const drop = (e) => {
    const i = pending.indexOf(e);
    if (i >= 0) pending.splice(i, 1);
  };
  const scope = (k) => (k ? pending.filter((e) => e.k === k) : pending);
  const unres = (e) => Boolean(e?.inj && (e.s === "p" || e.s === "t"));
  const unresCount = (src, k) =>
    src.filter(unres).length +
    (unres(active) && (!k || active.k === k) ? 1 : 0);
  const commitT = (e) => e?.inj && e.s === "t" && unsupported.add(e.k);
  const settle = (e, st) => (e.w ? drop(e) : (e.s = st));
  const reconcile = (k) => {
    const src = scope(k);
    const specs = src.filter((e) => !e.inj && e.s === "so");
    for (let n = specs.length - unresCount(src, k); n > 0; n -= 1)
      settle(specs.shift(), "o");
  };
  const take = (ev, k, isErr) => {
    const id = idOf(ev);
    if (id) {
      const e = byId.get(id) ?? null;
      byId.delete(id);
      return e;
    }
    const list = scope(k).filter((e) => !e.w);
    const pref = isErr ? ["t", "r", "p"] : ["o", "so", "p", "t"];
    const e =
      pref.map((st) => list.find((x) => x.s === st)).find(Boolean) ??
      list[0] ??
      null;
    if (e) drop(e);
    return e;
  };
  const tracker = {
    isActiveGen: (g) => g === transportGen,
    onOriginObserved(o) {
      observedOrigins.add(o);
      if (active?.o === o) active = null;
      for (let i = pending.length - 1; i >= 0; i -= 1)
        if (pending[i].o === o) pending.splice(i, 1);
    },
    markUnsupported: (k) => k && unsupported.add(k),
  };
  const trackerRef = new WeakRef(tracker);

  const clearPending = (keepWarmups = false) => {
    commitT(active);
    active = null;
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      commitT(pending[i]);
      if (!keepWarmups || !pending[i].w || pending[i].s !== "p")
        pending.splice(i, 1);
    }
    if (keepWarmups) return;
    transportGen += 1;
    byId.clear();
    observedOrigins.clear();
    for (const [o, tok] of originTokens) detachOriginRef(o, trackerRef, tok);
    originTokens.clear();
  };

  for (const ev of words(
    "agent_start agent_end agent_settled session_shutdown",
  )) {
    pi.on(ev, () => {
      if (ev === "agent_start") [cleanUiTurns, needsPlanning] = [0, true];
      streaming = false;
      clearPending();
    });
  }
  pi.on("message_start", (ev, ctx) => {
    if (ev?.message?.role !== "assistant") return;
    const isErr = ev.message.stopReason === "error";
    streaming = !isErr;
    active = take(ev, modelKeyOf(ctx, ev), isErr);
  });
  pi.on("after_provider_response", (ev, ctx) => {
    const rej = isRejected(ev?.status);
    const id = idOf(ev);
    if (id) {
      const e = byId.get(id);
      if (!e) return;
      if (rej && e.inj) unsupported.add(e.k);
      if (e.w) byId.delete(id);
      else e.s = rej ? "r" : "o";
      return;
    }
    const k = modelKeyOf(ctx, ev);
    const src = scope(k);
    if (rej) {
      const f = src.find((e) => e.s === "p");
      if (!f) return;
      if (!f.inj) settle(f, "r");
      else if (src.some((e) => !e.inj && (e.s === "p" || e.s === "so")))
        f.s = "t";
      else {
        unsupported.add(f.k);
        f.s = "r";
        reconcile(k || f.k);
      }
      return;
    }
    const canSpec =
      unresCount(src, k) > src.filter((e) => !e.inj && e.s === "so").length;
    const nonInj = src.find((e) => !e.inj && e.s === "p");
    if (nonInj) {
      if (nonInj.w && !canSpec) drop(nonInj);
      else nonInj.s = canSpec ? "so" : "o";
      return;
    }
    const inj = src.find((e) => e.inj && e.s === "p");
    if (inj) {
      inj.s = "o";
      reconcile(k || inj.k);
    }
  });
  pi.on("message_end", (ev, ctx) => {
    if (ev?.message?.role !== "assistant") return;
    streaming = false;
    const isErr = ev.message.stopReason === "error";
    const k = modelKeyOf(ctx, ev);
    const e = active ?? take(ev, k, isErr);
    active = null;
    if (!e) return;
    const sk = k || e.k;
    if (isErr) {
      if (
        e.inj &&
        (hasRejectedError(ev, deps.extractStructuredFieldsFromText) ||
          e.s === "r" ||
          e.s === "t")
      ) {
        unsupported.add(e.k);
      }
    } else if (e.inj) {
      const src = scope(sk);
      if (e.s === "t") {
        const cand = (x) => !x.inj && (x.s === "p" || x.s === "so");
        const ref = src.find((x) => x.w && cand(x)) ?? src.find(cand);
        if (ref) settle(ref, "r");
      } else if (e.s === "p") {
        const sw = src.find((x) => !x.inj && x.w && x.s === "so");
        if (sw) sw.s = "p";
      }
    }
    reconcile(sk);
  });
  pi.on("tool_result", (ev) => {
    const plan = uiResultNeedsPlanning(ev);
    needsPlanning = plan;
    cleanUiTurns = plan ? 0 : cleanUiTurns + 1;
    if (!streaming) clearPending(true);
  });
  pi.on("before_provider_request", (ev, ctx) => {
    if (!isPlainRecord(ev?.payload)) return undefined;
    const model = ctx?.model;
    const hint = budgetFor(model);
    const k = hint?.model;
    if (!model?.reasoning || !k || unsupported.has(k)) return undefined;
    if (
      (active?.inj && active.k === k && active.s === "t") ||
      pending.some((e) => e.inj && e.k === k && e.s === "t")
    )
      return undefined;
    const parsed = parseBaseUrl(model.baseUrl ?? model.baseURL);
    const o = parsed?.origin ?? "";
    const w = isWarmupPayload(ev.payload, deps.extractRequestMaxTokens);
    const inj = !(
      streaming ||
      w ||
      needsPlanning ||
      cleanUiTurns < 1 ||
      isPayloadIneligible(ev.payload, hint.field)
    );
    const entry = { o, k, inj, w, s: "p" };
    const id = idOf(ev);
    if (id) setBounded(byId, id, entry, 256, 1);
    else if (!o || !observedOrigins.has(o)) {
      if (pending.length >= 512) commitT(pending.shift());
      pending.push(entry);
    }
    if (!inj) return undefined;
    const toJson = safePath(ev.payload, "toJSON");
    const canWrap =
      Boolean(parsed) && (toJson === undefined || typeof toJson === "function");
    const descs = Object.getOwnPropertyDescriptors(ev.payload);
    if (canWrap) delete descs.toJSON;
    const out = Object.defineProperties(
      Object.create(Object.getPrototypeOf(ev.payload)),
      descs,
    );
    out[hint.field] = reactionTokens;
    if (canWrap) {
      if (!originTokens.has(o)) {
        const tok = {};
        originTokens.set(o, tok);
        registerOriginTracker(o, trackerRef, tracker, tok);
      }
      attachSerializeHook(out, trackerRef, transportGen, parsed, k, toJson);
    }
    return out;
  });

  return true;
}
