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
		Categories: []CleanupCategory{CategoryStaleWorktreesAndCaches},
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
			CategoryStaleWorktreesAndCaches,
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

// TestRemoveEmptyTreeAtomicNeverDeletesConcurrentFile proves P0-3:
// atomic rmdir-only removal never deletes a regular file created concurrently
// inside a directory that was empty moments before.
func TestRemoveEmptyTreeAtomicNeverDeletesConcurrentFile(t *testing.T) {
	base := t.TempDir()
	const iterations = 40
	for i := range iterations {
		dir := filepath.Join(base, fmt.Sprintf("cand_%02d", i))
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
			removed, skippedNonEmpty, _ = removeEmptyTreeAtomic(dir, defaultMaxScanDepth)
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
	emptyDir := filepath.Join(base, "genuinely-empty")
	if err := os.MkdirAll(filepath.Join(emptyDir, "a", "b"), 0o700); err != nil {
		t.Fatalf("mkdir emptyDir: %v", err)
	}
	removed, skipped, err := removeEmptyTreeAtomic(emptyDir, defaultMaxScanDepth)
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
		Categories: []CleanupCategory{CategoryStaleWorktreesAndCaches},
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
			// After the before-scan completes (call 1), simulate an external actor
			// deleting unrelatedFile before the after-scan runs!
			if scanCalls.Add(1) == 1 {
				go func() {
					time.Sleep(5 * time.Millisecond)
					_ = os.Remove(unrelatedFile)
				}()
			}
		},
	})

	// Delete unrelatedFile deterministically right before Cleanup's post-scan via BeforeRemove hook,
	// or by running a quick external delete hook triggered during scan #2.
	_ = os.Remove(unrelatedFile)
	writeBytes(t, unrelatedFile, 50_000)
	scanCalls.Store(0)
	svc = NewService(Dependencies{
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

	// Valid POST /v1/storage/cleanup
	cleanRec := httptest.NewRecorder()
	handler.ServeHTTP(cleanRec, httptest.NewRequest(http.MethodPost, "/v1/storage/cleanup", strings.NewReader(`{"categories":["stale_worktrees_and_caches"]}`)))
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
