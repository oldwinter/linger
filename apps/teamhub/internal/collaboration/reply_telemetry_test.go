package collaboration

import (
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestProjectMessageReplyTelemetryFromUsageEvent(t *testing.T) {
	row := store.ListMessageReplyTelemetryRow{
		MessageID:    "msg_local_1",
		RunID:        "run_local_1",
		RuntimeType:  "pi",
		RuntimeModel: "localmodels-lib-qwen/Qwen3-14B",
		RunStatus:    "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1400,
			"responded_at_unix_ms":4200,
			"last_usage":{"input":180,"cache_read":820,"cache_write":0,"output":284,"reasoning":64},
			"cumulative_usage":{"input":180,"cache_read":820,"cache_write":0,"output":284,"reasoning":64},
			"request_count":1,
			"tool_count":0,
			"kv_hit_ratio":0.82,
			"cumulative_kv_hit_ratio":0.82,
			"engine":"llama.cpp",
			"is_local":true,
			"decode_ms":3287,
			"tokens_per_second":86.4,
			"final":true
		}`),
	}

	got := projectMessageReplyTelemetry(row)
	if got == nil {
		t.Fatal("expected telemetry, got nil")
	}
	if got.Model == nil || *got.Model != "localmodels-lib-qwen/Qwen3-14B" {
		t.Fatalf("model = %v", got.Model)
	}
	if got.Engine == nil || *got.Engine != "llama.cpp" {
		t.Fatalf("engine = %v", got.Engine)
	}
	if got.IsLocal == nil || !*got.IsLocal {
		t.Fatalf("is_local = %v, want true", got.IsLocal)
	}
	if got.Granularity == nil || *got.Granularity != httpapi.Delta {
		t.Fatalf("granularity = %v, want delta", got.Granularity)
	}
	if got.TotalTokens == nil || *got.TotalTokens != 1284 {
		t.Fatalf("total_tokens = %v, want 1284", got.TotalTokens)
	}
	if got.ReasoningTokens == nil || *got.ReasoningTokens != 64 {
		t.Fatalf("reasoning_tokens = %v, want 64", got.ReasoningTokens)
	}
	if got.CacheHitRatio == nil || *got.CacheHitRatio != 0.82 {
		t.Fatalf("cache_hit_ratio = %v, want 0.82", got.CacheHitRatio)
	}
	if got.DurationMs == nil || *got.DurationMs != 3200 {
		t.Fatalf("duration_ms = %v, want 3200", got.DurationMs)
	}
	if got.TtftMs == nil || *got.TtftMs != 400 {
		t.Fatalf("ttft_ms = %v, want 400", got.TtftMs)
	}
	if got.DecodeMs == nil || *got.DecodeMs != 3287 {
		t.Fatalf("decode_ms = %v, want 3287", got.DecodeMs)
	}
	if got.TokensPerSecond == nil || *got.TokensPerSecond != 86.4 {
		t.Fatalf("tokens_per_second = %v, want 86.4", got.TokensPerSecond)
	}
	if got.Final == nil || !*got.Final {
		t.Fatalf("final = %v, want true", got.Final)
	}
	if got.RunId == nil || *got.RunId != "run_local_1" {
		t.Fatalf("run_id = %v, want run_local_1", got.RunId)
	}
}

func TestProjectMessageReplyTelemetryHonestSpeedAndCacheRules(t *testing.T) {
	// Whole-item granularity without engine decode_ms must omit tokens_per_second.
	itemRow := store.ListMessageReplyTelemetryRow{
		MessageID:    "msg_codex",
		RunID:        "run_codex",
		RuntimeType:  "codex",
		RuntimeModel: "gpt-5.3-codex",
		RunStatus:    "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gpt-5.3-codex",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":5000,
			"responded_at_unix_ms":5500,
			"last_usage":{"input":500,"cache_read":0,"cache_write":0,"output":250},
			"cumulative_usage":{"input":500,"cache_read":0,"cache_write":0,"output":250},
			"request_count":1,
			"tool_count":0,
			"final":true
		}`),
	}
	gotItem := projectMessageReplyTelemetry(itemRow)
	if gotItem == nil {
		t.Fatal("expected codex telemetry")
	}
	if gotItem.DecodeMs != nil || gotItem.TokensPerSecond != nil {
		t.Fatalf("item granularity must omit decode_ms/tokens_per_second, got decode=%v tps=%v", gotItem.DecodeMs, gotItem.TokensPerSecond)
	}
	if gotItem.CacheHitRatio != nil {
		t.Fatalf("zero cache read/write must omit cache_hit_ratio, got %v", *gotItem.CacheHitRatio)
	}
	if gotItem.IsLocal == nil || *gotItem.IsLocal {
		t.Fatalf("codex is_local = %v, want false", gotItem.IsLocal)
	}

	// Historical delta steps without explicit decode_ms derive honest weighted tok/s.
	historicalMulti := store.ListMessageReplyTelemetryRow{
		MessageID:    "msg_hist",
		RunID:        "run_hist",
		RuntimeType:  "claude",
		RuntimeModel: "claude-sonnet-4",
		RunStatus:    "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"claude-sonnet-4",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1500,
			"responded_at_unix_ms":9000,
			"last_usage":{"input":200,"cache_read":800,"cache_write":0,"output":200},
			"cumulative_usage":{"input":400,"cache_read":1600,"cache_write":0,"output":300},
			"request_count":2,
			"tool_count":1,
			"steps":[
				{"sequence":1,"granularity":"delta","started_at_unix_ms":1000,"first_item_at_unix_ms":1500,"responded_at_unix_ms":3500,"usage":{"input":200,"cache_read":800,"cache_write":0,"output":100}},
				{"sequence":2,"granularity":"delta","started_at_unix_ms":5000,"first_item_at_unix_ms":6000,"responded_at_unix_ms":9000,"usage":{"input":200,"cache_read":800,"cache_write":0,"output":200}}
			]
		}`),
	}
	gotMulti := projectMessageReplyTelemetry(historicalMulti)
	if gotMulti == nil {
		t.Fatal("expected multi-step telemetry")
	}
	if gotMulti.DecodeMs == nil || *gotMulti.DecodeMs != 5000 {
		t.Fatalf("decode_ms = %v, want 5000", gotMulti.DecodeMs)
	}
	if gotMulti.TokensPerSecond == nil || *gotMulti.TokensPerSecond != 60 {
		t.Fatalf("tokens_per_second = %v, want 60", gotMulti.TokensPerSecond)
	}
	if gotMulti.CacheHitRatio == nil || *gotMulti.CacheHitRatio != 0.8 {
		t.Fatalf("cache_hit_ratio = %v, want 0.8", gotMulti.CacheHitRatio)
	}
	if gotMulti.StepCount == nil || *gotMulti.StepCount != 2 || gotMulti.ToolCount == nil || *gotMulti.ToolCount != 1 {
		t.Fatalf("steps=%v tools=%v", gotMulti.StepCount, gotMulti.ToolCount)
	}
}

func TestProjectMessageReplyTelemetryLegacyRunFallbackAndEmptySuppression(t *testing.T) {
	started := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	finished := started.Add(4500 * time.Millisecond)

	fallbackRow := store.ListMessageReplyTelemetryRow{
		MessageID:     "msg_legacy",
		RunID:         "run_legacy",
		RuntimeType:   "pi",
		RuntimeModel:  "localmodels-lib-omlx-qwen/Qwen3-8B",
		RunStatus:     "succeeded",
		RunStartedAt:  pgtype.Timestamptz{Time: started, Valid: true},
		RunFinishedAt: pgtype.Timestamptz{Time: finished, Valid: true},
		RunUsage: []byte(`{
			"op-1":[{"provider":"omlx","model":"localmodels-lib-omlx-qwen/Qwen3-8B","input":300,"cache_read":700,"cache_write":0,"output":150}]
		}`),
	}
	got := projectMessageReplyTelemetry(fallbackRow)
	if got == nil {
		t.Fatal("expected fallback telemetry")
	}
	if got.TotalTokens == nil || *got.TotalTokens != 1150 {
		t.Fatalf("total_tokens = %v, want 1150", got.TotalTokens)
	}
	if got.DurationMs == nil || *got.DurationMs != 4500 {
		t.Fatalf("duration_ms = %v, want 4500", got.DurationMs)
	}
	if got.CacheHitRatio == nil || *got.CacheHitRatio != 0.7 {
		t.Fatalf("cache_hit_ratio = %v, want 0.7", got.CacheHitRatio)
	}
	if got.IsLocal == nil || !*got.IsLocal {
		t.Fatalf("is_local = %v, want true", got.IsLocal)
	}
	if got.Engine == nil || *got.Engine != "omlx" {
		t.Fatalf("engine = %v, want omlx", got.Engine)
	}
	if got.TokensPerSecond != nil || got.TtftMs != nil {
		t.Fatalf("legacy fallback must not fabricate speed/ttft: tps=%v ttft=%v", got.TokensPerSecond, got.TtftMs)
	}

	// Empty shell with zero usage, no usage.updated, and no timestamps returns nil.
	emptyRow := store.ListMessageReplyTelemetryRow{
		MessageID:    "msg_empty",
		RunID:        "run_empty",
		RuntimeType:  "pi",
		RuntimeModel: "localmodels-lib-qwen/Qwen3-8B",
		RunStatus:    "succeeded",
	}
	if empty := projectMessageReplyTelemetry(emptyRow); empty != nil {
		t.Fatalf("expected nil for empty shell, got %+v", empty)
	}
}

func TestReplyTelemetrySQLDedupAndHumanOnlyIsolation(t *testing.T) {
	sqlBytes, err := os.ReadFile("../store/queries/collaboration.sql")
	if err != nil {
		t.Fatalf("read collaboration.sql: %v", err)
	}
	sqlText := string(sqlBytes)
	idx := strings.Index(sqlText, "-- name: ListMessageReplyTelemetry :many")
	if idx < 0 {
		t.Fatal("ListMessageReplyTelemetry query missing from collaboration.sql")
	}
	querySection := sqlText[idx:]
	for _, needle := range []string{
		"continues = false",
		"message_kind = 'conversation'",
		"DISTINCT ON (candidate.local_run_id)",
		"ORDER BY candidate.local_run_id,",
		"agent_runtime_status_events",
		"event_type = 'usage.updated'",
	} {
		if !strings.Contains(querySection, needle) {
			t.Fatalf("ListMessageReplyTelemetry missing required clause %q", needle)
		}
	}

	// Human-only projection invariant: Agent-facing message schemas must never carry ReplyTelemetry.
	for _, typ := range []reflect.Type{
		reflect.TypeOf(agentapi.AgentHistoryMessage{}),
		reflect.TypeOf(agentapi.AgentReadMessage{}),
	} {
		if _, found := typ.FieldByName("ReplyTelemetry"); found {
			t.Fatalf("Agent API type %s unexpectedly exposes ReplyTelemetry", typ.Name())
		}
	}
}
