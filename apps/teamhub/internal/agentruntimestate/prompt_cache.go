package agentruntimestate

import (
	"encoding/json"
	"strings"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// anthropicMinPromptCacheTTLSeconds is Anthropic's documented default
	// ephemeral prompt cache minimum retention window (5 minutes).
	anthropicMinPromptCacheTTLSeconds = 300
	// openaiMinPromptCacheTTLSeconds is OpenAI's documented standard prompt
	// cache minimum retention window (5 minutes).
	openaiMinPromptCacheTTLSeconds = 300
	// maxPromptCacheTTLSeconds caps accepted wire TTL values to 24 hours.
	maxPromptCacheTTLSeconds = 86400
)

// PromptCacheTelemetryInput carries session and turn metadata used to derive
// honest prompt cache expiry telemetry for one Room Agent.
type PromptCacheTelemetryInput struct {
	IsLocal               bool
	Availability          httpapi.RoomContextTelemetryAvailability
	Provider              string
	RuntimeType           string
	Model                 string
	UsageModel            string
	InputTokens           int64
	OutputTokens          int64
	HasSelectedStepTokens bool
	CacheReadTokens       int64
	CacheWriteTokens      int64
	LastTurnAt            time.Time
	HasLastTurnTime       bool
	PersistedUsageUpdated []byte
}

// PromptCacheTelemetry holds the resolved prompt cache expiry countdown state.
type PromptCacheTelemetry struct {
	ExpiresAt  time.Time
	Estimated  bool
	Tokens     int64
	TTLSeconds int32
}

type persistedPromptCacheLastUsage struct {
	Input      int64 `json:"input"`
	CacheRead  int64 `json:"cache_read"`
	CacheWrite int64 `json:"cache_write"`
	Output     int64 `json:"output"`
}

type persistedPromptCachePayload struct {
	Model                 string                         `json:"model"`
	IsLocal               *bool                          `json:"is_local"`
	LastUsage             *persistedPromptCacheLastUsage `json:"last_usage"`
	PromptCacheExpiresAt  *string                        `json:"prompt_cache_expires_at"`
	PromptCacheEstimated  *bool                          `json:"prompt_cache_estimated"`
	PromptCacheTokens     *int64                         `json:"prompt_cache_tokens"`
	PromptCacheTTLSeconds *int32                         `json:"prompt_cache_ttl_seconds"`
}

// isLocalOrUnknownPromptCacheTarget returns true for local inference engines
// (Ollama, LM Studio, MLX, llama.cpp, oMLX, Pi local) whose prompt/KV cache
// retention is managed in host memory with no cloud TTL clock.
func isLocalOrUnknownPromptCacheTarget(isLocal bool, provider, runtimeType, model string) bool {
	if isLocal || IsLocalPiModel(model) {
		return true
	}
	lowerModel := strings.ToLower(strings.TrimSpace(model))
	lowerProvider := strings.ToLower(strings.TrimSpace(provider))
	for _, marker := range []string{"ollama", "lmstudio", "lm-studio", "llama.cpp", "llamacpp", "local-llama", "omlx", "o-mlx", "mlx"} {
		if strings.Contains(lowerProvider, marker) || strings.Contains(lowerModel, marker) {
			return true
		}
	}
	if strings.EqualFold(strings.TrimSpace(runtimeType), "pi") && lowerProvider == "pi" {
		return true
	}
	return false
}

// conservativeCloudPromptCacheTTLSeconds returns the documented minimum prompt
// cache retention window for known short-TTL cloud caching providers, or 0 for
// unknown/unsupported providers so countdowns are never fabricated.
func conservativeCloudPromptCacheTTLSeconds(provider, runtimeType, model string) int32 {
	lowerProvider := strings.ToLower(strings.TrimSpace(provider))
	lowerRuntime := strings.ToLower(strings.TrimSpace(runtimeType))
	normalizedModel := NormalizePricingModelID(model)

	if lowerProvider == "anthropic" || lowerRuntime == "claude" || strings.HasPrefix(normalizedModel, "claude-") {
		return anthropicMinPromptCacheTTLSeconds
	}
	if lowerProvider == "openai" || lowerRuntime == "codex" ||
		strings.HasPrefix(normalizedModel, "gpt-") ||
		strings.HasPrefix(normalizedModel, "codex-") ||
		strings.HasPrefix(normalizedModel, "o1") ||
		strings.HasPrefix(normalizedModel, "o3") ||
		strings.HasPrefix(normalizedModel, "o4") {
		return openaiMinPromptCacheTTLSeconds
	}
	return 0
}

// ResolvePromptCacheTelemetry computes honest prompt cache expiry metadata.
// Returns nil for local models, unknown providers, unavailable context, or
// turns with zero cached prompt tokens.
func ResolvePromptCacheTelemetry(input PromptCacheTelemetryInput) *PromptCacheTelemetry {
	if input.Availability != httpapi.RoomContextTelemetryAvailabilityExact {
		return nil
	}
	if isLocalOrUnknownPromptCacheTarget(input.IsLocal, input.Provider, input.RuntimeType, input.Model) {
		return nil
	}
	// If the latest usage run executed on a different concrete model than the
	// active/configured model (for example, a Routine model override ran on
	// Opus while the Agent is configured for Sonnet), the provider prefix cache
	// belongs to the override model and must not be surfaced under the active
	// model.
	if isConcreteTelemetryModel(input.RuntimeType, input.UsageModel) {
		if isLocalOrUnknownPromptCacheTarget(false, "", input.RuntimeType, input.UsageModel) {
			return nil
		}
		if isConcreteTelemetryModel(input.RuntimeType, input.Model) &&
			!sameTelemetryModel(input.RuntimeType, input.UsageModel, input.Model) {
			return nil
		}
	}
	cachedTokens := max(input.CacheReadTokens, 0) + max(input.CacheWriteTokens, 0)
	if cachedTokens <= 0 {
		return nil
	}

	if len(input.PersistedUsageUpdated) > 0 {
		var wire persistedPromptCachePayload
		if json.Unmarshal(input.PersistedUsageUpdated, &wire) == nil {
			// Verify persisted usage.updated belongs to the same model and
			// selected step before attaching (or falling back from) it so
			// telemetry from an earlier model/step can never attach here.
			if wire.IsLocal != nil && *wire.IsLocal {
				return nil
			}
			if isConcreteTelemetryModel(input.RuntimeType, wire.Model) {
				if isLocalOrUnknownPromptCacheTarget(false, "", input.RuntimeType, wire.Model) {
					return nil
				}
				if isConcreteTelemetryModel(input.RuntimeType, input.Model) &&
					!sameTelemetryModel(input.RuntimeType, wire.Model, input.Model) {
					return nil
				}
				if isConcreteTelemetryModel(input.RuntimeType, input.UsageModel) &&
					!sameTelemetryModel(input.RuntimeType, wire.Model, input.UsageModel) {
					return nil
				}
			}
			if wire.LastUsage != nil {
				if max(wire.LastUsage.CacheRead, 0) != max(input.CacheReadTokens, 0) ||
					max(wire.LastUsage.CacheWrite, 0) != max(input.CacheWriteTokens, 0) {
					return nil
				}
				if input.HasSelectedStepTokens &&
					(max(wire.LastUsage.Input, 0) != max(input.InputTokens, 0) ||
						max(wire.LastUsage.Output, 0) != max(input.OutputTokens, 0)) {
					return nil
				}
			}
			// Distinguish omitted (nil) from explicit 0 (or mismatched count)
			// so an explicit prompt_cache_tokens: 0 is honored rather than
			// overwritten by a positive fallback token count.
			if wire.PromptCacheTokens != nil {
				if *wire.PromptCacheTokens <= 0 || *wire.PromptCacheTokens != cachedTokens {
					return nil
				}
			}
			if wire.PromptCacheExpiresAt != nil && strings.TrimSpace(*wire.PromptCacheExpiresAt) != "" &&
				wire.PromptCacheTTLSeconds != nil && *wire.PromptCacheTTLSeconds > 0 && *wire.PromptCacheTTLSeconds <= maxPromptCacheTTLSeconds {
				if parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*wire.PromptCacheExpiresAt)); err == nil {
					tokens := cachedTokens
					if wire.PromptCacheTokens != nil {
						tokens = *wire.PromptCacheTokens
					}
					estimated := false
					if wire.PromptCacheEstimated != nil {
						estimated = *wire.PromptCacheEstimated
					}
					return &PromptCacheTelemetry{
						ExpiresAt:  parsed.UTC(),
						Estimated:  estimated,
						Tokens:     tokens,
						TTLSeconds: *wire.PromptCacheTTLSeconds,
					}
				}
			}
		}
	}

	if !input.HasLastTurnTime || input.LastTurnAt.IsZero() {
		return nil
	}
	ttl := conservativeCloudPromptCacheTTLSeconds(input.Provider, input.RuntimeType, input.Model)
	if ttl <= 0 {
		return nil
	}
	return &PromptCacheTelemetry{
		ExpiresAt:  input.LastTurnAt.UTC().Add(time.Duration(ttl) * time.Second),
		Estimated:  true,
		Tokens:     cachedTokens,
		TTLSeconds: ttl,
	}
}
