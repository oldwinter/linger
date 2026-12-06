//go:build windows

package sandbox

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestWindowsSandboxProbeAndReadOnlyDACLSeal(t *testing.T) {
	capability := Probe()
	if !capability.Available || capability.Backend != BackendWindowsACLJob {
		t.Fatalf("Probe() = %+v, want available %q", capability, BackendWindowsACLJob)
	}

	root := t.TempDir()
	hookDir := filepath.Join(root, "hooks")
	if err := os.MkdirAll(hookDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hookFile := filepath.Join(hookDir, "hooks.json")
	if err := os.WriteFile(hookFile, []byte(`{"sealed":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	applied, err := Apply(cmd, Policy{
		ReadOnlyPaths: []string{hookFile, hookDir},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if !applied.Enforced || applied.Backend != BackendWindowsACLJob || applied.Cleanup == nil {
		t.Fatalf("unexpected applied result: %+v", applied)
	}

	// Sealed file must reject writes while child is active.
	if writeErr := os.WriteFile(hookFile, []byte(`{"tampered":true}`), 0o600); writeErr == nil {
		applied.Cleanup()
		t.Fatalf("expected sealed hook file %q to reject writes on Windows", hookFile)
	}

	// Reading must continue to succeed.
	if data, readErr := os.ReadFile(hookFile); readErr != nil || string(data) != `{"sealed":true}` {
		applied.Cleanup()
		t.Fatalf("read sealed hook file: err=%v data=%q", readErr, data)
	}

	// Cleanup must unlock paths so subsequent removal succeeds.
	applied.Cleanup()
	if err := os.WriteFile(hookFile, []byte(`{"unlocked":true}`), 0o600); err != nil {
		t.Fatalf("expected unlocked hook file to accept writes after Cleanup: %v", err)
	}
}
