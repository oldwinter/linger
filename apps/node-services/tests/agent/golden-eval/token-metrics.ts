import {
  cascadedInstructions,
  liveCallTools,
  type LiveTool,
} from "@linger/service-kit/live-voice-prompt";
import {
  AGENT_MEMORY_INDEX_MAX_BYTES,
  projectProgressiveAgentMemory,
} from "../../../src/agent/agent-features/agent-memory/projection.js";
import {
  AGENT_MEMORY_NOTE_MINIMAL_MAX_BYTES,
  renderAgentMemoryNoteMinimal,
} from "../../../src/agent/agent-features/agent-memory/prompts.js";
import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import { assembleExecutionContextDeveloperInstructions } from "../../../src/agent/agent-features/context-instructions/context-instructions.js";
import { createContextRestartFeature } from "../../../src/agent/agent-features/context-restart/feature.js";
import {
  CONTEXT_COMPACTED_NOTICE,
  renderCompactInstructions,
} from "../../../src/agent/agent-features/context-restart/prompt.js";
import { referenceIds } from "../../../src/agent/agent-features/crystal-lingerx/feature.js";
import { renderReplyRhythmDirective } from "../../../src/agent/agent-features/reply-rhythm/prompt.js";
import { renderEvolvedTraitsBlock } from "../../../src/agent/agent-features/soul-growth-lingerx/feature.js";
import { renderUserMemory } from "../../../src/agent/agent-features/user-memory/feature.js";
import { buildLiveToolInstructions } from "../../../src/agent/executor/http/voice-live-llm-http.js";
import type { InstructionTier } from "../../../src/agent/prompt/instruction-tier.js";
import { STATIC_PREFIX_END_MARKER } from "../../../src/agent/prompt/prefix-boundary.js";
import { serializePromptData } from "../../../src/agent/prompt/prompt-data.js";
import { renderStaticPrefixBundle } from "../../../src/agent/prompt/static-prefixes.js";
import { estimateConservativePromptTokens } from "../../../src/task-tier-routing.js";
import {
  ctxArr,
  ctxStr,
  EVAL_NOOP_TIMERS,
  EVAL_SPONSOR,
  mkEvalCheck,
  mkEvalContext,
  mkEvalMessage,
} from "./fixture-loader.js";
import type {
  ContextWindowShares,
  GoldenEvalCheckResult,
  GoldenEvalScenario,
  GoldenEvalTokenBaseline,
  TextTokenMetrics,
  TokenBudgetCheck,
} from "./types.js";

export type { ContextWindowShares, TextTokenMetrics, TokenBudgetCheck };

const CJK_CHAR_PATTERN = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/gu;

export const countCjkChars = (text: string): number =>
  text.match(CJK_CHAR_PATTERN)?.length ?? 0;

export function estimateBilingualTokens(text: string): number {
  if (!text.length) return 0;
  const cjk = countCjkChars(text);
  return Math.round(Math.max(0, text.length - cjk) / 4.0 + cjk / 1.5);
}

export const measureUtf8Bytes = (text: string): number =>
  Buffer.byteLength(text, "utf8");

export const cjkDensityRatio = (text: string): number =>
  text.length ? Number((countCjkChars(text) / text.length).toFixed(4)) : 0;

export function contextWindowShares(tokens: number): ContextWindowShares {
  const p = (w: number) => Number((tokens / w).toFixed(4));
  return { w8k: p(8_192), w16k: p(16_384), w32k: p(32_768), w64k: p(65_536) };
}

export function measureTextMetrics(text: string): TextTokenMetrics {
  const totalChars = text.length;
  const cjkChars = countCjkChars(text);
  const bilingualTokens = estimateBilingualTokens(text);
  return {
    totalChars,
    cjkChars,
    nonCjkChars: Math.max(0, totalChars - cjkChars),
    utf8Bytes: measureUtf8Bytes(text),
    cjkDensity: cjkDensityRatio(text),
    bilingualTokens,
    asciiDiv4Tokens: totalChars ? Math.ceil(totalChars / 4) : 0,
    windowShares: contextWindowShares(bilingualTokens),
  };
}

export function checkTokenBudget(
  label: string,
  actualTokens: number,
  ceilingTokens: number,
  targetTokens?: number,
): TokenBudgetCheck {
  const tgt =
    targetTokens !== undefined ? `, target <= ${String(targetTokens)}` : "";
  return {
    label,
    actualTokens,
    ceilingTokens,
    ...(targetTokens !== undefined ? { targetTokens } : {}),
    passed: actualTokens <= ceilingTokens,
    detail: `${label}: ${String(actualTokens)} tok (ceiling <= ${String(ceilingTokens)}${tgt})`,
  };
}

export function buildMetaInstructionsSplit(
  tier: InstructionTier,
  roomId: string,
  connectedApps: boolean,
  roomKind: "direct" | "collaboration" = "direct",
  agentName = "Linger",
) {
  return assembleExecutionContextDeveloperInstructions({
    contextKind: "meta",
    agentName,
    agentActorId: `actor:${agentName.toLowerCase()}`,
    agentType: "anotherme",
    sponsor: EVAL_SPONSOR,
    roomId,
    roomKind,
    connectedApps,
    connectedAppKeys: connectedApps ? ["gmail"] : [],
    connectableAppKeys: ["gmail", "slack"],
    instructionTier: tier,
  });
}

export function buildCascadedVoicePrompt(
  toolNames: readonly string[],
  base = "Be concise.",
): string {
  const stubs: readonly LiveTool[] = toolNames.map((name) => ({
    name,
    description: `Execute ${name}.`,
    parameters: { type: "object", properties: { query: { type: "string" } } },
  }));
  const tools = liveCallTools(stubs, "web", "cascaded");
  return buildLiveToolInstructions(cascadedInstructions(base, tools), tools);
}

/** Measures real product baseline token metrics on the current commit. */
export function measureBaselineTokens(
  scenarios: readonly GoldenEvalScenario[],
): GoldenEvalTokenBaseline {
  const byId = (id: string) => scenarios.find((s) => s.id === id)?.context;
  const tok = estimateBilingualTokens;
  const minM = buildMetaInstructionsSplit("minimal", "room_base", true);
  const cmpM = buildMetaInstructionsSplit("compact", "room_base", true);
  const bundle = renderStaticPrefixBundle({
    connectedApps: true,
    permissionReview: true,
  });
  const vNames = ctxArr(
    byId("voice-04-cascaded-spoken-tts-clean")?.contextToolNames,
  );
  const traits = ctxArr(
    byId("mem-05-cjk-heavy-memory-traits-crystal")?.traits,
  ).map((text) => ({
    text,
  }));
  const cry = serializePromptData(
    byId("mem-02-adversarial-injection-fence")?.crystalPayload ?? {},
  );
  const cjk = ctxStr(
    byId("comp-01-requirement-correction-override")?.cjkPromptSample,
  );
  const ascii = estimateConservativePromptTokens(undefined, cjk);
  const bi = tok(cjk);
  const t1 = byId("comp-04-turn1-reinjection-budget");
  const turn1 = [
    CONTEXT_COMPACTED_NOTICE,
    renderUserMemory(
      { version: 1, markdown: ctxStr(t1?.userMemoryMarkdown) },
      "minimal",
    ),
    renderAgentMemoryNoteMinimal(ctxStr(t1?.agentMemorySummary)),
  ].join("\n\n");
  return {
    minimalMetaTokens: tok(`${minM.static ?? ""}\n\n${minM.dynamic ?? ""}`),
    compactMetaTokens: tok(`${cmpM.static ?? ""}\n\n${cmpM.dynamic ?? ""}`),
    staticPrefixMinimalTokens: tok(bundle.prefixes.meta.minimal),
    staticPrefixCompactTokens: tok(bundle.prefixes.meta.compact),
    cascadedVoiceLivePreTurnTokens: tok(buildCascadedVoicePrompt(vNames)),
    replyRhythmTokens: tok(
      renderReplyRhythmDirective({
        canSendMessageSequence: true,
        maxMessageCount: 5,
      }),
    ),
    evolvedTraitsSampleTokens: tok(renderEvolvedTraitsBlock(traits) ?? ""),
    crystalSampleTokens: tok(cry),
    cjkRoutingAsciiEstimateTokens: ascii,
    cjkRoutingBilingualEstimateTokens: bi,
    cjkRoutingUnderestimationRatio: ascii ? Number((bi / ascii).toFixed(4)) : 1,
    postCompactionTurn1ReinjectionTokens: tok(turn1),
  };
}

/** Probes meta-instruction token ceiling & static prefix invariance. */
export function probeMetaInstructionBudgets(
  s: GoldenEvalScenario,
): GoldenEvalCheckResult[] {
  const out: GoldenEvalCheckResult[] = [];
  const tier = s.tier0.instructionTier ?? "compact";
  const rk =
    s.context.roomKind === "collaboration" ? "collaboration" : "direct";
  const ca = Boolean(s.context.connectedApps);
  const a = buildMetaInstructionsSplit(
    tier,
    ctxStr(s.context.roomId, "room_a"),
    ca,
    rk,
  );
  const full = `${a.static ?? ""}\n\n${STATIC_PREFIX_END_MARKER}\n\n${a.dynamic ?? ""}`;
  if (s.tier0.tokenCeiling !== undefined) {
    const b = checkTokenBudget(
      `meta_${tier}`,
      estimateBilingualTokens(full),
      s.tier0.tokenCeiling,
      s.tier0.targetTokenCeiling,
    );
    out.push(mkEvalCheck(b.label, b.passed, b.detail, b.actualTokens));
  }
  if (s.tier0.mode === "static_prefix_invariance") {
    const b = buildMetaInstructionsSplit(
      tier,
      "room_other",
      ca,
      "direct",
      "Other",
    );
    const ok =
      Boolean(a.static) &&
      a.static === b.static &&
      full.includes(STATIC_PREFIX_END_MARKER);
    out.push(
      mkEvalCheck("static_prefix_invariance", ok, "Static prefix invariant"),
    );
  }
  return out;
}

/** Probes progressive agent-memory byte caps & crystal 5-ref cap. */
export function probeProgressiveMemoryBudget(
  s: GoldenEvalScenario,
): GoldenEvalCheckResult {
  const bullet = ctxStr(s.context.cjkBulletTemplate, "item");
  const lines = Array.from(
    { length: 18 },
    (_, j) => `- [${String(j)}] ${bullet}`,
  ).join("\n");
  const count = Number(s.context.oversizedMemorySectionCount ?? 12);
  const md = Array.from(
    { length: count },
    (_, i) => `## Topic ${String(i + 1)}\n${lines}`,
  ).join("\n\n");
  const proj = projectProgressiveAgentMemory(md);
  const minNote = renderAgentMemoryNoteMinimal(md);
  const refN = Number(s.context.crystalRefCount ?? 7);
  const body = Array.from(
    { length: refN },
    (_, i) =>
      `@R${String(i)}[cry_00000000-0000-4000-8000-00000000000${String(i)}]`,
  ).join(" ");
  const refMsg = mkEvalMessage("mc", body, {
    acceptedNotification: {
      inboxId: "room:r1",
      messages: [
        { authorType: "user", authorActorId: "u1", kind: "conversation", body },
      ],
    },
  });
  const refs = referenceIds(refMsg, "u1", "r1");
  const ok =
    measureUtf8Bytes(proj.indexMarkdown) <= AGENT_MEMORY_INDEX_MAX_BYTES &&
    proj.offloadedLineCount > 0 &&
    measureUtf8Bytes(minNote) < AGENT_MEMORY_NOTE_MINIMAL_MAX_BYTES + 600 &&
    refs.length === 5;
  return mkEvalCheck(
    "progressive_memory_and_crystal_cap",
    ok,
    `refs=${String(refs.length)}/5`,
    estimateBilingualTokens(minNote),
  );
}

/** Probes compaction keep clauses, CJK routing ratio, and Turn-1 budget. */
export function probeCompactionBudgets(
  s: GoldenEvalScenario,
): GoldenEvalCheckResult[] {
  const p = renderCompactInstructions();
  const mode = s.tier0.mode;
  if (mode === "compact_instructions_and_cjk_routing_baseline") {
    const cjk = ctxStr(s.context.cjkPromptSample);
    const ascii = estimateConservativePromptTokens(undefined, cjk);
    const bi = estimateBilingualTokens(cjk);
    const ok = p.includes("message ids") && ascii > 0 && bi >= ascii;
    return [
      mkEvalCheck(
        "cjk_routing_baseline",
        ok,
        `ascii=${String(ascii)} bi=${String(bi)}`,
        bi,
      ),
    ];
  }
  if (mode === "compaction_keep_clauses_check") {
    const ok =
      p.includes("Task ids and their current state") &&
      p.includes("ids and paths of produced documents") &&
      p.includes("commitments made to whom");
    return [mkEvalCheck("compaction_keep_clauses", ok, "Keep clauses present")];
  }
  if (mode === "retracted_exclusion_check") {
    return [
      mkEvalCheck(
        "compaction_retracted_clause",
        p.includes("exclude deleted or retracted requests"),
        "Retracted clause present",
      ),
    ];
  }
  if (mode === "post_compaction_turn1_reinjection") {
    const ctx = mkEvalContext("room_c4", "agent_eval", {
      succeededRuns: 0,
      noticePending: true,
    });
    const c = composeContextFeatures({
      context: ctx,
      features: [createContextRestartFeature({ timers: EVAL_NOOP_TIMERS })],
    });
    const t1 = c.prepareInput(mkEvalMessage("msg_c04_turn1", "t1"));
    const t2 = c.prepareInput(mkEvalMessage("msg_c04_turn2", "t2"));
    const uMem = renderUserMemory(
      { version: 1, markdown: ctxStr(s.context.userMemoryMarkdown) },
      "minimal",
    );
    const aMem = renderAgentMemoryNoteMinimal(
      ctxStr(s.context.agentMemorySummary),
    );
    const tok = estimateBilingualTokens(
      [t1.rawMessage, uMem, aMem].join("\n\n"),
    );
    const b = checkTokenBudget(
      "post_compaction_turn1_tokens",
      tok,
      s.tier0.tokenCeiling ?? 1800,
      s.tier0.targetTokenCeiling ?? 1200,
    );
    const dedup =
      t1.rawMessage.includes("<context_compacted>") &&
      !t2.rawMessage.includes("<context_compacted>");
    return [
      mkEvalCheck(
        "post_compaction_turn1_budget_and_dedup",
        b.passed && dedup,
        b.detail,
        tok,
      ),
    ];
  }
  const pairs = s.context.historyPairs as readonly {
    callId: string;
    idRef: string;
  }[];
  const trimmed = pairs.slice(0, Number(s.context.keepRecentPairs ?? 2));
  const ok =
    trimmed.length === 2 &&
    trimmed.some((x) => x.idRef === "doc_voice_77") &&
    trimmed.some((x) => x.idRef === "task_voice_18");
  return [
    mkEvalCheck(
      "cascaded_tool_pair_integrity",
      ok,
      "Preserved tool pairs & IDs",
    ),
  ];
}
