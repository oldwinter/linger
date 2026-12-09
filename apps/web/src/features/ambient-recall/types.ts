export type SentinelSourceKind =
  | "clipboard"
  | "downloads"
  | "terminal"
  | "browser";

export type SentinelDecisionAction = "quick_note_prompt" | "wake_another_me";
export type SentinelTriggerStatus = "pending" | "accepted" | "dismissed";

export interface QuietHoursConfig {
  readonly enabled: boolean;
  readonly start: string;
  readonly end: string;
}

export interface SentinelSourceSwitches {
  readonly clipboard: boolean;
  readonly downloads: boolean;
  readonly terminal: boolean;
  readonly browser: boolean;
}

export interface SentinelConfig {
  readonly enabled: boolean;
  readonly sources: SentinelSourceSwitches;
  readonly localModelUrl: string;
  readonly localModelId: string;
  readonly modelTimeoutMs: number;
  readonly confidenceThreshold: number;
  readonly defaultRuleCooldownMs: number;
  readonly maxTriggersPerHour: number;
  readonly minTriggerGapMs: number;
  readonly quietHours: QuietHoursConfig;
  readonly maxLedgerEntries: number;
}

export interface SentinelConfigPatch {
  readonly enabled?: boolean;
  readonly sources?: Partial<SentinelSourceSwitches>;
  readonly quietHours?: Partial<QuietHoursConfig>;
  readonly localModelUrl?: string;
  readonly localModelId?: string;
}

export interface FrequencyPredicate {
  readonly minOccurrences: number;
  readonly windowMs: number;
}

export interface CompiledRulePredicates {
  readonly sources: readonly SentinelSourceKind[];
  readonly keywords: readonly string[];
  readonly keywordGroups: readonly (readonly string[])[];
  readonly regexSources: readonly string[];
  readonly fileExtensions: readonly string[];
  readonly urlDomains: readonly string[];
  readonly requireTerminalError: boolean;
  readonly frequency?: FrequencyPredicate;
}

export interface CompiledRule {
  readonly id: string;
  readonly name: string;
  readonly naturalCondition: string;
  readonly preferredAction: SentinelDecisionAction;
  readonly enabled: boolean;
  readonly cooldownMs: number;
  readonly predicates: CompiledRulePredicates;
  readonly compiledAt: string;
}

export interface SentinelRuleDraft {
  readonly id: string;
  readonly name: string;
  readonly naturalCondition: string;
  readonly preferredAction: SentinelDecisionAction;
  readonly enabled: boolean;
  readonly sources?: readonly SentinelSourceKind[];
  readonly cooldownMs?: number;
}

export interface SentinelTriggerRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly source: SentinelSourceKind;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly decision: SentinelDecisionAction;
  readonly confidence: number;
  readonly summary: string;
  readonly suggestedAction: string;
  readonly reason: string;
  readonly matchedSignals: readonly string[];
  readonly status: SentinelTriggerStatus;
}

export interface SentinelStats {
  readonly eventsSeen: number;
  readonly silentlyDropped: number;
  readonly stage2Evaluated: number;
  readonly triggered: number;
  readonly quietHoursSuppressed: number;
  readonly cooldownSuppressed: number;
  readonly rateLimited: number;
  readonly cloudCallsAvoided: number;
  readonly lastEventAt: string | null;
  readonly lastTriggerAt: string | null;
}

export interface SentinelSnapshot {
  readonly config: SentinelConfig;
  readonly paused: boolean;
  readonly pausedUntil: string | null;
  readonly running: boolean;
  readonly activeSources: readonly SentinelSourceKind[];
  readonly supportedSources?: readonly SentinelSourceKind[];
  readonly rules: readonly CompiledRule[];
  readonly stats: SentinelStats;
  readonly recentTriggers: readonly SentinelTriggerRecord[];
}

export type CaptureReason = "window_switch" | "visual_delta" | "manual";
export type ScreenRecallIndexingMode = "native_ocr" | "local_vlm";

export interface PrivacyExclusionConfig {
  readonly blockedApps: readonly string[];
  readonly blockedTitlePatterns: readonly string[];
}

export interface ScreenRecallConfig {
  readonly enabled: boolean;
  readonly checkIntervalMs: number;
  readonly minCaptureGapMs: number;
  readonly visualDeltaThreshold: number;
  readonly rawFrameRetentionHours: number;
  readonly maxRecords: number;
  readonly indexingMode?: ScreenRecallIndexingMode;
  readonly localVlmUrl: string;
  readonly localVlmModelId: string;
  readonly localOcrUrl: string | null;
  readonly inferenceTimeoutMs: number;
  readonly exclusions: PrivacyExclusionConfig;
}

export interface ScreenRecallConfigPatch {
  readonly enabled?: boolean;
  readonly indexingMode?: ScreenRecallIndexingMode;
  readonly rawFrameRetentionHours?: number;
  readonly visualDeltaThreshold?: number;
  readonly exclusions?: Partial<PrivacyExclusionConfig>;
}

export interface RecallRecord {
  readonly id: string;
  readonly captured_at: string;
  readonly app_name: string;
  readonly window_title: string;
  readonly bundle_id?: string;
  readonly summary: string;
  readonly extracted_text: string;
  readonly visual_tags: readonly string[];
  readonly dominant_colors: readonly string[];
  readonly urls: readonly string[];
  readonly frame_hash: string;
  readonly raw_frame_path: string | null;
  readonly raw_frame_purged_at: string | null;
  readonly capture_reason: CaptureReason;
}

export interface RecallSearchQuery {
  readonly query?: string;
  readonly appName?: string;
  readonly tag?: string;
  readonly color?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface RecallSearchResult {
  readonly items: readonly RecallRecord[];
  readonly total: number;
  readonly availableApps: readonly string[];
  readonly availableTags: readonly string[];
  readonly availableColors: readonly string[];
}

export interface RecallStats {
  readonly framesEvaluated: number;
  readonly framesCaptured: number;
  readonly skippedUnchanged: number;
  readonly skippedPrivacy: number;
  readonly rawFramesPurged: number;
  readonly recordsIndexed: number;
  readonly lastCapturedAt: string | null;
  readonly lastPurgedAt: string | null;
}

export interface BuiltinPrivacyCategory {
  readonly id: string;
  readonly label: string;
  readonly examples: readonly string[];
}

export interface CurrentScreenContext {
  readonly available: boolean;
  readonly captured_at: string | null;
  readonly app_name: string | null;
  readonly window_title: string | null;
  readonly summary: string | null;
  readonly extracted_text_excerpt: string | null;
  readonly visual_tags: readonly string[];
  readonly urls: readonly string[];
  readonly stale: boolean;
}

export interface ScreenRecallSnapshot {
  readonly config: ScreenRecallConfig;
  readonly paused: boolean;
  readonly pausedUntil: string | null;
  readonly running: boolean;
  readonly stats: RecallStats;
  readonly builtinProtections: readonly BuiltinPrivacyCategory[];
  readonly currentContext: CurrentScreenContext;
  readonly recentRecords: readonly RecallRecord[];
  readonly availableApps: readonly string[];
  readonly availableTags: readonly string[];
  readonly availableColors: readonly string[];
}

export interface DeleteLastHourResult {
  readonly deletedRecords: number;
  readonly deletedFiles: number;
}
