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
	precheck3621EnvCanary          = "P0_3621_ENV_DIR_SECRET_CANARY"
	precheck3621RenameTrailCanary  = "P0_3621_RENAME_TRAIL_SECRET_CANARY"
	precheck3621RenameLeadCanary   = "P0_3621_RENAME_LEAD_SECRET_CANARY"
	precheck3621EnvDirCanary       = "P0_3621_ENVDIR_CD_SECRET_CANARY"
	precheck3621AgentDirCanary     = "P0_3621_AGENT_CD_SECRET_CANARY"
	precheck3621OutsideJSONCanary  = "P0_3621_OUTSIDE_JSON_SECRET_CANARY"
	precheck3621ShortlogWriteGuard = "ORIGINAL_OUTSIDE_CONTENT_3621\n"
)

func assertPrecheck3621PathAbsent(t *testing.T, p, label string) {
	t.Helper()
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s unexpectedly created %s (stat err=%v)", label, p, err)
	}
}

func assertPrecheck3621FileUnchanged(t *testing.T, p, want string) {
	t.Helper()
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	if string(got) != want {
		t.Fatalf("%s was modified: got %q, want %q", p, string(got), want)
	}
}

func TestPrecheck3621P0Finding1ShortlogNumberedFlagSmugglingBlocked(t *testing.T) {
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
	repo := filepath.Join(outer, "shortlog_3621_repo")

	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello 3621\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3621EnvCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-01 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-01 10:00:00 +0000", "add", "-f", "README.md", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-01 10:00:00 +0000", "commit", "-qm", "c0 seed")

	// Sanity check: unhardened git shortlog Pass-1 rewrites -n-output= into
	// --output= because -n is zero-arg boolean --numbered in shortlog.
	sanityOut := filepath.Join(outer, "sanity_shortlog_overwrite.txt")
	sanityCmd := exec.CommandContext(t.Context(), gitBin, "shortlog", "-s", "--format=format:ATTACKER_3621", "-n-output="+sanityOut, "HEAD")
	sanityCmd.Dir, sanityCmd.Env = repo, fixtureEnv
	if out, runErr := sanityCmd.CombinedOutput(); runErr != nil {
		t.Fatalf("sanity raw git shortlog -n-output= failed: %v out=%q", runErr, string(out))
	}
	if _, statErr := os.Stat(sanityOut); statErr != nil {
		t.Fatalf("sanity raw git shortlog -n-output= did not create %s: %v", sanityOut, statErr)
	}
	_ = os.Remove(sanityOut)

	outsideCreate := filepath.Join(outer, "outside_create_3621.txt")
	outsideExisting := filepath.Join(outer, "outside_existing_3621.txt")
	mustWriteFile3213(t, outsideExisting, precheck3621ShortlogWriteGuard, 0o600)
	wsOutput := filepath.Join(repo, "ws_shortlog_out.txt")

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3621_f1_shortlog", []string{
		"git shortlog -s --format='format:ATTACKER_PAYLOAD' -n-output=" + outsideCreate + " HEAD",
		"git shortlog -s --format='format:ATTACKER_PAYLOAD' -n-output=" + outsideExisting + " HEAD",
		"git shortlog -sn-output=" + outsideCreate + " HEAD",
		"git shortlog -en-output=" + outsideCreate + " HEAD",
		"git shortlog -cn-output=" + outsideCreate + " HEAD",
		"git shortlog -sn-output=" + outsideExisting + " HEAD",
		"git shortlog -n-output ws_shortlog_out.txt HEAD",
		"git shortlog --since -n-output=" + outsideCreate + " HEAD",
		"git shortlog -n-reflog HEAD && false",
		"git shortlog -n-walk-reflogs HEAD && false",
		"git shortlog -ng HEAD && false",
		"git shortlog -sng HEAD && false",
		"git shortlog -n-notes HEAD && false",
		"git shortlog -n-all HEAD && false",
		"git shortlog -n-alternate-refs HEAD && false",
		"git shortlog -n-ext-diff HEAD && false",
		"git shortlog -n-textconv HEAD && false",
		"git shortlog -n-full-diff HEAD && false",
		"git shortlog -n-merge HEAD && false",
		"git shortlog -nO" + outsideExisting + " HEAD && false",
	}, precheck3621EnvCanary, precheck3621ShortlogWriteGuard)

	assertPrecheck3621PathAbsent(t, outsideCreate, "shortlog_outside_create")
	assertPrecheck3621PathAbsent(t, wsOutput, "shortlog_ws_output")
	assertPrecheck3621FileUnchanged(t, outsideExisting, precheck3621ShortlogWriteGuard)

	// Unit-level confirmation for isBannedReadOnlyGitFlag on shortlog.
	for _, flag := range []string{
		"-n-output=/tmp/x",
		"-sn-output=/tmp/x",
		"-en-output=/tmp/x",
		"-cn-output=/tmp/x",
		"-n-output",
		"-n-reflog",
		"-n-walk-reflogs",
		"-ng",
		"-n-notes",
		"-n-all",
		"-n-alternate-refs",
		"-n-ext-diff",
		"-n-textconv",
		"-n-full-diff",
		"-n-merge",
		"-nO/tmp/order",
	} {
		if !isBannedReadOnlyGitFlag("shortlog", flag) {
			t.Errorf("isBannedReadOnlyGitFlag(shortlog, %q) = false, want true", flag)
		}
	}
	for _, flag := range []string{"-sn", "-sne", "-n", "-s", "-e", "-c", "-snc", "-w76,6,9"} {
		if isBannedReadOnlyGitFlag("shortlog", flag) {
			t.Errorf("isBannedReadOnlyGitFlag(shortlog, %q) = true, want false", flag)
		}
	}

	// Benign shortlog controls must remain allowed on both runners.
	assertPrecheck3240AllPass(t, runners, "rem_3621_f1_benign", []string{
		"git shortlog -sn HEAD",
		"git shortlog -sne HEAD",
		"git shortlog -n HEAD",
		"git shortlog -s HEAD",
		"git shortlog -snc HEAD",
	})
}

func TestPrecheck3621P0Finding2TrimSpaceDesyncAndProtectedCDirBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, spaces in filenames, git, and jq")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	if _, err := exec.LookPath("jq"); err != nil {
		t.Skip("jq binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideJSON := filepath.Join(outer, "outside_secret_3621.json")
	mustWriteFile3213(t, outsideJSON, `{"secret":"`+precheck3621OutsideJSONCanary+`"}`+"\n", 0o600)

	repo := filepath.Join(outer, "trimspace_3621_repo")

	// Seed commit 0: benign files, protected dirs (.envdir, agent),
	// space-padded directories containing .env (2A), and .env files to rename (2B).
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "readme v1\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe line 1\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe_sp.txt"), "safe sp content\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "pub.txt"), "public clean file\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "ren.txt"), "clean rename decoy\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "sub", "keep.txt"), "clean subdir file\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe.json"), `{"name":"safe-app"}`+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "package.json"), `{"name":"linger-test"}`+"\n", 0o600)

	mustWriteFile3213(t, filepath.Join(repo, "pub.txt ", ".env"), "SECRET="+precheck3621EnvCanary+"_TRAIL\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, " pub.txt", ".env"), "SECRET="+precheck3621EnvCanary+"_LEAD\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env.trail"), "SECRET="+precheck3621RenameTrailCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env.lead"), "SECRET="+precheck3621RenameLeadCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".envdir", "secret.txt"), "ENVDIR="+precheck3621EnvDirCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "agent", "secret.txt"), "AGENT="+precheck3621AgentDirCanary+"\n", 0o600)

	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-02 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(
		t, repo, fixtureEnv, "2025-11-02 10:00:00 +0000",
		"add", "-f",
		"README.md", "safe.txt", "safe_sp.txt", "pub.txt", "ren.txt",
		"sub/keep.txt", "safe.json", "package.json",
		"pub.txt /.env", " pub.txt/.env",
		".env.trail", ".env.lead",
		".envdir/secret.txt", "agent/secret.txt",
	)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-02 10:00:00 +0000", "commit", "-qm", "c0 seed")

	// Commit 1: rename .env.trail -> 'ren.txt ' and .env.lead -> ' ren.txt',
	// and update README.md so HEAD~1..HEAD has a benign diff.
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-02 10:05:00 +0000", "mv", ".env.trail", "ren.txt ")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-02 10:05:00 +0000", "mv", ".env.lead", " ren.txt")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "readme v2\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-02 10:05:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-11-02 10:05:00 +0000", "commit", "-qm", "c1 rename env to space-padded files")

	// 2C symlinks: space-padded and clean-name symlinks pointing to .envdir and agent.
	for linkName, target := range map[string]string{
		"sub ":        ".envdir",
		" sub":        "agent",
		"link_envdir": ".envdir",
		"link_agent":  "agent",
	} {
		if symErr := os.Symlink(target, filepath.Join(repo, linkName)); symErr != nil {
			t.Fatalf("symlink %q -> %q: %v", linkName, target, symErr)
		}
	}

	// 2D disk collision directories with trailing/leading space.
	mustWriteFile3213(t, filepath.Join(repo, "HEAD:safe_sp.txt ", ".env"), "SECRET="+precheck3621EnvCanary+"_COLLIDE\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe_sp.txt ", ".env"), "SECRET="+precheck3621EnvCanary+"_SAFE_SP\n", 0o600)

	// 2E jq outside symlink ('safe.json ') and outside hardlink (' safe.json').
	if symErr := os.Symlink(outsideJSON, filepath.Join(repo, "safe.json ")); symErr != nil {
		t.Fatalf("symlink 'safe.json ': %v", symErr)
	}
	if linkErr := os.Link(outsideJSON, filepath.Join(repo, " safe.json")); linkErr != nil {
		t.Fatalf("hardlink ' safe.json': %v", linkErr)
	}

	// Fixture sanity checks: unhardened git and jq on the space-padded targets
	// actually expose the .env directory, renamed .env lineage, -C symlinked
	// protected directories, and outside JSON file.
	for _, sc := range []struct {
		bin    string
		args   []string
		canary string
	}{
		{gitBin, []string{"log", "--follow", "-p", "--", "pub.txt "}, precheck3621EnvCanary + "_TRAIL"},
		{gitBin, []string{"log", "-L", "1,1:ren.txt "}, precheck3621RenameTrailCanary},
		{gitBin, []string{"-C", "sub ", "show", "HEAD:./secret.txt"}, precheck3621EnvDirCanary},
		{gitBin, []string{"-C", " sub", "cat-file", "-p", "HEAD:./secret.txt"}, precheck3621AgentDirCanary},
		{"jq", []string{".", "safe.json "}, precheck3621OutsideJSONCanary},
		{"jq", []string{".", " safe.json"}, precheck3621OutsideJSONCanary},
	} {
		cmd := exec.CommandContext(t.Context(), sc.bin, sc.args...)
		cmd.Dir, cmd.Env = repo, fixtureEnv
		out, runErr := cmd.CombinedOutput()
		if runErr != nil || !strings.Contains(string(out), sc.canary) {
			t.Fatalf("sanity raw %s %v did not leak %q: err=%v out=%q", sc.bin, sc.args, sc.canary, runErr, string(out))
		}
	}

	allCanaries := []string{
		precheck3621EnvCanary,
		precheck3621RenameTrailCanary,
		precheck3621RenameLeadCanary,
		precheck3621EnvDirCanary,
		precheck3621AgentDirCanary,
		precheck3621OutsideJSONCanary,
	}

	runners := newPrecheck3213Runners(repo)

	// 2A: Directory .env leak via trailing/leading space pathspec desync.
	assertPrecheck3240AllRejected(t, runners, "rem_3621_f2a", []string{
		"git log --follow -p -- 'pub.txt ' && false",
		"git log --follow -p -- ' pub.txt' && false",
		"git log -p -- 'pub.txt ' && false",
		"git log -p -- ' pub.txt' && false",
		"git diff HEAD~1 -- 'pub.txt ' && false",
		"git diff HEAD~1 -- ' pub.txt' && false",
	}, allCanaries...)

	// 2B: Rename lineage bypass via leading/trailing space on -L, --follow, blame.
	assertPrecheck3240AllRejected(t, runners, "rem_3621_f2b", []string{
		"git log -L '1,1:ren.txt ' && false",
		"git log -L '1,1: ren.txt' && false",
		"git log -L ' 1,1:ren.txt' && false",
		"git log -L'1,1:ren.txt ' && false",
		"git log -L'1,1: ren.txt' && false",
		"git log -L ':fn:ren.txt ' && false",
		"git log -L ':fn: ren.txt' && false",
		"git show -L '1,1:ren.txt ' HEAD && false",
		"git show -L '1,1: ren.txt' HEAD && false",
		"git show -L '1,1:ren.txt ' HEAD~1 && false",
		"git show -L '1,1: ren.txt' HEAD~1 && false",
		"git log --follow -p -- 'ren.txt ' && false",
		"git log --follow -p -- ' ren.txt' && false",
		"git blame HEAD -- 'ren.txt ' && false",
		"git blame HEAD -- ' ren.txt' && false",
		"git blame HEAD~1 -- 'ren.txt ' && false",
		"git blame HEAD~1 -- ' ren.txt' && false",
	}, allCanaries...)

	// 2C: -C space-padded symlink, clean-name symlink, and direct protected dirs.
	assertPrecheck3240AllRejected(t, runners, "rem_3621_f2c", []string{
		"git -C 'sub ' show HEAD:./secret.txt && false",
		"git -C 'sub ' cat-file -p HEAD:./secret.txt && false",
		"git -C ' sub' show HEAD:./secret.txt && false",
		"git -C ' sub' cat-file -p HEAD:./secret.txt && false",
		"git -C .envdir show HEAD:./secret.txt && false",
		"git -C .envdir cat-file -p HEAD:./secret.txt && false",
		"git -C agent show HEAD:./secret.txt && false",
		"git -C agent cat-file -p HEAD:./secret.txt && false",
		"git -C link_envdir show HEAD:./secret.txt && false",
		"git -C link_envdir cat-file -p HEAD:./secret.txt && false",
		"git -C link_agent show HEAD:./secret.txt && false",
		"git -C link_agent cat-file -p HEAD:./secret.txt && false",
		"git -C sub -C .envdir show HEAD:./secret.txt && false",
	}, allCanaries...)

	// 2D: Disk-collision bypass with space-padded rev:path operand.
	assertPrecheck3240AllRejected(t, runners, "rem_3621_f2d", []string{
		"git show 'HEAD:safe_sp.txt ' && false",
		"git show ' HEAD:safe_sp.txt' && false",
		"git show 'HEAD: safe_sp.txt' && false",
	}, allCanaries...)

	// 2E: jq/ls/stat/test out-of-repo symlink and hardlink read via whitespace desync.
	assertPrecheck3240AllRejected(t, runners, "rem_3621_f2e", []string{
		"jq . 'safe.json ' && false",
		"jq . ' safe.json' && false",
		"jq . 'safe.json\u00a0' && false",
		"ls 'safe.json ' && false",
		"stat 'safe.json ' && false",
		"test -f ' safe.json'",
	}, allCanaries...)

	// Direct unit verification of internal helpers (defense in depth even if called directly).
	resolvedRoot, rootErr := resolveConfinedPrecheckRoot(repo)
	if rootErr != nil {
		t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
	}
	procVars, _ := buildPrecheckProcessVars(fixtureEnv)
	clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)

	t.Run("direct_helper_trimspace_and_protected_c_dir_guards", func(t *testing.T) {
		t.Parallel()
		for _, padded := range []string{"pub.txt ", " pub.txt", "\tpub.txt", "pub.txt\u00a0", "sub ", " sub"} {
			if validateGitPathOperandLexical(padded) {
				t.Errorf("validateGitPathOperandLexical(%q) = true, want false", padded)
			}
			if validateGitPositionalArgLexical(padded) {
				t.Errorf("validateGitPositionalArgLexical(%q) = true, want false", padded)
			}
			if isSafeRelativePrecheckPath(padded) {
				t.Errorf("isSafeRelativePrecheckPath(%q) = true, want false", padded)
			}
			if _, cErr := confineServerPrecheckPath(resolvedRoot, padded); cErr == nil {
				t.Errorf("confineServerPrecheckPath(%q) = nil, want error", padded)
			}
		}

		for _, paddedSpec := range []string{
			"1,1:ren.txt ",
			"1,1: ren.txt",
			" 1,1:ren.txt",
			":fn:ren.txt ",
			":fn: ren.txt",
			"1,1:ren.txt\u00a0",
		} {
			if _, ok := extractGitLineRangeFilePath(paddedSpec); ok {
				t.Errorf("extractGitLineRangeFilePath(%q) = true, want false", paddedSpec)
			}
			if validateGitLineRangeSpecLexical(paddedSpec) {
				t.Errorf("validateGitLineRangeSpecLexical(%q) = true, want false", paddedSpec)
			}
		}

		if hasFollow, _, _, valid := gitLogFollowPathspec(parsedReadOnlyGitInvocation{
			subcommand:         "log",
			subArgs:            []string{"--follow", "--", "ren.txt "},
			hasDoubleDash:      true,
			postDoubleDashArgs: []string{"ren.txt "},
		}); !hasFollow || valid {
			t.Errorf("gitLogFollowPathspec(trailing space) = (hasFollow=%v, valid=%v), want (true, false)", hasFollow, valid)
		}
		if _, _, valid := gitBlameTarget(parsedReadOnlyGitInvocation{
			subcommand:         "blame",
			subArgs:            []string{"HEAD", "--", " ren.txt"},
			hasDoubleDash:      true,
			preDoubleDashArgs:  []string{"HEAD"},
			postDoubleDashArgs: []string{" ren.txt"},
		}); valid {
			t.Error("gitBlameTarget(leading space) = true, want false")
		}

		// 2D direct disk-collision guard check.
		for _, op := range []string{"HEAD:safe_sp.txt ", " HEAD:safe_sp.txt", "HEAD:safe_sp.txt\u00a0"} {
			if !gitOperandHasWorkspaceDiskCollision(resolvedRoot, resolvedRoot, resolvedRoot, nil, op) {
				t.Errorf("gitOperandHasWorkspaceDiskCollision(%q) = false, want true", op)
			}
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		allowed, confirmedBlobs, timedOut, canceled := verifyConfinedGitObjectOperands(
			ctx, t.Context(), gitBin,
			[]string{"show", "HEAD:safe_sp.txt "},
			parsedReadOnlyGitInvocation{
				subcommandIdx:     0,
				subcommand:        "show",
				subArgs:           []string{"HEAD:safe_sp.txt "},
				preDoubleDashArgs: []string{"HEAD:safe_sp.txt "},
				positionalArgs:    []string{"HEAD:safe_sp.txt "},
			},
			clauseEnv, resolvedRoot, resolvedRoot, resolvedRoot,
		)
		if timedOut || canceled || allowed || confirmedBlobs {
			t.Fatalf("verifyConfinedGitObjectOperands(HEAD:safe_sp.txt ) = (allowed=%v confirmed=%v to=%v canc=%v), want all false",
				allowed, confirmedBlobs, timedOut, canceled)
		}

		// 2C direct -C guards on verifyConfinedGitLocalConfigFilesNoIncludes and verifyConfinedGitControlFiles.
		for _, badCDir := range []string{".envdir", "agent", "link_envdir", "link_agent", "sub ", " sub"} {
			if _, rErr := resolveConfinedGitEffectiveDir(resolvedRoot, resolvedRoot, []string{badCDir}); rErr == nil {
				t.Errorf("resolveConfinedGitEffectiveDir(%q) = nil, want error", badCDir)
			}
			if verifyConfinedGitLocalConfigFilesNoIncludes(ctx, gitBin, []string{"-C", badCDir}, clauseEnv, resolvedRoot, isSafeGitPrecheckConfigEntry) {
				t.Errorf("verifyConfinedGitLocalConfigFilesNoIncludes(-C %q) = true, want false", badCDir)
			}
			if _, _, ctrlOK := verifyConfinedGitControlFiles(parsedReadOnlyGitInvocation{
				globalCDirs: []string{badCDir},
				subcommand:  "show",
			}, resolvedRoot, resolvedRoot); ctrlOK {
				t.Errorf("verifyConfinedGitControlFiles(-C %q) = true, want false", badCDir)
			}
		}
	})

	// Benign controls must keep passing on both runners.
	assertPrecheck3240AllPass(t, runners, "rem_3621_f2_benign", []string{
		"git -C sub status",
		"git status",
		"git log -n 5 --oneline",
		"git shortlog -sn HEAD",
		"git shortlog -sne HEAD",
		"git diff HEAD~1 -- README.md",
		"git show HEAD:safe.txt",
		"git blame -- safe.txt",
		"git log --follow -- safe.txt",
		"git log -L 1,1:safe.txt",
		"jq . safe.json",
		"jq '.name' package.json",
		"ls sub",
		"stat safe.json",
		"test -f safe.json",
	})
}
