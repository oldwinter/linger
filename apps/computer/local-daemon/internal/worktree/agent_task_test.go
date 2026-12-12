package worktree

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func initTestGitRepo(t *testing.T) string {
	t.Helper()
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repo, 0o750); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	ctx := context.Background()
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.email", "test@linger.local"},
		{"config", "user.name", "Linger Test"},
	} {
		if _, stderr, err := runGit(ctx, repo, args...); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, stderr)
		}
	}
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# Initial\n"), 0o600); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if _, stderr, err := runGit(ctx, repo, "add", "README.md"); err != nil {
		t.Fatalf("git add failed: %v (%s)", err, stderr)
	}
	if _, stderr, err := runGit(ctx, repo, "commit", "-m", "initial commit"); err != nil {
		t.Fatalf("git commit failed: %v (%s)", err, stderr)
	}
	return repo
}

func TestProvisionForAgentTaskConcurrentIsolationAndSummary(t *testing.T) {
	ctx := context.Background()
	repo := initTestGitRepo(t)
	stateDir := filepath.Join(t.TempDir(), "state", "worktrees")
	mgr := NewManager(stateDir)

	var (
		wg    sync.WaitGroup
		infos [2]Info
		errs  [2]error
	)
	taskIDs := []string{"task_alpha_001", "task_beta_002"}
	for i, id := range taskIDs {
		wg.Add(1)
		go func(idx int, taskID string) {
			defer wg.Done()
			infos[idx], errs[idx] = mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
				RepoPath:   repo,
				TaskID:     taskID,
				BaseBranch: "main",
			})
		}(i, id)
	}
	wg.Wait()

	for i := range taskIDs {
		if errs[i] != nil {
			t.Fatalf("provision %s failed: %v", taskIDs[i], errs[i])
		}
	}
	if sameCanonicalPath(infos[0].Path, infos[1].Path) {
		t.Fatalf("concurrent tasks collided on path %s", infos[0].Path)
	}
	if infos[0].Branch == infos[1].Branch {
		t.Fatalf("concurrent tasks collided on branch %s", infos[0].Branch)
	}
	expectedParent := filepath.Join(tryEvalPath(stateDir), AgentTasksSubdir)
	for i, info := range infos {
		if filepath.Dir(info.Path) != expectedParent {
			t.Fatalf("task %d worktree path %q not directly under %q", i, info.Path, expectedParent)
		}
		if info.Metadata[MetadataKeyOwnerKind] != OwnerKindAgentTask {
			t.Fatalf("task %d missing owner_kind=%s: %#v", i, OwnerKindAgentTask, info.Metadata)
		}
		if info.Metadata[MetadataKeyBaseSHA] == "" {
			t.Fatalf("task %d missing base_sha metadata", i)
		}
	}

	// Both tasks edit the same filename concurrently without colliding on disk.
	if err := os.WriteFile(filepath.Join(infos[0].Path, "README.md"), []byte("# Edited by Alpha\n"), 0o600); err != nil {
		t.Fatalf("write alpha README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(infos[1].Path, "README.md"), []byte("# Edited by Beta\n"), 0o600); err != nil {
		t.Fatalf("write beta README: %v", err)
	}
	// Alpha commits its edit, adds a new untracked file, and also has a sensitive .env that must be excluded from summary.
	if _, stderr, err := runGit(ctx, infos[0].Path, "add", "README.md"); err != nil {
		t.Fatalf("alpha git add: %v (%s)", err, stderr)
	}
	if _, stderr, err := runGit(ctx, infos[0].Path, "commit", "-m", "alpha update"); err != nil {
		t.Fatalf("alpha git commit: %v (%s)", err, stderr)
	}
	if err := os.WriteFile(filepath.Join(infos[0].Path, "notes.txt"), []byte("new file\n"), 0o600); err != nil {
		t.Fatalf("write alpha notes: %v", err)
	}
	if err := os.WriteFile(filepath.Join(infos[0].Path, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write alpha .env: %v", err)
	}

	alphaContent, err := os.ReadFile(filepath.Join(infos[0].Path, "README.md"))
	if err != nil || string(alphaContent) != "# Edited by Alpha\n" {
		t.Fatalf("alpha README unexpectedly altered: %q (%v)", string(alphaContent), err)
	}
	betaContent, err := os.ReadFile(filepath.Join(infos[1].Path, "README.md"))
	if err != nil || string(betaContent) != "# Edited by Beta\n" {
		t.Fatalf("beta README unexpectedly altered: %q (%v)", string(betaContent), err)
	}
	mainContent, err := os.ReadFile(filepath.Join(repo, "README.md"))
	if err != nil || string(mainContent) != "# Initial\n" {
		t.Fatalf("main repo README should remain untouched: %q (%v)", string(mainContent), err)
	}

	summary, err := mgr.SummarizeTaskWorktree(ctx, infos[0].Path)
	if err != nil {
		t.Fatalf("SummarizeTaskWorktree failed: %v", err)
	}
	if summary.Branch != infos[0].Branch {
		t.Fatalf("summary.Branch = %q, want %q", summary.Branch, infos[0].Branch)
	}
	if summary.HeadSHA == "" {
		t.Fatalf("summary.HeadSHA must be populated")
	}
	if summary.ChangedFilesCount != 2 {
		t.Fatalf("summary.ChangedFilesCount = %d, want 2 (README.md + notes.txt; .env filtered)", summary.ChangedFilesCount)
	}
	if !summary.Dirty {
		t.Fatalf("summary.Dirty = false, want true (notes.txt is untracked)")
	}
	if !strings.Contains(summary.DiffStat, "README.md") || !strings.Contains(summary.DiffStat, "notes.txt") {
		t.Fatalf("summary.DiffStat missing expected files: %q", summary.DiffStat)
	}
	if strings.Contains(summary.DiffStat, ".env") {
		t.Fatalf("summary.DiffStat leaked sensitive .env file: %q", summary.DiffStat)
	}

	// Re-provisioning same taskID reuses the existing worktree idempotently.
	reused, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
		RepoPath:   repo,
		TaskID:     taskIDs[0],
		BaseBranch: "main",
	})
	if err != nil {
		t.Fatalf("re-provision failed: %v", err)
	}
	if !sameCanonicalPath(reused.Path, infos[0].Path) || reused.Branch != infos[0].Branch {
		t.Fatalf("expected idempotent reuse, got %#v vs %#v", reused, infos[0])
	}
}

func TestProvisionForAgentTaskValidationAndNonGitFallback(t *testing.T) {
	ctx := context.Background()
	repo := initTestGitRepo(t)
	mgr := NewManager(filepath.Join(t.TempDir(), "worktrees"))

	for _, badID := range []string{"", " ", "../escape", "sub/dir", "a\\b", ".hidden", "-dash", "bad..id"} {
		if _, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
			RepoPath: repo,
			TaskID:   badID,
		}); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("task_id %q: got err %v, want ErrInvalidPath", badID, err)
		}
	}

	if _, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
		RepoPath:   repo,
		TaskID:     "task_badref",
		BaseBranch: "--evil-flag",
	}); !errors.Is(err, ErrInvalidRef) {
		t.Fatalf("bad base_branch: got err %v, want ErrInvalidRef", err)
	}

	nonGitDir := filepath.Join(t.TempDir(), "plain-folder")
	if err := os.MkdirAll(nonGitDir, 0o750); err != nil {
		t.Fatalf("mkdir nonGitDir: %v", err)
	}
	if _, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
		RepoPath: nonGitDir,
		TaskID:   "task_nongit",
	}); !errors.Is(err, ErrNotGitRepo) {
		t.Fatalf("non-git repo: got err %v, want ErrNotGitRepo", err)
	}
}

func TestReleaseForAgentTaskPreservesChangesAndCleansEmpty(t *testing.T) {
	ctx := context.Background()
	repo := initTestGitRepo(t)
	mgr := NewManager(filepath.Join(t.TempDir(), "worktrees"))

	// Clean zero-commit worktree is removed immediately.
	cleanInfo, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
		RepoPath: repo,
		TaskID:   "task_clean_001",
	})
	if err != nil {
		t.Fatalf("provision clean: %v", err)
	}
	relClean, err := mgr.ReleaseForAgentTask(ctx, "task_clean_001", false)
	if err != nil {
		t.Fatalf("release clean: %v", err)
	}
	if !relClean.Removed || relClean.Preserved {
		t.Fatalf("expected clean worktree to be removed, got %#v", relClean)
	}
	if _, statErr := os.Stat(cleanInfo.Path); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected clean worktree path %s to be deleted", cleanInfo.Path)
	}

	// Worktree with uncommitted changes is preserved and marked reclaimable.
	dirtyInfo, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
		RepoPath: repo,
		TaskID:   "task_dirty_002",
	})
	if err != nil {
		t.Fatalf("provision dirty: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dirtyInfo.Path, "draft.txt"), []byte("wip"), 0o600); err != nil {
		t.Fatalf("write draft: %v", err)
	}
	relDirty, err := mgr.ReleaseForAgentTask(ctx, "task_dirty_002", false)
	if err != nil {
		t.Fatalf("release dirty: %v", err)
	}
	if !relDirty.Preserved || !relDirty.Reclaimable || relDirty.Removed {
		t.Fatalf("expected dirty worktree to be preserved and reclaimable, got %#v", relDirty)
	}
	if _, statErr := os.Stat(dirtyInfo.Path); statErr != nil {
		t.Fatalf("dirty worktree should remain on disk: %v", statErr)
	}
	found, ok := mgr.FindByTaskID("task_dirty_002")
	if !ok || found.Metadata[MetadataKeyReclaimable] != "true" {
		t.Fatalf("expected ledger to mark worktree reclaimable, got ok=%v info=%#v", ok, found)
	}

	// Explicit force release deletes the preserved worktree.
	relForced, err := mgr.ReleaseForAgentTask(ctx, "task_dirty_002", true)
	if err != nil {
		t.Fatalf("force release dirty: %v", err)
	}
	if !relForced.Removed {
		t.Fatalf("expected forced release to remove worktree, got %#v", relForced)
	}
}
