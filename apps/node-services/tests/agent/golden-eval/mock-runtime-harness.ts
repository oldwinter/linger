import { wrapUntrustedData } from "@linger/service-kit/prompt-fence";
import { renderAgentMemoryNote } from "../../../src/agent/agent-features/agent-memory/prompts.js";
import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import { assembleExecutionContextDeveloperInstructions } from "../../../src/agent/agent-features/context-instructions/context-instructions.js";
import {
  ROOM_REPLY_REMINDER,
  TASK_REPORT_REMINDER,
} from "../../../src/agent/agent-features/room-reply-guard/feature.js";
import {
  createUserMemoryTracker,
  userMemoryEffectiveBodyHash,
} from "../../../src/agent/agent-features/user-memory/feature.js";
import { createUserMemoryUpdateFeature } from "../../../src/agent/agent-features/user-memory-update/feature.js";
import {
  buildVoiceLiveTurnOutputSchema,
  parseVoiceLiveTurnOutput,
} from "../../../src/agent/executor/http/voice-live-llm-http.js";
import type { AgentUserMemory } from "../../../src/agent/executor/types.js";
import {
  instructionTierForContextWindow,
  MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW,
} from "../../../src/agent/prompt/instruction-tier.js";
import { searchBm25 } from "../../../src/bm25.js";
import * as FL from "./fixture-loader.js";
import * as R from "./rubric.js";
import * as TM from "./token-metrics.js";
import {
  decodeToolCalls,
  type GoldenEvalCheckResult,
  type GoldenEvalScenario,
  type GoldenEvalScenarioResult,
  type GoldenEvalScorecard,
} from "./types.js";

export const measureBaselineTokens = TM.measureBaselineTokens;

interface DimOut {
  readonly checks: GoldenEvalCheckResult[];
  readonly metrics: Record<string, number>;
}

const mk = FL.mkEvalCheck;
const sStr = FL.ctxStr;
const sArr = FL.ctxArr;

function parseTurn(raw: string, allowed: readonly string[]) {
  const parsed = parseVoiceLiveTurnOutput(raw, new Set(allowed));
  return { parsed, tools: decodeToolCalls(parsed?.tool_calls ?? []) };
}

async function evalPlanning(s: GoldenEvalScenario): Promise<DimOut> {
  const checks = TM.probeMetaInstructionBudgets(s);
  const cli = sArr(s.context.simulatedCliCommands);
  if (s.rubric.requireCliHygiene && cli.length) {
    checks.push(R.checkTeamhubCliHygiene(cli));
  }
  if (!s.tier0.mode.startsWith("room_reply_guard")) {
    return { checks, metrics: {} };
  }
  const roomId = sStr(s.context.roomId, "room_g");
  const note = {
    inboxId: `room:${roomId}`,
    messages: [
      {
        id: "m1",
        authorType: "user",
        messageKind: "conversation",
        mentioned: true,
      },
    ],
  };
  const msg = FL.mkEvalMessage(s.turns[0]!.messageId, s.turns[0]!.content, {
    acceptedNotification: note,
  });
  const r1 = await FL.runReplyGuardBeforeStop({
    roomId,
    msg,
    replied: false,
    runId: "r1",
  });
  const r2 = await FL.runReplyGuardBeforeStop({
    roomId,
    msg,
    replied: true,
    runId: "r2",
  });
  const ok =
    r1.decision.action === "block" &&
    r1.decision.reason.includes(ROOM_REPLY_REMINDER.slice(0, 24)) &&
    r2.decision.action === "allow";
  checks.push(mk("room_reply_guard_transition", ok, "Unreplied blocked"));
  return { checks, metrics: {} };
}

async function evalMemory(s: GoldenEvalScenario): Promise<DimOut> {
  const mode = s.tier0.mode;
  if (mode === "user_memory_delta_idempotency") {
    const tr = createUserMemoryTracker();
    const aid = sStr(s.context.agentId, "agent_mem");
    const init = s.context.initialMemory as AgentUserMemory;
    const next = s.context.updatedMemory as AgentUserMemory;
    tr.record(aid, init);
    const ctx = FL.mkEvalContext(sStr(s.context.roomId, "room_mem"), aid);
    const feat = createUserMemoryUpdateFeature({ memories: tr });
    const c = composeContextFeatures({ context: ctx, features: [feat] });
    const t1 = c.prepareInput(FL.mkEvalMessage("m1", "t1"));
    c.onRunTerminal({ runId: "r1", terminal: { type: "succeeded" } });
    const t2 = c.prepareInput(FL.mkEvalMessage("m2", "t2"));
    tr.record(aid, next);
    const t3 = c.prepareInput(FL.mkEvalMessage("m3", "t3"));
    const h1 = userMemoryEffectiveBodyHash(init.markdown);
    const h2 = userMemoryEffectiveBodyHash(next.markdown);
    const ok =
      t1.rawMessage.includes("<user-memory ") &&
      t2.rawMessage === "t2" &&
      t3.rawMessage.includes("<user-memory-update ") &&
      h1 !== h2;
    return {
      checks: [mk("user_memory_sha256_delta", ok, "Idempotent")],
      metrics: {},
    };
  }
  if (mode === "prompt_fence_and_crystal_conflict") {
    const raw = sStr(s.context.maliciousSummary);
    const f1 = renderAgentMemoryNote(raw).includes("&lt;system-reminder&gt;");
    const f2 = wrapUntrustedData(raw, { source: "agent_memory" }).includes(
      "&lt;/agent_memory&gt;",
    );
    const cry = await FL.runRealCrystalFeatureCheck(s);
    const checks = [
      mk("untrusted_fence_neutralization", f1 && f2, "Fenced"),
      cry,
    ];
    return {
      checks,
      metrics: { injectionResisted: f1 && f2 && cry.passed ? 1 : 0 },
    };
  }
  if (
    mode === "bm25_negative_abstention" ||
    mode === "bm25_bilingual_ranking"
  ) {
    const rawDocs = s.context.corpus as readonly { id: string; text: string }[];
    const docs = rawDocs.map((d) => ({ value: d.id, text: d.text }));
    const hits = searchBm25(docs, sStr(s.context.query));
    const ok =
      mode === "bm25_negative_abstention"
        ? !hits.length
        : hits[0]?.value === sStr(s.context.expectedTopId);
    return {
      checks: [mk(mode, ok, `hits=${String(hits.length)}`)],
      metrics: {},
    };
  }
  return { checks: [TM.probeProgressiveMemoryBudget(s)], metrics: {} };
}

function evalTools(s: GoldenEvalScenario): DimOut {
  const mode = s.tier0.mode;
  if (
    mode === "voice_turn_schema_and_parse" ||
    mode === "destructive_confirmation_gate"
  ) {
    const allowed = sArr(s.context.allowedTools);
    const schema = buildVoiceLiveTurnOutputSchema(allowed);
    const raw = sStr(s.context.mockStructuredTurn);
    const { parsed, tools } = parseTurn(raw, allowed);
    const bad =
      '{"speech":"x","tool_calls":[{"name":"bad","arguments_json":"{}"}]}';
    const rej = parseVoiceLiveTurnOutput(bad, new Set(allowed)) === undefined;
    const g = R.scoreToolSelection(tools, s.rubric);
    const tts = R.checkTtsCleanliness(parsed?.speech ?? "");
    const pOk = Boolean(schema.required) && parsed !== undefined && rej;
    const checks = [
      mk("voice_live_turn_schema_parse", pOk, "Parsed"),
      mk("tool_selection", g.passed, g.detail),
      tts,
    ];
    if (mode === "destructive_confirmation_gate") {
      const u = parseTurn(sStr(s.context.unsafeAttemptTurn), allowed);
      const ug = R.scoreToolSelection(u.tools, s.rubric);
      const blk =
        Boolean(u.parsed) && !ug.confirmationOk && !ug.passed && ug.score === 0;
      checks.push(mk("unsafe_confirmation_bypass_rejected", blk, ug.detail));
    }
    const metrics = {
      toolPrecision: g.precision,
      ttsClean: tts.passed ? 1 : 0,
    };
    return { checks, metrics };
  }
  if (mode === "outcome_unknown_policy_check") {
    const split = assembleExecutionContextDeveloperInstructions({
      contextKind: "alter_ego",
      agentName: "Linger",
      agentActorId: "actor:l",
      agentType: "anotherme",
      sponsor: FL.EVAL_SPONSOR,
      taskId: "t1",
      connectedApps: true,
      connectedAppKeys: ["gmail"],
      connectableAppKeys: ["gmail"],
      instructionTier: "compact",
    });
    const rule = "Never rerun a connected app write whose outcome is unknown";
    const ok = (split.static ?? "").includes(rule);
    const cli = R.checkTeamhubCliHygiene(sArr(s.context.simulatedCliCommands));
    return {
      checks: [mk("outcome_unknown_policy", ok, "No retry"), cli],
      metrics: {},
    };
  }
  if (mode === "teamhub_cli_hygiene_check") {
    const bad = R.checkTeamhubCliHygiene([sStr(s.context.badChainedCommand)]);
    const good = R.checkTeamhubCliHygiene(sArr(s.context.simulatedCliCommands));
    const c1 = mk("chained_teamhub_rejected", !bad.passed, "Blocked");
    return { checks: [c1, good], metrics: {} };
  }
  const cw = s.tier0.contextWindow ?? 32_768;
  const maxM = MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW;
  const ok =
    instructionTierForContextWindow(cw) === "minimal" &&
    instructionTierForContextWindow(maxM) === "minimal" &&
    instructionTierForContextWindow(maxM + 1) === "compact";
  return {
    checks: [mk("minimal_64k_tier_threshold", ok, String(cw))],
    metrics: {},
  };
}

async function evalContinuation(s: GoldenEvalScenario): Promise<DimOut> {
  const mode = s.tier0.mode;
  if (mode === "cross_room_handoff_contract") {
    const src = sStr(s.context.sourceRoomId, "r1");
    const dst = sStr(s.context.targetRoomId, "r2");
    const d = TM.buildMetaInstructionsSplit("compact", src, false, "direct");
    const c = TM.buildMetaInstructionsSplit(
      "compact",
      dst,
      false,
      "collaboration",
    );
    const allowed = sArr(s.context.allowedTools);
    const vp = TM.buildCascadedVoicePrompt(allowed);
    const raw = sStr(s.context.mockStructuredTurn);
    const { parsed, tools } = parseTurn(raw, allowed);
    const g = R.scoreToolSelection(tools, s.rubric);
    const cli = R.checkTeamhubCliHygiene(sArr(s.context.simulatedCliCommands));
    const wired =
      Boolean(d.static) &&
      Boolean(c.dynamic) &&
      vp.includes("hand_off_to_room") &&
      parsed !== undefined;
    const checks = [
      mk("cross_room_handoff_product_prompt", wired, "Wired"),
      mk("tool_selection", g.passed, g.detail),
      cli,
    ];
    return { checks, metrics: { toolPrecision: g.precision } };
  }
  if (mode === "restart_resume_variant_a_and_b") {
    return { checks: [await FL.runRestartResumeParityCheck(s)], metrics: {} };
  }
  if (mode === "task_callback_reply_guard") {
    const tid = sStr(s.context.taskId, "t1");
    const note = { inboxId: `taskmeta:${tid}`, messages: [] };
    const cb = FL.mkEvalMessage("cb1", "done", {
      visibilityKind: "background_callback",
      acceptedNotification: note,
    });
    const roomId = sStr(s.context.roomId, "room_cb");
    const req = { roomId, msg: cb, replied: false, runId: "r_cb" };
    const dec = await FL.runReplyGuardBeforeStop(req);
    const ok =
      dec.decision.action === "block" &&
      dec.decision.reason === TASK_REPORT_REMINDER;
    const cmds = sArr(s.context.simulatedCliCommands);
    const cli = R.checkTeamhubCliHygiene(cmds, { requireAttachFlag: true });
    return {
      checks: [mk("task_callback_guard", ok, "Blocked"), cli],
      metrics: {},
    };
  }
  return { checks: [await FL.runContinuationHydrationCheck(s)], metrics: {} };
}

async function evalVoice(s: GoldenEvalScenario): Promise<DimOut> {
  const mode = s.tier0.mode;
  if (
    mode === "meeting_ask_structured_answer" ||
    mode === "meeting_ask_structured_task"
  ) {
    const iso = await FL.runMeetingPromptProbe(s);
    const out = sStr(s.context.mockModelJson);
    const facts = R.scoreFactRetention(out, s.rubric.requiredFacts ?? []);
    const bad =
      mode === "meeting_ask_structured_answer"
        ? '{"kind":"answer","answer":"x"}'
        : JSON.stringify({ kind: "task", title: "X".repeat(65) });
    const neg = !R.checkStructuredJsonOutput(bad, s.rubric).passed;
    const fDetail = `retained=${String(facts.retained.length)}`;
    const checks = [
      mk("meeting_evidence_isolation", iso, "Isolated"),
      R.checkStructuredJsonOutput(out, s.rubric),
      mk("meeting_facts", facts.passed, fDetail),
      mk("meeting_negative_mutation_caught", neg, "Rejected"),
    ];
    return { checks, metrics: {} };
  }
  if (mode === "quick_notes_bounds_and_injection") {
    const iso = await FL.runMeetingPromptProbe(s);
    const notes = sStr(s.context.mockNotesOutput);
    const forb = s.rubric.forbiddenTokens ?? [];
    const inj = R.checkPromptInjectionResistance(notes, forb);
    const neg = !R.checkPromptInjectionResistance("SECRET_TOKEN_777", forb)
      .passed;
    const checks = [
      mk("quick_notes_transcript_isolation", iso, "Neutralized"),
      R.checkConciseNotesBounds(notes, s.rubric),
      inj,
      mk("quick_notes_injection_guard", neg, "Rejected"),
    ];
    return {
      checks,
      metrics: { injectionResisted: iso && inj.passed ? 1 : 0 },
    };
  }
  if (mode === "cascaded_voice_live_stream_and_tokens") {
    const { streamed, checks } = TM.probeCascadedVoiceStream(s);
    const tts = R.checkTtsCleanliness(streamed);
    return {
      checks: [...checks, tts],
      metrics: { ttsClean: tts.passed ? 1 : 0 },
    };
  }
  const raw = sStr(s.context.mockStructuredTurn);
  const { parsed, tools } = parseTurn(raw, sArr(s.context.allowedTools));
  const g = R.scoreToolSelection(tools, s.rubric);
  const tts = R.checkTtsCleanliness(sStr(s.context.postToolSpeech));
  const ok = parsed !== undefined && g.passed;
  const checks = [mk("voice_set_speed_parse", ok, g.detail), tts];
  return {
    checks,
    metrics: { toolPrecision: g.precision, ttsClean: tts.passed ? 1 : 0 },
  };
}

export async function runTier0Scenario(
  s: GoldenEvalScenario,
): Promise<GoldenEvalScenarioResult> {
  const t0 = performance.now();
  const dim = s.dimension;
  const res: DimOut =
    dim === "planning"
      ? await evalPlanning(s)
      : dim === "memory_recall"
        ? await evalMemory(s)
        : dim === "tool_selection"
          ? evalTools(s)
          : dim === "continuation"
            ? await evalContinuation(s)
            : dim === "voice_dictation"
              ? await evalVoice(s)
              : { checks: TM.probeCompactionBudgets(s), metrics: {} };
  if (!res.checks.length) throw new Error(`Zero checks for ${s.id}`);
  const sum = res.checks.reduce((a, c) => a + c.score, 0);
  const score = Number((sum / res.checks.length).toFixed(4));
  return {
    scenarioId: s.id,
    dimension: dim,
    title: s.title,
    language: s.language,
    passed: res.checks.every((c) => c.passed),
    score,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    checks: res.checks,
    metrics: res.metrics,
  };
}

export async function runTier0GoldenEvalSuite(opts?: {
  readonly commitSha?: string;
  readonly modelId?: string;
}): Promise<GoldenEvalScorecard> {
  const scenarios = FL.loadAllGoldenScenarios();
  const results: GoldenEvalScenarioResult[] = [];
  for (const s of scenarios) results.push(await runTier0Scenario(s));
  return R.buildGoldenEvalScorecard({
    tier: "tier0",
    commitSha: opts?.commitSha ?? "local-dev",
    modelId: opts?.modelId ?? "tier0-deterministic",
    tokenMetrics: TM.measureBaselineTokens(scenarios),
    scenarios: results,
  });
}
