// Adaptive thinking-budget gears for local inference backends during active UI
// loops (staged alongside extensions/pi-mcp.mjs).

import {
  estimateContentCharsAndImages,
  extractUiExecObservationMeta,
  isPlainRecord,
  isUiExecToolName,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

export const THINKING_GEAR_REACTION_TOKENS = 96;

const EXPLICIT_BUDGET_FIELDS = [
  "reasoning_budget",
  "reasoning_budget_tokens",
  "thinking_budget",
  "thinking_budget_tokens",
  "thinking_token_budget",
  "reasoning_token_budget",
];

const PLANNING_MARKERS = [
  "### Modal state",
  "COMPUTER_BOT_WALL",
  '"pending_dialog":true',
  "AXSheet",
];

const DISABLED_THINKING_RE = /^(?:none|off|disabled)$/iu;
const STRUCTURED_OUTPUT_RE = /^(?:json_schema|json_object)$/iu;
const LEADING_HTTP_STATUS_RE =
  /^\s*(?:HTTP(?:\/\d(?:\.\d)?)?[\s:]+|status(?:[\s_]+code|Code)?(?:\s*[:=]\s*|\s+))?([1-5]\d{2})(?=$|[\s:"'({[])/iu;
const isEnumerable = Object.prototype.propertyIsEnumerable;

const isUnsupportedBudgetStatus = (status) => status === 400 || status === 422;
const isDisabledString = (value) =>
  typeof value === "string" && DISABLED_THINKING_RE.test(value.trim());
const isDisabledSentinel = (value) =>
  value === false || isDisabledString(value);
const isStructuredFormatType = (value) =>
  typeof value === "string" && STRUCTURED_OUTPUT_RE.test(value.trim());

function isDisabledOrBudgetedControl(value) {
  return (
    isDisabledSentinel(value) ||
    (isPlainRecord(value) &&
      (value.enabled === false ||
        isDisabledString(value.type) ||
        isDisabledString(value.effort) ||
        value.budget_tokens !== undefined ||
        value.max_tokens !== undefined ||
        value.budget !== undefined))
  );
}

function createPayloadReader(payload) {
  const cached = Object.create(null);
  const read = (key) => {
    if (typeof key !== "string") return Reflect.get(payload, key, payload);
    if (Object.hasOwn(cached, key)) return cached[key];
    if (!(key in payload)) return undefined;
    const value = Reflect.get(payload, key, payload);
    cached[key] = value;
    return value;
  };
  const copyWith = (field, value) => {
    const next = {};
    for (const key of Object.keys(payload)) {
      Object.defineProperty(next, key, {
        value: Object.hasOwn(cached, key) ? cached[key] : payload[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    for (const sym of Object.getOwnPropertySymbols(payload)) {
      if (isEnumerable.call(payload, sym)) next[sym] = payload[sym];
    }
    next[field] = value;
    return next;
  };
  return { read, copyWith };
}

function isWarmupRequest(payload, read, extractRequestMaxTokens) {
  if (typeof extractRequestMaxTokens === "function") {
    const view = new Proxy(payload, { get: (_, prop) => read(prop) });
    return extractRequestMaxTokens(view) === 1;
  }
  return (
    positiveInt(read("max_completion_tokens")) === 1 ||
    positiveInt(read("max_tokens")) === 1
  );
}

// Single-read, getter-safe eligibility inspection: reads each inspected
// property at most once via `read`, never touches message/array getters, and
// never clones or mutates `payload`.
function shouldSkipBudgetInjection(read, negotiatedField) {
  if (read(negotiatedField) !== undefined) return true;
  for (const field of EXPLICIT_BUDGET_FIELDS) {
    if (field !== negotiatedField && read(field) !== undefined) return true;
  }
  if (
    isDisabledOrBudgetedControl(read("thinking")) ||
    isDisabledOrBudgetedControl(read("reasoning")) ||
    isDisabledSentinel(read("reasoning_effort")) ||
    isDisabledSentinel(read("enable_thinking"))
  ) {
    return true;
  }
  const kw = read("chat_template_kwargs");
  if (
    isPlainRecord(kw) &&
    (isDisabledSentinel(kw.enable_thinking) || isDisabledSentinel(kw.thinking))
  ) {
    return true;
  }
  const rf = read("response_format");
  if (isPlainRecord(rf) && isStructuredFormatType(rf.type)) return true;
  const text = read("text");
  const fmt = isPlainRecord(text) ? text.format : undefined;
  return isPlainRecord(fmt) && isStructuredFormatType(fmt.type);
}

function extractErrorStatusCode(errorMessage, extractStructured) {
  if (typeof errorMessage !== "string" || !errorMessage) return undefined;
  const match = LEADING_HTTP_STATUS_RE.exec(errorMessage);
  if (match) return Number(match[1]);
  if (typeof extractStructured === "function") {
    const state = { statusCode: undefined, tokens: new Set() };
    extractStructured(errorMessage, state);
    if (state.statusCode !== undefined) return state.statusCode;
  }
  return undefined;
}

function uiResultNeedsPlanningGear(event) {
  if (!event || !isUiExecToolName(event.toolName) || event.isError) return true;
  const m = extractUiExecObservationMeta(event);
  if (
    m.errorCode ||
    m.escalation ||
    m.hasUnknownActions ||
    m.stateReset ||
    m.noChangeStreak > 0 ||
    m.hadAdvisorGuidance
  ) {
    return true;
  }
  const { textBlocks } = estimateContentCharsAndImages(event.content);
  return textBlocks.some((t) => PLANNING_MARKERS.some((p) => t.includes(p)));
}

/**
 * Single-session Pi extension for adaptive local thinking-budget gears.
 * Leaves Turn 0, non-UI Runs, warmups, explicit-budget, thinking-disabled,
 * structured-output, and error/modal/bot-wall/state-reset planning turns
 * untouched, shifts consecutive clean `ui_exec` reaction turns to 96 tokens,
 * and auto-disables per `(provider, model)` on HTTP 400 or 422 without
 * mutating caller-supplied payloads, `opts`, or `deps`.
 */
export function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
  const safeOpts = isPlainRecord(opts) ? opts : {};
  const safeDeps = isPlainRecord(deps) ? deps : {};
  const activeUiFeatures = safeOpts.activeUiFeatures ??
    safeDeps.activeUiFeatures ?? { think_gears: true };
  if (!(safeOpts.enabled ?? activeUiFeatures?.think_gears)) return false;
  if (typeof pi?.on !== "function") return false;

  const reactionTokens =
    positiveInt(safeOpts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
  const budget = safeOpts.budget ?? safeDeps.budget;
  if (
    typeof budget?.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/.test(budget.field) ||
    typeof budget.model !== "string" ||
    typeof safeDeps.bindManagedOption !== "function"
  ) {
    return false;
  }

  const budgetFor = safeDeps.bindManagedOption(budget, budget.model);
  const { extractRequestMaxTokens, extractStructuredFieldsFromText } = safeDeps;
  let needsPlanning = true;
  let assistantStreaming = false;
  let pendingInjectedModelKey = "";
  let turnBlockedReaction = false;
  const unsupportedModels = new Set();

  const enterPlanning = (blockTurn = false) => {
    needsPlanning = true;
    if (blockTurn) turnBlockedReaction = true;
  };
  const resetSession = () => {
    needsPlanning = true;
    assistantStreaming = false;
    pendingInjectedModelKey = "";
    turnBlockedReaction = false;
  };

  pi.on("agent_start", resetSession);
  pi.on("agent_end", resetSession);

  pi.on("message_start", (event) => {
    const role = event?.message?.role;
    if (role === "assistant") {
      turnBlockedReaction = false;
      if (event.message.stopReason !== "error") {
        assistantStreaming = true;
        pendingInjectedModelKey = "";
      }
    } else if (role === "user") {
      enterPlanning(true);
    }
  });

  pi.on("after_provider_response", (event) => {
    if (
      pendingInjectedModelKey &&
      !assistantStreaming &&
      isUnsupportedBudgetStatus(event?.status)
    ) {
      unsupportedModels.add(pendingInjectedModelKey);
      pendingInjectedModelKey = "";
    }
  });

  pi.on("message_end", (event) => {
    const msg = event?.message;
    const role = msg?.role;
    if (role === "assistant") {
      assistantStreaming = false;
      const isError = msg.stopReason === "error";
      const status =
        pendingInjectedModelKey && isError
          ? extractErrorStatusCode(
              msg.errorMessage,
              extractStructuredFieldsFromText,
            )
          : undefined;
      if (isUnsupportedBudgetStatus(status)) {
        unsupportedModels.add(pendingInjectedModelKey);
      }
      pendingInjectedModelKey = "";
      if (isError || msg.stopReason === "aborted") {
        needsPlanning = true;
        turnBlockedReaction = false;
      }
    } else if (
      role === "user" ||
      (role === "toolResult" && uiResultNeedsPlanningGear(msg))
    ) {
      enterPlanning(true);
    }
  });

  pi.on("tool_result", (event) => {
    if (uiResultNeedsPlanningGear(event)) {
      enterPlanning(true);
    } else if (!turnBlockedReaction) {
      needsPlanning = false;
    }
  });

  pi.on("turn_end", (event) => {
    turnBlockedReaction = false;
    if (!Array.isArray(event?.toolResults)) return;
    if (
      event.toolResults.length === 0 ||
      event.toolResults.some(uiResultNeedsPlanningGear)
    ) {
      needsPlanning = true;
    }
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (assistantStreaming) return undefined;
    const payload = event?.payload;
    if (!isPlainRecord(payload)) {
      pendingInjectedModelKey = "";
      return undefined;
    }
    const reader = createPayloadReader(payload);
    const prevPending = pendingInjectedModelKey;
    pendingInjectedModelKey = "";
    if (isWarmupRequest(payload, reader.read, extractRequestMaxTokens)) {
      pendingInjectedModelKey = prevPending;
      return undefined;
    }
    turnBlockedReaction = false;
    const model = ctx?.model;
    if (!model?.reasoning) return undefined;
    const hint = budgetFor(model);
    if (!hint || unsupportedModels.has(hint.model) || needsPlanning) {
      return undefined;
    }
    if (shouldSkipBudgetInjection(reader.read, hint.field)) return undefined;
    const nextPayload = reader.copyWith(hint.field, reactionTokens);
    pendingInjectedModelKey = hint.model;
    return nextPayload;
  });

  return true;
}
