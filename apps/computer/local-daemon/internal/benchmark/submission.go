package benchmark

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	// SubmissionSchemaVersion identifies anonymized benchmark payloads sent to TeamHub.
	SubmissionSchemaVersion = "linger.local-benchmark-submission/v1"
)

var (
	ipv4Pattern     = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)
	emailPattern    = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	unixPathPattern = regexp.MustCompile(`(?i)/(?:users|home|var|tmp|etc|opt|mnt)/[^\s"']+`)
	winPathPattern  = regexp.MustCompile(`(?i)[a-z]:\\[^\s"']+`)
	hostLocalSuffix = regexp.MustCompile(`(?i)\b[a-z0-9-]+\.(?:local|lan|home|internal|corp)(?:$|[\s:/?#])`)
)

// SubmissionOptions controls building an anonymized opt-in leaderboard submission.
type SubmissionOptions struct {
	// OptIn must be explicitly true; otherwise BuildAnonymizedSubmission returns ErrOptInRequired.
	OptIn bool
	// SigningKey is an optional shared/HMAC key; when empty a deterministic SHA-256 integrity digest is computed.
	SigningKey []byte
}

// AnonymizedSubmission is the privacy-stripped payload submitted to TeamHub's
// Silicon Leaderboard endpoint. It never carries hostnames, IPs, file paths,
// prompts, or model completions.
type AnonymizedSubmission struct {
	SchemaVersion               string        `json:"schema_version"`
	OptIn                       bool          `json:"opt_in"`
	MeasuredAt                  string        `json:"measured_at"`
	HardwareFingerprint         string        `json:"hardware_fingerprint"`
	HardwareClass               HardwareClass `json:"hardware_class"`
	Architecture                string        `json:"architecture"`
	Platform                    string        `json:"platform"`
	Arch                        string        `json:"arch"`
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
	BottleneckKind              string        `json:"bottleneck_kind"`
	IntegrityDigest             string        `json:"integrity_digest"`
}

// ComputeHardwareFingerprint returns a deterministic SHA-256 fingerprint derived
// exclusively from anonymized hardware tier attributes (never hostnames or IDs).
func ComputeHardwareFingerprint(hw HardwareProfile) string {
	normGPU := telemetry.NormalizeGPUName(hw.GPUModel)
	if normGPU == "" {
		normGPU = strings.ToLower(strings.TrimSpace(hw.ChipName))
	}
	canonical := fmt.Sprintf(
		"v1|%s|%s|%s|%s|%s|%d|%d",
		hw.HardwareClass,
		strings.ToLower(strings.TrimSpace(hw.Architecture)),
		strings.ToLower(strings.TrimSpace(hw.Platform)),
		strings.ToLower(strings.TrimSpace(hw.Arch)),
		normGPU,
		hw.MemoryTotalGB,
		hw.VRAMTotalGB,
	)
	sum := sha256.Sum256([]byte(canonical))
	return hex.EncodeToString(sum[:])
}

// BuildAnonymizedSubmission constructs a validated, PII-stripped submission from a Report.
func BuildAnonymizedSubmission(report Report, opts SubmissionOptions) (AnonymizedSubmission, error) {
	if !opts.OptIn {
		return AnonymizedSubmission{}, ErrOptInRequired
	}

	gpuModel := stripSensitiveTokens(report.Hardware.GPUModel)
	if gpuModel == "" {
		gpuModel = stripSensitiveTokens(report.Hardware.ChipName)
	}
	modelID := stripSensitiveTokens(report.ModelID)
	quant := stripSensitiveTokens(report.Quant)
	engine := stripSensitiveTokens(report.Engine)
	kvQuant := stripSensitiveTokens(report.KVQuant)

	sanitizedHW := report.Hardware
	sanitizedHW.GPUModel = gpuModel
	fingerprint := ComputeHardwareFingerprint(sanitizedHW)

	sub := AnonymizedSubmission{
		SchemaVersion:               SubmissionSchemaVersion,
		OptIn:                       true,
		MeasuredAt:                  report.MeasuredAt,
		HardwareFingerprint:         fingerprint,
		HardwareClass:               sanitizedHW.HardwareClass,
		Architecture:                strings.ToLower(strings.TrimSpace(sanitizedHW.Architecture)),
		Platform:                    strings.ToLower(strings.TrimSpace(sanitizedHW.Platform)),
		Arch:                        strings.ToLower(strings.TrimSpace(sanitizedHW.Arch)),
		GPUModel:                    gpuModel,
		MemoryTotalGB:               sanitizedHW.MemoryTotalGB,
		VRAMTotalGB:                 sanitizedHW.VRAMTotalGB,
		ModelID:                     modelID,
		Quant:                       quant,
		Engine:                      engine,
		ContextWindow:               report.ContextWindow,
		Slots:                       report.Slots,
		KVQuant:                     kvQuant,
		PrefillTokS:                 round1(report.Speed.PrefillTokS),
		DecodeTokS:                  round1(report.Speed.DecodeTokS),
		TTFTMs:                      round1(report.Speed.TTFTMs),
		BandwidthEfficiencyPct:      cloneFloatPtr(report.Speed.BandwidthEfficiencyPct),
		ToksPerWatt:                 cloneFloatPtr(report.Efficiency.ToksPerWatt),
		AveragePowerW:               cloneFloatPtr(report.Efficiency.AveragePowerW),
		StabilityScore:              round1(report.Endurance.StabilityScore),
		ThroughputRetentionPct:      round1(report.Endurance.ThroughputRetentionPct),
		ThermalThrottled:            report.Endurance.ThermalThrottled,
		JSONSchemaCompliancePct:     round1(report.AgentProbe.JSONSchemaCompliancePct),
		ToolCallFidelityPct:         round1(report.AgentProbe.ToolCallFidelityPct),
		LongContextDegradationRatio: round2(report.AgentProbe.LongContextDegradationRatio),
		AgentCompositeScore:         round1(report.AgentProbe.CompositeScore),
		BottleneckKind:              strings.TrimSpace(report.Bottleneck.Kind),
	}
	sub.IntegrityDigest = ComputeSubmissionDigest(sub, opts.SigningKey)

	if err := ValidateAnonymizedSubmission(sub); err != nil {
		return AnonymizedSubmission{}, err
	}
	return sub, nil
}

// ComputeSubmissionDigest calculates a canonical SHA-256 or HMAC-SHA256 digest
// over the immutable performance and hardware fields of an AnonymizedSubmission.
func ComputeSubmissionDigest(sub AnonymizedSubmission, signingKey []byte) string {
	canonical := fmt.Sprintf(
		"%s|%s|%s|%s|%s|%s|%d|%d|%d|%.1f|%.1f|%.1f|%.1f|%t|%.1f|%.1f|%.2f",
		sub.SchemaVersion,
		sub.HardwareFingerprint,
		sub.HardwareClass,
		sub.GPUModel,
		sub.ModelID,
		sub.Quant,
		sub.MemoryTotalGB,
		sub.ContextWindow,
		sub.Slots,
		sub.PrefillTokS,
		sub.DecodeTokS,
		sub.TTFTMs,
		sub.StabilityScore,
		sub.ThermalThrottled,
		sub.JSONSchemaCompliancePct,
		sub.ToolCallFidelityPct,
		sub.LongContextDegradationRatio,
	)
	if len(signingKey) > 0 {
		mac := hmac.New(sha256.New, signingKey)
		_, _ = mac.Write([]byte(canonical))
		return "hmac-sha256:" + hex.EncodeToString(mac.Sum(nil))
	}
	sum := sha256.Sum256([]byte(canonical))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ValidateAnonymizedSubmission verifies that a submission has explicit opt-in,
// valid numeric bounds, and zero PII or filesystem paths.
func ValidateAnonymizedSubmission(sub AnonymizedSubmission) error {
	if !sub.OptIn {
		return ErrOptInRequired
	}
	if strings.TrimSpace(sub.ModelID) == "" || strings.TrimSpace(sub.GPUModel) == "" {
		return fmt.Errorf("%w: model_id and gpu_model are required", ErrInvalidConfig)
	}
	if strings.TrimSpace(sub.HardwareFingerprint) == "" || strings.TrimSpace(sub.IntegrityDigest) == "" {
		return fmt.Errorf("%w: fingerprint and integrity_digest are required", ErrInvalidConfig)
	}
	if isInvalidPositiveFloat(sub.DecodeTokS) || isInvalidPositiveFloat(sub.PrefillTokS) {
		return fmt.Errorf("%w: prefill_tok_s and decode_tok_s must be finite positive numbers", ErrInvalidConfig)
	}
	if sub.BandwidthEfficiencyPct != nil && (*sub.BandwidthEfficiencyPct < 0 || *sub.BandwidthEfficiencyPct > 100) {
		return fmt.Errorf("%w: bandwidth_efficiency_pct out of range", ErrInvalidConfig)
	}

	fieldsToScan := []string{
		sub.GPUModel,
		sub.ModelID,
		sub.Quant,
		sub.Engine,
		sub.KVQuant,
		sub.Architecture,
		sub.Platform,
		sub.Arch,
		sub.BottleneckKind,
	}
	for _, value := range fieldsToScan {
		if containsDisallowedPII(value) {
			return fmt.Errorf("%w: sensitive pattern detected", ErrPIIViolation)
		}
	}
	return nil
}

func containsDisallowedPII(value string) bool {
	if value == "" {
		return false
	}
	return ipv4Pattern.MatchString(value) ||
		emailPattern.MatchString(value) ||
		unixPathPattern.MatchString(value) ||
		winPathPattern.MatchString(value) ||
		hostLocalSuffix.MatchString(value)
}

func stripSensitiveTokens(raw string) string {
	cleaned := strings.TrimSpace(raw)
	cleaned = ipv4Pattern.ReplaceAllString(cleaned, "")
	cleaned = emailPattern.ReplaceAllString(cleaned, "")
	cleaned = unixPathPattern.ReplaceAllString(cleaned, "")
	cleaned = winPathPattern.ReplaceAllString(cleaned, "")
	cleaned = hostLocalSuffix.ReplaceAllString(cleaned, "")
	return sanitizeLabel(cleaned)
}

func cloneFloatPtr(v *float64) *float64 {
	if v == nil {
		return nil
	}
	c := *v
	return &c
}

func isInvalidPositiveFloat(v float64) bool {
	return math.IsNaN(v) || math.IsInf(v, 0) || v <= 0
}
