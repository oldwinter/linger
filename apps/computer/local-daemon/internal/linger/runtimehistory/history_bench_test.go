package runtimehistory

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func buildSyntheticCodexRollout(b *testing.B, threadID string, recordCount int) string {
	b.Helper()
	home := b.TempDir()
	sessionDir := filepath.Join(home, "sessions", "2026", "12", "15")
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		b.Fatal(err)
	}
	var buf bytes.Buffer
	buf.Grow(recordCount * 420)
	fmt.Fprintf(&buf, `{"timestamp":"2026-12-15T00:00:00Z","type":"session_meta","payload":{"id":%q,"base_instructions":"Follow instructions carefully."}}`+"\n", threadID)
	for i := 1; i < recordCount; i++ {
		turnID := fmt.Sprintf("turn-%d", i/10)
		fmt.Fprintf(&buf,
			`{"timestamp":"2026-12-15T00:00:01Z","type":"response_item","payload":{"type":"function_call_output","turn_id":%q,"call_id":"call-%d","name":"shell","role":"assistant","output":"Output line %d from /Users/example/work/project with metadata alpha=1 beta=2 gamma=3"}}`+"\n",
			turnID, i, i,
		)
	}
	rolloutPath := filepath.Join(sessionDir, "rollout-2026-12-15-"+threadID+".jsonl")
	if err := os.WriteFile(rolloutPath, buf.Bytes(), 0o600); err != nil {
		b.Fatal(err)
	}
	return home
}

func BenchmarkRuntimeHistorySlice(b *testing.B) {
	const threadID = "thread-bench-20k"
	home := buildSyntheticCodexRollout(b, threadID, 20_000)
	fixedNow := func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	req := Request{
		CodexHome: home,
		ThreadID:  threadID,
		Limit:     200,
		Now:       fixedNow,
	}
	// Warm once to verify available page.
	page := Inspect(context.Background(), req)
	if page.Status != "available" || len(page.Records) != 200 {
		b.Fatalf("unexpected page status=%s records=%d", page.Status, len(page.Records))
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out := Inspect(context.Background(), req)
		if len(out.Records) != 200 {
			b.Fatalf("records=%d", len(out.Records))
		}
	}
}

func TestRuntimeHistoryLazySlicingParity(t *testing.T) {
	const threadID = "thread-parity"
	home := t.TempDir()
	sessionDir := filepath.Join(home, "sessions", "2026", "12", "15")
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, `{"timestamp":"2026-12-15T00:00:00Z","type":"session_meta","payload":{"id":%q,"base_instructions":"Base prompt at %s/secret"}}`+"\n", threadID, home)
	for i := 1; i < 600; i++ {
		if i%20 == 1 {
			fmt.Fprintf(&buf, `{"timestamp":"2026-12-15T00:00:01Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-%d"}}`+"\n", i/20)
		} else if i%20 == 19 {
			fmt.Fprintf(&buf, `{"timestamp":"2026-12-15T00:00:02Z","type":"event_msg","payload":{"type":"task_complete"}}`+"\n")
		} else {
			fmt.Fprintf(&buf, `{"timestamp":"2026-12-15T00:00:01Z","type":"response_item","payload":{"type":"message","role":"assistant","text":"msg %d path %s/x token Bearer secret12345678"}}`+"\n", i, home)
		}
	}
	rolloutPath := filepath.Join(sessionDir, "rollout-"+threadID+".jsonl")
	if err := os.WriteFile(rolloutPath, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	fixedNow := func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	page := Inspect(context.Background(), Request{CodexHome: home, ThreadID: threadID, Limit: 50, Now: fixedNow})
	if page.Status != "available" || len(page.Records) != 50 {
		t.Fatalf("status=%s len=%d", page.Status, len(page.Records))
	}
	if page.Snapshot.RecordCount != 600 {
		t.Fatalf("record_count=%d want 600", page.Snapshot.RecordCount)
	}
	// Verify turn stamping carried forward from earlier records outside [start:end].
	if page.Records[0].TurnID != "turn-27" {
		t.Fatalf("first selected turn_id=%q want turn-27", page.Records[0].TurnID)
	}
	// Verify sanitization ran on selected records and instructions.
	if len(page.Instructions.Blocks) != 1 || bytes.Contains([]byte(page.Instructions.Blocks[0].Text), []byte(home)) {
		t.Fatalf("instructions not sanitized: %+v", page.Instructions)
	}
	rawJSON, err := json.Marshal(page.Records)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(rawJSON, []byte("secret12345678")) || bytes.Contains(rawJSON, []byte(home)) {
		t.Fatalf("selected records leaked unsanitized content")
	}
}
