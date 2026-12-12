// Package benchmark implements the Local Computer Daemon's 4-axis local LLM
// benchmark runner, opt-in anonymized submission builder, and local hardware
// peer configuration recommender.
package benchmark

import (
	"context"
	"errors"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Axis identifies one of the four standardized local LLM benchmark axes.
type Axis string

const (
	// AxisSpeed measures raw prefill/decode throughput and memory bandwidth efficiency.
	AxisSpeed Axis = "speed"
	// AxisEfficiency measures tokens per second per Watt using host power sensors.
	AxisEfficiency Axis = "efficiency"
	// AxisEndurance measures multi-window sustained throughput and thermal throttling.
	AxisEndurance Axis = "endurance"
	// AxisAgent measures real Linger agent JSON schema, tool-call, and long-context quality.
	AxisAgent Axis = "agent"
)

// Badge identifies a deterministic hardware or benchmark achievement award.
type Badge string

const (
	// BadgeBandwidthMaximizer is awarded for sustained high memory bandwidth utilization.
	BadgeBandwidthMaximizer Badge = "bandwidth_maximizer"
	// BadgeEfficiencyKing is awarded for high token throughput per Watt.
	BadgeEfficiencyKing Badge = "efficiency_king"
	// BadgeThermalIronman is awarded for high multi-window endurance without throttling.
	BadgeThermalIronman Badge = "thermal_ironman"
	// BadgeToolPrecisionAce is awarded for high JSON schema and tool-call fidelity.
	BadgeToolPrecisionAce Badge = "tool_precision_ace"
)

// HardwareClass categorizes the host silicon architecture for leaderboard grouping.
type HardwareClass string

const (
	// HardwareClassAppleSiliconUMA identifies Apple Silicon unified memory machines.
	HardwareClassAppleSiliconUMA HardwareClass = "apple_silicon_uma"
	// HardwareClassNVIDIADiscrete identifies systems running discrete NVIDIA GPUs.
	HardwareClassNVIDIADiscrete HardwareClass = "nvidia_discrete"
	// HardwareClassAMDDiscrete identifies systems running discrete AMD GPUs.
	HardwareClassAMDDiscrete HardwareClass = "amd_discrete"
	// HardwareClassCPUOnly identifies systems without a recognized GPU accelerator.
	HardwareClassCPUOnly HardwareClass = "cpu_only"
)

var (
	// ErrInvalidLoopbackURL indicates a benchmark target endpoint is not a valid loopback HTTP URL.
	ErrInvalidLoopbackURL = errors.New("benchmark endpoint must be a direct loopback HTTP URL")
	// ErrInvalidConfig indicates a benchmark run configuration is missing required fields.
	ErrInvalidConfig = errors.New("invalid benchmark configuration")
	// ErrOptInRequired indicates an anonymized leaderboard submission was requested without opt-in.
	ErrOptInRequired = errors.New("explicit opt-in is required to build a leaderboard submission")
	// ErrPIIViolation indicates a submission candidate failed anonymized privacy validation.
	ErrPIIViolation = errors.New("submission contains disallowed identifying information")
)

// TelemetrySampler abstracts live hardware and inference telemetry collection.
// telemetry.Collector satisfies this interface directly.
type TelemetrySampler interface {
	Sample(ctx context.Context) (wire.SystemTelemetrySnapshot, error)
}

// RunConfig configures a single 4-axis local model benchmark execution.
type RunConfig struct {
	// EndpointURL is the OpenAI-compatible loopback base URL (e.g. http://127.0.0.1:8080/v1).
	EndpointURL string
	// APIKey is an optional bearer token for the loopback server. It is never persisted or emitted.
	APIKey string
	// ModelID is the canonical model identifier (e.g. "qwen2.5-coder-7b-instruct").
	ModelID string
	// RequestModel overrides the model field sent in chat completion payloads when non-empty.
	RequestModel string
	// Quant is the model quantization tag (e.g. "Q4_K_M", "Q8_0", "MLX-4bit").
	Quant string
	// Engine is the inference runtime (e.g. "llama.cpp", "mlx", "polystrata").
	Engine string
	// ContextWindow is the configured model context window in tokens.
	ContextWindow uint64
	// Slots is the configured server concurrency slot count.
	Slots uint64
	// KVQuant is the configured KV cache quantization (e.g. "f16", "q8_0", "q4_0").
	KVQuant string
	// ModelWeightsBytes overrides active model weight bytes when telemetry does not report them.
	ModelWeightsBytes uint64
	// SpeedPromptWords controls the synthetic prompt size for the speed pass.
	SpeedPromptWords int
	// SpeedMaxTokens controls the generation cap for the speed pass.
	SpeedMaxTokens int
	// EnduranceWindows controls the number of sustained load windows (defaults to 3).
	EnduranceWindows int
	// EndurancePauseBetweenWindows optionally pauses between endurance windows.
	EndurancePauseBetweenWindows time.Duration
	// LongContextPaddingWords controls the distractor padding size for the long-context KV probe.
	LongContextPaddingWords int
	// RequestTimeout bounds each individual OpenAI-compatible request.
	RequestTimeout time.Duration
	// OnProgress is an optional callback reporting phase transitions and 0..100 progress.
	OnProgress func(phase string, progressPct int)
}

// HardwareProfile captures sanitized hardware attributes observed during a benchmark.
// Hostnames, serial numbers, paths, and IP addresses are intentionally excluded.
type HardwareProfile struct {
	HardwareClass       HardwareClass `json:"hardware_class"`
	Architecture        string        `json:"architecture"`
	Platform            string        `json:"platform"`
	Arch                string        `json:"arch"`
	ChipName            string        `json:"chip_name"`
	GPUModel            string        `json:"gpu_model"`
	MemoryTotalGB       uint64        `json:"memory_total_gb"`
	VRAMTotalGB         uint64        `json:"vram_total_gb,omitempty"`
	TheoreticalBWGbS    *float64      `json:"theoretical_bw_gb_s,omitempty"`
	HardwareFingerprint string        `json:"hardware_fingerprint"`
}

// SpeedResult captures pure prefill/decode throughput and memory bandwidth efficiency.
type SpeedResult struct {
	PrefillTokS                  float64  `json:"prefill_tok_s"`
	DecodeTokS                   float64  `json:"decode_tok_s"`
	TTFTMs                       float64  `json:"ttft_ms"`
	PromptTokens                 uint64   `json:"prompt_tokens"`
	CompletionTokens             uint64   `json:"completion_tokens"`
	ActiveWeightsBytes           uint64   `json:"active_weights_bytes,omitempty"`
	TheoreticalBandwidthGBs      *float64 `json:"theoretical_bandwidth_gb_s,omitempty"`
	EffectiveDecodeBandwidthGBs  *float64 `json:"effective_decode_bandwidth_gb_s,omitempty"`
	TheoreticalDecodeCeilingTokS *float64 `json:"theoretical_decode_ceiling_tok_s,omitempty"`
	BandwidthEfficiencyPct       *float64 `json:"bandwidth_efficiency_pct,omitempty"`
}

// EfficiencyResult captures power-normalized inference throughput.
type EfficiencyResult struct {
	ToksPerWatt      *float64 `json:"tok_s_per_watt,omitempty"`
	AveragePowerW    *float64 `json:"average_power_w,omitempty"`
	PeakPowerW       *float64 `json:"peak_power_w,omitempty"`
	PowerSource      string   `json:"power_source"`
	PowerSampleCount int      `json:"power_sample_count"`
}

// EnduranceWindow records one measurement interval during sustained load.
type EnduranceWindow struct {
	WindowIndex      int      `json:"window_index"`
	DecodeTokS       float64  `json:"decode_tok_s"`
	PrefillTokS      float64  `json:"prefill_tok_s"`
	TempC            *float64 `json:"temp_c,omitempty"`
	PowerW           *float64 `json:"power_w,omitempty"`
	ThermalThrottled bool     `json:"thermal_throttled"`
}

// EnduranceResult captures sustained multi-window thermal stability metrics.
type EnduranceResult struct {
	Windows                []EnduranceWindow `json:"windows"`
	StabilityScore         float64           `json:"stability_score"`
	ThroughputRetentionPct float64           `json:"throughput_retention_pct"`
	PeakTempC              *float64          `json:"peak_temp_c,omitempty"`
	ThermalThrottled       bool              `json:"thermal_throttled"`
	ThrottleReason         string            `json:"throttle_reason,omitempty"`
}

// AgentProbeCaseResult captures the pass/fail result of a single Linger agent probe case.
type AgentProbeCaseResult struct {
	CaseID    string  `json:"case_id"`
	Category  string  `json:"category"`
	Passed    bool    `json:"passed"`
	Score     float64 `json:"score"`
	LatencyMs float64 `json:"latency_ms"`
	ErrorCode string  `json:"error_code,omitempty"`
}

// AgentProbeResult captures the standardized Real Linger Agent Probe outcomes.
type AgentProbeResult struct {
	JSONSchemaCompliancePct     float64                `json:"json_schema_compliance_pct"`
	ToolCallFidelityPct         float64                `json:"tool_call_fidelity_pct"`
	LongContextAccuracyPct      float64                `json:"long_context_accuracy_pct"`
	LongContextDegradationRatio float64                `json:"long_context_degradation_ratio"`
	ShortContextDecodeTokS      float64                `json:"short_context_decode_tok_s"`
	LongContextDecodeTokS       float64                `json:"long_context_decode_tok_s"`
	CompositeScore              float64                `json:"composite_score"`
	Cases                       []AgentProbeCaseResult `json:"cases"`
}

// Report aggregates all 4 benchmark axes alongside sanitized hardware context.
type Report struct {
	SchemaVersion string                         `json:"schema_version"`
	MeasuredAt    string                         `json:"measured_at"`
	ModelID       string                         `json:"model_id"`
	Quant         string                         `json:"quant"`
	Engine        string                         `json:"engine"`
	ContextWindow uint64                         `json:"context_window"`
	Slots         uint64                         `json:"slots"`
	KVQuant       string                         `json:"kv_quant,omitempty"`
	Hardware      HardwareProfile                `json:"hardware"`
	Speed         SpeedResult                    `json:"speed"`
	Efficiency    EfficiencyResult               `json:"efficiency"`
	Endurance     EnduranceResult                `json:"endurance"`
	AgentProbe    AgentProbeResult               `json:"agent_probe"`
	Bottleneck    wire.SystemTelemetryBottleneck `json:"bottleneck"`
	Badges        []Badge                        `json:"badges"`
}
