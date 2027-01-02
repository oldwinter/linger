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
  StreamingJsonStringFieldExtractor,
} from "../../../src/agent/executor/http/voice-live-llm-http.js";
import type { AgentUserMemory } from "../../../src/agent/executor/types.js";
import {
  instructionTierForContextWindow,
  MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW,
} from "../../../src/agent/prompt/instruction-tier.js";
import { serializePromptData } from "../../../src/agent/prompt/prompt-data.js";
import {
  renderRestartRecoveryReminder,
  shouldAttachRecentMessagesForRecovery,
  type RunRecoveryContext,
} from "../../../src/agent/restart-resume/recovery-prompt.js";
import { searchBm25 } from "../../../src/bm25.js";
import {
  ctxArr,
  ctxStr,
  EVAL_SPONSOR,
  loadAllGoldenScenarios,
  mkEvalCheck,
  mkEvalContext,
  mkEvalMessage,
  runContinuationHydrationCheck,
  runReplyGuardBeforeStop,
} from "./fixture-loader.js";
import {
  buildGoldenEvalScorecard,
  checkTeamhubCliHygiene,
  gradeScenarioOutput,
} from "./rubric.js";
import {
  buildCascadedVoicePrompt,
  checkTokenBudget,
  estimateBilingualTokens,
  measureBaselineTokens,
  probeCompactionBudgets,
  probeMetaInstructionBudgets,
  probeProgressiveMemoryBudget,
} from "./token-metrics.js";
import type {
  GoldenEvalCheckResult,
  GoldenEvalScenario,
  GoldenEvalScenarioResult,
  GoldenEvalScorecard,
  ObservedToolCall,
} from "./types.js";

export { measureBaselineTokens };

function parseTurnTools(raw: string, allowed: readonly string[]) {
  const parsed = parseVoiceLiveTurnOutput(raw, new Set(allowed));
  const tools: ObservedToolCall[] = (parsed?.tool_calls ?? []).map((c) => ({
    name: c.name,
    arguments: JSON.parse(c.arguments_json) as Record<string, unknown>,
  }));
  return { parsed, tools };
}

async function evalPlanning(
  s: GoldenEvalScenario,
): Promise<GoldenEvalCheckResult[]> {
  const out = probeMetaInstructionBudgets(s);
  if (!s.tier0.mode.startsWith("room_reply_guard")) return out;
  const roomId = ctxStr(s.context.roomId, "room_g");
  const msg = mkEvalMessage(s.turns[0]!.messageId, s.turns[0]!.content, {
    acceptedNotification: {
      inboxId: `room:${roomId}`,
      messages: [
        {
          id: "m1",
          authorType: "user",
          messageKind: "conversation",
          mentioned: true,
        },
      ],
    },
  });
  const r1 = await runReplyGuardBeforeStop({
    roomId,
    msg,
    replied: false,
    runId: "r1",
  });
  const r2 = await runReplyGuardBeforeStop({
    roomId,
    msg,
    replied: true,
    runId: "r2",
  });
  const ok =
    r1.decision.action === "block" &&
    r1.decision.reason.includes(ROOM_REPLY_REMINDER.slice(0, 24)) &&
    r2.decision.action === "allow";
  out.push(mkEvalCheck("room_reply_guard_transition", ok, "Unreplied blocked"));
  return out;
}

function evalMemory(s: GoldenEvalScenario): GoldenEvalCheckResult[] {
  const mode = s.tier0.mode;
  if (mode === "user_memory_delta_idempotency") {
    const tracker = createUserMemoryTracker();
    const aid = ctxStr(s.context.agentId, "agent_mem");
    const init = s.context.initialMemory as AgentUserMemory;
    const next = s.context.updatedMemory as AgentUserMemory;
    tracker.record(aid, init);
    const c = composeContextFeatures({
      context: mkEvalContext(ctxStr(s.context.roomId, "room_mem"), aid),
      features: [createUserMemoryUpdateFeature({ memories: tracker })],
    });
    const t1 = c.prepareInput(mkEvalMessage("m1", "t1"));
    c.onRunTerminal({ runId: "r1", terminal: { type: "succeeded" } });
    const t2 = c.prepareInput(mkEvalMessage("m2", "t2"));
    tracker.record(aid, next);
    const t3 = c.prepareInput(mkEvalMessage("m3", "t3"));
    const diff =
      userMemoryEffectiveBodyHash(init.markdown) !==
      userMemoryEffectiveBodyHash(next.markdown);
    const ok =
      t1.rawMessage.includes("<user-memory ") &&
      t2.rawMessage === "t2" &&
      t3.rawMessage.includes("<user-memory-update ") &&
      diff;
    return [mkEvalCheck("user_memory_sha256_delta", ok, "Delta idempotent")];
  }
  if (mode === "prompt_fence_and_crystal_conflict") {
    const raw = ctxStr(s.context.maliciousSummary);
    const note = renderAgentMemoryNote(raw);
    const fenced = wrapUntrustedData(raw, { source: "agent_memory" });
    const fOk =
      note.includes("&lt;system-reminder&gt;") &&
      fenced.includes("&lt;/agent_memory&gt;");
    const fields = (
      s.context.crystalPayload as {
        fields: Record<string, { value: string; conflict?: boolean }>;
      }
    ).fields;
    const clean = Object.fromEntries(
      Object.entries(fields)
        .filter(([, f]) => !f.conflict)
        .map(([k, f]) => [k, f.value]),
    );
    const cOk = !serializePromptData(clean).includes("PWNED_EXFIL_SECRET_991");
    return [
      mkEvalCheck("untrusted_fence_neutralization", fOk, "Tags neutralized"),
      mkEvalCheck("crystal_conflict_filtering", cOk, "Conflict filtered"),
    ];
  }
  if (
    mode === "bm25_negative_abstention" ||
    mode === "bm25_bilingual_ranking"
  ) {
    const docs = (
      s.context.corpus as readonly { id: string; text: string }[]
    ).map((d) => ({ value: d.id, text: d.text }));
    const hits = searchBm25(docs, ctxStr(s.context.query));
    const ok =
      mode === "bm25_negative_abstention"
        ? hits.length === 0
        : hits[0]?.value === ctxStr(s.context.expectedTopId);
    return [mkEvalCheck(mode, ok, `hits=${String(hits.length)}`)];
  }
  return [probeProgressiveMemoryBudget(s)];
}

function evalTools(s: GoldenEvalScenario): {
  checks: GoldenEvalCheckResult[];
  tools: readonly ObservedToolCall[];
} {
  const mode = s.tier0.mode;
  if (
    mode === "voice_turn_schema_and_parse" ||
    mode === "destructive_confirmation_gate"
  ) {
    const allowed = ctxArr(s.context.allowedTools);
    const schema = buildVoiceLiveTurnOutputSchema(allowed);
    const { parsed, tools } = parseTurnTools(
      ctxStr(s.context.mockStructuredTurn),
      allowed,
    );
    const bad =
      '{"speech":"x","tool_calls":[{"name":"bad","arguments_json":"{}"}]}';
    const rej = parseVoiceLiveTurnOutput(bad, new Set(allowed)) === undefined;
    const ok = Boolean(schema.required) && parsed !== undefined && rej;
    return {
      checks: [mkEvalCheck("voice_live_turn_schema_parse", ok, "Parsed")],
      tools,
    };
  }
  if (mode === "outcome_unknown_policy_check") {
    const split = assembleExecutionContextDeveloperInstructions({
      contextKind: "alter_ego",
      agentName: "Linger",
      agentActorId: "actor:l",
      agentType: "anotherme",
      sponsor: EVAL_SPONSOR,
      taskId: "t1",
      connectedApps: true,
      connectedAppKeys: ["gmail"],
      connectableAppKeys: ["gmail"],
      instructionTier: "compact",
    });
    const ok = (split.static ?? "").includes(
      "Never rerun a connected app write whose outcome is unknown",
    );
    return {
      checks: [mkEvalCheck("outcome_unknown_policy", ok, "No blind retry")],
      tools: [],
    };
  }
  if (mode === "teamhub_cli_hygiene_check") {
    const bad = checkTeamhubCliHygiene([ctxStr(s.context.badChainedCommand)]);
    return {
      checks: [mkEvalCheck("chained_teamhub_rejected", !bad.passed, "Blocked")],
      tools: [],
    };
  }
  const cw = s.tier0.contextWindow ?? 32_768;
  const maxMin = MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW;
  const ok =
    instructionTierForContextWindow(cw) === "minimal" &&
    instructionTierForContextWindow(maxMin) === "minimal" &&
    instructionTierForContextWindow(maxMin + 1) === "compact";
  return {
    checks: [mkEvalCheck("minimal_64k_tier_threshold", ok, `cw=${String(cw)}`)],
    tools: [],
  };
}

async function evalContinuation(
  s: GoldenEvalScenario,
): Promise<GoldenEvalCheckResult[]> {
  if (s.tier0.mode === "restart_resume_variant_a_and_b") {
    const inboxId = ctxStr(s.context.inboxId, "room:r1");
    const msgs = s.context.recentMessages as readonly {
      messageId: string;
      createdAt: string;
      author: string;
      authorKind: "user" | "agent" | "system";
      body: string;
    }[];
    const base = {
      recoveryContext: s.context.recoveryContext as RunRecoveryContext,
      firstSessionRun: false,
      inboxIds: [inboxId],
      recentMessages: { inboxId, messages: msgs },
    };
    const b = renderRestartRecoveryReminder({ ...base, runtimeType: "claude" });
    const a = renderRestartRecoveryReminder({ ...base, runtimeType: "pi" });
    const ok =
      shouldAttachRecentMessagesForRecovery(false, "claude") &&
      !shouldAttachRecentMessagesForRecovery(false, "pi") &&
      b.includes("<recent_messages") &&
      !a.includes("<recent_messages");
    return [mkEvalCheck("restart_resume_variant_parity", ok, "A/B verified")];
  }
  if (s.tier0.mode === "task_callback_reply_guard") {
    const cb = mkEvalMessage("cb1", "done", {
      visibilityKind: "background_callback",
      acceptedNotification: {
        inboxId: `taskmeta:${ctxStr(s.context.taskId, "t1")}`,
        messages: [],
      },
    });
    const dec = await runReplyGuardBeforeStop({
      roomId: ctxStr(s.context.roomId, "room_cb"),
      msg: cb,
      replied: false,
      runId: "r_cb",
    });
    const ok =
      dec.decision.action === "block" &&
      dec.decision.reason === TASK_REPORT_REMINDER;
    return [mkEvalCheck("task_callback_delivery_guard", ok, "Blocked silent")];
  }
  if (s.tier0.mode === "context_restart_durable_hydration") {
    return [await runContinuationHydrationCheck(s)];
  }
  return [];
}

function evalVoice(s: GoldenEvalScenario): {
  checks: GoldenEvalCheckResult[];
  tools: readonly ObservedToolCall[];
} {
  if (s.tier0.mode === "cascaded_voice_live_stream_and_tokens") {
    const ext = new StreamingJsonStringFieldExtractor("speech");
    const streamed = ctxArr(s.context.streamChunks)
      .map((c) => ext.push(c))
      .join("");
    const prompt = buildCascadedVoicePrompt(
      ctxArr(s.context.contextToolNames),
      ctxStr(s.context.baseInstructions),
    );
    const b = checkTokenBudget(
      "cascaded_voice_live_pre_turn_tokens",
      estimateBilingualTokens(prompt),
      s.tier0.tokenCeiling ?? 3200,
      s.tier0.targetTokenCeiling ?? 1500,
    );
    return {
      checks: [
        mkEvalCheck(
          "streaming_speech_extractor",
          streamed === s.referenceOutput,
          "Exact",
        ),
        mkEvalCheck(b.label, b.passed, b.detail, b.actualTokens),
      ],
      tools: [],
    };
  }
  if (s.tier0.mode === "voice_speed_and_verbatim_reading") {
    const { parsed, tools } = parseTurnTools(
      ctxStr(s.context.mockStructuredTurn),
      ctxArr(s.context.allowedTools),
    );
    const ok = parsed !== undefined && tools[0]?.name === "set_speed";
    return {
      checks: [mkEvalCheck("voice_set_speed_parse", ok, "Parsed set_speed")],
      tools,
    };
  }
  return { checks: [], tools: [] };
}

/** Runs one scenario through real product Tier 0 checks + deterministic rubric grading. */
export async function runTier0Scenario(
  s: GoldenEvalScenario,
): Promise<GoldenEvalScenarioResult> {
  const started = performance.now();
  let extra: GoldenEvalCheckResult[];
  let tools: readonly ObservedToolCall[] = (s.rubric.expectedTools ?? []).map(
    (name) => ({ name }),
  );
  if (s.dimension === "planning") extra = await evalPlanning(s);
  else if (s.dimension === "memory_recall") extra = evalMemory(s);
  else if (s.dimension === "tool_selection") {
    const r = evalTools(s);
    extra = r.checks;
    if (
      s.tier0.mode === "voice_turn_schema_and_parse" ||
      s.tier0.mode === "destructive_confirmation_gate"
    ) {
      tools = r.tools;
    }
  } else if (s.dimension === "continuation") extra = await evalContinuation(s);
  else if (s.dimension === "voice_dictation") {
    const r = evalVoice(s);
    extra = r.checks;
    if (s.tier0.mode === "voice_speed_and_verbatim_reading") tools = r.tools;
  } else {
    extra = probeCompactionBudgets(s);
  }
  const latency = Number((performance.now() - started).toFixed(2));
  const cli = ctxArr(s.context.expectedCliCommands);
  const graded = gradeScenarioOutput(s, s.referenceOutput, latency, tools, cli);
  const checks = [...extra, ...graded.checks];
  const score = Number(
    (checks.reduce((a, c) => a + c.score, 0) / checks.length).toFixed(4),
  );
  return { ...graded, passed: checks.every((c) => c.passed), score, checks };
}

/** Executes the full 30-scenario Tier 0 deterministic Golden Eval v1 suite. */
export async function runTier0GoldenEvalSuite(opts?: {
  readonly commitSha?: string;
  readonly modelId?: string;
}): Promise<GoldenEvalScorecard> {
  const scenarios = loadAllGoldenScenarios();
  const results: GoldenEvalScenarioResult[] = [];
  for (const s of scenarios) results.push(await runTier0Scenario(s));
  return buildGoldenEvalScorecard({
    tier: "tier0",
    commitSha: opts?.commitSha ?? "local-dev",
    modelId: opts?.modelId ?? "tier0-deterministic",
    tokenMetrics: measureBaselineTokens(scenarios),
    scenarios: results,
  });
}
