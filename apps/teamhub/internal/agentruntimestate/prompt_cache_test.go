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
}
