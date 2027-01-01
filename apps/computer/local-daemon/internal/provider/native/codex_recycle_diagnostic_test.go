//go:build !windows

package native

import (
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestIncompatibleCodexRecycleKeepsIncomingDiagnostics(t *testing.T) {
	assertRecycleDiagnostic(t, runCodexRecycleDiagnostic(t, "context-recycle-incompatible", true, false))
}

func TestExpiredCodexRecycleKeepsIncomingDiagnostics(t *testing.T) {
	assertRecycleDiagnostic(t, runCodexRecycleDiagnostic(t, "context-recycle-expired", false, true))
}

func assertRecycleDiagnostic(t *testing.T, log string) {
	t.Helper()
	for _, event := range []string{"runtime launch", "runtime.readiness", "runtime.operation.finished"} {
		if !strings.Contains(log, event) {
			t.Fatalf("incoming diagnostic missing %s:\n%s", event, log)
		}
	}
}

func runCodexRecycleDiagnostic(t *testing.T, contextKey string, withoutWeb, kill bool) string {
	t.Helper()
	t.Cleanup(func() {
		_, _ = StopParkedResidentsForContext(contextKey)
		FlushTimings()
	})
	directory := filepath.Join(t.TempDir(), "runtime-homes", "codex", "recycle-home")
	if err := os.MkdirAll(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(directory, "runner-diagnostics.log")
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed"}, {Status: "completed"}}, nil)
	fake.home = directory
	fake.env["CODEX_HOME"] = directory
	first := slog.New(&codexSealHandler{path: logPath})
	rt := fake.scopedRuntime(first, contextKey, "agent-1")
	spec := fake.spec()
	out, _ := codexDrain(t, rt, "one", spec)
	if out.Status != statusCompleted {
		t.Fatalf("park status = %s error = %s", out.Status, out.Error)
	}
	if kill {
		pid := parkedResidentPID(t, contextKey)
		if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for syscall.Kill(pid, 0) == nil && time.Now().Before(deadline) {
			time.Sleep(20 * time.Millisecond)
		}
	}
	second := slog.New(&codexSealHandler{path: logPath})
	rt = fake.scopedRuntime(second, contextKey, "agent-1")
	spec = fake.spec()
	spec.WithoutNativeWebTools = withoutWeb
	if !kill {
		spec.ResumeID = out.SessionID
	}
	out, _ = codexDrain(t, rt, "two", spec)
	if out.Status != statusCompleted {
		t.Fatalf("recycle status = %s error = %s", out.Status, out.Error)
	}
	second.Info("runtime launch")
	second.Info("runtime.readiness")
	second.Info("runtime.operation.finished")
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func parkedResidentPID(t *testing.T, contextKey string) int {
	t.Helper()
	for _, snap := range LiveResidentSnapshots() {
		if snap.Provider == "codex" && snap.ContextKey == contextKey && snap.Parked && snap.PID > 1 {
			return snap.PID
		}
	}
	t.Fatalf("no parked Codex resident for %s", contextKey)
	return 0
}
