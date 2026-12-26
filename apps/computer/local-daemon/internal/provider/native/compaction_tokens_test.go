package native

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCodexRolloutCapturesPreAndPostCompactionTokens(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	sessionsDir := filepath.Join(home, "sessions", "2026", "12", "20")
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	rolloutPath := filepath.Join(sessionsDir, "rollout-thread-compact.jsonl")
	lines := `{"timestamp":"2026-12-20T08:10:00Z","type":"session_meta","payload":{"id":"thread-compact"}}
{"timestamp":"2026-12-20T08:11:00Z","type":"event_msg","payload":{"type":"token_count","info":{"model":"gpt-5.4","total_token_usage":{"input_tokens":190000,"cached_input_tokens":150000,"output_tokens":5100},"last_token_usage":{"input_tokens":190000,"cached_input_tokens":150000,"output_tokens":5100}}}}
{"timestamp":"2026-12-20T08:16:00Z","type":"compacted","payload":{}}
{"timestamp":"2026-12-20T08:16:05Z","type":"event_msg","payload":{"type":"token_count","info":{"model":"gpt-5.4","total_token_usage":{"input_tokens":240000,"cached_input_tokens":190000,"output_tokens":6400},"last_token_usage":{"input_tokens":50000,"cached_input_tokens":40000,"output_tokens":1300}}}}
`
	if err := os.WriteFile(rolloutPath, []byte(lines), 0o644); err != nil {
		t.Fatal(err)
	}
	start, _ := time.Parse(time.RFC3339, "2026-12-20T08:15:00Z")
	rollout, ok := codexScanRolloutContext(t.Context(), home, "thread-compact", start, true)
	if !ok {
		t.Fatal("expected rollout to scan successfully")
	}
	if rollout.compactions != 1 {
		t.Fatalf("compactions = %d, want 1", rollout.compactions)
	}
	if rollout.compactionPreTokens == nil || *rollout.compactionPreTokens != 195100 {
		t.Fatalf("compactionPreTokens = %v, want 195100", rollout.compactionPreTokens)
	}
	if rollout.compactionPostTokens == nil || *rollout.compactionPostTokens != 51300 {
		t.Fatalf("compactionPostTokens = %v, want 51300", rollout.compactionPostTokens)
	}
}

func TestSummarizeAntigravityCompactionPreAndPostSteps(t *testing.T) {
	t.Parallel()
	appDataDir := t.TempDir()
	sessionID := "session-ag-compact"
	logDir := filepath.Join(appDataDir, "brain", sessionID, ".system_generated", "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	transcript := `{"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":20000,"cache_read_tokens":170000,"output_tokens":5100}
{"type":"CHECKPOINT","status":"DONE","step_index":1}
{"type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":11300,"cache_read_tokens":38000,"output_tokens":2000}
`
	if err := os.WriteFile(filepath.Join(logDir, "transcript.jsonl"), []byte(transcript), 0o644); err != nil {
		t.Fatal(err)
	}
	compactions, preTokens, postTokens := summarizeAntigravityCompaction(appDataDir, sessionID, 0, "gemini-4-neon")
	if compactions != 1 {
		t.Fatalf("compactions = %d, want 1", compactions)
	}
	if preTokens == nil || *preTokens != 195100 {
		t.Fatalf("preTokens = %v, want 195100", preTokens)
	}
	if postTokens == nil || *postTokens != 51300 {
		t.Fatalf("postTokens = %v, want 51300", postTokens)
	}
}
