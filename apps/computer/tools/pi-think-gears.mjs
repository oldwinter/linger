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
  "thinking_token_budget",
  "reasoning_token_budget",
];

const MAX_PENDING_PER_MODEL = 16;
const MAX_PENDING_TOTAL = 64;

function isRejectedBudgetStatus(status) {
  return status === 400 || status === 422;
}

function isDisabledThinkingToken(value) {
  if (value === false) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "none" ||
    normalized === "off" ||
    normalized === "disabled" ||
    normalized === "false"
  );
}

function isNonPositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value <= 0;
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
  if (
    isPlainRecord(payload.thinking) &&
    payload.thinking.budget_tokens !== undefined
  ) {
    return true;
  }
  if (
    isPlainRecord(payload.reasoning) &&
    (payload.reasoning.max_tokens !== undefined ||
      payload.reasoning.budget_tokens !== undefined)
  ) {
    return true;
  }
  return false;
}

function isThinkingDisabledInPayload(payload) {
  if (isDisabledThinkingToken(payload.reasoning_effort)) {
    return true;
  }
  if (payload.enable_thinking === false) {
    return true;
  }
  if (
    isPlainRecord(payload.chat_template_kwargs) &&
    (payload.chat_template_kwargs.enable_thinking === false ||
      payload.chat_template_kwargs.thinking === false)
  ) {
    return true;
  }
  if (isDisabledThinkingToken(payload.thinking)) {
    return true;
  }
  if (isPlainRecord(payload.thinking)) {
    if (
      payload.thinking.enabled === false ||
      isDisabledThinkingToken(payload.thinking.type) ||
      isDisabledThinkingToken(payload.thinking.effort) ||
      isNonPositiveFiniteNumber(payload.thinking.budget_tokens)
    ) {
      return true;
    }
  }
  if (isDisabledThinkingToken(payload.reasoning)) {
    return true;
  }
  if (isPlainRecord(payload.reasoning)) {
    if (
      payload.reasoning.enabled === false ||
      isDisabledThinkingToken(payload.reasoning.effort) ||
      isDisabledThinkingToken(payload.reasoning.type) ||
      isNonPositiveFiniteNumber(payload.reasoning.max_tokens) ||
      isNonPositiveFiniteNumber(payload.reasoning.budget_tokens)
    ) {
      return true;
    }
  }
  return false;
}

function isStructuredOutputFormat(format) {
  if (!isPlainRecord(format)) {
    return false;
  }
  const type =
    typeof format.type === "string" ? format.type.trim().toLowerCase() : "";
  return type === "json_schema" || type === "json_object";
}

function isStructuredOutputPayload(payload) {
  if (isStructuredOutputFormat(payload.response_format)) {
    return true;
  }
  if (
    isPlainRecord(payload.text) &&
    isStructuredOutputFormat(payload.text.format)
  ) {
    return true;
  }
  return false;
}

function resolveModelKey(model, event) {
  if (
    model &&
    typeof model.provider === "string" &&
    model.provider.trim() !== "" &&
    typeof model.id === "string" &&
    model.id.trim() !== ""
  ) {
    return `${model.provider.trim()}/${model.id.trim()}`;
  }
  const msg = event?.message;
  if (
    msg &&
    typeof msg.provider === "string" &&
    msg.provider.trim() !== "" &&
    typeof msg.model === "string" &&
    msg.model.trim() !== ""
  ) {
    return `${msg.provider.trim()}/${msg.model.trim()}`;
  }
  return "";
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
  let activeAssistantEntry = null;
  const pendingQueue = [];
  const pendingByModel = new Map();
  const unsupportedModels = new Set();

  const removePendingEntry = (entry) => {
    if (!entry) {
      return;
    }
    const globalIdx = pendingQueue.indexOf(entry);
    if (globalIdx >= 0) {
      pendingQueue.splice(globalIdx, 1);
    }
    if (entry.modelKey) {
      const modelQueue = pendingByModel.get(entry.modelKey);
      if (modelQueue) {
        const modelIdx = modelQueue.indexOf(entry);
        if (modelIdx >= 0) {
          modelQueue.splice(modelIdx, 1);
        }
        if (modelQueue.length === 0) {
          pendingByModel.delete(entry.modelKey);
        }
      }
    }
  };

  const enqueuePending = (entry) => {
    if (entry.modelKey) {
      let modelQueue = pendingByModel.get(entry.modelKey);
      if (!modelQueue) {
        modelQueue = [];
        pendingByModel.set(entry.modelKey, modelQueue);
      }
      while (modelQueue.length >= MAX_PENDING_PER_MODEL) {
        removePendingEntry(modelQueue[0]);
      }
      modelQueue.push(entry);
    }
    while (pendingQueue.length >= MAX_PENDING_TOTAL) {
      removePendingEntry(pendingQueue[0]);
    }
    pendingQueue.push(entry);
  };

  const clearPending = () => {
    pendingQueue.length = 0;
    pendingByModel.clear();
    activeAssistantEntry = null;
  };

  const consumePendingForResponse = (
    event,
    ctx,
    { preferNonWarmup = false } = {},
  ) => {
    const reqId =
      typeof event?.requestId === "string" ? event.requestId.trim() : "";
    if (reqId) {
      const exact = pendingQueue.find((entry) => entry.requestId === reqId);
      if (exact) {
        removePendingEntry(exact);
        return exact;
      }
      if (pendingQueue.some((entry) => entry.requestId !== "")) {
        return null;
      }
    }
    if (event?.request && typeof event.request === "object") {
      const exact = pendingQueue.find(
        (entry) => entry.requestObj === event.request,
      );
      if (exact) {
        removePendingEntry(exact);
        return exact;
      }
    }
    if (event?.payload && typeof event.payload === "object") {
      const exact = pendingQueue.find(
        (entry) => entry.payloadObj === event.payload,
      );
      if (exact) {
        removePendingEntry(exact);
        return exact;
      }
    }
    const modelKey = resolveModelKey(ctx?.model, event);
    const source = modelKey ? pendingByModel.get(modelKey) : pendingQueue;
    if (!source || source.length === 0) {
      return null;
    }
    const entry = preferNonWarmup
      ? source.find((item) => !item.isWarmup)
      : source[0];
    if (!entry) {
      return null;
    }
    removePendingEntry(entry);
    return entry;
  };

  pi.on("agent_start", () => {
    consecutiveCleanUiTurns = 0;
    needsPlanning = true;
    assistantStreaming = false;
    clearPending();
    return undefined;
  });

  pi.on("agent_end", () => {
    assistantStreaming = false;
    clearPending();
    return undefined;
  });

  pi.on("agent_settled", () => {
    assistantStreaming = false;
    clearPending();
    return undefined;
  });

  pi.on("message_start", (event, ctx) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = true;
      activeAssistantEntry = consumePendingForResponse(event, ctx, {
        preferNonWarmup: true,
      });
    }
    return undefined;
  });

  pi.on("after_provider_response", (event, ctx) => {
    const entry = consumePendingForResponse(event, ctx);
    if (
      entry?.injected &&
      entry.modelKey &&
      isRejectedBudgetStatus(event?.status)
    ) {
      unsupportedModels.add(entry.modelKey);
    }
    return undefined;
  });

  pi.on("message_end", (event, ctx) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = false;
      const entry =
        activeAssistantEntry ??
        consumePendingForResponse(event, ctx, { preferNonWarmup: true });
      activeAssistantEntry = null;
      if (
        entry?.injected &&
        entry.modelKey &&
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
          unsupportedModels.add(entry.modelKey);
        }
      }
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
    if (!assistantStreaming) {
      clearPending();
    }
    return undefined;
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!isPlainRecord(event?.payload)) {
      return undefined;
    }
    const requestId =
      typeof event.requestId === "string" ? event.requestId.trim() : "";
    const requestObj =
      event.request && typeof event.request === "object" ? event.request : null;
    const payloadObj = event.payload;
    const isWarmup =
      typeof deps.extractRequestMaxTokens === "function" &&
      deps.extractRequestMaxTokens(event.payload) === 1;
    const ctxModelKey = resolveModelKey(ctx?.model, event);
    const recordDecision = (injected, modelKey = ctxModelKey, field = "") => {
      enqueuePending({
        modelKey,
        injected,
        field,
        isWarmup,
        requestId,
        requestObj,
        payloadObj,
      });
    };

    if (assistantStreaming || isWarmup) {
      recordDecision(false);
      return undefined;
    }
    const model = ctx?.model;
    if (!model?.reasoning) {
      recordDecision(false);
      return undefined;
    }
    const hint = budgetFor(model);
    if (!hint || unsupportedModels.has(hint.model)) {
      recordDecision(false, hint?.model || ctxModelKey);
      return undefined;
    }
    if (
      hasExistingReasoningBudget(event.payload, hint.field) ||
      isThinkingDisabledInPayload(event.payload) ||
      isStructuredOutputPayload(event.payload)
    ) {
      recordDecision(false, hint.model);
      return undefined;
    }
    // Only inject the Kit option on UI reaction turns after a clean ui_exec
    // result; never inject on Turn 0, non-UI Runs, or error/modal recovery turns.
    if (needsPlanning || consecutiveCleanUiTurns < 1) {
      recordDecision(false, hint.model);
      return undefined;
    }
    recordDecision(true, hint.model, hint.field);
    return {
      ...event.payload,
      [hint.field]: reactionTokens,
    };
  });

  return true;
}
