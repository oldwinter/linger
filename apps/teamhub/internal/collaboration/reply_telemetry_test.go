package collaboration

import (
	"encoding/json"
	"os"
	"reflect"
	"strconv"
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
		MessageID: "msg_local_1",
		RunID:     "run_local_1",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1400,
			"responded_at_unix_ms":4200,
			"last_usage":{"input":180,"cache_read":820,"cache_write":0,"output":242,"reasoning":64},
			"cumulative_usage":{"input":180,"cache_read":820,"cache_write":0,"output":242,"reasoning":64},
			"request_count":1,
			"tool_count":0,
			"kv_hit_ratio":0.82,
			"cumulative_kv_hit_ratio":0.82,
			"engine":"llama.cpp",
			"is_local":true,
			"decode_ms":2800,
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
	if got.TotalTokens == nil || *got.TotalTokens != 1242 {
		t.Fatalf("total_tokens = %v, want 1242", got.TotalTokens)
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
	if got.DecodeMs == nil || *got.DecodeMs != 2800 {
		t.Fatalf("decode_ms = %v, want 2800", got.DecodeMs)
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
		MessageID: "msg_codex",
		RunID:     "run_codex",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gpt-5.3-codex",
			"engine":"codex",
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
		MessageID: "msg_hist",
		RunID:     "run_hist",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"claude-sonnet-4",
			"engine":"claude",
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

	// Context-occupancy-only ACP snapshot (last_usage_source="context_used", output=0)
	// must NOT project window occupancy as turn token consumption.
	contextUsedRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_ctx_only",
		RunID:     "run_ctx_only",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"engine":"gemini",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":3000,
			"last_usage":{"input":64000,"cache_read":0,"cache_write":0,"output":0},
			"last_usage_source":"context_used",
			"cumulative_usage":{"input":64000,"cache_read":0,"cache_write":0,"output":0},
			"request_count":1,
			"tool_count":1,
			"final":true
		}`),
	}
	gotCtx := projectMessageReplyTelemetry(contextUsedRow)
	if gotCtx == nil {
		t.Fatal("expected duration/step telemetry without fabricated token counts")
	}
	if gotCtx.TotalTokens != nil || gotCtx.InputTokens != nil || gotCtx.OutputTokens != nil || gotCtx.TokensPerSecond != nil {
		t.Fatalf("context_used snapshot leaked token counts or speed: %+v", gotCtx)
	}
	if gotCtx.DurationMs == nil || *gotCtx.DurationMs != 2000 {
		t.Fatalf("duration_ms = %v, want 2000", gotCtx.DurationMs)
	}

	// New RunTimeline pure context_used snapshot (cumulative_usage_source="context_used",
	// cumulative_usage == 0, last_usage == 8192) must NOT copy last_usage into token consumption.
	pureCtxNewRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_ctx_new",
		RunID:     "run_ctx_new",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"engine":"gemini",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":2500,
			"last_usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0},
			"last_usage_source":"context_used",
			"cumulative_usage":{"input":0,"cache_read":0,"cache_write":0,"output":0},
			"cumulative_usage_source":"context_used",
			"request_count":1,
			"tool_count":0,
			"steps":[{"sequence":1,"granularity":"item","started_at_unix_ms":1000,"responded_at_unix_ms":2500,"usage":{"input":0,"cache_read":0,"cache_write":0,"output":0}}],
			"final":true
		}`),
	}
	gotPureCtxNew := projectMessageReplyTelemetry(pureCtxNewRow)
	if gotPureCtxNew == nil || gotPureCtxNew.TotalTokens != nil || gotPureCtxNew.InputTokens != nil {
		t.Fatalf("new pure context_used snapshot leaked tokens: %+v", gotPureCtxNew)
	}

	// usage-verified-step-1 real 150 in / 0 out from new Agent Service
	// (cumulative_usage_source="usage", last_usage_source="context_used") must
	// preserve and render 150 tokens.
	verifiedInputOnlyRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_verified_150_0",
		RunID:     "run_verified_150_0",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"engine":"gemini",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":1600,
			"last_usage":{"input":150,"cache_read":0,"cache_write":0,"output":0},
			"last_usage_source":"context_used",
			"cumulative_usage":{"input":150,"cache_read":0,"cache_write":0,"output":0},
			"cumulative_usage_source":"usage",
			"request_count":1,
			"tool_count":0,
			"steps":[{"sequence":1,"granularity":"delta","started_at_unix_ms":1000,"responded_at_unix_ms":1600,"usage":{"input":150,"cache_read":0,"cache_write":0,"output":0}}],
			"final":true
		}`),
	}
	gotVerified150 := projectMessageReplyTelemetry(verifiedInputOnlyRow)
	if gotVerified150 == nil || gotVerified150.TotalTokens == nil || *gotVerified150.TotalTokens != 150 ||
		gotVerified150.InputTokens == nil || *gotVerified150.InputTokens != 150 {
		t.Fatalf("usage-verified-step-1 150/0 swallowed by last_usage_source=context_used: %+v", gotVerified150)
	}

	// Real 150 in / 0 out step followed by later context_used 8192 step from new
	// Agent Service (cumulative_usage_source="usage") must project 150 tokens.
	realThenCtxRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_real_then_ctx",
		RunID:     "run_real_then_ctx",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"engine":"gemini",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":2200,
			"last_usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0},
			"last_usage_source":"context_used",
			"cumulative_usage":{"input":150,"cache_read":0,"cache_write":0,"output":0},
			"cumulative_usage_source":"usage",
			"request_count":2,
			"tool_count":0,
			"steps":[
				{"sequence":1,"granularity":"delta","started_at_unix_ms":1000,"responded_at_unix_ms":1500,"usage":{"input":150,"cache_read":0,"cache_write":0,"output":0}},
				{"sequence":2,"granularity":"item","started_at_unix_ms":1600,"responded_at_unix_ms":2200,"usage":{"input":0,"cache_read":0,"cache_write":0,"output":0}}
			],
			"final":true
		}`),
	}
	gotRealThenCtx := projectMessageReplyTelemetry(realThenCtxRow)
	if gotRealThenCtx == nil || gotRealThenCtx.TotalTokens == nil || *gotRealThenCtx.TotalTokens != 150 ||
		gotRealThenCtx.InputTokens == nil || *gotRealThenCtx.InputTokens != 150 {
		t.Fatalf("real 150 followed by context_used 8192 swallowed or polluted: %+v", gotRealThenCtx)
	}

	// Legacy Agent Service (5c2e46337, no cumulative_usage_source) that wrote ACP
	// context_used occupancy directly into steps:
	// 1. Pure 8192 occupancy in steps must NOT leak 8192.
	legacyAgentPureStepsRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_legacy_5c2_pure",
		RunID:     "run_legacy_5c2_pure",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":2000,
			"last_usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0},
			"last_usage_source":"context_used",
			"cumulative_usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0},
			"request_count":1,
			"tool_count":0,
			"steps":[{"sequence":1,"granularity":"item","started_at_unix_ms":1000,"responded_at_unix_ms":2000,"usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}],
			"final":true
		}`),
	}
	gotLegacyPureSteps := projectMessageReplyTelemetry(legacyAgentPureStepsRow)
	if gotLegacyPureSteps == nil || gotLegacyPureSteps.TotalTokens != nil || gotLegacyPureSteps.InputTokens != nil {
		t.Fatalf("legacy Agent Service pure occupancy in steps leaked 8192: %+v", gotLegacyPureSteps)
	}

	// 2. Mixed 8192 occupancy + 100/50 real usage in legacy steps (both orders)
	//    must NOT leak polluted 8342.
	legacyAgentMixedStepsRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_legacy_5c2_mixed",
		RunID:     "run_legacy_5c2_mixed",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":3000,
			"last_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},
			"cumulative_usage":{"input":8292,"cache_read":0,"cache_write":0,"output":50},
			"request_count":2,
			"tool_count":1,
			"steps":[
				{"sequence":1,"granularity":"item","started_at_unix_ms":1000,"responded_at_unix_ms":2000,"usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0}},
				{"sequence":2,"granularity":"item","started_at_unix_ms":2100,"responded_at_unix_ms":3000,"usage":{"input":100,"cache_read":0,"cache_write":0,"output":50}}
			],
			"final":true
		}`),
	}
	gotLegacyMixedSteps := projectMessageReplyTelemetry(legacyAgentMixedStepsRow)
	if gotLegacyMixedSteps == nil || gotLegacyMixedSteps.TotalTokens != nil || gotLegacyMixedSteps.InputTokens != nil {
		t.Fatalf("legacy Agent Service mixed 8192+150 steps leaked 8342: %+v", gotLegacyMixedSteps)
	}

	legacyAgentMixedReverseRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_legacy_5c2_mixed_rev",
		RunID:     "run_legacy_5c2_mixed_rev",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":3000,
			"last_usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0},
			"last_usage_source":"context_used",
			"cumulative_usage":{"input":8292,"cache_read":0,"cache_write":0,"output":50},
			"request_count":2,
			"tool_count":1,
			"steps":[
				{"sequence":1,"granularity":"item","started_at_unix_ms":1000,"responded_at_unix_ms":2000,"usage":{"input":100,"cache_read":0,"cache_write":0,"output":50}},
				{"sequence":2,"granularity":"item","started_at_unix_ms":2100,"responded_at_unix_ms":3000,"usage":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}
			],
			"final":true
		}`),
	}
	gotLegacyMixedRev := projectMessageReplyTelemetry(legacyAgentMixedReverseRow)
	if gotLegacyMixedRev == nil || gotLegacyMixedRev.TotalTokens != nil || gotLegacyMixedRev.InputTokens != nil {
		t.Fatalf("legacy Agent Service reverse mixed steps leaked 8342: %+v", gotLegacyMixedRev)
	}

	// 3. Legacy Agent Service (5c2e46337) 33-step truncated ACP run where step 1
	//    (8192 occupancy) was shifted out of the 32-step ring buffer: must NOT
	//    leak polluted 8342 when cumulative_usage_source is absent.
	var retained32Steps []string
	for seq := 2; seq <= 33; seq++ {
		retained32Steps = append(retained32Steps, `{"sequence":`+strconv.Itoa(seq)+`,"granularity":"item","started_at_unix_ms":1000,"responded_at_unix_ms":1100,"usage":{"input":60,"cache_read":0,"cache_write":0,"output":40}}`)
	}
	retained32JSON := strings.Join(retained32Steps, ",")
	legacyTruncated33Row := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_legacy_5c2_trunc33",
		RunID:     "run_legacy_5c2_trunc33",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":5000,
			"last_usage":{"input":60,"cache_read":0,"cache_write":0,"output":40},
			"cumulative_usage":{"input":8292,"cache_read":0,"cache_write":0,"output":50},
			"request_count":33,
			"tool_count":4,
			"steps":[` + retained32JSON + `],
			"final":true
		}`),
	}
	gotLegacyTrunc33 := projectMessageReplyTelemetry(legacyTruncated33Row)
	if gotLegacyTrunc33 == nil || gotLegacyTrunc33.TotalTokens != nil || gotLegacyTrunc33.InputTokens != nil {
		t.Fatalf("legacy 33-step truncated ACP run leaked 8342: %+v", gotLegacyTrunc33)
	}

	// 4. New Agent Service 33-step truncated ACP run WITH explicit
	//    cumulative_usage_source="usage" projects real cumulative totals normally.
	modernTruncated33Row := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_modern_trunc33",
		RunID:     "run_modern_trunc33",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"engine":"gemini",
			"granularity":"item",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":5000,
			"last_usage":{"input":60,"cache_read":0,"cache_write":0,"output":40},
			"cumulative_usage":{"input":1980,"cache_read":0,"cache_write":0,"output":1320},
			"cumulative_usage_source":"usage",
			"request_count":33,
			"tool_count":4,
			"steps":[` + retained32JSON + `],
			"final":true
		}`),
	}
	gotModernTrunc33 := projectMessageReplyTelemetry(modernTruncated33Row)
	if gotModernTrunc33 == nil || gotModernTrunc33.TotalTokens == nil || *gotModernTrunc33.TotalTokens != 3300 {
		t.Fatalf("modern 33-step truncated ACP run with cumulative_usage_source=usage failed to project 3300: %+v", gotModernTrunc33)
	}

	// Single-request historical delta event with tool_count > 0 must NOT derive fake tok/s.
	acpToolDeltaRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_acp_tool",
		RunID:     "run_acp_tool",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"gemini-2.5-pro",
			"engine":"gemini",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1200,
			"responded_at_unix_ms":3200,
			"last_usage":{"input":500,"cache_read":0,"cache_write":0,"output":100},
			"cumulative_usage":{"input":500,"cache_read":0,"cache_write":0,"output":100},
			"request_count":1,
			"tool_count":1,
			"final":true
		}`),
	}
	gotAcpTool := projectMessageReplyTelemetry(acpToolDeltaRow)
	if gotAcpTool == nil || gotAcpTool.TokensPerSecond != nil || gotAcpTool.DecodeMs != nil {
		t.Fatalf("single-request tool-spanning delta must omit tok/s, got %+v", gotAcpTool)
	}

	// Legacy persisted huge float (1e308) must NOT overflow to +Inf or break JSON marshaling.
	overflowRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_overflow",
		RunID:     "run_overflow",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"engine":"llama.cpp",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":2000,
			"last_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},
			"cumulative_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},
			"request_count":1,
			"tool_count":0,
			"tokens_per_second":1e308,
			"final":true
		}`),
	}
	gotOverflow := projectMessageReplyTelemetry(overflowRow)
	if gotOverflow == nil {
		t.Fatal("expected telemetry with invalid speed omitted")
	}
	if gotOverflow.TokensPerSecond != nil {
		t.Fatalf("expected overflowing tokens_per_second omitted, got %v", *gotOverflow.TokensPerSecond)
	}
	if _, err := json.Marshal(gotOverflow); err != nil {
		t.Fatalf("json.Marshal failed on sanitized telemetry: %v", err)
	}
}

func TestProjectMessageReplyTelemetryLegacyRunFallbackAndEmptySuppression(t *testing.T) {
	started := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	finished := started.Add(4500 * time.Millisecond)

	fallbackRow := store.ListMessageReplyTelemetryRow{
		MessageID:     "msg_legacy",
		RunID:         "run_legacy",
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

	// Historical no-usage.updated fallback: pure ACP context_used occupancy
	// (8192 in / 0 out) must NOT leak 8192.
	legacyACPPureFallback := store.ListMessageReplyTelemetryRow{
		MessageID:     "msg_legacy_acp_8192",
		RunID:         "run_legacy_acp_8192",
		RunStatus:     "succeeded",
		RunStartedAt:  pgtype.Timestamptz{Time: started, Valid: true},
		RunFinishedAt: pgtype.Timestamptz{Time: finished, Valid: true},
		RunUsage: []byte(`{
			"op-1":[{"provider":"gemini","model":"gemini-2.5-pro","input":8192,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}]
		}`),
	}
	gotLegacyACPPure := projectMessageReplyTelemetry(legacyACPPureFallback)
	if gotLegacyACPPure == nil || gotLegacyACPPure.TotalTokens != nil || gotLegacyACPPure.InputTokens != nil {
		t.Fatalf("legacy fallback pure ACP occupancy leaked 8192: %+v", gotLegacyACPPure)
	}
	if gotLegacyACPPure.DurationMs == nil || *gotLegacyACPPure.DurationMs != 4500 {
		t.Fatalf("duration_ms = %v, want 4500", gotLegacyACPPure.DurationMs)
	}

	// Historical no-usage.updated fallback across operations: op-1 pure ACP
	// occupancy (8192) + op-2 real consumption (100 in / 50 out) must yield 150
	// (NEVER 8342).
	legacyACPMixedOpsFallback := store.ListMessageReplyTelemetryRow{
		MessageID:     "msg_legacy_acp_mixed_ops",
		RunID:         "run_legacy_acp_mixed_ops",
		RunStatus:     "succeeded",
		RunStartedAt:  pgtype.Timestamptz{Time: started, Valid: true},
		RunFinishedAt: pgtype.Timestamptz{Time: finished, Valid: true},
		RunUsage: []byte(`{
			"op-1":[{"provider":"gemini","model":"gemini-2.5-pro","input":8192,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}],
			"op-2":[{"provider":"gemini","model":"gemini-2.5-pro","input":100,"cache_read":0,"cache_write":0,"output":50,"last":{"input":100,"cache_read":0,"cache_write":0,"output":50}}]
		}`),
	}
	gotLegacyACPMixedOps := projectMessageReplyTelemetry(legacyACPMixedOpsFallback)
	if gotLegacyACPMixedOps == nil || gotLegacyACPMixedOps.TotalTokens == nil || *gotLegacyACPMixedOps.TotalTokens != 150 ||
		gotLegacyACPMixedOps.InputTokens == nil || *gotLegacyACPMixedOps.InputTokens != 100 ||
		gotLegacyACPMixedOps.OutputTokens == nil || *gotLegacyACPMixedOps.OutputTokens != 50 {
		t.Fatalf("legacy fallback cross-op ACP mixed usage leaked 8342 or wrong total: %+v", gotLegacyACPMixedOps)
	}

	// New daemon Last-only occupancy entry (zero consumption + last=8192) must
	// also omit token counts on the fallback path.
	modernLastOnlyFallback := store.ListMessageReplyTelemetryRow{
		MessageID:     "msg_modern_last_only",
		RunID:         "run_modern_last_only",
		RunStatus:     "succeeded",
		RunStartedAt:  pgtype.Timestamptz{Time: started, Valid: true},
		RunFinishedAt: pgtype.Timestamptz{Time: finished, Valid: true},
		RunUsage: []byte(`{
			"op-1":[{"provider":"cursor","model":"model-fast","input":0,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}]
		}`),
	}
	gotModernLastOnly := projectMessageReplyTelemetry(modernLastOnlyFallback)
	if gotModernLastOnly == nil || gotModernLastOnly.TotalTokens != nil || gotModernLastOnly.InputTokens != nil {
		t.Fatalf("new daemon last-only occupancy entry leaked tokens: %+v", gotModernLastOnly)
	}

	// Structured provider check must NOT exempt ACP/unknown runtimes by local
	// model prefix (e.g. opencode/unknown/dsh paired with omlx/qwen3): pure
	// 8192 occupancy is hidden and cross-op 8192 + 100/50 yields 150 (never 8342).
	for _, provider := range []string{"opencode", "unknown", "dsh"} {
		pureRow := store.ListMessageReplyTelemetryRow{
			MessageID:     "msg_acp_localmodel_pure_" + provider,
			RunID:         "run_acp_localmodel_pure_" + provider,
			RunStatus:     "succeeded",
			RunStartedAt:  pgtype.Timestamptz{Time: started, Valid: true},
			RunFinishedAt: pgtype.Timestamptz{Time: finished, Valid: true},
			RunUsage: []byte(`{
				"op-1":[{"provider":"` + provider + `","model":"omlx/qwen3","input":8192,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}]
			}`),
		}
		gotPure := projectMessageReplyTelemetry(pureRow)
		if gotPure == nil || gotPure.TotalTokens != nil || gotPure.InputTokens != nil {
			t.Fatalf("provider=%s model=omlx/qwen3 pure occupancy leaked 8192: %+v", provider, gotPure)
		}

		mixedRow := store.ListMessageReplyTelemetryRow{
			MessageID:     "msg_acp_localmodel_mixed_" + provider,
			RunID:         "run_acp_localmodel_mixed_" + provider,
			RunStatus:     "succeeded",
			RunStartedAt:  pgtype.Timestamptz{Time: started, Valid: true},
			RunFinishedAt: pgtype.Timestamptz{Time: finished, Valid: true},
			RunUsage: []byte(`{
				"op-1":[{"provider":"` + provider + `","model":"omlx/qwen3","input":8192,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}],
				"op-2":[{"provider":"` + provider + `","model":"omlx/qwen3","input":100,"cache_read":0,"cache_write":0,"output":50,"last":{"input":100,"cache_read":0,"cache_write":0,"output":50}}]
			}`),
		}
		gotMixed := projectMessageReplyTelemetry(mixedRow)
		if gotMixed == nil || gotMixed.TotalTokens == nil || *gotMixed.TotalTokens != 150 {
			t.Fatalf("provider=%s model=omlx/qwen3 cross-op mixed fallback = %+v, want 150 (never 8342)", provider, gotMixed)
		}
	}

	// Empty shell with zero usage, no usage.updated, and no timestamps returns nil.
	emptyRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_empty",
		RunID:     "run_empty",
		RunStatus: "succeeded",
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
	endIdx := strings.Index(querySection, "-- name: HasMessageByID")
	if endIdx > 0 {
		querySection = querySection[:endIdx]
	}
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
	// Strip SQL comments before asserting forbidden clauses.
	var nonCommentLines []string
	for _, line := range strings.Split(querySection, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "--") {
			continue
		}
		nonCommentLines = append(nonCommentLines, line)
	}
	sqlBody := strings.Join(nonCommentLines, "\n")
	if strings.Contains(sqlBody, "candidate.room_id") {
		t.Fatal("latest_reply_per_run must select globally across parent room and threads (must not filter candidate.room_id)")
	}
	if strings.Contains(sqlBody, "agent_registrations") {
		t.Fatal("ListMessageReplyTelemetry must not join current agent_registrations (historical runs must keep run-time snapshots)")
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

func TestProjectReplyTelemetryTruncatedReasonAndLegacyCompat(t *testing.T) {
	// 1. usage.updated carrying truncated_reason="max_tokens" AND matching truncated_message_id projects cleanly.
	row := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_trunc_1",
		RunID:     "run_trunc_1",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"engine":"llama.cpp",
			"is_local":true,
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1400,
			"responded_at_unix_ms":4200,
			"last_usage":{"input":200,"cache_read":600,"cache_write":0,"output":2048},
			"cumulative_usage":{"input":200,"cache_read":600,"cache_write":0,"output":2048},
			"request_count":1,
			"tool_count":0,
			"decode_ms":2800,
			"tokens_per_second":73.14,
			"truncated_reason":"max_tokens",
			"truncated_message_id":"msg_trunc_1",
			"final":true
		}`),
	}
	got := projectMessageReplyTelemetry(row)
	if got == nil {
		t.Fatal("expected non-nil reply telemetry for truncated turn")
	}
	if got.TruncatedReason == nil || *got.TruncatedReason != httpapi.MessageReplyTelemetryTruncatedReasonMaxTokens {
		t.Fatalf("TruncatedReason = %v, want max_tokens", got.TruncatedReason)
	}
	if got.OutputTokens == nil || *got.OutputTokens != 2048 {
		t.Fatalf("OutputTokens = %v, want 2048", got.OutputTokens)
	}

	// 2. P1-2: Unbound truncated_reason (missing truncated_message_id) OR mismatched
	// truncated_message_id MUST NEVER mis-label an earlier complete Room message.
	for _, tc := range []struct {
		name      string
		messageID string
		payload   string
	}{
		{
			name:      "missing truncated_message_id on post-reply private cutoff",
			messageID: "msg_complete_earlier",
			payload:   `{"type":"usage.updated","last_usage":{"input":100,"cache_read":0,"cache_write":0,"output":2048},"cumulative_usage":{"input":100,"cache_read":0,"cache_write":0,"output":2048},"request_count":2,"tool_count":1,"truncated_reason":"max_tokens","final":true}`,
		},
		{
			name:      "mismatched truncated_message_id",
			messageID: "msg_complete_earlier",
			payload:   `{"type":"usage.updated","last_usage":{"input":100,"cache_read":0,"cache_write":0,"output":2048},"cumulative_usage":{"input":100,"cache_read":0,"cache_write":0,"output":2048},"request_count":2,"tool_count":1,"truncated_reason":"max_tokens","truncated_message_id":"msg_other_partial","final":true}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gotUnbound := projectMessageReplyTelemetry(store.ListMessageReplyTelemetryRow{
				MessageID:         tc.messageID,
				RunID:             "run_post_reply_cutoff",
				RunStatus:         "succeeded",
				UsageEventPayload: []byte(tc.payload),
			})
			if gotUnbound == nil {
				t.Fatal("expected base numeric telemetry to still project")
			}
			if gotUnbound.TruncatedReason != nil {
				t.Fatalf("TruncatedReason = %v, want nil when truncated_message_id does not match row.MessageID", *gotUnbound.TruncatedReason)
			}
		})
	}

	// 3. Minimal zero-count payload with matching truncated_message_id still projects truncated_reason.
	minimalRow := store.ListMessageReplyTelemetryRow{
		MessageID: "msg_trunc_min",
		RunID:     "run_trunc_min",
		RunStatus: "succeeded",
		UsageEventPayload: []byte(`{
			"type":"usage.updated",
			"last_usage":{"input":0,"cache_read":0,"cache_write":0,"output":0},
			"cumulative_usage":{"input":0,"cache_read":0,"cache_write":0,"output":0},
			"request_count":0,
			"tool_count":0,
			"truncated_reason":"max_tokens",
			"truncated_message_id":"msg_trunc_min"
		}`),
	}
	gotMin := projectMessageReplyTelemetry(minimalRow)
	if gotMin == nil || gotMin.TruncatedReason == nil || *gotMin.TruncatedReason != httpapi.MessageReplyTelemetryTruncatedReasonMaxTokens {
		t.Fatalf("minimal truncated telemetry = %+v, want max_tokens", gotMin)
	}

	// 4. Legacy payload without truncated_reason and unknown values omit TruncatedReason.
	for _, rawPayload := range []string{
		`{"type":"usage.updated","last_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},"cumulative_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},"request_count":1,"tool_count":0}`,
		`{"type":"usage.updated","last_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},"cumulative_usage":{"input":100,"cache_read":0,"cache_write":0,"output":50},"request_count":1,"tool_count":0,"truncated_reason":"unknown","truncated_message_id":"msg_legacy"}`,
	} {
		gotLegacy := projectMessageReplyTelemetry(store.ListMessageReplyTelemetryRow{
			MessageID:         "msg_legacy",
			RunID:             "run_legacy",
			RunStatus:         "succeeded",
			UsageEventPayload: []byte(rawPayload),
		})
		if gotLegacy == nil || gotLegacy.TruncatedReason != nil {
			t.Fatalf("legacy/unknown truncated_reason = %+v, want nil TruncatedReason", gotLegacy)
		}
	}
}
