package worktree

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	repoDir := filepath.Join(dir, "sample-repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runTestGit(t, repoDir, "init")
	runTestGit(t, repoDir, "config", "user.email", "tester@example.com")
	runTestGit(t, repoDir, "config", "user.name", "Test User")
	runTestGit(t, repoDir, "config", "commit.gpgsign", "false")

	writeTestFile(t, filepath.Join(repoDir, "README.md"), "# Sample\nInitial line\n")
	writeTestFile(t, filepath.Join(repoDir, "src", "main.go"), "package main\n\nfunc main() {}\n")
	writeTestFile(t, filepath.Join(repoDir, ".env.example"), "API_URL=http://localhost:3000\n")
	writeTestFile(t, filepath.Join(repoDir, ".env"), "SECRET_TOKEN=super-secret-value\n")

	runTestGit(t, repoDir, "add", "README.md", "src/main.go", ".env.example", ".env")
	runTestGit(t, repoDir, "commit", "-m", "initial commit")

	resolved, err := filepath.EvalSymlinks(repoDir)
	if err != nil {
		return repoDir
	}
	return resolved
}

func runTestGit(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return string(out)
}

func writeTestFile(t *testing.T, target, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatalf("mkdir parent for %s: %v", target, err)
	}
	if err := os.WriteFile(target, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", target, err)
	}
}

func TestWorktreeLifecycleCreateStatusDiffRemovePrune(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	stateDir := filepath.Join(t.TempDir(), "wt-state")

	fakePR := &PRInfo{
		Number:      42,
		Title:       "Add diff step-in",
		URL:         "https://github.com/oldwinter/linger/pull/42",
		State:       "OPEN",
		HeadRefName: "linger/9a6d881d-diff-step-in",
		BaseRefName: "main",
	}
	mgr := NewManager(
		stateDir,
		WithPRDetector(func(_ time.Duration, _ string) *PRInfo { return fakePR }),
		WithClock(func() time.Time { return time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC) }),
	)

	wt, err := mgr.Create(ctx, CreateOptions{
		RepoPath: repo,
		TaskID:   "workitem_9a6d881d425a",
		Slug:     "Diff Step In!",
		Metadata: map[string]string{"room_id": "room_123"},
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if wt.Branch != "linger/9a6d881d-diff-step-in" {
		t.Fatalf("unexpected branch: got %q", wt.Branch)
	}
	if !wt.Managed || wt.IsMain {
		t.Fatalf("expected managed non-main worktree, got %+v", wt)
	}
	if !sameCanonicalPath(wt.RepoPath, repo) {
		t.Fatalf("expected RepoPath %q, got %q", repo, wt.RepoPath)
	}

	// Bind terminal metadata and verify lookup.
	bound, err := mgr.BindTerminal(ctx, wt.Path, "t7")
	if err != nil {
		t.Fatalf("BindTerminal failed: %v", err)
	}
	if bound.TerminalAddress != "t7" {
		t.Fatalf("expected bound terminal t7, got %q", bound.TerminalAddress)
	}
	foundByTerm, ok := mgr.FindByTerminal("t7")
	if !ok || !sameCanonicalPath(foundByTerm.Path, wt.Path) {
		t.Fatalf("FindByTerminal failed: ok=%v entry=%+v", ok, foundByTerm)
	}

	// List worktrees for the repo should include main + managed worktree.
	listed, err := mgr.List(ctx, repo)
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(listed) != 2 {
		t.Fatalf("expected 2 worktrees, got %d: %+v", len(listed), listed)
	}

	// Modify tracked file, modify sensitive .env file, stage a file, and add an untracked file.
	writeTestFile(t, filepath.Join(wt.Path, "src", "main.go"), "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Println(\"hi\") }\n")
	writeTestFile(t, filepath.Join(wt.Path, ".env"), "SECRET_TOKEN=leaked-new-secret\n")
	writeTestFile(t, filepath.Join(wt.Path, "src", "staged.go"), "package main\n\nfunc staged() {}\n")
	runTestGit(t, wt.Path, "add", "src/staged.go")
	writeTestFile(t, filepath.Join(wt.Path, "notes.txt"), "hello untracked\nsecond line\n")

	status, err := mgr.Status(ctx, wt.Path, StatusOptions{IncludePR: true})
	if err != nil {
		t.Fatalf("Status failed: %v", err)
	}
	if !status.IsGit || status.Branch != wt.Branch {
		t.Fatalf("unexpected status header: %+v", status)
	}
	if status.PR == nil || status.PR.Number != 42 {
		t.Fatalf("expected PR #42, got %+v", status.PR)
	}
	if !strings.Contains(status.Diff, "src/main.go") {
		t.Fatalf("expected src/main.go in diff, got:\n%s", status.Diff)
	}
	// Sensitive .env diff must NEVER appear in unified diff output!
	if strings.Contains(status.Diff, "leaked-new-secret") || strings.Contains(status.Diff, ".env") {
		t.Fatalf("sensitive .env leaked into diff:\n%s", status.Diff)
	}

	// Staged diff check.
	stagedStatus, err := mgr.Status(ctx, wt.Path, StatusOptions{Staged: true})
	if err != nil {
		t.Fatalf("staged Status failed: %v", err)
	}
	if !strings.Contains(stagedStatus.Diff, "src/staged.go") {
		t.Fatalf("expected src/staged.go in staged diff, got:\n%s", stagedStatus.Diff)
	}

	// Untracked file synthetic unified diff check.
	untrackedStatus, err := mgr.Status(ctx, wt.Path, StatusOptions{DiffPath: "notes.txt"})
	if err != nil {
		t.Fatalf("untracked Status failed: %v", err)
	}
	if !strings.Contains(untrackedStatus.Diff, "+hello untracked") {
		t.Fatalf("expected synthetic diff for notes.txt, got:\n%s", untrackedStatus.Diff)
	}

	// Removing dirty worktree without Force must fail with ErrWorktreeDirty.
	err = mgr.Remove(ctx, RemoveOptions{Path: wt.Path, Force: false})
	if !errors.Is(err, ErrWorktreeDirty) {
		t.Fatalf("expected ErrWorktreeDirty, got %v", err)
	}

	// Removing the main checkout must ALWAYS be refused even with Force.
	err = mgr.Remove(ctx, RemoveOptions{Path: repo, Force: true})
	if !errors.Is(err, ErrMainWorktreeBlocked) {
		t.Fatalf("expected ErrMainWorktreeBlocked, got %v", err)
	}

	// Force removal with DeleteBranch cleans directory, branch, and ledger entry.
	if err := mgr.Remove(ctx, RemoveOptions{Path: wt.Path, Force: true, DeleteBranch: true}); err != nil {
		t.Fatalf("force Remove failed: %v", err)
	}
	if _, statErr := os.Stat(wt.Path); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected worktree dir removed, stat err: %v", statErr)
	}
	if _, found := mgr.FindByPath(wt.Path); found {
		t.Fatalf("expected ledger entry removed after Remove")
	}

	// Create a second worktree, manually delete its dir, and verify Prune cleans it up.
	wt2, err := mgr.Create(ctx, CreateOptions{RepoPath: repo, Slug: "stale-test"})
	if err != nil {
		t.Fatalf("Create wt2 failed: %v", err)
	}
	if err := os.RemoveAll(wt2.Path); err != nil {
		t.Fatalf("remove wt2 dir: %v", err)
	}
	pruneRes, err := mgr.Prune(ctx, repo)
	if err != nil {
		t.Fatalf("Prune failed: %v", err)
	}
	if len(pruneRes.RemovedPaths) != 1 || !sameCanonicalPath(pruneRes.RemovedPaths[0], wt2.Path) {
		t.Fatalf("expected wt2 removed by Prune, got %+v", pruneRes)
	}
}

func TestSecurityBranchAndRefValidation(t *testing.T) {
	invalidBranches := []string{
		"",
		"  ",
		"-rf",
		"--orphan",
		"HEAD",
		"head",
		"linger/foo..bar",
		"linger/foo//bar",
		"linger/foo@{1}",
		"linger/bad branch",
		"linger/bad~1",
		"linger/bad^2",
		"linger/bad:ref",
		"linger/bad?ref",
		"linger/bad*ref",
		"linger/bad[0]",
		"linger/bad\\path",
		"linger/.hidden",
		"linger/foo.lock",
		"linger/foo.",
		"linger/foo/",
		"/leading-slash",
		"linger/ctrl\x00char",
	}
	for _, b := range invalidBranches {
		if err := ValidateBranchName(b); !errors.Is(err, ErrInvalidBranch) {
			t.Errorf("expected ValidateBranchName(%q) to fail with ErrInvalidBranch, got %v", b, err)
		}
	}

	validBranches := []string{
		"linger/9a6d881d-diff-step-in",
		"feat/p0-worktree-diff",
		"fix/bug_123",
	}
	for _, b := range validBranches {
		if err := ValidateBranchName(b); err != nil {
			t.Errorf("expected ValidateBranchName(%q) to pass, got %v", b, err)
		}
	}

	if err := ValidateRefName("HEAD"); err != nil {
		t.Errorf("expected HEAD to be valid base ref, got %v", err)
	}
	if err := ValidateRefName("origin/main"); err != nil {
		t.Errorf("expected origin/main to be valid base ref, got %v", err)
	}
	if err := ValidateRefName("--exec=evil"); !errors.Is(err, ErrInvalidRef) {
		t.Errorf("expected option-like ref to be rejected, got %v", err)
	}
}

func TestSecurityPathTraversalSensitiveAndSymlinks(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	mgr := NewManager(filepath.Join(t.TempDir(), "state"))

	writeTestFile(t, filepath.Join(repo, "secrets.json"), `{"token":"abc"}`)
	writeTestFile(t, filepath.Join(repo, "keys", "server.key"), "PRIVATE KEY")
	writeTestFile(t, filepath.Join(repo, "keys", "id_rsa.pub"), "ssh-rsa AAAA")
	writeTestFile(t, filepath.Join(repo, "bin.dat"), string([]byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0x01}))

	// Tree should omit .git and mark sensitive files restricted.
	tree, err := mgr.Tree(ctx, repo, "", "")
	if err != nil {
		t.Fatalf("Tree failed: %v", err)
	}
	foundEnv := false
	for _, e := range tree.Entries {
		if strings.EqualFold(e.Name, ".git") {
			t.Fatalf(".git must never appear in Tree output")
		}
		if e.Path == ".env" {
			foundEnv = true
			if !e.Restricted {
				t.Fatalf("expected .env to be marked restricted")
			}
		}
		if e.Path == ".env.example" && e.Restricted {
			t.Fatalf(".env.example should NOT be marked restricted")
		}
	}
	if !foundEnv {
		t.Fatalf("expected .env in tree listing (marked restricted)")
	}

	// Recursive search skips .git and finds src/main.go.
	searchTree, err := mgr.Tree(ctx, repo, "", "main.go")
	if err != nil {
		t.Fatalf("Tree search failed: %v", err)
	}
	if len(searchTree.Entries) != 1 || searchTree.Entries[0].Path != "src/main.go" {
		t.Fatalf("unexpected search results: %+v", searchTree.Entries)
	}

	// Path traversal & invalid paths rejected.
	badPaths := []string{
		"../outside",
		"src/../../etc/passwd",
		"/etc/passwd",
		`src\main.go`,
		"C:/Windows/System32",
		"src/foo\x00bar",
	}
	for _, p := range badPaths {
		if _, err := mgr.ReadFile(ctx, repo, p, 0); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("ReadFile(%q): expected ErrInvalidPath, got %v", p, err)
		}
	}

	// .git metadata access blocked.
	if _, err := mgr.ReadFile(ctx, repo, ".git/HEAD", 0); !errors.Is(err, ErrForbiddenPath) {
		t.Errorf("expected ErrForbiddenPath for .git/HEAD, got %v", err)
	}

	// Sensitive files blocked, while .env.example and id_rsa.pub remain readable.
	for _, secret := range []string{".env", "secrets.json", "keys/server.key"} {
		if _, err := mgr.ReadFile(ctx, repo, secret, 0); !errors.Is(err, ErrSensitiveFileBlocked) {
			t.Errorf("ReadFile(%q): expected ErrSensitiveFileBlocked, got %v", secret, err)
		}
		if _, err := mgr.Status(ctx, repo, StatusOptions{DiffPath: secret}); !errors.Is(err, ErrSensitiveFileBlocked) {
			t.Errorf("Status(DiffPath=%q): expected ErrSensitiveFileBlocked, got %v", secret, err)
		}
	}

	envExample, err := mgr.ReadFile(ctx, repo, ".env.example", 0)
	if err != nil || !strings.Contains(envExample.Content, "API_URL") {
		t.Fatalf("expected .env.example readable, got %+v err=%v", envExample, err)
	}
	pubKey, err := mgr.ReadFile(ctx, repo, "keys/id_rsa.pub", 0)
	if err != nil || !strings.Contains(pubKey.Content, "ssh-rsa") {
		t.Fatalf("expected id_rsa.pub readable, got %+v err=%v", pubKey, err)
	}

	// Binary detection.
	binRes, err := mgr.ReadFile(ctx, repo, "bin.dat", 0)
	if err != nil || !binRes.IsBinary || binRes.Content != "" {
		t.Fatalf("expected binary file detection, got %+v err=%v", binRes, err)
	}

	// Truncation cap.
	bigContent := strings.Repeat("abcdef0123456789\n", 200)
	writeTestFile(t, filepath.Join(repo, "big.txt"), bigContent)
	truncRes, err := mgr.ReadFile(ctx, repo, "big.txt", MinFileReadBytes)
	if err != nil || !truncRes.Truncated || len(truncRes.Content) != MinFileReadBytes {
		t.Fatalf("expected truncated file at %d bytes, got len=%d trunc=%v err=%v", MinFileReadBytes, len(truncRes.Content), truncRes.Truncated, err)
	}

	// Symlink escape defense (best effort on Windows where symlink creation may require privilege).
	outsideFile := filepath.Join(t.TempDir(), "outside.txt")
	writeTestFile(t, outsideFile, "do not read")
	escapeLink := filepath.Join(repo, "escape.txt")
	if err := os.Symlink(outsideFile, escapeLink); err == nil {
		if _, readErr := mgr.ReadFile(ctx, repo, "escape.txt", 0); !errors.Is(readErr, ErrOutsideWorktree) {
			t.Fatalf("expected ErrOutsideWorktree for escaping symlink, got %v", readErr)
		}
		// Symlink pointing to sensitive .env inside repo must also be blocked.
		envLink := filepath.Join(repo, "benign.txt")
		if err := os.Symlink(filepath.Join(repo, ".env"), envLink); err == nil {
			if _, readErr := mgr.ReadFile(ctx, repo, "benign.txt", 0); !errors.Is(readErr, ErrSensitiveFileBlocked) {
				t.Fatalf("expected ErrSensitiveFileBlocked for symlink to .env, got %v", readErr)
			}
		}
	} else if runtime.GOOS != "windows" {
		t.Fatalf("failed to create test symlink: %v", err)
	}
}

func TestFilterSensitiveDiffSections(t *testing.T) {
	raw := strings.Join([]string{
		"stray preamble line before any diff header",
		"diff --git a/.env b/.env",
		"--- a/.env",
		"+++ b/.env",
		"@@ -1 +1 @@",
		"-OLD=1",
		"+NEW=secret",
		"diff --git a/src/app.ts b/src/app.ts",
		"--- a/src/app.ts",
		"+++ b/src/app.ts",
		"@@ -1 +1 @@",
		"-old",
		"+new",
		`diff --git "a/dir/.env.local" "b/dir/.env.local"`,
		"+SECRET=123",
		"diff --cc .git/config",
		"+hack",
		"diff --unknown-header foo bar",
		"+should-drop",
		"* Unmerged path .env",
		"* Unmerged path src/ok.ts",
	}, "\n")

	filtered := FilterSensitiveDiffSections(raw)
	if strings.Contains(filtered, "stray preamble") {
		t.Errorf("preamble should fail closed and be dropped")
	}
	if strings.Contains(filtered, "NEW=secret") || strings.Contains(filtered, "SECRET=123") || strings.Contains(filtered, "+hack") || strings.Contains(filtered, "should-drop") {
		t.Errorf("sensitive or malformed diff sections leaked:\n%s", filtered)
	}
	if !strings.Contains(filtered, "diff --git a/src/app.ts b/src/app.ts") || !strings.Contains(filtered, "+new") {
		t.Errorf("normal source diff was unexpectedly stripped:\n%s", filtered)
	}
	if strings.Contains(filtered, "* Unmerged path .env") || !strings.Contains(filtered, "* Unmerged path src/ok.ts") {
		t.Errorf("unmerged path filtering mismatch:\n%s", filtered)
	}
}

func TestDiffSizeCap(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	mgr := NewManager(filepath.Join(t.TempDir(), "state"))

	// Write a >300 KiB modification to README.md so unified diff exceeds MaxDiffBytes.
	large := bytes.Repeat([]byte("0123456789abcdef0123456789abcdef\n"), 12000)
	writeTestFile(t, filepath.Join(repo, "README.md"), string(large))

	status, err := mgr.Status(ctx, repo, StatusOptions{})
	if err != nil {
		t.Fatalf("Status failed: %v", err)
	}
	if !status.DiffTruncated {
		t.Fatalf("expected DiffTruncated=true for large diff")
	}
	if len(status.Diff) > MaxDiffBytes {
		t.Fatalf("expected diff length <= %d, got %d", MaxDiffBytes, len(status.Diff))
	}
}

func TestConcurrentWorktreeOperationsRace(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	mgr := NewManager(filepath.Join(t.TempDir(), "state"))

	const workers = 4
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	paths := make(chan string, workers)

	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			wt, err := mgr.Create(ctx, CreateOptions{
				RepoPath: repo,
				Slug:     "concurrent",
				TaskID:   "task_" + string(rune('a'+idx)) + "1234567",
			})
			if err != nil {
				errs <- err
				return
			}
			if _, err := mgr.BindTerminal(ctx, wt.Path, "t"+string(rune('1'+idx))); err != nil {
				errs <- err
				return
			}
			if _, err := mgr.Status(ctx, wt.Path, StatusOptions{}); err != nil {
				errs <- err
				return
			}
			paths <- wt.Path
		}(i)
	}
	wg.Wait()
	close(errs)
	close(paths)

	for err := range errs {
		t.Fatalf("concurrent worktree operation failed: %v", err)
	}
	count := 0
	for p := range paths {
		count++
		if err := mgr.Remove(ctx, RemoveOptions{Path: p, Force: true, DeleteBranch: true}); err != nil {
			t.Fatalf("cleanup worktree %s: %v", p, err)
		}
	}
	if count != workers {
		t.Fatalf("expected %d worktrees created, got %d", workers, count)
	}
}

func TestSecurityHardeningHooksSymlinkRootAndCRDiff(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	mgr := NewManager(filepath.Join(t.TempDir(), "state"))

	// 1. Repository post-checkout hook must NOT execute during Manager.Create.
	if runtime.GOOS != "windows" {
		marker := filepath.Join(t.TempDir(), "hook-pwned")
		hookPath := filepath.Join(repo, ".git", "hooks", "post-checkout")
		hookScript := "#!/bin/sh\necho pwned > " + marker + "\n"
		if err := os.WriteFile(hookPath, []byte(hookScript), 0o700); err != nil {
			t.Fatalf("write post-checkout hook: %v", err)
		}
		wt, err := mgr.Create(ctx, CreateOptions{RepoPath: repo, Slug: "hook-safe"})
		if err != nil {
			t.Fatalf("Create with hook present failed: %v", err)
		}
		defer func() { _ = mgr.Remove(ctx, RemoveOptions{Path: wt.Path, Force: true, DeleteBranch: true}) }()
		if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("malicious post-checkout hook executed during Manager.Create!")
		}

		// 2. Symlinked worktree_root pointing into a disallowed directory with a
		// nonexistent child segment must be blocked before MkdirAll.
		fakeSensitiveParent := filepath.Join(t.TempDir(), ".ssh")
		if err := os.MkdirAll(fakeSensitiveParent, 0o700); err != nil {
			t.Fatal(err)
		}
		symlinkBase := filepath.Join(t.TempDir(), "innocent-link")
		if err := os.Symlink(fakeSensitiveParent, symlinkBase); err != nil {
			t.Fatal(err)
		}
		escapedRoot := filepath.Join(symlinkBase, "nested-new-dir")
		if _, createErr := mgr.Create(ctx, CreateOptions{
			RepoPath:     repo,
			Slug:         "escaped-root",
			WorktreeRoot: escapedRoot,
		}); !errors.Is(createErr, ErrSensitiveFileBlocked) {
			t.Fatalf("expected ErrSensitiveFileBlocked for symlinked disallowed worktree_root, got %v", createErr)
		}
		if _, statErr := os.Stat(filepath.Join(fakeSensitiveParent, "nested-new-dir")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("MkdirAll created directory inside symlinked sensitive target!")
		}
	}

	// 3. CRLF-terminated sensitive diff header must be filtered out.
	crlfDiff := "diff --cc .env\r\n+SECRET=leaked_crlf\r\ndiff --git a/ok.txt b/ok.txt\r\n+safe\r\n"
	filtered := FilterSensitiveDiffSections(crlfDiff)
	if strings.Contains(filtered, "leaked_crlf") || !strings.Contains(filtered, "+safe") {
		t.Fatalf("FilterSensitiveDiffSections failed on CRLF diff:\n%s", filtered)
	}

	// 4. Tree search skips sensitive directories like .ssh and handles long UTF-8 queries safely.
	writeTestFile(t, filepath.Join(repo, ".ssh", "known_hosts_extra"), "hidden")
	res, err := mgr.Tree(ctx, repo, "", "known_hosts_extra")
	if err != nil {
		t.Fatalf("Tree search failed: %v", err)
	}
	for _, entry := range res.Entries {
		if strings.Contains(entry.Path, ".ssh/") {
			t.Fatalf("Tree search descended into sensitive directory: %+v", entry)
		}
	}
	longUTF8 := strings.Repeat("\u20ac", 80)
	if _, err := mgr.Tree(ctx, repo, "", longUTF8); err != nil {
		t.Fatalf("Tree search with long UTF-8 query failed: %v", err)
	}
}
