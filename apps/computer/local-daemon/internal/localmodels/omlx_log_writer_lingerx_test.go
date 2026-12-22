package localmodels

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestBoundedRotatingLogWriterRotatesDuringRuntimeWrites(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "logs", "omlx.log")
	const limit = 256

	w, err := newBoundedRotatingLogWriter(logPath, limit)
	if err != nil {
		t.Fatalf("newBoundedRotatingLogWriter: %v", err)
	}

	for i := 0; i < 40; i++ {
		line := fmt.Sprintf("runtime-line-%02d payload-data-0123456789\n", i)
		n, writeErr := w.Write([]byte(line))
		if writeErr != nil || n != len(line) {
			t.Fatalf("Write(%d) = (%d, %v), want (%d, nil)", i, n, writeErr, len(line))
		}
	}
	if err := w.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	activeInfo, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat active log: %v", err)
	}
	if activeInfo.Size() > limit {
		t.Fatalf("active log size = %d, want <= %d", activeInfo.Size(), limit)
	}
	if runtime.GOOS != "windows" && activeInfo.Mode().Perm() != 0o600 {
		t.Fatalf("active log mode = %o, want 0600", activeInfo.Mode().Perm())
	}

	backupInfo, err := os.Stat(logPath + ".1")
	if err != nil {
		t.Fatalf("expected rotated backup %s.1 to exist: %v", logPath, err)
	}
	if backupInfo.Size() > limit {
		t.Fatalf("backup log size = %d, want <= %d", backupInfo.Size(), limit)
	}

	activeBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read active log: %v", err)
	}
	if !strings.Contains(string(activeBytes), "runtime-line-39") {
		t.Fatalf("active log missing latest runtime line: %q", string(activeBytes))
	}
}

func TestBoundedRotatingLogWriterHandlesStartupOverflowAndOversizedChunk(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "omlx.log")
	const limit = 128

	// Pre-populate oversized file before startup.
	if err := os.WriteFile(logPath, bytes.Repeat([]byte("A"), limit*3), 0o600); err != nil {
		t.Fatalf("seed log: %v", err)
	}

	w, err := newBoundedRotatingLogWriter(logPath, limit)
	if err != nil {
		t.Fatalf("newBoundedRotatingLogWriter: %v", err)
	}
	defer func() { _ = w.Close() }()

	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Fatalf("expected startup rotation backup: %v", err)
	}

	// Single chunk larger than limit must keep the active file bounded and preserve tail.
	big := strings.Repeat("x", limit*2) + "TAIL_MARKER\n"
	n, err := w.Write([]byte(big))
	if err != nil || n != len(big) {
		t.Fatalf("oversized Write = (%d, %v), want (%d, nil)", n, err, len(big))
	}
	if err := w.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	got, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read active log: %v", err)
	}
	if int64(len(got)) > limit {
		t.Fatalf("active log exceeded limit after oversized write: got %d > %d", len(got), limit)
	}
	if !strings.HasSuffix(string(got), "TAIL_MARKER\n") {
		t.Fatalf("expected tail marker preserved, got %q", string(got))
	}
}

func TestBoundedRotatingLogWriterConcurrentWritesRaceFree(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logPath := filepath.Join(dir, "omlx.log")
	const limit = 512

	w, err := newBoundedRotatingLogWriter(logPath, limit)
	if err != nil {
		t.Fatalf("newBoundedRotatingLogWriter: %v", err)
	}

	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				_, _ = fmt.Fprintf(w, "worker=%d seq=%03d message=bounded-log-entry\n", id, i)
			}
		}(g)
	}
	wg.Wait()
	if err := w.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Writes after Close are safe no-ops.
	if n, err := w.Write([]byte("after-close\n")); err != nil || n != len("after-close\n") {
		t.Fatalf("Write after Close = (%d, %v)", n, err)
	}

	info, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat active log: %v", err)
	}
	if info.Size() > limit {
		t.Fatalf("active log size = %d, want <= %d", info.Size(), limit)
	}
}
