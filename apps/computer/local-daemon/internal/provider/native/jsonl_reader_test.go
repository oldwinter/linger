package native

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func buildSyntheticAntigravityTranscript(b *testing.B, lines int, payloadBytes int) string {
	b.Helper()
	path := filepath.Join(b.TempDir(), "transcript.jsonl")
	var buf bytes.Buffer
	filler := strings.Repeat("x", payloadBytes)
	for i := 0; i < lines; i++ {
		if i%200 == 0 {
			fmt.Fprintf(&buf, `{"type":"CHECKPOINT","step_index":%d,"status":"DONE"}`+"\n", i)
		} else {
			fmt.Fprintf(&buf, `{"type":"GENERIC","step_index":%d,"output":%q}`+"\n", i, filler)
		}
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		b.Fatal(err)
	}
	return path
}

func BenchmarkAntigravityCheckpointScan(b *testing.B) {
	// ~20 MiB transcript (1000 lines x ~20 KiB each, 5 checkpoints).
	path := buildSyntheticAntigravityTranscript(b, 1000, 20*1024)
	minStep := 400
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		count, hasAtOrAfter, ok := inspectAntigravityCheckpoints(path, &minStep)
		if !ok || count != 5 || !hasAtOrAfter {
			b.Fatalf("unexpected result: count=%d hasAtOrAfter=%v ok=%v", count, hasAtOrAfter, ok)
		}
	}
}

func TestForEachBoundedJSONLLineSkipsOversizedLinesCleanly(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	buf.WriteString(`{"type":"CHECKPOINT","step_index":1}` + "\n")
	// Oversized line well above the 512-byte test cap containing a misleading JSON tail.
	buf.WriteString(`{"type":"GENERIC","blob":"`)
	buf.WriteString(strings.Repeat("A", 4096))
	buf.WriteString(`"}{"type":"CHECKPOINT","step_index":999}` + "\n")
	// Unicode-escaped CHECKPOINT must still pass prefilter.
	buf.WriteString(`{"type":"\u0043HECKPOINT","step_index":2}` + "\n")

	var lines []string
	if err := forEachBoundedJSONLLine(bytes.NewReader(buf.Bytes()), 512, func(trimmed []byte) bool {
		lines = append(lines, string(trimmed))
		return true
	}); err != nil {
		t.Fatalf("forEachBoundedJSONLLine error = %v", err)
	}
	if len(lines) != 2 {
		t.Fatalf("lines=%d want 2 (%v)", len(lines), lines)
	}
	if !mayContainAntigravityCheckpoint([]byte(lines[0])) || !mayContainAntigravityCheckpoint([]byte(lines[1])) {
		t.Fatalf("checkpoint prefilter rejected valid lines: %v", lines)
	}
	if mayContainAntigravityCheckpoint([]byte(`{"type":"GENERIC","output":"ordinary tool output"}`)) {
		t.Fatal("checkpoint prefilter unexpectedly matched plain GENERIC line")
	}
}

func TestInspectAntigravityCheckpointsHandlesUnicodeEscapeAndOversizedSkip(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "transcript.jsonl")
	var buf bytes.Buffer
	buf.WriteString(`{"type":"CHECKPOINT","step_index":3}` + "\n")
	buf.WriteString(`{"type":"GENERIC","output":"` + strings.Repeat("z", 128*1024) + `"}` + "\n")
	buf.WriteString(`{"type":"\u0043HECKPOINT","step_index":7}` + "\n")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	minStep := 7
	count, hasAtOrAfter, ok := inspectAntigravityCheckpoints(path, &minStep)
	if !ok || count != 2 || !hasAtOrAfter {
		t.Fatalf("count=%d hasAtOrAfter=%v ok=%v, want 2 true true", count, hasAtOrAfter, ok)
	}
}

func TestPiCompactCheckPrecomputedTokensMatchWithContextEdits(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "session.jsonl")
	largeText := strings.Repeat("alpha beta gamma delta ", 4000)
	var buf bytes.Buffer
	buf.WriteString(`{"type":"session","id":"sess-1"}` + "\n")
	fmt.Fprintf(&buf, `{"type":"message","id":"m1","message":{"role":"user","content":%q}}`+"\n", largeText)
	fmt.Fprintf(&buf, `{"type":"message","id":"m2","parentId":"m1","message":{"role":"assistant","content":[{"type":"text","text":%q}]}}`+"\n", largeText)
	buf.WriteString(`{"type":"message","id":"m3","parentId":"m2","message":{"role":"user","content":"short follow-up"}}` + "\n")
	buf.WriteString(`{"type":"context_edit","id":"e1","parentId":"m3","targetId":"m1","replacement":{"content":"masked"}}` + "\n")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	canCompact, err := piSessionCanCompact(path, 500)
	if err != nil {
		t.Fatalf("piSessionCanCompact error = %v", err)
	}
	if !canCompact {
		t.Fatal("expected session with large assistant turn to be compactable")
	}

	// Verify heavy raw payloads were dropped during streaming read.
	entries, err := piReadSessionEntries(path)
	if err != nil {
		t.Fatalf("piReadSessionEntries error = %v", err)
	}
	for _, entry := range entries {
		if entry.Type == "message" && entry.Message != nil && len(entry.Message.Content) != 0 {
			t.Fatalf("expected raw Message.Content to be released for %s", entry.ID)
		}
	}
}
