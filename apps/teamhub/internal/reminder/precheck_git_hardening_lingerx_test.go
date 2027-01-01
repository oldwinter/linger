package reminder

import (
	"context"
	"errors"
	"os"
	"os/exec"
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
		"git grep root /etc/passwd",
		"git grep root ../outside",
		"git grep root C:/outside",
		"git grep root -- ../outside",
		"git grep --relative --open-files-in-pager=false needle",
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
		"git -c core.pager=cat diff",
		"git --config=core.pager=sh status",
		"git --git-dir=/tmp/repo status",
		"git --work-tree=/tmp status",
		"git -C .. status",
		"git -C /tmp status",
		"git status --paginate",
		"git log --paginate",
		"git log --show-signature",
		"git log --show-sig",
		"git blame -S /etc/passwd README.md",
		"git blame -nS /etc/passwd README.md",
		"git blame --contents=/etc/passwd README.md",
		"git blame --con=/etc/passwd README.md",
		"git ls-files -X /etc/passwd",
		"git ls-files -mX /etc/passwd",
		"git ls-files --exclude-from=/etc/passwd",
		"git cat-file --filters HEAD:README.md",
		"git log -1 --oneline --grep",
		"git log -1 --oneline -S",
		"git log -1 --oneline -G",
		"git log -1 --oneline --grep -- .env",
		"git log -1 --oneline --grep fix: HEAD:.env",
		"git log -1 --oneline --grep fix: -- .env",
		"git log -1 -p --pretty .env",
		"git log -1 -p --format .env",
		"git log -1 --find-object HEAD:.env",
		"git branch",
		"git branch --show-current foo",
		"git branch --show-current --",
		"git branch -- --show-current",
		"git branch -D main",
		"git branch new-branch",
		"git branch -m main other",
		"git branch --set-upstream-to=origin/main",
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
		"git log -1 --oneline --grep fix:",
		"git log -1 --oneline -S TODO:",
		"git log -1 --oneline -G TODO:",
		"git log -1 --oneline --since 2026-01-01T00:00:00Z",
		"git log -1 --format=%h:%s",
		"git log -1 --pretty=format:%h:%s",
		"git branch --show-current",
		"git -C subdir branch --show-current",
		"git grep -n 'TODO'",
		"git grep -c 'TODO'",
		"git grep -o 'pattern'",
		"git diff -c",
		"git show -c",
		"git log -c",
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

func TestPrecheckRejectsAbbreviatedAndChainedGitBeforeExecution(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX invocation marker")
	}

	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	env := []string{"HOME=" + dir, "PATH=" + dir + ":" + filepath.Dir(git)}
	if err := os.WriteFile(filepath.Join(dir, "tracked.txt"), []byte("TODO\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"add", "tracked.txt"}} {
		cmd := exec.CommandContext(t.Context(), git, args...)
		cmd.Dir, cmd.Env = dir, env
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}

	// Record any Git process start, even if the installed version rejects a flag.
	marker := filepath.Join(dir, "invoked")
	script := "#!/bin/sh\n: > invoked\nexec \"" + git + "\" \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		WorkDir: dir,
		BaseEnv: func() []string { return env },
	})
	control := "git grep -c TODO tracked.txt"
	if res, err := runner(t.Context(), Reminder{PrecheckCommand: &control}); err != nil || !res.Passed {
		t.Fatalf("real Git control: %+v, %v", res, err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatalf("control did not invoke Git: %v", err)
	}

	for _, raw := range []string{
		"git grep --op=false TODO",
		"git grep --ope=false TODO",
		"git grep --no-ind TODO tracked.txt",
		"git diff --ext-",
		"git grep --no-ind root /etc/passwd",
		"git grep --no-ind --op=false TODO tracked.txt",
		"true && git grep --no-index --open-files-in-pager=false TODO tracked.txt",
		"ls; git diff --no-index --output=copy tracked.txt tracked.txt",
		"false || git diff --ext-diff",
		"true | git diff --ext-diff",
		"(git diff --ext-diff)",
		"true && g'it' diff --ext-diff",
	} {
		if _, err := normalizePrecheckCommand(&raw); !errors.Is(err, ErrPrecheckInvalid) {
			t.Errorf("normalize %q: %v", raw, err)
		}
		if err := validatePrecheckPolicy(raw); !errors.Is(err, ErrPrecheckInvalid) {
			t.Errorf("validate %q: %v", raw, err)
		}
		// The stored-command runner calls runPrecheckCommand after syntax checks.
		res, err := runner(t.Context(), Reminder{PrecheckCommand: &raw})
		if err != nil || res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
			t.Errorf("runner accepted %q: %+v, %v", raw, res, err)
		}
		if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Git started for %q: stat=%v", raw, err)
		}
	}
}

func TestPrecheckDisablesRepositoryGitDrivers(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX marker helper")
	}
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	repo := filepath.Join(home, "repo")
	if err := os.Mkdir(repo, 0o700); err != nil {
		t.Fatal(err)
	}
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(repo, name), []byte(content), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	setup := func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), git, args...)
		cmd.Dir = repo
		cmd.Env = []string{"HOME=" + home, "PATH=" + filepath.Dir(git), "GIT_CONFIG_NOSYSTEM=1"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	setup("init", "-q")
	write(".gitattributes", "*.foo diff=foo\n")
	write("sample.foo", "before\n")
	setup("add", ".gitattributes", "sample.foo")
	setup("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial")
	write("sample.foo", "after\n")
	write("driver", "#!/bin/sh\n: > driver-called\n")
	if got := setup("check-attr", "diff", "sample.foo"); got != "sample.foo: diff: foo" {
		t.Fatalf("fixture has no active diff attribute: %q", got)
	}
	for _, dir := range []string{repo, home} {
		prefix := "git "
		if dir == home {
			prefix = "git -C repo "
		}
		runner := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			WorkDir: dir,
			BaseEnv: func() []string {
				return []string{"HOME=" + dir, "PATH=" + filepath.Dir(git), "GIT_EXTERNAL_DIFF=./driver",
					"GIT_CONFIG_GLOBAL=missing", "GIT_CONFIG_SYSTEM=missing"}
			},
		})
		for _, sub := range []string{"diff", "show -p HEAD", "log -p -1", "blame sample.foo", "status --short", "rev-parse HEAD"} {
			command := prefix + sub
			res, err := runner(t.Context(), Reminder{PrecheckCommand: &command})
			if err != nil || !res.Passed {
				t.Fatalf("%q failed: %+v, %v", command, res, err)
			}
			if _, err := os.Stat(filepath.Join(repo, "driver-called")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%q started a driver: stat=%v", command, err)
			}
		}
	}

	// Repository-configured diff.*.command and diff.*.textconv drivers must be
	// rejected fail-closed at config inspection (#3213) and never executed.
	setup("config", "diff.foo.command", "./driver")
	setup("config", "diff.foo.textconv", "./driver")
	for _, dir := range []string{repo, home} {
		prefix := "git "
		if dir == home {
			prefix = "git -C repo "
		}
		runner := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			WorkDir: dir,
			BaseEnv: func() []string {
				return []string{"HOME=" + dir, "PATH=" + filepath.Dir(git), "GIT_EXTERNAL_DIFF=./driver",
					"GIT_CONFIG_GLOBAL=missing", "GIT_CONFIG_SYSTEM=missing"}
			},
		})
		for _, sub := range []string{"diff", "show -p HEAD", "log -p -1", "blame sample.foo", "status --short", "rev-parse HEAD"} {
			command := prefix + sub
			res, err := runner(t.Context(), Reminder{PrecheckCommand: &command})
			if err != nil || res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
				t.Fatalf("repo diff driver %q = %+v, %v; want RejectedByPolicy=true", command, res, err)
			}
			if _, err := os.Stat(filepath.Join(repo, "driver-called")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%q started a driver: stat=%v", command, err)
			}
		}
	}

	// Defense-in-depth: hardened CLI flags alone also neutralize diff drivers.
	directCmd := exec.CommandContext(t.Context(), git, hardenGitPrecheckArgs([]string{"diff"})...)
	directCmd.Dir = repo
	directCmd.Env = []string{"HOME=" + home, "PATH=" + filepath.Dir(git), "GIT_CONFIG_NOSYSTEM=1"}
	if out, err := directCmd.CombinedOutput(); err != nil {
		t.Fatalf("hardened direct git diff failed: %v\n%s", err, out)
	}
	if _, err := os.Stat(filepath.Join(repo, "driver-called")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("hardened direct git diff started a driver: stat=%v", err)
	}
	setup("config", "filter.foo.clean", "./driver")
	write(".gitattributes", "*.foo diff=foo filter=foo\n")
	command := "git -C repo status"
	res, err := runPrecheckCommandWithWorkDir(t.Context(), command, 5*time.Second, []string{"HOME=" + home, "PATH=" + filepath.Dir(git)}, home)
	if err != nil || !res.RejectedByPolicy {
		t.Fatalf("repository filter check: %+v, %v", res, err)
	}
	if _, err := os.Stat(filepath.Join(repo, "driver-called")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("repository filter started: stat=%v", err)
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

	workDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workDir, ".git"), 0o700); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
		t.Fatalf("write .git/HEAD: %v", err)
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: workDir,
		BaseEnv: func() []string {
			return []string{
				"PATH=" + binDir + ":/usr/bin:/bin",
				"HOME=" + workDir,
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
		"-c log.showSignature=false",
		"-c gpg.program=false",
		"-c gpg.ssh.program=false",
		"-c gpg.x509.program=false",
		"-c core.hooksPath=" + os.DevNull,
		"-c core.attributesFile=" + os.DevNull,
		"-c core.sshCommand=false",
		"-c credential.helper=",
		"GIT_PAGER=cat",
	} {
		if !strings.Contains(logged, want) {
			t.Errorf("hardened git invocation missing %q:\n%s", want, logged)
		}
	}
}
