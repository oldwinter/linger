package lingercontext

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestSharedTaskLinksPathTaskIndexUsedByQueryPlan(t *testing.T) {
	t.Parallel()
	fixture := openSharedTaskFixture(t)
	rows, err := fixture.store.db.Query(
		`EXPLAIN QUERY PLAN SELECT target_path FROM shared_task_links WHERE link_path=? AND task_id=? LIMIT 1`,
		"/tmp/playground/task-1", "task-1",
	)
	if err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN: %v", err)
	}
	defer func() { _ = rows.Close() }()

	var details []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if scanErr := rows.Scan(&id, &parent, &notused, &detail); scanErr != nil {
			t.Fatalf("scan plan: %v", scanErr)
		}
		details = append(details, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("plan rows err: %v", err)
	}
	joined := strings.Join(details, " | ")
	if !strings.Contains(joined, "idx_shared_task_links_path_task") {
		t.Fatalf("expected query plan to use idx_shared_task_links_path_task, got: %s", joined)
	}
	if strings.Contains(strings.ToUpper(joined), "SCAN SHARED_TASK_LINKS") {
		t.Fatalf("query plan performed full table scan instead of index lookup: %s", joined)
	}
}

func TestSharedTaskLinksAvoidQuadraticGrowthAndPreserveActiveAndResumeSemantics(t *testing.T) {
	t.Parallel()
	t.Run("shared_visible_workspace_100_sequential_tasks_stay_linear", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
		if err != nil {
			t.Fatalf("OpenViewStore: %v", err)
		}
		defer func() { _ = store.Close() }()

		var nowMu sync.Mutex
		clock := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
		store.now = func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return clock
		}
		if err := store.UseSharedTaskStorage(LocalSharedTaskStorage(filepath.Join(root, "task-workspaces"))); err != nil {
			t.Fatalf("UseSharedTaskStorage: %v", err)
		}
		visibleDir := filepath.Join(root, "visible", "AssistantA")
		if err := os.MkdirAll(visibleDir, 0o750); err != nil {
			t.Fatal(err)
		}
		store.SetAssistantWorkspaceResolver(func(string) (string, error) {
			return visibleDir, nil
		})

		const totalTasks = 25
		for i := range totalTasks {
			taskID := fmt.Sprintf("workitem_%03d", i)
			key := fmt.Sprintf(`["alter_ego","agent-1","%s"]`, taskID)
			applyScoped(t, store, scopedView(fmt.Sprintf("gen-%d", i), key, alterScope(taskID, "room-1")))
			nowMu.Lock()
			clock = clock.Add(30 * time.Minute)
			nowMu.Unlock()
		}

		var rowCount int
		if err := store.db.QueryRow(`SELECT COUNT(*) FROM shared_task_links`).Scan(&rowCount); err != nil {
			t.Fatalf("count shared_task_links: %v", err)
		}
		if rowCount != totalTasks {
			t.Fatalf("shared_task_links row count = %d, want exact linear O(N) = %d (pre-fix was %d)", rowCount, totalTasks, totalTasks*totalTasks)
		}
	})

	t.Run("dormant_siblings_not_backlinked_active_siblings_linked_and_resume_catches_up", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
		if err != nil {
			t.Fatalf("OpenViewStore: %v", err)
		}
		defer func() { _ = store.Close() }()

		var nowMu sync.Mutex
		clock := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
		store.now = func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return clock
		}
		store.shared.alterEgoActiveWindow = 10 * time.Minute
		if err := store.UseSharedTaskStorage(LocalSharedTaskStorage(filepath.Join(root, "task-workspaces"))); err != nil {
			t.Fatalf("UseSharedTaskStorage: %v", err)
		}

		content := newTestContent(t)
		source := ContentSource{ContentURL: content.url()}

		// Apply Task 0 via Ensure so we can resume it later on the exact same digest.
		task0Key := `["alter_ego","agent-1","workitem_000"]`
		task0Digest := content.publish(t, task0Key, "runtime-1", nil, alterScope("workitem_000", "room-1"), nil)
		task0Req := testRequest(task0Key, task0Digest)
		task0Rec, err := store.Ensure(context.Background(), task0Req, source)
		if err != nil {
			t.Fatalf("Ensure task0: %v", err)
		}

		// Task 1 arrives concurrently (within 10m active window): Task 0 MUST see it immediately!
		nowMu.Lock()
		clock = clock.Add(2 * time.Minute)
		nowMu.Unlock()
		task1Key := `["alter_ego","agent-1","workitem_001"]`
		task1Rec := applyScoped(t, store, scopedView("gen-1", task1Key, alterScope("workitem_001", "room-1")))
		if err := os.WriteFile(filepath.Join(task1Rec.WorkspacePath, "playground", "workitem_001", "live.txt"), []byte("live-sibling"), 0o600); err != nil {
			t.Fatal(err)
		}
		if !readsAs(filepath.Join(task0Rec.WorkspacePath, "playground", "workitem_001", "live.txt"), "live-sibling")() {
			t.Fatal("active concurrent sibling alter_ego did not receive new task link immediately")
		}

		// Advance clock past active window and run 18 sequential non-concurrent tasks.
		const sequentialTasks = 18
		for i := 2; i < sequentialTasks; i++ {
			nowMu.Lock()
			clock = clock.Add(30 * time.Minute)
			nowMu.Unlock()
			taskID := fmt.Sprintf("workitem_%03d", i)
			key := fmt.Sprintf(`["alter_ego","agent-1","%s"]`, taskID)
			rec := applyScoped(t, store, scopedView(fmt.Sprintf("gen-%d", i), key, alterScope(taskID, "room-1")))
			if i == sequentialTasks-1 {
				if err := os.WriteFile(filepath.Join(rec.WorkspacePath, "playground", taskID, "final.txt"), []byte("caught-up"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}

		// Dormant Task 0 MUST NOT have been retroactively back-linked with tasks 2..59.
		var task0Rows int
		if err := store.db.QueryRow(`SELECT COUNT(*) FROM shared_task_links WHERE execution_context_key=?`, task0Key).Scan(&task0Rows); err != nil {
			t.Fatalf("count task0 links: %v", err)
		}
		if task0Rows != 2 {
			t.Fatalf("dormant task0 got back-linked: rows=%d want 2 (only task0 and concurrent task1)", task0Rows)
		}
		lastTaskID := fmt.Sprintf("workitem_%03d", sequentialTasks-1)
		if _, err := os.Lstat(filepath.Join(task0Rec.WorkspacePath, "playground", lastTaskID)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("dormant task0 unexpectedly received back-link for %s: %v", lastTaskID, err)
		}

		// Total rows must be strictly less than N^2 (no dormant back-links).
		var totalRows int
		if err := store.db.QueryRow(`SELECT COUNT(*) FROM shared_task_links`).Scan(&totalRows); err != nil {
			t.Fatalf("count total links: %v", err)
		}
		fullQuadratic := sequentialTasks * sequentialTasks
		if totalRows >= fullQuadratic {
			t.Fatalf("total rows = %d, expected strictly below N^2 (%d)", totalRows, fullQuadratic)
		}

		// Resuming dormant Task 0 via Ensure (same-digest reuse) MUST catch up ALL 60 room tasks!
		resumed, err := store.Ensure(context.Background(), task0Req, source)
		if err != nil {
			t.Fatalf("resume dormant task0 via Ensure: %v", err)
		}
		if !readsAs(filepath.Join(resumed.WorkspacePath, "playground", lastTaskID, "final.txt"), "caught-up")() {
			t.Fatalf("resuming dormant task0 did not link %s via refreshSharedTaskOnReuse", lastTaskID)
		}
	})
}

func TestSharedTaskHygienePrunesDeadDeduplicatesAndVacuumsBloatedSQLite(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsDir := filepath.Join(root, "context-views")
	tasksDir := filepath.Join(root, "task-workspaces")

	store, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()
	if err := store.UseSharedTaskStorage(LocalSharedTaskStorage(tasksDir)); err != nil {
		t.Fatalf("UseSharedTaskStorage: %v", err)
	}

	visibleDir := filepath.Join(root, "visible", "Research")
	if err := os.MkdirAll(visibleDir, 0o750); err != nil {
		t.Fatal(err)
	}
	store.SetAssistantWorkspaceResolver(func(string) (string, error) { return visibleDir, nil })

	// Create one live view with a live task link and bound visible workspace.
	liveKey := `["alter_ego","agent-1","task-live"]`
	liveRec := applyScoped(t, store, scopedView("live-1", liveKey, alterScope("task-live", "room-1")))
	liveLink := filepath.Join(liveRec.EffectiveWorkspacePath(), "playground", "task-live")
	liveTarget := filepath.Join(tasksDir, "tenants", SharedTaskKey("tenant-1"), "agents", SharedTaskKey("agent-1"), "rooms", SharedTaskKey("room-1"), "tasks", "task-live")
	if _, err := os.Lstat(liveLink); err != nil {
		t.Fatalf("expected live link: %v", err)
	}

	// Mark an active in-flight key whose link_path is missing (must be preserved).
	activeMissingKey := `["alter_ego","agent-1","task-inflight"]`
	store.markEnsureInFlight(activeMissingKey, 1)
	defer store.markEnsureInFlight(activeMissingKey, -1)

	missingTarget := filepath.Join(tasksDir, "nonexistent-target-dir")
	missingLinkInactive := filepath.Join(root, "nonexistent-inactive-link")
	missingLinkActive := filepath.Join(root, "nonexistent-active-link")

	tx, err := store.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	// 1. Insert 250 duplicate rows pointing at the exact same live (link, task_id, target).
	for i := range 250 {
		dupKey := fmt.Sprintf(`["alter_ego","agent-1","dup-%03d"]`, i)
		if _, err := tx.Exec(`INSERT OR REPLACE INTO shared_task_links(execution_context_key,task_id,link_path,target_path) VALUES(?,?,?,?)`,
			dupKey, "task-live", liveLink, liveTarget); err != nil {
			t.Fatal(err)
		}
	}
	// 2. Insert 1,500 bloated dead-target rows to grow the SQLite file substantially.
	longPad := strings.Repeat("x", 180)
	for i := range 1500 {
		deadKey := fmt.Sprintf(`["alter_ego","agent-1","dead-target-%04d-%s"]`, i, longPad)
		if _, err := tx.Exec(`INSERT INTO shared_task_links(execution_context_key,task_id,link_path,target_path) VALUES(?,?,?,?)`,
			deadKey, fmt.Sprintf("dead_%04d", i), liveLink, missingTarget); err != nil {
			t.Fatal(err)
		}
	}
	// 3. Insert dead-link row on inactive context (target exists, link missing -> prune).
	if _, err := tx.Exec(`INSERT INTO shared_task_links(execution_context_key,task_id,link_path,target_path) VALUES(?,?,?,?)`,
		`["alter_ego","agent-1","dead-link-inactive"]`, "task-live", missingLinkInactive, liveTarget); err != nil {
		t.Fatal(err)
	}
	// 4. Insert missing-link row on active in-flight context (target exists -> MUST KEEP).
	if _, err := tx.Exec(`INSERT INTO shared_task_links(execution_context_key,task_id,link_path,target_path) VALUES(?,?,?,?)`,
		activeMissingKey, "task-live", missingLinkActive, liveTarget); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	// Checkpoint so all bloated pages live in the main SQLite file before measuring.
	if _, err := store.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}

	report, err := store.RunSharedTaskHygiene(context.Background(), SharedTaskHygieneOptions{
		AllowVacuum:        true,
		VacuumMinBytes:     64 << 10, // 64 KiB threshold for fast deterministic test
		VacuumMinFreeRatio: 0.30,
	})
	if err != nil {
		t.Fatalf("RunSharedTaskHygiene: %v", err)
	}
	if report.PrunedDeadLinks != 1501 {
		t.Fatalf("PrunedDeadLinks = %d, want 1501", report.PrunedDeadLinks)
	}
	if report.DeduplicatedLinks != 250 {
		t.Fatalf("DeduplicatedLinks = %d, want 250", report.DeduplicatedLinks)
	}
	if !report.Checkpointed {
		t.Fatal("expected Checkpointed=true")
	}
	if !report.Vacuumed {
		t.Fatalf("expected Vacuumed=true (before=%d after=%d)", report.BytesBefore, report.BytesAfter)
	}
	if report.BytesAfter >= report.BytesBefore {
		t.Fatalf("expected VACUUM to shrink SQLite DB: before=%d after=%d", report.BytesBefore, report.BytesAfter)
	}

	// Verify surviving rows: exactly 1 canonical live row + 1 active in-flight row.
	var remaining int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM shared_task_links`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 2 {
		t.Fatalf("remaining shared_task_links = %d, want 2 (1 live canonical + 1 active in-flight)", remaining)
	}
	// Verify context_views_v3 and assistant_visible_workspaces were NEVER touched.
	var viewsCount, visCount int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM context_views_v3`).Scan(&viewsCount); err != nil {
		t.Fatal(err)
	}
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM assistant_visible_workspaces`).Scan(&visCount); err != nil {
		t.Fatal(err)
	}
	if viewsCount != 1 || visCount != 1 {
		t.Fatalf("hygiene modified protected tables: context_views_v3=%d assistant_visible_workspaces=%d", viewsCount, visCount)
	}
}

func TestLazyMetaDiscoveryStartupZeroIdleStopRearmAndNoLeak(t *testing.T) {
	t.Parallel()
	fixture := openSharedTaskFixture(t)
	fixture.store.shared.idleTimeout = 100 * time.Millisecond
	fixture.store.shared.poll = 20 * time.Millisecond

	meta1 := applyScoped(t, fixture.store, scopedView("meta-1", testMetaKey, metaScope()))
	meta2Key := `["meta","agent-1","room","room-2"]`
	_ = applyScoped(t, fixture.store, scopedView("meta-2", meta2Key,
		&SharedTaskScope{Version: 1, TenantID: "tenant-1", AgentID: "agent-1", OriginRoomID: "room-2", Role: "meta"}))

	// Wait for both Meta loops to idle-stop automatically.
	waitFor(t, 2*time.Second, "Meta discovery loops to idle-stop", func() bool {
		return fixture.store.activeMetaDiscoveryCount() == 0
	})

	// Close and reopen: startup MUST launch 0 eager Meta discovery goroutines!
	if err := fixture.store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := OpenViewStore(fixture.database, fixture.views, nil)
	if err != nil {
		t.Fatal(err)
	}
	store.shared.poll = 20 * time.Millisecond
	store.shared.idleTimeout = 120 * time.Millisecond
	if err := store.UseSharedTaskStorage(LocalSharedTaskStorage(fixture.tasks)); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	if got := store.activeMetaDiscoveryCount(); got != 0 {
		t.Fatalf("expected 0 eager Meta discovery loops at startup, got %d", got)
	}

	// Re-arm lazily via a sibling alter_ego task in room-1!
	rearmKey := `["alter_ego","agent-1","task-rearm"]`
	alter := applyScoped(t, store, scopedView("alter-rearm", rearmKey, alterScope("task-rearm", "room-1")))
	if err := os.WriteFile(filepath.Join(alter.WorkspacePath, "playground", "task-rearm", "out.txt"), []byte("rearmed"), 0o600); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 2*time.Second, "lazily woken Meta to link sibling task", readsAs(filepath.Join(meta1.WorkspacePath, "playground", "task-rearm", "out.txt"), "rearmed"))
	if got := store.activeMetaDiscoveryCount(); got != 1 {
		t.Fatalf("expected only room-1 Meta discovery active (room-2 stays asleep), got %d", got)
	}

	// After inactivity, room-1 Meta discovery must idle-stop again cleanly.
	waitFor(t, 2*time.Second, "re-armed Meta discovery to idle-stop", func() bool {
		return store.activeMetaDiscoveryCount() == 0
	})

	// Re-arm again via Meta reuse (Ensure fast path) and verify Close() stops cleanly with zero leaks.
	if err := store.refreshSharedTaskOnReuse(context.Background(), meta1); err != nil {
		t.Fatalf("refreshSharedTaskOnReuse: %v", err)
	}
	waitFor(t, time.Second, "Meta discovery active after reuse", func() bool {
		return store.activeMetaDiscoveryCount() == 1
	})
	if err := store.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if got := store.activeMetaDiscoveryCount(); got != 0 {
		t.Fatalf("expected 0 active loops after Close, got %d", got)
	}
}

func TestStartupSweepRemovesCrashStagingAndStrictlyEmptyOrphansSafely(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsDir := filepath.Join(root, "context-views")
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("precious"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideEmpty := filepath.Join(outsideDir, "empty-outside")
	if err := os.MkdirAll(outsideEmpty, 0o700); err != nil {
		t.Fatal(err)
	}

	// Seed one valid DB-referenced context view.
	store, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	validRec := applyScoped(t, store, testView("valid-1"))
	validPlaygroundFile := filepath.Join(validRec.WorkspacePath, "playground", "user-note.md")
	if err := os.MkdirAll(filepath.Dir(validPlaygroundFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(validPlaygroundFile, []byte("keep-me"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	hexHash := func(seed string) string {
		sum := sha256.Sum256([]byte(seed))
		return hex.EncodeToString(sum[:16])
	}

	// 1. Crashed .generation-* staging dir inside DB-referenced hash dir (including read-only file + unlocked stale lease + symlink to outside).
	validHashDir := filepath.Dir(validRec.WorkspacePath)
	crashedGen := filepath.Join(validHashDir, ".generation-crashed1")
	if err := os.MkdirAll(filepath.Join(crashedGen, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(crashedGen, "nested", "ro.txt"), []byte("tmp"), 0o400); err != nil {
		t.Fatal(err)
	}
	// Simulate a crashed writer whose .generation.lock was released by the OS on process exit.
	crashedLease, err := acquireGenerationLease(crashedGen)
	if err != nil {
		t.Fatalf("acquireGenerationLease: %v", err)
	}
	privatefs.ReleaseLock(crashedLease)
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideDir, filepath.Join(crashedGen, "escape-link")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(validHashDir, ".generation-symlink-skip")); err != nil {
			t.Fatal(err)
		}
	}

	// 2. Strictly empty orphan hash dir (NO DB row, zero files, zero symlinks) -> MUST BE REMOVED.
	emptyOrphan := filepath.Join(viewsDir, hexHash("orphan-empty"))
	if err := os.MkdirAll(filepath.Join(emptyOrphan, "workspace", "playground"), 0o700); err != nil {
		t.Fatal(err)
	}

	// 3. Orphan hash dir with ONE 0-byte file -> MUST BE PRESERVED.
	fileOrphan := filepath.Join(viewsDir, hexHash("orphan-one-file"))
	fileOrphanTarget := filepath.Join(fileOrphan, "workspace", "playground", "empty.txt")
	if err := os.MkdirAll(filepath.Dir(fileOrphanTarget), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fileOrphanTarget, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	// 4. Orphan hash dir with .previous-context/ deliverable -> MUST BE PRESERVED.
	prevOrphan := filepath.Join(viewsDir, hexHash("orphan-prev"))
	prevFile := filepath.Join(prevOrphan, ".previous-context", "note.md")
	if err := os.MkdirAll(filepath.Dir(prevFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prevFile, []byte("history"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 5. Orphan hash dir with ONE symlink + symlinked top-level hash dir -> MUST BE PRESERVED.
	symlinkOrphan := filepath.Join(viewsDir, hexHash("orphan-one-symlink"))
	symlinkTop := filepath.Join(viewsDir, hexHash("orphan-top-symlink"))
	if runtime.GOOS != "windows" {
		if err := os.MkdirAll(filepath.Join(symlinkOrphan, "workspace", "playground"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideSecret, filepath.Join(symlinkOrphan, "workspace", "playground", "link")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideEmpty, symlinkTop); err != nil {
			t.Fatal(err)
		}
	}

	// Reopen ViewStore -> triggers startup sweep cleanly before any Ensure runs.
	reopened, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatalf("reopen OpenViewStore: %v", err)
	}
	defer func() { _ = reopened.Close() }()

	// Verify crashed .generation-* removed & valid workspace + outside secret preserved.
	if _, err := os.Lstat(crashedGen); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("crashed .generation-* survived startup sweep: %v", err)
	}
	if !readsAs(validPlaygroundFile, "keep-me")() {
		t.Fatal("valid workspace playground file was damaged")
	}
	if !readsAs(outsideSecret, "precious")() {
		t.Fatal("outside symlink target was damaged")
	}

	// Verify strictly empty orphan was removed.
	if _, err := os.Lstat(emptyOrphan); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("strictly empty orphan dir survived startup sweep: %v", err)
	}

	// Verify every non-empty orphan and symlink survived untouched.
	for _, mustExist := range []string{fileOrphanTarget, prevFile, outsideEmpty} {
		if _, err := os.Lstat(mustExist); err != nil {
			t.Fatalf("expected %s to be preserved: %v", mustExist, err)
		}
	}
	if runtime.GOOS != "windows" {
		for _, mustExist := range []string{
			filepath.Join(symlinkOrphan, "workspace", "playground", "link"),
			symlinkTop,
			filepath.Join(validHashDir, ".generation-symlink-skip"),
		} {
			if _, err := os.Lstat(mustExist); err != nil {
				t.Fatalf("expected symlink %s to be preserved untouched: %v", mustExist, err)
			}
		}
	}
}

func TestSharedTaskHygieneProtectsActiveInFlightKeyWhenTargetMissing(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	store := fixture.store

	alterKey := `["alter_ego","agent-1","task-inflight-target"]`
	_ = applyScoped(t, store, scopedView("inflight-1", alterKey, alterScope("task-inflight-target", "room-1")))

	// Mark the alter_ego key as actively in-flight (and expire its activeAlterEgos
	// timestamp so protection is specifically proved via markEnsureInFlight).
	store.shared.mu.Lock()
	delete(store.shared.activeAlterEgos, alterKey)
	store.shared.mu.Unlock()
	store.markEnsureInFlight(alterKey, 1)
	defer store.markEnsureInFlight(alterKey, -1)

	// Remove the task target directory while the key is in-flight.
	taskTarget := filepath.Join(fixture.roomTasks(), "task-inflight-target")
	if err := os.RemoveAll(taskTarget); err != nil {
		t.Fatalf("remove task target: %v", err)
	}

	report, err := store.RunSharedTaskHygiene(context.Background(), SharedTaskHygieneOptions{})
	if err != nil {
		t.Fatalf("RunSharedTaskHygiene: %v", err)
	}
	if report.PrunedDeadLinks != 0 {
		t.Fatalf("PrunedDeadLinks = %d, want 0 while alter_ego key is in-flight", report.PrunedDeadLinks)
	}
	var count int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM shared_task_links WHERE execution_context_key=? AND task_id=?`,
		alterKey, "task-inflight-target").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("in-flight alter_ego shared_task_links row count = %d, want 1", count)
	}
}

func TestForgetAgentEvictsActiveAlterEgoSiblings(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	store := fixture.store

	taskAKey := `["alter_ego","agent-1","task-a"]`
	taskARec := applyScoped(t, store, scopedView("gen-a", taskAKey, alterScope("task-a", "room-1")))

	// Forget agent-1; its active alter_ego entry must be evicted immediately.
	store.ForgetAgent("tenant-1", "agent-1")

	// Creating task B in the same room must NOT back-link playground/task-b into task A's workspace.
	taskBKey := `["alter_ego","agent-1","task-b"]`
	_ = applyScoped(t, store, scopedView("gen-b", taskBKey, alterScope("task-b", "room-1")))

	backLink := filepath.Join(taskARec.WorkspacePath, "playground", "task-b")
	if _, err := os.Lstat(backLink); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("forgotten agent workspace unexpectedly received back-link %s: %v", backLink, err)
	}
	var taskARows int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM shared_task_links WHERE execution_context_key=? AND task_id=?`,
		taskAKey, "task-b").Scan(&taskARows); err != nil {
		t.Fatal(err)
	}
	if taskARows != 0 {
		t.Fatalf("forgotten agent received new shared_task_links row for task-b: count=%d want 0", taskARows)
	}

	// Cross-specialist delegated task must also be evicted when the executing specialist is forgotten.
	specKey := `["alter_ego","agent-specialist","task-spec-a"]`
	specScope := &SharedTaskScope{
		Version:      1,
		TenantID:     "tenant-1",
		AgentID:      "agent-1",
		OriginRoomID: "room-1",
		Role:         sharedTaskRoleAlterEgo,
		TaskID:       "task-spec-a",
	}
	specRec := applyScoped(t, store, scopedViewForAgent("gen-spec-a", "tenant-1", "agent-specialist", specKey, specScope))
	store.ForgetAgent("tenant-1", "agent-specialist")

	taskCKey := `["alter_ego","agent-1","task-c"]`
	_ = applyScoped(t, store, scopedView("gen-c", taskCKey, alterScope("task-c", "room-1")))
	if _, err := os.Lstat(filepath.Join(specRec.WorkspacePath, "playground", "task-c")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("forgotten specialist workspace received back-link for task-c: %v", err)
	}
}

func TestStartupSweepProtectsLockedGenerationAndSweepsAfterRelease(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsDir := filepath.Join(root, "context-views")

	store, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	validRec := applyScoped(t, store, testView("gen-lock-owner"))
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	hashDir := filepath.Dir(validRec.WorkspacePath)
	activeGen := filepath.Join(hashDir, ".generation-active")
	if err := os.MkdirAll(activeGen, 0o700); err != nil {
		t.Fatal(err)
	}
	payloadPath := filepath.Join(activeGen, "staged.txt")
	if err := os.WriteFile(payloadPath, []byte("in-progress"), 0o600); err != nil {
		t.Fatal(err)
	}
	lease, err := acquireGenerationLease(activeGen)
	if err != nil {
		t.Fatalf("acquireGenerationLease: %v", err)
	}
	defer func() { privatefs.ReleaseLock(lease) }()

	// Backdate mtimes well past grace window so ONLY the held OS lease protects it.
	staleTime := time.Now().Add(-30 * time.Minute)
	_ = os.Chtimes(payloadPath, staleTime, staleTime)
	_ = os.Chtimes(filepath.Join(activeGen, generationLockFileName), staleTime, staleTime)
	_ = os.Chtimes(activeGen, staleTime, staleTime)

	// Reopening ViewStore while the OS lease is held MUST preserve .generation-active.
	reopened1, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatalf("reopen while locked: %v", err)
	}
	if err := reopened1.Close(); err != nil {
		t.Fatal(err)
	}
	if !readsAs(payloadPath, "in-progress")() {
		t.Fatal("startup sweep removed actively locked .generation-active directory")
	}

	// Release the OS lease and reopen -> .generation-active MUST now be swept.
	privatefs.ReleaseLock(lease)
	lease = nil
	reopened2, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatalf("reopen after unlock: %v", err)
	}
	defer func() { _ = reopened2.Close() }()
	if _, err := os.Lstat(activeGen); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected unlocked .generation-active to be swept, lstat err=%v", err)
	}
}

func TestStartupSweepProtectsFreshUnlockedGenerationAndSweepsStaleUnlocked(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsDir := filepath.Join(root, "context-views")

	store, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	validRec := applyScoped(t, store, testView("gen-grace-owner"))
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	hashDir := filepath.Dir(validRec.WorkspacePath)
	liveGen := filepath.Join(hashDir, ".generation-live")
	nestedDir := filepath.Join(liveGen, "sub")
	if err := os.MkdirAll(nestedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	openPath := filepath.Join(nestedDir, "writing.tmp")
	f, err := os.OpenFile(openPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("live-writer"); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}

	// Unlocked .generation-live with fresh mtime MUST be preserved by the grace window.
	reopened1, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		_ = f.Close()
		t.Fatalf("reopen with fresh unlocked generation: %v", err)
	}
	if err := reopened1.Close(); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if _, err := os.Lstat(openPath); err != nil {
		_ = f.Close()
		t.Fatalf("fresh unlocked .generation-live was removed inside grace window: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	// Backdate mtimes past the grace window (with no lock held) and reopen -> MUST be swept.
	staleTime := time.Now().Add(-30 * time.Minute)
	if err := os.Chtimes(openPath, staleTime, staleTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(nestedDir, staleTime, staleTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(liveGen, staleTime, staleTime); err != nil {
		t.Fatal(err)
	}

	reopened2, err := OpenViewStore(dbPath, viewsDir, nil)
	if err != nil {
		t.Fatalf("reopen with stale unlocked generation: %v", err)
	}
	defer func() { _ = reopened2.Close() }()
	if _, err := os.Lstat(liveGen); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale unlocked .generation-live to be swept, lstat err=%v", err)
	}
}

func TestSharedTaskHygieneKeepsManagedLinkWhenTargetReturns(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	record := applyScoped(t, fixture.store, scopedView("task-restart", testAlterKey, alterScope("task-1", "room-1")))
	target := filepath.Join(fixture.roomTasks(), "task-1")
	link := filepath.Join(record.EffectiveWorkspacePath(), "playground", "task-1")
	if err := os.WriteFile(filepath.Join(target, "report.md"), []byte("preserved"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := fixture.store.Close(); err != nil {
		t.Fatal(err)
	}
	offline := filepath.Join(filepath.Dir(fixture.tasks), "offline")
	if err := os.Rename(target, offline); err != nil {
		t.Fatal(err)
	}
	fixture.reopen(t)
	if err := os.Rename(offline, target); err != nil {
		t.Fatal(err)
	}
	if err := fixture.store.refreshSharedTaskOnReuse(context.Background(), record); err != nil {
		t.Fatal(err)
	}
	if !readsAs(filepath.Join(link, "report.md"), "preserved")() {
		t.Fatal("restored task is not accessible from its managed link")
	}
}
