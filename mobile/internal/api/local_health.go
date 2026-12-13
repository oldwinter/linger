package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Local health lifecycle statuses aligned with contracts/openapi/components/local-health.yaml.
const (
	LocalHealthStatusHiddenCloudOnly = "hidden_cloud_only"
	LocalHealthStatusCollecting      = "collecting"
	LocalHealthStatusHealthy         = "healthy"
	LocalHealthStatusAdvisory        = "advisory"
	LocalHealthStatusCritical        = "critical"
	LocalHealthStatusRegressed       = "regressed"
)

// Local health engine families.
const (
	LocalHealthEngineLlamacpp     = "llamacpp"
	LocalHealthEngineOmlxManaged  = "omlx_managed"
	LocalHealthEngineOmlxAttached = "omlx_attached"
	LocalHealthEngineOllama       = "ollama"
	LocalHealthEngineLmstudio     = "lmstudio"
	LocalHealthEngineByokOther    = "byok_other"
	LocalHealthEngineNone         = "none"
)

// Deterministic local health checkup rule identifiers (R01..R12).
const (
	LocalHealthRuleR01OomStepdown                = "R01_OOM_STEPDOWN"
	LocalHealthRuleR02ExternalVramContention     = "R02_EXTERNAL_VRAM_CONTENTION"
	LocalHealthRuleR03QueueContention            = "R03_QUEUE_CONTENTION"
	LocalHealthRuleR04KvCacheThrash              = "R04_KV_CACHE_THRASH"
	LocalHealthRuleR05DecodeTooSlowForTier       = "R05_DECODE_TOO_SLOW_FOR_TIER"
	LocalHealthRuleR06ReasoningBloat             = "R06_REASONING_BLOAT"
	LocalHealthRuleR07TtlTooShortColdChurn       = "R07_TTL_TOO_SHORT_COLD_CHURN"
	LocalHealthRuleR08TtlTooLongMemPressure      = "R08_TTL_TOO_LONG_MEM_PRESSURE"
	LocalHealthRuleR09StandbyBgStarvation        = "R09_STANDBY_BG_STARVATION"
	LocalHealthRuleR10OmlxStallOrErrorSpike      = "R10_OMLX_STALL_OR_ERROR_SPIKE"
	LocalHealthRuleR11ThermalThrottleSustained   = "R11_THERMAL_THROTTLE_SUSTAINED"
	LocalHealthRuleR12HeadroomUpgradeOpportunity = "R12_HEADROOM_UPGRADE_OPPORTUNITY"
)

// Structured 409 conflict codes for tuning apply and rollback endpoints.
const (
	LocalHealthConflictApplyInProgress     = "APPLY_IN_PROGRESS"
	LocalHealthConflictConfigDrifted       = "CONFIG_DRIFTED"
	LocalHealthConflictManualDriftDetected = "MANUAL_DRIFT_DETECTED"
	LocalHealthConflictRollbackInProgress  = "ROLLBACK_IN_PROGRESS"
)

// Dismiss action verbs accepted by POST .../local-health/dismiss.
const (
	LocalHealthDismissSnooze     = "snooze"
	LocalHealthDismissDismiss    = "dismiss"
	LocalHealthDismissMarkViewed = "mark_viewed"
)

// LocalHealthParamValue represents OpenAPI oneOf [string, number(double)] template params.
type LocalHealthParamValue struct {
	String *string
	Number *float64
}

// LocalHealthStringParam creates a string LocalHealthParamValue.
func LocalHealthStringParam(value string) LocalHealthParamValue {
	v := value
	return LocalHealthParamValue{String: &v}
}

// LocalHealthNumberParam creates a numeric LocalHealthParamValue.
func LocalHealthNumberParam(value float64) LocalHealthParamValue {
	v := value
	return LocalHealthParamValue{Number: &v}
}

// Format returns a human-readable string representation of the scalar parameter.
func (v LocalHealthParamValue) Format() string {
	if v.String != nil {
		return *v.String
	}
	if v.Number != nil {
		return strconv.FormatFloat(*v.Number, 'f', -1, 64)
	}
	return ""
}

// MarshalJSON encodes LocalHealthParamValue as a JSON string or number.
func (v LocalHealthParamValue) MarshalJSON() ([]byte, error) {
	if v.String != nil {
		return json.Marshal(*v.String)
	}
	if v.Number != nil {
		return json.Marshal(*v.Number)
	}
	return []byte(`""`), nil
}

// UnmarshalJSON decodes a JSON string, number, or null into LocalHealthParamValue.
func (v *LocalHealthParamValue) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		*v = LocalHealthParamValue{}
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		*v = LocalHealthParamValue{String: &s}
		return nil
	}
	var n float64
	if err := json.Unmarshal(data, &n); err == nil {
		*v = LocalHealthParamValue{Number: &n}
		return nil
	}
	return fmt.Errorf("api: invalid local health param value %s", trimmed)
}

// LocalHealthSamplingProgress tracks sample gate progress before automatic periodic reports.
type LocalHealthSamplingProgress struct {
	ValidTurns     int     `json:"valid_turns"`
	MinSampleTurns int     `json:"min_sample_turns"`
	ActiveHours    float64 `json:"active_hours"`
	MinActiveHours float64 `json:"min_active_hours"`
	Ready          bool    `json:"ready"`
	WindowDays     int     `json:"window_days"`
}

// LocalHealthWindowMetrics holds deterministic aggregated local inference metrics.
type LocalHealthWindowMetrics struct {
	DecodeTokSAvg          *float64 `json:"decode_tok_s_avg,omitempty"`
	DecodeTokSP50          *float64 `json:"decode_tok_s_p50,omitempty"`
	DecodeTokSP95          *float64 `json:"decode_tok_s_p95,omitempty"`
	TtftMsP50              *float64 `json:"ttft_ms_p50,omitempty"`
	TtftMsP95              *float64 `json:"ttft_ms_p95,omitempty"`
	CacheHitRatePct        *float64 `json:"cache_hit_rate_pct,omitempty"`
	QueuedMsP95            *float64 `json:"queued_ms_p95,omitempty"`
	ErrorRatePct           float64  `json:"error_rate_pct"`
	UserCancelRatePct      float64  `json:"user_cancel_rate_pct"`
	ColdLoadRatePct        float64  `json:"cold_load_rate_pct"`
	StandbyRejectCount     int64    `json:"standby_reject_count"`
	OomStepdownCount       int64    `json:"oom_stepdown_count"`
	ThermalThrottleCount   int64    `json:"thermal_throttle_count"`
	OmlxStallCount         int64    `json:"omlx_stall_count"`
	ReasoningTokenRatioPct *float64 `json:"reasoning_token_ratio_pct,omitempty"`
	ValidTurns             int64    `json:"valid_turns"`
}

// LocalHealthAutoRollbackGuard holds regression guard thresholds frozen with a finding.
type LocalHealthAutoRollbackGuard struct {
	WindowSec              int     `json:"window_sec"`
	MinTurns               int     `json:"min_turns"`
	MaxErrorRateDeltaPct   float64 `json:"max_error_rate_delta_pct"`
	MaxDecodeTokSDropPct   float64 `json:"max_decode_tok_s_drop_pct"`
	MaxTtftMsIncreasePct   float64 `json:"max_ttft_ms_increase_pct"`
	MaxNewOomStepdowns     int     `json:"max_new_oom_stepdowns"`
	MaxUserCancelRateDelta float64 `json:"max_user_cancel_rate_delta_pct"`
}

// LocalHealthEvidenceMetric describes one structured measurement supporting a finding.
type LocalHealthEvidenceMetric struct {
	Key           string   `json:"key"`
	Value         float64  `json:"value"`
	Unit          string   `json:"unit"`
	Threshold     *float64 `json:"threshold,omitempty"`
	BaselineValue *float64 `json:"baseline_value,omitempty"`
}

// LocalHealthExternalHolder describes an external desktop app holding VRAM/unified memory.
type LocalHealthExternalHolder struct {
	Name     string  `json:"name"`
	MemoryGB float64 `json:"memory_gb"`
}

// LocalHealthParamDiff describes an exact before-and-after change for one tuning knob.
type LocalHealthParamDiff struct {
	KnobKey     string  `json:"knob_key"`
	Layer       string  `json:"layer"`
	TargetID    *string `json:"target_id,omitempty"`
	BeforeValue string  `json:"before_value"`
	AfterValue  string  `json:"after_value"`
	Unit        *string `json:"unit,omitempty"`
}

// LocalHealthManualCommand provides a copyable shell/env instruction or UI guidance for external engines.
const (
	LocalHealthManualCommandKindShell         = "shell_command"
	LocalHealthManualCommandKindUIInstruction = "ui_instruction"
)

type LocalHealthManualCommand struct {
	Engine    string `json:"engine"`
	LabelCode string `json:"label_code"`
	Command   string `json:"command"`
	Kind      string `json:"kind,omitempty"`
}

// LocalHealthFinding describes one deterministic diagnostic finding.
type LocalHealthFinding struct {
	FindingID          string                           `json:"finding_id"`
	RuleID             string                           `json:"rule_id"`
	DedupFingerprint   string                           `json:"dedup_fingerprint"`
	Severity           string                           `json:"severity"`
	Confidence         string                           `json:"confidence"`
	ImpactCategory     string                           `json:"impact_category"`
	ModelID            string                           `json:"model_id"`
	Engine             string                           `json:"engine"`
	EvidenceRuleIDs    []string                         `json:"evidence_rule_ids"`
	BottleneckCode     string                           `json:"bottleneck_code"`
	ActionKind         string                           `json:"action_kind"`
	Writable           bool                             `json:"writable"`
	RequiresReload     bool                             `json:"requires_reload"`
	EstimatedReloadSec int                              `json:"estimated_reload_sec"`
	RiskLevel          string                           `json:"risk_level"`
	ApplyPolicy        string                           `json:"apply_policy"`
	AutoRollbackGuard  LocalHealthAutoRollbackGuard     `json:"auto_rollback_guard"`
	EvidenceMetrics    []LocalHealthEvidenceMetric      `json:"evidence_metrics"`
	SparklinePoints    []float64                        `json:"sparkline_points"`
	SparklineThreshold *float64                         `json:"sparkline_threshold,omitempty"`
	ExternalHolders    []LocalHealthExternalHolder      `json:"external_holders"`
	ParamDiffs         []LocalHealthParamDiff           `json:"param_diffs"`
	ManualCommands     []LocalHealthManualCommand       `json:"manual_commands"`
	BenefitCode        string                           `json:"benefit_code"`
	BenefitParams      map[string]LocalHealthParamValue `json:"benefit_params"`
	CostCode           string                           `json:"cost_code"`
	CostParams         map[string]LocalHealthParamValue `json:"cost_params"`
	Applied            bool                             `json:"applied"`
	Dismissed          bool                             `json:"dismissed"`
}

// Normalize ensures all slices and maps inside a finding are non-nil for JSON safety.
func (f *LocalHealthFinding) Normalize() {
	if f == nil {
		return
	}
	if f.EvidenceRuleIDs == nil {
		f.EvidenceRuleIDs = []string{}
	}
	if f.EvidenceMetrics == nil {
		f.EvidenceMetrics = []LocalHealthEvidenceMetric{}
	}
	if f.SparklinePoints == nil {
		f.SparklinePoints = []float64{}
	}
	if f.ExternalHolders == nil {
		f.ExternalHolders = []LocalHealthExternalHolder{}
	}
	if f.ParamDiffs == nil {
		f.ParamDiffs = []LocalHealthParamDiff{}
	}
	if f.ManualCommands == nil {
		f.ManualCommands = []LocalHealthManualCommand{}
	}
	if f.BenefitParams == nil {
		f.BenefitParams = map[string]LocalHealthParamValue{}
	}
	if f.CostParams == nil {
		f.CostParams = map[string]LocalHealthParamValue{}
	}
}

// LocalHealthReportSummary is a compact history item for a prior checkup report.
type LocalHealthReportSummary struct {
	ReportID              string `json:"report_id"`
	TriggerMode           string `json:"trigger_mode"`
	Severity              string `json:"severity"`
	HealthScore           int    `json:"health_score"`
	SampleTurns           int    `json:"sample_turns"`
	LowSampleWarning      bool   `json:"low_sample_warning"`
	Status                string `json:"status"`
	PrimaryBottleneckCode string `json:"primary_bottleneck_code"`
	FindingCount          int    `json:"finding_count"`
	CreatedAtMs           int64  `json:"created_at_ms"`
}

// LocalHealthReport is a complete diagnostic checkup report with ranked findings.
type LocalHealthReport struct {
	ReportID              string                   `json:"report_id"`
	ComputerID            string                   `json:"computer_id"`
	HardwareFingerprint   string                   `json:"hardware_fingerprint"`
	TriggerMode           string                   `json:"trigger_mode"`
	Severity              string                   `json:"severity"`
	HealthScore           int                      `json:"health_score"`
	WindowStartMs         int64                    `json:"window_start_ms"`
	WindowEndMs           int64                    `json:"window_end_ms"`
	SampleTurns           int                      `json:"sample_turns"`
	LowSampleWarning      bool                     `json:"low_sample_warning"`
	Status                string                   `json:"status"`
	PrimaryBottleneckCode string                   `json:"primary_bottleneck_code"`
	Findings              []LocalHealthFinding     `json:"findings"`
	SecondaryFindings     []LocalHealthFinding     `json:"secondary_findings"`
	Metrics               LocalHealthWindowMetrics `json:"metrics"`
	CreatedAtMs           int64                    `json:"created_at_ms"`
	NotifiedAtMs          *int64                   `json:"notified_at_ms,omitempty"`
	SnoozedUntilMs        *int64                   `json:"snoozed_until_ms,omitempty"`
	DismissedAtMs         *int64                   `json:"dismissed_at_ms,omitempty"`
}

// Normalize ensures all slices inside a report and its findings are non-nil.
func (r *LocalHealthReport) Normalize() {
	if r == nil {
		return
	}
	if r.Findings == nil {
		r.Findings = []LocalHealthFinding{}
	}
	for i := range r.Findings {
		r.Findings[i].Normalize()
	}
	if r.SecondaryFindings == nil {
		r.SecondaryFindings = []LocalHealthFinding{}
	}
	for i := range r.SecondaryFindings {
		r.SecondaryFindings[i].Normalize()
	}
}

// LocalHealthTuningSnapshot records an immutable pre-tuning backup for rollback.
type LocalHealthTuningSnapshot struct {
	SnapshotID     string                 `json:"snapshot_id"`
	IdempotencyKey string                 `json:"idempotency_key"`
	ReportID       string                 `json:"report_id"`
	FindingIDs     []string               `json:"finding_ids"`
	ComputerID     string                 `json:"computer_id"`
	ExecutionMode  string                 `json:"execution_mode"`
	Status         string                 `json:"status"`
	ParamDiffs     []LocalHealthParamDiff `json:"param_diffs"`
	AppliedAtMs    *int64                 `json:"applied_at_ms,omitempty"`
	RolledBackAtMs *int64                 `json:"rolled_back_at_ms,omitempty"`
	RollbackReason *string                `json:"rollback_reason,omitempty"`
	CanRollback    bool                   `json:"can_rollback"`
	ErrorDetail    *string                `json:"error_detail,omitempty"`
	CreatedAtMs    int64                  `json:"created_at_ms"`
}

// Normalize ensures all slices inside a tuning snapshot are non-nil.
func (s *LocalHealthTuningSnapshot) Normalize() {
	if s == nil {
		return
	}
	if s.FindingIDs == nil {
		s.FindingIDs = []string{}
	}
	if s.ParamDiffs == nil {
		s.ParamDiffs = []LocalHealthParamDiff{}
	}
}

// LocalHealthMetricDelta captures one before-versus-after verification metric delta.
type LocalHealthMetricDelta struct {
	MetricKey   string  `json:"metric_key"`
	BeforeValue float64 `json:"before_value"`
	AfterValue  float64 `json:"after_value"`
	DeltaPct    float64 `json:"delta_pct"`
	Unit        string  `json:"unit"`
	Direction   string  `json:"direction"`
}

// LocalHealthVerification tracks 48h / N-turn post-tuning baseline verification.
type LocalHealthVerification struct {
	VerificationID        string                   `json:"verification_id"`
	SnapshotID            string                   `json:"snapshot_id"`
	ReportID              string                   `json:"report_id"`
	ComputerID            string                   `json:"computer_id"`
	BaselineStartMs       int64                    `json:"baseline_start_ms"`
	BaselineEndMs         int64                    `json:"baseline_end_ms"`
	EvalStartMs           int64                    `json:"eval_start_ms"`
	EvalTargetEndMs       int64                    `json:"eval_target_end_ms"`
	MinPostTurns          int                      `json:"min_post_turns"`
	PostValidTurns        int                      `json:"post_valid_turns"`
	BaselineMetrics       LocalHealthWindowMetrics `json:"baseline_metrics"`
	PostMetrics           LocalHealthWindowMetrics `json:"post_metrics"`
	Deltas                []LocalHealthMetricDelta `json:"deltas"`
	Verdict               string                   `json:"verdict"`
	RollbackRecommended   bool                     `json:"rollback_recommended"`
	AutoRollbackTriggered bool                     `json:"auto_rollback_triggered"`
	EvaluatedAtMs         *int64                   `json:"evaluated_at_ms,omitempty"`
	UpdatedAtMs           int64                    `json:"updated_at_ms"`
}

// Normalize ensures verification slices are non-nil.
func (v *LocalHealthVerification) Normalize() {
	if v == nil {
		return
	}
	if v.Deltas == nil {
		v.Deltas = []LocalHealthMetricDelta{}
	}
}

// LocalHealthPolicy configures checkup cadence, verification window, and future auto-apply mode.
type LocalHealthPolicy struct {
	Mode                  string `json:"mode"`
	PeriodicIntervalHours int    `json:"periodic_interval_hours"`
	VerificationHours     int    `json:"verification_hours"`
	MinSampleTurns        int    `json:"min_sample_turns"`
	MaxAutoRiskLevel      string `json:"max_auto_risk_level"`
	AutoRollbackEnabled   bool   `json:"auto_rollback_enabled"`
	UpdatedAtMs           int64  `json:"updated_at_ms"`
}

// LocalHealthPolicyPatch updates a subset of policy settings.
type LocalHealthPolicyPatch struct {
	Mode                  *string `json:"mode,omitempty"`
	PeriodicIntervalHours *int    `json:"periodic_interval_hours,omitempty"`
	VerificationHours     *int    `json:"verification_hours,omitempty"`
	MinSampleTurns        *int    `json:"min_sample_turns,omitempty"`
	MaxAutoRiskLevel      *string `json:"max_auto_risk_level,omitempty"`
	AutoRollbackEnabled   *bool   `json:"auto_rollback_enabled,omitempty"`
}

// LocalHealthComputerSummary is a lightweight per-computer summary for ambient badges.
type LocalHealthComputerSummary struct {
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

// TenantLocalHealthSummaryResponse is returned by GET /v0/tenants/{tenantId}/local-health/summary.
type TenantLocalHealthSummaryResponse struct {
	HighestSeverity string                       `json:"highest_severity"`
	ActionableCount int                          `json:"actionable_count"`
	RegressedCount  int                          `json:"regressed_count"`
	Computers       []LocalHealthComputerSummary `json:"computers"`
}

// Normalize guarantees non-nil Computers slice.
func (s *TenantLocalHealthSummaryResponse) Normalize() {
	if s == nil {
		return
	}
	if s.Computers == nil {
		s.Computers = []LocalHealthComputerSummary{}
	}
}

// LocalHealthOverviewResponse is returned by GET .../local-computers/{computerId}/local-health.
type LocalHealthOverviewResponse struct {
	Supported          bool                        `json:"supported"`
	ComputerID         string                      `json:"computer_id"`
	Online             bool                        `json:"online"`
	ViewerIsOwner      bool                        `json:"viewer_is_owner"`
	Writable           bool                        `json:"writable"`
	EngineKind         string                      `json:"engine_kind"`
	Status             string                      `json:"status"`
	HealthScore        int                         `json:"health_score"`
	DaemonConfigGen    int64                       `json:"daemon_config_gen"`
	SamplingProgress   LocalHealthSamplingProgress `json:"sampling_progress"`
	CurrentMetrics     LocalHealthWindowMetrics    `json:"current_metrics"`
	LatestReport       *LocalHealthReport          `json:"latest_report"`
	RecentReports      []LocalHealthReportSummary  `json:"recent_reports"`
	ActiveVerification *LocalHealthVerification    `json:"active_verification"`
	Snapshots          []LocalHealthTuningSnapshot `json:"snapshots"`
	Policy             LocalHealthPolicy           `json:"policy"`
}

// Normalize guarantees every nested slice and map inside the overview is non-nil.
func (o *LocalHealthOverviewResponse) Normalize() {
	if o == nil {
		return
	}
	if o.LatestReport != nil {
		o.LatestReport.Normalize()
	}
	if o.RecentReports == nil {
		o.RecentReports = []LocalHealthReportSummary{}
	}
	if o.ActiveVerification != nil {
		o.ActiveVerification.Normalize()
	}
	if o.Snapshots == nil {
		o.Snapshots = []LocalHealthTuningSnapshot{}
	}
	for i := range o.Snapshots {
		o.Snapshots[i].Normalize()
	}
}

// UnsupportedLocalHealthOverview builds a safe, non-nil empty overview for legacy servers.
func UnsupportedLocalHealthOverview(computerID string) LocalHealthOverviewResponse {
	out := LocalHealthOverviewResponse{
		Supported:  false,
		ComputerID: computerID,
		EngineKind: LocalHealthEngineNone,
		Status:     LocalHealthStatusHiddenCloudOnly,
		SamplingProgress: LocalHealthSamplingProgress{
			MinSampleTurns: 20,
			WindowDays:     7,
		},
		RecentReports: []LocalHealthReportSummary{},
		Snapshots:     []LocalHealthTuningSnapshot{},
		Policy: LocalHealthPolicy{
			Mode:                  "recommend_only",
			PeriodicIntervalHours: 168,
			VerificationHours:     48,
			MinSampleTurns:        20,
			MaxAutoRiskLevel:      "low",
		},
	}
	out.Normalize()
	return out
}

// RunLocalHealthCheckupRequest is sent to POST .../local-health/run.
type RunLocalHealthCheckupRequest struct {
	Force *bool `json:"force,omitempty"`
}

// RunLocalHealthCheckupResponse is returned by POST .../local-health/run.
type RunLocalHealthCheckupResponse struct {
	Report   LocalHealthReport           `json:"report"`
	Overview LocalHealthOverviewResponse `json:"overview"`
}

// Normalize ensures all slices inside the run response are non-nil.
func (r *RunLocalHealthCheckupResponse) Normalize() {
	if r == nil {
		return
	}
	r.Report.Normalize()
	r.Overview.Normalize()
}

// ApplyLocalHealthTuningRequest is sent to POST .../local-health/apply.
type ApplyLocalHealthTuningRequest struct {
	ReportID                string   `json:"report_id"`
	FindingIDs              []string `json:"finding_ids"`
	IdempotencyKey          string   `json:"idempotency_key"`
	ExpectedDaemonConfigGen *int64   `json:"expected_daemon_config_gen,omitempty"`
}

// ApplyLocalHealthTuningResponse is returned by POST .../local-health/apply.
type ApplyLocalHealthTuningResponse struct {
	Snapshot             LocalHealthTuningSnapshot `json:"snapshot"`
	Verification         *LocalHealthVerification  `json:"verification"`
	PendingAgentSwitches []string                  `json:"pending_agent_switches"`
	ReloadRequired       bool                      `json:"reload_required"`
	EstimatedReloadSec   int                       `json:"estimated_reload_sec"`
}

// Normalize ensures all slices inside the apply response are non-nil.
func (r *ApplyLocalHealthTuningResponse) Normalize() {
	if r == nil {
		return
	}
	r.Snapshot.Normalize()
	if r.Verification != nil {
		r.Verification.Normalize()
	}
	if r.PendingAgentSwitches == nil {
		r.PendingAgentSwitches = []string{}
	}
}

// RollbackLocalHealthTuningRequest is sent to POST .../local-health/rollback.
type RollbackLocalHealthTuningRequest struct {
	SnapshotID      string  `json:"snapshot_id"`
	IdempotencyKey  string  `json:"idempotency_key"`
	Force           *bool   `json:"force,omitempty"`
	SkipDriftedKeys *bool   `json:"skip_drifted_keys,omitempty"`
	Reason          *string `json:"reason,omitempty"`
}

// RollbackLocalHealthTuningResponse is returned by POST .../local-health/rollback.
type RollbackLocalHealthTuningResponse struct {
	Snapshot     LocalHealthTuningSnapshot `json:"snapshot"`
	RestoredKeys []string                  `json:"restored_keys"`
	SkippedKeys  []string                  `json:"skipped_keys"`
}

// Normalize ensures all slices inside the rollback response are non-nil.
func (r *RollbackLocalHealthTuningResponse) Normalize() {
	if r == nil {
		return
	}
	r.Snapshot.Normalize()
	if r.RestoredKeys == nil {
		r.RestoredKeys = []string{}
	}
	if r.SkippedKeys == nil {
		r.SkippedKeys = []string{}
	}
}

// DismissLocalHealthFindingRequest is sent to POST .../local-health/dismiss.
type DismissLocalHealthFindingRequest struct {
	ReportID         string  `json:"report_id"`
	Action           string  `json:"action"`
	FindingID        *string `json:"finding_id,omitempty"`
	RuleID           *string `json:"rule_id,omitempty"`
	DedupFingerprint *string `json:"dedup_fingerprint,omitempty"`
	SnoozeDays       *int    `json:"snooze_days,omitempty"`
}

// DismissLocalHealthFindingResponse is returned by POST .../local-health/dismiss.
type DismissLocalHealthFindingResponse struct {
	OK           bool   `json:"ok"`
	ReportStatus string `json:"report_status"`
	MutedUntilMs *int64 `json:"muted_until_ms,omitempty"`
}

// UpdateLocalHealthPolicyResponse is returned by PATCH .../local-health/policy.
type UpdateLocalHealthPolicyResponse struct {
	Policy LocalHealthPolicy `json:"policy"`
}

// LocalHealthConflictError represents a typed HTTP 409 conflict returned by apply or rollback.
type LocalHealthConflictError struct {
	StatusCode  int           `json:"status_code"`
	Code        string        `json:"code"`
	Message     string        `json:"message"`
	RequestID   string        `json:"request_id,omitempty"`
	DriftedKeys []string      `json:"drifted_keys"`
	Details     []ErrorDetail `json:"details"`
	Retryable   bool          `json:"retryable"`
	cause       error
}

func (e *LocalHealthConflictError) Error() string {
	if e == nil {
		return ""
	}
	if e.Code != "" && e.Message != "" {
		return fmt.Sprintf("local health conflict %s: %s", e.Code, e.Message)
	}
	if e.Code != "" {
		return fmt.Sprintf("local health conflict %s", e.Code)
	}
	return "local health conflict"
}

// Unwrap preserves access to the underlying *APIError via errors.As.
func (e *LocalHealthConflictError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.cause
}

// AsLocalHealthConflict extracts a typed *LocalHealthConflictError when present.
func AsLocalHealthConflict(err error) (*LocalHealthConflictError, bool) {
	var conflict *LocalHealthConflictError
	if errors.As(err, &conflict) && conflict != nil {
		return conflict, true
	}
	return nil, false
}

func isLocalHealthDomainNotFoundCode(code string) bool {
	switch code {
	case "LOCAL_HEALTH_NOT_FOUND",
		"LOCAL_COMPUTER_NOT_FOUND",
		"REPORT_NOT_FOUND",
		"SNAPSHOT_NOT_FOUND",
		"FINDING_NOT_FOUND",
		"TENANT_NOT_FOUND":
		return true
	default:
		return false
	}
}

// IsLocalHealthUnsupportedError reports whether the server or target Daemon
// does not implement local health routes (used for read/probe degradation).
func IsLocalHealthUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return true
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
		if code == "LOCAL_HEALTH_UNSUPPORTED" {
			return true
		}
		if isLocalHealthDomainNotFoundCode(code) {
			return false
		}
		switch apiErr.StatusCode {
		case http.StatusNotImplemented, http.StatusMethodNotAllowed:
			return true
		case http.StatusNotFound:
			return code == "" || code == "NOT FOUND" || code == "NOT_FOUND" || code == "ROUTE_NOT_FOUND" || code == "NOT_AVAILABLE_ON_MOBILE"
		}
	}
	return false
}

// IsLocalHealthWriteUnsupportedError reports whether a mutating local health
// call failed because the server or Daemon does not support local health.
// Business 404 responses (missing report, finding, or snapshot) are never
// misclassified as host-wide unsupport.
func IsLocalHealthWriteUnsupportedError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return true
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
		if code == "LOCAL_HEALTH_UNSUPPORTED" {
			return true
		}
		if isLocalHealthDomainNotFoundCode(code) || code == "NOT_FOUND" {
			return false
		}
		switch apiErr.StatusCode {
		case http.StatusNotImplemented, http.StatusMethodNotAllowed:
			return true
		case http.StatusNotFound:
			return code == "" || code == "NOT FOUND" || code == "ROUTE_NOT_FOUND" || code == "NOT_AVAILABLE_ON_MOBILE"
		}
	}
	return false
}

func wrapLocalHealthConflict(err error) error {
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr == nil {
		return err
	}
	code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
	if code == "LOCAL_HEALTH_UNSUPPORTED" {
		return err
	}
	isKnownCode := code == LocalHealthConflictApplyInProgress ||
		code == LocalHealthConflictConfigDrifted ||
		code == LocalHealthConflictManualDriftDetected ||
		code == LocalHealthConflictRollbackInProgress
	if apiErr.StatusCode != http.StatusConflict && !isKnownCode {
		return err
	}
	drifted := make([]string, 0, len(apiErr.DriftedKeys))
	for _, k := range apiErr.DriftedKeys {
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			drifted = append(drifted, trimmed)
		}
	}
	details := apiErr.ParsedDetails()
	if details == nil {
		details = []ErrorDetail{}
	}
	return &LocalHealthConflictError{
		StatusCode:  apiErr.StatusCode,
		Code:        code,
		Message:     apiErr.Message,
		RequestID:   apiErr.RequestID,
		DriftedKeys: drifted,
		Details:     details,
		Retryable:   apiErr.Retryable,
		cause:       apiErr,
	}
}

func localHealthPath(tenantID, computerID, suffix string) string {
	base := fmt.Sprintf(
		"/v0/tenants/%s/local-computers/%s/local-health",
		url.PathEscape(tenantID),
		url.PathEscape(computerID),
	)
	if suffix == "" {
		return base
	}
	return base + "/" + suffix
}

// GetTenantLocalHealthSummary fetches GET /v0/tenants/{tenantId}/local-health/summary.
// Older servers returning 404/501 degrade silently to an empty non-nil summary.
func (c *Client) GetTenantLocalHealthSummary(
	ctx context.Context,
	tenantID string,
) (TenantLocalHealthSummaryResponse, error) {
	var out TenantLocalHealthSummaryResponse
	path := fmt.Sprintf("/v0/tenants/%s/local-health/summary", url.PathEscape(tenantID))
	err := c.DoJSON(ctx, http.MethodGet, path, nil, &out)
	if err != nil {
		if IsLocalHealthUnsupportedError(err) {
			return TenantLocalHealthSummaryResponse{
				HighestSeverity: "none",
				Computers:       []LocalHealthComputerSummary{},
			}, nil
		}
		return TenantLocalHealthSummaryResponse{Computers: []LocalHealthComputerSummary{}}, err
	}
	out.Normalize()
	return out, nil
}

// GetLocalHealthOverview fetches GET /v0/tenants/{tenantId}/local-computers/{computerId}/local-health.
// Older servers returning 404/501 degrade silently to supported=false with non-nil slices.
func (c *Client) GetLocalHealthOverview(
	ctx context.Context,
	tenantID, computerID string,
) (LocalHealthOverviewResponse, error) {
	var out LocalHealthOverviewResponse
	err := c.DoJSON(ctx, http.MethodGet, localHealthPath(tenantID, computerID, ""), nil, &out)
	if err != nil {
		if IsLocalHealthUnsupportedError(err) {
			return UnsupportedLocalHealthOverview(computerID), nil
		}
		return UnsupportedLocalHealthOverview(computerID), err
	}
	if out.ComputerID == "" {
		out.ComputerID = computerID
	}
	out.Normalize()
	return out, nil
}

// RunLocalHealthCheckup triggers POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-health/run.
// Older servers returning 404/501 degrade silently to an unsupported overview response.
func (c *Client) RunLocalHealthCheckup(
	ctx context.Context,
	tenantID, computerID string,
	req RunLocalHealthCheckupRequest,
) (RunLocalHealthCheckupResponse, error) {
	var out RunLocalHealthCheckupResponse
	err := c.DoJSON(ctx, http.MethodPost, localHealthPath(tenantID, computerID, "run"), req, &out)
	if err != nil {
		if IsLocalHealthUnsupportedError(err) {
			resp := RunLocalHealthCheckupResponse{
				Overview: UnsupportedLocalHealthOverview(computerID),
			}
			resp.Normalize()
			return resp, nil
		}
		return RunLocalHealthCheckupResponse{Overview: UnsupportedLocalHealthOverview(computerID)}, err
	}
	out.Normalize()
	return out, nil
}

// ApplyLocalHealthTuning triggers POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-health/apply.
// HTTP 409 conflicts (APPLY_IN_PROGRESS / CONFIG_DRIFTED) are returned as *LocalHealthConflictError.
func (c *Client) ApplyLocalHealthTuning(
	ctx context.Context,
	tenantID, computerID string,
	req ApplyLocalHealthTuningRequest,
) (ApplyLocalHealthTuningResponse, error) {
	if req.FindingIDs == nil {
		req.FindingIDs = []string{}
	}
	var out ApplyLocalHealthTuningResponse
	err := c.DoJSON(ctx, http.MethodPost, localHealthPath(tenantID, computerID, "apply"), req, &out)
	if err != nil {
		return ApplyLocalHealthTuningResponse{PendingAgentSwitches: []string{}}, wrapLocalHealthConflict(err)
	}
	out.Normalize()
	return out, nil
}

// RollbackLocalHealthTuning triggers POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-health/rollback.
// HTTP 409 conflicts (MANUAL_DRIFT_DETECTED / ROLLBACK_IN_PROGRESS) are returned as *LocalHealthConflictError.
func (c *Client) RollbackLocalHealthTuning(
	ctx context.Context,
	tenantID, computerID string,
	req RollbackLocalHealthTuningRequest,
) (RollbackLocalHealthTuningResponse, error) {
	var out RollbackLocalHealthTuningResponse
	err := c.DoJSON(ctx, http.MethodPost, localHealthPath(tenantID, computerID, "rollback"), req, &out)
	if err != nil {
		return RollbackLocalHealthTuningResponse{
			RestoredKeys: []string{},
			SkippedKeys:  []string{},
		}, wrapLocalHealthConflict(err)
	}
	out.Normalize()
	return out, nil
}

// DismissLocalHealthFinding triggers POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-health/dismiss.
func (c *Client) DismissLocalHealthFinding(
	ctx context.Context,
	tenantID, computerID string,
	req DismissLocalHealthFindingRequest,
) (DismissLocalHealthFindingResponse, error) {
	var out DismissLocalHealthFindingResponse
	err := c.DoJSON(ctx, http.MethodPost, localHealthPath(tenantID, computerID, "dismiss"), req, &out)
	if err != nil {
		if IsLocalHealthWriteUnsupportedError(err) {
			return DismissLocalHealthFindingResponse{OK: false, ReportStatus: ""}, nil
		}
		return DismissLocalHealthFindingResponse{}, err
	}
	return out, nil
}

// UpdateLocalHealthPolicy sends PATCH /v0/tenants/{tenantId}/local-computers/{computerId}/local-health/policy.
func (c *Client) UpdateLocalHealthPolicy(
	ctx context.Context,
	tenantID, computerID string,
	patch LocalHealthPolicyPatch,
) (UpdateLocalHealthPolicyResponse, error) {
	var out UpdateLocalHealthPolicyResponse
	err := c.DoJSON(ctx, http.MethodPatch, localHealthPath(tenantID, computerID, "policy"), patch, &out)
	return out, err
}
