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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

	// Auxiliary gemini-2.5-flash and claude-haiku-4-5 steps must not overwrite primary gemini-4-neon,
	// and mixed-model cumulative RPC usage (165,950) must NOT replace the filtered primary step (151,200).
	wantPrimary := TokenCount{Input: 20_000, CacheRead: 130_000, Output: 1_200}
	if last["gemini-4-neon"] != wantPrimary {
		t.Fatalf("last primary = %+v (total %d), want exact primary step %+v (151200, not mixed RPC sum 165950)",
			last["gemini-4-neon"], tokenCountPrompt(last["gemini-4-neon"])+last["gemini-4-neon"].Output, wantPrimary)
	}
	var mixedResponses []ModelResponse
	for ev := range turn.events {
		if ev.Kind == EventModelResponse && ev.Response != nil {
			mixedResponses = append(mixedResponses, *ev.Response)
		}
	}
	if len(mixedResponses) != 1 || mixedResponses[0].Usage != wantPrimary {
		t.Fatalf("mixed model responses = %+v, want single primary step %+v", mixedResponses, wantPrimary)
	}

	// Even with zero tool calls, filtering foreign-model steps must forbid mixed RPC overwrite.
	turnZeroTools := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 8),
		requests: newModelRequestClock(GranularityDelta),
	}
	turnZeroTools.requests.begin("", time.Now().Add(-time.Second))
	turnZeroTools.latestContextSize = 1_000_000
	turnZeroTools.promptToolCalls = 0
	offsetZero := int64(0)
	lastZero := map[string]TokenCount{}
	turnZeroTools.recordPromptUsage("gemini-4-neon", rawPromptResult, map[string]TokenCount{}, lastZero, storeRoot, sessionID, &offsetZero)
	close(turnZeroTools.events)
	if lastZero["gemini-4-neon"] != wantPrimary {
		t.Fatalf("zero-tool mixed-model last = %+v, want exact primary step %+v (must not overwrite with mixed RPC 165950)", lastZero["gemini-4-neon"], wantPrimary)
	}

	// If transcript only contains foreign models, fall back to usage_update.used rather than foreign steps
	// (and with zero tool calls and no used, omit LastUsage instead of attributing foreign RPC usage).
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

	turnForeignNoUsed := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 8),
		requests: newModelRequestClock(GranularityDelta),
	}
	turnForeignNoUsed.requests.begin("", time.Now().Add(-time.Second))
	turnForeignNoUsed.latestContextSize = 1_000_000
	offset3 := int64(0)
	last3 := map[string]TokenCount{}
	turnForeignNoUsed.recordPromptUsage("gemini-4-neon", json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":500,"cachedReadTokens":7500,"outputTokens":200}}`), map[string]TokenCount{}, last3, storeRoot, foreignSessionID, &offset3)
	close(turnForeignNoUsed.events)
	if _, ok := last3["gemini-4-neon"]; ok {
		t.Fatalf("foreign-only zero-tool transcript without used must omit primary last, got %+v", last3["gemini-4-neon"])
	}
}

func TestScanAntigravityTurnTranscriptCursorSafety(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestAntigravityEmptyAndZeroPromptUsageClearsStaleLastAndSkipsZeroResponse(t *testing.T) {
	t.Parallel()
	storeRoot := t.TempDir()
	sessionID := "sess-agy-empty-usage"
	transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
		t.Fatal(err)
	}
	stepLine := `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":10000,"cache_read_tokens":50000,"output_tokens":300}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(stepLine), 0o600); err != nil {
		t.Fatal(err)
	}

	turn := &antigravityTurn{
		runCtx:   context.Background(),
		events:   make(chan Event, 8),
		requests: newModelRequestClock(GranularityDelta),
	}
	turn.requests.begin("", time.Now().Add(-time.Second))

	total := map[string]TokenCount{}
	last := map[string]TokenCount{"gemini-4-neon": {Input: 150_000}}
	offset := int64(0)

	// 1. Nil usage clears stale last, advances transcript offset, and emits nothing.
	stop, gotUsage, nonzero := turn.recordPromptUsage("gemini-4-neon", json.RawMessage(`{"stopReason":"end_turn"}`), total, last, storeRoot, sessionID, &offset)
	if stop != "end_turn" || gotUsage || nonzero {
		t.Fatalf("nil usage = (%q, %v, %v), want (end_turn, false, false)", stop, gotUsage, nonzero)
	}
	if _, ok := last["gemini-4-neon"]; ok {
		t.Fatalf("expected stale last cleared on nil usage, got %+v", last)
	}
	if len(total) != 0 {
		t.Fatalf("expected empty total on nil usage, got %+v", total)
	}
	if offset != int64(len(stepLine)) {
		t.Fatalf("offset = %d, want %d after advancing past nil-usage transcript lines", offset, len(stepLine))
	}

	// 2. All-zero usage also clears stale last, writes no zero total/last entries, and emits no EventModelResponse.
	last["gemini-4-neon"] = TokenCount{Input: 80_000}
	stop, gotUsage, nonzero = turn.recordPromptUsage("gemini-4-neon", json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":0,"outputTokens":0,"cachedReadTokens":0}}`), total, last, storeRoot, sessionID, &offset)
	close(turn.events)
	if stop != "end_turn" || gotUsage || nonzero {
		t.Fatalf("zero usage = (%q, %v, %v), want (end_turn, false, false)", stop, gotUsage, nonzero)
	}
	if _, ok := last["gemini-4-neon"]; ok {
		t.Fatalf("expected stale last cleared on zero usage, got %+v", last)
	}
	if len(total) != 0 {
		t.Fatalf("expected zero usage not written into total, got %+v", total)
	}
	for ev := range turn.events {
		if ev.Kind == EventModelResponse {
			t.Fatalf("unexpected EventModelResponse on empty/zero usage: %+v", ev)
		}
	}

	// 3. Superseded zero usage must not insert a zero entry into total.
	if supGot, supNonzero := recordSupersededPromptBillingUsage("gemini-4-neon", json.RawMessage(`{"usage":{"inputTokens":0}}`), total); supGot || supNonzero || len(total) != 0 {
		t.Fatalf("superseded zero usage = (%v, %v, %+v), want (false, false, empty)", supGot, supNonzero, total)
	}
}

func TestAntigravityCrossGenerationCursorSkipsSupersededStepsWithoutDroppingActiveGen(t *testing.T) {
	t.Parallel()
	storeRoot := t.TempDir()
	sessionID := "sess-agy-cross-gen"
	transcriptPath := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
		t.Fatal(err)
	}

	// Gen 1 writes a pre-compaction step and a checkpoint before Gen 2 supersedes it.
	gen1Lines := strings.Join([]string{
		`{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":100000,"cache_read_tokens":798000,"output_tokens":2000}`,
		`{"step_index":2,"type":"CHECKPOINT","status":"DONE"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(transcriptPath, []byte(gen1Lines), 0o600); err != nil {
		t.Fatal(err)
	}

	outR, outW := io.Pipe()
	t.Cleanup(func() {
		_ = outR.Close()
		_ = outW.Close()
	})
	go func() {
		_, _ = io.Copy(io.Discard, outR)
	}()

	conn := newACPConn(outW, func(acpFrame) {})
	turn := &antigravityTurn{
		proc:     &acpProcess{conn: conn},
		runCtx:   context.Background(),
		events:   make(chan Event, 16),
		requests: newModelRequestClock(GranularityDelta),
		tools:    map[string]BackgroundTool{},
	}
	turn.requests.begin("", time.Now().Add(-2*time.Second))
	queue := newACPPromptQueue()
	activeGen := uint64(1)
	stepOffset := int64(0)

	// No steers pending -> sendWakePrompt is a no-op and must not alter stepOffset.
	sent, release0, err := turn.sendWakePrompt(sessionID, &activeGen, queue, storeRoot, &stepOffset)
	if err != nil || sent || release0 != nil || stepOffset != 0 || activeGen != 1 {
		t.Fatalf("empty wake = (sent=%v, err=%v, offset=%d, gen=%d), want no-op", sent, err, stepOffset, activeGen)
	}

	// Queue a steer that supersedes Gen 1 -> sendWakePrompt launches Gen 2 and advances stepOffset past Gen 1 lines.
	steerDone := make(chan error, 1)
	turn.steers = append(turn.steers, &antigravitySteer{text: "steer to gen 2", done: steerDone})
	sent, release2, err := turn.sendWakePrompt(sessionID, &activeGen, queue, storeRoot, &stepOffset)
	if err != nil || !sent || release2 == nil {
		t.Fatalf("wake gen 2 = (sent=%v, err=%v), want sent", sent, err)
	}
	defer release2()
	if activeGen != 2 || stepOffset != int64(len(gen1Lines)) {
		t.Fatalf("after wake: activeGen=%d stepOffset=%d, want (2, %d)", activeGen, stepOffset, len(gen1Lines))
	}

	// Gen 1's superseded RPC returns late: only billing total is recorded; stepOffset stays at Gen 2 baseline.
	total := map[string]TokenCount{}
	last := map[string]TokenCount{}
	if got, nz := recordSupersededPromptBillingUsage("gemini-4-neon", json.RawMessage(`{"usage":{"inputTokens":100000,"cachedReadTokens":798000,"outputTokens":2000}}`), total); !got || !nz {
		t.Fatalf("superseded gen 1 billing = (%v, %v), want (true, true)", got, nz)
	}
	if stepOffset != int64(len(gen1Lines)) {
		t.Fatalf("superseded gen 1 mutated stepOffset to %d", stepOffset)
	}

	// Gen 2 writes its own fresh step after Gen 1's lines.
	gen2Line := `{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":8000,"cache_read_tokens":42000,"output_tokens":600}` + "\n"
	f, err := os.OpenFile(transcriptPath, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(gen2Line); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	// Gen 2 completes: recordPromptUsage must scan ONLY Gen 2's line (not Gen 1's 900K step or checkpoint).
	turn.latestContextSize = 1_000_000
	turn.promptToolCalls = 1
	turn.recordPromptUsage("gemini-4-neon", json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":8000,"cachedReadTokens":42000,"outputTokens":600}}`), total, last, storeRoot, sessionID, &stepOffset)
	close(turn.events)

	wantGen2 := TokenCount{Input: 8_000, CacheRead: 42_000, Output: 600}
	if last["gemini-4-neon"] != wantGen2 {
		t.Fatalf("gen 2 last = %+v, want %+v (must not include gen 1 step or checkpoint)", last["gemini-4-neon"], wantGen2)
	}
	wantTotal := TokenCount{Input: 108_000, CacheRead: 840_000, Output: 2_600}
	if total["gemini-4-neon"] != wantTotal {
		t.Fatalf("total = %+v, want %+v (gen 1 + gen 2 billing)", total["gemini-4-neon"], wantTotal)
	}
	var responses []ModelResponse
	for ev := range turn.events {
		if ev.Kind == EventModelResponse && ev.Response != nil {
			responses = append(responses, *ev.Response)
		}
	}
	if len(responses) != 1 || responses[0].Usage != wantGen2 {
		t.Fatalf("gen 2 responses = %+v, want single gen 2 step %+v", responses, wantGen2)
	}
	if stepOffset != int64(len(gen1Lines)+len(gen2Line)) {
		t.Fatalf("final stepOffset = %d, want %d", stepOffset, len(gen1Lines)+len(gen2Line))
	}
}

func TestCodexCompactionDeduplicatesRepeatedTotalAndRejectsStaleRollout(t *testing.T) {
	t.Parallel()
	t.Run("live_compaction_dedups_repeated_pre_compaction_total_and_accepts_post_compaction_drop", func(t *testing.T) {
		proc := &codexProcess{threadID: "thread-dedup", model: "gpt-5.4"}
		op := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5.4"}, "", 0, false, true, slog.New(slog.NewTextHandler(io.Discard, nil)))
		op.startStream(context.Background())
		defer op.closeStream()

		// Pre-compaction step: total 500K, last 200K.
		op.observeTokenUsage("thread-dedup", json.RawMessage(`{
			"total": {"inputTokens": 495000, "cachedInputTokens": 400000, "outputTokens": 5000},
			"last": {"inputTokens": 198000, "cachedInputTokens": 150000, "outputTokens": 2000}
		}`))
		// Succeeded contextCompaction clears streamedLastUsage without breaking total dedup.
		op.item("item/completed", &codexItem{ID: "cmp-1", Type: "contextCompaction", Status: "completed"})

		// Repeated pre-compaction total (500K) right after compaction MUST be ignored.
		op.observeTokenUsage("thread-dedup", json.RawMessage(`{
			"total": {"inputTokens": 495000, "cachedInputTokens": 400000, "outputTokens": 5000},
			"last": {"inputTokens": 198000, "cachedInputTokens": 150000, "outputTokens": 2000}
		}`))
		op.mu.Lock()
		staleResurrected := op.streamedLastUsage
		op.mu.Unlock()
		if staleResurrected != nil {
			t.Fatalf("repeated pre-compaction total resurrected streamedLastUsage: %+v", staleResurrected)
		}

		// Lagging rollout missing the compaction must neither overwrite compactions nor resurrect stale last.
		home := t.TempDir()
		sessionsDir := filepath.Join(home, "sessions")
		if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		ts := time.Now().UTC().Add(time.Second).Format(time.RFC3339Nano)
		laggingRollout := strings.Join([]string{
			`{"type":"session_meta","payload":{"id":"thread-dedup"}}`,
			`{"timestamp":"` + ts + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":495000,"cached_input_tokens":400000,"output_tokens":5000},"last_token_usage":{"input_tokens":198000,"cached_input_tokens":150000,"output_tokens":2000}}}}`,
		}, "\n") + "\n"
		if err := os.WriteFile(filepath.Join(sessionsDir, "rollout-lag.jsonl"), []byte(laggingRollout), 0o600); err != nil {
			t.Fatal(err)
		}
		proc.home = home

		var outLag Outcome
		op.collectUsageContext(context.Background(), &outLag)
		if outLag.LastUsage != nil {
			t.Fatalf("lagging rollout resurrected pre-compaction LastUsage: %+v", outLag.LastUsage)
		}
		if outLag.CompactionCount == nil || *outLag.CompactionCount != 1 {
			t.Fatalf("CompactionCount = %v, want 1 preserved from live compaction", outLag.CompactionCount)
		}

		// A genuine post-compaction drop to 45K still advances cleanly.
		op.observeTokenUsage("thread-dedup", json.RawMessage(`{
			"total": {"inputTokens": 44000, "cachedInputTokens": 20000, "outputTokens": 1000},
			"last": {"inputTokens": 44000, "cachedInputTokens": 20000, "outputTokens": 1000}
		}`))
		// And even with the stale rollout still on disk, live streamedLast (45K) must NOT be clobbered by rollout 200K,
		// AND cumulative Usage must include BOTH pre-compaction rollout (500K) and post-compaction live (45K) = 545K.
		var outLive Outcome
		op.collectUsageContext(context.Background(), &outLive)
		wantPost := TokenCount{Input: 24_000, CacheRead: 20_000, Output: 1_000}
		if outLive.LastUsage["gpt-5.4"] != wantPost {
			t.Fatalf("live post-compaction LastUsage = %+v, want %+v (must not be clobbered by stale rollout 200K)", outLive.LastUsage, wantPost)
		}
		wantReconciledTotal := TokenCount{Input: 119_000, CacheRead: 420_000, Output: 6_000}
		if outLive.Usage["gpt-5.4"] != wantReconciledTotal {
			t.Fatalf("lagging rollout + post-compaction live Usage = %+v, want %+v (500K pre + 45K post, must not drop 45K)", outLive.Usage, wantReconciledTotal)
		}

		// Once the rollout catches up with compaction + post-compaction 45K, generation reconciliation must NOT double-count 45K.
		ts2 := time.Now().UTC().Add(2 * time.Second).Format(time.RFC3339Nano)
		ts3 := time.Now().UTC().Add(3 * time.Second).Format(time.RFC3339Nano)
		caughtUpRollout := laggingRollout +
			`{"timestamp":"` + ts2 + `","type":"compacted","payload":{}}` + "\n" +
			`{"timestamp":"` + ts3 + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":44000,"cached_input_tokens":20000,"output_tokens":1000},"last_token_usage":{"input_tokens":44000,"cached_input_tokens":20000,"output_tokens":1000}}}}` + "\n"
		if err := os.WriteFile(filepath.Join(sessionsDir, "rollout-lag.jsonl"), []byte(caughtUpRollout), 0o600); err != nil {
			t.Fatal(err)
		}
		var outCaughtUp Outcome
		op.collectUsageContext(context.Background(), &outCaughtUp)
		if outCaughtUp.Usage["gpt-5.4"] != wantReconciledTotal {
			t.Fatalf("caught-up rollout Usage = %+v, want %+v (must not double-count post-compaction 45K)", outCaughtUp.Usage, wantReconciledTotal)
		}
		if outCaughtUp.LastUsage["gpt-5.4"] != wantPost {
			t.Fatalf("caught-up rollout LastUsage = %+v, want %+v", outCaughtUp.LastUsage, wantPost)
		}

		op.closeStream()
		var responses []ModelResponse
		for ev := range op.events {
			if ev.Kind == EventModelResponse && ev.Response != nil {
				responses = append(responses, *ev.Response)
			}
		}
		if len(responses) != 2 {
			t.Fatalf("emitted %d ModelResponse events, want 2 (pre-compaction + post-compaction, duplicate deduped): %+v", len(responses), responses)
		}
	})

	t.Run("rollout_ahead_compaction_clears_stale_live_last", func(t *testing.T) {
		home := t.TempDir()
		sessionsDir := filepath.Join(home, "sessions")
		if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		start := time.Now().UTC()
		ts1 := start.Add(time.Second).Format(time.RFC3339Nano)
		ts2 := start.Add(2 * time.Second).Format(time.RFC3339Nano)
		rollout := strings.Join([]string{
			`{"type":"session_meta","payload":{"id":"thread-ahead"}}`,
			`{"timestamp":"` + ts1 + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":198000,"cached_input_tokens":150000,"output_tokens":2000},"last_token_usage":{"input_tokens":198000,"cached_input_tokens":150000,"output_tokens":2000}}}}`,
			`{"timestamp":"` + ts2 + `","type":"compacted","payload":{}}`,
		}, "\n") + "\n"
		if err := os.WriteFile(filepath.Join(sessionsDir, "rollout-ahead.jsonl"), []byte(rollout), 0o600); err != nil {
			t.Fatal(err)
		}
		proc := &codexProcess{home: home, threadID: "thread-ahead", model: "gpt-5.4"}
		op := newCodexOperation(proc, Profile{}, RunSpec{Model: "gpt-5.4"}, "", 0, false, true, slog.New(slog.NewTextHandler(io.Discard, nil)))
		op.startedAt = start
		op.streamedLastUsage = &codexUsage{Input: 198_000, Cached: 150_000, Output: 2_000}
		op.streamedByGen = map[int]codexUsage{0: {Input: 198_000, Cached: 150_000, Output: 2_000}}

		var out Outcome
		op.collectUsageContext(context.Background(), &out)
		if out.LastUsage != nil {
			t.Fatalf("expected rollout-ahead compaction to clear stale pre-compaction live LastUsage, got %+v", out.LastUsage)
		}
		if out.CompactionCount == nil || *out.CompactionCount != 1 {
			t.Fatalf("CompactionCount = %v, want 1", out.CompactionCount)
		}
	})

	t.Run("rollout_dedups_paired_compaction_events_and_ignores_zero_delta_repeat", func(t *testing.T) {
		home := t.TempDir()
		sessionsDir := filepath.Join(home, "sessions")
		if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		start := time.Now().UTC()
		before := start.Add(-time.Minute).Format(time.RFC3339Nano)
		after1 := start.Add(time.Second).Format(time.RFC3339Nano)
		after2 := start.Add(2 * time.Second).Format(time.RFC3339Nano)
		after3 := start.Add(3 * time.Second).Format(time.RFC3339Nano)
		rollout := strings.Join([]string{
			`{"type":"session_meta","payload":{"id":"thread-rollout-dedup"}}`,
			`{"timestamp":"` + before + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":500000,"cached_input_tokens":400000,"output_tokens":5000},"last_token_usage":{"input_tokens":200000,"cached_input_tokens":150000,"output_tokens":2000}}}}`,
			`{"timestamp":"` + after1 + `","type":"compacted","payload":{}}`,
			`{"timestamp":"` + after2 + `","type":"event_msg","payload":{"type":"context_compacted"}}`,
			// Repeated pre-compaction total with zero delta must NOT resurrect last=200K or mark usage advanced.
			`{"timestamp":"` + after3 + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":500000,"cached_input_tokens":400000,"output_tokens":5000},"last_token_usage":{"input_tokens":200000,"cached_input_tokens":150000,"output_tokens":2000}}}}`,
		}, "\n") + "\n"
		if err := os.WriteFile(filepath.Join(sessionsDir, "rollout-dedup.jsonl"), []byte(rollout), 0o600); err != nil {
			t.Fatal(err)
		}
		got, ok := codexScanRollout(home, "thread-rollout-dedup", start, true)
		if ok || got.last != nil {
			t.Fatalf("zero-delta repeat after compaction should not produce usage or stale last, got ok=%v rollout=%+v", ok, got)
		}

		// Appending a genuine post-compaction token_count produces compaction_count=1 (deduped pair) and fresh last=45K.
		after4 := start.Add(4 * time.Second).Format(time.RFC3339Nano)
		f, err := os.OpenFile(filepath.Join(sessionsDir, "rollout-dedup.jsonl"), os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString(`{"timestamp":"` + after4 + `","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":44000,"cached_input_tokens":20000,"output_tokens":1000},"last_token_usage":{"input_tokens":44000,"cached_input_tokens":20000,"output_tokens":1000}}}}` + "\n")
		_ = f.Close()
		if err != nil {
			t.Fatal(err)
		}
		got, ok = codexScanRollout(home, "thread-rollout-dedup", start, true)
		if !ok {
			t.Fatal("expected valid rollout after post-compaction token_count")
		}
		if got.compactions != 1 {
			t.Fatalf("compactions = %d, want 1 (paired compacted + context_compacted deduped)", got.compactions)
		}
		wantPost := TokenCount{Input: 24_000, CacheRead: 20_000, Output: 1_000}
		if got.last == nil || got.last.receipt() != wantPost {
			t.Fatalf("rollout last = %+v, want %+v", got.last, wantPost)
		}
	})
}

func TestAntigravityTurnStreamSparseUsageFrames(t *testing.T) {
	t.Parallel()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("merges_sparse_partial_frames_within_same_step_without_clobbering_prompt", func(t *testing.T) {
		stream := strings.Join([]string{
			`{"event":"init","init":{"model":"gemini-4-neon"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","usage":{"input_tokens":10000,"cache_read_tokens":0,"output_tokens":400}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","usage":{"input_tokens":2000,"cache_read_tokens":10400,"output_tokens":0}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","usage":{"input_tokens":0,"cache_read_tokens":0,"output_tokens":300,"thinking_tokens":50}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","text_delta":"done"}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"done","usage":{"input_tokens":12000,"cache_read_tokens":10400,"output_tokens":700,"thinking_tokens":50}}}`,
			"",
		}, "\n")
		parsed := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(stream)), logger, 0, true, nil, func() {})
		if parsed.distinctStepCount != 2 || parsed.stepUsageCount != 2 || !parsed.lastStepHasUsage {
			t.Fatalf("parsed counts = (distinct=%d usage=%d lastHas=%v), want (2, 2, true)", parsed.distinctStepCount, parsed.stepUsageCount, parsed.lastStepHasUsage)
		}
		wantLast := TokenCount{Input: 2_000, CacheRead: 10_400, Output: 300, Reasoning: 50}
		gotLast, ok := parsed.resolveSingleStepLastUsage(*parsed.finalResult.Usage)
		if !ok || gotLast != wantLast {
			t.Fatalf("resolveSingleStepLastUsage = (%+v, %v), want (%+v, true)", gotLast, ok, wantLast)
		}
	})

	t.Run("omits_last_usage_when_final_step_omits_usage_instead_of_leaking_cumulative_result", func(t *testing.T) {
		stream := strings.Join([]string{
			`{"event":"init","init":{"model":"gemini-4-neon"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","usage":{"input_tokens":10000,"cache_read_tokens":0,"output_tokens":400}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","text_delta":"final reply"}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"final reply","usage":{"input_tokens":12000,"cache_read_tokens":10400,"output_tokens":700}}}`,
			"",
		}, "\n")
		parsed := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(stream)), logger, 0, true, nil, func() {})
		if parsed.distinctStepCount != 2 || parsed.stepUsageCount != 1 || parsed.lastStepHasUsage {
			t.Fatalf("parsed counts = (distinct=%d usage=%d lastHas=%v), want (2, 1, false)", parsed.distinctStepCount, parsed.stepUsageCount, parsed.lastStepHasUsage)
		}
		if gotLast, ok := parsed.resolveSingleStepLastUsage(*parsed.finalResult.Usage); ok {
			t.Fatalf("expected unavailable single-step last when final step omitted usage, got %+v", gotLast)
		}
		// Session delta path must also report LastUsageUnavailable while preserving deltaUsage total.
		prev := antigravityPrintUsage{InputTokens: 5_000, OutputTokens: 200}
		cumulativeResult := &antigravityPrintResult{
			Status: "SUCCESS",
			Usage:  &antigravityPrintUsage{InputTokens: 17_000, CacheReadTokens: 10_400, OutputTokens: 900},
		}
		delta := antigravitySessionTurnUsage(cumulativeResult, prev, parsed.stepUsage)
		if delta.InputTokens != 12_000 || delta.CacheReadTokens != 10_400 || delta.OutputTokens != 700 {
			t.Fatalf("session delta = %+v, want (12000, 10400, 700)", delta)
		}
		if _, ok := parsed.resolveSingleStepLastUsage(delta); ok {
			t.Fatal("expected session turn with missing final step usage to mark single-step last unavailable")
		}
	})

	t.Run("p2_4_earlier_step_missing_usage_preserves_complete_final_step", func(t *testing.T) {
		// Step 1 omitted usage (tool/sparse frame), while final step 2 reported complete prompt+output usage.
		// result.usage (22.4K input) exceeds stepUsage (12.4K input) only because step 1 omitted usage.
		stream := strings.Join([]string{
			`{"event":"init","init":{"model":"gemini-4-neon"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","usage":{"input_tokens":2000,"cache_read_tokens":10400,"output_tokens":300,"thinking_tokens":50}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"done","usage":{"input_tokens":12000,"cache_read_tokens":10400,"output_tokens":700,"thinking_tokens":50}}}`,
			"",
		}, "\n")
		parsed := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(stream)), logger, 0, true, nil, func() {})
		if !parsed.earlierStepMissingUsage || !parsed.lastStepHasUsage {
			t.Fatalf("expected earlierStepMissingUsage=true lastStepHasUsage=true, got (%v, %v)", parsed.earlierStepMissingUsage, parsed.lastStepHasUsage)
		}
		wantLast := TokenCount{Input: 2_000, CacheRead: 10_400, Output: 300, Reasoning: 50}
		gotLast, ok := parsed.resolveSingleStepLastUsage(*parsed.finalResult.Usage)
		if !ok || gotLast != wantLast {
			t.Fatalf("resolveSingleStepLastUsage = (%+v, %v), want (%+v, true)", gotLast, ok, wantLast)
		}

		// Earlier step with partial output-only usage (no prompt tokens) also must not veto complete final step.
		partialEarlier := strings.Join([]string{
			`{"event":"init","init":{"model":"gemini-4-neon"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","usage":{"output_tokens":400}}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","usage":{"input_tokens":2000,"cache_read_tokens":10400,"output_tokens":300}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"done","usage":{"input_tokens":12000,"cache_read_tokens":10400,"output_tokens":700}}}`,
			"",
		}, "\n")
		parsedPartial := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(partialEarlier)), logger, 0, true, nil, func() {})
		gotPartial, ok := parsedPartial.resolveSingleStepLastUsage(*parsedPartial.finalResult.Usage)
		if !ok || gotPartial != (TokenCount{Input: 2_000, CacheRead: 10_400, Output: 300}) {
			t.Fatalf("partial earlier step resolveSingleStepLastUsage = (%+v, %v), want complete final step", gotPartial, ok)
		}

		// Counter-example 1: All observed steps had complete prompt usage, yet result.usage has an
		// unexplained extra step (silent final step omitted its frame) -> must still fail closed.
		unexplainedFinal := strings.Join([]string{
			`{"event":"init","init":{"model":"gemini-4-neon"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","usage":{"input_tokens":10000,"cache_read_tokens":0,"output_tokens":400}}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"done","usage":{"input_tokens":22000,"cache_read_tokens":10400,"output_tokens":700}}}`,
			"",
		}, "\n")
		parsedUnexplained := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(unexplainedFinal)), logger, 0, true, nil, func() {})
		if got, ok := parsedUnexplained.resolveSingleStepLastUsage(*parsedUnexplained.finalResult.Usage); ok {
			t.Fatalf("expected unexplained extra final step to fail closed, got %+v", got)
		}

		// Counter-example 2: Both an earlier step AND the final step omitted usage -> must still fail closed.
		bothMissing := strings.Join([]string{
			`{"event":"init","init":{"model":"gemini-4-neon"}}`,
			`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","tool_name":"read_file"}}`,
			`{"event":"step_update","step_update":{"step_index":2,"state":"DONE","usage":{"input_tokens":2000,"cache_read_tokens":10400,"output_tokens":300}}}`,
			`{"event":"step_update","step_update":{"step_index":3,"state":"DONE","text_delta":"final reply"}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"final reply","usage":{"input_tokens":22000,"cache_read_tokens":20800,"output_tokens":1000}}}`,
			"",
		}, "\n")
		parsedBoth := readAntigravityTurnStream(bufio.NewReader(strings.NewReader(bothMissing)), logger, 0, true, nil, func() {})
		if got, ok := parsedBoth.resolveSingleStepLastUsage(*parsedBoth.finalResult.Usage); ok {
			t.Fatalf("expected missing final step to fail closed even when earlier step also omitted usage, got %+v", got)
		}
	})
}
