// Package localhealth implements the 100% local, offline, deterministic
// Local Model Health Checkup engine, anti-fatigue dedup state machine,
// two-phase Saga tuning executor with crash recovery, and 48-hour post-tuning
// verification loop backed by <stateDir>/telemetry/local-health.sqlite.
package localhealth

import "encoding/json"

// Status values matching OpenAPI LocalHealthStatus.
const (
	StatusHiddenCloudOnly = "hidden_cloud_only"
	StatusCollecting      = "collecting"
	StatusHealthy         = "healthy"
	StatusAdvisory        = "advisory"
	StatusCritical        = "critical"
	StatusRegressed       = "regressed"
)

// Engine kind values matching OpenAPI LocalHealthEngineKind.
const (
	EngineKindLlamaCpp     = "llamacpp"
	EngineKindOMLXManaged  = "omlx_managed"
	EngineKindOMLXAttached = "omlx_attached"
	EngineKindOllama       = "ollama"
	EngineKindLMStudio     = "lmstudio"
	EngineKindByokOther    = "byok_other"
	EngineKindNone         = "none"
)

// Rule IDs matching OpenAPI LocalHealthRuleId.
const (
	RuleR01OOMStepdown                = "R01_OOM_STEPDOWN"
	RuleR02ExternalVRAMContention     = "R02_EXTERNAL_VRAM_CONTENTION"
	RuleR03QueueContention            = "R03_QUEUE_CONTENTION"
	RuleR04KVCacheThrash              = "R04_KV_CACHE_THRASH"
	RuleR05DecodeTooSlowForTier       = "R05_DECODE_TOO_SLOW_FOR_TIER"
	RuleR06ReasoningBloat             = "R06_REASONING_BLOAT"
	RuleR07TTLTooShortColdChurn       = "R07_TTL_TOO_SHORT_COLD_CHURN"
	RuleR08TTLTooLongMemPressure      = "R08_TTL_TOO_LONG_MEM_PRESSURE"
	RuleR09StandbyBgStarvation        = "R09_STANDBY_BG_STARVATION"
	RuleR10OMLXStallOrErrorSpike      = "R10_OMLX_STALL_OR_ERROR_SPIKE"
	RuleR11ThermalThrottleSustained   = "R11_THERMAL_THROTTLE_SUSTAINED"
	RuleR12HeadroomUpgradeOpportunity = "R12_HEADROOM_UPGRADE_OPPORTUNITY"
)

// Finding severity, confidence, impact, action kind, risk, apply policy, and layer constants.
const (
	FindingSeverityCritical = "critical"
	FindingSeverityAdvisory = "advisory"

	ConfidenceHigh   = "high"
	ConfidenceMedium = "medium"

	ImpactStability      = "stability"
	ImpactReliability    = "reliability"
	ImpactLatency        = "latency"
	ImpactMemory         = "memory"
	ImpactQualityUpgrade = "quality_upgrade"

	ActionKindApplyTuning = "apply_tuning"
	ActionKindManualGuide = "manual_guide"

	RiskLow    = "low"
	RiskMedium = "medium"
	RiskHigh   = "high"

	ApplyPolicyConfirmRequired = "confirm_required"
	ApplyPolicyAutoEligible    = "auto_eligible"

	LayerDaemon   = "daemon"
	LayerTeamHub  = "teamhub"
	LayerExternal = "external"

	TriggerPeriodic      = "periodic"
	TriggerCriticalEvent = "critical_event"
	TriggerManual        = "manual"

	ReportSeverityHealthy  = "healthy"
	ReportSeverityAdvisory = "advisory"
	ReportSeverityCritical = "critical"

	ReportStatusReady            = "ready"
	ReportStatusViewed           = "viewed"
	ReportStatusPartiallyApplied = "partially_applied"
	ReportStatusApplied          = "applied"
	ReportStatusDismissed        = "dismissed"
	ReportStatusSnoozed          = "snoozed"
	ReportStatusSuperseded       = "superseded"

	ExecutionModeUserConfirmed = "user_confirmed"
	ExecutionModeAutoSafe      = "auto_safe"

	SnapshotStatusPendingApply         = "pending_apply"
	SnapshotStatusApplying             = "applying"
	SnapshotStatusApplied              = "applied"
	SnapshotStatusRollingBack          = "rolling_back"
	SnapshotStatusRolledBack           = "rolled_back"
	SnapshotStatusRolledBackOnError    = "rolled_back_on_error"
	SnapshotStatusFailedNeedsReconcile = "failed_needs_reconcile"

	DeltaImproved  = "improved"
	DeltaNeutral   = "neutral"
	DeltaRegressed = "regressed"

	VerdictCollecting                = "collecting"
	VerdictImproved                  = "improved"
	VerdictNeutral                   = "neutral"
	VerdictRegressed                 = "regressed"
	VerdictInconclusiveLowSample     = "inconclusive_low_sample"
	VerdictInconclusiveConfigDrifted = "inconclusive_config_drifted"
	VerdictRolledBack                = "rolled_back"

	PolicyModeRecommendOnly = "recommend_only"
	PolicyModeAutoSafe      = "auto_safe"
	PolicyModeDisabled      = "disabled"

	DismissActionSnooze     = "snooze"
	DismissActionDismiss    = "dismiss"
	DismissActionMarkViewed = "mark_viewed"

	ConflictApplyInProgress     = "APPLY_IN_PROGRESS"
	ConflictConfigDrifted       = "CONFIG_DRIFTED"
	ConflictManualDriftDetected = "MANUAL_DRIFT_DETECTED"
	ConflictRollbackInProgress  = "ROLLBACK_IN_PROGRESS"
	ConflictAlreadyApplied      = "ALREADY_APPLIED"

	ManualCommandKindShell         = "shell_command"
	ManualCommandKindUIInstruction = "ui_instruction"

	StandbyPolicySkipWhenStandby = "skip_when_standby"
	StandbyPolicyWakeOnDemand    = "wake_on_demand"
	StandbyPolicyFallbackRoute   = "fallback_route"

	WorkloadInteractive = "interactive"
	WorkloadBackground  = "background"
	WorkloadAll         = "all"
)

// Incident event kinds persisted in health_incident_events.
const (
	IncidentOOMStepdown      = "oom_stepdown"
	IncidentForcedOvercommit = "forced_overcommit"
	IncidentThermalThrottle  = "thermal_throttle"
	IncidentOMLXStall        = "omlx_stall"
	IncidentDeviceFallback   = "device_fallback"
	IncidentSoftYield        = "soft_yield"
	IncidentKVDegraded       = "kv_degraded"
	IncidentStandbyReject    = "standby_reject"
	IncidentColdLoadFail     = "cold_load_fail"
	IncidentQueueOverload    = "queue_overload"
)

// Canonical knob_key prefixes and names shared with TeamHub.
const (
	KnobIdleUnloadTTLSec      = "daemon.idle_unload_ttl_sec"
	KnobMaxConcurrencyPrefix  = "daemon.max_concurrency:"
	KnobForegroundQuietMs     = "daemon.foreground_quiet_ms"
	KnobPiCompactionPrefix    = "daemon.pi_compaction:"
	KnobOMLXMaxContextTokens  = "daemon.omlx.max_context_tokens" //nolint:gosec // knob key identifier, not a credential
	KnobOMLXMaxConcurrentReqs = "daemon.omlx.max_concurrent_requests"
	KnobOMLXA8PrefillPrefix   = "daemon.omlx.a8_prefill_enabled:"
	KnobOMLXMemoryGuardGB     = "daemon.omlx.memory_guard_gb"
	KnobStandbyPolicy         = "daemon.standby_policy"
	KnobLocalModelActive      = "daemon.local_model.active"

	KnobTeamHubSystemRoutePrefix = "teamhub.system_route:"
	KnobTeamHubAgentEffortPrefix = "teamhub.agent_reasoning_effort:"
	KnobTeamHubAgentModelPrefix  = "teamhub.agent_model:"

	KnobExternalOllamaNumParallel   = "external.ollama.num_parallel"
	KnobExternalOllamaKVCacheType   = "external.ollama.kv_cache_type"
	KnobExternalOllamaKeepAlive     = "external.ollama.keep_alive"
	KnobExternalOllamaNumCtx        = "external.ollama.num_ctx"
	KnobExternalLMStudioContextLen  = "external.lmstudio.context_length"
	KnobExternalHoldersCloseApps    = "external.external_holders.close_apps"
	KnobExternalDownloadVariantPref = "external.model.download_variant:"
)

// SamplingProgress matches OpenAPI LocalHealthSamplingProgress.
type SamplingProgress struct {
	ValidTurns     int     `json:"valid_turns"`
	MinSampleTurns int     `json:"min_sample_turns"`
	ActiveHours    float64 `json:"active_hours"`
	MinActiveHours float64 `json:"min_active_hours"`
	Ready          bool    `json:"ready"`
	WindowDays     int     `json:"window_days"`
}

// WindowMetrics matches OpenAPI LocalHealthWindowMetrics.
type WindowMetrics struct {
	DecodeTokSAvg          *float64 `json:"decode_tok_s_avg"`
	DecodeTokSP50          *float64 `json:"decode_tok_s_p50"`
	DecodeTokSP95          *float64 `json:"decode_tok_s_p95"`
	TTFTMsP50              *float64 `json:"ttft_ms_p50"`
	TTFTMsP95              *float64 `json:"ttft_ms_p95"`
	CacheHitRatePct        *float64 `json:"cache_hit_rate_pct"`
	QueuedMsP95            *float64 `json:"queued_ms_p95"`
	ErrorRatePct           float64  `json:"error_rate_pct"`
	UserCancelRatePct      float64  `json:"user_cancel_rate_pct"`
	ColdLoadRatePct        float64  `json:"cold_load_rate_pct"`
	StandbyRejectCount     int64    `json:"standby_reject_count"`
	OOMStepdownCount       int64    `json:"oom_stepdown_count"`
	ThermalThrottleCount   int64    `json:"thermal_throttle_count"`
	OMLXStallCount         int64    `json:"omlx_stall_count"`
	ReasoningTokenRatioPct *float64 `json:"reasoning_token_ratio_pct"`
	ValidTurns             int64    `json:"valid_turns"`
}

// AutoRollbackGuard matches OpenAPI LocalHealthAutoRollbackGuard.
type AutoRollbackGuard struct {
	WindowSec                 int     `json:"window_sec"`
	MinTurns                  int     `json:"min_turns"`
	MaxErrorRateDeltaPct      float64 `json:"max_error_rate_delta_pct"`
	MaxDecodeTokSDropPct      float64 `json:"max_decode_tok_s_drop_pct"`
	MaxTTFTMsIncreasePct      float64 `json:"max_ttft_ms_increase_pct"`
	MaxNewOOMStepdowns        int     `json:"max_new_oom_stepdowns"`
	MaxUserCancelRateDeltaPct float64 `json:"max_user_cancel_rate_delta_pct"`
}

// EvidenceMetric matches OpenAPI LocalHealthEvidenceMetric.
type EvidenceMetric struct {
	Key           string   `json:"key"`
	Value         float64  `json:"value"`
	Unit          string   `json:"unit"`
	Threshold     *float64 `json:"threshold,omitempty"`
	BaselineValue *float64 `json:"baseline_value,omitempty"`
}

// ExternalHolder matches OpenAPI LocalHealthExternalHolder.
type ExternalHolder struct {
	Name     string  `json:"name"`
	MemoryGB float64 `json:"memory_gb"`
}

// ParamDiff matches OpenAPI LocalHealthParamDiff.
type ParamDiff struct {
	KnobKey     string  `json:"knob_key"`
	Layer       string  `json:"layer"`
	TargetID    *string `json:"target_id,omitempty"`
	BeforeValue string  `json:"before_value"`
	AfterValue  string  `json:"after_value"`
	Unit        *string `json:"unit,omitempty"`
}

// ManualCommand matches OpenAPI LocalHealthManualCommand.
type ManualCommand struct {
	Engine    string `json:"engine"`
	LabelCode string `json:"label_code"`
	Command   string `json:"command"`
	Kind      string `json:"kind,omitempty"`
}

// Finding matches OpenAPI LocalHealthFinding (strict additionalProperties: false).
type Finding struct {
	FindingID          string            `json:"finding_id"`
	RuleID             string            `json:"rule_id"`
	DedupFingerprint   string            `json:"dedup_fingerprint"`
	Severity           string            `json:"severity"`
	Confidence         string            `json:"confidence"`
	ImpactCategory     string            `json:"impact_category"`
	ModelID            string            `json:"model_id"`
	Engine             string            `json:"engine"`
	EvidenceRuleIDs    []string          `json:"evidence_rule_ids"`
	BottleneckCode     string            `json:"bottleneck_code"`
	ActionKind         string            `json:"action_kind"`
	Writable           bool              `json:"writable"`
	RequiresReload     bool              `json:"requires_reload"`
	EstimatedReloadSec int               `json:"estimated_reload_sec"`
	RiskLevel          string            `json:"risk_level"`
	ApplyPolicy        string            `json:"apply_policy"`
	AutoRollbackGuard  AutoRollbackGuard `json:"auto_rollback_guard"`
	EvidenceMetrics    []EvidenceMetric  `json:"evidence_metrics"`
	SparklinePoints    []float64         `json:"sparkline_points"`
	SparklineThreshold *float64          `json:"sparkline_threshold,omitempty"`
	ExternalHolders    []ExternalHolder  `json:"external_holders"`
	ParamDiffs         []ParamDiff       `json:"param_diffs"`
	ManualCommands     []ManualCommand   `json:"manual_commands"`
	BenefitCode        string            `json:"benefit_code"`
	BenefitParams      map[string]any    `json:"benefit_params"`
	CostCode           string            `json:"cost_code"`
	CostParams         map[string]any    `json:"cost_params"`
	Applied            bool              `json:"applied"`
	Dismissed          bool              `json:"dismissed"`
}

// ReportSummary matches OpenAPI LocalHealthReportSummary.
type ReportSummary struct {
	ReportID          string `json:"report_id"`
	TriggerMode       string `json:"trigger_mode"`
	Severity          string `json:"severity"`
	HealthScore       int    `json:"health_score"`
	SampleTurns       int    `json:"sample_turns"`
	LowSampleWarning  bool   `json:"low_sample_warning"`
	Status            string `json:"status"`
	PrimaryBottleneck string `json:"primary_bottleneck_code"`
	FindingCount      int    `json:"finding_count"`
	CreatedAtMs       int64  `json:"created_at_ms"`
}

// Report matches OpenAPI LocalHealthReport.
type Report struct {
	ReportID            string        `json:"report_id"`
	ComputerID          string        `json:"computer_id"`
	HardwareFingerprint string        `json:"hardware_fingerprint"`
	TriggerMode         string        `json:"trigger_mode"`
	Severity            string        `json:"severity"`
	HealthScore         int           `json:"health_score"`
	WindowStartMs       int64         `json:"window_start_ms"`
	WindowEndMs         int64         `json:"window_end_ms"`
	SampleTurns         int           `json:"sample_turns"`
	LowSampleWarning    bool          `json:"low_sample_warning"`
	Status              string        `json:"status"`
	PrimaryBottleneck   string        `json:"primary_bottleneck_code"`
	Findings            []Finding     `json:"findings"`
	SecondaryFindings   []Finding     `json:"secondary_findings"`
	Metrics             WindowMetrics `json:"metrics"`
	CreatedAtMs         int64         `json:"created_at_ms"`
	NotifiedAtMs        *int64        `json:"notified_at_ms,omitempty"`
	SnoozedUntilMs      *int64        `json:"snoozed_until_ms,omitempty"`
	DismissedAtMs       *int64        `json:"dismissed_at_ms,omitempty"`
}

// TuningSnapshot matches OpenAPI LocalHealthTuningSnapshot.
type TuningSnapshot struct {
	SnapshotID     string      `json:"snapshot_id"`
	IdempotencyKey string      `json:"idempotency_key"`
	ReportID       string      `json:"report_id"`
	FindingIDs     []string    `json:"finding_ids"`
	ComputerID     string      `json:"computer_id"`
	ExecutionMode  string      `json:"execution_mode"`
	Status         string      `json:"status"`
	ParamDiffs     []ParamDiff `json:"param_diffs"`
	AppliedAtMs    *int64      `json:"applied_at_ms,omitempty"`
	RolledBackAtMs *int64      `json:"rolled_back_at_ms,omitempty"`
	RollbackReason *string     `json:"rollback_reason,omitempty"`
	CanRollback    bool        `json:"can_rollback"`
	ErrorDetail    *string     `json:"error_detail,omitempty"`
	CreatedAtMs    int64       `json:"created_at_ms"`
}

// MetricDelta matches OpenAPI LocalHealthMetricDelta.
type MetricDelta struct {
	MetricKey   string  `json:"metric_key"`
	BeforeValue float64 `json:"before_value"`
	AfterValue  float64 `json:"after_value"`
	DeltaPct    float64 `json:"delta_pct"`
	Unit        string  `json:"unit"`
	Direction   string  `json:"direction"`
}

// Verification matches OpenAPI LocalHealthVerification.
type Verification struct {
	VerificationID        string        `json:"verification_id"`
	SnapshotID            string        `json:"snapshot_id"`
	ReportID              string        `json:"report_id"`
	ComputerID            string        `json:"computer_id"`
	BaselineStartMs       int64         `json:"baseline_start_ms"`
	BaselineEndMs         int64         `json:"baseline_end_ms"`
	EvalStartMs           int64         `json:"eval_start_ms"`
	EvalTargetEndMs       int64         `json:"eval_target_end_ms"`
	MinPostTurns          int           `json:"min_post_turns"`
	PostValidTurns        int           `json:"post_valid_turns"`
	BaselineMetrics       WindowMetrics `json:"baseline_metrics"`
	PostMetrics           WindowMetrics `json:"post_metrics"`
	Deltas                []MetricDelta `json:"deltas"`
	Verdict               string        `json:"verdict"`
	RollbackRecommended   bool          `json:"rollback_recommended"`
	AutoRollbackTriggered bool          `json:"auto_rollback_triggered"`
	EvaluatedAtMs         *int64        `json:"evaluated_at_ms,omitempty"`
	UpdatedAtMs           int64         `json:"updated_at_ms"`
}

// Policy matches OpenAPI LocalHealthPolicy.
type Policy struct {
	Mode                  string `json:"mode"`
	PeriodicIntervalHours int    `json:"periodic_interval_hours"`
	VerificationHours     int    `json:"verification_hours"`
	MinSampleTurns        int    `json:"min_sample_turns"`
	MaxAutoRiskLevel      string `json:"max_auto_risk_level"`
	AutoRollbackEnabled   bool   `json:"auto_rollback_enabled"`
	UpdatedAtMs           int64  `json:"updated_at_ms"`
}

// PolicyPatch matches OpenAPI LocalHealthPolicyPatch plus computer_id.
type PolicyPatch struct {
	ComputerID            string  `json:"computer_id,omitempty"`
	Mode                  *string `json:"mode,omitempty"`
	PeriodicIntervalHours *int    `json:"periodic_interval_hours,omitempty"`
	VerificationHours     *int    `json:"verification_hours,omitempty"`
	MinSampleTurns        *int    `json:"min_sample_turns,omitempty"`
	MaxAutoRiskLevel      *string `json:"max_auto_risk_level,omitempty"`
	AutoRollbackEnabled   *bool   `json:"auto_rollback_enabled,omitempty"`
}

// ComputerSummary matches OpenAPI LocalHealthComputerSummary.
type ComputerSummary struct {
	ComputerID              string  `json:"computer_id"`
	ComputerName            string  `json:"computer_name"`
	Online                  bool    `json:"online"`
	Supported               bool    `json:"supported"`
	ViewerIsOwner           bool    `json:"viewer_is_owner"`
	Writable                bool    `json:"writable"`
	EngineKind              string  `json:"engine_kind"`
	Status                  string  `json:"status"`
	HealthScore             int     `json:"health_score"`
	SampleTurns             int     `json:"sample_turns"`
	MinSampleTurns          int     `json:"min_sample_turns"`
	ActiveReportID          *string `json:"active_report_id,omitempty"`
	ActiveReportFingerprint *string `json:"active_report_fingerprint,omitempty"`
	TopRuleID               *string `json:"top_rule_id,omitempty"`
	TopBottleneckCode       *string `json:"top_bottleneck_code,omitempty"`
	ActionableFindingCount  int     `json:"actionable_finding_count"`
	SnoozedUntilMs          *int64  `json:"snoozed_until_ms,omitempty"`
	VerificationVerdict     *string `json:"verification_verdict,omitempty"`
	RollbackRecommended     bool    `json:"rollback_recommended"`
	UpdatedAtMs             int64   `json:"updated_at_ms"`
}

// OverviewResponse matches OpenAPI LocalHealthOverviewResponse.
type OverviewResponse struct {
	Supported          bool             `json:"supported"`
	ComputerID         string           `json:"computer_id"`
	Online             bool             `json:"online"`
	ViewerIsOwner      bool             `json:"viewer_is_owner"`
	Writable           bool             `json:"writable"`
	EngineKind         string           `json:"engine_kind"`
	Status             string           `json:"status"`
	HealthScore        int              `json:"health_score"`
	DaemonConfigGen    int64            `json:"daemon_config_gen"`
	SamplingProgress   SamplingProgress `json:"sampling_progress"`
	CurrentMetrics     WindowMetrics    `json:"current_metrics"`
	LatestReport       *Report          `json:"latest_report"`
	RecentReports      []ReportSummary  `json:"recent_reports"`
	ActiveVerification *Verification    `json:"active_verification"`
	Snapshots          []TuningSnapshot `json:"snapshots"`
	Policy             Policy           `json:"policy"`
}

// TeamHubContext is forwarded by TeamHub on overview and run_checkup calls so
// Daemon's local rule engine can evaluate background route and agent effort knobs.
type TeamHubContext struct {
	SystemRoutes       []TeamHubSystemRoute      `json:"system_routes"`
	Agents             []TeamHubAgentConfig      `json:"agents"`
	FallbackCloudRoute *TeamHubFallbackCloudInfo `json:"fallback_cloud_route,omitempty"`
}

// TeamHubSystemRoute describes one workload row in TeamHub system_model_routes.
type TeamHubSystemRoute struct {
	WorkloadKind           string   `json:"workload_kind"`
	Mode                   string   `json:"mode"`
	ComputerID             string   `json:"computer_id"`
	LocalRuntimeType       string   `json:"local_runtime_type"`
	RuntimeModel           string   `json:"runtime_model"`
	RuntimeReasoningEffort string   `json:"runtime_reasoning_effort"`
	RuntimeTemperature     *float64 `json:"runtime_temperature,omitempty"`
	UpdatedAt              string   `json:"updated_at"`
}

// TeamHubAgentConfig describes one Agent registration relevant to this Computer.
type TeamHubAgentConfig struct {
	AgentID                string `json:"agent_id"`
	Name                   string `json:"name"`
	RuntimeType            string `json:"runtime_type"`
	RuntimeModel           string `json:"runtime_model"`
	RuntimeReasoningEffort string `json:"runtime_reasoning_effort"`
	ConfigurationRevision  int64  `json:"configuration_revision"`
	Busy                   bool   `json:"busy"`
}

// TeamHubFallbackCloudInfo reports whether a cloud fallback route is available.
type TeamHubFallbackCloudInfo struct {
	Available    bool   `json:"available"`
	RuntimeType  string `json:"runtime_type"`
	RuntimeModel string `json:"runtime_model"`
}

// MutationStep is an ordered Saga mutation step shared across Daemon and TeamHub.
type MutationStep struct {
	StepIndex   int            `json:"step_index"`
	KnobKey     string         `json:"knob_key"`
	Layer       string         `json:"layer"`
	TargetID    string         `json:"target_id"`
	BeforeValue string         `json:"before_value"`
	AfterValue  string         `json:"after_value"`
	Unit        string         `json:"unit,omitempty"`
	Payload     map[string]any `json:"payload"`
	Status      string         `json:"status,omitempty"`
}

// PrepareApplyRequest matches the Wave 2 payload spec for local_health_prepare_apply.
type PrepareApplyRequest struct {
	ComputerID              string          `json:"computer_id"`
	ReportID                string          `json:"report_id"`
	FindingIDs              []string        `json:"finding_ids"`
	IdempotencyKey          string          `json:"idempotency_key"`
	ExpectedDaemonConfigGen *int64          `json:"expected_daemon_config_gen,omitempty"`
	ExecutionMode           string          `json:"execution_mode,omitempty"`
	TeamHubBeforeState      json.RawMessage `json:"teamhub_before_state,omitempty"`
}

// PrepareApplyResponse matches the Wave 2 payload spec for local_health_prepare_apply.
type PrepareApplyResponse struct {
	AlreadyApplied     bool           `json:"already_applied"`
	Snapshot           TuningSnapshot `json:"snapshot"`
	Verification       *Verification  `json:"verification"`
	DaemonSteps        []MutationStep `json:"daemon_steps"`
	TeamHubSteps       []MutationStep `json:"teamhub_steps"`
	ReloadRequired     bool           `json:"reload_required"`
	EstimatedReloadSec int            `json:"estimated_reload_sec"`
}

// ApplyDaemonRequest matches the Wave 2 payload spec for local_health_apply_daemon.
type ApplyDaemonRequest struct {
	ComputerID string `json:"computer_id"`
	SnapshotID string `json:"snapshot_id"`
}

// ApplyDaemonResponse matches the Wave 2 payload spec for local_health_apply_daemon.
type ApplyDaemonResponse struct {
	Snapshot           TuningSnapshot `json:"snapshot"`
	DaemonConfigGen    int64          `json:"daemon_config_gen"`
	AppliedDaemonKeys  []string       `json:"applied_daemon_keys"`
	ReloadRequired     bool           `json:"reload_required"`
	EstimatedReloadSec int            `json:"estimated_reload_sec"`
}

// FinalizeSnapshotRequest matches the Wave 2 payload spec for local_health_finalize_snapshot.
type FinalizeSnapshotRequest struct {
	ComputerID           string          `json:"computer_id"`
	SnapshotID           string          `json:"snapshot_id"`
	Outcome              string          `json:"outcome"`
	PendingAgentSwitches []string        `json:"pending_agent_switches,omitempty"`
	TeamHubAfterState    json.RawMessage `json:"teamhub_after_state,omitempty"`
	ErrorDetail          string          `json:"error_detail,omitempty"`
}

// FinalizeSnapshotResponse matches the Wave 2 payload spec for local_health_finalize_snapshot.
type FinalizeSnapshotResponse struct {
	Snapshot              TuningSnapshot `json:"snapshot"`
	Verification          *Verification  `json:"verification,omitempty"`
	CompensatedDaemonKeys []string       `json:"compensated_daemon_keys"`
}

// RollbackDaemonRequest matches the Wave 2 payload spec for local_health_rollback_daemon.
type RollbackDaemonRequest struct {
	ComputerID         string   `json:"computer_id"`
	SnapshotID         string   `json:"snapshot_id"`
	IdempotencyKey     string   `json:"idempotency_key"`
	Phase              string   `json:"phase"`
	Force              bool     `json:"force"`
	SkipDriftedKeys    bool     `json:"skip_drifted_keys"`
	Reason             string   `json:"reason,omitempty"`
	TeamHubDriftedKeys []string `json:"teamhub_drifted_keys,omitempty"`
}

// RollbackDaemonResponse matches the Wave 2 payload spec for local_health_rollback_daemon.
type RollbackDaemonResponse struct {
	AlreadyRolledBack  bool            `json:"already_rolled_back,omitempty"`
	Snapshot           TuningSnapshot  `json:"snapshot"`
	TeamHubBeforeState json.RawMessage `json:"teamhub_before_state,omitempty"`
	RestoredDaemonKeys []string        `json:"restored_daemon_keys"`
	SkippedDaemonKeys  []string        `json:"skipped_daemon_keys"`
	RestoredKeys       []string        `json:"restored_keys"`
	SkippedKeys        []string        `json:"skipped_keys"`
}

// DismissRequest matches OpenAPI DismissLocalHealthFindingRequest plus computer_id.
type DismissRequest struct {
	ComputerID       string `json:"computer_id,omitempty"`
	ReportID         string `json:"report_id"`
	Action           string `json:"action"`
	FindingID        string `json:"finding_id,omitempty"`
	RuleID           string `json:"rule_id,omitempty"`
	DedupFingerprint string `json:"dedup_fingerprint,omitempty"`
	SnoozeDays       int    `json:"snooze_days,omitempty"`
}

// DismissResponse matches OpenAPI DismissLocalHealthFindingResponse.
type DismissResponse struct {
	OK           bool   `json:"ok"`
	ReportStatus string `json:"report_status"`
	MutedUntilMs *int64 `json:"muted_until_ms,omitempty"`
}

// RunCheckupResponse matches OpenAPI RunLocalHealthCheckupResponse.
type RunCheckupResponse struct {
	Report   Report           `json:"report"`
	Overview OverviewResponse `json:"overview"`
}

// PolicyUpdateResponse matches OpenAPI UpdateLocalHealthPolicyResponse.
type PolicyUpdateResponse struct {
	Policy Policy `json:"policy"`
}

// ConflictError carries structured 409 conflict details across the control-action wire.
type ConflictError struct {
	ConflictCode string   `json:"conflict_code"`
	DriftedKeys  []string `json:"drifted_keys"`
	Message      string   `json:"message"`
}

func (e *ConflictError) Error() string {
	if e == nil {
		return ""
	}
	payload := struct {
		ConflictCode string   `json:"conflict_code"`
		DriftedKeys  []string `json:"drifted_keys"`
		Message      string   `json:"message"`
	}{
		ConflictCode: e.ConflictCode,
		DriftedKeys:  nonNilStrings(e.DriftedKeys),
		Message:      e.Message,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return e.Message
	}
	return string(encoded)
}

// ControlError carries structured non-conflict local_health error codes.
type ControlError struct {
	Code    string
	Message string
}

func (e *ControlError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message == "" {
		return e.Code
	}
	return e.Message
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func normalizeFinding(f Finding) Finding {
	f.EvidenceRuleIDs = nonNilStrings(f.EvidenceRuleIDs)
	if f.EvidenceMetrics == nil {
		f.EvidenceMetrics = []EvidenceMetric{}
	}
	if f.SparklinePoints == nil {
		f.SparklinePoints = []float64{}
	}
	if f.ExternalHolders == nil {
		f.ExternalHolders = []ExternalHolder{}
	}
	if f.ParamDiffs == nil {
		f.ParamDiffs = []ParamDiff{}
	}
	if f.ManualCommands == nil {
		f.ManualCommands = []ManualCommand{}
	}
	if f.BenefitParams == nil {
		f.BenefitParams = map[string]any{}
	}
	if f.CostParams == nil {
		f.CostParams = map[string]any{}
	}
	return f
}

func normalizeReport(r Report) Report {
	if r.Findings == nil {
		r.Findings = []Finding{}
	} else {
		for i := range r.Findings {
			r.Findings[i] = normalizeFinding(r.Findings[i])
		}
	}
	if r.SecondaryFindings == nil {
		r.SecondaryFindings = []Finding{}
	} else {
		for i := range r.SecondaryFindings {
			r.SecondaryFindings[i] = normalizeFinding(r.SecondaryFindings[i])
		}
	}
	return r
}

func normalizeSnapshot(s TuningSnapshot) TuningSnapshot {
	s.FindingIDs = nonNilStrings(s.FindingIDs)
	if s.ParamDiffs == nil {
		s.ParamDiffs = []ParamDiff{}
	}
	return s
}

func normalizeVerification(v Verification) Verification {
	if v.Deltas == nil {
		v.Deltas = []MetricDelta{}
	}
	return v
}

func normalizeOverview(o OverviewResponse) OverviewResponse {
	if o.LatestReport != nil {
		norm := normalizeReport(*o.LatestReport)
		o.LatestReport = &norm
	}
	if o.RecentReports == nil {
		o.RecentReports = []ReportSummary{}
	}
	if o.ActiveVerification != nil {
		norm := normalizeVerification(*o.ActiveVerification)
		o.ActiveVerification = &norm
	}
	if o.Snapshots == nil {
		o.Snapshots = []TuningSnapshot{}
	} else {
		for i := range o.Snapshots {
			o.Snapshots[i] = normalizeSnapshot(o.Snapshots[i])
		}
	}
	return o
}
