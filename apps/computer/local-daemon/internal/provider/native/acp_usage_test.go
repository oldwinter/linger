package native

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestAntigravityMultiStepUsesTranscriptForLastUsageAndPreservesCumulativeBilling(t *testing.T) {
	sessionID := "sess-agy-multistep"
	transcriptLines := strings.Join([]string{
		`{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-16T15:15:13Z","model":"gemini-4-neon","input_tokens":29066,"cache_read_tokens":0,"output_tokens":911}`,
		`{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-16T15:15:23Z","model":"gemini-4-neon","input_tokens":8963,"cache_read_tokens":29067,"output_tokens":682}`,
		`{"step_index":10,"type":"CHECKPOINT","status":"DONE"}`,
		`{"step_index":15,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-16T15:15:40Z","model":"gemini-4-neon","input_tokens":12400,"cache_read_tokens":185000,"output_tokens":1450}`,
		"",
	}, "\n")

	storeRoot := t.TempDir()
	transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(transcriptPath, []byte(transcriptLines), 0o600); err != nil {
		t.Fatal(err)
	}

	turn := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 16),
		requests: newModelRequestClock(GranularityDelta),
	}
	turn.requests.begin("", time.Now().Add(-2*time.Second))
	turn.latestContextSize = 1_000_000
	turn.promptToolCalls = 42

	rawPromptResult := json.RawMessage(`{
		"stopReason": "end_turn",
		"usage": {
			"inputTokens": 489000,
			"cachedReadTokens": 13000000,
			"outputTokens": 40000,
			"thoughtTokens": 7400
		}
	}`)
	total := map[string]TokenCount{}
	last := map[string]TokenCount{}
	offset := int64(0)

	stopReason, gotUsage, nonzero := turn.recordPromptUsage(
		"gemini-4-neon",
		rawPromptResult,
		total,
		last,
		storeRoot,
		sessionID,
		&offset,
	)
	close(turn.events)

	if stopReason != "end_turn" || !gotUsage || !nonzero {
		t.Fatalf("recordPromptUsage = (%q, %v, %v), want (end_turn, true, true)", stopReason, gotUsage, nonzero)
	}
	wantTotal := TokenCount{
		Input:     489_000,
		CacheRead: 13_000_000,
		Output:    47_400,
		Reasoning: 7_400,
	}
	if total["gemini-4-neon"] != wantTotal {
		t.Fatalf("total usage = %+v, want %+v", total["gemini-4-neon"], wantTotal)
	}
	wantLast := TokenCount{
		Input:     12_400,
		CacheRead: 185_000,
		Output:    1_450,
	}
	if last["gemini-4-neon"] != wantLast {
		t.Fatalf("last usage = %+v, want %+v", last["gemini-4-neon"], wantLast)
	}
	if checkpoints := countAntigravityTurnCheckpoints(storeRoot, sessionID, 0); checkpoints != 1 {
		t.Fatalf("checkpoints = %d, want 1", checkpoints)
	}

	var responses []ModelResponse
	for ev := range turn.events {
		if ev.Kind == EventModelResponse && ev.Response != nil {
			responses = append(responses, *ev.Response)
		}
	}
	if len(responses) != 3 {
		t.Fatalf("emitted %d model responses, want 3: %+v", len(responses), responses)
	}
	if responses[2].Usage != wantLast {
		t.Fatalf("final model response usage = %+v, want %+v", responses[2].Usage, wantLast)
	}
}

func TestAntigravityMultiStepFallsBackToUsageUpdateUsedOrOmitsOverWindowLast(t *testing.T) {
	t.Run("uses_usage_update_used_when_transcript_unavailable", func(t *testing.T) {
		turn := &antigravityTurn{
			runCtx:   context.Background(),
			events:   make(chan Event, 8),
			requests: newModelRequestClock(GranularityDelta),
		}
		turn.requests.begin("", time.Now().Add(-time.Second))
		used := int64(220_000)
		turn.promptUsedTokens = &used
		turn.latestContextSize = 1_000_000
		turn.promptToolCalls = 25

		rawPromptResult := json.RawMessage(`{
			"stopReason": "end_turn",
			"usage": {
				"inputTokens": 489000,
				"cachedReadTokens": 13000000,
				"outputTokens": 40000,
				"thoughtTokens": 7400
			}
		}`)
		total := map[string]TokenCount{}
		last := map[string]TokenCount{}
		offset := int64(0)

		turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, "", "", &offset)
		close(turn.events)

		if total["gemini-4-neon"].CacheRead != 13_000_000 {
			t.Fatalf("expected full cumulative total preserved, got %+v", total["gemini-4-neon"])
		}
		wantLast := TokenCount{Input: 220_000}
		if last["gemini-4-neon"] != wantLast {
			t.Fatalf("last = %+v, want %+v", last["gemini-4-neon"], wantLast)
		}
		var responses []ModelResponse
		for ev := range turn.events {
			if ev.Kind == EventModelResponse && ev.Response != nil {
				responses = append(responses, *ev.Response)
			}
		}
		if len(responses) != 1 || responses[0].Usage != wantLast {
			t.Fatalf("responses = %+v, want single response with usage %+v", responses, wantLast)
		}
	})

	t.Run("omits_last_usage_and_skips_over_window_model_response_when_no_single_step_signal", func(t *testing.T) {
		turn := &antigravityTurn{
			runCtx:   context.Background(),
			events:   make(chan Event, 8),
			requests: newModelRequestClock(GranularityDelta),
		}
		turn.requests.begin("", time.Now().Add(-time.Second))
		turn.latestContextSize = 1_000_000
		turn.promptToolCalls = 25

		rawPromptResult := json.RawMessage(`{
			"stopReason": "end_turn",
			"usage": {
				"inputTokens": 489000,
				"cachedReadTokens": 13000000,
				"outputTokens": 40000,
				"thoughtTokens": 7400
			}
		}`)
		total := map[string]TokenCount{}
		last := map[string]TokenCount{"gemini-4-neon": {Input: 999}}
		offset := int64(0)

		turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, "", "", &offset)
		close(turn.events)

		if total["gemini-4-neon"].CacheRead != 13_000_000 {
			t.Fatalf("expected full cumulative total preserved, got %+v", total["gemini-4-neon"])
		}
		if _, ok := last["gemini-4-neon"]; ok {
			t.Fatalf("expected over-window cumulative prompt usage to omit last usage, got %+v", last["gemini-4-neon"])
		}
		for ev := range turn.events {
			if ev.Kind == EventModelResponse {
				t.Fatalf("expected no over-window EventModelResponse, got %+v", ev)
			}
		}
	})

	t.Run("single_step_subagent_inflation_uses_main_transcript_step", func(t *testing.T) {
		sessionID := "sess-agy-subagent"
		storeRoot := t.TempDir()
		transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
		if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
			t.Fatal(err)
		}
		line := `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":5000,"cache_read_tokens":45000,"output_tokens":800}` + "\n"
		if err := os.WriteFile(transcriptPath, []byte(line), 0o600); err != nil {
			t.Fatal(err)
		}

		turn := &antigravityTurn{
			runCtx:   context.Background(),
			events:   make(chan Event, 8),
			requests: newModelRequestClock(GranularityDelta),
		}
		turn.requests.begin("", time.Now().Add(-time.Second))
		rawPromptResult := json.RawMessage(`{
			"stopReason": "end_turn",
			"usage": {
				"inputTokens": 40000,
				"cachedReadTokens": 900000,
				"outputTokens": 5000
			}
		}`)
		total := map[string]TokenCount{}
		last := map[string]TokenCount{}
		offset := int64(0)

		turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, storeRoot, sessionID, &offset)
		close(turn.events)

		wantLast := TokenCount{Input: 5_000, CacheRead: 45_000, Output: 800}
		if last["gemini-4-neon"] != wantLast {
			t.Fatalf("last = %+v, want %+v", last["gemini-4-neon"], wantLast)
		}
	})
}

func TestAntigravityTurnStreamTracksLastStepSeparatelyFromCumulative(t *testing.T) {
	stream := strings.Join([]string{
		`{"event":"init","init":{"model":"gemini-4-neon"}}`,
		`{"event":"step_update","step_update":{"step_index":1,"usage":{"input_tokens":10000,"cache_read_tokens":0,"output_tokens":400,"thinking_tokens":100}}}`,
		`{"event":"step_update","step_update":{"step_index":2,"usage":{"input_tokens":2000,"cache_read_tokens":10400,"output_tokens":300,"thinking_tokens":50}}}`,
		`{"event":"result","result":{"status":"success","response":"done","usage":{"input_tokens":12000,"cache_read_tokens":10400,"output_tokens":700,"thinking_tokens":150}}}`,
		"",
	}, "\n")
	parsed := readAntigravityTurnStream(
		bufio.NewReader(strings.NewReader(stream)),
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		0,
		true,
		nil,
		func() {},
	)
	if parsed.stepUsageCount != 2 {
		t.Fatalf("stepUsageCount = %d, want 2", parsed.stepUsageCount)
	}
	wantLast := TokenCount{Input: 2_000, CacheRead: 10_400, Output: 300, Reasoning: 50}
	if parsed.lastStepUsage.count() != wantLast {
		t.Fatalf("lastStepUsage = %+v, want %+v", parsed.lastStepUsage.count(), wantLast)
	}
}

func TestCodexTurnCompletedDoesNotClobberStreamedLastUsage(t *testing.T) {
	proc := &codexProcess{threadID: "thread-1", model: "gpt-5.4"}
	op := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5.4"}, "", 0, false, true, slog.New(slog.NewTextHandler(io.Discard, nil)))
	op.startStream(context.Background())
	defer op.closeStream()

	// Step 1: 100K prompt + 2K output; Step 2: 160K prompt (100K cached) + 1K output; total = 263K.
	op.observeTokenUsage("thread-1", json.RawMessage(`{
		"total": {"inputTokens": 100000, "cachedInputTokens": 0, "outputTokens": 2000},
		"last": {"inputTokens": 100000, "cachedInputTokens": 0, "outputTokens": 2000}
	}`))
	op.observeTokenUsage("thread-1", json.RawMessage(`{
		"total": {"inputTokens": 260000, "cachedInputTokens": 100000, "outputTokens": 3000},
		"last": {"inputTokens": 160000, "cachedInputTokens": 100000, "outputTokens": 1000}
	}`))

	// turn/completed carries turn-cumulative usage (260K input, 100K cached, 3K output).
	var notice codexNotification
	notice.ThreadID = "thread-1"
	notice.Turn.ID = "turn-1"
	notice.Turn.Status = "completed"
	notice.Turn.Usage = json.RawMessage(`{"input_tokens": 260000, "cached_input_tokens": 100000, "output_tokens": 3000}`)
	op.turnFinished(&notice)

	var out Outcome
	op.collectUsageContext(context.Background(), &out)

	wantTotal := TokenCount{Input: 160_000, CacheRead: 100_000, Output: 3_000}
	wantLast := TokenCount{Input: 60_000, CacheRead: 100_000, Output: 1_000}
	if out.Usage["gpt-5.4"] != wantTotal {
		t.Fatalf("Usage = %+v, want %+v", out.Usage["gpt-5.4"], wantTotal)
	}
	if out.LastUsage["gpt-5.4"] != wantLast {
		t.Fatalf("LastUsage = %+v, want %+v (must not be clobbered by turn-cumulative turn/completed usage)", out.LastUsage["gpt-5.4"], wantLast)
	}
}

func TestAntigravityMultiToolUnderWindowWithoutTranscriptOrUsedEmitsNoModelResponse(t *testing.T) {
	turn := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 8),
		requests: newModelRequestClock(GranularityDelta),
	}
	turn.requests.begin("", time.Now().Add(-time.Second))
	turn.latestContextSize = 1_000_000
	turn.promptToolCalls = 6

	// 804K cumulative turn total across 6 tools stays under the 1M context window,
	// with no transcript and no usage_update.used signal.
	rawPromptResult := json.RawMessage(`{
		"stopReason": "end_turn",
		"usage": {
			"inputTokens": 40000,
			"cachedReadTokens": 760000,
			"outputTokens": 4000
		}
	}`)
	total := map[string]TokenCount{}
	last := map[string]TokenCount{"gemini-4-neon": {Input: 999}}
	offset := int64(0)

	turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, "", "", &offset)
	close(turn.events)

	wantTotal := TokenCount{Input: 40_000, CacheRead: 760_000, Output: 4_000}
	if total["gemini-4-neon"] != wantTotal {
		t.Fatalf("total = %+v, want %+v", total["gemini-4-neon"], wantTotal)
	}
	if _, ok := last["gemini-4-neon"]; ok {
		t.Fatalf("expected LastUsage omitted for multi-tool cumulative 804K without transcript/used, got %+v", last["gemini-4-neon"])
	}
	for ev := range turn.events {
		if ev.Kind == EventModelResponse {
			t.Fatalf("expected zero EventModelResponse for untrusted multi-tool cumulative 804K, got %+v", ev)
		}
	}
}

func TestAntigravityCompactionPrefersFreshUsedOverPreCompactionStepsAndPartialTail(t *testing.T) {
	t.Run("prefers_fresh_post_compaction_used_and_preserves_partial_line_cursor", func(t *testing.T) {
		sessionID := "sess-agy-compact-partial"
		completePrefix := strings.Join([]string{
			`{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-16T15:10:00Z","model":"gemini-4-neon","input_tokens":100000,"cache_read_tokens":798000,"output_tokens":2000}`,
			`{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-16T15:11:00Z","model":"gemini-4-neon","input_tokens":100000,"cache_read_tokens":798000,"output_tokens":2000}`,
			`{"step_index":3,"type":"CHECKPOINT","status":"DONE","created_at":"2026-12-16T15:12:00Z"}`,
		}, "\n") + "\n"
		partialTail := `{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tok`

		storeRoot := t.TempDir()
		transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
		if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(transcriptPath, []byte(completePrefix+partialTail), 0o600); err != nil {
			t.Fatal(err)
		}

		turn := &antigravityTurn{
			runCtx:   context.Background(),
			events:   make(chan Event, 16),
			requests: newModelRequestClock(GranularityDelta),
		}
		turn.requests.begin("", time.Now().Add(-2*time.Second))
		turn.latestContextSize = 1_000_000
		turn.promptToolCalls = 3
		used := int64(120_000)
		turn.promptUsedTokens = &used
		turn.promptUsedObservedAt = time.Date(2026, 12, 16, 15, 12, 5, 0, time.UTC)

		rawPromptResult := json.RawMessage(`{
			"stopReason": "end_turn",
			"usage": {
				"inputTokens": 220000,
				"cachedReadTokens": 1696000,
				"outputTokens": 5000
			}
		}`)
		total := map[string]TokenCount{}
		last := map[string]TokenCount{}
		offset := int64(0)

		turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, storeRoot, sessionID, &offset)
		close(turn.events)

		wantLast := TokenCount{Input: 120_000}
		if last["gemini-4-neon"] != wantLast {
			t.Fatalf("last = %+v, want fresh post-compaction used %+v (must not fall back to pre-compaction 900K)", last["gemini-4-neon"], wantLast)
		}
		if offset != int64(len(completePrefix)) {
			t.Fatalf("cursor offset = %d, want %d (must stop before trailing partial line)", offset, len(completePrefix))
		}
		var responses []ModelResponse
		for ev := range turn.events {
			if ev.Kind == EventModelResponse && ev.Response != nil {
				responses = append(responses, *ev.Response)
			}
		}
		if len(responses) != 1 || responses[0].Usage != wantLast {
			t.Fatalf("responses = %+v, want single fresh post-compaction response %+v", responses, wantLast)
		}

		// Finish flushing the partial line with a trailing newline; the next scan must read it cleanly.
		restOfLine := `ens":15000,"cache_read_tokens":105000,"output_tokens":900}` + "\n"
		f, err := os.OpenFile(transcriptPath, os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(restOfLine); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		_ = f.Close()

		nextScan, nextOffset := scanAntigravityTurnTranscript(storeRoot, sessionID, offset)
		if len(nextScan.Steps) != 1 || nextScan.Steps[0].Usage != (TokenCount{Input: 15_000, CacheRead: 105_000, Output: 900}) {
			t.Fatalf("nextScan.Steps = %+v, want completed step after partial flush", nextScan.Steps)
		}
		if nextOffset != int64(len(completePrefix)+len(partialTail)+len(restOfLine)) {
			t.Fatalf("nextOffset = %d, want full file length", nextOffset)
		}
	})

	t.Run("degrades_cleanly_without_used_instead_of_reusing_pre_compaction_900K", func(t *testing.T) {
		sessionID := "sess-agy-compact-no-used"
		lines := strings.Join([]string{
			`{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":100000,"cache_read_tokens":798000,"output_tokens":2000}`,
			`{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":100000,"cache_read_tokens":798000,"output_tokens":2000}`,
			`{"step_index":3,"type":"CHECKPOINT","status":"DONE"}`,
		}, "\n") + "\n"

		storeRoot := t.TempDir()
		transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
		if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(transcriptPath, []byte(lines), 0o600); err != nil {
			t.Fatal(err)
		}

		turn := &antigravityTurn{
			runCtx:   context.Background(),
			events:   make(chan Event, 8),
			requests: newModelRequestClock(GranularityDelta),
		}
		turn.requests.begin("", time.Now().Add(-time.Second))
		turn.latestContextSize = 1_000_000
		turn.promptToolCalls = 2

		rawPromptResult := json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":200000,"cachedReadTokens":1600000,"outputTokens":4000}}`)
		total := map[string]TokenCount{}
		last := map[string]TokenCount{"gemini-4-neon": {Input: 900_000}}
		offset := int64(0)

		turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, storeRoot, sessionID, &offset)
		close(turn.events)

		if _, ok := last["gemini-4-neon"]; ok {
			t.Fatalf("expected LastUsage cleared after compaction without post-compaction step or used, got %+v", last["gemini-4-neon"])
		}
		for ev := range turn.events {
			if ev.Kind == EventModelResponse {
				t.Fatalf("expected zero EventModelResponse when pre-compaction steps are stale, got %+v", ev)
			}
		}
	})
}

func TestAntigravityTranscriptFiltersMixedAndNormalizedModels(t *testing.T) {
	sessionID := "sess-agy-mixed-models"
	transcriptLines := strings.Join([]string{
		`{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"models/gemini-4-neon","input_tokens":20000,"cache_read_tokens":130000,"output_tokens":1200}`,
		`{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-2.5-flash","input_tokens":500,"cache_read_tokens":7500,"output_tokens":200}`,
		`{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","model":"claude-haiku-4-5","input_tokens":400,"cache_read_tokens":6000,"output_tokens":150}`,
	}, "\n") + "\n"

	storeRoot := t.TempDir()
	transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(transcriptPath, []byte(transcriptLines), 0o600); err != nil {
		t.Fatal(err)
	}

	turn := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 8),
		requests: newModelRequestClock(GranularityDelta),
	}
	turn.requests.begin("", time.Now().Add(-time.Second))
	turn.latestContextSize = 1_000_000
	turn.promptToolCalls = 3

	rawPromptResult := json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":20900,"cachedReadTokens":143500,"outputTokens":1550}}`)
	total := map[string]TokenCount{}
	last := map[string]TokenCount{}
	offset := int64(0)

	turn.recordPromptUsage("gemini-4-neon", rawPromptResult, total, last, storeRoot, sessionID, &offset)
	close(turn.events)

	// Auxiliary gemini-2.5-flash and claude-haiku-4-5 steps must not overwrite primary gemini-4-neon.
	if got := tokenCountPrompt(last["gemini-4-neon"]); got < 150_000 {
		t.Fatalf("last primary prompt tokens = %d (%+v), want primary gemini-4-neon (~150K), not auxiliary model", got, last["gemini-4-neon"])
	}

	// If transcript only contains foreign models, fall back to usage_update.used rather than foreign steps.
	foreignSessionID := "sess-agy-foreign-only"
	foreignPath := filepath.Join(storeRoot, "brain", foreignSessionID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(foreignPath), 0o700); err != nil {
		t.Fatal(err)
	}
	foreignLine := `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-2.5-flash","input_tokens":500,"cache_read_tokens":7500,"output_tokens":200}` + "\n"
	if err := os.WriteFile(foreignPath, []byte(foreignLine), 0o600); err != nil {
		t.Fatal(err)
	}
	turn2 := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 8),
		requests: newModelRequestClock(GranularityDelta),
	}
	turn2.requests.begin("", time.Now().Add(-time.Second))
	turn2.latestContextSize = 1_000_000
	turn2.promptToolCalls = 2
	used := int64(210_000)
	turn2.promptUsedTokens = &used
	offset2 := int64(0)
	last2 := map[string]TokenCount{}
	turn2.recordPromptUsage("gemini-4-neon", json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":100000,"cachedReadTokens":500000,"outputTokens":3000}}`), map[string]TokenCount{}, last2, storeRoot, foreignSessionID, &offset2)
	close(turn2.events)
	if last2["gemini-4-neon"] != (TokenCount{Input: 210_000}) {
		t.Fatalf("foreign-only transcript last = %+v, want usage_update.used 210000", last2["gemini-4-neon"])
	}
}

func TestScanAntigravityTurnTranscriptCursorSafety(t *testing.T) {
	storeRoot := t.TempDir()
	sessionID := "sess-agy-cursor-safety"
	transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
		t.Fatal(err)
	}

	// 1. Missing transcript at turn start starts cleanly at offset 0.
	if got := antigravityTranscriptOffset(storeRoot, sessionID); got != 0 {
		t.Fatalf("missing transcript offset = %d, want 0", got)
	}

	// 2. Truncation must NOT rescan from byte 0 and replay older lines.
	oldTurn := `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":500000,"cache_read_tokens":0,"output_tokens":500}` + "\n"
	extraPadding := strings.Repeat(`{"step_index":2,"type":"USER_INPUT","content":"padding"}`+"\n", 5)
	if err := os.WriteFile(transcriptPath, []byte(oldTurn+extraPadding), 0o600); err != nil {
		t.Fatal(err)
	}
	baseline := antigravityTranscriptOffset(storeRoot, sessionID)
	if baseline <= int64(len(oldTurn)) {
		t.Fatalf("unexpected baseline %d", baseline)
	}
	// Truncate file to just oldTurn (size < baseline).
	if err := os.WriteFile(transcriptPath, []byte(oldTurn), 0o600); err != nil {
		t.Fatal(err)
	}
	scan, nextOffset := scanAntigravityTurnTranscript(storeRoot, sessionID, baseline)
	if len(scan.Steps) != 0 || scan.Checkpoints != 0 {
		t.Fatalf("truncated scan replayed old lines: %+v", scan)
	}
	if nextOffset != int64(len(oldTurn)) {
		t.Fatalf("truncated nextOffset = %d, want %d", nextOffset, len(oldTurn))
	}
	// New line appended AFTER truncation is scanned normally.
	newLine := `{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":12000,"cache_read_tokens":0,"output_tokens":300}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(oldTurn+newLine), 0o600); err != nil {
		t.Fatal(err)
	}
	scan2, nextOffset2 := scanAntigravityTurnTranscript(storeRoot, sessionID, nextOffset)
	if len(scan2.Steps) != 1 || scan2.Steps[0].Usage.Input != 12_000 {
		t.Fatalf("post-truncation scan = %+v, want single new step 12000", scan2.Steps)
	}
	if nextOffset2 != int64(len(oldTurn)+len(newLine)) {
		t.Fatalf("post-truncation nextOffset = %d, want %d", nextOffset2, len(oldTurn)+len(newLine))
	}

	// 3. Unreadable baseline must return invalid offset (-1) and refuse to scan from byte 0.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		if err := os.Chmod(transcriptPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(transcriptPath, 0o600) })
		badOffset := antigravityTranscriptOffset(storeRoot, sessionID)
		if badOffset != antigravityTranscriptOffsetInvalid {
			t.Fatalf("unreadable transcript offset = %d, want %d", badOffset, antigravityTranscriptOffsetInvalid)
		}
		if err := os.Chmod(transcriptPath, 0o600); err != nil {
			t.Fatal(err)
		}
		invalidScan, stillInvalid := scanAntigravityTurnTranscript(storeRoot, sessionID, badOffset)
		if len(invalidScan.Steps) != 0 || stillInvalid != antigravityTranscriptOffsetInvalid {
			t.Fatalf("invalid offset scan = (%+v, %d), want empty scan and unchanged invalid offset", invalidScan, stillInvalid)
		}
	}
}

func TestAntigravitySupersededGenerationOnlyRecordsBillingUsage(t *testing.T) {
	total := map[string]TokenCount{}
	last := map[string]TokenCount{
		"gemini-4-neon": {Input: 50_000, CacheRead: 100_000, Output: 500},
	}
	rawGen1 := json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":20000,"cachedReadTokens":80000,"outputTokens":1000,"thoughtTokens":200}}`)

	gotUsage, nonzero := recordSupersededPromptBillingUsage("gemini-4-neon", rawGen1, total)
	if !gotUsage || !nonzero {
		t.Fatalf("recordSupersededPromptBillingUsage = (%v, %v), want (true, true)", gotUsage, nonzero)
	}
	wantTotal := TokenCount{Input: 20_000, CacheRead: 80_000, Output: 1_200, Reasoning: 200}
	if total["gemini-4-neon"] != wantTotal {
		t.Fatalf("total = %+v, want %+v", total["gemini-4-neon"], wantTotal)
	}
	// Active generation's last usage remains completely untouched.
	if last["gemini-4-neon"] != (TokenCount{Input: 50_000, CacheRead: 100_000, Output: 500}) {
		t.Fatalf("last mutated unexpectedly: %+v", last["gemini-4-neon"])
	}
}

func TestCodexCompactionAllowsDecreasedTotalAndRejectsZeroRolloutLast(t *testing.T) {
	proc := &codexProcess{threadID: "thread-compact", model: "gpt-5.4"}
	op := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5.4"}, "", 0, false, true, slog.New(slog.NewTextHandler(io.Discard, nil)))
	op.startStream(context.Background())
	defer op.closeStream()

	// Pre-compaction step: total 500K, last 200K.
	op.observeTokenUsage("thread-compact", json.RawMessage(`{
		"total": {"inputTokens": 495000, "cachedInputTokens": 400000, "outputTokens": 5000},
		"last": {"inputTokens": 198000, "cachedInputTokens": 150000, "outputTokens": 2000}
	}`))
	// Exact duplicate repeat must still be ignored.
	op.observeTokenUsage("thread-compact", json.RawMessage(`{
		"total": {"inputTokens": 495000, "cachedInputTokens": 400000, "outputTokens": 5000},
		"last": {"inputTokens": 198000, "cachedInputTokens": 150000, "outputTokens": 2000}
	}`))
	// Post-compaction total drops to 45K (decreased from 500K); must advance and update streamedLastUsage.
	op.observeTokenUsage("thread-compact", json.RawMessage(`{
		"total": {"inputTokens": 44000, "cachedInputTokens": 20000, "outputTokens": 1000},
		"last": {"inputTokens": 44000, "cachedInputTokens": 20000, "outputTokens": 1000}
	}`))
	// Repeat of the post-compaction 45K total must be ignored.
	op.observeTokenUsage("thread-compact", json.RawMessage(`{
		"total": {"inputTokens": 44000, "cachedInputTokens": 20000, "outputTokens": 1000},
		"last": {"inputTokens": 44000, "cachedInputTokens": 20000, "outputTokens": 1000}
	}`))

	op.closeStream()
	var responses []ModelResponse
	for ev := range op.events {
		if ev.Kind == EventModelResponse && ev.Response != nil {
			responses = append(responses, *ev.Response)
		}
	}
	if len(responses) != 2 {
		t.Fatalf("emitted %d ModelResponse events, want 2 (pre-compaction + post-compaction decreased total): %+v", len(responses), responses)
	}
	wantPost := TokenCount{Input: 24_000, CacheRead: 20_000, Output: 1_000}
	if responses[1].Usage != wantPost {
		t.Fatalf("post-compaction response usage = %+v, want %+v", responses[1].Usage, wantPost)
	}

	// Rollout with empty/zero last_token_usage must neither clobber streamedLastUsage nor emit zero LastUsage.
	home := t.TempDir()
	sessionsDir := filepath.Join(home, "sessions")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	ts := time.Now().UTC().Add(time.Second).Format(time.RFC3339Nano)
	rolloutPath := filepath.Join(sessionsDir, "rollout-zero-last.jsonl")
	rolloutLines := strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"thread-compact"}}`,
		`{"timestamp":"` + ts + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":44000,"cached_input_tokens":20000,"output_tokens":1000},"last_token_usage":{}}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(rolloutPath, []byte(rolloutLines), 0o600); err != nil {
		t.Fatal(err)
	}
	proc.home = home

	var out Outcome
	op.collectUsageContext(context.Background(), &out)
	if out.LastUsage["gpt-5.4"] != wantPost {
		t.Fatalf("LastUsage = %+v, want preserved streamed post-compaction %+v", out.LastUsage, wantPost)
	}

	// When neither live nor rollout has non-zero last_token_usage, LastUsage must remain nil (never empty TokenCount{}).
	opNoStream := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5.4"}, "", 0, false, true, slog.New(slog.NewTextHandler(io.Discard, nil)))
	var outZeroLast Outcome
	opNoStream.collectUsageContext(context.Background(), &outZeroLast)
	if outZeroLast.LastUsage != nil {
		t.Fatalf("expected nil LastUsage for zero rollout last_token_usage, got %+v", outZeroLast.LastUsage)
	}
	if outZeroLast.Usage["gpt-5.4"] != wantPost {
		t.Fatalf("expected total Usage still recovered from rollout, got %+v", outZeroLast.Usage)
	}
}
