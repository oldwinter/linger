package localmodels

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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
	OMLXProfileFast = native.OMLXProfileFast
	// OMLXProfileThink is the oMLX profile suffix for deep reasoning turns.
	// Like OMLXProfileFast, it requires explicit profile provisioning before use
	// as a `<model>:think` model ID; per-request reasoning_effort /
	// chat_template_kwargs work natively without provisioning.
	OMLXProfileThink = native.OMLXProfileThink

	// OMLXFastPathReasoningEffort is the zero-setup OpenAI-compatible request
	// parameter value that disables thinking on oMLX v0.8.5 without requiring a
	// provisioned `:fast` profile alias.
	OMLXFastPathReasoningEffort = native.OMLXFastPathReasoningEffort
)

// OMLXProfileCreateRequest is the oMLX v0.8.5 admin payload for
// POST /admin/api/models/{id}/profiles. Both Name and DisplayName are required
// by oMLX's strict Pydantic validator (omitting display_name returns HTTP 422),
// and ExposeAsModel=true is required for `<model>:<name>` routing.
type OMLXProfileCreateRequest = native.OMLXProfileCreateRequest

// OMLXSamplingDefaults holds recommended sampling parameters for one oMLX
// reasoning mode on Apple Silicon hosts.
type OMLXSamplingDefaults = native.OMLXSamplingDefaults

// OMLXFamilyProfile defines 24 GB Apple Silicon tuned Pi profile parameters for
// an oMLX model family.
type OMLXFamilyProfile = native.OMLXFamilyProfile

// IsQwen35Model reports whether modelID or configModelType identifies a
// Qwen3.5 family model (hybrid GDN + attention architecture).
func IsQwen35Model(modelID, configModelType string) bool {
	return native.IsQwen35Model(modelID, configModelType)
}

// IsOMLXA8PrefillEligibleModel reports whether modelID or configModelType
// belongs to a model family eligible for oMLX's Apple Silicon INT8/A8 prefill
// acceleration (qwen3_5, qwen3_6, qwen3_8, deepseek_v41, minimax_m3,
// muse_glimmer).
func IsOMLXA8PrefillEligibleModel(modelID, configModelType string) bool {
	return native.IsOMLXA8PrefillEligibleModel(modelID, configModelType)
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
	return native.IsOMLXHybridGDNModel(modelID)
}

// OMLXFastPathProfileRequest returns a valid oMLX v0.8.5 profile creation
// request for explicitly provisioning `<model>:fast` when desired.
func OMLXFastPathProfileRequest(profile OMLXFamilyProfile) OMLXProfileCreateRequest {
	return native.OMLXFastPathProfileRequest(profile)
}

// OMLXThinkPathProfileRequest returns a valid oMLX v0.8.5 profile creation
// request for explicitly provisioning `<model>:think` when desired.
func OMLXThinkPathProfileRequest(profile OMLXFamilyProfile) OMLXProfileCreateRequest {
	return native.OMLXThinkPathProfileRequest(profile)
}

// OMLXProfileRequestForThinkingLevel returns the fast-path or think-path oMLX
// profile request corresponding to Pi's thinking level.
func OMLXProfileRequestForThinkingLevel(profile OMLXFamilyProfile, level string) OMLXProfileCreateRequest {
	return native.OMLXProfileRequestForThinkingLevel(profile, level)
}

// OMLXMergeSamplingSettings constructs a settings map seeded with defaults and
// overlaid with validated caller overrides without mutating overrides.
func OMLXMergeSamplingSettings(defaults OMLXSamplingDefaults, overrides map[string]any) map[string]any {
	return native.OMLXMergeSamplingSettings(defaults, overrides)
}

// DetectOMLXModelFamily resolves a canonical model family identifier from an
// explicit family tag or, when absent, from a served model identifier.
func DetectOMLXModelFamily(modelID, explicitFamily string) string {
	return native.DetectOMLXModelFamily(modelID, explicitFamily)
}

// ResolveOMLXProfile returns 24 GB Apple Silicon tuned output caps, reasoning
// efforts, and sampling defaults for an oMLX model family and context window.
func ResolveOMLXProfile(modelID, explicitFamily string, contextWindow uint64) OMLXFamilyProfile {
	return native.ResolveOMLXProfile(modelID, explicitFamily, contextWindow)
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
