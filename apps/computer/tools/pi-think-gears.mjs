// Adaptive thinking-budget gears for local inference backends during active UI
// loops (staged alongside extensions/pi-mcp.mjs).

import { createHook, executionAsyncId, triggerAsyncId } from "node:async_hooks";
import { createHash } from "node:crypto";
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
const SHADOW = Symbol("shadow");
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
const CONTENT_KEYS = words("input messages prompt system");
const ASYNC_TYPES = new Set(
  words("PROMISE Timeout Immediate Microtask TickObject"),
);
const ENDPOINT_RE = /\/(?:chat\/completions|completions|messages|responses)$/iu;
const DISABLED_RE = /^(?:none|off|disabled|false)$/iu;
const STRUCTURED_RE = /^(?:json_schema|json_object)$/iu;
const PLANNING_RE =
  /### Modal state|COMPUTER_BOT_WALL|"pending_dialog":true|AXSheet/u;
const MAX_WIRE_BYTES = 16 * 1024 * 1024;

const isRejected = (s) => s === 400 || s === 422;
const isRedirect = (s) => s === 307 || s === 308;
const matchesPath = (p, b) => !b || p === b || p.startsWith(`${b}/`);
const cleanPath = (p) =>
  String(p ?? "")
    .replace(/[?#].*$/u, "")
    .replace(/\/+(?=\/|$)/gu, "");
const isMatch = (v, re) =>
  v === ACCESSOR || (typeof v === "string" && re.test(v.trim()));
const isOff = (v) => v === false || isMatch(v, DISABLED_RE);
const idOf = (ev) =>
  typeof ev?.requestId === "string" ? ev.requestId.trim() : "";
const prop = (value, enumerable = true) => ({
  value,
  writable: true,
  enumerable,
  configurable: true,
});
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

const isOffOrStructured = (p) =>
  OFF_PATHS.some((k) => isOff(safePath(p, k))) ||
  words("response_format.type text.format.type").some((k) =>
    isMatch(safePath(p, k), STRUCTURED_RE),
  );
const isPayloadIneligible = (p, field) =>
  safePath(p, field) !== undefined ||
  BUDGET_PATHS.some((k) => safePath(p, k) !== undefined) ||
  isOffOrStructured(p);

function isWarmupPayload(p, extractMaxTokens) {
  for (const path of MAX_TOKEN_PATHS) {
    const v = safePath(p, path);
    if (v === ACCESSOR) return true;
    const n = positiveInt(v);
    if (n !== undefined) return n === 1;
  }
  return typeof extractMaxTokens === "function" && extractMaxTokens(p) === 1;
}

// Zero-getter, zero-toJSON digest over prompt content keys matching the wire
// JSON produced by JSON.stringify(payload).
function safeContentHash(obj, allowRoot = false) {
  const plain = (v, p = Object.getPrototypeOf(v)) =>
    !Object.hasOwn(v, "toJSON") &&
    (Array.isArray(v)
      ? p === Array.prototype
      : p === Object.prototype || p === null);
  if (!isPlainRecord(obj) || (!allowRoot && !plain(obj))) return null;
  const seen = new Set([obj]);
  const safe = (v, d) => {
    if (v === null || typeof v !== "object") return typeof v !== "bigint";
    if (d > 64 || seen.has(v) || !plain(v)) return false;
    seen.add(v);
    const ok = Object.keys(v).every((k) => {
      const ds = Object.getOwnPropertyDescriptor(v, k);
      return ds && "value" in ds && safe(ds.value, d + 1);
    });
    seen.delete(v);
    return ok;
  };
  const picked = {};
  for (const k of CONTENT_KEYS) {
    const ds = Object.getOwnPropertyDescriptor(obj, k);
    if (!ds?.enumerable) continue;
    if (!("value" in ds) || !safe(ds.value, 1)) return null;
    if (ds.value !== undefined) picked[k] = ds.value;
  }
  return Object.keys(picked).length
    ? createHash("sha256").update(JSON.stringify(picked)).digest("hex")
    : null;
}

function readHeader(raw, lower) {
  if (!Array.isArray(raw)) return String(raw?.get?.(lower) ?? "").trim();
  for (let i = 0; i < raw.length; i += 2)
    if (String(raw[i] ?? "").toLowerCase() === lower)
      return String(raw[i + 1] ?? "").trim();
  return "";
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
  return Boolean(
    m.errorCode ||
    m.escalation ||
    m.hasUnknownActions ||
    m.stateReset ||
    estimateContentCharsAndImages(ev.content).textBlocks.some((t) =>
      PLANNING_RE.test(t),
    ),
  );
}

function hasRejectedError(ev, extract) {
  const msg = ev?.message?.errorMessage;
  if (typeof msg !== "string" || typeof extract !== "function") return false;
  const state = { statusCode: undefined, tokens: new Set() };
  extract(msg, state);
  return isRejected(state.statusCode);
}

// Transport ownership for injected payloads: non-enumerable toJSON() mints a
// single-use attempt per JSON.stringify (including retries), with a hook-call
// fallback for shallow-copied payloads, wire-body verification before claiming
// ownership, and 307/308 redirect handoff across same-origin hops.
const trackersByOrigin = new Map();
const trackedRequests = new WeakMap();
const creatorById = new Map();
const ownerById = new Map();
const bubbledByPromise = new Map();
const pendingRedirects = new Set();
const asyncMaps = [creatorById, ownerById, bubbledByPromise];
let inFlightCount = 0;
const unsubscribers = [];
let lastAsyncId = 0;
let syncAttempt = null;
let pendingHook = null;
let preEnableCall = null;

function setBounded(map, key, val, limit = 65536, evict = 8192) {
  if (!map.has(key) && map.size >= limit)
    for (let n = evict, it = map.keys(); n > 0; n -= 1)
      map.delete(it.next().value);
  map.set(key, val);
}

const isActive = (x) =>
  Boolean(x && !x.done && x.ref.deref()?.isActiveGen(x.gen));
const isLive = (x) =>
  x !== SHADOW && isActive(x) && (x.rets ? !x.ser : !x.claimed);

function ancestors(exec, minId, maxDepth) {
  const set = new Set();
  for (let c = exec; set.size < maxDepth && c !== undefined && c > minId; ) {
    set.add(c);
    c = c > 0 ? creatorById.get(c) : undefined;
  }
  return set;
}

function beginPendingHook(exec, owner) {
  const h = { exec, owner, created: new Set(), wrap: 0 };
  pendingHook = h;
  queueMicrotask(() => {
    if (pendingHook === h) pendingHook = null;
  });
}

function tryBubble(id, exec, x) {
  if (!isLive(x) || x.bubbles <= 0 || id === exec) return;
  const ex = ownerById.get(id);
  if (ex === SHADOW || isLive(ex)) return;
  const isRet = Boolean(x.rets?.has(id));
  if (!isRet && !x.creators.has(creatorById.get(id))) return;
  x.bubbles -= 1;
  setBounded(bubbledByPromise, id, x);
  setBounded(ownerById, id, x);
  if (isRet && !creatorById.has(id))
    queueMicrotask(() => {
      if (!isLive(x) || !unsubscribers.length) return;
      preEnableCall = x;
      queueMicrotask(() => {
        if (preEnableCall === x) preEnableCall = null;
      });
    });
}

const asyncHook = createHook({
  init(id, type, trig) {
    if (id > lastAsyncId) lastAsyncId = id;
    if (!ASYNC_TYPES.has(type)) return;
    const exec = executionAsyncId();
    setBounded(creatorById, id, exec);
    const ph = pendingHook;
    if (ph?.exec === exec && type === "PROMISE") {
      if ((ph.wrap > 0 && trig === ph.wrap) || ph.created.has(trig)) {
        setBounded(ownerById, id, ph.owner);
        pendingHook = null;
        return;
      }
      ph.created.add(id);
      if (ph.owner !== SHADOW && trig > 0) {
        const tc = creatorById.get(trig);
        if (tc !== undefined) ph.owner.creators.add(tc);
        ph.owner.rets.add(trig);
      }
    }
    const o =
      exec === 0 ? preEnableCall : exec > 0 ? ownerById.get(exec) : null;
    if (o === SHADOW || isLive(o)) setBounded(ownerById, id, o);
  },
  promiseResolve(id) {
    const exec = executionAsyncId();
    const ph = pendingHook;
    if (ph && ph.exec === exec) {
      ph.wrap = id;
      if (!ph.created.has(id)) tryBubble(id, exec, ph.owner);
    }
    if (exec > 0) tryBubble(id, exec, ownerById.get(exec));
  },
  before(id) {
    if (!bubbledByPromise.size) return;
    const trig = triggerAsyncId();
    const x = bubbledByPromise.get(trig);
    if (!isLive(x)) return;
    const tc = creatorById.get(trig);
    if (tc !== undefined ? creatorById.get(id) !== tc : !x.rets?.has(trig))
      return;
    const ex = ownerById.get(id);
    if (ex !== SHADOW && !isLive(ex)) setBounded(ownerById, id, x);
    bubbledByPromise.delete(trig);
  },
  destroy: (id) => asyncMaps.forEach((m) => m.delete(id)),
});

function teardownIfIdle() {
  if (inFlightCount > 0 || trackersByOrigin.size > 0 || !unsubscribers.length)
    return;
  for (const off of unsubscribers.splice(0)) off();
  asyncHook.disable();
  asyncMaps.forEach((m) => m.clear());
  pendingRedirects.clear();
  syncAttempt = pendingHook = preEnableCall = null;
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

const isValidWire = (w, o) =>
  isPlainRecord(w) &&
  safePath(w, o.field) === o.tokens &&
  !isWarmupPayload(w) &&
  !isOffOrStructured(w);

function matchesWire(chunks, len, o) {
  if (len <= 0) return false;
  try {
    const w = JSON.parse(Buffer.concat(chunks, len).toString("utf8"));
    if (!isValidWire(w, o)) return false;
    if (o.mid && typeof w.model === "string" && w.model !== o.mid) return false;
    const wh = o.hash ? safeContentHash(w) : null;
    return !wh || wh === o.hash;
  } catch {
    return false;
  }
}

function bindAndEvaluate(st) {
  if (!st) return;
  if (st.chunks) {
    const { chunks, len, cand, redir } = st;
    st.chunks = null;
    if (
      isActive(cand) &&
      (len < 0 ? !cand.rets || Boolean(redir) : matchesWire(chunks, len, cand))
    ) {
      if (redir) pendingRedirects.delete(redir);
      else if (cand.rets ? cand.ser || cand.inFlight : cand.claimed) return;
      else if (!cand.rets) {
        cand.claimed = true;
        if (syncAttempt === cand) syncAttempt = null;
      }
      if (cand.rets) cand.inFlight = st;
      cand.bubbles = 0;
      st.owner = cand;
    }
  }
  const { owner: o, status: s } = st;
  if (!s || !isActive(o)) return;
  st.status = 0;
  if (isRedirect(s)) {
    try {
      const t = new URL(st.loc, new URL(st.req.path || "/", st.req.origin));
      const path = cleanPath(t.pathname);
      if (t.origin === o.origin && matchesPath(path, o.basePath)) {
        if (pendingRedirects.size < 256)
          pendingRedirects.add({ exec: st.exec, o, origin: t.origin, path });
        return;
      }
    } catch {
      /* Invalid redirect Location terminates tracking for this attempt. */
    }
  }
  if (isRejected(s)) o.ref.deref()?.markUnsupported(o.k);
  if (!o.rets || isRedirect(s) || isRejected(s) || !st.retry) o.done = true;
}

function findRedirect(exec, orig, path) {
  const anc = ancestors(exec, -1, 5);
  for (const r of pendingRedirects) {
    if (!isActive(r.o)) pendingRedirects.delete(r);
    else if (anc.has(r.exec) && r.origin === orig && r.path === path) return r;
  }
  return null;
}

function registerOriginTracker(origin, ref, tracker) {
  const token = {};
  let set = trackersByOrigin.get(origin);
  if (!set) trackersByOrigin.set(origin, (set = new Set()));
  if (!set.has(ref)) {
    set.add(ref);
    trackerRegistry.register(tracker, { origin, ref }, token);
  }
  if (unsubscribers.length) return token;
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
  listen("request:create", ({ request }) => {
    if (request?.method !== "POST") return;
    const orig = request.origin;
    const refs = trackersByOrigin.get(orig);
    const path = refs?.size ? cleanPath(request.path) : "";
    if (!path) return;
    const exec = executionAsyncId();
    const redir = pendingRedirects.size ? findRedirect(exec, orig, path) : null;
    if (!redir && !ENDPOINT_RE.test(path)) return;
    for (const r of [...refs]) {
      const t = r.deref();
      if (t) t.onOriginObserved(orig);
      else refs.delete(r);
    }
    if (!refs.size) return detachOriginRef(orig);
    const o =
      redir?.o ??
      (exec > 0 ? ownerById.get(exec) : (syncAttempt ?? preEnableCall));
    if (
      !redir &&
      (!isLive(o) ||
        o.inFlight ||
        o.origin !== orig ||
        !matchesPath(path, o.basePath))
    )
      return;
    inFlightCount += 1;
    const st = { req: request, exec, cand: o, redir, chunks: [], len: 0 };
    trackedRequests.set(request, st);
  });
  listen("request:bodyChunkSent", ({ request, chunk }) => {
    const st = trackedRequests.get(request);
    if (!st?.chunks || st.len < 0 || !chunk) return;
    const buf = ArrayBuffer.isView(chunk)
      ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      : typeof chunk === "string" || chunk instanceof ArrayBuffer
        ? Buffer.from(chunk)
        : null;
    if (!buf?.length) return;
    if (st.len + buf.length > MAX_WIRE_BYTES) [st.len, st.chunks] = [-1, []];
    else {
      st.chunks.push(buf);
      st.len += buf.length;
    }
  });
  listen("request:bodySent", ({ request }) =>
    bindAndEvaluate(trackedRequests.get(request)),
  );
  listen("request:headers", ({ request, response }) => {
    const st = trackedRequests.get(request);
    const s = response?.statusCode;
    if (!st || typeof s !== "number" || s < 200) return;
    st.status = s;
    st.loc = isRedirect(s) ? readHeader(response.headers, "location") : "";
    const h = readHeader(response.headers, "x-should-retry").toLowerCase();
    st.retry =
      h !== "false" &&
      (h === "true" || [408, 409, 429].includes(s) || s >= 500);
    if (!st.chunks) bindAndEvaluate(st);
  });
  const onFinish = ({ request }) => {
    const st = trackedRequests.get(request);
    if (!st) return;
    trackedRequests.delete(request);
    bindAndEvaluate(st);
    if (st.owner?.inFlight === st) st.owner.inFlight = null;
    inFlightCount = Math.max(0, inFlightCount - 1);
    teardownIfIdle();
  };
  for (const ch of ["request:trailers", "request:error"]) listen(ch, onFinish);
  return token;
}

function shadowNestedHook() {
  if (!unsubscribers.length) return;
  const exec = executionAsyncId();
  if (pendingHook?.exec === exec) pendingHook = null;
  if (exec > 0 && isLive(ownerById.get(exec))) beginPendingHook(exec, SHADOW);
}

function attachTransport(out, spec, payload, toJson, canWrap) {
  const exec = executionAsyncId();
  const call = Object.assign(spec, {
    mid: typeof spec.mid === "string" ? spec.mid : "",
    hash: safeContentHash(payload),
    hookMark: Math.max(lastAsyncId, exec),
    creators: ancestors(exec, 0, 3),
    rets: new Set(),
    bubbles: 3,
  });
  beginPendingHook(exec, call);
  if (!canWrap) return;
  const wrap = function toJSON(...args) {
    const res = toJson ? toJson.apply(this, args) : { ...this };
    if (!unsubscribers.length || !isActive(call)) return res;
    call.ser = true;
    if (!isValidWire(res, call)) return res;
    const e = executionAsyncId();
    const mv = safePath(res, "model");
    const creators = ancestors(e, call.hookMark, 3);
    const mid = typeof mv === "string" && mv.trim() ? mv : call.mid;
    const hash = safeContentHash(res, true);
    const bubbles = creators.size ? 1 : 0;
    const a = { ...call, mid, hash, creators, rets: null, bubbles };
    a.done = a.inFlight = false;
    if (e > 0) setBounded(ownerById, e, a);
    else {
      syncAttempt = a;
      queueMicrotask(() => {
        if (syncAttempt === a) syncAttempt = null;
      });
    }
    return res;
  };
  Object.defineProperty(out, "toJSON", prop(wrap, false));
}

// Adaptive thinking-budget gear for local inference backends: leaves Turn 0,
// non-UI, disabled/structured, and planning turns untouched, shifts clean
// ui_exec reactions to 96 tokens, and disables per model on HTTP 400/422.
export function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
  const enabled =
    opts.enabled ??
    (opts.activeUiFeatures ?? deps.activeUiFeatures)?.think_gears ??
    true;
  const budget = opts.budget ?? deps.budget;
  if (
    !enabled ||
    typeof pi?.on !== "function" ||
    typeof budget?.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/.test(budget.field) ||
    typeof budget.model !== "string" ||
    typeof deps.bindManagedOption !== "function"
  )
    return false;

  const tokens =
    positiveInt(opts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
  const budgetFor = deps.bindManagedOption(budget, budget.model);
  let cleanUiTurns = 0;
  let needsPlanning = true;
  let streaming = false;
  let gen = 0;
  let active = null;
  const unsupported = new Set();
  const originTokens = new Map();
  // Hook-only fallback for non-HTTP synthetic tests; cleared on real undici
  // POSTs to an origin. States: p(ending), o(k), so(spec ok), r(ej), t(ent).
  const observedOrigins = new Set();
  const byId = new Map();
  let pending = [];

  const drop = (e) => (pending = pending.filter((x) => x !== e));
  const scope = (k) => (k ? pending.filter((e) => e.k === k) : pending);
  const isOpenNonInj = (e) => !e.inj && (e.s === "p" || e.s === "so");
  const unresCount = (src, k) =>
    [...src, ...(k && active?.k !== k ? [] : [active])].filter((e) =>
      Boolean(e?.inj && (e.s === "p" || e.s === "t")),
    ).length;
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
    const e =
      words(isErr ? "t r p" : "o so p t")
        .map((st) => list.find((x) => x.s === st))
        .find(Boolean) ??
      list[0] ??
      null;
    if (e) drop(e);
    return e;
  };
  const pushEntry = (ev, o, k, inj, w) => {
    const entry = { o, k, inj, w, s: "p" };
    const id = idOf(ev);
    if (id) setBounded(byId, id, entry, 256, 1);
    else if (!o || !observedOrigins.has(o)) {
      if (pending.length >= 512) commitT(pending.shift());
      pending.push(entry);
    }
  };
  const tracker = {
    isActiveGen: (g) => g === gen,
    onOriginObserved(o) {
      observedOrigins.add(o);
      if (active?.o === o) active = null;
      pending = pending.filter((e) => e.o !== o);
    },
    markUnsupported: (k) => k && unsupported.add(k),
  };
  const ref = new WeakRef(tracker);

  const clearPending = (keepWarmups = false) => {
    for (const e of [active, ...pending]) commitT(e);
    active = null;
    pending = keepWarmups ? pending.filter((e) => e.w && e.s === "p") : [];
    if (keepWarmups) return;
    gen += 1;
    byId.clear();
    observedOrigins.clear();
    for (const [o, tok] of originTokens) detachOriginRef(o, ref, tok);
    originTokens.clear();
  };

  for (const ev of words(
    "agent_start agent_end agent_settled session_shutdown",
  ))
    pi.on(ev, () => {
      if (ev === "agent_start") [cleanUiTurns, needsPlanning] = [0, true];
      streaming = false;
      clearPending();
    });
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
      return e.w ? byId.delete(id) : (e.s = rej ? "r" : "o");
    }
    const k = modelKeyOf(ctx, ev);
    const src = scope(k);
    if (rej) {
      const f = src.find((e) => e.s === "p");
      if (!f) return;
      if (!f.inj) return settle(f, "r");
      if (src.some(isOpenNonInj)) return (f.s = "t");
      unsupported.add(f.k);
      f.s = "r";
      return reconcile(k || f.k);
    }
    const canSpec =
      unresCount(src, k) > src.filter((e) => !e.inj && e.s === "so").length;
    const nonInj = src.find((e) => !e.inj && e.s === "p");
    if (nonInj)
      return nonInj.w && !canSpec
        ? drop(nonInj)
        : (nonInj.s = canSpec ? "so" : "o");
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
    if (isErr && e.inj) {
      if (
        e.s === "r" ||
        e.s === "t" ||
        hasRejectedError(ev, deps.extractStructuredFieldsFromText)
      )
        unsupported.add(e.k);
    } else if (!isErr && e.inj) {
      const src = scope(sk);
      if (e.s === "t") {
        const r =
          src.find((x) => x.w && isOpenNonInj(x)) ?? src.find(isOpenNonInj);
        if (r) settle(r, "r");
      } else if (e.s === "p") {
        const sw = src.find((x) => !x.inj && x.w && x.s === "so");
        if (sw) sw.s = "p";
      }
    }
    reconcile(sk);
  });
  pi.on("tool_result", (ev) => {
    needsPlanning = uiResultNeedsPlanning(ev);
    cleanUiTurns = needsPlanning ? 0 : cleanUiTurns + 1;
    if (!streaming) clearPending(true);
  });
  pi.on("before_provider_request", (ev, ctx) => {
    if (!isPlainRecord(ev?.payload)) return undefined;
    const model = ctx?.model;
    const hint = budgetFor(model);
    const k = hint?.model;
    const hasTent = [active, ...pending].some(
      (e) => e?.inj && e.k === k && e.s === "t",
    );
    if (!model?.reasoning || !k || unsupported.has(k) || hasTent)
      return shadowNestedHook();
    const parsed = parseBaseUrl(model.baseUrl ?? model.baseURL);
    const o = parsed?.origin ?? "";
    const w = isWarmupPayload(ev.payload, deps.extractRequestMaxTokens);
    const { field } = hint;
    if (
      streaming ||
      w ||
      needsPlanning ||
      cleanUiTurns < 1 ||
      isPayloadIneligible(ev.payload, field)
    ) {
      pushEntry(ev, o, k, false, w);
      return shadowNestedHook();
    }
    const toJson = safePath(ev.payload, "toJSON");
    const canWrap =
      Boolean(parsed) && (toJson === undefined || typeof toJson === "function");
    const descs = Object.getOwnPropertyDescriptors(ev.payload);
    if (canWrap) delete descs.toJSON;
    descs[field] = prop(tokens);
    const out = Object.defineProperties(
      Object.create(Object.getPrototypeOf(ev.payload)),
      descs,
    );
    pushEntry(ev, o, k, true, false);
    if (parsed) {
      if (!originTokens.has(o))
        originTokens.set(o, registerOriginTracker(o, ref, tracker));
      const spec = { ...parsed, ref, gen, k, mid: model.id, field, tokens };
      attachTransport(out, spec, ev.payload, toJson, canWrap);
    }
    return out;
  });

  return true;
}
