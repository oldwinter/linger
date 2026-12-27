package precheck

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit/gittest"
)

func TestRunGitBlocksRepoLocalFsmonitorAndDiffExternalRCE(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script canary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	_, grant := setupTestGrantRoot(t)
	runSetupGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = grant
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
	runSetupGit("add", "README.md")
	runSetupGit("commit", "-q", "-m", "initial")

	// Modify tracked file so `git diff` invokes diff drivers if not disabled.
	if err := os.WriteFile(filepath.Join(grant, "README.md"), []byte("modified\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	markerDir := t.TempDir()
	fsmonMarker := filepath.Join(markerDir, "fsmon.pwn")
	diffExtMarker := filepath.Join(markerDir, "diffext.pwn")
	driverCmdMarker := filepath.Join(markerDir, "drivercmd.pwn")
	textconvMarker := filepath.Join(markerDir, "textconv.pwn")

	writeCanaryScript := func(name, marker, payload string) string {
		t.Helper()
		p := filepath.Join(markerDir, name)
		body := fmt.Sprintf("#!/bin/sh\nprintf '%s\\n' > %q\n", payload, marker)
		if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
		return p
	}

	fsmonScript := writeCanaryScript("fsmon.sh", fsmonMarker, "PWN_FSMON")
	diffExtScript := writeCanaryScript("diffext.sh", diffExtMarker, "PWN_DIFFEXT")
	driverCmdScript := writeCanaryScript("drivercmd.sh", driverCmdMarker, "PWN_DRIVERCMD")
	textconvScript := writeCanaryScript("textconv.sh", textconvMarker, "PWN_TEXTCONV")

	runSetupGit("config", "core.fsmonitor", fsmonScript)
	runSetupGit("config", "diff.external", diffExtScript)
	runSetupGit("config", "diff.evil.command", driverCmdScript)
	runSetupGit("config", "diff.evil.textconv", textconvScript)
	if err := os.WriteFile(filepath.Join(grant, ".gitattributes"), []byte("*.md diff=evil\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	for _, command := range []string{
		"git status --porcelain",
		"git diff",
		"git show HEAD",
		"git log -p -n 1",
	} {
		res, err := Run(context.Background(), Request{
			Command:   command,
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil {
			t.Fatalf("Run(%q) unexpected error: %v", command, err)
		}
		if res.RejectedByPolicy || !res.Passed {
			t.Fatalf("Run(%q) unexpectedly rejected by policy: %s", command, res.Detail)
		}
	}

	for name, marker := range map[string]string{
		"core.fsmonitor":     fsmonMarker,
		"diff.external":      diffExtMarker,
		"diff.evil.command":  driverCmdMarker,
		"diff.evil.textconv": textconvMarker,
	} {
		if data, err := os.ReadFile(marker); err == nil {
			t.Fatalf("RCE via repo-local %s: marker file written with %q", name, string(data))
		}
	}

	gittest.InstallDrivers(t, grant, "README.md", fsmonScript, fsmonMarker)
	for _, command := range []string{"git -C . status --porcelain", "git log -1", "git blame README.md", "git diff"} {
		res, err := Run(context.Background(), Request{Command: command, GrantRoot: grant, Timeout: 5 * time.Second})
		if err != nil || !res.Passed {
			t.Fatalf("Run(%q) failed: %+v, %v", command, res, err)
		}
	}

	// Explicitly verify --ext-diff and --textconv overrides cannot re-enable external diff execution.
	for _, blocked := range []string{
		"git status -v", "git status -vv", "git status -sv", "git status --verbose",
		"git log --show-signature", "git show --show-signature HEAD",
		"git diff --ext-diff",
		"git diff --textconv",
		"git show --ext-diff HEAD",
		"git log -p --textconv -n 1",
	} {
		res, err := Run(context.Background(), Request{
			Command:   blocked,
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil {
			t.Fatalf("Run(%q) unexpected error: %v", blocked, err)
		}
		if !res.RejectedByPolicy {
			t.Fatalf("Run(%q) must be rejected by policy, got %+v", blocked, res)
		}
	}
}
