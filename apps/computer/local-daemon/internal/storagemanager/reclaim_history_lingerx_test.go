package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func setTreeModTime(t *testing.T, root string, ts time.Time) {
	t.Helper()
	var dirs []string
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			dirs = append(dirs, p)
			return nil
		}
		return os.Chtimes(p, ts, ts)
	})
	if err != nil {
		t.Fatalf("setTreeModTime(%s): %v", root, err)
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := os.Chtimes(dirs[i], ts, ts); err != nil {
			t.Fatalf("chtimes dir %s: %v", dirs[i], err)
		}
	}
}

func runTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_AUTHOR_NAME=Linger Test",
		"GIT_AUTHOR_EMAIL=test@linger.local",
		"GIT_COMMITTER_NAME=Linger Test",
		"GIT_COMMITTER_EMAIL=test@linger.local",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func createSeededGitWorktrees(t *testing.T, parentDir string) (bareOrigin string, cloneDir func(name string) string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	bareOrigin = filepath.Join(t.TempDir(), "origin.git")
	if err := os.MkdirAll(bareOrigin, 0o700); err != nil {
		t.Fatalf("mkdir bareOrigin: %v", err)
	}
	runTestGit(t, bareOrigin, "init", "--bare", "-b", "main")

	seed := filepath.Join(t.TempDir(), "seed")
	if err := os.MkdirAll(seed, 0o700); err != nil {
		t.Fatalf("mkdir seed: %v", err)
	}
	runTestGit(t, seed, "init", "-b", "main")
	runTestGit(t, seed, "remote", "add", "origin", bareOrigin)
	if err := os.WriteFile(filepath.Join(seed, "README.md"), []byte("seed repo\n"), 0o600); err != nil {
		t.Fatalf("write seed README: %v", err)
	}
	runTestGit(t, seed, "add", "README.md")
	runTestGit(t, seed, "commit", "-m", "initial commit")
	runTestGit(t, seed, "push", "-u", "origin", "main")

	cloneDir = func(name string) string {
		dst := filepath.Join(parentDir, name)
		cmd := exec.Command("git", "clone", bareOrigin, dst)
		cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git clone to %s failed: %v\n%s", dst, err, string(out))
		}
		return dst
	}
	return bareOrigin, cloneDir
}

func TestHistoryReclaimGitWorktreeProtectionAndStaleCaches(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	taskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "agent-a", "rooms", "r1", "tasks", "workitem_mixed")
	emptyTaskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "agent-a", "rooms", "r1", "tasks", "workitem_empty")
	if err := os.MkdirAll(taskDir, 0o700); err != nil {
		t.Fatalf("mkdir taskDir: %v", err)
	}
	if err := os.MkdirAll(emptyTaskDir, 0o700); err != nil {
		t.Fatalf("mkdir emptyTaskDir: %v", err)
	}

	// Real deliverables that MUST NEVER be touched by stale-cache cleanup.
	reportPath := filepath.Join(taskDir, "report.md")
	patchPath := filepath.Join(taskDir, "fix.patch")
	if err := os.WriteFile(reportPath, []byte("# Important Deliverable\n"), 0o600); err != nil {
		t.Fatalf("write report: %v", err)
	}
	if err := os.WriteFile(patchPath, []byte("diff --git a/a b/a\n"), 0o600); err != nil {
		t.Fatalf("write patch: %v", err)
	}

	// Rebuildable dependency/build caches inside idle workitem_*.
	for _, cacheRel := range []string{"node_modules/pkg", ".venv/lib", "app/target/debug", "app/dist", "web/.next"} {
		dir := filepath.Join(taskDir, cacheRel)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir cache %s: %v", cacheRel, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "blob.bin"), bytes.Repeat([]byte("x"), 4096), 0o600); err != nil {
			t.Fatalf("write cache file: %v", err)
		}
	}

	// Adversarial symlinked node_modules pointing outside StateDirectory.
	outsideSecretDir := filepath.Join(t.TempDir(), "outside-secret")
	if err := os.MkdirAll(outsideSecretDir, 0o700); err != nil {
		t.Fatalf("mkdir outsideSecretDir: %v", err)
	}
	outsideSecretFile := filepath.Join(outsideSecretDir, "secret.txt")
	if err := os.WriteFile(outsideSecretFile, []byte("do not delete"), 0o600); err != nil {
		t.Fatalf("write outsideSecretFile: %v", err)
	}
	symlinkProjectDir := filepath.Join(taskDir, "sneaky")
	if err := os.MkdirAll(symlinkProjectDir, 0o700); err != nil {
		t.Fatalf("mkdir sneaky: %v", err)
	}
	if err := os.Symlink(outsideSecretDir, filepath.Join(symlinkProjectDir, "node_modules")); err != nil {
		t.Fatalf("symlink node_modules: %v", err)
	}

	// Real git worktree fixtures covering clean, dirty tracked, untracked, unpushed, detached-unique, and stashed.
	_, cloneDir := createSeededGitWorktrees(t, taskDir)

	cleanWT := cloneDir("wt_clean_pushed")
	cleanDetachedWT := cloneDir("wt_clean_detached")
	runTestGit(t, cleanDetachedWT, "checkout", "--detach", "HEAD")

	dirtyTrackedWT := cloneDir("wt_dirty_tracked")
	if err := os.WriteFile(filepath.Join(dirtyTrackedWT, "README.md"), []byte("modified locally\n"), 0o600); err != nil {
		t.Fatalf("dirty tracked write: %v", err)
	}

	dirtyUntrackedWT := cloneDir("wt_dirty_untracked")
	if err := os.WriteFile(filepath.Join(dirtyUntrackedWT, "new_notes.txt"), []byte("untracked\n"), 0o600); err != nil {
		t.Fatalf("dirty untracked write: %v", err)
	}

	unpushedWT := cloneDir("wt_unpushed")
	if err := os.WriteFile(filepath.Join(unpushedWT, "local.txt"), []byte("ahead commit\n"), 0o600); err != nil {
		t.Fatalf("unpushed write: %v", err)
	}
	runTestGit(t, unpushedWT, "add", "local.txt")
	runTestGit(t, unpushedWT, "commit", "-m", "local unpushed commit")

	detachedUniqueWT := cloneDir("wt_detached_unique")
	runTestGit(t, detachedUniqueWT, "checkout", "--detach", "HEAD")
	if err := os.WriteFile(filepath.Join(detachedUniqueWT, "orphan.txt"), []byte("unique detached commit\n"), 0o600); err != nil {
		t.Fatalf("detached unique write: %v", err)
	}
	runTestGit(t, detachedUniqueWT, "add", "orphan.txt")
	runTestGit(t, detachedUniqueWT, "commit", "-m", "detached unique commit")

	stashedWT := cloneDir("wt_stashed")
	if err := os.WriteFile(filepath.Join(stashedWT, "README.md"), []byte("stashed edit\n"), 0o600); err != nil {
		t.Fatalf("stashed write: %v", err)
	}
	runTestGit(t, stashedWT, "stash", "push", "-m", "wip")

	setTreeModTime(t, taskDir, oldTime)
	setTreeModTime(t, emptyTaskDir, oldTime)

	unlinkedTargets := make([]string, 0)
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		UnlinkSharedTaskTarget: func(_ context.Context, removedTargetPath string) (UnlinkedSharedTaskLinksResult, error) {
			unlinkedTargets = append(unlinkedTargets, removedTargetPath)
			return UnlinkedSharedTaskLinksResult{UnlinkedSymlinks: 1, PrunedRows: 1}, nil
		},
	})

	// Preview checks.
	preview, err := svc.PreviewHistoryReclaim(context.Background(), 14)
	if err != nil {
		t.Fatalf("PreviewHistoryReclaim: %v", err)
	}
	if preview.StaleCaches.EmptyDirCount != 1 {
		t.Fatalf("EmptyDirCount=%d want 1", preview.StaleCaches.EmptyDirCount)
	}
	if preview.StaleCaches.CleanWorktreeCount != 2 {
		t.Fatalf("CleanWorktreeCount=%d want 2", preview.StaleCaches.CleanWorktreeCount)
	}
	if preview.StaleCaches.SkippedDirtyWorktreeCount != 5 {
		t.Fatalf("SkippedDirtyWorktreeCount=%d want 5", preview.StaleCaches.SkippedDirtyWorktreeCount)
	}
	if preview.StaleCaches.CacheDirCount != 5 {
		t.Fatalf("CacheDirCount=%d want 5", preview.StaleCaches.CacheDirCount)
	}
	if preview.Policy.Enabled {
		t.Fatalf("auto-hygiene policy MUST be disabled by default")
	}

	// Execute task_workspaces_stale_caches.
	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesStaleCaches},
		IdleDays:   14,
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim: %v", err)
	}
	if res.SkippedDirtyWorktrees != 5 {
		t.Fatalf("SkippedDirtyWorktrees=%d want 5", res.SkippedDirtyWorktrees)
	}
	if res.FreedBytes <= 0 {
		t.Fatalf("expected positive FreedBytes, got %d", res.FreedBytes)
	}
	if res.UnlinkedSymlinks != 1 || res.PrunedLinkRows != 1 || len(unlinkedTargets) != 1 {
		t.Fatalf("expected empty workitem symlink hygiene to run: res=%+v targets=%v", res, unlinkedTargets)
	}

	// Empty task dir, clean worktrees, and real cache dirs must be gone.
	for _, shouldBeRemoved := range []string{
		emptyTaskDir,
		cleanWT,
		cleanDetachedWT,
		filepath.Join(taskDir, "node_modules"),
		filepath.Join(taskDir, ".venv"),
		filepath.Join(taskDir, "app", "target"),
		filepath.Join(taskDir, "app", "dist"),
		filepath.Join(taskDir, "web", ".next"),
	} {
		if _, err := os.Lstat(shouldBeRemoved); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed, stat err=%v", shouldBeRemoved, err)
		}
	}

	// Deliverables, dirty/unpushed/detached-unique/stashed worktrees, and outside symlink target MUST survive.
	for _, mustSurvive := range []string{
		reportPath,
		patchPath,
		dirtyTrackedWT,
		dirtyUntrackedWT,
		unpushedWT,
		detachedUniqueWT,
		stashedWT,
		outsideSecretFile,
	} {
		if _, err := os.Lstat(mustSurvive); err != nil {
			t.Fatalf("expected %s to remain intact, err=%v", mustSurvive, err)
		}
	}

	// Attempting to archive/trash workitem_mixed while dirty worktrees remain MUST be blocked.
	mixedRelID := "tenants/t1/agents/agent-a/rooms/r1/tasks/workitem_mixed"
	archRes, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories:      []CleanupCategory{CategoryTaskWorkspacesArchived},
		IdleDays:        14,
		Mode:            HistoryReclaimModeTrash,
		SelectedItemIDs: []string{mixedRelID},
	})
	if err != nil {
		t.Fatalf("archived execute on dirty task: %v", err)
	}
	if archRes.TrashedItems != 0 || archRes.SkippedDirtyWorktrees == 0 {
		t.Fatalf("dirty worktree task must be skipped during archive reclaim: %+v", archRes)
	}
	if _, err := os.Lstat(taskDir); err != nil {
		t.Fatalf("dirty taskDir must remain intact: %v", err)
	}
}

func TestHistoryReclaimArchivedTasksTrashCollisionsActiveAndPermanentGuard(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	mkTask := func(agent, room, name string, ts time.Time) string {
		dir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", agent, "rooms", room, "tasks", name)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "deliverable.md"), bytes.Repeat([]byte("a"), 2048), 0o600); err != nil {
			t.Fatalf("write deliverable: %v", err)
		}
		setTreeModTime(t, dir, ts)
		return dir
	}

	taskA := mkTask("agent-a", "r1", "workitem_dup", oldTime)
	taskB := mkTask("agent-b", "r2", "workitem_dup", oldTime)
	taskActiveOp := mkTask("agent-active", "r1", "workitem_active", oldTime)
	taskLocked := mkTask("agent-c", "r1", "workitem_locked", oldTime)
	taskGrace := mkTask("agent-d", "r1", "workitem_grace", now.Add(-3*time.Minute))
	taskPerm := mkTask("agent-e", "r1", "workitem_perm", oldTime)

	// Hold an active OS lock on taskLocked.
	lockFile, acquired, err := privatefs.AcquireLock(filepath.Join(taskLocked, lockFileRuntime))
	if err != nil || !acquired {
		t.Fatalf("AcquireLock: acquired=%v err=%v", acquired, err)
	}
	defer privatefs.ReleaseLock(lockFile)
	setTreeModTime(t, taskLocked, oldTime)

	unlinkedCount := 0
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		ActiveOperations: func() []ActiveOperation {
			return []ActiveOperation{{
				OperationID: "op-1",
				AgentID:     "agent-active",
			}}
		},
		UnlinkSharedTaskTarget: func(_ context.Context, _ string) (UnlinkedSharedTaskLinksResult, error) {
			unlinkedCount++
			return UnlinkedSharedTaskLinksResult{UnlinkedSymlinks: 1, PrunedRows: 1}, nil
		},
	})

	// Permanent mode without confirm_permanent=true MUST be rejected.
	if _, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories:       []CleanupCategory{CategoryTaskWorkspacesArchived},
		IdleDays:         14,
		Mode:             HistoryReclaimModePermanent,
		ConfirmPermanent: false,
		SelectedItemIDs:  []string{"tenants/t1/agents/agent-e/rooms/r1/tasks/workitem_perm"},
	}); err == nil {
		t.Fatalf("expected permanent mode without confirm_permanent=true to fail")
	}

	// Trash mode on two same-basename tasks + active/locked/grace tasks.
	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesArchived},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
		SelectedItemIDs: []string{
			"tenants/t1/agents/agent-a/rooms/r1/tasks/workitem_dup",
			"tenants/t1/agents/agent-b/rooms/r2/tasks/workitem_dup",
			"tenants/t1/agents/agent-active/rooms/r1/tasks/workitem_active",
			"tenants/t1/agents/agent-c/rooms/r1/tasks/workitem_locked",
			"tenants/t1/agents/agent-d/rooms/r1/tasks/workitem_grace",
		},
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim trash: %v", err)
	}
	if res.TrashedItems+res.QuarantinedItems != 2 {
		t.Fatalf("expected 2 trashed/quarantined items, got %+v", res)
	}
	if res.SkippedActiveItems != 3 {
		t.Fatalf("expected 3 skipped active/locked/grace items, got %+v", res)
	}
	if unlinkedCount != 2 {
		t.Fatalf("expected 2 symlink unlinks, got %d", unlinkedCount)
	}

	// Both same-basename items must exist safely inside Trash (or quarantine on Windows) without collision overwrite.
	if _, err := os.Lstat(taskA); !os.IsNotExist(err) {
		t.Fatalf("taskA should have been moved to Trash")
	}
	if _, err := os.Lstat(taskB); !os.IsNotExist(err) {
		t.Fatalf("taskB should have been moved to Trash")
	}
	if runtime.GOOS == "darwin" {
		trashEntries, err := os.ReadDir(filepath.Join(homeDir, ".Trash"))
		if err != nil {
			t.Fatalf("ReadDir .Trash: %v", err)
		}
		if len(trashEntries) != 2 {
			t.Fatalf("expected 2 non-colliding entries in .Trash, got %d", len(trashEntries))
		}
	}

	// Active, locked, and grace-window tasks MUST stay intact.
	for _, keep := range []string{taskActiveOp, taskLocked, taskGrace} {
		if _, err := os.Lstat(keep); err != nil {
			t.Fatalf("protected task %s must survive: %v", keep, err)
		}
	}

	// Explicit permanent delete with confirm_permanent=true succeeds.
	permRes, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories:       []CleanupCategory{CategoryTaskWorkspacesArchived},
		IdleDays:         14,
		Mode:             HistoryReclaimModePermanent,
		ConfirmPermanent: true,
		SelectedItemIDs:  []string{"tenants/t1/agents/agent-e/rooms/r1/tasks/workitem_perm"},
	})
	if err != nil {
		t.Fatalf("permanent execute: %v", err)
	}
	if permRes.CleanedItems != 1 || permRes.FreedBytes < 2048 {
		t.Fatalf("unexpected permanent result: %+v", permRes)
	}
	if _, err := os.Lstat(taskPerm); !os.IsNotExist(err) {
		t.Fatalf("taskPerm should have been permanently deleted")
	}
}

func TestHistoryReclaimContextViewsProjectionsLegacyAndProtectedArtifacts(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-25 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	// Persist assistant-workspaces.json marking agent-migrated as LastMigratedAtMs > 0.
	stateDataDir := filepath.Join(stateDir, assistantWorkspacesStateFile)
	persisted := persistedAssistantWorkspaces{
		Version: 1,
		Assistants: map[string]persistedAssistantEntry{
			"agent-migrated": {
				FolderName:       "Migrated",
				LastMigratedAtMs: now.Add(-48 * time.Hour).UnixMilli(),
			},
		},
	}
	encoded, _ := json.Marshal(persisted)
	if err := privatefs.WriteFile(stateDataDir, encoded, false); err != nil {
		t.Fatalf("write assistant state: %v", err)
	}

	// Helper to build a context-view directory with read-only projections (0500), agent caches, playground, .previous-context, and orphaned-projection.
	mkContextView := func(hash string) string {
		viewDir := filepath.Join(stateDir, "context-views", hash)
		ws := filepath.Join(viewDir, "workspace")
		for _, sub := range []string{
			filepath.Join(ws, ".agents", "skills"),
			filepath.Join(ws, "memory"),
			filepath.Join(ws, "agent", ".venv"),
			filepath.Join(ws, "agent", "node_modules"),
			filepath.Join(ws, "playground", "deliverables"),
			filepath.Join(ws, "playground", ".previous-context"),
			filepath.Join(viewDir, "orphaned-projection-123"),
		} {
			if err := os.MkdirAll(sub, 0o700); err != nil {
				t.Fatalf("mkdir %s: %v", sub, err)
			}
		}
		_ = os.WriteFile(filepath.Join(ws, ".agents", "skills", "s.md"), bytes.Repeat([]byte("s"), 1024), 0o400)
		_ = os.WriteFile(filepath.Join(ws, "memory", "m.md"), bytes.Repeat([]byte("m"), 1024), 0o400)
		_ = os.WriteFile(filepath.Join(ws, "agent", ".venv", "py.bin"), bytes.Repeat([]byte("v"), 2048), 0o600)
		_ = os.WriteFile(filepath.Join(ws, "agent", "node_modules", "js.bin"), bytes.Repeat([]byte("n"), 2048), 0o600)
		_ = os.WriteFile(filepath.Join(ws, "playground", "deliverables", "output.md"), bytes.Repeat([]byte("o"), 3072), 0o600)
		_ = os.WriteFile(filepath.Join(ws, "playground", ".previous-context", "old.md"), bytes.Repeat([]byte("p"), 512), 0o600)
		_ = os.WriteFile(filepath.Join(viewDir, "orphaned-projection-123", "orphan.md"), bytes.Repeat([]byte("r"), 512), 0o600)
		setTreeModTime(t, viewDir, oldTime)
		// Simulate read-only published projections.
		_ = os.Chmod(filepath.Join(ws, ".agents", "skills"), 0o500)
		_ = os.Chmod(filepath.Join(ws, "memory"), 0o500)
		return viewDir
	}

	viewMigrated := mkContextView("hash_migrated_001")
	viewUnmigrated := mkContextView("hash_unmigrated_002")
	t.Cleanup(func() {
		for _, root := range []string{viewMigrated, viewUnmigrated} {
			_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
				if err == nil && d.IsDir() {
					_ = os.Chmod(p, 0o700)
				}
				return nil
			})
		}
	})

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{
					ExecutionContextKey:  "ctx-mig",
					AgentID:              "agent-migrated",
					WorkspacePath:        filepath.Join(viewMigrated, "workspace"),
					VisibleWorkspacePath: "",
				},
				{
					ExecutionContextKey:  "ctx-unmig",
					AgentID:              "agent-unmigrated",
					WorkspacePath:        filepath.Join(viewUnmigrated, "workspace"),
					VisibleWorkspacePath: "",
				},
			}, nil
		},
	})

	preview, err := svc.PreviewHistoryReclaim(context.Background(), 14)
	if err != nil {
		t.Fatalf("PreviewHistoryReclaim: %v", err)
	}
	if preview.ContextViews.ProjectionCacheBytes < 2*(1024+1024+2048+2048) {
		t.Fatalf("unexpected ProjectionCacheBytes: %+v", preview.ContextViews)
	}
	if preview.ContextViews.MigratedLegacyBytes < 3072 || preview.ContextViews.UnmigratedLegacyBytes < 3072 {
		t.Fatalf("expected both migrated and unmigrated legacy bytes: %+v", preview.ContextViews)
	}

	// Batch/selected reclaim:
	// - cv_cache:hash_migrated_001 -> allowed
	// - cv_legacy:hash_migrated_001 -> allowed (LastMigratedAtMs > 0), MUST preserve .previous-context & orphaned-projection-*
	// - cv_legacy:hash_unmigrated_002 -> MUST be skipped in SelectedItemIDs (requires ExplicitItemIDs!)
	// - cv_explicit:hash_migrated_001/playground/.previous-context -> MUST be skipped if only in SelectedItemIDs!
	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryContextViewsReclaimable},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
		SelectedItemIDs: []string{
			"cv_cache:hash_migrated_001",
			"cv_legacy:hash_migrated_001",
			"cv_legacy:hash_unmigrated_002",
			"cv_explicit:hash_migrated_001/playground/.previous-context",
			"cv_explicit:hash_migrated_001/orphaned-projection-123",
		},
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim context views: %v", err)
	}
	if res.TrashedItems+res.QuarantinedItems < 2 {
		t.Fatalf("expected projection cache + migrated legacy playground reclaimed, got %+v", res)
	}

	// Verify read-only projections and migrated deliverables were moved out.
	for _, gone := range []string{
		filepath.Join(viewMigrated, "workspace", ".agents", "skills"),
		filepath.Join(viewMigrated, "workspace", "memory"),
		filepath.Join(viewMigrated, "workspace", "agent", ".venv"),
		filepath.Join(viewMigrated, "workspace", "agent", "node_modules"),
		filepath.Join(viewMigrated, "workspace", "playground", "deliverables"),
	} {
		if _, err := os.Lstat(gone); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be reclaimed, err=%v", gone, err)
		}
	}

	// Verify .previous-context, orphaned-projection-*, and unmigrated playground SURVIVED!
	for _, mustStay := range []string{
		filepath.Join(viewMigrated, "workspace", "playground", ".previous-context", "old.md"),
		filepath.Join(viewMigrated, "orphaned-projection-123", "orphan.md"),
		filepath.Join(viewUnmigrated, "workspace", "playground", "deliverables", "output.md"),
	} {
		if _, err := os.Lstat(mustStay); err != nil {
			t.Fatalf("protected legacy item %s must survive batch reclaim: %v", mustStay, err)
		}
	}

	// Now explicitly select unmigrated legacy playground + .previous-context via ExplicitItemIDs.
	expRes, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryContextViewsReclaimable},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
		ExplicitItemIDs: []string{
			"cv_legacy:hash_unmigrated_002",
			"cv_explicit:hash_migrated_001/playground/.previous-context",
			"cv_explicit:hash_migrated_001/orphaned-projection-123",
		},
	})
	if err != nil {
		t.Fatalf("explicit context view reclaim: %v", err)
	}
	if expRes.TrashedItems+expRes.QuarantinedItems != 3 {
		t.Fatalf("expected 3 explicit items moved to Trash/quarantine, got %+v", expRes)
	}
}

func TestHistoryReclaimOptInPolicyDefaultOffAndHTTPHandlers(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	taskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_auto")
	cacheDir := filepath.Join(taskDir, "node_modules")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatalf("mkdir cacheDir: %v", err)
	}
	deliverable := filepath.Join(taskDir, "final_report.md")
	_ = os.WriteFile(deliverable, []byte("keep deliverable"), 0o600)
	_ = os.WriteFile(filepath.Join(cacheDir, "dep.js"), bytes.Repeat([]byte("d"), 4096), 0o600)
	setTreeModTime(t, taskDir, oldTime)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
	})

	// 1. Default policy MUST be OFF, and auto-hygiene pass must do nothing.
	summary, err := svc.RunHistoryReclaimAutoHygienePass(context.Background())
	if err != nil || summary != nil {
		t.Fatalf("auto hygiene when disabled = (%+v, %v), want (nil, nil)", summary, err)
	}
	if _, err := os.Lstat(cacheDir); err != nil {
		t.Fatalf("cacheDir must remain untouched while policy is disabled: %v", err)
	}

	// 2. HTTP endpoints: GET policy -> PUT policy enabled -> GET preview -> POST execute validation.
	handler := svc.HTTPHandler()

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/storage/history-reclaim/policy", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET policy status=%d body=%s", rec.Code, rec.Body.String())
	}
	var gotPolicy HistoryReclaimPolicy
	if err := json.Unmarshal(rec.Body.Bytes(), &gotPolicy); err != nil || gotPolicy.Enabled || gotPolicy.IdleDays != 14 {
		t.Fatalf("unexpected default policy: %+v err=%v", gotPolicy, err)
	}

	// Reject invalid idle_days.
	recBad := httptest.NewRecorder()
	handler.ServeHTTP(recBad, httptest.NewRequest(http.MethodPut, "/v1/storage/history-reclaim/policy", strings.NewReader(`{"enabled":true,"idle_days":99}`)))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid idle_days, got %d", recBad.Code)
	}

	// Enable auto-hygiene via HTTP PUT.
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(http.MethodPut, "/v1/storage/history-reclaim/policy", strings.NewReader(`{"enabled":true,"idle_days":7}`)))
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT policy status=%d body=%s", recPut.Code, recPut.Body.String())
	}

	// Auto-hygiene pass now cleans ONLY stale caches and leaves deliverable intact!
	runSummary, err := svc.RunHistoryReclaimAutoHygienePass(context.Background())
	if err != nil || runSummary == nil {
		t.Fatalf("auto hygiene when enabled = (%+v, %v)", runSummary, err)
	}
	if runSummary.ReclaimedBytes < 4096 || runSummary.CleanedItems != 1 {
		t.Fatalf("unexpected auto hygiene summary: %+v", runSummary)
	}
	if _, err := os.Lstat(cacheDir); !os.IsNotExist(err) {
		t.Fatalf("expected node_modules cleaned by auto-hygiene")
	}
	if _, err := os.Lstat(deliverable); err != nil {
		t.Fatalf("deliverable MUST NEVER be deleted by auto-hygiene: %v", err)
	}

	// Verify LastAutoRun persisted in policy file.
	reloaded, err := svc.HistoryReclaimPolicy()
	if err != nil || reloaded.LastAutoRun == nil || reloaded.LastAutoRun.ReclaimedBytes < 4096 {
		t.Fatalf("expected persisted LastAutoRun, got %+v err=%v", reloaded, err)
	}

	// Soft quarantine fallback test (directly verifying collision-proof 7-day quarantine).
	qTarget := filepath.Join(stateDir, "quarantine-sample")
	_ = os.MkdirAll(qTarget, 0o700)
	_ = os.WriteFile(filepath.Join(qTarget, "a.txt"), []byte("saved"), 0o600)
	qDest, err := moveToSoftQuarantine(stateDir, qTarget, now)
	if err != nil {
		t.Fatalf("moveToSoftQuarantine: %v", err)
	}
	if _, err := os.Stat(filepath.Join(qDest, "a.txt")); err != nil {
		t.Fatalf("quarantined file missing at %s: %v", qDest, err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(qDest), quarantineManifestFileName)); err != nil {
		t.Fatalf("quarantine manifest missing: %v", err)
	}
}

func TestHistoryReclaimLiveResidentAndGenerationLockProtection(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	// 1. Context view with held .generation.lock inside .generation-staging.
	lockedViewDir := filepath.Join(stateDir, "context-views", "hash_gen_locked")
	if err := os.MkdirAll(filepath.Join(lockedViewDir, "workspace", "memory"), 0o700); err != nil {
		t.Fatalf("mkdir lockedViewDir: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(lockedViewDir, ".generation-staging"), 0o700); err != nil {
		t.Fatalf("mkdir staging: %v", err)
	}
	_ = os.WriteFile(filepath.Join(lockedViewDir, "workspace", "memory", "a.md"), bytes.Repeat([]byte("a"), 1024), 0o600)
	genLock, acquired, err := privatefs.AcquireLock(filepath.Join(lockedViewDir, ".generation-staging", lockFileGeneration))
	if err != nil || !acquired {
		t.Fatalf("AcquireLock genLock: acquired=%v err=%v", acquired, err)
	}
	defer privatefs.ReleaseLock(genLock)
	setTreeModTime(t, lockedViewDir, oldTime)

	// 2. Task owned by a non-parked live resident vs parked resident.
	nonParkedTask := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "agent-live", "rooms", "r1", "tasks", "workitem_live")
	parkedTask := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "agent-parked", "rooms", "r1", "tasks", "workitem_parked")
	for _, d := range []string{nonParkedTask, parkedTask} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
		_ = os.WriteFile(filepath.Join(d, "out.md"), []byte("done"), 0o600)
		setTreeModTime(t, d, oldTime)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		LiveResidents: func() []LiveResident {
			return []LiveResident{
				{Provider: "codex", AgentID: "agent-live", ContextKey: "ctx-live", Parked: false},
				{Provider: "codex", AgentID: "agent-parked", ContextKey: "ctx-parked", Parked: true},
			}
		},
	})

	preview, err := svc.PreviewHistoryReclaim(context.Background(), 14)
	if err != nil {
		t.Fatalf("PreviewHistoryReclaim: %v", err)
	}
	if preview.ContextViews.ProtectedCount != 1 {
		t.Fatalf("expected generation-locked view protected, got %+v", preview.ContextViews)
	}
	if preview.ArchivedTasks.ProtectedCount != 1 || preview.ArchivedTasks.EligibleCount != 1 {
		t.Fatalf("expected non-parked protected & parked eligible, got %+v", preview.ArchivedTasks)
	}

	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryContextViewsReclaimable, CategoryTaskWorkspacesArchived},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
		SelectedItemIDs: []string{
			"cv_cache:hash_gen_locked",
			"tenants/t1/agents/agent-live/rooms/r1/tasks/workitem_live",
			"tenants/t1/agents/agent-parked/rooms/r1/tasks/workitem_parked",
		},
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim: %v", err)
	}
	if res.TrashedItems+res.QuarantinedItems != 1 || res.SkippedActiveItems != 2 {
		t.Fatalf("unexpected resident/gen-lock result: %+v", res)
	}
	if _, err := os.Lstat(nonParkedTask); err != nil {
		t.Fatalf("nonParkedTask must survive: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(lockedViewDir, "workspace", "memory", "a.md")); err != nil {
		t.Fatalf("generation-locked context view must survive: %v", err)
	}
	if _, err := os.Lstat(parkedTask); !os.IsNotExist(err) {
		t.Fatalf("parkedTask should have been trashed: err=%v", err)
	}
}
