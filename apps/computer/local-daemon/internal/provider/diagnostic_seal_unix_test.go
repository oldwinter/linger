//go:build !windows

package provider

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestFailedCodexRunKeepsCleanupDiagnostics(t *testing.T) {
	root := t.TempDir()
	shared := filepath.Join(root, ".codex")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte("model = \"gpt-5.4\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(root, "codex")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	executor := Executor{
		RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
		TempBase:        filepath.Join(root, "temp"),
	}
	spec := OperationSpec{
		Provider: "codex", ExecutablePath: script, WorkingDirectory: root,
		Environment: map[string]string{"HOME": root, "CODEX_HOME": shared, "PATH": "/usr/bin:/bin"},
		TenantID:    "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1", ScopeID: "context-failed",
		OperationKind: "run.start", Prompt: "ping", CodexVersion: "0.0.0-test", Timeout: 10 * time.Second,
	}
	execution, err := executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	result := <-execution.Result
	if result.Status == "completed" {
		t.Fatal("status = completed, want a failed run that still logs cleanup")
	}
	native.FlushTimings()
	log := readRuntimeDiagnostic(t, filepath.Join(root, "runtime-homes", "codex"))
	for _, event := range []string{"codex.cleanup_completed", "runtime.readiness", "runtime.operation.failed"} {
		if !strings.Contains(log, event) {
			t.Fatalf("runner-diagnostics.log missing %s:\n%s", event, log)
		}
	}
}

func readRuntimeDiagnostic(t *testing.T, root string) string {
	t.Helper()
	return string(mustRead(t, diagnosticLogPath(t, root)))
}

func diagnosticLogPath(t *testing.T, root string) string {
	t.Helper()
	var found string
	_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err == nil && info.Mode().IsRegular() && info.Name() == "runner-diagnostics.log" {
			found = path
		}
		return nil
	})
	if found == "" {
		t.Fatalf("runner-diagnostics.log missing under %s", root)
	}
	return found
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
