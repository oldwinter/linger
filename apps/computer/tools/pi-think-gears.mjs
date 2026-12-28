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

const REASONING_BUDGET_FIELDS = [
  "reasoning_budget",
  "reasoning_budget_tokens",
  "thinking_budget",
  "thinking_budget_tokens",
];

function isRejectedBudgetStatus(status) {
  return status === 400 || status === 422;
}

function hasExistingReasoningBudget(payload, negotiatedField) {
  if (negotiatedField in payload && payload[negotiatedField] !== undefined) {
    return true;
  }
  for (const field of REASONING_BUDGET_FIELDS) {
    if (field in payload && payload[field] !== undefined) {
      return true;
    }
  }
  return false;
}

function isThinkingDisabledInPayload(payload) {
  if (typeof payload.reasoning_effort === "string") {
    const effort = payload.reasoning_effort.trim().toLowerCase();
    if (effort === "none" || effort === "off") {
      return true;
    }
  }
  if (payload.enable_thinking === false) {
    return true;
  }
  if (
    isPlainRecord(payload.chat_template_kwargs) &&
    payload.chat_template_kwargs.enable_thinking === false
  ) {
    return true;
  }
  if (isPlainRecord(payload.thinking)) {
    const type =
      typeof payload.thinking.type === "string"
        ? payload.thinking.type.trim().toLowerCase()
        : "";
    if (type === "disabled" || payload.thinking.budget_tokens === 0) {
      return true;
    }
  }
  return false;
}

function isStructuredJsonSchemaPayload(payload) {
  return (
    isPlainRecord(payload.response_format) &&
    payload.response_format.type === "json_schema"
  );
}

function uiResultNeedsPlanningGear(event) {
  if (!event || !isUiExecToolName(event.toolName)) {
    return true;
  }
  if (event.isError) {
    return true;
  }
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
  for (const text of textBlocks) {
    if (
      text.includes("### Modal state") ||
      text.includes("COMPUTER_BOT_WALL") ||
      text.includes('"pending_dialog":true') ||
      text.includes("AXSheet")
    ) {
      return true;
    }
  }
  return false;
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
  if (!enabled || typeof pi?.on !== "function") {
    return false;
  }
  const reactionTokens =
    positiveInt(opts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
  const budget = opts.budget ?? deps.budget;
  if (
    typeof budget?.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,40}_budget(_tokens)?$/.test(budget.field) ||
    typeof budget.model !== "string" ||
    typeof deps.bindManagedOption !== "function"
  )
    return false;

  const budgetFor = deps.bindManagedOption(budget, budget.model);
  let consecutiveCleanUiTurns = 0;
  let needsPlanning = true;
  let assistantStreaming = false;
  let lastInjectedModelKey = "";
  const unsupportedModels = new Set();

  pi.on("agent_start", () => {
    consecutiveCleanUiTurns = 0;
    needsPlanning = true;
    assistantStreaming = false;
    lastInjectedModelKey = "";
    return undefined;
  });

  pi.on("agent_end", () => {
    assistantStreaming = false;
    lastInjectedModelKey = "";
    return undefined;
  });

  pi.on("agent_settled", () => {
    assistantStreaming = false;
    lastInjectedModelKey = "";
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = true;
    }
    return undefined;
  });

  pi.on("after_provider_response", (event) => {
    if (lastInjectedModelKey && isRejectedBudgetStatus(event?.status)) {
      unsupportedModels.add(lastInjectedModelKey);
      lastInjectedModelKey = "";
    }
    return undefined;
  });

  pi.on("message_end", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = false;
      if (
        lastInjectedModelKey &&
        event.message.stopReason === "error" &&
        typeof event.message.errorMessage === "string" &&
        typeof deps.extractStructuredFieldsFromText === "function"
      ) {
        const parsedState = { statusCode: undefined, tokens: new Set() };
        deps.extractStructuredFieldsFromText(
          event.message.errorMessage,
          parsedState,
        );
        if (isRejectedBudgetStatus(parsedState.statusCode)) {
          unsupportedModels.add(lastInjectedModelKey);
        }
      }
      lastInjectedModelKey = "";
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
    if (assistantStreaming) {
      return undefined;
    }
    // Always clear any prior injection attribution before deciding on this
    // request so an unrelated HTTP 400/422 on a non-injected turn can never
    // permanently disable the model.
    lastInjectedModelKey = "";
    if (!isPlainRecord(event?.payload)) {
      return undefined;
    }
    if (
      typeof deps.extractRequestMaxTokens === "function" &&
      deps.extractRequestMaxTokens(event.payload) === 1
    ) {
      return undefined;
    }
    const model = ctx?.model;
    if (!model?.reasoning) {
      return undefined;
    }
    const hint = budgetFor(model);
    if (!hint || unsupportedModels.has(hint.model)) {
      return undefined;
    }
    if (
      hasExistingReasoningBudget(event.payload, hint.field) ||
      isThinkingDisabledInPayload(event.payload) ||
      isStructuredJsonSchemaPayload(event.payload)
    ) {
      return undefined;
    }
    // Only inject the Kit option on UI reaction turns after a clean ui_exec
    // result; never inject on Turn 0, non-UI Runs, or error/modal recovery turns.
    if (needsPlanning || consecutiveCleanUiTurns < 1) {
      return undefined;
    }
    lastInjectedModelKey = hint.model;
    return {
      ...event.payload,
      [hint.field]: reactionTokens,
    };
  });

  return true;
}
