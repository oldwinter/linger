package unifiedgateway

import (
	"encoding/json"
	"math"
)

// openAITimings carries safe numeric inference timing metrics emitted by
// local loopback engines (such as llama-server / PolyStrata / oMLX).
type openAITimings struct {
	PredictedN         *int     `json:"predicted_n,omitempty"`
	PredictedMs        *float64 `json:"predicted_ms,omitempty"`
	PredictedPerSecond *float64 `json:"predicted_per_second,omitempty"`
	PromptN            *int     `json:"prompt_n,omitempty"`
	PromptMs           *float64 `json:"prompt_ms,omitempty"`
	PromptPerSecond    *float64 `json:"prompt_per_second,omitempty"`
	CacheN             *int     `json:"cache_n,omitempty"`
}

func jsonNonNegativeInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n != math.Trunc(n) || n > float64(math.MaxInt32) {
			return 0, false
		}
		return int(n), true
	case int:
		if n < 0 {
			return 0, false
		}
		return n, true
	case int64:
		if n < 0 || n > math.MaxInt32 {
			return 0, false
		}
		return int(n), true
	case json.Number:
		iv, err := n.Int64()
		if err != nil || iv < 0 || iv > math.MaxInt32 {
			return 0, false
		}
		return int(iv), true
	default:
		return 0, false
	}
}

func jsonNonNegativeFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
			return 0, false
		}
		return n, true
	case int:
		if n < 0 {
			return 0, false
		}
		return float64(n), true
	case int64:
		if n < 0 {
			return 0, false
		}
		return float64(n), true
	case json.Number:
		fv, err := n.Float64()
		if err != nil || math.IsNaN(fv) || math.IsInf(fv, 0) || fv < 0 {
			return 0, false
		}
		return fv, true
	default:
		return 0, false
	}
}

// sanitizeTimingsMap extracts ONLY allowlisted non-negative numeric timing
// fields so arbitrary upstream diagnostic strings or unexpected metadata can
// never leak through the Unified Gateway.
func sanitizeTimingsMap(raw any) map[string]any {
	src, ok := raw.(map[string]any)
	if !ok || len(src) == 0 {
		return nil
	}
	out := make(map[string]any, 7)
	for _, intKey := range []string{"predicted_n", "prompt_n", "cache_n"} {
		if val, exists := src[intKey]; exists && val != nil {
			if n, valid := jsonNonNegativeInt(val); valid {
				out[intKey] = n
			}
		}
	}
	for _, floatKey := range []string{"predicted_ms", "predicted_per_second", "prompt_ms", "prompt_per_second"} {
		if val, exists := src[floatKey]; exists && val != nil {
			if f, valid := jsonNonNegativeFloat(val); valid {
				out[floatKey] = f
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// validateCanonicalTimingsMap ensures non-canonical casing of reserved timing
// keys is rejected symmetrically with usage validation while allowing missing
// or null timings for backward compatibility.
func validateCanonicalTimingsMap(doc map[string]any) error {
	rawTimings, ok := doc["timings"]
	if !ok || rawTimings == nil {
		return nil
	}
	timingsMap, ok := rawTimings.(map[string]any)
	if !ok {
		return errUpstreamMalformedJSON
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

// extractCachedTokensFromStructs extracts cached prompt token counts from
// OpenAI usage.prompt_tokens_details.cached_tokens first, falling back to
// llama.cpp / PolyStrata timings.cache_n when prompt_tokens_details is absent.
func extractCachedTokensFromStructs(usage *openAIUsage, timings *openAITimings) (int, bool) {
	if usage != nil && usage.PromptDetails != nil && usage.PromptDetails.CachedTokens != nil && *usage.PromptDetails.CachedTokens >= 0 {
		return *usage.PromptDetails.CachedTokens, true
	}
	if timings != nil && timings.CacheN != nil && *timings.CacheN >= 0 {
		return *timings.CacheN, true
	}
	return 0, false
}

// applyChatTelemetryPassthrough sanitizes upstream timings in place and
// preserves usage.prompt_tokens_details.cached_tokens (backfilling from
// timings.cache_n when an engine emits cache_n without prompt_tokens_details).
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
	if rawDetails, hasDetails := usageMap["prompt_tokens_details"]; hasDetails && rawDetails != nil {
		if m, ok := rawDetails.(map[string]any); ok {
			detailsMap = m
		}
	}
	if detailsMap != nil {
		if rawCached, hasCached := detailsMap["cached_tokens"]; hasCached && rawCached != nil {
			if cn, valid := jsonNonNegativeInt(rawCached); valid {
				detailsMap["cached_tokens"] = cn
				if streamCacheN != nil {
					*streamCacheN = cn
				}
				return
			}
		}
	}

	effectiveCacheN := localCacheN
	if effectiveCacheN < 0 && streamCacheN != nil && *streamCacheN >= 0 {
		effectiveCacheN = *streamCacheN
	}
	if effectiveCacheN >= 0 {
		if detailsMap == nil {
			detailsMap = map[string]any{}
			usageMap["prompt_tokens_details"] = detailsMap
		}
		detailsMap["cached_tokens"] = effectiveCacheN
	}
}
