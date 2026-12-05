package localmodels

import (
	"net/http"
	"slices"
	"strings"
)

const (
	// EngineOMLX is the structured wire engine identifier for oMLX on Apple Silicon.
	EngineOMLX = "omlx"
	// EngineMLX is the structured wire engine identifier for generic MLX servers.
	EngineMLX = "mlx"

	// OMLXCacheStoreHeader controls whether oMLX writes a request's KV blocks
	// into its hot RAM / paged SSD prefix cache.
	OMLXCacheStoreHeader = "X-oMLX-Cache-Store"
	// OMLXCacheStoreOff instructs oMLX to read existing prefix cache blocks
	// without evicting hot blocks for one-shot auxiliary calls.
	OMLXCacheStoreOff = "off"
	// OMLXRequestIDHeader is the request correlation header returned by oMLX.
	OMLXRequestIDHeader = "X-oMLX-Request-ID"

	// OMLXProfileFast is the zero-memory oMLX profile suffix for non-thinking turns.
	OMLXProfileFast = "fast"
	// OMLXProfileThink is the zero-memory oMLX profile suffix for deep reasoning turns.
	OMLXProfileThink = "think"

	omlxMinOutputSoftCap = uint64(2048)
)

// OMLXSamplingDefaults holds recommended sampling parameters for one oMLX
// reasoning mode on a 24 GB Apple Silicon host.
type OMLXSamplingDefaults struct {
	Temperature float64
	TopP        float64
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
		profile = OMLXFamilyProfile{
			Family:                "qwen",
			MaxTokens:             capTokens,
			Efforts:               []string{"none", "low", "medium", "high"},
			DefaultEffort:         "medium",
			FastSampling:          OMLXSamplingDefaults{Temperature: 0.7, TopP: 0.8},
			ThinkSampling:         OMLXSamplingDefaults{Temperature: 0.6, TopP: 0.95},
			SupportsProfileSuffix: true,
		}
	case "openai":
		capTokens := uint64(8192)
		if contextWindow > 0 && contextWindow <= 32768 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:                "openai",
			MaxTokens:             capTokens,
			Efforts:               []string{"none", "low", "medium", "high"},
			DefaultEffort:         "medium",
			FastSampling:          OMLXSamplingDefaults{Temperature: 0.7, TopP: 0.9},
			ThinkSampling:         OMLXSamplingDefaults{Temperature: 0.6, TopP: 0.95},
			SupportsProfileSuffix: true,
		}
	case "gemma":
		capTokens := uint64(4096)
		if contextWindow >= 65536 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:                "gemma",
			MaxTokens:             capTokens,
			Efforts:               []string{"none", "low", "medium", "high"},
			DefaultEffort:         "low",
			FastSampling:          OMLXSamplingDefaults{Temperature: 0.7, TopP: 0.9},
			ThinkSampling:         OMLXSamplingDefaults{Temperature: 0.6, TopP: 0.95},
			SupportsProfileSuffix: true,
		}
	case "deepseek":
		capTokens := uint64(6144)
		if contextWindow > 0 && contextWindow <= 32768 {
			capTokens = 4096
		}
		profile = OMLXFamilyProfile{
			Family:                "deepseek",
			MaxTokens:             capTokens,
			Efforts:               []string{"none", "low", "medium", "high"},
			DefaultEffort:         "medium",
			FastSampling:          OMLXSamplingDefaults{Temperature: 0.6, TopP: 0.9},
			ThinkSampling:         OMLXSamplingDefaults{Temperature: 0.6, TopP: 0.95},
			SupportsProfileSuffix: true,
		}
	default:
		capTokens := uint64(4096)
		if contextWindow >= 65536 {
			capTokens = 6144
		}
		profile = OMLXFamilyProfile{
			Family:                family,
			MaxTokens:             capTokens,
			Efforts:               []string{"none", "low", "medium", "high"},
			DefaultEffort:         "low",
			FastSampling:          OMLXSamplingDefaults{Temperature: 0.7, TopP: 0.9},
			ThinkSampling:         OMLXSamplingDefaults{Temperature: 0.6, TopP: 0.95},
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
	return piThinkingLevelMap(withNone)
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
// ("fast" or "think") onto the zero-memory `<model>:<profile>` served ID.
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

func isOMLXSpec(spec DirectPiModelSpec) bool {
	engine := strings.ToLower(strings.TrimSpace(spec.Engine))
	return engine == EngineOMLX || engine == EngineMLX
}

func thinkingLevelMapForSpec(spec DirectPiModelSpec) map[string]*string {
	if isOMLXSpec(spec) {
		return OMLXThinkingLevelMap(spec.Efforts)
	}
	return piThinkingLevelMap(spec.Efforts)
}

func maxTokensForSpec(spec DirectPiModelSpec, contextWindow uint64) uint64 {
	if isOMLXSpec(spec) {
		return ResolveOMLXProfile(spec.Model, spec.Family, contextWindow).MaxTokens
	}
	return piMaxTokens(contextWindow)
}
