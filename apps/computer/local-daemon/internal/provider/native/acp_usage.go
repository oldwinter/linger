package native

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

func antigravityTranscriptStepMessageID(stepNum int) string {
	if stepNum <= 0 {
		stepNum = 1
	}
	return "transcript-step-" + strconv.Itoa(stepNum)
}

func tokenCountPrompt(c TokenCount) int64 {
	return max(c.Input, 0) + max(c.CacheRead, 0) + max(c.CacheWrite, 0)
}

// dshConfigOptionsCurrentModel extracts the active canonical "provider/model"
// strictly from a single ACP frame's configOptions (never falling back to an
// earlier frame's models.currentModelId). Returns "" when missing, empty, or
// undecodable.
func dshConfigOptionsCurrentModel(options []acpConfigOption) string {
	for _, option := range options {
		if option.ID == "model" || option.Category == "model" {
			if canonical, _, _, ok := DecodeDSHModelOptionValue(option.CurrentValue); ok {
				return canonical
			}
			return ""
		}
	}
	return ""
}

func byorSessionCurrentModelForKind(kind string, session acpSession) string {
	if kind == "dsh" {
		// DeepSeek Harness active model evidence MUST come strictly from the
		// latest frame's configOptions so an earlier session.Models.CurrentModelID
		// can never shadow a cloud rewrite or missing model option.
		return dshConfigOptionsCurrentModel(session.ConfigOptions)
	}
	if session.Models != nil {
		if id := strings.TrimSpace(session.Models.CurrentModelID); id != "" {
			return id
		}
	}
	for _, option := range session.ConfigOptions {
		if option.ID == "model" || option.Category == "model" {
			if id := strings.TrimSpace(option.CurrentValue); id != "" {
				return id
			}
		}
	}
	return ""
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

func isAntigravityDefaultModelAlias(model string) bool {
	trimmed := strings.TrimSpace(model)
	return trimmed == "" || strings.EqualFold(trimmed, "default") || strings.EqualFold(trimmed, antigravityDefaultModel)
}

func normalizeAntigravityTranscriptModel(model string) string {
	normalized := strings.ToLower(strings.TrimSpace(model))
	if normalized == "" {
		return ""
	}
	if idx := strings.LastIndex(normalized, "/"); idx >= 0 && idx+1 < len(normalized) {
		normalized = normalized[idx+1:]
	}
	normalized = strings.ReplaceAll(normalized, "_", "-")
	normalized = strings.TrimPrefix(normalized, "model-")
	return strings.TrimSpace(normalized)
}

func (t *antigravityTurn) resolveTranscriptPrimaryModel(model string) string {
	if !isAntigravityDefaultModelAlias(model) {
		return strings.TrimSpace(model)
	}
	if t != nil && t.proc != nil {
		t.proc.mu.Lock()
		applied := strings.TrimSpace(t.proc.appliedModel)
		fallback := strings.TrimSpace(t.proc.defaultModel)
		t.proc.mu.Unlock()
		if !isAntigravityDefaultModelAlias(applied) {
			return applied
		}
		if !isAntigravityDefaultModelAlias(fallback) {
			return fallback
		}
	}
	return ""
}

func filterAntigravityPrimarySteps(
	steps []antigravityTranscriptStep,
	lastCheckpointStepIndex int,
	primaryModel string,
) (allPrimary, postCompactionPrimary []antigravityTranscriptStep) {
	if len(steps) == 0 {
		return nil, nil
	}
	normalizedPrimary := normalizeAntigravityTranscriptModel(primaryModel)
	if normalizedPrimary == "" {
		// When the primary model ID is unknown (e.g. antigravity-default without
		// a resolved session model), only trust transcript steps if they do not
		// mix multiple distinct non-empty model IDs.
		var seenModel string
		for _, step := range steps {
			m := normalizeAntigravityTranscriptModel(step.Model)
			if m == "" {
				continue
			}
			if seenModel == "" {
				seenModel = m
			} else if seenModel != m {
				return nil, nil
			}
		}
	}
	for i, step := range steps {
		stepNorm := normalizeAntigravityTranscriptModel(step.Model)
		if normalizedPrimary != "" && stepNorm != "" && stepNorm != normalizedPrimary {
			continue
		}
		allPrimary = append(allPrimary, step)
		if i >= lastCheckpointStepIndex {
			postCompactionPrimary = append(postCompactionPrimary, step)
		}
	}
	return allPrimary, postCompactionPrimary
}

// recordSupersededPromptBillingUsage records cumulative billing totals from a
// superseded prompt generation without mutating active generation occupancy,
// transcript cursor, or request clock state.
func recordSupersededPromptBillingUsage(model string, raw json.RawMessage, total map[string]TokenCount) (bool, bool) {
	var result struct {
		Usage *antigravityTokens `json:"usage"`
	}
	_ = json.Unmarshal(raw, &result)
	if result.Usage == nil || !result.Usage.nonzero() {
		return false, false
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
	return true, true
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
	if result.Usage == nil || !result.Usage.nonzero() {
		if stepTranscriptOffset != nil && *stepTranscriptOffset >= 0 && appDataDir != "" && sessionID != "" {
			_, nextOffset := scanAntigravityTurnTranscript(appDataDir, sessionID, *stepTranscriptOffset)
			*stepTranscriptOffset = nextOffset
		}
		delete(last, model)
		if result.StopReason == "max_tokens" {
			t.mu.Lock()
			canPreserve := t.canPreserveMaxTokensLocked()
			toolCalls := t.promptToolCalls
			t.mu.Unlock()
			if canPreserve {
				now := time.Now()
				response := t.requests.respond(ModelResponse{Model: model, Engine: "antigravity", TruncatedReason: TruncatedReasonMaxTokens}, now)
				if toolCalls > 0 {
					response.Granularity = GranularityItem
				}
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
			}
		}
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

	var scan antigravityTurnTranscriptScan
	if stepTranscriptOffset != nil && *stepTranscriptOffset >= 0 && appDataDir != "" && sessionID != "" {
		var nextOffset int64
		scan, nextOffset = scanAntigravityTurnTranscript(appDataDir, sessionID, *stepTranscriptOffset)
		*stepTranscriptOffset = nextOffset
	}
	primaryModel := t.resolveTranscriptPrimaryModel(model)
	allPrimarySteps, postCompactionPrimarySteps := filterAntigravityPrimarySteps(
		scan.Steps,
		scan.LastCheckpointStepIndex,
		primaryModel,
	)

	t.mu.Lock()
	var observedUsed int64
	if t.promptUsedTokens != nil && *t.promptUsedTokens > 0 {
		observedUsed = *t.promptUsedTokens
	}
	observedUsedAt := t.promptUsedObservedAt
	contextSize := t.latestContextSize
	toolCalls := t.promptToolCalls
	firstItemAt := t.promptFirstItemAt
	canPreserveMaxTokens := t.canPreserveMaxTokensLocked()
	t.mu.Unlock()
	truncatedReason := ""
	if result.StopReason == "max_tokens" && canPreserveMaxTokens {
		truncatedReason = TruncatedReasonMaxTokens
	}

	if scan.Checkpoints > 0 && !scan.LastCheckpointAt.IsZero() && !observedUsedAt.IsZero() &&
		scan.LastCheckpointAt.Sub(observedUsedAt) > time.Second {
		observedUsed = 0
	}

	emitSteps := allPrimarySteps
	if scan.Checkpoints > 0 && len(postCompactionPrimarySteps) == 0 {
		// Compaction occurred in this turn and no complete post-compaction
		// primary-model step was recorded yet; never fall back to pre-compaction steps.
		emitSteps = nil
	}

	now := time.Now()
	switch {
	case len(emitSteps) > 1:
		// Multi-step turn with exact per-step PLANNER_RESPONSE records: keep
		// PromptResponse.usage in total for billing, and emit each individual
		// LLM request so LastUsage, RunTimeline, and system telemetry reflect
		// single-step context occupancy rather than the turn-cumulative sum.
		finalStep := emitSteps[len(emitSteps)-1]
		if scan.Checkpoints > 0 && len(postCompactionPrimarySteps) > 0 {
			finalStep = postCompactionPrimarySteps[len(postCompactionPrimarySteps)-1]
		}
		last[model] = finalStep.Usage
		prevObserved := firstItemAt
		for i, step := range emitSteps {
			observedAt := now
			if i < len(emitSteps)-1 && !step.CreatedAt.IsZero() && !step.CreatedAt.After(now) {
				observedAt = step.CreatedAt
				if !prevObserved.IsZero() && observedAt.Before(prevObserved) {
					observedAt = prevObserved
				}
			} else if !prevObserved.IsZero() && observedAt.Before(prevObserved) {
				observedAt = prevObserved
			}
			prevObserved = observedAt
			stepTruncated := ""
			if i == len(emitSteps)-1 {
				stepTruncated = truncatedReason
			}
			response := t.requests.respond(ModelResponse{
				Model:           model,
				MessageID:       antigravityTranscriptStepMessageID(i + 1),
				Usage:           step.Usage,
				Engine:          "antigravity",
				TruncatedReason: stepTruncated,
			}, observedAt)
			t.emit(Event{Kind: EventModelResponse, ObservedAt: observedAt, Response: &response})
		}
	case len(emitSteps) == 1:
		stepCount := emitSteps[0].Usage
		stepPrompt := tokenCountPrompt(stepCount)
		rpcPrompt := tokenCountPrompt(count)
		chosen := stepCount
		// Only prefer PromptResponse.usage (to preserve thoughtTokens and
		// cachedWriteTokens) when no foreign/auxiliary or pre-compaction steps
		// were filtered out, no tools ran, and rpcPrompt stays within tolerance.
		if scan.Checkpoints == 0 &&
			len(scan.Steps) == 1 &&
			toolCalls == 0 &&
			rpcPrompt <= stepPrompt+max(stepPrompt/5, 2048) &&
			!tokenCountExceedsContextWindow(count, contextSize) {
			chosen = count
		}
		last[model] = chosen
		response := t.requests.respond(ModelResponse{
			Model:           model,
			MessageID:       antigravityTranscriptStepMessageID(1),
			Usage:           chosen,
			Engine:          "antigravity",
			TruncatedReason: truncatedReason,
		}, now)
		if toolCalls > 0 {
			response.Granularity = GranularityItem
		}
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	case len(scan.Steps) == 0 && scan.Checkpoints == 0 && acpPromptUsageMatchesSingleStep(count, observedUsed, toolCalls, contextSize):
		last[model] = count
		msgID := "usage-step-1"
		if observedUsed > 0 {
			msgID = "usage-verified-step-1"
		}
		response := t.requests.respond(ModelResponse{Model: model, MessageID: msgID, Usage: count, Engine: "antigravity", TruncatedReason: truncatedReason}, now)
		if toolCalls > 0 {
			response.Granularity = GranularityItem
		}
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	case observedUsed > 0 && !tokenCountExceedsContextWindow(TokenCount{Input: observedUsed}, contextSize):
		usedCount := TokenCount{Input: observedUsed}
		last[model] = usedCount
		response := t.requests.respond(ModelResponse{Model: model, MessageID: "context-used-step-1", Usage: usedCount, Engine: "antigravity", TruncatedReason: truncatedReason}, now)
		response.Granularity = GranularityItem
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
	default:
		// Multi-step cumulative PromptResponse.usage (or post-compaction turn)
		// without per-step transcript data or a usable usage_update.used count:
		// keep count in Outcome.Usage for totals only, omit LastUsage, and never
		// emit a cumulative EventModelResponse.
		delete(last, model)
		if truncatedReason != "" {
			response := t.requests.respond(ModelResponse{Model: model, Engine: "antigravity", TruncatedReason: truncatedReason}, now)
			if toolCalls > 0 {
				response.Granularity = GranularityItem
			}
			t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &response})
		}
	}
	return result.StopReason, true, result.Usage.nonzero()
}

func (t *antigravityTurn) canPreserveMaxTokensLocked() bool {
	if len(t.tools) > 0 {
		return false
	}
	text := t.postToolOutput.String()
	return piHasVisibleText(text) && !piTextHasUnsafeTruncatedControl(text)
}
