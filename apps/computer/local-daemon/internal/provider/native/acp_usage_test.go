package native

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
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
