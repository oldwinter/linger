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
    (payload.thinking.budget_tokens !== undefined ||
      payload.thinking.max_tokens !== undefined ||
      payload.thinking.budget !== undefined)
  ) {
    return true;
  }
  if (
    isPlainRecord(payload.reasoning) &&
    (payload.reasoning.max_tokens !== undefined ||
      payload.reasoning.budget_tokens !== undefined ||
      payload.reasoning.budget !== undefined)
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
      isNonPositiveFiniteNumber(payload.thinking.budget_tokens) ||
      isNonPositiveFiniteNumber(payload.thinking.max_tokens) ||
      isNonPositiveFiniteNumber(payload.thinking.budget)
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
      isNonPositiveFiniteNumber(payload.reasoning.budget_tokens) ||
      isNonPositiveFiniteNumber(payload.reasoning.budget)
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
  let nextSeq = 0;
  const pendingQueue = [];
  const pendingByModel = new Map();
  // Tracks un-responded non-injected entries evicted due to capacity bounds so
  // a late 400/422 from an evicted warmup or skipped call cannot disable a
  // newer injected request on the same model.
  const evictedNonInjectedByModel = new Map();
  const unsupportedModels = new Set();

  const evictedKeyFor = (modelKey) => modelKey || "__global__";

  const getEvictedState = (modelKey, create = false) => {
    const key = evictedKeyFor(modelKey);
    let state = evictedNonInjectedByModel.get(key);
    if (!state && create) {
      state = {
        warmup: 0,
        nonWarmup: 0,
        speculativeWarmupOk: 0,
        minSeq: Number.POSITIVE_INFINITY,
      };
      evictedNonInjectedByModel.set(key, state);
    }
    return state;
  };

  const cleanupEvictedState = (modelKey) => {
    const key = evictedKeyFor(modelKey);
    const state = evictedNonInjectedByModel.get(key);
    if (
      state &&
      state.warmup === 0 &&
      state.nonWarmup === 0 &&
      state.speculativeWarmupOk === 0
    ) {
      evictedNonInjectedByModel.delete(key);
    }
  };

  const pickEvictedState = (modelKey, field) => {
    if (modelKey) {
      const exact = getEvictedState(modelKey, false);
      return exact && exact[field] > 0 ? { key: modelKey, state: exact } : null;
    }
    let oldestKey = "";
    let oldestState = null;
    for (const [key, state] of evictedNonInjectedByModel.entries()) {
      if (state[field] > 0) {
        if (!oldestState || state.minSeq < oldestState.minSeq) {
          oldestKey = key;
          oldestState = state;
        }
      }
    }
    return oldestState ? { key: oldestKey, state: oldestState } : null;
  };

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

  const evictOldestFrom = (queue) => {
    // Prefer evicting an entry that has already received an HTTP response, then
    // a non-injected entry (such as a warmup), so live injected requests keep
    // their exact attribution slot whenever possible.
    const candidate =
      queue.find(
        (item) =>
          item.responseState !== "pending" &&
          !(item.isWarmup && item.okMayBeMain),
      ) ??
      queue.find((item) => !item.injected) ??
      queue[0];
    if (!candidate) {
      return;
    }
    removePendingEntry(candidate);
    if (!candidate.injected && candidate.responseState === "pending") {
      const state = getEvictedState(candidate.modelKey, true);
      if (candidate.isWarmup) {
        state.warmup += 1;
      } else {
        state.nonWarmup += 1;
      }
      if (candidate.seq < state.minSeq) {
        state.minSeq = candidate.seq;
      }
    } else if (
      candidate.isWarmup &&
      candidate.responseState === "ok" &&
      candidate.okMayBeMain
    ) {
      const state = getEvictedState(candidate.modelKey, true);
      state.speculativeWarmupOk += 1;
      if (candidate.seq < state.minSeq) {
        state.minSeq = candidate.seq;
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
        evictOldestFrom(modelQueue);
      }
      modelQueue.push(entry);
    }
    while (pendingQueue.length >= MAX_PENDING_TOTAL) {
      evictOldestFrom(pendingQueue);
    }
    pendingQueue.push(entry);
  };

  const clearPending = ({ preserveWarmups = false } = {}) => {
    activeAssistantEntry = null;
    if (!preserveWarmups) {
      pendingQueue.length = 0;
      pendingByModel.clear();
      evictedNonInjectedByModel.clear();
      return;
    }
    for (const entry of [...pendingQueue]) {
      if (!entry.isWarmup || entry.responseState !== "pending") {
        removePendingEntry(entry);
      }
    }
    for (const [key, state] of [...evictedNonInjectedByModel.entries()]) {
      state.nonWarmup = 0;
      state.speculativeWarmupOk = 0;
      if (state.warmup === 0) {
        evictedNonInjectedByModel.delete(key);
      }
    }
  };

  const findExactPending = (event) => {
    const reqId =
      typeof event?.requestId === "string" ? event.requestId.trim() : "";
    if (reqId) {
      const exact = pendingQueue.find((entry) => entry.requestId === reqId);
      if (exact) {
        return { matched: true, entry: exact };
      }
      if (pendingQueue.some((entry) => entry.requestId !== "")) {
        return { matched: true, entry: null };
      }
    }
    if (event?.request && typeof event.request === "object") {
      const exact = pendingQueue.find(
        (entry) => entry.requestObj === event.request,
      );
      if (exact) {
        return { matched: true, entry: exact };
      }
    }
    if (event?.payload && typeof event.payload === "object") {
      const exact = pendingQueue.find(
        (entry) => entry.payloadObj === event.payload,
      );
      if (exact) {
        return { matched: true, entry: exact };
      }
    }
    return { matched: false, entry: null };
  };

  const countSpeculativeWarmupOk = (source, modelKey) => {
    let count = 0;
    for (const item of source) {
      if (item.isWarmup && item.responseState === "ok" && item.okMayBeMain) {
        count += 1;
      }
    }
    if (modelKey) {
      const evicted = getEvictedState(modelKey, false);
      if (evicted) {
        count += evicted.speculativeWarmupOk;
      }
    } else {
      for (const state of evictedNonInjectedByModel.values()) {
        count += state.speculativeWarmupOk;
      }
    }
    return count;
  };

  const reconcileSpeculativeWarmupOk = (modelKey) => {
    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;
    let pendingMains = 0;
    const specWarmups = [];
    for (const item of source) {
      if (!item.isWarmup && item.responseState === "pending") {
        pendingMains += 1;
      } else if (
        item.isWarmup &&
        item.responseState === "ok" &&
        item.okMayBeMain
      ) {
        specWarmups.push(item);
      }
    }
    let excess = countSpeculativeWarmupOk(source, modelKey) - pendingMains;
    while (excess > 0) {
      const evictedTarget = pickEvictedState(modelKey, "speculativeWarmupOk");
      if (evictedTarget) {
        evictedTarget.state.speculativeWarmupOk -= 1;
        cleanupEvictedState(evictedTarget.key);
        excess -= 1;
        continue;
      }
      const settled = specWarmups.shift();
      if (!settled) {
        break;
      }
      removePendingEntry(settled);
      excess -= 1;
    }
  };

  const restoreSpeculativeWarmupOk = (modelKey) => {
    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;
    const specWarmup = source.find(
      (item) =>
        item.isWarmup && item.responseState === "ok" && item.okMayBeMain,
    );
    if (specWarmup) {
      specWarmup.responseState = "pending";
      specWarmup.okMayBeMain = false;
      return true;
    }
    const evictedTarget = pickEvictedState(modelKey, "speculativeWarmupOk");
    if (evictedTarget) {
      evictedTarget.state.speculativeWarmupOk -= 1;
      evictedTarget.state.warmup += 1;
      return true;
    }
    return false;
  };

  const consumePendingForMessage = (event, ctx, { isError = false } = {}) => {
    const exact = findExactPending(event);
    if (exact.matched) {
      if (!exact.entry) {
        return null;
      }
      removePendingEntry(exact.entry);
      if (isError) {
        reconcileSpeculativeWarmupOk(exact.entry.modelKey);
      } else if (exact.entry.responseState === "pending") {
        restoreSpeculativeWarmupOk(exact.entry.modelKey);
      }
      return exact.entry;
    }
    const modelKey = resolveModelKey(ctx?.model, event);
    const source = modelKey ? pendingByModel.get(modelKey) : pendingQueue;
    if (!source || source.length === 0) {
      return null;
    }
    const nonWarmups = source.filter((item) => !item.isWarmup);
    if (nonWarmups.length === 0) {
      return null;
    }
    let entry;
    if (isError) {
      entry =
        nonWarmups.find((item) => item.responseState === "pending") ??
        nonWarmups.find((item) => item.responseState === "rejected") ??
        nonWarmups[0];
    } else {
      entry =
        nonWarmups.find((item) => item.responseState === "ok") ??
        nonWarmups.find((item) => item.responseState === "pending") ??
        nonWarmups[0];
    }
    removePendingEntry(entry);
    const scopeKey = modelKey || entry.modelKey;
    if (isError) {
      reconcileSpeculativeWarmupOk(scopeKey);
    } else if (entry.responseState === "pending") {
      restoreSpeculativeWarmupOk(scopeKey);
    }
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
      const isError = event.message.stopReason === "error";
      assistantStreaming = !isError;
      activeAssistantEntry = consumePendingForMessage(event, ctx, { isError });
    }
    return undefined;
  });

  pi.on("after_provider_response", (event, ctx) => {
    const rejected = isRejectedBudgetStatus(event?.status);
    const exact = findExactPending(event);
    if (exact.matched) {
      const entry = exact.entry;
      if (!entry) {
        return undefined;
      }
      if (rejected) {
        if (entry.injected && entry.modelKey) {
          unsupportedModels.add(entry.modelKey);
        }
        if (entry.isWarmup) {
          removePendingEntry(entry);
        } else {
          entry.responseState = "rejected";
          reconcileSpeculativeWarmupOk(entry.modelKey);
        }
      } else if (entry.isWarmup) {
        removePendingEntry(entry);
      } else {
        entry.responseState = "ok";
      }
      return undefined;
    }

    const modelKey = resolveModelKey(ctx?.model, event);
    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;

    if (rejected) {
      const evictedWarmup = pickEvictedState(modelKey, "warmup");
      const evictedNonWarmup = pickEvictedState(modelKey, "nonWarmup");
      const firstPending = source.find(
        (item) => item.responseState === "pending",
      );
      const firstPendingSeq = firstPending
        ? firstPending.seq
        : Number.POSITIVE_INFINITY;
      let chosenEvicted = null;
      let chosenField = "";
      if (evictedWarmup && evictedWarmup.state.minSeq < firstPendingSeq) {
        chosenEvicted = evictedWarmup;
        chosenField = "warmup";
      }
      if (
        evictedNonWarmup &&
        evictedNonWarmup.state.minSeq < firstPendingSeq &&
        (!chosenEvicted ||
          evictedNonWarmup.state.minSeq < chosenEvicted.state.minSeq)
      ) {
        chosenEvicted = evictedNonWarmup;
        chosenField = "nonWarmup";
      }
      if (chosenEvicted) {
        chosenEvicted.state[chosenField] -= 1;
        cleanupEvictedState(chosenEvicted.key);
        return undefined;
      }
      if (!firstPending) {
        return undefined;
      }
      if (firstPending.injected && firstPending.modelKey) {
        unsupportedModels.add(firstPending.modelKey);
      }
      if (firstPending.isWarmup) {
        removePendingEntry(firstPending);
      } else {
        firstPending.responseState = "rejected";
        reconcileSpeculativeWarmupOk(modelKey || firstPending.modelKey);
      }
      return undefined;
    }

    // Non-rejected response (e.g. HTTP 200): settle warmups without discarding
    // in-flight injected requests, and retain non-warmup entries in "ok" state
    // until message_start/message_end claims them so 200 + message_start never
    // double-consumes a second pending request.
    let pendingMains = 0;
    for (const item of source) {
      if (!item.isWarmup && item.responseState === "pending") {
        pendingMains += 1;
      }
    }
    const speculativeCount = countSpeculativeWarmupOk(source, modelKey);

    const evictedWarmup = pickEvictedState(modelKey, "warmup");
    if (evictedWarmup) {
      evictedWarmup.state.warmup -= 1;
      if (pendingMains > speculativeCount) {
        evictedWarmup.state.speculativeWarmupOk += 1;
      }
      cleanupEvictedState(evictedWarmup.key);
      return undefined;
    }

    const pendingWarmup = source.find(
      (item) => item.isWarmup && item.responseState === "pending",
    );
    if (pendingWarmup) {
      if (pendingMains > speculativeCount) {
        pendingWarmup.responseState = "ok";
        pendingWarmup.okMayBeMain = true;
      } else {
        removePendingEntry(pendingWarmup);
      }
      return undefined;
    }

    const evictedNonWarmup = pickEvictedState(modelKey, "nonWarmup");
    if (evictedNonWarmup) {
      evictedNonWarmup.state.nonWarmup -= 1;
      cleanupEvictedState(evictedNonWarmup.key);
      return undefined;
    }

    const pendingMain = source.find(
      (item) => !item.isWarmup && item.responseState === "pending",
    );
    if (pendingMain) {
      pendingMain.responseState = "ok";
    }
    return undefined;
  });

  pi.on("message_end", (event, ctx) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = false;
      const isError = event.message.stopReason === "error";
      const entry =
        activeAssistantEntry ??
        consumePendingForMessage(event, ctx, { isError });
      activeAssistantEntry = null;
      if (
        entry?.injected &&
        entry.modelKey &&
        isError &&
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
      clearPending({ preserveWarmups: true });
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
      nextSeq += 1;
      enqueuePending({
        seq: nextSeq,
        modelKey,
        injected,
        field,
        isWarmup,
        requestId,
        requestObj,
        payloadObj,
        responseState: "pending",
        okMayBeMain: false,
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
