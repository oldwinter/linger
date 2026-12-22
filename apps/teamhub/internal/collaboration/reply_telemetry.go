package collaboration

import (
	"context"
	"encoding/json"
	"math"
	"sort"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	replyTelemetryMinDeltaDecodeMs     = int64(50)
	replyTelemetryMinDeltaOutputTokens = int64(2)
	replyTelemetryMaxTokensPerSecond   = 1e7
	replyTelemetryMaxDurationMs        = int64(31_536_000_000)
)

type storedUsageUpdatedTokenCounts struct {
	Input      int64  `json:"input"`
	CacheRead  int64  `json:"cache_read"`
	CacheWrite int64  `json:"cache_write"`
	Output     int64  `json:"output"`
	Reasoning  *int64 `json:"reasoning,omitempty"`
}

type storedUsageUpdatedStep struct {
	Sequence             int32                         `json:"sequence"`
	Model                *string                       `json:"model,omitempty"`
	Granularity          string                        `json:"granularity"`
	StartedAtUnixMs      int64                         `json:"started_at_unix_ms"`
	FirstItemAtUnixMs    *int64                        `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs    int64                         `json:"responded_at_unix_ms"`
	Usage                storedUsageUpdatedTokenCounts `json:"usage"`
	KVHitRatio           *float64                      `json:"kv_hit_ratio,omitempty"`
	CumulativeKVHitRatio *float64                      `json:"cumulative_kv_hit_ratio,omitempty"`
	Engine               *string                       `json:"engine,omitempty"`
	PromptMs             *int64                        `json:"prompt_ms,omitempty"`
	DecodeMs             *int64                        `json:"decode_ms,omitempty"`
	TokensPerSecond      *float64                      `json:"tokens_per_second,omitempty"`
	TruncatedReason      *string                       `json:"truncated_reason,omitempty"`
}

type storedUsageUpdatedPayload struct {
	Type                  string                        `json:"type"`
	Model                 *string                       `json:"model,omitempty"`
	Granularity           *string                       `json:"granularity,omitempty"`
	StartedAtUnixMs       *int64                        `json:"started_at_unix_ms,omitempty"`
	FirstItemAtUnixMs     *int64                        `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs     *int64                        `json:"responded_at_unix_ms,omitempty"`
	LastUsage             storedUsageUpdatedTokenCounts `json:"last_usage"`
	LastUsageSource       *string                       `json:"last_usage_source,omitempty"`
	CumulativeUsage       storedUsageUpdatedTokenCounts `json:"cumulative_usage"`
	CumulativeUsageSource *string                       `json:"cumulative_usage_source,omitempty"`
	RequestCount          int32                         `json:"request_count"`
	ToolCount             int32                         `json:"tool_count"`
	KVHitRatio            *float64                      `json:"kv_hit_ratio,omitempty"`
	CumulativeKVHitRatio  *float64                      `json:"cumulative_kv_hit_ratio,omitempty"`
	Engine                *string                       `json:"engine,omitempty"`
	IsLocal               *bool                         `json:"is_local,omitempty"`
	PromptMs              *int64                        `json:"prompt_ms,omitempty"`
	DecodeMs              *int64                        `json:"decode_ms,omitempty"`
	TokensPerSecond       *float64                      `json:"tokens_per_second,omitempty"`
	TruncatedReason       *string                       `json:"truncated_reason,omitempty"`
	TruncatedMessageID    *string                       `json:"truncated_message_id,omitempty"`
	Final                 *bool                         `json:"final,omitempty"`
	Steps                 []storedUsageUpdatedStep      `json:"steps,omitempty"`
}

// hydrateReplyTelemetry projects Human-only inference telemetry onto each
// Agent Run's final non-continuing conversation reply.
func (s *Service) hydrateReplyTelemetry(ctx context.Context, roomID string, messageIDs []string) (map[string]httpapi.MessageReplyTelemetry, error) {
	result := make(map[string]httpapi.MessageReplyTelemetry)
	if len(messageIDs) == 0 {
		return result, nil
	}
	rows, err := s.queries.ListMessageReplyTelemetry(ctx, store.ListMessageReplyTelemetryParams{
		RoomID:     roomID,
		MessageIds: messageIDs,
	})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if telemetry := projectMessageReplyTelemetry(row); telemetry != nil {
			result[row.MessageID] = *telemetry
		}
	}
	return result, nil
}

func projectMessageReplyTelemetry(row store.ListMessageReplyTelemetryRow) *httpapi.MessageReplyTelemetry {
	runID := trimBounded(row.RunID, 256)
	runTerminal := row.RunStatus == "succeeded" || row.RunStatus == "failed" || row.RunStatus == "canceled"

	var payload storedUsageUpdatedPayload
	hasUsageEvent := len(row.UsageEventPayload) > 0 &&
		json.Unmarshal(row.UsageEventPayload, &payload) == nil &&
		payload.Type == "usage.updated"

	if hasUsageEvent {
		return projectReplyTelemetryFromUsageEvent(payload, runID, runTerminal, row)
	}
	return projectReplyTelemetryFromRunFallback(runID, runTerminal, row)
}

func projectReplyTelemetryFromUsageEvent(
	payload storedUsageUpdatedPayload,
	runID string,
	runTerminal bool,
	row store.ListMessageReplyTelemetryRow,
) *httpapi.MessageReplyTelemetry {
	hasCumulativeCounts := payload.CumulativeUsage.Input > 0 ||
		payload.CumulativeUsage.Output > 0 ||
		payload.CumulativeUsage.CacheRead > 0 ||
		payload.CumulativeUsage.CacheWrite > 0
	isLastContextUsed := payload.LastUsageSource != nil && *payload.LastUsageSource == "context_used"
	isLastNativeStep := payload.LastUsageSource != nil && *payload.LastUsageSource == "native_step"
	rawEngine := ""
	if payload.Engine != nil {
		rawEngine = trimBounded(*payload.Engine, 64)
	}
	isKnownNative := isLastNativeStep || isKnownNativeReplyTelemetryEngine(rawEngine)
	isUsedOnlyCounts := func(c storedUsageUpdatedTokenCounts) bool {
		return c.Input > 0 && c.Output <= 0 && c.CacheRead <= 0 && c.CacheWrite <= 0
	}
	hasSuspectUsedOnlyStep := false
	for _, step := range payload.Steps {
		if isUsedOnlyCounts(step.Usage) {
			hasSuspectUsedOnlyStep = true
			break
		}
	}

	// Separate explicit cumulative consumption provenance from last-step
	// occupancy (`last_usage_source`) and conservatively suppress ambiguous
	// legacy Agent Service payloads (which omit `cumulative_usage_source` and
	// previously wrote ACP context_used occupancy directly into `steps` and
	// `cumulative_usage`, producing false 8192 or 8342 totals — including when
	// step 1 was shifted out after 32 retained steps):
	// 1. Explicit `cumulative_usage_source == "usage"` (new Agent Service):
	//    trust `cumulative_usage` (preserving `usage-verified-step-1` 150/0,
	//    mixed real 150 + later context_used 8192, and 33+ truncated steps).
	// 2. Explicit `cumulative_usage_source == "context_used"`: suppress tokens.
	// 3. Legacy payload (`cumulative_usage_source == nil`): suppress tokens if
	//    it is pure context_used, has a used-only context_used last_usage, or
	//    is a non-native payload whose `steps` contain any suspect input-only
	//    occupancy reading OR were truncated (`request_count > len(steps)`).
	var isContextUsedOnly bool
	if payload.CumulativeUsageSource != nil {
		isContextUsedOnly = *payload.CumulativeUsageSource == "context_used"
	} else {
		isPureContextUsedNew := !hasCumulativeCounts && isLastContextUsed
		isLegacyPureContextUsed := isLastContextUsed &&
			payload.CumulativeUsage.Output <= 0 &&
			payload.CumulativeUsage.CacheRead <= 0 &&
			payload.CumulativeUsage.CacheWrite <= 0
		isLegacyLastUsedOnlyContext := isLastContextUsed && isUsedOnlyCounts(payload.LastUsage)
		isLegacyNonNativeWithSuspectStep := !isKnownNative && hasSuspectUsedOnlyStep
		isLegacyNonNativeTruncatedSteps := !isKnownNative &&
			((len(payload.Steps) > 0 && payload.RequestCount > int32(len(payload.Steps))) ||
				(len(payload.Steps) == 0 && payload.RequestCount > 1))
		isContextUsedOnly = isPureContextUsedNew ||
			isLegacyPureContextUsed ||
			isLegacyLastUsedOnlyContext ||
			isLegacyNonNativeWithSuspectStep ||
			isLegacyNonNativeTruncatedSteps
	}

	counts := payload.CumulativeUsage
	if !hasCumulativeCounts && !isContextUsedOnly {
		counts = payload.LastUsage
	}
	inputTokens := max(counts.Input, 0)
	outputTokens := max(counts.Output, 0)
	cacheReadTokens := max(counts.CacheRead, 0)
	cacheWriteTokens := max(counts.CacheWrite, 0)
	var reasoningTokens int64
	if counts.Reasoning != nil && *counts.Reasoning > 0 {
		reasoningTokens = *counts.Reasoning
	}
	var promptTotal, totalTokens int64
	if !isContextUsedOnly {
		promptTotal = saturatingAddInt64(saturatingAddInt64(inputTokens, cacheReadTokens), cacheWriteTokens)
		totalTokens = saturatingAddInt64(promptTotal, outputTokens)
	}

	model := ""
	if payload.Model != nil {
		model = trimBounded(*payload.Model, 200)
	}
	engine := ""
	if payload.Engine != nil {
		engine = trimBounded(*payload.Engine, 64)
	}
	if engine == "" {
		engine = inferReplyTelemetryEngine(model)
	}
	isLocal := resolveReplyTelemetryIsLocal(payload.IsLocal, engine, model)

	var durationMs *int64
	if payload.StartedAtUnixMs != nil && payload.RespondedAtUnixMs != nil &&
		*payload.StartedAtUnixMs >= 0 && *payload.RespondedAtUnixMs >= *payload.StartedAtUnixMs {
		d := *payload.RespondedAtUnixMs - *payload.StartedAtUnixMs
		if d <= replyTelemetryMaxDurationMs {
			durationMs = &d
		}
	} else if d, ok := runTimestampsDurationMs(row); ok {
		durationMs = &d
	}

	var ttftMs *int64
	if payload.StartedAtUnixMs != nil && payload.FirstItemAtUnixMs != nil &&
		*payload.StartedAtUnixMs >= 0 && *payload.FirstItemAtUnixMs >= *payload.StartedAtUnixMs {
		v := *payload.FirstItemAtUnixMs - *payload.StartedAtUnixMs
		if v <= replyTelemetryMaxDurationMs {
			ttftMs = &v
		}
	}

	var decodeMs *int64
	var tokensPerSecond *float64
	if !isContextUsedOnly {
		decodeMs, tokensPerSecond = resolveReplyTelemetrySpeed(payload, outputTokens)
	}

	var cacheHitRatio *float64
	if !isContextUsedOnly && promptTotal > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0) {
		if payload.CumulativeKVHitRatio != nil {
			if v, ok := sanitizeUnitRatio(*payload.CumulativeKVHitRatio); ok {
				cacheHitRatio = &v
			}
		}
		if cacheHitRatio == nil && payload.KVHitRatio != nil && payload.RequestCount <= 1 {
			if v, ok := sanitizeUnitRatio(*payload.KVHitRatio); ok {
				cacheHitRatio = &v
			}
		}
		if cacheHitRatio == nil {
			if v, ok := sanitizeUnitRatio(float64(cacheReadTokens) / float64(promptTotal)); ok {
				cacheHitRatio = &v
			}
		}
	} else if !isContextUsedOnly && promptTotal > 0 && payload.CumulativeKVHitRatio != nil && *payload.CumulativeKVHitRatio > 0 {
		if v, ok := sanitizeUnitRatio(*payload.CumulativeKVHitRatio); ok {
			cacheHitRatio = &v
		}
	}

	var truncatedReason *httpapi.MessageReplyTelemetryTruncatedReason
	if payload.TruncatedReason != nil && payload.TruncatedMessageID != nil &&
		strings.TrimSpace(*payload.TruncatedMessageID) == row.MessageID {
		if r, ok := toPublicTruncatedReason(*payload.TruncatedReason); ok {
			truncatedReason = &r
		}
	}

	stepCount := max(payload.RequestCount, 0)
	toolCount := max(payload.ToolCount, 0)

	if totalTokens == 0 && durationMs == nil && stepCount == 0 && toolCount == 0 && truncatedReason == nil {
		return nil
	}

	telemetry := &httpapi.MessageReplyTelemetry{}
	if model != "" {
		telemetry.Model = &model
	}
	if engine != "" {
		telemetry.Engine = &engine
	}
	if isLocal != nil {
		telemetry.IsLocal = isLocal
	}
	if payload.Granularity != nil {
		if g, ok := toPublicGranularity(*payload.Granularity); ok {
			telemetry.Granularity = &g
		}
	}
	if !isContextUsedOnly && (totalTokens > 0 || inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0) {
		telemetry.InputTokens = &inputTokens
		telemetry.OutputTokens = &outputTokens
		telemetry.TotalTokens = &totalTokens
		if cacheReadTokens > 0 {
			telemetry.CacheReadTokens = &cacheReadTokens
		}
		if cacheWriteTokens > 0 {
			telemetry.CacheWriteTokens = &cacheWriteTokens
		}
		if reasoningTokens > 0 {
			telemetry.ReasoningTokens = &reasoningTokens
		}
	}
	telemetry.CacheHitRatio = cacheHitRatio
	telemetry.DurationMs = durationMs
	telemetry.TtftMs = ttftMs
	telemetry.DecodeMs = decodeMs
	telemetry.TokensPerSecond = tokensPerSecond
	if stepCount > 0 {
		telemetry.StepCount = &stepCount
	}
	if toolCount > 0 {
		telemetry.ToolCount = &toolCount
	}
	telemetry.TruncatedReason = truncatedReason
	if runTerminal || (payload.Final != nil && *payload.Final) {
		finalVal := true
		telemetry.Final = &finalVal
	} else if payload.Final != nil {
		finalVal := false
		telemetry.Final = &finalVal
	}
	if runID != "" {
		telemetry.RunId = &runID
	}
	return telemetry
}

func projectReplyTelemetryFromRunFallback(
	runID string,
	runTerminal bool,
	row store.ListMessageReplyTelemetryRow,
) *httpapi.MessageReplyTelemetry {
	summary := summarizeRunUsageForReplyTelemetry(row.RunUsage)
	durationVal, hasDuration := runTimestampsDurationMs(row)
	if summary == nil && !hasDuration {
		return nil
	}

	model := ""
	provider := ""
	if summary != nil {
		model = trimBounded(summary.model, 200)
		provider = trimBounded(summary.provider, 64)
	}
	engine := inferReplyTelemetryEngine(model)
	if engine == "" && provider != "" {
		engine = provider
	}
	isLocal := resolveReplyTelemetryIsLocal(nil, engine, model)

	var (
		inputTokens      int64
		outputTokens     int64
		cacheReadTokens  int64
		cacheWriteTokens int64
		reasoningTokens  int64
		totalTokens      int64
		cacheHitRatio    *float64
	)
	if summary != nil {
		inputTokens = max(summary.input, 0)
		outputTokens = max(summary.output, 0)
		cacheReadTokens = max(summary.cacheRead, 0)
		cacheWriteTokens = max(summary.cacheWrite, 0)
		if summary.reasoning > 0 {
			reasoningTokens = summary.reasoning
		}
		promptTotal := saturatingAddInt64(saturatingAddInt64(inputTokens, cacheReadTokens), cacheWriteTokens)
		totalTokens = saturatingAddInt64(promptTotal, outputTokens)
		if promptTotal > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0) {
			if v, ok := sanitizeUnitRatio(float64(cacheReadTokens) / float64(promptTotal)); ok {
				cacheHitRatio = &v
			}
		}
	}

	if totalTokens == 0 && !hasDuration {
		return nil
	}

	telemetry := &httpapi.MessageReplyTelemetry{}
	if model != "" {
		telemetry.Model = &model
	}
	if engine != "" {
		telemetry.Engine = &engine
	}
	if isLocal != nil {
		telemetry.IsLocal = isLocal
	}
	if totalTokens > 0 {
		telemetry.InputTokens = &inputTokens
		telemetry.OutputTokens = &outputTokens
		telemetry.TotalTokens = &totalTokens
		if cacheReadTokens > 0 {
			telemetry.CacheReadTokens = &cacheReadTokens
		}
		if cacheWriteTokens > 0 {
			telemetry.CacheWriteTokens = &cacheWriteTokens
		}
		if reasoningTokens > 0 {
			telemetry.ReasoningTokens = &reasoningTokens
		}
	}
	telemetry.CacheHitRatio = cacheHitRatio
	if hasDuration {
		telemetry.DurationMs = &durationVal
	}
	if runTerminal {
		finalVal := true
		telemetry.Final = &finalVal
	}
	if runID != "" {
		telemetry.RunId = &runID
	}
	return telemetry
}

func resolveReplyTelemetrySpeed(payload storedUsageUpdatedPayload, cumulativeOutput int64) (*int64, *float64) {
	var explicitDecodeMs *int64
	if payload.DecodeMs != nil && *payload.DecodeMs > 0 && *payload.DecodeMs <= replyTelemetryMaxDurationMs {
		v := *payload.DecodeMs
		explicitDecodeMs = &v
	}
	var explicitTps *float64
	if payload.TokensPerSecond != nil {
		if v, ok := sanitizeReplyTelemetryTps(*payload.TokensPerSecond); ok {
			explicitTps = &v
		}
	}
	if explicitDecodeMs != nil || explicitTps != nil {
		if explicitTps == nil && explicitDecodeMs != nil && cumulativeOutput > 0 {
			if v, ok := sanitizeReplyTelemetryTps(float64(cumulativeOutput) / (float64(*explicitDecodeMs) / 1000.0)); ok {
				explicitTps = &v
			}
		}
		return explicitDecodeMs, explicitTps
	}

	// Backward-compatible honest derivation for historical usage.updated events
	// persisted before explicit decode_ms / tokens_per_second fields existed.
	if len(payload.Steps) > 0 {
		var observedDecodeMs int64
		var weightedDecodeMs float64
		var weightedOutput int64
		weightedSteps := 0
		var singleStepExplicitTps *float64
		for _, step := range payload.Steps {
			stepOutput := max(step.Usage.Output, 0)
			var stepExplicitTps *float64
			if step.TokensPerSecond != nil {
				if v, ok := sanitizeReplyTelemetryTps(*step.TokensPerSecond); ok {
					stepExplicitTps = &v
				}
			}
			if step.DecodeMs != nil && *step.DecodeMs > 0 && *step.DecodeMs <= replyTelemetryMaxDurationMs && stepOutput > 0 {
				observedDecodeMs = saturatingAddInt64(observedDecodeMs, *step.DecodeMs)
				weightedDecodeMs += float64(*step.DecodeMs)
				weightedOutput = saturatingAddInt64(weightedOutput, stepOutput)
				weightedSteps++
				if weightedSteps == 1 {
					singleStepExplicitTps = stepExplicitTps
				} else {
					singleStepExplicitTps = nil
				}
				continue
			}
			if stepExplicitTps != nil && stepOutput > 0 {
				inferredMs := (float64(stepOutput) / *stepExplicitTps) * 1000.0
				if !math.IsNaN(inferredMs) && !math.IsInf(inferredMs, 0) && inferredMs > 0 && inferredMs <= float64(replyTelemetryMaxDurationMs) {
					weightedDecodeMs += inferredMs
					weightedOutput = saturatingAddInt64(weightedOutput, stepOutput)
					weightedSteps++
					if weightedSteps == 1 {
						singleStepExplicitTps = stepExplicitTps
					} else {
						singleStepExplicitTps = nil
					}
					continue
				}
			}
			// Never derive client delta speed when a single-request turn ran tools
			// inside the same response window (e.g. legacy ACP turn-end usage).
			if payload.RequestCount <= 1 && payload.ToolCount > 0 {
				continue
			}
			if step.Granularity == "delta" &&
				step.FirstItemAtUnixMs != nil &&
				step.RespondedAtUnixMs >= *step.FirstItemAtUnixMs {
				deltaMs := step.RespondedAtUnixMs - *step.FirstItemAtUnixMs
				if deltaMs >= replyTelemetryMinDeltaDecodeMs && deltaMs <= replyTelemetryMaxDurationMs &&
					stepOutput >= replyTelemetryMinDeltaOutputTokens {
					observedDecodeMs = saturatingAddInt64(observedDecodeMs, deltaMs)
					weightedDecodeMs += float64(deltaMs)
					weightedOutput = saturatingAddInt64(weightedOutput, stepOutput)
					weightedSteps++
					singleStepExplicitTps = nil
				}
			}
		}
		if weightedDecodeMs > 0 && weightedOutput > 0 {
			var decodePtr *int64
			if observedDecodeMs > 0 {
				d := observedDecodeMs
				decodePtr = &d
			}
			rawTps := float64(weightedOutput) / (weightedDecodeMs / 1000.0)
			if singleStepExplicitTps != nil {
				rawTps = *singleStepExplicitTps
			}
			if tps, ok := sanitizeReplyTelemetryTps(rawTps); ok {
				return decodePtr, &tps
			}
		}
		return nil, nil
	}

	if payload.Granularity != nil &&
		*payload.Granularity == "delta" &&
		payload.RequestCount <= 1 &&
		payload.ToolCount == 0 &&
		payload.FirstItemAtUnixMs != nil &&
		payload.RespondedAtUnixMs != nil &&
		*payload.RespondedAtUnixMs >= *payload.FirstItemAtUnixMs {
		deltaMs := *payload.RespondedAtUnixMs - *payload.FirstItemAtUnixMs
		if deltaMs >= replyTelemetryMinDeltaDecodeMs && deltaMs <= replyTelemetryMaxDurationMs &&
			cumulativeOutput >= replyTelemetryMinDeltaOutputTokens {
			if tps, ok := sanitizeReplyTelemetryTps(float64(cumulativeOutput) / (float64(deltaMs) / 1000.0)); ok {
				return &deltaMs, &tps
			}
		}
	}
	return nil, nil
}

func runTimestampsDurationMs(row store.ListMessageReplyTelemetryRow) (int64, bool) {
	if !row.RunStartedAt.Valid || !row.RunFinishedAt.Valid {
		return 0, false
	}
	diff := row.RunFinishedAt.Time.Sub(row.RunStartedAt.Time).Milliseconds()
	if diff < 0 || diff > replyTelemetryMaxDurationMs {
		return 0, false
	}
	return diff, true
}

func isKnownNativeReplyTelemetryEngine(engine string) bool {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "llama.cpp", "polystrata", "omlx", "mlx", "pi", "claude", "codex", "anthropic", "openai", "byok":
		return true
	default:
		return false
	}
}

type replyTelemetryRunUsageSummary struct {
	input      int64
	cacheRead  int64
	cacheWrite int64
	output     int64
	reasoning  int64
	model      string
	provider   string
}

// isKnownNativeFallbackProvider reports whether a persisted RunUsage entry's
// structured `provider` field identifies a non-ACP native provider that never
// stores context_used window occupancy as input-only usage. Model-name prefixes
// are intentionally NOT exempted because ACP runtimes (e.g. opencode / unknown)
// can route to local omlx/qwen3 models.
func isKnownNativeFallbackProvider(provider string) bool {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "openai", "anthropic", "pi", "llama.cpp", "polystrata", "omlx", "mlx":
		return true
	default:
		return false
	}
}

// summarizeRunUsageForReplyTelemetry aggregates historical agent_local_runs.usage
// JSONB per operation, conservatively excluding ambiguous ACP pure-occupancy
// entries (input > 0 with zero output/cache on ACP or unknown providers) so the
// no-usage.updated fallback never projects window occupancy as 8192 or sums it
// across operations into 8342.
func summarizeRunUsageForReplyTelemetry(raw []byte) *replyTelemetryRunUsageSummary {
	if len(raw) == 0 {
		return nil
	}
	var byOp map[string][]agentruntimestate.RunUsage
	if json.Unmarshal(raw, &byOp) != nil || len(byOp) == 0 {
		return nil
	}
	opIDs := make([]string, 0, len(byOp))
	for opID := range byOp {
		opIDs = append(opIDs, opID)
	}
	sort.Strings(opIDs)

	var (
		out   replyTelemetryRunUsageSummary
		found bool
	)
	for _, opID := range opIDs {
		for _, entry := range byOp[opID] {
			found = true
			if trimmed := strings.TrimSpace(entry.Model); trimmed != "" {
				out.model = trimmed
			}
			if trimmed := strings.TrimSpace(entry.Provider); trimmed != "" {
				out.provider = trimmed
			}
			inTok := max(entry.Input, 0)
			cacheRead := max(entry.CacheRead, 0)
			cacheWrite := max(entry.CacheWrite, 0)
			outTok := max(entry.Output, 0)
			isUsedOnly := inTok > 0 && outTok == 0 && cacheRead == 0 && cacheWrite == 0
			if isUsedOnly && !isKnownNativeFallbackProvider(entry.Provider) {
				continue
			}
			out.input = saturatingAddInt64(out.input, inTok)
			out.cacheRead = saturatingAddInt64(out.cacheRead, cacheRead)
			out.cacheWrite = saturatingAddInt64(out.cacheWrite, cacheWrite)
			out.output = saturatingAddInt64(out.output, outTok)
			if entry.Reasoning != nil && *entry.Reasoning > 0 {
				out.reasoning = saturatingAddInt64(out.reasoning, *entry.Reasoning)
			}
		}
	}
	if !found {
		return nil
	}
	return &out
}

func inferReplyTelemetryEngine(model string) string {
	lowerModel := strings.ToLower(strings.TrimSpace(model))
	switch {
	case strings.HasPrefix(lowerModel, "localmodels-lib-omlx-") || strings.HasPrefix(lowerModel, "omlx/"):
		return "omlx"
	case strings.HasPrefix(lowerModel, "localmodels-lib-mlx-") || strings.HasPrefix(lowerModel, "mlx/"):
		return "mlx"
	case strings.HasPrefix(lowerModel, "localmodels-lib-") ||
		strings.HasPrefix(lowerModel, "localmodels-library/") ||
		lowerModel == "localmodels/localmodels-agent" ||
		lowerModel == "pi-default":
		return "llama.cpp"
	case strings.HasPrefix(lowerModel, "localmodels-byok"):
		return "byok"
	default:
		return ""
	}
}

func resolveReplyTelemetryIsLocal(explicit *bool, engine, model string) *bool {
	if explicit != nil {
		v := *explicit
		return &v
	}
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "llama.cpp", "polystrata", "omlx", "mlx":
		v := true
		return &v
	}
	lowerModel := strings.ToLower(strings.TrimSpace(model))
	if lowerModel == "pi-default" ||
		lowerModel == "localmodels/localmodels-agent" ||
		strings.HasPrefix(lowerModel, "localmodels-lib-") ||
		strings.HasPrefix(lowerModel, "localmodels-library/") ||
		strings.HasPrefix(lowerModel, "omlx/") ||
		strings.HasPrefix(lowerModel, "mlx/") {
		v := true
		return &v
	}
	if engine != "" {
		v := false
		return &v
	}
	return nil
}

func toPublicTruncatedReason(raw string) (httpapi.MessageReplyTelemetryTruncatedReason, bool) {
	switch raw {
	case "max_tokens":
		return httpapi.MessageReplyTelemetryTruncatedReasonMaxTokens, true
	default:
		return "", false
	}
}

func toPublicGranularity(raw string) (httpapi.MessageReplyTelemetryGranularity, bool) {
	switch raw {
	case "delta":
		return httpapi.Delta, true
	case "block":
		return httpapi.Block, true
	case "item":
		return httpapi.Item, true
	default:
		return "", false
	}
}

func trimBounded(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes])
	}
	return trimmed
}

func sanitizeUnitRatio(v float64) (float64, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1 {
		return 0, false
	}
	rounded := math.Round(v*1e6) / 1e6
	if math.IsNaN(rounded) || math.IsInf(rounded, 0) {
		return 0, false
	}
	if rounded < 0 {
		return 0, true
	}
	if rounded > 1 {
		return 1, true
	}
	return rounded, true
}

func sanitizeReplyTelemetryTps(v float64) (float64, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 || v > replyTelemetryMaxTokensPerSecond {
		return 0, false
	}
	rounded := math.Round(v*100) / 100
	if math.IsNaN(rounded) || math.IsInf(rounded, 0) || rounded <= 0 || rounded > replyTelemetryMaxTokensPerSecond {
		return 0, false
	}
	return rounded, true
}

func saturatingAddInt64(a, b int64) int64 {
	if a <= 0 {
		return max(b, 0)
	}
	if b <= 0 {
		return a
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}
