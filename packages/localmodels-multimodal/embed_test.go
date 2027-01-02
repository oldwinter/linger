package localmodelsmultimodal

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestEnsureExtractedIsDeterministicAndIdempotent(t *testing.T) {
	stateDir := t.TempDir()

	dir1, err := EnsureExtracted(stateDir)
	if err != nil {
		t.Fatalf("EnsureExtracted first call: %v", err)
	}
	for _, rel := range []string{
		filepath.Join("localmodels_multimodal", "__main__.py"),
		filepath.Join("localmodels_multimodal", "custom_models.py"),
		filepath.Join("localmodels_multimodal", "catalog_audio.py"),
		filepath.Join("localmodels_multimodal", "workers", "__init__.py"),
		filepath.Join("localmodels_multimodal", "workers", "_audio_http.py"),
		filepath.Join("localmodels_multimodal", "workers", "sherpa_audio_server.py"),
		filepath.Join("localmodels_multimodal", "workers", "mlx_audio_server.py"),
	} {
		full := filepath.Join(dir1, rel)
		if info, statErr := os.Stat(full); statErr != nil || info.IsDir() {
			t.Fatalf("expected embedded file at %s, err=%v", full, statErr)
		}
	}
	for _, rel := range []string{
		filepath.Join("localmodels_multimodal", "catalog_onnx.py"),
		filepath.Join("localmodels_multimodal", "workers", "__init__.py"),
		filepath.Join("localmodels_multimodal", "workers", "onnx_server.py"),
	} {
		full := filepath.Join(dir1, rel)
		if info, statErr := os.Stat(full); statErr != nil || info.IsDir() {
			t.Fatalf("expected embedded file at %s, err=%v", full, statErr)
		}
	}

	dir2, err := EnsureExtracted(stateDir)
	if err != nil {
		t.Fatalf("EnsureExtracted second call: %v", err)
	}
	if dir1 != dir2 {
		t.Fatalf("dir mismatch: %q vs %q", dir1, dir2)
	}
}

func TestEnsureExtractedRejectsSymlinkTarget(t *testing.T) {
	stateDir := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(stateDir, extractedSubdir)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := EnsureExtracted(stateDir); err == nil {
		t.Fatal("expected symlink target to be rejected")
	}
}

func TestIsTransientWindowsFSErrorForOS(t *testing.T) {
	t.Parallel()
	accessDenied := &os.LinkError{Op: "rename", Old: "a", New: "b", Err: winErrorAccessDenied}
	sharingViolation := &os.LinkError{Op: "rename", Old: "a", New: "b", Err: winErrorSharingViolation}
	unrelated := &os.LinkError{Op: "rename", Old: "a", New: "b", Err: syscall.Errno(2)}

	if !isTransientWindowsFSErrorForOS("windows", accessDenied) {
		t.Fatal("expected Windows ERROR_ACCESS_DENIED to be retryable")
	}
	if !isTransientWindowsFSErrorForOS("windows", sharingViolation) {
		t.Fatal("expected Windows ERROR_SHARING_VIOLATION to be retryable")
	}
	if isTransientWindowsFSErrorForOS("windows", unrelated) {
		t.Fatal("expected unrelated Windows errno not to be retryable")
	}
	if isTransientWindowsFSErrorForOS("linux", accessDenied) {
		t.Fatal("Unix errno 5 (EIO) must fail closed and never be treated as transient Windows access denied")
	}
	if isTransientWindowsFSErrorForOS("darwin", sharingViolation) {
		t.Fatal("darwin errno 32 (EPIPE) must fail closed and never be treated as transient Windows sharing violation")
	}
}

func TestActivateExtractedDirRetriesTransientWindowsErrors(t *testing.T) {
	t.Parallel()

	t.Run("retries_transient_rename_and_succeeds", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		staging := filepath.Join(root, ".stage")
		target := filepath.Join(root, extractedSubdir)
		if err := os.MkdirAll(staging, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(staging, digestFilename), []byte("abc123\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		attempts := 0
		var slept []time.Duration
		delays := []time.Duration{10 * time.Millisecond, 20 * time.Millisecond, 40 * time.Millisecond}
		err := activateExtractedDir(
			staging,
			target,
			filepath.Join(target, digestFilename),
			"abc123",
			func(oldPath, newPath string) error {
				attempts++
				switch attempts {
				case 1:
					return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: winErrorAccessDenied}
				case 2:
					return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: winErrorSharingViolation}
				default:
					return os.Rename(oldPath, newPath)
				}
			},
			os.RemoveAll,
			func(err error) bool { return isTransientWindowsFSErrorForOS("windows", err) },
			delays,
			func(d time.Duration) { slept = append(slept, d) },
		)
		if err != nil {
			t.Fatalf("activateExtractedDir failed: %v", err)
		}
		if attempts != 3 {
			t.Fatalf("attempts = %d, want 3", attempts)
		}
		if len(slept) != 2 || slept[0] != 10*time.Millisecond || slept[1] != 20*time.Millisecond {
			t.Fatalf("slept = %v, want [10ms 20ms]", slept)
		}
		if got, readErr := os.ReadFile(filepath.Join(target, digestFilename)); readErr != nil || string(got) != "abc123\n" {
			t.Fatalf("activated digest = (%q, %v), want abc123", string(got), readErr)
		}
	})

	t.Run("concurrent_peer_matching_digest_short_circuits", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		staging := filepath.Join(root, ".stage")
		target := filepath.Join(root, extractedSubdir)
		if err := os.MkdirAll(staging, 0o700); err != nil {
			t.Fatal(err)
		}
		attempts := 0
		slept := 0
		err := activateExtractedDir(
			staging,
			target,
			filepath.Join(target, digestFilename),
			"same-digest",
			func(oldPath, newPath string) error {
				attempts++
				pkgDir := filepath.Join(target, "localmodels_multimodal")
				if mkErr := os.MkdirAll(pkgDir, 0o700); mkErr != nil {
					t.Fatal(mkErr)
				}
				if wrErr := os.WriteFile(filepath.Join(pkgDir, "__main__.py"), []byte("# peer\n"), 0o600); wrErr != nil {
					t.Fatal(wrErr)
				}
				if wrErr := os.WriteFile(filepath.Join(target, digestFilename), []byte("same-digest\n"), 0o600); wrErr != nil {
					t.Fatal(wrErr)
				}
				return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: winErrorAccessDenied}
			},
			os.RemoveAll,
			func(err error) bool { return isTransientWindowsFSErrorForOS("windows", err) },
			[]time.Duration{10 * time.Millisecond},
			func(time.Duration) { slept++ },
		)
		if err != nil {
			t.Fatalf("expected peer digest match to succeed, got %v", err)
		}
		if attempts != 1 || slept != 0 {
			t.Fatalf("attempts=%d slept=%d, want 1 and 0", attempts, slept)
		}
	})

	t.Run("exhausted_transient_error_fails_closed", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		staging := filepath.Join(root, ".stage")
		target := filepath.Join(root, extractedSubdir)
		if err := os.MkdirAll(staging, 0o700); err != nil {
			t.Fatal(err)
		}
		attempts := 0
		slept := 0
		err := activateExtractedDir(
			staging,
			target,
			filepath.Join(target, digestFilename),
			"abc123",
			func(oldPath, newPath string) error {
				attempts++
				return &os.LinkError{Op: "rename", Old: oldPath, New: newPath, Err: winErrorAccessDenied}
			},
			os.RemoveAll,
			func(err error) bool { return isTransientWindowsFSErrorForOS("windows", err) },
			[]time.Duration{time.Millisecond, 2 * time.Millisecond},
			func(time.Duration) { slept++ },
		)
		if err == nil || !errors.Is(err, winErrorAccessDenied) {
			t.Fatalf("err = %v, want wrapped winErrorAccessDenied", err)
		}
		if attempts != 3 || slept != 2 {
			t.Fatalf("attempts=%d slept=%d, want 3 and 2", attempts, slept)
		}
	})

	t.Run("non_retryable_error_fails_without_retry", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		staging := filepath.Join(root, ".stage")
		target := filepath.Join(root, extractedSubdir)
		if err := os.MkdirAll(staging, 0o700); err != nil {
			t.Fatal(err)
		}
		attempts := 0
		slept := 0
		sentinel := errors.New("permanent failure")
		err := activateExtractedDir(
			staging,
			target,
			filepath.Join(target, digestFilename),
			"abc123",
			func(string, string) error {
				attempts++
				return sentinel
			},
			os.RemoveAll,
			func(err error) bool { return isTransientWindowsFSErrorForOS("windows", err) },
			[]time.Duration{time.Millisecond, 2 * time.Millisecond},
			func(time.Duration) { slept++ },
		)
		if !errors.Is(err, sentinel) {
			t.Fatalf("err = %v, want sentinel", err)
		}
		if attempts != 1 || slept != 0 {
			t.Fatalf("attempts=%d slept=%d, want 1 and 0", attempts, slept)
		}
	})
}

func TestExtractedDirMatchesDigestRejectsSymlinksAndReextractsCleanly(t *testing.T) {
	t.Parallel()

	digest, err := ContentDigest()
	if err != nil {
		t.Fatalf("ContentDigest: %v", err)
	}
	wantMain, err := pythonFS.ReadFile("localmodels_multimodal/__main__.py")
	if err != nil {
		t.Fatalf("read embedded __main__.py: %v", err)
	}

	assertGenuineRegularExtraction := func(t *testing.T, targetRoot string) {
		t.Helper()
		digestPath := filepath.Join(targetRoot, digestFilename)
		if !extractedDirMatchesDigest(targetRoot, digestPath, digest) {
			t.Fatal("expected extractedDirMatchesDigest to pass after clean re-extraction")
		}
		for _, path := range []string{
			targetRoot,
			digestPath,
			filepath.Join(targetRoot, "localmodels_multimodal"),
			filepath.Join(targetRoot, "localmodels_multimodal", "__main__.py"),
		} {
			info, lstatErr := os.Lstat(path)
			if lstatErr != nil {
				t.Fatalf("lstat %s: %v", path, lstatErr)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				t.Fatalf("expected %s not to be a symlink after re-extraction", path)
			}
		}
		gotMain, readErr := os.ReadFile(filepath.Join(targetRoot, "localmodels_multimodal", "__main__.py"))
		if readErr != nil {
			t.Fatalf("read re-extracted __main__.py: %v", readErr)
		}
		if !bytes.Equal(gotMain, wantMain) {
			t.Fatal("re-extracted __main__.py does not match embedded source")
		}
	}

	assertActivateDoesNotShortCircuit := func(t *testing.T, targetRoot, digestPath string) {
		t.Helper()
		staging := filepath.Join(t.TempDir(), ".stage")
		if mkErr := os.MkdirAll(staging, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		removeSentinel := errors.New("remove blocked")
		renameSentinel := errors.New("rename blocked")
		actErr := activateExtractedDir(
			staging,
			targetRoot,
			digestPath,
			digest,
			func(string, string) error { return renameSentinel },
			func(string) error { return removeSentinel },
			func(error) bool { return false },
			nil,
			func(time.Duration) {},
		)
		if !errors.Is(actErr, renameSentinel) {
			t.Fatalf("activateExtractedDir unexpectedly short-circuited or returned wrong error: %v", actErr)
		}
	}

	t.Run("symlinked_digest_file_rejected_and_replaced", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		outside := t.TempDir()
		targetRoot := filepath.Join(stateDir, extractedSubdir)
		pkgDir := filepath.Join(targetRoot, "localmodels_multimodal")
		if mkErr := os.MkdirAll(pkgDir, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		outsideDigest := filepath.Join(outside, "valid-digest")
		if wrErr := os.WriteFile(outsideDigest, []byte(digest+"\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		digestPath := filepath.Join(targetRoot, digestFilename)
		if symErr := os.Symlink(outsideDigest, digestPath); symErr != nil {
			t.Fatalf("symlink .digest: %v", symErr)
		}
		if wrErr := os.WriteFile(filepath.Join(pkgDir, "__main__.py"), []byte("# attacker\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}

		if extractedDirMatchesDigest(targetRoot, digestPath, digest) {
			t.Fatal("expected symlinked .digest to be rejected")
		}
		assertActivateDoesNotShortCircuit(t, targetRoot, digestPath)

		gotDir, ensureErr := EnsureExtracted(stateDir)
		if ensureErr != nil {
			t.Fatalf("EnsureExtracted: %v", ensureErr)
		}
		if gotDir != targetRoot {
			t.Fatalf("gotDir = %q, want %q", gotDir, targetRoot)
		}
		assertGenuineRegularExtraction(t, targetRoot)
	})

	t.Run("symlinked_main_py_rejected_and_replaced", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		outside := t.TempDir()
		targetRoot := filepath.Join(stateDir, extractedSubdir)
		pkgDir := filepath.Join(targetRoot, "localmodels_multimodal")
		if mkErr := os.MkdirAll(pkgDir, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		digestPath := filepath.Join(targetRoot, digestFilename)
		if wrErr := os.WriteFile(digestPath, []byte(digest+"\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		outsideMain := filepath.Join(outside, "evil_main.py")
		if wrErr := os.WriteFile(outsideMain, []byte("raise SystemExit('pwned')\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		if symErr := os.Symlink(outsideMain, filepath.Join(pkgDir, "__main__.py")); symErr != nil {
			t.Fatalf("symlink __main__.py: %v", symErr)
		}

		if extractedDirMatchesDigest(targetRoot, digestPath, digest) {
			t.Fatal("expected symlinked __main__.py to be rejected")
		}
		assertActivateDoesNotShortCircuit(t, targetRoot, digestPath)

		gotDir, ensureErr := EnsureExtracted(stateDir)
		if ensureErr != nil {
			t.Fatalf("EnsureExtracted: %v", ensureErr)
		}
		if gotDir != targetRoot {
			t.Fatalf("gotDir = %q, want %q", gotDir, targetRoot)
		}
		assertGenuineRegularExtraction(t, targetRoot)
	})

	t.Run("symlinked_package_dir_rejected_and_replaced", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		outsidePkg := filepath.Join(t.TempDir(), "evil_pkg")
		if mkErr := os.MkdirAll(outsidePkg, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		if wrErr := os.WriteFile(filepath.Join(outsidePkg, "__main__.py"), []byte("raise SystemExit('pwned')\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		targetRoot := filepath.Join(stateDir, extractedSubdir)
		if mkErr := os.MkdirAll(targetRoot, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		digestPath := filepath.Join(targetRoot, digestFilename)
		if wrErr := os.WriteFile(digestPath, []byte(digest+"\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		if symErr := os.Symlink(outsidePkg, filepath.Join(targetRoot, "localmodels_multimodal")); symErr != nil {
			t.Fatalf("symlink localmodels_multimodal dir: %v", symErr)
		}

		if extractedDirMatchesDigest(targetRoot, digestPath, digest) {
			t.Fatal("expected symlinked localmodels_multimodal directory to be rejected")
		}
		assertActivateDoesNotShortCircuit(t, targetRoot, digestPath)

		gotDir, ensureErr := EnsureExtracted(stateDir)
		if ensureErr != nil {
			t.Fatalf("EnsureExtracted: %v", ensureErr)
		}
		if gotDir != targetRoot {
			t.Fatalf("gotDir = %q, want %q", gotDir, targetRoot)
		}
		assertGenuineRegularExtraction(t, targetRoot)
	})

	t.Run("symlinked_target_root_with_valid_digest_rejected", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		outside := t.TempDir()
		outsidePkg := filepath.Join(outside, "localmodels_multimodal")
		if mkErr := os.MkdirAll(outsidePkg, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		if wrErr := os.WriteFile(filepath.Join(outsidePkg, "__main__.py"), []byte("# outside\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		if wrErr := os.WriteFile(filepath.Join(outside, digestFilename), []byte(digest+"\n"), 0o600); wrErr != nil {
			t.Fatal(wrErr)
		}
		targetRoot := filepath.Join(stateDir, extractedSubdir)
		if symErr := os.Symlink(outside, targetRoot); symErr != nil {
			t.Fatalf("symlink targetRoot: %v", symErr)
		}

		if extractedDirMatchesDigest(targetRoot, filepath.Join(targetRoot, digestFilename), digest) {
			t.Fatal("expected symlinked targetRoot to be rejected even with valid digest")
		}
		if _, ensureErr := EnsureExtracted(stateDir); ensureErr == nil {
			t.Fatal("expected EnsureExtracted to reject symlinked targetRoot even with valid digest")
		}
	})
}
