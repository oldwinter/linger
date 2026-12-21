package collaboration

import (
	"context"
	"encoding/json"
	"math"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	replyTelemetryMinDeltaDecodeMs     = int64(50)
	replyTelemetryMinDeltaOutputTokens = int64(2)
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
}

type storedUsageUpdatedPayload struct {
	Type                 string                        `json:"type"`
	Model                *string                       `json:"model,omitempty"`
	Granularity          *string                       `json:"granularity,omitempty"`
	StartedAtUnixMs      *int64                        `json:"started_at_unix_ms,omitempty"`
	FirstItemAtUnixMs    *int64                        `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs    *int64                        `json:"responded_at_unix_ms,omitempty"`
	LastUsage            storedUsageUpdatedTokenCounts `json:"last_usage"`
	CumulativeUsage      storedUsageUpdatedTokenCounts `json:"cumulative_usage"`
	RequestCount         int32                         `json:"request_count"`
	ToolCount            int32                         `json:"tool_count"`
	KVHitRatio           *float64                      `json:"kv_hit_ratio,omitempty"`
	CumulativeKVHitRatio *float64                      `json:"cumulative_kv_hit_ratio,omitempty"`
	Engine               *string                       `json:"engine,omitempty"`
	IsLocal              *bool                         `json:"is_local,omitempty"`
	PromptMs             *int64                        `json:"prompt_ms,omitempty"`
	DecodeMs             *int64                        `json:"decode_ms,omitempty"`
	TokensPerSecond      *float64                      `json:"tokens_per_second,omitempty"`
	Final                *bool                         `json:"final,omitempty"`
	Steps                []storedUsageUpdatedStep      `json:"steps,omitempty"`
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
	runtimeType := trimBounded(row.RuntimeType, 32)
	fallbackModel := trimBounded(row.RuntimeModel, 200)
	runID := trimBounded(row.RunID, 256)
	runTerminal := row.RunStatus == "succeeded" || row.RunStatus == "failed" || row.RunStatus == "canceled"

	var payload storedUsageUpdatedPayload
	hasUsageEvent := len(row.UsageEventPayload) > 0 &&
		json.Unmarshal(row.UsageEventPayload, &payload) == nil &&
		payload.Type == "usage.updated"

	if hasUsageEvent {
		return projectReplyTelemetryFromUsageEvent(payload, runtimeType, fallbackModel, runID, runTerminal, row)
	}
	return projectReplyTelemetryFromRunFallback(runtimeType, fallbackModel, runID, runTerminal, row)
}

func projectReplyTelemetryFromUsageEvent(
	payload storedUsageUpdatedPayload,
	runtimeType, fallbackModel, runID string,
	runTerminal bool,
	row store.ListMessageReplyTelemetryRow,
) *httpapi.MessageReplyTelemetry {
	counts := payload.CumulativeUsage
	if counts.Input <= 0 && counts.Output <= 0 && counts.CacheRead <= 0 && counts.CacheWrite <= 0 {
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
	promptTotal := saturatingAddInt64(saturatingAddInt64(inputTokens, cacheReadTokens), cacheWriteTokens)
	totalTokens := saturatingAddInt64(promptTotal, outputTokens)

	model := fallbackModel
	if payload.Model != nil {
		if trimmed := trimBounded(*payload.Model, 200); trimmed != "" {
			model = trimmed
		}
	}
	engine := ""
	if payload.Engine != nil {
		engine = trimBounded(*payload.Engine, 64)
	}
	if engine == "" {
		engine = inferReplyTelemetryEngine(runtimeType, model)
	}
	isLocal := resolveReplyTelemetryIsLocal(payload.IsLocal, engine, runtimeType, model)

	var durationMs *int64
	if payload.StartedAtUnixMs != nil && payload.RespondedAtUnixMs != nil &&
		*payload.StartedAtUnixMs >= 0 && *payload.RespondedAtUnixMs >= *payload.StartedAtUnixMs {
		d := *payload.RespondedAtUnixMs - *payload.StartedAtUnixMs
		durationMs = &d
	} else if d, ok := runTimestampsDurationMs(row); ok {
		durationMs = &d
	}

	var ttftMs *int64
	if payload.StartedAtUnixMs != nil && payload.FirstItemAtUnixMs != nil &&
		*payload.StartedAtUnixMs >= 0 && *payload.FirstItemAtUnixMs >= *payload.StartedAtUnixMs {
		v := *payload.FirstItemAtUnixMs - *payload.StartedAtUnixMs
		ttftMs = &v
	}

	decodeMs, tokensPerSecond := resolveReplyTelemetrySpeed(payload, outputTokens)

	var cacheHitRatio *float64
	if promptTotal > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0) {
		if payload.CumulativeKVHitRatio != nil && isValidUnitRatio(*payload.CumulativeKVHitRatio) {
			v := roundUnitRatio(*payload.CumulativeKVHitRatio)
			cacheHitRatio = &v
		} else if payload.KVHitRatio != nil && isValidUnitRatio(*payload.KVHitRatio) && payload.RequestCount <= 1 {
			v := roundUnitRatio(*payload.KVHitRatio)
			cacheHitRatio = &v
		} else {
			v := roundUnitRatio(float64(cacheReadTokens) / float64(promptTotal))
			cacheHitRatio = &v
		}
	} else if promptTotal > 0 && payload.CumulativeKVHitRatio != nil && isValidUnitRatio(*payload.CumulativeKVHitRatio) && *payload.CumulativeKVHitRatio > 0 {
		v := roundUnitRatio(*payload.CumulativeKVHitRatio)
		cacheHitRatio = &v
	}

	stepCount := max(payload.RequestCount, 0)
	toolCount := max(payload.ToolCount, 0)

	if totalTokens == 0 && durationMs == nil && stepCount == 0 && toolCount == 0 {
		return nil
	}

	telemetry := &httpapi.MessageReplyTelemetry{}
	if model != "" {
		telemetry.Model = &model
	}
	if engine != "" {
		telemetry.Engine = &engine
	}
	if runtimeType != "" {
		telemetry.RuntimeType = &runtimeType
	}
	if isLocal != nil {
		telemetry.IsLocal = isLocal
	}
	if payload.Granularity != nil {
		if g, ok := toPublicGranularity(*payload.Granularity); ok {
			telemetry.Granularity = &g
		}
	}
	if totalTokens > 0 || inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0 {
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
	if payload.Final != nil {
		finalVal := *payload.Final
		telemetry.Final = &finalVal
	} else if runTerminal {
		finalVal := true
		telemetry.Final = &finalVal
	}
	if runID != "" {
		telemetry.RunId = &runID
	}
	return telemetry
}

func projectReplyTelemetryFromRunFallback(
	runtimeType, fallbackModel, runID string,
	runTerminal bool,
	row store.ListMessageReplyTelemetryRow,
) *httpapi.MessageReplyTelemetry {
	summary := agentruntimestate.SummarizeRunUsageJSON(row.RunUsage)
	durationVal, hasDuration := runTimestampsDurationMs(row)
	if summary == nil && !hasDuration {
		return nil
	}

	model := fallbackModel
	provider := ""
	if summary != nil {
		if summary.Model != nil {
			if trimmed := trimBounded(*summary.Model, 200); trimmed != "" {
				model = trimmed
			}
		}
		if summary.Provider != nil {
			provider = trimBounded(*summary.Provider, 64)
		}
	}
	engine := inferReplyTelemetryEngine(runtimeType, model)
	if engine == "" && provider != "" {
		engine = provider
	}
	isLocal := resolveReplyTelemetryIsLocal(nil, engine, runtimeType, model)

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
		inputTokens = max(summary.Input, 0)
		outputTokens = max(summary.Output, 0)
		cacheReadTokens = max(summary.CacheRead, 0)
		cacheWriteTokens = max(summary.CacheWrite, 0)
		if summary.Reasoning != nil && *summary.Reasoning > 0 {
			reasoningTokens = *summary.Reasoning
		}
		promptTotal := saturatingAddInt64(saturatingAddInt64(inputTokens, cacheReadTokens), cacheWriteTokens)
		totalTokens = saturatingAddInt64(promptTotal, outputTokens)
		if promptTotal > 0 && (cacheReadTokens > 0 || cacheWriteTokens > 0) {
			v := roundUnitRatio(float64(cacheReadTokens) / float64(promptTotal))
			cacheHitRatio = &v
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
	if runtimeType != "" {
		telemetry.RuntimeType = &runtimeType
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
	if payload.DecodeMs != nil && *payload.DecodeMs > 0 {
		v := *payload.DecodeMs
		explicitDecodeMs = &v
	}
	var explicitTps *float64
	if payload.TokensPerSecond != nil && isValidPositiveFloat(*payload.TokensPerSecond) {
		v := roundTps(*payload.TokensPerSecond)
		explicitTps = &v
	}
	if explicitDecodeMs != nil || explicitTps != nil {
		if explicitTps == nil && explicitDecodeMs != nil && cumulativeOutput > 0 {
			v := roundTps(float64(cumulativeOutput) / (float64(*explicitDecodeMs) / 1000.0))
			explicitTps = &v
		}
		return explicitDecodeMs, explicitTps
	}

	// Backward-compatible honest derivation for historical usage.updated events
	// persisted before explicit decode_ms / tokens_per_second fields existed.
	if len(payload.Steps) > 0 {
		var weightedDecodeMs int64
		var weightedOutput int64
		for _, step := range payload.Steps {
			stepOutput := max(step.Usage.Output, 0)
			if step.DecodeMs != nil && *step.DecodeMs > 0 && stepOutput > 0 {
				weightedDecodeMs = saturatingAddInt64(weightedDecodeMs, *step.DecodeMs)
				weightedOutput = saturatingAddInt64(weightedOutput, stepOutput)
				continue
			}
			if step.Granularity == "delta" &&
				step.FirstItemAtUnixMs != nil &&
				step.RespondedAtUnixMs >= *step.FirstItemAtUnixMs &&
				step.RespondedAtUnixMs-*step.FirstItemAtUnixMs >= replyTelemetryMinDeltaDecodeMs &&
				stepOutput >= replyTelemetryMinDeltaOutputTokens {
				weightedDecodeMs = saturatingAddInt64(weightedDecodeMs, step.RespondedAtUnixMs-*step.FirstItemAtUnixMs)
				weightedOutput = saturatingAddInt64(weightedOutput, stepOutput)
			}
		}
		if weightedDecodeMs > 0 && weightedOutput > 0 {
			tps := roundTps(float64(weightedOutput) / (float64(weightedDecodeMs) / 1000.0))
			return &weightedDecodeMs, &tps
		}
		return nil, nil
	}

	if payload.Granularity != nil &&
		*payload.Granularity == "delta" &&
		payload.RequestCount <= 1 &&
		payload.FirstItemAtUnixMs != nil &&
		payload.RespondedAtUnixMs != nil &&
		*payload.RespondedAtUnixMs >= *payload.FirstItemAtUnixMs {
		deltaMs := *payload.RespondedAtUnixMs - *payload.FirstItemAtUnixMs
		if deltaMs >= replyTelemetryMinDeltaDecodeMs && cumulativeOutput >= replyTelemetryMinDeltaOutputTokens {
			tps := roundTps(float64(cumulativeOutput) / (float64(deltaMs) / 1000.0))
			return &deltaMs, &tps
		}
	}
	return nil, nil
}

func runTimestampsDurationMs(row store.ListMessageReplyTelemetryRow) (int64, bool) {
	if !row.RunStartedAt.Valid || !row.RunFinishedAt.Valid {
		return 0, false
	}
	diff := row.RunFinishedAt.Time.Sub(row.RunStartedAt.Time).Milliseconds()
	if diff < 0 {
		return 0, false
	}
	return diff, true
}

func inferReplyTelemetryEngine(runtimeType, model string) string {
	lowerModel := strings.ToLower(strings.TrimSpace(model))
	lowerRuntime := strings.ToLower(strings.TrimSpace(runtimeType))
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
	case lowerRuntime == "claude" || lowerRuntime == "codex" || lowerRuntime == "antigravity" ||
		lowerRuntime == "gemini" || lowerRuntime == "cursor" || lowerRuntime == "opencode" || lowerRuntime == "hermes":
		return lowerRuntime
	default:
		return ""
	}
}

func resolveReplyTelemetryIsLocal(explicit *bool, engine, runtimeType, model string) *bool {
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
	if engine != "" || runtimeType != "" {
		v := false
		return &v
	}
	return nil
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

func isValidUnitRatio(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 1
}

func isValidPositiveFloat(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0
}

func roundUnitRatio(v float64) float64 {
	if v <= 0 {
		return 0
	}
	if v >= 1 {
		return 1
	}
	return math.Round(v*1e6) / 1e6
}

func roundTps(v float64) float64 {
	return math.Round(v*100) / 100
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
