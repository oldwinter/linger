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
	directory := filepath.Join(t.TempDir(), "runtime-homes", "codex", "recycle-home")
	t.Cleanup(func() {
		_, _ = StopParkedResidentsForContext(contextKey)
		FlushTimings()
	})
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
		proc, _, ok := residentEntryOf(codexResidents, directory)
		if !ok || proc == nil {
			t.Fatal("no parked Codex process")
		}
		if err := syscall.Kill(proc.pid, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && (ContextHasParkedResident(contextKey) || !proc.isReaped()) {
			time.Sleep(20 * time.Millisecond)
		}
		if ContextHasParkedResident(contextKey) || !proc.isReaped() {
			t.Fatal("reap has not observed the killed resident")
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
	if fake.launchCount() != 2 {
		t.Fatalf("launches = %d, want 2 after recycle", fake.launchCount())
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
