package agentruntimestate

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestResolvePromptCacheTelemetryHonestyRules(t *testing.T) {
	turnTime := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)

	t.Run("exact server-reported 1h TTL from usage.updated", func(t *testing.T) {
		expires := turnTime.Add(time.Hour).Format(time.RFC3339)
		payload := []byte(`{"type":"usage.updated","prompt_cache_expires_at":"` + expires + `","prompt_cache_estimated":false,"prompt_cache_tokens":24000,"prompt_cache_ttl_seconds":3600}`)
		got := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
			IsLocal:               false,
			Availability:          httpapi.RoomContextTelemetryAvailabilityExact,
			Provider:              "anthropic",
			RuntimeType:           "claude",
			Model:                 "claude-sonnet-4-5",
			CacheReadTokens:       20000,
			CacheWriteTokens:      4000,
			LastTurnAt:            turnTime,
			HasLastTurnTime:       true,
			PersistedUsageUpdated: payload,
		})
		if got == nil {
			t.Fatal("expected exact prompt cache telemetry, got nil")
		}
		if got.Estimated {
			t.Fatalf("Estimated = true, want false")
		}
		if got.TTLSeconds != 3600 {
			t.Fatalf("TTLSeconds = %d, want 3600", got.TTLSeconds)
		}
		if got.Tokens != 24000 {
			t.Fatalf("Tokens = %d, want 24000", got.Tokens)
		}
		if !got.ExpiresAt.Equal(turnTime.Add(time.Hour)) {
			t.Fatalf("ExpiresAt = %v, want %v", got.ExpiresAt, turnTime.Add(time.Hour))
		}
	})

	t.Run("conservative minimum retention for Anthropic and OpenAI", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			provider    string
			runtimeType string
			model       string
		}{
			{name: "anthropic", provider: "anthropic", runtimeType: "claude", model: "claude-sonnet-4-5"},
			{name: "openai", provider: "openai", runtimeType: "codex", model: "gpt-5"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				got := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
					IsLocal:          false,
					Availability:     httpapi.RoomContextTelemetryAvailabilityExact,
					Provider:         tc.provider,
					RuntimeType:      tc.runtimeType,
					Model:            tc.model,
					CacheReadTokens:  12000,
					CacheWriteTokens: 1500,
					LastTurnAt:       turnTime,
					HasLastTurnTime:  true,
				})
				if got == nil {
					t.Fatalf("%s: expected conservative prompt cache telemetry, got nil", tc.name)
				}
				if !got.Estimated || got.TTLSeconds != 300 || got.Tokens != 13500 {
					t.Fatalf("%s: unexpected result %+v", tc.name, got)
				}
				if !got.ExpiresAt.Equal(turnTime.Add(5 * time.Minute)) {
					t.Fatalf("%s: ExpiresAt = %v, want %v", tc.name, got.ExpiresAt, turnTime.Add(5*time.Minute))
				}
			})
		}
	})

	t.Run("omitted for local models, unknown providers, or zero cached tokens", func(t *testing.T) {
		cases := []PromptCacheTelemetryInput{
			{
				IsLocal:         true,
				Availability:    httpapi.RoomContextTelemetryAvailabilityExact,
				Provider:        "pi",
				RuntimeType:     "pi",
				Model:           "localmodels-lib-omlx-qwen/qwen3-32b",
				CacheReadTokens: 10000,
				LastTurnAt:      turnTime,
				HasLastTurnTime: true,
			},
			{
				IsLocal:         false,
				Availability:    httpapi.RoomContextTelemetryAvailabilityExact,
				Provider:        "ollama",
				RuntimeType:     "pi",
				Model:           "ollama/llama3.3",
				CacheReadTokens: 8000,
				LastTurnAt:      turnTime,
				HasLastTurnTime: true,
			},
			{
				IsLocal:         false,
				Availability:    httpapi.RoomContextTelemetryAvailabilityExact,
				Provider:        "lmstudio",
				RuntimeType:     "pi",
				Model:           "lm-studio/qwen",
				CacheReadTokens: 8000,
				LastTurnAt:      turnTime,
				HasLastTurnTime: true,
			},
			{
				IsLocal:         false,
				Availability:    httpapi.RoomContextTelemetryAvailabilityExact,
				Provider:        "custom-vendor",
				RuntimeType:     "cursor",
				Model:           "mystery-model-v1",
				CacheReadTokens: 8000,
				LastTurnAt:      turnTime,
				HasLastTurnTime: true,
			},
			{
				IsLocal:          false,
				Availability:     httpapi.RoomContextTelemetryAvailabilityExact,
				Provider:         "anthropic",
				RuntimeType:      "claude",
				Model:            "claude-sonnet-4-5",
				CacheReadTokens:  0,
				CacheWriteTokens: 0,
				LastTurnAt:       turnTime,
				HasLastTurnTime:  true,
			},
		}
		for i, input := range cases {
			if got := ResolvePromptCacheTelemetry(input); got != nil {
				t.Fatalf("case %d: expected nil, got %+v", i, got)
			}
		}
	})
}

func TestBuildRoomAgentContextTelemetryPromptCacheEndToEnd(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	runUsage, err := json.Marshal(map[string][]RunUsage{
		"op_1": {{
			Model:          "claude-sonnet-4-5",
			Provider:       "anthropic",
			RunTokenCounts: RunTokenCounts{Input: 1000, CacheRead: 18000, CacheWrite: 2000, Output: 500},
			Last:           &RunTokenCounts{Input: 1000, CacheRead: 18000, CacheWrite: 2000, Output: 500},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	got := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID: "actor_claude",
		RuntimeType:  "claude",
		RuntimeModel: "claude-sonnet-4-5",
		HasContext:   true,
		HasSession:   true,
		Runs: []RoomContextRunUsageRow{{
			RunID:      "run_claude_1",
			Status:     "succeeded",
			Usage:      runUsage,
			CreatedAt:  pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
		}},
	})
	if got.PromptCacheExpiresAt == nil || !got.PromptCacheExpiresAt.Equal(now.Add(5*time.Minute)) {
		t.Fatalf("PromptCacheExpiresAt = %v, want %v", got.PromptCacheExpiresAt, now.Add(5*time.Minute))
	}
	if got.PromptCacheEstimated == nil || !*got.PromptCacheEstimated {
		t.Fatalf("PromptCacheEstimated = %v, want true", got.PromptCacheEstimated)
	}
	if got.PromptCacheTokens == nil || *got.PromptCacheTokens != 20000 {
		t.Fatalf("PromptCacheTokens = %v, want 20000", got.PromptCacheTokens)
	}
	if got.PromptCacheTtlSeconds == nil || *got.PromptCacheTtlSeconds != 300 {
		t.Fatalf("PromptCacheTtlSeconds = %v, want 300", got.PromptCacheTtlSeconds)
	}
}

func TestResolvePromptCacheTelemetryRejectsMismatchedModelOrStep(t *testing.T) {
	turnTime := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	expires := turnTime.Add(time.Hour).Format(time.RFC3339)

	t.Run("omits telemetry when persisted usage.updated model mismatches selected model", func(t *testing.T) {
		payload := []byte(`{"type":"usage.updated","model":"claude-opus-4-5","last_usage":{"input":1000,"cache_read":20000,"cache_write":4000,"output":500},"prompt_cache_expires_at":"` + expires + `","prompt_cache_estimated":false,"prompt_cache_tokens":24000,"prompt_cache_ttl_seconds":3600}`)
		got := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
			IsLocal:               false,
			Availability:          httpapi.RoomContextTelemetryAvailabilityExact,
			Provider:              "anthropic",
			RuntimeType:           "claude",
			Model:                 "claude-sonnet-4-5",
			InputTokens:           1000,
			OutputTokens:          500,
			HasSelectedStepTokens: true,
			CacheReadTokens:       20000,
			CacheWriteTokens:      4000,
			LastTurnAt:            turnTime,
			HasLastTurnTime:       true,
			PersistedUsageUpdated: payload,
		})
		if got != nil {
			t.Fatalf("expected nil on mismatched model, got %+v", got)
		}
	})

	t.Run("omits telemetry when persisted usage.updated step tokens mismatch selected step", func(t *testing.T) {
		payload := []byte(`{"type":"usage.updated","model":"claude-sonnet-4-5","last_usage":{"input":500,"cache_read":8000,"cache_write":1000,"output":200},"prompt_cache_expires_at":"` + expires + `","prompt_cache_estimated":false,"prompt_cache_tokens":9000,"prompt_cache_ttl_seconds":3600}`)
		got := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
			IsLocal:               false,
			Availability:          httpapi.RoomContextTelemetryAvailabilityExact,
			Provider:              "anthropic",
			RuntimeType:           "claude",
			Model:                 "claude-sonnet-4-5",
			InputTokens:           1000,
			OutputTokens:          500,
			HasSelectedStepTokens: true,
			CacheReadTokens:       20000,
			CacheWriteTokens:      4000,
			LastTurnAt:            turnTime,
			HasLastTurnTime:       true,
			PersistedUsageUpdated: payload,
		})
		if got != nil {
			t.Fatalf("expected nil on mismatched step tokens, got %+v", got)
		}
	})

	t.Run("attaches cleanly when persisted usage.updated model and step both match", func(t *testing.T) {
		payload := []byte(`{"type":"usage.updated","model":"claude-sonnet-4-5","last_usage":{"input":1000,"cache_read":20000,"cache_write":4000,"output":500},"prompt_cache_expires_at":"` + expires + `","prompt_cache_estimated":false,"prompt_cache_tokens":24000,"prompt_cache_ttl_seconds":3600}`)
		got := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
			IsLocal:               false,
			Availability:          httpapi.RoomContextTelemetryAvailabilityExact,
			Provider:              "anthropic",
			RuntimeType:           "claude",
			Model:                 "claude-sonnet-4-5",
			InputTokens:           1000,
			OutputTokens:          500,
			HasSelectedStepTokens: true,
			CacheReadTokens:       20000,
			CacheWriteTokens:      4000,
			LastTurnAt:            turnTime,
			HasLastTurnTime:       true,
			PersistedUsageUpdated: payload,
		})
		if got == nil || got.TTLSeconds != 3600 || got.Estimated || got.Tokens != 24000 {
			t.Fatalf("expected matching exact 1h telemetry, got %+v", got)
		}
	})

	t.Run("BuildRoomAgentContextTelemetry binds persisted prompt cache to selected model and step", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		runUsage, err := json.Marshal(map[string][]RunUsage{
			"op_1": {
				{
					Model:          "claude-sonnet-4-5",
					Provider:       "anthropic",
					RunTokenCounts: RunTokenCounts{Input: 1000, CacheRead: 18000, CacheWrite: 2000, Output: 500},
					Last:           &RunTokenCounts{Input: 1000, CacheRead: 18000, CacheWrite: 2000, Output: 500},
				},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		mismatchedPayload := []byte(`{"type":"usage.updated","model":"claude-haiku-4-5","last_usage":{"input":1000,"cache_read":18000,"cache_write":2000,"output":500},"prompt_cache_expires_at":"` + now.Add(time.Hour).Format(time.RFC3339) + `","prompt_cache_estimated":false,"prompt_cache_tokens":20000,"prompt_cache_ttl_seconds":3600}`)
		gotMismatch := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID: "actor_claude",
			RuntimeType:  "claude",
			RuntimeModel: "claude-sonnet-4-5",
			HasContext:   true,
			HasSession:   true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_mismatch",
				Status:     "succeeded",
				Usage:      runUsage,
				CreatedAt:  pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
			}},
			UsageUpdatedByRunID: map[string][]byte{"run_mismatch": mismatchedPayload},
		})
		if gotMismatch.PromptCacheExpiresAt != nil || gotMismatch.PromptCacheTtlSeconds != nil {
			t.Fatalf("expected nil prompt cache when persisted model mismatches, got expires=%v ttl=%v", gotMismatch.PromptCacheExpiresAt, gotMismatch.PromptCacheTtlSeconds)
		}

		matchingPayload := []byte(`{"type":"usage.updated","model":"claude-sonnet-4-5","last_usage":{"input":1000,"cache_read":18000,"cache_write":2000,"output":500},"prompt_cache_expires_at":"` + now.Add(time.Hour).Format(time.RFC3339) + `","prompt_cache_estimated":false,"prompt_cache_tokens":20000,"prompt_cache_ttl_seconds":3600}`)
		gotMatch := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID: "actor_claude",
			RuntimeType:  "claude",
			RuntimeModel: "claude-sonnet-4-5",
			HasContext:   true,
			HasSession:   true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_match",
				Status:     "succeeded",
				Usage:      runUsage,
				CreatedAt:  pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
			}},
			UsageUpdatedByRunID: map[string][]byte{"run_match": matchingPayload},
		})
		if gotMatch.PromptCacheTtlSeconds == nil || *gotMatch.PromptCacheTtlSeconds != 3600 || gotMatch.PromptCacheEstimated == nil || *gotMatch.PromptCacheEstimated {
			t.Fatalf("expected matching exact 1h telemetry, got %+v", gotMatch)
		}
	})

	t.Run("Routine model override omits prompt cache under configured active model even without live event", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		opusRunUsage, err := json.Marshal(map[string][]RunUsage{
			"op_1": {
				{
					Model:          "claude-opus-4-6",
					Provider:       "anthropic",
					RunTokenCounts: RunTokenCounts{Input: 1000, CacheRead: 40000, CacheWrite: 4000, Output: 500},
					Last:           &RunTokenCounts{Input: 1000, CacheRead: 40000, CacheWrite: 4000, Output: 500},
				},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		// No persisted usage.updated event: Agent is configured for Sonnet,
		// Routine ran on Opus -> must NOT surface Opus cache under Sonnet.
		gotNoLive := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID: "actor_claude",
			RuntimeType:  "claude",
			RuntimeModel: "claude-sonnet-4-5",
			HasContext:   true,
			HasSession:   true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_routine_opus",
				Status:     "succeeded",
				Usage:      opusRunUsage,
				CreatedAt:  pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
			}},
		})
		if gotNoLive.Model == nil || *gotNoLive.Model != "claude-sonnet-4-5" {
			t.Fatalf("expected active configured model claude-sonnet-4-5, got %v", gotNoLive.Model)
		}
		if gotNoLive.PromptCacheExpiresAt != nil || gotNoLive.PromptCacheTtlSeconds != nil || gotNoLive.PromptCacheTokens != nil {
			t.Fatalf("expected nil prompt cache when Routine overrode configured model without live event, got expires=%v ttl=%v tokens=%v",
				gotNoLive.PromptCacheExpiresAt, gotNoLive.PromptCacheTtlSeconds, gotNoLive.PromptCacheTokens)
		}

		// Even with persisted usage.updated matching Opus, must NOT circularly
		// pass against Opus and attach under Sonnet.
		opusPersisted := []byte(`{"type":"usage.updated","model":"claude-opus-4-6","last_usage":{"input":1000,"cache_read":40000,"cache_write":4000,"output":500},"prompt_cache_expires_at":"` + now.Add(time.Hour).Format(time.RFC3339) + `","prompt_cache_estimated":false,"prompt_cache_tokens":44000,"prompt_cache_ttl_seconds":3600}`)
		gotWithLive := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
			AgentActorID: "actor_claude",
			RuntimeType:  "claude",
			RuntimeModel: "claude-sonnet-4-5",
			HasContext:   true,
			HasSession:   true,
			Runs: []RoomContextRunUsageRow{{
				RunID:      "run_routine_opus",
				Status:     "succeeded",
				Usage:      opusRunUsage,
				CreatedAt:  pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
				FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
			}},
			UsageUpdatedByRunID: map[string][]byte{"run_routine_opus": opusPersisted},
		})
		if gotWithLive.PromptCacheExpiresAt != nil || gotWithLive.PromptCacheTtlSeconds != nil || gotWithLive.PromptCacheTokens != nil {
			t.Fatalf("expected nil prompt cache when Routine persisted Opus event mismatches configured Sonnet model, got expires=%v ttl=%v tokens=%v",
				gotWithLive.PromptCacheExpiresAt, gotWithLive.PromptCacheTtlSeconds, gotWithLive.PromptCacheTokens)
		}
	})

	t.Run("explicit zero prompt_cache_tokens is honored instead of substituting positive fallback", func(t *testing.T) {
		explicitZeroWithExpiry := []byte(`{"type":"usage.updated","model":"claude-sonnet-4-5","last_usage":{"input":1000,"cache_read":20000,"cache_write":4000,"output":500},"prompt_cache_expires_at":"` + expires + `","prompt_cache_estimated":false,"prompt_cache_tokens":0,"prompt_cache_ttl_seconds":3600}`)
		if got := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
			Availability:          httpapi.RoomContextTelemetryAvailabilityExact,
			Provider:              "anthropic",
			RuntimeType:           "claude",
			Model:                 "claude-sonnet-4-5",
			InputTokens:           1000,
			OutputTokens:          500,
			HasSelectedStepTokens: true,
			CacheReadTokens:       20000,
			CacheWriteTokens:      4000,
			LastTurnAt:            turnTime,
			HasLastTurnTime:       true,
			PersistedUsageUpdated: explicitZeroWithExpiry,
		}); got != nil {
			t.Fatalf("expected nil when prompt_cache_tokens is explicitly 0, got %+v", got)
		}

		omittedTokensWithExpiry := []byte(`{"type":"usage.updated","model":"claude-sonnet-4-5","last_usage":{"input":1000,"cache_read":20000,"cache_write":4000,"output":500},"prompt_cache_expires_at":"` + expires + `","prompt_cache_estimated":false,"prompt_cache_ttl_seconds":3600}`)
		gotOmitted := ResolvePromptCacheTelemetry(PromptCacheTelemetryInput{
			Availability:          httpapi.RoomContextTelemetryAvailabilityExact,
			Provider:              "anthropic",
			RuntimeType:           "claude",
			Model:                 "claude-sonnet-4-5",
			InputTokens:           1000,
			OutputTokens:          500,
			HasSelectedStepTokens: true,
			CacheReadTokens:       20000,
			CacheWriteTokens:      4000,
			LastTurnAt:            turnTime,
			HasLastTurnTime:       true,
			PersistedUsageUpdated: omittedTokensWithExpiry,
		})
		if gotOmitted == nil || gotOmitted.Tokens != 24000 || gotOmitted.TTLSeconds != 3600 {
			t.Fatalf("expected omitted prompt_cache_tokens to fall back to 24000, got %+v", gotOmitted)
		}
	})
}
