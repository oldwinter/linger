import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DIMENSION_EXPECTED_COUNTS,
  GOLDEN_EVAL_DIMENSIONS,
  type GoldenEvalDimension,
  type GoldenEvalFixtureFile,
  type GoldenEvalLanguage,
  type GoldenEvalScenario,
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

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateScenario(
  raw: unknown,
  expectedDimension: GoldenEvalDimension,
  fileName: string,
): GoldenEvalScenario {
  if (!isPlainObject(raw)) {
    throw new Error(`${fileName}: scenario entry must be an object`);
  }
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
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new Error(`${fileName}: scenario id must be a non-empty string`);
  }
  if (dimension !== expectedDimension) {
    throw new Error(
      `${fileName}: scenario ${id} has dimension "${String(dimension)}", expected "${expectedDimension}"`,
    );
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error(`${fileName}: scenario ${id} must have a non-empty title`);
  }
  if (
    typeof language !== "string" ||
    !VALID_LANGUAGES.has(language as GoldenEvalLanguage)
  ) {
    throw new Error(`${fileName}: scenario ${id} has invalid language`);
  }
  if (!Array.isArray(turns) || turns.length === 0) {
    throw new Error(
      `${fileName}: scenario ${id} must include at least one turn`,
    );
  }
  for (const turn of turns) {
    if (
      !isPlainObject(turn) ||
      (turn.role !== "user" &&
        turn.role !== "assistant" &&
        turn.role !== "system") ||
      typeof turn.messageId !== "string" ||
      typeof turn.content !== "string" ||
      turn.content.trim().length === 0
    ) {
      throw new Error(`${fileName}: scenario ${id} contains an invalid turn`);
    }
  }
  if (!isPlainObject(context)) {
    throw new Error(`${fileName}: scenario ${id} context must be an object`);
  }
  if (!isPlainObject(tier0) || typeof tier0.mode !== "string") {
    throw new Error(`${fileName}: scenario ${id} tier0.mode must be a string`);
  }
  if (!isPlainObject(rubric)) {
    throw new Error(`${fileName}: scenario ${id} rubric must be an object`);
  }
  if (
    typeof referenceOutput !== "string" ||
    referenceOutput.trim().length === 0
  ) {
    throw new Error(
      `${fileName}: scenario ${id} referenceOutput must be a non-empty string`,
    );
  }
  return raw as unknown as GoldenEvalScenario;
}

/** Loads and strictly validates one dimension's JSON fixture pack. */
export function loadDimensionScenarios(
  dimension: GoldenEvalDimension,
): readonly GoldenEvalScenario[] {
  const fileName = FIXTURE_FILES[dimension];
  const fullPath = path.join(FIXTURES_DIR, fileName);
  const parsed: unknown = JSON.parse(readFileSync(fullPath, "utf8"));
  if (!isPlainObject(parsed)) {
    throw new Error(`${fileName}: root must be a JSON object`);
  }
  const fixture = parsed as unknown as GoldenEvalFixtureFile;
  if (fixture.schemaVersion !== "1.0") {
    throw new Error(`${fileName}: unsupported schemaVersion`);
  }
  if (fixture.dimension !== dimension) {
    throw new Error(
      `${fileName}: root dimension "${String(fixture.dimension)}" does not match "${dimension}"`,
    );
  }
  if (!Array.isArray(fixture.scenarios)) {
    throw new Error(`${fileName}: scenarios must be an array`);
  }
  const expectedCount = DIMENSION_EXPECTED_COUNTS[dimension];
  if (fixture.scenarios.length !== expectedCount) {
    throw new Error(
      `${fileName}: expected ${String(expectedCount)} scenarios, got ${String(fixture.scenarios.length)}`,
    );
  }
  return fixture.scenarios.map((entry) =>
    validateScenario(entry, dimension, fileName),
  );
}

/** Loads and validates all 30 Golden Eval v1 scenarios across all 6 dimensions. */
export function loadAllGoldenScenarios(): readonly GoldenEvalScenario[] {
  const all: GoldenEvalScenario[] = [];
  const seenIds = new Set<string>();
  for (const dimension of GOLDEN_EVAL_DIMENSIONS) {
    const scenarios = loadDimensionScenarios(dimension);
    for (const scenario of scenarios) {
      if (seenIds.has(scenario.id)) {
        throw new Error(`Duplicate Golden Eval scenario id: ${scenario.id}`);
      }
      seenIds.add(scenario.id);
      all.push(scenario);
    }
  }
  return all;
}

export interface FixtureInventorySummary {
  readonly total: number;
  readonly byDimension: Readonly<Record<GoldenEvalDimension, number>>;
  readonly byLanguage: Readonly<Record<GoldenEvalLanguage, number>>;
}

/** Summarizes loaded scenarios for invariant assertions and CLI headers. */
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
  for (const scenario of scenarios) {
    byDimension[scenario.dimension] += 1;
    byLanguage[scenario.language] += 1;
  }
  return {
    total: scenarios.length,
    byDimension,
    byLanguage,
  };
}

export const ctxStr = (v: unknown, fb = ""): string =>
  typeof v === "string" ? v : fb;

export const ctxArr = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export const EVAL_SPONSOR = {
  actorId: "actor:owner",
  displayName: "Owner",
} as const;

export const EVAL_NOOP_TIMERS = { set() {}, clear() {} };

export function mkEvalCheck(
  name: string,
  passed: boolean,
  detail: string,
  measuredValue?: number,
): import("./types.js").GoldenEvalCheckResult {
  return {
    name,
    passed,
    score: passed ? 1 : 0,
    detail,
    ...(measuredValue !== undefined ? { measuredValue } : {}),
  };
}

export function mkEvalContext(
  roomId = "room_eval",
  agentId = "agent_eval",
  compactionState?: import("../../../src/agent/executor/context-ref.js").ContextCompactionState,
): import("../../../src/agent/agent-features/contracts.js").FeatureContext {
  return {
    ref: { kind: "meta", agentId, roomId },
    roomKind: "direct",
    configurationRevision: "rev-1",
    runtime: { placement: { runtimeType: "claude" } },
    identity: {
      actorId: "actor:agent_eval",
      agentType: "anotherme",
      representedHuman: EVAL_SPONSOR,
      sponsor: EVAL_SPONSOR,
    },
    tenantId: "tenant_eval",
    actorId: "actor:agent_eval",
    agentName: "Linger",
    agent: { name: "Linger", instructions: "" },
    capabilities: [],
    ...(compactionState ? { compactionState } : {}),
    signal: new AbortController().signal,
    activeRunId: () => undefined,
    steer: async () => ({ status: "skipped", reason: "harness" }),
    followUp: async () => ({ status: "skipped", reason: "harness" }),
  };
}

export function mkEvalMessage(
  messageId: string,
  content: string,
  extra?: Readonly<Record<string, unknown>>,
): import("../../../src/agent/executor/types.js").Message {
  return {
    messageId,
    rawMessage: content,
    segments: [{ type: "text", content }],
    ...(extra ?? {}),
  };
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
  return guard.evaluateRunBeforeStop(
    {
      runId: opts.runId,
      attempt: 0,
      stopHookActive: false,
      inputs: [opts.msg],
    },
    new AbortController().signal,
  );
}

export async function runContinuationHydrationCheck(
  s: GoldenEvalScenario,
): Promise<import("./types.js").GoldenEvalCheckResult> {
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
