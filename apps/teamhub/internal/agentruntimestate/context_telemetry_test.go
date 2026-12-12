package agentruntimestate

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBuildRoomAgentContextTelemetryExactAndPiCompactionThreshold(t *testing.T) {
	run1Finished := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	run2Finished := time.Date(2026, 12, 12, 10, 5, 0, 0, time.UTC)
	diag := []byte(`[
		{"type":"pi","status":"ready","models":[
			{"id":"localmodels-lib-qwen3/Qwen3-32B","context_window":65536}
		]}
	]`)
	localSnap := []byte(`{
		"available": true,
		"models": [
			{
				"pi_model": "localmodels-lib-qwen3/Qwen3-32B",
				"state": "loaded",
				"context_tokens": 65536,
				"effective_posture": {"context_tokens": 32768}
			}
		]
	}`)

	got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID:       "actor_pi",
		AgentDisplayName:   "Local Pi",
		RuntimeType:        "pi",
		RuntimeModel:       "localmodels-library/localmodels-lib-qwen3/Qwen3-32B",
		RuntimeDiagnostics: diag,
		LocalModelSnapshot: localSnap,
		HasContext:         true,
		HasSession:         true,
		SessionUpdatedAt:   pgtype.Timestamptz{Time: run2Finished.Add(500 * time.Millisecond), Valid: true},
		CompactionState:    []byte(`{"succeeded_runs":2,"period_started_at_ms":1797069000000,"notice_pending":false}`),
		Runs: []RoomContextRunUsageRow{
			{
				RunID:      "run_1",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: run1Finished, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"localmodels-lib-qwen3/Qwen3-32B","provider":"pi","input":4000,"cache_read":2000,"cache_write":500,"output":1000,"last":{"input":4000,"cache_read":2000,"cache_write":500,"output":1000}}]}`),
			},
			{
				RunID:      "run_2",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: run2Finished, Valid: true},
				Usage:      []byte(`{"op_2":[{"model":"localmodels-lib-qwen3/Qwen3-32B","provider":"pi","input":2000,"cache_read":12000,"cache_write":1000,"output":1384,"reasoning":300,"compaction_count":1,"last":{"input":2000,"cache_read":12000,"cache_write":1000,"output":1384,"reasoning":300}}]}`),
			},
		},
	})

	if got.Availability != httpapi.RoomContextTelemetryAvailabilityExact {
		t.Fatalf("availability = %q, want exact", got.Availability)
	}
	if !got.IsLocal {
		t.Fatalf("is_local = false, want true")
	}
	if got.ContextWindow == nil || *got.ContextWindow != 32768 {
		t.Fatalf("context_window = %v, want 32768", got.ContextWindow)
	}
	// 32K local Pi model soft compaction trigger is 20K (20480).
	if got.CompactionThresholdTokens == nil || *got.CompactionThresholdTokens != 20480 {
		t.Fatalf("compaction_threshold_tokens = %v, want 20480", got.CompactionThresholdTokens)
	}
	if got.InstructionTier != httpapi.RoomContextInstructionTierMinimal {
		t.Fatalf("instruction_tier = %q, want minimal", got.InstructionTier)
	}
	if got.CompactionCount != 1 {
		t.Fatalf("compaction_count = %d, want 1", got.CompactionCount)
	}
	if got.LastUsage == nil || got.LastUsage.ContextUsedTokens != 16384 {
		t.Fatalf("last_usage = %+v, want context_used_tokens=16384", got.LastUsage)
	}
	if got.LastUsage.OccupancyPct == nil || *got.LastUsage.OccupancyPct != 50.0 {
		t.Fatalf("occupancy_pct = %v, want 50.0", got.LastUsage.OccupancyPct)
	}
	// Cache hit = 12000 / (2000 + 12000 + 1000) = 80.0%.
	if got.LastUsage.CacheHitPct == nil || *got.LastUsage.CacheHitPct != 80.0 {
		t.Fatalf("cache_hit_pct = %v, want 80.0", got.LastUsage.CacheHitPct)
	}
	if got.SessionUsage == nil || got.SessionUsage.RunCount != 2 || got.SessionUsage.TotalTokens != 23884 || got.SessionUsage.Reasoning != 300 {
		t.Fatalf("session_usage = %+v, want run_count=2 total_tokens=23884 reasoning=300", got.SessionUsage)
	}
}

func TestBuildRoomAgentContextTelemetryStalePostCompactionAndBYORUnavailable(t *testing.T) {
	runFinished := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","link":"subscription"}]}]`)

	staleSessionUpdated := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID:       "actor_claude",
		RuntimeType:        "claude",
		RuntimeModel:       "claude-sonnet-4-6",
		RuntimeDiagnostics: claudeDiag,
		HasContext:         true,
		HasSession:         true,
		SessionUpdatedAt:   pgtype.Timestamptz{Time: runFinished.Add(30 * time.Second), Valid: true},
		Runs: []RoomContextRunUsageRow{
			{
				RunID:      "run_1",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: runFinished, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":10000,"cache_read":120000,"cache_write":0,"output":4000,"last":{"input":10000,"cache_read":120000,"cache_write":0,"output":4000}}]}`),
			},
		},
	})
	if staleSessionUpdated.Availability != httpapi.RoomContextTelemetryAvailabilityStalePostCompaction {
		t.Fatalf("stale availability = %q, want stale_post_compaction", staleSessionUpdated.Availability)
	}
	if staleSessionUpdated.ContextWindow == nil || *staleSessionUpdated.ContextWindow != 200_000 {
		t.Fatalf("claude subscription context_window = %v, want 200000", staleSessionUpdated.ContextWindow)
	}
	if staleSessionUpdated.InstructionTier != httpapi.RoomContextInstructionTierFull {
		t.Fatalf("instruction_tier = %q, want full", staleSessionUpdated.InstructionTier)
	}

	clearedSession := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID:       "actor_claude",
		RuntimeType:        "claude",
		RuntimeModel:       "claude-sonnet-4-6",
		RuntimeDiagnostics: claudeDiag,
		HasContext:         true,
		HasSession:         false,
		Runs: []RoomContextRunUsageRow{
			{
				RunID:      "run_1",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: runFinished, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":5000,"cache_read":0,"cache_write":0,"output":500,"last":{"input":5000,"cache_read":0,"cache_write":0,"output":500}}]}`),
			},
		},
	})
	if clearedSession.Availability != httpapi.RoomContextTelemetryAvailabilityStalePostCompaction {
		t.Fatalf("cleared session availability = %q, want stale_post_compaction", clearedSession.Availability)
	}

	byor := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID: "actor_gemini",
		RuntimeType:  "gemini",
		RuntimeModel: "gemini-default",
		HasContext:   true,
		HasSession:   true,
	})
	if byor.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || byor.LastUsage != nil || byor.ContextWindow != nil {
		t.Fatalf("byor = %+v, want unavailable with nil last_usage and context_window", byor)
	}
}

func TestSummarizeRunUsageJSONAndRoomRunStatus(t *testing.T) {
	rawUsage := []byte(`{"op_1":[{"model":"gpt-5.4","provider":"openai","input":1200,"cache_read":8800,"cache_write":0,"output":600,"reasoning":200,"compaction_count":1}]}`)
	summary := SummarizeRunUsageJSON(rawUsage)
	if summary == nil {
		t.Fatal("summary = nil, want non-nil")
	}
	if summary.Input != 1200 || summary.CacheRead != 8800 || summary.Output != 600 || summary.TotalTokens != 10600 {
		t.Fatalf("summary = %+v", summary)
	}
	if summary.Reasoning == nil || *summary.Reasoning != 200 || summary.CompactionCount == nil || *summary.CompactionCount != 1 {
		t.Fatalf("summary details = %+v", summary)
	}
	if summary.Model == nil || *summary.Model != "gpt-5.4" || summary.Provider == nil || *summary.Provider != "openai" {
		t.Fatalf("summary model/provider = %+v", summary)
	}

	now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	status := RoomRunStatus(RoomRunStatusFields{
		RunID:            "run_1",
		RoomID:           "room_1",
		RunStatus:        "succeeded",
		AgentActorID:     "actor_1",
		AgentKind:        "agent",
		AgentDisplayName: "Builder",
		Usage:            rawUsage,
		CreatedAt:        pgtype.Timestamptz{Time: now, Valid: true},
		UpdatedAt:        pgtype.Timestamptz{Time: now, Valid: true},
	})
	if status.Usage == nil || status.Usage.TotalTokens != 10600 {
		t.Fatalf("RoomRunStatus.Usage = %+v, want total_tokens=10600", status.Usage)
	}
}

func TestPiCompactionThresholdTokensBands(t *testing.T) {
	if got := PiCompactionThresholdTokens("pi", "localmodels-lib-qwen3/Qwen3-32B", 32768); got != 20480 {
		t.Fatalf("32K local Pi threshold = %d, want 20480", got)
	}
	if got := PiCompactionThresholdTokens("pi", "localmodels-lib-qwen3/Qwen3-32B", 65536); got != 24576 {
		t.Fatalf("64K local Pi threshold = %d, want 24576", got)
	}
	if got := PiCompactionThresholdTokens("pi", "localmodels-byok/claude-sonnet", 200_000); got != 200_000-16384 {
		t.Fatalf("200K cloud Pi threshold = %d, want %d", got, 200_000-16384)
	}
	if got := PiCompactionThresholdTokens("claude", "claude-sonnet-4-6", 200_000); got != 0 {
		t.Fatalf("non-Pi threshold = %d, want 0", got)
	}
}

func TestBuildRoomAgentContextTelemetryKeepsEstimatedBreakdownSeparateFromOccupancy(t *testing.T) {
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	est := []byte(`{"system_instructions_tokens":1500,"memory_tokens":600,"skills_tokens":300,"mcp_tools_tokens":450,"history_and_inbox_tokens":1150,"total_estimated_tokens":4000,"method":"char_estimate_v1","estimated":true}`)

	// BYOR runtime with no provider-reported usage MUST remain unavailable even
	// when estimated_context_breakdown is present.
	byor := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID: "agent_gemini",
		RuntimeType:  "gemini",
		RuntimeModel: "gemini-2.5-pro",
		HasContext:   true,
		HasSession:   true,
		Runs: []RoomContextRunUsageRow{{
			RunID:                     "run_byor_est",
			Status:                    "succeeded",
			EstimatedContextBreakdown: est,
			CreatedAt:                 pgtype.Timestamptz{Time: now, Valid: true},
		}},
	})
	if byor.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable {
		t.Fatalf("BYOR availability = %q, want unavailable (must never mix estimate into occupancy)", byor.Availability)
	}
	if byor.LastUsage != nil {
		t.Fatalf("expected nil LastUsage when provider emitted none, got %+v", byor.LastUsage)
	}
	if byor.EstimatedContextBreakdown == nil || byor.EstimatedContextBreakdown.TotalEstimatedTokens != 4000 || !byor.EstimatedContextBreakdown.Estimated {
		t.Fatalf("expected estimated_context_breakdown preserved on BYOR, got %+v", byor.EstimatedContextBreakdown)
	}
}
