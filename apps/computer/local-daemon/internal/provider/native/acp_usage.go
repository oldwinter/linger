package native

import (
	"encoding/json"
	"time"
)

func tokenCountPrompt(c TokenCount) int64 {
	return max(c.Input, 0) + max(c.CacheRead, 0) + max(c.CacheWrite, 0)
}

// tokenCountExceedsContextWindow reports whether counts exceed contextWindow
// beyond normal binary/decimal window and completion-output tolerances,
// indicating a multi-step cumulative turn total rather than single-step occupancy.
func tokenCountExceedsContextWindow(c TokenCount, contextWindow int64) bool {
	if contextWindow <= 0 {
		return false
	}
	prompt := tokenCountPrompt(c)
	total := prompt + max(c.Output, 0)
	promptLimit := contextWindow + max(contextWindow/20, 4096)
	totalLimit := contextWindow + max(contextWindow/5, 16384)
	return prompt > promptLimit || total > totalLimit
}

// acpPromptUsageMatchesSingleStep reports whether an ACP session/prompt
// response's usage can safely represent latest single-step context occupancy
// rather than a multi-step cumulative sum across tool calls.
func acpPromptUsageMatchesSingleStep(promptCount TokenCount, observedUsed int64, toolCalls int, contextWindow int64) bool {
	if tokenCountExceedsContextWindow(promptCount, contextWindow) {
		return false
	}
	rpcPrompt := tokenCountPrompt(promptCount)
	if observedUsed > 0 {
		slack := max(observedUsed/5, 2048)
		if rpcPrompt > observedUsed+slack {
			return false
		}
		if toolCalls > 0 && rpcPrompt > observedUsed {
			return false
		}
		return true
	}
	return toolCalls == 0
}

func (t *antigravityTurn) recordPromptUsage(
	model string,
	raw json.RawMessage,
	total, last map[string]TokenCount,
	appDataDir, sessionID string,
	stepTranscriptOffset *int64,
) (string, bool, bool) {
	var result struct {
		StopReason string             `json:"stopReason"`
		Usage      *antigravityTokens `json:"usage"`
	}
	_ = json.Unmarshal(raw, &result)
	if result.Usage == nil {
		return result.StopReason, false, false
	}
	count := result.Usage.count()
	prev := total[model]
	total[model] = TokenCount{
		Input:      prev.Input + count.Input,
		Output:     prev.Output + count.Output,
		CacheRead:  prev.CacheRead + count.CacheRead,
		CacheWrite: prev.CacheWrite + count.CacheWrite,
		Reasoning:  prev.Reasoning + count.Reasoning,
	}

	var steps []antigravityTranscriptStep
	if stepTranscriptOffset != nil && appDataDir != "" && sessionID != "" {
		scan, nextOffset := scanAntigravityTurnTranscript(appDataDir, sessionID, *stepTranscriptOffset)
		if nextOffset > *stepTranscriptOffset {
			*stepTranscriptOffset = nextOffset
		}
		steps = scan.Steps
	}

	t.mu.Lock()
	var observedUsed int64
	if t.promptUsedTokens != nil && *t.promptUsedTokens > 0 {
		observedUsed = *t.promptUsedTokens
	}
	contextSize := t.latestContextSize
	toolCalls := t.promptToolCalls
	firstItemAt := t.promptFirstItemAt
	t.mu.Unlock()

	now := time.Now()
	switch {
	case len(steps) > 1:
		// Multi-step turn with exact per-step PLANNER_RESPONSE records: keep
		// PromptResponse.usage in total for billing, and emit each individual
		// LLM request so LastUsage, RunTimeline, and system telemetry reflect
		// single-step context occupancy rather than the turn-cumulative sum.
		last[model] = steps[len(steps)-1].Usage
		prevObserved := firstItemAt
		for i, step := range steps {
			observedAt := now
			if i < len(steps)-1 && !step.CreatedAt.IsZero() && !step.CreatedAt.After(now) {
				observedAt = step.CreatedAt
				if !prevObserved.IsZero() && observedAt.Before(prevObserved) {
					observedAt = prevObserved
				}
			} else if !prevObserved.IsZero() && observedAt.Before(prevObserved) {
				observedAt = prevObserved
			}
			prevObserved = observedAt
			response := t.requests.respond(ModelResponse{Model: model, Usage: step.Usage}, observedAt)
			t.emit(Event{Kind: EventModelResponse, ObservedAt: observedAt, Response: &response})
		}
	case len(steps) == 1:
		stepCount := steps[0].Usage
		stepPrompt := tokenCountPrompt(stepCount)
		rpcPrompt := tokenCountPrompt(count)
		chosen := stepCount
		if rpcPrompt <= stepPrompt+max(stepPrompt/5, 2048) && !tokenCountExceedsContextWindow(count, contextSize) {
			// Single-step turn without subagent inflation: prefer ACP's count
			// so thoughtTokens and cachedWriteTokens are preserved.
			chosen = count
		}
		last[model] = chosen
		response := t.requests.respond(ModelResponse{Model: model, Usage: chosen}, now)
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	case acpPromptUsageMatchesSingleStep(count, observedUsed, toolCalls, contextSize):
		last[model] = count
		response := t.requests.respond(ModelResponse{Model: model, Usage: count}, now)
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	case observedUsed > 0 && !tokenCountExceedsContextWindow(TokenCount{Input: observedUsed}, contextSize):
		usedCount := TokenCount{Input: observedUsed}
		last[model] = usedCount
		response := t.requests.respond(ModelResponse{Model: model, Usage: usedCount}, now)
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	default:
		// Multi-step cumulative PromptResponse.usage without per-step transcript
		// data or a usable usage_update.used count: omit LastUsage so cumulative
		// turn tokens are never mistaken for current context window occupancy.
		delete(last, model)
		if !tokenCountExceedsContextWindow(count, contextSize) {
			response := t.requests.respond(ModelResponse{Model: model, Usage: count}, now)
			t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
		}
	}
	return result.StopReason, true, result.Usage.nonzero()
}
