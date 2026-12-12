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
