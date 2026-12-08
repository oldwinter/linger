//go:build darwin || linux

package sandbox

import (
	"os"
	"path/filepath"
	"testing"

	"pgregory.net/rapid"
)

// TestPropertyUnixSandboxSymlinkPathResolution verifies commit bdee29b37
// (unix-sandbox-symlink-path-resolution).
func TestPropertyUnixSandboxSymlinkPathResolution(t *testing.T) {
	t.Parallel()

	baseDir := t.TempDir()
	realBase, err := filepath.EvalSymlinks(baseDir)
	if err != nil {
		t.Fatalf("EvalSymlinks(%q): %v", baseDir, err)
	}

	realTarget := filepath.Join(realBase, "real-root", "nested")
	if err := os.MkdirAll(realTarget, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	linkOne := filepath.Join(baseDir, "link-one")
	if err := os.Symlink(filepath.Join(realBase, "real-root"), linkOne); err != nil {
		t.Fatalf("symlink 1: %v", err)
	}
	linkTwo := filepath.Join(baseDir, "link-two")
	if err := os.Symlink(linkOne, linkTwo); err != nil {
		t.Fatalf("symlink 2: %v", err)
	}

	rapid.Check(t, func(t *rapid.T) {
		rootKind := rapid.IntRange(0, 2).Draw(t, "rootKind")
		var startDir string
		var wantPrefix string
		switch rootKind {
		case 0:
			startDir = linkOne
			wantPrefix = filepath.Join(realBase, "real-root")
		case 1:
			startDir = filepath.Join(linkTwo, "nested")
			wantPrefix = realTarget
		default:
			startDir = realTarget
			wantPrefix = realTarget
		}

		missingCount := rapid.IntRange(0, 4).Draw(t, "missingSegCount")
		missingSegs := make([]string, 0, missingCount)
		for range missingCount {
			seg := "missing-" + rapid.StringMatching(`^[a-z0-9_-]{1,8}$`).Draw(t, "missingSeg")
			missingSegs = append(missingSegs, seg)
		}

		input := filepath.Join(append([]string{startDir}, missingSegs...)...)
		want := filepath.Join(append([]string{wantPrefix}, missingSegs...)...)

		got := resolvePathPreserveMissing(input)
		if got != want {
			t.Fatalf("resolvePathPreserveMissing(%q) = %q, want %q", input, got, want)
		}

		// Idempotence: resolving an already-resolved path returns the identical path.
		if again := resolvePathPreserveMissing(got); again != got {
			t.Fatalf("resolvePathPreserveMissing not idempotent: %q -> %q", got, again)
		}
	})
}
