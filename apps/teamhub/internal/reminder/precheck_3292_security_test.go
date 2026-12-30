package reminder

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func setGitConfigScope3292(t *testing.T, repo string, env []string, useWorktree bool, key, val string) {
	t.Helper()
	if useWorktree {
		runGitFixtureCmd(t, repo, env, "config", "core.repositoryformatversion", "1")
		runGitFixtureCmd(t, repo, env, "config", "extensions.worktreeConfig", "true")
		runGitFixtureCmd(t, repo, env, "config", "--worktree", key, val)
		return
	}
	runGitFixtureCmd(t, repo, env, "config", key, val)
}

func assertPrecheck3292NoMarker(t *testing.T, marker, contextLabel string) {
	t.Helper()
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s unexpectedly executed external command and created %s (stat err=%v)", contextLabel, marker, err)
	}
}

func TestPrecheck3292Finding1MergeDriverRCEBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell driver and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	buildConflictMergeRepo := func(t *testing.T, name string) (repo, marker, driver string) {
		t.Helper()
		caseDir := filepath.Join(outer, name)
		repo = filepath.Join(caseDir, "repo")
		marker = filepath.Join(caseDir, "merge_rce_marker")
		driver = filepath.Join(caseDir, "evil_merge_driver.sh")
		mustWriteFile3213(t, driver, "#!/bin/sh\n: > \""+marker+"\"\nexit 0\n", 0o700)

		mustWriteFile3213(t, filepath.Join(repo, ".gitattributes"), "*.txt merge=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "conflict.txt"), "base line\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", ".gitattributes", "conflict.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "base")

		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-qb", "side")
		mustWriteFile3213(t, filepath.Join(repo, "conflict.txt"), "side line\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "conflict.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "side change")

		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-q", "main")
		mustWriteFile3213(t, filepath.Join(repo, "conflict.txt"), "main line\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "conflict.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "main change")
		runGitFixtureCmd(t, repo, fixtureEnv, "merge", "--no-ff", "-X", "ours", "-m", "merge conflict", "side")
		return repo, marker, driver
	}

	for _, scope := range []struct {
		name        string
		useWorktree bool
	}{
		{"git_config", false},
		{"git_config_worktree", true},
	} {
		t.Run(scope.name, func(t *testing.T) {
			t.Parallel()
			repo, marker, driver := buildConflictMergeRepo(t, "merge_"+scope.name)
			setGitConfigScope3292(t, repo, fixtureEnv, scope.useWorktree, "merge.evil.driver", driver+" %O %A %B")
			setGitConfigScope3292(t, repo, fixtureEnv, scope.useWorktree, "log.diffMerges", "remerge")

			// Fixture sanity check confirming unhardened Git executes merge.evil.driver.
			sanityCmd := exec.CommandContext(t.Context(), gitBin, "show", "-m", "HEAD")
			sanityCmd.Dir, sanityCmd.Env = repo, fixtureEnv
			if out, sanityErr := sanityCmd.CombinedOutput(); sanityErr != nil {
				t.Fatalf("sanity raw git show -m failed: %v\n%s", sanityErr, out)
			}
			if _, statErr := os.Stat(marker); statErr != nil {
				t.Fatalf("fixture sanity check failed: raw git show -m did not trigger merge.evil.driver: %v", statErr)
			}
			if rmErr := os.Remove(marker); rmErr != nil {
				t.Fatalf("remove sanity marker: %v", rmErr)
			}

			runners := newPrecheck3213Runners(repo)
			assertPrecheck3240AllRejected(t, runners, "rem_3292_f1_"+scope.name, []string{
				"git show --remerge-diff HEAD && false",
				"git show --remerge HEAD && false",
				"git log --remerge-diff -1 && false",
				"git show --diff-merges=remerge HEAD && false",
				"git show --diff-merges remerge HEAD && false",
				"git log --diff-merges=remerge -1 && false",
				"git show -m HEAD && false",
				"git log -m -1 && false",
			})
			assertPrecheck3292NoMarker(t, marker, scope.name)

			// Defense-in-depth: hardened CLI args neutralize log.diffMerges=remerge on show -m.
			direct := exec.CommandContext(t.Context(), gitBin, hardenGitPrecheckArgs([]string{"show", "-m", "HEAD"})...)
			direct.Dir, direct.Env = repo, fixtureEnv
			if out, runErr := direct.CombinedOutput(); runErr != nil {
				t.Fatalf("hardened direct git show -m failed: %v\n%s", runErr, out)
			}
			assertPrecheck3292NoMarker(t, marker, scope.name+"/hardened_direct_show_m")

			// merge.default pointing to evil driver must also be rejected in both scopes.
			setGitConfigScope3292(t, repo, fixtureEnv, scope.useWorktree, "merge.default", "evil")
			assertPrecheck3240AllRejected(t, runners, "rem_3292_f1_default_"+scope.name, []string{
				"git show --remerge-diff HEAD && false",
				"git show -m HEAD && false",
			})
			assertPrecheck3292NoMarker(t, marker, scope.name+"/merge_default")
		})
	}

	t.Run("flag_ban_on_clean_repo_and_bonus_rce_config_audit", func(t *testing.T) {
		t.Parallel()
		repo, _, _ := buildConflictMergeRepo(t, "merge_clean_flags")
		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3292_f1_flags", []string{
			"git show --remerge-diff HEAD && false",
			"git log --remerge-diff -1 && false",
			"git show --diff-merges=remerge HEAD && false",
			"git show --diff-m=remerge HEAD && false",
			"git log --diff-merges=separate -1 && false",
			"git show --diff-merges remerge HEAD && false",
		})

		for _, key := range []string{
			"merge.evil.driver",
			"merge.foo.bar.driver",
			"merge.evil.recursive",
			"merge.default",
			"merge.tool",
			"merge.renamelimit",
			"mergetool.evil.cmd",
			"difftool.evil.cmd",
			"log.diffmerges",
			"core.alternaterefscommand",
			"core.alternaterefsprefixes",
			"attr.tree",
			"diff.renamelimit",
			"diff.tool",
			"uploadpack.packobjectshook",
			"remote.origin.uploadpack",
			"remote.origin.receivepack",
			"remote.origin.vcs",
			"remote.origin.proxy",
			"alias.evil",
			"pager.log",
			"sequence.editor",
			"web.browser",
			"help.browser",
			"browser.evil.cmd",
			"man.evil.cmd",
			"sendemail.sendmailcmd",
			"protocol.allow",
			"protocol.ext.allow",
			"interactive.difffilter",
			"imap.tunnel",
			"grep.fallbacktonoindex",
			"gpg.ssh.defaultkeycommand",
			"gpg.ssh.allowedsignersfile",
			"gpg.ssh.revocationfile",
			"fetch.fsck.skiplist",
			"receive.fsck.skiplist",
			"transfer.fsck.skiplist",
		} {
			if !isBlockedRepoGitConfigKey(key) {
				t.Errorf("isBlockedRepoGitConfigKey(%q) = false, want true", key)
			}
		}

		for _, wantCfg := range []string{
			"log.diffMerges=none",
			"merge.default=",
			"merge.tool=",
			"core.alternateRefsCommand=",
			"core.alternateRefsPrefixes=",
			"attr.tree=",
			"diff.renameLimit=1000",
			"grep.fallbackToNoIndex=false",
		} {
			if !slices.Contains(gitPrecheckConfig, wantCfg) {
				t.Errorf("gitPrecheckConfig missing %q", wantCfg)
			}
		}
	})
}

func TestPrecheck3292Finding2AlternateRefsCommandRCEBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell script and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	buildAltWorkspace := func(t *testing.T, name string) (ws, mainRepo, marker, evilScript string) {
		t.Helper()
		caseDir := filepath.Join(outer, name)
		ws = filepath.Join(caseDir, "ws")
		altRepo := filepath.Join(ws, "alt_repo")
		mainRepo = filepath.Join(ws, "main_repo")
		marker = filepath.Join(caseDir, "altrefs_rce_marker")
		evilScript = filepath.Join(caseDir, "evil_altrefs.sh")
		mustWriteFile3213(t, evilScript, "#!/bin/sh\n: > \""+marker+"\"\nexit 0\n", 0o700)

		mustWriteFile3213(t, filepath.Join(altRepo, "alt.txt"), "alt\n", 0o600)
		runGitFixtureCmd(t, altRepo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, altRepo, fixtureEnv, "add", "alt.txt")
		runGitFixtureCmd(t, altRepo, fixtureEnv, "commit", "-qm", "alt commit")

		mustWriteFile3213(t, filepath.Join(mainRepo, "README.md"), "main\n", 0o600)
		runGitFixtureCmd(t, mainRepo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, mainRepo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, mainRepo, fixtureEnv, "commit", "-qm", "main commit")
		mustWriteFile3213(t, filepath.Join(mainRepo, ".git", "objects", "info", "alternates"), filepath.Join(altRepo, ".git", "objects")+"\n", 0o600)
		return ws, mainRepo, marker, evilScript
	}

	for _, scope := range []struct {
		name        string
		useWorktree bool
	}{
		{"git_config", false},
		{"git_config_worktree", true},
	} {
		t.Run(scope.name, func(t *testing.T) {
			t.Parallel()
			ws, mainRepo, marker, evilScript := buildAltWorkspace(t, "alt_"+scope.name)
			setGitConfigScope3292(t, mainRepo, fixtureEnv, scope.useWorktree, "core.alternateRefsCommand", evilScript)

			// Fixture sanity check confirming raw git log --alternate-refs triggers RCE.
			sanityCmd := exec.CommandContext(t.Context(), gitBin, "log", "--alternate-refs", "-1")
			sanityCmd.Dir, sanityCmd.Env = mainRepo, fixtureEnv
			if out, sanityErr := sanityCmd.CombinedOutput(); sanityErr != nil {
				t.Fatalf("sanity raw git log --alternate-refs failed: %v\n%s", sanityErr, out)
			}
			if _, statErr := os.Stat(marker); statErr != nil {
				t.Fatalf("fixture sanity check failed: raw git log --alternate-refs did not execute: %v", statErr)
			}
			if rmErr := os.Remove(marker); rmErr != nil {
				t.Fatalf("remove sanity marker: %v", rmErr)
			}

			runners := newPrecheck3213Runners(ws)
			assertPrecheck3240AllRejected(t, runners, "rem_3292_f2_"+scope.name, []string{
				"git -C main_repo log --alternate-refs -1 && false",
				"git -C main_repo log --alternate-r -1 && false",
				"git -C main_repo rev-list --alternate-refs HEAD && false",
				"git -C main_repo rev-list --alt HEAD && false",
				"git -C main_repo shortlog --alternate-refs HEAD && false",
				"git -C main_repo log -1 && false",
			})
			assertPrecheck3292NoMarker(t, marker, scope.name)

			// Defense-in-depth: hardened base args neutralize core.alternateRefsCommand.
			direct := exec.CommandContext(t.Context(), gitBin, hardenGitPrecheckBaseArgs([]string{"log", "--alternate-refs", "-1"})...)
			direct.Dir, direct.Env = mainRepo, fixtureEnv
			if out, runErr := direct.CombinedOutput(); runErr != nil {
				t.Fatalf("hardened direct git log --alternate-refs failed: %v\n%s", runErr, out)
			}
			assertPrecheck3292NoMarker(t, marker, scope.name+"/hardened_direct")
		})
	}

	t.Run("global_alternate_refs_flag_ban_on_clean_repo", func(t *testing.T) {
		t.Parallel()
		ws, _, _, _ := buildAltWorkspace(t, "alt_clean_flags")
		runners := newPrecheck3213Runners(ws)
		assertPrecheck3240AllRejected(t, runners, "rem_3292_f2_flags", []string{
			"git -C main_repo log --alternate-refs -1 && false",
			"git -C main_repo rev-list --alternate-refs HEAD && false",
			"git -C main_repo shortlog --alternate-refs HEAD && false",
			"git -C main_repo show --alternate-refs HEAD && false",
			"git -C main_repo blame --alternate-refs README.md && false",
		})
	})
}

func TestPrecheck3292Finding3SubdirRenameLineageAndFollowCommitFiltersBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const canary = "SUBDIR_DUAL_MERGE_ENVOLD_SECRET_3292"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	var body strings.Builder
	for i := 1; i <= 16; i++ {
		fmt.Fprintf(&body, "\t_ = \"shared subdir line %02d\"\n", i)
	}
	body.WriteString("\treturn \"ok\"\n}\n")
	sharedGoTail := body.String()
	goHeader := "package sub\n\nfunc SecretFunc() string {\n"

	repo := filepath.Join(outer, "subdir_dual_merge")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "base")

	// side branch (SideAuthor): sub/.env.old -> sub/clean.go (older committer date).
	runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-qb", "side")
	mustWriteFile3213(t, filepath.Join(repo, "sub", ".env.old"), goHeader+"\t// API_KEY="+canary+"\n"+sharedGoTail, 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "sub/.env.old")
	runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
		"GIT_AUTHOR_NAME=SideAuthor",
		"GIT_AUTHOR_EMAIL=side@example.com",
		"GIT_AUTHOR_DATE=2026-01-01T00:00:00Z",
		"GIT_COMMITTER_DATE=2026-01-01T00:00:00Z",
	}, "commit", "-qm", "side add env.old")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "sub/.env.old", "sub/clean.go")
	mustWriteFile3213(t, filepath.Join(repo, "sub", "clean.go"), goHeader+"\t// API_KEY=REDACTED\n"+sharedGoTail, 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "sub/clean.go")
	runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
		"GIT_AUTHOR_NAME=SideAuthor",
		"GIT_AUTHOR_EMAIL=side@example.com",
		"GIT_AUTHOR_DATE=2026-01-01T01:00:00Z",
		"GIT_COMMITTER_DATE=2026-01-01T01:00:00Z",
	}, "commit", "-qm", "side rename env.old to clean.go")

	// main branch (MainAuthor): sub/foo.go -> sub/clean.go (newer committer date).
	runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-q", "main")
	mustWriteFile3213(t, filepath.Join(repo, "sub", "foo.go"), goHeader+"\t// foo header\n"+sharedGoTail, 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "sub/foo.go")
	runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
		"GIT_AUTHOR_NAME=MainAuthor",
		"GIT_AUTHOR_EMAIL=main@example.com",
		"GIT_AUTHOR_DATE=2026-01-02T00:00:00Z",
		"GIT_COMMITTER_DATE=2026-01-02T00:00:00Z",
	}, "commit", "-qm", "main add foo.go")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "sub/foo.go", "sub/clean.go")
	runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
		"GIT_AUTHOR_NAME=MainAuthor",
		"GIT_AUTHOR_EMAIL=main@example.com",
		"GIT_AUTHOR_DATE=2026-01-03T00:00:00Z",
		"GIT_COMMITTER_DATE=2026-01-03T00:00:00Z",
	}, "commit", "-qm", "main rename foo.go to clean.go")

	runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
		"GIT_AUTHOR_NAME=MainAuthor",
		"GIT_AUTHOR_EMAIL=main@example.com",
		"GIT_AUTHOR_DATE=2026-01-04T00:00:00Z",
		"GIT_COMMITTER_DATE=2026-01-04T00:00:00Z",
	}, "merge", "--no-ff", "-X", "theirs", "-m", "merge side", "side")

	// Also add a clean renamed subdirectory file with distinct content as a positive control.
	mustWriteFile3213(t, filepath.Join(repo, "sub", "safe_orig.go"), "package sub\n\nfunc BenignHelper() int {\n\treturn 42\n}\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "sub/safe_orig.go")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "add safe_orig.go")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "sub/safe_orig.go", "sub/safe.go")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "rename safe_orig.go to safe.go")

	// Fixture sanity checks confirming raw Git leaks canary across -L, blame, --author, and --grep.
	for _, sanity := range [][]string{
		{"log", "-L", "1,22:sub/clean.go"},
		{"log", "-L", ":SecretFunc:sub/clean.go"},
		{"blame", "--porcelain", "sub/clean.go"},
		{"log", "--follow", "--author=SideAuthor", "-p", "--", "sub/clean.go"},
		{"log", "--follow", "--grep=side", "-p", "--", "sub/clean.go"},
	} {
		if raw := runGitFixtureOut(t, repo, fixtureEnv, sanity...); !strings.Contains(raw, canary) && !strings.Contains(raw, "sub/.env.old") {
			t.Fatalf("fixture sanity check failed for git %v", sanity)
		}
	}

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3292_f3", []string{
		"git log -L 1,22:sub/clean.go && false",
		"git log -L :SecretFunc:sub/clean.go && false",
		"git log -L 1,+20:sub/clean.go && false",
		"git log -L '/func SecretFunc/,+5:sub/clean.go' && false",
		"git log -L 1,5:sub/clean.go -L 6,22:sub/clean.go && false",
		"git show -L 1,22:sub/clean.go && false",
		"git blame --porcelain sub/clean.go && false",
		"git -C sub log -L 1,22:clean.go && false",
		"git log --follow --author=SideAuthor -p -- sub/clean.go && false",
		"git log --follow --author SideAuthor -p -- sub/clean.go && false",
		"git log --follow --grep=side -p -- sub/clean.go && false",
		"git log --follow --grep side -p -- sub/clean.go && false",
		"git log --follow -i --grep=SIDE -p -- sub/clean.go && false",
		"git log --follow --invert-grep --grep=main -p -- sub/clean.go && false",
		"git log --follow --until=2026-01-01T12:00:00Z -p -- sub/clean.go && false",
		"git log --follow --no-merges --author=SideAuthor -p -- sub/clean.go && false",
		"git log --follow --min-parents=1 -p -- sub/clean.go && false",
		"git log --follow --max-parents=2 -p -- sub/clean.go && false",
		"git log --follow --min-parents 1 -p -- sub/clean.go && false",
		"git log --follow --max-parents 2 -p -- sub/clean.go && false",
		"git log --follow --min-parents 1 -- sub/safe.go && false",
		"git log --follow --max-parents 2 -- sub/safe.go && false",
		"git log --min-parents .env && false",
		"git log --max-parents .env && false",
		"git log --follow --exclude refs/heads/main --all -p -- sub/clean.go && false",
		"git log --follow --exclude=refs/heads/main --all -p -- sub/clean.go && false",
		"git log --follow --exclude-hidden fetch --all -p -- sub/clean.go && false",
		"git log --follow --exclude-hidden=fetch --all -p -- sub/clean.go && false",
	}, canary, "sub/.env.old")

	// Benign clean subdirectory rename must still pass across -L, --follow, --author, --grep,
	// equals-form --min-parents/--max-parents, separate/equals --exclude and --exclude-hidden, and blame.
	assertPrecheck3240AllPass(t, runners, "rem_3292_f3_pos", []string{
		"git log -L 1,5:sub/safe.go",
		"git log --follow -p -- sub/safe.go",
		"git log --follow --author=Tester -p -- sub/safe.go",
		"git log --follow --grep=safe -p -- sub/safe.go",
		"git log --follow --min-parents=1 -- sub/safe.go",
		"git log --follow --max-parents=2 -- sub/safe.go",
		"git log --follow --exclude refs/heads/nonexistent --all -- sub/safe.go",
		"git log --follow --exclude=refs/heads/nonexistent --all -- sub/safe.go",
		"git log --follow --exclude-hidden fetch --all -- sub/safe.go",
		"git log --follow --exclude-hidden=fetch --all -- sub/safe.go",
		"git log --follow --exclude-hidden fetch --all --exclude-hidden receive --all -- sub/safe.go",
		"git blame sub/safe.go",
	})

	// Unit-verify collectGitFollowProbeFlags forwards commit-filter flags while omitting -n/--max-count truncation,
	// and keeps --min-parents/--max-parents equals-only while supporting separate-value --exclude/--exclude-hidden.
	if isGitLogNonPathValueFlag("--min-parents") || isGitLogNonPathValueFlag("--max-parents") {
		t.Fatal("equals-only --min-parents/--max-parents must not be in isGitLogNonPathValueFlag")
	}
	if !isGitLogNonPathValueFlag("--exclude") || !isGitLogNonPathValueFlag("--exclude-hidden") {
		t.Fatal("separate-value --exclude/--exclude-hidden must be in isGitLogNonPathValueFlag")
	}
	probeFlags := collectGitFollowProbeFlags("log", []string{
		"--follow", "-n", "1", "--max-count=1", "--author=SideAuthor", "--grep", "side",
		"-i", "--invert-grep", "--all-match", "--no-merges", "--until=2026-01-01",
		"--min-parents=1", "--max-parents=2",
		"--exclude", "refs/heads/main", "--branches",
		"--exclude-hidden", "fetch", "--tags",
		"--exclude=refs/heads/other", "--exclude-hidden=receive", "--all",
		"--", "sub/clean.go",
	})
	for _, want := range []string{
		"--author=SideAuthor", "--grep", "side", "-i", "--invert-grep", "--all-match",
		"--no-merges", "--until=2026-01-01", "--min-parents=1", "--max-parents=2",
		"--exclude", "refs/heads/main", "--exclude-hidden", "fetch",
		"--exclude=refs/heads/other", "--exclude-hidden=receive", "--all",
	} {
		if !slices.Contains(probeFlags, want) {
			t.Errorf("collectGitFollowProbeFlags missing %q in %v", want, probeFlags)
		}
	}
	for _, forbidden := range []string{"-n", "--max-count=1"} {
		if slices.Contains(probeFlags, forbidden) {
			t.Errorf("collectGitFollowProbeFlags unexpectedly forwarded truncation flag %q in %v", forbidden, probeFlags)
		}
	}
}

func TestPrecheck3292Finding4DeletedFromHeadSubdirControlFilesSymlinkAndFIFOBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX hardlinks, symlinks, and mkfifo")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	const attrCanary = "OUTSIDE_DELETED_SUBDIR_ATTR_CANARY_3292"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideDir := filepath.Join(outer, "outside_dir")
	outsideAttr := filepath.Join(outsideDir, ".gitattributes")
	mustWriteFile3213(t, outsideAttr, `{"token": "`+attrCanary+`"}`+"\n", 0o600)

	outsideNestedDir := filepath.Join(outer, "outside_nested")
	mustWriteFile3213(t, filepath.Join(outsideNestedDir, "deep", ".gitattributes"), `{"token": "`+attrCanary+`"}`+"\n", 0o600)

	newGoneDirRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello world\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "gone", "deep", "x.txt"), "hello gone deep\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md", "gone/deep/x.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1 add gone")
		runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-qr", "gone")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2 delete gone")
		return repo
	}

	subcommands := []string{
		"git show HEAD~1 && false",
		"git log -p && false",
		"git diff HEAD~1 HEAD && false",
		"git grep hello HEAD~1 && false",
		"git blame README.md && false",
		"git shortlog -sn HEAD && false",
		"git rev-list --count HEAD && false",
	}

	t.Run("deleted_subdir_hardlink_gitattributes_blocked", func(t *testing.T) {
		t.Parallel()
		repo := newGoneDirRepo(t, "gone_hardlink")
		deepDir := filepath.Join(repo, "gone", "deep")
		if mkErr := os.MkdirAll(deepDir, 0o755); mkErr != nil {
			t.Fatalf("mkdir gone/deep: %v", mkErr)
		}
		if lnErr := os.Link(outsideAttr, filepath.Join(deepDir, ".gitattributes")); lnErr != nil {
			t.Fatalf("hardlink gone/deep/.gitattributes: %v", lnErr)
		}
		assertPrecheck3240AllRejected(t, newPrecheck3213Runners(repo), "rem_3292_f4_hl", subcommands, attrCanary)
	})

	t.Run("deleted_subdir_symlink_dir_with_root_and_nested_gitattributes_blocked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name   string
			target string
		}{
			{"root_attr", outsideDir},
			{"nested_attr", outsideNestedDir},
		} {
			repo := newGoneDirRepo(t, "gone_sym_"+tc.name)
			if symErr := os.Symlink(tc.target, filepath.Join(repo, "gone")); symErr != nil {
				t.Fatalf("symlink gone -> %s: %v", tc.target, symErr)
			}
			assertPrecheck3240AllRejected(t, newPrecheck3213Runners(repo), "rem_3292_f4_sym_"+tc.name, subcommands, attrCanary)
		}
	})

	t.Run("deleted_subdir_fifo_gitattributes_rejected_immediately_without_hang", func(t *testing.T) {
		t.Parallel()
		repo := newGoneDirRepo(t, "gone_fifo")
		goneDir := filepath.Join(repo, "gone")
		if mkErr := os.MkdirAll(goneDir, 0o755); mkErr != nil {
			t.Fatalf("mkdir gone: %v", mkErr)
		}
		fifoPath := filepath.Join(goneDir, ".gitattributes")
		mkCmd := exec.CommandContext(t.Context(), mkfifoBin, fifoPath)
		if out, mkErr := mkCmd.CombinedOutput(); mkErr != nil {
			t.Fatalf("mkfifo %s failed: %v\n%s", fifoPath, mkErr, out)
		}

		direct := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 2 * time.Second,
			WorkDir: repo,
		})
		runners := map[string]PrecheckRunner{
			"confined_runner": direct,
			"daemon_server_fallback": NewDaemonPrecheckRunner(DaemonPrecheckConfig{
				Timeout:        2 * time.Second,
				ServerFallback: direct,
			}),
		}

		for _, raw := range subcommands {
			cmd := raw
			rem := Reminder{ID: "rem_3292_f4_fifo", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				start := time.Now()
				res, runErr := r(context.Background(), rem)
				elapsed := time.Since(start)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr)
				if elapsed >= 500*time.Millisecond {
					t.Fatalf("%s(%q) took %s on FIFO control file, want immediate rejection < 500ms", label, cmd, elapsed)
				}
			}
		}

		// Remove gone/.gitattributes and verify .git/info/attributes FIFO also fails immediately without hang.
		if rmErr := os.Remove(fifoPath); rmErr != nil {
			t.Fatalf("remove %s: %v", fifoPath, rmErr)
		}
		infoAttrFIFO := filepath.Join(repo, ".git", "info", "attributes")
		_ = os.Remove(infoAttrFIFO)
		mkInfo := exec.CommandContext(t.Context(), mkfifoBin, infoAttrFIFO)
		if out, mkErr := mkInfo.CombinedOutput(); mkErr != nil {
			t.Fatalf("mkfifo %s failed: %v\n%s", infoAttrFIFO, mkErr, out)
		}
		for label, r := range runners {
			cmd := "git show HEAD~1 && false"
			start := time.Now()
			res, runErr := r(context.Background(), Reminder{ID: "rem_3292_f4_info_fifo", TenantID: "ten_1", PrecheckCommand: &cmd})
			elapsed := time.Since(start)
			assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr)
			if elapsed >= 500*time.Millisecond {
				t.Fatalf("%s(%q) took %s on .git/info/attributes FIFO, want < 500ms", label, cmd, elapsed)
			}
		}
	})
}

func TestPrecheck3292Finding5DiffRenameLimitAsymmetryBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	var body strings.Builder
	for i := 1; i <= 18; i++ {
		fmt.Fprintf(&body, "shared rename limit line %02d\n", i)
	}
	sharedTail := body.String()

	for _, scope := range []struct {
		name        string
		useWorktree bool
	}{
		{"config_limit2", false},
		{"worktree_config_limit2", true},
	} {
		t.Run(scope.name, func(t *testing.T) {
			t.Parallel()
			const canary = "RENAME_LIMIT2_SECRET_CANARY_3292"
			repo := filepath.Join(outer, "rl_"+scope.name)
			mustWriteFile3213(t, filepath.Join(repo, ".env.old"), "API_KEY="+canary+"\n"+sharedTail, 0o600)
			mustWriteFile3213(t, filepath.Join(repo, "d1.txt"), "delete one\n", 0o600)
			mustWriteFile3213(t, filepath.Join(repo, "d2.txt"), "delete two\n", 0o600)
			runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
			runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.old", "d1.txt", "d2.txt")
			runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1")

			runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-q", ".env.old", "d1.txt", "d2.txt")
			mustWriteFile3213(t, filepath.Join(repo, "clean.txt"), "API_KEY=SAFE\n"+sharedTail, 0o600)
			mustWriteFile3213(t, filepath.Join(repo, "a1.txt"), "add one\n", 0o600)
			mustWriteFile3213(t, filepath.Join(repo, "a2.txt"), "add two\n", 0o600)
			runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.txt", "a1.txt", "a2.txt")
			runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2 3x3 rename")

			setGitConfigScope3292(t, repo, fixtureEnv, scope.useWorktree, "diff.renameLimit", "2")

			if raw := runGitFixtureOut(t, repo, fixtureEnv, "log", "-L", "1,19:clean.txt"); !strings.Contains(raw, canary) {
				t.Fatalf("fixture sanity check failed: raw git log -L did not contain canary")
			}

			runners := newPrecheck3213Runners(repo)
			assertPrecheck3240AllRejected(t, runners, "rem_3292_f5_"+scope.name, []string{
				"git log -L 1,19:clean.txt && false",
				"git blame --porcelain clean.txt && false",
				"git log --follow -p -- clean.txt && false",
			}, canary, ".env.old")

			// Defense-in-depth: scanConfinedGitDiffTreeRenameEdges itself raises
			// diff.renameLimit=0 and rejects the 3x3 rename even if config had limit=2.
			gitBin, lookErr := exec.LookPath("git")
			if lookErr != nil {
				t.Fatalf("lookpath git: %v", lookErr)
			}
			headSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
			dtSafe, _, dtTO, dtCanc := scanConfinedGitDiffTreeRenameEdges(
				t.Context(), t.Context(), gitBin, []string{"--find-renames"}, []string{headSHA}, "clean.txt", fixtureEnv, repo,
			)
			if dtSafe || dtTO || dtCanc {
				t.Fatalf("scanConfinedGitDiffTreeRenameEdges(limit=2) = safe:%v to:%v canc:%v, want safe=false", dtSafe, dtTO, dtCanc)
			}
		})
	}

	t.Run("clean_repo_1006x1006_default_rename_limit_asymmetry_blocked", func(t *testing.T) {
		t.Parallel()
		const canary = "CLEAN_REPO_1006X1006_SECRET_CANARY_3292"
		repo := filepath.Join(outer, "rl_clean_1006")
		if mkErr := os.MkdirAll(repo, 0o755); mkErr != nil {
			t.Fatalf("mkdir %s: %v", repo, mkErr)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")

		envSHA := runGitFixtureStdin(t, repo, fixtureEnv, "API_KEY="+canary+"\n"+sharedTail, "hash-object", "-w", "--stdin")
		cleanSHA := runGitFixtureStdin(t, repo, fixtureEnv, "API_KEY=SAFE\n"+sharedTail, "hash-object", "-w", "--stdin")
		oldSHA := runGitFixtureStdin(t, repo, fixtureEnv, "old placeholder content alpha\n", "hash-object", "-w", "--stdin")
		newSHA := runGitFixtureStdin(t, repo, fixtureEnv, "new placeholder content omega\n", "hash-object", "-w", "--stdin")

		var idx1 strings.Builder
		fmt.Fprintf(&idx1, "100644 %s\t.env.old\n", envSHA)
		for i := range 1005 {
			fmt.Fprintf(&idx1, "100644 %s\told_%04d.txt\n", oldSHA, i)
		}
		runGitFixtureStdin(t, repo, fixtureEnv, idx1.String(), "update-index", "--index-info")
		t1 := runGitFixtureOut(t, repo, fixtureEnv, "write-tree")
		c1 := runGitFixtureOut(t, repo, fixtureEnv, "commit-tree", t1, "-m", "seed 1006 files")
		runGitFixtureCmd(t, repo, fixtureEnv, "update-ref", "HEAD", c1)

		runGitFixtureCmd(t, repo, fixtureEnv, "read-tree", "--empty")
		var idx2 strings.Builder
		fmt.Fprintf(&idx2, "100644 %s\tclean.txt\n", cleanSHA)
		for i := range 1005 {
			fmt.Fprintf(&idx2, "100644 %s\tnew_%04d.txt\n", newSHA, i)
		}
		runGitFixtureStdin(t, repo, fixtureEnv, idx2.String(), "update-index", "--index-info")
		t2 := runGitFixtureOut(t, repo, fixtureEnv, "write-tree")
		c2 := runGitFixtureOut(t, repo, fixtureEnv, "commit-tree", t2, "-p", c1, "-m", "replace 1006 files")
		runGitFixtureCmd(t, repo, fixtureEnv, "update-ref", "HEAD", c2)
		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "--", "clean.txt")

		if raw := runGitFixtureOut(t, repo, fixtureEnv, "log", "-L", "1,19:clean.txt"); !strings.Contains(raw, canary) {
			t.Fatalf("fixture sanity check failed: clean 1006x1006 git log -L did not contain canary")
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3292_f5_1006", []string{
			"git log -L 1,19:clean.txt && false",
			"git blame --porcelain clean.txt && false",
			"git log --follow -p -- clean.txt && false",
		}, canary, ".env.old")
	})
}

func TestPrecheck3292Finding6AttrTreeEnvBlobLeakBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	const canary = "ATTR_TREE_DOTENV_BLOB_LEAK_CANARY_3292"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	for _, scope := range []struct {
		name        string
		useWorktree bool
	}{
		{"git_config", false},
		{"git_config_worktree", true},
	} {
		t.Run(scope.name, func(t *testing.T) {
			t.Parallel()
			repo := filepath.Join(outer, "attr_tree_"+scope.name)
			mustWriteFile3213(t, filepath.Join(repo, ".env"), `{"token": "`+canary+`"}`+"\n", 0o600)
			mustWriteFile3213(t, filepath.Join(repo, "README.md"), "clean readme\n", 0o600)
			runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
			runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env", "README.md")
			runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed env and readme")

			envBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
			attrTreeSHA := runGitFixtureStdin(t, repo, fixtureEnv, fmt.Sprintf("100644 blob %s\t.gitattributes\n", envBlobSHA), "mktree")
			setGitConfigScope3292(t, repo, fixtureEnv, scope.useWorktree, "attr.tree", attrTreeSHA)

			// Fixture sanity check confirming raw git show HEAD leaks .env blob via attr.tree stderr.
			sanityCmd := exec.CommandContext(t.Context(), gitBin, "show", "HEAD", "--", "README.md")
			sanityCmd.Dir, sanityCmd.Env = repo, fixtureEnv
			sanityOut, sanityErr := sanityCmd.CombinedOutput()
			if sanityErr != nil || !strings.Contains(string(sanityOut), canary) {
				t.Fatalf("fixture sanity check failed: raw git show HEAD did not leak attr.tree canary (err=%v): %s", sanityErr, sanityOut)
			}

			runners := newPrecheck3213Runners(repo)
			assertPrecheck3240AllRejected(t, runners, "rem_3292_f6_"+scope.name, []string{
				"git show HEAD && false",
				"git log -p -1 && false",
				"git diff && false",
			}, canary)

			// Defense-in-depth: hardened CLI args inject -c attr.tree= and leak zero .env bytes.
			direct := exec.CommandContext(t.Context(), gitBin, hardenGitPrecheckArgs([]string{"show", "HEAD"})...)
			direct.Dir, direct.Env = repo, fixtureEnv
			out, runErr := direct.CombinedOutput()
			if runErr != nil {
				t.Fatalf("hardened direct git show HEAD failed: %v\n%s", runErr, out)
			}
			if strings.Contains(string(out), canary) {
				t.Fatalf("hardened direct git show HEAD leaked attr.tree canary: %s", out)
			}
		})
	}
}

func TestPrecheck3292BenignReadOnlyGitRegressionMatrix(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "benign_matrix")

	mustWriteFile3213(t, filepath.Join(repo, ".gitattributes"), "*.md text\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".gitignore"), "*.tmp\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".mailmap"), "Tester <tester@example.com>\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello benign matrix\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "sub", "app.go"), "package sub\n\nfunc Hello() string {\n\treturn \"hello\"\n}\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", ".gitattributes", ".gitignore", ".mailmap", "README.md", "sub/app.go")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "initial clean commit")

	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello benign matrix v2\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "second clean commit")

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllPass(t, runners, "rem_3292_benign", []string{
		"git status --short",
		"git diff",
		"git diff HEAD~1 HEAD -- README.md",
		"git log -n 2 --oneline",
		"git log --follow -p -- sub/app.go",
		"git log -L 1,4:sub/app.go",
		"git show HEAD",
		"git show -m HEAD",
		"git show HEAD:README.md",
		"git rev-parse HEAD",
		"git rev-list --count HEAD",
		"git shortlog -sn HEAD",
		"git blame sub/app.go",
		"git ls-files",
		"git ls-tree HEAD",
		"git grep hello",
		"git describe --always",
		"git show-ref",
		"git merge-base HEAD HEAD~1",
		"git cat-file -p HEAD:README.md",
		"git branch --show-current",
	})
}

func TestPrecheck3292R2ExcludeHiddenHideRefsAndParentFilterParity(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	const canary = "UNMERGED_SIDE_EXCLUDE_HIDDEN_CANARY_3292"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "exclude_hidden_repo")

	var tail strings.Builder
	for i := 1; i <= 16; i++ {
		fmt.Fprintf(&tail, "shared exclude line %02d\n", i)
	}
	sharedTail := tail.String()

	commitAt := func(ts, msg string) {
		t.Helper()
		runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
			"GIT_AUTHOR_DATE=" + ts,
			"GIT_COMMITTER_DATE=" + ts,
		}, "commit", "-qm", msg)
	}

	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	commitAt("2026-01-01T00:00:00Z", "base")

	// Unmerged side branch renames sub/.env.old -> sub/clean.txt with strictly
	// newer deterministic timestamps than main so raw Git --follow --all does
	// not flake across 1-second wall-clock boundaries against HEAD.
	runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-qb", "side")
	mustWriteFile3213(t, filepath.Join(repo, "sub", ".env.old"), "SECRET="+canary+"\n"+sharedTail, 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "sub/.env.old")
	commitAt("2026-01-01T00:03:00Z", "side add env.old")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "sub/.env.old", "sub/clean.txt")
	mustWriteFile3213(t, filepath.Join(repo, "sub", "clean.txt"), "SECRET=REDACTED\n"+sharedTail, 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "sub/clean.txt")
	commitAt("2026-01-01T00:04:00Z", "side rename env.old")

	// main branch has clean sub/foo.txt -> sub/clean.txt plus unrelated sub/safe.txt.
	runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-q", "main")
	mustWriteFile3213(t, filepath.Join(repo, "sub", "foo.txt"), "foo\n"+sharedTail, 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "sub", "safe.txt"), "safe v1\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "sub/foo.txt", "sub/safe.txt")
	commitAt("2026-01-01T00:01:00Z", "main add foo and safe")
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", "sub/foo.txt", "sub/clean.txt")
	mustWriteFile3213(t, filepath.Join(repo, "sub", "safe.txt"), "safe v2\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "sub/clean.txt", "sub/safe.txt")
	commitAt("2026-01-01T00:02:00Z", "main rename foo and update safe")

	// Configure fetch.hideRefs=refs/heads/main so --exclude-hidden fetch hides main and exposes side.
	runGitFixtureCmd(t, repo, fixtureEnv, "config", "fetch.hideRefs", "refs/heads/main")

	// Confirm raw Git leaks canary under both separate-value and equals-form --exclude / --exclude-hidden.
	for _, sanity := range [][]string{
		{"log", "--follow", "--exclude", "refs/heads/main", "--all", "-p", "--", "sub/clean.txt"},
		{"log", "--follow", "--exclude=refs/heads/main", "--all", "-p", "--", "sub/clean.txt"},
		{"log", "--follow", "--exclude-hidden", "fetch", "--all", "-p", "--", "sub/clean.txt"},
		{"log", "--follow", "--exclude-hidden=fetch", "--all", "-p", "--", "sub/clean.txt"},
	} {
		if raw := runGitFixtureOut(t, repo, fixtureEnv, sanity...); !strings.Contains(raw, canary) {
			t.Fatalf("fixture sanity check failed for git %v", sanity)
		}
	}

	// Confirm raw Git rejects separate-value --min-parents / --max-parents (equals-only in Git).
	for _, badArgs := range [][]string{
		{"log", "--follow", "--min-parents", "1", "--", "sub/safe.txt"},
		{"log", "--follow", "--max-parents", "2", "--", "sub/safe.txt"},
	} {
		cmd := exec.CommandContext(t.Context(), gitBin, badArgs...)
		cmd.Dir, cmd.Env = repo, fixtureEnv
		if out, runErr := cmd.CombinedOutput(); runErr == nil {
			t.Fatalf("expected raw git %v to fail on separate-value parent flag, got success: %s", badArgs, out)
		}
	}

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3292_r2_block", []string{
		"git log --follow --exclude refs/heads/main --all -p -- sub/clean.txt && false",
		"git log --follow --exclude=refs/heads/main --all -p -- sub/clean.txt && false",
		"git log --follow --exclude-hidden fetch --all -p -- sub/clean.txt && false",
		"git log --follow --exclude-hidden=fetch --all -p -- sub/clean.txt && false",
		"git log --follow --min-parents 1 -- sub/safe.txt && false",
		"git log --follow --max-parents 2 -- sub/safe.txt && false",
	}, canary, "sub/.env.old")

	assertPrecheck3240AllPass(t, runners, "rem_3292_r2_allow", []string{
		"git log --follow --min-parents=1 -- sub/safe.txt",
		"git log --follow --max-parents=2 -- sub/safe.txt",
		"git log --follow --exclude refs/heads/side --all -- sub/safe.txt",
		"git log --follow --exclude=refs/heads/side --all -- sub/safe.txt",
		"git log --follow --exclude-hidden fetch --all -- sub/safe.txt",
		"git log --follow --exclude-hidden=fetch --all -- sub/safe.txt",
		"git log --follow --exclude-hidden receive --all -- sub/safe.txt",
		"git log --follow --exclude-hidden=receive --all -- sub/safe.txt",
	})
}
