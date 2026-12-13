package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSizeGateEnforcesTenMBCeiling(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX bash size-gate script is verified on Linux/macOS; Windows CI verifies exe size directly")
	}
	scriptPath := filepath.Join("..", "..", "scripts", "size-gate.sh")
	if _, err := os.Stat(scriptPath); err != nil {
		t.Fatalf("size-gate.sh not found: %v", err)
	}

	// Passing case: all 3 platform deliverables well below 10 MB.
	passDir := t.TempDir()
	for _, name := range []string{
		"LingerX-Installer-macos-arm64.dmg",
		"LingerX-Installer-darwin-arm64",
		"LingerX-Installer-linux-x64",
		"LingerX-Installer-windows-x64.exe",
	} {
		if err := os.WriteFile(filepath.Join(passDir, name), make([]byte, 3_000_000), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.Command("bash", scriptPath, "--dir", passDir, "--max-bytes", "10000000")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("expected size-gate PASS, got error %v:\n%s", err, string(out))
	}

	// Failing case: one artifact exceeds 10 MB -> must exit non-zero.
	failDir := t.TempDir()
	for _, name := range []string{
		"LingerX-Installer-darwin-arm64",
		"LingerX-Installer-linux-x64",
	} {
		if err := os.WriteFile(filepath.Join(failDir, name), make([]byte, 4_000_000), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(failDir, "LingerX-Installer-windows-x64.exe"), make([]byte, 10_000_001), 0o600); err != nil {
		t.Fatal(err)
	}
	failCmd := exec.Command("bash", scriptPath, "--dir", failDir, "--max-bytes", "10000000")
	out, err := failCmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected size-gate FAIL for >10 MB binary, but it succeeded:\n%s", string(out))
	}
	if !strings.Contains(string(out), "FAIL") {
		t.Fatalf("expected FAIL marker in output, got:\n%s", string(out))
	}
}
