//go:build linux

package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"golang.org/x/sys/unix"
	"pgregory.net/rapid"
)

// TestPropertyLinuxBwrapArgsIsolationAndDelimiter verifies commit e769aeea6
// (linux-bwrap-args-isolation-and-delimiter).
func TestPropertyLinuxBwrapArgsIsolationAndDelimiter(t *testing.T) {
	t.Parallel()

	baseDir := t.TempDir()
	existWriteDir := filepath.Join(baseDir, "wdir")
	existRODir := filepath.Join(baseDir, "rodir")
	existDeniedDir := filepath.Join(baseDir, "ddir")
	existDeniedFile := filepath.Join(baseDir, "dfile")
	missingPath := filepath.Join(baseDir, "does-not-exist")

	for _, dir := range []string{existWriteDir, existRODir, existDeniedDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("MkdirAll(%q): %v", dir, err)
		}
	}
	if err := os.WriteFile(existDeniedFile, []byte("secret"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	rapid.Check(t, func(t *rapid.T) {
		roSweep := rapid.Bool().Draw(t, "readOnlySweep")
		hasWrite := rapid.Bool().Draw(t, "hasWrite")
		hasRO := rapid.Bool().Draw(t, "hasRO")
		hasDeniedDir := rapid.Bool().Draw(t, "hasDeniedDir")
		hasDeniedFile := rapid.Bool().Draw(t, "hasDeniedFile")
		includeMissing := rapid.Bool().Draw(t, "includeMissing")

		var policy Policy
		policy.ReadOnlySweep = roSweep
		if hasWrite {
			policy.WritablePaths = append(policy.WritablePaths, existWriteDir)
		}
		if hasRO {
			policy.ReadOnlyPaths = append(policy.ReadOnlyPaths, existRODir)
		}
		if hasDeniedDir {
			policy.DeniedPaths = append(policy.DeniedPaths, existDeniedDir)
		}
		if hasDeniedFile {
			policy.DeniedPaths = append(policy.DeniedPaths, existDeniedFile)
		}
		if includeMissing {
			policy.WritablePaths = append(policy.WritablePaths, missingPath)
			policy.ReadOnlyPaths = append(policy.ReadOnlyPaths, missingPath)
			policy.DeniedPaths = append(policy.DeniedPaths, missingPath)
		}

		// Verify hasActiveBwrapRules.
		wantActive := roSweep || hasRO || hasDeniedDir || hasDeniedFile
		if got := hasActiveBwrapRules(policy); got != wantActive {
			t.Fatalf("hasActiveBwrapRules(%+v) = %v, want %v", policy, got, wantActive)
		}

		resolvedBin := "/usr/bin/" + rapid.StringMatching(`^[a-z]{1,8}$`).Draw(t, "bin")
		argCount := rapid.IntRange(0, 5).Draw(t, "argCount")
		targetArgs := make([]string, 0, argCount)
		for range argCount {
			arg := rapid.SampledFrom([]string{"--ro-bind", "--", "--tmpfs", "-v", "hello", "/tmp/x"}).Draw(t, "targ")
			targetArgs = append(targetArgs, arg)
		}

		args := buildBwrapArgs(policy, resolvedBin, targetArgs)
		if len(args) < 4 || args[0] != "--die-with-parent" {
			t.Fatalf("buildBwrapArgs must start with --die-with-parent, got %q", args)
		}
		wantRootBind := "--bind"
		if roSweep {
			wantRootBind = "--ro-bind"
		}
		if args[1] != wantRootBind || args[2] != "/" || args[3] != "/" {
			t.Fatalf("root mount mismatch (sweep=%v): got %q", roSweep, args[1:4])
		}

		// Find delimiter '--' right before [resolvedBin, targetArgs...].
		tailStart := len(args) - (len(targetArgs) + 2)
		if tailStart < 4 || args[tailStart] != "--" || args[tailStart+1] != resolvedBin || !slices.Equal(args[tailStart+2:], targetArgs) {
			t.Fatalf("delimiter/tail mismatch: got %q want [-- %q %q]", args[max(0, tailStart):], resolvedBin, targetArgs)
		}

		prefix := args[:tailStart]
		findTriple := func(a, b, c string) int {
			for i := 0; i+2 < len(prefix); i++ {
				if prefix[i] == a && prefix[i+1] == b && prefix[i+2] == c {
					return i
				}
			}
			return -1
		}
		findPair := func(a, b string) int {
			for i := 0; i+1 < len(prefix); i++ {
				if prefix[i] == a && prefix[i+1] == b {
					return i
				}
			}
			return -1
		}

		resolvedWrite := resolvePathPreserveMissing(existWriteDir)
		resolvedRO := resolvePathPreserveMissing(existRODir)
		resolvedDeniedDir := resolvePathPreserveMissing(existDeniedDir)
		resolvedDeniedFile := resolvePathPreserveMissing(existDeniedFile)

		writeIdx := findTriple("--bind", resolvedWrite, resolvedWrite)
		if roSweep && hasWrite && writeIdx < 0 {
			t.Fatalf("expected --bind for existing WritablePaths in ReadOnlySweep: %q", prefix)
		}
		if !roSweep && writeIdx >= 0 {
			t.Fatalf("unexpected WritablePaths --bind outside ReadOnlySweep: %q", prefix)
		}

		roIdx := findTriple("--ro-bind", resolvedRO, resolvedRO)
		if hasRO && roIdx < 0 {
			t.Fatalf("expected --ro-bind for existing ReadOnlyPaths: %q", prefix)
		}
		if roSweep && hasWrite && hasRO && writeIdx >= roIdx {
			t.Fatalf("WritablePaths --bind (%d) must precede ReadOnlyPaths --ro-bind (%d)", writeIdx, roIdx)
		}

		if hasDeniedDir && findPair("--tmpfs", resolvedDeniedDir) < 0 {
			t.Fatalf("expected --tmpfs for denied directory: %q", prefix)
		}
		if hasDeniedFile && findTriple("--ro-bind", "/dev/null", resolvedDeniedFile) < 0 {
			t.Fatalf("expected --ro-bind /dev/null for denied regular file: %q", prefix)
		}
	})
}

// TestPropertyLinuxLandlockAccessMasksAndPathContainment verifies commit bdee29b37
// (linux-landlock-access-masks-and-path-containment).
func TestPropertyLinuxLandlockAccessMasksAndPathContainment(t *testing.T) {
	t.Parallel()

	t.Run("LandlockAccessMasksStratification", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			abi := rapid.IntRange(1, 10).Draw(t, "abi")
			handledFS, readDir, readFile, writeDir, writeFile := landlockAccessMasks(abi)

			if readFile&readDir != readFile {
				t.Fatalf("abi=%d: readFile not subset of readDir", abi)
			}
			if readDir&writeDir != readDir {
				t.Fatalf("abi=%d: readDir not subset of writeDir", abi)
			}
			if readFile&writeFile != readFile {
				t.Fatalf("abi=%d: readFile not subset of writeFile", abi)
			}
			if writeFile&writeDir != writeFile {
				t.Fatalf("abi=%d: writeFile not subset of writeDir", abi)
			}
			if writeDir&handledFS != writeDir {
				t.Fatalf("abi=%d: writeDir not subset of handledFS", abi)
			}

			hasRefer := handledFS&unix.LANDLOCK_ACCESS_FS_REFER != 0
			if hasRefer != (abi >= 2) {
				t.Fatalf("abi=%d: REFER=%v want %v", abi, hasRefer, abi >= 2)
			}
			hasTruncate := handledFS&unix.LANDLOCK_ACCESS_FS_TRUNCATE != 0
			if hasTruncate != (abi >= 3) {
				t.Fatalf("abi=%d: TRUNCATE=%v want %v", abi, hasTruncate, abi >= 3)
			}
		})
	})

	t.Run("PathContainmentAndStrictAncestor", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			a := propGenCleanAbsPath(t)
			b := propGenCleanAbsPath(t)

			if !isPathWithin(a, a) {
				t.Fatalf("isPathWithin(%q, %q) = false", a, a)
			}
			if isStrictAncestor(a, a) {
				t.Fatalf("isStrictAncestor(%q, %q) = true", a, a)
			}
			if isStrictAncestor(a, b) {
				if !isPathWithin(b, a) || isPathWithin(a, b) {
					t.Fatalf("inconsistent strict ancestor (%q, %q)", a, b)
				}
			}

			// Sibling prefix collision check: /parent/foo vs /parent/foobar
			suffix := rapid.StringMatching(`^[a-z0-9]{1,6}$`).Draw(t, "siblingSuffix")
			sibling := a + suffix
			if isPathWithin(sibling, a) {
				t.Fatalf("sibling prefix collision: isPathWithin(%q, %q) = true", sibling, a)
			}
			if isStrictAncestor(a, sibling) {
				t.Fatalf("sibling prefix collision: isStrictAncestor(%q, %q) = true", a, sibling)
			}
		})
	})
}
