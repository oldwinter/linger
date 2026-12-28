package localmodels

import (
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

var appleSiliconGenPattern = regexp.MustCompile(`(?i)\bapple\s+m([1-9][0-9]*)\b`)

const (
	// EngineOMLX is the structured wire engine identifier for oMLX on Apple Silicon.
	EngineOMLX = "omlx"
	// EngineMLX is the structured wire engine identifier for generic MLX servers.
	EngineMLX = "mlx"

	// OMLXCacheHeader controls full prefix-cache isolation on oMLX >= v0.8.6:
	// setting it to OMLXCacheOff disables both prefix-cache reads and writes.
	OMLXCacheHeader = "X-oMLX-Cache"
	// OMLXCacheOff instructs oMLX >= v0.8.6 to neither read nor write prefix
	// cache blocks for incognito/ephemeral chats and cold-cache probes.
	OMLXCacheOff = "off"
	// OMLXCacheStoreHeader controls whether oMLX writes a request's KV blocks
	// into its hot RAM / paged SSD prefix cache.
	OMLXCacheStoreHeader = "X-oMLX-Cache-Store"
	// OMLXCacheStoreOff instructs oMLX to read existing prefix cache blocks
	// without evicting hot blocks for one-shot auxiliary calls.
	OMLXCacheStoreOff = "off"
	// OMLXRequestIDHeader is the request correlation header returned by oMLX.
	OMLXRequestIDHeader = "X-oMLX-Request-ID"

	// OMLXProfileFast is the oMLX profile suffix for non-thinking turns.
	// Note (CD-06): In oMLX v0.8.5, `<model>:fast` is NOT a built-in alias out
	// of the box (direct requests return HTTP 404 unless explicitly provisioned
	// via POST /admin/api/models/{id}/profiles with display_name +
	// expose_as_model: true). Prefer per-request reasoning_effort="none" by
	// default for zero-setup fast routing.
	OMLXProfileFast = "fast"
	// OMLXProfileThink is the oMLX profile suffix for deep reasoning turns.
	// Like OMLXProfileFast, it requires explicit profile provisioning before use
	// as a `<model>:think` model ID; per-request reasoning_effort /
	// chat_template_kwargs work natively without provisioning.
	OMLXProfileThink = "think"

	// OMLXFastPathReasoningEffort is the zero-setup OpenAI-compatible request
	// parameter value that disables thinking on oMLX v0.8.5 without requiring a
	// provisioned `:fast` profile alias.
	OMLXFastPathReasoningEffort = "none"

	omlxMinOutputSoftCap = uint64(2048)
)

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

// ParseAppleSiliconGeneration parses the Apple M-series silicon generation
// number (e.g. 1 for "Apple M1 Pro", 5 for "Apple M5 Max") from a macOS
// machdep.cpu.brand_string value.
func ParseAppleSiliconGeneration(brandString string) (int, bool) {
	matches := appleSiliconGenPattern.FindStringSubmatch(strings.TrimSpace(brandString))
	if len(matches) < 2 {
		return 0, false
	}
	gen, err := strconv.Atoi(matches[1])
	if err != nil || gen <= 0 {
		return 0, false
	}
	return gen, true
}

// IsAppleSiliconM5OrNewer reports whether brandString identifies an Apple M5
// or newer SoC (strictly excluding M1-M4 and non-Apple CPUs).
func IsAppleSiliconM5OrNewer(brandString string) bool {
	gen, ok := ParseAppleSiliconGeneration(brandString)
	return ok && gen >= 5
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

func omlxIntPtr(v int) *int {
	return &v
}

func omlxFloat64Ptr(v float64) *float64 {
	return &v
}

// OMLXFastPathProfileRequest returns a valid oMLX v0.8.5 profile creation
// request for explicitly provisioning `<model>:fast` when desired.
func OMLXFastPathProfileRequest(profile OMLXFamilyProfile) OMLXProfileCreateRequest {
	settings := map[string]any{
		"enable_thinking": false,
	}
	profile.FastSampling.ApplyToSettings(settings)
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
	profile.ThinkSampling.ApplyToSettings(settings)
	return OMLXProfileCreateRequest{
		Name:          OMLXProfileThink,
		DisplayName:   "Think (Deep Reasoning)",
		ExposeAsModel: true,
		Settings:      settings,
	}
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

// ApplyToSettings copies all finite, in-range sampling defaults onto dst.
func (s OMLXSamplingDefaults) ApplyToSettings(dst map[string]any) {
	if dst == nil {
		return
	}
	if !math.IsNaN(s.Temperature) && !math.IsInf(s.Temperature, 0) && s.Temperature >= 0 && s.Temperature <= 2 {
		dst["temperature"] = s.Temperature
	}
	if !math.IsNaN(s.TopP) && !math.IsInf(s.TopP, 0) && s.TopP > 0 && s.TopP <= 1 {
		dst["top_p"] = s.TopP
	}
	if s.TopK != nil && *s.TopK >= 0 {
		dst["top_k"] = *s.TopK
	}
	if s.MinP != nil && !math.IsNaN(*s.MinP) && !math.IsInf(*s.MinP, 0) && *s.MinP >= 0 && *s.MinP <= 1 {
		dst["min_p"] = *s.MinP
	}
	if s.PresencePenalty != nil && !math.IsNaN(*s.PresencePenalty) && !math.IsInf(*s.PresencePenalty, 0) && *s.PresencePenalty >= -2 && *s.PresencePenalty <= 2 {
		dst["presence_penalty"] = *s.PresencePenalty
	}
	if s.RepetitionPenalty != nil && !math.IsNaN(*s.RepetitionPenalty) && !math.IsInf(*s.RepetitionPenalty, 0) && *s.RepetitionPenalty > 0 && *s.RepetitionPenalty <= 2 {
		dst["repetition_penalty"] = *s.RepetitionPenalty
	}
}

// OMLXMergeSamplingSettings constructs a settings map seeded with defaults and
// overlaid with explicit caller overrides without mutating overrides.
func OMLXMergeSamplingSettings(defaults OMLXSamplingDefaults, overrides map[string]any) map[string]any {
	out := make(map[string]any, 6+len(overrides))
	defaults.ApplyToSettings(out)
	for k, v := range overrides {
		if v == nil {
			continue
		}
		if f, ok := v.(float64); ok && (math.IsNaN(f) || math.IsInf(f, 0)) {
			continue
		}
		out[k] = v
	}
	return out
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
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "off", "none":
		return p.FastSampling
	case "minimal", "low", "medium", "high", "xhigh", "max":
		return p.ThinkSampling
	default:
		defaultNorm := strings.ToLower(strings.TrimSpace(p.DefaultEffort))
		return p.SamplingForMode(defaultNorm != "none" && defaultNorm != "off")
	}
}

// DetectOMLXModelFamily resolves a canonical model family identifier from an
// explicit family tag or, when absent, from a served model identifier.
func DetectOMLXModelFamily(modelID, explicitFamily string) string {
	family := strings.ToLower(strings.TrimSpace(explicitFamily))
	if family != "" && family != "other" && slices.Contains(families, family) {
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

// OMLXThinkingLevelMap builds a Pi thinkingLevelMap for oMLX models and always
// maps Pi's "off" level explicitly to "none" so templates that default an
// omitted reasoning_effort to "high" disable thinking reliably.
func OMLXThinkingLevelMap(efforts []string) map[string]*string {
	withNone := make([]string, 0, len(efforts)+1)
	withNone = append(withNone, "none")
	for _, raw := range efforts {
		normalized := strings.ToLower(strings.TrimSpace(raw))
		if normalized == "" || normalized == "none" || normalized == "off" {
			continue
		}
		withNone = append(withNone, normalized)
	}
	return standardPiAdapter("", "", kitpolicy.Current().Levels, withNone).Levels
}

// ParseOMLXProfileModelID splits an oMLX `<model>:<profile>` identifier into
// its base model ID and profile suffix ("fast" or "think"). Any non-profile
// colon suffix (such as a quantization tag) is preserved as part of baseModel.
func ParseOMLXProfileModelID(modelID string) (baseModel, profile string) {
	trimmed := strings.TrimSpace(modelID)
	idx := strings.LastIndex(trimmed, ":")
	if idx <= 0 || idx == len(trimmed)-1 {
		return trimmed, ""
	}
	suffix := strings.ToLower(strings.TrimSpace(trimmed[idx+1:]))
	switch suffix {
	case OMLXProfileFast, OMLXProfileThink:
		return trimmed[:idx], suffix
	default:
		return trimmed, ""
	}
}

// ResolveOMLXProfileModelID maps a base model ID and requested oMLX profile
// ("fast" or "think") onto the `<model>:<profile>` served ID.
// Note (CD-06): `<model>:fast` and `<model>:think` are not built-in defaults in
// oMLX v0.8.5 and return HTTP 404 unless provisioned via
// POST /admin/api/models/{id}/profiles (with display_name + expose_as_model:
// true). Prefer per-request reasoning_effort="none" unless the caller knows the
// profile has been provisioned.
// Unknown or empty profiles return the base model ID without a profile suffix.
func ResolveOMLXProfileModelID(modelID, profile string) string {
	base, _ := ParseOMLXProfileModelID(modelID)
	if base == "" {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(profile)) {
	case OMLXProfileFast:
		return base + ":" + OMLXProfileFast
	case OMLXProfileThink:
		return base + ":" + OMLXProfileThink
	default:
		return base
	}
}

// OMLXProfileForThinkingLevel maps a Pi thinking level ("off", "none",
// "minimal", "low", "medium", "high", "xhigh", "max") to the matching oMLX
// zero-memory profile suffix ("fast", "think", or "" for default).
func OMLXProfileForThinkingLevel(level string) string {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "off", "none", "minimal":
		return OMLXProfileFast
	case "high", "xhigh", "max":
		return OMLXProfileThink
	default:
		return ""
	}
}

// ApplyOMLXCacheOffHeader sets X-oMLX-Cache: off on an outbound HTTP header
// map so incognito/ephemeral chats and pure cold-cache probes neither read nor
// write oMLX >= v0.8.6 prefix cache blocks.
func ApplyOMLXCacheOffHeader(headers http.Header) {
	if headers == nil {
		return
	}
	headers.Set(OMLXCacheHeader, OMLXCacheOff)
}

// WithOMLXCacheOff returns a copy of headers with X-oMLX-Cache: off added
// without mutating the input map.
func WithOMLXCacheOff(headers map[string]string) map[string]string {
	out := make(map[string]string, len(headers)+1)
	for k, v := range headers {
		out[k] = v
	}
	out[OMLXCacheHeader] = OMLXCacheOff
	return out
}

// ApplyOMLXCacheStoreOffHeader sets X-oMLX-Cache-Store: off on an outbound
// HTTP header map so one-shot auxiliary requests (summaries, compaction, title
// generation, micro-probes) read existing prefix cache blocks without writing
// or evicting hot blocks.
func ApplyOMLXCacheStoreOffHeader(headers http.Header) {
	if headers == nil {
		return
	}
	headers.Set(OMLXCacheStoreHeader, OMLXCacheStoreOff)
}

// WithOMLXCacheStoreOff returns a copy of headers with X-oMLX-Cache-Store: off
// added without mutating the input map.
func WithOMLXCacheStoreOff(headers map[string]string) map[string]string {
	out := make(map[string]string, len(headers)+1)
	for k, v := range headers {
		out[k] = v
	}
	out[OMLXCacheStoreHeader] = OMLXCacheStoreOff
	return out
}

// localProviderHeadersForOS returns the static HTTP headers attached to managed
// local model providers in Pi's models.json. Only Windows sets Connection: close
// to avoid stale-socket resets against local llama-server; macOS and Linux keep
// HTTP keep-alive enabled for low-latency reuse against oMLX and local servers.
func localProviderHeadersForOS(goos string) map[string]string {
	if strings.EqualFold(strings.TrimSpace(goos), "windows") {
		return map[string]string{"Connection": "close"}
	}
	return nil
}

func isOMLXOrMLXEngine(engine string) bool {
	normalized := strings.ToLower(strings.TrimSpace(engine))
	return normalized == EngineOMLX || normalized == EngineMLX
}

func isOMLXSpec(spec DirectPiModelSpec) bool {
	return isOMLXOrMLXEngine(spec.Engine)
}

func maxTokensForSpec(spec DirectPiModelSpec, contextWindow uint64) uint64 {
	if isOMLXSpec(spec) {
		return ResolveOMLXProfile(spec.Model, spec.Family, contextWindow).MaxTokens
	}
	return piMaxTokens(contextWindow)
}
