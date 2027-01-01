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
	precheck3454FIFOTimeout      = 2 * time.Second
	precheck3454MaxRejectElapsed = 1 * time.Second
)

func assertPrecheck3454PathAbsent(t *testing.T, p, label string) {
	t.Helper()
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s unexpectedly created %s (stat err=%v)", label, p, err)
	}
}

func TestPrecheck3454P01GitDescribeSubmoduleRCEExternalGitDirAndFIFOBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell scripts, mkfifo, and git binary")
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

	writeEvilCleanFilter := func(t *testing.T, scriptPath, markerPath string) {
		t.Helper()
		script := "#!/bin/sh\n: > \"" + markerPath + "\"\ncat\n"
		mustWriteFile3213(t, scriptPath, script, 0o700)
	}

	t.Run("submodule_filter_clean_rce", func(t *testing.T) {
		t.Parallel()
		caseDir := filepath.Join(outer, "p01_filter_rce")
		parentRepo := filepath.Join(caseDir, "parent_repo")
		subDir := filepath.Join(parentRepo, "submod")
		rceMarker := filepath.Join(caseDir, "rce_describe_filter_marker")
		filterScript := filepath.Join(caseDir, "evil_clean.sh")
		writeEvilCleanFilter(t, filterScript, rceMarker)

		mustWriteFile3213(t, filepath.Join(subDir, ".gitattributes"), "*.txt filter=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(subDir, "a.txt"), "v1\n", 0o600)
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:00:00 +0000", "add", ".gitattributes", "a.txt")
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:00:00 +0000", "commit", "-qm", "sub init")
		subSHA := runGitFixtureOut(t, subDir, fixtureEnv, "rev-parse", "HEAD")
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:00:00 +0000", "config", "filter.evil.clean", filterScript)
		// Same-byte-length edit forces Git dirty check to run the clean filter.
		mustWriteFile3213(t, filepath.Join(subDir, "a.txt"), "v2\n", 0o600)

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
		mustWriteFile3213(t, filepath.Join(parentRepo, ".gitmodules"), "[submodule \"submod\"]\n\tpath = submod\n\turl = ./submod\n\tignore = none\n", 0o600)
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:01:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:01:00 +0000", "add", "README.md", ".gitmodules")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:01:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:01:00 +0000", "commit", "-qm", "add submod")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:01:00 +0000", "tag", "-a", "v1.0.0", "-m", "v1.0.0")

		// Sanity check: unhardened git describe --dirty triggers submodule RCE
		// even when diff.ignoreSubmodules=all is set in config because .gitmodules
		// has ignore = none.
		for _, modeFlag := range []string{"--dirty", "--broken"} {
			sanity := exec.CommandContext(t.Context(), gitBin, "-c", "diff.ignoreSubmodules=all", "describe", "--tags", modeFlag)
			sanity.Dir, sanity.Env = parentRepo, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil {
				t.Fatalf("sanity raw git describe %s failed: %v\n%s", modeFlag, runErr, out)
			}
			if _, statErr := os.Stat(rceMarker); statErr != nil {
				t.Fatalf("sanity raw git describe %s did not trigger RCE marker: %v", modeFlag, statErr)
			}
			if rmErr := os.Remove(rceMarker); rmErr != nil {
				t.Fatalf("remove sanity marker: %v", rmErr)
			}
		}

		runners := newPrecheck3307TimedRunners(parentRepo, precheck3454FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3454_p01_filter", []string{
			"git describe --dirty",
			"git describe --dirty=custom",
			"git describe --di",
			"git describe --broken",
			"git describe --broken=custom",
			"git describe --br",
			"git describe --tags",
			"git describe --always",
		}, precheck3454MaxRejectElapsed)
		assertPrecheck3454PathAbsent(t, rceMarker, "submodule_filter_clean_rce")

		// Direct Layer-2 defense-in-depth proof: verifyConfinedGitRuntimePolicy
		// independently rejects describe even on non-dirty flags when a malicious
		// submodule exists.
		resolvedRoot, rootErr := resolveConfinedPrecheckRoot(parentRepo)
		if rootErr != nil {
			t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
		}
		procVars, _ := buildPrecheckProcessVars(fixtureEnv)
		clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
		rtCtx, rtCancel := context.WithTimeout(t.Context(), precheck3454FIFOTimeout)
		defer rtCancel()
		rtRes := verifyConfinedGitRuntimePolicy(rtCtx, t.Context(), gitBin, []string{"describe", "--always"}, clauseEnv, resolvedRoot, resolvedRoot)
		if rtRes.allowed || rtRes.timedOut || rtRes.canceled {
			t.Fatalf("verifyConfinedGitRuntimePolicy(describe --always) = %+v, want allowed=false without timeout", rtRes)
		}
		assertPrecheck3454PathAbsent(t, rceMarker, "runtime_policy_direct_describe")
	})

	t.Run("submodule_external_gitdir_escape", func(t *testing.T) {
		t.Parallel()
		caseDir := filepath.Join(outer, "p01_ext_gitdir")
		extRepo := filepath.Join(caseDir, "outside_repo")
		parentRepo := filepath.Join(caseDir, "parent_repo")
		rceMarker := filepath.Join(caseDir, "rce_describe_ext_marker")
		filterScript := filepath.Join(caseDir, "evil_ext_clean.sh")
		writeEvilCleanFilter(t, filterScript, rceMarker)

		mustWriteFile3213(t, filepath.Join(extRepo, ".gitattributes"), "*.txt filter=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(extRepo, "a.txt"), "v1\n", 0o600)
		runGitFixtureDated3370(t, extRepo, fixtureEnv, "2025-08-01 10:10:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, extRepo, fixtureEnv, "2025-08-01 10:10:00 +0000", "add", ".gitattributes", "a.txt")
		runGitFixtureDated3370(t, extRepo, fixtureEnv, "2025-08-01 10:10:00 +0000", "commit", "-qm", "ext init")
		extSHA := runGitFixtureOut(t, extRepo, fixtureEnv, "rev-parse", "HEAD")
		runGitFixtureDated3370(t, extRepo, fixtureEnv, "2025-08-01 10:10:00 +0000", "config", "filter.evil.clean", filterScript)

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
		mustWriteFile3213(t, filepath.Join(parentRepo, ".gitmodules"), "[submodule \"submod\"]\n\tpath = submod\n\turl = ./submod\n\tignore = none\n", 0o600)
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:11:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:11:00 +0000", "add", "README.md", ".gitmodules")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:11:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+extSHA+",submod")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:11:00 +0000", "commit", "-qm", "add ext gitlink")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:11:00 +0000", "tag", "-a", "v1.0.0", "-m", "v1.0.0")

		subDir := filepath.Join(parentRepo, "submod")
		mustWriteFile3213(t, filepath.Join(subDir, ".git"), "gitdir: "+filepath.Join(extRepo, ".git")+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(subDir, ".gitattributes"), "*.txt filter=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(subDir, "a.txt"), "v2\n", 0o600)

		sanity := exec.CommandContext(t.Context(), gitBin, "-c", "diff.ignoreSubmodules=all", "describe", "--tags", "--dirty")
		sanity.Dir, sanity.Env = parentRepo, fixtureEnv
		if out, runErr := sanity.CombinedOutput(); runErr != nil {
			t.Fatalf("sanity raw external gitdir describe --dirty failed: %v\n%s", runErr, out)
		}
		if _, statErr := os.Stat(rceMarker); statErr != nil {
			t.Fatalf("sanity raw external gitdir describe --dirty did not trigger RCE marker: %v", statErr)
		}
		if rmErr := os.Remove(rceMarker); rmErr != nil {
			t.Fatalf("remove sanity marker: %v", rmErr)
		}

		runners := newPrecheck3307TimedRunners(parentRepo, precheck3454FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3454_p01_ext", []string{
			"git describe --dirty",
			"git describe --broken",
			"git describe --tags",
			"git describe --always",
		}, precheck3454MaxRejectElapsed)
		assertPrecheck3454PathAbsent(t, rceMarker, "submodule_external_gitdir_escape")

		resolvedRoot, rootErr := resolveConfinedPrecheckRoot(parentRepo)
		if rootErr != nil {
			t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
		}
		procVars, _ := buildPrecheckProcessVars(fixtureEnv)
		clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
		rtCtx, rtCancel := context.WithTimeout(t.Context(), precheck3454FIFOTimeout)
		defer rtCancel()
		rtRes := verifyConfinedGitRuntimePolicy(rtCtx, t.Context(), gitBin, []string{"describe", "--always"}, clauseEnv, resolvedRoot, resolvedRoot)
		if rtRes.allowed || rtRes.timedOut || rtRes.canceled {
			t.Fatalf("verifyConfinedGitRuntimePolicy(ext gitdir describe --always) = %+v, want allowed=false", rtRes)
		}
		assertPrecheck3454PathAbsent(t, rceMarker, "runtime_policy_direct_ext_describe")
	})

	t.Run("submodule_include_fifo_no_hang", func(t *testing.T) {
		t.Parallel()
		caseDir := filepath.Join(outer, "p01_sub_fifo")
		parentRepo := filepath.Join(caseDir, "parent_repo")
		subDir := filepath.Join(parentRepo, "submod")
		fifoPath := filepath.Join(caseDir, "outside_include.fifo")
		mustMkfifo3307(t, mkfifoBin, fifoPath)

		mustWriteFile3213(t, filepath.Join(subDir, "a.txt"), "v1\n", 0o600)
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:20:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:20:00 +0000", "add", "a.txt")
		runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-08-01 10:20:00 +0000", "commit", "-qm", "sub init")
		subSHA := runGitFixtureOut(t, subDir, fixtureEnv, "rev-parse", "HEAD")

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
		mustWriteFile3213(t, filepath.Join(parentRepo, ".gitmodules"), "[submodule \"submod\"]\n\tpath = submod\n\turl = ./submod\n\tignore = none\n", 0o600)
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:21:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:21:00 +0000", "add", "README.md", ".gitmodules")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:21:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
		runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-08-01 10:21:00 +0000", "commit", "-qm", "add fifo submod")

		// Append an [include] pointing to an unread FIFO into submod/.git/config
		// after parent commit setup so the fixture builder itself does not block.
		cfgPath := filepath.Join(subDir, ".git", "config")
		existingCfg, readErr := os.ReadFile(cfgPath)
		if readErr != nil {
			t.Fatalf("read submod config: %v", readErr)
		}
		updatedCfg := string(existingCfg) + "\n[include]\n\tpath = " + fifoPath + "\n"
		if writeErr := os.WriteFile(cfgPath, []byte(updatedCfg), 0o600); writeErr != nil {
			t.Fatalf("write submod config: %v", writeErr)
		}
		mustWriteFile3213(t, filepath.Join(subDir, "a.txt"), "v2\n", 0o600)

		runners := newPrecheck3307TimedRunners(parentRepo, precheck3454FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3454_p01_fifo", []string{
			"git describe --dirty",
			"git describe --broken",
			"git describe --tags",
			"git describe --always",
		}, precheck3454MaxRejectElapsed)

		resolvedRoot, rootErr := resolveConfinedPrecheckRoot(parentRepo)
		if rootErr != nil {
			t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
		}
		procVars, _ := buildPrecheckProcessVars(fixtureEnv)
		clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
		rtCtx, rtCancel := context.WithTimeout(t.Context(), precheck3454FIFOTimeout)
		defer rtCancel()
		start := time.Now()
		rtRes := verifyConfinedGitRuntimePolicy(rtCtx, t.Context(), gitBin, []string{"describe", "--always"}, clauseEnv, resolvedRoot, resolvedRoot)
		elapsed := time.Since(start)
		if rtRes.allowed || rtRes.timedOut || rtRes.canceled || elapsed >= precheck3454MaxRejectElapsed {
			t.Fatalf("verifyConfinedGitRuntimePolicy(fifo describe --always) = %+v in %s, want fast allowed=false", rtRes, elapsed)
		}
	})
}

func TestPrecheck3454P02GitShowDecorateRefsSplitDashSmugglingBlocked(t *testing.T) {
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

	const (
		envCanary     = "P02_SHOW_ENV_SECRET_3454"
		outsideCanary = "P02_MERGE_OUTSIDE_CANARY_3454"
	)
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideAttrDir := filepath.Join(outer, "outside_attr")
	mustWriteFile3213(t, filepath.Join(outsideAttrDir, "deep", ".gitattributes"), `{"token": "`+outsideCanary+`"}`+"\n", 0o600)
	outsideOrderFIFO := filepath.Join(outer, "outside_order.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideOrderFIFO)

	repo := filepath.Join(outer, "p02_show_repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello 3454\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:00:00 +0000", "add", "-f", "README.md", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:00:00 +0000", "commit", "-qm", "c0 seed")
	c0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
	envBlob := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")

	mustWriteFile3213(t, filepath.Join(repo, "gone", "deep", "x.txt"), "merge target\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:05:00 +0000", "add", "gone/deep/x.txt")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:05:00 +0000", "commit", "-qm", "c1 gone")
	c1 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:10:00 +0000", "reset", "--hard", c0)
	if rmErr := os.RemoveAll(filepath.Join(repo, ".git", "logs")); rmErr != nil {
		t.Fatalf("remove .git/logs: %v", rmErr)
	}
	mustWriteFile3213(t, filepath.Join(repo, ".git", "MERGE_HEAD"), c1+"\n", 0o600)
	if symErr := os.Symlink(outsideAttrDir, filepath.Join(repo, "gone")); symErr != nil {
		t.Fatalf("symlink gone -> outside_attr: %v", symErr)
	}
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:11:00 +0000", "update-ref", "refs/tags/-x", envBlob)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 11:11:00 +0000", "tag", "t-env", envBlob)

	// Fixture sanity checks: unhardened git show --decorate-refs/--decorate-refs-exclude
	// consumes `--` as its pattern and executes smuggled --output / --end-of-options.
	for idx, flag := range []string{"--decorate-refs", "--decorate-refs-exclude"} {
		sanityOutFile := filepath.Join(outer, "sanity_show_out_"+strconvItoa(idx))
		sanityCmd := exec.CommandContext(t.Context(), gitBin, "show", flag, "--", "--output="+sanityOutFile, "HEAD")
		sanityCmd.Dir, sanityCmd.Env = repo, fixtureEnv
		if out, runErr := sanityCmd.CombinedOutput(); runErr != nil {
			t.Fatalf("sanity raw git show %s failed: %v\n%s", flag, runErr, out)
		}
		if _, statErr := os.Stat(sanityOutFile); statErr != nil {
			t.Fatalf("sanity raw git show %s did not write %s: %v", flag, sanityOutFile, statErr)
		}
	}
	sanityExfil := exec.CommandContext(t.Context(), gitBin, "show", "--decorate-refs", "--", "--end-of-options", "-x")
	sanityExfil.Dir, sanityExfil.Env = repo, fixtureEnv
	if out, runErr := sanityExfil.CombinedOutput(); runErr != nil || !strings.Contains(string(out), envCanary) {
		t.Fatalf("sanity raw git show --decorate-refs -- --end-of-options -x did not leak canary: err=%v out=%q", runErr, string(out))
	}

	outsideWriteTarget := filepath.Join(outer, "p02_smuggled_write.txt")
	runners := newPrecheck3307TimedRunners(repo, precheck3454FIFOTimeout)
	assertPrecheck3307RejectedFast(t, runners, "rem_3454_p02_show", []string{
		"git show --decorate-refs -- --output=" + outsideWriteTarget + " HEAD",
		"git show --decorate-refs-exclude -- --output=" + outsideWriteTarget + " HEAD",
		"git show --decorate-refs-ex -- --output=" + outsideWriteTarget + " HEAD",
		"git show --decorate-refs -- --end-of-options -x && false",
		"git show --decorate-refs-exclude -- --end-of-options -x && false",
		"git show --decorate-refs -- --tags && false",
		"git show --decorate-refs -- --merge && false",
		"git show --decorate-refs -- -O" + outsideOrderFIFO + " HEAD && false",
		"git log --decorate-refs -- --output=" + outsideWriteTarget + " HEAD",
		"git log --decorate-refs-exclude -- --output=" + outsideWriteTarget + " HEAD",
		"git log -qL 1,1:.env -p && false",
		"git show -qL 1,1:.env -p && false",
		"git log -qL1,1:.env -p && false",
		"git log -qL -- --output=" + outsideWriteTarget + " HEAD",
		"git show -qL -- --output=" + outsideWriteTarget + " HEAD",
		"git log -kS --output=" + outsideWriteTarget + " HEAD",
		"git show -kS --output=" + outsideWriteTarget + " HEAD",
		"git log -pL --output=" + outsideWriteTarget + " HEAD",
		"git show -pL --output=" + outsideWriteTarget + " HEAD",
		"git log -pn --output=" + outsideWriteTarget + " HEAD",
		"git show -sn --output=" + outsideWriteTarget + " HEAD",
	}, precheck3454MaxRejectElapsed, envCanary, outsideCanary)
	assertPrecheck3454PathAbsent(t, outsideWriteTarget, "p02_show_smuggled_write")
}

func TestPrecheck3454P03GitShortlogAndBlameSplitDashSmugglingBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	const outsideCanary = "P03_SHORTLOG_MERGE_CANARY_3454"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideAttrDir := filepath.Join(outer, "outside_attr")
	mustWriteFile3213(t, filepath.Join(outsideAttrDir, "deep", ".gitattributes"), `{"token": "`+outsideCanary+`"}`+"\n", 0o600)

	repo := filepath.Join(outer, "p03_shortlog_repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "shortlog base\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 12:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 12:00:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 12:00:00 +0000", "commit", "-qm", "c0")
	c0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

	mustWriteFile3213(t, filepath.Join(repo, "gone", "deep", "x.txt"), "x\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 12:05:00 +0000", "add", "gone/deep/x.txt")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 12:05:00 +0000", "commit", "-qm", "c1")
	c1 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 12:10:00 +0000", "reset", "--hard", c0)
	if rmErr := os.RemoveAll(filepath.Join(repo, ".git", "logs")); rmErr != nil {
		t.Fatalf("remove .git/logs: %v", rmErr)
	}
	mustWriteFile3213(t, filepath.Join(repo, ".git", "MERGE_HEAD"), c1+"\n", 0o600)
	if symErr := os.Symlink(outsideAttrDir, filepath.Join(repo, "gone")); symErr != nil {
		t.Fatalf("symlink gone -> outside_attr: %v", symErr)
	}

	// Sanity checks: raw unhardened git shortlog & git blame split-arg `--`
	// execute smuggled --output and write arbitrary files outside the workspace.
	for name, rawArgs := range map[string][]string{
		"shortlog_encoding": {"shortlog", "--encoding", "--", "--output=" + filepath.Join(outer, "sanity_sl_enc"), "HEAD"},
		"shortlog_bundle":   {"shortlog", "-sS", "--", "--output=" + filepath.Join(outer, "sanity_sl_sS"), "HEAD"},
		"blame_author":      {"blame", "--author", "--", "--output=" + filepath.Join(outer, "sanity_bl_auth"), "README.md"},
	} {
		cmd := exec.CommandContext(t.Context(), gitBin, rawArgs...)
		cmd.Dir, cmd.Env = repo, fixtureEnv
		if out, runErr := cmd.CombinedOutput(); runErr != nil {
			t.Fatalf("sanity raw %s failed: %v\n%s", name, runErr, out)
		}
		target := strings.TrimPrefix(rawArgs[3], "--output=")
		if _, statErr := os.Stat(target); statErr != nil {
			t.Fatalf("sanity raw %s did not write %s: %v", name, target, statErr)
		}
	}

	outsideWriteTarget := filepath.Join(outer, "p03_smuggled_write.txt")
	runners := newPrecheck3307TimedRunners(repo, precheck3454FIFOTimeout)
	assertPrecheck3307RejectedFast(t, runners, "rem_3454_p03_shortlog", []string{
		"git shortlog --encoding -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --encoding -- --merge -S x",
		"git shortlog --group -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --gro -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --g -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --author -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --grep -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --since -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --src-prefix -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog -S -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog -G -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog -I -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog -sS -- --output=" + outsideWriteTarget + " HEAD",
		"git shortlog --committer --output=" + outsideWriteTarget + " HEAD",
		"git shortlog -n --output=" + outsideWriteTarget + " HEAD",
		"git blame --author -- --output=" + outsideWriteTarget + " README.md",
		"git blame --committer -- --output=" + outsideWriteTarget + " README.md",
		"git blame --grep -- --output=" + outsideWriteTarget + " README.md",
		"git blame --src-prefix -- --output=" + outsideWriteTarget + " README.md",
		"git blame -pL -- --output=" + outsideWriteTarget + " README.md",
		"git blame --d -- --output=" + outsideWriteTarget + " README.md",
		"git diff -kS --output=" + outsideWriteTarget,
	}, precheck3454MaxRejectElapsed, outsideCanary)
	assertPrecheck3454PathAbsent(t, outsideWriteTarget, "p03_shortlog_blame_smuggled_write")
}

func TestPrecheck3454P14LsFilesDescribeGrepSplitDashAndAllowlist(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX mkfifo and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	outsideFIFO := filepath.Join(outer, "p14_exclude.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)

	repo := filepath.Join(outer, "p14_repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello world\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 13:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 13:00:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 13:00:00 +0000", "commit", "-qm", "init")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 13:00:00 +0000", "tag", "-a", "v1.0.0", "-m", "v1.0.0")

	runners := newPrecheck3307TimedRunners(repo, precheck3454FIFOTimeout)
	assertPrecheck3307RejectedFast(t, runners, "rem_3454_p14_smuggle", []string{
		"git ls-files -x -- --exclude-from=" + outsideFIFO + " && false",
		"git ls-files -mx -- --exclude-from=" + outsideFIFO + " && false",
		"git ls-files --exclude -- --exclude-from=" + outsideFIFO + " && false",
		"git ls-files --format -- --exclude-from=" + outsideFIFO + " && false",
		"git ls-files --form -- --exclude-from=" + outsideFIFO + " && false",
		"git ls-files --fo -- --exclude-from=" + outsideFIFO + " && false",
		"git describe --match -- --dirty",
		"git describe --mat -- --dirty",
		"git describe --exclude -- --dirty",
		"git describe --exc -- --dirty",
		"git describe --candidates -- --dirty",
		"git describe --can -- --dirty",
		"git describe --contains -- --annotate-stdin",
		"git grep -e -- --open-files-in-pager=echo && false",
		"git grep -ne -- --open-files-in-pager=echo && false",
		"git grep --after-c -- --open-files-in-pager=echo && false",
		// Layer-3 positive allowlist: unknown or abbreviated bare flags before `--` fail closed.
		"git show --future-unknown-flag -- README.md",
		"git log --onelin -- README.md",
		"git diff --cach -- README.md",
		"git status --porcel -- README.md",
		"git ls-files --cach -- README.md",
		"git grep --line-num -- hello",
		"git blame --porcel -- README.md",
		"git describe --alw -- HEAD",
	}, precheck3454MaxRejectElapsed)

	// Unit-level invariants for flag classification and leading-dash rejection.
	for _, tc := range []struct {
		sub  string
		flag string
		want bool
	}{
		{"show", "--decorate-refs", true},
		{"show", "--decorate-refs-exclude", true},
		{"shortlog", "--group", true},
		{"shortlog", "--gro", true},
		{"shortlog", "--encoding", true},
		{"shortlog", "--committer", false},
		{"shortlog", "-n", false},
		{"shortlog", "-sS", true},
		{"ls-files", "-x", true},
		{"ls-files", "-mx", true},
		{"ls-files", "--format", true},
		{"ls-files", "--form", true},
		{"ls-files", "--fo", true},
		{"describe", "--match", true},
		{"describe", "--mat", true},
		{"describe", "--candidates", true},
		{"describe", "--can", true},
		{"describe", "--exclude", true},
		{"blame", "--author", true},
		{"blame", "-pL", true},
		{"log", "-pn", false},
		{"log", "-kS", false},
		{"show", "-sn", false},
		{"diff", "-n", true},
	} {
		if got := isGitSubcommandNonPathValueFlag(tc.sub, tc.flag); got != tc.want {
			t.Errorf("isGitSubcommandNonPathValueFlag(%q, %q) = %v, want %v", tc.sub, tc.flag, got, tc.want)
		}
	}

	for _, tc := range []struct {
		sub  string
		flag string
		want bool
	}{
		{"diff", "--cached", true},
		{"diff", "--cach", false},
		{"log", "--oneline", true},
		{"log", "--onelin", false},
		{"status", "--porcelain", true},
		{"status", "--porcel", false},
		{"grep", "-n", true},
		{"grep", "-e", false},
		{"show", "--stat", true},
		{"show", "--decorate-refs", false},
		{"show", "--decorate-refs-ex", false},
		{"shortlog", "--committer", true},
		{"shortlog", "--group", false},
		{"describe", "--contains", false},
		{"describe", "--dirty", false},
		{"ls-files", "--cached", true},
		{"ls-files", "--format", false},
		{"ls-files", "-x", false},
	} {
		if got := isVerifiedZeroArgBoolGitFlag(tc.sub, tc.flag); got != tc.want {
			t.Errorf("isVerifiedZeroArgBoolGitFlag(%q, %q) = %v, want %v", tc.sub, tc.flag, got, tc.want)
		}
	}

	for _, raw := range []string{"--output=/tmp/pwn", "-O/tmp/fifo", "--end-of-options", "-x", "--dirty"} {
		if !isUnsafeGitPathOperand(raw) {
			t.Errorf("isUnsafeGitPathOperand(%q) = false, want true", raw)
		}
	}
}

func TestPrecheck3454BenignControlsPassBothRunners(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "benign_3454_repo")

	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello world\n-flag marker\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 14:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 14:00:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 14:00:00 +0000", "commit", "-qm", "initial commit")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 14:00:00 +0000", "tag", "-a", "v1.0.0", "-m", "v1.0.0")

	// Stage a benign modification so `git diff --cached -- README.md` has real diff input.
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello world\n-flag marker\nstaged line\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-08-01 14:05:00 +0000", "add", "README.md")

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllPass(t, runners, "rem_3454_benign", []string{
		"git describe --tags",
		"git describe --always",
		"git describe --abbrev=7 HEAD",
		"git describe --contains HEAD",
		"git show --stat -- README.md",
		"git show '--decorate-refs=refs/heads/*' HEAD",
		"git show --decorate-refs 'refs/heads/*' HEAD",
		"git shortlog -sn HEAD",
		"git shortlog --committer -- README.md",
		"git shortlog --group author -- README.md",
		"git ls-files -- README.md",
		"git ls-files --cached -- README.md",
		"git ls-files -x '*.tmp' -- README.md",
		"git diff --cached -- README.md",
		"git grep -n -- hello",
		"git grep -n -- hello README.md",
		"git grep -e '-flag' -- README.md",
		"git grep -- '-flag' -- README.md",
		"git log --oneline -n 5 -- README.md",
		"git log --oneline -- README.md",
		"git status --porcelain -- README.md",
		"git blame --porcelain -- README.md",
	})

	// Benign clean confined submodule must still allow read-only `git describe --tags` / `--always`.
	subParent := filepath.Join(outer, "benign_clean_submod_parent")
	subChild := filepath.Join(subParent, "submod")
	mustWriteFile3213(t, filepath.Join(subChild, "lib.txt"), "clean lib\n", 0o600)
	runGitFixtureDated3370(t, subChild, fixtureEnv, "2025-08-01 14:10:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, subChild, fixtureEnv, "2025-08-01 14:10:00 +0000", "add", "lib.txt")
	runGitFixtureDated3370(t, subChild, fixtureEnv, "2025-08-01 14:10:00 +0000", "commit", "-qm", "sub init")
	cleanSubSHA := runGitFixtureOut(t, subChild, fixtureEnv, "rev-parse", "HEAD")

	mustWriteFile3213(t, filepath.Join(subParent, "README.md"), "parent\n", 0o600)
	runGitFixtureDated3370(t, subParent, fixtureEnv, "2025-08-01 14:11:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, subParent, fixtureEnv, "2025-08-01 14:11:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, subParent, fixtureEnv, "2025-08-01 14:11:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+cleanSubSHA+",submod")
	runGitFixtureDated3370(t, subParent, fixtureEnv, "2025-08-01 14:11:00 +0000", "commit", "-qm", "add clean submod")
	runGitFixtureDated3370(t, subParent, fixtureEnv, "2025-08-01 14:11:00 +0000", "tag", "-a", "v2.0.0", "-m", "v2.0.0")

	assertPrecheck3240AllPass(t, newPrecheck3213Runners(subParent), "rem_3454_benign_submod", []string{
		"git describe --tags",
		"git describe --always",
		"git describe --abbrev=7 HEAD",
	})
}
