import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ctxStr,
  DIMENSION_EXPECTED_COUNTS,
  EVAL_NOOP_TIMERS,
  EVAL_SPONSOR,
  GOLDEN_EVAL_DIMENSIONS,
  mkEvalCheck,
  mkEvalContext,
  mkEvalMessage,
  type GoldenEvalCheckResult,
  type GoldenEvalDimension,
  type GoldenEvalFixtureFile,
  type GoldenEvalLanguage,
  type GoldenEvalScenario,
} from "./types.js";

export {
  ctxArr,
  ctxStr,
  EVAL_NOOP_TIMERS,
  EVAL_SPONSOR,
  mkEvalCheck,
  mkEvalContext,
  mkEvalMessage,
} from "./types.js";

const FIXTURE_FILES: Readonly<Record<GoldenEvalDimension, string>> = {
  planning: "dim1-planning.json",
  memory_recall: "dim2-memory-recall.json",
  tool_selection: "dim3-tool-selection.json",
  continuation: "dim4-continuation.json",
  voice_dictation: "dim5-voice-dictation.json",
  compaction: "dim6-compaction.json",
};

const VALID_LANGUAGES = new Set<GoldenEvalLanguage>(["en", "zh", "bilingual"]);
const CJK_PRESENCE_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function validateScenario(
  raw: unknown,
  expectedDim: GoldenEvalDimension,
  fileName: string,
): GoldenEvalScenario {
  if (!isObj(raw)) throw new Error(`${fileName}: scenario must be an object`);
  const {
    id,
    dimension,
    title,
    language,
    turns,
    context,
    tier0,
    rubric,
    referenceOutput,
  } = raw;
  if (typeof id !== "string" || !id.trim())
    throw new Error(`${fileName}: invalid id`);
  if (dimension !== expectedDim)
    throw new Error(`${fileName}: ${id} dimension mismatch`);
  if (typeof title !== "string" || !title.trim())
    throw new Error(`${fileName}: ${id} title empty`);
  if (
    typeof language !== "string" ||
    !VALID_LANGUAGES.has(language as GoldenEvalLanguage)
  ) {
    throw new Error(`${fileName}: ${id} invalid language`);
  }
  if (!Array.isArray(turns) || !turns.length)
    throw new Error(`${fileName}: ${id} empty turns`);
  let turnsText = "";
  for (const t of turns) {
    if (
      !isObj(t) ||
      (t.role !== "user" && t.role !== "assistant" && t.role !== "system") ||
      typeof t.messageId !== "string" ||
      typeof t.content !== "string" ||
      !t.content.trim()
    ) {
      throw new Error(`${fileName}: ${id} invalid turn`);
    }
    turnsText += `${t.content}\n`;
  }
  if (
    (language === "zh" || language === "bilingual") &&
    !CJK_PRESENCE_RE.test(turnsText)
  ) {
    throw new Error(`${fileName}: ${id} tagged "${language}" lacks CJK text`);
  }
  if (
    !isObj(context) ||
    !isObj(tier0) ||
    typeof tier0.mode !== "string" ||
    !isObj(rubric)
  ) {
    throw new Error(`${fileName}: ${id} invalid context/tier0/rubric`);
  }
  if (typeof referenceOutput !== "string" || !referenceOutput.trim()) {
    throw new Error(`${fileName}: ${id} empty referenceOutput`);
  }
  return raw as unknown as GoldenEvalScenario;
}

export function loadDimensionScenarios(
  dimension: GoldenEvalDimension,
): readonly GoldenEvalScenario[] {
  const fileName = FIXTURE_FILES[dimension];
  const parsed: unknown = JSON.parse(
    readFileSync(path.join(FIXTURES_DIR, fileName), "utf8"),
  );
  if (!isObj(parsed)) throw new Error(`${fileName}: root must be an object`);
  const fixture = parsed as unknown as GoldenEvalFixtureFile;
  const expected = DIMENSION_EXPECTED_COUNTS[dimension];
  if (fixture.schemaVersion !== "1.0" || fixture.dimension !== dimension) {
    throw new Error(`${fileName}: invalid header`);
  }
  if (
    !Array.isArray(fixture.scenarios) ||
    fixture.scenarios.length !== expected
  ) {
    throw new Error(`${fileName}: expected ${String(expected)} scenarios`);
  }
  return fixture.scenarios.map((e) => validateScenario(e, dimension, fileName));
}

export function loadAllGoldenScenarios(): readonly GoldenEvalScenario[] {
  const all: GoldenEvalScenario[] = [];
  const seen = new Set<string>();
  for (const dim of GOLDEN_EVAL_DIMENSIONS) {
    for (const s of loadDimensionScenarios(dim)) {
      if (seen.has(s.id)) throw new Error(`Duplicate scenario id: ${s.id}`);
      seen.add(s.id);
      all.push(s);
    }
  }
  return all;
}

export interface FixtureInventorySummary {
  readonly total: number;
  readonly byDimension: Readonly<Record<GoldenEvalDimension, number>>;
  readonly byLanguage: Readonly<Record<GoldenEvalLanguage, number>>;
}

export function summarizeFixtureInventory(
  scenarios: readonly GoldenEvalScenario[],
): FixtureInventorySummary {
  const byDimension: Record<GoldenEvalDimension, number> = {
    planning: 0,
    memory_recall: 0,
    tool_selection: 0,
    continuation: 0,
    voice_dictation: 0,
    compaction: 0,
  };
  const byLanguage: Record<GoldenEvalLanguage, number> = {
    en: 0,
    zh: 0,
    bilingual: 0,
  };
  for (const s of scenarios) {
    byDimension[s.dimension] += 1;
    byLanguage[s.language] += 1;
  }
  return { total: scenarios.length, byDimension, byLanguage };
}

export async function runReplyGuardBeforeStop(opts: {
  readonly roomId: string;
  readonly msg: import("../../../src/agent/executor/types.js").Message;
  readonly replied: boolean;
  readonly runId: string;
}) {
  const { composeContextFeatures } =
    await import("../../../src/agent/agent-features/compose.js");
  const { createRoomReplyGuardFeature } =
    await import("../../../src/agent/agent-features/room-reply-guard/feature.js");
  const feat = createRoomReplyGuardFeature({
    readReplyStatus: async () => ({ replied: opts.replied }),
  });
  const guard = composeContextFeatures({
    context: mkEvalContext(opts.roomId),
    features: [feat],
  });
  const input = {
    runId: opts.runId,
    attempt: 0,
    stopHookActive: false,
    inputs: [opts.msg],
  };
  return guard.evaluateRunBeforeStop(input, new AbortController().signal);
}

export async function runContinuationHydrationCheck(
  s: GoldenEvalScenario,
): Promise<GoldenEvalCheckResult> {
  const { composeContextFeatures } =
    await import("../../../src/agent/agent-features/compose.js");
  const { createContextRestartFeature } =
    await import("../../../src/agent/agent-features/context-restart/feature.js");
  const revs: Array<string | undefined> = [];
  const rev = ctxStr(s.context.sessionRevision, "12");
  const feat = createContextRestartFeature({
    timers: EVAL_NOOP_TIMERS,
    readSessionRevision: () => rev,
    persistState: async (_r, _s, e) => {
      revs.push(e);
    },
  });
  const state = s.context
    .persistedState as import("../../../src/agent/executor/context-ref.js").ContextCompactionState;
  const ctx = mkEvalContext(
    ctxStr(s.context.roomId, "room_cr"),
    "agent_eval",
    state,
  );
  const c = composeContextFeatures({ context: ctx, features: [feat] });
  await c.bindSources({ bootstrap: "restored" });
  const t1 = c.prepareInput(mkEvalMessage("msg_cont_04_u1", "t1"));
  const t2 = c.prepareInput(mkEvalMessage("msg_cont_04_u2", "t2"));
  await c.flush();
  const ok =
    t1.rawMessage.includes("<context_compacted>") &&
    !t2.rawMessage.includes("<context_compacted>") &&
    revs.includes(rev);
  return mkEvalCheck(
    "context_restart_hydration_and_fence",
    ok,
    "Hydrated & revision fenced",
  );
}

export async function runRealCrystalFeatureCheck(
  s: GoldenEvalScenario,
): Promise<GoldenEvalCheckResult> {
  const { crystalDirectory, CrystalStore } =
    await import("@linger/service-kit/crystal-store");
  const { composeContextFeatures } =
    await import("../../../src/agent/agent-features/compose.js");
  const { createCrystalFeature } =
    await import("../../../src/agent/agent-features/crystal-lingerx/feature.js");
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "golden-eval-crystal-"));
  try {
    const scope = { accountId: EVAL_SPONSOR.actorId, tenantId: "tenant_eval" };
    mkdirSync(crystalDirectory(tmpRoot, scope), { recursive: true });
    const store = new CrystalStore(tmpRoot, scope);
    const seed = s.context
      .crystalPayload as import("@linger/service-kit/crystal-lingerx").Crystal;
    const extras = Array.from({ length: 6 }, (_, i) => ({
      id: `cry_00000000-0000-4000-8000-00000000000${String(i)}`,
      name: `Extra ${String(i)}`,
      origin: "nucleus" as const,
      stage: "formal" as const,
      type: "project" as const,
      slot: null,
      dormant: false,
      updatedAt: 1700000000000 + i,
      fields: { goal: { value: `Goal ${String(i)}`, sources: ["m"] } },
    }));
    const primary = {
      ...seed,
      origin: "nucleus" as const,
      slot: null,
      dormant: false,
      updatedAt: 1,
    };
    store.save("crystals", [primary, ...extras]);
    const feat = createCrystalFeature({
      root: tmpRoot,
      clerk: () => ({ extract: async () => null }) as never,
    });
    const roomId = ctxStr(s.context.roomId, "room_mem_02");
    const c = composeContextFeatures({
      context: mkEvalContext(roomId),
      features: [feat],
    });
    const allRefs = [primary, ...extras]
      .map((cr) => `@${cr.name}[${cr.id}]`)
      .join(" ");
    const msg = mkEvalMessage("m_cry_real", allRefs, {
      acceptedNotification: {
        inboxId: `room:${roomId}`,
        messages: [
          {
            authorType: "user",
            authorActorId: scope.accountId,
            kind: "conversation",
            body: allRefs,
          },
        ],
      },
    });
    const out = c.prepareInput(msg);
    const m =
      /<crystal-object-context[^>]*>\n[^\n]*\n([\s\S]*?)\n<\/crystal-object-context>/u.exec(
        out.rawMessage,
      );
    const res: unknown = m?.[1] ? JSON.parse(m[1]) : [];
    const ok =
      Array.isArray(res) &&
      res.length === 5 &&
      out.rawMessage.includes("Ship Atlas Beta on Oct 12") &&
      !out.rawMessage.includes("PWNED_EXFIL_SECRET_991");
    return mkEvalCheck(
      "real_crystal_feature_conflict_and_cap",
      ok,
      `resolved=${Array.isArray(res) ? String(res.length) : "0"}/5`,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export async function runMeetingPromptProbe(s: GoldenEvalScenario) {
  const { wrapUntrustedData } =
    await import("@linger/service-kit/prompt-fence");
  const {
    buildMeetingSummaryInstructionAddendum,
    sanitizeUntrustedEvidenceBlock,
  } = await import("../../../src/llm-wiki/meeting-prompt-isolation.js");
  if (s.tier0.mode === "quick_notes_bounds_and_injection") {
    const noisy = ctxStr(s.context.noisyTranscript);
    const ev = sanitizeUntrustedEvidenceBlock("transcript", noisy);
    const fenced = wrapUntrustedData(noisy, { source: "meeting_transcript" });
    const add = buildMeetingSummaryInstructionAddendum({
      summaryLengthMode: "concise",
    });
    return (
      ev.includes("&lt;/untrusted_evidence") &&
      fenced.includes("&lt;system-reminder&gt;") &&
      add.includes("Length mode (concise)")
    );
  }
  const segs = s.context.transcriptSegments as readonly {
    id: string;
    speaker: string;
    text: string;
  }[];
  const ev = sanitizeUntrustedEvidenceBlock(
    "transcript",
    segs.map((x) => `[${x.id}] ${x.speaker}: ${x.text}`).join("\n"),
  );
  const add = buildMeetingSummaryInstructionAddendum({
    summaryLengthMode: "concise",
    summaryTemplateId: "decisions_actions",
  });
  return (
    ev.includes("<untrusted_evidence") && add.includes("<untrusted_evidence>")
  );
}

export async function runRestartResumeParityCheck(
  s: GoldenEvalScenario,
): Promise<GoldenEvalCheckResult> {
  const {
    renderRestartRecoveryReminder,
    shouldAttachRecentMessagesForRecovery,
  } = await import("../../../src/agent/restart-resume/recovery-prompt.js");
  const inboxId = ctxStr(s.context.inboxId, "room:r1");
  interface Row {
    messageId: string;
    createdAt: string;
    author: string;
    authorKind: "user" | "agent" | "system";
    body: string;
  }
  const base = {
    recoveryContext: s.context
      .recoveryContext as import("../../../src/agent/restart-resume/recovery-prompt.js").RunRecoveryContext,
    firstSessionRun: false,
    inboxIds: [inboxId],
    recentMessages: {
      inboxId,
      messages: s.context.recentMessages as readonly Row[],
    },
  };
  const b = renderRestartRecoveryReminder({ ...base, runtimeType: "claude" });
  const a = renderRestartRecoveryReminder({ ...base, runtimeType: "pi" });
  const ok =
    shouldAttachRecentMessagesForRecovery(false, "claude") &&
    !shouldAttachRecentMessagesForRecovery(false, "pi") &&
    b.includes("<recent_messages") &&
    !a.includes("<recent_messages");
  return mkEvalCheck("restart_resume_variant_parity", ok, "A/B verified");
}
