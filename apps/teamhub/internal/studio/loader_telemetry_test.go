package studio

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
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

func TestStudioContextTelemetryMatchesRoomDegradationRules(t *testing.T) {
	now := time.Date(2026, 12, 16, 18, 0, 0, 0, time.UTC)
	agyDiag := []byte(`[{"type":"antigravity","status":"ready","models":[{"id":"gemini-4-neon","context_window":1000000}]}]`)
	claudeDiag := []byte(`[{"type":"claude","status":"ready","models":[{"id":"claude-sonnet-4-6","context_window":200000}]}]`)
	byorDiag := []byte(`[{"type":"gemini","status":"ready","models":[{"id":"gemini-2.5-pro","context_window":1000000}]}]`)

	cases := []struct {
		name            string
		runtimeType     string
		model           string
		contextWindow   int64
		diag            []byte
		usageRaw        []byte
		usageUpdatedRaw []byte
		lookupFailed    bool
		wantPct         *float64
	}{
		{
			name:            "under_window_1req_6tool_dirty_last_degrades_like_room",
			runtimeType:     "antigravity",
			model:           "gemini-4-neon",
			contextWindow:   1_000_000,
			diag:            agyDiag,
			usageRaw:        []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			usageUpdatedRaw: []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":1,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}`),
			wantPct:         nil,
		},
		{
			name:            "under_window_2req_6tool_legacy_explicit_804k_total_1204k_degrades_like_room",
			runtimeType:     "antigravity",
			model:           "gemini-4-neon",
			contextWindow:   1_000_000,
			diag:            agyDiag,
			usageRaw:        []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":60000,"cache_read":1140000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			usageUpdatedRaw: []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":2,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":60000,"cache_read":1140000,"cache_write":0,"output":4000}}`),
			wantPct:         nil,
		},
		{
			name:            "mixed_version_scrubbed_usage_updated_still_degrades_dirty_explicit_last",
			runtimeType:     "antigravity",
			model:           "gemini-4-neon",
			contextWindow:   1_000_000,
			diag:            agyDiag,
			usageRaw:        []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":60000,"cache_read":1140000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			usageUpdatedRaw: []byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":2,"tool_count":6,"last_usage":{"input":0,"cache_read":0,"cache_write":0,"output":0},"cumulative_usage":{"input":60000,"cache_read":1140000,"cache_write":0,"output":4000}}`),
			wantPct:         nil,
		},
		{
			name:          "lookup_failed_degrades_acp_fail_closed",
			runtimeType:   "antigravity",
			model:         "gemini-4-neon",
			contextWindow: 1_000_000,
			diag:          agyDiag,
			usageRaw:      []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
			lookupFailed:  true,
			wantPct:       nil,
		},
		{
			name:            "legitimate_claude_single_step_parallel_multi_tool_matches_room",
			runtimeType:     "claude",
			model:           "claude-sonnet-4-6",
			contextWindow:   200_000,
			diag:            claudeDiag,
			usageRaw:        []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":10000,"cache_read":108000,"cache_write":0,"output":2000,"last":{"input":10000,"cache_read":108000,"cache_write":0,"output":2000}}]}`),
			usageUpdatedRaw: []byte(`{"type":"usage.updated","model":"claude-sonnet-4-6","request_count":1,"tool_count":3,"last_usage":{"input":10000,"cache_read":108000,"cache_write":0,"output":2000},"cumulative_usage":{"input":10000,"cache_read":108000,"cache_write":0,"output":2000}}`),
			wantPct:         float64Ptr(60.0),
		},
		{
			name:            "byor_used_only_with_tools_matches_room",
			runtimeType:     "gemini",
			model:           "gemini-2.5-pro",
			contextWindow:   1_000_000,
			diag:            byorDiag,
			usageRaw:        []byte(`{"op_1":[{"model":"gemini-2.5-pro","provider":"gemini","input":180000,"cache_read":0,"cache_write":0,"output":0,"last":{"input":180000,"cache_read":0,"cache_write":0,"output":0}}]}`),
			usageUpdatedRaw: []byte(`{"type":"usage.updated","model":"gemini-2.5-pro","request_count":1,"tool_count":4,"last_usage":{"input":180000,"cache_read":0,"cache_write":0,"output":0},"cumulative_usage":{"input":180000,"cache_read":0,"cache_write":0,"output":0}}`),
			wantPct:         float64Ptr(18.0),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			room := agentruntimestate.BuildRoomAgentContextTelemetry(agentruntimestate.RoomAgentContextTelemetryInput{
				AgentActorID:             "actor_test",
				RuntimeType:              tc.runtimeType,
				RuntimeModel:             tc.model,
				RuntimeDiagnostics:       tc.diag,
				HasContext:               true,
				HasSession:               true,
				UsageUpdatedLookupFailed: tc.lookupFailed,
				Runs: []agentruntimestate.RoomContextRunUsageRow{{
					RunID:      "run_1",
					Status:     "succeeded",
					FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
					Usage:      tc.usageRaw,
				}},
				UsageUpdatedByRunID: map[string][]byte{"run_1": tc.usageUpdatedRaw},
			})
			snap := BuildSnapshot(SnapshotInput{
				Now: now,
				Agents: []AgentProfile{{
					ActorID:          "actor_test",
					DisplayName:      "Test Agent",
					LocalRuntimeType: tc.runtimeType,
					RuntimeModel:     tc.model,
					ContextWindow:    tc.contextWindow,
					UpdatedAt:        now,
				}},
				Runs: []RunSignal{{
					RunID:                    "run_1",
					AgentActorID:             "actor_test",
					Status:                   "succeeded",
					UsageRaw:                 tc.usageRaw,
					UsageUpdatedRaw:          tc.usageUpdatedRaw,
					UsageUpdatedLookupFailed: tc.lookupFailed,
					CreatedAt:                now.Add(-time.Minute),
					UpdatedAt:                now,
				}},
			})
			var roomPct *float64
			if room.LastUsage != nil {
				roomPct = room.LastUsage.OccupancyPct
			}
			studioPct := snap.Agents[0].ContextOccupancyPct
			if !reflect.DeepEqual(studioPct, roomPct) {
				t.Fatalf("studio/room mismatch: studio=%v room=%v", studioPct, roomPct)
			}
			if !reflect.DeepEqual(studioPct, tc.wantPct) {
				t.Fatalf("ContextOccupancyPct = %v, want %v", studioPct, tc.wantPct)
			}
		})
	}

	t.Run("attachRunUsageUpdatedPayloadsWith_queries_latest_usage_run_and_marks_failure", func(t *testing.T) {
		runs := []RunSignal{
			{RunID: "run_empty_new", AgentActorID: "a1", UsageRaw: []byte(`{"op_2":[]}`)},
			{RunID: "run_usage_a1", AgentActorID: "a1", UsageRaw: []byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"output":4000,"last":{"input":40000,"cache_read":760000,"output":4000}}]}`)},
			{RunID: "run_older_a1", AgentActorID: "a1", UsageRaw: []byte(`{"op_0":[{"model":"gemini-4-neon","provider":"antigravity","input":1000,"output":100,"last":{"input":1000,"output":100}}]}`)},
		}
		var queried []string
		err := attachRunUsageUpdatedPayloadsWith(runs, func(runIDs []string) (map[string][]byte, error) {
			queried = append([]string(nil), runIDs...)
			return nil, errors.New("db timeout")
		})
		if err == nil {
			t.Fatalf("expected error from failing fetcher")
		}
		if !reflect.DeepEqual(queried, []string{"run_usage_a1"}) {
			t.Fatalf("queried runIDs = %#v, want [run_usage_a1]", queried)
		}
		if runs[0].UsageUpdatedLookupFailed || !runs[1].UsageUpdatedLookupFailed || runs[2].UsageUpdatedLookupFailed {
			t.Fatalf("expected only target run_usage_a1 flagged LookupFailed, got [%v, %v, %v]",
				runs[0].UsageUpdatedLookupFailed, runs[1].UsageUpdatedLookupFailed, runs[2].UsageUpdatedLookupFailed)
		}
	})

	t.Run("p1_3_default_model_alias_window_selection_matches_room", func(t *testing.T) {
		// Default model has 1M context window, actual executed model has 200K window.
		// A dirty 300K reading must be rejected by BOTH Studio and Room (not shown as 30% of 1M),
		// and a valid 100K reading must report 50% of 200K (not 10% of 1M).
		diag := []byte(`[
			{"type":"claude","status":"ready","models":[
				{"id":"claude-opus-4-6[1m]","is_default":true,"context_window":1000000,"link":"subscription"},
				{"id":"claude-sonnet-4-6","is_default":false,"context_window":200000,"link":"subscription"}
			]}
		]`)
		baselineWindow := resolveAgentContextWindow(diag, nil, "claude", "claude-default", "")
		if baselineWindow != 1_000_000 {
			t.Fatalf("baseline default window = %d, want 1000000", baselineWindow)
		}

		subcases := []struct {
			name        string
			configModel string
			usageRaw    []byte
			wantWindow  int64
			wantPct     *float64
		}{
			{
				name:        "dirty_300k_on_actual_200k_model_rejected_under_default_alias",
				configModel: "claude-default",
				usageRaw:    []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":50000,"cache_read":245000,"cache_write":0,"output":5000,"last":{"input":50000,"cache_read":245000,"cache_write":0,"output":5000}}]}`),
				wantWindow:  200_000,
				wantPct:     nil,
			},
			{
				name:        "valid_100k_on_actual_200k_model_shows_50pct_not_10pct",
				configModel: "claude-default",
				usageRaw:    []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":10000,"cache_read":88000,"cache_write":0,"output":2000,"last":{"input":10000,"cache_read":88000,"cache_write":0,"output":2000}}]}`),
				wantWindow:  200_000,
				wantPct:     float64Ptr(50.0),
			},
			{
				name:        "empty_config_model_uses_actual_200k_window",
				configModel: "",
				usageRaw:    []byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":50000,"cache_read":245000,"cache_write":0,"output":5000,"last":{"input":50000,"cache_read":245000,"cache_write":0,"output":5000}}]}`),
				wantWindow:  200_000,
				wantPct:     nil,
			},
		}

		for _, sc := range subcases {
			t.Run(sc.name, func(t *testing.T) {
				room := agentruntimestate.BuildRoomAgentContextTelemetry(agentruntimestate.RoomAgentContextTelemetryInput{
					AgentActorID:       "actor_alias",
					RuntimeType:        "claude",
					RuntimeModel:       sc.configModel,
					RuntimeDiagnostics: diag,
					HasContext:         true,
					HasSession:         true,
					Runs: []agentruntimestate.RoomContextRunUsageRow{{
						RunID:      "run_alias",
						Status:     "succeeded",
						FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
						Usage:      sc.usageRaw,
					}},
				})
				snap := BuildSnapshot(SnapshotInput{
					Now: now,
					Agents: []AgentProfile{{
						ActorID:            "actor_alias",
						DisplayName:        "Alias Agent",
						LocalRuntimeType:   "claude",
						RuntimeModel:       sc.configModel,
						RuntimeDiagnostics: diag,
						ContextWindow:      resolveAgentContextWindow(diag, nil, "claude", sc.configModel, ""),
						UpdatedAt:          now,
					}},
					Runs: []RunSignal{{
						RunID:        "run_alias",
						AgentActorID: "actor_alias",
						Status:       "succeeded",
						UsageRaw:     sc.usageRaw,
						CreatedAt:    now.Add(-time.Minute),
						UpdatedAt:    now,
					}},
				})
				if room.ContextWindow == nil || *room.ContextWindow != sc.wantWindow {
					t.Fatalf("room ContextWindow = %v, want %d", room.ContextWindow, sc.wantWindow)
				}
				if snap.Agents[0].ContextWindow == nil || *snap.Agents[0].ContextWindow != sc.wantWindow {
					t.Fatalf("studio ContextWindow = %v, want %d (must match Room)", snap.Agents[0].ContextWindow, sc.wantWindow)
				}
				var roomPct *float64
				if room.LastUsage != nil {
					roomPct = room.LastUsage.OccupancyPct
				}
				studioPct := snap.Agents[0].ContextOccupancyPct
				if !reflect.DeepEqual(studioPct, roomPct) {
					t.Fatalf("studio/room occupancy mismatch: studio=%v room=%v", studioPct, roomPct)
				}
				if !reflect.DeepEqual(studioPct, sc.wantPct) {
					t.Fatalf("studio ContextOccupancyPct = %v, want %v", studioPct, sc.wantPct)
				}
			})
		}
	})

	t.Run("p2_3_codex_compaction_without_last_never_backfills_pre_compaction_total_in_studio", func(t *testing.T) {
		codexDiag := []byte(`[{"type":"codex","status":"ready","models":[{"id":"gpt-5.4","context_window":1000000,"link":"subscription"}]}]`)
		snap := BuildSnapshot(SnapshotInput{
			Now: now,
			Agents: []AgentProfile{{
				ActorID:            "actor_codex",
				DisplayName:        "Codex",
				LocalRuntimeType:   "codex",
				RuntimeModel:       "gpt-5.4",
				RuntimeDiagnostics: codexDiag,
				ContextWindow:      1_000_000,
				UpdatedAt:          now,
			}},
			Runs: []RunSignal{{
				RunID:           "run_codex_compact",
				AgentActorID:    "actor_codex",
				Status:          "succeeded",
				UsageRaw:        []byte(`{"op_1":[{"model":"gpt-5.4","provider":"openai","input":95000,"cache_read":400000,"cache_write":0,"output":5000,"compaction_count":1}]}`),
				UsageUpdatedRaw: []byte(`{"type":"usage.updated","model":"gpt-5.4","request_count":2,"tool_count":1,"last_usage_source":"native_step","last_usage":{"input":48000,"cache_read":150000,"cache_write":0,"output":2000},"cumulative_usage":{"input":95000,"cache_read":400000,"cache_write":0,"output":5000}}`),
				CreatedAt:       now.Add(-time.Minute),
				UpdatedAt:       now,
			}},
		})
		if snap.Agents[0].ContextOccupancyPct != nil {
			t.Fatalf("expected nil ContextOccupancyPct for compacted Codex op without Last, got %v", *snap.Agents[0].ContextOccupancyPct)
		}
	})
}

func float64Ptr(v float64) *float64 {
	return &v
}
