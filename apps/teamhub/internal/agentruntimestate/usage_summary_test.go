package agentruntimestate

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBuildTenantUsageSummaryAggregatesKPIsDailyBreakdownsAndFailures(t *testing.T) {
	now := time.Date(2026, 12, 12, 14, 0, 0, 0, time.UTC)
	dayYesterday := now.Add(-24 * time.Hour)

	cloudUsage, err := json.Marshal(map[string][]RunUsage{
		"op_cloud": {{
			Model:           "claude-sonnet-4-5",
			Provider:        "anthropic",
			RunTokenCounts:  RunTokenCounts{Input: 1000, CacheRead: 4000, CacheWrite: 500, Output: 500},
			CompactionCount: int64Ptr(1),
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	localUsage, err := json.Marshal(map[string][]RunUsage{
		"op_local": {{
			Model:          "localmodels-lib-omlx-qwen/qwen3-32b",
			Provider:       "pi",
			RunTokenCounts: RunTokenCounts{Input: 800, CacheRead: 3200, CacheWrite: 0, Output: 400},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	failedTerminal := []byte(`{"type":"failed","failure":{"code":"rate_limited","detail":"HTTP 429 too many requests"}}`)

	summary := BuildTenantUsageSummary(TenantUsageSummaryInput{
		TenantID: "tenant_1",
		Range:    httpapi.TenantUsageSummaryRange7d,
		Now:      now,
		Runs: []TenantUsageRunRow{
			{
				RunID:            "run_1",
				AgentActorID:     "agent_a",
				AgentDisplayName: "Another Me",
				EffectiveRoomID:  "room_1",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "succeeded",
				Usage:            cloudUsage,
				CreatedAt:        pgtype.Timestamptz{Time: now.Add(-30 * time.Minute), Valid: true},
				StartedAt:        pgtype.Timestamptz{Time: now.Add(-30 * time.Minute), Valid: true},
				FinishedAt:       pgtype.Timestamptz{Time: now.Add(-29 * time.Minute), Valid: true},
			},
			{
				RunID:            "run_2",
				AgentActorID:     "agent_b",
				AgentDisplayName: "Local Builder",
				EffectiveRoomID:  "room_2",
				RuntimeType:      "pi",
				RuntimeModel:     "localmodels-lib-omlx-qwen/qwen3-32b",
				Status:           "succeeded",
				Usage:            localUsage,
				CreatedAt:        pgtype.Timestamptz{Time: dayYesterday, Valid: true},
				StartedAt:        pgtype.Timestamptz{Time: dayYesterday, Valid: true},
				FinishedAt:       pgtype.Timestamptz{Time: dayYesterday.Add(15 * time.Second), Valid: true},
			},
			{
				RunID:            "run_3",
				AgentActorID:     "agent_a",
				AgentDisplayName: "Another Me",
				EffectiveRoomID:  "room_1",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "failed",
				Terminal:         failedTerminal,
				CreatedAt:        pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true},
				StartedAt:        pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true},
				FinishedAt:       pgtype.Timestamptz{Time: now.Add(-9 * time.Minute), Valid: true},
			},
			{
				RunID:            "run_4",
				AgentActorID:     "agent_b",
				AgentDisplayName: "Local Builder",
				EffectiveRoomID:  "room_2",
				RuntimeType:      "pi",
				RuntimeModel:     "localmodels-lib-omlx-qwen/qwen3-32b",
				Status:           "canceled",
				CreatedAt:        pgtype.Timestamptz{Time: now.Add(-5 * time.Minute), Valid: true},
			},
		},
	})

	if summary.TenantId != "tenant_1" || summary.Range != httpapi.TenantUsageSummaryRange7d {
		t.Fatalf("unexpected header: %+v", summary)
	}
	if len(summary.Daily) != 7 {
		t.Fatalf("len(Daily) = %d, want 7", len(summary.Daily))
	}
	if summary.Kpi.TotalTokens != 10400 || summary.Kpi.CloudTokens != 6000 || summary.Kpi.LocalTokens != 4400 {
		t.Fatalf("unexpected token KPIs: %+v", summary.Kpi)
	}
	if summary.Kpi.CacheReadTokens != 7200 || summary.Kpi.CompactionCount != 1 {
		t.Fatalf("unexpected cache/compaction KPIs: %+v", summary.Kpi)
	}
	if summary.Kpi.TotalRuns != 4 || summary.Kpi.SucceededRuns != 2 || summary.Kpi.FailedRuns != 1 || summary.Kpi.CanceledRuns != 1 {
		t.Fatalf("unexpected run KPIs: %+v", summary.Kpi)
	}
	if summary.Kpi.EstimatedCloudCostUsd <= 0 || summary.Kpi.LocalSavingsUsd <= 0 {
		t.Fatalf("expected positive cloud cost and local savings: %+v", summary.Kpi)
	}
	if len(summary.ByAgent) != 2 || summary.ByAgent[0].AgentActorId != "agent_a" || summary.ByAgent[1].LocalSharePct != 100 {
		t.Fatalf("unexpected ByAgent: %+v", summary.ByAgent)
	}
	if len(summary.ByModel) != 2 || summary.ByModel[0].IsLocal || !summary.ByModel[1].IsLocal {
		t.Fatalf("unexpected ByModel: %+v", summary.ByModel)
	}
	if len(summary.ByFailureCode) != 1 || summary.ByFailureCode[0].Code != "rate_limited" || summary.ByFailureCode[0].Count != 1 {
		t.Fatalf("unexpected ByFailureCode: %+v", summary.ByFailureCode)
	}
	if summary.RecentRuns == nil || len(*summary.RecentRuns) != 4 {
		t.Fatalf("unexpected RecentRuns: %+v", summary.RecentRuns)
	}
	todayBucket := summary.Daily[6]
	if todayBucket.Date != "2026-12-12" || todayBucket.CloudCachedTokens != 4000 || todayBucket.CloudUncachedTokens != 1500 || todayBucket.OutputTokens != 500 || todayBucket.Failures != 1 {
		t.Fatalf("unexpected today bucket: %+v", todayBucket)
	}
	yesterdayBucket := summary.Daily[5]
	if yesterdayBucket.Date != "2026-12-11" || yesterdayBucket.LocalTokens != 4000 || yesterdayBucket.OutputTokens != 400 {
		t.Fatalf("unexpected yesterday bucket: %+v", yesterdayBucket)
	}
}

func TestNormalizeOfferedPresentationEventAcceptsUsageUpdated(t *testing.T) {
	validPayload := []byte(`{
		"type": "usage.updated",
		"model": "localmodels-lib-omlx-qwen/qwen3-32b",
		"granularity": "delta",
		"started_at_unix_ms": 1000,
		"first_item_at_unix_ms": 1250,
		"responded_at_unix_ms": 2200,
		"last_usage": {"input": 500, "cache_read": 1500, "cache_write": 0, "output": 100},
		"cumulative_usage": {"input": 500, "cache_read": 1500, "cache_write": 0, "output": 100},
		"request_count": 1,
		"tool_count": 2,
		"tool_error_count": 0,
		"tool_total_ms": 420,
		"kv_hit_ratio": 0.75,
		"cumulative_kv_hit_ratio": 0.75,
		"kv_degraded_reason": "prefix_eviction",
		"final": true,
		"steps": [{
			"sequence": 1,
			"granularity": "delta",
			"started_at_unix_ms": 1000,
			"first_item_at_unix_ms": 1250,
			"responded_at_unix_ms": 2200,
			"usage": {"input": 500, "cache_read": 1500, "cache_write": 0, "output": 100}
		}]
	}`)
	normalized, err := normalizeOfferedPresentationEvent(validPayload)
	if err != nil {
		t.Fatalf("normalizeOfferedPresentationEvent valid usage.updated failed: %v", err)
	}
	if normalized.EventType != "usage.updated" {
		t.Fatalf("EventType = %q, want usage.updated", normalized.EventType)
	}

	invalidRatio := []byte(`{
		"type": "usage.updated",
		"last_usage": {"input": 10, "cache_read": 0, "cache_write": 0, "output": 5},
		"cumulative_usage": {"input": 10, "cache_read": 0, "cache_write": 0, "output": 5},
		"request_count": 1,
		"tool_count": 0,
		"tool_error_count": 0,
		"tool_total_ms": 0,
		"kv_hit_ratio": 1.5
	}`)
	if _, err := normalizeOfferedPresentationEvent(invalidRatio); err == nil {
		t.Fatal("expected out-of-range kv_hit_ratio to be rejected")
	}
}

func TestBuildRoomAgentContextTelemetryAppliesPersistedUsageUpdatedKV(t *testing.T) {
	now := time.Now().UTC()
	runUsage, _ := json.Marshal(map[string][]RunUsage{
		"op_1": {{
			Model:          "localmodels-lib-omlx-qwen/qwen3-32b",
			Provider:       "pi",
			RunTokenCounts: RunTokenCounts{Input: 1600, CacheRead: 400, CacheWrite: 0, Output: 200},
			Last:           &RunTokenCounts{Input: 1600, CacheRead: 400, CacheWrite: 0, Output: 200},
		}},
	})
	entry := BuildRoomAgentContextTelemetry(RoomAgentContextTelemetryInput{
		AgentActorID: "agent_pi",
		RuntimeType:  "pi",
		RuntimeModel: "localmodels-lib-omlx-qwen/qwen3-32b",
		HasContext:   true,
		HasSession:   true,
		Runs: []RoomContextRunUsageRow{{
			RunID:      "run_pi_1",
			Status:     "succeeded",
			Usage:      runUsage,
			CreatedAt:  pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			FinishedAt: pgtype.Timestamptz{Time: now, Valid: true},
		}},
		LatestUsageUpdatedPayload: []byte(`{"type":"usage.updated","kv_hit_ratio":0.2,"cumulative_kv_hit_ratio":0.55,"kv_degraded_reason":"prefix_eviction"}`),
	})
	if entry.LastUsage == nil || entry.LastUsage.KvDegradedReason == nil || *entry.LastUsage.KvDegradedReason != "prefix_eviction" {
		t.Fatalf("expected persisted KV degraded reason on LastUsage, got %+v", entry.LastUsage)
	}
	if entry.LastUsage.KvHitRatio == nil || *entry.LastUsage.KvHitRatio != 0.2 {
		t.Fatalf("expected KvHitRatio=0.2, got %+v", entry.LastUsage)
	}
}

func int64Ptr(v int64) *int64 { return &v }
