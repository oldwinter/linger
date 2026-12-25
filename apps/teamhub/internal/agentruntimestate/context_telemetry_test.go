package agentruntimestate

import (
	"encoding/json"
	"os"
	"path/filepath"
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

func TestBuildRoomAgentContextTelemetryRejectsOverWindowAndLegacyACPCumulative(t *testing.T) {
	now := time.Date(2026, 12, 16, 15, 0, 0, 0, time.UTC)
	agyDiag := []byte(`[{"type":"antigravity","status":"ready","models":[{"id":"gemini-4-neon","context_window":1000000,"link":"subscription"}]}]`)
	est := []byte(`{"system_instructions_tokens":1500,"memory_tokens":600,"skills_tokens":300,"mcp_tools_tokens":450,"history_and_inbox_tokens":1150,"total_estimated_tokens":4000,"method":"char_estimate_v1","estimated":true}`)

	t.Run("historical_antigravity_13M_over_1M_degrades_to_unavailable_while_keeping_session_totals", func(t *testing.T) {
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_ratchet",
			AgentDisplayName:   "Ratchet",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{
				{
					RunID:      "run_old",
					Status:     "succeeded",
					FinishedAt: pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true},
					Usage:      []byte(`{"op_0":[{"model":"gemini-4-neon","provider":"antigravity","input":37000000,"cache_read":1000000000,"cache_write":0,"output":500000,"compaction_count":18,"last":{"input":10000,"cache_read":200000,"cache_write":0,"output":1000}}]}`),
				},
				{
					RunID:                     "run_over",
					Status:                    "succeeded",
					FinishedAt:                pgtype.Timestamptz{Time: now, Valid: true},
					Usage:                     []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":489000,"cache_read":13000000,"cache_write":0,"output":47400,"compaction_count":1,"last":{"input":489000,"cache_read":13000000,"cache_write":0,"output":47400}}]}`),
					EstimatedContextBreakdown: est,
				},
			},
			LatestUsageUpdatedPayload: []byte(`{"type":"usage.updated","request_count":1,"tool_count":48,"last_usage":{"input":489000,"cache_read":13000000,"cache_write":0,"output":47400},"cumulative_usage":{"input":489000,"cache_read":13000000,"cache_write":0,"output":47400},"kv_hit_ratio":0.96}`),
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable {
			t.Fatalf("availability = %q, want unavailable", got.Availability)
		}
		if got.LastUsage != nil {
			t.Fatalf("expected nil LastUsage for over-window 13M/1M record, got %+v", got.LastUsage)
		}
		if got.ContextWindow == nil || *got.ContextWindow != 1_000_000 {
			t.Fatalf("context_window = %v, want 1000000", got.ContextWindow)
		}
		if got.CompactionCount != 19 {
			t.Fatalf("compaction_count = %d, want 19", got.CompactionCount)
		}
		if got.SessionUsage == nil || got.SessionUsage.RunCount != 2 || got.SessionUsage.TotalTokens != 1_051_036_400 {
			t.Fatalf("session_usage = %+v, want preserved cumulative total", got.SessionUsage)
		}
		if got.EstimatedContextBreakdown == nil || got.EstimatedContextBreakdown.TotalEstimatedTokens != 4000 {
			t.Fatalf("expected estimated_context_breakdown preserved, got %+v", got.EstimatedContextBreakdown)
		}
	})

	t.Run("legacy_antigravity_under_window_multistep_aggregate_degrades_to_unavailable", func(t *testing.T) {
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_legacy_under",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			}},
			LatestUsageUpdatedPayload: []byte(`{"type":"usage.updated","request_count":1,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}`),
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || got.LastUsage != nil {
			t.Fatalf("expected legacy multi-step aggregate to degrade to unavailable, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
	})

	t.Run("acp_run_without_last_never_falls_back_to_cumulative_run_usage", func(t *testing.T) {
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_no_last",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":50000,"cache_read":750000,"cache_write":0,"output":5000}]}`),
			}},
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || got.LastUsage != nil {
			t.Fatalf("expected nil LastUsage when ACP run omitted last, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
		if got.SessionUsage == nil || got.SessionUsage.TotalTokens != 805_000 {
			t.Fatalf("expected session_usage preserved, got %+v", got.SessionUsage)
		}
	})

	t.Run("recovers_single_step_last_usage_from_multistep_usage_updated_event", func(t *testing.T) {
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_recover",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":489000,"cache_read":13000000,"cache_write":0,"output":47400}]}`),
			}},
			LatestUsageUpdatedPayload: []byte(`{"type":"usage.updated","request_count":22,"tool_count":21,"last_usage":{"input":4168,"cache_read":318398,"cache_write":0,"output":701},"cumulative_usage":{"input":322605,"cache_read":3960735,"cache_write":0,"output":20419}}`),
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityExact || got.LastUsage == nil {
			t.Fatalf("expected recovered exact LastUsage, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
		if got.LastUsage.ContextUsedTokens != 323_267 {
			t.Fatalf("ContextUsedTokens = %d, want 323267", got.LastUsage.ContextUsedTokens)
		}
		if got.LastUsage.OccupancyPct == nil || *got.LastUsage.OccupancyPct != 32.3 {
			t.Fatalf("OccupancyPct = %v, want 32.3", got.LastUsage.OccupancyPct)
		}
	})

	t.Run("genuine_full_1MiB_single_step_stays_exact_100pct", func(t *testing.T) {
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_full_valid",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":48576,"cache_read":1000000,"cache_write":0,"output":4000,"last":{"input":48576,"cache_read":1000000,"cache_write":0,"output":4000}}]}`),
			}},
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityExact || got.LastUsage == nil {
			t.Fatalf("expected genuine full 1MiB single step to stay exact, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
		if got.LastUsage.OccupancyPct == nil || *got.LastUsage.OccupancyPct != 100.0 {
			t.Fatalf("OccupancyPct = %v, want 100.0", got.LastUsage.OccupancyPct)
		}
	})

	t.Run("prefers_explicit_last_and_configured_model_over_larger_auxiliary_fallback", func(t *testing.T) {
		claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","link":"subscription"}]}]`)
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_mixed",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":5000,"cache_read":40000,"cache_write":0,"output":1000,"last":{"input":5000,"cache_read":40000,"cache_write":0,"output":1000}},{"model":"claude-haiku-4-5","provider":"anthropic","input":90000,"cache_read":0,"cache_write":0,"output":5000}]}`),
			}},
		})
		if got.LastUsage == nil || got.LastUsage.ContextUsedTokens != 46_000 {
			t.Fatalf("LastUsage = %+v, want configured model explicit last 46000", got.LastUsage)
		}
	})

	t.Run("multi_prompt_acp_cumulative_usage_updated_is_not_recovered_as_exact", func(t *testing.T) {
		// Two multi-tool prompts without transcript/used produced request_count=2
		// and tool_count=6 with dirty 804K in last_usage; recovery must refuse it.
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_multi_prompt",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":60000,"cache_read":1140000,"cache_write":0,"output":4000}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_multi_prompt": []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":2,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":60000,"cache_read":1140000,"cache_write":0,"output":4000}}`),
			},
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || got.LastUsage != nil {
			t.Fatalf("expected multi-prompt ACP dirty 804K not recovered, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
	})

	t.Run("run_b_empty_op_array_keeps_run_a_usage_updated_paired_to_run_a", func(t *testing.T) {
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{
				{
					RunID:      "run_a",
					Status:     "succeeded",
					FinishedAt: pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
					Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
				},
				{
					RunID:     "run_b",
					Status:    "running",
					CreatedAt: pgtype.Timestamptz{Time: now, Valid: true},
					Usage:     []byte(`{"op_2":[]}`),
				},
			},
			UsageUpdatedByRunID: map[string][]byte{
				"run_a": []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":1,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}`),
			},
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || got.LastUsage != nil {
			t.Fatalf("expected Run A dirty cumulative to remain unavailable when Run B has empty op array, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
	})

	t.Run("later_operation_after_compaction_replaces_larger_earlier_operation", func(t *testing.T) {
		claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","link":"subscription"}]}]`)
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_compacted_ops",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage: []byte(`{
					"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":20000,"cache_read":158000,"cache_write":0,"output":2000,"last":{"input":20000,"cache_read":158000,"cache_write":0,"output":2000}}],
					"op_2":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":5000,"cache_read":34000,"cache_write":0,"output":1000,"last":{"input":5000,"cache_read":34000,"cache_write":0,"output":1000}}]
				}`),
			}},
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityExact || got.LastUsage == nil {
			t.Fatalf("expected exact post-compaction op_2 usage, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
		if got.LastUsage.ContextUsedTokens != 40_000 {
			t.Fatalf("ContextUsedTokens = %d, want 40000 from later op_2 (not 180000 max from op_1)", got.LastUsage.ContextUsedTokens)
		}
	})

	t.Run("legitimate_single_tool_single_step_and_byor_used_only_are_preserved", func(t *testing.T) {
		singleTool := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_single_tool",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":5000,"cache_read":39000,"cache_write":0,"output":1000,"last":{"input":5000,"cache_read":39000,"cache_write":0,"output":1000}}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_single_tool": []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":1,"tool_count":1,"last_usage":{"input":5000,"cache_read":39000,"cache_write":0,"output":1000},"cumulative_usage":{"input":5000,"cache_read":39000,"cache_write":0,"output":1000}}`),
			},
		})
		if singleTool.Availability != httpapi.RoomContextTelemetryAvailabilityExact || singleTool.LastUsage == nil || singleTool.LastUsage.ContextUsedTokens != 45_000 {
			t.Fatalf("legitimate single-tool single-step turn should stay exact 45000, got availability=%q last=%+v", singleTool.Availability, singleTool.LastUsage)
		}

		byorDiag := []byte(`[{"type":"gemini","status":"ready","models":[{"id":"gemini-2.5-pro","context_window":1000000}]}]`)
		byorUsedOnly := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_gemini",
			RuntimeType:        "gemini",
			RuntimeModel:       "gemini-2.5-pro",
			RuntimeDiagnostics: byorDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_byor_used",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-2.5-pro","provider":"gemini","input":180000,"cache_read":0,"cache_write":0,"output":0,"last":{"input":180000,"cache_read":0,"cache_write":0,"output":0}}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_byor_used": []byte(`{"type":"usage.updated","model":"gemini-2.5-pro","request_count":1,"tool_count":4,"last_usage":{"input":180000,"cache_read":0,"cache_write":0,"output":0},"cumulative_usage":{"input":180000,"cache_read":0,"cache_write":0,"output":0}}`),
			},
		})
		if byorUsedOnly.Availability != httpapi.RoomContextTelemetryAvailabilityExact || byorUsedOnly.LastUsage == nil || byorUsedOnly.LastUsage.ContextUsedTokens != 180_000 {
			t.Fatalf("BYOR usage_update.used-only reading should stay exact 180000, got availability=%q last=%+v", byorUsedOnly.Availability, byorUsedOnly.LastUsage)
		}
	})

	t.Run("legacy_explicit_last_804k_total_1204k_multi_prompt_degrades_to_unavailable", func(t *testing.T) {
		for _, tc := range []struct {
			name         string
			status       string
			usageUpdated []byte
		}{
			{
				name:         "legacy_2req_6tool_unscrubbed_last_804k",
				status:       "succeeded",
				usageUpdated: []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":2,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":60000,"cache_read":1140000,"cache_write":0,"output":4000}}`),
			},
			{
				name:         "mixed_version_new_timeline_scrubbed_last_zero",
				status:       "succeeded",
				usageUpdated: []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":2,"tool_count":6,"last_usage":{"input":0,"cache_read":0,"cache_write":0,"output":0},"cumulative_usage":{"input":60000,"cache_read":1140000,"cache_write":0,"output":4000}}`),
			},
			{
				name:         "failed_legacy_run_still_degrades",
				status:       "failed",
				usageUpdated: []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":2,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":60000,"cache_read":1140000,"cache_write":0,"output":4000}}`),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
					AgentActorID:       "actor_agy",
					RuntimeType:        "antigravity",
					RuntimeModel:       "gemini-4-neon",
					RuntimeDiagnostics: agyDiag,
					HasContext:         true,
					HasSession:         true,
					Runs: []RoomContextRunUsageRow{{
						RunID:      "run_legacy_multi_prompt",
						Status:     tc.status,
						FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
						Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":60000,"cache_read":1140000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
					}},
					UsageUpdatedByRunID: map[string][]byte{
						"run_legacy_multi_prompt": tc.usageUpdated,
					},
				})
				if got.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || got.LastUsage != nil {
					t.Fatalf("expected legacy multi-prompt 804K/1204K to degrade to unavailable, got availability=%q last=%+v", got.Availability, got.LastUsage)
				}
			})
		}
	})

	t.Run("legitimate_non_acp_single_step_parallel_multi_tool_call_stays_exact", func(t *testing.T) {
		claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","context_window":200000,"link":"subscription"}]}]`)
		singleParallel := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_claude_parallel",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":10000,"cache_read":108000,"cache_write":0,"output":2000,"last":{"input":10000,"cache_read":108000,"cache_write":0,"output":2000}}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_claude_parallel": []byte(`{"type":"usage.updated","model":"claude-sonnet-4-6","request_count":1,"tool_count":3,"last_usage":{"input":10000,"cache_read":108000,"cache_write":0,"output":2000},"cumulative_usage":{"input":10000,"cache_read":108000,"cache_write":0,"output":2000}}`),
			},
		})
		if singleParallel.Availability != httpapi.RoomContextTelemetryAvailabilityExact || singleParallel.LastUsage == nil || singleParallel.LastUsage.ContextUsedTokens != 120_000 {
			t.Fatalf("legitimate Claude parallel multi-tool turn must stay exact 120000, got availability=%q last=%+v", singleParallel.Availability, singleParallel.LastUsage)
		}
	})

	t.Run("foreign_model_usage_updated_kv_never_cross_contaminates", func(t *testing.T) {
		claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","context_window":200000,"link":"subscription"}]}]`)
		got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_kv_mismatch",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":5000,"cache_read":40000,"cache_write":0,"output":1000,"last":{"input":5000,"cache_read":40000,"cache_write":0,"output":1000}}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_kv_mismatch": []byte(`{"type":"usage.updated","model":"claude-haiku-4-5","request_count":2,"tool_count":0,"kv_hit_ratio":0.11,"cumulative_kv_hit_ratio":0.12,"kv_degraded_reason":"foreign_model_evicted","last_usage":{"input":1000,"cache_read":0,"cache_write":0,"output":200},"cumulative_usage":{"input":2000,"cache_read":0,"cache_write":0,"output":400}}`),
			},
		})
		if got.Availability != httpapi.RoomContextTelemetryAvailabilityExact || got.LastUsage == nil {
			t.Fatalf("expected exact sonnet telemetry, got availability=%q last=%+v", got.Availability, got.LastUsage)
		}
		if got.LastUsage.KvHitRatio != nil || got.LastUsage.CumulativeKvHitRatio != nil || got.LastUsage.KvDegradedReason != nil {
			t.Fatalf("foreign model KV diagnostics must not attach to primary model, got %+v", got.LastUsage)
		}

		// Antigravity normalized model alias (models/gemini_4_neon) still matches gemini-4-neon.
		agyMatched := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_agy",
			RuntimeType:        "antigravity",
			RuntimeModel:       "gemini-4-neon",
			RuntimeDiagnostics: agyDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_agy_alias",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_agy_alias": []byte(`{"type":"usage.updated","model":"models/gemini_4_neon","request_count":1,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}`),
			},
		})
		if agyMatched.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || agyMatched.LastUsage != nil {
			t.Fatalf("expected normalized antigravity model alias to match and degrade dirty 804K, got availability=%q last=%+v", agyMatched.Availability, agyMatched.LastUsage)
		}
	})

	t.Run("out_of_order_random_uuid_operations_order_by_recorded_at_ms_or_usage_updated_and_fail_closed", func(t *testing.T) {
		claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","context_window":200000,"link":"subscription"}]}]`)
		olderUUID := "ffffffff-ffff-4fff-8fff-ffffffffffff"
		newerUUID := "00000000-0000-4000-8000-000000000001"

		// 1. Stamped recorded_at_ms orders newerUUID (40K) after olderUUID (180K) even though newerUUID < olderUUID lexically.
		stamped := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_uuid_stamped",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage: []byte(`{
					"` + olderUUID + `":[{"model":"claude-sonnet-4-6","provider":"anthropic","recorded_at_ms":1000,"input":20000,"cache_read":158000,"cache_write":0,"output":2000,"last":{"input":20000,"cache_read":158000,"cache_write":0,"output":2000}}],
					"` + newerUUID + `":[{"model":"claude-sonnet-4-6","provider":"anthropic","recorded_at_ms":2000,"input":5000,"cache_read":34000,"cache_write":0,"output":1000,"last":{"input":5000,"cache_read":34000,"cache_write":0,"output":1000}}]
				}`),
			}},
		})
		if stamped.Availability != httpapi.RoomContextTelemetryAvailabilityExact || stamped.LastUsage == nil || stamped.LastUsage.ContextUsedTokens != 40_000 {
			t.Fatalf("expected recorded_at_ms to pick newerUUID 40000 over olderUUID 180000, got availability=%q last=%+v", stamped.Availability, stamped.LastUsage)
		}

		// 2. Historical un-timestamped random UUIDv4s disambiguated by usage.updated (ordered by event_ordinal DESC).
		unstampedRaw := []byte(`{
			"` + olderUUID + `":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":20000,"cache_read":158000,"cache_write":0,"output":2000,"last":{"input":20000,"cache_read":158000,"cache_write":0,"output":2000}}],
			"` + newerUUID + `":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":5000,"cache_read":34000,"cache_write":0,"output":1000,"last":{"input":5000,"cache_read":34000,"cache_write":0,"output":1000}}]
		}`)
		disambiguated := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_uuid_disambiguated",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      unstampedRaw,
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_uuid_disambiguated": []byte(`{"type":"usage.updated","model":"claude-sonnet-4-6","request_count":1,"tool_count":0,"last_usage":{"input":5000,"cache_read":34000,"cache_write":0,"output":1000},"cumulative_usage":{"input":5000,"cache_read":34000,"cache_write":0,"output":1000}}`),
			},
		})
		if disambiguated.Availability != httpapi.RoomContextTelemetryAvailabilityExact || disambiguated.LastUsage == nil || disambiguated.LastUsage.ContextUsedTokens != 40_000 {
			t.Fatalf("expected usage.updated to disambiguate un-timestamped random UUIDv4s to 40000, got availability=%q last=%+v", disambiguated.Availability, disambiguated.LastUsage)
		}

		// 3. Conflicting un-timestamped random UUIDv4s without usage.updated fail closed instead of picking lexically larger olderUUID.
		ambiguous := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_uuid_ambiguous",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      unstampedRaw,
			}},
		})
		if ambiguous.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || ambiguous.LastUsage != nil {
			t.Fatalf("expected conflicting un-timestamped random UUIDv4s without usage.updated to fail closed, got availability=%q last=%+v", ambiguous.Availability, ambiguous.LastUsage)
		}

		// 4. UsageUpdatedLookupFailed fails closed for ACP explicit non-used-only Last.
		lookupFailed := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:             "actor_agy",
			RuntimeType:              "antigravity",
			RuntimeModel:             "gemini-4-neon",
			RuntimeDiagnostics:       agyDiag,
			HasContext:               true,
			HasSession:               true,
			UsageUpdatedLookupFailed: true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_lookup_failed",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			}},
		})
		if lookupFailed.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || lookupFailed.LastUsage != nil {
			t.Fatalf("expected ACP UsageUpdatedLookupFailed to fail closed, got availability=%q last=%+v", lookupFailed.Availability, lookupFailed.LastUsage)
		}

		// 5. P2-2: Conflicting un-timestamped random UUIDv4s MUST NOT recover from an unmatched multi-step usage.updated hint.
		unmatchedHint := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_claude",
			RuntimeType:        "claude",
			RuntimeModel:       "claude-sonnet-4-6",
			RuntimeDiagnostics: claudeDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_uuid_unmatched_hint",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      unstampedRaw,
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_uuid_unmatched_hint": []byte(`{"type":"usage.updated","model":"claude-sonnet-4-6","request_count":3,"tool_count":0,"last_usage_source":"native_step","last_usage":{"input":10000,"cache_read":78000,"cache_write":0,"output":2000},"cumulative_usage":{"input":30000,"cache_read":234000,"cache_write":0,"output":6000}}`),
			},
		})
		if unmatchedHint.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || unmatchedHint.LastUsage != nil {
			t.Fatalf("expected ambiguous UUIDv4s with unmatched usage.updated hint to fail closed (never recover 90K), got availability=%q last=%+v", unmatchedHint.Availability, unmatchedHint.LastUsage)
		}
	})

	t.Run("p1_1_shared_cross_layer_single_step_vectors", func(t *testing.T) {
		type sharedVector struct {
			ID                               string          `json:"id"`
			RuntimeType                      string          `json:"runtimeType"`
			ConfiguredModel                  string          `json:"configuredModel"`
			ContextWindow                    int64           `json:"contextWindow"`
			WireUsageUpdated                 json.RawMessage `json:"wireUsageUpdated"`
			LegacyUnverifiedWireUsageUpdated json.RawMessage `json:"legacyUnverifiedWireUsageUpdated"`
			PersistedRunUsage                json.RawMessage `json:"persistedRunUsage"`
			ExpectedAvailability             string          `json:"expectedAvailability"`
			ExpectedContextUsedTokens        int64           `json:"expectedContextUsedTokens"`
			ExpectedOccupancyPct             float64         `json:"expectedOccupancyPct"`
		}
		rawFixture, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contracts", "fixtures", "context-occupancy-single-step-vectors.json"))
		if err != nil {
			t.Fatalf("read shared vectors: %v", err)
		}
		var fixture struct {
			Vectors []sharedVector `json:"vectors"`
		}
		if err := json.Unmarshal(rawFixture, &fixture); err != nil {
			t.Fatalf("decode shared vectors: %v", err)
		}
		if len(fixture.Vectors) < 3 {
			t.Fatalf("expected at least 3 shared vectors, got %d", len(fixture.Vectors))
		}
		for _, vec := range fixture.Vectors {
			t.Run(vec.ID, func(t *testing.T) {
				payloads := []struct {
					name string
					raw  json.RawMessage
				}{{name: "current_wire", raw: vec.WireUsageUpdated}}
				if len(vec.LegacyUnverifiedWireUsageUpdated) > 0 {
					payloads = append(payloads, struct {
						name string
						raw  json.RawMessage
					}{name: "legacy_unverified_wire", raw: vec.LegacyUnverifiedWireUsageUpdated})
				}
				diag, err := json.Marshal([]map[string]any{{
					"type":   vec.RuntimeType,
					"status": "ready",
					"models": []map[string]any{{
						"id":             vec.ConfiguredModel,
						"context_window": vec.ContextWindow,
						"link":           "subscription",
					}},
				}})
				if err != nil {
					t.Fatal(err)
				}
				for _, payload := range payloads {
					normalized, normErr := normalizeOfferedPresentationEvent(payload.raw)
					if normErr != nil {
						t.Fatalf("%s normalizeOfferedPresentationEvent failed: %v", payload.name, normErr)
					}
					got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
						AgentActorID:       "actor_vec",
						RuntimeType:        vec.RuntimeType,
						RuntimeModel:       vec.ConfiguredModel,
						RuntimeDiagnostics: diag,
						HasContext:         true,
						HasSession:         true,
						Runs: []RoomContextRunUsageRow{{
							RunID:      "run_vec",
							Status:     "succeeded",
							FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
							Usage:      vec.PersistedRunUsage,
						}},
						UsageUpdatedByRunID: map[string][]byte{
							"run_vec": normalized.Payload,
						},
					})
					if string(got.Availability) != vec.ExpectedAvailability {
						t.Fatalf("%s availability = %q, want %q (last=%+v)", payload.name, got.Availability, vec.ExpectedAvailability, got.LastUsage)
					}
					if vec.ExpectedAvailability == "exact" {
						if got.LastUsage == nil || got.LastUsage.ContextUsedTokens != vec.ExpectedContextUsedTokens {
							t.Fatalf("%s LastUsage = %+v, want ContextUsedTokens=%d", payload.name, got.LastUsage, vec.ExpectedContextUsedTokens)
						}
						if got.LastUsage.OccupancyPct == nil || *got.LastUsage.OccupancyPct != vec.ExpectedOccupancyPct {
							t.Fatalf("%s OccupancyPct = %v, want %v", payload.name, got.LastUsage.OccupancyPct, vec.ExpectedOccupancyPct)
						}
					} else if got.LastUsage != nil {
						t.Fatalf("%s expected nil LastUsage, got %+v", payload.name, got.LastUsage)
					}
				}
			})
		}
	})

	t.Run("p2_3_codex_compaction_forbids_pre_compaction_cumulative_backfill_and_stale_usage_updated", func(t *testing.T) {
		codexDiag := []byte(`[{"type":"codex","status":"ready","models":[{"id":"gpt-5.4","context_window":1000000,"link":"subscription"}]}]`)

		// Compaction occurred and Daemon omitted LastUsage: must NOT backfill pre-compaction cumulative 500K
		// and must NOT resurrect pre-compaction 200K from usage.updated.
		compactedNoLast := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_codex",
			RuntimeType:        "codex",
			RuntimeModel:       "gpt-5.4",
			RuntimeDiagnostics: codexDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_codex_compacted",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gpt-5.4","provider":"openai","input":95000,"cache_read":400000,"cache_write":0,"output":5000,"compaction_count":1}]}`),
			}},
			UsageUpdatedByRunID: map[string][]byte{
				"run_codex_compacted": []byte(`{"type":"usage.updated","model":"gpt-5.4","request_count":2,"tool_count":1,"last_usage_source":"native_step","last_usage":{"input":48000,"cache_read":150000,"cache_write":0,"output":2000},"cumulative_usage":{"input":95000,"cache_read":400000,"cache_write":0,"output":5000}}`),
			},
		})
		if compactedNoLast.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || compactedNoLast.LastUsage != nil {
			t.Fatalf("expected compacted Codex run without Last to fail closed (never backfill 500K or resurrect 200K), got availability=%q last=%+v", compactedNoLast.Availability, compactedNoLast.LastUsage)
		}
		if compactedNoLast.SessionUsage == nil || compactedNoLast.SessionUsage.TotalTokens != 500_000 {
			t.Fatalf("expected session totals 500000 preserved, got %+v", compactedNoLast.SessionUsage)
		}

		// When a genuine post-compaction step produced explicit Last (45K), exact occupancy is preserved.
		compactedWithPostLast := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID:       "actor_codex",
			RuntimeType:        "codex",
			RuntimeModel:       "gpt-5.4",
			RuntimeDiagnostics: codexDiag,
			HasContext:         true,
			HasSession:         true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_codex_post",
				Status:     "succeeded",
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
				Usage:      []byte(`{"op_1":[{"model":"gpt-5.4","provider":"openai","input":119000,"cache_read":420000,"cache_write":0,"output":6000,"compaction_count":1,"last":{"input":24000,"cache_read":20000,"cache_write":0,"output":1000}}]}`),
			}},
		})
		if compactedWithPostLast.Availability != httpapi.RoomContextTelemetryAvailabilityExact || compactedWithPostLast.LastUsage == nil || compactedWithPostLast.LastUsage.ContextUsedTokens != 45_000 {
			t.Fatalf("expected compacted Codex run with explicit post-compaction Last=45000 to stay exact, got availability=%q last=%+v", compactedWithPostLast.Availability, compactedWithPostLast.LastUsage)
		}
	})
}

func TestRoomContextAfterManualCompaction(t *testing.T) {
	input := RoomAgentContextTelemetryInput{
		AgentActorID: "actor-a", RuntimeType: "codex", RuntimeModel: "test-model", HasContext: true, HasSession: true,
		RuntimeDiagnostics: []byte(`[{"type":"codex","status":"ready","models":[{"id":"test-model","context_window":10000}]}]`),
		CompactionState:    []byte(`{"succeeded_runs":0,"notice_pending":true,"post_tokens":2400,"threshold_percent":75,"threshold_window":10000}`),
	}
	got := BuildRoomAgentContextTelemetry(input)
	if got.CompactionThresholdTokens == nil || *got.CompactionThresholdTokens != 7500 || got.LastUsage == nil || got.LastUsage.ContextUsedTokens != 2400 || got.LastUsage.OccupancyPct == nil || *got.LastUsage.OccupancyPct != 24 {
		t.Fatalf("post-compaction telemetry: %+v", got)
	}
	input.CompactionState = []byte(`{"succeeded_runs":0,"notice_pending":true}`)
	got = BuildRoomAgentContextTelemetry(input)
	if got.LastUsage != nil || got.Availability == "exact" {
		t.Fatalf("missing post tokens: %+v", got)
	}
}
