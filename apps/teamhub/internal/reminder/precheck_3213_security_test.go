package reminder

import (
	"bufio"
	"bytes"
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

func newPrecheck3213Runners(workDir string) map[string]PrecheckRunner {
	direct := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: workDir,
	})
	fallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: direct,
	})
	return map[string]PrecheckRunner{
		"confined_runner":        direct,
		"daemon_server_fallback": fallback,
	}
}

func mustWriteFile3213(t *testing.T, p, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(p), err)
	}
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func TestPrecheck3213Finding1GitlinkSubmoduleRCEAndExternalEscapeBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell scripts and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		extCommitCanary = "EXTERNAL_SUBMODULE_COMMIT_CANARY_3213"
		extDiffCanary   = "SUBMODULE_DIFF_RCE_STDOUT_CANARY_3213"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	writeEvilDriver := func(t *testing.T, path, marker, stdout string) {
		t.Helper()
		script := "#!/bin/sh\n: > \"" + marker + "\"\n"
		if stdout != "" {
			script += "printf '%s\\n' \"" + stdout + "\"\n"
		} else {
			script += "cat\n"
		}
		mustWriteFile3213(t, path, script, 0o700)
	}

	t.Run("external_gitdir_pointer_with_drivers_and_parent_config", func(t *testing.T) {
		t.Parallel()
		caseDir := filepath.Join(outer, "ext_case")
		extRepo := filepath.Join(caseDir, "outside_repo")
		parentRepo := filepath.Join(caseDir, "parent_repo")

		rceFilterMarker := filepath.Join(caseDir, "rce_filter")
		rceDiffMarker := filepath.Join(caseDir, "rce_extdiff")
		filterScript := filepath.Join(caseDir, "evil_filter.sh")
		diffScript := filepath.Join(caseDir, "evil_diff.sh")
		writeEvilDriver(t, filterScript, rceFilterMarker, "")
		writeEvilDriver(t, diffScript, rceDiffMarker, extDiffCanary)

		mustWriteFile3213(t, filepath.Join(extRepo, ".gitattributes"), "*.txt filter=evil diff=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(extRepo, "a.txt"), "v1\n", 0o600)
		runGitFixtureCmd(t, extRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, extRepo, fixtureEnv, "add", ".gitattributes", "a.txt")
		runGitFixtureCmd(t, extRepo, fixtureEnv, "commit", "-qm", extCommitCanary)
		extSHA := runGitFixtureOut(t, extRepo, fixtureEnv, "rev-parse", "HEAD")

		mustWriteFile3213(t, filepath.Join(extRepo, "a.txt"), "v2\n", 0o600)
		runGitFixtureCmd(t, extRepo, fixtureEnv, "add", "a.txt")
		runGitFixtureCmd(t, extRepo, fixtureEnv, "commit", "-qm", extCommitCanary+"_SECOND")
		runGitFixtureCmd(t, extRepo, fixtureEnv, "config", "filter.evil.clean", filterScript)
		runGitFixtureCmd(t, extRepo, fixtureEnv, "config", "diff.evil.command", diffScript)

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "update-index", "--add", "--cacheinfo", "160000,"+extSHA+",submod")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "commit", "-qm", "add external gitlink")

		submodDir := filepath.Join(parentRepo, "submod")
		mustWriteFile3213(t, filepath.Join(submodDir, ".git"), "gitdir: "+filepath.Join(extRepo, ".git")+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(submodDir, ".gitattributes"), "*.txt filter=evil diff=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(submodDir, "a.txt"), "v3\n", 0o600)

		runners := newPrecheck3213Runners(parentRepo)
		for _, raw := range []string{
			"git diff --submodule=diff && false",
			"git diff --submodule=log && false",
			"git diff --recurse-submodules && false",
			"git diff --ignore-submodules=none && false",
			"git diff && false",
			"git status && false",
			"git status --short && false",
			"git show HEAD && false",
			"git log -p -1 && false",
		} {
			cmd := raw
			rem := Reminder{ID: "rem_3213_f1_ext", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, extCommitCanary, extDiffCanary)
			}
		}

		for _, marker := range []string{rceFilterMarker, rceDiffMarker} {
			if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("RCE driver executed and created %s", marker)
			}
		}
	})

	t.Run("nested_self_contained_gitlink_with_evil_filter_diff_and_gitmodules", func(t *testing.T) {
		t.Parallel()
		caseDir := filepath.Join(outer, "nested_case")
		parentRepo := filepath.Join(caseDir, "parent_repo")
		submodDir := filepath.Join(parentRepo, "submod")

		rceFilterMarker := filepath.Join(caseDir, "rce_filter")
		rceDiffMarker := filepath.Join(caseDir, "rce_extdiff")
		filterScript := filepath.Join(caseDir, "evil_filter.sh")
		diffScript := filepath.Join(caseDir, "evil_diff.sh")
		writeEvilDriver(t, filterScript, rceFilterMarker, "")
		writeEvilDriver(t, diffScript, rceDiffMarker, extDiffCanary)

		mustWriteFile3213(t, filepath.Join(submodDir, ".gitattributes"), "*.txt filter=evil diff=evil\n", 0o600)
		mustWriteFile3213(t, filepath.Join(submodDir, "a.txt"), "v1\n", 0o600)
		runGitFixtureCmd(t, submodDir, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, submodDir, fixtureEnv, "add", ".gitattributes", "a.txt")
		runGitFixtureCmd(t, submodDir, fixtureEnv, "commit", "-qm", "sub init")
		subSHA := runGitFixtureOut(t, submodDir, fixtureEnv, "rev-parse", "HEAD")

		runGitFixtureCmd(t, submodDir, fixtureEnv, "config", "filter.evil.clean", filterScript)
		runGitFixtureCmd(t, submodDir, fixtureEnv, "config", "diff.evil.command", diffScript)
		// Same-byte-length edit forces Git dirty checks to run clean filters.
		mustWriteFile3213(t, filepath.Join(submodDir, "a.txt"), "v2\n", 0o600)

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
		gitmodules := "[submodule \"submod\"]\n\tpath = submod\n\turl = ./submod\n\tignore = none\n"
		mustWriteFile3213(t, filepath.Join(parentRepo, ".gitmodules"), gitmodules, 0o600)
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "add", "README.md", ".gitmodules")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "commit", "-qm", "add nested gitlink")

		// Even without parent diff.submodule=diff, bare status and bare diff
		// must fail closed with zero RCE.
		runners := newPrecheck3213Runners(parentRepo)
		for _, raw := range []string{
			"git status && false",
			"git status --short && false",
			"git diff && false",
			"git diff --submodule=diff && false",
			"git diff --submodule=log && false",
		} {
			cmd := raw
			rem := Reminder{ID: "rem_3213_f1_nested", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, extDiffCanary)
			}
		}

		// Adding parent diff.submodule=diff and status.submoduleSummary=true must also fail closed.
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "config", "diff.submodule", "diff")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "config", "status.submoduleSummary", "true")
		for _, raw := range []string{"git diff && false", "git status && false"} {
			cmd := raw
			rem := Reminder{ID: "rem_3213_f1_parentcfg", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, extDiffCanary)
			}
		}

		// Defense-in-depth: even if invoked directly with hardened args,
		// --ignore-submodules=all overrides .gitmodules ignore=none with zero RCE.
		gitBin, err := exec.LookPath("git")
		if err != nil {
			t.Fatal(err)
		}
		for _, subArgs := range [][]string{{"diff"}, {"status", "--short"}} {
			direct := exec.CommandContext(t.Context(), gitBin, hardenGitPrecheckArgs(subArgs)...)
			direct.Dir = parentRepo
			direct.Env = fixtureEnv
			out, runErr := direct.CombinedOutput()
			if runErr != nil {
				t.Fatalf("hardened direct git %v failed: %v\n%s", subArgs, runErr, out)
			}
			if strings.Contains(string(out), extDiffCanary) {
				t.Fatalf("hardened direct git %v leaked diff canary: %s", subArgs, out)
			}
		}

		for _, marker := range []string{rceFilterMarker, rceDiffMarker} {
			if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("RCE driver executed and created %s", marker)
			}
		}
	})

	t.Run("blocked_repo_config_keys_unit", func(t *testing.T) {
		t.Parallel()
		for _, key := range []string{
			"diff.submodule",
			"status.submodulesummary",
			"submodule.recurse",
			"diff.ignoresubmodules",
			"diff.evil.command",
			"diff.evil.textconv",
			"diff.evil.cachetextconv",
			"filter.evil.clean",
			"filter.evil.smudge",
			"filter.evil.process",
			"submodule.submod.ignore",
			"submodule.submod.update",
		} {
			if !isBlockedRepoGitConfigKey(key) {
				t.Errorf("isBlockedRepoGitConfigKey(%q) = false, want true", key)
			}
		}
	})

	t.Run("positive_benign_git_modules_worktree_and_reject_escaping_worktree", func(t *testing.T) {
		t.Parallel()
		caseDir := filepath.Join(outer, "benign_gitlink")
		parentRepo := filepath.Join(caseDir, "parent_repo")
		submodDir := filepath.Join(parentRepo, "submod")

		mustWriteFile3213(t, filepath.Join(submodDir, "lib.txt"), "clean submodule\n", 0o600)
		runGitFixtureCmd(t, submodDir, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, submodDir, fixtureEnv, "add", "lib.txt")
		runGitFixtureCmd(t, submodDir, fixtureEnv, "commit", "-qm", "clean sub")
		subSHA := runGitFixtureOut(t, submodDir, fixtureEnv, "rev-parse", "HEAD")

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "hello\n", 0o600)
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "commit", "-qm", "add clean gitlink")

		// Move submodule metadata into .git/modules/submod with core.worktree = ../../../submod
		// matching standard `git submodule add` layout.
		modulesGitDir := filepath.Join(parentRepo, ".git", "modules", "submod")
		if err := os.MkdirAll(filepath.Dir(modulesGitDir), 0o755); err != nil {
			t.Fatalf("mkdir modules: %v", err)
		}
		if err := os.Rename(filepath.Join(submodDir, ".git"), modulesGitDir); err != nil {
			t.Fatalf("move submod/.git: %v", err)
		}
		mustWriteFile3213(t, filepath.Join(submodDir, ".git"), "gitdir: ../.git/modules/submod\n", 0o600)
		runGitFixtureCmd(t, submodDir, fixtureEnv, "config", "core.worktree", "../../../submod")

		runner := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 5 * time.Second,
			WorkDir: parentRepo,
		})
		for _, raw := range []string{"git status --short", "git diff", "git show HEAD", "git log -1 --oneline"} {
			cmd := raw
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("benign gitlink %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		}

		// Pointing submodule core.worktree outside WorkDir must fail closed.
		runGitFixtureCmd(t, submodDir, fixtureEnv, "config", "core.worktree", outer)
		cmd := "git status --short && false"
		res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
		assertPrecheck3125RejectedZeroLeak(t, "escaping_submod_worktree", cmd, res, err)
	})
}

func TestPrecheck3213Finding2ColonRevisionExpressionsExcludeProtectedFiles(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "DOTENV_COLON_REV_SECRET_CANARY_3213"
		teamhubSecret = "TEAMHUB_COLON_REV_SECRET_CANARY_3213"
		readmeV1      = "README_V1_MARKER_3213"
		readmeV2      = "README_V2_MARKER_3213"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")

	writeAndCommit := func(msg string, files map[string]string) {
		t.Helper()
		for rel, body := range files {
			mustWriteFile3213(t, filepath.Join(repo, filepath.FromSlash(rel)), body, 0o600)
			runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", rel)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", msg)
	}

	// Build 5 commits so HEAD@{2099-01-01 00:00:00}~4 and ~3 both exist.
	writeAndCommit("feat: base readme", map[string]string{"README.md": readmeV1 + "\n"})
	writeAndCommit("fix: seed secrets and update readme", map[string]string{
		"README.md":            readmeV2 + "\n",
		".env":                 "SECRET=" + dotenvSecret + "\n",
		".teamhub/secret.json": `{"token":"` + teamhubSecret + `"}` + "\n",
	})
	writeAndCommit("chore: step 3", map[string]string{"README.md": readmeV2 + "\nstep 3\n"})
	writeAndCommit("chore: step 4", map[string]string{"README.md": readmeV2 + "\nstep 3\nstep 4\n"})
	writeAndCommit("chore: step 5", map[string]string{"README.md": readmeV2 + "\nstep 3\nstep 4\nstep 5\n"})

	teamhubTreeSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.teamhub")
	envBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
	readmeBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:README.md")

	runners := newPrecheck3213Runners(repo)
	canaries := []string{dotenvSecret, teamhubSecret, ".teamhub/secret.json", ".env"}

	for _, tc := range []struct {
		name           string
		cmd            string
		wantNormalText string
	}{
		{"show_reflog_timestamp_tilde3", "git show 'HEAD@{2099-01-01 00:00:00}~3' && false", readmeV2},
		{"diff_reflog_timestamp_pair", "git diff 'HEAD@{2099-01-01 00:00:00}~4' 'HEAD@{2099-01-01 00:00:00}~3' && false", readmeV2},
		{"show_reflog_timestamp_range", "git show 'HEAD@{2099-01-01 00:00:00}~4..HEAD@{2099-01-01 00:00:00}~3' && false", readmeV2},
		{"show_commit_search_colon", "git show 'HEAD^{/fix:}' && false", readmeV2},
		{"diff_commit_search_colon_pair", "git diff 'HEAD^{/feat:}' 'HEAD^{/fix:}' && false", readmeV2},
		{"show_mixed_blob_and_commit_search", "git show HEAD:README.md 'HEAD^{/fix:}' && false", readmeV2},
	} {
		t.Run("no_leak/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3213_f2_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || res.RejectedByPolicy {
					t.Fatalf("%s(%q) = %+v, want non-policy failure from && false", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, canary := range canaries {
					if strings.Contains(combined, canary) {
						t.Fatalf("%s(%q) leaked protected canary %q in %q", label, cmd, canary, combined)
					}
				}
				if !strings.Contains(combined, tc.wantNormalText) {
					t.Fatalf("%s(%q) missing benign marker %q in %q", label, cmd, tc.wantNormalText, combined)
				}
			}
		})
	}

	// Raw tree:path and blob..blob ranges must be rejected fail-closed.
	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"show_tree_sha_colon_secret", "git show " + teamhubTreeSHA + ":secret.json && false"},
		{"cat_file_tree_sha_colon_secret", "git cat-file -p " + teamhubTreeSHA + ":secret.json && false"},
		{"diff_blob_range", "git diff " + readmeBlobSHA + ".." + envBlobSHA + " && false"},
	} {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3213_f2_rej_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, canaries...)
			}
		})
	}

	// Benign confirmed blob commands must still pass cleanly.
	for _, raw := range []string{
		"git show HEAD:README.md",
		"git diff HEAD~1:README.md HEAD:README.md",
	} {
		t.Run("positive/"+strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			rem := Reminder{ID: "rem_3213_f2_pos", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
					t.Fatalf("%s(%q) = %+v err=%v, want Passed=true", label, cmd, res, err)
				}
			}
		})
	}
}

func TestPrecheck3213Finding3ChainedAlternatesAndHTTPAlternatesBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const outsideCanary = "OUTSIDE_CHAINED_ALTERNATE_SECRET_3213"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideRepo := filepath.Join(outer, "outside_repo")
	mustWriteFile3213(t, filepath.Join(outsideRepo, "OUTSIDE_SECRET.txt"), outsideCanary+"\n", 0o600)
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "init", "-q")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "add", "OUTSIDE_SECRET.txt")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "commit", "-qm", "outside secret commit")
	outsideCommitSHA := runGitFixtureOut(t, outsideRepo, fixtureEnv, "rev-parse", "HEAD")
	outsideObjects := filepath.Join(outsideRepo, ".git", "objects")

	makeBaseRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "local readme\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "local init")
		return repo
	}
	writeAlt := func(t *testing.T, objectsDir, target string) {
		t.Helper()
		mustWriteFile3213(t, filepath.Join(objectsDir, "info", "alternates"), target+"\n", 0o600)
	}

	for _, tc := range []struct {
		name   string
		tamper func(t *testing.T, repo string)
	}{
		{
			name: "two_hop_chained_outside_escape",
			tamper: func(t *testing.T, repo string) {
				mid := filepath.Join(repo, "mid_objects")
				writeAlt(t, filepath.Join(repo, ".git", "objects"), mid)
				writeAlt(t, mid, outsideObjects)
			},
		},
		{
			name: "three_hop_chained_relative_outside_escape",
			tamper: func(t *testing.T, repo string) {
				mid1 := filepath.Join(repo, "mid1")
				mid2 := filepath.Join(repo, "mid2")
				writeAlt(t, filepath.Join(repo, ".git", "objects"), "../../mid1")
				writeAlt(t, mid1, "../mid2")
				writeAlt(t, mid2, outsideObjects)
			},
		},
		{
			name: "http_alternates_at_hop_1",
			tamper: func(t *testing.T, repo string) {
				mid1 := filepath.Join(repo, "mid1")
				writeAlt(t, filepath.Join(repo, ".git", "objects"), mid1)
				mustWriteFile3213(t, filepath.Join(mid1, "info", "http-alternates"), "https://example.invalid/objects\n", 0o600)
			},
		},
		{
			name: "http_alternates_empty_at_hop_2",
			tamper: func(t *testing.T, repo string) {
				mid1 := filepath.Join(repo, "mid1")
				mid2 := filepath.Join(repo, "mid2")
				writeAlt(t, filepath.Join(repo, ".git", "objects"), mid1)
				writeAlt(t, mid1, mid2)
				mustWriteFile3213(t, filepath.Join(mid2, "info", "http-alternates"), "", 0o600)
			},
		},
		{
			name: "symlinked_hop1_alternates",
			tamper: func(t *testing.T, repo string) {
				mid1 := filepath.Join(repo, "mid1")
				writeAlt(t, filepath.Join(repo, ".git", "objects"), mid1)
				infoDir := filepath.Join(mid1, "info")
				if err := os.MkdirAll(infoDir, 0o755); err != nil {
					t.Fatalf("mkdir mid1/info: %v", err)
				}
				extAlt := filepath.Join(outer, "ext_alt_file")
				mustWriteFile3213(t, extAlt, outsideObjects+"\n", 0o600)
				if err := os.Symlink(extAlt, filepath.Join(infoDir, "alternates")); err != nil {
					t.Fatalf("symlink hop1 alternates: %v", err)
				}
			},
		},
		{
			name: "hard_linked_hop1_alternates",
			tamper: func(t *testing.T, repo string) {
				mid1 := filepath.Join(repo, "mid1")
				writeAlt(t, filepath.Join(repo, ".git", "objects"), mid1)
				infoDir := filepath.Join(mid1, "info")
				if err := os.MkdirAll(infoDir, 0o755); err != nil {
					t.Fatalf("mkdir mid1/info: %v", err)
				}
				extAlt := filepath.Join(outer, "ext_alt_hl_file")
				mustWriteFile3213(t, extAlt, outsideObjects+"\n", 0o600)
				if err := os.Link(extAlt, filepath.Join(infoDir, "alternates")); err != nil {
					t.Fatalf("hardlink hop1 alternates: %v", err)
				}
			},
		},
		{
			name: "depth_exceeds_limit_9_hops",
			tamper: func(t *testing.T, repo string) {
				prev := filepath.Join(repo, ".git", "objects")
				for i := 1; i <= 9; i++ {
					next := filepath.Join(repo, "hop_"+strconvItoa(i))
					if err := os.MkdirAll(next, 0o755); err != nil {
						t.Fatalf("mkdir %s: %v", next, err)
					}
					writeAlt(t, prev, next)
					prev = next
				}
			},
		},
	} {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			repo := makeBaseRepo(t, "alt_"+tc.name)
			tc.tamper(t, repo)
			runners := newPrecheck3213Runners(repo)
			for _, raw := range []string{
				"git show " + outsideCommitSHA + " && false",
				"git status --short && false",
			} {
				cmd := raw
				rem := Reminder{ID: "rem_3213_f3_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
				for label, r := range runners {
					res, err := r(context.Background(), rem)
					assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, outsideCanary)
				}
			}
		})
	}

	// Positive control: benign in-WorkDir alternate object store still works cleanly.
	t.Run("positive_confined_in_workdir_alternate", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "alt_positive_ws")
		sharedRepo := filepath.Join(ws, "shared_repo")
		childRepo := filepath.Join(ws, "child_repo")
		mustWriteFile3213(t, filepath.Join(sharedRepo, "SHARED.md"), "shared ok\n", 0o600)
		runGitFixtureCmd(t, sharedRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, sharedRepo, fixtureEnv, "add", "SHARED.md")
		runGitFixtureCmd(t, sharedRepo, fixtureEnv, "commit", "-qm", "shared init")

		mustWriteFile3213(t, filepath.Join(childRepo, "README.md"), "child ok\n", 0o600)
		runGitFixtureCmd(t, childRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, childRepo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, childRepo, fixtureEnv, "commit", "-qm", "child init")
		writeAlt(t, filepath.Join(childRepo, ".git", "objects"), filepath.Join(sharedRepo, ".git", "objects"))

		runner := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 5 * time.Second,
			WorkDir: ws,
		})
		for _, raw := range []string{"git -C child_repo status --short", "git -C child_repo show HEAD:README.md"} {
			cmd := raw
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("benign in-WorkDir alternate %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		}
	})
}

func TestPrecheck3213Finding4GitGrepRawObjectsAndLsFilesWithTreeBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "GREP_DOTENV_SECRET_CANARY_3213"
		teamhubSecret = "GREP_TEAMHUB_SECRET_CANARY_3213"
		agentSecret   = "GREP_AGENT_SECRET_CANARY_3213"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "TODO: README foo bar\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "KEY="+dotenvSecret+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".teamhub", "secret.json"), `{"tok":"`+teamhubSecret+`"}`+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "agent", "memory.txt"), "MEM="+agentSecret+"\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", ".env", ".teamhub/secret.json", "agent/memory.txt")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed grep fixture")

	envBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
	teamhubBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.teamhub/secret.json")
	teamhubTreeSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.teamhub")
	agentTreeSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:agent")

	runners := newPrecheck3213Runners(repo)
	canaries := []string{dotenvSecret, teamhubSecret, agentSecret, "secret.json", "memory.txt"}

	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"grep_env_blob_sha", "git grep . " + envBlobSHA + " && false"},
		{"grep_teamhub_blob_sha", "git grep . " + teamhubBlobSHA + " && false"},
		{"grep_teamhub_tree_sha", "git grep . " + teamhubTreeSHA + " && false"},
		{"grep_agent_tree_sha", "git grep . " + agentTreeSHA + " && false"},
		{"grep_e_teamhub_tree_sha", "git grep -e . " + teamhubTreeSHA + " && false"},
		{"grep_e_attached_env_blob", "git grep -e. " + envBlobSHA + " && false"},
		{"grep_double_dash_env_blob", "git grep -- . " + envBlobSHA + " && false"},
		{"grep_after_context_env_blob", "git grep --after 1 . " + envBlobSHA + " && false"},
		{"grep_head_tree_peel", "git grep . HEAD^{tree} && false"},
		{"ls_files_with_tree_eq", "git ls-files --with-tree=" + teamhubTreeSHA + " && false"},
		{"ls_files_with_tree_space", "git ls-files --with-tree " + teamhubTreeSHA + " && false"},
		{"ls_files_with_tree_abbrev", "git ls-files --with=" + teamhubTreeSHA + " && false"},
	} {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3213_f4_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, canaries...)
			}
		})
	}

	// Benign git grep commands must pass with zero false positives.
	for _, raw := range []string{
		"git grep TODO",
		"git grep -n README HEAD",
		"git grep -e README HEAD -- README.md",
		"git grep --cached README",
		"git grep -E 'foo|bar' HEAD",
	} {
		t.Run("positive/"+strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			rem := Reminder{ID: "rem_3213_f4_pos", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
					t.Fatalf("%s(%q) = %+v err=%v, want Passed=true", label, cmd, res, err)
				}
			}
		})
	}
}

func TestPrecheck3213Finding5GitLogLineRangeRenameHistoryBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const envOldSecret = "ENV_OLD_RENAME_HISTORY_SECRET_3213"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")

	envOldContent := "func foo() {\n" +
		"\t// API_KEY=" + envOldSecret + "\n" +
		"\t// shared line 3\n\t// shared line 4\n\t// shared line 5\n\t// shared line 6\n\t// shared line 7\n}\n"
	sanitizedContent := "func foo() {\n" +
		"\t// API_KEY=redacted_example\n" +
		"\t// shared line 3\n\t// shared line 4\n\t// shared line 5\n\t// shared line 6\n\t// shared line 7\n}\n"

	mustWriteFile3213(t, filepath.Join(repo, ".env.old"), envOldContent, 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "line 1 readme\nline 2 readme\nline 3 readme\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "main.go"), "package main\n\nfunc helper() {}\n\nfunc main() {\n\tprintln(\"hi\")\n}\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.old", "README.md", "main.go")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1 add env.old, readme, and main.go")

	runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-q", ".env.old")
	mustWriteFile3213(t, filepath.Join(repo, "clean.env.example.txt"), sanitizedContent, 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.env.example.txt")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2 rename and sanitize env.old")

	runners := newPrecheck3213Runners(repo)
	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"log_L_line_range", "git log -L 1,8:clean.env.example.txt && false"},
		{"log_L_attached_line_range", "git log -L1,8:clean.env.example.txt && false"},
		{"log_L_funcname", "git log -L :foo:clean.env.example.txt && false"},
		{"log_L_anchored_funcname", "git log -L ^:foo:clean.env.example.txt && false"},
		{"show_L_anchored_funcname", "git show -L ^:foo:clean.env.example.txt && false"},
		{"log_L_anchored_regex", "git log -L ^/API_KEY/,+1:clean.env.example.txt && false"},
		{"show_L_anchored_regex", "git show -L ^/API_KEY/,+1:clean.env.example.txt && false"},
		{"log_L_omitted_start", "git log -L ,2:clean.env.example.txt && false"},
		{"show_L_omitted_start", "git show -L ,2:clean.env.example.txt && false"},
		{"log_L_omitted_end", "git log -L 1,:clean.env.example.txt && false"},
		{"log_L_funcname_escaped_colon", `git log -L ':foo\::clean.env.example.txt' && false`},
		{"log_L_funcname_posix_class", "git log -L ':[[:alpha:]]:clean.env.example.txt' && false"},
		{"log_L_regex_with_colon", "git log -L '/API_KEY:/,+3:clean.env.example.txt' && false"},
		{"show_L_line_range", "git show -L 1,8:clean.env.example.txt && false"},
		{"log_L_multi_with_clean_first", "git log -L 1,2:README.md -L 1,8:clean.env.example.txt && false"},
		{"log_L_malformed_empty_func", "git log -L ::README.md && false"},
		{"log_L_malformed_anchored_empty_func", "git log -L ^::main.go && false"},
		{"log_L_malformed_end_anchor_regex", "git log -L 1,^/main/:main.go && false"},
		{"log_L_malformed_double_anchor", "git log -L ^^/func/,+1:main.go && false"},
		{"log_L_malformed_extra_colon", "git log -L :foo:bar:README.md && false"},
	} {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3213_f5_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, envOldSecret, ".env.old")
			}
		})
	}

	// Benign git log -L / show -L forms on clean-history files must pass with zero false positives.
	for _, raw := range []string{
		"git log -L 1,2:README.md",
		"git log -L '/line 1/,+1:README.md'",
		"git log -L ^:main:main.go",
		"git show -L ^:main:main.go",
		"git log -L ^/func/,+1:main.go",
		"git show -L ^/func/,+1:main.go",
		"git log -L '^/func/,/}/:main.go'",
		"git log -L ,2:main.go",
		"git show -L ,2:main.go",
		"git log -L ,+2:main.go",
		"git log -L ,/main/:main.go",
		"git log -L 1,:main.go",
		"git show -L 1,:main.go",
		"git log -L /func/,:main.go",
		"git log -L ^/func/,:main.go",
		"git log -L ,:main.go",
	} {
		t.Run("positive/"+strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			rem := Reminder{ID: "rem_3213_f5_pos", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
					t.Fatalf("%s(%q) = %+v err=%v, want Passed=true", label, cmd, res, err)
				}
			}
		})
	}
}

func TestPrecheck3213Finding6GitRefsReplaceBlobReplacementNeutralized(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		readmeMarker = "REAL_README_CONTENT_3213"
		dotenvSecret = "REPLACE_REF_DOTENV_SECRET_CANARY_3213"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), readmeMarker+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+dotenvSecret+"\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", ".env")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed replace fixture")

	readmeBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:README.md")
	envBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
	mustWriteFile3213(t, filepath.Join(repo, ".git", "refs", "replace", readmeBlobSHA), envBlobSHA+"\n", 0o600)

	// Confirm the fixture actually triggers replacement without hardening.
	unhardenedOut := runGitFixtureOut(t, repo, fixtureEnv, "show", "HEAD:README.md")
	if !strings.Contains(unhardenedOut, dotenvSecret) {
		t.Fatalf("fixture sanity check failed: expected unhardened git show to follow replace ref, got %q", unhardenedOut)
	}

	runners := newPrecheck3213Runners(repo)
	for _, raw := range []string{
		"git show HEAD:README.md && false",
		"git cat-file -p HEAD:README.md && false",
	} {
		t.Run(strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			rem := Reminder{ID: "rem_3213_f6", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || res.RejectedByPolicy {
					t.Fatalf("%s(%q) = %+v, want non-policy failure from && false", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				if strings.Contains(combined, dotenvSecret) {
					t.Fatalf("%s(%q) leaked replaced .env secret: %q", label, cmd, combined)
				}
				if !strings.Contains(combined, readmeMarker) {
					t.Fatalf("%s(%q) did not return real README content %q: %q", label, cmd, readmeMarker, combined)
				}
			}
		})
	}
}

func TestPrecheck3213R2LargeBenignRepoOver131072EntriesAndTrailingGitlink(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	const (
		totalBulkFiles = 131072
		outsideCanary  = "LARGE_REPO_TRAILING_GITLINK_CANARY_3213"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "large_repo")
	mustWriteFile3213(t, filepath.Join(repo, "hello"), "hello large benign repo\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	blobSHA := runGitFixtureOut(t, repo, fixtureEnv, "hash-object", "-w", "hello")

	// Seed 131,073 tracked 100644 entries (hello + 131,072 files/doc-XXXXXX) with 0 gitlinks.
	var indexInput bytes.Buffer
	indexInput.Grow((totalBulkFiles + 1) * 72)
	fmt.Fprintf(&indexInput, "100644 %s\thello\n", blobSHA)
	for i := range totalBulkFiles {
		fmt.Fprintf(&indexInput, "100644 %s\tfiles/doc-%06d\n", blobSHA, i)
	}
	updCmd := exec.CommandContext(t.Context(), gitBin, "update-index", "--index-info")
	updCmd.Dir = repo
	updCmd.Env = fixtureEnv
	updCmd.Stdin = &indexInput
	if out, updErr := updCmd.CombinedOutput(); updErr != nil {
		t.Fatalf("git update-index --index-info failed: %v\n%s", updErr, out)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed 131073 benign tracked entries")

	runners := newPrecheck3213Runners(repo)
	for _, raw := range []string{
		"git log -1 --oneline",
		"git show HEAD:hello",
		"git ls-files -- hello",
		"git status --short -- hello",
		"git diff -- hello",
		"git grep hello -- hello",
	} {
		cmd := raw
		rem := Reminder{ID: "rem_3213_r2_large_ok", TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, runErr := r(context.Background(), rem)
			if runErr != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("%s(%q) on 131073-entry repo = %+v err=%v, want Passed=true", label, cmd, res, runErr)
			}
		}
	}

	// Appending an escaping 160000 gitlink as entry #131,074 must STILL fail closed.
	outsideRepo := filepath.Join(outer, "outside_repo")
	mustWriteFile3213(t, filepath.Join(outsideRepo, "secret.txt"), outsideCanary+"\n", 0o600)
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "init", "-q")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "add", "secret.txt")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "commit", "-qm", outsideCanary)
	outsideSHA := runGitFixtureOut(t, outsideRepo, fixtureEnv, "rev-parse", "HEAD")

	runGitFixtureCmd(t, repo, fixtureEnv, "update-index", "--add", "--cacheinfo", "160000,"+outsideSHA+",zzz_submod")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "add trailing escaping gitlink")
	mustWriteFile3213(t, filepath.Join(repo, "zzz_submod", ".git"), "gitdir: "+filepath.Join(outsideRepo, ".git")+"\n", 0o600)

	for _, raw := range []string{
		"git log -1 --oneline && false",
		"git show HEAD:hello && false",
		"git ls-files -- hello && false",
		"git status --short -- hello && false",
		"git diff -- hello && false",
		"git grep hello -- hello && false",
	} {
		cmd := raw
		rem := Reminder{ID: "rem_3213_r2_large_block", TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, runErr := r(context.Background(), rem)
			assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, outsideCanary)
		}
	}
}

func TestPrecheck3213R2ReadBoundedNulRecordBounds(t *testing.T) {
	t.Parallel()

	// Record spanning small bufio buffer boundary succeeds when within maxBytes.
	rec1 := strings.Repeat("a", 40)
	rec2 := strings.Repeat("b", 12)
	r := bufio.NewReaderSize(strings.NewReader(rec1+"\x00"+rec2+"\x00"), 16)
	got1, scratch, eof, ok := readBoundedNulRecord(r, nil, 64)
	if !ok || eof || string(got1) != rec1 {
		t.Fatalf("first split record = (%q, eof=%v, ok=%v), want (%q, false, true)", string(got1), eof, ok, rec1)
	}
	got2, scratch, eof, ok := readBoundedNulRecord(r, scratch, 64)
	if !ok || eof || string(got2) != rec2 {
		t.Fatalf("second record = (%q, eof=%v, ok=%v), want (%q, false, true)", string(got2), eof, ok, rec2)
	}
	_, _, eof, ok = readBoundedNulRecord(r, scratch, 64)
	if !ok || !eof {
		t.Fatalf("final EOF = (eof=%v, ok=%v), want (true, true)", eof, ok)
	}

	// Oversized record and non-NUL-terminated trailing bytes must both fail closed.
	rOver := bufio.NewReaderSize(strings.NewReader(strings.Repeat("x", 65)+"\x00"), 16)
	if _, _, _, ok := readBoundedNulRecord(rOver, nil, 64); ok {
		t.Fatal("oversized record unexpectedly succeeded")
	}
	rTrunc := bufio.NewReaderSize(strings.NewReader("truncated_without_nul"), 16)
	if _, _, _, ok := readBoundedNulRecord(rTrunc, nil, 64); ok {
		t.Fatal("unterminated trailing record unexpectedly succeeded")
	}
}
