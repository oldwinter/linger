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
			totalTokens += max(usage.Input, 0) + max(usage.CacheRead, 0) + max(usage.CacheWrite, 0) + max(usage.Output, 0)
		}
	}
	// Never backfill cumulative RunTokenCounts into LastContextUsedTokens when
	// explicit Last is absent; runtime-aware projection handles safe fallback.
	selected := agentruntimestate.SelectRunContextUsage(raw, "antigravity", "")
	if selected.Last != nil {
		lastContextUsedTokens = max(selected.Last.Input, 0) +
			max(selected.Last.CacheRead, 0) +
			max(selected.Last.CacheWrite, 0) +
			max(selected.Last.Output, 0)
	}
	return compactions, totalTokens, lastContextUsedTokens
}

func applyAgentContextTelemetry(
	entry *httpapi.LiveStudioAgentEntry,
	profile AgentProfile,
	agentRuns []RunSignal,
) {
	if profile.ContextWindow <= 0 {
		return
	}
	cw := profile.ContextWindow
	entry.ContextWindow = &cw
	var latestCounts *agentruntimestate.RunTokenCounts
	for _, run := range agentRuns {
		if len(run.UsageRaw) > 0 {
			selected := agentruntimestate.SelectRunContextUsage(run.UsageRaw, profile.LocalRuntimeType, profile.RuntimeModel)
			if !selected.HasEntries {
				continue
			}
			// Stop at the latest run that recorded usage: if its single-step
			// Last is missing (e.g. ACP cumulative-only run) or over-window,
			// degrade to nil rather than resurrecting an older run's occupancy.
			if selected.Last != nil && !agentruntimestate.IsOverWindowContextUsage(*selected.Last, cw) {
				latestCounts = selected.Last
			}
			break
		}
		if run.LastContextUsedTokens <= 0 && run.TotalTokens <= 0 {
			continue
		}
		if run.LastContextUsedTokens > 0 {
			candidate := agentruntimestate.RunTokenCounts{Input: run.LastContextUsedTokens}
			if !agentruntimestate.IsOverWindowContextUsage(candidate, cw) {
				latestCounts = &candidate
			}
		}
		break
	}
	if latestCounts == nil {
		return
	}
	latestContextUsed := max(latestCounts.Input, 0) +
		max(latestCounts.CacheRead, 0) +
		max(latestCounts.CacheWrite, 0) +
		max(latestCounts.Output, 0)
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
