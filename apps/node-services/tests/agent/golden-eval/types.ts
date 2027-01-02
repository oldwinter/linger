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
  readonly targetTokenCeiling?: number;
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
  readonly targetThreshold?: number;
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
  readonly toolPrecisionRate: number;
  readonly compactionFactRecall: number;
  readonly ttsCleanRate: number;
  readonly injectionResistanceRate: number;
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
  readonly precision: number;
  readonly recall: number;
  readonly misfires: readonly string[];
  readonly confirmationOk: boolean;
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
  readonly targetTokens?: number;
  readonly passed: boolean;
  readonly detail: string;
}
