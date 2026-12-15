package precheck

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRunBuiltinsAndChainingSemantics(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	cases := []struct {
		name         string
		cmd          string
		wantPassed   bool
		wantExitCode int
	}{
		{"true", "true", true, 0},
		{"false", "false", false, 1},
		{"and_passes", "test -f README.md && [ -d src ]", true, 0},
		{"and_short_circuits", "test -f missing.txt && true", false, 1},
		{"or_recovers", "test -f missing.txt || test -f README.md", true, 0},
		{"semicolon_last_wins", "false; true", true, 0},
		{"negated_test", "[ ! -f missing.txt ] && [ -s README.md ]", true, 0},
		{"string_equality", "test foo = foo && test foo != bar", true, 0},
		{"empty_string_tests", "test -z '' && test -n nonempty", true, 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			res, err := Run(context.Background(), Request{
				Command:   tc.cmd,
				GrantRoot: grant,
				Timeout:   5 * time.Second,
			})
			if err != nil {
				t.Fatalf("Run(%q) returned unexpected err: %v", tc.cmd, err)
			}
			if res.Passed != tc.wantPassed || res.ExitCode != tc.wantExitCode {
				t.Fatalf("Run(%q) = %+v, want Passed=%v ExitCode=%d", tc.cmd, res, tc.wantPassed, tc.wantExitCode)
			}
			if res.RejectedByPolicy {
				t.Fatalf("Run(%q) unexpectedly rejected by policy: %s", tc.cmd, res.Detail)
			}
		})
	}
}

func TestRunRejectsPolicyViolationWithoutExecuting(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	res, err := Run(context.Background(), Request{
		Command:   "rm -rf README.md",
		GrantRoot: grant,
		Timeout:   5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Run returned unexpected err: %v", err)
	}
	if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
		t.Fatalf("expected policy rejection, got %+v", res)
	}
	if _, err := os.Stat(filepath.Join(grant, "README.md")); err != nil {
		t.Fatalf("README.md should be untouched: %v", err)
	}
}

func TestRunGitStatusInsideWorkspaceGrant(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	_, grant := setupTestGrantRoot(t)

	initCmd := exec.Command("git", "init", "-q")
	initCmd.Dir = grant
	if out, err := initCmd.CombinedOutput(); err != nil {
		t.Fatalf("git init failed: %v (%s)", err, out)
	}

	res, err := Run(context.Background(), Request{
		Command:   "git status --porcelain 2>&1",
		GrantRoot: grant,
		Timeout:   5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Run returned unexpected err: %v", err)
	}
	if !res.Passed || res.ExitCode != 0 {
		t.Fatalf("git status failed: %+v", res)
	}
	if !strings.Contains(res.Output, "README.md") {
		t.Fatalf("expected untracked README.md in output, got %q", res.Output)
	}
}

func TestRunBoundsLargeOutputTo16KiB(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("ls"); err != nil {
		t.Skip("ls binary not installed")
	}
	_, grant := setupTestGrantRoot(t)
	manyDir := filepath.Join(grant, "many")
	if err := os.MkdirAll(manyDir, 0o755); err != nil {
		t.Fatalf("mkdir many: %v", err)
	}
	// Create enough long filenames so `ls -1 many` exceeds MaxOutputBytes (16 KiB).
	for i := 0; i < 400; i++ {
		name := strings.Repeat("a", 50) + "_" + string(rune('a'+(i/26)%26)) + string(rune('a'+i%26)) + "_" + strings.Repeat("x", 10)
		if err := os.WriteFile(filepath.Join(manyDir, name), nil, 0o644); err != nil {
			t.Fatalf("write file %d: %v", i, err)
		}
	}

	res, err := Run(context.Background(), Request{
		Command:   "ls -1 many",
		GrantRoot: grant,
		Timeout:   10 * time.Second,
	})
	if err != nil {
		t.Fatalf("Run returned unexpected err: %v", err)
	}
	if !res.Passed || res.ExitCode != 0 {
		t.Fatalf("ls -1 many failed: %+v", res)
	}
	if !res.Truncated {
		t.Fatalf("expected Truncated=true for output > %d bytes (len=%d)", MaxOutputBytes, len(res.Output))
	}
	if len(res.Output) > MaxOutputBytes {
		t.Fatalf("output len=%d exceeds MaxOutputBytes=%d", len(res.Output), MaxOutputBytes)
	}
}

func TestRunTimeoutEnforced(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	// An already-expired context must immediately settle as timed out without executing.
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()

	res, err := Run(ctx, Request{
		Command:   "ls -la",
		GrantRoot: grant,
		Timeout:   500 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("timeout must settle cleanly without returning err: %v", err)
	}
	if res.Passed || !res.TimedOut {
		t.Fatalf("expected TimedOut=true Passed=false, got %+v", res)
	}
}

func TestBuildProcessEnvStripsHostSecrets(t *testing.T) {
	t.Parallel()
	env := buildProcessEnv([]string{
		"PATH=/usr/bin:/bin",
		"HOME=/Users/tester",
		"OPENAI_API_KEY=sk-secret",
		"TEAMHUB_INTERNAL_TOKEN=tok-secret",
		"GITHUB_TOKEN=ghp-secret",
		"LANG=en_US.UTF-8",
	}, "")
	joined := strings.Join(env, "\n")
	for _, secret := range []string{"OPENAI_API_KEY", "TEAMHUB_INTERNAL_TOKEN", "GITHUB_TOKEN", "sk-secret", "tok-secret"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("buildProcessEnv leaked secret %q: %v", secret, env)
		}
	}
	if !strings.Contains(joined, "GIT_TERMINAL_PROMPT=0") {
		t.Fatalf("buildProcessEnv missing GIT_TERMINAL_PROMPT=0: %v", env)
	}
	if !strings.Contains(joined, "PATH=/usr/bin:/bin") {
		t.Fatalf("buildProcessEnv dropped PATH: %v", env)
	}
}

func TestRunRejectsGitDiffInNonGitDirectory(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	_, grant := setupTestGrantRoot(t)
	if err := os.WriteFile(filepath.Join(grant, "a.txt"), []byte("alpha\n"), 0o644); err != nil {
		t.Fatalf("write a.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "b.txt"), []byte("beta\n"), 0o644); err != nil {
		t.Fatalf("write b.txt: %v", err)
	}

	res, err := Run(context.Background(), Request{
		Command:   "git diff a.txt b.txt",
		GrantRoot: grant,
		Timeout:   5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Run returned unexpected err: %v", err)
	}
	if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
		t.Fatalf("git diff in non-git directory must be rejected by policy, got %+v", res)
	}
	if strings.Contains(res.Output, "alpha") || strings.Contains(res.Output, "beta") {
		t.Fatalf("git diff in non-git directory executed implicit --no-index: %q", res.Output)
	}

	// Once initialized as a git repo, legitimate git diff succeeds.
	initCmd := exec.Command("git", "init", "-q")
	initCmd.Dir = grant
	if out, err := initCmd.CombinedOutput(); err != nil {
		t.Fatalf("git init failed: %v (%s)", err, out)
	}
	res2, err := Run(context.Background(), Request{
		Command:   "git diff --stat",
		GrantRoot: grant,
		Timeout:   5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Run after git init returned unexpected err: %v", err)
	}
	if !res2.Passed || res2.RejectedByPolicy || res2.ExitCode != 0 {
		t.Fatalf("git diff --stat inside git repo failed unexpectedly: %+v", res2)
	}
}
