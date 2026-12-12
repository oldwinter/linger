package studio

import (
	"encoding/json"
	"math"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func resolveAgentContextWindow(
	runtimeDiagnostics []byte,
	localModelSnapshot []byte,
	runtimeType string,
	runtimeModel string,
) int64 {
	_, contextWindow, _, _ := agentruntimestate.ResolveModelMetadataFromDiagnostics(
		runtimeDiagnostics,
		localModelSnapshot,
		runtimeType,
		runtimeModel,
	)
	return contextWindow
}

func parseRunUsageMetrics(raw []byte) (compactions int64, totalTokens int64, lastContextUsedTokens int64) {
	if len(raw) == 0 {
		return 0, 0, 0
	}
	var byOperation map[string][]agentruntimestate.RunUsage
	if err := json.Unmarshal(raw, &byOperation); err != nil {
		return 0, 0, 0
	}
	for _, entries := range byOperation {
		for _, usage := range entries {
			if usage.CompactionCount != nil && *usage.CompactionCount > 0 {
				compactions += *usage.CompactionCount
			}
			entryTotal := max(usage.Input, 0) + max(usage.CacheRead, 0) + max(usage.CacheWrite, 0) + max(usage.Output, 0)
			totalTokens += entryTotal
			var stepUsed int64
			if usage.Last != nil {
				stepUsed = max(usage.Last.Input, 0) + max(usage.Last.CacheRead, 0) + max(usage.Last.CacheWrite, 0) + max(usage.Last.Output, 0)
			} else {
				stepUsed = entryTotal
			}
			if stepUsed > lastContextUsedTokens {
				lastContextUsedTokens = stepUsed
			}
		}
	}
	return compactions, totalTokens, lastContextUsedTokens
}

func applyAgentContextTelemetry(
	entry *httpapi.LiveStudioAgentEntry,
	contextWindow int64,
	agentRuns []RunSignal,
) {
	if contextWindow <= 0 {
		return
	}
	cw := contextWindow
	entry.ContextWindow = &cw
	var latestContextUsed int64
	for _, run := range agentRuns {
		if run.LastContextUsedTokens > 0 {
			latestContextUsed = run.LastContextUsedTokens
			break
		}
	}
	if latestContextUsed <= 0 {
		return
	}
	pct := (float64(latestContextUsed) / float64(cw)) * 100
	if pct < 0 {
		pct = 0
	} else if pct > 100 {
		pct = 100
	}
	roundedPct := math.Round(pct*10) / 10
	entry.ContextOccupancyPct = &roundedPct
}

func formatOptionalTokensProcessed(tokensProcessed int64) *int64 {
	if tokensProcessed <= 0 {
		return nil
	}
	tp := tokensProcessed
	return &tp
}

func formatOptionalLocalSavings(raw float64) *float32 {
	if math.IsNaN(raw) || math.IsInf(raw, 0) || raw <= 0 {
		return nil
	}
	rounded := math.Round(raw*100) / 100
	if rounded <= 0 {
		return nil
	}
	val := float32(rounded)
	return &val
}
