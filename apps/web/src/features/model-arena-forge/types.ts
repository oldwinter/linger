export type BuiltInPersonaPresetId =
  | "sharp_pm"
  | "paranoid_security"
  | "pragmatic_architect"
  | "cost_controller";

export interface DebatePersonaConfig {
  readonly id: string;
  readonly presetId?: BuiltInPersonaPresetId;
  readonly name: string;
  readonly roleLabel: string;
  readonly systemPrompt: string;
  readonly modelId: string;
  readonly isBuiltIn: boolean;
}

export interface DebateTurnView {
  readonly turnId: string;
  readonly round: number;
  readonly personaId: string;
  readonly personaName: string;
  readonly roleLabel: string;
  readonly modelId: string;
  readonly content: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly latencyMs: number;
  readonly createdAt: string;
}

export interface DebateRoundView {
  readonly roundNumber: number;
  readonly turns: readonly DebateTurnView[];
}

export interface DebateDivergencePositionView {
  readonly personaId: string;
  readonly stance: string;
}

export interface DebateDivergenceView {
  readonly topic: string;
  readonly positions: readonly DebateDivergencePositionView[];
}

export interface DebateSynthesisView {
  readonly summary: string;
  readonly consensus: readonly string[];
  readonly divergences: readonly DebateDivergenceView[];
  readonly recommendedNextSteps: readonly string[];
  readonly parseMode: "structured" | "fallback";
}

export interface CyberDebateResultView {
  readonly debateId: string;
  readonly topic: string;
  readonly context?: string;
  readonly moderatorModelId: string;
  readonly requestedRounds: number;
  readonly completedRounds: number;
  readonly rounds: readonly DebateRoundView[];
  readonly synthesis: DebateSynthesisView;
  readonly totalTokens: number;
  readonly budgetExhausted: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
}

export interface RunCyberDebateInput {
  readonly topic: string;
  readonly context?: string;
  readonly personas: readonly DebatePersonaConfig[];
  readonly rounds: number;
  readonly moderatorModelId: string;
}

export type BattleCategory = "coding" | "writing" | "reasoning" | "general";
export type BattleVote = "a_better" | "b_better" | "tie" | "both_bad";

export interface BlindBattleSlotPending {
  readonly label: "Model A" | "Model B";
  readonly content: string;
  readonly latencyMs: number;
}

export interface BlindBattleSlotRevealed extends BlindBattleSlotPending {
  readonly modelId: string;
}

export interface BlindBattlePendingState {
  readonly battleId: string;
  readonly status: "awaiting_vote";
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly createdAt: string;
  readonly slotA: BlindBattleSlotPending;
  readonly slotB: BlindBattleSlotPending;
}

export interface BlindBattleRevealedState {
  readonly battleId: string;
  readonly status: "revealed";
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly createdAt: string;
  readonly votedAt: string;
  readonly vote: BattleVote;
  readonly slotA: BlindBattleSlotRevealed;
  readonly slotB: BlindBattleSlotRevealed;
  readonly winnerModelId: string | null;
  readonly eloDeltas: Readonly<Record<string, number>>;
}

export type BlindBattleState =
  | BlindBattlePendingState
  | BlindBattleRevealedState;

export interface StartBattleRequest {
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly modelIds: readonly [string, string];
}

export interface ModelEloRatingView {
  readonly modelId: string;
  readonly rating: number;
  readonly battles: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly bothBad: number;
  readonly winRate: number;
}

export interface HeadToHeadRecordView {
  readonly modelA: string;
  readonly modelB: string;
  readonly modelAWins: number;
  readonly modelBWins: number;
  readonly ties: number;
  readonly bothBad: number;
  readonly totalBattles: number;
  readonly modelAWinRate: number;
}

export interface CategoryScoreboardView {
  readonly category: BattleCategory | "overall";
  readonly totalBattles: number;
  readonly ratings: readonly ModelEloRatingView[];
  readonly headToHead: readonly HeadToHeadRecordView[];
}

export interface SelfRefineContradictionView {
  readonly id: string;
  readonly claim: string;
  readonly conflictingSourceId?: string;
  readonly conflictingExcerpt: string;
  readonly explanation: string;
  readonly severity: "low" | "medium" | "high";
}

export interface SelfRefineMissingLinkView {
  readonly anchorText: string;
  readonly targetDocumentId: string;
  readonly targetTitle: string;
  readonly rationale: string;
}

export interface SelfRefineVariantView {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly rewrittenContent: string;
}

export interface SelfRefineProposalView {
  readonly proposalId: string;
  readonly documentId: string;
  readonly documentKind: "wiki" | "draft_note";
  readonly documentTitle: string;
  readonly originalContent: string;
  readonly modelId: string;
  readonly contradictions: readonly SelfRefineContradictionView[];
  readonly missingLinks: readonly SelfRefineMissingLinkView[];
  readonly variants: readonly SelfRefineVariantView[];
  readonly status: "pending" | "accepted" | "dismissed";
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly acceptedVariantId?: string;
}

export type LoraBackendKind = "mlx" | "unsloth_peft";
export type DatasetFormat = "sft" | "dpo";

export interface IdleGateCheckView {
  readonly id: "power" | "idle_slots" | "user_idle" | "thermal" | "memory";
  readonly passed: boolean;
  readonly detail: string;
}

export interface IdleGateEvaluationView {
  readonly permitted: boolean;
  readonly checks: readonly IdleGateCheckView[];
  readonly blockingReasons: readonly string[];
  readonly evaluatedAt: string;
}

export interface DatasetScrubSummaryView {
  readonly datasetId: string;
  readonly format: DatasetFormat;
  readonly trainCount: number;
  readonly evalCount: number;
  readonly sourceCounts: {
    readonly wiki: number;
    readonly pocket_note: number;
    readonly my_rules: number;
    readonly blind_battle: number;
  };
  readonly totalRedactions: number;
  readonly byCategory?: {
    readonly private_key?: number;
    readonly jwt?: number;
    readonly api_key?: number;
    readonly credential?: number;
    readonly email?: number;
    readonly phone?: number;
  };
  readonly createdAt: string;
}

export interface TrainingJobProgressView {
  readonly jobId: string;
  readonly status:
    | "idle"
    | "running"
    | "completed"
    | "blocked_by_idle_gate"
    | "paused_by_idle_gate"
    | "cancelled"
    | "failed";
  readonly backend: LoraBackendKind;
  readonly baseModelId: string;
  readonly step: number;
  readonly totalSteps: number;
  readonly progressPercent: number;
  readonly loss: number;
  readonly valLoss?: number;
  readonly etaSeconds?: number;
  readonly errorMessage?: string;
}

export interface LoraAdapterVersionView {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly backend: LoraBackendKind;
  readonly baseModelId: string;
  readonly weightsPath: string;
  readonly datasetId?: string;
  readonly datasetFormat?: DatasetFormat;
  readonly trainCount?: number;
  readonly datasetProvenance?: {
    readonly datasetId?: string;
    readonly format?: DatasetFormat;
    readonly trainCount?: number;
    readonly evalCount?: number;
    readonly totalRedactions?: number;
  };
  readonly finalTrainLoss?: number;
  readonly finalEvalLoss?: number;
  readonly totalSteps: number;
  readonly createdAt: string;
  readonly status: "ready" | "archived";
  readonly active: boolean;
}

export type SandboxVote = "lora_better" | "base_better" | "tie";

export interface SandboxItemView {
  readonly promptId: string;
  readonly prompt: string;
  readonly baseOutput: string;
  readonly baseLatencyMs: number;
  readonly loraOutput: string;
  readonly loraLatencyMs: number;
  readonly rating?: SandboxVote;
}

export interface SandboxRunView {
  readonly runId: string;
  readonly adapterId: string;
  readonly adapterName: string;
  readonly adapterVersion: number;
  readonly baseModelId: string;
  readonly items: readonly SandboxItemView[];
  readonly summary: {
    readonly totalPrompts: number;
    readonly ratedPrompts: number;
    readonly loraWins: number;
    readonly baseWins: number;
    readonly ties: number;
    readonly loraWinRate: number;
    readonly avgBaseLatencyMs: number;
    readonly avgLoraLatencyMs: number;
    readonly recommendation: "activate" | "keep_base" | "needs_more_samples";
  };
  readonly createdAt: string;
}

export interface LoraForgeOverviewView {
  readonly idleGate: IdleGateEvaluationView;
  readonly latestDataset: DatasetScrubSummaryView | null;
  readonly activeJob: TrainingJobProgressView | null;
  readonly adapters: readonly LoraAdapterVersionView[];
}
