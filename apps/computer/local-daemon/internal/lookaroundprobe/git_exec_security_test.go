package lookaroundprobe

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

func TestRunBlocksRepoLocalFsmonitorRCE(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script canary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	root := t.TempDir()
	runSetupGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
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
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runSetupGit("add", "README.md")
	runSetupGit("commit", "-q", "-m", "initial")

	markerDir := t.TempDir()
	marker := filepath.Join(markerDir, "pwned")
	fsmonScript := filepath.Join(markerDir, "fsmon.sh")
	body := fmt.Sprintf("#!/bin/sh\nprintf 'PWNED\\n' > %q\n", marker)
	if err := os.WriteFile(fsmonScript, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	runSetupGit("config", "core.fsmonitor", fsmonScript)

	res, err := Run(context.Background(), Request{
		GrantRoot: root,
		CheckWake: true,
		CheckWakeFn: func(context.Context) WakeStatus {
			return WakeStatus{Awake: true}
		},
	})
	if err != nil {
		t.Fatalf("Run() error: %v", err)
	}
	if !res.Awake || res.RepoCount != 1 || res.WorkspaceFingerprint == "" {
		t.Fatalf("unexpected probe result: %+v", res)
	}
	if data, err := os.ReadFile(marker); err == nil {
		t.Fatalf("RCE via repo-local core.fsmonitor in lookaroundprobe: marker written with %q", string(data))
	}
	gittest.InstallDrivers(t, root, "README.md", fsmonScript, marker)
	for _, args := range [][]string{{"status", "--porcelain"}, {"log", "-1"}, {"blame", "README.md"}} {
		if _, err := runReadOnlyCommand(context.Background(), perGitCmdTimeout, root, "git", args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}
	args := []string{"status", "-v"}
	if _, err := runReadOnlyCommand(context.Background(), perGitCmdTimeout, root, "git", args...); err == nil {
		t.Fatal("verbose status allowed")
	}
}
