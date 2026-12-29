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

func TestBuildTenantUsageSummaryFromBuckets90dAndExpandedPricing(t *testing.T) {
	now := time.Date(2026, 12, 12, 15, 0, 0, 0, time.UTC)
	day85Ago := time.Date(2026, 9, 18, 0, 0, 0, 0, time.UTC)
	dayToday := time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC)

	summary := BuildTenantUsageSummaryFromBuckets(TenantUsageBucketSummaryInput{
		TenantID: "tenant_90d",
		Range:    httpapi.TenantUsageSummaryRange90d,
		Now:      now,
		Buckets: []TenantUsageBucketRow{
			{
				BucketDay:        pgtype.Date{Time: day85Ago, Valid: true},
				AgentActorID:     "agent_1",
				AgentDisplayName: "Researcher",
				RoomID:           "room_1",
				WorkloadKind:     "chat",
				Provider:         "deepseek",
				Model:            "deepseek-reasoner",
				InputTokens:      1_000_000,
				CacheReadTokens:  1_000_000,
				CacheWriteTokens: 0,
				OutputTokens:     500_000,
				CloudTokens:      2_500_000,
				RunCount:         5,
				SucceededCount:   4,
				FailedCount:      1,
				CompactionCount:  1,
			},
			{
				BucketDay:        pgtype.Date{Time: dayToday, Valid: true},
				AgentActorID:     "",
				RoomID:           "",
				WorkloadKind:     "wiki",
				Provider:         "unknown",
				Model:            "custom-mystery-llm",
				InputTokens:      100_000,
				CacheReadTokens:  0,
				CacheWriteTokens: 0,
				OutputTokens:     50_000,
				CloudTokens:      150_000,
				RunCount:         1,
				SucceededCount:   1,
			},
		},
		FailureCodes: []TenantUsageFailureCodeRow{{Code: "timeout", Count: 1}},
		AgentDurations: []TenantUsageAgentDurationRow{
			{AgentActorID: "agent_1", AvgDurationMs: 2500},
		},
	})

	if summary.Range != httpapi.TenantUsageSummaryRange90d || len(summary.Daily) != 90 {
		t.Fatalf("range=%q len(daily)=%d, want 90d/90", summary.Range, len(summary.Daily))
	}
	if summary.PricingCatalogVersion == nil || *summary.PricingCatalogVersion != CloudPricingCatalogVersion {
		t.Fatalf("pricing_catalog_version = %v, want %s", summary.PricingCatalogVersion, CloudPricingCatalogVersion)
	}
	if summary.Kpi.TotalRuns != 6 || summary.Kpi.SucceededRuns != 5 || summary.Kpi.FailedRuns != 1 {
		t.Fatalf("unexpected KPI runs: %+v", summary.Kpi)
	}
	if len(summary.ByAgent) != 1 || summary.ByAgent[0].AgentActorId != "agent_1" || summary.ByAgent[0].AvgDurationMs != 2500 {
		t.Fatalf("expected only named agent in ByAgent, got %+v", summary.ByAgent)
	}
	if len(summary.ByModel) != 2 {
		t.Fatalf("expected 2 models in ByModel, got %+v", summary.ByModel)
	}
	// DeepSeek Reasoner should match catalog (PricingEstimated nil/false) with explicit cached/uncached cost split.
	ds := summary.ByModel[0]
	if ds.Model != "deepseek-reasoner" || ds.PricingEstimated != nil {
		t.Fatalf("expected explicit catalog match for deepseek-reasoner, got %+v", ds)
	}
	if ds.EstimatedCachedCostUsd == nil || *ds.EstimatedCachedCostUsd != 0.14 {
		t.Fatalf("deepseek cached cost = %v, want 0.14", ds.EstimatedCachedCostUsd)
	}
	// Unknown model should be flagged PricingEstimated=true.
	mystery := summary.ByModel[1]
	if mystery.Model != "custom-mystery-llm" || mystery.PricingEstimated == nil || !*mystery.PricingEstimated {
		t.Fatalf("expected PricingEstimated=true for custom-mystery-llm, got %+v", mystery)
	}
}

func TestBuildTenantUsageSummary53WeekHeatmapAndFiveWayComposition(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	day200Ago := time.Date(2026, 6, 9, 0, 0, 0, 0, time.UTC)
	dayToday := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)

	summary := BuildTenantUsageSummaryFromBuckets(TenantUsageBucketSummaryInput{
		TenantID: "tenant_hm",
		Range:    httpapi.TenantUsageSummaryRange7d,
		Now:      now,
		Buckets: []TenantUsageBucketRow{
			{
				// Outside the 7d range, inside the 371d heatmap window.
				BucketDay:        pgtype.Date{Time: day200Ago, Valid: true},
				AgentActorID:     "agent_1",
				AgentDisplayName: "Architect",
				Provider:         "anthropic",
				Model:            "claude-sonnet-4-5",
				InputTokens:      50_000,
				CacheReadTokens:  150_000,
				CacheWriteTokens: 10_000,
				OutputTokens:     20_000,
				ReasoningTokens:  5_000,
				CloudTokens:      230_000,
				RunCount:         4,
				SucceededCount:   4,
			},
			{
				// Inside the 7d range with matched catalog pricing.
				BucketDay:        pgtype.Date{Time: dayToday, Valid: true},
				AgentActorID:     "agent_1",
				AgentDisplayName: "Architect",
				Provider:         "anthropic",
				Model:            "claude-sonnet-4-5",
				InputTokens:      100_000,
				CacheReadTokens:  1_000_000,
				CacheWriteTokens: 50_000,
				OutputTokens:     40_000,
				ReasoningTokens:  12_000,
				CloudTokens:      1_190_000,
				RunCount:         8,
				SucceededCount:   8,
			},
		},
	})

	if summary.ActivityHeatmap == nil || len(*summary.ActivityHeatmap) != TenantUsageHeatmapDays {
		t.Fatalf("len(ActivityHeatmap) = %v, want %d", summary.ActivityHeatmap, TenantUsageHeatmapDays)
	}
	// KPI and 5-way composition must reflect ONLY the selected 7d range, not day200Ago.
	if summary.Kpi.TotalRuns != 8 {
		t.Fatalf("Kpi.TotalRuns = %d, want 8", summary.Kpi.TotalRuns)
	}
	if summary.TokenComposition == nil {
		t.Fatal("TokenComposition is nil")
	}
	comp := *summary.TokenComposition
	if comp.InputTokens != 100_000 || comp.OutputTokens != 40_000 || comp.ReasoningTokens != 12_000 ||
		comp.CacheReadTokens != 1_000_000 || comp.CacheWriteTokens != 50_000 {
		t.Fatalf("unexpected 5-way TokenComposition: %+v", comp)
	}
	// Claude Sonnet 4: $3.00/M input - $0.30/M cache read = $2.70 saved per 1M cache read tokens.
	if comp.CacheSavingsUsd == nil || *comp.CacheSavingsUsd != 2.7 {
		t.Fatalf("CacheSavingsUsd = %v, want 2.7", comp.CacheSavingsUsd)
	}

	// Verify day200Ago appears in the 53-week heatmap with positive intensity level.
	foundOld := false
	foundToday := false
	for _, cell := range *summary.ActivityHeatmap {
		if cell.Date == "2026-06-09" {
			foundOld = true
			if cell.Tokens != 230_000 || cell.Runs != 4 || cell.Level < 1 || cell.Level > 4 {
				t.Fatalf("unexpected historical heatmap cell: %+v", cell)
			}
		}
		if cell.Date == "2026-12-26" {
			foundToday = true
			if cell.Tokens != 1_190_000 || cell.Runs != 8 || cell.Level != 4 {
				t.Fatalf("unexpected today heatmap cell: %+v", cell)
			}
		}
	}
	if !foundOld || !foundToday {
		t.Fatalf("expected both historical and today cells in heatmap (old=%v today=%v)", foundOld, foundToday)
	}

	// Local-only or unmatched models must return CacheSavingsUsd == nil (never fabricate savings).
	localOnly := BuildTenantUsageSummaryFromBuckets(TenantUsageBucketSummaryInput{
		TenantID: "tenant_local",
		Range:    httpapi.TenantUsageSummaryRange7d,
		Now:      now,
		Buckets: []TenantUsageBucketRow{{
			BucketDay:       pgtype.Date{Time: dayToday, Valid: true},
			Provider:        "pi",
			Model:           "localmodels-lib-omlx-qwen/qwen3-32b",
			InputTokens:     10_000,
			CacheReadTokens: 80_000,
			OutputTokens:    5_000,
			LocalTokens:     95_000,
			RunCount:        2,
			SucceededCount:  2,
		}},
	})
	if localOnly.TokenComposition == nil || localOnly.TokenComposition.CacheSavingsUsd != nil {
		t.Fatalf("expected nil CacheSavingsUsd for local-only models, got %+v", localOnly.TokenComposition)
	}
}

func TestBuildTenantUsageSummaryFallback371DayHeatmapAndRangeIsolation(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	dayToday := now.Add(-1 * time.Hour)
	day120Ago := now.AddDate(0, 0, -120)
	day400Ago := now.AddDate(0, 0, -400)

	makeUsage := func(inTok, cacheRead, outTok int64) []byte {
		raw, err := json.Marshal(map[string][]RunUsage{
			"op_1": {{
				Model:          "claude-sonnet-4-5",
				Provider:       "anthropic",
				RunTokenCounts: RunTokenCounts{Input: inTok, CacheRead: cacheRead, Output: outTok},
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}

	summary := BuildTenantUsageSummary(TenantUsageSummaryInput{
		TenantID: "tenant_fallback",
		Range:    httpapi.TenantUsageSummaryRange7d,
		Now:      now,
		Runs: []TenantUsageRunRow{
			{
				RunID:            "run_recent",
				AgentActorID:     "agent_1",
				AgentDisplayName: "Architect",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "succeeded",
				Usage:            makeUsage(10_000, 40_000, 5_000),
				CreatedAt:        pgtype.Timestamptz{Time: dayToday, Valid: true},
			},
			{
				// Outside 7d KPI range, inside 371d heatmap window.
				RunID:            "run_120d_ago",
				AgentActorID:     "agent_old",
				AgentDisplayName: "Legacy",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "failed",
				Terminal:         []byte(`{"type":"failed","failure":{"code":"rate_limited"}}`),
				Usage:            makeUsage(20_000, 80_000, 10_000),
				CreatedAt:        pgtype.Timestamptz{Time: day120Ago, Valid: true},
			},
			{
				// Outside both 7d KPI range AND 371d heatmap window (>371d ago).
				RunID:            "run_400d_ago",
				AgentActorID:     "agent_ancient",
				AgentDisplayName: "Ancient",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "succeeded",
				Usage:            makeUsage(99_000, 1_000, 1_000),
				CreatedAt:        pgtype.Timestamptz{Time: day400Ago, Valid: true},
			},
		},
	})

	if summary.Kpi.TotalRuns != 1 || summary.Kpi.TotalTokens != 55_000 || summary.Kpi.FailedRuns != 0 {
		t.Fatalf("7d KPIs leaked out-of-range runs: %+v", summary.Kpi)
	}
	if summary.TokenComposition == nil || summary.TokenComposition.InputTokens != 10_000 || summary.TokenComposition.CacheReadTokens != 40_000 {
		t.Fatalf("7d TokenComposition leaked out-of-range runs: %+v", summary.TokenComposition)
	}
	if len(summary.ByAgent) != 1 || summary.ByAgent[0].AgentActorId != "agent_1" {
		t.Fatalf("ByAgent leaked out-of-range runs: %+v", summary.ByAgent)
	}
	if len(summary.ByFailureCode) != 0 {
		t.Fatalf("ByFailureCode leaked out-of-range failure: %+v", summary.ByFailureCode)
	}
	if summary.RecentRuns == nil || len(*summary.RecentRuns) != 1 || (*summary.RecentRuns)[0].RunId != "run_recent" {
		t.Fatalf("RecentRuns leaked out-of-range runs: %+v", summary.RecentRuns)
	}

	if summary.ActivityHeatmap == nil || len(*summary.ActivityHeatmap) != TenantUsageHeatmapDays {
		t.Fatalf("expected %d heatmap days, got %v", TenantUsageHeatmapDays, summary.ActivityHeatmap)
	}
	want120Key := day120Ago.UTC().Format("2006-01-02")
	wantTodayKey := dayToday.UTC().Format("2006-01-02")
	want400Key := day400Ago.UTC().Format("2006-01-02")
	var found120, foundToday, found400 bool
	var heatmapTokenSum int64
	for _, cell := range *summary.ActivityHeatmap {
		heatmapTokenSum += cell.Tokens
		switch cell.Date {
		case want120Key:
			found120 = true
			if cell.Tokens != 110_000 || cell.Runs != 1 || cell.Level < 1 {
				t.Fatalf("unexpected 120d-ago heatmap cell: %+v", cell)
			}
		case wantTodayKey:
			foundToday = true
			if cell.Tokens != 55_000 || cell.Runs != 1 || cell.Level < 1 {
				t.Fatalf("unexpected today heatmap cell: %+v", cell)
			}
		case want400Key:
			found400 = true
		}
	}
	if !found120 || !foundToday {
		t.Fatalf("expected 120d-ago and today cells in heatmap (120=%v today=%v)", found120, foundToday)
	}
	if found400 || heatmapTokenSum != 165_000 {
		t.Fatalf("expected >371d run excluded from heatmap (found400=%v sum=%d)", found400, heatmapTokenSum)
	}
}

func TestBuildTenantUsageSummaryExcludesQueuedAndRunningFromCompletedCounts(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 26, 15, 0, 0, 0, time.UTC)
	todayKey := now.Format("2006-01-02")
	makeUsage := func(inTok, outTok int64) []byte {
		raw, err := json.Marshal(map[string][]RunUsage{
			"op_1": {
				{
					Model:          "claude-sonnet-4-5",
					Provider:       "anthropic",
					RunTokenCounts: RunTokenCounts{Input: inTok, Output: outTok},
				},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}

	summary := BuildTenantUsageSummary(TenantUsageSummaryInput{
		TenantID: "ten_inflight",
		Range:    httpapi.TenantUsageSummaryRange7d,
		Now:      now,
		Runs: []TenantUsageRunRow{
			{
				RunID:            "run_ok",
				AgentActorID:     "agent_1",
				AgentDisplayName: "Coder",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "succeeded",
				Usage:            makeUsage(1_000, 500),
				CreatedAt:        pgtype.Timestamptz{Time: now.Add(-10 * time.Minute), Valid: true},
				FinishedAt:       pgtype.Timestamptz{Time: now.Add(-9 * time.Minute), Valid: true},
			},
			{
				RunID:            "run_running",
				AgentActorID:     "agent_1",
				AgentDisplayName: "Coder",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "running",
				Usage:            makeUsage(200, 100),
				CreatedAt:        pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
			},
			{
				RunID:            "run_queued",
				AgentActorID:     "agent_2",
				AgentDisplayName: "QueuedOnly",
				RuntimeType:      "claude",
				RuntimeModel:     "claude-sonnet-4-5",
				Status:           "queued",
				Usage:            []byte(`{}`),
				CreatedAt:        pgtype.Timestamptz{Time: now.Add(-1 * time.Minute), Valid: true},
			},
		},
	})

	if summary.Kpi.TotalRuns != 1 || summary.Kpi.SucceededRuns != 1 {
		t.Fatalf("Kpi runs must exclude queued/running: got %+v", summary.Kpi)
	}
	if len(summary.ByAgent) != 1 || summary.ByAgent[0].AgentActorId != "agent_1" || summary.ByAgent[0].Runs != 1 {
		t.Fatalf("ByAgent runs must exclude queued/running: got %+v", summary.ByAgent)
	}
	if len(summary.ByModel) != 1 || summary.ByModel[0].Runs != 1 {
		t.Fatalf("ByModel runs must exclude queued/running: got %+v", summary.ByModel)
	}
	var todayDailyRuns, todayHeatmapRuns int64
	for _, b := range summary.Daily {
		if b.Date == todayKey {
			todayDailyRuns = b.Runs
		}
	}
	for _, h := range *summary.ActivityHeatmap {
		if h.Date == todayKey {
			todayHeatmapRuns = h.Runs
		}
	}
	if todayDailyRuns != 1 || todayHeatmapRuns != 1 {
		t.Fatalf("daily/heatmap completed runs must exclude queued/running: daily=%d heatmap=%d", todayDailyRuns, todayHeatmapRuns)
	}
	if summary.RecentRuns == nil || len(*summary.RecentRuns) != 3 {
		t.Fatalf("RecentRuns should still surface active runs, got %v", summary.RecentRuns)
	}
}

func TestBuildTenantUsageSummaryFromBucketsLocalExtgwMagpieParity(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 26, 15, 0, 0, 0, time.UTC)
	day120Ago := StartOfUTCDay(now).AddDate(0, 0, -120)
	dayToday := StartOfUTCDay(now)

	summary := BuildTenantUsageSummaryFromBuckets(TenantUsageBucketSummaryInput{
		TenantID: "ten_magpie_local",
		Range:    httpapi.TenantUsageSummaryRange7d,
		Now:      now,
		Buckets: []TenantUsageBucketRow{
			{
				BucketDay:    pgtype.Date{Time: dayToday, Valid: true},
				AgentActorID: "agent_local",
				Provider:     "extgw-magpie",
				Model:        "extgw-magpie/omlx/qwen3-32b",
				RuntimeType:  "pi",
				RuntimeModel: "extgw-magpie/omlx/qwen3-32b",
				InputTokens:  100_000,
				OutputTokens: 20_000,
				// Even if a pre-existing bucket row recorded tokens under CloudTokens,
				// extgw-magpie/omlx/* must be classified locally with $0 cloud cost.
				CloudTokens:    120_000,
				RunCount:       2,
				SucceededCount: 2,
			},
			{
				BucketDay:      pgtype.Date{Time: day120Ago, Valid: true},
				AgentActorID:   "agent_local",
				Provider:       "extgw-magpie",
				Model:          "extgw-magpie/ollama/llama3",
				RuntimeType:    "pi",
				RuntimeModel:   "extgw-magpie/ollama/llama3",
				InputTokens:    50_000,
				OutputTokens:   10_000,
				LocalTokens:    60_000,
				RunCount:       1,
				SucceededCount: 1,
			},
			{
				BucketDay:      pgtype.Date{Time: dayToday, Valid: true},
				AgentActorID:   "agent_cloud",
				Provider:       "extgw-magpie",
				Model:          "extgw-magpie/claude-sonnet-4-6",
				RuntimeType:    "pi",
				RuntimeModel:   "extgw-magpie/claude-sonnet-4-6",
				InputTokens:    100_000,
				OutputTokens:   10_000,
				CloudTokens:    110_000,
				RunCount:       1,
				SucceededCount: 1,
			},
		},
	})

	if summary.Kpi.LocalTokens != 120_000 || summary.Kpi.CloudTokens != 110_000 {
		t.Fatalf("expected extgw-magpie/omlx local=120000 and extgw-magpie/claude cloud=110000, got %+v", summary.Kpi)
	}
	var foundOmlx, foundClaude bool
	for _, m := range summary.ByModel {
		switch m.Model {
		case "extgw-magpie/omlx/qwen3-32b":
			foundOmlx = true
			if !m.IsLocal || m.EstimatedCloudCostUsd != 0 {
				t.Fatalf("extgw-magpie/omlx must be local with $0 cloud cost, got %+v", m)
			}
		case "extgw-magpie/claude-sonnet-4-6":
			foundClaude = true
			if m.IsLocal || m.EstimatedCloudCostUsd <= 0 {
				t.Fatalf("extgw-magpie/claude-sonnet-4-6 must stay cloud with positive cost, got %+v", m)
			}
		}
	}
	if !foundOmlx || !foundClaude {
		t.Fatalf("expected both omlx and claude models in ByModel, got %+v", summary.ByModel)
	}
	want120Key := day120Ago.Format("2006-01-02")
	for _, cell := range *summary.ActivityHeatmap {
		if cell.Date == want120Key {
			if cell.Tokens != 60_000 || cell.EstimatedCostUsd != 0 {
				t.Fatalf("120d-ago extgw-magpie/ollama cell must have $0 cloud cost, got %+v", cell)
			}
		}
	}
}

func int64Ptr(v int64) *int64 { return &v }
