package workspace

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

func TestRemoveTaskTempDirKeepsSymlinkTargets(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs elevated rights on Windows")
	}
	base := t.TempDir()
	outside := filepath.Join(base, "outside")
	if err := os.Mkdir(outside, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "keep"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(base, TaskTempDirPrefix)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := LockTaskTempDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	ReleaseTaskTempLock(lock)
	if err := os.Symlink(outside, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	if err := RemoveTaskTempDir(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatalf("symlink target was touched: %v", err)
	}
	if err := RemoveTaskTempDir(dir); err != nil {
		t.Fatalf("missing directory must count as removed: %v", err)
	}
	rootLink := filepath.Join(base, TaskTempDirPrefix+"link")
	if err := os.Symlink(outside, rootLink); err != nil {
		t.Fatal(err)
	}
	if err := RemoveTaskTempDir(rootLink); err == nil || err.Error() != "operation temp root is not a directory" {
		t.Fatalf("symlink root error = %v", err)
	}
}

func TestLockTaskTempDirRejectsPublishedMarker(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, envRootLockFile), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LockTaskTempDir(dir); !errors.Is(err, os.ErrExist) {
		t.Fatalf("error = %v, want ErrExist", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, taskTempClaimFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("claim file left behind: %v", err)
	}
}

// TestPruneTaskTempDirsDetailedNoDoubleCreditUnderConcurrentClose proves P1-3:
// when OperationTemp.Close() races with PruneTaskTempDirsDetailed, freedBytes
// never exceeds the actual bytes present and ENOENT from the owner deleting
// first is never falsely credited as removed/freed.
func TestPruneTaskTempDirsDetailedNoDoubleCreditUnderConcurrentClose(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	const payloadSize = 4_096
	const iterations = 25

	for i := range iterations {
		opTemp, err := PrepareOperationTemp(base)
		if err != nil {
			t.Fatalf("iter %d PrepareOperationTemp: %v", i, err)
		}
		if err := os.WriteFile(filepath.Join(opTemp.Path, "payload.bin"), bytes.Repeat([]byte("x"), payloadSize), 0o600); err != nil {
			t.Fatalf("iter %d write payload: %v", i, err)
		}

		var report TaskTempPruneReport
		var pruneErr error
		var closeErr error
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			closeErr = opTemp.Close()
		}()
		go func() {
			defer wg.Done()
			report, pruneErr = PruneTaskTempDirsDetailed(base, nil)
		}()
		wg.Wait()

		if closeErr != nil {
			t.Fatalf("iter %d opTemp.Close: %v", i, closeErr)
		}
		if pruneErr != nil {
			t.Fatalf("iter %d PruneTaskTempDirsDetailed: %v", i, pruneErr)
		}
		if report.Failed != 0 || len(report.Errors) != 0 {
			t.Fatalf("iter %d unexpected prune failures: %+v", i, report)
		}
		if report.FreedBytes > payloadSize {
			t.Fatalf("iter %d FreedBytes=%d exceeded payload=%d", i, report.FreedBytes, payloadSize)
		}
		if report.Removed == 0 && report.FreedBytes != 0 {
			t.Fatalf("iter %d Removed=0 but FreedBytes=%d", i, report.FreedBytes)
		}
		if _, statErr := os.Stat(opTemp.Path); !os.IsNotExist(statErr) {
			t.Fatalf("iter %d temp dir survived cleanup: %v", i, statErr)
		}
	}

	// Verify already-removed directory is never credited.
	emptyReport, err := PruneTaskTempDirsDetailed(base, nil)
	if err != nil {
		t.Fatalf("empty PruneTaskTempDirsDetailed: %v", err)
	}
	if emptyReport.Removed != 0 || emptyReport.FreedBytes != 0 {
		t.Fatalf("expected 0/0 on empty base, got %+v", emptyReport)
	}
}

// TestPruneTaskTempDirsDetailedSurfacesRemovalFailure proves P1-3:
// when claiming or removing a stale operation temp directory fails, the error
// is returned in report.Errors and report.Failed rather than silently logged.
func TestPruneTaskTempDirsDetailedSurfacesRemovalFailure(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX non-root directory permission enforcement required")
	}
	base := t.TempDir()
	staleDir := filepath.Join(base, TaskTempDirPrefix+"unremovable")
	if err := os.MkdirAll(staleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := LockTaskTempDir(staleDir)
	if err != nil {
		t.Fatal(err)
	}
	ReleaseTaskTempLock(lock)
	if err := os.WriteFile(filepath.Join(staleDir, "data.bin"), bytes.Repeat([]byte("z"), 2_048), 0o600); err != nil {
		t.Fatal(err)
	}

	// Make base read+execute only (0500) so atomic rename/claim fails with EACCES.
	if err := os.Chmod(base, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(base, 0o700) })

	report, err := PruneTaskTempDirsDetailed(base, nil)
	if err != nil {
		t.Fatalf("unexpected top-level err: %v", err)
	}
	if report.Removed != 0 || report.FreedBytes != 0 {
		t.Fatalf("expected 0 removed/freed on EACCES, got %+v", report)
	}
	if report.Failed != 1 || len(report.Errors) != 1 {
		t.Fatalf("expected Failed=1 with structured error, got %+v", report)
	}
}

// TestRemoveTaskTempDirIdempotentOnConcurrentClaimENOENT proves P2-1:
// if a concurrent PruneTaskTempDirsDetailed claims/renames an Operation temp
// dir away right before or during RemoveTaskTempDir, Close() succeeds without error.
func TestRemoveTaskTempDirIdempotentOnConcurrentClaimENOENT(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	opTemp, err := PrepareOperationTemp(base)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(opTemp.Path, "data.bin"), []byte("abc"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Simulate concurrent rename/removal of opTemp.Path right before Close().
	if err := os.RemoveAll(opTemp.Path); err != nil {
		t.Fatal(err)
	}
	if err := opTemp.Close(); err != nil {
		t.Fatalf("expected idempotent nil error from opTemp.Close after ENOENT, got %v", err)
	}
}
