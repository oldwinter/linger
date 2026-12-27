package localmodels

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBoundedLineTailerDropsOversizedLinesWithoutSuffixCorruption(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "events.log")
	writer, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	const capBytes = 1024
	tailer := newBoundedLineTailer(reader, capBytes)

	var seen []string
	collect := func(raw []byte) bool {
		seen = append(seen, strings.TrimSpace(string(raw)))
		return true
	}

	// Write a partial oversized line with no newline yet (e.g. \r progress spam).
	if _, err := writer.Write(bytes.Repeat([]byte("r\r"), capBytes)); err != nil {
		t.Fatal(err)
	}
	tailer.Drain(collect)
	if len(seen) != 0 {
		t.Fatalf("expected 0 lines during partial oversized write, got %d", len(seen))
	}

	// Append a tempting JSON suffix before the newline; must still be discarded!
	if _, err := writer.WriteString(`{"schema":"fake","event":"corrupt"}` + "\n"); err != nil {
		t.Fatal(err)
	}
	// Follow with a normal valid JSON line split across two writes.
	if _, err := writer.WriteString(`{"schema":"ok",`); err != nil {
		t.Fatal(err)
	}
	tailer.Drain(collect)
	if len(seen) != 0 {
		t.Fatalf("expected oversized suffix to be discarded and partial valid line held, got %v", seen)
	}

	if _, err := writer.WriteString(`"event":"valid"}` + "\n"); err != nil {
		t.Fatal(err)
	}
	// Plus an unterminated trailing valid line for Flush.
	if _, err := writer.WriteString(`{"event":"trailing"}`); err != nil {
		t.Fatal(err)
	}
	tailer.Drain(collect)
	tailer.Flush(collect)

	want := []string{`{"schema":"ok","event":"valid"}`, `{"event":"trailing"}`}
	if len(seen) != len(want) || seen[0] != want[0] || seen[1] != want[1] {
		t.Fatalf("seen=%v want=%v", seen, want)
	}
}

func TestTailJobExitsPromptlyOnContextCancelWithFullChannel(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "job.log")
	var buf bytes.Buffer
	// Write more valid events than channel capacity (1) plus a 3 MiB newline-free burst.
	buf.Write(bytes.Repeat([]byte{'\r'}, 3*1024*1024))
	buf.WriteByte('\n')
	for i := 0; i < 10; i++ {
		fmt.Fprintf(&buf, `{"schema":%q,"event":"progress","step":"download","done_bytes":10,"total_bytes":100}`+"\n", eventSchema)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	lib := &Library{ctx: ctx, now: time.Now}
	events := make(chan libraryEvent, 1)
	exited := make(chan int)

	done := make(chan jobTailResult, 1)
	go func() {
		done <- lib.tailLegacy(Action{Name: "download", Model: "m1"}, path, exited, func(raw []byte) bool {
			ev, ok := parseEvent(raw)
			if ok {
				select {
				case events <- ev:
				case <-ctx.Done():
				}
			}
			return ok
		})
	}()

	// Wait until the single channel slot is filled and tail blocks on send, then cancel.
	select {
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first event")
	case <-func() chan struct{} {
		ch := make(chan struct{})
		go func() {
			for len(events) == 0 {
				time.Sleep(time.Millisecond)
			}
			close(ch)
		}()
		return ch
	}():
	}
	cancel()

	select {
	case res := <-done:
		if res.exitCode != -1 {
			t.Fatalf("exitCode=%d want -1 on cancel", res.exitCode)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("tail deadlocked on full events channel after context cancellation")
	}
}

func TestTailUpgradeExitsPromptlyOnContextCancelWithFullChannel(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "upgrade.log")
	var buf bytes.Buffer
	for i := 0; i < 5; i++ {
		fmt.Fprintf(&buf, `{"schema":%q,"event":"stage_progress","stage":"download"}`+"\n", upgradeEventSchema)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	lib := &Library{ctx: ctx, now: time.Now}
	events := make(chan upgradeEvent, 1)
	exited := make(chan int)

	done := make(chan jobTailResult, 1)
	go func() {
		done <- lib.tailLegacy(Action{Name: ActionUpgradeEngine, Model: "m1"}, path, exited, func(raw []byte) bool {
			ev, ok := parseUpgradeEvent(raw)
			if ok {
				select {
				case events <- ev:
				case <-ctx.Done():
				}
			}
			return ok
		})
	}()

	deadline := time.Now().Add(2 * time.Second)
	for len(events) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if len(events) == 0 {
		t.Fatal("timed out waiting for first upgrade event")
	}
	cancel()

	select {
	case res := <-done:
		if res.exitCode != -1 {
			t.Fatalf("code=%d want -1 on cancel", res.exitCode)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("tailUpgrade deadlocked on full events channel after context cancellation")
	}
}

func BenchmarkBoundedLineTailer(b *testing.B) {
	// 4 MiB newline-free garbage burst followed by 100 normal event lines.
	var payload bytes.Buffer
	payload.Grow(4*1024*1024 + 16*1024)
	payload.Write(bytes.Repeat([]byte{'\r'}, 4*1024*1024))
	payload.WriteByte('\n')
	for i := 0; i < 100; i++ {
		payload.WriteString(`{"schema":"localmodels.event/v1","event":"progress","step":"download","done_bytes":10,"total_bytes":100}` + "\n")
	}
	raw := payload.Bytes()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tailer := newBoundedLineTailer(bytes.NewReader(raw), maxEventLine)
		lines := 0
		tailer.Drain(func([]byte) bool {
			lines++
			return true
		})
		if lines != 100 {
			b.Fatalf("lines=%d want 100", lines)
		}
	}
}
