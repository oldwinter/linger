package provider

import "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"

func modelInvokeUsageFromMap(counts map[string]native.TokenCount) *ModelInvokeUsage {
	var total *ModelInvokeUsage
	for _, count := range counts {
		if total == nil {
			total = &ModelInvokeUsage{}
		}
		output := max(count.Output, 0)
		total.InputTokens += max(count.Input, 0) + max(count.CacheRead, 0) + max(count.CacheWrite, 0)
		total.CachedInputTokens += max(count.CacheRead, 0)
		total.CacheWriteInputTokens += max(count.CacheWrite, 0)
		total.OutputTokens += output
		total.ReasoningTokens += min(max(count.Reasoning, 0), output)
	}
	return total
}

func modelInvokeUsageFromTokenCount(count *native.TokenCount) *ModelInvokeUsage {
	if count == nil {
		return nil
	}
	output := max(count.Output, 0)
	return &ModelInvokeUsage{
		InputTokens:           max(count.Input, 0) + max(count.CacheRead, 0) + max(count.CacheWrite, 0),
		CachedInputTokens:     max(count.CacheRead, 0),
		CacheWriteInputTokens: max(count.CacheWrite, 0),
		OutputTokens:          output,
		ReasoningTokens:       min(max(count.Reasoning, 0), output),
	}
}

func nonZeroModelInvokeUsage(usage *ModelInvokeUsage) *ModelInvokeUsage {
	if usage == nil || *usage == (ModelInvokeUsage{}) {
		return nil
	}
	return usage
}

func attachNativeModelInvokeOutcome(result ModelInvokeResult, model string, counts, lastCounts map[string]native.TokenCount) ModelInvokeResult {
	if result.Model == "" {
		result.Model = model
	}
	if result.Usage == nil {
		mapped := modelInvokeUsageFromMap(counts)
		if result.Outcome != ModelInvokeCompleted {
			mapped = nonZeroModelInvokeUsage(mapped)
		}
		result.Usage = mapped
	}
	if result.LastUsage == nil && len(lastCounts) > 0 {
		mappedLast := modelInvokeUsageFromMap(lastCounts)
		if result.Outcome != ModelInvokeCompleted {
			mappedLast = nonZeroModelInvokeUsage(mappedLast)
		}
		result.LastUsage = mappedLast
	}
	return result
}
