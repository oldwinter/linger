package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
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

func TestSummarySymlinkSafeAndDoesNotEscapeRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	stateDir := t.TempDir()
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "secret-data.bin")
	writeBytes(t, outsideSecret, 100_000)

	// Place a real file inside computer-tools/catalog and a symlink to outsideDir.
	catalogDir := filepath.Join(stateDir, "computer-tools", "catalog")
	writeBytes(t, filepath.Join(catalogDir, "index.json"), 1_024)
	if err := os.Symlink(outsideDir, filepath.Join(catalogDir, "escape-link")); err != nil {
		t.Fatalf("symlink dir: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(catalogDir, "escape-file")); err != nil {
		t.Fatalf("symlink file: %v", err)
	}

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

func TestCleanupProtectsActiveRuntimeLockAndOperationTempAndProtectedFiles(t *testing.T) {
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

	// 3. Worktrees + protected files: dirty/non-empty worktree must be skipped; empty worktree removed;
	// context-views.sqlite and .teamhub must remain untouched.
	dirtyWorktree := filepath.Join(stateDir, "worktrees", "wt-user-edits")
	writeBytes(t, filepath.Join(dirtyWorktree, "draft.go"), 2_000)
	emptyWorktree := filepath.Join(stateDir, "worktrees", "wt-empty-leftover")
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
	if res.BeforeBytes-res.AfterBytes != 11_000 {
		t.Fatalf("before-after delta=%d want 11000", res.BeforeBytes-res.AfterBytes)
	}
	if res.CleanedItems < 3 {
		t.Fatalf("CleanedItems=%d want >= 3 (idle home, stale op tmp, empty worktree)", res.CleanedItems)
	}
	if res.SkippedActiveItems < 3 {
		t.Fatalf("SkippedActiveItems=%d want >= 3 (active home, active op tmp, dirty worktree)", res.SkippedActiveItems)
	}

	// Verify active and protected files survived intact.
	for _, mustExist := range []string{
		filepath.Join(activeHome, "session.bin"),
		filepath.Join(activeOpTmp.Path, "inflight.dat"),
		filepath.Join(dirtyWorktree, "draft.go"),
		sqlitePath,
		credPath,
		modelPath,
	} {
		if _, err := os.Stat(mustExist); err != nil {
			t.Fatalf("expected protected/active path %s to survive: %v", mustExist, err)
		}
	}
	// Verify idle/stale/empty targets were actually removed.
	for _, mustBeGone := range []string{idleHome, staleOpTmpDir, emptyWorktree} {
		if _, err := os.Stat(mustBeGone); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed, stat err=%v", mustBeGone, err)
		}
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
	writeBytes(t, filepath.Join(stateDir, "computer-tools", "catalog", "cache.bin"), 4_096)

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
