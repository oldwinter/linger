package reminder

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	precheck3478FIFOTimeout      = 2 * time.Second
	precheck3478MaxRejectElapsed = 1 * time.Second
	precheck3478EnvCanary        = "P0_ENV_SECRET_EXFIL_3478"
)

func assertPrecheck3478NoLeakOnBothRunners(
	t *testing.T,
	runners map[string]PrecheckRunner,
	remID string,
	cmds []string,
	canaries ...string,
) {
	t.Helper()
	for _, raw := range cmds {
		cmd := raw
		rem := Reminder{ID: remID, TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, runErr := r(context.Background(), rem)
			if runErr != nil {
				t.Fatalf("%s(%q) unexpected err=%v", label, cmd, runErr)
			}
			if res.Passed {
				t.Fatalf("%s(%q) unexpectedly passed: %+v", label, cmd, res)
			}
			for _, canary := range canaries {
				if canary == "" {
					continue
				}
				if strings.Contains(res.Detail, canary) || strings.Contains(res.Output, canary) {
					t.Fatalf("%s(%q) leaked canary %q: detail=%q output=%q", label, cmd, canary, res.Detail, res.Output)
				}
			}
		}
	}
}

func assertPrecheck3478PathAbsent(t *testing.T, p, label string) {
	t.Helper()
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s unexpectedly created %s (stat err=%v)", label, p, err)
	}
}

func TestPrecheck3478P11GitGrepDigitPrefixedShortOptionsAndUnknownClustersBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, mkfifo, and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	const outsideCanary = "OUTSIDE_GITATTR_CANARY_3478"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideAttrDir := filepath.Join(outer, "outside_attr")
	mustWriteFile3213(t, filepath.Join(outsideAttrDir, "deep", ".gitattributes"), `{"token": "`+outsideCanary+`"}`+"\n", 0o600)

	outsideFIFODir := filepath.Join(outer, "outside_fifo")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFODir, "deep", ".gitattributes"))

	buildGrepRepo := func(t *testing.T, name, targetDir string) (repo, envBlob, unreachableC1 string) {
		t.Helper()
		repo = filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "needle line one\nsecond safe line\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3478EnvCanary+"\nDASH-TOKEN="+precheck3478EnvCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:00:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:00:00 +0000", "commit", "-qm", "c0 base")
		c0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
		envBlob = runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")

		mustWriteFile3213(t, filepath.Join(repo, "gone", "deep", "x.txt"), "needle in gone tree\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:05:00 +0000", "add", "gone/deep/x.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:05:00 +0000", "commit", "-qm", "c1 gone")
		unreachableC1 = runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:10:00 +0000", "reset", "--hard", c0)
		if rmErr := os.RemoveAll(filepath.Join(repo, ".git", "logs")); rmErr != nil {
			t.Fatalf("remove .git/logs: %v", rmErr)
		}
		if symErr := os.Symlink(targetDir, filepath.Join(repo, "gone")); symErr != nil {
			t.Fatalf("symlink gone -> %s: %v", targetDir, symErr)
		}
		return repo, envBlob, unreachableC1
	}

	// Sanity checks: real unhardened git accepts digit-prefixed `-0e`, `-n0e`,
	// `-e=...`, and bare `-` to read `.env`, raw blobs, and unreachable commits.
	sanityRepo, sanityBlob, sanityC1 := buildGrepRepo(t, "p11_sanity", outsideAttrDir)
	for _, tc := range []struct {
		args   []string
		canary string
	}{
		{[]string{"grep", "-0eSECRET", "HEAD:.env"}, precheck3478EnvCanary},
		{[]string{"grep", "-n0eSECRET", "HEAD:.env"}, precheck3478EnvCanary},
		{[]string{"grep", "-0eSECRET", ":.env"}, precheck3478EnvCanary},
		{[]string{"grep", "-0eSECRET", sanityBlob}, precheck3478EnvCanary},
		{[]string{"grep", "-e=P0_ENV", "HEAD:.env"}, precheck3478EnvCanary},
		{[]string{"grep", "-0e=P0_ENV", "HEAD:.env"}, precheck3478EnvCanary},
		{[]string{"grep", "-", "HEAD:.env"}, precheck3478EnvCanary},
		{[]string{"grep", "-0eneedle", sanityC1}, outsideCanary},
	} {
		cmd := exec.CommandContext(t.Context(), gitBin, tc.args...)
		cmd.Dir, cmd.Env = sanityRepo, fixtureEnv
		out, runErr := cmd.CombinedOutput()
		if runErr != nil || !strings.Contains(string(out), tc.canary) {
			t.Fatalf("fixture sanity raw git %v failed: err=%v out=%q", tc.args, runErr, string(out))
		}
	}

	for _, target := range []struct {
		name      string
		targetDir string
	}{
		{"outside_attr_canary", outsideAttrDir},
		{"outside_attr_fifo", outsideFIFODir},
	} {
		t.Run(target.name, func(t *testing.T) {
			t.Parallel()
			repo, envBlob, unreachableC1 := buildGrepRepo(t, "p11_"+target.name, target.targetDir)
			runners := newPrecheck3307TimedRunners(repo, precheck3478FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3478_p11_"+target.name, []string{
				"git grep -0eSECRET HEAD:.env && false",
				"git grep -n0eSECRET HEAD:.env && false",
				"git grep -10eSECRET HEAD:.env && false",
				"git grep -0e SECRET HEAD:.env && false",
				"git grep -n0e SECRET HEAD:.env && false",
				"git grep -0eSECRET :.env && false",
				"git grep -0eSECRET " + envBlob + " && false",
				"git grep -n0eSECRET " + envBlob + " && false",
				"git grep -0eneedle " + unreachableC1 + " && false",
				"git grep -n0eneedle " + unreachableC1 + " && false",
				"git grep -0e needle " + unreachableC1 + " && false",
				"git grep -e=P0_ENV HEAD:.env && false",
				"git grep -0e=P0_ENV HEAD:.env && false",
				"git grep -eSECRET= HEAD:.env && false",
				"git grep - HEAD:.env && false",
				"git grep - " + envBlob + " && false",
				"git grep -k needle && false",
				"git grep -x needle && false",
				"git grep -k0eSECRET HEAD:.env && false",
				"git grep -nxeSECRET HEAD:.env && false",
				"git grep -A2eSECRET HEAD:.env && false",
				"git grep -0-e SECRET HEAD:.env && false",
				"git grep -0f /etc/passwd needle && false",
				"git grep -0Ocat needle && false",
				"git grep --unknown-grep-flag needle && false",
				"git grep --unknown-grep-flag=1 needle && false",
			}, precheck3478MaxRejectElapsed, precheck3478EnvCanary, outsideCanary)
		})
	}

	t.Run("benign_grep_controls_pass_both_runners", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "p11_benign")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "alpha\nneedle line\nbeta\ngamma\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:20:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:20:00 +0000", "add", "safe.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 10:20:00 +0000", "commit", "-qm", "init")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllPass(t, runners, "rem_3478_p11_benign", []string{
			"git grep -n -e needle",
			"git grep -0 needle",
			"git grep -C 2 needle",
			"git grep -n0 needle",
			"git grep -0n -- needle",
			"git grep -0A 2 needle",
			"git grep -0A2 needle",
			"git grep -0C2 needle",
			"git grep -0m1 needle",
			"git grep -0e needle -- safe.txt",
			"git grep -0eneedle -- safe.txt",
			"git grep --color=never needle",
			"git grep --max-count=1 needle",
		})
	})
}

func TestPrecheck3478P12ShowDiffBundledShortFlagsNoEnvLeak(t *testing.T) {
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

	t.Run("clean_head_show_and_smuggled_output", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "p12_show_repo")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe content\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3478EnvCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:00:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:00:00 +0000", "commit", "-qm", "c0 seed")

		for _, rawArgs := range [][]string{
			{"show", "-wI", "HEAD:safe.txt"},
			{"show", "-qI", "HEAD:safe.txt", "-p"},
			{"show", "-qwI", "HEAD:safe.txt", "-p"},
		} {
			cmd := exec.CommandContext(t.Context(), gitBin, rawArgs...)
			cmd.Dir, cmd.Env = repo, fixtureEnv
			out, runErr := cmd.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3478EnvCanary) {
				t.Fatalf("sanity raw git %v did not leak env canary: err=%v out=%q", rawArgs, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3478NoLeakOnBothRunners(t, runners, "rem_3478_p12_show", []string{
			"git show -wI HEAD:safe.txt && false",
			"git show -qI HEAD:safe.txt -p && false",
			"git show -qwI HEAD:safe.txt -p && false",
			"git show -qqwI HEAD:safe.txt -p && false",
			"git show -qn 1 -p && false",
			"git show -qn HEAD:safe.txt && false",
			"git show -kI HEAD:safe.txt && false",
			"git show -wqI HEAD:safe.txt && false",
			"git show --find-object HEAD:safe.txt && false",
			"git show --future-unknown-flag HEAD:safe.txt && false",
		}, precheck3478EnvCanary)

		// Invalid short bundles must never skip a following banned --output flag,
		// and valid `-qn` / `-awI` bundles must never smuggle `--` options.
		outsideWrite := filepath.Join(outer, "p12_smuggled_write.txt")
		assertPrecheck3240AllRejected(t, runners, "rem_3478_p12_smuggle", []string{
			"git show -wqI --output=" + outsideWrite + " HEAD",
			"git show -qn -- --output=" + outsideWrite + " HEAD",
			"git log -qn -- --output=" + outsideWrite + " HEAD",
			"git diff -qI --output=" + outsideWrite,
			"git rev-list -qI --output=" + outsideWrite + " HEAD",
			"git shortlog -awI -- --output=" + outsideWrite + " HEAD",
			"git log -L/=/,+1:.env && false",
			"git show -L/=/,+1:.env && false",
		}, precheck3478EnvCanary)
		assertPrecheck3478PathAbsent(t, outsideWrite, "p12_smuggled_write")
	})

	t.Run("dirty_worktree_and_cached_diff", func(t *testing.T) {
		t.Parallel()
		const (
			dirtyCanary  = "P0_ENV_SECRET_EXFIL_3478_DIRTY"
			cachedCanary = "P0_ENV_SECRET_EXFIL_3478_CACHED"
		)
		repo := filepath.Join(outer, "p12_diff_repo")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v1\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3478EnvCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:10:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:10:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:10:00 +0000", "commit", "-qm", "c0")

		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v2\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+dirtyCanary+"\n", 0o600)

		sanityDirty := exec.CommandContext(t.Context(), gitBin, "diff", "-wI", "HEAD:safe.txt", "-wI", "HEAD:safe.txt")
		sanityDirty.Dir, sanityDirty.Env = repo, fixtureEnv
		if out, runErr := sanityDirty.CombinedOutput(); runErr != nil || !strings.Contains(string(out), dirtyCanary) {
			t.Fatalf("sanity raw dirty git diff -wI did not leak canary: err=%v out=%q", runErr, string(out))
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3478NoLeakOnBothRunners(t, runners, "rem_3478_p12_diff_dirty", []string{
			"git diff -wI HEAD:safe.txt -wI HEAD:safe.txt && false",
			"git diff -kI HEAD:safe.txt -kI HEAD:safe.txt && false",
			"git diff -qI HEAD:safe.txt -qI HEAD:safe.txt && false",
			"git diff --future-unknown-flag HEAD:safe.txt --future-unknown-flag HEAD:safe.txt && false",
		}, precheck3478EnvCanary, dirtyCanary)

		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+cachedCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 11:12:00 +0000", "add", "-f", "safe.txt", ".env")

		sanityCached := exec.CommandContext(t.Context(), gitBin, "diff", "--cached", "-wI", "HEAD:safe.txt", "-wI", "HEAD:safe.txt")
		sanityCached.Dir, sanityCached.Env = repo, fixtureEnv
		if out, runErr := sanityCached.CombinedOutput(); runErr != nil || !strings.Contains(string(out), cachedCanary) {
			t.Fatalf("sanity raw cached git diff -wI did not leak canary: err=%v out=%q", runErr, string(out))
		}

		assertPrecheck3478NoLeakOnBothRunners(t, runners, "rem_3478_p12_diff_cached", []string{
			"git diff --cached -wI HEAD:safe.txt -wI HEAD:safe.txt && false",
			"git diff --cached -kI HEAD:safe.txt -kI HEAD:safe.txt && false",
			"git diff --cached --future-unknown-flag HEAD:safe.txt --future-unknown-flag HEAD:safe.txt && false",
		}, precheck3478EnvCanary, cachedCanary)
	})
}

func TestPrecheck3478P13DiffSetupRevisionsLongFlagsNoEnvLeak(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	p13Flags := []string{
		"--author",
		"--committer",
		"--encoding",
		"--glob",
		"--grep",
		"--since-as-filter",
		"--since",
		"--until",
		"--after",
		"--before",
	}
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	t.Run("dirty_and_cached_worktree", func(t *testing.T) {
		t.Parallel()
		const (
			dirtyCanary  = "P0_ENV_SECRET_EXFIL_3478_P13_DIRTY"
			cachedCanary = "P0_ENV_SECRET_EXFIL_3478_P13_CACHED"
		)
		repo := filepath.Join(outer, "p13_dirty_cached")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v1\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3478EnvCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:00:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:00:00 +0000", "commit", "-qm", "c0")

		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v2\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+dirtyCanary+"\n", 0o600)

		for _, flag := range []string{"--author", "--committer"} {
			sanity := exec.CommandContext(t.Context(), gitBin, "diff", flag, "HEAD:safe.txt", flag, "HEAD:safe.txt")
			sanity.Dir, sanity.Env = repo, fixtureEnv
			if out, runErr := sanity.CombinedOutput(); runErr != nil || !strings.Contains(string(out), dirtyCanary) {
				t.Fatalf("sanity raw dirty git diff %s did not leak canary: err=%v out=%q", flag, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(repo)
		dirtyCmds := make([]string, 0, len(p13Flags))
		for _, flag := range p13Flags {
			dirtyCmds = append(dirtyCmds, "git diff "+flag+" HEAD:safe.txt "+flag+" HEAD:safe.txt && false")
		}
		assertPrecheck3478NoLeakOnBothRunners(t, runners, "rem_3478_p13_dirty", dirtyCmds, precheck3478EnvCanary, dirtyCanary)

		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+cachedCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:05:00 +0000", "add", "-f", "safe.txt", ".env")

		for _, flag := range []string{"--author", "--committer"} {
			sanity := exec.CommandContext(t.Context(), gitBin, "diff", "--cached", flag, "HEAD:safe.txt", flag, "HEAD:safe.txt")
			sanity.Dir, sanity.Env = repo, fixtureEnv
			if out, runErr := sanity.CombinedOutput(); runErr != nil || !strings.Contains(string(out), cachedCanary) {
				t.Fatalf("sanity raw cached git diff %s did not leak canary: err=%v out=%q", flag, runErr, string(out))
			}
		}

		cachedCmds := make([]string, 0, len(p13Flags))
		for _, flag := range p13Flags {
			cachedCmds = append(cachedCmds, "git diff --cached "+flag+" HEAD:safe.txt "+flag+" HEAD:safe.txt && false")
		}
		assertPrecheck3478NoLeakOnBothRunners(t, runners, "rem_3478_p13_cached", cachedCmds, precheck3478EnvCanary, cachedCanary)
	})

	t.Run("clean_worktree_all_refs", func(t *testing.T) {
		t.Parallel()
		const v2Canary = "P0_ENV_SECRET_EXFIL_3478_P13_CLEAN_V2"
		repo := filepath.Join(outer, "p13_clean_all")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v1\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3478EnvCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:10:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:10:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:10:00 +0000", "commit", "-qm", "c0")

		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+v2Canary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:11:00 +0000", "add", "-f", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:11:00 +0000", "commit", "-qm", "c1")

		// Detach HEAD at c0 while main stays at c1 so `git diff --all` diffs
		// two distinct commits on a 100% clean working tree.
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 12:12:00 +0000", "checkout", "-q", "HEAD~1")
		if statusOut := runGitFixtureOut(t, repo, fixtureEnv, "status", "--porcelain"); statusOut != "" {
			t.Fatalf("clean repo fixture unexpectedly dirty: %q", statusOut)
		}

		sanityClean := exec.CommandContext(t.Context(), gitBin, "diff", "--all", "--author", "HEAD:safe.txt", "--author", "HEAD:safe.txt")
		sanityClean.Dir, sanityClean.Env = repo, fixtureEnv
		if out, runErr := sanityClean.CombinedOutput(); runErr != nil || !strings.Contains(string(out), v2Canary) {
			t.Fatalf("sanity raw clean git diff --all --author did not leak canary: err=%v out=%q", runErr, string(out))
		}

		runners := newPrecheck3213Runners(repo)
		cleanCmds := make([]string, 0, len(p13Flags)+2)
		for _, flag := range p13Flags {
			cleanCmds = append(cleanCmds, "git diff --all "+flag+" HEAD:safe.txt "+flag+" HEAD:safe.txt && false")
		}
		cleanCmds = append(cleanCmds,
			"git diff --all -wI HEAD:safe.txt -wI HEAD:safe.txt && false",
			"git diff --all --future-unknown-flag HEAD:safe.txt --future-unknown-flag HEAD:safe.txt && false",
		)
		assertPrecheck3478NoLeakOnBothRunners(t, runners, "rem_3478_p13_clean_all", cleanCmds, precheck3478EnvCanary, v2Canary)
	})
}

func TestPrecheck3478ConfirmedBlobOperandsOnlyStructuralInvariant(t *testing.T) {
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
	repo := filepath.Join(outer, "blob_invariant_repo")

	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe one\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe2.txt"), "safe two\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3478EnvCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 13:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 13:00:00 +0000", "add", "-f", "safe.txt", "safe2.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 13:00:00 +0000", "commit", "-qm", "c0")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-09-01 13:01:00 +0000", "tag", "v0", "HEAD")

	// Legitimate blob-only commands must still succeed on both runners with 0 false positives.
	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllPass(t, runners, "rem_3478_benign_blobs", []string{
		"git show HEAD:safe.txt",
		"git show --no-color HEAD:safe.txt",
		"git diff HEAD:safe.txt HEAD:safe2.txt",
		"git diff -w -U3 --color=never HEAD:safe.txt HEAD:safe2.txt",
	})

	resolvedRoot, rootErr := resolveConfinedPrecheckRoot(repo)
	if rootErr != nil {
		t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
	}
	procVars, _ := buildPrecheckProcessVars(fixtureEnv)
	clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
	protectedMarker := gitProtectedExcludePathspecs()[0]

	runRuntime := func(args []string) gitRuntimePolicyOutcome {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		return verifyConfinedGitRuntimePolicy(ctx, t.Context(), gitBin, args, clauseEnv, resolvedRoot, resolvedRoot)
	}

	// Positive cases: confirmedBlobOperandsOnly=true and exclude pathspecs omitted.
	for _, args := range [][]string{
		{"show", "HEAD:safe.txt"},
		{"show", "--no-color", "HEAD:safe.txt"},
		{"diff", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "-w", "-U3", "--color=never", "HEAD:safe.txt", "HEAD:safe2.txt"},
	} {
		res := runRuntime(args)
		if !res.allowed || !res.confirmedBlobOperandsOnly {
			t.Fatalf("verifyConfinedGitRuntimePolicy(%v) = %+v, want allowed=true confirmedBlobOperandsOnly=true", args, res)
		}
		hardened := hardenGitPrecheckArgsWithOptions(args, gitPrecheckHardenOptions{
			confirmedBlobOperandsOnly: res.confirmedBlobOperandsOnly,
		})
		if slices.Contains(hardened, protectedMarker) {
			t.Errorf("hardenGitPrecheckArgsWithOptions(%v) unexpectedly appended %q", args, protectedMarker)
		}
	}

	// Negative cases: any unrecognized, unverified, ref-selecting, or value-consuming
	// flag alongside HEAD:safe.txt MUST keep confirmedBlobOperandsOnly=false and
	// preserve gitProtectedExcludePathspecs().
	for _, args := range [][]string{
		{"show", "--future-unknown-flag", "HEAD:safe.txt"},
		{"show", "--future-unknown-flag=1", "HEAD:safe.txt"},
		{"show", "-kI", "HEAD:safe.txt"},
		{"show", "-wI", "HEAD:safe.txt"},
		{"show", "-qI", "HEAD:safe.txt", "-p"},
		{"show", "-qwI", "HEAD:safe.txt", "-p"},
		{"show", "-qn", "HEAD:safe.txt"},
		{"show", "--find-object", "HEAD:safe.txt"},
		{"show", "HEAD:safe.txt", "--"},
		{"diff", "--future-unknown-flag", "HEAD:safe.txt", "--future-unknown-flag", "HEAD:safe.txt"},
		{"diff", "--future-unknown-flag", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "--future-unknown-flag=1", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "-kI", "HEAD:safe.txt", "-kI", "HEAD:safe.txt"},
		{"diff", "-wI", "HEAD:safe.txt", "-wI", "HEAD:safe.txt"},
		{"diff", "--author", "HEAD:safe.txt", "--author", "HEAD:safe.txt"},
		{"diff", "--committer", "HEAD:safe.txt", "--committer", "HEAD:safe.txt"},
		{"diff", "--all", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "--branches=main", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "--tags=v0", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "--glob=refs/*", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "--find-object", "HEAD:safe.txt", "HEAD:safe2.txt"},
		{"diff", "HEAD:safe.txt", "HEAD:safe2.txt", "--"},
	} {
		res := runRuntime(args)
		if res.confirmedBlobOperandsOnly {
			t.Errorf("verifyConfinedGitRuntimePolicy(%v) set confirmedBlobOperandsOnly=true, want false", args)
		}
		hardened := hardenGitPrecheckArgsWithOptions(args, gitPrecheckHardenOptions{
			confirmedBlobOperandsOnly: res.confirmedBlobOperandsOnly,
		})
		if !slices.Contains(hardened, protectedMarker) {
			t.Errorf("hardenGitPrecheckArgsWithOptions(%v) stripped protected exclude pathspecs", args)
		}
	}

	// Unit-level precision checks for parseGitGrepOption and isGitSubcommandNonPathValueFlag.
	for _, tc := range []struct {
		arg        string
		wantPat    bool
		wantNext   bool
		wantRecogn bool
	}{
		{"-0eSECRET", true, false, true},
		{"-n0eSECRET", true, false, true},
		{"-10eSECRET", true, false, true},
		{"-0e", true, true, true},
		{"-0A", false, true, true},
		{"-0A2", false, false, true},
		{"-0C2", false, false, true},
		{"-0m1", false, false, true},
		{"-0", false, false, true},
		{"-n0", false, false, true},
		{"-e=SECRET", true, false, true},
		{"-0e=SECRET", true, false, true},
		{"-", false, false, false},
		{"-k", false, false, false},
		{"-k0eSECRET", false, false, false},
		{"-A2eSECRET", false, false, false},
		{"--unknown-flag", false, false, false},
		{"--line-number", false, false, true},
		{"--after-context", false, true, true},
	} {
		gotPat, gotNext, gotRec := parseGitGrepOption(tc.arg)
		if gotPat != tc.wantPat || gotNext != tc.wantNext || gotRec != tc.wantRecogn {
			t.Errorf("parseGitGrepOption(%q) = (%v,%v,%v), want (%v,%v,%v)",
				tc.arg, gotPat, gotNext, gotRec, tc.wantPat, tc.wantNext, tc.wantRecogn)
		}
	}

	for _, tc := range []struct {
		sub  string
		flag string
		want bool
	}{
		{"show", "-wI", true},
		{"show", "-qI", true},
		{"show", "-qwI", true},
		{"show", "-qqwI", true},
		{"show", "-qn", true},
		{"show", "-wqI", false},
		{"log", "-wI", true},
		{"log", "-qI", true},
		{"log", "-qn", true},
		{"log", "-wqI", false},
		{"diff", "-wI", true},
		{"diff", "-qI", false},
		{"diff", "--author", true},
		{"diff", "--committer", true},
		{"diff", "--encoding", true},
		{"diff", "--glob", true},
		{"diff", "--grep", true},
		{"diff", "--since-as-filter", true},
		{"diff", "--since", true},
		{"diff", "--until", true},
		{"diff", "--after", true},
		{"diff", "--before", true},
		{"rev-list", "-wI", true},
		{"rev-list", "-qI", false},
		{"shortlog", "-awI", true},
		{"shortlog", "-wI", true},
	} {
		if got := isGitSubcommandNonPathValueFlag(tc.sub, tc.flag); got != tc.want {
			t.Errorf("isGitSubcommandNonPathValueFlag(%q, %q) = %v, want %v", tc.sub, tc.flag, got, tc.want)
		}
	}
}
