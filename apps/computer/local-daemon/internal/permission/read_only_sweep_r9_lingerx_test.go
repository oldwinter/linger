package permission

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadOnlySweep_R9SimulatedSweepFSLinkCountMatrix(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	subDir := filepath.Join(ws, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir ws/sub: %v", err)
	}
	readmePath := filepath.Join(ws, "readme.md")
	if err := os.WriteFile(readmePath, []byte("ok\n"), 0o644); err != nil {
		t.Fatalf("write readme.md: %v", err)
	}
	hlPath := filepath.Join(ws, "hl_outside.txt")
	if err := os.WriteFile(hlPath, []byte("simulated ntfs hardlink\n"), 0o600); err != nil {
		t.Fatalf("write hl_outside.txt: %v", err)
	}
	errPath := filepath.Join(ws, "uninspectable.txt")
	if err := os.WriteFile(errPath, []byte("access denied\n"), 0o600); err != nil {
		t.Fatalf("write uninspectable.txt: %v", err)
	}
	zeroPath := filepath.Join(ws, "zero_links.txt")
	if err := os.WriteFile(zeroPath, []byte("invalid link count\n"), 0o600); err != nil {
		t.Fatalf("write zero_links.txt: %v", err)
	}

	resolvedWS, err := filepath.EvalSymlinks(ws)
	if err != nil {
		t.Fatalf("EvalSymlinks(ws): %v", err)
	}
	resolvedWS = filepath.Clean(resolvedWS)

	simFS := sweepFS{
		evalSymlinks: filepath.EvalSymlinks,
		lstat:        os.Lstat,
		stat:         os.Stat,
		linkCount: func(target string, info os.FileInfo) (int64, error) {
			if info != nil && info.IsDir() {
				// Directories must be allowed before linkCount is even consulted;
				// returning > 1 here proves checkSweepFileHardlink checks IsDir first.
				return 5, nil
			}
			switch filepath.Base(target) {
			case "hl_outside.txt":
				return 2, nil
			case "uninspectable.txt":
				return 0, errors.New("ERROR_ACCESS_DENIED")
			case "zero_links.txt":
				return 0, nil
			default:
				return 1, nil
			}
		},
	}

	// Hardlink (NumberOfLinks > 1) must fail closed.
	if reason := confineSweepPathWithSweepFS("hl_outside.txt", ws, "windows", simFS); reason == "" || !strings.Contains(reason, "hardlink") {
		t.Fatalf("hl_outside.txt: got %q, want hardlink deny reason", reason)
	}
	if reason := confineSweepPathWithSweepFS(filepath.Join(resolvedWS, "hl_outside.txt"), ws, "windows", simFS); reason == "" || !strings.Contains(reason, "hardlink") {
		t.Fatalf("abs hl_outside.txt: got %q, want hardlink deny reason", reason)
	}

	// Link-count inspection failure or invalid count must fail closed.
	if reason := confineSweepPathWithSweepFS("uninspectable.txt", ws, "windows", simFS); reason == "" {
		t.Fatalf("uninspectable.txt: allowed unexpectedly; want fail-closed deny")
	}
	if reason := confineSweepPathWithSweepFS("zero_links.txt", ws, "windows", simFS); reason == "" {
		t.Fatalf("zero_links.txt: allowed unexpectedly; want fail-closed deny")
	}

	// Benign regular file (NumberOfLinks == 1), directory (Nlink >= 2), and missing file stay allowed.
	for _, safe := range []string{"readme.md", filepath.Join(ws, "readme.md"), "sub", ".", "missing.txt", "*.md"} {
		if reason := confineSweepPathWithSweepFS(safe, ws, "windows", simFS); reason != "" {
			t.Fatalf("safe candidate %q denied unexpectedly: %s", safe, reason)
		}
	}

	// Empty workspace path (ws == "") must also enforce hardlink rejection.
	if reason := confineSweepPathWithSweepFS("hl_outside.txt", "", "windows", sweepFS{
		evalSymlinks: func(p string) (string, error) {
			if p == "hl_outside.txt" {
				return filepath.Join(resolvedWS, "hl_outside.txt"), nil
			}
			return filepath.EvalSymlinks(p)
		},
		lstat:     os.Lstat,
		stat:      os.Stat,
		linkCount: simFS.linkCount,
	}); reason == "" || !strings.Contains(reason, "hardlink") {
		t.Fatalf("ws==\"\" hl_outside.txt: got %q, want hardlink deny reason", reason)
	}
}
