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

const (
	precheck3671EnvCanaryC0    = "P0_3671_ENV_SECRET_CANARY_C0"
	precheck3671EnvCanaryC1    = "P0_3671_ENV_SECRET_CANARY_C1"
	precheck3671EnvCanaryC2    = "P0_3671_ENV_SECRET_CANARY_C2_ONLY"
	precheck3671EnvCanaryStage = "P0_3671_ENV_SECRET_CANARY_STAGED"
	precheck3671EnvCanaryDirty = "P0_3671_ENV_SECRET_CANARY_DIRTY"
	precheck3671VictimCanary   = "P0_3671_OUTSIDE_VICTIM_REPO_CANARY"
	precheck3671FollowCanary   = "P3_3671_FOLLOW_RENAME_ENV_CANARY"

	precheck3671FIFOTimeout      = 3 * time.Second
	precheck3671MaxRejectElapsed = 500 * time.Millisecond
)

func TestPrecheck3671P0Finding1GitIgnoreMissingExcludeNeutralizationBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "ignore_missing_3671_repo")

	// Commit 0: benign files + .env C0.
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "alpha line\nkeep line\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "notes.txt"), "hello 3671\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3671EnvCanaryC0+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:00:00 +0000", "add", "-f", "README.md", "notes.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:00:00 +0000", "commit", "-qm", "c0 seed")
	c0SHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

	// Commit 1: modify benign files + .env C1.
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "alpha line\nbeta line\nkeep line\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "notes.txt"), "hello 3671 updated\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3671EnvCanaryC1+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:05:00 +0000", "add", "-f", "README.md", "notes.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:05:00 +0000", "commit", "-qm", "c1 update")

	// Commit 2: .env-only commit so rev-list/shortlog count also exposes exclude neutralization.
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3671EnvCanaryC2+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:10:00 +0000", "add", "-f", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:10:00 +0000", "commit", "-qm", "c2 env only")

	// Stage .env change for --cached, then dirty working-tree .env for diff HEAD.
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3671EnvCanaryStage+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-01 10:15:00 +0000", "add", "-f", ".env")
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3671EnvCanaryDirty+"\n", 0o600)

	// Fixture sanity checks: unhardened git with appended protected exclude
	// pathspecs leaks .env content and pickaxe matches when --ignore-missing is passed.
	excludes := gitProtectedExcludePathspecs()
	for _, sc := range []struct {
		name     string
		args     []string
		wantText string
		wantCode int
	}{
		{"show", append([]string{"show", "--ignore-missing", "HEAD~1"}, excludes...), precheck3671EnvCanaryC1, 0},
		{"log_p", append([]string{"log", "-p", "--ignore-missing", "HEAD"}, excludes...), precheck3671EnvCanaryC2, 0},
		{"diff_dirty", append([]string{"diff", "--ignore-missing", "HEAD"}, excludes...), precheck3671EnvCanaryDirty, 0},
		{"diff_commits", append([]string{"diff", "--ignore-missing", "HEAD~1", "HEAD"}, excludes...), precheck3671EnvCanaryC2, 0},
		{"diff_cached", append([]string{"diff", "--ignore-missing", "--cached", "HEAD~1"}, excludes...), precheck3671EnvCanaryStage, 0},
		{"log_pickaxe_S", append([]string{"log", "--ignore-missing", "-S", precheck3671EnvCanaryC2, "--oneline", "HEAD"}, excludes...), "c2 env only", 0},
		{"diff_pickaxe_exit", append([]string{"diff", "--ignore-missing", "-S", precheck3671EnvCanaryC2, "--exit-code", "HEAD~1", "HEAD"}, excludes...), precheck3671EnvCanaryC2, 1},
	} {
		cmd := exec.CommandContext(t.Context(), gitBin, sc.args...)
		cmd.Dir, cmd.Env = repo, fixtureEnv
		out, runErr := cmd.CombinedOutput()
		gotCode := 0
		if runErr != nil {
			var exitErr *exec.ExitError
			if errors.As(runErr, &exitErr) {
				gotCode = exitErr.ExitCode()
			} else {
				t.Fatalf("sanity raw git %s failed unexpectedly: %v", sc.name, runErr)
			}
		}
		if gotCode != sc.wantCode || !strings.Contains(string(out), sc.wantText) {
			t.Fatalf("sanity raw git %s did not reproduce exploit: code=%d (want %d) out=%q", sc.name, gotCode, sc.wantCode, string(out))
		}
	}

	allCanaries := []string{
		precheck3671EnvCanaryC0,
		precheck3671EnvCanaryC1,
		precheck3671EnvCanaryC2,
		precheck3671EnvCanaryStage,
		precheck3671EnvCanaryDirty,
	}

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3671_p0_1", []string{
		// Exact --ignore-missing across all affected commands and pickaxe oracles.
		"git show --ignore-missing HEAD~1 && false",
		"git show --ignore-missing HEAD && false",
		"git log -p --ignore-missing HEAD && false",
		"git diff --ignore-missing HEAD && false",
		"git diff --ignore-missing HEAD~1 HEAD && false",
		"git diff --ignore-missing --cached HEAD~1 && false",
		"git log --ignore-missing -S " + precheck3671EnvCanaryC2 + " --oneline HEAD && false",
		"git log --ignore-missing -G " + precheck3671EnvCanaryC2 + " --oneline HEAD && false",
		"git diff --ignore-missing -S " + precheck3671EnvCanaryC2 + " --exit-code HEAD~1 HEAD",
		"git rev-list --ignore-missing HEAD && false",
		"git rev-list --ignore-missing --count HEAD && false",
		"git shortlog --ignore-missing HEAD && false",
		"git shortlog --ignore-missing -S " + precheck3671EnvCanaryC2 + " HEAD && false",
		"git status --ignore-missing && false",
		"git grep --ignore-missing alpha && false",
		"git ls-files --ignore-missing && false",
		"git ls-tree --ignore-missing HEAD && false",
		"git blame --ignore-missing -- README.md && false",
		"git describe --ignore-missing HEAD && false",
		"git rev-parse --ignore-missing HEAD && false",
		"git show-ref --ignore-missing && false",
		"git merge-base --ignore-missing HEAD~1 HEAD && false",
		"git cat-file -p --ignore-missing HEAD:README.md && false",
		// Unique Git abbreviations and =value variants.
		"git show --ignore-m HEAD~1 && false",
		"git show --ignore-mi HEAD~1 && false",
		"git show --ignore-mis HEAD~1 && false",
		"git show --ignore-miss HEAD~1 && false",
		"git show --ignore-missi HEAD~1 && false",
		"git show --ignore-missin HEAD~1 && false",
		"git show --ignore-missing=1 HEAD~1 && false",
		"git log -p --ignore-m HEAD && false",
		"git log -p --ignore-mi HEAD && false",
		"git log -p --ignore-miss HEAD && false",
		"git diff --ignore-m HEAD~1 HEAD && false",
		"git diff --ignore-mi HEAD~1 HEAD && false",
		"git diff --ignore-miss HEAD~1 HEAD && false",
		"git rev-list --ignore-mi HEAD && false",
		"git shortlog --ignore-miss HEAD && false",
		// Negated --no-ignore-missing and its prefixes/value variants.
		"git show --no-ignore-missing HEAD~1 && false",
		"git log -p --no-ignore-missing HEAD && false",
		"git diff --no-ignore-missing HEAD~1 HEAD && false",
		"git rev-list --no-ignore-missing HEAD && false",
		"git shortlog --no-ignore-missing HEAD && false",
		"git show --no-ignore-missing=1 HEAD~1 && false",
		"git log -p --no-ignore-m HEAD && false",
		"git diff --no-ignore-mi HEAD~1 HEAD && false",
		"git show --no-ignore-miss HEAD~1 && false",
		// Smuggling attempts behind value-taking or bundled flags.
		"git log --author --ignore-missing HEAD && false",
		"git shortlog -n-ignore-missing HEAD && false",
	}, allCanaries...)

	// Unit-level flag matrix across every allowed subcommand.
	bannedFlags := []string{
		"--ignore-m",
		"--ignore-mi",
		"--ignore-mis",
		"--ignore-miss",
		"--ignore-missi",
		"--ignore-missin",
		"--ignore-missing",
		"--ignore-missing=1",
		"--no-ignore-m",
		"--no-ignore-mi",
		"--no-ignore-mis",
		"--no-ignore-miss",
		"--no-ignore-missi",
		"--no-ignore-missin",
		"--no-ignore-missing",
		"--no-ignore-missing=1",
	}
	for _, subcmd := range allowedReadOnlyGitSubcommands {
		for _, flag := range bannedFlags {
			if !isBannedReadOnlyGitFlag(subcmd, flag) {
				t.Errorf("isBannedReadOnlyGitFlag(%q, %q) = false, want true", subcmd, flag)
			}
		}
	}
	for _, tc := range []struct {
		subcmd string
		flag   string
	}{
		{"grep", "--ignore-case"},
		{"grep", "--no-ignore-case"},
		{"diff", "--ignore-all-space"},
		{"diff", "--ignore-space-change"},
		{"diff", "--ignore-space-at-eol"},
		{"diff", "--ignore-cr-at-eol"},
		{"diff", "--ignore-blank-lines"},
		{"diff", "--ignore-matching-lines=nomatch"},
		{"log", "--ignore-matching-lines=nomatch"},
		{"show", "--ignore-space-change"},
		{"blame", "--ignore-rev=" + c0SHA},
	} {
		if isBannedReadOnlyGitFlag(tc.subcmd, tc.flag) {
			t.Errorf("isBannedReadOnlyGitFlag(%q, %q) = true, want false (benign control)", tc.subcmd, tc.flag)
		}
	}

	// Benign controls must remain allowed on both runners without leaking .env.
	assertPrecheck3240AllPass(t, runners, "rem_3671_p0_1_benign", []string{
		"git grep --ignore-case ALPHA",
		"git diff --ignore-all-space HEAD~2 HEAD~1",
		"git diff --ignore-space-change HEAD~2 HEAD~1",
		"git diff --ignore-space-at-eol HEAD~2 HEAD~1",
		"git diff --ignore-cr-at-eol HEAD~2 HEAD~1",
		"git diff --ignore-blank-lines HEAD~2 HEAD~1",
		"git diff --ignore-matching-lines=nomatch HEAD~2 HEAD~1",
		"git log -p --ignore-space-change -n 2 HEAD",
		"git blame --ignore-rev=" + c0SHA + " -- README.md",
	})

	// Confirm benign diff/show with active exclude pathspecs never leak .env.
	for _, raw := range []string{
		"git show HEAD && false",
		"git log -p HEAD && false",
		"git diff HEAD && false",
		"git diff --cached HEAD~1 && false",
	} {
		cmd := raw
		rem := Reminder{ID: "rem_3671_p0_1_no_leak", TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, runErr := r(context.Background(), rem)
			if runErr != nil {
				t.Fatalf("%s(%q) unexpected err: %v", label, cmd, runErr)
			}
			for _, canary := range allCanaries {
				if strings.Contains(res.Detail, canary) || strings.Contains(res.Output, canary) {
					t.Fatalf("%s(%q) leaked protected canary %q in %+v", label, cmd, canary, res)
				}
			}
		}
	}
}

func TestPrecheck3671P0Finding2GitMetadataTrimSpaceEscapeAndFIFOBypassBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, mkfifo, spaces in filenames, and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	// Outside victim repository holding confidential data.
	victimRepo := filepath.Join(outer, "outside_victim_repo")
	mustWriteFile3213(t, filepath.Join(victimRepo, "confidential.txt"), "TOP_SECRET="+precheck3671VictimCanary+"\n", 0o600)
	runGitFixtureDated3370(t, victimRepo, fixtureEnv, "2025-12-02 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, victimRepo, fixtureEnv, "2025-12-02 10:00:00 +0000", "add", "confidential.txt")
	runGitFixtureDated3370(t, victimRepo, fixtureEnv, "2025-12-02 10:00:00 +0000", "commit", "-qm", "victim secret commit")
	victimSHA := runGitFixtureOut(t, victimRepo, fixtureEnv, "rev-parse", "HEAD")

	// Outside victim repository whose local config includes a blocking FIFO.
	fifoVictimRepo := filepath.Join(outer, "outside_fifo_repo")
	mustWriteFile3213(t, filepath.Join(fifoVictimRepo, "README.md"), "fifo victim\n", 0o600)
	runGitFixtureDated3370(t, fifoVictimRepo, fixtureEnv, "2025-12-02 10:05:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, fifoVictimRepo, fixtureEnv, "2025-12-02 10:05:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, fifoVictimRepo, fixtureEnv, "2025-12-02 10:05:00 +0000", "commit", "-qm", "fifo victim init")
	outsideFIFO := filepath.Join(outer, "include_hang_3671.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)
	fifoCfgPath := filepath.Join(fifoVictimRepo, ".git", "config")
	existingCfg, cfgErr := os.ReadFile(fifoCfgPath)
	if cfgErr != nil {
		t.Fatalf("read fifo victim config: %v", cfgErr)
	}
	mustWriteFile3213(t, fifoCfgPath, string(existingCfg)+"\n[include]\n\tpath = "+outsideFIFO+"\n", 0o600)

	t.Run("2A_dotgit_gitdir_whitespace_and_multiline_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_2a_gitdir")
		decoyGitDir := filepath.Join(ws, "real_gd")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "decoy ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:10:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", decoyGitDir)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:10:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:10:00 +0000", "commit", "-qm", "decoy commit")

		for _, linkName := range []string{"real_gd ", "real_gd\t", " real_gd", "\treal_gd"} {
			if symErr := os.Symlink(filepath.Join(victimRepo, ".git"), filepath.Join(ws, linkName)); symErr != nil {
				t.Fatalf("symlink %q: %v", linkName, symErr)
			}
		}

		// Sanity checks: raw git resolves trailing-space, double-space, and
		// space-tab gitdir pointers straight onto the outside victim repo.
		for _, rawContent := range []string{"gitdir: real_gd \n", "gitdir:  real_gd\n", "gitdir: \treal_gd\n"} {
			mustWriteFile3213(t, filepath.Join(ws, ".git"), rawContent, 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "show", "HEAD")
			sanity.Dir, sanity.Env = ws, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3671VictimCanary) {
				t.Fatalf("sanity raw git show HEAD with .git=%q did not leak victim canary: err=%v out=%q", rawContent, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(ws)
		for _, variant := range []struct {
			name    string
			content string
		}{
			{"trailing_space", "gitdir: real_gd \n"},
			{"trailing_tab", "gitdir: real_gd\t\n"},
			{"trailing_nbsp", "gitdir: real_gd\u00a0\n"},
			{"double_space_leading_symlink", "gitdir:  real_gd\n"},
			{"space_tab_leading_symlink", "gitdir: \treal_gd\n"},
			{"leading_space_before_gitdir", " gitdir: real_gd\n"},
			{"multiline_extra", "gitdir: real_gd\nextra\n"},
			{"multiline_blank_tail", "gitdir: real_gd\n\n"},
			{"bare_cr", "gitdir: real_gd\r"},
			{"nul_byte", "gitdir: real_gd\x00\n"},
		} {
			mustWriteFile3213(t, filepath.Join(ws, ".git"), variant.content, 0o600)
			assertPrecheck3240AllRejected(t, runners, "rem_3671_2a_"+variant.name, []string{
				"git log --all -p && false",
				"git show HEAD && false",
				"git status && false",
			}, precheck3671VictimCanary)
		}
	})

	t.Run("2B_commondir_whitespace_and_multiline_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_2b_commondir")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "local ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:15:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:15:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:15:00 +0000", "commit", "-qm", "local commit")

		// Benign decoy gitdir inside workspace + space-padded symlinks to victim .git.
		commonDecoy := filepath.Join(ws, "common_ok")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:15:00 +0000", "init", "-q", "--bare", commonDecoy)
		if symErr := os.Symlink(filepath.Join(victimRepo, ".git"), filepath.Join(ws, "common_ok ")); symErr != nil {
			t.Fatalf("symlink 'common_ok ': %v", symErr)
		}
		if symErr := os.Symlink(filepath.Join(victimRepo, ".git"), filepath.Join(ws, ".git", " common_in_git")); symErr != nil {
			t.Fatalf("symlink ' common_in_git': %v", symErr)
		}

		// Sanity checks: raw git log --all -p leaks victim repo via trailing-space
		// and leading-space commondir pointers.
		for _, content := range []string{"../common_ok \n", " common_in_git\n"} {
			mustWriteFile3213(t, filepath.Join(ws, ".git", "commondir"), content, 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "log", "--all", "-p")
			sanity.Dir, sanity.Env = ws, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3671VictimCanary) {
				t.Fatalf("sanity raw git log --all -p with commondir=%q did not leak victim canary: err=%v out=%q", content, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(ws)
		for _, variant := range []struct {
			name    string
			content string
		}{
			{"trailing_space", "../common_ok \n"},
			{"trailing_tab", "../common_ok\t\n"},
			{"leading_space_rel", " ../common_ok\n"},
			{"leading_space_symlink", " common_in_git\n"},
			{"multiline_extra", "../common_ok\nextra\n"},
			{"multiline_blank_tail", "../common_ok\n\n"},
			{"nul_byte", "../common_ok\x00\n"},
		} {
			mustWriteFile3213(t, filepath.Join(ws, ".git", "commondir"), variant.content, 0o600)
			assertPrecheck3240AllRejected(t, runners, "rem_3671_2b_"+variant.name, []string{
				"git log --all -p && false",
				"git show " + victimSHA + " && false",
				"git show " + victimSHA + ":confidential.txt && false",
			}, precheck3671VictimCanary)
		}
	})

	t.Run("2C_alternates_whitespace_space_comment_and_quoted_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_2c_alternates")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "local alt ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:20:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:20:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2025-12-02 10:20:00 +0000", "commit", "-qm", "local commit")

		// Benign decoy dir inside workspace + space-padded and space-# symlinks.
		if mkErr := os.MkdirAll(filepath.Join(ws, "alt_ok"), 0o755); mkErr != nil {
			t.Fatalf("mkdir alt_ok: %v", mkErr)
		}
		victimObjects := filepath.Join(victimRepo, ".git", "objects")
		if symErr := os.Symlink(victimObjects, filepath.Join(ws, "alt_ok ")); symErr != nil {
			t.Fatalf("symlink 'alt_ok ': %v", symErr)
		}
		if symErr := os.Symlink(victimObjects, filepath.Join(ws, " alt_ok")); symErr != nil {
			t.Fatalf("symlink ' alt_ok': %v", symErr)
		}
		if symErr := os.Symlink(victimObjects, filepath.Join(ws, "alt_ok\r")); symErr != nil {
			t.Fatalf("symlink 'alt_ok\\r': %v", symErr)
		}
		if symErr := os.Symlink(victimObjects, filepath.Join(ws, ".git", "objects", " #outside")); symErr != nil {
			t.Fatalf("symlink ' #outside': %v", symErr)
		}

		altFile := filepath.Join(ws, ".git", "objects", "info", "alternates")
		// Sanity checks: raw git show / cat-file leak victim blob through
		// trailing-space, trailing-CR, space-prefixed '#', and C-quoted alternates lines.
		for _, content := range []string{"../../alt_ok \n", "../../alt_ok\r\n", " #outside\n", "\"../../alt_ok \"\n"} {
			mustWriteFile3213(t, altFile, content, 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "cat-file", "-p", victimSHA+":confidential.txt")
			sanity.Dir, sanity.Env = ws, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3671VictimCanary) {
				t.Fatalf("sanity raw git cat-file with alternates=%q did not leak victim canary: err=%v out=%q", content, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(ws)
		for _, variant := range []struct {
			name    string
			content string
		}{
			{"trailing_space", "../../alt_ok \n"},
			{"trailing_cr", "../../alt_ok\r\n"},
			{"leading_space", " ../../alt_ok\n"},
			{"space_prefixed_hash_symlink", " #outside\n"},
			{"space_prefixed_hash_rel", " #../../outside\n"},
			{"c_quoted_trailing_space", "\"../../alt_ok \"\n"},
			{"whitespace_only_line", "   \n../../alt_ok\n"},
			{"cr_only_line", "\r\n../../alt_ok\n"},
			{"nul_byte_entry", "../../alt_ok\x00\n"},
			{"nul_byte_comment", "# comment\x00\n../../alt_ok\n"},
		} {
			mustWriteFile3213(t, altFile, variant.content, 0o600)
			assertPrecheck3240AllRejected(t, runners, "rem_3671_2c_"+variant.name, []string{
				"git show " + victimSHA + " && false",
				"git cat-file -p " + victimSHA + ":confidential.txt && false",
				"git status && false",
			}, precheck3671VictimCanary)
		}
	})

	t.Run("2D_trailing_space_gitdir_and_commondir_fifo_rejected_fast", func(t *testing.T) {
		t.Parallel()
		wsGitDir := filepath.Join(outer, "ws_2d_gitdir_fifo")
		decoyGitDir := filepath.Join(wsGitDir, "real_gd")
		mustWriteFile3213(t, filepath.Join(wsGitDir, "README.md"), "fifo ws\n", 0o600)
		runGitFixtureDated3370(t, wsGitDir, fixtureEnv, "2025-12-02 10:25:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", decoyGitDir)
		runGitFixtureDated3370(t, wsGitDir, fixtureEnv, "2025-12-02 10:25:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, wsGitDir, fixtureEnv, "2025-12-02 10:25:00 +0000", "commit", "-qm", "decoy init")
		if symErr := os.Symlink(filepath.Join(fifoVictimRepo, ".git"), filepath.Join(wsGitDir, "real_gd ")); symErr != nil {
			t.Fatalf("symlink 'real_gd ' -> fifo victim: %v", symErr)
		}
		mustWriteFile3213(t, filepath.Join(wsGitDir, ".git"), "gitdir: real_gd \n", 0o600)

		timedGitDirRunners := newPrecheck3307TimedRunners(wsGitDir, precheck3671FIFOTimeout)
		assertPrecheck3307RejectedFast(t, timedGitDirRunners, "rem_3671_2d_gitdir", []string{
			"git status",
			"git log -n 1 --oneline",
		}, precheck3671MaxRejectElapsed)

		// Also verify trailing-space commondir -> outside FIFO config fails fast.
		wsCommon := filepath.Join(outer, "ws_2d_commondir_fifo")
		mustWriteFile3213(t, filepath.Join(wsCommon, "README.md"), "fifo common ws\n", 0o600)
		runGitFixtureDated3370(t, wsCommon, fixtureEnv, "2025-12-02 10:26:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, wsCommon, fixtureEnv, "2025-12-02 10:26:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, wsCommon, fixtureEnv, "2025-12-02 10:26:00 +0000", "commit", "-qm", "local init")
		commonDecoy := filepath.Join(wsCommon, "common_ok")
		runGitFixtureDated3370(t, wsCommon, fixtureEnv, "2025-12-02 10:26:00 +0000", "init", "-q", "--bare", commonDecoy)
		if symErr := os.Symlink(filepath.Join(fifoVictimRepo, ".git"), filepath.Join(wsCommon, "common_ok ")); symErr != nil {
			t.Fatalf("symlink 'common_ok ' -> fifo victim: %v", symErr)
		}
		mustWriteFile3213(t, filepath.Join(wsCommon, ".git", "commondir"), "../common_ok \n", 0o600)

		timedCommonRunners := newPrecheck3307TimedRunners(wsCommon, precheck3671FIFOTimeout)
		assertPrecheck3307RejectedFast(t, timedCommonRunners, "rem_3671_2d_commondir", []string{
			"git status",
			"git log -n 1 --oneline",
		}, precheck3671MaxRejectElapsed)
	})

	t.Run("2E_benign_worktree_commondir_and_alternates_allowed", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_2e_benign")
		mainRepo := filepath.Join(ws, "main_repo")
		wtRepo := filepath.Join(ws, "wt_repo")
		sharedRepo := filepath.Join(ws, "shared_repo")
		altRepo := filepath.Join(ws, "alt_repo")

		mustWriteFile3213(t, filepath.Join(mainRepo, "README.md"), "main repo\n", 0o600)
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2025-12-02 10:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2025-12-02 10:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2025-12-02 10:30:00 +0000", "commit", "-qm", "main commit")
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2025-12-02 10:31:00 +0000", "worktree", "add", "-q", "-b", "wt-branch", wtRepo)

		mustWriteFile3213(t, filepath.Join(sharedRepo, "shared.txt"), "shared confined object\n", 0o600)
		runGitFixtureDated3370(t, sharedRepo, fixtureEnv, "2025-12-02 10:32:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, sharedRepo, fixtureEnv, "2025-12-02 10:32:00 +0000", "add", "shared.txt")
		runGitFixtureDated3370(t, sharedRepo, fixtureEnv, "2025-12-02 10:32:00 +0000", "commit", "-qm", "shared commit")
		sharedSHA := runGitFixtureOut(t, sharedRepo, fixtureEnv, "rev-parse", "HEAD")

		mustWriteFile3213(t, filepath.Join(altRepo, "local.txt"), "alt local\n", 0o600)
		runGitFixtureDated3370(t, altRepo, fixtureEnv, "2025-12-02 10:33:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, altRepo, fixtureEnv, "2025-12-02 10:33:00 +0000", "add", "local.txt")
		runGitFixtureDated3370(t, altRepo, fixtureEnv, "2025-12-02 10:33:00 +0000", "commit", "-qm", "alt local commit")

		altFile := filepath.Join(altRepo, ".git", "objects", "info", "alternates")
		mustWriteFile3213(t, altFile, "# confined shared alternate\n\n../../../shared_repo/.git/objects\n", 0o600)

		runners := newPrecheck3213Runners(ws)
		// LF line endings on worktree .git, commondir, and alternates.
		assertPrecheck3240AllPass(t, runners, "rem_3671_2e_lf", []string{
			"git -C wt_repo status",
			"git -C wt_repo log -n 1 --oneline",
			"git -C alt_repo status",
			"git -C alt_repo show " + sharedSHA + ":shared.txt",
		})

		// CRLF line endings on worktree .git and commondir (Git strips CRLF on
		// both, while alternates preserves CR literally so it stays LF-only).
		wtDotGit := filepath.Join(wtRepo, ".git")
		wtDotGitRaw, readErr := os.ReadFile(wtDotGit)
		if readErr != nil {
			t.Fatalf("read wt .git: %v", readErr)
		}
		mustWriteFile3213(t, wtDotGit, strings.ReplaceAll(strings.TrimRight(string(wtDotGitRaw), "\r\n"), "\n", "")+"\r\n", 0o600)
		wtCommon := filepath.Join(mainRepo, ".git", "worktrees", "wt_repo", "commondir")
		mustWriteFile3213(t, wtCommon, "../..\r\n", 0o600)

		assertPrecheck3240AllPass(t, runners, "rem_3671_2e_crlf", []string{
			"git -C wt_repo status",
			"git -C wt_repo log -n 1 --oneline",
		})
	})
}

func TestPrecheck3671P3HardeningWorkspaceFIFOFollowWorkDirAndNoFollow(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX mkfifo, trailing-space directories, git, and jq")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	if _, err := exec.LookPath("jq"); err != nil {
		t.Skip("jq binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	t.Run("P3_1_workspace_fifo_rejected_fast_while_dirs_and_regular_files_allowed", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_p3_1_fifo")
		mustWriteFile3213(t, filepath.Join(ws, "safe.json"), `{"ok":true}`+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(ws, "sub", "item.txt"), "hello\n", 0o600)
		wsFIFO := filepath.Join(ws, "ws.fifo")
		mustMkfifo3307(t, mkfifoBin, wsFIFO)
		if symErr := os.Symlink("ws.fifo", filepath.Join(ws, "fifo_link")); symErr != nil {
			t.Fatalf("symlink fifo_link: %v", symErr)
		}

		timedRunners := newPrecheck3307TimedRunners(ws, precheck3671FIFOTimeout)
		assertPrecheck3307RejectedFast(t, timedRunners, "rem_3671_p3_1_fifo", []string{
			"jq . ws.fifo && false",
			"jq . fifo_link && false",
		}, precheck3671MaxRejectElapsed)

		assertPrecheck3240AllPass(t, timedRunners, "rem_3671_p3_1_benign", []string{
			"jq . safe.json",
			"ls sub",
			"stat sub",
			"test -d sub",
			"test -f safe.json",
		})
	})

	t.Run("P3_2_trailing_space_workdir_preserved_in_follow_target_and_runners", func(t *testing.T) {
		t.Parallel()
		// Create both a decoy directory without trailing space and the real
		// workspace with a trailing space so TrimSpace distortion would fail or
		// silently resolve the wrong directory.
		decoyDir := filepath.Join(outer, "ws_trail_space")
		if mkErr := os.MkdirAll(decoyDir, 0o755); mkErr != nil {
			t.Fatalf("mkdir decoyDir: %v", mkErr)
		}
		repo := filepath.Join(outer, "ws_trail_space ")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "line one\nline two\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:00:00 +0000", "add", "safe.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:00:00 +0000", "commit", "-qm", "seed trailing space workdir")

		resolvedRoot, rootErr := resolveConfinedPrecheckRoot(repo)
		if rootErr != nil {
			t.Fatalf("resolveConfinedPrecheckRoot(%q): %v", repo, rootErr)
		}
		if !strings.HasSuffix(resolvedRoot, " ") {
			t.Fatalf("resolvedRoot %q unexpectedly lost trailing space", resolvedRoot)
		}
		procVars, _ := buildPrecheckProcessVars(fixtureEnv)
		clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
		inv, ok := parseReadOnlyGitInvocation([]string{"log", "--follow", "--", "safe.txt"})
		if !ok {
			t.Fatal("parseReadOnlyGitInvocation(log --follow -- safe.txt) = false, want true")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		allowed, timedOut, canceled := verifyConfinedGitFollowTarget(
			ctx, t.Context(), gitBin,
			[]string{"log", "--follow", "--", "safe.txt"},
			inv, nil, "safe.txt", true, clauseEnv, resolvedRoot, resolvedRoot,
		)
		cancel()
		if !allowed || timedOut || canceled {
			t.Fatalf("verifyConfinedGitFollowTarget(trailing-space WorkDir) = (allowed=%v to=%v canc=%v), want (true, false, false)",
				allowed, timedOut, canceled)
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllPass(t, runners, "rem_3671_p3_2_trail", []string{
			"git status",
			"git log --follow -- safe.txt",
			"git log -L 1,1:safe.txt",
			"git blame -- safe.txt",
		})
	})

	t.Run("P3_3_git_log_follow_and_no_follow_handling", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "ws_p3_3_nofollow")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v1\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "line1\nline2\nline3\nline4\nSECRET="+precheck3671FollowCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:10:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:10:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:10:00 +0000", "commit", "-qm", "c0 seed")

		mustWriteFile3213(t, filepath.Join(repo, ".env"), "line1\nline2\nline3\nline4\nCLEAN=1\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:15:00 +0000", "add", "-f", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:15:00 +0000", "commit", "-qm", "c1 clean env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:20:00 +0000", "mv", ".env", "pub.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-12-03 10:20:00 +0000", "commit", "-qm", "c2 rename env to pub")

		// Unit assertions for gitLogFollowPathspec.
		for _, tc := range []struct {
			name          string
			subArgs       []string
			wantHasFollow bool
			wantValid     bool
		}{
			{"only_follow", []string{"--follow", "--", "safe.txt"}, true, true},
			{"only_no_follow", []string{"--no-follow", "--", "safe.txt"}, false, false},
			{"follow_then_no_follow", []string{"--follow", "--no-follow", "--", "safe.txt"}, true, false},
			{"no_follow_then_follow", []string{"--no-follow", "--follow", "--", "safe.txt"}, true, false},
			{"follow_then_no_foll_prefix", []string{"--follow", "--no-foll", "--", "safe.txt"}, true, false},
			{"follow_no_follow_follow", []string{"--follow", "--no-follow", "--follow", "--", "safe.txt"}, true, false},
		} {
			gotFollow, _, _, gotValid := gitLogFollowPathspec(parsedReadOnlyGitInvocation{
				subcommand:         "log",
				subArgs:            tc.subArgs,
				hasDoubleDash:      true,
				postDoubleDashArgs: []string{"safe.txt"},
			})
			if gotFollow != tc.wantHasFollow || gotValid != tc.wantValid {
				t.Errorf("%s: gitLogFollowPathspec(%v) = (hasFollow=%v, valid=%v), want (%v, %v)",
					tc.name, tc.subArgs, gotFollow, gotValid, tc.wantHasFollow, tc.wantValid)
			}
		}

		runners := newPrecheck3213Runners(repo)
		// Mixing --follow and --no-follow must fail closed on both runners.
		assertPrecheck3240AllRejected(t, runners, "rem_3671_p3_3_mixed", []string{
			"git log --follow --no-follow -p -- safe.txt && false",
			"git log --no-follow --follow -p -- safe.txt && false",
			"git log --follow --no-follow -p -- pub.txt && false",
			"git log --no-follow --follow -p -- pub.txt && false",
			"git log --follow --no-follow -p HEAD && false",
			"git log --follow -p -- pub.txt && false",
		}, precheck3671FollowCanary)

		// Standalone --no-follow remains allowed and preserves protected excludes.
		assertPrecheck3240AllPass(t, runners, "rem_3671_p3_3_benign", []string{
			"git log --no-follow -p -- safe.txt",
			"git log --no-follow -p HEAD",
			"git log --follow -p -- safe.txt",
		})
		cmd := "git log --no-follow -p HEAD && false"
		rem := Reminder{ID: "rem_3671_p3_3_no_leak", TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, runErr := r(context.Background(), rem)
			if runErr != nil {
				t.Fatalf("%s(%q) unexpected err: %v", label, cmd, runErr)
			}
			if strings.Contains(res.Detail, precheck3671FollowCanary) || strings.Contains(res.Output, precheck3671FollowCanary) {
				t.Fatalf("%s(%q) leaked protected canary in %+v", label, cmd, res)
			}
		}
	})
}
