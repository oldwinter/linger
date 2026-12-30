package agentruntimestate

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

func TestRunTokenCountsPreserveReasoningSubset(t *testing.T) {
	zero, reasoning, tooMuch := int64(0), int64(10), int64(21)
	for _, test := range []struct {
		name   string
		counts RunTokenCounts
		valid  bool
	}{
		{"unknown reasoning", RunTokenCounts{Input: 10, CacheRead: 30, Output: 20}, true},
		{"known zero reasoning", RunTokenCounts{Output: 20, Reasoning: &zero}, true},
		{"reasoning within output", RunTokenCounts{Output: 20, Reasoning: &reasoning}, true},
		{"reasoning exceeds output", RunTokenCounts{Output: 20, Reasoning: &tooMuch}, false},
		{"negative cache", RunTokenCounts{CacheRead: -1}, false},
		{"unsafe JSON integer", RunTokenCounts{Input: 9007199254740992}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			if validTokenCounts(test.counts) != test.valid {
				t.Fatalf("valid=%v want %v", validTokenCounts(test.counts), test.valid)
			}
		})
	}
}

func TestFilterLocalRunUsageSkipsInvalidEntriesWithoutRejectingReceipt(t *testing.T) {
	valid := `{"provider":"anthropic","model":"claude-sonnet","input":10,"cache_read":0,"cache_write":0,"output":5}`
	synthetic := `{"provider":"anthropic","model":"<synthetic>","input":0,"cache_read":0,"cache_write":0,"output":0}`
	reasoningTooLarge := `{"provider":"anthropic","model":"claude-haiku","input":1,"cache_read":0,"cache_write":0,"output":2,"reasoning":3}`
	t.Run("synthetic entry is skipped and valid entry kept", func(t *testing.T) {
		usages, rejected := filterLocalRunUsage(json.RawMessage("["+synthetic+","+valid+"]"), "claude")
		if len(usages) != 1 || usages[0].Model != "claude-sonnet" {
			t.Fatalf("usages=%+v", usages)
		}
		if len(rejected) != 1 || rejected[0].reason != "invalid_entry" || rejected[0].model != "<synthetic>" {
			t.Fatalf("rejected=%+v", rejected)
		}
	})
	t.Run("reasoning above output skips only that entry", func(t *testing.T) {
		usages, rejected := filterLocalRunUsage(json.RawMessage("["+reasoningTooLarge+","+valid+"]"), "claude")
		if len(usages) != 1 || usages[0].Model != "claude-sonnet" || len(rejected) != 1 || rejected[0].model != "claude-haiku" {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})
	t.Run("duplicate models skip the whole receipt usage", func(t *testing.T) {
		usages, rejected := filterLocalRunUsage(json.RawMessage("["+valid+","+valid+"]"), "claude")
		if usages != nil || len(rejected) != 1 || rejected[0].reason != "malformed" {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})
	t.Run("malformed JSON skips the whole receipt usage", func(t *testing.T) {
		usages, rejected := filterLocalRunUsage(json.RawMessage(`[{"model":`), "claude")
		if usages != nil || len(rejected) != 1 || rejected[0].reason != "malformed" {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})
	t.Run("unknown fields are malformed", func(t *testing.T) {
		usages, _ := filterLocalRunUsage(json.RawMessage(`[{"model":"m","unexpected":1}]`), "claude")
		if usages != nil {
			t.Fatalf("usages=%+v", usages)
		}
	})
	t.Run("malformed element does not drop valid siblings", func(t *testing.T) {
		raw := json.RawMessage(`[{"model":"m","unexpected":1},` + valid + `,{"model":123}]`)
		usages, rejected := filterLocalRunUsage(raw, "claude")
		if len(usages) != 1 || usages[0].Model != "claude-sonnet" || len(rejected) != 2 ||
			rejected[0].reason != runUsageRejectedMalformed || rejected[1].reason != runUsageRejectedMalformed {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})
}

func TestFilterLocalRunUsageAcceptsAntigravityAndLegacyUnknownProvider(t *testing.T) {
	t.Run("accepts antigravity provider with reasoning and compactions", func(t *testing.T) {
		raw := json.RawMessage(`[{"provider":"antigravity","model":"gemini-pro","input":100,"cache_read":25,"cache_write":0,"output":40,"reasoning":15,"compaction_count":2}]`)
		usages, rejected := filterLocalRunUsage(raw, "antigravity")
		if len(rejected) != 0 || len(usages) != 1 {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
		if usages[0].Provider != "antigravity" || usages[0].Reasoning == nil || *usages[0].Reasoning != 15 || usages[0].CompactionCount == nil || *usages[0].CompactionCount != 2 {
			t.Fatalf("usage=%+v", usages[0])
		}
	})

	t.Run("accepts unknown provider from older Daemons", func(t *testing.T) {
		raw := json.RawMessage(`[{"provider":"unknown","model":"gemini-pro","input":10,"cache_read":0,"cache_write":0,"output":5,"reasoning":2,"compaction_count":0}]`)
		usages, rejected := filterLocalRunUsage(raw, "antigravity")
		if len(rejected) != 0 || len(usages) != 1 || usages[0].Provider != "unknown" {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})

	t.Run("rejects openai and anthropic providers for antigravity", func(t *testing.T) {
		raw := json.RawMessage(`[
			{"provider":"openai","model":"gemini-a","input":10,"cache_read":0,"cache_write":0,"output":5},
			{"provider":"anthropic","model":"gemini-b","input":10,"cache_read":0,"cache_write":0,"output":5}
		]`)
		usages, rejected := filterLocalRunUsage(raw, "antigravity")
		if len(usages) != 0 || len(rejected) != 2 {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})
}

func TestFilterLocalRunUsageAcceptsPiAndCompactionZeroTokenEntry(t *testing.T) {
	t.Run("accepts pi provider and legacy unknown provider", func(t *testing.T) {
		raw := json.RawMessage(`[
			{"provider":"pi","model":"qwen3-4b","input":50,"cache_read":10,"cache_write":0,"output":25,"reasoning":8,"compaction_count":1},
			{"provider":"unknown","model":"llama-3","input":10,"cache_read":0,"cache_write":0,"output":5}
		]`)
		usages, rejected := filterLocalRunUsage(raw, "pi")
		if len(rejected) != 0 || len(usages) != 2 || usages[0].Provider != "unknown" || usages[1].Provider != "pi" {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})

	t.Run("accepts zero-token compaction entry", func(t *testing.T) {
		raw := json.RawMessage(`[{"provider":"anthropic","model":"claude-sonnet-4-6","input":0,"cache_read":0,"cache_write":0,"output":0,"compaction_count":1}]`)
		usages, rejected := filterLocalRunUsage(raw, "claude")
		if len(rejected) != 0 || len(usages) != 1 || usages[0].CompactionCount == nil || *usages[0].CompactionCount != 1 {
			t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
		}
	})
}

func TestFilterLocalRunUsageAcceptsBYORProvidersAndLegacyUnknown(t *testing.T) {
	t.Parallel()

	for _, runtimeType := range []string{"gemini", "cursor", "opencode", "hermes"} {
		t.Run(runtimeType, func(t *testing.T) {
			raw := json.RawMessage(`[
				{"provider":"` + runtimeType + `","model":"model-a","input":100,"cache_read":20,"cache_write":5,"output":40,"reasoning":10},
				{"provider":"unknown","model":"model-b","input":15,"cache_read":0,"cache_write":0,"output":5},
				{"provider":"openai","model":"model-bad","input":10,"cache_read":0,"cache_write":0,"output":5}
			]`)
			usages, rejected := filterLocalRunUsage(raw, runtimeType)
			if len(usages) != 2 || len(rejected) != 1 || rejected[0].model != "model-bad" {
				t.Fatalf("runtime=%s usages=%+v rejected=%+v", runtimeType, usages, rejected)
			}
		})
	}
}

func TestParseEstimatedContextBreakdownValidation(t *testing.T) {
	t.Parallel()

	valid := []byte(`{"system_instructions_tokens":100,"memory_tokens":50,"skills_tokens":25,"mcp_tools_tokens":75,"history_and_inbox_tokens":150,"total_estimated_tokens":400,"method":"char_estimate_v1","estimated":true}`)
	parsed, ok := parseEstimatedContextBreakdown(valid)
	if !ok || parsed == nil || parsed.TotalEstimatedTokens != 400 || !parsed.Estimated {
		t.Fatalf("expected valid estimated breakdown, got parsed=%+v ok=%v", parsed, ok)
	}

	for _, bad := range []string{
		`{"system_instructions_tokens":100,"memory_tokens":50,"skills_tokens":25,"mcp_tools_tokens":75,"history_and_inbox_tokens":150,"total_estimated_tokens":999,"method":"char_estimate_v1","estimated":true}`,
		`{"system_instructions_tokens":100,"memory_tokens":50,"skills_tokens":25,"mcp_tools_tokens":75,"history_and_inbox_tokens":150,"total_estimated_tokens":400,"method":"char_estimate_v1","estimated":false}`,
		`{"system_instructions_tokens":100,"memory_tokens":50,"skills_tokens":25,"mcp_tools_tokens":75,"history_and_inbox_tokens":150,"total_estimated_tokens":400,"method":"unknown","estimated":true}`,
		`{"system_instructions_tokens":-1,"memory_tokens":0,"skills_tokens":0,"mcp_tools_tokens":0,"history_and_inbox_tokens":0,"total_estimated_tokens":-1,"method":"char_estimate_v1","estimated":true}`,
	} {
		if _, ok := parseEstimatedContextBreakdown([]byte(bad)); ok {
			t.Fatalf("expected invalid breakdown to be rejected: %s", bad)
		}
	}
}

func TestRunHasRecordedOperation(t *testing.T) {
	raw := []byte(`{"op-1":[],"op-2":[{"provider":"pi","model":"qwen","input":10,"cache_read":0,"cache_write":0,"output":5}]}`)
	if !runHasRecordedOperation(raw, "op-1") {
		t.Fatalf("expected op-1 to be recognized")
	}
	if !runHasRecordedOperation(raw, "op-2") {
		t.Fatalf("expected op-2 to be recognized")
	}
	if runHasRecordedOperation(raw, "op-missing") {
		t.Fatalf("expected op-missing not to be recognized")
	}
	if runHasRecordedOperation(nil, "op-1") || runHasRecordedOperation([]byte("not-json"), "op-1") {
		t.Fatalf("expected empty/malformed usage not to match")
	}
}

func TestFilterLocalRunUsageRejectsForgedRecordedAtMsAndStampsMonotonic(t *testing.T) {
	t.Parallel()

	forged := json.RawMessage(`[{"provider":"anthropic","model":"claude-sonnet-4-6","input":10,"cache_read":0,"cache_write":0,"output":5,"recorded_at_ms":999999}]`)
	usages, rejected := filterLocalRunUsage(forged, "claude")
	if len(usages) != 0 || len(rejected) != 1 || rejected[0].reason != runUsageRejectedMalformed {
		t.Fatalf("expected forged recorded_at_ms to be rejected on wire, got usages=%+v rejected=%+v", usages, rejected)
	}

	existing := []byte(`{"ffffffff-ffff-4fff-8fff-ffffffffffff":[{"provider":"anthropic","model":"claude-sonnet-4-6","input":10,"cache_read":0,"cache_write":0,"output":5,"recorded_at_ms":5000}]}`)
	next := stampRunUsageRecordedAtMs(existing, []RunUsage{{Provider: "anthropic", Model: "claude-sonnet-4-6", RunTokenCounts: RunTokenCounts{Input: 2, Output: 1}}}, 4000)
	if len(next) != 1 || next[0].RecordedAtMs != 5001 {
		t.Fatalf("expected monotonic recorded_at_ms=5001 when clock lags existing 5000, got %+v", next)
	}
}

type serializedRunUsageRowLocker struct {
	mu       sync.Mutex
	usage    []byte
	queries  []string
	held     chan struct{}
	released chan struct{}
}

type fakeLockedRunRow struct {
	status string
	epoch  pgtype.Text
	usage  []byte
}

func (r fakeLockedRunRow) Scan(dest ...any) error {
	*(dest[0].(*string)) = r.status
	*(dest[1].(*pgtype.Text)) = r.epoch
	*(dest[2].(*[]byte)) = append([]byte(nil), r.usage...)
	return nil
}

func (l *serializedRunUsageRowLocker) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.queries = append(l.queries, sql)
	return fakeLockedRunRow{
		status: "running",
		epoch:  pgtype.Text{String: "epoch-1", Valid: true},
		usage:  l.usage,
	}
}

func TestStampLockedRunUsageLocksForNoKeyUpdateAndPreventsSameMillisecondCollision(t *testing.T) {
	t.Parallel()

	// Simulate two concurrent RecordRunOperation transactions sharing the exact
	// same wall-clock millisecond (5000): the NO KEY UPDATE lock serializes
	// them so writer 2 observes writer 1's committed usage and stamps 5001.
	locker := &serializedRunUsageRowLocker{
		usage:    []byte(`{}`),
		held:     make(chan struct{}),
		released: make(chan struct{}),
	}
	var rowLock sync.Mutex
	fixedClock := func() int64 { return 5000 }

	op1 := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	op2 := "00000000-0000-4000-8000-000000000001"
	var ts1, ts2 int64
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		rowLock.Lock()
		close(locker.held)
		_, stamped, err := stampLockedRunUsage(t.Context(), locker, "ctx", "run-1", []RunUsage{{
			Provider:       "anthropic",
			Model:          "claude-sonnet-4-6",
			RunTokenCounts: RunTokenCounts{Input: 100, Output: 20},
			Last:           &RunTokenCounts{Input: 100, Output: 20},
		}}, fixedClock)
		if err != nil {
			t.Errorf("writer 1 failed: %v", err)
			rowLock.Unlock()
			return
		}
		ts1 = stamped[0].RecordedAtMs
		updatedMap := map[string][]RunUsage{op1: stamped}
		raw, _ := json.Marshal(updatedMap)
		locker.mu.Lock()
		locker.usage = raw
		locker.mu.Unlock()
		rowLock.Unlock()
		close(locker.released)
	}()

	go func() {
		defer wg.Done()
		<-locker.held
		rowLock.Lock()
		defer rowLock.Unlock()
		<-locker.released
		_, stamped, err := stampLockedRunUsage(t.Context(), locker, "ctx", "run-1", []RunUsage{{
			Provider:       "anthropic",
			Model:          "claude-sonnet-4-6",
			RunTokenCounts: RunTokenCounts{Input: 200, Output: 40},
			Last:           &RunTokenCounts{Input: 200, Output: 40},
		}}, fixedClock)
		if err != nil {
			t.Errorf("writer 2 failed: %v", err)
			return
		}
		ts2 = stamped[0].RecordedAtMs
		locker.mu.Lock()
		existing := decodeRunUsageMap(locker.usage)
		existing[op2] = stamped
		raw, _ := json.Marshal(existing)
		locker.usage = raw
		locker.mu.Unlock()
	}()

	wg.Wait()
	if ts1 != 5000 || ts2 != 5001 {
		t.Fatalf("expected strictly monotonic timestamps (5000, 5001) across concurrent same-ms writers, got (%d, %d)", ts1, ts2)
	}
	selected := SelectRunContextUsage(locker.usage, "claude", "claude-sonnet-4-6")
	if selected.AmbiguousOpOrder || selected.Last == nil || selected.Last.Input != 200 {
		t.Fatalf("expected stamped op2 (ts=5001) to beat lexically larger op1 (ts=5000), got %+v", selected)
	}
	if len(locker.queries) != 2 {
		t.Fatalf("expected 2 locking queries, got %d", len(locker.queries))
	}
	for i, q := range locker.queries {
		if !strings.Contains(strings.ToUpper(q), "FOR NO KEY UPDATE") {
			t.Fatalf("query[%d] missing FOR NO KEY UPDATE row lock: %s", i, q)
		}
	}
}

func TestFilterLocalRunUsageCompactionTokenDetailsAndStatsExtraction(t *testing.T) {
	t.Parallel()

	raw := json.RawMessage(`[{"provider":"openai","model":"gpt-5.4","input":40000,"cache_read":120000,"cache_write":0,"output":3000,"last":{"input":10000,"cache_read":40000,"cache_write":0,"output":1300},"compaction_count":1,"compaction_pre_tokens":195100,"compaction_post_tokens":51300}]`)
	usages, rejected := filterLocalRunUsage(raw, "codex")
	if len(rejected) != 0 || len(usages) != 1 {
		t.Fatalf("usages=%+v rejected=%+v", usages, rejected)
	}
	if usages[0].CompactionPreTokens == nil || *usages[0].CompactionPreTokens != 195100 ||
		usages[0].CompactionPostTokens == nil || *usages[0].CompactionPostTokens != 51300 {
		t.Fatalf("unexpected compaction token fields: %+v", usages[0])
	}

	compactions, model, fallback, pre, post := extractCompactionNoticeStats(usages, true)
	if compactions != 1 || model != "gpt-5.4" || fallback != "" || pre == nil || *pre != 195100 || post == nil || *post != 51300 {
		t.Fatalf("stats = (%d, %q, %q, %v, %v)", compactions, model, fallback, pre, post)
	}
	noCompactionFallback := usages[0]
	noCompactionFallback.CompactionCount = nil
	noCompactionFallback.CompactionFallbackModel = "gpt-5.4-mini"
	if _, _, fallback, _, _ := extractCompactionNoticeStats([]RunUsage{noCompactionFallback}, false); fallback != "" {
		t.Fatalf("fallback extracted without compaction count: %q", fallback)
	}
	sameModelFallback := usages[0]
	sameModelFallback.CompactionFallbackModel = "gpt-5.4"
	if _, _, fallback, _, _ := extractCompactionNoticeStats([]RunUsage{sameModelFallback}, false); fallback != "" {
		t.Fatalf("same-model fallback extracted: %q", fallback)
	}

	// Zero values normalize to nil; negative values are rejected.
	zeroRaw := json.RawMessage(`[{"provider":"anthropic","model":"claude-sonnet-4-6","input":10,"cache_read":0,"cache_write":0,"output":5,"compaction_count":1,"compaction_pre_tokens":0,"compaction_post_tokens":0}]`)
	zeroUsages, zeroRejected := filterLocalRunUsage(zeroRaw, "claude")
	if len(zeroRejected) != 0 || len(zeroUsages) != 1 || zeroUsages[0].CompactionPreTokens != nil || zeroUsages[0].CompactionPostTokens != nil {
		t.Fatalf("expected zero compaction token details normalized to nil, got %+v rejected=%+v", zeroUsages, zeroRejected)
	}

	negRaw := json.RawMessage(`[{"provider":"anthropic","model":"claude-sonnet-4-6","input":10,"cache_read":0,"cache_write":0,"output":5,"compaction_count":1,"compaction_pre_tokens":-5}]`)
	negUsages, negRejected := filterLocalRunUsage(negRaw, "claude")
	if len(negUsages) != 0 || len(negRejected) != 1 {
		t.Fatalf("expected negative compaction_pre_tokens rejected, got usages=%+v rejected=%+v", negUsages, negRejected)
	}

	// Deterministic ID is stable and conforms to TeamHub Id pattern.
	idA := deterministicCompactionNoticeID("run_op:r1:op1")
	idB := deterministicCompactionNoticeID("run_op:r1:op1")
	idC := deterministicCompactionNoticeID("run_op:r1:op2")
	if idA != idB || idA == idC || !strings.HasPrefix(idA, "msg_cmp_") || len(idA) > 64 {
		t.Fatalf("unexpected deterministic ids: %q %q %q", idA, idB, idC)
	}
}

func TestStandaloneCompactionNoticeTrigger(t *testing.T) {
	t.Parallel()
	for sent, want := range map[string]string{"manual": "manual", "auto": "auto", "periodic": "periodic", "": "periodic"} {
		input := RecordUsageTotalsInput{CompactionTrigger: sent}
		if got := input.noticeTrigger(); got != want {
			t.Errorf("trigger %q became %q, want %q", sent, got, want)
		}
	}
}
