// OpenEvolve Track A seed program: 1:1 contract mirror of LingerX's Pi edge
// context compaction (apps/computer/tools/pi-ui-compaction.mjs) and adaptive
// thinking-budget gear router (apps/computer/tools/pi-think-gears.mjs).
//
// Helper dependencies from apps/computer/tools/pi-ui-obs-meta.mjs are injected
// by eval_runner.mjs so candidate snapshots run identically from any temp path.
//
// Injected obsMeta API shapes (from apps/computer/tools/pi-ui-obs-meta.mjs):
// - estimateContentCharsAndImages(content) -> { charLen: number, imageCount: number, textBlocks: string[] }
// - extractUiExecObservationMeta(msg) -> {
//     charLen, imageCount, approxTokens, isError, summaryParsed, errorCode,
//     escalation, receipts: string[] (e.g. "browser.click:confirmed"),
//     hadGuide, generation, stateReset, currentGeneration, hasUnknownActions,
//     stateLedger, appHint
//   }
// - buildUiObservationMaskStub(entry) -> string

export const SEED_CONTRACT_VERSION = 1;
export const THINKING_GEAR_REACTION_TOKENS = 96;

export function createPiCompactionStrategy(obsMeta) {
  const {
    buildUiObservationMaskStub,
    extractUiExecObservationMeta,
    isPlainRecord,
    isUiExecToolName,
    nonNegativeSafeInt,
  } = obsMeta;

  function extractMessageText(content) {
    if (typeof content === "string") {
      return content.trim();
    }
    if (Array.isArray(content)) {
      return content
        .filter(
          (part) => part?.type === "text" && typeof part.text === "string",
        )
        .map((part) => part.text.trim())
        .filter(Boolean)
        .join(" ");
    }
    return "";
  }

  function serializeCompactionFileOps(fileOps) {
    if (!isPlainRecord(fileOps)) {
      return { readFiles: [], modifiedFiles: [] };
    }
    const modifiedSet = new Set();
    for (const bucket of [fileOps.written, fileOps.edited]) {
      if (bucket instanceof Set || Array.isArray(bucket)) {
        for (const filePath of bucket) {
          if (typeof filePath === "string" && filePath) {
            modifiedSet.add(filePath);
          }
        }
      }
    }
    const readSet = new Set();
    if (fileOps.read instanceof Set || Array.isArray(fileOps.read)) {
      for (const filePath of fileOps.read) {
        if (
          typeof filePath === "string" &&
          filePath &&
          !modifiedSet.has(filePath)
        ) {
          readSet.add(filePath);
        }
      }
    }
    return {
      readFiles: [...readSet].sort(),
      modifiedFiles: [...modifiedSet].sort(),
    };
  }

  // EVOLVE-BLOCK-START
  const UI_OBS_MAX_PRESERVED_PROSE_CHARS = 3200;
  const UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS = 2400;
  const UI_OBS_RECENT_RECEIPT_LIMIT = 16;

  function capCarriedPreviousSummary(rawSummary) {
    if (typeof rawSummary !== "string") {
      return "";
    }
    const trimmed = rawSummary.trim();
    if (!trimmed) {
      return "";
    }
    if (trimmed.length <= UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS) {
      return trimmed;
    }
    return trimmed
      .slice(-UI_OBS_MAX_CARRIED_PREVIOUS_SUMMARY_CHARS)
      .trimStart();
  }

  function selectCompactionReceipts(uiMetaEntries) {
    return uiMetaEntries
      .slice(-UI_OBS_RECENT_RECEIPT_LIMIT)
      .map((entry) => "- " + buildUiObservationMaskStub(entry));
  }

  function formatPreservedProse(proseItems) {
    return proseItems.map((item) => `- ${item.role}: ${item.text}`);
  }

  function buildZeroLlmUiCompaction(event, _ctx, opts = {}) {
    const defaultFeatures = opts.activeUiFeatures ?? {
      mask: true,
      app_hints: true,
    };
    const enabled = opts.enabled ?? defaultFeatures.mask;
    if (!enabled || !event?.preparation || event?.reason === "manual") {
      return undefined;
    }
    const prep = event.preparation;
    const toSummarize = Array.isArray(prep.messagesToSummarize)
      ? prep.messagesToSummarize
      : [];
    const turnPrefix =
      prep.isSplitTurn && Array.isArray(prep.turnPrefixMessages)
        ? prep.turnPrefixMessages
        : [];
    const allMessages = [...toSummarize, ...turnPrefix];
    const uiMetaEntries = [];
    const proseItems = [];
    let preservedProseChars = 0;
    let latestLedger = null;
    let latestAppHint = null;
    let seq = 0;

    for (const msg of allMessages) {
      if (msg?.role === "user" || msg?.role === "assistant") {
        const text = extractMessageText(msg.content);
        if (text) {
          preservedProseChars += text.length;
          if (preservedProseChars > UI_OBS_MAX_PRESERVED_PROSE_CHARS) {
            return undefined;
          }
          proseItems.push({ role: msg.role, text });
        }
        continue;
      }
      if (msg?.role !== "toolResult") {
        continue;
      }
      if (!isUiExecToolName(msg.toolName)) {
        return undefined;
      }
      seq += 1;
      const meta = extractUiExecObservationMeta(msg);
      if (meta.stateLedger) {
        latestLedger = meta.stateLedger;
      }
      if (meta.appHint) {
        latestAppHint = meta.appHint;
      }
      uiMetaEntries.push({ seq, ...meta });
    }
    if (uiMetaEntries.length === 0) {
      return undefined;
    }

    const { readFiles, modifiedFiles } = serializeCompactionFileOps(
      prep.fileOps,
    );
    const compactionHeader =
      "Zero-LLM UI observation compaction " +
      "(older UI snapshots replaced with verified action receipts):";
    const lines = [compactionHeader];
    if (proseItems.length > 0) {
      lines.push("Preserved conversation context:");
      for (const proseLine of formatPreservedProse(proseItems)) {
        lines.push(proseLine);
      }
    }
    for (const receiptLine of selectCompactionReceipts(uiMetaEntries)) {
      lines.push(receiptLine);
    }
    if (latestAppHint && (opts.preserveAppHint ?? defaultFeatures.app_hints)) {
      lines.push("", `Active app hint: ${latestAppHint}`);
    }
    if (latestLedger) {
      lines.push("", latestLedger);
    }
    const carriedPrevious = capCarriedPreviousSummary(prep.previousSummary);
    if (carriedPrevious) {
      lines.unshift(carriedPrevious, "");
    }
    if (readFiles.length > 0) {
      lines.push("", `<read-files>\n${readFiles.join("\n")}\n</read-files>`);
    }
    if (modifiedFiles.length > 0) {
      lines.push(
        "",
        `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`,
      );
    }
    return {
      summary: lines.join("\n"),
      firstKeptEntryId: prep.firstKeptEntryId,
      tokensBefore: nonNegativeSafeInt(prep.tokensBefore) ?? 0,
      details: {
        zeroLlmUiCompaction: true,
        maskedUiObservations: uiMetaEntries.length,
        readFiles,
        modifiedFiles,
      },
    };
  }
  // EVOLVE-BLOCK-END

  return { buildZeroLlmUiCompaction };
}

export function createPiThinkingGearStrategy(obsMeta) {
  const {
    estimateContentCharsAndImages,
    extractUiExecObservationMeta,
    isPlainRecord,
    isUiExecToolName,
    positiveInt,
  } = obsMeta;

  function isLocalReasoningModel(model) {
    const provider = typeof model?.provider === "string" ? model.provider : "";
    const id = typeof model?.id === "string" ? model.id : "";
    if (
      provider === "localmodels-byok" ||
      provider.startsWith("localmodels-byok-") ||
      id === "localmodels-byok" ||
      id.startsWith("localmodels-byok/")
    ) {
      return false;
    }
    return provider === "localmodels" || provider.startsWith("localmodels-");
  }

  // EVOLVE-BLOCK-START
  function createGearPolicyState() {
    return {
      consecutiveCleanUiTurns: 0,
      needsPlanning: true,
      recommendedBudget: undefined,
    };
  }

  function resetGearPolicyState(state) {
    state.consecutiveCleanUiTurns = 0;
    state.needsPlanning = true;
    state.recommendedBudget = undefined;
  }

  function uiResultNeedsPlanningGear(event, meta, textBlocks) {
    if (!event || !isUiExecToolName(event.toolName)) {
      return true;
    }
    if (event.isError) {
      return true;
    }
    if (meta.errorCode || meta.escalation || meta.hasUnknownActions) {
      return true;
    }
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

  function onToolResultForGear(state, event, reactionTokens) {
    const isUi = Boolean(event && isUiExecToolName(event.toolName));
    const meta = isUi ? extractUiExecObservationMeta(event) : null;
    const { textBlocks } = isUi
      ? estimateContentCharsAndImages(event.content)
      : { textBlocks: [] };

    if (!isUi || uiResultNeedsPlanningGear(event, meta, textBlocks)) {
      state.needsPlanning = true;
      state.consecutiveCleanUiTurns = 0;
      state.recommendedBudget = undefined;
      return;
    }

    state.consecutiveCleanUiTurns += 1;
    state.needsPlanning = false;
    state.recommendedBudget = reactionTokens;
  }

  function resolveTurnThinkingBudget(state, _payload, _ctx, reactionTokens) {
    if (state.needsPlanning || state.consecutiveCleanUiTurns < 1) {
      return undefined;
    }
    return positiveInt(state.recommendedBudget) ?? reactionTokens;
  }
  // EVOLVE-BLOCK-END

  function registerThinkingBudgetGears(pi, opts = {}, deps = {}) {
    const activeUiFeatures = opts.activeUiFeatures ??
      deps.activeUiFeatures ?? { think_gears: true };
    const enabled = opts.enabled ?? activeUiFeatures.think_gears;
    if (!enabled || typeof pi?.on !== "function") {
      return false;
    }
    const reactionTokens =
      positiveInt(opts.reactionTokens) ?? THINKING_GEAR_REACTION_TOKENS;
    const forceLocal = opts.forceLocal === true;

    const policyState = createGearPolicyState();
    let assistantStreaming = false;
    let lastInjectedModelKey = "";
    const unsupportedModels = new Set();

    pi.on("agent_start", () => {
      resetGearPolicyState(policyState);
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
      if (lastInjectedModelKey && event?.status === 400) {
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
          const parsedState = { statusCode: undefined, codes: [] };
          deps.extractStructuredFieldsFromText(
            event.message.errorMessage,
            parsedState,
          );
          if (parsedState.statusCode === 400) {
            unsupportedModels.add(lastInjectedModelKey);
          }
        }
        lastInjectedModelKey = "";
      }
      return undefined;
    });

    pi.on("tool_result", (event) => {
      onToolResultForGear(policyState, event, reactionTokens);
      return undefined;
    });

    pi.on("before_provider_request", (event, ctx) => {
      if (assistantStreaming || !isPlainRecord(event?.payload)) {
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
      if (!forceLocal && !isLocalReasoningModel(model)) {
        return undefined;
      }
      const modelKey = `${String(model.provider ?? "")}/${String(model.id ?? "")}`;
      if (unsupportedModels.has(modelKey)) {
        return undefined;
      }
      if ("reasoning_budget" in event.payload) {
        return undefined;
      }
      const budget = resolveTurnThinkingBudget(
        policyState,
        event.payload,
        ctx,
        reactionTokens,
      );
      if (budget === undefined) {
        return undefined;
      }
      lastInjectedModelKey = modelKey;
      return {
        ...event.payload,
        reasoning_budget: budget,
      };
    });

    return true;
  }

  return {
    THINKING_GEAR_REACTION_TOKENS,
    registerThinkingBudgetGears,
  };
}
