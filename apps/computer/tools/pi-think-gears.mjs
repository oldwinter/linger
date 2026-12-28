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
        anonWarmup: 0,
        anonNonWarmup: 0,
        identifiedWarmup: 0,
        identifiedNonWarmup: 0,
        speculativeWarmupOk: 0,
        speculativeNonWarmupOk: 0,
        settledNonWarmupOk: 0,
        minAnonWarmupSeq: Number.POSITIVE_INFINITY,
        minAnonNonWarmupSeq: Number.POSITIVE_INFINITY,
        minIdentifiedWarmupSeq: Number.POSITIVE_INFINITY,
        minIdentifiedNonWarmupSeq: Number.POSITIVE_INFINITY,
        minSpecWarmupSeq: Number.POSITIVE_INFINITY,
      };
      evictedNonInjectedByModel.set(key, state);
    }
    return state;
  };

  const cleanupEvictedState = (modelKey) => {
    const key = evictedKeyFor(modelKey);
    const state = evictedNonInjectedByModel.get(key);
    if (!state) {
      return;
    }
    if (state.anonWarmup === 0) {
      state.minAnonWarmupSeq = Number.POSITIVE_INFINITY;
    }
    if (state.anonNonWarmup === 0) {
      state.minAnonNonWarmupSeq = Number.POSITIVE_INFINITY;
    }
    if (state.identifiedWarmup === 0) {
      state.minIdentifiedWarmupSeq = Number.POSITIVE_INFINITY;
    }
    if (state.identifiedNonWarmup === 0) {
      state.minIdentifiedNonWarmupSeq = Number.POSITIVE_INFINITY;
    }
    if (state.speculativeWarmupOk === 0) {
      state.minSpecWarmupSeq = Number.POSITIVE_INFINITY;
    }
    if (
      state.anonWarmup === 0 &&
      state.anonNonWarmup === 0 &&
      state.identifiedWarmup === 0 &&
      state.identifiedNonWarmup === 0 &&
      state.speculativeWarmupOk === 0 &&
      state.speculativeNonWarmupOk === 0 &&
      state.settledNonWarmupOk === 0
    ) {
      evictedNonInjectedByModel.delete(key);
    }
  };

  const pickEvictedState = (modelKey, field, seqField = "") => {
    if (modelKey) {
      const exact = getEvictedState(modelKey, false);
      return exact && exact[field] > 0 ? { key: modelKey, state: exact } : null;
    }
    let oldestKey = "";
    let oldestState = null;
    for (const [key, state] of evictedNonInjectedByModel.entries()) {
      if (state[field] > 0) {
        const seq = seqField ? state[seqField] : 0;
        const oldestSeq =
          oldestState && seqField ? oldestState[seqField] : Infinity;
        if (!oldestState || seq < oldestSeq) {
          oldestKey = key;
          oldestState = state;
        }
      }
    }
    return oldestState ? { key: oldestKey, state: oldestState } : null;
  };

  const pickOldestEvictedPair = (
    modelKey,
    fieldA,
    seqFieldA,
    fieldB,
    seqFieldB,
  ) => {
    const candA = pickEvictedState(modelKey, fieldA, seqFieldA);
    const candB = pickEvictedState(modelKey, fieldB, seqFieldB);
    if (!candA && !candB) {
      return null;
    }
    if (candA && !candB) {
      return {
        target: candA,
        field: fieldA,
        seqField: seqFieldA,
        isWarmup: true,
      };
    }
    if (!candA && candB) {
      return {
        target: candB,
        field: fieldB,
        seqField: seqFieldB,
        isWarmup: false,
      };
    }
    if (candA.state[seqFieldA] <= candB.state[seqFieldB]) {
      return {
        target: candA,
        field: fieldA,
        seqField: seqFieldA,
        isWarmup: true,
      };
    }
    return {
      target: candB,
      field: fieldB,
      seqField: seqFieldB,
      isWarmup: false,
    };
  };

  const hasEvictedIdentified = (modelKey) =>
    Boolean(
      pickOldestEvictedPair(
        modelKey,
        "identifiedWarmup",
        "minIdentifiedWarmupSeq",
        "identifiedNonWarmup",
        "minIdentifiedNonWarmupSeq",
      ),
    );

  const consumeEvictedIdentified = (modelKey) => {
    const picked = pickOldestEvictedPair(
      modelKey,
      "identifiedWarmup",
      "minIdentifiedWarmupSeq",
      "identifiedNonWarmup",
      "minIdentifiedNonWarmupSeq",
    );
    if (!picked) {
      return false;
    }
    picked.target.state[picked.field] -= 1;
    cleanupEvictedState(picked.target.key);
    return true;
  };

  const isModelBlocked = (modelKey) => {
    if (!modelKey) {
      return false;
    }
    if (unsupportedModels.has(modelKey)) {
      return true;
    }
    if (
      activeAssistantEntry &&
      activeAssistantEntry.injected &&
      activeAssistantEntry.modelKey === modelKey &&
      activeAssistantEntry.responseState === "tentative_rejected"
    ) {
      return true;
    }
    const modelQueue = pendingByModel.get(modelKey);
    return Boolean(
      modelQueue?.some(
        (entry) =>
          entry.injected && entry.responseState === "tentative_rejected",
      ),
    );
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
    // Prefer evicting an already-settled entry that cannot affect future
    // attribution, then a non-injected entry, so live injected requests keep
    // their exact attribution slot whenever possible.
    const candidate =
      queue.find(
        (item) =>
          item.responseState !== "pending" &&
          item.responseState !== "tentative_rejected" &&
          !item.okMayBeInjected,
      ) ??
      queue.find((item) => !item.injected) ??
      queue[0];
    if (!candidate) {
      return;
    }
    removePendingEntry(candidate);
    if (
      candidate.injected &&
      candidate.responseState === "tentative_rejected" &&
      candidate.modelKey
    ) {
      unsupportedModels.add(candidate.modelKey);
      return;
    }
    if (!candidate.injected && candidate.responseState === "pending") {
      const state = getEvictedState(candidate.modelKey, true);
      if (candidate.requestId !== "") {
        if (candidate.isWarmup) {
          state.identifiedWarmup += 1;
          if (candidate.seq < state.minIdentifiedWarmupSeq) {
            state.minIdentifiedWarmupSeq = candidate.seq;
          }
        } else {
          state.identifiedNonWarmup += 1;
          if (candidate.seq < state.minIdentifiedNonWarmupSeq) {
            state.minIdentifiedNonWarmupSeq = candidate.seq;
          }
        }
      } else if (candidate.isWarmup) {
        state.anonWarmup += 1;
        if (candidate.seq < state.minAnonWarmupSeq) {
          state.minAnonWarmupSeq = candidate.seq;
        }
      } else {
        state.anonNonWarmup += 1;
        if (candidate.seq < state.minAnonNonWarmupSeq) {
          state.minAnonNonWarmupSeq = candidate.seq;
        }
      }
    } else if (
      !candidate.injected &&
      candidate.responseState === "ok" &&
      candidate.okMayBeInjected
    ) {
      const state = getEvictedState(candidate.modelKey, true);
      if (candidate.isWarmup) {
        state.speculativeWarmupOk += 1;
        if (candidate.seq < state.minSpecWarmupSeq) {
          state.minSpecWarmupSeq = candidate.seq;
        }
      } else {
        state.speculativeNonWarmupOk += 1;
        state.settledNonWarmupOk += 1;
      }
    } else if (
      !candidate.injected &&
      !candidate.isWarmup &&
      candidate.responseState === "ok"
    ) {
      const state = getEvictedState(candidate.modelKey, true);
      state.settledNonWarmupOk += 1;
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
    if (
      activeAssistantEntry?.injected &&
      activeAssistantEntry.responseState === "tentative_rejected" &&
      activeAssistantEntry.modelKey
    ) {
      unsupportedModels.add(activeAssistantEntry.modelKey);
    }
    activeAssistantEntry = null;
    if (!preserveWarmups) {
      for (const entry of pendingQueue) {
        if (
          entry.injected &&
          entry.responseState === "tentative_rejected" &&
          entry.modelKey
        ) {
          unsupportedModels.add(entry.modelKey);
        }
      }
      pendingQueue.length = 0;
      pendingByModel.clear();
      evictedNonInjectedByModel.clear();
      return;
    }
    for (const entry of [...pendingQueue]) {
      if (
        entry.injected &&
        entry.responseState === "tentative_rejected" &&
        entry.modelKey
      ) {
        unsupportedModels.add(entry.modelKey);
      }
      if (!entry.isWarmup || entry.responseState !== "pending") {
        removePendingEntry(entry);
      }
    }
    for (const [key, state] of [...evictedNonInjectedByModel.entries()]) {
      state.anonNonWarmup = 0;
      state.identifiedNonWarmup = 0;
      state.speculativeWarmupOk = 0;
      state.speculativeNonWarmupOk = 0;
      state.settledNonWarmupOk = 0;
      cleanupEvictedState(key);
    }
  };

  const findExactPending = (event, modelKey) => {
    const reqId =
      typeof event?.requestId === "string" ? event.requestId.trim() : "";
    if (reqId) {
      const exact = pendingQueue.find((entry) => entry.requestId === reqId);
      if (exact) {
        return { matched: true, entry: exact, hasRequestId: true };
      }
      if (
        hasEvictedIdentified(modelKey) ||
        pendingQueue.some((entry) => entry.requestId !== "")
      ) {
        return { matched: true, entry: null, hasRequestId: true };
      }
    }
    if (event?.request && typeof event.request === "object") {
      const exact = pendingQueue.find(
        (entry) => entry.requestObj === event.request,
      );
      if (exact) {
        return { matched: true, entry: exact, hasRequestId: false };
      }
    }
    if (event?.payload && typeof event.payload === "object") {
      const exact = pendingQueue.find(
        (entry) => entry.payloadObj === event.payload,
      );
      if (exact) {
        return { matched: true, entry: exact, hasRequestId: false };
      }
    }
    return { matched: false, entry: null, hasRequestId: false };
  };

  const countUnresolvedInjected = (source, modelKey) => {
    let count = 0;
    for (const item of source) {
      if (
        item.injected &&
        (item.responseState === "pending" ||
          item.responseState === "tentative_rejected")
      ) {
        count += 1;
      }
    }
    if (
      activeAssistantEntry?.injected &&
      (!modelKey || activeAssistantEntry.modelKey === modelKey) &&
      (activeAssistantEntry.responseState === "pending" ||
        activeAssistantEntry.responseState === "tentative_rejected")
    ) {
      count += 1;
    }
    return count;
  };

  const countSpeculativeOk = (source, modelKey) => {
    let count = 0;
    for (const item of source) {
      if (
        !item.injected &&
        item.responseState === "ok" &&
        item.okMayBeInjected
      ) {
        count += 1;
      }
    }
    if (modelKey) {
      const evicted = getEvictedState(modelKey, false);
      if (evicted) {
        count += evicted.speculativeWarmupOk + evicted.speculativeNonWarmupOk;
      }
    } else {
      for (const state of evictedNonInjectedByModel.values()) {
        count += state.speculativeWarmupOk + state.speculativeNonWarmupOk;
      }
    }
    return count;
  };

  const reconcileSpeculativeOk = (modelKey) => {
    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;
    const unresolvedInjected = countUnresolvedInjected(source, modelKey);
    const specEntries = source.filter(
      (item) =>
        !item.injected && item.responseState === "ok" && item.okMayBeInjected,
    );
    let excess = countSpeculativeOk(source, modelKey) - unresolvedInjected;
    while (excess > 0) {
      const evictedWarmup = pickEvictedState(modelKey, "speculativeWarmupOk");
      if (evictedWarmup) {
        evictedWarmup.state.speculativeWarmupOk -= 1;
        cleanupEvictedState(evictedWarmup.key);
        excess -= 1;
        continue;
      }
      const evictedNonWarmup = pickEvictedState(
        modelKey,
        "speculativeNonWarmupOk",
      );
      if (evictedNonWarmup) {
        evictedNonWarmup.state.speculativeNonWarmupOk -= 1;
        cleanupEvictedState(evictedNonWarmup.key);
        excess -= 1;
        continue;
      }
      const settled = specEntries.shift();
      if (!settled) {
        break;
      }
      if (settled.isWarmup) {
        removePendingEntry(settled);
      } else {
        settled.okMayBeInjected = false;
      }
      excess -= 1;
    }
  };

  const restoreSpeculativeWarmupOk = (modelKey) => {
    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;
    const specWarmup = source.find(
      (item) =>
        !item.injected &&
        item.isWarmup &&
        item.responseState === "ok" &&
        item.okMayBeInjected,
    );
    if (specWarmup) {
      specWarmup.responseState = "pending";
      specWarmup.okMayBeInjected = false;
      return true;
    }
    const evictedTarget = pickEvictedState(modelKey, "speculativeWarmupOk");
    if (evictedTarget) {
      const restoredSeq = evictedTarget.state.minSpecWarmupSeq;
      evictedTarget.state.speculativeWarmupOk -= 1;
      evictedTarget.state.anonWarmup += 1;
      if (restoredSeq < evictedTarget.state.minAnonWarmupSeq) {
        evictedTarget.state.minAnonWarmupSeq = restoredSeq;
      }
      cleanupEvictedState(evictedTarget.key);
      return true;
    }
    return false;
  };

  const hasAmbiguousNonInjected = (source, modelKey) => {
    if (countSpeculativeOk(source, modelKey) > 0) {
      return true;
    }
    if (
      source.some((item) => !item.injected && item.responseState === "pending")
    ) {
      return true;
    }
    return Boolean(
      pickOldestEvictedPair(
        modelKey,
        "anonWarmup",
        "minAnonWarmupSeq",
        "anonNonWarmup",
        "minAnonNonWarmupSeq",
      ),
    );
  };

  const consumeNonInjectedForRefutedRejection = (modelKey) => {
    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;
    const specWarmup = source.find(
      (item) =>
        !item.injected &&
        item.isWarmup &&
        item.responseState === "ok" &&
        item.okMayBeInjected,
    );
    if (specWarmup) {
      removePendingEntry(specWarmup);
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const evictedSpecWarmup = pickEvictedState(modelKey, "speculativeWarmupOk");
    if (evictedSpecWarmup) {
      evictedSpecWarmup.state.speculativeWarmupOk -= 1;
      cleanupEvictedState(evictedSpecWarmup.key);
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const pendingWarmup = source.find(
      (item) =>
        !item.injected && item.isWarmup && item.responseState === "pending",
    );
    if (pendingWarmup) {
      removePendingEntry(pendingWarmup);
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const evictedAnonWarmup = pickEvictedState(
      modelKey,
      "anonWarmup",
      "minAnonWarmupSeq",
    );
    if (evictedAnonWarmup) {
      evictedAnonWarmup.state.anonWarmup -= 1;
      cleanupEvictedState(evictedAnonWarmup.key);
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const specNonWarmup = source.find(
      (item) =>
        !item.injected &&
        !item.isWarmup &&
        item.responseState === "ok" &&
        item.okMayBeInjected,
    );
    if (specNonWarmup) {
      specNonWarmup.okMayBeInjected = false;
      specNonWarmup.responseState = "rejected";
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const evictedSpecNonWarmup = pickEvictedState(
      modelKey,
      "speculativeNonWarmupOk",
    );
    if (evictedSpecNonWarmup) {
      evictedSpecNonWarmup.state.speculativeNonWarmupOk -= 1;
      cleanupEvictedState(evictedSpecNonWarmup.key);
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const pendingNonWarmup = source.find(
      (item) =>
        !item.injected && !item.isWarmup && item.responseState === "pending",
    );
    if (pendingNonWarmup) {
      pendingNonWarmup.responseState = "rejected";
      reconcileSpeculativeOk(modelKey);
      return;
    }
    const evictedAnonNonWarmup = pickEvictedState(
      modelKey,
      "anonNonWarmup",
      "minAnonNonWarmupSeq",
    );
    if (evictedAnonNonWarmup) {
      evictedAnonNonWarmup.state.anonNonWarmup -= 1;
      cleanupEvictedState(evictedAnonNonWarmup.key);
    }
    reconcileSpeculativeOk(modelKey);
  };

  const consumePendingForMessage = (event, ctx, { isError = false } = {}) => {
    const modelKey = resolveModelKey(ctx?.model, event);
    const exact = findExactPending(event, modelKey);
    if (exact.matched) {
      if (!exact.entry) {
        return null;
      }
      removePendingEntry(exact.entry);
      return exact.entry;
    }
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
        nonWarmups.find(
          (item) => item.responseState === "tentative_rejected",
        ) ??
        nonWarmups.find((item) => item.responseState === "rejected") ??
        nonWarmups.find((item) => item.responseState === "pending") ??
        nonWarmups[0];
    } else {
      entry = nonWarmups.find((item) => item.responseState === "ok");
      if (!entry) {
        const evictedSettled = pickEvictedState(modelKey, "settledNonWarmupOk");
        if (evictedSettled) {
          evictedSettled.state.settledNonWarmupOk -= 1;
          const wasSpeculative =
            evictedSettled.state.speculativeNonWarmupOk > 0;
          if (wasSpeculative) {
            evictedSettled.state.speculativeNonWarmupOk -= 1;
          }
          cleanupEvictedState(evictedSettled.key);
          return {
            seq: 0,
            modelKey:
              evictedSettled.key === "__global__" ? "" : evictedSettled.key,
            injected: false,
            field: "",
            isWarmup: false,
            requestId: "",
            requestObj: null,
            payloadObj: null,
            responseState: "ok",
            okMayBeInjected: wasSpeculative,
            evicted: true,
          };
        }
        entry =
          nonWarmups.find((item) => item.responseState === "pending") ??
          nonWarmups.find(
            (item) => item.responseState === "tentative_rejected",
          ) ??
          nonWarmups[0];
      }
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
      const isError = event.message.stopReason === "error";
      assistantStreaming = !isError;
      activeAssistantEntry = consumePendingForMessage(event, ctx, { isError });
    }
    return undefined;
  });

  pi.on("after_provider_response", (event, ctx) => {
    const rejected = isRejectedBudgetStatus(event?.status);
    const modelKey = resolveModelKey(ctx?.model, event);
    const exact = findExactPending(event, modelKey);
    if (exact.matched) {
      const entry = exact.entry;
      if (!entry) {
        if (exact.hasRequestId) {
          consumeEvictedIdentified(modelKey);
        }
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
        }
        reconcileSpeculativeOk(entry.modelKey);
      } else if (entry.isWarmup) {
        removePendingEntry(entry);
      } else {
        entry.responseState = "ok";
        if (entry.injected) {
          reconcileSpeculativeOk(entry.modelKey);
        }
      }
      return undefined;
    }

    const source = modelKey
      ? (pendingByModel.get(modelKey) ?? [])
      : pendingQueue;

    if (rejected) {
      const firstPending = source.find(
        (item) => item.responseState === "pending",
      );
      const firstPendingSeq = firstPending
        ? firstPending.seq
        : Number.POSITIVE_INFINITY;
      const oldestEvicted = pickOldestEvictedPair(
        modelKey,
        "anonWarmup",
        "minAnonWarmupSeq",
        "anonNonWarmup",
        "minAnonNonWarmupSeq",
      );
      if (
        oldestEvicted &&
        oldestEvicted.target.state[oldestEvicted.seqField] < firstPendingSeq
      ) {
        oldestEvicted.target.state[oldestEvicted.field] -= 1;
        cleanupEvictedState(oldestEvicted.target.key);
        return undefined;
      }
      if (!firstPending) {
        if (oldestEvicted) {
          oldestEvicted.target.state[oldestEvicted.field] -= 1;
          cleanupEvictedState(oldestEvicted.target.key);
        }
        return undefined;
      }
      if (!firstPending.injected) {
        if (firstPending.isWarmup) {
          removePendingEntry(firstPending);
        } else {
          firstPending.responseState = "rejected";
        }
        return undefined;
      }
      const scopeKey = modelKey || firstPending.modelKey;
      if (hasAmbiguousNonInjected(source, scopeKey)) {
        // Hold the rejection tentatively until either a successful assistant
        // message proves this injected call succeeded or the turn/run ends.
        firstPending.responseState = "tentative_rejected";
        return undefined;
      }
      if (firstPending.modelKey) {
        unsupportedModels.add(firstPending.modelKey);
      }
      firstPending.responseState = "rejected";
      reconcileSpeculativeOk(scopeKey);
      return undefined;
    }

    // Non-rejected anonymous response (e.g. HTTP 200): settle any pending
    // non-injected request uniformly before touching injected requests so an
    // overlapping warmup, thinking-disabled, explicit-budget, or structured
    // request never masks an injected request's later HTTP 422.
    const unresolvedInjected = countUnresolvedInjected(source, modelKey);
    const speculativeCount = countSpeculativeOk(source, modelKey);
    const canBeSpeculative = unresolvedInjected > speculativeCount;

    const oldestEvicted = pickOldestEvictedPair(
      modelKey,
      "anonWarmup",
      "minAnonWarmupSeq",
      "anonNonWarmup",
      "minAnonNonWarmupSeq",
    );
    if (oldestEvicted) {
      const evictedSeq = oldestEvicted.target.state[oldestEvicted.seqField];
      oldestEvicted.target.state[oldestEvicted.field] -= 1;
      if (!oldestEvicted.isWarmup) {
        oldestEvicted.target.state.settledNonWarmupOk += 1;
      }
      if (canBeSpeculative) {
        if (oldestEvicted.isWarmup) {
          oldestEvicted.target.state.speculativeWarmupOk += 1;
          if (evictedSeq < oldestEvicted.target.state.minSpecWarmupSeq) {
            oldestEvicted.target.state.minSpecWarmupSeq = evictedSeq;
          }
        } else {
          oldestEvicted.target.state.speculativeNonWarmupOk += 1;
        }
      }
      cleanupEvictedState(oldestEvicted.target.key);
      return undefined;
    }

    const pendingNonInjected = source.find(
      (item) => !item.injected && item.responseState === "pending",
    );
    if (pendingNonInjected) {
      if (pendingNonInjected.isWarmup) {
        if (canBeSpeculative) {
          pendingNonInjected.responseState = "ok";
          pendingNonInjected.okMayBeInjected = true;
        } else {
          removePendingEntry(pendingNonInjected);
        }
      } else {
        pendingNonInjected.responseState = "ok";
        pendingNonInjected.okMayBeInjected = canBeSpeculative;
      }
      return undefined;
    }

    const pendingInjected = source.find(
      (item) => item.injected && item.responseState === "pending",
    );
    if (pendingInjected) {
      pendingInjected.responseState = "ok";
      reconcileSpeculativeOk(modelKey || pendingInjected.modelKey);
    }
    return undefined;
  });

  pi.on("message_end", (event, ctx) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = false;
      const isError = event.message.stopReason === "error";
      let entry =
        activeAssistantEntry ??
        consumePendingForMessage(event, ctx, { isError });
      activeAssistantEntry = null;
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

      if (
        hasRejectedStatus &&
        entry &&
        !entry.injected &&
        entry.okMayBeInjected
      ) {
        const modelKey = resolveModelKey(ctx?.model, event) || entry.modelKey;
        const source = modelKey ? pendingByModel.get(modelKey) : pendingQueue;
        const pendingInjected = source?.find(
          (item) =>
            item.injected &&
            (item.responseState === "pending" ||
              item.responseState === "tentative_rejected"),
        );
        if (pendingInjected) {
          if (entry.evicted) {
            const state = getEvictedState(entry.modelKey, true);
            state.settledNonWarmupOk += 1;
            if (entry.okMayBeInjected) {
              state.speculativeNonWarmupOk += 1;
            }
          } else {
            enqueuePending(entry);
          }
          removePendingEntry(pendingInjected);
          entry = pendingInjected;
        }
      }

      if (!entry) {
        return undefined;
      }
      const scopeKey = resolveModelKey(ctx?.model, event) || entry.modelKey;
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
        reconcileSpeculativeOk(scopeKey);
      } else if (entry.injected) {
        if (entry.responseState === "tentative_rejected") {
          consumeNonInjectedForRefutedRejection(scopeKey);
        } else if (entry.responseState === "pending") {
          restoreSpeculativeWarmupOk(scopeKey);
          reconcileSpeculativeOk(scopeKey);
        } else {
          reconcileSpeculativeOk(scopeKey);
        }
      } else {
        reconcileSpeculativeOk(scopeKey);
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
        okMayBeInjected: false,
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
    if (!hint || isModelBlocked(hint.model)) {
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
