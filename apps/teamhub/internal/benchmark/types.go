// Package benchmark provides TeamHub's Silicon Leaderboard & Real Agent
// Benchmark domain service, repository interface, and Gin HTTP handlers.
package benchmark

import (
	"errors"
	"time"
)

// Axis identifies one of the four ranked dimensions of the Silicon Leaderboard.
type Axis string

const (
	// AxisSpeed ranks submissions by decode throughput (tok/s).
	AxisSpeed Axis = "speed"
	// AxisEfficiency ranks submissions by power efficiency (tok/s per Watt).
	AxisEfficiency Axis = "efficiency"
	// AxisEndurance ranks submissions by multi-window sustained stability without throttling.
	AxisEndurance Axis = "endurance"
	// AxisAgent ranks submissions by Real Linger Agent Probe composite score.
	AxisAgent Axis = "agent"
)

// HardwareClass groups normalized silicon hardware into comparable tiers.
type HardwareClass string

const (
	// HardwareClassAppleSiliconUMA identifies Apple Silicon unified memory machines.
	HardwareClassAppleSiliconUMA HardwareClass = "apple_silicon_uma"
	// HardwareClassNVIDIADiscrete identifies discrete NVIDIA GPU machines.
	HardwareClassNVIDIADiscrete HardwareClass = "nvidia_discrete"
	// HardwareClassAMDDiscrete identifies discrete AMD GPU machines.
	HardwareClassAMDDiscrete HardwareClass = "amd_discrete"
	// HardwareClassCPUOnly identifies machines without a recognized GPU accelerator.
	HardwareClassCPUOnly HardwareClass = "cpu_only"
)

// Badge identifies a deterministic silicon benchmark award.
type Badge string

const (
	// BadgeBandwidthMaximizer is awarded when memory bandwidth utilization reaches >= 75%.
	BadgeBandwidthMaximizer Badge = "bandwidth_maximizer"
	// BadgeEfficiencyKing is awarded when sustained efficiency reaches >= 1.5 tok/s/W.
	BadgeEfficiencyKing Badge = "efficiency_king"
	// BadgeThermalIronman is awarded when sustained endurance reaches >= 90 stability with zero throttling.
	BadgeThermalIronman Badge = "thermal_ironman"
	// BadgeToolPrecisionAce is awarded when JSON schema compliance and tool-call fidelity both reach >= 95%.
	BadgeToolPrecisionAce Badge = "tool_precision_ace"
)

// ErrorCode identifies structured domain errors mapped to HTTP responses.
type ErrorCode string

const (
	// ErrorCodeInvalidRequest indicates malformed JSON or invalid query parameters.
	ErrorCodeInvalidRequest ErrorCode = "INVALID_REQUEST"
	// ErrorCodeOptInRequired indicates a submission lacked explicit opt_in=true.
	ErrorCodeOptInRequired ErrorCode = "OPT_IN_REQUIRED"
	// ErrorCodePIIRejected indicates a submission contained identifying information or paths.
	ErrorCodePIIRejected ErrorCode = "PII_REJECTED"
	// ErrorCodeValidationFailed indicates one or more metric ranges or required fields failed validation.
	ErrorCodeValidationFailed ErrorCode = "VALIDATION_FAILED"
)

// ValidationError carries a structured error code and field-level diagnostic message.
type ValidationError struct {
	Code    ErrorCode
	Field   string
	Message string
}

// Error implements the error interface.
func (e *ValidationError) Error() string {
	if e.Field != "" {
		return e.Field + ": " + e.Message
	}
	return e.Message
}

// ErrUnsupportedAxis indicates a query requested an unrecognized leaderboard axis.
var ErrUnsupportedAxis = errors.New("unsupported leaderboard axis")

// SubmissionInput is the anonymized opt-in payload accepted by POST /v0/local-benchmarks/submissions.
type SubmissionInput struct {
	SchemaVersion               string        `json:"schema_version"`
	OptIn                       bool          `json:"opt_in"`
	MeasuredAt                  string        `json:"measured_at,omitempty"`
	HardwareFingerprint         string        `json:"hardware_fingerprint"`
	HardwareClass               HardwareClass `json:"hardware_class,omitempty"`
	Architecture                string        `json:"architecture,omitempty"`
	Platform                    string        `json:"platform,omitempty"`
	Arch                        string        `json:"arch,omitempty"`
	GPUModel                    string        `json:"gpu_model"`
	MemoryTotalGB               uint64        `json:"memory_total_gb"`
	VRAMTotalGB                 uint64        `json:"vram_total_gb,omitempty"`
	ModelID                     string        `json:"model_id"`
	Quant                       string        `json:"quant"`
	Engine                      string        `json:"engine"`
	ContextWindow               uint64        `json:"context_window"`
	Slots                       uint64        `json:"slots"`
	KVQuant                     string        `json:"kv_quant,omitempty"`
	PrefillTokS                 float64       `json:"prefill_tok_s"`
	DecodeTokS                  float64       `json:"decode_tok_s"`
	TTFTMs                      float64       `json:"ttft_ms"`
	BandwidthEfficiencyPct      *float64      `json:"bandwidth_efficiency_pct,omitempty"`
	ToksPerWatt                 *float64      `json:"tok_s_per_watt,omitempty"`
	AveragePowerW               *float64      `json:"average_power_w,omitempty"`
	StabilityScore              float64       `json:"stability_score"`
	ThroughputRetentionPct      float64       `json:"throughput_retention_pct"`
	ThermalThrottled            bool          `json:"thermal_throttled"`
	JSONSchemaCompliancePct     float64       `json:"json_schema_compliance_pct"`
	ToolCallFidelityPct         float64       `json:"tool_call_fidelity_pct"`
	LongContextDegradationRatio float64       `json:"long_context_degradation_ratio"`
	AgentCompositeScore         float64       `json:"agent_composite_score"`
	BottleneckKind              string        `json:"bottleneck_kind,omitempty"`
	IntegrityDigest             string        `json:"integrity_digest,omitempty"`
}

// SubmissionRecord is the stored, normalized, and scored benchmark submission.
type SubmissionRecord struct {
	ID                          string        `json:"id"`
	SubmittedAt                 time.Time     `json:"submitted_at"`
	MeasuredAt                  string        `json:"measured_at"`
	HardwareFingerprint         string        `json:"hardware_fingerprint"`
	HardwareClass               HardwareClass `json:"hardware_class"`
	Architecture                string        `json:"architecture"`
	Platform                    string        `json:"platform"`
	Arch                        string        `json:"arch"`
	GPUModel                    string        `json:"gpu_model"`
	NormalizedGPU               string        `json:"normalized_gpu"`
	MemoryTotalGB               uint64        `json:"memory_total_gb"`
	VRAMTotalGB                 uint64        `json:"vram_total_gb,omitempty"`
	ModelID                     string        `json:"model_id"`
	Quant                       string        `json:"quant"`
	Engine                      string        `json:"engine"`
	ContextWindow               uint64        `json:"context_window"`
	Slots                       uint64        `json:"slots"`
	KVQuant                     string        `json:"kv_quant,omitempty"`
	PrefillTokS                 float64       `json:"prefill_tok_s"`
	DecodeTokS                  float64       `json:"decode_tok_s"`
	TTFTMs                      float64       `json:"ttft_ms"`
	BandwidthEfficiencyPct      *float64      `json:"bandwidth_efficiency_pct,omitempty"`
	ToksPerWatt                 *float64      `json:"tok_s_per_watt,omitempty"`
	AveragePowerW               *float64      `json:"average_power_w,omitempty"`
	StabilityScore              float64       `json:"stability_score"`
	ThroughputRetentionPct      float64       `json:"throughput_retention_pct"`
	ThermalThrottled            bool          `json:"thermal_throttled"`
	JSONSchemaCompliancePct     float64       `json:"json_schema_compliance_pct"`
	ToolCallFidelityPct         float64       `json:"tool_call_fidelity_pct"`
	LongContextDegradationRatio float64       `json:"long_context_degradation_ratio"`
	AgentCompositeScore         float64       `json:"agent_composite_score"`
	BottleneckKind              string        `json:"bottleneck_kind"`
	IntegrityDigest             string        `json:"integrity_digest,omitempty"`
	Badges                      []Badge       `json:"badges"`
}

// AxisPercentiles holds percentile standings (0..100, higher is better) across all 4 axes.
type AxisPercentiles struct {
	Speed      float64  `json:"speed"`
	Efficiency *float64 `json:"efficiency,omitempty"`
	Endurance  float64  `json:"endurance"`
	Agent      float64  `json:"agent"`
	Overall    float64  `json:"overall"`
}

// SubmitResponse is returned by POST /v0/local-benchmarks/submissions.
type SubmitResponse struct {
	Submission  SubmissionRecord `json:"submission"`
	Percentiles AxisPercentiles  `json:"percentiles"`
	Badges      []Badge          `json:"badges"`
}

// LeaderboardFilter specifies axis, filtering, and pagination for leaderboard queries.
type LeaderboardFilter struct {
	Axis          Axis
	HardwareClass HardwareClass
	ModelID       string
	Quant         string
	Limit         int
	Offset        int
}

// LeaderboardEntry represents one ranked submission row on the leaderboard.
type LeaderboardEntry struct {
	Rank       int              `json:"rank"`
	Percentile float64          `json:"percentile"`
	AxisScore  float64          `json:"axis_score"`
	Submission SubmissionRecord `json:"submission"`
}

// LeaderboardResponse is returned by GET /v0/local-benchmarks/leaderboard.
type LeaderboardResponse struct {
	Axis       Axis               `json:"axis"`
	Total      int                `json:"total"`
	Limit      int                `json:"limit"`
	Offset     int                `json:"offset"`
	HasMore    bool               `json:"has_more"`
	NextOffset *int               `json:"next_offset,omitempty"`
	Entries    []LeaderboardEntry `json:"entries"`
}

// RecommendationQuery requests "Copy My Config" peer recommendations and percentile ranks.
type RecommendationQuery struct {
	GPUModel                string
	MemoryGB                uint64
	HardwareClass           HardwareClass
	ModelID                 string
	UserDecodeTokS          *float64
	UserToksPerWatt         *float64
	UserBandwidthEffPct     *float64
	UserStabilityScore      *float64
	UserThermalThrottled    bool
	UserJSONSchemaPct       *float64
	UserToolFidelityPct     *float64
	UserAgentCompositeScore *float64
}

// RecommendationResponse is returned by GET /v0/local-benchmarks/recommendations.
type RecommendationResponse struct {
	GPUModel                 string           `json:"gpu_model"`
	HardwareClass            HardwareClass    `json:"hardware_class"`
	MemoryGB                 uint64           `json:"memory_gb"`
	MatchScope               string           `json:"match_scope"`
	SampleCount              int              `json:"sample_count"`
	MedianDecodeTokS         float64          `json:"median_decode_tok_s"`
	MedianPrefillTokS        float64          `json:"median_prefill_tok_s"`
	P90DecodeTokS            float64          `json:"p90_decode_tok_s"`
	BestQuant                string           `json:"best_quant"`
	RecommendedEngine        string           `json:"recommended_engine"`
	RecommendedSlots         uint64           `json:"recommended_slots"`
	RecommendedContextWindow uint64           `json:"recommended_context_window"`
	RecommendedKVQuant       string           `json:"recommended_kv_quant"`
	Percentiles              *AxisPercentiles `json:"percentiles,omitempty"`
	Badges                   []Badge          `json:"badges"`
}
