package studio

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestParseRunUsageMetricsAndStudioContextTelemetry(t *testing.T) {
	compactions := int64(2)
	rawUsage, err := json.Marshal(map[string][]agentruntimestate.RunUsage{
		"op_1": {{
			Model:           "claude-sonnet-4-5",
			Provider:        "anthropic",
			RunTokenCounts:  agentruntimestate.RunTokenCounts{Input: 10000, CacheRead: 80000, CacheWrite: 5000, Output: 5000},
			Last:            &agentruntimestate.RunTokenCounts{Input: 4000, CacheRead: 130000, CacheWrite: 2000, Output: 4000},
			CompactionCount: &compactions,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	c, totalTokens, lastUsed := parseRunUsageMetrics(rawUsage)
	if c != 2 || totalTokens != 100000 || lastUsed != 140000 {
		t.Fatalf("parseRunUsageMetrics = (%d, %d, %d), want (2, 100000, 140000)", c, totalTokens, lastUsed)
	}

	now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	snap := BuildSnapshot(SnapshotInput{
		Now: now,
		Agents: []AgentProfile{
			{
				ActorID:       "agent_1",
				DisplayName:   "Builder",
				ContextWindow: 200000,
				UpdatedAt:     now,
			},
			{
				ActorID:     "agent_byor",
				DisplayName: "BYOR Agent",
				UpdatedAt:   now,
			},
		},
		Runs: []RunSignal{
			{
				RunID:                 "run_1",
				AgentActorID:          "agent_1",
				Status:                "running",
				TotalTokens:           totalTokens,
				LastContextUsedTokens: lastUsed,
				CreatedAt:             now.Add(-2 * time.Minute),
				UpdatedAt:             now,
			},
		},
	})

	if len(snap.Agents) != 2 {
		t.Fatalf("len(snap.Agents) = %d, want 2", len(snap.Agents))
	}
	if snap.Agents[0].ContextWindow == nil || *snap.Agents[0].ContextWindow != 200000 {
		t.Fatalf("agent_1 ContextWindow = %v, want 200000", snap.Agents[0].ContextWindow)
	}
	if snap.Agents[0].ContextOccupancyPct == nil || *snap.Agents[0].ContextOccupancyPct != 70 {
		t.Fatalf("agent_1 ContextOccupancyPct = %v, want 70", snap.Agents[0].ContextOccupancyPct)
	}
	if snap.Agents[1].ContextWindow != nil || snap.Agents[1].ContextOccupancyPct != nil {
		t.Fatalf("agent_byor expected nil context fields, got window=%v pct=%v", snap.Agents[1].ContextWindow, snap.Agents[1].ContextOccupancyPct)
	}

	tl := BuildTimelapse(TimelapseInput{
		WindowStart: now.Add(-12 * time.Hour),
		WindowEnd:   now,
		Now:         now,
		Agents:      []AgentProfile{{ActorID: "agent_1", DisplayName: "Builder", UpdatedAt: now}},
		Runs: []RunSignal{
			{
				RunID:        "run_1",
				AgentActorID: "agent_1",
				Status:       "succeeded",
				TotalTokens:  100000,
				CreatedAt:    now.Add(-2 * time.Hour),
				UpdatedAt:    now.Add(-time.Hour),
			},
			{
				RunID:        "run_other",
				AgentActorID: "agent_invisible",
				Status:       "succeeded",
				TotalTokens:  999999,
				CreatedAt:    now.Add(-2 * time.Hour),
				UpdatedAt:    now.Add(-time.Hour),
			},
		},
	})
	if tl.Summary.TokensProcessed == nil || *tl.Summary.TokensProcessed != 100000 {
		t.Fatalf("timelapse TokensProcessed = %v, want 100000", tl.Summary.TokensProcessed)
	}
}

func TestStudioContextTelemetryDegradesOverWindowAndMissingACPLast(t *testing.T) {
	now := time.Date(2026, 12, 16, 18, 0, 0, 0, time.UTC)

	// 1. Missing Last must NOT backfill cumulative RunTokenCounts in parseRunUsageMetrics.
	missingLastRaw, err := json.Marshal(map[string][]agentruntimestate.RunUsage{
		"op_1": {{
			Model:          "gemini-4-neon",
			Provider:       "antigravity",
			RunTokenCounts: agentruntimestate.RunTokenCounts{Input: 40_000, CacheRead: 760_000, Output: 4_000},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, totalMissing, lastMissing := parseRunUsageMetrics(missingLastRaw)
	if totalMissing != 804_000 || lastMissing != 0 {
		t.Fatalf("parseRunUsageMetrics(missing last) = (total=%d, last=%d), want (804000, 0)", totalMissing, lastMissing)
	}

	// 2. Historical 13M/1M over-window Antigravity run (both with UsageRaw and direct LastContextUsedTokens)
	// must degrade to nil ContextOccupancyPct instead of clamping to 100%, and must not fall back to an older run.
	overWindowRaw, err := json.Marshal(map[string][]agentruntimestate.RunUsage{
		"op_over": {{
			Model:          "gemini-4-neon",
			Provider:       "antigravity",
			RunTokenCounts: agentruntimestate.RunTokenCounts{Input: 489_000, CacheRead: 13_000_000, Output: 47_400},
			Last:           &agentruntimestate.RunTokenCounts{Input: 489_000, CacheRead: 13_000_000, Output: 47_400},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	olderValidRaw, err := json.Marshal(map[string][]agentruntimestate.RunUsage{
		"op_old": {{
			Model:          "gemini-4-neon",
			Provider:       "antigravity",
			RunTokenCounts: agentruntimestate.RunTokenCounts{Input: 20_000, CacheRead: 180_000, Output: 2_000},
			Last:           &agentruntimestate.RunTokenCounts{Input: 20_000, CacheRead: 180_000, Output: 2_000},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	claudeLegacyRaw, err := json.Marshal(map[string][]agentruntimestate.RunUsage{
		"op_claude": {{
			Model:          "claude-sonnet-4-6",
			Provider:       "anthropic",
			RunTokenCounts: agentruntimestate.RunTokenCounts{Input: 10_000, CacheRead: 85_000, Output: 5_000},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	snap := BuildSnapshot(SnapshotInput{
		Now: now,
		Agents: []AgentProfile{
			{
				ActorID:          "agent_agy_over",
				DisplayName:      "Ratchet Over",
				LocalRuntimeType: "antigravity",
				RuntimeModel:     "gemini-4-neon",
				ContextWindow:    1_000_000,
				UpdatedAt:        now,
			},
			{
				ActorID:          "agent_agy_missing_last",
				DisplayName:      "Ratchet Missing Last",
				LocalRuntimeType: "antigravity",
				RuntimeModel:     "gemini-4-neon",
				ContextWindow:    1_000_000,
				UpdatedAt:        now,
			},
			{
				ActorID:          "agent_claude_legacy",
				DisplayName:      "Claude Legacy",
				LocalRuntimeType: "claude",
				RuntimeModel:     "claude-sonnet-4-6",
				ContextWindow:    200_000,
				UpdatedAt:        now,
			},
		},
		Runs: []RunSignal{
			{
				RunID:                 "run_over_latest",
				AgentActorID:          "agent_agy_over",
				Status:                "succeeded",
				TotalTokens:           13_536_400,
				LastContextUsedTokens: 13_536_400,
				UsageRaw:              overWindowRaw,
				CreatedAt:             now.Add(-time.Minute),
				UpdatedAt:             now,
			},
			{
				RunID:                 "run_older_valid",
				AgentActorID:          "agent_agy_over",
				Status:                "succeeded",
				TotalTokens:           202_000,
				LastContextUsedTokens: 202_000,
				UsageRaw:              olderValidRaw,
				CreatedAt:             now.Add(-10 * time.Minute),
				UpdatedAt:             now.Add(-9 * time.Minute),
			},
			{
				RunID:        "run_missing_last",
				AgentActorID: "agent_agy_missing_last",
				Status:       "succeeded",
				TotalTokens:  804_000,
				UsageRaw:     missingLastRaw,
				CreatedAt:    now.Add(-time.Minute),
				UpdatedAt:    now,
			},
			{
				RunID:        "run_claude_legacy",
				AgentActorID: "agent_claude_legacy",
				Status:       "succeeded",
				TotalTokens:  100_000,
				UsageRaw:     claudeLegacyRaw,
				CreatedAt:    now.Add(-time.Minute),
				UpdatedAt:    now,
			},
		},
	})

	byID := make(map[string]*float64, len(snap.Agents))
	for _, a := range snap.Agents {
		byID[a.ActorId] = a.ContextOccupancyPct
	}
	if byID["agent_agy_over"] != nil {
		t.Fatalf("13M/1M Antigravity agent ContextOccupancyPct = %v, want nil (must never clamp to 100%% or resurrect older run)", *byID["agent_agy_over"])
	}
	if byID["agent_agy_missing_last"] != nil {
		t.Fatalf("Antigravity agent without Last ContextOccupancyPct = %v, want nil", *byID["agent_agy_missing_last"])
	}
	if byID["agent_claude_legacy"] == nil || *byID["agent_claude_legacy"] != 50.0 {
		t.Fatalf("Claude legacy fallback ContextOccupancyPct = %v, want 50.0", byID["agent_claude_legacy"])
	}
}
