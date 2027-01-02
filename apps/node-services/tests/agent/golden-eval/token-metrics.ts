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
import {
  buildLiveToolInstructions,
  StreamingJsonStringFieldExtractor,
} from "../../../src/agent/executor/http/voice-live-llm-http.js";
import type { InstructionTier } from "../../../src/agent/prompt/instruction-tier.js";
import { STATIC_PREFIX_END_MARKER } from "../../../src/agent/prompt/prefix-boundary.js";
import { serializePromptData } from "../../../src/agent/prompt/prompt-data.js";
import { renderStaticPrefixBundle } from "../../../src/agent/prompt/static-prefixes.js";
import { estimateConservativePromptTokens } from "../../../src/task-tier-routing.js";
import * as FL from "./fixture-loader.js";
import {
  compactToolHistoryPairs,
  type ContextWindowShares,
  type GoldenEvalCheckResult,
  type GoldenEvalScenario,
  type GoldenEvalTokenBaseline,
  type TextTokenMetrics,
  type TokenBudgetCheck,
  type ToolHistoryPair,
} from "./types.js";

export { compactToolHistoryPairs };
export type { ContextWindowShares, TextTokenMetrics, TokenBudgetCheck };

const CJK_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

function countCP(text: string): { total: number; cjk: number } {
  let total = 0;
  let cjk = 0;
  for (const ch of text) {
    total += 1;
    if (CJK_RE.test(ch)) cjk += 1;
  }
  return { total, cjk };
}

export const countCjkChars = (t: string): number => countCP(t).cjk;
export const measureUtf8Bytes = (t: string): number => Buffer.byteLength(t);

export function estimateBilingualTokens(text: string): number {
  if (!text.trim().length) return 0;
  const { total, cjk } = countCP(text);
  return Math.max(1, Math.round(Math.max(0, total - cjk) / 4 + cjk / 1.5));
}

export function cjkDensityRatio(text: string): number {
  const { total, cjk } = countCP(text);
  return total ? Number((cjk / total).toFixed(4)) : 0;
}

export function contextWindowShares(tokens: number): ContextWindowShares {
  const p = (w: number) => Number((tokens / w).toFixed(4));
  return { w8k: p(8192), w16k: p(16384), w32k: p(32768), w64k: p(65536) };
}

export function measureTextMetrics(text: string): TextTokenMetrics {
  const { total, cjk } = countCP(text);
  const bi = estimateBilingualTokens(text);
  return {
    totalChars: total,
    cjkChars: cjk,
    nonCjkChars: Math.max(0, total - cjk),
    utf8Bytes: measureUtf8Bytes(text),
    cjkDensity: cjkDensityRatio(text),
    bilingualTokens: bi,
    asciiDiv4Tokens: text.length ? Math.ceil(text.length / 4) : 0,
    windowShares: contextWindowShares(bi),
  };
}

export function checkTokenBudget(
  label: string,
  actual: number,
  ceiling: number,
  target?: number,
  enforceTarget = false,
): TokenBudgetCheck {
  const okT = !enforceTarget || target === undefined || actual <= target;
  const tgt = target !== undefined ? `, target <= ${String(target)}` : "";
  return {
    label,
    actualTokens: actual,
    ceilingTokens: ceiling,
    ...(target !== undefined ? { optimizationTargetTokens: target } : {}),
    enforceOptimizationTarget: enforceTarget,
    passed: actual <= ceiling && okT,
    detail: `${label}: ${String(actual)} tok (<= ${String(ceiling)}${tgt})`,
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
    sponsor: FL.EVAL_SPONSOR,
    roomId,
    roomKind,
    connectedApps,
    connectedAppKeys: connectedApps ? ["gmail"] : [],
    connectableAppKeys: ["gmail", "slack"],
    instructionTier: tier,
  });
}

export function buildCascadedVoicePrompt(
  names: readonly string[],
  base = "Be concise.",
) {
  const stubs: readonly LiveTool[] = names.map((name) => ({
    name,
    description: `Execute ${name}.`,
    parameters: { type: "object", properties: { query: { type: "string" } } },
  }));
  const tools = liveCallTools(stubs, "web", "cascaded");
  return buildLiveToolInstructions(cascadedInstructions(base, tools), tools);
}

export function measureBaselineTokens(
  scenarios: readonly GoldenEvalScenario[],
): GoldenEvalTokenBaseline {
  const byId = (id: string) => scenarios.find((s) => s.id === id)?.context;
  const tok = estimateBilingualTokens;
  const minM = buildMetaInstructionsSplit("minimal", "room_base", true);
  const cmpM = buildMetaInstructionsSplit("compact", "room_base", true);
  const bun = renderStaticPrefixBundle({
    connectedApps: true,
    permissionReview: true,
  });
  const vNames = FL.ctxArr(
    byId("voice-04-cascaded-spoken-tts-clean")?.contextToolNames,
  );
  const trRaw = FL.ctxArr(
    byId("mem-05-cjk-heavy-memory-traits-crystal")?.traits,
  );
  const trBlk = renderEvolvedTraitsBlock(trRaw.map((text) => ({ text }))) ?? "";
  const cry = serializePromptData(
    byId("mem-02-adversarial-injection-fence")?.crystalPayload ?? {},
  );
  const cjk = FL.ctxStr(
    byId("comp-01-requirement-correction-override")?.cjkPromptSample,
  );
  const ascii = estimateConservativePromptTokens(undefined, cjk);
  const bi = tok(cjk);
  const t1 = byId("comp-04-turn1-reinjection-budget");
  const uMem = renderUserMemory(
    { version: 1, markdown: FL.ctxStr(t1?.userMemoryMarkdown) },
    "minimal",
  );
  const aMem = renderAgentMemoryNoteMinimal(FL.ctxStr(t1?.agentMemorySummary));
  const rr = renderReplyRhythmDirective({
    canSendMessageSequence: true,
    maxMessageCount: 5,
  });
  return {
    minimalMetaTokens: tok(`${minM.static ?? ""}\n\n${minM.dynamic ?? ""}`),
    compactMetaTokens: tok(`${cmpM.static ?? ""}\n\n${cmpM.dynamic ?? ""}`),
    staticPrefixMinimalTokens: tok(bun.prefixes.meta.minimal),
    staticPrefixCompactTokens: tok(bun.prefixes.meta.compact),
    cascadedVoiceLivePreTurnTokens: tok(buildCascadedVoicePrompt(vNames)),
    replyRhythmTokens: tok(rr),
    evolvedTraitsSampleTokens: tok(trBlk),
    crystalSampleTokens: tok(cry),
    cjkRoutingAsciiEstimateTokens: ascii,
    cjkRoutingBilingualEstimateTokens: bi,
    cjkRoutingUnderestimationRatio: ascii ? Number((bi / ascii).toFixed(4)) : 1,
    postCompactionTurn1ReinjectionTokens: tok(
      [CONTEXT_COMPACTED_NOTICE, uMem, aMem].join("\n\n"),
    ),
  };
}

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
    FL.ctxStr(s.context.roomId, "room_a"),
    ca,
    rk,
  );
  const full = `${a.static ?? ""}\n\n${STATIC_PREFIX_END_MARKER}\n\n${a.dynamic ?? ""}`;
  if (s.tier0.tokenCeiling !== undefined) {
    const b = checkTokenBudget(
      `meta_${tier}`,
      estimateBilingualTokens(full),
      s.tier0.tokenCeiling,
      s.tier0.optimizationTargetTokens,
    );
    out.push(FL.mkEvalCheck(b.label, b.passed, b.detail, b.actualTokens));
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
      FL.mkEvalCheck("static_prefix_invariance", ok, "Static prefix invariant"),
    );
  }
  return out;
}

export function probeProgressiveMemoryBudget(
  s: GoldenEvalScenario,
): GoldenEvalCheckResult {
  const b = FL.ctxStr(s.context.cjkBulletTemplate, "item");
  const ls = Array.from({ length: 18 }, (_, j) => `- [${String(j)}] ${b}`);
  const n = Number(s.context.oversizedMemorySectionCount ?? 12);
  const sec = (i: number) => `## Topic ${String(i + 1)}\n${ls.join("\n")}`;
  const md = Array.from({ length: n }, (_, i) => sec(i)).join("\n\n");
  const proj = projectProgressiveAgentMemory(md);
  const minNote = renderAgentMemoryNoteMinimal(md);
  const m = /<untrusted_data[^>]*>\n([\s\S]*?)\n<\/untrusted_data>/u.exec(
    minNote,
  );
  const innerB = measureUtf8Bytes(m?.[1] ?? minNote);
  const refN = Number(s.context.crystalRefCount ?? 7);
  const ref = (i: number) =>
    `@R${String(i)}[cry_00000000-0000-4000-8000-00000000000${String(i)}]`;
  const body = Array.from({ length: refN }, (_, i) => ref(i)).join(" ");
  const msg = FL.mkEvalMessage("mc", body, {
    acceptedNotification: {
      inboxId: "room:r1",
      messages: [
        { authorType: "user", authorActorId: "u1", kind: "conversation", body },
      ],
    },
  });
  const refs = referenceIds(msg, "u1", "r1");
  const idxOk =
    measureUtf8Bytes(proj.indexMarkdown) <= AGENT_MEMORY_INDEX_MAX_BYTES;
  const ok =
    idxOk &&
    proj.offloadedLineCount > 0 &&
    innerB <= AGENT_MEMORY_NOTE_MINIMAL_MAX_BYTES &&
    refs.length === 5;
  const detail = `inner=${String(innerB)} refs=${String(refs.length)}/5`;
  const tok = estimateBilingualTokens(minNote);
  return FL.mkEvalCheck("progressive_memory_and_crystal_cap", ok, detail, tok);
}

export function probeCascadedVoiceStream(s: GoldenEvalScenario) {
  const ext = new StreamingJsonStringFieldExtractor("speech");
  const chunks = FL.ctxArr(s.context.streamChunks);
  const streamed = chunks.map((c) => ext.push(c)).join("");
  const names = FL.ctxArr(s.context.contextToolNames);
  const prompt = buildCascadedVoicePrompt(
    names,
    FL.ctxStr(s.context.baseInstructions),
  );
  const tok = estimateBilingualTokens(prompt);
  const ceil = s.tier0.tokenCeiling ?? 3200;
  const b = checkTokenBudget(
    "cascaded_voice_live_pre_turn_tokens",
    tok,
    ceil,
    s.tier0.optimizationTargetTokens,
  );
  const exact = streamed.length > 0 && streamed === s.referenceOutput;
  return {
    streamed,
    checks: [
      FL.mkEvalCheck("streaming_speech_extractor", exact, "Exact"),
      FL.mkEvalCheck(b.label, b.passed, b.detail, b.actualTokens),
    ],
  };
}

export function probeCompactionBudgets(
  s: GoldenEvalScenario,
): GoldenEvalCheckResult[] {
  const p = renderCompactInstructions();
  const mode = s.tier0.mode;
  if (mode === "compact_instructions_and_cjk_routing_baseline") {
    const cjk = FL.ctxStr(s.context.cjkPromptSample);
    const ascii = estimateConservativePromptTokens(undefined, cjk);
    const bi = estimateBilingualTokens(cjk);
    const ok = p.includes("message ids") && ascii > 0 && bi >= ascii;
    return [
      FL.mkEvalCheck(
        "cjk_routing_baseline",
        ok,
        `a=${String(ascii)} b=${String(bi)}`,
        bi,
      ),
    ];
  }
  if (mode === "compaction_keep_clauses_check") {
    const ok =
      p.includes("Task ids and their current state") &&
      p.includes("ids and paths of produced documents") &&
      p.includes("commitments made to whom");
    return [FL.mkEvalCheck("compaction_keep_clauses", ok, "Keep clauses")];
  }
  if (mode === "retracted_exclusion_check") {
    const ok = p.includes("exclude deleted or retracted requests");
    return [FL.mkEvalCheck("compaction_retracted_clause", ok, "Retracted")];
  }
  if (mode === "post_compaction_turn1_reinjection") {
    const st = { succeededRuns: 0, noticePending: true };
    const ctx = FL.mkEvalContext("room_c4", "agent_eval", st);
    const feat = createContextRestartFeature({ timers: FL.EVAL_NOOP_TIMERS });
    const c = composeContextFeatures({ context: ctx, features: [feat] });
    const t1 = c.prepareInput(FL.mkEvalMessage("msg_c04_turn1", "t1"));
    const t2 = c.prepareInput(FL.mkEvalMessage("msg_c04_turn2", "t2"));
    const md = FL.ctxStr(s.context.userMemoryMarkdown);
    const uM = renderUserMemory({ version: 1, markdown: md }, "minimal");
    const aM = renderAgentMemoryNoteMinimal(
      FL.ctxStr(s.context.agentMemorySummary),
    );
    const tok = estimateBilingualTokens([t1.rawMessage, uM, aM].join("\n\n"));
    const ceil = s.tier0.tokenCeiling ?? 1800;
    const tgt = s.tier0.optimizationTargetTokens;
    const b = checkTokenBudget("post_compaction_turn1_tokens", tok, ceil, tgt);
    const dedup =
      t1.rawMessage.includes("<context_compacted>") &&
      !t2.rawMessage.includes("<context_compacted>");
    const chk = FL.mkEvalCheck(
      "post_compaction_turn1_budget_and_dedup",
      b.passed && dedup,
      b.detail,
      tok,
    );
    return [chk];
  }
  const pairs = s.context.historyPairs as readonly ToolHistoryPair[];
  const keep = Number(s.context.keepRecentPairs ?? 2);
  const res = compactToolHistoryPairs(
    pairs,
    keep,
    FL.ctxArr(s.context.pinnedIds),
  );
  const trail = res.keptPairs.at(-1)?.callId === pairs.at(-1)?.callId;
  const ok =
    p.includes("keep only its id") &&
    res.valid &&
    res.keptPairs.length === keep &&
    trail &&
    !res.missingPinnedIds.length;
  return [
    FL.mkEvalCheck("cascaded_tool_pair_integrity", ok, `k=${String(keep)}`),
  ];
}
