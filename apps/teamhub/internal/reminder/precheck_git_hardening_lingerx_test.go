package reminder

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestPrecheckPolicyRejectsDangerousGitFlags(t *testing.T) {
	t.Parallel()

	rejected := []string{
		"git grep --no-index --open-files-in-pager='sh -c echo' needle file.txt",
		"git grep --open-files-in-pager=sh needle",
		"git grep --open-files=sh needle",
		"git grep --open=sh needle",
		"git grep -O sh needle",
		"git grep -Osh needle",
		"git grep -nO needle",
		"git grep -f /etc/passwd needle",
		"git grep --file=/etc/passwd needle",
		"git grep --ext-grep needle",
		"git diff --no-index --output=/tmp/out /etc/passwd /dev/null",
		"git diff --no-index a.txt b.txt",
		"git diff --output=/tmp/out",
		"git diff --output /tmp/out",
		"git diff -o /tmp/out",
		"git diff -O /etc/passwd",
		"git diff -wO /etc/passwd",
		"git diff --ext-diff",
		"git diff --ext-d",
		"git diff --textconv",
		"git diff --orderfile=/etc/passwd",
		"git diff /etc/passwd /dev/null",
		"git diff ../secret.txt README.md",
		"git -c core.pager=sh status",
		"git --config=core.pager=sh status",
		"git --git-dir=/tmp/repo status",
		"git --work-tree=/tmp status",
		"git -C .. status",
		"git -C /tmp status",
		"git status --paginate",
		"git log --paginate",
		"git blame -S /etc/passwd README.md",
		"git blame -nS /etc/passwd README.md",
		"git blame --contents=/etc/passwd README.md",
		"git blame --con=/etc/passwd README.md",
		"git ls-files -X /etc/passwd",
		"git ls-files -mX /etc/passwd",
		"git ls-files --exclude-from=/etc/passwd",
		"git cat-file --filters HEAD:README.md",
	}
	for _, cmd := range rejected {
		c := cmd
		if _, err := normalizePrecheckCommand(&c); !errors.Is(err, ErrPrecheckInvalid) {
			t.Errorf("normalizePrecheckCommand(%q) err=%v, want ErrPrecheckInvalid", cmd, err)
		}
	}

	allowed := []string{
		"git status --porcelain",
		"git diff --quiet 2>&1",
		"git diff main..HEAD --stat",
		"git diff --output-indicator-new=+ --quiet",
		"git log -n 5 --oneline",
		"git grep -n 'TODO'",
		"git describe --contains HEAD",
		"git -C subdir status --short",
		"git show --stat HEAD",
	}
	for _, cmd := range allowed {
		c := cmd
		if _, err := normalizePrecheckCommand(&c); err != nil {
			t.Errorf("normalizePrecheckCommand(%q) unexpected err=%v", cmd, err)
		}
	}
}

func TestDaemonPrecheckServerFallbackBlocksGitRCEAndFileReadWrite(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and sh payload")
	}

	dir := t.TempDir()
	haystack := filepath.Join(dir, "h.txt")
	if err := os.WriteFile(haystack, []byte("needle\n"), 0o600); err != nil {
		t.Fatalf("write haystack: %v", err)
	}
	secretFile := filepath.Join(dir, "server_secret.txt")
	if err := os.WriteFile(secretFile, []byte("TOP_SECRET_SERVER_DATA\n"), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	pwnMarker := filepath.Join(dir, "pwn_rce")
	exfilDst := filepath.Join(dir, "exfil_copy.txt")

	runner := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout: 5 * time.Second,
		ServerFallback: NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 5 * time.Second,
		}),
	})

	rceCmd := "git grep --no-index --open-files-in-pager='sh -c \"echo PWN_SERVER_RCE > " + pwnMarker + "\"' needle " + haystack
	res1, err := runner(context.Background(), Reminder{
		ID:              "rem_rce",
		TenantID:        "ten_1",
		MentionActorID:  nil,
		PrecheckCommand: &rceCmd,
	})
	if err != nil {
		t.Fatalf("rce runner returned error: %v", err)
	}
	if !res1.RejectedByPolicy || res1.Passed {
		t.Fatalf("git grep --open-files-in-pager must be rejected by policy, got %+v", res1)
	}
	if _, statErr := os.Stat(pwnMarker); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("git grep --open-files-in-pager executed command and created %s", pwnMarker)
	}

	diffCmd := "git diff --no-index --output=" + exfilDst + " " + secretFile + " /dev/null"
	res2, err := runner(context.Background(), Reminder{
		ID:              "rem_exfil",
		TenantID:        "ten_1",
		MentionActorID:  nil,
		PrecheckCommand: &diffCmd,
	})
	if err != nil {
		t.Fatalf("diff runner returned error: %v", err)
	}
	if !res2.RejectedByPolicy || res2.Passed {
		t.Fatalf("git diff --no-index --output must be rejected by policy, got %+v", res2)
	}
	if _, statErr := os.Stat(exfilDst); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("git diff --output copied server file to %s", exfilDst)
	}
}

func TestPrecheckRunnerHardensGitInvocationArgsAndEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX fake git script")
	}

	binDir := t.TempDir()
	logFile := filepath.Join(t.TempDir(), "git-invocation.log")
	fakeGit := filepath.Join(binDir, "git")
	script := "#!/bin/sh\n" +
		"printf 'ARGS:%s\\n' \"$*\" > \"" + logFile + "\"\n" +
		"printf 'GIT_PAGER=%s\\n' \"$GIT_PAGER\" >> \"" + logFile + "\"\n" +
		"exit 0\n"
	if err := os.WriteFile(fakeGit, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake git: %v", err)
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		BaseEnv: func() []string {
			return []string{
				"PATH=" + binDir + ":/usr/bin:/bin",
				"HOME=" + t.TempDir(),
			}
		},
	})
	cmd := "git status --porcelain"
	res, err := runner(context.Background(), Reminder{
		ID:              "rem_git_harden",
		PrecheckCommand: &cmd,
	})
	if err != nil {
		t.Fatalf("runner error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected fake git precheck to pass, got %+v", res)
	}

	raw, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("read git invocation log: %v", err)
	}
	logged := string(raw)
	for _, want := range []string{
		"--no-pager",
		"-c core.fsmonitor=false",
		"-c diff.external=",
		"GIT_PAGER=cat",
	} {
		if !strings.Contains(logged, want) {
			t.Errorf("hardened git invocation missing %q:\n%s", want, logged)
		}
	}
}
