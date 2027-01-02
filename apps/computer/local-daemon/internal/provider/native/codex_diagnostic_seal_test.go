//go:build !windows

package native

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestReusedCodexResidentSealsBothDiagnosticLoggers(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "runtime-homes", "codex", "reused-home")
	if err := os.MkdirAll(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	logger1 := slog.New(&codexSealHandler{path: filepath.Join(directory, "runner-diagnostics.log")})
	logger2 := slog.New(&codexSealHandler{path: filepath.Join(directory, "runner-diagnostics.log")})
	before, after := reusedCodexDiagnosticSizes(t, directory, logger1, logger2)
	if before == 0 || after != before {
		t.Fatalf("diagnostic size before=%d after=%d, want a sealed non-empty log", before, after)
	}
}

type codexSealHandler struct {
	path   string
	mu     sync.Mutex
	closed bool
}

func (h *codexSealHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *codexSealHandler) Handle(_ context.Context, record slog.Record) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil
	}
	file, err := os.OpenFile(h.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.WriteString(record.Message + "\n")
	return err
}

func (h *codexSealHandler) WithAttrs([]slog.Attr) slog.Handler { return h }

func (h *codexSealHandler) WithGroup(string) slog.Handler { return h }

func (h *codexSealHandler) CloseDiagnostic() {
	h.mu.Lock()
	h.closed = true
	h.mu.Unlock()
}

func reusedCodexDiagnosticSizes(t *testing.T, logDir string, logger1, logger2 *slog.Logger) (before, after int64) {
	t.Helper()
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed"}, {Status: "completed"}}, nil)
	fake.home = logDir
	fake.env["CODEX_HOME"] = logDir
	rt := fake.scopedRuntime(logger1, "context-reused", "agent-1")
	spec := fake.spec()
	out, _ := codexDrain(t, rt, "one", spec)
	if out.Status != statusCompleted {
		t.Fatalf("first status = %s error = %s", out.Status, out.Error)
	}
	rt = fake.scopedRuntime(logger2, "context-reused", "agent-1")
	spec.ResumeID = out.SessionID
	out, _ = codexDrain(t, rt, "two", spec)
	if out.Status != statusCompleted {
		t.Fatalf("second status = %s error = %s", out.Status, out.Error)
	}
	if fake.launchCount() != 1 {
		t.Fatalf("launches = %d, want 1 reused resident", fake.launchCount())
	}
	if _, err := StopParkedResidentsForContext("context-reused"); err != nil {
		t.Fatal(err)
	}
	FlushTimings()
	logPath := filepath.Join(logDir, "runner-diagnostics.log")
	info, err := os.Stat(logPath)
	if err != nil {
		t.Fatal(err)
	}
	before = info.Size()
	logger1.Info("after seal")
	logger2.Info("after seal")
	info, err = os.Stat(logPath)
	if err != nil {
		t.Fatal(err)
	}
	return before, info.Size()
}
