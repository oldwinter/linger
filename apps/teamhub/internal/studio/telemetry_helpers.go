package studio

import (
	"context"
	"encoding/json"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func populateProfileContextMetadata(profile *AgentProfile, runtimeDiagnostics, localModelSnapshot []byte) {
	if len(runtimeDiagnostics) > 0 {
		profile.RuntimeDiagnostics = append([]byte(nil), runtimeDiagnostics...)
	}
	if len(localModelSnapshot) > 0 {
		profile.LocalModelSnapshot = append([]byte(nil), localModelSnapshot...)
	}
	profile.ContextWindow = resolveAgentContextWindow(runtimeDiagnostics, localModelSnapshot, profile.LocalRuntimeType, profile.RuntimeModel, "")
}

func resolveAgentContextWindow(
	runtimeDiagnostics []byte,
	localModelSnapshot []byte,
	runtimeType string,
	runtimeModel string,
	latestUsageModel string,
) int64 {
	_, contextWindow, _, _ := agentruntimestate.ResolveEffectiveModelMetadata(
		runtimeDiagnostics,
		localModelSnapshot,
		runtimeType,
		runtimeModel,
		latestUsageModel,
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

func (s *Service) scanAndAttachSnapshotRuns(ctx context.Context, rows pgx.Rows) ([]RunSignal, error) {
	signals, err := scanRunSignals(rows)
	if err != nil {
		return nil, err
	}
	s.attachRunUsageUpdatedPayloads(ctx, signals)
	return signals, nil
}

func (s *Service) attachRunUsageUpdatedPayloads(ctx context.Context, runs []RunSignal) {
	if s == nil || s.pool == nil || len(runs) == 0 {
		return
	}
	err := attachRunUsageUpdatedPayloadsWith(runs, func(runIDs []string) (map[string][]byte, error) {
		const query = `
SELECT DISTINCT ON (event.local_run_id)
       event.local_run_id,
       event.payload
FROM agent_runtime_status_events event
WHERE event.local_run_id = ANY($1::text[])
  AND event.event_type = 'usage.updated'
ORDER BY event.local_run_id, event.event_ordinal DESC`
		rows, queryErr := s.pool.Query(ctx, query, runIDs)
		if queryErr != nil {
			return nil, queryErr
		}
		defer rows.Close()
		out := make(map[string][]byte, len(runIDs))
		for rows.Next() {
			var runID string
			var payload []byte
			if scanErr := rows.Scan(&runID, &payload); scanErr != nil {
				return nil, scanErr
			}
			out[runID] = payload
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			return nil, rowsErr
		}
		return out, nil
	})
	if err != nil {
		s.warn("live_studio_load_usage_updated_failed", "error", err)
	}
}

func attachRunUsageUpdatedPayloadsWith(
	runs []RunSignal,
	fetch func(runIDs []string) (map[string][]byte, error),
) error {
	seenAgents := make(map[string]struct{})
	seenRunIDs := make(map[string]struct{})
	runIDsToFetch := make([]string, 0)
	for _, run := range runs {
		if _, done := seenAgents[run.AgentActorID]; done {
			continue
		}
		if !agentruntimestate.HasRunUsageEntries(run.UsageRaw) {
			continue
		}
		seenAgents[run.AgentActorID] = struct{}{}
		runID := strings.TrimSpace(run.RunID)
		if runID == "" {
			continue
		}
		if _, dup := seenRunIDs[runID]; dup {
			continue
		}
		seenRunIDs[runID] = struct{}{}
		runIDsToFetch = append(runIDsToFetch, runID)
	}
	if len(runIDsToFetch) == 0 {
		return nil
	}
	payloads, err := fetch(runIDsToFetch)
	if err != nil {
		for i := range runs {
			if _, target := seenRunIDs[strings.TrimSpace(runs[i].RunID)]; target {
				runs[i].UsageUpdatedLookupFailed = true
			}
		}
		return err
	}
	for i := range runs {
		if payload, ok := payloads[strings.TrimSpace(runs[i].RunID)]; ok {
			runs[i].UsageUpdatedRaw = payload
		}
	}
	return nil
}

func applyAgentContextTelemetry(
	entry *httpapi.LiveStudioAgentEntry,
	profile AgentProfile,
	agentRuns []RunSignal,
) {
	hasDiagnostics := len(profile.RuntimeDiagnostics) > 0 || len(profile.LocalModelSnapshot) > 0
	effectiveWindowForModel := func(latestUsageModel string) int64 {
		if hasDiagnostics {
			return resolveAgentContextWindow(
				profile.RuntimeDiagnostics,
				profile.LocalModelSnapshot,
				profile.LocalRuntimeType,
				profile.RuntimeModel,
				latestUsageModel,
			)
		}
		return profile.ContextWindow
	}

	cw := effectiveWindowForModel("")
	var latestCounts *agentruntimestate.RunTokenCounts
	for _, run := range agentRuns {
		if len(run.UsageRaw) > 0 {
			selected := agentruntimestate.SelectRunContextUsageWithHint(
				run.UsageRaw,
				profile.LocalRuntimeType,
				profile.RuntimeModel,
				run.UsageUpdatedRaw,
			)
			if !selected.HasEntries {
				continue
			}
			latestUsageModel := selected.Model
			if latestUsageModel == "" {
				latestUsageModel = selected.AnyModel
			}
			cw = effectiveWindowForModel(latestUsageModel)
			if cw <= 0 {
				return
			}
			resolved := agentruntimestate.ResolveRunSingleStepContextUsage(agentruntimestate.SingleStepContextResolutionInput{
				RuntimeType:              profile.LocalRuntimeType,
				ConfiguredModel:          profile.RuntimeModel,
				RunUsageRaw:              run.UsageRaw,
				ContextWindow:            cw,
				UsageUpdatedRaw:          run.UsageUpdatedRaw,
				UsageUpdatedLookupFailed: run.UsageUpdatedLookupFailed,
			})
			// Stop at the latest run that recorded usage: reuse Room's exact
			// single-step resolution and legacy cumulative degradation rules
			// rather than resurrecting an older run's occupancy.
			latestCounts = resolved.Last
			break
		}
		if run.LastContextUsedTokens <= 0 && run.TotalTokens <= 0 {
			continue
		}
		if cw <= 0 {
			return
		}
		if run.LastContextUsedTokens > 0 && !(run.UsageUpdatedLookupFailed && agentruntimestate.IsACPRuntimeType(profile.LocalRuntimeType)) {
			candidate := agentruntimestate.RunTokenCounts{Input: run.LastContextUsedTokens}
			if !agentruntimestate.IsOverWindowContextUsage(candidate, cw) {
				latestCounts = &candidate
			}
		}
		break
	}
	if cw <= 0 {
		return
	}
	entry.ContextWindow = &cw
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
