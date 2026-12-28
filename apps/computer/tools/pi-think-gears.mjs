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
const MAX_TRANSPORT_DECISIONS = 256;
const MAX_SETTLED_TRANSPORT_DECISIONS = 64;
const MAX_ASYNC_TRACKED_IDS = 65536;
const ASYNC_PRUNE_BATCH = 8192;

// Only propagate async decision lineage across JS continuation/timer resources.
// Excluding socket/pool handles (TCPWRAP, TLSWRAP, TickObject, etc.) prevents
// pooled HTTP/1.1 keep-alive sockets from cross-contaminating concurrent calls.
const PROPAGATED_ASYNC_TYPES = new Set([
  "PROMISE",
  "Timeout",
  "Immediate",
  "Microtask",
]);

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

function isInterimHttpStatus(status) {
  return typeof status !== "number" || status < 200;
}

function decodeHeaderAtom(raw, encoding) {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString(encoding);
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString(
      encoding,
    );
  }
  return String(raw ?? "");
}

function readRawResponseHeader(rawHeaders, targetLower) {
  if (!rawHeaders) return "";
  if (Array.isArray(rawHeaders)) {
    const values = [];
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      if (
        decodeHeaderAtom(rawHeaders[i], "latin1").toLowerCase() === targetLower
      ) {
        values.push(decodeHeaderAtom(rawHeaders[i + 1], "utf8").trim());
      }
    }
    return values.join(", ");
  }
  if (typeof rawHeaders.get === "function") {
    return String(rawHeaders.get(targetLower) ?? "").trim();
  }
  if (typeof rawHeaders === "object") {
    for (const [key, val] of Object.entries(rawHeaders)) {
      if (key.toLowerCase() === targetLower && typeof val === "string") {
        return val.trim();
      }
    }
  }
  return "";
}

// Mirrors Pi 1.5.2 provider-retry.js isRetryableProviderError semantics.
function isRetryableTransportResponse(statusCode, shouldRetryHeader) {
  if (statusCode === undefined) return true;
  if (typeof statusCode !== "number" || statusCode < 400) return false;
  if (shouldRetryHeader === "true") return true;
  if (shouldRetryHeader === "false") return false;
  return (
    statusCode === 408 ||
    statusCode === 409 ||
    statusCode === 429 ||
    statusCode >= 500
  );
}

function pickEarliest(items, compare) {
  if (items.length === 0) return null;
  let best = items[0];
  for (let i = 1; i < items.length; i += 1) {
    if (compare(items[i], best) < 0) best = items[i];
  }
  return best;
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
      } else if (chunk instanceof ArrayBuffer) {
        feed(decoder.decode(new Uint8Array(chunk), { stream: true }));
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

function matchesDecisionWireShape(fields, decision) {
  if (!fields) return false;
  if (
    decision.payloadModel &&
    typeof fields.model === "string" &&
    fields.model !== decision.payloadModel
  ) {
    return false;
  }
  if (decision.wireLooksInjected) {
    return isInjectedWirePayload(fields, decision);
  }
  return !isInjectedWirePayload(fields, decision);
}

// Process-wide async causal lineage tracker + undici diagnostics hub.
// Uses integer-only Maps plus WeakRef + FinalizationRegistry so abandoned
// harnesses leak zero listeners, async hooks, or memory while active requests
// bind each HTTP dispatch, retry attempt, and message_end exclusively to its
// owning before_provider_request decision without re-serializing payloads.
const sharedUndiciTrackersByOrigin = new Map();
const sharedUndiciTrackedRequests = new WeakMap();
let sharedUndiciInFlightCount = 0;
let sharedUndiciUnsubscribers = [];
let sharedDecisionSeq = 0;

const sharedAsyncHookTrackers = new Set();
const sharedActiveAsyncSeqs = new Set();
const sharedUnsettledAsyncSeqs = new Set();
const asyncParentById = new Map();
const asyncTagById = new Map();
const asyncPinnedById = new Set();
const asyncHookMarkBySeq = new Map();
const asyncPendingHookByExec = new Map();
let sharedAsyncHookEnabled = false;
let sharedLastAsyncId = 0;

function pruneOldestMapEntries(map, count) {
  let remaining = count;
  for (const key of map.keys()) {
    map.delete(key);
    remaining -= 1;
    if (remaining <= 0) break;
  }
}

function setBoundedMap(map, key, value) {
  if (!map.has(key) && map.size >= MAX_ASYNC_TRACKED_IDS) {
    pruneOldestMapEntries(map, ASYNC_PRUNE_BATCH);
  }
  map.set(key, value);
}

function resolveInnermostActiveTag(id) {
  let cur = id;
  for (let depth = 0; cur !== undefined && depth < 32; depth += 1) {
    const tag = asyncTagById.get(cur);
    if (tag !== undefined && sharedActiveAsyncSeqs.has(tag)) return tag;
    cur = asyncParentById.get(cur);
  }
  return 0;
}

const sharedAsyncHook = createHook({
  init(asyncId, type, triggerId) {
    if (asyncId > sharedLastAsyncId) sharedLastAsyncId = asyncId;
    if (!PROPAGATED_ASYNC_TYPES.has(type)) return;
    setBoundedMap(asyncParentById, asyncId, triggerId);
    const exec = executionAsyncId();
    const pending = asyncPendingHookByExec.get(exec);
    if (pending) {
      if (pending.firstPostHookId === 0) pending.firstPostHookId = asyncId;
      if (
        !pending.ambiguous &&
        type === "PROMISE" &&
        triggerId !== exec &&
        triggerId < pending.firstPostHookId
      ) {
        if (sharedActiveAsyncSeqs.has(pending.seq)) {
          setBoundedMap(asyncTagById, asyncId, pending.seq);
        }
        asyncPendingHookByExec.delete(exec);
        return;
      }
      if (!pending.ambiguous && pending.postHookIds.length < 16) {
        pending.postHookIds.push(asyncId);
      }
    }
    const triggerTag = asyncTagById.get(triggerId);
    const activeTriggerTag =
      triggerTag !== undefined && sharedActiveAsyncSeqs.has(triggerTag)
        ? triggerTag
        : 0;
    const execTag = resolveInnermostActiveTag(exec);
    if (execTag > 0 && execTag !== activeTriggerTag) {
      setBoundedMap(asyncTagById, asyncId, execTag);
      const hookMark = asyncHookMarkBySeq.get(execTag) ?? 0;
      // Pin only when an active decision awaits a pre-existing external
      // promise (e.g. a shared barrier resolved by another call), never when
      // awaiting a child promise created after an older/outer decision.
      if (hookMark > 0 && triggerId <= hookMark) {
        if (asyncPinnedById.size >= MAX_ASYNC_TRACKED_IDS) {
          asyncPinnedById.clear();
        }
        asyncPinnedById.add(asyncId);
      }
    } else if (activeTriggerTag > 0) {
      setBoundedMap(asyncTagById, asyncId, activeTriggerTag);
    }
  },
  before(asyncId) {
    const curTag = asyncTagById.get(asyncId);
    const curActive =
      curTag !== undefined && sharedActiveAsyncSeqs.has(curTag) ? curTag : 0;
    if (curActive > 0 && asyncPinnedById.has(asyncId)) {
      return;
    }
    const parent = asyncParentById.get(asyncId) ?? triggerAsyncId();
    if (!parent) return;
    const parentTag = asyncTagById.get(parent);
    if (
      parentTag !== undefined &&
      sharedActiveAsyncSeqs.has(parentTag) &&
      (curActive === 0 || parentTag > curActive)
    ) {
      setBoundedMap(asyncTagById, asyncId, parentTag);
    }
  },
  promiseResolve(asyncId) {
    const exec = executionAsyncId();
    const pending = asyncPendingHookByExec.get(exec);
    if (
      pending &&
      !pending.ambiguous &&
      asyncId !== exec &&
      (pending.firstPostHookId === 0 || asyncId < pending.firstPostHookId)
    ) {
      if (sharedActiveAsyncSeqs.has(pending.seq)) {
        setBoundedMap(asyncTagById, asyncId, pending.seq);
      }
      asyncPendingHookByExec.delete(exec);
      return;
    }
    const tag = resolveInnermostActiveTag(exec);
    if (tag > 0) {
      const prev = asyncTagById.get(asyncId);
      if (
        prev === undefined ||
        !sharedActiveAsyncSeqs.has(prev) ||
        tag > prev
      ) {
        setBoundedMap(asyncTagById, asyncId, tag);
      }
    }
  },
  after(asyncId) {
    const pending = asyncPendingHookByExec.get(asyncId);
    asyncPendingHookByExec.delete(asyncId);
    if (
      pending &&
      !pending.ambiguous &&
      sharedActiveAsyncSeqs.has(pending.seq)
    ) {
      for (const id of pending.postHookIds) {
        setBoundedMap(asyncTagById, id, pending.seq);
      }
    }
  },
  destroy(asyncId) {
    asyncParentById.delete(asyncId);
    asyncTagById.delete(asyncId);
    asyncPinnedById.delete(asyncId);
    asyncPendingHookByExec.delete(asyncId);
  },
});

function ensureSharedAsyncHookEnabled() {
  if (sharedAsyncHookEnabled) return;
  sharedAsyncHook.enable();
  sharedAsyncHookEnabled = true;
}

function maybeDisableSharedAsyncHook() {
  if (
    sharedAsyncHookEnabled &&
    sharedAsyncHookTrackers.size === 0 &&
    sharedUndiciInFlightCount === 0
  ) {
    sharedAsyncHook.disable();
    sharedAsyncHookEnabled = false;
    asyncParentById.clear();
    asyncTagById.clear();
    asyncPinnedById.clear();
    asyncHookMarkBySeq.clear();
    asyncPendingHookByExec.clear();
    sharedActiveAsyncSeqs.clear();
    sharedUnsettledAsyncSeqs.clear();
  }
}

const sharedAsyncHookRegistry =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry(({ ref, ownedSeqs }) => {
        sharedAsyncHookTrackers.delete(ref);
        for (const seq of ownedSeqs) {
          sharedActiveAsyncSeqs.delete(seq);
          sharedUnsettledAsyncSeqs.delete(seq);
          asyncHookMarkBySeq.delete(seq);
        }
        ownedSeqs.clear();
        maybeDisableSharedAsyncHook();
      })
    : null;

function registerAsyncHookTracker(ref, tracker, ownedSeqs, unregisterToken) {
  if (!sharedAsyncHookTrackers.has(ref)) {
    sharedAsyncHookTrackers.add(ref);
    sharedAsyncHookRegistry?.register(
      tracker,
      { ref, ownedSeqs },
      unregisterToken,
    );
  }
  ensureSharedAsyncHookEnabled();
}

function unregisterAsyncHookTracker(ref, ownedSeqs, unregisterToken) {
  sharedAsyncHookTrackers.delete(ref);
  for (const seq of ownedSeqs) {
    sharedActiveAsyncSeqs.delete(seq);
    sharedUnsettledAsyncSeqs.delete(seq);
    asyncHookMarkBySeq.delete(seq);
  }
  ownedSeqs.clear();
  if (unregisterToken) sharedAsyncHookRegistry?.unregister(unregisterToken);
  maybeDisableSharedAsyncHook();
}

function markAsyncHookDecision(seq, ownedSeqs) {
  sharedActiveAsyncSeqs.add(seq);
  sharedUnsettledAsyncSeqs.add(seq);
  ownedSeqs.add(seq);
  ensureSharedAsyncHookEnabled();
  const exec = executionAsyncId();
  asyncHookMarkBySeq.set(seq, Math.max(sharedLastAsyncId, exec));
  const prev = asyncPendingHookByExec.get(exec);
  if (prev) {
    prev.ambiguous = true;
  } else {
    asyncPendingHookByExec.set(exec, {
      seq,
      firstPostHookId: 0,
      postHookIds: [],
      ambiguous: false,
    });
  }
}

function markAsyncSerialize(seq) {
  if (!sharedAsyncHookEnabled || !sharedUnsettledAsyncSeqs.has(seq)) return;
  const exec = executionAsyncId();
  const innermost = resolveInnermostActiveTag(exec);
  const cur = sharedUnsettledAsyncSeqs.has(innermost) ? innermost : 0;
  if (cur === seq) return;
  if (cur === 0) {
    const prev = asyncPendingHookByExec.get(exec);
    if (prev) {
      if (prev.seq !== seq) prev.ambiguous = true;
    } else {
      asyncPendingHookByExec.set(exec, {
        seq,
        firstPostHookId: 0,
        postHookIds: [],
        ambiguous: false,
      });
    }
  }
}

function readCurrentAsyncDecisionSeq({
  consumeSyncCapture = false,
  unsettledOnly = false,
} = {}) {
  if (!sharedAsyncHookEnabled) return 0;
  const seqSet = unsettledOnly
    ? sharedUnsettledAsyncSeqs
    : sharedActiveAsyncSeqs;
  const exec = executionAsyncId();
  const pending = asyncPendingHookByExec.get(exec);
  if (pending) {
    if (pending.ambiguous) return 0;
    const seq = pending.seq;
    if (consumeSyncCapture) asyncPendingHookByExec.delete(exec);
    return seqSet.has(seq) ? seq : 0;
  }
  const innermost = resolveInnermostActiveTag(exec);
  return seqSet.has(innermost) ? innermost : 0;
}

function settleAsyncDecisionSeq(seq) {
  sharedUnsettledAsyncSeqs.delete(seq);
}

function retireAsyncDecisionSeq(seq, ownedSeqs) {
  sharedActiveAsyncSeqs.delete(seq);
  sharedUnsettledAsyncSeqs.delete(seq);
  asyncHookMarkBySeq.delete(seq);
  ownedSeqs?.delete(seq);
}

function attachSerializeToJson(outPayload, decisionSeq) {
  Object.defineProperty(outPayload, "toJSON", {
    value() {
      markAsyncSerialize(decisionSeq);
      return { ...this };
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

function maybeUnsubscribeSharedUndici() {
  if (
    sharedUndiciInFlightCount === 0 &&
    sharedUndiciTrackersByOrigin.size === 0
  ) {
    for (const remove of sharedUndiciUnsubscribers.splice(0)) remove();
  }
  maybeDisableSharedAsyncHook();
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

function bindUndiciState(state) {
  if (state.decision || state.byteLen === 0) return state.decision;
  const refs = sharedUndiciTrackersByOrigin.get(state.origin);
  if (!refs || refs.size === 0) return null;

  const eligible = [];
  for (const ref of [...refs]) {
    const tracker = ref.deref();
    if (!tracker) {
      refs.delete(ref);
      continue;
    }
    tracker.collectEligibleDecisions(state.origin, state.normPath, eligible);
  }
  if (refs.size === 0) sharedUndiciTrackersByOrigin.delete(state.origin);
  if (eligible.length === 0) return null;

  // Tier 0: Exact async causal dispatch ownership from before_provider_request
  // (or toJSON when crossing a queue), verified against the wire payload shape.
  let chosen = null;
  if (state.asyncDecisionSeq > 0) {
    chosen =
      eligible.find(
        (d) =>
          d.seq === state.asyncDecisionSeq &&
          ((!d.dispatched && d.inFlightAttempts === 0) || d.awaitingRetry) &&
          matchesDecisionWireShape(state.fields, d),
      ) ?? null;
  }

  // Tier 1: Exact observed wire body digest on an awaiting-retry decision
  // (covers retries that ran across a boundary without async lineage).
  if (!chosen) {
    chosen = pickEarliest(
      eligible.filter(
        (d) =>
          d.awaitingRetry &&
          d.inFlightAttempts === 0 &&
          Boolean(d.observedWireHash) &&
          d.observedWireHash === state.wireHash &&
          (d.observedWireLen < 0 || d.observedWireLen === state.byteLen) &&
          matchesDecisionWireShape(state.fields, d),
      ),
      (a, b) => a.seq - b.seq,
    );
  }

  // Tier 2: Strict creation-order FIFO among undispatched decisions matching
  // the wire payload shape. Explicit and injected decisions compete on equal
  // footing by seq so injected never jumps ahead of an earlier explicit call.
  if (!chosen) {
    chosen = pickEarliest(
      eligible.filter(
        (d) =>
          !d.dispatched &&
          d.inFlightAttempts === 0 &&
          matchesDecisionWireShape(state.fields, d),
      ),
      (a, b) => a.seq - b.seq,
    );
  }

  if (!chosen) return null;
  state.decision = chosen;
  state.claimed = true;
  chosen.dispatched = true;
  chosen.awaitingRetry = false;
  chosen.inFlightAttempts += 1;
  chosen.observedWireHash = state.wireHash;
  chosen.observedWireLen = state.byteLen;
  chosen.owner.onDecisionClaimed(chosen);
  return chosen;
}

function evaluateUndiciState(state) {
  if (state.evaluated || state.statusCode === undefined) return;
  state.evaluated = true;
  const decision = state.decision;
  if (!decision || decision.settled) return;
  if (isRejectedBudgetStatus(state.statusCode) && decision.injected) {
    decision.owner.markUnsupported(decision.modelKey);
  }
  if (isRetryableTransportResponse(state.statusCode, state.shouldRetryHeader)) {
    state.retryable = true;
    decision.awaitingRetry = true;
    return;
  }
  decision.awaitingRetry = false;
  decision.settled = true;
  decision.terminalError = state.statusCode >= 400;
  settleAsyncDecisionSeq(decision.seq);
}

function finalizeUndiciState(state, isError) {
  if (state.claimed && state.decision) {
    state.claimed = false;
    const decision = state.decision;
    decision.inFlightAttempts = Math.max(0, decision.inFlightAttempts - 1);
    if (
      !decision.settled &&
      decision.inFlightAttempts === 0 &&
      (state.retryable || (isError && state.statusCode === undefined))
    ) {
      decision.awaitingRetry = true;
    }
    return;
  }
  if (
    isError &&
    state.statusCode === undefined &&
    state.byteLen === 0 &&
    state.asyncDecisionSeq === 0
  ) {
    const refs = sharedUndiciTrackersByOrigin.get(state.origin);
    if (!refs) return;
    for (const ref of [...refs]) {
      const tracker = ref.deref();
      if (tracker) tracker.notePreBodyError(state.origin, state.normPath);
    }
  }
}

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
    const budgetFields = new Set();
    let hasTarget = false;
    for (const ref of [...refs]) {
      const tracker = ref.deref();
      if (!tracker) {
        refs.delete(ref);
        continue;
      }
      if (tracker.collectBudgetFields(origin, normPath, budgetFields)) {
        hasTarget = true;
      }
    }
    if (refs.size === 0) sharedUndiciTrackersByOrigin.delete(origin);
    if (!hasTarget) {
      maybeUnsubscribeSharedUndici();
      return;
    }
    sharedUndiciInFlightCount += 1;
    const asyncDecisionSeq = readCurrentAsyncDecisionSeq({
      consumeSyncCapture: true,
      unsettledOnly: true,
    });
    sharedUndiciTrackedRequests.set(request, {
      origin,
      normPath,
      asyncDecisionSeq,
      scanner: createTopLevelJsonScanner(budgetFields),
      hash: createHash("sha256"),
      byteLen: 0,
      fields: null,
      wireHash: "",
      bodyDone: false,
      statusCode: undefined,
      shouldRetryHeader: "",
      evaluated: false,
      retryable: false,
      decision: null,
      claimed: false,
    });
  });

  listen("request:bodyChunkSent", ({ request, chunk }) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state || state.bodyDone || !chunk) return;
    state.scanner.push(chunk);
    if (typeof chunk === "string") {
      state.hash.update(chunk, "utf8");
      state.byteLen += Buffer.byteLength(chunk, "utf8");
    } else if (ArrayBuffer.isView(chunk)) {
      state.hash.update(chunk);
      state.byteLen += chunk.byteLength;
    } else if (chunk instanceof ArrayBuffer) {
      const view = new Uint8Array(chunk);
      state.hash.update(view);
      state.byteLen += view.byteLength;
    }
  });

  listen("request:bodySent", ({ request }) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state || state.bodyDone) return;
    state.bodyDone = true;
    state.fields = state.scanner.finish();
    state.wireHash = state.hash.digest("hex");
    bindUndiciState(state);
    if (state.statusCode !== undefined) {
      evaluateUndiciState(state);
    }
  });

  listen("request:headers", ({ request, response }) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state) return;
    const statusCode = response?.statusCode;
    // Ignore interim 1xx responses (e.g. 100 Continue, 103 Early Hints) so the
    // final HTTP status on the same request is always evaluated.
    if (isInterimHttpStatus(statusCode)) return;
    state.statusCode = statusCode;
    state.shouldRetryHeader = readRawResponseHeader(
      response?.headers,
      "x-should-retry",
    );
    if (state.bodyDone) {
      evaluateUndiciState(state);
    }
  });

  const finishRequest = (request, isError) => {
    const state = sharedUndiciTrackedRequests.get(request);
    if (!state) return;
    if (!state.bodyDone) {
      state.bodyDone = true;
      state.fields = state.scanner.finish();
      state.wireHash = state.hash.digest("hex");
      bindUndiciState(state);
    }
    if (state.statusCode !== undefined) {
      evaluateUndiciState(state);
    }
    finalizeUndiciState(state, isError);
    sharedUndiciTrackedRequests.delete(request);
    sharedUndiciInFlightCount = Math.max(0, sharedUndiciInFlightCount - 1);
    maybeUnsubscribeSharedUndici();
  };

  listen("request:trailers", ({ request }) => finishRequest(request, false));
  listen("request:error", ({ request }) => finishRequest(request, true));
}

function registerOriginTracker(origin, ref, tracker, unregisterToken) {
  let set = sharedUndiciTrackersByOrigin.get(origin);
  if (!set) {
    set = new Set();
    sharedUndiciTrackersByOrigin.set(origin, set);
  }
  if (!set.has(ref)) {
    set.add(ref);
    sharedUndiciRegistry?.register(tracker, { origin, ref }, unregisterToken);
  }
  ensureSharedUndiciListeners();
}

function unregisterOriginTracker(origin, ref, unregisterToken) {
  const set = sharedUndiciTrackersByOrigin.get(origin);
  if (set) {
    set.delete(ref);
    if (set.size === 0) sharedUndiciTrackersByOrigin.delete(origin);
  }
  if (unregisterToken) sharedUndiciRegistry?.unregister(unregisterToken);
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

  // Tier 1: Per-decision HTTP transport ownership via the shared undici hub
  // and async causal lineage tracker.
  const transportOriginTokens = new Map();
  const ownedAsyncSeqs = new Set();
  let asyncHookToken = null;
  const transportDecisions = [];
  const transportObservedOrigins = new Set();
  let preBodyTransportErrors = 0;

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

  const retireTransportDecisionAt = (idx) => {
    const retired = transportDecisions[idx];
    retired.settled = true;
    retired.awaitingRetry = false;
    retired.messageConsumed = true;
    transportDecisions.splice(idx, 1);
    retireAsyncDecisionSeq(retired.seq, ownedAsyncSeqs);
  };

  const pruneTransportDecisions = () => {
    let settledCount = 0;
    for (const d of transportDecisions) {
      if (d.settled) settledCount += 1;
    }
    while (settledCount > MAX_SETTLED_TRANSPORT_DECISIONS) {
      const idx = transportDecisions.findIndex((d) => d.settled);
      if (idx < 0) break;
      retireTransportDecisionAt(idx);
      settledCount -= 1;
    }
    while (transportDecisions.length > MAX_TRANSPORT_DECISIONS) {
      const idx = transportDecisions.findIndex(
        (d) => d.settled || d.inFlightAttempts === 0,
      );
      retireTransportDecisionAt(idx >= 0 ? idx : 0);
    }
  };

  const tracker = {
    collectBudgetFields(origin, normPath, outFields) {
      let matched = false;
      for (const decision of transportDecisions) {
        if (
          !decision.settled &&
          decision.origin === origin &&
          matchesTargetPath(normPath, decision.basePath)
        ) {
          outFields.add(decision.field);
          matched = true;
        }
      }
      return matched;
    },
    collectEligibleDecisions(origin, normPath, outList) {
      for (const decision of transportDecisions) {
        if (
          !decision.settled &&
          decision.origin === origin &&
          matchesTargetPath(normPath, decision.basePath)
        ) {
          outList.push(decision);
        }
      }
    },
    onDecisionClaimed(decision) {
      transportObservedOrigins.add(decision.origin);
      preBodyTransportErrors = 0;
      if (decision.anonEntry) {
        if (activeAssistantEntry === decision.anonEntry) {
          activeAssistantEntry = null;
        }
        removeAnon(decision.anonEntry);
        decision.anonEntry = null;
      }
      if (activeAssistantEntry?.modelKey === decision.modelKey) {
        activeAssistantEntry = null;
      }
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (pending[i].modelKey === decision.modelKey) pending.splice(i, 1);
      }
    },
    markUnsupported(modelKey) {
      if (modelKey) unsupportedModels.add(modelKey);
    },
    notePreBodyError(origin, normPath) {
      const hasUndispatched = transportDecisions.some(
        (d) =>
          !d.settled &&
          !d.dispatched &&
          d.origin === origin &&
          matchesTargetPath(normPath, d.basePath),
      );
      if (hasUndispatched) preBodyTransportErrors += 1;
    },
  };
  const trackerRef = new WeakRef(tracker);

  const ensureAsyncHookRegistered = () => {
    if (asyncHookToken) return;
    asyncHookToken = {};
    registerAsyncHookTracker(
      trackerRef,
      tracker,
      ownedAsyncSeqs,
      asyncHookToken,
    );
  };

  const ensureOriginRegistered = (origin) => {
    if (!origin || transportOriginTokens.has(origin)) return;
    const token = { origin };
    transportOriginTokens.set(origin, token);
    registerOriginTracker(origin, trackerRef, tracker, token);
  };

  const registerTransportDecision = (
    model,
    hint,
    payloadModel,
    payloadOut,
    injected,
  ) => {
    const parsedUrl = parseTargetBaseUrl(model?.baseUrl ?? model?.baseURL);
    if (!parsedUrl || !hint) return { origin: "", decision: null };
    if (unsupportedModels.has(hint.model)) {
      return { origin: parsedUrl.origin, decision: null };
    }
    const targetShape = {
      field: hint.field,
      value: reactionTokens,
      payloadModel,
    };
    const wireLooksInjected =
      injected || isInjectedWirePayload(payloadOut, targetShape);
    ensureAsyncHookRegistered();
    ensureOriginRegistered(parsedUrl.origin);
    const decision = {
      seq: ++sharedDecisionSeq,
      owner: tracker,
      origin: parsedUrl.origin,
      basePath: parsedUrl.basePath,
      modelKey: hint.model,
      payloadModel,
      field: hint.field,
      value: reactionTokens,
      injected,
      wireLooksInjected,
      observedWireHash: "",
      observedWireLen: -1,
      dispatched: false,
      inFlightAttempts: 0,
      awaitingRetry: false,
      settled: false,
      terminalError: false,
      messageConsumed: false,
      anonEntry: null,
    };
    transportDecisions.push(decision);
    markAsyncHookDecision(decision.seq, ownedAsyncSeqs);
    pruneTransportDecisions();
    return { origin: parsedUrl.origin, decision };
  };

  const consumeTransportDecisionOnMessageEnd = (modelKey, isError, msgSeq) => {
    // 0. Exact async causal ownership: retire/consume only the decision that
    //    produced this assistant message, never an unrelated live retry.
    if (msgSeq > 0) {
      const exactIdx = transportDecisions.findIndex((d) => d.seq === msgSeq);
      if (exactIdx >= 0) {
        const target = transportDecisions[exactIdx];
        if (target.settled || target.inFlightAttempts === 0 || isError) {
          retireTransportDecisionAt(exactIdx);
        }
      }
      return;
    }

    const matchesModel = (d) => !modelKey || d.modelKey === modelKey;
    // 1. Prefer an already-settled decision whose polarity matches this message
    //    so another request's completion never cancels an active retry chain.
    const settledIdx = transportDecisions.findIndex(
      (d) =>
        d.settled &&
        !d.messageConsumed &&
        d.terminalError === isError &&
        matchesModel(d),
    );
    if (settledIdx >= 0) {
      retireTransportDecisionAt(settledIdx);
      return;
    }
    if (!isError) return;
    // 2. Fallback when async lineage is unavailable: retire the oldest
    //    awaiting-retry decision on exhausted retries.
    const retryIdx = transportDecisions.findIndex(
      (d) =>
        !d.settled &&
        d.awaitingRetry &&
        d.inFlightAttempts === 0 &&
        matchesModel(d),
    );
    if (retryIdx >= 0) {
      retireTransportDecisionAt(retryIdx);
      return;
    }
    // 3. If a pre-body transport error occurred (e.g. ECONNREFUSED before any
    //    body bytes were sent), retire the oldest undispatched decision.
    if (preBodyTransportErrors > 0) {
      const undispatchedIdx = transportDecisions.findIndex(
        (d) =>
          !d.settled &&
          !d.dispatched &&
          d.inFlightAttempts === 0 &&
          matchesModel(d),
      );
      if (undispatchedIdx >= 0) {
        retireTransportDecisionAt(undispatchedIdx);
        preBodyTransportErrors = Math.max(0, preBodyTransportErrors - 1);
      }
    }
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
      for (const decision of transportDecisions) {
        decision.settled = true;
        decision.awaitingRetry = false;
        decision.anonEntry = null;
      }
      transportDecisions.length = 0;
      preBodyTransportErrors = 0;
      for (const [origin, token] of transportOriginTokens.entries()) {
        unregisterOriginTracker(origin, trackerRef, token);
      }
      transportOriginTokens.clear();
      transportObservedOrigins.clear();
      if (asyncHookToken) {
        unregisterAsyncHookTracker(trackerRef, ownedAsyncSeqs, asyncHookToken);
        asyncHookToken = null;
      } else {
        for (const seq of ownedAsyncSeqs) {
          retireAsyncDecisionSeq(seq);
        }
        ownedAsyncSeqs.clear();
      }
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
    const msgAsyncSeq = readCurrentAsyncDecisionSeq();
    consumeTransportDecisionOnMessageEnd(eventModelKey, isError, msgAsyncSeq);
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
      if (!unsupportedModels.has(budget.model)) {
        ensureAsyncHookRegistered();
      }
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

    const recordDecision = (
      injected,
      modelKey = ctxModelKey,
      payloadOut = event.payload,
    ) => {
      const { origin, decision } = hint
        ? registerTransportDecision(
            model,
            hint,
            payloadModel,
            payloadOut,
            injected,
          )
        : { origin: "", decision: null };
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
        return decision;
      }
      if (origin && transportObservedOrigins.has(origin)) return decision;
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
      const anonEntry = {
        modelKey,
        injected,
        isWarmup,
        identified: false,
        responseState: "pending",
        okMayBeInjected: false,
      };
      pending.push(anonEntry);
      if (decision) decision.anonEntry = anonEntry;
      return decision;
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
    const outPayload = {
      ...event.payload,
      [hint.field]: reactionTokens,
    };
    const decision = recordDecision(true, hint.model, outPayload);
    if (
      decision &&
      !Object.hasOwn(event.payload, "toJSON") &&
      typeof event.payload.toJSON !== "function"
    ) {
      attachSerializeToJson(outPayload, decision.seq);
    }
    return outPayload;
  });

  return true;
}
