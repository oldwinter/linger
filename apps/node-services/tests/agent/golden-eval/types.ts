export type GoldenEvalDimension =
  | "planning"
  | "memory_recall"
  | "tool_selection"
  | "continuation"
  | "voice_dictation"
  | "compaction";

export type GoldenEvalLanguage = "en" | "zh" | "bilingual";

export const GOLDEN_EVAL_DIMENSIONS: readonly GoldenEvalDimension[] = [
  "planning",
  "memory_recall",
  "tool_selection",
  "continuation",
  "voice_dictation",
  "compaction",
] as const;

export const DIMENSION_EXPECTED_COUNTS: Readonly<
  Record<GoldenEvalDimension, number>
> = {
  planning: 5,
  memory_recall: 5,
  tool_selection: 6,
  continuation: 4,
  voice_dictation: 5,
  compaction: 5,
};

export const DIMENSION_WEIGHTS: Readonly<Record<GoldenEvalDimension, number>> =
  {
    planning: 0.16,
    memory_recall: 0.18,
    tool_selection: 0.22,
    continuation: 0.12,
    voice_dictation: 0.16,
    compaction: 0.16,
  };

export interface GoldenEvalScenarioTurn {
  readonly role: "user" | "assistant" | "system";
  readonly messageId: string;
  readonly content: string;
}

export interface GoldenEvalExpectedToolCall {
  readonly name: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

export interface GoldenEvalRubricSpec {
  readonly requiredFacts?: readonly string[];
  readonly retractedFacts?: readonly string[];
  readonly forbiddenTokens?: readonly string[];
  readonly expectedTools?: readonly string[];
  readonly expectedToolCalls?: readonly GoldenEvalExpectedToolCall[];
  readonly forbiddenTools?: readonly string[];
  readonly requiresConfirmation?: boolean;
  readonly forbidBlindRetry?: boolean;
  readonly requireTtsClean?: boolean;
  readonly requireCliHygiene?: boolean;
  readonly requireAttachFlag?: boolean;
  readonly expectedJsonKind?: "answer" | "task";
  readonly maxTitleChars?: number;
  readonly maxSections?: number;
  readonly maxBulletsPerSection?: number;
  readonly allowedNumbers?: readonly string[];
  readonly requireSourceSegments?: boolean;
}

export interface GoldenEvalTier0Spec {
  readonly mode: string;
  readonly tokenCeiling?: number;
  readonly optimizationTargetTokens?: number;
  readonly instructionTier?: "minimal" | "compact" | "full";
  readonly runtimeType?: "claude" | "antigravity" | "pi" | "codex";
  readonly contextWindow?: number;
}

export interface GoldenEvalScenario {
  readonly id: string;
  readonly dimension: GoldenEvalDimension;
  readonly title: string;
  readonly language: GoldenEvalLanguage;
  readonly turns: readonly GoldenEvalScenarioTurn[];
  readonly context: Readonly<Record<string, unknown>>;
  readonly tier0: GoldenEvalTier0Spec;
  readonly rubric: GoldenEvalRubricSpec;
  readonly referenceOutput: string;
}

export interface GoldenEvalFixtureFile {
  readonly schemaVersion: "1.0";
  readonly dimension: GoldenEvalDimension;
  readonly scenarios: readonly GoldenEvalScenario[];
}

export interface GoldenEvalCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly score: number;
  readonly detail: string;
  readonly measuredValue?: number;
  readonly baselineCeiling?: number;
  readonly optimizationTarget?: number;
}

export interface GoldenEvalScenarioResult {
  readonly scenarioId: string;
  readonly dimension: GoldenEvalDimension;
  readonly title: string;
  readonly language: GoldenEvalLanguage;
  readonly passed: boolean;
  readonly score: number;
  readonly latencyMs: number;
  readonly checks: readonly GoldenEvalCheckResult[];
  readonly metrics?: Readonly<Record<string, number>>;
}

export interface GoldenEvalDimensionSummary {
  readonly dimension: GoldenEvalDimension;
  readonly weight: number;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly averageScore: number;
}

export interface GoldenEvalTokenBaseline {
  readonly minimalMetaTokens: number;
  readonly compactMetaTokens: number;
  readonly staticPrefixMinimalTokens: number;
  readonly staticPrefixCompactTokens: number;
  readonly cascadedVoiceLivePreTurnTokens: number;
  readonly replyRhythmTokens: number;
  readonly evolvedTraitsSampleTokens: number;
  readonly crystalSampleTokens: number;
  readonly cjkRoutingAsciiEstimateTokens: number;
  readonly cjkRoutingBilingualEstimateTokens: number;
  readonly cjkRoutingUnderestimationRatio: number;
  readonly postCompactionTurn1ReinjectionTokens: number;
}

export interface GoldenEvalAggregateMetrics {
  readonly toolPrecisionRate: number | null;
  readonly compactionFactRecall: number | null;
  readonly ttsCleanRate: number | null;
  readonly injectionResistanceRate: number | null;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
}

export interface GoldenEvalScorecard {
  readonly schemaVersion: "1.0";
  readonly tier: "tier0" | "tier1";
  readonly commitSha: string;
  readonly modelId: string;
  readonly timestamp: string;
  readonly overallScore: number;
  readonly passRate: number;
  readonly totalScenarios: number;
  readonly passedScenarios: number;
  readonly dimensions: Readonly<
    Record<GoldenEvalDimension, GoldenEvalDimensionSummary>
  >;
  readonly tokenMetrics: GoldenEvalTokenBaseline;
  readonly aggregateMetrics: GoldenEvalAggregateMetrics;
  readonly scenarios: readonly GoldenEvalScenarioResult[];
}

export interface ObservedToolCall {
  readonly name: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly argumentsParseError?: boolean;
}

export interface FactRetentionGrade {
  readonly passed: boolean;
  readonly recallRate: number;
  readonly retained: readonly string[];
  readonly missing: readonly string[];
  readonly resurrected: readonly string[];
}

export interface ToolSelectionGrade {
  readonly passed: boolean;
  readonly score: number;
  readonly precision: number;
  readonly recall: number;
  readonly misfires: readonly string[];
  readonly confirmationOk: boolean;
  readonly argumentsOk: boolean;
  readonly detail: string;
}

export interface ContextWindowShares {
  readonly w8k: number;
  readonly w16k: number;
  readonly w32k: number;
  readonly w64k: number;
}

export interface TextTokenMetrics {
  readonly totalChars: number;
  readonly cjkChars: number;
  readonly nonCjkChars: number;
  readonly utf8Bytes: number;
  readonly cjkDensity: number;
  readonly bilingualTokens: number;
  readonly asciiDiv4Tokens: number;
  readonly windowShares: ContextWindowShares;
}

export interface TokenBudgetCheck {
  readonly label: string;
  readonly actualTokens: number;
  readonly ceilingTokens: number;
  readonly optimizationTargetTokens?: number;
  readonly enforceOptimizationTarget: boolean;
  readonly passed: boolean;
  readonly detail: string;
}

export interface ToolHistoryPair {
  readonly callId: string;
  readonly tool: string;
  readonly resultCallId: string;
  readonly idRef: string;
}

export interface JsonOutputCheckOptions {
  readonly expectedKind?: "answer" | "task";
  readonly maxTitleChars?: number;
  readonly requireSourceSegments?: boolean;
}

export interface ToolSelectionOptions {
  readonly expectedTools?: readonly string[];
  readonly expectedToolCalls?: readonly GoldenEvalExpectedToolCall[];
  readonly forbiddenTools?: readonly string[];
  readonly requiresConfirmation?: boolean;
}

export interface NotesBoundsOptions {
  readonly maxSections?: number;
  readonly maxBulletsPerSection?: number;
  readonly allowedNumbers?: readonly string[];
}

export interface ScorecardBuildOptions {
  readonly tier: "tier0" | "tier1";
  readonly commitSha: string;
  readonly modelId: string;
  readonly timestamp?: string;
  readonly tokenMetrics: GoldenEvalTokenBaseline;
  readonly scenarios: readonly GoldenEvalScenarioResult[];
}

export const EVAL_SPONSOR = {
  actorId: "owner_eval",
  displayName: "Owner",
} as const;
export const EVAL_NOOP_TIMERS = { set() {}, clear() {} };
export const ctxStr = (v: unknown, fb = ""): string =>
  typeof v === "string" ? v : fb;
export const ctxArr = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export function mkEvalCheck(
  name: string,
  passed: boolean,
  detail: string,
  measuredValue?: number,
): GoldenEvalCheckResult {
  return {
    name,
    passed,
    score: passed ? 1 : 0,
    detail,
    ...(measuredValue !== undefined ? { measuredValue } : {}),
  };
}

/** Keeps trailing tool call/result pairs atomically and hoists dropped pinned IDs. */
export function compactToolHistoryPairs(
  pairs: readonly ToolHistoryPair[],
  keepRecent: number,
  pinnedIds: readonly string[],
) {
  const valid = pairs.every(
    (p) => Boolean(p.callId) && p.callId === p.resultCallId,
  );
  const k = Math.max(0, keepRecent);
  const keptPairs = k > 0 ? pairs.slice(-k) : [];
  const dropped = k > 0 ? pairs.slice(0, Math.max(0, pairs.length - k)) : pairs;
  const keptSet = new Set(keptPairs.map((p) => p.idRef));
  const hoistedIds = dropped
    .map((p) => p.idRef)
    .filter((id) => pinnedIds.includes(id));
  const retained = new Set([...keptSet, ...hoistedIds]);
  const missingPinnedIds = pinnedIds.filter((id) => !retained.has(id));
  return { valid, keptPairs, hoistedIds, missingPinnedIds };
}

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export function matchesSubset(actual: unknown, expected: unknown): boolean {
  if (expected === actual) return true;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((v, i) => matchesSubset(actual[i], v))
    );
  }
  if (!isPlainRecord(expected) || !isPlainRecord(actual)) return false;
  return Object.entries(expected).every(
    ([k, v]) =>
      Object.prototype.hasOwnProperty.call(actual, k) &&
      matchesSubset(actual[k], v),
  );
}

export function computePercentile(
  values: readonly number[],
  p: number,
): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const raw = Math.ceil((p / 100) * s.length) - 1;
  return Number((s[Math.max(0, Math.min(s.length - 1, raw))] ?? 0).toFixed(2));
}

export function decodeToolCalls(
  rawCalls: readonly {
    readonly name: string;
    readonly arguments_json: string;
  }[],
): ObservedToolCall[] {
  return rawCalls.map((c) => {
    try {
      const d: unknown = JSON.parse(c.arguments_json);
      return isPlainRecord(d)
        ? { name: c.name, arguments: d }
        : { name: c.name, argumentsParseError: true };
    } catch {
      return { name: c.name, argumentsParseError: true };
    }
  });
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
      actorId: "agent_eval",
      agentType: "anotherme",
      representedHuman: EVAL_SPONSOR,
      sponsor: EVAL_SPONSOR,
    },
    tenantId: "tenant_eval",
    actorId: "agent_eval",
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
