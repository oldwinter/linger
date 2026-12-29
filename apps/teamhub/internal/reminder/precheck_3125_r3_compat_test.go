package reminder

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func hasProtectedExcludeArg(args []string) bool {
	for _, arg := range args {
		if strings.HasPrefix(arg, ":(top,exclude,") {
			return true
		}
	}
	return false
}

func TestPrecheck3125R3P21PerSubcommandPureMetadataAllowlists(t *testing.T) {
	t.Parallel()

	pureCases := []struct {
		name string
		args []string
	}{
		{"rev_list_count", []string{"rev-list", "--count", "HEAD"}},
		{"rev_list_max_count_separate", []string{"rev-list", "-n", "5", "--reverse", "HEAD"}},
		{"rev_list_max_count_attached", []string{"rev-list", "-n5", "--first-parent", "--no-merges", "HEAD"}},
		{"rev_list_format_eq", []string{"rev-list", "--format=%H %s", "--date=short", "HEAD"}},
		{"rev_list_filter_flags", []string{"rev-list", "--all", "--branches", "--tags", "--remotes", "--since", "2020-01-01", "--author=Tester", "--grep", "init", "-i", "-F", "--invert-grep", "--no-walk", "HEAD"}},
		{"shortlog_summary_numbered", []string{"shortlog", "-s", "-n", "HEAD"}},
		{"shortlog_bundled_flags", []string{"shortlog", "-snec", "--no-merges", "--first-parent", "HEAD"}},
		{"shortlog_width_and_group", []string{"shortlog", "-w76,6,9", "--group=author", "--format=%s", "--reverse", "HEAD"}},
		{"shortlog_group_separate", []string{"shortlog", "--group", "committer", "--max-count", "10", "--since=2020-01-01", "HEAD"}},
		{"log_format_subject", []string{"log", "--format=%s", "HEAD"}},
	}
	for _, tc := range pureCases {
		t.Run("pure/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hardened := hardenGitPrecheckArgs(tc.args)
			if hasProtectedExcludeArg(hardened) {
				t.Fatalf("hardenGitPrecheckArgs(%v) unexpectedly appended protected excludes: %v", tc.args, hardened)
			}
		})
	}

	failClosedCases := []struct {
		name string
		args []string
	}{
		{"rev_list_stat", []string{"rev-list", "--stat", "HEAD"}},
		{"rev_list_patch_short", []string{"rev-list", "-p", "HEAD"}},
		{"rev_list_patch_long", []string{"rev-list", "--patch", "HEAD"}},
		{"rev_list_raw", []string{"rev-list", "--raw", "HEAD"}},
		{"rev_list_name_only", []string{"rev-list", "--name-only", "HEAD"}},
		{"rev_list_name_status", []string{"rev-list", "--name-status", "HEAD"}},
		{"rev_list_numstat", []string{"rev-list", "--numstat", "HEAD"}},
		{"rev_list_pickaxe_S", []string{"rev-list", "-S", "CANARY", "HEAD"}},
		{"rev_list_pickaxe_G", []string{"rev-list", "-G", "CANARY", "HEAD"}},
		{"rev_list_unknown_flag", []string{"rev-list", "--unknown-flag", "HEAD"}},
		{"rev_list_dangling_value_flag", []string{"rev-list", "--max-count"}},
		{"rev_list_value_flag_before_dd", []string{"rev-list", "--author", "--", "README.md"}},
		{"shortlog_stat", []string{"shortlog", "--stat", "HEAD"}},
		{"shortlog_patch_short", []string{"shortlog", "-p", "HEAD"}},
		{"shortlog_patch_long", []string{"shortlog", "--patch", "HEAD"}},
		{"shortlog_raw", []string{"shortlog", "--raw", "HEAD"}},
		{"shortlog_name_only", []string{"shortlog", "--name-only", "HEAD"}},
		{"shortlog_name_status", []string{"shortlog", "--name-status", "HEAD"}},
		{"shortlog_numstat", []string{"shortlog", "--numstat", "HEAD"}},
		{"shortlog_pickaxe_S", []string{"shortlog", "-S", "CANARY", "HEAD"}},
		{"shortlog_pickaxe_G", []string{"shortlog", "-G", "CANARY", "HEAD"}},
		{"shortlog_committer_boolean_then_patch", []string{"shortlog", "--committer", "-p", "HEAD"}},
		{"shortlog_width_then_patch", []string{"shortlog", "-w", "-p", "HEAD"}},
		{"shortlog_bad_width_spec", []string{"shortlog", "-w80p", "HEAD"}},
		{"shortlog_format_no_eq", []string{"shortlog", "--format", "HEAD"}},
		{"shortlog_unknown_flag", []string{"shortlog", "--unknown-flag", "HEAD"}},
		{"shortlog_dangling_group", []string{"shortlog", "--group"}},
	}
	for _, tc := range failClosedCases {
		t.Run("fail_closed/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hardened := hardenGitPrecheckArgs(tc.args)
			if !hasProtectedExcludeArg(hardened) {
				t.Fatalf("hardenGitPrecheckArgs(%v) did NOT append protected excludes: %v", tc.args, hardened)
			}
		})
	}
}

func TestPrecheck3125R3P21RealGitRevListAndShortlogEndToEnd(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "R3_P21_DOTENV_CANARY_3125"
		teamhubSecret = "R3_P21_TEAMHUB_CANARY_3125"
		emptySubject  = "r3-empty-milestone-3125"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".teamhub"), 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("hello\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "commit-1-readme")

	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("SECRET="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "commit-2-dotenv-only")

	if err := os.WriteFile(filepath.Join(repo, ".teamhub", "secret.json"), []byte(`{"tok":"`+teamhubSecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".teamhub/secret.json")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "commit-3-teamhub-only")

	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "--allow-empty", "-qm", emptySubject)

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})

	// Pure-metadata commands must preserve all 4 commits including the empty commit.
	pureChecks := []struct {
		name string
		cmd  string
		want string
	}{
		{"rev_list_count_4", "git rev-list --count HEAD && false", "4"},
		{"shortlog_summary_4", "git shortlog -s -n HEAD && false", "4 Tester"},
		{"log_format_empty", "git log --format=%s HEAD && false", emptySubject},
	}
	for _, tc := range pureChecks {
		t.Run("pure/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("runner(%q) = %+v, want non-policy failure from && false", cmd, res)
			}
			if !strings.Contains(res.Detail, tc.want) {
				t.Fatalf("runner(%q) Detail=%q, want containing %q", cmd, res.Detail, tc.want)
			}
		})
	}

	// Non-metadata flags on shortlog must append protected exclude pathspecs,
	// dropping .env-only and .teamhub-only commits (leaving only commit-1-readme).
	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"shortlog_stat", "git shortlog --stat HEAD && false"},
		{"shortlog_patch", "git shortlog -p HEAD && false"},
		{"shortlog_pickaxe", "git shortlog -S " + dotenvSecret + " HEAD && false"},
		{"shortlog_committer_patch", "git shortlog --committer -p HEAD && false"},
	} {
		t.Run("shortlog_excludes/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("runner(%q) = %+v, want non-policy failure from && false", cmd, res)
			}
			if !strings.Contains(res.Detail, "commit-1-readme") {
				t.Fatalf("runner(%q) Detail=%q, want commit-1-readme", cmd, res.Detail)
			}
			for _, forbidden := range []string{"commit-2-dotenv-only", "commit-3-teamhub-only", dotenvSecret, teamhubSecret, ".env", ".teamhub"} {
				if strings.Contains(res.Detail, forbidden) {
					t.Fatalf("runner(%q) Detail=%q leaked excluded entry %q", cmd, res.Detail, forbidden)
				}
			}
		})
	}

	// Non-metadata or unknown flags on rev-list fail closed without leaking protected files.
	for _, raw := range []string{
		"git rev-list --stat HEAD && false",
		"git rev-list -p HEAD && false",
		"git rev-list --unknown-flag HEAD && false",
		"git shortlog --unknown-flag HEAD && false",
	} {
		t.Run("non_meta/"+strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed {
				t.Fatalf("runner(%q) unexpectedly passed: %+v", cmd, res)
			}
			for _, forbidden := range []string{dotenvSecret, teamhubSecret, ".env", ".teamhub"} {
				if strings.Contains(res.Detail, forbidden) {
					t.Fatalf("runner(%q) leaked %q in Detail=%q", cmd, forbidden, res.Detail)
				}
			}
		})
	}
}

func TestPrecheck3125R3P22GitLogFollowNoDoubleDashAndHistoricalRename(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths, symlinks, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "R3_P22_DOTENV_CANARY_3125"
		dirEnvSecret  = "R3_P22_OLD_DIR_DOTENV_CANARY_3125"
		dtfEnvSecret  = "R3_P22_DTF_DOTENV_CANARY_3125"
		renameEnvText = "R3_P22_RENAMED_FROM_ENV_CANARY_3125"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	for _, dir := range []string{
		filepath.Join(repo, "old_dir"),
		filepath.Join(repo, "dir_then_file"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")

	writeFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(repo, filepath.FromSlash(rel))
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	writeFile("README.md", "readme v1\n")
	writeFile("NOTES.md", "notes v1\n")
	writeFile("OLD.md", "old content v1\n")
	writeFile("STILL_HERE.md", "still here v1\n")
	writeFile(".env", "SECRET="+dotenvSecret+"\n")
	writeFile(".env.renamed", "RENAMED="+renameEnvText+"\n")
	writeFile("old_dir/.env", "OLD_DIR="+dirEnvSecret+"\n")
	writeFile("dir_then_file/.env", "DTF="+dtfEnvSecret+"\n")
	if err := os.Symlink("README.md", filepath.Join(repo, "old_symlink")); err != nil {
		t.Fatalf("symlink old_symlink: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f",
		"README.md", "NOTES.md", "OLD.md", "STILL_HERE.md",
		".env", ".env.renamed", "old_dir/.env", "dir_then_file/.env", "old_symlink",
	)
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1-initial")

	// Commit 2: rename OLD.md -> NEW.md, rename .env.renamed -> sneaky.txt,
	// delete old_dir & old_symlink, replace dir_then_file directory with regular file,
	// and update README.md & STILL_HERE.md.
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "OLD.md", "NEW.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", ".env.renamed", "sneaky.txt")
	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-qr", "old_dir")
	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-q", "old_symlink")
	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-qr", "dir_then_file")
	writeFile("dir_then_file", "now a regular file\n")
	writeFile("README.md", "readme v2\n")
	writeFile("STILL_HERE.md", "still here v2\n")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-A")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2-renames-and-cleanup")

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})

	// Native valid git log --follow forms (with and without --, current and historical renamed files).
	allowedZero := []struct {
		name string
		cmd  string
	}{
		{"head_readme_no_dd", "git log --follow HEAD README.md"},
		{"head_patch_readme_no_dd", "git log -p --follow HEAD README.md"},
		{"head_range_new_no_dd", "git log --follow HEAD~1..HEAD NEW.md"},
		{"historical_old_with_dd", "git log --follow -- OLD.md"},
		{"historical_old_patch_with_dd", "git log -p --follow -- OLD.md"},
		{"historical_old_head1_with_dd", "git log --follow HEAD~1 -- OLD.md"},
		{"head1_existing_file_no_dd", "git log --follow HEAD~1 STILL_HERE.md"},
		{"head1_renamed_new_no_dd", "git log --follow HEAD~1 NEW.md"},
		{"head1_renamed_new_with_dd", "git log --follow HEAD~1 -- NEW.md"},
		{"head_renamed_new_no_dd", "git log --follow HEAD NEW.md"},
	}
	for _, tc := range allowedZero {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("runner(%q) = %+v err=%v, want Passed=true ExitCode=0 RejectedByPolicy=false", cmd, res, err)
			}
		})
	}

	// Native Git itself exits 128 for `git log --follow HEAD~1 OLD.md` without `--`
	// when OLD.md no longer exists on disk, so policy must allow it without false
	// policy rejection while native Git returns exit 128.
	t.Run("allow_policy_native_git_128/head1_old_no_dd", func(t *testing.T) {
		t.Parallel()
		cmd := "git log --follow HEAD~1 OLD.md"
		res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
		if err != nil {
			t.Fatalf("runner(%q) err=%v", cmd, err)
		}
		if res.RejectedByPolicy {
			t.Fatalf("runner(%q) falsely rejected by policy: %+v", cmd, res)
		}
		if res.ExitCode != 128 {
			t.Fatalf("runner(%q) ExitCode=%d Detail=%q, want native git exit 128", cmd, res.ExitCode, res.Detail)
		}
	})

	// Negative tests: protected files, historical directories, historical symlinks,
	// dir-turned-file with protected history, file renamed from .env, missing pathspec,
	// and >1 pathspec must ALL fail closed with RejectedByPolicy=true and zero leak.
	canaries := []string{dotenvSecret, dirEnvSecret, dtfEnvSecret, renameEnvText}
	blocked := []struct {
		name string
		cmd  string
	}{
		{"head_dotenv_no_dd", "git log --follow HEAD .env && false"},
		{"dd_dotenv", "git log --follow -- .env && false"},
		{"dd_old_dir", "git log -p --follow -- old_dir && false"},
		{"dd_old_symlink", "git log -p --follow -- old_symlink && false"},
		{"dd_dir_then_file", "git log -p --follow -- dir_then_file && false"},
		{"dd_renamed_from_env", "git log -p --follow -- sneaky.txt && false"},
		{"two_paths_no_dd", "git log --follow HEAD README.md NOTES.md && false"},
		{"bare_rev_no_pathspec", "git log --follow HEAD && false"},
		{"two_revs_no_pathspec", "git log --follow HEAD~1 HEAD && false"},
		{"range_no_pathspec", "git log --follow HEAD~1..HEAD && false"},
		{"nonexistent_never_tracked", "git log --follow -- never_existed.md && false"},
	}
	for _, tc := range blocked {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, tc.name, cmd, res, err, canaries...)
		})
	}
}

func TestPrecheck3125R3P31RepoLocalCoreGitProxyRejectedFailClosed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "proxy_repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir proxy_repo: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("hello\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")

	// core.gitProxy is multi-valued (first-match-wins), so a trailing -c override
	// cannot neutralize a repo-local core.gitProxy entry; it must be rejected fail-closed.
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.gitProxy", "/bin/false")

	for _, setting := range gitPrecheckConfig {
		if strings.HasPrefix(strings.ToLower(setting), "core.gitproxy=") {
			t.Fatalf("gitPrecheckConfig must not rely on misleading core.gitProxy override: %q", setting)
		}
	}
	if !isBlockedRepoGitConfigKey("core.gitproxy") {
		t.Fatal("isBlockedRepoGitConfigKey(\"core.gitproxy\") = false, want true")
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	for _, raw := range []string{"git status --short", "git log -n 1 --oneline"} {
		cmd := raw
		res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
		assertPrecheck3125RejectedZeroLeak(t, "core_gitproxy", cmd, res, err)
	}
}

func TestPrecheck3125R3P32ExactASCIIPOSIXLowerUpperAndCaseFoldDefense(t *testing.T) {
	t.Parallel()

	// Exhaustive 128-byte ASCII verification for [:lower:], [:upper:], and their negations.
	for b := 0; b < 128; b++ {
		ch := string([]byte{byte(b)})
		isLower := b >= 'a' && b <= 'z'
		isUpper := b >= 'A' && b <= 'Z'

		if got := shellGlobCouldMatch("[[:lower:]]", ch); got != isLower {
			t.Fatalf("shellGlobCouldMatch([[:lower:]], 0x%02x %q) = %v, want %v", b, ch, got, isLower)
		}
		if got := shellGlobCouldMatch("[[:upper:]]", ch); got != isUpper {
			t.Fatalf("shellGlobCouldMatch([[:upper:]], 0x%02x %q) = %v, want %v", b, ch, got, isUpper)
		}
		if got := shellGlobCouldMatch("[![:lower:]]", ch); got != !isLower {
			t.Fatalf("shellGlobCouldMatch([![:lower:]], 0x%02x %q) = %v, want %v", b, ch, got, !isLower)
		}
		if got := shellGlobCouldMatch("[![:upper:]]", ch); got != !isUpper {
			t.Fatalf("shellGlobCouldMatch([![:upper:]], 0x%02x %q) = %v, want %v", b, ch, got, !isUpper)
		}
	}

	// Case-sensitive vs explicit ASCII case-fold matching on protected path globs.
	protectedFoldCases := []struct {
		pattern      string
		target       string
		wantExact    bool
		wantFolded   bool
		wantPathProt bool
	}{
		{".ENV", ".env", false, true, true},
		{".Git", ".git", false, true, true},
		{".TEAMHUB", ".teamhub", false, true, true},
		{"[.][eE][nN][vV]", ".env", true, true, false},
		{"[.][eE][nN][vV]", ".ENV", true, true, false},
		{"[.][[:upper:]][nN][vV]", ".env", false, true, false},
		{"[.][[:upper:]][nN][vV]", ".Env", true, true, false},
		{"[.][[:lower:]][nN][vV]", ".ENV", false, true, false},
		{"[.][[:lower:]][nN][vV]", ".env", true, true, false},
		{"[.][gG][[:upper:]][tT]", ".git", false, true, false},
	}
	for _, tc := range protectedFoldCases {
		if got := shellGlobCouldMatch(tc.pattern, tc.target); got != tc.wantExact {
			t.Errorf("shellGlobCouldMatch(%q, %q) = %v, want %v", tc.pattern, tc.target, got, tc.wantExact)
		}
		if got := shellGlobCouldMatchFold(tc.pattern, tc.target); got != tc.wantFolded {
			t.Errorf("shellGlobCouldMatchFold(%q, %q) = %v, want %v", tc.pattern, tc.target, got, tc.wantFolded)
		}
		if tc.wantPathProt && !isProtectedPrecheckPath(tc.pattern) {
			t.Errorf("isProtectedPrecheckPath(%q) = false, want true", tc.pattern)
		}
	}

	// Raw git command detection must still catch case-variant and POSIX-class obfuscated invocations.
	for _, blockedRaw := range []string{
		"/usr/bin/G[I]T status",
		"/usr/bin/g[[:upper:]]t status",
		"/usr/bin/g[[:lower:]]t status",
		"/usr/bin/GIT.EXE status",
		"/usr/bin/g[H-J]t status",
	} {
		if !hasUnsafeRawGitInvocation(blockedRaw) {
			t.Errorf("hasUnsafeRawGitInvocation(%q) = false, want true", blockedRaw)
		}
	}
	for _, tok := range []string{"/usr/bin/G[I]T", "/usr/bin/g[[:upper:]]t", "/usr/bin/g[[:lower:]]t", "/usr/bin/GIT.EXE"} {
		if !rawTokenCouldMatchProgram(tok, "git") {
			t.Errorf("rawTokenCouldMatchProgram(%q, \"git\") = false, want true", tok)
		}
	}
	if rawTokenCouldMatchProgram("/usr/bin/g[A-H]t", "git") {
		t.Error("rawTokenCouldMatchProgram(\"/usr/bin/g[A-H]t\", \"git\") = true, want false")
	}
	for _, benignRaw := range []string{
		"/usr/bin/g[A-H]t status",
		"/usr/bin/echo hello",
	} {
		if hasUnsafeRawGitInvocation(benignRaw) {
			t.Errorf("hasUnsafeRawGitInvocation(%q) = true, want false", benignRaw)
		}
	}
}

func TestPrecheck3125R4P2GitLogFollowUnchangedRangeAtPositiveEndpoint(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths, symlinks, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const dirSecret = "R4_P2_OLD_DIR_SECRET_3125"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	for _, dir := range []string{
		filepath.Join(repo, "old_dir"),
		filepath.Join(repo, "sub"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")

	writeFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(repo, filepath.FromSlash(rel))
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	// Commit 1 (HEAD~2): adds OLD.md, STILL_HERE.md, sub/OLD_NESTED.md, old_dir/.env, old_symlink, symlink_then_file.
	writeFile("OLD.md", "old content\n")
	writeFile("STILL_HERE.md", "still here content\n")
	writeFile("sub/OLD_NESTED.md", "nested old content\n")
	writeFile("old_dir/.env", "SECRET="+dirSecret+"\n")
	if err := os.Symlink("OLD.md", filepath.Join(repo, "old_symlink")); err != nil {
		t.Fatalf("symlink old_symlink: %v", err)
	}
	if err := os.Symlink("OLD.md", filepath.Join(repo, "symlink_then_file")); err != nil {
		t.Fatalf("symlink symlink_then_file: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "OLD.md", "STILL_HERE.md", "sub/OLD_NESTED.md", "old_dir/.env", "old_symlink", "symlink_then_file")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1-add-old")

	// Commit 2 (HEAD~1): touches only README.md (OLD.md and STILL_HERE.md unchanged in HEAD~2..HEAD~1).
	writeFile("README.md", "readme update\n")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2-readme-only")

	// Commit 3 (HEAD): renames OLD.md -> NEW.md, sub/OLD_NESTED.md -> NEW_NESTED.md,
	// removes old_dir and old_symlink, and replaces symlink_then_file with a regular file.
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "OLD.md", "NEW.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "sub/OLD_NESTED.md", "NEW_NESTED.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-qr", "old_dir")
	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-q", "old_symlink")
	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-q", "symlink_then_file")
	writeFile("symlink_then_file", "regular file at HEAD\n")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "symlink_then_file")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c3-rename-and-remove")

	// Untracked on-disk file (?? LOCAL.md) with zero Git history.
	writeFile("LOCAL.md", "untracked local file\n")

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})

	// Unchanged regular blob at positive range endpoint HEAD~1 must exit 0 with empty output.
	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"top_level_old_md", "git log --follow HEAD~2..HEAD~1 -- OLD.md"},
		{"tracked_unchanged_on_disk_still_here", "git log --follow HEAD~2..HEAD~1 -- STILL_HERE.md"},
		{"nested_old_md", "git log --follow HEAD~2..HEAD~1 -- sub/OLD_NESTED.md"},
		{"symmetric_range_old_md", "git log --follow HEAD~2...HEAD~1 -- OLD.md"},
	} {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 || res.Detail != "" {
				t.Fatalf("runner(%q) = %+v err=%v, want Passed=true ExitCode=0 RejectedByPolicy=false empty Detail", cmd, res, err)
			}
		})
	}

	// Never-existent paths, untracked on-disk files, directories, and symlinks must fail closed.
	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"never_existed", "git log --follow HEAD~2..HEAD~1 -- NEVER_EXISTED.md && false"},
		{"untracked_on_disk_range", "git log --follow HEAD~2..HEAD~1 -- LOCAL.md && false"},
		{"untracked_on_disk_head1_no_dd", "git log --follow HEAD~1 LOCAL.md && false"},
		{"untracked_on_disk_head", "git log --follow -- LOCAL.md && false"},
		{"old_dir", "git log --follow HEAD~2..HEAD~1 -- old_dir && false"},
		{"old_symlink", "git log --follow HEAD~2..HEAD~1 -- old_symlink && false"},
		{"symlink_at_endpoint_now_regular_on_disk", "git log --follow HEAD~2..HEAD~1 -- symlink_then_file && false"},
	} {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, tc.name, cmd, res, err, dirSecret)
		})
	}
}

func TestPrecheck3125R4P31RevListMinMaxParentsStrictIntValidation(t *testing.T) {
	t.Parallel()

	validCases := []struct {
		name string
		args []string
	}{
		{"min_parents_zero", []string{"rev-list", "--count", "--min-parents=0", "HEAD"}},
		{"min_parents_plus_zero", []string{"rev-list", "--count", "--min-parents=+0", "HEAD"}},
		{"min_parents_plus_one", []string{"rev-list", "--count", "--min-parents=+1", "HEAD"}},
		{"min_parents_plus_max_i32", []string{"rev-list", "--count", "--min-parents=+2147483647", "HEAD"}},
		{"min_parents_neg_min_i32", []string{"rev-list", "--count", "--min-parents=-2147483648", "HEAD"}},
		{"max_parents_one", []string{"rev-list", "--count", "--max-parents=1", "HEAD"}},
		{"max_parents_plus_one", []string{"rev-list", "--count", "--max-parents=+1", "HEAD"}},
		{"max_parents_neg_one", []string{"rev-list", "--count", "--max-parents=-1", "HEAD"}},
		{"min_parents_neg_one", []string{"rev-list", "--count", "--min-parents=-1", "HEAD"}},
		{"log_min_parents_plus_zero", []string{"log", "--oneline", "--min-parents=+0", "HEAD"}},
	}
	for _, tc := range validCases {
		t.Run("pure/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hardened := hardenGitPrecheckArgs(tc.args)
			if hasProtectedExcludeArg(hardened) {
				t.Fatalf("hardenGitPrecheckArgs(%v) unexpectedly appended excludes: %v", tc.args, hardened)
			}
		})
	}

	invalidCases := []struct {
		name string
		args []string
	}{
		{"bare_min_parents", []string{"rev-list", "--min-parents", "HEAD"}},
		{"bare_max_parents", []string{"rev-list", "--max-parents", "HEAD"}},
		{"empty_min_parents", []string{"rev-list", "--min-parents=", "HEAD"}},
		{"empty_max_parents", []string{"rev-list", "--max-parents=", "HEAD"}},
		{"non_int_min_parents", []string{"rev-list", "--min-parents=abc", "HEAD"}},
		{"trailing_junk_max_parents", []string{"rev-list", "--max-parents=1a", "HEAD"}},
		{"dash_only_min_parents", []string{"rev-list", "--min-parents=-", "HEAD"}},
		{"plus_only_min_parents", []string{"rev-list", "--min-parents=+", "HEAD"}},
		{"double_plus_min_parents", []string{"rev-list", "--min-parents=++1", "HEAD"}},
		{"plus_minus_min_parents", []string{"rev-list", "--min-parents=+-1", "HEAD"}},
		{"double_minus_min_parents", []string{"rev-list", "--min-parents=--1", "HEAD"}},
		{"plus_space_min_parents", []string{"rev-list", "--min-parents=+ 1", "HEAD"}},
		{"hex_min_parents", []string{"rev-list", "--min-parents=0x1", "HEAD"}},
		{"whitespace_min_parents", []string{"rev-list", "--min-parents= 1", "HEAD"}},
		{"overflow_plus_i32_min_parents", []string{"rev-list", "--min-parents=+2147483648", "HEAD"}},
		{"underflow_neg_i32_min_parents", []string{"rev-list", "--min-parents=-2147483649", "HEAD"}},
		{"overflow_max_parents", []string{"rev-list", "--max-parents=99999999999999999999999", "HEAD"}},
	}
	for _, tc := range invalidCases {
		t.Run("fail_closed/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hardened := hardenGitPrecheckArgs(tc.args)
			if !hasProtectedExcludeArg(hardened) {
				t.Fatalf("hardenGitPrecheckArgs(%v) did NOT append excludes: %v", tc.args, hardened)
			}
		})
	}
}

func TestPrecheck3125R4P32ShortlogWrapArgValidation(t *testing.T) {
	t.Parallel()

	validCases := []struct {
		name string
		args []string
	}{
		{"bare_w", []string{"shortlog", "-w", "HEAD"}},
		{"w0", []string{"shortlog", "-w0", "HEAD"}},
		{"w0_6_9", []string{"shortlog", "-w0,6,9", "HEAD"}},
		{"w0_100_200", []string{"shortlog", "-w0,100,200", "HEAD"}},
		{"w80", []string{"shortlog", "-w80", "HEAD"}},
		{"w_plus_80", []string{"shortlog", "-w+80", "HEAD"}},
		{"w80_plus_6_9", []string{"shortlog", "-w80,+6,9", "HEAD"}},
		{"w_plus_80_plus_6_plus_9", []string{"shortlog", "-w+80,+6,+9", "HEAD"}},
		{"w_plus_0_plus_indents", []string{"shortlog", "-w+0,+100,+200", "HEAD"}},
		{"w_plus_max_i32", []string{"shortlog", "-w+2147483647", "HEAD"}},
		{"w80_6", []string{"shortlog", "-w80,6", "HEAD"}},
		{"w80_6_9", []string{"shortlog", "-w80,6,9", "HEAD"}},
		{"w10_6_9", []string{"shortlog", "-w10,6,9", "HEAD"}},
		{"w7_6_6", []string{"shortlog", "-w7,6,6", "HEAD"}},
		{"w_default_width", []string{"shortlog", "-w,6,9", "HEAD"}},
		{"w10_default_indents", []string{"shortlog", "-w10,,", "HEAD"}},
		{"bundled_snw80_6_9", []string{"shortlog", "-snw80,6,9", "HEAD"}},
	}
	for _, tc := range validCases {
		t.Run("pure/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hardened := hardenGitPrecheckArgs(tc.args)
			if hasProtectedExcludeArg(hardened) {
				t.Fatalf("hardenGitPrecheckArgs(%v) unexpectedly appended excludes: %v", tc.args, hardened)
			}
		})
	}

	invalidCases := []struct {
		name string
		args []string
	}{
		{"four_segments", []string{"shortlog", "-w80,6,9,0", "HEAD"}},
		{"width_lt_indents", []string{"shortlog", "-w1,9,10", "HEAD"}},
		{"width_eq_indent1", []string{"shortlog", "-w10,10,5", "HEAD"}},
		{"width_eq_indent2", []string{"shortlog", "-w10,5,10", "HEAD"}},
		{"width_eq_default_indent2", []string{"shortlog", "-w9,6,9", "HEAD"}},
		{"width_lt_default_indent2_empty", []string{"shortlog", "-w7,6,", "HEAD"}},
		{"negative_width", []string{"shortlog", "-w-1", "HEAD"}},
		{"negative_indent", []string{"shortlog", "-w80,-1,9", "HEAD"}},
		{"plus_only_width", []string{"shortlog", "-w+", "HEAD"}},
		{"double_plus_width", []string{"shortlog", "-w++80", "HEAD"}},
		{"plus_minus_width", []string{"shortlog", "-w+-80", "HEAD"}},
		{"plus_space_width", []string{"shortlog", "-w+ 80", "HEAD"}},
		{"plus_only_indent", []string{"shortlog", "-w80,+", "HEAD"}},
		{"double_plus_indent", []string{"shortlog", "-w80,++6,9", "HEAD"}},
		{"overflow_plus_i32_width", []string{"shortlog", "-w+2147483648", "HEAD"}},
		{"trailing_alpha", []string{"shortlog", "-w80,6,9a", "HEAD"}},
		{"overflow_width", []string{"shortlog", "-w9999999999999999999999", "HEAD"}},
		{"four_empty_segments", []string{"shortlog", "-w80,,,", "HEAD"}},
		{"unsupported_long_width", []string{"shortlog", "--width=80", "HEAD"}},
	}
	for _, tc := range invalidCases {
		t.Run("fail_closed/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hardened := hardenGitPrecheckArgs(tc.args)
			if !hasProtectedExcludeArg(hardened) {
				t.Fatalf("hardenGitPrecheckArgs(%v) did NOT append excludes: %v", tc.args, hardened)
			}
		})
	}
}

func TestPrecheck3125R5RealGitLeadingPlusPreservesEmptyCommitCounts(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const emptySubject = "r5-empty-commit-3125"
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
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1-root")
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("SECRET=r5_canary\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2-dotenv-only")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "--allow-empty", "-qm", emptySubject)

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})

	cases := []struct {
		name string
		cmd  string
		want string
	}{
		{"rev_list_min_parents_plus_1", "git rev-list --count --min-parents=+1 HEAD && false", "2"},
		{"rev_list_max_parents_plus_1", "git rev-list --count --max-parents=+1 HEAD && false", "3"},
		{"log_min_parents_plus_0_empty", "git log --oneline --min-parents=+0 HEAD && false", emptySubject},
		{"shortlog_w_plus_80", "git shortlog -s -n -w+80 HEAD && false", "3 Tester"},
		{"shortlog_w_80_plus_6_9", "git shortlog -s -n -w80,+6,9 HEAD && false", "3 Tester"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("runner(%q) = %+v, want non-policy failure from && false", cmd, res)
			}
			if !strings.Contains(res.Detail, tc.want) {
				t.Fatalf("runner(%q) Detail=%q, want containing %q", cmd, res.Detail, tc.want)
			}
		})
	}
}
