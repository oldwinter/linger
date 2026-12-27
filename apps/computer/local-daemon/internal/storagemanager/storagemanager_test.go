package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func writeBytes(t *testing.T, p string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(p), err)
	}
	if err := os.WriteFile(p, bytes.Repeat([]byte("a"), size), 0o600); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func writeStaleBytes(t *testing.T, p string, size int, age time.Duration) {
	t.Helper()
	writeBytes(t, p, size)
	old := time.Now().Add(-age)
	if err := os.Chtimes(p, old, old); err != nil {
		t.Fatalf("chtimes file %s: %v", p, err)
	}
	if err := os.Chtimes(filepath.Dir(p), old, old); err != nil {
		t.Fatalf("chtimes dir %s: %v", filepath.Dir(p), err)
	}
}

func TestSummarySymlinkSafeAndDoesNotEscapeRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	stateDir := t.TempDir()
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "secret-data.bin")
	writeBytes(t, outsideSecret, 100_000)

	// Place a stale real file inside computer-tools/catalog and symlinks to outsideDir.
	catalogDir := filepath.Join(stateDir, "computer-tools", "catalog")
	writeStaleBytes(t, filepath.Join(catalogDir, "index.json"), 1_024, 30*time.Minute)
	if err := os.Symlink(outsideDir, filepath.Join(catalogDir, "escape-link")); err != nil {
		t.Fatalf("symlink dir: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(catalogDir, "escape-file")); err != nil {
		t.Fatalf("symlink file: %v", err)
	}
	// Reset catalog dir mtime after symlink creation so grace window treats it as stale.
	old := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(catalogDir, old, old)

	// Also place a symlink cycle inside context-views.
	cvDir := filepath.Join(stateDir, "context-views", "ctx_001")
	writeBytes(t, filepath.Join(cvDir, "memo.txt"), 512)
	if err := os.Symlink(cvDir, filepath.Join(cvDir, "self-loop")); err != nil {
		t.Fatalf("symlink cycle: %v", err)
	}

	svc := NewService(Dependencies{StateDirectory: stateDir})
	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	if summary.TotalBytes != 1_536 {
		t.Fatalf("TotalBytes=%d want 1536 (must not count symlinked outside files)", summary.TotalBytes)
	}

	// Running cleanup must remove real cache file and leave outside target completely untouched.
	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 1_024 {
		t.Fatalf("FreedBytes=%d want 1024", res.FreedBytes)
	}
	if _, err := os.Stat(outsideSecret); err != nil {
		t.Fatalf("outside symlink target was harmed: %v", err)
	}
}

// TestAncestorComputerToolsSymlinkRefusedForScanAndCleanup proves P0-2:
// when <StateDirectory>/computer-tools itself is a symlink to an external
// directory (or an internal relative symlink to another managed dir), both
// Summary and Cleanup refuse traversal via os.Root and leave all targets intact.
func TestAncestorComputerToolsSymlinkRefusedForScanAndCleanup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	stateDir := t.TempDir()
	outsideDir := t.TempDir()
	outsideCatalogSecret := filepath.Join(outsideDir, "catalog", "secret.bin")
	outsideVerifySecret := filepath.Join(outsideDir, "browser-verify-old", "probe.bin")
	outsideProfileSecret := filepath.Join(outsideDir, "browser-profiles", "profile.dat")
	writeStaleBytes(t, outsideCatalogSecret, 8_000, 30*time.Minute)
	writeStaleBytes(t, outsideVerifySecret, 4_000, 30*time.Minute)
	writeStaleBytes(t, outsideProfileSecret, 2_000, 30*time.Minute)
	old := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(filepath.Join(outsideDir, "catalog"), old, old)
	_ = os.Chtimes(filepath.Join(outsideDir, "browser-verify-old"), old, old)

	if err := os.Symlink(outsideDir, filepath.Join(stateDir, "computer-tools")); err != nil {
		t.Fatalf("symlink computer-tools: %v", err)
	}

	svc := NewService(Dependencies{StateDirectory: stateDir})
	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	if summary.TotalBytes != 0 || summary.ReclaimableBytes != 0 {
		t.Fatalf("symlinked computer-tools leaked bytes: total=%d reclaimable=%d", summary.TotalBytes, summary.ReclaimableBytes)
	}

	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 0 || res.CleanedItems != 0 {
		t.Fatalf("expected 0 freed/cleaned on symlinked computer-tools, got %+v", res)
	}
	if len(res.Results) != 1 || res.Results[0].Status != CleanupStatusFailed {
		t.Fatalf("expected failed refusal status on symlinked computer-tools, got %+v", res.Results)
	}
	for _, secret := range []string{outsideCatalogSecret, outsideVerifySecret, outsideProfileSecret} {
		if _, statErr := os.Stat(secret); statErr != nil {
			t.Fatalf("external target %s was harmed: %v", secret, statErr)
		}
	}

	// Also verify an internal relative symlink (computer-tools/catalog -> ../worktrees) is refused.
	stateDir2 := t.TempDir()
	worktreeFile := filepath.Join(stateDir2, "worktrees", "wt1", "user-code.go")
	writeStaleBytes(t, worktreeFile, 3_000, 30*time.Minute)
	if err := os.MkdirAll(filepath.Join(stateDir2, "computer-tools"), 0o700); err != nil {
		t.Fatalf("mkdir computer-tools: %v", err)
	}
	if err := os.Symlink(filepath.Join("..", "worktrees"), filepath.Join(stateDir2, "computer-tools", "catalog")); err != nil {
		t.Fatalf("symlink relative catalog: %v", err)
	}
	svc2 := NewService(Dependencies{StateDirectory: stateDir2})
	res2, err := svc2.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup internal symlink: %v", err)
	}
	if res2.FreedBytes != 0 || len(res2.Results) != 1 || res2.Results[0].Status != CleanupStatusFailed {
		t.Fatalf("expected refused cleanup on relative internal symlink, got %+v", res2)
	}
	if _, statErr := os.Stat(worktreeFile); statErr != nil {
		t.Fatalf("internal symlink target worktree file was harmed: %v", statErr)
	}
}

func TestRuntimeHomeSummaryExcludesOnlyTruncatedHome(t *testing.T) {
	stateDir := t.TempDir()
	root := filepath.Join(stateDir, "runtime-homes", "codex")
	for _, tag := range []string{"a", "b"} {
		home := filepath.Join(root, strings.Repeat(tag, 64))
		writeBytes(t, filepath.Join(home, "state_1.sqlite"), 64)
		writeBytes(t, filepath.Join(home, "thread_history_1.sqlite"), 64)
	}
	// One provider, two homes and three files, regardless of traversal order.
	svc := NewService(Dependencies{StateDirectory: stateDir, MaxScanEntries: 6})
	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatal(err)
	}
	if !summary.Truncated || summary.TotalBytes != 192 || summary.ReclaimableBytes != 128 {
		t.Errorf("mixed scan: truncated=%t bytes=%d reclaimable=%d", summary.Truncated, summary.TotalBytes, summary.ReclaimableBytes)
	}
}

func TestRuntimeHomeUnreadableSessionIsSkipped(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX non-root directory permission enforcement required")
	}
	stateDir := t.TempDir()
	home := filepath.Join(stateDir, "runtime-homes", "codex", strings.Repeat("a", 64))
	session := filepath.Join(home, "sessions", "2026")
	writeBytes(t, filepath.Join(home, "state_1.sqlite"), 128)
	writeBytes(t, filepath.Join(session, "rollout.jsonl"), 64)
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		BeforeRemoveRuntimeHome: func(_, _ string) error {
			t.Error("unreadable session reached removal")
			return os.ErrPermission
		},
	})
	if err := os.Chmod(session, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(session, 0o700) })

	ctx := context.Background()
	summary, err := svc.Summary(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if !summary.Incomplete || summary.TotalBytes != 128 || summary.ReclaimableBytes != 0 {
		t.Errorf("incomplete scan: incomplete=%t bytes=%d reclaimable=%d", summary.Incomplete, summary.TotalBytes, summary.ReclaimableBytes)
	}
	if len(summary.Contexts) != 1 || summary.Contexts[0].ReclaimableBytes != 0 || summary.Contexts[0].Active {
		t.Errorf("unreadable home should be neither reclaimable nor active: %+v", summary.Contexts)
	}
	result, err := svc.Cleanup(ctx, CleanupRequest{Categories: []CleanupCategory{CategoryRuntimeHomesIdle}})
	if err != nil {
		t.Fatal(err)
	}
	if result.CleanedItems != 0 || result.FreedBytes != 0 || result.SkippedItems != 1 || result.SkippedActiveItems != 0 ||
		len(result.Results) != 1 || result.Results[0].Status != CleanupStatusSkipped {
		t.Errorf("expected one non-active skip: %+v", result.Results)
	}
	if err := os.Chmod(session, 0o700); err != nil {
		t.Fatal(err)
	}
	retry, err := svc.Summary(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if retry.Incomplete || retry.ReclaimableBytes != 192 {
		t.Errorf("readable again: incomplete=%t reclaimable=%d", retry.Incomplete, retry.ReclaimableBytes)
	}
}

func TestCleanupProtectsActiveRuntimeLockAndExcludesWorktrees(t *testing.T) {
	stateDir := t.TempDir()

	// 1. Runtime homes: one active (.runtime_lock held), one idle unlocked.
	activeDigest := strings.Repeat("a", 64)
	idleDigest := strings.Repeat("b", 64)
	activeHome := filepath.Join(stateDir, "runtime-homes", "codex", activeDigest)
	idleHome := filepath.Join(stateDir, "runtime-homes", "codex", idleDigest)
	writeBytes(t, filepath.Join(activeHome, "session.bin"), 4_000)
	writeBytes(t, filepath.Join(idleHome, "stale.bin"), 6_000)

	runtimeLock, acquired, err := privatefs.AcquireLock(filepath.Join(activeHome, lockFileRuntime))
	if err != nil || !acquired {
		t.Fatalf("AcquireLock active runtime home: acquired=%v err=%v", acquired, err)
	}
	defer privatefs.ReleaseLock(runtimeLock)

	// 2. Operation temps: one actively locked via workspace.PrepareOperationTemp, one released stale.
	opTmpRoot := filepath.Join(stateDir, "operation-tmp")
	activeOpTmp, err := workspace.PrepareOperationTemp(opTmpRoot)
	if err != nil {
		t.Fatalf("PrepareOperationTemp active: %v", err)
	}
	defer func() { _ = activeOpTmp.Close() }()
	writeBytes(t, filepath.Join(activeOpTmp.Path, "inflight.dat"), 3_000)

	staleOpTmpDir := filepath.Join(opTmpRoot, workspace.TaskTempDirPrefix+"stale001")
	if err := os.MkdirAll(staleOpTmpDir, 0o700); err != nil {
		t.Fatalf("mkdir stale op tmp: %v", err)
	}
	staleLock, err := workspace.LockTaskTempDir(staleOpTmpDir)
	if err != nil {
		t.Fatalf("LockTaskTempDir stale: %v", err)
	}
	workspace.ReleaseTaskTempLock(staleLock)
	writeBytes(t, filepath.Join(staleOpTmpDir, "leftover.dat"), 5_000)

	// 3. Worktrees (both dirty AND empty) MUST be completely excluded from generic cleanup (P0-3).
	dirtyWorktree := filepath.Join(stateDir, "worktrees", "wt-user-edits")
	writeBytes(t, filepath.Join(dirtyWorktree, "draft.go"), 2_000)
	emptyWorktree := filepath.Join(stateDir, "worktrees", "wt-initializing")
	if err := os.MkdirAll(filepath.Join(emptyWorktree, "nested-empty"), 0o700); err != nil {
		t.Fatalf("mkdir empty worktree: %v", err)
	}
	sqlitePath := filepath.Join(stateDir, "context-views.sqlite")
	writeBytes(t, sqlitePath, 1_500)
	credPath := filepath.Join(stateDir, ".teamhub", "credentials.json")
	writeBytes(t, credPath, 500)

	// 4. Local models must never be deleted by cleanup.
	modelPath := filepath.Join(stateDir, "local-models", "qwen.gguf")
	writeBytes(t, modelPath, 10_000)

	svc := NewService(Dependencies{StateDirectory: stateDir})
	beforeSummary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary before: %v", err)
	}
	if beforeSummary.ReclaimableBytes != 6_000+5_000 {
		t.Fatalf("ReclaimableBytes=%d want 11000 (only idle runtime home + stale op tmp)", beforeSummary.ReclaimableBytes)
	}

	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{
			CategoryRuntimeHomesIdle,
			CategoryOperationTmpStale,
			CategoryStaleToolCachesV2,
		},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 11_000 {
		t.Fatalf("FreedBytes=%d want 11000 (before=%d after=%d)", res.FreedBytes, res.BeforeBytes, res.AfterBytes)
	}
	if res.CleanedItems != 2 {
		t.Fatalf("CleanedItems=%d want 2 (idle home + stale op tmp)", res.CleanedItems)
	}
	if res.SkippedActiveItems < 2 {
		t.Fatalf("SkippedActiveItems=%d want >= 2 (active home + active op tmp)", res.SkippedActiveItems)
	}

	// Verify active, protected, and ALL worktrees (even empty initializing ones) survived intact.
	for _, mustExist := range []string{
		filepath.Join(activeHome, "session.bin"),
		filepath.Join(activeOpTmp.Path, "inflight.dat"),
		filepath.Join(dirtyWorktree, "draft.go"),
		filepath.Join(emptyWorktree, "nested-empty"),
		sqlitePath,
		credPath,
		modelPath,
	} {
		if _, err := os.Stat(mustExist); err != nil {
			t.Fatalf("expected protected/active/worktree path %s to survive: %v", mustExist, err)
		}
	}
	for _, mustBeGone := range []string{idleHome, staleOpTmpDir} {
		if _, err := os.Stat(mustBeGone); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed, stat err=%v", mustBeGone, err)
		}
	}
}

// TestRemoveEmptyTreeAtomicNeverDeletesConcurrentFile proves P0-3 & P1-1:
// OS-level rmdir-only removal confined to *os.Root never deletes a regular
// file created concurrently inside a directory OR a regular file swapped into
// place of the target directory.
func TestRemoveEmptyTreeAtomicNeverDeletesConcurrentFile(t *testing.T) {
	base := t.TempDir()
	baseRoot, err := os.OpenRoot(base)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer func() { _ = baseRoot.Close() }()

	// Direct rmdirInRoot against a regular file must fail with ENOTDIR and keep the file intact.
	regularName := "not-a-dir.txt"
	writeBytes(t, filepath.Join(base, regularName), 128)
	if rmErr := rmdirInRoot(baseRoot, regularName); rmErr == nil {
		t.Fatalf("rmdirInRoot succeeded on regular file; must refuse with ENOTDIR")
	}
	if _, statErr := os.Stat(filepath.Join(base, regularName)); statErr != nil {
		t.Fatalf("regular file was deleted by rmdirInRoot: %v", statErr)
	}

	const iterations = 40
	for i := range iterations {
		dirName := fmt.Sprintf("cand_%02d", i)
		dir := filepath.Join(base, dirName)
		nested := filepath.Join(dir, "sub")
		if err := os.MkdirAll(nested, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		targetFile := filepath.Join(nested, "concurrent-save.txt")
		written := make(chan bool, 1)

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			err := os.WriteFile(targetFile, []byte("precious user content"), 0o600)
			written <- (err == nil)
		}()
		var removed bool
		var skippedNonEmpty bool
		go func() {
			defer wg.Done()
			removed, skippedNonEmpty, _ = removeEmptyTreeAtomic(baseRoot, dirName, defaultMaxScanDepth)
		}()
		wg.Wait()

		if <-written {
			// If the concurrent write succeeded, the file MUST still exist untouched!
			data, err := os.ReadFile(targetFile)
			if err != nil {
				t.Fatalf("iteration %d: concurrently written file was deleted! removed=%v skipped=%v err=%v", i, removed, skippedNonEmpty, err)
			}
			if string(data) != "precious user content" {
				t.Fatalf("iteration %d: file corrupted: %q", i, string(data))
			}
			if removed {
				t.Fatalf("iteration %d: removeEmptyTreeAtomic reported removed=true while file survived", i)
			}
		}
	}

	// Verify a genuinely empty tree IS cleanly removed.
	emptyName := "genuinely-empty"
	emptyDir := filepath.Join(base, emptyName)
	if err := os.MkdirAll(filepath.Join(emptyDir, "a", "b"), 0o700); err != nil {
		t.Fatalf("mkdir emptyDir: %v", err)
	}
	removed, skipped, err := removeEmptyTreeAtomic(baseRoot, emptyName, defaultMaxScanDepth)
	if err != nil || !removed || skipped {
		t.Fatalf("genuinely empty tree removed=%v skipped=%v err=%v want true, false, nil", removed, skipped, err)
	}
	if _, statErr := os.Stat(emptyDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected genuinely empty dir removed, stat err=%v", statErr)
	}
}

// TestCleanupProtectsActivePrewarmAndBrowserVerifyDirs proves P1-2:
// active Prewarm (computer-tools/catalog), active verifyUserChrome
// (browser-verify-*), and freshly modified transient dirs are skipped.
func TestCleanupProtectsActivePrewarmAndBrowserVerifyDirs(t *testing.T) {
	stateDir := t.TempDir()
	toolsRoot := filepath.Join(stateDir, "computer-tools")
	catalogDir := filepath.Join(toolsRoot, "catalog")
	activeVerifyDir := filepath.Join(toolsRoot, "browser-verify-active")
	recentVerifyDir := filepath.Join(toolsRoot, "browser-verify-recent")
	staleVerifyDir := filepath.Join(toolsRoot, "browser-verify-stale")

	// Catalog is old on disk, BUT actively held by Prewarm lease -> must skip!
	writeStaleBytes(t, filepath.Join(catalogDir, "catalog.json"), 2_000, 30*time.Minute)
	// Active browser-verify is old on disk, BUT actively held by verifyUserChrome lease -> must skip!
	writeStaleBytes(t, filepath.Join(activeVerifyDir, "probe.sock"), 3_000, 30*time.Minute)
	// Recent browser-verify has NO lease yet, BUT is within grace window -> must skip!
	writeBytes(t, filepath.Join(recentVerifyDir, "probe.tmp"), 4_000)
	// Stale browser-verify has NO lease and is older than grace window -> eligible for cleanup!
	writeStaleBytes(t, filepath.Join(staleVerifyDir, "old.tmp"), 5_000, 30*time.Minute)

	svc := NewService(Dependencies{
		StateDirectory:       stateDir,
		TransientGraceWindow: 10 * time.Minute,
		ActiveToolDirs: func() []string {
			return []string{catalogDir, activeVerifyDir}
		},
	})

	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	if summary.ReclaimableBytes != 5_000 {
		t.Fatalf("ReclaimableBytes=%d want 5000 (only stale browser-verify)", summary.ReclaimableBytes)
	}

	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 5_000 {
		t.Fatalf("FreedBytes=%d want 5000", res.FreedBytes)
	}
	if res.SkippedActiveItems != 3 {
		t.Fatalf("SkippedActiveItems=%d want 3 (active catalog + active verify + recent verify)", res.SkippedActiveItems)
	}
	if len(res.Results) != 1 || res.Results[0].Status != CleanupStatusPartial {
		t.Fatalf("category status=%+v want partial", res.Results)
	}

	for _, mustExist := range []string{
		filepath.Join(catalogDir, "catalog.json"),
		filepath.Join(activeVerifyDir, "probe.sock"),
		filepath.Join(recentVerifyDir, "probe.tmp"),
	} {
		if _, err := os.Stat(mustExist); err != nil {
			t.Fatalf("expected active/recent tool dir %s to survive: %v", mustExist, err)
		}
	}
	if _, err := os.Stat(staleVerifyDir); !os.IsNotExist(err) {
		t.Fatalf("expected staleVerifyDir removed, stat err=%v", err)
	}
}

// TestCleanupRefusesStaleToolCachesWhenScanTruncatedOrClaimDenied proves P1-1:
// truncated scans never proceed to delete tool cache directories, and denied
// mutual-exclusion claims protect active dirs from cleanup.
func TestCleanupRefusesStaleToolCachesWhenScanTruncatedOrClaimDenied(t *testing.T) {
	stateDir := t.TempDir()
	catalogDir := filepath.Join(stateDir, "computer-tools", "catalog")
	for i := range 6 {
		writeStaleBytes(t, filepath.Join(catalogDir, fmt.Sprintf("f%d.bin", i)), 1_000, 30*time.Minute)
	}
	old := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(catalogDir, old, old)

	// 1. Truncated scan (budget smaller than 6 files) MUST refuse cleanup.
	svcTrunc := NewService(Dependencies{
		StateDirectory:       stateDir,
		MaxScanEntries:       3,
		TransientGraceWindow: 10 * time.Minute,
	})
	resTrunc, err := svcTrunc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup truncated: %v", err)
	}
	if resTrunc.FreedBytes != 0 || resTrunc.CleanedItems != 0 {
		t.Fatalf("truncated scan must not delete files: %+v", resTrunc)
	}
	if !resTrunc.Incomplete {
		t.Fatalf("expected Incomplete=true on truncated scan cleanup")
	}
	if len(resTrunc.Results) != 1 || resTrunc.Results[0].Status != CleanupStatusFailed {
		t.Fatalf("expected failed status when scan truncated, got %+v", resTrunc.Results)
	}
	if _, statErr := os.Stat(filepath.Join(catalogDir, "f0.bin")); statErr != nil {
		t.Fatalf("catalog file was deleted despite truncated scan: %v", statErr)
	}

	// 2. Denied ClaimToolDirForCleanup MUST skip as active and leave files intact.
	var claimCalls atomic.Int32
	svcClaim := NewService(Dependencies{
		StateDirectory:       stateDir,
		TransientGraceWindow: 10 * time.Minute,
		ClaimToolDirForCleanup: func(dir string) (func(), bool) {
			claimCalls.Add(1)
			return nil, false
		},
	})
	resClaim, err := svcClaim.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup claim denied: %v", err)
	}
	if claimCalls.Load() == 0 {
		t.Fatalf("expected ClaimToolDirForCleanup to be invoked")
	}
	if resClaim.FreedBytes != 0 || resClaim.SkippedActiveItems != 1 {
		t.Fatalf("expected claim-denied skip, got %+v", resClaim)
	}
	if _, statErr := os.Stat(filepath.Join(catalogDir, "f0.bin")); statErr != nil {
		t.Fatalf("catalog file was deleted despite denied claim: %v", statErr)
	}
}

// TestCleanupReportsOnlyConfirmedFreedBytesUnderConcurrentExternalDelete proves P1-3:
// FreedBytes sums ONLY confirmed deletions by this Cleanup call, never inflating
// with concurrent unrelated deletions in another directory.
func TestCleanupReportsOnlyConfirmedFreedBytesUnderConcurrentExternalDelete(t *testing.T) {
	stateDir := t.TempDir()
	unrelatedFile := filepath.Join(stateDir, "context-views", "ctx_ext", "external.bin")
	writeBytes(t, unrelatedFile, 50_000)

	// One active runtime home (cannot be removed) so Cleanup frees 0 bytes itself.
	activeDigest := strings.Repeat("c", 64)
	activeHome := filepath.Join(stateDir, "runtime-homes", "codex", activeDigest)
	writeBytes(t, filepath.Join(activeHome, "session.bin"), 4_000)
	lock, acquired, err := privatefs.AcquireLock(filepath.Join(activeHome, lockFileRuntime))
	if err != nil || !acquired {
		t.Fatalf("AcquireLock: %v", err)
	}
	defer privatefs.ReleaseLock(lock)

	var scanCalls atomic.Int32
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		OnScanExecuted: func() {
			if scanCalls.Add(1) == 2 {
				// External deletion happens right before after-scan runs!
				_ = os.Remove(unrelatedFile)
			}
		},
	})

	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryRuntimeHomesIdle},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.BeforeBytes-res.AfterBytes != 50_000 {
		t.Fatalf("expected global before-after scan diff 50000, got before=%d after=%d", res.BeforeBytes, res.AfterBytes)
	}
	if res.FreedBytes != 0 {
		t.Fatalf("FreedBytes=%d want 0 (must NEVER attribute unrelated external deletion)", res.FreedBytes)
	}
	if len(res.Results) != 1 || res.Results[0].Status != CleanupStatusSkipped {
		t.Fatalf("expected category status=skipped, got %+v", res.Results)
	}
}

// TestSummarySharedGlobalBudgetTruncationIsNotCached proves P2-2:
// entry budget is shared across branches, marks Truncated=true, and truncated
// summaries are NEVER cached as complete results.
func TestSummarySharedGlobalBudgetTruncationIsNotCached(t *testing.T) {
	stateDir := t.TempDir()
	// Create 8 files across 2 separate category branches (4 each).
	for i := range 4 {
		writeBytes(t, filepath.Join(stateDir, "local-models", fmt.Sprintf("m%d.bin", i)), 1_000)
		writeBytes(t, filepath.Join(stateDir, "local-speech", fmt.Sprintf("s%d.bin", i)), 1_000)
	}

	var scanCount atomic.Int32
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		MaxScanEntries: 5, // smaller than total entries across both branches
		CacheTTL:       30 * time.Second,
		OnScanExecuted: func() {
			scanCount.Add(1)
		},
	})

	first, err := svc.Summary(context.Background(), false)
	if err != nil {
		t.Fatalf("first Summary: %v", err)
	}
	if !first.Truncated {
		t.Fatalf("expected Truncated=true when global entry budget (5) is exceeded across branches")
	}
	if first.Cached {
		t.Fatalf("expected Cached=false on truncated scan")
	}

	// Second non-forced call MUST rescan rather than serving the truncated result from cache!
	second, err := svc.Summary(context.Background(), false)
	if err != nil {
		t.Fatalf("second Summary: %v", err)
	}
	if second.Cached {
		t.Fatalf("expected truncated summary NOT to be served from cache")
	}
	if got := scanCount.Load(); got != 2 {
		t.Fatalf("scanCount=%d want 2 (truncated result must not be cached)", got)
	}
}

func TestSummaryCacheTTLSingleflightAndForceRefresh(t *testing.T) {
	stateDir := t.TempDir()
	writeBytes(t, filepath.Join(stateDir, "computer-tools", "catalog", "c.bin"), 2_048)

	var scanCount atomic.Int32
	gate := make(chan struct{})
	var closeGateOnce sync.Once
	var nowMu sync.Mutex
	currentTime := time.Date(2026, 12, 21, 15, 0, 0, 0, time.UTC)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		CacheTTL:       30 * time.Second,
		Now: func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return currentTime
		},
		OnScanExecuted: func() {
			if scanCount.Add(1) == 1 {
				<-gate
			}
		},
	})

	// Launch 8 concurrent callers; singleflight must coalesce them into 1 scan.
	const callers = 8
	var wg sync.WaitGroup
	errs := make(chan error, callers)
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sum, err := svc.Summary(context.Background(), false)
			if err != nil {
				errs <- err
				return
			}
			if sum.TotalBytes != 2_048 {
				errs <- os.ErrInvalid
			}
		}()
	}

	// Wait briefly until first scan enters gate, then release.
	time.Sleep(25 * time.Millisecond)
	closeGateOnce.Do(func() { close(gate) })
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent Summary error: %v", err)
	}
	if got := scanCount.Load(); got != 1 {
		t.Fatalf("singleflight scanCount=%d want 1", got)
	}

	// Subsequent call within 30s TTL hits cache with zero extra scans.
	cached, err := svc.Summary(context.Background(), false)
	if err != nil || !cached.Cached {
		t.Fatalf("expected cached summary, cached=%v err=%v", cached.Cached, err)
	}
	if got := scanCount.Load(); got != 1 {
		t.Fatalf("cached scanCount=%d want 1", got)
	}

	// Force refresh bypasses TTL cache.
	fresh, err := svc.Summary(context.Background(), true)
	if err != nil || fresh.Cached {
		t.Fatalf("expected fresh summary on refresh=true, cached=%v err=%v", fresh.Cached, err)
	}
	if got := scanCount.Load(); got != 2 {
		t.Fatalf("after refresh scanCount=%d want 2", got)
	}

	// Advancing clock past 30s TTL triggers a fresh scan.
	nowMu.Lock()
	currentTime = currentTime.Add(31 * time.Second)
	nowMu.Unlock()
	if _, err := svc.Summary(context.Background(), false); err != nil {
		t.Fatalf("post-TTL Summary: %v", err)
	}
	if got := scanCount.Load(); got != 3 {
		t.Fatalf("post-TTL scanCount=%d want 3", got)
	}
}

func TestHTTPHandlerValidationAndRoutes(t *testing.T) {
	stateDir := t.TempDir()
	writeStaleBytes(t, filepath.Join(stateDir, "computer-tools", "catalog", "cache.bin"), 4_096, 30*time.Minute)

	svc := NewService(Dependencies{StateDirectory: stateDir})
	handler := svc.HTTPHandler()

	// GET /v1/storage/summary
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/storage/summary?refresh=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /v1/storage/summary status=%d body=%s", rec.Code, rec.Body.String())
	}
	var summary StorageSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &summary); err != nil {
		t.Fatalf("decode summary: %v", err)
	}
	if summary.TotalBytes != 4_096 {
		t.Fatalf("summary.TotalBytes=%d want 4096", summary.TotalBytes)
	}

	// Reject unknown fields, path injection, invalid categories, empty categories, wrong methods.
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   string
		status int
	}{
		{name: "summary wrong method", method: http.MethodPost, path: "/v1/storage/summary", body: "", status: http.StatusMethodNotAllowed},
		{name: "cleanup wrong method", method: http.MethodGet, path: "/v1/storage/cleanup", body: "", status: http.StatusMethodNotAllowed},
		{name: "cleanup invalid category", method: http.MethodPost, path: "/v1/storage/cleanup", body: `{"categories":["../etc/passwd"]}`, status: http.StatusBadRequest},
		{name: "cleanup retired legacy category rejected", method: http.MethodPost, path: "/v1/storage/cleanup", body: `{"categories":["stale_worktrees_and_caches"]}`, status: http.StatusBadRequest},
		{name: "cleanup arbitrary path field", method: http.MethodPost, path: "/v1/storage/cleanup", body: `{"categories":["operation_tmp_stale"],"path":"/tmp"}`, status: http.StatusBadRequest},
		{name: "cleanup empty categories", method: http.MethodPost, path: "/v1/storage/cleanup", body: `{"categories":[]}`, status: http.StatusBadRequest},
		{name: "cleanup null categories", method: http.MethodPost, path: "/v1/storage/cleanup", body: `{"categories":null}`, status: http.StatusBadRequest},
		{name: "unknown route", method: http.MethodGet, path: "/v1/storage/other", body: "", status: http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRecorder()
			handler.ServeHTTP(r, httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body)))
			if r.Code != tc.status {
				t.Fatalf("%s status=%d want %d body=%s", tc.name, r.Code, tc.status, r.Body.String())
			}
		})
	}

	// Valid POST /v1/storage/cleanup using v2 category enum.
	cleanRec := httptest.NewRecorder()
	handler.ServeHTTP(cleanRec, httptest.NewRequest(http.MethodPost, "/v1/storage/cleanup", strings.NewReader(`{"categories":["stale_tool_caches_v2"]}`)))
	if cleanRec.Code != http.StatusOK {
		t.Fatalf("POST /v1/storage/cleanup status=%d body=%s", cleanRec.Code, cleanRec.Body.String())
	}
	var cleanRes CleanupResult
	if err := json.Unmarshal(cleanRec.Body.Bytes(), &cleanRes); err != nil {
		t.Fatalf("decode cleanup result: %v", err)
	}
	if cleanRes.BeforeBytes != 4_096 || cleanRes.AfterBytes != 0 || cleanRes.FreedBytes != 4_096 {
		t.Fatalf("unexpected cleanup result: %+v", cleanRes)
	}
}

// TestCleanupOperationTmpFailureReportedAsFailed proves P1-3:
// when operation-tmp removal fails (e.g. non-writable parent), Service.Cleanup
// reports CleanupStatusFailed and surfaces the error instead of marking skipped.
func TestCleanupOperationTmpFailureReportedAsFailed(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX non-root directory permission enforcement required")
	}
	stateDir := t.TempDir()
	opTmpRoot := filepath.Join(stateDir, "operation-tmp")
	staleDir := filepath.Join(opTmpRoot, workspace.TaskTempDirPrefix+"stuck")
	if err := os.MkdirAll(staleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := workspace.LockTaskTempDir(staleDir)
	if err != nil {
		t.Fatal(err)
	}
	workspace.ReleaseTaskTempLock(lock)
	writeBytes(t, filepath.Join(staleDir, "payload.bin"), 4_096)

	if err := os.Chmod(opTmpRoot, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(opTmpRoot, 0o700) })

	svc := NewService(Dependencies{StateDirectory: stateDir})
	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryOperationTmpStale},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 0 || res.CleanedItems != 0 {
		t.Fatalf("expected 0 freed/cleaned on failure, got %+v", res)
	}
	if len(res.Results) != 1 || res.Results[0].Status != CleanupStatusFailed || len(res.Results[0].Errors) == 0 {
		t.Fatalf("expected CleanupStatusFailed with error details, got %+v", res.Results)
	}
}

// TestCleanupSkipsToolCacheOnSubtreeReadError proves P1-2:
// when scanning a tool cache subtree encounters a non-ENOENT read error (e.g.
// unreadable nested directory that could hide a recently written file),
// scanRootTreeSafe marks Incomplete=true and cleanupStaleToolCaches refuses to
// delete the directory or its files.
func TestCleanupSkipsToolCacheOnSubtreeReadError(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX non-root directory permission enforcement required")
	}
	stateDir := t.TempDir()
	verifyDir := filepath.Join(stateDir, "computer-tools", "browser-verify-unreadable")
	staleFile := filepath.Join(verifyDir, "stale.bin")
	hiddenSubdir := filepath.Join(verifyDir, "sealed-sub")
	hiddenRecent := filepath.Join(hiddenSubdir, "recent.txt")
	writeStaleBytes(t, staleFile, 2_048, 30*time.Minute)
	writeBytes(t, hiddenRecent, 256)
	old := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(hiddenSubdir, old, old)
	_ = os.Chtimes(verifyDir, old, old)

	// Seal nested subdir (0000) so reading its entries fails with EACCES.
	if err := os.Chmod(hiddenSubdir, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(hiddenSubdir, 0o700) })

	svc := NewService(Dependencies{
		StateDirectory:       stateDir,
		TransientGraceWindow: 10 * time.Minute,
	})
	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	if !summary.Truncated {
		t.Fatalf("expected Summary.Truncated=true when subtree read fails with EACCES")
	}
	if summary.ReclaimableBytes != 0 {
		t.Fatalf("expected ReclaimableBytes=0 on incomplete subtree, got %d", summary.ReclaimableBytes)
	}

	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 0 || res.CleanedItems != 0 {
		t.Fatalf("expected 0 freed/cleaned when subtree scan had read error, got %+v", res)
	}
	if len(res.Results) != 1 || res.Results[0].SkippedItems == 0 || len(res.Results[0].Errors) == 0 {
		t.Fatalf("expected skipped + error recorded on incomplete subtree, got %+v", res.Results)
	}
	if _, statErr := os.Stat(staleFile); statErr != nil {
		t.Fatalf("file inside incomplete subtree was deleted: %v", statErr)
	}
}

// TestRemoveSubtreeRootCountedNoCountOnENOENT proves P2-1:
// removing an already-vanished child dir does not falsely increment removedItems.
func TestRemoveSubtreeRootCountedNoCountOnENOENT(t *testing.T) {
	base := t.TempDir()
	baseRoot, err := os.OpenRoot(base)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = baseRoot.Close() }()

	removed, skipped, freed, errs := removeSubtreeRootCounted(baseRoot, "already-gone")
	if removed != 0 || skipped != 0 || freed != 0 || len(errs) != 0 {
		t.Fatalf("expected all zeros on ENOENT, got removed=%d skipped=%d freed=%d errs=%v", removed, skipped, freed, errs)
	}
}

// TestCleanupSkips0400SubdirAndIncompleteContextViewsNeverCached proves P1-1 & P2-2:
//  1. A 0400 (read-without-execute) nested directory causes openRealSubroot /
//     Stat(".") to return EACCES with unsafeLink=false -> Incomplete=true ->
//     cleanupStaleToolCaches skips the entire directory and preserves sibling files.
//  2. An unreadable subdir inside context-views propagates Incomplete=true up
//     to StorageSummary and prevents the 30s TTL cache from caching partial results.
func TestCleanupSkips0400SubdirAndIncompleteContextViewsNeverCached(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX non-root directory permission enforcement required")
	}
	stateDir := t.TempDir()

	// 1. P1-1: 0400 (no traverse bit) subdir inside stale computer-tools/catalog
	//    alongside a readable sibling file.
	catalogDir := filepath.Join(stateDir, "computer-tools", "catalog")
	siblingFile := filepath.Join(catalogDir, "sibling.json")
	noExecSubdir := filepath.Join(catalogDir, "noexec-sub")
	nestedRecent := filepath.Join(noExecSubdir, "recent.txt")
	writeStaleBytes(t, siblingFile, 1_024, 30*time.Minute)
	writeBytes(t, nestedRecent, 128)
	old := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(noExecSubdir, old, old)
	_ = os.Chtimes(catalogDir, old, old)

	if err := os.Chmod(noExecSubdir, 0o400); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(noExecSubdir, 0o700) })

	svc := NewService(Dependencies{
		StateDirectory:       stateDir,
		TransientGraceWindow: 10 * time.Minute,
	})
	res, err := svc.Cleanup(context.Background(), CleanupRequest{
		Categories: []CleanupCategory{CategoryStaleToolCachesV2},
	})
	if err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if res.FreedBytes != 0 || res.CleanedItems != 0 {
		t.Fatalf("expected 0 freed/cleaned on 0400 subdir, got %+v", res)
	}
	if _, statErr := os.Stat(siblingFile); statErr != nil {
		t.Fatalf("sibling file in catalog was deleted despite 0400 subdir EACCES: %v", statErr)
	}

	// 2. P2-2: Unreadable subdir inside context-views marks Summary.Incomplete=true
	//    and prevents caching for 30s!
	stateDir2 := t.TempDir()
	cvBlocked := filepath.Join(stateDir2, "context-views", "ctx_blocked", "sealed")
	writeBytes(t, filepath.Join(cvBlocked, "a.txt"), 256)
	if err := os.Chmod(cvBlocked, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(cvBlocked, 0o700) })

	var scans atomic.Int32
	svc2 := NewService(Dependencies{
		StateDirectory: stateDir2,
		CacheTTL:       30 * time.Second,
		OnScanExecuted: func() { scans.Add(1) },
	})
	s1, err := svc2.Summary(context.Background(), false)
	if err != nil {
		t.Fatalf("first Summary: %v", err)
	}
	if !s1.Incomplete || !s1.Truncated {
		t.Fatalf("expected Incomplete=true & Truncated=true on EACCES in context-views, got %+v", s1)
	}
	s2, err := svc2.Summary(context.Background(), false)
	if err != nil {
		t.Fatalf("second Summary: %v", err)
	}
	if s2.Cached || scans.Load() != 2 {
		t.Fatalf("incomplete summary must not be cached: cached=%v scans=%d", s2.Cached, scans.Load())
	}
}

func TestSummaryIsolatesHeavyBudgetFromFastReclaimableAndCachesWithoutThrashing(t *testing.T) {
	stateDir := t.TempDir()

	// Fast reclaimable categories: runtime-homes (6000), operation-tmp (5000), computer-tools (4000).
	idleDigest := strings.Repeat("d", 64)
	writeBytes(t, filepath.Join(stateDir, "runtime-homes", "codex", idleDigest, "stale.bin"), 6_000)

	staleOpDir := filepath.Join(stateDir, "operation-tmp", workspace.TaskTempDirPrefix+"iso001")
	if err := os.MkdirAll(staleOpDir, 0o700); err != nil {
		t.Fatal(err)
	}
	lock, err := workspace.LockTaskTempDir(staleOpDir)
	if err != nil {
		t.Fatal(err)
	}
	workspace.ReleaseTaskTempLock(lock)
	writeBytes(t, filepath.Join(staleOpDir, "leftover.bin"), 5_000)

	catalogDir := filepath.Join(stateDir, "computer-tools", "catalog")
	writeStaleBytes(t, filepath.Join(catalogDir, "old.bin"), 4_000, 30*time.Minute)
	old := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(catalogDir, old, old)

	// Huge task-workspaces tree (200 files) that exceeds MaxScanEntries (80).
	hugeTaskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_huge")
	for i := range 200 {
		writeBytes(t, filepath.Join(hugeTaskDir, fmt.Sprintf("f_%03d.dat", i)), 128)
	}

	var scanCount atomic.Int32
	svc := NewService(Dependencies{
		StateDirectory:       stateDir,
		MaxScanEntries:       80,
		CacheTTL:             30 * time.Second,
		TransientGraceWindow: 10 * time.Minute,
		OnScanExecuted:       func() { scanCount.Add(1) },
	})

	first, err := svc.Summary(context.Background(), false)
	if err != nil {
		t.Fatalf("first Summary: %v", err)
	}
	catByKey := make(map[string]StorageDirectoryStat, len(first.Categories))
	for _, cat := range first.Categories {
		catByKey[cat.Key] = cat
	}
	for _, fastKey := range []string{"operation_tmp", "runtime_homes", "computer_tools"} {
		if catByKey[fastKey].Truncated {
			t.Fatalf("fast reclaimable category %s was starved by task_workspaces: %+v", fastKey, catByKey[fastKey])
		}
	}
	if catByKey["operation_tmp"].ReclaimableBytes != 5_000 {
		t.Fatalf("operation_tmp ReclaimableBytes=%d want 5000", catByKey["operation_tmp"].ReclaimableBytes)
	}
	if catByKey["runtime_homes"].ReclaimableBytes != 6_000 {
		t.Fatalf("runtime_homes ReclaimableBytes=%d want 6000", catByKey["runtime_homes"].ReclaimableBytes)
	}
	if catByKey["computer_tools"].ReclaimableBytes != 4_000 {
		t.Fatalf("computer_tools ReclaimableBytes=%d want 4000", catByKey["computer_tools"].ReclaimableBytes)
	}
	if first.ReclaimableBytes != 15_000 {
		t.Fatalf("ReclaimableBytes=%d want 15000", first.ReclaimableBytes)
	}
	if !catByKey["task_workspaces"].Truncated || !first.Truncated {
		t.Fatalf("expected task_workspaces and summary to report Truncated=true: cat=%+v summary=%v", catByKey["task_workspaces"], first.Truncated)
	}

	// Second non-forced poll within 30s TTL must hit cache instead of thrashing disk.
	second, err := svc.Summary(context.Background(), false)
	if err != nil {
		t.Fatalf("second Summary: %v", err)
	}
	if !second.Cached || scanCount.Load() != 1 {
		t.Fatalf("heavy-only budget cap should be cached for TTL to prevent poll thrash: cached=%v scans=%d", second.Cached, scanCount.Load())
	}

	// Force refresh still rescans immediately.
	third, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("third Summary: %v", err)
	}
	if third.Cached || scanCount.Load() != 2 {
		t.Fatalf("forceRefresh should rescan: cached=%v scans=%d", third.Cached, scanCount.Load())
	}

	// Also prove a huge context-views tree hits its own isolated cap without starving task-workspaces.
	stateDir2 := t.TempDir()
	for i := range 200 {
		writeBytes(t, filepath.Join(stateDir2, "context-views", "ctx_huge", fmt.Sprintf("f_%03d.bin", i)), 64)
	}
	smallTaskFile := filepath.Join(stateDir2, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_small", "out.bin")
	writeBytes(t, smallTaskFile, 2_048)

	svc2 := NewService(Dependencies{
		StateDirectory: stateDir2,
		MaxScanEntries: 100,
	})
	sum2, err := svc2.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("svc2 Summary: %v", err)
	}
	cats2 := make(map[string]StorageDirectoryStat, len(sum2.Categories))
	for _, cat := range sum2.Categories {
		cats2[cat.Key] = cat
	}
	if !cats2["context_views"].Truncated {
		t.Fatalf("expected context_views to hit its isolated cap, got %+v", cats2["context_views"])
	}
	if cats2["task_workspaces"].Truncated || cats2["task_workspaces"].Bytes != 2_048 {
		t.Fatalf("context_views starved task_workspaces: %+v", cats2["task_workspaces"])
	}
}

func TestSummaryTaskWorkspacesPerWorkitemBreakdownAndSymlinkSafety(t *testing.T) {
	stateDir := t.TempDir()
	outsideDir := t.TempDir()
	writeBytes(t, filepath.Join(outsideDir, "secret.bin"), 100_000)

	tasksBase := filepath.Join(stateDir, "task-workspaces", "tenants", "tenant_hash_1", "agents", "agent_hash_1", "rooms", "room_hash_1", "tasks")
	writeBytes(t, filepath.Join(tasksBase, "workitem_alpha", "report.bin"), 50_000)
	writeBytes(t, filepath.Join(tasksBase, "workitem_beta", "chart.bin"), 20_000)
	writeBytes(t, filepath.Join(tasksBase, "workitem_gamma", "notes.txt"), 10_000)
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideDir, filepath.Join(tasksBase, "workitem_symlink_escape")); err != nil {
			t.Fatal(err)
		}
	}

	svc := NewService(Dependencies{StateDirectory: stateDir})
	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}

	var twStat StorageDirectoryStat
	for _, cat := range summary.Categories {
		if cat.Key == "task_workspaces" {
			twStat = cat
			break
		}
	}
	if twStat.Bytes != 80_000 || twStat.ReclaimableBytes != 0 {
		t.Fatalf("task_workspaces stat = %+v, want bytes=80000 reclaimable=0", twStat)
	}

	found := make(map[string]ContextUsageItem)
	for _, item := range summary.Contexts {
		if item.ID == "tenants" || item.Label == "tenants" {
			t.Fatalf("task_workspaces collapsed into opaque 'tenants' entry: %+v", item)
		}
		if item.Category == "task_workspaces" {
			found[item.Label] = item
		}
	}
	for label, wantBytes := range map[string]int64{
		"workitem_alpha": 50_000,
		"workitem_beta":  20_000,
		"workitem_gamma": 10_000,
	} {
		item, ok := found[label]
		if !ok {
			t.Fatalf("missing per-task context entry for %s (got %+v)", label, summary.Contexts)
		}
		if item.Bytes != wantBytes || item.ReclaimableBytes != 0 || item.UpdatedAtMs <= 0 {
			t.Fatalf("task entry %s = %+v, want bytes=%d reclaimable=0 updated>0", label, item, wantBytes)
		}
		if !strings.HasSuffix(item.ID, "/tasks/"+label) {
			t.Fatalf("task entry %s ID=%q, expected relative task path suffix", label, item.ID)
		}
	}
	if _, escaped := found["workitem_symlink_escape"]; escaped {
		t.Fatalf("symlinked workitem escaped into Contexts: %+v", found["workitem_symlink_escape"])
	}
}

func TestSummaryAccountsForContextViewsSQLiteSidecars(t *testing.T) {
	stateDir := t.TempDir()
	writeBytes(t, filepath.Join(stateDir, "context-views", "ctx_001", "memo.txt"), 1_000)
	writeBytes(t, filepath.Join(stateDir, "context-views.sqlite"), 30_000)
	writeBytes(t, filepath.Join(stateDir, "context-views.sqlite-wal"), 12_000)
	writeBytes(t, filepath.Join(stateDir, "context-views.sqlite-shm"), 4_096)

	svc := NewService(Dependencies{StateDirectory: stateDir})
	summary, err := svc.Summary(context.Background(), true)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}

	var cvStat StorageDirectoryStat
	for _, cat := range summary.Categories {
		if cat.Key == "context_views" {
			cvStat = cat
			break
		}
	}
	const wantTotal = 1_000 + 30_000 + 12_000 + 4_096
	if cvStat.Bytes != wantTotal || cvStat.ReclaimableBytes != 0 || !cvStat.Exists {
		t.Fatalf("context_views stat = %+v, want bytes=%d reclaimable=0 exists=true", cvStat, wantTotal)
	}
	if summary.TotalBytes != wantTotal {
		t.Fatalf("summary.TotalBytes=%d want %d", summary.TotalBytes, wantTotal)
	}

	var foundDB *ContextUsageItem
	for i := range summary.Contexts {
		if summary.Contexts[i].ID == "context-views.sqlite" {
			foundDB = &summary.Contexts[i]
			break
		}
	}
	if foundDB == nil {
		t.Fatalf("expected context-views.sqlite entry in Contexts, got %+v", summary.Contexts)
	}
	if foundDB.Category != "context_views" || foundDB.Bytes != 46_096 || foundDB.ReclaimableBytes != 0 {
		t.Fatalf("context-views.sqlite entry = %+v, want category=context_views bytes=46096 reclaimable=0", *foundDB)
	}

	// Symlinked context-views.sqlite must never follow external files.
	if runtime.GOOS != "windows" {
		stateDir2 := t.TempDir()
		outside := filepath.Join(t.TempDir(), "external.sqlite")
		writeBytes(t, outside, 99_999)
		if err := os.Symlink(outside, filepath.Join(stateDir2, "context-views.sqlite")); err != nil {
			t.Fatal(err)
		}
		svc2 := NewService(Dependencies{StateDirectory: stateDir2})
		sum2, err := svc2.Summary(context.Background(), true)
		if err != nil {
			t.Fatalf("Summary symlink sqlite: %v", err)
		}
		if sum2.TotalBytes != 0 {
			t.Fatalf("symlinked context-views.sqlite leaked bytes: %d", sum2.TotalBytes)
		}
	}
}
