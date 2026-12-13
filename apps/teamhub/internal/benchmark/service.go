package benchmark

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	defaultLeaderboardLimit = 20
	maxLeaderboardLimit     = 100
	maxTokPerSecond         = 100000.0
	maxPowerWatts           = 5000.0
	maxToksPerWatt          = 500.0
)

var (
	gpuVendorWords  = regexp.MustCompile(`\b(nvidia|geforce|tesla|quadro|amd|radeon)\b`)
	multiSpace      = regexp.MustCompile(`\s+`)
	ipv4Pattern     = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)
	ipv6Pattern     = regexp.MustCompile(`(?i)\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b`)
	emailPattern    = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	unixPathPattern = regexp.MustCompile(`(?i)/(?:users|home|var|tmp|etc|opt|mnt)/[^\s"']+`)
	winPathPattern  = regexp.MustCompile(`(?i)[a-z]:\\[^\s"']+`)
	hostLocalSuffix = regexp.MustCompile(`(?i)\b[a-z0-9-]+\.(?:local|lan|home|internal|corp)(?:$|[\s:/?#])`)
	hexDigestRE     = regexp.MustCompile(`^(?:sha256|hmac-sha256):[0-9a-f]{64}$`)
)

// ServiceOptions configures the benchmark domain Service.
type ServiceOptions struct {
	// Now overrides the clock in tests.
	Now func() time.Time
}

// Service validates anonymized opt-in benchmark submissions, maintains Silicon
// Leaderboard rankings across all four axes, and computes hardware-tier peer
// configuration recommendations and achievement badges.
type Service struct {
	repo Repository
	now  func() time.Time
}

// NewService constructs a Service backed by repo. If repo is nil, an in-memory
// repository is created automatically.
func NewService(repo Repository, opts ...ServiceOptions) *Service {
	if repo == nil {
		repo = NewMemoryRepository()
	}
	now := time.Now
	if len(opts) > 0 && opts[0].Now != nil {
		now = opts[0].Now
	}
	return &Service{
		repo: repo,
		now:  now,
	}
}

// Submit validates an anonymized opt-in submission, persists it, computes axis
// percentile standings against existing entries, and awards achievement badges.
func (s *Service) Submit(ctx context.Context, input SubmissionInput) (SubmitResponse, error) {
	if err := ValidateSubmissionInput(input); err != nil {
		return SubmitResponse{}, err
	}

	now := s.now().UTC()
	measuredAt := strings.TrimSpace(input.MeasuredAt)
	if measuredAt == "" {
		measuredAt = now.Format(time.RFC3339Nano)
	}
	gpuModel := cleanLabel(input.GPUModel)
	normGPU := NormalizeGPUName(gpuModel)
	hwClass := input.HardwareClass
	if hwClass == "" {
		hwClass = ClassifyHardware(input.Architecture, input.Platform, gpuModel)
	}
	arch := strings.ToLower(strings.TrimSpace(input.Architecture))
	if arch == "" {
		if hwClass == HardwareClassAppleSiliconUMA {
			arch = "uma"
		} else {
			arch = "discrete"
		}
	}
	bottleneck := strings.TrimSpace(input.BottleneckKind)
	if bottleneck == "" {
		bottleneck = inferBottleneckKind(input)
	}
	agentComposite := round1(input.AgentCompositeScore)
	if agentComposite == 0 && (input.JSONSchemaCompliancePct > 0 || input.ToolCallFidelityPct > 0) {
		kvHealth := clampFloat(input.LongContextDegradationRatio*100.0, 0, 100)
		agentComposite = round1(input.JSONSchemaCompliancePct*0.40 + input.ToolCallFidelityPct*0.40 + kvHealth*0.20)
	}

	record := SubmissionRecord{
		ID:                          idgen.New("lbench"),
		SubmittedAt:                 now,
		MeasuredAt:                  measuredAt,
		HardwareFingerprint:         strings.TrimSpace(input.HardwareFingerprint),
		HardwareClass:               hwClass,
		Architecture:                arch,
		Platform:                    strings.ToLower(strings.TrimSpace(input.Platform)),
		Arch:                        strings.ToLower(strings.TrimSpace(input.Arch)),
		GPUModel:                    gpuModel,
		NormalizedGPU:               normGPU,
		MemoryTotalGB:               input.MemoryTotalGB,
		VRAMTotalGB:                 input.VRAMTotalGB,
		ModelID:                     cleanLabel(input.ModelID),
		Quant:                       cleanLabel(input.Quant),
		Engine:                      cleanLabel(input.Engine),
		ContextWindow:               input.ContextWindow,
		Slots:                       input.Slots,
		KVQuant:                     cleanLabel(input.KVQuant),
		PrefillTokS:                 round1(input.PrefillTokS),
		DecodeTokS:                  round1(input.DecodeTokS),
		TTFTMs:                      round1(input.TTFTMs),
		BandwidthEfficiencyPct:      roundFloatPtr1(input.BandwidthEfficiencyPct),
		ToksPerWatt:                 roundFloatPtr2(input.ToksPerWatt),
		AveragePowerW:               roundFloatPtr1(input.AveragePowerW),
		StabilityScore:              round1(input.StabilityScore),
		ThroughputRetentionPct:      round1(input.ThroughputRetentionPct),
		ThermalThrottled:            input.ThermalThrottled,
		JSONSchemaCompliancePct:     round1(input.JSONSchemaCompliancePct),
		ToolCallFidelityPct:         round1(input.ToolCallFidelityPct),
		LongContextDegradationRatio: round2(input.LongContextDegradationRatio),
		AgentCompositeScore:         agentComposite,
		BottleneckKind:              bottleneck,
		IntegrityDigest:             strings.TrimSpace(input.IntegrityDigest),
	}
	record.Badges = EvaluateBadges(record)

	if err := s.repo.Save(ctx, record); err != nil {
		return SubmitResponse{}, err
	}

	all, err := s.repo.List(ctx)
	if err != nil {
		return SubmitResponse{}, err
	}
	percentiles := computeRecordPercentiles(record, all)

	return SubmitResponse{
		Submission:  record,
		Percentiles: percentiles,
		Badges:      record.Badges,
	}, nil
}

// Leaderboard returns ranked entries along the selected axis with optional
// hardware class, model, and quantization filters plus offset/limit pagination.
func (s *Service) Leaderboard(ctx context.Context, filter LeaderboardFilter) (LeaderboardResponse, error) {
	axis := filter.Axis
	if axis == "" {
		axis = AxisSpeed
	}
	if !isValidAxis(axis) {
		return LeaderboardResponse{}, &ValidationError{
			Code:    ErrorCodeInvalidRequest,
			Field:   "axis",
			Message: "axis must be one of speed, efficiency, endurance, or agent",
		}
	}
	if filter.HardwareClass != "" && !isValidHardwareClass(filter.HardwareClass) {
		return LeaderboardResponse{}, &ValidationError{
			Code:    ErrorCodeInvalidRequest,
			Field:   "hardware_class",
			Message: "unsupported hardware_class filter",
		}
	}

	limit := filter.Limit
	if limit <= 0 {
		limit = defaultLeaderboardLimit
	}
	if limit > maxLeaderboardLimit {
		limit = maxLeaderboardLimit
	}
	offset := max(0, filter.Offset)

	all, err := s.repo.List(ctx)
	if err != nil {
		return LeaderboardResponse{}, err
	}

	wantModel := strings.ToLower(strings.TrimSpace(filter.ModelID))
	wantQuant := strings.ToLower(strings.TrimSpace(filter.Quant))

	filtered := make([]SubmissionRecord, 0, len(all))
	for _, rec := range all {
		if filter.HardwareClass != "" && rec.HardwareClass != filter.HardwareClass {
			continue
		}
		if wantModel != "" && !strings.Contains(strings.ToLower(rec.ModelID), wantModel) {
			continue
		}
		if wantQuant != "" && !strings.EqualFold(rec.Quant, wantQuant) {
			continue
		}
		if axis == AxisEfficiency && (rec.ToksPerWatt == nil || *rec.ToksPerWatt <= 0) {
			continue
		}
		filtered = append(filtered, rec)
	}

	sort.Slice(filtered, func(i, j int) bool {
		si := axisScore(filtered[i], axis)
		sj := axisScore(filtered[j], axis)
		if si != sj {
			return si > sj
		}
		if filtered[i].DecodeTokS != filtered[j].DecodeTokS {
			return filtered[i].DecodeTokS > filtered[j].DecodeTokS
		}
		if filtered[i].AgentCompositeScore != filtered[j].AgentCompositeScore {
			return filtered[i].AgentCompositeScore > filtered[j].AgentCompositeScore
		}
		if !filtered[i].SubmittedAt.Equal(filtered[j].SubmittedAt) {
			return filtered[i].SubmittedAt.After(filtered[j].SubmittedAt)
		}
		return filtered[i].ID < filtered[j].ID
	})

	total := len(filtered)
	start := min(offset, total)
	end := min(start+limit, total)

	entries := make([]LeaderboardEntry, 0, end-start)
	for idx := start; idx < end; idx++ {
		rec := filtered[idx]
		rank := idx + 1
		pct := 100.0
		if total > 1 {
			pct = round1((float64(total-rank) / float64(total-1)) * 100.0)
		}
		entries = append(entries, LeaderboardEntry{
			Rank:       rank,
			Percentile: pct,
			AxisScore:  axisScore(rec, axis),
			Submission: rec,
		})
	}

	hasMore := end < total
	var nextOffset *int
	if hasMore {
		n := end
		nextOffset = &n
	}

	return LeaderboardResponse{
		Axis:       axis,
		Total:      total,
		Limit:      limit,
		Offset:     offset,
		HasMore:    hasMore,
		NextOffset: nextOffset,
		Entries:    entries,
	}, nil
}

// Recommendations computes "Copy My Config" median peer settings, percentile
// standing, and hardware badges for a given GPU model and memory tier.
func (s *Service) Recommendations(ctx context.Context, query RecommendationQuery) (RecommendationResponse, error) {
	if err := ValidateRecommendationQuery(query); err != nil {
		return RecommendationResponse{}, err
	}
	gpuModel := cleanLabel(query.GPUModel)
	if gpuModel == "" && query.HardwareClass == "" {
		return RecommendationResponse{}, &ValidationError{
			Code:    ErrorCodeInvalidRequest,
			Field:   "gpu_model",
			Message: "gpu_model or hardware_class is required",
		}
	}
	if containsDisallowedPII(gpuModel) || containsDisallowedPII(query.ModelID) {
		return RecommendationResponse{}, &ValidationError{
			Code:    ErrorCodePIIRejected,
			Field:   "gpu_model",
			Message: "query contains disallowed identifying information",
		}
	}

	hwClass := query.HardwareClass
	if hwClass == "" {
		hwClass = ClassifyHardware("", "", gpuModel)
	}
	if !isValidHardwareClass(hwClass) {
		return RecommendationResponse{}, &ValidationError{
			Code:    ErrorCodeInvalidRequest,
			Field:   "hardware_class",
			Message: "unsupported hardware_class",
		}
	}

	all, err := s.repo.List(ctx)
	if err != nil {
		return RecommendationResponse{}, err
	}

	normTarget := NormalizeGPUName(gpuModel)
	wantModel := strings.ToLower(strings.TrimSpace(query.ModelID))

	matched, scope := matchPeerRecords(all, hwClass, normTarget, query.MemoryGB, wantModel)

	resp := RecommendationResponse{
		GPUModel:      gpuModel,
		HardwareClass: hwClass,
		MemoryGB:      query.MemoryGB,
		MatchScope:    scope,
		SampleCount:   len(matched),
		Badges:        []Badge{},
	}

	if len(matched) == 0 {
		applyFallbackRecommendation(&resp)
	} else {
		decodes := make([]float64, 0, len(matched))
		prefills := make([]float64, 0, len(matched))
		for _, rec := range matched {
			decodes = append(decodes, rec.DecodeTokS)
			prefills = append(prefills, rec.PrefillTokS)
		}
		sort.Float64s(decodes)
		sort.Float64s(prefills)

		resp.MedianDecodeTokS = round1(percentileSorted(decodes, 0.50))
		resp.MedianPrefillTokS = round1(percentileSorted(prefills, 0.50))
		resp.P90DecodeTokS = round1(percentileSorted(decodes, 0.90))

		best := pickBestConfigRecord(matched)
		resp.BestQuant = best.Quant
		resp.RecommendedEngine = best.Engine
		resp.RecommendedSlots = max(uint64(1), best.Slots)
		resp.RecommendedContextWindow = max(uint64(4096), best.ContextWindow)
		if best.KVQuant != "" {
			resp.RecommendedKVQuant = best.KVQuant
		} else {
			resp.RecommendedKVQuant = "q8_0"
		}
		if resp.GPUModel == "" {
			resp.GPUModel = best.GPUModel
		}
	}

	// Compute user percentile & badges if user metrics were provided, otherwise derive tier exemplar badges.
	if hasUserMetrics(query) {
		synthetic := SubmissionRecord{
			DecodeTokS:              derefFloat(query.UserDecodeTokS),
			ToksPerWatt:             query.UserToksPerWatt,
			BandwidthEfficiencyPct:  query.UserBandwidthEffPct,
			StabilityScore:          derefFloat(query.UserStabilityScore),
			ThermalThrottled:        query.UserThermalThrottled,
			JSONSchemaCompliancePct: derefFloat(query.UserJSONSchemaPct),
			ToolCallFidelityPct:     derefFloat(query.UserToolFidelityPct),
			AgentCompositeScore:     derefFloat(query.UserAgentCompositeScore),
		}
		resp.Badges = EvaluateBadges(synthetic)
		cohort := matched
		if len(cohort) == 0 {
			cohort = all
		}
		if len(cohort) > 0 {
			pct := computeRecordPercentiles(synthetic, cohort)
			resp.Percentiles = &pct
		}
	} else if len(matched) > 0 {
		resp.Badges = EvaluateBadges(pickBestConfigRecord(matched))
	}

	return resp, nil
}

// ValidateRecommendationQuery enforces finite non-negative bounds on optional
// user metrics and hardware parameters supplied to recommendation queries.
func ValidateRecommendationQuery(query RecommendationQuery) error {
	if len(strings.TrimSpace(query.GPUModel)) > 256 {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "gpu_model",
			Message: "gpu_model exceeds maximum length",
		}
	}
	if len(strings.TrimSpace(query.ModelID)) > 256 {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "model_id",
			Message: "model_id exceeds maximum length",
		}
	}
	if query.MemoryGB > 4096 {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "memory_gb",
			Message: "memory_gb must be between 0 and 4096",
		}
	}
	if query.UserDecodeTokS != nil && !isFiniteInRange(*query.UserDecodeTokS, 0, maxTokPerSecond) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "decode_tok_s",
			Message: "decode_tok_s must be finite and within 0..100000",
		}
	}
	if query.UserToksPerWatt != nil && !isFiniteInRange(*query.UserToksPerWatt, 0, maxToksPerWatt) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "tok_s_per_watt",
			Message: "tok_s_per_watt must be finite and within 0..500",
		}
	}
	if query.UserBandwidthEffPct != nil && !isFiniteInRange(*query.UserBandwidthEffPct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "bandwidth_efficiency_pct",
			Message: "bandwidth_efficiency_pct must be finite and within 0..100",
		}
	}
	if query.UserStabilityScore != nil && !isFiniteInRange(*query.UserStabilityScore, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "stability_score",
			Message: "stability_score must be finite and within 0..100",
		}
	}
	if query.UserJSONSchemaPct != nil && !isFiniteInRange(*query.UserJSONSchemaPct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "json_schema_compliance_pct",
			Message: "json_schema_compliance_pct must be finite and within 0..100",
		}
	}
	if query.UserToolFidelityPct != nil && !isFiniteInRange(*query.UserToolFidelityPct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "tool_call_fidelity_pct",
			Message: "tool_call_fidelity_pct must be finite and within 0..100",
		}
	}
	if query.UserAgentCompositeScore != nil && !isFiniteInRange(*query.UserAgentCompositeScore, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "agent_composite_score",
			Message: "agent_composite_score must be finite and within 0..100",
		}
	}
	return nil
}

// ValidateSubmissionInput enforces opt-in consent, strict PII absence, valid
// numeric bounds, and optional digest verification.
func ValidateSubmissionInput(input SubmissionInput) error {
	if !input.OptIn {
		return &ValidationError{
			Code:    ErrorCodeOptInRequired,
			Field:   "opt_in",
			Message: "explicit opt_in=true is required for anonymized benchmark submissions",
		}
	}

	stringFields := []struct {
		name  string
		value string
		req   bool
	}{
		{"hardware_fingerprint", input.HardwareFingerprint, true},
		{"gpu_model", input.GPUModel, true},
		{"model_id", input.ModelID, true},
		{"quant", input.Quant, true},
		{"engine", input.Engine, true},
		{"kv_quant", input.KVQuant, false},
		{"architecture", input.Architecture, false},
		{"platform", input.Platform, false},
		{"arch", input.Arch, false},
		{"bottleneck_kind", input.BottleneckKind, false},
		{"schema_version", input.SchemaVersion, true},
	}

	for _, f := range stringFields {
		trimmed := strings.TrimSpace(f.value)
		if f.req && trimmed == "" {
			return &ValidationError{
				Code:    ErrorCodeValidationFailed,
				Field:   f.name,
				Message: "field is required",
			}
		}
		if len(trimmed) > 256 {
			return &ValidationError{
				Code:    ErrorCodeValidationFailed,
				Field:   f.name,
				Message: "field exceeds maximum length",
			}
		}
		if containsDisallowedPII(trimmed) {
			return &ValidationError{
				Code:    ErrorCodePIIRejected,
				Field:   f.name,
				Message: "field contains disallowed identifying information or local filesystem path",
			}
		}
	}

	if input.HardwareClass != "" && !isValidHardwareClass(input.HardwareClass) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "hardware_class",
			Message: "unsupported hardware_class value",
		}
	}
	if input.MemoryTotalGB == 0 || input.MemoryTotalGB > 4096 {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "memory_total_gb",
			Message: "memory_total_gb must be between 1 and 4096",
		}
	}
	if input.ContextWindow < 256 || input.ContextWindow > 2097152 {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "context_window",
			Message: "context_window must be between 256 and 2097152",
		}
	}
	if input.Slots == 0 || input.Slots > 256 {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "slots",
			Message: "slots must be between 1 and 256",
		}
	}
	if !isFiniteInRange(input.PrefillTokS, 0.01, maxTokPerSecond) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "prefill_tok_s",
			Message: "prefill_tok_s must be a positive finite number",
		}
	}
	if !isFiniteInRange(input.DecodeTokS, 0.01, maxTokPerSecond) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "decode_tok_s",
			Message: "decode_tok_s must be a positive finite number",
		}
	}
	if !isFiniteInRange(input.TTFTMs, 0, 600000) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "ttft_ms",
			Message: "ttft_ms must be non-negative and finite",
		}
	}
	if input.BandwidthEfficiencyPct != nil && !isFiniteInRange(*input.BandwidthEfficiencyPct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "bandwidth_efficiency_pct",
			Message: "bandwidth_efficiency_pct must be within 0..100",
		}
	}
	if input.ToksPerWatt != nil && !isFiniteInRange(*input.ToksPerWatt, 0.001, maxToksPerWatt) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "tok_s_per_watt",
			Message: "tok_s_per_watt must be positive and within plausible physical bounds",
		}
	}
	if input.AveragePowerW != nil && !isFiniteInRange(*input.AveragePowerW, 0.5, maxPowerWatts) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "average_power_w",
			Message: "average_power_w must be within 0.5..5000 W",
		}
	}
	if !isFiniteInRange(input.StabilityScore, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "stability_score",
			Message: "stability_score must be within 0..100",
		}
	}
	if !isFiniteInRange(input.ThroughputRetentionPct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "throughput_retention_pct",
			Message: "throughput_retention_pct must be within 0..100",
		}
	}
	if !isFiniteInRange(input.JSONSchemaCompliancePct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "json_schema_compliance_pct",
			Message: "json_schema_compliance_pct must be within 0..100",
		}
	}
	if !isFiniteInRange(input.ToolCallFidelityPct, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "tool_call_fidelity_pct",
			Message: "tool_call_fidelity_pct must be within 0..100",
		}
	}
	if !isFiniteInRange(input.LongContextDegradationRatio, 0, 2.0) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "long_context_degradation_ratio",
			Message: "long_context_degradation_ratio must be within 0..2.0",
		}
	}
	if !isFiniteInRange(input.AgentCompositeScore, 0, 100) {
		return &ValidationError{
			Code:    ErrorCodeValidationFailed,
			Field:   "agent_composite_score",
			Message: "agent_composite_score must be within 0..100",
		}
	}

	if digest := strings.TrimSpace(input.IntegrityDigest); digest != "" {
		if !hexDigestRE.MatchString(digest) {
			return &ValidationError{
				Code:    ErrorCodeValidationFailed,
				Field:   "integrity_digest",
				Message: "integrity_digest must be a valid sha256 or hmac-sha256 hex digest",
			}
		}
		if strings.HasPrefix(digest, "sha256:") {
			expected := computeCanonicalSHA256Digest(input)
			if digest != expected {
				return &ValidationError{
					Code:    ErrorCodeValidationFailed,
					Field:   "integrity_digest",
					Message: "integrity_digest does not match canonical submission payload",
				}
			}
		}
	}

	return nil
}

// EvaluateBadges awards deterministic hardware badges for a benchmark record.
func EvaluateBadges(rec SubmissionRecord) []Badge {
	badges := make([]Badge, 0, 4)
	if rec.BandwidthEfficiencyPct != nil && *rec.BandwidthEfficiencyPct >= 75.0 {
		badges = append(badges, BadgeBandwidthMaximizer)
	}
	if rec.ToksPerWatt != nil && *rec.ToksPerWatt >= 1.5 {
		badges = append(badges, BadgeEfficiencyKing)
	}
	if !rec.ThermalThrottled && rec.StabilityScore >= 90.0 {
		badges = append(badges, BadgeThermalIronman)
	}
	if rec.JSONSchemaCompliancePct >= 95.0 && rec.ToolCallFidelityPct >= 95.0 {
		badges = append(badges, BadgeToolPrecisionAce)
	}
	return badges
}

// NormalizeGPUName canonicalizes a GPU name for peer grouping and leaderboard filters.
func NormalizeGPUName(name string) string {
	lower := strings.ToLower(strings.ReplaceAll(name, "-", " "))
	stripped := gpuVendorWords.ReplaceAllString(lower, " ")
	return strings.TrimSpace(multiSpace.ReplaceAllString(stripped, " "))
}

// ClassifyHardware infers a HardwareClass from architecture, platform, and GPU label.
func ClassifyHardware(architecture, platform, gpuModel string) HardwareClass {
	combined := strings.ToLower(gpuModel)
	if strings.Contains(combined, "apple m") || (strings.EqualFold(platform, "darwin") && strings.EqualFold(architecture, "uma")) {
		return HardwareClassAppleSiliconUMA
	}
	if strings.Contains(combined, "nvidia") || strings.Contains(combined, "geforce") ||
		strings.Contains(combined, "rtx") || strings.Contains(combined, "a100") ||
		strings.Contains(combined, "h100") || strings.Contains(combined, "h200") {
		return HardwareClassNVIDIADiscrete
	}
	if strings.Contains(combined, "amd") || strings.Contains(combined, "radeon") ||
		strings.Contains(combined, "rx ") || strings.Contains(combined, "instinct") {
		return HardwareClassAMDDiscrete
	}
	return HardwareClassCPUOnly
}

func computeCanonicalSHA256Digest(input SubmissionInput) string {
	hwClass := input.HardwareClass
	if hwClass == "" {
		hwClass = ClassifyHardware(input.Architecture, input.Platform, input.GPUModel)
	}
	canonical := fmt.Sprintf(
		"%s|%s|%s|%s|%s|%s|%d|%d|%d|%.1f|%.1f|%.1f|%.1f|%t|%.1f|%.1f|%.2f",
		strings.TrimSpace(input.SchemaVersion),
		strings.TrimSpace(input.HardwareFingerprint),
		hwClass,
		cleanLabel(input.GPUModel),
		cleanLabel(input.ModelID),
		cleanLabel(input.Quant),
		input.MemoryTotalGB,
		input.ContextWindow,
		input.Slots,
		round1(input.PrefillTokS),
		round1(input.DecodeTokS),
		round1(input.TTFTMs),
		round1(input.StabilityScore),
		input.ThermalThrottled,
		round1(input.JSONSchemaCompliancePct),
		round1(input.ToolCallFidelityPct),
		round2(input.LongContextDegradationRatio),
	)
	sum := sha256.Sum256([]byte(canonical))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func axisScore(rec SubmissionRecord, axis Axis) float64 {
	switch axis {
	case AxisEfficiency:
		if rec.ToksPerWatt != nil {
			return round2(*rec.ToksPerWatt)
		}
		return 0
	case AxisEndurance:
		if rec.ThermalThrottled {
			return round1(max(0, rec.StabilityScore-15.0))
		}
		return round1(rec.StabilityScore)
	case AxisAgent:
		return round1(rec.AgentCompositeScore)
	default:
		return round1(rec.DecodeTokS)
	}
}

func computeRecordPercentiles(target SubmissionRecord, cohort []SubmissionRecord) AxisPercentiles {
	if len(cohort) == 0 {
		return AxisPercentiles{Speed: 100, Endurance: 100, Agent: 100, Overall: 100}
	}
	speedPct := percentileRank(axisScore(target, AxisSpeed), cohort, func(r SubmissionRecord) (float64, bool) {
		return axisScore(r, AxisSpeed), true
	})
	endurancePct := percentileRank(axisScore(target, AxisEndurance), cohort, func(r SubmissionRecord) (float64, bool) {
		return axisScore(r, AxisEndurance), true
	})
	agentPct := percentileRank(axisScore(target, AxisAgent), cohort, func(r SubmissionRecord) (float64, bool) {
		return axisScore(r, AxisAgent), true
	})

	var effPct *float64
	if target.ToksPerWatt != nil && *target.ToksPerWatt > 0 {
		p := percentileRank(*target.ToksPerWatt, cohort, func(r SubmissionRecord) (float64, bool) {
			if r.ToksPerWatt == nil || *r.ToksPerWatt <= 0 {
				return 0, false
			}
			return *r.ToksPerWatt, true
		})
		effPct = &p
	}

	overall := round1((speedPct + endurancePct + agentPct) / 3.0)
	if effPct != nil {
		overall = round1((speedPct + *effPct + endurancePct + agentPct) / 4.0)
	}

	return AxisPercentiles{
		Speed:      speedPct,
		Efficiency: effPct,
		Endurance:  endurancePct,
		Agent:      agentPct,
		Overall:    overall,
	}
}

func percentileRank(value float64, cohort []SubmissionRecord, extract func(SubmissionRecord) (float64, bool)) float64 {
	var vals []float64
	for _, r := range cohort {
		if v, ok := extract(r); ok {
			vals = append(vals, v)
		}
	}
	if len(vals) == 0 {
		return 100.0
	}
	belowOrEqual := 0
	for _, v := range vals {
		if v <= value {
			belowOrEqual++
		}
	}
	return round1((float64(belowOrEqual) / float64(len(vals))) * 100.0)
}

func matchPeerRecords(
	records []SubmissionRecord,
	hwClass HardwareClass,
	normGPU string,
	memoryGB uint64,
	wantModel string,
) ([]SubmissionRecord, string) {
	modelOK := func(r SubmissionRecord) bool {
		if wantModel == "" {
			return true
		}
		return strings.Contains(strings.ToLower(r.ModelID), wantModel)
	}

	var exactGPU []SubmissionRecord
	var tierMatch []SubmissionRecord
	var classMatch []SubmissionRecord

	for _, r := range records {
		if !modelOK(r) {
			continue
		}
		if normGPU != "" && r.NormalizedGPU == normGPU {
			exactGPU = append(exactGPU, r)
		}
		if r.HardwareClass == hwClass {
			classMatch = append(classMatch, r)
			if withinMemoryTier(r.MemoryTotalGB, memoryGB) {
				tierMatch = append(tierMatch, r)
			}
		}
	}
	if len(exactGPU) > 0 {
		return exactGPU, "exact_gpu"
	}
	if len(tierMatch) > 0 {
		return tierMatch, "hardware_tier"
	}
	if len(classMatch) > 0 {
		return classMatch, "hardware_class"
	}
	return nil, "fallback_heuristic"
}

func pickBestConfigRecord(records []SubmissionRecord) SubmissionRecord {
	best := records[0]
	bestScore := -1.0
	for _, r := range records {
		score := r.DecodeTokS + (r.AgentCompositeScore * 0.6) + (r.StabilityScore * 0.25)
		if r.ThermalThrottled {
			score *= 0.75
		}
		if score > bestScore {
			bestScore = score
			best = r
		}
	}
	return best
}

func applyFallbackRecommendation(resp *RecommendationResponse) {
	memGB := resp.MemoryGB
	if memGB == 0 {
		memGB = 16
	}
	resp.RecommendedEngine = "llama.cpp"
	if resp.HardwareClass == HardwareClassAppleSiliconUMA {
		resp.RecommendedEngine = "mlx"
	}
	switch {
	case memGB >= 64:
		resp.BestQuant = "Q8_0"
		resp.RecommendedSlots = 4
		resp.RecommendedContextWindow = 65536
		resp.RecommendedKVQuant = "f16"
		resp.MedianDecodeTokS = 72.0
		resp.MedianPrefillTokS = 1800.0
	case memGB >= 32:
		resp.BestQuant = "Q6_K"
		resp.RecommendedSlots = 2
		resp.RecommendedContextWindow = 32768
		resp.RecommendedKVQuant = "q8_0"
		resp.MedianDecodeTokS = 54.0
		resp.MedianPrefillTokS = 1400.0
	case memGB >= 16:
		resp.BestQuant = "Q4_K_M"
		resp.RecommendedSlots = 2
		resp.RecommendedContextWindow = 16384
		resp.RecommendedKVQuant = "q8_0"
		resp.MedianDecodeTokS = 38.0
		resp.MedianPrefillTokS = 950.0
	default:
		resp.BestQuant = "Q4_K_M"
		resp.RecommendedSlots = 1
		resp.RecommendedContextWindow = 8192
		resp.RecommendedKVQuant = "q4_0"
		resp.MedianDecodeTokS = 22.0
		resp.MedianPrefillTokS = 520.0
	}
	resp.P90DecodeTokS = round1(resp.MedianDecodeTokS * 1.18)
}

func inferBottleneckKind(input SubmissionInput) string {
	if input.ThermalThrottled {
		return "thermal_throttled"
	}
	if input.BandwidthEfficiencyPct != nil && *input.BandwidthEfficiencyPct >= 75.0 {
		return "memory_bw_bound"
	}
	return "healthy"
}

func withinMemoryTier(sampleGB, targetGB uint64) bool {
	if targetGB == 0 || sampleGB == 0 {
		return true
	}
	diff := float64(sampleGB) - float64(targetGB)
	if diff < 0 {
		diff = -diff
	}
	return diff/float64(targetGB) <= 0.30
}

func hasUserMetrics(q RecommendationQuery) bool {
	return q.UserDecodeTokS != nil ||
		q.UserToksPerWatt != nil ||
		q.UserBandwidthEffPct != nil ||
		q.UserStabilityScore != nil ||
		q.UserJSONSchemaPct != nil ||
		q.UserToolFidelityPct != nil ||
		q.UserAgentCompositeScore != nil
}

func containsDisallowedPII(value string) bool {
	if value == "" {
		return false
	}
	return ipv4Pattern.MatchString(value) ||
		ipv6Pattern.MatchString(value) ||
		emailPattern.MatchString(value) ||
		unixPathPattern.MatchString(value) ||
		winPathPattern.MatchString(value) ||
		hostLocalSuffix.MatchString(value)
}

func isValidAxis(axis Axis) bool {
	switch axis {
	case AxisSpeed, AxisEfficiency, AxisEndurance, AxisAgent:
		return true
	default:
		return false
	}
}

func isValidHardwareClass(hc HardwareClass) bool {
	switch hc {
	case HardwareClassAppleSiliconUMA, HardwareClassNVIDIADiscrete, HardwareClassAMDDiscrete, HardwareClassCPUOnly:
		return true
	default:
		return false
	}
}

func isFiniteInRange(v, low, high float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= low && v <= high
}

func percentileSorted(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	if len(sorted) == 1 {
		return sorted[0]
	}
	idx := p * float64(len(sorted)-1)
	lo := int(idx)
	hi := min(lo+1, len(sorted)-1)
	frac := idx - float64(lo)
	return sorted[lo]*(1-frac) + sorted[hi]*frac
}

func derefFloat(v *float64) float64 {
	if v == nil {
		return 0
	}
	return *v
}

func cleanLabel(raw string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
}

func clampFloat(v, low, high float64) float64 {
	if math.IsNaN(v) {
		return low
	}
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func roundFloatPtr1(v *float64) *float64 {
	if v == nil {
		return nil
	}
	r := round1(*v)
	return &r
}

func roundFloatPtr2(v *float64) *float64 {
	if v == nil {
		return nil
	}
	r := round2(*v)
	return &r
}
