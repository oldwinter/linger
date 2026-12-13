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

func TestFilterDiffStatLinesBlocksSensitiveRenamesAndPreservesSafeRenames(t *testing.T) {
	raw := strings.Join([]string{
		" foo.txt => .env                                       | 5 +++++",
		" .env => public.txt                                    | 2 +-",
		" a/{old => .env.prod}                                  | 3 +++",
		" a/{old => .env.prod}/cfg                              | 1 +",
		" { => .env}                                            | 4 ++++",
		" {.env => }                                            | 4 ----",
		" a/{.env => clean}/b                                   | 1 +",
		" a/{foo => .git}/config                                | 2 ++",
		" .../{old => .env}                                     | 1 +",
		" ...{old => .env}                                      | 1 +",
		` "dir\"q/old.txt" => "dir\"q/.env"                     | 1 +`,
		` brace{1}.txt => "a/q\"dir/.env"                       | 1 +`,
		" has => arrow.txt => .env.local                        | 1 +",
		" foo|bar => .env                                       | 1 +",
		" * Unmerged path .env.secret",
		" a/{old.go => new.go}                                  | 4 ++--",
		" src/old.go => pkg/new.go                              | 2 +-",
		" a/{sub => }/keep.txt                                  | 0",
		" a/{old => .env.example}                               | 1 +",
		" README.md                                             | 2 +-",
		" 19 files changed, 30 insertions(+), 8 deletions(-)",
	}, "\n")

	filtered := filterDiffStatLines(raw)

	for _, forbidden := range []string{
		"foo.txt => .env",
		".env => public.txt",
		".env.prod",
		"{ => .env}",
		"{.env => }",
		"a/{.env => clean}/b",
		".git",
		".../{old => .env}",
		"...{old => .env}",
		`dir\"q/.env`,
		".env.local",
		"foo|bar => .env",
		".env.secret",
		"19 files changed",
	} {
		if strings.Contains(filtered, forbidden) {
			t.Fatalf("filterDiffStatLines leaked forbidden entry %q:\n%s", forbidden, filtered)
		}
	}

	for _, want := range []string{
		"a/{old.go => new.go}",
		"src/old.go => pkg/new.go",
		"a/{sub => }/keep.txt",
		"a/{old => .env.example}",
		"README.md",
	} {
		if !strings.Contains(filtered, want) {
			t.Fatalf("filterDiffStatLines dropped safe entry %q:\n%s", want, filtered)
		}
	}

	// Purely sensitive diff stat drops all file lines and summary line completely.
	onlySensitive := " foo.txt => .env | 12 ++++++++++++\n 1 file changed, 12 insertions(+)\n"
	if got := filterDiffStatLines(onlySensitive); got != "" {
		t.Fatalf("expected empty diff stat when all files are sensitive, got %q", got)
	}

	// Safe-only diff stat preserves its summary line intact.
	onlySafe := " a/{old.go => new.go} | 2 +-\n README.md | 1 +\n 2 files changed, 2 insertions(+), 1 deletion(-)\n"
	gotSafe := filterDiffStatLines(onlySafe)
	if !strings.Contains(gotSafe, "2 files changed, 2 insertions(+), 1 deletion(-)") {
		t.Fatalf("expected safe-only diff stat to preserve summary line, got %q", gotSafe)
	}

	// Malformed C-quoted path fails closed.
	malformed := " \"unterminated => safe.txt | 1 +\n README.md | 1 +\n 2 files changed, 2 insertions(+)\n"
	gotMalformed := filterDiffStatLines(malformed)
	if strings.Contains(gotMalformed, "unterminated") || strings.Contains(gotMalformed, "2 files changed") {
		t.Fatalf("expected malformed quoted diff stat line to fail closed, got %q", gotMalformed)
	}
	if !strings.Contains(gotMalformed, "README.md") {
		t.Fatalf("expected safe sibling line preserved alongside malformed line, got %q", gotMalformed)
	}
}

func TestSummarizeTaskWorktreeScrubsRenamedSensitiveFilesEndToEnd(t *testing.T) {
	ctx := context.Background()
	repo := initTestGitRepo(t)
	if err := os.MkdirAll(filepath.Join(repo, "a"), 0o750); err != nil {
		t.Fatalf("mkdir a: %v", err)
	}
	for rel, body := range map[string]string{
		"foo.txt": "alpha\nbeta\ngamma\ndelta\n",
		"a/old":   "one\ntwo\nthree\nfour\n",
		".env":    "SECRET_OLD=1\nLINE2=2\nLINE3=3\nLINE4=4\n",
	} {
		if err := os.WriteFile(filepath.Join(repo, rel), []byte(body), 0o600); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	if _, stderr, err := runGit(ctx, repo, "add", "-A"); err != nil {
		t.Fatalf("git add: %v (%s)", err, stderr)
	}
	if _, stderr, err := runGit(ctx, repo, "commit", "-m", "seed rename targets"); err != nil {
		t.Fatalf("git commit: %v (%s)", err, stderr)
	}

	mgr := NewManager(filepath.Join(t.TempDir(), "state", "worktrees"))
	info, err := mgr.ProvisionForAgentTask(ctx, AgentTaskWorktreeOptions{
		RepoPath:   repo,
		TaskID:     "task_rename_scrub",
		BaseBranch: "main",
	})
	if err != nil {
		t.Fatalf("provision: %v", err)
	}

	// Rename sensitive files both into and out of sensitive paths (using distinct
	// source/destination paths so git detects renames), plus one safe edit.
	if _, stderr, err := runGit(ctx, info.Path, "mv", ".env", "from_env_clean.txt"); err != nil {
		t.Fatalf("git mv .env: %v (%s)", err, stderr)
	}
	if _, stderr, err := runGit(ctx, info.Path, "mv", "foo.txt", ".env.local"); err != nil {
		t.Fatalf("git mv foo.txt -> .env.local: %v (%s)", err, stderr)
	}
	if _, stderr, err := runGit(ctx, info.Path, "mv", "a/old", "a/.env.prod"); err != nil {
		t.Fatalf("git mv a/old -> a/.env.prod: %v (%s)", err, stderr)
	}
	if err := os.WriteFile(filepath.Join(info.Path, "README.md"), []byte("# Updated Safely\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if _, stderr, err := runGit(ctx, info.Path, "add", "README.md"); err != nil {
		t.Fatalf("git add README.md: %v (%s)", err, stderr)
	}

	summary, err := mgr.SummarizeTaskWorktree(ctx, info.Path)
	if err != nil {
		t.Fatalf("SummarizeTaskWorktree failed: %v", err)
	}
	if summary.ChangedFilesCount != 1 {
		t.Fatalf("ChangedFilesCount = %d, want 1 (only README.md; sensitive renames excluded); diff_stat=%q", summary.ChangedFilesCount, summary.DiffStat)
	}
	if !strings.Contains(summary.DiffStat, "README.md") {
		t.Fatalf("DiffStat missing safe README.md: %q", summary.DiffStat)
	}
	for _, leaked := range []string{".env", ".env.local", ".env.prod", "foo.txt", "a/old", "from_env_clean.txt", "files changed"} {
		if strings.Contains(summary.DiffStat, leaked) {
			t.Fatalf("DiffStat leaked %q:\n%s", leaked, summary.DiffStat)
		}
	}

	// Commit the renames and verify committed base_sha..HEAD summary also scrubs
	// sensitive renames, including a long truncated destination path.
	longDir := filepath.Join("deep", "very", "long", "directory", "path", "segment", "one", "two", "three", "four", "five")
	if err := os.MkdirAll(filepath.Join(info.Path, longDir), 0o750); err != nil {
		t.Fatalf("mkdir longDir: %v", err)
	}
	if _, stderr, err := runGit(ctx, info.Path, "mv", "from_env_clean.txt", filepath.Join(longDir, "renamed_from_env.txt")); err != nil {
		t.Fatalf("git mv to longDir: %v (%s)", err, stderr)
	}
	if _, stderr, err := runGit(ctx, info.Path, "commit", "-m", "commit sensitive renames"); err != nil {
		t.Fatalf("git commit: %v (%s)", err, stderr)
	}
	committedSummary, err := mgr.SummarizeTaskWorktree(ctx, info.Path)
	if err != nil {
		t.Fatalf("SummarizeTaskWorktree after commit failed: %v", err)
	}
	if committedSummary.ChangedFilesCount != 1 {
		t.Fatalf("committed ChangedFilesCount = %d, want 1; diff_stat=%q", committedSummary.ChangedFilesCount, committedSummary.DiffStat)
	}
	if !strings.Contains(committedSummary.DiffStat, "README.md") {
		t.Fatalf("committed DiffStat missing README.md: %q", committedSummary.DiffStat)
	}
	for _, leaked := range []string{".env", ".env.local", ".env.prod", "renamed_from_env.txt", "files changed"} {
		if strings.Contains(committedSummary.DiffStat, leaked) {
			t.Fatalf("committed DiffStat leaked %q:\n%s", leaked, committedSummary.DiffStat)
		}
	}
}
