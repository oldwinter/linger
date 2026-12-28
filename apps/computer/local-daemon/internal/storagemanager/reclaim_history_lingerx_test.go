package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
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
	fullArgs := []string{"-C", dir}
	if runtime.GOOS == "windows" {
		fullArgs = append(fullArgs, "-c", "core.longpaths=true")
	}
	fullArgs = append(fullArgs, args...)
	cmd := exec.Command("git", fullArgs...)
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
		cloneArgs := []string{"clone", bareOrigin, dst}
		if runtime.GOOS == "windows" {
			cloneArgs = []string{"-c", "core.longpaths=true", "clone", "-c", "core.longpaths=true", bareOrigin, dst}
		}
		cmd := exec.Command("git", cloneArgs...)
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
		ScanTimeout:    30 * time.Second,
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

	// Execute task_workspaces_stale_caches (default Mode: trash -> recoverable move).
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
	if res.Mode != HistoryReclaimModeTrash || len(res.Results) != 1 || res.Results[0].Mode != HistoryReclaimModeTrash {
		t.Fatalf("expected trash mode in result, got %+v", res)
	}
	if res.TrashedBytes+res.QuarantinedBytes <= 0 || res.TrashedItems+res.QuarantinedItems == 0 {
		t.Fatalf("expected positive trashed/quarantined stale caches, got %+v", res)
	}
	if res.FreedBytes != 0 {
		t.Fatalf("expected FreedBytes=0 in trash mode, got %d", res.FreedBytes)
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
		// Read-only projections retain their modes in the temporary Trash or quarantine.
		for _, root := range []string{stateDir, homeDir} {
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

func TestProbeCorruptPolicyEnabledFailsClosed(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		raw         string
		wantEnabled bool
		wantDays    int
	}{
		{name: "zero idle_days fails closed", raw: `{"enabled":true,"idle_days":0}`, wantEnabled: false, wantDays: 14},
		{name: "missing idle_days fails closed", raw: `{"enabled":true}`, wantEnabled: false, wantDays: 14},
		{name: "negative idle_days fails closed", raw: `{"enabled":true,"idle_days":-5}`, wantEnabled: false, wantDays: 14},
		{name: "out of contract idle_days fails closed", raw: `{"enabled":true,"idle_days":99}`, wantEnabled: false, wantDays: 14},
		{name: "missing enabled fails closed", raw: `{"idle_days":7}`, wantEnabled: false, wantDays: 14},
		{name: "malformed json fails closed", raw: `{"enabled":true,`, wantEnabled: false, wantDays: 14},
		{name: "trailing garbage fails closed", raw: `{"enabled":true,"idle_days":14} garbage`, wantEnabled: false, wantDays: 14},
		{name: "empty file fails closed", raw: ``, wantEnabled: false, wantDays: 14},
		{name: "valid enabled policy preserved", raw: `{"enabled":true,"idle_days":14}`, wantEnabled: true, wantDays: 14},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			stateDir := t.TempDir()
			policyPath := filepath.Join(stateDir, historyReclaimPolicyFileName)
			if err := privatefs.WriteFile(policyPath, []byte(tc.raw), false); err != nil {
				t.Fatalf("write policy: %v", err)
			}
			svc := NewService(Dependencies{StateDirectory: stateDir, HomeDirectory: t.TempDir()})
			got, err := svc.HistoryReclaimPolicy()
			if err != nil {
				t.Fatalf("HistoryReclaimPolicy: %v", err)
			}
			if got.Enabled != tc.wantEnabled || got.IdleDays != tc.wantDays {
				t.Fatalf("got %+v, want Enabled=%v IdleDays=%d", got, tc.wantEnabled, tc.wantDays)
			}
		})
	}
}

func TestProbeNoUpstreamBranchFailsClosed(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}

	// 1. Local-only repo with multiple local branches and NO remote MUST fail closed.
	localStateDir := t.TempDir()
	localRepo := filepath.Join(localStateDir, "wt_local_only")
	if err := os.MkdirAll(localRepo, 0o700); err != nil {
		t.Fatalf("mkdir localRepo: %v", err)
	}
	runTestGit(t, localRepo, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(localRepo, "x.txt"), []byte("unpushed local work\n"), 0o600); err != nil {
		t.Fatalf("write x.txt: %v", err)
	}
	runTestGit(t, localRepo, "add", "x.txt")
	runTestGit(t, localRepo, "commit", "-m", "local only commit")
	runTestGit(t, localRepo, "checkout", "-b", "feature")
	runTestGit(t, localRepo, "branch", "main2")

	verdict := verifyCleanGitWorktree(context.Background(), localRepo, localStateDir)
	if verdict.Clean {
		t.Fatalf("local-only repo without remote/upstream MUST fail closed, got %+v", verdict)
	}

	// 2. Repo with remote bare origin: synced branch & detached HEAD on origin/main are clean; 1 unpushed commit fails closed.
	remoteStateDir := t.TempDir()
	_, cloneDir := createSeededGitWorktrees(t, remoteStateDir)
	syncedWT := cloneDir("wt_synced")
	if v := verifyCleanGitWorktree(context.Background(), syncedWT, remoteStateDir); !v.Clean {
		t.Fatalf("synced remote branch should be clean, got %+v", v)
	}
	detachedSynced := cloneDir("wt_detached_synced")
	runTestGit(t, detachedSynced, "checkout", "--detach", "HEAD")
	if v := verifyCleanGitWorktree(context.Background(), detachedSynced, remoteStateDir); !v.Clean {
		t.Fatalf("detached HEAD reachable from origin/main should be clean, got %+v", v)
	}
	aheadWT := cloneDir("wt_ahead_1")
	if err := os.WriteFile(filepath.Join(aheadWT, "ahead.txt"), []byte("ahead\n"), 0o600); err != nil {
		t.Fatalf("write ahead.txt: %v", err)
	}
	runTestGit(t, aheadWT, "add", "ahead.txt")
	runTestGit(t, aheadWT, "commit", "-m", "unpushed ahead commit")
	if v := verifyCleanGitWorktree(context.Background(), aheadWT, remoteStateDir); v.Clean {
		t.Fatalf("unpushed ahead commit MUST fail closed, got %+v", v)
	}
}

func TestProbeActiveOperationStartsDuringStaleExecute(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	taskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a", "rooms", "r1", "tasks", "workitem_x")
	nmDir := filepath.Join(taskDir, "node_modules")
	if err := os.MkdirAll(nmDir, 0o700); err != nil {
		t.Fatalf("mkdir node_modules: %v", err)
	}
	nmFile := filepath.Join(nmDir, "pkg.js")
	if err := os.WriteFile(nmFile, bytes.Repeat([]byte("a"), 2048), 0o600); err != nil {
		t.Fatalf("write pkg.js: %v", err)
	}
	setTreeModTime(t, taskDir, oldTime)

	// Call 1 (outer task check) returns nil; call 2 (right before node_modules mutation) reports active op for agent "a".
	var opCalls atomic.Int32
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		ActiveOperations: func() []ActiveOperation {
			if opCalls.Add(1) >= 2 {
				return []ActiveOperation{{OperationID: "op-mid", AgentID: "a"}}
			}
			return nil
		},
	})

	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesStaleCaches},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim: %v", err)
	}
	if res.SkippedActiveItems < 1 {
		t.Fatalf("expected SkippedActiveItems >= 1 when op starts mid-execute, got %+v", res)
	}
	if res.TrashedItems != 0 || res.QuarantinedItems != 0 || res.CleanedItems != 0 {
		t.Fatalf("expected zero mutated items when op becomes active mid-execute, got %+v", res)
	}
	if _, err := os.Lstat(nmFile); err != nil {
		t.Fatalf("workitem_x/node_modules MUST survive mid-execute active op: %v", err)
	}
}

func TestProbeContextTouchAfterCaptureStillReclaimed(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	hash := "hash_touch_race_001"
	viewDir := filepath.Join(stateDir, "context-views", hash)
	nmDir := filepath.Join(viewDir, "workspace", "agent", "node_modules")
	if err := os.MkdirAll(nmDir, 0o700); err != nil {
		t.Fatalf("mkdir nmDir: %v", err)
	}
	touchedFile := filepath.Join(nmDir, "x")
	if err := os.WriteFile(touchedFile, bytes.Repeat([]byte("z"), 2048), 0o600); err != nil {
		t.Fatalf("write x: %v", err)
	}
	setTreeModTime(t, viewDir, oldTime)

	// Touch context-views/<hash>/workspace/agent/node_modules/x to now on the first ActiveOperations check.
	var opCalls atomic.Int32
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		ActiveOperations: func() []ActiveOperation {
			if opCalls.Add(1) == 1 {
				_ = os.Chtimes(touchedFile, now, now)
			}
			return nil
		},
	})

	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories:      []CleanupCategory{CategoryContextViewsReclaimable},
		IdleDays:        14,
		Mode:            HistoryReclaimModeTrash,
		SelectedItemIDs: []string{"cv_cache:" + hash},
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim: %v", err)
	}
	if res.TrashedItems != 0 || res.QuarantinedItems != 0 || res.CleanedItems != 0 {
		t.Fatalf("freshly touched node_modules MUST NOT be reclaimed, got %+v", res)
	}
	if res.SkippedActiveItems < 1 {
		t.Fatalf("expected SkippedActiveItems >= 1 for freshly touched context cache, got %+v", res)
	}
	if _, err := os.Lstat(touchedFile); err != nil {
		t.Fatalf("touchedFile must remain intact: %v", err)
	}
}

func TestProbeStaleCachesTrashModeMustRecover(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	taskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_x")
	nmDir := filepath.Join(taskDir, "node_modules")
	if err := os.MkdirAll(nmDir, 0o700); err != nil {
		t.Fatalf("mkdir node_modules: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nmDir, "dep.js"), bytes.Repeat([]byte("b"), 4096), 0o600); err != nil {
		t.Fatalf("write dep.js: %v", err)
	}
	setTreeModTime(t, taskDir, oldTime)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
	})

	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesStaleCaches},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim trash: %v", err)
	}
	if len(res.Results) != 1 || res.Results[0].Mode != HistoryReclaimModeTrash {
		t.Fatalf("expected Results[0].Mode=trash, got %+v", res.Results)
	}
	if res.TrashedItems+res.QuarantinedItems < 1 || res.TrashedBytes+res.QuarantinedBytes < 4096 {
		t.Fatalf("expected trashed/quarantined item & bytes, got %+v", res)
	}
	if res.FreedBytes != 0 || res.CleanedItems != 0 {
		t.Fatalf("Trash mode must NOT report permanent CleanedItems/FreedBytes, got %+v", res)
	}
	if _, err := os.Lstat(nmDir); !os.IsNotExist(err) {
		t.Fatalf("source node_modules should have been moved out of taskDir, err=%v", err)
	}

	// Confirm the moved node_modules actually exists recoverably in Trash or soft quarantine.
	foundRecoverable := false
	for _, root := range []string{
		filepath.Join(homeDir, ".Trash"),
		filepath.Join(homeDir, ".local", "share", "Trash", "files"),
		filepath.Join(stateDir, storageQuarantineDirName),
	} {
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, walkErr error) error {
			if walkErr == nil && !d.IsDir() && d.Name() == "dep.js" {
				foundRecoverable = true
			}
			return nil
		})
	}
	if !foundRecoverable {
		t.Fatalf("expected moved node_modules/dep.js to exist recoverably in Trash or storage-quarantine")
	}
}

func TestProbeExplicitZeroIdleDaysRejected(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	svc := NewService(Dependencies{StateDirectory: stateDir, HomeDirectory: t.TempDir()})

	// Go service boundary MUST reject explicit 0 or negative IdleDays.
	for _, badDays := range []int{0, -1, 5, 99} {
		if _, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
			Categories: []CleanupCategory{CategoryTaskWorkspacesArchived},
			IdleDays:   badDays,
		}); !errors.Is(err, ErrInvalidIdleDays) {
			t.Fatalf("ExecuteHistoryReclaim(IdleDays=%d) err=%v, want ErrInvalidIdleDays", badDays, err)
		}
		if _, err := svc.PreviewHistoryReclaim(context.Background(), badDays); !errors.Is(err, ErrInvalidIdleDays) {
			t.Fatalf("PreviewHistoryReclaim(IdleDays=%d) err=%v, want ErrInvalidIdleDays", badDays, err)
		}
	}

	// HTTP boundary: explicit idle_days=0 -> 400 invalid_idle_days; omitted idle_days -> 200 default 14.
	handler := svc.HTTPHandler()

	recZeroExec := httptest.NewRecorder()
	handler.ServeHTTP(recZeroExec, httptest.NewRequest(
		http.MethodPost,
		"/v1/storage/history-reclaim/execute",
		strings.NewReader(`{"categories":["task_workspaces_archived"],"idle_days":0}`),
	))
	if recZeroExec.Code != http.StatusBadRequest || !strings.Contains(recZeroExec.Body.String(), "invalid_idle_days") {
		t.Fatalf("POST execute idle_days=0 -> status=%d body=%s", recZeroExec.Code, recZeroExec.Body.String())
	}

	recOmittedExec := httptest.NewRecorder()
	handler.ServeHTTP(recOmittedExec, httptest.NewRequest(
		http.MethodPost,
		"/v1/storage/history-reclaim/execute",
		strings.NewReader(`{"categories":["task_workspaces_archived"]}`),
	))
	if recOmittedExec.Code != http.StatusOK {
		t.Fatalf("POST execute omitted idle_days -> status=%d body=%s", recOmittedExec.Code, recOmittedExec.Body.String())
	}

	recZeroPreview := httptest.NewRecorder()
	handler.ServeHTTP(recZeroPreview, httptest.NewRequest(http.MethodGet, "/v1/storage/history-reclaim/preview?idle_days=0", nil))
	if recZeroPreview.Code != http.StatusBadRequest || !strings.Contains(recZeroPreview.Body.String(), "invalid_idle_days") {
		t.Fatalf("GET preview?idle_days=0 -> status=%d body=%s", recZeroPreview.Code, recZeroPreview.Body.String())
	}

	recOmittedPreview := httptest.NewRecorder()
	handler.ServeHTTP(recOmittedPreview, httptest.NewRequest(http.MethodGet, "/v1/storage/history-reclaim/preview", nil))
	if recOmittedPreview.Code != http.StatusOK {
		t.Fatalf("GET preview omitted idle_days -> status=%d body=%s", recOmittedPreview.Code, recOmittedPreview.Body.String())
	}
}

func TestProbeLegacyRegularFileNotSkippedByLockCheck(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	// Seed migrated metadata for the SelectedItemIDs subcase.
	persisted := persistedAssistantWorkspaces{
		Version: 1,
		Assistants: map[string]persistedAssistantEntry{
			"agent-mig-file": {
				FolderName:       "MigratedFile",
				LastMigratedAtMs: now.Add(-48 * time.Hour).UnixMilli(),
			},
		},
	}
	encoded, _ := json.Marshal(persisted)
	if err := privatefs.WriteFile(filepath.Join(stateDir, assistantWorkspacesStateFile), encoded, false); err != nil {
		t.Fatalf("write assistant state: %v", err)
	}

	// Subcase A: unmigrated legacy view with a direct regular file under playground/ + sibling .previous-context/.
	hashUnmig := "hash_legacy_regfile_unmig"
	unmigView := filepath.Join(stateDir, "context-views", hashUnmig)
	unmigPG := filepath.Join(unmigView, "workspace", "playground")
	if err := os.MkdirAll(filepath.Join(unmigPG, ".previous-context"), 0o700); err != nil {
		t.Fatalf("mkdir unmig playground: %v", err)
	}
	deliverablePath := filepath.Join(unmigPG, "deliverable.md")
	if err := os.WriteFile(deliverablePath, bytes.Repeat([]byte("d"), 2048), 0o600); err != nil {
		t.Fatalf("write deliverable.md: %v", err)
	}
	prevUnmigFile := filepath.Join(unmigPG, ".previous-context", "old.md")
	if err := os.WriteFile(prevUnmigFile, []byte("keep-previous\n"), 0o600); err != nil {
		t.Fatalf("write .previous-context/old.md: %v", err)
	}
	setTreeModTime(t, unmigView, oldTime)

	// Subcase B: migrated legacy view with a direct regular file under playground/ selected via SelectedItemIDs.
	hashMig := "hash_legacy_regfile_mig"
	migView := filepath.Join(stateDir, "context-views", hashMig)
	migPG := filepath.Join(migView, "workspace", "playground")
	if err := os.MkdirAll(filepath.Join(migPG, ".previous-context"), 0o700); err != nil {
		t.Fatalf("mkdir mig playground: %v", err)
	}
	reportPath := filepath.Join(migPG, "report.md")
	if err := os.WriteFile(reportPath, bytes.Repeat([]byte("r"), 2048), 0o600); err != nil {
		t.Fatalf("write report.md: %v", err)
	}
	prevMigFile := filepath.Join(migPG, ".previous-context", "keep.md")
	if err := os.WriteFile(prevMigFile, []byte("keep-mig-previous\n"), 0o600); err != nil {
		t.Fatalf("write .previous-context/keep.md: %v", err)
	}
	setTreeModTime(t, migView, oldTime)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{
					ExecutionContextKey:  "ctx-mig-file",
					AgentID:              "agent-mig-file",
					WorkspacePath:        filepath.Join(migView, "workspace"),
					VisibleWorkspacePath: "",
				},
			}, nil
		},
	})

	// ExplicitItemIDs for unmigrated view + SelectedItemIDs for migrated view.
	res, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories:      []CleanupCategory{CategoryContextViewsReclaimable},
		IdleDays:        14,
		Mode:            HistoryReclaimModeTrash,
		SelectedItemIDs: []string{"cv_legacy:" + hashMig},
		ExplicitItemIDs: []string{"cv_legacy:" + hashUnmig},
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim: %v", err)
	}
	if res.TrashedItems+res.QuarantinedItems < 2 {
		t.Fatalf("expected both legacy regular files reclaimed, got %+v", res)
	}
	if res.SkippedActiveItems != 0 {
		t.Fatalf("regular files under playground/ MUST NOT be skipped by ENOTDIR lock probe, got %+v", res)
	}
	for _, moved := range []string{deliverablePath, reportPath} {
		if _, statErr := os.Lstat(moved); !os.IsNotExist(statErr) {
			t.Fatalf("expected %s moved out of playground/, err=%v", moved, statErr)
		}
	}
	for _, kept := range []string{prevUnmigFile, prevMigFile} {
		if _, statErr := os.Lstat(kept); statErr != nil {
			t.Fatalf("sibling .previous-context file %s MUST remain untouched: %v", kept, statErr)
		}
	}

	// Confirm deliverable.md actually exists recoverably in Trash or soft quarantine.
	foundDeliverable := false
	for _, root := range []string{
		filepath.Join(homeDir, ".Trash"),
		filepath.Join(homeDir, ".local", "share", "Trash", "files"),
		filepath.Join(stateDir, storageQuarantineDirName),
	} {
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, walkErr error) error {
			if walkErr == nil && !d.IsDir() && strings.Contains(d.Name(), "deliverable.md") {
				foundDeliverable = true
			}
			return nil
		})
	}
	if !foundDeliverable {
		t.Fatalf("expected deliverable.md to be recoverable in Trash or storage-quarantine")
	}
}

func TestProbeGitFileOutsideStateRootFailsClosed(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	externalRoot := t.TempDir()

	// 1. External bare remote + external clone OUTSIDE StateDirectory, with a linked worktree inside StateDirectory.
	bareRemote := filepath.Join(externalRoot, "origin.git")
	runTestGit(t, externalRoot, "init", "--bare", bareRemote)

	extClone := filepath.Join(externalRoot, "external-repo")
	runTestGit(t, externalRoot, "clone", bareRemote, extClone)
	if err := os.WriteFile(filepath.Join(extClone, "README.md"), []byte("hello\n"), 0o600); err != nil {
		t.Fatalf("write README: %v", err)
	}
	runTestGit(t, extClone, "add", "README.md")
	runTestGit(t, extClone, "commit", "-m", "initial")
	runTestGit(t, extClone, "push", "-u", "origin", "HEAD")

	taskExtDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_ext")
	if err := os.MkdirAll(taskExtDir, 0o700); err != nil {
		t.Fatalf("mkdir taskExtDir: %v", err)
	}
	wtExt := filepath.Join(taskExtDir, "wt_ext")
	runTestGit(t, extClone, "worktree", "add", "--detach", wtExt, "HEAD")
	setTreeModTime(t, taskExtDir, oldTime)

	verdictExt := verifyCleanGitWorktree(context.Background(), wtExt, stateDir)
	if verdictExt.Clean {
		t.Fatalf("linked worktree pointing outside StateDirectory MUST fail closed, got %+v", verdictExt)
	}
	if verdictExt.Reason != "gitdir_outside_state_root" {
		t.Fatalf("expected reason gitdir_outside_state_root, got %+v", verdictExt)
	}

	// Verify stale-cache cleanup skips wt_ext and counts it as SkippedDirtyWorktrees.
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		Now:            func() time.Time { return now },
	})
	execRes, err := svc.ExecuteHistoryReclaim(context.Background(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesStaleCaches},
		IdleDays:   14,
		Mode:       HistoryReclaimModeTrash,
	})
	if err != nil {
		t.Fatalf("ExecuteHistoryReclaim stale caches: %v", err)
	}
	if execRes.SkippedDirtyWorktrees < 1 {
		t.Fatalf("expected SkippedDirtyWorktrees >= 1 for out-of-state .git pointer, got %+v", execRes)
	}
	if _, statErr := os.Lstat(filepath.Join(wtExt, "README.md")); statErr != nil {
		t.Fatalf("wt_ext MUST survive stale-cache cleanup: %v", statErr)
	}

	// 2. Legitimate in-state linked worktree (parent repo & .git/worktrees/... inside StateDirectory, synced to remote).
	inStateRepo := filepath.Join(stateDir, "repos", "instate-repo")
	if err := os.MkdirAll(filepath.Dir(inStateRepo), 0o700); err != nil {
		t.Fatalf("mkdir inStateRepo parent: %v", err)
	}
	runTestGit(t, filepath.Dir(inStateRepo), "clone", bareRemote, inStateRepo)
	taskInStateDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_instate")
	if err := os.MkdirAll(taskInStateDir, 0o700); err != nil {
		t.Fatalf("mkdir taskInStateDir: %v", err)
	}
	wtInState := filepath.Join(taskInStateDir, "wt_instate")
	runTestGit(t, inStateRepo, "worktree", "add", "--detach", wtInState, "HEAD")

	if v := verifyCleanGitWorktree(context.Background(), wtInState, stateDir); !v.Clean {
		t.Fatalf("legitimate in-state synced linked worktree should be clean, got %+v", v)
	}
	// Empty stateRootPath MUST fail closed for any regular .git pointer file.
	if v := verifyCleanGitWorktree(context.Background(), wtInState, ""); v.Clean {
		t.Fatalf("empty stateRootPath MUST fail closed for regular .git pointer, got %+v", v)
	}

	// 3. Crafted .git pointer inside StateDirectory with mismatched or missing back-pointer MUST fail closed.
	wtCrafted := filepath.Join(taskInStateDir, "wt_crafted")
	if err := os.MkdirAll(wtCrafted, 0o700); err != nil {
		t.Fatalf("mkdir wtCrafted: %v", err)
	}
	dotGitRaw, err := os.ReadFile(filepath.Join(wtInState, ".git"))
	if err != nil {
		t.Fatalf("read wtInState .git: %v", err)
	}
	// Point wt_crafted/.git to wt_instate's gitdir (whose back-pointer points to wt_instate/.git, NOT wt_crafted/.git!).
	if err := os.WriteFile(filepath.Join(wtCrafted, ".git"), dotGitRaw, 0o600); err != nil {
		t.Fatalf("write wtCrafted .git: %v", err)
	}
	if v := verifyCleanGitWorktree(context.Background(), wtCrafted, stateDir); v.Clean {
		t.Fatalf("crafted .git pointer with mismatched back-pointer MUST fail closed, got %+v", v)
	}

	// Remove back-pointer gitdir file from wt_instate's worktree metadata -> MUST fail closed.
	gitdirTarget := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(dotGitRaw)), "gitdir:"))
	if err := os.Remove(filepath.Join(gitdirTarget, "gitdir")); err != nil {
		t.Fatalf("remove back-pointer gitdir: %v", err)
	}
	if v := verifyCleanGitWorktree(context.Background(), wtInState, stateDir); v.Clean {
		t.Fatalf("linked worktree with missing back-pointer MUST fail closed, got %+v", v)
	}
}

func TestHistoryReclaimProtectsActiveHashedAgentPaths(t *testing.T) {
	now := time.Now()
	for _, source := range []string{"operation", "resident"} {
		t.Run(source, func(t *testing.T) {
			state := t.TempDir()
			agent := "agent-running"
			rel := "tenants/t1/agents/" + stableShortAgentHash(agent, 48) + "/rooms/r1/tasks/workitem_keep"
			task := filepath.Join(state, "task-workspaces", rel)
			cache := filepath.Join(task, "node_modules")
			if err := os.MkdirAll(cache, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(cache, "dep.js"), []byte("live"), 0o600); err != nil {
				t.Fatal(err)
			}
			setTreeModTime(t, task, now.Add(-30*24*time.Hour))
			deps := Dependencies{StateDirectory: state, HomeDirectory: t.TempDir()}
			if source == "operation" {
				deps.ActiveOperations = func() []ActiveOperation { return []ActiveOperation{{AgentID: agent}} }
			} else {
				deps.LiveResidents = func() []LiveResident { return []LiveResident{{AgentID: agent}} }
			}
			svc := NewService(deps)
			preview, err := svc.PreviewHistoryReclaim(t.Context(), 14)
			if err != nil {
				t.Fatal(err)
			}
			if preview.ArchivedTasks.ProtectedCount != 1 || preview.StaleCaches.CacheDirCount != 0 {
				t.Error("preview offered an active agent's task")
			}
			for _, cat := range []CleanupCategory{CategoryTaskWorkspacesStaleCaches, CategoryTaskWorkspacesArchived} {
				res, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{
					Categories: []CleanupCategory{cat}, IdleDays: 14, SelectedItemIDs: []string{rel},
				})
				if err != nil || res.SkippedActiveItems != 1 {
					t.Errorf("%s: skipped %d active items, err=%v", cat, res.SkippedActiveItems, err)
				}
				if _, err := os.Stat(cache); err != nil {
					t.Errorf("%s: %v", cat, err)
				}
				if cat == CategoryTaskWorkspacesStaleCaches {
					if err := os.MkdirAll(cache, 0o700); err != nil {
						t.Fatal(err)
					}
					setTreeModTime(t, task, now.Add(-30*24*time.Hour))
				}
			}
		})
	}
}

func TestHistoryReclaimPreservesLocalOnlyGitContent(t *testing.T) {
	root := t.TempDir()
	_, clone := createSeededGitWorktrees(t, root)
	t.Run("ignored file", func(t *testing.T) {
		dir := clone("wt-ignored")
		if err := os.WriteFile(filepath.Join(dir, ".git", "info", "exclude"), []byte("notes.md\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "notes.md"), []byte("only copy"), 0o600); err != nil {
			t.Fatal(err)
		}
		if verifyCleanGitWorktree(t.Context(), dir, root).Clean {
			t.Fatal("ignored local file was treated as backed up")
		}
	})
	t.Run("shared worktree metadata", func(t *testing.T) {
		dir := clone("wt-parent")
		runTestGit(t, dir, "worktree", "add", "--detach", filepath.Join(root, "linked"), "HEAD")
		if verifyCleanGitWorktree(t.Context(), dir, root).Clean {
			t.Fatal("clone still owns another worktree")
		}
	})
	t.Run("unpushed branch", func(t *testing.T) {
		dir := clone("wt-branch")
		runTestGit(t, dir, "checkout", "-b", "unfinished")
		runTestGit(t, dir, "commit", "--allow-empty", "-m", "local work")
		runTestGit(t, dir, "checkout", "main")
		if verifyCleanGitWorktree(t.Context(), dir, root).Clean {
			t.Fatal("standalone clone has unpublished history on another branch")
		}
	})
}

func TestHistoryReclaimFailsClosedOnUnavailableContextSnapshot(t *testing.T) {
	state := t.TempDir()
	view := filepath.Join(state, "context-views", "old")
	memory := filepath.Join(view, "workspace", "memory")
	if err := os.MkdirAll(memory, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(memory, "notes.md"), []byte("live"), 0o600); err != nil {
		t.Fatal(err)
	}
	setTreeModTime(t, view, time.Now().Add(-30*24*time.Hour))
	svc := NewService(Dependencies{StateDirectory: state, HomeDirectory: t.TempDir(),
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) { return nil, errors.New("unavailable") },
	})
	preview, err := svc.PreviewHistoryReclaim(t.Context(), 14)
	if err != nil || !preview.Incomplete || len(preview.ContextViews.Items) != 0 {
		t.Errorf("preview did not mark failed snapshot: %v", err)
	}
	res, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryContextViewsReclaimable}, IdleDays: 14, SelectedItemIDs: []string{"cv_cache:old"},
	})
	if err != nil || len(res.Errors) == 0 {
		t.Errorf("missing failed category: %v", err)
	}
	if _, err := os.Stat(memory); err != nil {
		t.Fatal(err)
	}
}

func TestHistoryQuarantinePreservesManifestNamedPayload(t *testing.T) {
	state := t.TempDir()
	path := filepath.Join(state, quarantineManifestFileName)
	if err := os.WriteFile(path, []byte("user notes"), 0o600); err != nil {
		t.Fatal(err)
	}
	dest, err := moveToSoftQuarantine(state, path, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if content, err := os.ReadFile(dest); err != nil || string(content) != "user notes" {
		t.Fatalf("lost payload: %q (%v)", content, err)
	}
	data, err := os.ReadFile(filepath.Join(filepath.Dir(dest), quarantineManifestFileName))
	var record quarantineManifest
	if err != nil || json.Unmarshal(data, &record) != nil || record.OriginalPath != path || record.ItemName != filepath.Base(dest) {
		t.Fatal("missing recovery record")
	}
}

func TestHistoryReclaimProtectsBoundPreviousContext(t *testing.T) {
	state := t.TempDir()
	view := filepath.Join(state, "context-views", "old")
	workspace := filepath.Join(view, "workspace")
	previous := filepath.Join(workspace, "playground", previousContextDirName)
	if err := os.MkdirAll(previous, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(previous, "notes.md"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	setTreeModTime(t, view, time.Now().Add(-30*24*time.Hour))
	bound := ""
	svc := NewService(Dependencies{StateDirectory: state, HomeDirectory: t.TempDir(),
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{WorkspacePath: workspace, VisibleWorkspacePath: bound}}, nil
		},
	})
	oldPreview, err := svc.PreviewHistoryReclaim(t.Context(), 14)
	if err != nil || len(oldPreview.ContextViews.Items) != 1 {
		t.Fatalf("expected previous context: %+v %v", oldPreview.ContextViews, err)
	}
	bound = t.TempDir()
	id := oldPreview.ContextViews.Items[0].ID
	res, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryContextViewsReclaimable}, IdleDays: 14, SelectedItemIDs: []string{id}, ExplicitItemIDs: []string{id},
	})
	if err != nil || res.SkippedItems == 0 {
		t.Errorf("should have skipped the rebound workspace: %+v (%v)", res, err)
	}
	if _, err := os.Stat(previous); err != nil {
		t.Fatal(err)
	}
}

func TestHistoryReclaimPreservesRetainedPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions")
	}
	for _, mode := range []HistoryReclaimMode{HistoryReclaimModeTrash, HistoryReclaimModePermanent} {
		t.Run(string(mode), func(t *testing.T) {
			state := t.TempDir()
			view := filepath.Join(state, "context-views", "old")
			parent := filepath.Join(view, "workspace", ".agents")
			cache := filepath.Join(parent, "skills")
			if err := os.MkdirAll(cache, 0o700); err != nil {
				t.Fatal(err)
			}
			original := filepath.Join(state, "retained")
			if err := os.WriteFile(original, []byte("keep"), 0o400); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(original, filepath.Join(cache, "linked")); err != nil {
				t.Fatal(err)
			}
			setTreeModTime(t, view, time.Now().Add(-30*24*time.Hour))
			if err := os.Chmod(parent, 0o500); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(parent, 0o700) })
			svc := NewService(Dependencies{StateDirectory: state, HomeDirectory: t.TempDir()})
			res, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{Categories: []CleanupCategory{CategoryContextViewsReclaimable}, IdleDays: 14, SelectedItemIDs: []string{"cv_cache:old"}, Mode: mode, ConfirmPermanent: true})
			if err != nil || len(res.Errors) > 0 {
				t.Fatalf("%v %v", err, res.Errors)
			}
			if _, err := os.Stat(cache); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("cache retained: %v", err)
			}
			for path, want := range map[string]os.FileMode{original: 0o400, parent: 0o500} {
				if info, err := os.Stat(path); err != nil || info.Mode().Perm() != want {
					t.Errorf("%s mode changed, want %v", filepath.Base(path), want)
				}
			}
		})
	}
}

func TestHistoryReclaimProtectsActiveContextHashWithoutRecord(t *testing.T) {
	state := t.TempDir()
	key := "exec-current"
	hash := stableShortAgentHash(key, 32)
	view := filepath.Join(state, "context-views", hash)
	cache := filepath.Join(view, "workspace", "memory")
	if err := os.MkdirAll(cache, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cache, "notes.md"), []byte("live"), 0o600); err != nil {
		t.Fatal(err)
	}
	setTreeModTime(t, view, time.Now().Add(-30*24*time.Hour))
	svc := NewService(Dependencies{StateDirectory: state, HomeDirectory: t.TempDir(), ActiveContextKeys: func() []string { return []string{key} }})
	preview, err := svc.PreviewHistoryReclaim(t.Context(), 14)
	if err != nil || preview.ContextViews.ProtectedCount != 1 {
		t.Errorf("active view offered for cleanup: %+v (%v)", preview.ContextViews, err)
	}
	res, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{Categories: []CleanupCategory{CategoryContextViewsReclaimable}, IdleDays: 14, SelectedItemIDs: []string{"cv_cache:" + hash}})
	if err != nil || res.SkippedActiveItems != 1 {
		t.Errorf("active view not skipped: %+v (%v)", res, err)
	}
	if _, err := os.Stat(cache); err != nil {
		t.Fatal(err)
	}
}

func TestHistoryReclaimRechecksLegacyFilesAfterActivityRead(t *testing.T) {
	state := t.TempDir()
	view := filepath.Join(state, "context-views", "old")
	playground := filepath.Join(view, "workspace", "playground")
	if err := os.MkdirAll(playground, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(playground, "notes.md")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	setTreeModTime(t, view, time.Now().Add(-30*24*time.Hour))
	var calls atomic.Int32
	svc := NewService(Dependencies{StateDirectory: state, HomeDirectory: t.TempDir(),
		ActiveOperations: func() []ActiveOperation {
			if calls.Add(1) == 2 {
				if err := os.WriteFile(path, []byte("new notes"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			return nil
		},
	})
	res, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{Categories: []CleanupCategory{CategoryContextViewsReclaimable}, IdleDays: 14, ExplicitItemIDs: []string{"cv_legacy:old"}, Mode: HistoryReclaimModePermanent, ConfirmPermanent: true})
	if err != nil || res.FreedBytes != 0 || res.SkippedActiveItems != 1 {
		t.Errorf("recent file was not skipped: %+v (%v)", res, err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "new notes" {
		t.Fatalf("lost updated document: %q, %v", got, err)
	}
}

func TestHistoryReclaimMovesExactFileName(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows trims trailing spaces")
	}
	state := t.TempDir()
	path := filepath.Join(state, "notes")
	for _, name := range []string{path, path + " "} {
		if err := os.WriteFile(name, []byte(filepath.Base(name)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	out, err := moveToTrashOrQuarantine(t.Context(), state, t.TempDir(), path+" ", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(out.Destination); err != nil || string(got) != "notes " {
		t.Fatalf("moved a different item: %q, %v", got, err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
}

func TestHistoryReclaimRechecksArchivedTaskAfterActivityRead(t *testing.T) {
	state := t.TempDir()
	relID := "tenants/t1/agents/a/rooms/r1/tasks/workitem_1"
	task := filepath.Join(state, "task-workspaces", filepath.FromSlash(relID))
	if err := os.MkdirAll(task, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(task, "deliverable.md")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	setTreeModTime(t, task, time.Now().Add(-30*24*time.Hour))
	var calls atomic.Int32
	svc := NewService(Dependencies{StateDirectory: state, HomeDirectory: t.TempDir(),
		ActiveOperations: func() []ActiveOperation {
			if calls.Add(1) == 2 {
				if err := os.WriteFile(path, []byte("new work"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			return nil
		},
	})
	result, err := svc.ExecuteHistoryReclaim(t.Context(), HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesArchived},
		Mode:       HistoryReclaimModePermanent, IdleDays: 14, ConfirmPermanent: true, SelectedItemIDs: []string{relID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "new work" || result.CleanedItems != 0 || result.SkippedActiveItems != 1 {
		t.Fatalf("fresh task content = %q, err = %v, cleaned = %d, protected = %d", data, err, result.CleanedItems, result.SkippedActiveItems)
	}
}

func setupAutoHygieneTestService(
	t *testing.T,
	activeOps func() []ActiveOperation,
) (*Service, string) {
	t.Helper()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	oldTime := now.Add(-20 * 24 * time.Hour)
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	taskDir := filepath.Join(stateDir, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks", "workitem_lifecycle")
	if err := os.MkdirAll(taskDir, 0o700); err != nil {
		t.Fatalf("mkdir taskDir: %v", err)
	}
	// Retain a non-cache deliverable so every auto-hygiene ExecuteHistoryReclaim
	// pass continues to visit this task and invoke ActiveOperations.
	if err := os.WriteFile(filepath.Join(taskDir, "deliverable.md"), []byte("keep"), 0o600); err != nil {
		t.Fatalf("write deliverable: %v", err)
	}
	setTreeModTime(t, taskDir, oldTime)

	svc := NewService(Dependencies{
		StateDirectory:   stateDir,
		HomeDirectory:    homeDir,
		Now:              func() time.Time { return now },
		ActiveOperations: activeOps,
	})
	svc.autoHygieneStartDelay = 5 * time.Millisecond
	svc.autoHygieneInterval = 10 * time.Millisecond

	enabled := true
	if _, err := svc.UpdateHistoryReclaimPolicy(HistoryReclaimPolicyUpdateRequest{Enabled: &enabled}); err != nil {
		t.Fatalf("enable auto-hygiene policy: %v", err)
	}
	return svc, taskDir
}

func TestHistoryReclaimAutoHygieneIdempotentStartAndBlockingStop(t *testing.T) {
	t.Parallel()

	var (
		inFlight      atomic.Int32
		maxConcurrent atomic.Int32
		totalPasses   atomic.Int32
		enteredFirst  = make(chan struct{})
		releaseFirst  = make(chan struct{})
		enteredOnce   sync.Once
	)

	svc, _ := setupAutoHygieneTestService(t, func() []ActiveOperation {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxConcurrent.Load()
			if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
				break
			}
		}
		if totalPasses.Add(1) == 1 {
			enteredOnce.Do(func() { close(enteredFirst) })
			<-releaseFirst
		}
		return nil
	})
	t.Cleanup(svc.StopHistoryReclaimAutoHygiene)

	// Safe no-ops before start and on nil/already-canceled context.
	svc.StopHistoryReclaimAutoHygiene()
	svc.StartHistoryReclaimAutoHygiene(nil) //nolint:staticcheck // verify nil-context guard
	canceledCtx, cancelImmediate := context.WithCancel(context.Background())
	cancelImmediate()
	svc.StartHistoryReclaimAutoHygiene(canceledCtx)
	if svc.isHistoryReclaimAutoHygieneRunning() {
		t.Fatal("auto-hygiene must not start on nil or canceled context")
	}

	// Double and concurrent Start calls must spawn only one background goroutine.
	baseCtx := context.Background()
	var startWG sync.WaitGroup
	for range 8 {
		startWG.Add(1)
		go func() {
			defer startWG.Done()
			svc.StartHistoryReclaimAutoHygiene(baseCtx)
		}()
	}
	startWG.Wait()
	svc.StartHistoryReclaimAutoHygiene(baseCtx)

	select {
	case <-enteredFirst:
	case <-time.After(5 * time.Second):
		t.Fatal("auto-hygiene pass did not start")
	}

	// Give any hypothetical leaked second goroutine time to fire its startDelay.
	time.Sleep(30 * time.Millisecond)
	if got := totalPasses.Load(); got != 1 {
		t.Fatalf("expected exactly 1 in-flight pass across concurrent starts, got %d", got)
	}
	if got := maxConcurrent.Load(); got != 1 {
		t.Fatalf("expected max concurrency 1, got %d", got)
	}

	// StopHistoryReclaimAutoHygiene MUST block until the in-flight pass finishes.
	stopReturned := make(chan struct{})
	go func() {
		svc.StopHistoryReclaimAutoHygiene()
		close(stopReturned)
	}()

	select {
	case <-stopReturned:
		t.Fatal("StopHistoryReclaimAutoHygiene returned before in-flight reclaim pass completed")
	case <-time.After(30 * time.Millisecond):
	}

	close(releaseFirst)

	select {
	case <-stopReturned:
	case <-time.After(5 * time.Second):
		t.Fatal("StopHistoryReclaimAutoHygiene did not return after in-flight pass completed")
	}

	if svc.isHistoryReclaimAutoHygieneRunning() {
		t.Fatal("auto-hygiene still marked running after StopHistoryReclaimAutoHygiene")
	}
	passesAfterStop := totalPasses.Load()

	// Verify ticker stopped and repeated concurrent Stop calls are safe no-ops.
	time.Sleep(40 * time.Millisecond)
	if got := totalPasses.Load(); got != passesAfterStop {
		t.Fatalf("passes continued after Stop: before=%d after=%d", passesAfterStop, got)
	}
	var stopWG sync.WaitGroup
	for range 4 {
		stopWG.Add(1)
		go func() {
			defer stopWG.Done()
			svc.StopHistoryReclaimAutoHygiene()
		}()
	}
	stopWG.Wait()
}

func TestHistoryReclaimAutoHygieneRestartAndParentContextCancel(t *testing.T) {
	t.Parallel()

	var (
		mu          sync.Mutex
		passCount   int
		passSignal  = make(chan int, 16)
		blockPassAt int
		enteredBlk  chan struct{}
		releaseBlk  chan struct{}
	)

	svc, _ := setupAutoHygieneTestService(t, func() []ActiveOperation {
		mu.Lock()
		passCount++
		n := passCount
		shouldBlock := blockPassAt == n
		entered := enteredBlk
		release := releaseBlk
		mu.Unlock()

		select {
		case passSignal <- n:
		default:
		}
		if shouldBlock {
			close(entered)
			<-release
		}
		return nil
	})
	t.Cleanup(svc.StopHistoryReclaimAutoHygiene)

	waitForPass := func(minCount int) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case n := <-passSignal:
				if n >= minCount {
					return
				}
			case <-deadline:
				t.Fatalf("timed out waiting for auto-hygiene pass >= %d", minCount)
			}
		}
	}

	// 1. Start -> Stop -> Start -> Stop cycle.
	svc.StartHistoryReclaimAutoHygiene(context.Background())
	waitForPass(1)
	svc.StopHistoryReclaimAutoHygiene()
	if svc.isHistoryReclaimAutoHygieneRunning() {
		t.Fatal("still running after first Stop")
	}

	mu.Lock()
	afterFirstStop := passCount
	mu.Unlock()

	svc.StartHistoryReclaimAutoHygiene(context.Background())
	waitForPass(afterFirstStop + 1)
	svc.StopHistoryReclaimAutoHygiene()
	if svc.isHistoryReclaimAutoHygieneRunning() {
		t.Fatal("still running after second Stop")
	}

	// 2. Parent ctx cancel cleans up state and allows subsequent restart.
	parentCtx1, cancelParent1 := context.WithCancel(context.Background())
	svc.StartHistoryReclaimAutoHygiene(parentCtx1)
	mu.Lock()
	beforeParentCancel := passCount
	mu.Unlock()
	waitForPass(beforeParentCancel + 1)
	cancelParent1()

	deadline := time.Now().Add(5 * time.Second)
	for svc.isHistoryReclaimAutoHygieneRunning() {
		if time.Now().After(deadline) {
			t.Fatal("auto-hygiene did not mark itself stopped after parent context cancellation")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// 3. Immediate restart racing with parent ctx cancellation while a pass is in flight
	// must wait for the canceled pass to finish with zero WaitGroup reuse race.
	mu.Lock()
	blockPassAt = passCount + 1
	enteredBlk = make(chan struct{})
	releaseBlk = make(chan struct{})
	nextPass := blockPassAt
	mu.Unlock()

	parentCtx2, cancelParent2 := context.WithCancel(context.Background())
	svc.StartHistoryReclaimAutoHygiene(parentCtx2)
	select {
	case <-enteredBlk:
	case <-time.After(5 * time.Second):
		t.Fatal("blocked pass did not enter")
	}

	cancelParent2()
	restarted := make(chan struct{})
	go func() {
		svc.StartHistoryReclaimAutoHygiene(context.Background())
		close(restarted)
	}()

	// Start must wait for the canceled in-flight pass before starting the new loop.
	select {
	case <-restarted:
		t.Fatal("StartHistoryReclaimAutoHygiene restarted before canceled in-flight pass exited")
	case <-time.After(30 * time.Millisecond):
	}

	close(releaseBlk)
	select {
	case <-restarted:
	case <-time.After(5 * time.Second):
		t.Fatal("StartHistoryReclaimAutoHygiene did not complete restart after canceled pass exited")
	}

	waitForPass(nextPass + 1)
	svc.StopHistoryReclaimAutoHygiene()
	if svc.isHistoryReclaimAutoHygieneRunning() {
		t.Fatal("still running after final Stop")
	}
}
