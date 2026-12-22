package unifiedgateway

import (
	"bytes"
	"encoding/json"
	"math"
)

const (
	// Strict upper bounds for optional local-engine telemetry fields so
	// abnormal/corrupt values are omitted individually and can never pollute or
	// abort JSON/SSE serialization.
	maxTelemetryTokens       = 100_000_000
	maxTelemetryDurationMs   = 86_400_000.0 // 24 hours
	maxTelemetryTokensPerSec = 1_000_000.0
)

// openAITimings carries safe numeric inference timing metrics emitted by
// local loopback engines (such as llama-server / PolyStrata / oMLX).
// Its custom UnmarshalJSON tolerates malformed individual optional fields by
// omitting only the offending field so a quirky engine metric never breaks a
// valid completion response.
type openAITimings struct {
	PredictedN         *int     `json:"predicted_n,omitempty"`
	PredictedMs        *float64 `json:"predicted_ms,omitempty"`
	PredictedPerSecond *float64 `json:"predicted_per_second,omitempty"`
	PromptN            *int     `json:"prompt_n,omitempty"`
	PromptMs           *float64 `json:"prompt_ms,omitempty"`
	PromptPerSecond    *float64 `json:"prompt_per_second,omitempty"`
	CacheN             *int     `json:"cache_n,omitempty"`
}

func decodeOptionalJSONObject(data []byte) map[string]any {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var raw map[string]any
	if dec.Decode(&raw) != nil {
		return nil
	}
	return raw
}

func (t *openAITimings) UnmarshalJSON(data []byte) error {
	*t = openAITimings{}
	raw := decodeOptionalJSONObject(data)
	if raw == nil {
		// Optional telemetry object is malformed or null: ignore cleanly.
		return nil
	}
	if n, ok := jsonBoundedTokenCount(raw["predicted_n"]); ok {
		t.PredictedN = &n
	}
	if f, ok := jsonBoundedFloat(raw["predicted_ms"], maxTelemetryDurationMs); ok {
		t.PredictedMs = &f
	}
	if f, ok := jsonBoundedFloat(raw["predicted_per_second"], maxTelemetryTokensPerSec); ok {
		t.PredictedPerSecond = &f
	}
	if n, ok := jsonBoundedTokenCount(raw["prompt_n"]); ok {
		t.PromptN = &n
	}
	if f, ok := jsonBoundedFloat(raw["prompt_ms"], maxTelemetryDurationMs); ok {
		t.PromptMs = &f
	}
	if f, ok := jsonBoundedFloat(raw["prompt_per_second"], maxTelemetryTokensPerSec); ok {
		t.PromptPerSecond = &f
	}
	if n, ok := jsonBoundedTokenCount(raw["cache_n"]); ok {
		t.CacheN = &n
	}
	return nil
}

// openAIPromptTokensDetails decodes optional prompt_tokens_details resiliently
// so malformed/negative/out-of-range optional subfields are omitted instead of
// aborting response translation.
type openAIPromptTokensDetails struct {
	CachedTokens *int `json:"cached_tokens,omitempty"`
	AudioTokens  *int `json:"audio_tokens,omitempty"`
}

func (d *openAIPromptTokensDetails) UnmarshalJSON(data []byte) error {
	*d = openAIPromptTokensDetails{}
	raw := decodeOptionalJSONObject(data)
	if raw == nil {
		return nil
	}
	if n, ok := jsonBoundedTokenCount(raw["cached_tokens"]); ok {
		d.CachedTokens = &n
	}
	if n, ok := jsonBoundedTokenCount(raw["audio_tokens"]); ok {
		d.AudioTokens = &n
	}
	return nil
}

func jsonBoundedTokenCount(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n != math.Trunc(n) || n > float64(maxTelemetryTokens) {
			return 0, false
		}
		return int(n), true
	case int:
		if n < 0 || n > maxTelemetryTokens {
			return 0, false
		}
		return n, true
	case int64:
		if n < 0 || n > maxTelemetryTokens {
			return 0, false
		}
		return int(n), true
	case json.Number:
		if iv, err := n.Int64(); err == nil {
			if iv < 0 || iv > maxTelemetryTokens {
				return 0, false
			}
			return int(iv), true
		}
		fv, err := n.Float64()
		if err != nil || math.IsNaN(fv) || math.IsInf(fv, 0) || fv < 0 || fv != math.Trunc(fv) || fv > float64(maxTelemetryTokens) {
			return 0, false
		}
		return int(fv), true
	default:
		return 0, false
	}
}

func jsonBoundedFloat(v any, maxVal float64) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > maxVal {
			return 0, false
		}
		return n, true
	case int:
		f := float64(n)
		if n < 0 || f > maxVal {
			return 0, false
		}
		return f, true
	case int64:
		f := float64(n)
		if n < 0 || f > maxVal {
			return 0, false
		}
		return f, true
	case json.Number:
		fv, err := n.Float64()
		if err != nil || math.IsNaN(fv) || math.IsInf(fv, 0) || fv < 0 || fv > maxVal {
			return 0, false
		}
		return fv, true
	default:
		return 0, false
	}
}

// sanitizeTimingsMap extracts ONLY allowlisted, finite, non-negative, bounded
// numeric timing fields so arbitrary upstream strings, NaN/Inf, negative, or
// absurdly large numbers can never pollute or break JSON/SSE serialization.
func sanitizeTimingsMap(raw any) map[string]any {
	src, ok := raw.(map[string]any)
	if !ok || len(src) == 0 {
		return nil
	}
	out := make(map[string]any, 7)
	for _, intKey := range []string{"predicted_n", "prompt_n", "cache_n"} {
		if val, exists := src[intKey]; exists && val != nil {
			if n, valid := jsonBoundedTokenCount(val); valid {
				out[intKey] = n
			}
		}
	}
	for _, msKey := range []string{"predicted_ms", "prompt_ms"} {
		if val, exists := src[msKey]; exists && val != nil {
			if f, valid := jsonBoundedFloat(val, maxTelemetryDurationMs); valid {
				out[msKey] = f
			}
		}
	}
	for _, rateKey := range []string{"predicted_per_second", "prompt_per_second"} {
		if val, exists := src[rateKey]; exists && val != nil {
			if f, valid := jsonBoundedFloat(val, maxTelemetryTokensPerSec); valid {
				out[rateKey] = f
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// validateCanonicalTimingsMap ensures non-canonical casing of reserved timing
// keys is rejected when timings is a JSON object, while ignoring missing, null,
// or non-object optional timings so malformed optional telemetry cannot break
// an otherwise valid completion response.
func validateCanonicalTimingsMap(doc map[string]any) error {
	rawTimings, ok := doc["timings"]
	if !ok || rawTimings == nil {
		return nil
	}
	timingsMap, ok := rawTimings.(map[string]any)
	if !ok {
		return nil
	}
	return rejectNonCanonicalReservedKeys(
		timingsMap,
		"predicted_n",
		"predicted_ms",
		"predicted_per_second",
		"prompt_n",
		"prompt_ms",
		"prompt_per_second",
		"cache_n",
	)
}

// extractCachedTokensFromStructs extracts bounded cached prompt token counts
// from OpenAI usage.prompt_tokens_details.cached_tokens first, falling back to
// llama.cpp / PolyStrata timings.cache_n when prompt_tokens_details is absent.
func extractCachedTokensFromStructs(usage *openAIUsage, timings *openAITimings) (int, bool) {
	if usage != nil && usage.PromptDetails != nil && usage.PromptDetails.CachedTokens != nil {
		if n := *usage.PromptDetails.CachedTokens; n >= 0 && n <= maxTelemetryTokens {
			return n, true
		}
	}
	if timings != nil && timings.CacheN != nil {
		if n := *timings.CacheN; n >= 0 && n <= maxTelemetryTokens {
			return n, true
		}
	}
	return 0, false
}

// buildAnthropicUsage converts OpenAI-style prompt/completion/cached token
// counts into Anthropic Messages usage semantics where `input_tokens` counts
// ONLY non-cached input tokens (`max(0, prompt_tokens - cached_tokens)`) and
// `cache_read_input_tokens` holds cached prompt tokens, preventing double count.
func buildAnthropicUsage(promptTok, compTok, cachedTok int, hasCached bool) map[string]any {
	safePrompt := max(0, promptTok)
	safeComp := max(0, compTok)
	usageObj := map[string]any{
		"input_tokens":  safePrompt,
		"output_tokens": safeComp,
	}
	if hasCached && cachedTok >= 0 && cachedTok <= maxTelemetryTokens {
		effectiveCached := cachedTok
		if safePrompt > 0 && effectiveCached > safePrompt {
			effectiveCached = safePrompt
		}
		if safePrompt > 0 {
			usageObj["input_tokens"] = max(0, safePrompt-effectiveCached)
		}
		usageObj["cache_read_input_tokens"] = effectiveCached
	}
	return usageObj
}

// applyChatTelemetryPassthrough sanitizes upstream timings in place and
// preserves valid bounded usage.prompt_tokens_details.cached_tokens (dropping
// malformed optional values cleanly and backfilling from timings.cache_n when
// an engine emits cache_n without prompt_tokens_details).
func applyChatTelemetryPassthrough(doc map[string]any, streamCacheN *int) {
	if doc == nil {
		return
	}
	localCacheN := -1
	if rawTimings, hasTimings := doc["timings"]; hasTimings {
		clean := sanitizeTimingsMap(rawTimings)
		if len(clean) > 0 {
			doc["timings"] = clean
			if cn, ok := clean["cache_n"].(int); ok && cn >= 0 {
				localCacheN = cn
				if streamCacheN != nil {
					*streamCacheN = cn
				}
			}
		} else {
			delete(doc, "timings")
		}
	}

	rawUsage, hasUsage := doc["usage"]
	if !hasUsage || rawUsage == nil {
		return
	}
	usageMap, ok := rawUsage.(map[string]any)
	if !ok {
		return
	}

	var detailsMap map[string]any
	if rawDetails, hasDetails := usageMap["prompt_tokens_details"]; hasDetails {
		if rawDetails == nil {
			delete(usageMap, "prompt_tokens_details")
		} else if m, ok := rawDetails.(map[string]any); ok {
			detailsMap = m
		} else {
			delete(usageMap, "prompt_tokens_details")
		}
	}
	if detailsMap != nil {
		if rawAudio, hasAudio := detailsMap["audio_tokens"]; hasAudio {
			if rawAudio == nil {
				delete(detailsMap, "audio_tokens")
			} else if an, valid := jsonBoundedTokenCount(rawAudio); valid {
				detailsMap["audio_tokens"] = an
			} else {
				delete(detailsMap, "audio_tokens")
			}
		}
		if rawCached, hasCached := detailsMap["cached_tokens"]; hasCached {
			if rawCached != nil {
				if cn, valid := jsonBoundedTokenCount(rawCached); valid {
					detailsMap["cached_tokens"] = cn
					if streamCacheN != nil {
						*streamCacheN = cn
					}
					return
				}
			}
			// Drop abnormal/negative/non-integer/out-of-range cached_tokens so
			// it never pollutes output JSON, then allow valid cache_n backfill.
			delete(detailsMap, "cached_tokens")
		}
	}

	effectiveCacheN := localCacheN
	if effectiveCacheN < 0 && streamCacheN != nil && *streamCacheN >= 0 {
		effectiveCacheN = *streamCacheN
	}
	if effectiveCacheN >= 0 && effectiveCacheN <= maxTelemetryTokens {
		if detailsMap == nil {
			detailsMap = map[string]any{}
			usageMap["prompt_tokens_details"] = detailsMap
		}
		detailsMap["cached_tokens"] = effectiveCacheN
	} else if detailsMap != nil && len(detailsMap) == 0 {
		delete(usageMap, "prompt_tokens_details")
	}
}
