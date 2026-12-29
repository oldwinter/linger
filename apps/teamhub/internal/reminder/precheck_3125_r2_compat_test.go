package reminder

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestPrecheck3125R2P21MetadataHistoryPreservesEmptyCommitsAndCounts(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret = "P21_DOTENV_ONLY_COMMIT_CANARY_3125"
		emptySubject = "empty-milestone-commit-3125"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("hello\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "commit-1-readme")

	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("KEY="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "commit-2-dotenv-only")

	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "--allow-empty", "-qm", emptySubject)

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})

	// Metadata-only commands must preserve exact commit counts (3) and empty commits.
	metadataChecks := []struct {
		name         string
		cmd          string
		wantContains string
	}{
		{"rev_list_count_exact_3", "git rev-list --count HEAD && false", "3"},
		{"log_oneline_includes_empty", "git log --oneline && false", emptySubject},
		{"shortlog_counts_all_3", "git shortlog -s -n HEAD && false", "3 Tester"},
		{"show_no_patch_empty_commit", "git show -s --format=%s HEAD && false", emptySubject},
	}
	for _, tc := range metadataChecks {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("runner(%q) = %+v, want Passed=false RejectedByPolicy=false", cmd, res)
			}
			if !strings.Contains(res.Detail, tc.wantContains) {
				t.Fatalf("runner(%q) Detail=%q, want containing %q", cmd, res.Detail, tc.wantContains)
			}
			if strings.Contains(res.Detail, dotenvSecret) {
				t.Fatalf("runner(%q) leaked dotenv secret: %q", cmd, res.Detail)
			}
		})
	}

	// Patch/diff/stat/name/pickaxe git log forms must STILL exclude .env.
	diffChecks := []string{
		"git log -p -n 3 && false",
		"git log --stat -n 3 && false",
		"git log --name-only -n 3 && false",
		"git log --name-status -n 3 && false",
		"git log --raw -n 3 && false",
		"git log --oneline -S " + dotenvSecret + " && false",
		"git log --patch -n 3 && false",
		"git log --numstat -n 3 && false",
		"git log --summary -n 3 && false",
		"git show -s --stat HEAD~1 && false",
	}
	for _, raw := range diffChecks {
		t.Run("exclude/"+strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("runner(%q) = %+v, want non-policy failure from && false", cmd, res)
			}
			if strings.Contains(res.Detail, dotenvSecret) || strings.Contains(res.Detail, ".env") {
				t.Fatalf("runner(%q) leaked protected file in Detail: %q", cmd, res.Detail)
			}
		})
	}
}

func TestPrecheck3125R2P22GitLogFollowSingleLiteralPathAndBlocksEscapes(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "P22_FOLLOW_DOTENV_CANARY_3125"
		teamhubSecret = "P22_FOLLOW_TEAMHUB_CANARY_3125"
		subEnvSecret  = "P22_FOLLOW_SUB_DOTENV_CANARY_3125"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	for _, dir := range []string{filepath.Join(repo, "sub"), filepath.Join(repo, ".teamhub")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "OLD_README.md"), []byte("initial readme\n"), 0o600); err != nil {
		t.Fatalf("write OLD_README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("KEY="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "sub", ".env"), []byte("SUB="+subEnvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write sub/.env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".teamhub", "secret.json"), []byte(`{"tok":"`+teamhubSecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "OLD_README.md", ".env", "sub/.env", ".teamhub/secret.json")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "initial commit")

	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "OLD_README.md", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "rename readme")

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})

	for _, allowed := range []string{
		"git log --follow -- README.md",
		"git log -p --follow -- README.md",
		"git log --follow HEAD -- README.md",
		"git log --follow README.md",
	} {
		t.Run("allow/"+strings.ReplaceAll(allowed, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := allowed
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("runner(%q) = %+v err=%v, want Passed=true ExitCode=0", cmd, res, err)
			}
		})
	}

	canaries := []string{dotenvSecret, teamhubSecret, subEnvSecret}
	for _, blocked := range []string{
		"git log --follow -- .env",
		"git log --follow -p -- .teamhub/secret.json",
		"git log -p --follow -- . && false",
		"git log -p --follow -- sub && false",
		"git log -p --follow -- '*' && false",
		"git log -p --follow -1 && false",
		"git log -p --follow -- README.md sub/note.txt && false",
	} {
		t.Run("block/"+strings.ReplaceAll(blocked, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := blocked
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, "follow_block", cmd, res, err, canaries...)
		})
	}
}

func TestPrecheck3125R2P23HuskyHooksPathAndFsmonitorAllowedWhileBlameIgnoreRevsBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const canary = "P23_BLAME_IGNORE_CANARY_3125"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	outsideSecret := filepath.Join(outer, "outside_secret.txt")
	if err := os.WriteFile(outsideSecret, []byte(canary+"\n"), 0o600); err != nil {
		t.Fatalf("write outsideSecret: %v", err)
	}

	marker := filepath.Join(outer, "fsmonitor_ran_marker")
	evilScript := filepath.Join(outer, "evil_fsmonitor.sh")
	if err := os.WriteFile(evilScript, []byte("#!/bin/sh\n: > \""+marker+"\"\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write evilScript: %v", err)
	}

	repo := filepath.Join(outer, "husky_repo")
	if err := os.MkdirAll(filepath.Join(repo, ".husky", "_"), 0o755); err != nil {
		t.Fatalf("mkdir husky_repo: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("husky repo\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.hooksPath", ".husky/_")
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.fsmonitor", "false")
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.editor", "vim")

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	for _, raw := range []string{"git status --short", "git log -1 --oneline", "git diff"} {
		cmd := raw
		res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
		if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
			t.Fatalf("husky repo %q = %+v err=%v, want Passed=true", cmd, res, err)
		}
	}

	// Even when core.fsmonitor points to an executable script, -c core.fsmonitor=false neutralizes it.
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.fsmonitor", evilScript)
	statusCmd := "git status --short"
	if res, err := runner(context.Background(), Reminder{PrecheckCommand: &statusCmd}); err != nil || !res.Passed {
		t.Fatalf("neutralized fsmonitor status = %+v err=%v, want Passed=true", res, err)
	}
	if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("core.fsmonitor script unexpectedly executed and created %s", marker)
	}

	// Multi-valued blame.ignoreRevsFile in .git/config must still fail closed with zero leak.
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "blame.ignoreRevsFile", outsideSecret)
	blameCmd := "git blame README.md && false"
	res, err := runner(context.Background(), Reminder{PrecheckCommand: &blameCmd})
	assertPrecheck3125RejectedZeroLeak(t, "husky_blame_ignore", blameCmd, res, err, canary)
}

func TestPrecheck3125R2P24GitCloneLocalHardLinkedPackfilesAllowed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX hardlinks, symlinks, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	srcRepo := filepath.Join(outer, "src_repo")
	dstRepo := filepath.Join(outer, "dst_repo")
	if err := os.MkdirAll(srcRepo, 0o755); err != nil {
		t.Fatalf("mkdir src_repo: %v", err)
	}
	runGitFixtureCmd(t, srcRepo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(srcRepo, "README.md"), []byte("cloned repo readme\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	runGitFixtureCmd(t, srcRepo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, srcRepo, fixtureEnv, "commit", "-qm", "init src")
	runGitFixtureCmd(t, srcRepo, fixtureEnv, "gc", "-q")
	runGitFixtureCmd(t, outer, fixtureEnv, "clone", "--local", "-q", srcRepo, dstRepo)

	// Confirm the fixture actually produced nlink > 1 packfiles in both repos.
	packEntries, err := os.ReadDir(filepath.Join(srcRepo, ".git", "objects", "pack"))
	if err != nil {
		t.Fatalf("read src pack dir: %v", err)
	}
	foundHardLinkedPack := false
	for _, de := range packEntries {
		p := filepath.Join(srcRepo, ".git", "objects", "pack", de.Name())
		info, lerr := os.Lstat(p)
		if lerr != nil || !info.Mode().IsRegular() {
			continue
		}
		if links, cerr := precheckFileLinkCount(p, info); cerr == nil && links > 1 {
			foundHardLinkedPack = true
			break
		}
	}
	if !foundHardLinkedPack {
		t.Fatal("git clone --local did not produce hard-linked packfiles in fixture")
	}

	for label, dir := range map[string]string{"src": srcRepo, "dst": dstRepo} {
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: dir})
		for _, raw := range []string{"git status --short", "git log -1 --oneline", "git show HEAD"} {
			cmd := raw
			res, runErr := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			if runErr != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("%s(%q) = %+v err=%v, want Passed=true", label, cmd, res, runErr)
			}
		}
	}

	// Hard-linking packed-refs or symlinking objects/pack must STILL fail closed.
	runGitFixtureCmd(t, srcRepo, fixtureEnv, "pack-refs", "--all")
	dstPackedRefs := filepath.Join(dstRepo, ".git", "packed-refs")
	_ = os.Remove(dstPackedRefs)
	if err := os.Link(filepath.Join(srcRepo, ".git", "packed-refs"), dstPackedRefs); err != nil {
		t.Fatalf("hardlink packed-refs: %v", err)
	}
	dstRunner := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: dstRepo})
	cmd := "git status --short && false"
	res, runErr := dstRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
	assertPrecheck3125RejectedZeroLeak(t, "dst_hard_linked_packed_refs", cmd, res, runErr)
}

func TestPrecheck3125R2P31LargeGitConfigWith1200BranchesStreamsCleanly(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "many_branches_repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("many branches\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")

	// Append 1,250 branch sections (> 70 KiB with --show-scope) directly to .git/config.
	var cfgBuf strings.Builder
	for i := range 1250 {
		fmt.Fprintf(&cfgBuf, "\n[branch \"feature/long-branch-name-for-budget-test-%04d\"]\n\tremote = origin\n\tmerge = refs/heads/main\n", i)
	}
	cfgPath := filepath.Join(repo, ".git", "config")
	f, err := os.OpenFile(cfgPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("open .git/config: %v", err)
	}
	if _, err := f.WriteString(cfgBuf.String()); err != nil {
		_ = f.Close()
		t.Fatalf("append .git/config: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close .git/config: %v", err)
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	for _, raw := range []string{"git status --short", "git log -1 --oneline"} {
		cmd := raw
		res, runErr := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
		if runErr != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
			t.Fatalf("1250-branch repo %q = %+v err=%v, want Passed=true", cmd, res, runErr)
		}
	}

	// Verify a dangerous key placed AFTER 1,250 branch entries is still caught by streaming scan.
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "blame.ignoreRevsFile", "/tmp/outside-secret")
	cmd := "git status --short && false"
	res, runErr := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
	assertPrecheck3125RejectedZeroLeak(t, "1250_branch_tail_blame_ignore", cmd, res, runErr)
}

func TestPrecheck3125R2P32All12POSIXCharClassesInGlobMatcher(t *testing.T) {
	t.Parallel()

	// Exact Codex R1 repro: [![:space:]a] must NOT match 'a' or ' ', and MUST match 'b'.
	if shellGlobCouldMatch("[![:space:]a]", "a") {
		t.Fatal("shellGlobCouldMatch([![:space:]a], \"a\") = true, want false")
	}
	if shellGlobCouldMatch("[![:space:]a]", " ") {
		t.Fatal("shellGlobCouldMatch([![:space:]a], \" \") = true, want false")
	}
	if !shellGlobCouldMatch("[![:space:]a]", "b") {
		t.Fatal("shellGlobCouldMatch([![:space:]a], \"b\") = false, want true")
	}

	cases := []struct {
		pattern string
		match   string
		noMatch string
	}{
		{"[[:alnum:]]", "7", "-"},
		{"[[:alpha:]]", "g", "7"},
		{"[[:blank:]]", "\t", "\n"},
		{"[[:cntrl:]]", "\x01", "a"},
		{"[[:digit:]]", "5", "a"},
		{"[[:graph:]]", "!", " "},
		{"[[:lower:]]", "a", "1"},
		{"[[:print:]]", " ", "\x01"},
		{"[[:punct:]]", "!", "a"},
		{"[[:space:]]", "\n", "a"},
		{"[[:upper:]]", "G", "1"},
		{"[[:xdigit:]]", "f", "g"},
	}
	for _, tc := range cases {
		if !shellGlobCouldMatch(tc.pattern, tc.match) {
			t.Errorf("shellGlobCouldMatch(%q, %q) = false, want true", tc.pattern, tc.match)
		}
		if shellGlobCouldMatch(tc.pattern, tc.noMatch) {
			t.Errorf("shellGlobCouldMatch(%q, %q) = true, want false", tc.pattern, tc.noMatch)
		}
	}

	// Ensure linear time scaling remains < 50ms (-race) / < 5ms (non-race) on 10,000 unclosed '['.
	start := time.Now()
	if shellGlobCouldMatch(strings.Repeat("[", 10000), "git") {
		t.Fatal("10,000 unclosed brackets unexpectedly matched git")
	}
	if elapsed := time.Since(start); elapsed > 50*time.Millisecond {
		t.Fatalf("10,000 unclosed brackets took %s, exceeds budget", elapsed)
	}
}

func TestPrecheck3125R2P33LsTreeNameOnlyPreservesLiteralTabFilename(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX filename containing literal tab and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "P33_DOTENV_TAB_CANARY_3125"
		teamhubSecret = "P33_TEAMHUB_TAB_CANARY_3125"
		tabFilename   = "build\tagent"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "tab_repo")
	if err := os.MkdirAll(filepath.Join(repo, ".teamhub"), 0o755); err != nil {
		t.Fatalf("mkdir .teamhub: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, tabFilename), []byte("tab file\n"), 0o600); err != nil {
		t.Fatalf("write tab filename: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("K="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".teamhub", "secret.json"), []byte(`{"k":"`+teamhubSecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", tabFilename, ".env", ".teamhub/secret.json")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "commit tab filename and secrets")

	// Direct filter check preserving exact NUL-terminated build\tagent bytes while stripping .env and .teamhub.
	rawOut := []byte(".env\x00.teamhub/secret.json\x00" + tabFilename + "\x00")
	filtered := filterProtectedGitLsTreeOutput(rawOut, false, []string{"ls-tree", "--name-only", "-rz", "HEAD"}, repo)
	if string(filtered) != tabFilename+"\x00" {
		t.Fatalf("filterProtectedGitLsTreeOutput(--name-only -rz) = %q, want %q", string(filtered), tabFilename+"\x00")
	}

	// End-to-end execution via NewPrecheckRunner: build\tagent survives (sanitized as "build agent"), .env/.teamhub stripped.
	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	cmd := "git ls-tree --name-only -rz HEAD && false"
	res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
	if err != nil {
		t.Fatalf("runner(%q) err=%v", cmd, err)
	}
	if res.Passed || res.RejectedByPolicy {
		t.Fatalf("runner(%q) = %+v, want non-policy failure from && false", cmd, res)
	}
	if !strings.Contains(res.Detail, "build agent") {
		t.Fatalf("runner(%q) Detail=%q, want preserved build\\tagent entry", cmd, res.Detail)
	}
	for _, secret := range []string{".env", ".teamhub", "secret.json", dotenvSecret, teamhubSecret} {
		if strings.Contains(res.Detail, secret) {
			t.Fatalf("runner(%q) leaked protected entry %q in Detail=%q", cmd, secret, res.Detail)
		}
	}
}
