package native

import (
	"encoding/json"
	"math"
	"slices"
	"strings"
)

const (
	// OMLXProfileFast is the oMLX profile suffix for non-thinking turns.
	OMLXProfileFast = "fast"
	// OMLXProfileThink is the oMLX profile suffix for deep reasoning turns.
	OMLXProfileThink = "think"
	// OMLXFastPathReasoningEffort is the zero-setup OpenAI-compatible request
	// parameter value that disables thinking on oMLX without requiring a
	// provisioned `:fast` profile alias.
	OMLXFastPathReasoningEffort = "none"

	omlxMinOutputSoftCap = uint64(2048)
)

var omlxKnownFamilies = []string{
	"qwen", "gemma", "llama", "openai", "deepseek",
	"mistral", "phi", "glm", "kimi", "claude", "grok", "other",
}

// OMLXProfileCreateRequest is the oMLX v0.8.5 admin payload for
// POST /admin/api/models/{id}/profiles. Both Name and DisplayName are required
// by oMLX's strict Pydantic validator (omitting display_name returns HTTP 422),
// and ExposeAsModel=true is required for `<model>:<name>` routing.
type OMLXProfileCreateRequest struct {
	Name          string         `json:"name"`
	DisplayName   string         `json:"display_name"`
	ExposeAsModel bool           `json:"expose_as_model"`
	Settings      map[string]any `json:"settings,omitempty"`
}

// OMLXSamplingDefaults holds recommended sampling parameters for one oMLX
// reasoning mode on Apple Silicon hosts. Pointer fields are optional and
// omitted from upstream settings maps when nil so minimal literals never emit
// unintended zero overrides.
type OMLXSamplingDefaults struct {
	Temperature       float64
	TopP              float64
	TopK              *int
	MinP              *float64
	PresencePenalty   *float64
	RepetitionPenalty *float64
}

// OMLXFamilyProfile defines 24 GB Apple Silicon tuned Pi profile parameters for
// an oMLX model family.
type OMLXFamilyProfile struct {
	Family                string
	MaxTokens             uint64
	Efforts               []string
	DefaultEffort         string
	FastSampling          OMLXSamplingDefaults
	ThinkSampling         OMLXSamplingDefaults
	SupportsProfileSuffix bool
}

func omlxIntPtr(v int) *int {
	return &v
}

func omlxFloat64Ptr(v float64) *float64 {
	return &v
}

func isFiniteFloat64(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func isValidOMLXTemperature(v float64) bool {
	return isFiniteFloat64(v) && v >= 0 && v <= 2
}

func isValidOMLXTopP(v float64) bool {
	return isFiniteFloat64(v) && v > 0 && v <= 1
}

func isValidOMLXMinP(v float64) bool {
	return isFiniteFloat64(v) && v >= 0 && v <= 1
}

func isValidOMLXPresencePenalty(v float64) bool {
	return isFiniteFloat64(v) && v >= -2 && v <= 2
}

func isValidOMLXRepetitionPenalty(v float64) bool {
	return isFiniteFloat64(v) && v > 0 && v <= 2
}

func extractFiniteFloat64(raw any) (float64, bool) {
	switch v := raw.(type) {
	case float64:
		return v, isFiniteFloat64(v)
	case float32:
		f := float64(v)
		return f, isFiniteFloat64(f)
	case *float64:
		if v == nil {
			return 0, false
		}
		return *v, isFiniteFloat64(*v)
	case *float32:
		if v == nil {
			return 0, false
		}
		f := float64(*v)
		return f, isFiniteFloat64(f)
	case int:
		return float64(v), true
	case int8:
		return float64(v), true
	case int16:
		return float64(v), true
	case int32:
		return float64(v), true
	case int64:
		return float64(v), true
	case uint:
		return float64(v), true
	case uint8:
		return float64(v), true
	case uint16:
		return float64(v), true
	case uint32:
		return float64(v), true
	case uint64:
		return float64(v), true
	case json.Number:
		f, err := v.Float64()
		return f, err == nil && isFiniteFloat64(f)
	default:
		return 0, false
	}
}

// extractNonNegativeInt validates a strict non-negative integer before any
// float-to-int conversion so negative or fractional floats (such as -0.5 or
// 1.5) are rejected rather than truncated.
func extractNonNegativeInt(raw any) (int, bool) {
	switch v := raw.(type) {
	case int:
		return v, v >= 0
	case *int:
		if v == nil || *v < 0 {
			return 0, false
		}
		return *v, true
	case int8:
		return int(v), v >= 0
	case int16:
		return int(v), v >= 0
	case int32:
		return int(v), v >= 0
	case int64:
		if v < 0 || v > math.MaxInt {
			return 0, false
		}
		return int(v), true
	case uint:
		if uint64(v) > uint64(math.MaxInt) {
			return 0, false
		}
		return int(v), true
	case uint8:
		return int(v), true
	case uint16:
		return int(v), true
	case uint32:
		if uint64(v) > uint64(math.MaxInt) {
			return 0, false
		}
		return int(v), true
	case uint64:
		if v > uint64(math.MaxInt) {
			return 0, false
		}
		return int(v), true
	case float64:
		if !isFiniteFloat64(v) || v < 0 || math.Trunc(v) != v || v > float64(math.MaxInt) || v > piMaxSafeJSInt {
			return 0, false
		}
		return int(v), true
	case float32:
		f := float64(v)
		if !isFiniteFloat64(f) || f < 0 || math.Trunc(f) != f || f > float64(math.MaxInt) || f > piMaxSafeJSInt {
			return 0, false
		}
		return int(f), true
	case *float64:
		if v == nil {
			return 0, false
		}
		return extractNonNegativeInt(*v)
	case *float32:
		if v == nil {
			return 0, false
		}
		return extractNonNegativeInt(*v)
	case json.Number:
		if i, err := v.Int64(); err == nil {
			if i < 0 || i > math.MaxInt {
				return 0, false
			}
			return int(i), true
		}
		f, err := v.Float64()
		if err != nil {
			return 0, false
		}
		return extractNonNegativeInt(f)
	default:
		return 0, false
	}
}

func validateOMLXSettingOverride(key string, raw any) (any, bool) {
	if raw == nil {
		return nil, false
	}
	switch v := raw.(type) {
	case float64:
		if !isFiniteFloat64(v) {
			return nil, false
		}
	case float32:
		if !isFiniteFloat64(float64(v)) {
			return nil, false
		}
	case *float64:
		if v == nil || !isFiniteFloat64(*v) {
			return nil, false
		}
	case *float32:
		if v == nil || !isFiniteFloat64(float64(*v)) {
			return nil, false
		}
	case *int:
		if v == nil {
			return nil, false
		}
	}

	switch key {
	case "temperature":
		f, ok := extractFiniteFloat64(raw)
		if !ok || !isValidOMLXTemperature(f) {
			return nil, false
		}
		return f, true
	case "top_p":
		f, ok := extractFiniteFloat64(raw)
		if !ok || !isValidOMLXTopP(f) {
			return nil, false
		}
		return f, true
	case "min_p":
		f, ok := extractFiniteFloat64(raw)
		if !ok || !isValidOMLXMinP(f) {
			return nil, false
		}
		return f, true
	case "presence_penalty":
		f, ok := extractFiniteFloat64(raw)
		if !ok || !isValidOMLXPresencePenalty(f) {
			return nil, false
		}
		return f, true
	case "repetition_penalty":
		f, ok := extractFiniteFloat64(raw)
		if !ok || !isValidOMLXRepetitionPenalty(f) {
			return nil, false
		}
		return f, true
	case "top_k":
		n, ok := extractNonNegativeInt(raw)
		if !ok {
			return nil, false
		}
		return n, true
	default:
		return raw, true
	}
}

// ApplyToSettings copies all finite, in-range sampling defaults onto dst.
func (s OMLXSamplingDefaults) ApplyToSettings(dst map[string]any) {
	if dst == nil {
		return
	}
	if isValidOMLXTemperature(s.Temperature) {
		dst["temperature"] = s.Temperature
	}
	if isValidOMLXTopP(s.TopP) {
		dst["top_p"] = s.TopP
	}
	if s.TopK != nil && *s.TopK >= 0 {
		dst["top_k"] = *s.TopK
	}
	if s.MinP != nil && isValidOMLXMinP(*s.MinP) {
		dst["min_p"] = *s.MinP
	}
	if s.PresencePenalty != nil && isValidOMLXPresencePenalty(*s.PresencePenalty) {
		dst["presence_penalty"] = *s.PresencePenalty
	}
	if s.RepetitionPenalty != nil && isValidOMLXRepetitionPenalty(*s.RepetitionPenalty) {
		dst["repetition_penalty"] = *s.RepetitionPenalty
	}
}

func mergeOMLXSettingsMap(base map[string]any, overrides map[string]any) map[string]any {
	out := make(map[string]any, len(base)+len(overrides))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range overrides {
		if valid, ok := validateOMLXSettingOverride(k, v); ok {
			out[k] = valid
		}
	}
	return out
}

// OMLXMergeSamplingSettings constructs a settings map seeded with defaults and
// overlaid with validated caller overrides without mutating overrides.
// Non-finite floats (float32 or float64 NaN/Inf), out-of-range sampling bounds,
// and negative or fractional top_k overrides are rejected.
func OMLXMergeSamplingSettings(defaults OMLXSamplingDefaults, overrides map[string]any) map[string]any {
	base := make(map[string]any, 6)
	defaults.ApplyToSettings(base)
	return mergeOMLXSettingsMap(base, overrides)
}

func (p OMLXFamilyProfile) isThinkingLevelActive(level string) bool {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "off", "none":
		return false
	case "minimal", "low", "medium", "high", "xhigh", "max":
		return true
	default:
		defaultNorm := strings.ToLower(strings.TrimSpace(p.DefaultEffort))
		return defaultNorm != "none" && defaultNorm != "off"
	}
}

// SamplingForMode returns ThinkSampling when thinking is enabled and
// FastSampling when thinking is disabled.
func (p OMLXFamilyProfile) SamplingForMode(thinking bool) OMLXSamplingDefaults {
	if thinking {
		return p.ThinkSampling
	}
	return p.FastSampling
}

// SamplingForThinkingLevel selects deterministic non-thinking sampling for
// "off"/"none" and thinking sampling for active reasoning levels, falling back
// to DefaultEffort when level is empty or unrecognized.
func (p OMLXFamilyProfile) SamplingForThinkingLevel(level string) OMLXSamplingDefaults {
	return p.SamplingForMode(p.isThinkingLevelActive(level))
}

// OMLXFastPathProfileRequest returns a valid oMLX v0.8.5 profile creation
// request for explicitly provisioning `<model>:fast` when desired.
func OMLXFastPathProfileRequest(profile OMLXFamilyProfile) OMLXProfileCreateRequest {
	settings := map[string]any{
		"enable_thinking": false,
	}
	profile.SamplingForThinkingLevel("off").ApplyToSettings(settings)
	return OMLXProfileCreateRequest{
		Name:          OMLXProfileFast,
		DisplayName:   "Fast (No Thinking)",
		ExposeAsModel: true,
		Settings:      settings,
	}
}

// OMLXThinkPathProfileRequest returns a valid oMLX v0.8.5 profile creation
// request for explicitly provisioning `<model>:think` when desired.
func OMLXThinkPathProfileRequest(profile OMLXFamilyProfile) OMLXProfileCreateRequest {
	settings := map[string]any{
		"enable_thinking": true,
	}
	profile.SamplingForThinkingLevel("high").ApplyToSettings(settings)
	return OMLXProfileCreateRequest{
		Name:          OMLXProfileThink,
		DisplayName:   "Think (Deep Reasoning)",
		ExposeAsModel: true,
		Settings:      settings,
	}
}

// OMLXProfileRequestForThinkingLevel selects the fast-path or think-path oMLX
// profile request corresponding to Pi's requested thinking level.
func OMLXProfileRequestForThinkingLevel(profile OMLXFamilyProfile, level string) OMLXProfileCreateRequest {
	if !profile.isThinkingLevelActive(level) {
		return OMLXFastPathProfileRequest(profile)
	}
	return OMLXThinkPathProfileRequest(profile)
}

// IsQwen35Model reports whether modelID or configModelType identifies a
// Qwen3.5 family model (hybrid GDN + attention architecture).
func IsQwen35Model(modelID, configModelType string) bool {
	cfgLower := strings.ToLower(strings.TrimSpace(configModelType))
	if strings.Contains(cfgLower, "qwen3_5") || strings.Contains(cfgLower, "qwen3.5") || strings.Contains(cfgLower, "qwen35") {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(modelID))
	return strings.Contains(lower, "qwen3.5") || strings.Contains(lower, "qwen3_5") || strings.Contains(lower, "qwen35") || strings.Contains(lower, "qwen-3.5")
}

// IsOMLXA8PrefillEligibleModel reports whether modelID or configModelType
// belongs to a model family eligible for oMLX's Apple Silicon INT8/A8 prefill
// acceleration (qwen3_5, qwen3_6, qwen3_8, deepseek_v41, minimax_m3,
// muse_glimmer).
func IsOMLXA8PrefillEligibleModel(modelID, configModelType string) bool {
	if IsQwen35Model(modelID, configModelType) {
		return true
	}
	for _, candidate := range []string{configModelType, modelID} {
		lower := strings.ToLower(strings.TrimSpace(candidate))
		if lower == "" {
			continue
		}
		switch {
		case strings.Contains(lower, "qwen3_6"),
			strings.Contains(lower, "qwen3.6"),
			strings.Contains(lower, "qwen36"),
			strings.Contains(lower, "qwen-3.6"):
			return true
		case strings.Contains(lower, "qwen3_8"),
			strings.Contains(lower, "qwen3.8"),
			strings.Contains(lower, "qwen38"),
			strings.Contains(lower, "qwen-3.8"):
			return true
		case strings.Contains(lower, "deepseek_v41"),
			strings.Contains(lower, "deepseek-v41"),
			strings.Contains(lower, "deepseek_v4.1"),
			strings.Contains(lower, "deepseek-v4.1"),
			strings.Contains(lower, "deepseek_v4_1"),
			strings.Contains(lower, "deepseek-v4_1"),
			strings.Contains(lower, "deepseekv41"):
			return true
		case strings.Contains(lower, "minimax_m3"),
			strings.Contains(lower, "minimax-m3"),
			strings.Contains(lower, "minimax_m_3"),
			strings.Contains(lower, "minimax-m.3"),
			strings.Contains(lower, "minimaxm3"):
			return true
		case strings.Contains(lower, "muse_glimmer"),
			strings.Contains(lower, "muse-glimmer"),
			strings.Contains(lower, "museglimmer"):
			return true
		}
	}
	return false
}

// IsOMLXHybridGDNModel reports whether modelID uses non-sliceable Gated
// DeltaNet (GDN) recurrent layers (such as Qwen3.5 / Qwen3.6) that require
// two minimal divergent warmup turns to pin a shared boundary snapshot right
// at len(system) (CD-10).
func IsOMLXHybridGDNModel(modelID string) bool {
	if IsQwen35Model(modelID, "") {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(modelID))
	return strings.Contains(lower, "qwen3.6") || strings.Contains(lower, "qwen3_6") || strings.Contains(lower, "qwen36") || strings.Contains(lower, "gdn")
}

// DetectOMLXModelFamily resolves a canonical model family identifier from an
// explicit family tag or, when absent, from a served model identifier.
func DetectOMLXModelFamily(modelID, explicitFamily string) string {
	family := strings.ToLower(strings.TrimSpace(explicitFamily))
	if family != "" && family != "other" && slices.Contains(omlxKnownFamilies, family) {
		return family
	}
	lower := strings.ToLower(strings.TrimSpace(modelID))
	switch {
	case strings.Contains(lower, "qwen"):
		return "qwen"
	case strings.Contains(lower, "gpt-oss") || strings.Contains(lower, "gpt_oss") || strings.Contains(lower, "openai"):
		return "openai"
	case strings.Contains(lower, "gemma"):
		return "gemma"
	case strings.Contains(lower, "deepseek"):
		return "deepseek"
	case strings.Contains(lower, "llama"):
		return "llama"
	case strings.Contains(lower, "mistral") || strings.Contains(lower, "devstral"):
		return "mistral"
	case strings.Contains(lower, "glm"):
		return "glm"
	case strings.Contains(lower, "phi"):
		return "phi"
	case strings.Contains(lower, "kimi"):
		return "kimi"
	default:
		return "other"
	}
}

// ResolveOMLXProfile returns 24 GB Apple Silicon tuned output caps, reasoning
// efforts, and sampling defaults for an oMLX model family and context window.
func ResolveOMLXProfile(modelID, explicitFamily string, contextWindow uint64) OMLXFamilyProfile {
	family := DetectOMLXModelFamily(modelID, explicitFamily)
	var profile OMLXFamilyProfile
	switch family {
	case "qwen":
		capTokens := uint64(6144)
		switch {
		case contextWindow > 0 && contextWindow <= 32768:
			capTokens = 4096
		case contextWindow >= 65536:
			capTokens = 8192
		}
		fastPresence := 0.0
		if IsOMLXHybridGDNModel(modelID) || IsOMLXA8PrefillEligibleModel(modelID, "") {
			// Mild presence penalty curbs quantized Qwen3.5/3.6/3.8 non-thinking
			// repetition loops while remaining gentle enough for JSON tool keys.
			fastPresence = 0.5
		}
		profile = OMLXFamilyProfile{
			Family:        "qwen",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "medium",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.7,
				TopP:              0.8,
				TopK:              omlxIntPtr(20),
				MinP:              omlxFloat64Ptr(0.0),
				PresencePenalty:   omlxFloat64Ptr(fastPresence),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(20),
				MinP:              omlxFloat64Ptr(0.0),
				PresencePenalty:   omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	case "openai":
		capTokens := uint64(8192)
		if contextWindow > 0 && contextWindow <= 32768 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:        "openai",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "medium",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.7,
				TopP:              0.9,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	case "gemma":
		capTokens := uint64(4096)
		if contextWindow >= 65536 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:        "gemma",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "low",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       1.0,
				TopP:              0.95,
				TopK:              omlxIntPtr(64),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       1.0,
				TopP:              0.95,
				TopK:              omlxIntPtr(64),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	case "deepseek":
		capTokens := uint64(6144)
		if contextWindow > 0 && contextWindow <= 32768 {
			capTokens = 4096
		}
		profile = OMLXFamilyProfile{
			Family:        "deepseek",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "medium",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.9,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.05),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	case "glm":
		capTokens := uint64(6144)
		switch {
		case contextWindow > 0 && contextWindow <= 32768:
			capTokens = 4096
		case contextWindow >= 65536:
			capTokens = 8192
		}
		profile = OMLXFamilyProfile{
			Family:        "glm",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "medium",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.7,
				TopP:              0.9,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.05),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	case "llama":
		capTokens := uint64(4096)
		if contextWindow >= 65536 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:        "llama",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "low",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.9,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.05),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	case "mistral":
		capTokens := uint64(4096)
		if contextWindow >= 65536 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:        "mistral",
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "low",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.7,
				TopP:              0.9,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.05),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	default:
		capTokens := uint64(4096)
		if contextWindow >= 65536 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:        family,
			MaxTokens:     capTokens,
			Efforts:       []string{"none", "low", "medium", "high"},
			DefaultEffort: "low",
			FastSampling: OMLXSamplingDefaults{
				Temperature:       0.7,
				TopP:              0.9,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.05),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			ThinkSampling: OMLXSamplingDefaults{
				Temperature:       0.6,
				TopP:              0.95,
				TopK:              omlxIntPtr(40),
				MinP:              omlxFloat64Ptr(0.0),
				RepetitionPenalty: omlxFloat64Ptr(1.0),
			},
			SupportsProfileSuffix: true,
		}
	}
	if contextWindow > 0 {
		quarter := contextWindow / 4
		if quarter > 0 && profile.MaxTokens > quarter {
			profile.MaxTokens = max(quarter, omlxMinOutputSoftCap)
		}
	}
	return profile
}

// IsLocalOMLXModel reports whether model and localEngine target a direct local
// oMLX/MLX model, strictly rejecting BYOK, external gateways, and cloud model
// selectors.
func IsLocalOMLXModel(model, localEngine string) bool {
	trimmed := strings.TrimSpace(model)
	if trimmed != "" {
		if IsByokPiModel(trimmed) || IsExternalGatewayPiModel(trimmed) {
			return false
		}
		if IsOMLXPiModel(trimmed) {
			return true
		}
		return IsOMLXLocalEngine(localEngine) && IsLocalPiCompactionModel(trimmed)
	}
	return IsOMLXLocalEngine(localEngine)
}

func canonicalOptionalFloat64(v *float64, valid func(float64) bool) *float64 {
	if v == nil || !valid(*v) {
		return nil
	}
	f := *v
	if f == 0 {
		f = 0
	}
	return omlxFloat64Ptr(f)
}

func canonicalOptionalNonNegInt(v *int) *int {
	if v == nil || *v < 0 {
		return nil
	}
	return omlxIntPtr(*v)
}

func sanitizePiSamplingDefaults(defaults *PiSamplingDefaults) *PiSamplingDefaults {
	if defaults == nil {
		return nil
	}
	clean := &PiSamplingDefaults{
		Temperature:       canonicalOptionalFloat64(defaults.Temperature, isValidOMLXTemperature),
		TopP:              canonicalOptionalFloat64(defaults.TopP, isValidOMLXTopP),
		TopK:              canonicalOptionalNonNegInt(defaults.TopK),
		MinP:              canonicalOptionalFloat64(defaults.MinP, isValidOMLXMinP),
		PresencePenalty:   canonicalOptionalFloat64(defaults.PresencePenalty, isValidOMLXPresencePenalty),
		RepetitionPenalty: canonicalOptionalFloat64(defaults.RepetitionPenalty, isValidOMLXRepetitionPenalty),
	}
	if !clean.hasAny() {
		return nil
	}
	return clean
}

func sanitizePiRequestOptionsSampling(opts PiRequestOptions) PiRequestOptions {
	opts.Temperature = canonicalOptionalFloat64(opts.Temperature, isValidOMLXTemperature)
	opts.TopP = canonicalOptionalFloat64(opts.TopP, isValidOMLXTopP)
	opts.TopK = canonicalOptionalNonNegInt(opts.TopK)
	opts.MinP = canonicalOptionalFloat64(opts.MinP, isValidOMLXMinP)
	opts.PresencePenalty = canonicalOptionalFloat64(opts.PresencePenalty, isValidOMLXPresencePenalty)
	opts.RepetitionPenalty = canonicalOptionalFloat64(opts.RepetitionPenalty, isValidOMLXRepetitionPenalty)
	opts.SamplingDefaults = sanitizePiSamplingDefaults(opts.SamplingDefaults)
	opts.ReasoningBudgetField = strings.TrimSpace(opts.ReasoningBudgetField)
	return opts
}

// ApplyLocalOMLXRequestOptions populates PiRequestOptions.SamplingDefaults with
// the canonical oMLX family sampling profile for unset fields (preserving the
// precedence: explicit call options > saved Pi model settings > family defaults)
// when targeting a local oMLX model, and strictly prevents local-only samplers
// from leaking onto cloud or BYOK models.
func ApplyLocalOMLXRequestOptions(opts PiRequestOptions, model, localEngine, effort string) PiRequestOptions {
	opts = sanitizePiRequestOptionsSampling(opts)
	if !IsLocalOMLXModel(model, localEngine) {
		trimmed := strings.TrimSpace(model)
		if trimmed != "" && !IsExternalGatewayPiModel(trimmed) && IsLocalPiCompactionModel(trimmed) {
			opts.LocalModel = true
		} else {
			opts.LocalModel = false
			opts.TopK = nil
			opts.MinP = nil
			opts.PresencePenalty = nil
			opts.RepetitionPenalty = nil
			if opts.SamplingDefaults != nil {
				opts.SamplingDefaults.TopK = nil
				opts.SamplingDefaults.MinP = nil
				opts.SamplingDefaults.PresencePenalty = nil
				opts.SamplingDefaults.RepetitionPenalty = nil
				if !opts.SamplingDefaults.hasAny() {
					opts.SamplingDefaults = nil
				}
			}
		}
		return opts
	}

	opts.LocalModel = true
	effectiveLevel := strings.TrimSpace(effort)
	if opts.DisableThinking {
		effectiveLevel = "off"
	}
	profile := ResolveOMLXProfile(model, "", 0)
	profileReq := OMLXProfileRequestForThinkingLevel(profile, effectiveLevel)

	defaults := &PiSamplingDefaults{}
	if opts.SamplingDefaults != nil {
		*defaults = *opts.SamplingDefaults
	}
	if opts.Temperature == nil && defaults.Temperature == nil {
		if v, ok := profileReq.Settings["temperature"].(float64); ok && isValidOMLXTemperature(v) {
			defaults.Temperature = omlxFloat64Ptr(v)
		}
	}
	if opts.TopP == nil && defaults.TopP == nil {
		if v, ok := profileReq.Settings["top_p"].(float64); ok && isValidOMLXTopP(v) {
			defaults.TopP = omlxFloat64Ptr(v)
		}
	}
	if opts.TopK == nil && defaults.TopK == nil {
		if v, ok := profileReq.Settings["top_k"].(int); ok && v >= 0 {
			defaults.TopK = omlxIntPtr(v)
		}
	}
	if opts.MinP == nil && defaults.MinP == nil {
		if v, ok := profileReq.Settings["min_p"].(float64); ok && isValidOMLXMinP(v) {
			defaults.MinP = omlxFloat64Ptr(v)
		}
	}
	if opts.PresencePenalty == nil && defaults.PresencePenalty == nil {
		if v, ok := profileReq.Settings["presence_penalty"].(float64); ok && isValidOMLXPresencePenalty(v) {
			defaults.PresencePenalty = omlxFloat64Ptr(v)
		}
	}
	if opts.RepetitionPenalty == nil && defaults.RepetitionPenalty == nil {
		if v, ok := profileReq.Settings["repetition_penalty"].(float64); ok && isValidOMLXRepetitionPenalty(v) {
			defaults.RepetitionPenalty = omlxFloat64Ptr(v)
		}
	}
	if opts.Temperature != nil {
		defaults.Temperature = nil
	}
	if opts.TopP != nil {
		defaults.TopP = nil
	}
	if opts.TopK != nil {
		defaults.TopK = nil
	}
	if opts.MinP != nil {
		defaults.MinP = nil
	}
	if opts.PresencePenalty != nil {
		defaults.PresencePenalty = nil
	}
	if opts.RepetitionPenalty != nil {
		defaults.RepetitionPenalty = nil
	}
	opts.SamplingDefaults = sanitizePiSamplingDefaults(defaults)
	return opts
}
