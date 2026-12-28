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

const isUnsupportedBudgetStatus = (status) => status === 400 || status === 422;
const isDisabledString = (value) =>
  typeof value === "string" && DISABLED_THINKING_RE.test(value.trim());
const isDisabledSentinel = (value) =>
  value === false || isDisabledString(value);
const isStructuredFormatType = (value) =>
  typeof value === "string" && STRUCTURED_OUTPUT_RE.test(value.trim());

function isDisabledOrBudgetedControl(value) {
  if (isDisabledSentinel(value)) return true;
  return (
    isPlainRecord(value) &&
    (value.enabled === false ||
      isDisabledString(value.type) ||
      isDisabledString(value.effort) ||
      value.budget_tokens !== undefined ||
      value.max_tokens !== undefined ||
      value.budget !== undefined)
  );
}

function isWarmupRequest(payload, extractRequestMaxTokens) {
  if (typeof extractRequestMaxTokens === "function") {
    return extractRequestMaxTokens(payload) === 1;
  }
  return (
    positiveInt(payload.max_completion_tokens) === 1 ||
    positiveInt(payload.max_tokens) === 1
  );
}

// Single-read, getter-safe eligibility inspection: reads each inspected
// property at most once, never touches message/array getters, and never clones
// or mutates `payload`.
function shouldSkipBudgetInjection(payload, negotiatedField) {
  if (payload[negotiatedField] !== undefined) return true;
  for (const field of EXPLICIT_BUDGET_FIELDS) {
    if (field !== negotiatedField && payload[field] !== undefined) return true;
  }
  if (
    isDisabledOrBudgetedControl(payload.thinking) ||
    isDisabledOrBudgetedControl(payload.reasoning) ||
    isDisabledSentinel(payload.reasoning_effort) ||
    isDisabledSentinel(payload.enable_thinking)
  ) {
    return true;
  }
  const kwargs = payload.chat_template_kwargs;
  if (
    isPlainRecord(kwargs) &&
    (isDisabledSentinel(kwargs.enable_thinking) ||
      isDisabledSentinel(kwargs.thinking))
  ) {
    return true;
  }
  const responseFormat = payload.response_format;
  if (
    isPlainRecord(responseFormat) &&
    isStructuredFormatType(responseFormat.type)
  ) {
    return true;
  }
  const text = payload.text;
  const textFormat = isPlainRecord(text) ? text.format : undefined;
  return isPlainRecord(textFormat) && isStructuredFormatType(textFormat.type);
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
  return textBlocks.some((text) =>
    PLANNING_MARKERS.some((marker) => text.includes(marker)),
  );
}

/**
 * Single-session Pi turn extension for adaptive local thinking-budget gears.
 *
 * One Pi session executes single-flight assistant turns through `pi.on(...)`
 * lifecycle hooks; concurrent multi-session isolation is achieved by
 * registering one independent extension instance per Pi session.
 *
 * Leaves Turn 0, non-UI Runs, warmups, explicit-budget, thinking-disabled,
 * structured-output, and error/modal/bot-wall/state-reset planning turns
 * untouched (preserving configured reasoning_effort and never sending a budget
 * to cloud/BYOK providers), and shifts consecutive clean `ui_exec` reaction
 * turns to 96 thinking tokens. Auto-disables per `(provider, model)` on HTTP
 * 400 or HTTP 422 without mutating caller-supplied `opts` or `deps`.
 */
export function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
  const safeOpts = isPlainRecord(opts) ? opts : {};
  const safeDeps = isPlainRecord(deps) ? deps : {};
  const activeUiFeatures = safeOpts.activeUiFeatures ??
    safeDeps.activeUiFeatures ?? { think_gears: true };
  const enabled = safeOpts.enabled ?? activeUiFeatures?.think_gears;
  if (!enabled || typeof pi?.on !== "function") return false;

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
  let consecutiveCleanUiTurns = 0;
  let needsPlanning = true;
  let assistantStreaming = false;
  let pendingInjectedModelKey = "";
  const unsupportedModels = new Set();

  pi.on("agent_start", () => {
    consecutiveCleanUiTurns = 0;
    needsPlanning = true;
    assistantStreaming = false;
    pendingInjectedModelKey = "";
    return undefined;
  });

  pi.on("agent_end", () => {
    assistantStreaming = false;
    pendingInjectedModelKey = "";
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (
      event?.message?.role === "assistant" &&
      event.message.stopReason !== "error"
    ) {
      assistantStreaming = true;
      pendingInjectedModelKey = "";
    }
    return undefined;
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
    return undefined;
  });

  pi.on("message_end", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = false;
      if (
        pendingInjectedModelKey &&
        event.message.stopReason === "error" &&
        typeof event.message.errorMessage === "string" &&
        typeof safeDeps.extractStructuredFieldsFromText === "function"
      ) {
        const parsedState = { statusCode: undefined, tokens: new Set() };
        safeDeps.extractStructuredFieldsFromText(
          event.message.errorMessage,
          parsedState,
        );
        if (isUnsupportedBudgetStatus(parsedState.statusCode)) {
          unsupportedModels.add(pendingInjectedModelKey);
        }
      }
      pendingInjectedModelKey = "";
    }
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
    return undefined;
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (assistantStreaming || !isPlainRecord(event?.payload)) return undefined;
    if (isWarmupRequest(event.payload, safeDeps.extractRequestMaxTokens)) {
      return undefined;
    }
    pendingInjectedModelKey = "";
    const model = ctx?.model;
    if (!model?.reasoning) return undefined;
    const hint = budgetFor(model);
    if (!hint || unsupportedModels.has(hint.model)) return undefined;
    // Only inject the Kit option on UI reaction turns after a clean ui_exec
    // result; never inject on Turn 0, non-UI Runs, or error/modal recovery turns.
    if (needsPlanning || consecutiveCleanUiTurns < 1) return undefined;
    if (shouldSkipBudgetInjection(event.payload, hint.field)) return undefined;
    pendingInjectedModelKey = hint.model;
    return {
      ...event.payload,
      [hint.field]: reactionTokens,
    };
  });

  return true;
}
