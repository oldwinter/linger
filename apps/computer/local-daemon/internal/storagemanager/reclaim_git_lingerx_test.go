package storagemanager

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit/gittest"
)

func TestVerifyCleanGitWorktreeBlocksRepoLocalFsmonitorRCE(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script canary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	stateDir := t.TempDir()
	wtPath := filepath.Join(stateDir, "wt-malicious")
	if err := os.MkdirAll(wtPath, 0o755); err != nil {
		t.Fatal(err)
	}

	runSetupGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = wtPath
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}

	runSetupGit("init", "-q")
	if err := os.WriteFile(filepath.Join(wtPath, "file.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runSetupGit("add", "file.txt")
	runSetupGit("commit", "-q", "-m", "initial")

	markerDir := t.TempDir()
	marker := filepath.Join(markerDir, "pwned")
	fsmonScript := filepath.Join(markerDir, "fsmon.sh")
	body := fmt.Sprintf("#!/bin/sh\nprintf 'PWNED_RECLAIM\\n' > %q\n", marker)
	if err := os.WriteFile(fsmonScript, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	runSetupGit("config", "core.fsmonitor", fsmonScript)

	_ = verifyCleanGitWorktree(context.Background(), wtPath, stateDir)
	if data, err := os.ReadFile(marker); err == nil {
		t.Fatalf("RCE via repo-local core.fsmonitor in verifyCleanGitWorktree: marker written with %q", string(data))
	}
	gittest.InstallDrivers(t, wtPath, "file.txt", fsmonScript, marker)
	for _, args := range [][]string{{"status", "--porcelain"}, {"log", "-1"}, {"blame", "file.txt"}} {
		if _, err := runBoundedGit(context.Background(), wtPath, args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}
	args := []string{"status", "-v"}
	if _, err := runBoundedGit(context.Background(), wtPath, args...); err == nil {
		t.Fatal("verbose status allowed")
	}
}

func TestVerifyCleanGitWorktreeRespectsRepoLocalAutoCRLFAndRejectsDirtyEdits(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	stateDir := t.TempDir()
	_, cloneDir := createSeededGitWorktrees(t, stateDir)

	// 1. Clean synced clone must be recognized as clean (including under Windows default core.autocrlf=true).
	cleanWT := cloneDir("wt_clean_crlf")
	if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); !v.Clean {
		t.Fatalf("clean synced worktree should be clean, got %+v", v)
	}

	// 2. Real tracked content edit must still fail closed as dirty_working_tree.
	if err := os.WriteFile(filepath.Join(cleanWT, "README.md"), []byte("modified content\r\n"), 0o600); err != nil {
		t.Fatalf("write dirty README: %v", err)
	}
	if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean || v.Reason != "dirty_working_tree" {
		t.Fatalf("modified tracked file must fail closed as dirty_working_tree, got %+v", v)
	}

	// 3. Explicit repo-local core.autocrlf=false must NOT be overridden by host autocrlf.
	strictWT := cloneDir("wt_local_autocrlf_false")
	runTestGit(t, strictWT, "config", "--local", "core.autocrlf", "false")
	runTestGit(t, strictWT, "checkout", "--", "README.md")
	if err := os.WriteFile(filepath.Join(strictWT, "README.md"), []byte("seed repo\r\n"), 0o600); err != nil {
		t.Fatalf("write crlf README: %v", err)
	}
	if v := verifyCleanGitWorktree(context.Background(), strictWT, stateDir); v.Clean || v.Reason != "dirty_working_tree" {
		t.Fatalf("repo with explicit local core.autocrlf=false must treat CRLF change as dirty_working_tree, got %+v", v)
	}
}
