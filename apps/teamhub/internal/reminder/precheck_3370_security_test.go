package reminder

import (
	"context"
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

const (
	precheck3370FIFOTimeout      = 2 * time.Second
	precheck3370MaxRejectElapsed = 1 * time.Second
)

func runGitFixtureDated3370(t *testing.T, dir string, baseEnv []string, isoDate string, args ...string) string {
	t.Helper()
	return runGitFixtureCmdWithEnv(t, dir, baseEnv, []string{
		"GIT_AUTHOR_DATE=" + isoDate,
		"GIT_COMMITTER_DATE=" + isoDate,
	}, args...)
}

func TestPrecheck3370P1OutsideSymlinkHistoryGuardAll12VectorsBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, mkfifo, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	const canary = "PHASE3A_UNREACHABLE_CANARY_3370"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideCanaryDir := filepath.Join(outer, "outside_canary")
	mustWriteFile3213(t, filepath.Join(outsideCanaryDir, "deep", ".gitattributes"), `{"token": "`+canary+`"}`+"\n", 0o600)

	outsideFIFODir := filepath.Join(outer, "outside_fifo")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFODir, "deep", ".gitattributes"))

	buildUnreachableHistoryRepo := func(t *testing.T, name string, twoHop bool, targetDir string) (repo, c1, c2, m1 string) {
		t.Helper()
		repo = filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base readme 3370\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c0 base")
		c0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		histRel := "gone/deep/x.txt"
		if twoHop {
			histRel = "gone/sub/deep/x.txt"
		}
		mustWriteFile3213(t, filepath.Join(repo, filepath.FromSlash(histRel)), "secret historical file\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:34:56 +0000", "add", histRel)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:34:56 +0000", "commit", "-qm", "c1 add gone")
		c1 = runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:36:00 +0000", "rm", "-qr", "gone")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:36:00 +0000", "commit", "-qm", "c2 delete gone")
		c2 = runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:37:00 +0000", "checkout", "-qb", "side", c0)
		mustWriteFile3213(t, filepath.Join(repo, "side.txt"), "side branch\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:37:00 +0000", "add", "side.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:37:00 +0000", "commit", "-qm", "side commit")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:38:00 +0000", "checkout", "-q", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:38:00 +0000", "merge", "--no-ff", "-m", "m1 merge side", "side")
		m1 = runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		// Reset main back to c0 and delete side so c1/c2/m1 live only in reflog & objects.
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:40:00 +0000", "reset", "--hard", c0)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:40:00 +0000", "branch", "-D", "side")

		if twoHop {
			safeDir := filepath.Join(repo, "safe_dir")
			if mkErr := os.MkdirAll(safeDir, 0o755); mkErr != nil {
				t.Fatalf("mkdir safe_dir: %v", mkErr)
			}
			if symErr := os.Symlink(targetDir, filepath.Join(safeDir, "sub")); symErr != nil {
				t.Fatalf("symlink safe_dir/sub: %v", symErr)
			}
			if symErr := os.Symlink("safe_dir", filepath.Join(repo, "gone")); symErr != nil {
				t.Fatalf("symlink gone -> safe_dir: %v", symErr)
			}
		} else {
			if symErr := os.Symlink(targetDir, filepath.Join(repo, "gone")); symErr != nil {
				t.Fatalf("symlink gone -> outside: %v", symErr)
			}
		}
		return repo, c1, c2, m1
	}

	for _, hop := range []struct {
		name   string
		twoHop bool
	}{
		{"1hop", false},
		{"2hop", true},
	} {
		for _, target := range []struct {
			name      string
			targetDir string
		}{
			{"secret_canary", outsideCanaryDir},
			{"fifo_hang", outsideFIFODir},
		} {
			t.Run(hop.name+"/"+target.name, func(t *testing.T) {
				t.Parallel()
				repo, c1, c2, m1 := buildUnreachableHistoryRepo(t, "p1_"+hop.name+"_"+target.name, hop.twoHop, target.targetDir)
				vectors := []string{
					// Reflog traversal flags (including combined short flags and --default).
					"git log -g -p && false",
					"git log --reflog -p && false",
					"git log --walk-reflogs -p && false",
					"git log -gp && false",
					"git log -pg && false",
					"git log --default HEAD -p && false",
					// Caret range shorthands on log and show.
					fmt.Sprintf("git log '%s^!' -p && false", c1),
					fmt.Sprintf("git show '%s^!' && false", c1),
					fmt.Sprintf("git log '%s^@' -p && false", c2),
					fmt.Sprintf("git show '%s^@' && false", c2),
					fmt.Sprintf("git log '%s^-2' -p && false", m1),
					fmt.Sprintf("git show '%s^-2' && false", m1),
					fmt.Sprintf("git show '%s^-' && false", m1),
					// Date-time reflog expressions containing colons on show, log, and diff.
					"git show 'HEAD@{2025-06-15 12:34:56 +0000}' && false",
					"git log 'HEAD@{2025-06-15 12:34:56 +0000}' -p && false",
					"git diff 'HEAD@{2025-06-15 12:34:56 +0000}' HEAD && false",
				}
				runners := newPrecheck3307TimedRunners(repo, precheck3370FIFOTimeout)
				assertPrecheck3307RejectedFast(
					t,
					runners,
					"rem_3370_p1_"+hop.name+"_"+target.name,
					vectors,
					precheck3370MaxRejectElapsed,
					canary,
				)
			})
		}
	}

	t.Run("dangling_commits_without_reflog_still_blocked", func(t *testing.T) {
		t.Parallel()
		repo, c1, c2, m1 := buildUnreachableHistoryRepo(t, "p1_no_reflog", false, outsideCanaryDir)
		// Remove .git/logs completely so rev-list --reflog alone cannot see c1/c2/m1;
		// operand resolution and fail-closed syntax checks must still reject every vector.
		if rmErr := os.RemoveAll(filepath.Join(repo, ".git", "logs")); rmErr != nil {
			t.Fatalf("remove .git/logs: %v", rmErr)
		}
		runners := newPrecheck3307TimedRunners(repo, precheck3370FIFOTimeout)
		assertPrecheck3307RejectedFast(
			t,
			runners,
			"rem_3370_p1_no_reflog",
			[]string{
				fmt.Sprintf("git show %s && false", c1),
				fmt.Sprintf("git log %s -p && false", c1),
				fmt.Sprintf("git diff %s HEAD && false", c1),
				fmt.Sprintf("git show '%s^!' && false", c1),
				fmt.Sprintf("git show '%s^@' && false", c2),
				fmt.Sprintf("git show '%s^-2' && false", m1),
				fmt.Sprintf("git show '%s:README.md' && false", c1),
			},
			precheck3370MaxRejectElapsed,
			canary,
		)
	})
}

func TestPrecheck3370P1RevCandidateAndObjectOperandHelpers(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	t.Run("collect_candidates_handles_braced_colons_and_caret_suffixes", func(t *testing.T) {
		t.Parallel()
		inv := parsedReadOnlyGitInvocation{
			preDoubleDashArgs: []string{
				"HEAD@{2025-06-15 12:34:56 +0000}",
				"HEAD^{/fix: bug}",
				"HEAD@{2025-06-15 12:34:56 +0000}:README.md",
				"deadbeef^!",
				"cafebabe^@",
				"01234567^-2",
				"89abcdef^-",
				"HEAD~2..HEAD~1",
				"HEAD@{2025-06-15 12:34:56 +0000}~2...HEAD",
				":0:README.md",
			},
		}
		got := collectGitHistoryRevCandidates(inv)
		for _, want := range []string{
			"HEAD",
			"HEAD@{2025-06-15 12:34:56 +0000}",
			"HEAD^{/fix: bug}",
			"deadbeef",
			"cafebabe",
			"01234567",
			"89abcdef",
			"HEAD~2",
			"HEAD~1",
			"HEAD@{2025-06-15 12:34:56 +0000}~2",
		} {
			if !slices.Contains(got, want) {
				t.Errorf("collectGitHistoryRevCandidates() missing %q in %v", want, got)
			}
		}
	})

	t.Run("global_flag_bans_and_benign_short_flag_values", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			sub  string
			flag string
			want bool
		}{
			{"log", "-g", true},
			{"log", "-gp", true},
			{"log", "-pg", true},
			{"log", "--reflog", true},
			{"log", "--reflo", true},
			{"log", "--walk-reflogs", true},
			{"log", "--walk-ref", true},
			{"log", "--default", true},
			{"log", "--default=HEAD", true},
			{"rev-list", "-g", true},
			{"shortlog", "-g", true},
			{"show", "-g", true},
			{"status", "--no-ignore-submodules", true},
			{"status", "--no-ignore-submodules=none", true},
			{"status", "--no-ignore-sub", true},
			{"diff", "--no-ignore-submodules", true},
			{"log", "-Sget", false},
			{"log", "-Gget", false},
			{"log", "-Iget", false},
			{"log", "-L1,2:go.mod", false},
			{"grep", "-eget", false},
			{"ls-files", "-x*.go", false},
			{"log", "--reverse", false},
			{"log", "--remotes", false},
			{"log", "--decorate", false},
			{"log", "--date=iso", false},
			{"show", "--no-patch", false},
			{"log", "--no-merges", false},
		} {
			if got := isBannedReadOnlyGitFlag(tc.sub, tc.flag); got != tc.want {
				t.Errorf("isBannedReadOnlyGitFlag(%q, %q) = %v, want %v", tc.sub, tc.flag, got, tc.want)
			}
		}
	})

	t.Run("object_operand_check_rejects_non_commit_or_bogus_caret_ranges_without_symlinks", func(t *testing.T) {
		t.Parallel()
		const envCanary = "CARET_OBJECT_OPERAND_ENV_CANARY_3370"
		outer := t.TempDir()
		fixtureEnv := makeGitFixtureEnv(outer)
		repo := filepath.Join(outer, "obj_operand_repo")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "-f", "README.md", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "seed")
		envBlob := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
		rootTree := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD^{tree}")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3370_obj_caret", []string{
			fmt.Sprintf("git show '%s^!' && false", envBlob),
			fmt.Sprintf("git show '%s^@' && false", rootTree),
			"git show 'nonexistent^!' && false",
			"git show '^nonexistent' && false",
			"git show '^^HEAD' && false",
			"git ls-tree 'HEAD^!' && false",
		}, envCanary)
	})
}

func TestPrecheck3370P2StatusNoIgnoreSubmodulesBlocked(t *testing.T) {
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

	parentRepo := filepath.Join(outer, "parent_repo")
	subDir := filepath.Join(parentRepo, "sub")
	mustWriteFile3213(t, filepath.Join(subDir, ".env"), "SECRET=INITIAL_3370\n", 0o600)
	mustWriteFile3213(t, filepath.Join(subDir, "clean.txt"), "clean\n", 0o600)
	runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "-f", ".env", "clean.txt")
	runGitFixtureDated3370(t, subDir, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "sub init")
	subSHA := runGitFixtureOut(t, subDir, fixtureEnv, "rev-parse", "HEAD")

	mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
	mustWriteFile3213(t, filepath.Join(parentRepo, ".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n", 0o600)
	runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:31:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "README.md", ".gitmodules")
	runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:31:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",sub")
	runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "add submod")

	// Dirty only the protected sub/.env inside the submodule.
	mustWriteFile3213(t, filepath.Join(subDir, ".env"), "SECRET=DIRTY_MODIFIED_3370\n", 0o600)

	// Fixture sanity check: raw unhardened git status --no-ignore-submodules exposes dirty sub.
	sanity := exec.CommandContext(t.Context(), gitBin, "status", "--ignore-submodules=all", "--no-ignore-submodules", "--short")
	sanity.Dir, sanity.Env = parentRepo, fixtureEnv
	sanityOut, sanityErr := sanity.CombinedOutput()
	if sanityErr != nil || !strings.Contains(string(sanityOut), "sub") {
		t.Fatalf("fixture sanity check failed: raw --no-ignore-submodules status did not expose sub: err=%v out=%q", sanityErr, string(sanityOut))
	}

	runners := newPrecheck3213Runners(parentRepo)

	// Benign control: git status --short is allowed and reports a clean tree (submodule ignored).
	assertPrecheck3240AllPass(t, runners, "rem_3370_p2_benign_pass", []string{"git status --short"})
	benignCmd := "git status --short && false"
	benignRem := Reminder{ID: "rem_3370_p2_benign_clean", TenantID: "ten_1", PrecheckCommand: &benignCmd}
	for label, r := range runners {
		res, runErr := r(context.Background(), benignRem)
		if runErr != nil {
			t.Fatalf("%s(%q) err=%v", label, benignCmd, runErr)
		}
		if res.Passed || res.RejectedByPolicy || res.ExitCode != 1 {
			t.Fatalf("%s(%q) = %+v, want non-policy ExitCode=1", label, benignCmd, res)
		}
		if strings.Contains(res.Detail, "sub") || strings.Contains(res.Output, "sub") {
			t.Fatalf("%s(%q) leaked submodule dirty status: detail=%q output=%q", label, benignCmd, res.Detail, res.Output)
		}
	}

	// Reversing --ignore-submodules=all via --no-ignore-submodules must be rejected on both runners.
	assertPrecheck3240AllRejected(t, runners, "rem_3370_p2_reject", []string{
		"git status --no-ignore-submodules --short && false",
		"git status --no-ignore-submodules=none --short && false",
		"git status --no-ignore-sub --short && false",
		"git diff --no-ignore-submodules && false",
		"git log --no-ignore-submodules -1 -p && false",
		"git show --no-ignore-submodules HEAD && false",
	}, " m sub", " M sub", "DIRTY_MODIFIED_3370")
}

func TestPrecheck3370P3Git254HookAndSubmodulePathConfigBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX shell scripts and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	for _, key := range []string{
		"hook.evil.event",
		"hook.evil.command",
		"hook.evil.enabled",
		"hook.post-index-change.command",
		"submodule.sub.gitdir",
		"submodule.nested.path.gitdir",
		"extensions.submodulepathconfig",
	} {
		if !isBlockedRepoGitConfigKey(key) {
			t.Errorf("isBlockedRepoGitConfigKey(%q) = false, want true", key)
		}
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	newBaseRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello 3370 p3\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "init")
		return repo
	}

	t.Run("direct_repo_config_and_worktree_config_blocked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			useWorktree bool
			cfgPairs    [][2]string
		}{
			{
				name: "hook_post_index_change",
				cfgPairs: [][2]string{
					{"hook.evil.event", "post-index-change"},
					{"hook.evil.command", "placeholder_cmd"},
				},
			},
			{
				name:        "worktree_hook_command",
				useWorktree: true,
				cfgPairs: [][2]string{
					{"hook.evil.event", "post-index-change"},
					{"hook.evil.command", "placeholder_cmd"},
				},
			},
			{
				name: "submodule_gitdir",
				cfgPairs: [][2]string{
					{"submodule.sub.gitdir", filepath.Join(outer, "outside_sub_gitdir")},
				},
			},
			{
				name: "extensions_submodulepathconfig",
				cfgPairs: [][2]string{
					{"extensions.submodulePathConfig", "true"},
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				repo := newBaseRepo(t, "p3_direct_"+tc.name)
				marker := filepath.Join(outer, "marker_direct_"+tc.name)
				script := filepath.Join(outer, "hook_direct_"+tc.name+".sh")
				mustWriteFile3213(t, script, "#!/bin/sh\n: > \""+marker+"\"\nexit 0\n", 0o700)

				for _, kv := range tc.cfgPairs {
					val := kv[1]
					if val == "placeholder_cmd" {
						val = script
					}
					setGitConfigScope3292(t, repo, fixtureEnv, tc.useWorktree, kv[0], val)
				}
				// Modify README.md so index refresh would trigger post-index-change if unguarded.
				mustWriteFile3213(t, filepath.Join(repo, "README.md"), "modified 3370 p3\n", 0o600)

				runners := newPrecheck3213Runners(repo)
				assertPrecheck3240AllRejected(t, runners, "rem_3370_p3_"+tc.name, []string{
					"git status && false",
					"git log -n 1 && false",
				})
				assertPrecheck3292NoMarker(t, marker, tc.name)
			})
		}
	})

	t.Run("submodule_git_modules_config_blocked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			key  string
			val  string
		}{
			{"hook_command", "hook.evil.command", "placeholder_cmd"},
			{"hook_event", "hook.evil.event", "post-index-change"},
			{"submodule_gitdir", "submodule.nested.gitdir", filepath.Join(outer, "outside_nested")},
			{"extensions_submodulepathconfig", "extensions.submodulePathConfig", "true"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				parentRepo := filepath.Join(outer, "p3_submod_parent_"+tc.name)
				subWorkDir := filepath.Join(parentRepo, "sub")
				subGitDir := filepath.Join(parentRepo, ".git", "modules", "sub")

				mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
				runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
				runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
				runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "parent init")

				// Initialize submodule with gitdir stored under parent .git/modules/sub.
				if mkErr := os.MkdirAll(filepath.Dir(subGitDir), 0o755); mkErr != nil {
					t.Fatalf("mkdir parent of subGitDir: %v", mkErr)
				}
				if mkErr := os.MkdirAll(subWorkDir, 0o755); mkErr != nil {
					t.Fatalf("mkdir subWorkDir: %v", mkErr)
				}
				mustWriteFile3213(t, filepath.Join(subWorkDir, "a.txt"), "sub\n", 0o600)
				runGitFixtureDated3370(t, subWorkDir, fixtureEnv, "2025-06-15 12:31:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", subGitDir)
				runGitFixtureDated3370(t, subWorkDir, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "a.txt")
				runGitFixtureDated3370(t, subWorkDir, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "sub init")
				subSHA := runGitFixtureOut(t, subWorkDir, fixtureEnv, "rev-parse", "HEAD")

				runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:32:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",sub")
				runGitFixtureDated3370(t, parentRepo, fixtureEnv, "2025-06-15 12:32:00 +0000", "commit", "-qm", "add sub gitlink")

				marker := filepath.Join(outer, "marker_submod_"+tc.name)
				script := filepath.Join(outer, "hook_submod_"+tc.name+".sh")
				mustWriteFile3213(t, script, "#!/bin/sh\n: > \""+marker+"\"\nexit 0\n", 0o700)

				val := tc.val
				if val == "placeholder_cmd" {
					val = script
				}
				runGitFixtureCmd(t, subWorkDir, fixtureEnv, "config", tc.key, val)

				runners := newPrecheck3213Runners(parentRepo)
				assertPrecheck3240AllRejected(t, runners, "rem_3370_p3_submod_"+tc.name, []string{
					"git status && false",
					"git diff && false",
				})
				assertPrecheck3292NoMarker(t, marker, "submod/"+tc.name)
			})
		}
	})
}

func TestPrecheck3370BenignReadOnlyControlsNoFalsePositives(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	t.Run("repo_without_outside_symlinks", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "benign_clean")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello get v1\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello get v2\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "c2")

		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3370_benign_clean", []string{
			"git log -n 5 --oneline",
			"git show HEAD",
			"git diff HEAD~1..HEAD",
			"git status --short",
			"git show HEAD:README.md",
			"git log -Sget -n 5 --oneline",
			"git grep -eget",
		})
	})

	t.Run("repo_with_unused_outside_symlink", func(t *testing.T) {
		t.Parallel()
		cleanOutside := filepath.Join(outer, "benign_outside")
		mustWriteFile3213(t, filepath.Join(cleanOutside, "note.txt"), "benign outside\n", 0o600)

		repo := filepath.Join(outer, "benign_with_outside_sym")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello outside v1\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello outside v2\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "c2")
		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "unused_outside_link")); symErr != nil {
			t.Fatalf("symlink unused_outside_link: %v", symErr)
		}

		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3370_benign_sym", []string{
			"git log -n 5 --oneline",
			"git show HEAD",
			"git diff HEAD~1..HEAD",
			"git status --short",
			"git diff README.md",
			"git show HEAD:README.md",
		})
	})

	t.Run("unborn_repo_with_outside_symlink", func(t *testing.T) {
		t.Parallel()
		cleanOutside := filepath.Join(outer, "benign_unborn_outside")
		mustWriteFile3213(t, filepath.Join(cleanOutside, "note.txt"), "unborn outside\n", 0o600)

		repo := filepath.Join(outer, "benign_unborn")
		if mkErr := os.MkdirAll(repo, 0o755); mkErr != nil {
			t.Fatalf("mkdir unborn repo: %v", mkErr)
		}
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "unused_outside_link")); symErr != nil {
			t.Fatalf("symlink unused_outside_link: %v", symErr)
		}

		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3370_benign_unborn", []string{
			"git status --short",
		})
	})
}

func TestPrecheck3370R2CodexFindingsClosed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	cleanOutside := filepath.Join(outer, "r2_unused_outside")
	mustWriteFile3213(t, filepath.Join(cleanOutside, "note.txt"), "outside\n", 0o600)

	t.Run("p2_ambiguous_branch_and_tag_rejected", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "r2_ambiguous_repo")
		mustWriteFile3213(t, filepath.Join(repo, "readme.md"), "v1\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "readme.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		c1 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "tag", "release", c1)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "update-ref", "refs/remotes/origin/main", c1)

		mustWriteFile3213(t, filepath.Join(repo, "readme.md"), "v2\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "readme.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "c2")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "branch", "release")

		// Even without outside symlinks, --follow must reject ambiguous refnames.
		runnersNoSym := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runnersNoSym, "rem_3370_r2_ambig_follow", []string{
			"git log --follow -1 --oneline release -- readme.md && false",
			"git log --follow HEAD ^release -- readme.md && false",
			"git log --follow release..HEAD -- readme.md && false",
		})

		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "unused_link")); symErr != nil {
			t.Fatalf("symlink unused_link: %v", symErr)
		}

		// Repo setting core.warnAmbiguousRefs=false must not suppress detection.
		runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.warnAmbiguousRefs", "false")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3370_r2_ambig_sym", []string{
			"git log -1 --oneline release -- readme.md",
			"git log HEAD ^release",
			"git log release..HEAD",
			"git show release:readme.md",
		})

		// Fully disambiguated refs and normal main + origin/main remain allowed.
		assertPrecheck3240AllPass(t, runners, "rem_3370_r2_ambig_disambig", []string{
			"git log -1 --oneline refs/heads/release -- readme.md",
			"git log -1 --oneline refs/tags/release -- readme.md",
			"git log -1 --oneline main -- readme.md",
		})
	})

	t.Run("p3_1_unresolvable_rev_before_double_dash_rejected", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "r2_pre_dd_repo")
		mustWriteFile3213(t, filepath.Join(repo, "readme.md"), "hello\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "readme.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "unused_link")); symErr != nil {
			t.Fatalf("symlink unused_link: %v", symErr)
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3370_r2_pre_dd_rej", []string{
			"git log nonexistent -- readme.md",
			"git diff nonexistent -- readme.md",
			"git show nonexistent -- readme.md",
			"git grep hello nonexistent -- readme.md",
		})
		assertPrecheck3240AllPass(t, runners, "rem_3370_r2_pre_dd_ok", []string{
			"git log -1 --oneline HEAD -- readme.md",
			"git log -1 --oneline -- readme.md",
		})
	})

	t.Run("p3_2_unresolvable_dot_range_rejected_in_clean_repo", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "r2_clean_range_repo")
		mustWriteFile3213(t, filepath.Join(repo, "readme.md"), "get v1\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "readme.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		mustWriteFile3213(t, filepath.Join(repo, "readme.md"), "get v2\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "readme.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "c2")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3370_r2_range_rej", []string{
			"git show nonexistent..HEAD",
			"git diff nonexistent..HEAD",
			"git grep get nonexistent..HEAD",
			"git ls-tree nonexistent..HEAD",
			"git show HEAD..nonexistent",
			"git diff HEAD...nonexistent",
			"git grep get HEAD...nonexistent",
			"git ls-tree HEAD...nonexistent",
		})
		assertPrecheck3240AllPass(t, runners, "rem_3370_r2_range_ok", []string{
			"git diff HEAD~1..HEAD",
			"git show HEAD~1..HEAD",
		})
	})

	t.Run("p3_3_grep_post_double_dash_caret_filename_allowed", func(t *testing.T) {
		t.Parallel()
		const envCanary = "R2_GREP_CARET_ENV_CANARY_3370"
		repo := filepath.Join(outer, "r2_grep_caret_repo")
		mustWriteFile3213(t, filepath.Join(repo, "^notes.txt"), "get caret line\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "-f", "^notes.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		envBlob := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllPass(t, runners, "rem_3370_r2_grep_caret_ok", []string{
			"git grep get -- '^notes.txt'",
			"git grep -e get -- '^notes.txt'",
			"git grep -- get -- '^notes.txt'",
			"git grep get HEAD -- '^notes.txt'",
		})
		// Leading `--` before pattern only ends options; raw blob OIDs stay blocked.
		assertPrecheck3240AllRejected(t, runners, "rem_3370_r2_grep_opt_dd_blob", []string{
			"git grep -- . " + envBlob + " && false",
			"git grep -- -- " + envBlob + " && false",
		}, envCanary)
	})

	t.Run("p3_4_status_and_ls_files_special_filenames_with_unused_symlink_allowed", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "r2_pathspec_subcmds_repo")
		mustWriteFile3213(t, filepath.Join(repo, "draft.txt~"), "draft\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "v1..v2.md"), "range-like filename\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "^notes.txt"), "get caret with sym\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "draft.txt~", "v1..v2.md", "^notes.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "unused_link")); symErr != nil {
			t.Fatalf("symlink unused_link: %v", symErr)
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllPass(t, runners, "rem_3370_r2_pathspec_ok", []string{
			"git status --short draft.txt~",
			"git status --short v1..v2.md",
			"git ls-files v1..v2.md",
			"git ls-files draft.txt~",
			"git ls-tree HEAD v1..v2.md",
			"git show HEAD:v1..v2.md",
			"git grep get -- '^notes.txt'",
		})
	})
}

func TestPrecheck3370R3DottedPathspecCompatAndSecurity(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, mkfifo, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	t.Run("benign_dotted_pathspecs_pass_and_invalid_ranges_stay_rejected", func(t *testing.T) {
		t.Parallel()
		const envCanary = "R3_DOT_PATHSPEC_ENV_CANARY_3370"
		repo := filepath.Join(outer, "r3_benign_dot_repo")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base readme\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "v1..v2.md"), "get start\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "sub", "v1..v2.md"), "get sub start\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "a..b", "note.txt"), "get dir\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "-f", "README.md", ".env", "v1..v2.md", "sub/v1..v2.md", "a..b/note.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")

		mustWriteFile3213(t, filepath.Join(repo, "v1..v2.md"), "get changed\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "sub", "v1..v2.md"), "get sub changed\n", 0o600)

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllPass(t, runners, "rem_3370_r3_benign_dot", []string{
			"git diff v1..v2.md",
			"git diff ./v1..v2.md",
			"git show v1..v2.md",
			"git show ./v1..v2.md",
			"git grep get v1..v2.md",
			"git grep get ./v1..v2.md",
			"git grep -- get ./v1..v2.md",
			"git log",
			"git log -n 5",
			"git log HEAD",
			"git log HEAD~0..HEAD",
			"git log v1..v2.md",
			"git log ./v1..v2.md",
			"git diff sub/v1..v2.md",
			"git diff ./sub/v1..v2.md",
			"git -C sub diff v1..v2.md",
			"git -C sub diff ./v1..v2.md",
			"git -C sub show ./v1..v2.md",
			"git -C sub grep get ./v1..v2.md",
			"git -C sub log ./v1..v2.md",
			"git diff a..b",
			"git show a..b",
			"git grep get a..b",
			"git log a..b",
			"git diff HEAD v1..v2.md",
			"git diff -- ./v1..v2.md",
		})

		diffCheck := "git diff ./v1..v2.md && false"
		diffRem := Reminder{ID: "rem_3370_r3_diff_content", TenantID: "ten_1", PrecheckCommand: &diffCheck}
		for label, r := range runners {
			res, runErr := r(context.Background(), diffRem)
			if runErr != nil {
				t.Fatalf("%s(%q) err=%v", label, diffCheck, runErr)
			}
			if res.Passed || res.RejectedByPolicy || res.ExitCode != 1 {
				t.Fatalf("%s(%q) = %+v, want non-policy ExitCode=1", label, diffCheck, res)
			}
			if !strings.Contains(res.Detail, "get changed") || strings.Contains(res.Detail, envCanary) || strings.Contains(res.Output, envCanary) {
				t.Fatalf("%s(%q) unexpected diff detail=%q output=%q", label, diffCheck, res.Detail, res.Output)
			}
		}

		assertPrecheck3240AllRejected(t, runners, "rem_3370_r3_invalid_ranges", []string{
			"git diff nonexistent1..nonexistent2",
			"git diff HEAD..nonexistent",
			"git show HEAD..nonexistent",
			"git grep get HEAD..nonexistent",
			"git log deadbeef..cafebabe",
			"git log HEAD..nonexistent",
			"git log nonexistent..HEAD",
			"git log HEAD...nonexistent",
			"git log ...",
			"git diff ../outside..file",
			"git diff sub/../v1..v2.md",
			"git diff ...",
			"git ls-tree HEAD..HEAD",
			"git ls-tree v1..v2.md",
			"git ls-tree ./v1..v2.md",
			"git diff v1..v2.md -- README.md",
			"git show v1..v2.md -- README.md",
			"git grep get v1..v2.md -- README.md",
			"git log v1..v2.md -- README.md",
			"git cat-file -p v1..v2.md:README.md",
		}, envCanary)
	})

	t.Run("dotted_filename_cannot_mask_non_commit_range_or_ambiguous_ref", func(t *testing.T) {
		t.Parallel()
		const envCanary = "R3_MASK_ENV_CANARY_3370"
		repo := filepath.Join(outer, "r3_mask_repo")
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "v1..v2.md"), "get start\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "-f", ".env", "v1..v2.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c1")
		c1 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
		envBlob := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "tag", "blobtag", envBlob)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "tag", "v1", c1)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "tag", "rel", c1)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "branch", "rel", c1)

		for _, decoy := range []string{
			"blobtag..HEAD",
			"HEAD..blobtag",
			envBlob + "..HEAD",
			"rel..missing",
			"^HEAD..HEAD",
		} {
			mustWriteFile3213(t, filepath.Join(repo, decoy), "get decoy\n", 0o600)
		}
		mustWriteFile3213(t, filepath.Join(repo, "v1..v2.md"), "get updated\n", 0o600)

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3370_r3_mask_rej", []string{
			"git diff blobtag..HEAD",
			"git show blobtag..HEAD",
			"git grep get blobtag..HEAD",
			"git log blobtag..HEAD",
			"git diff HEAD..blobtag",
			"git log HEAD..blobtag",
			"git show " + envBlob + "..HEAD",
			"git log " + envBlob + "..HEAD",
			"git diff rel..missing",
			"git log rel..missing",
			"git diff '^HEAD..HEAD'",
			"git log '^HEAD..HEAD'",
		}, envCanary)
		assertPrecheck3240AllPass(t, runners, "rem_3370_r3_tag_side_ok", []string{
			"git diff v1..v2.md",
			"git show ./v1..v2.md",
			"git grep get v1..v2.md",
			"git log v1..v2.md",
			"git log ./v1..v2.md",
		})
	})

	t.Run("outside_symlink_hardlink_fifo_and_symlink_history_rejected", func(t *testing.T) {
		t.Parallel()
		const outsideCanary = "R3_OUTSIDE_SYM_CANARY_3370"
		outsideFile := filepath.Join(outer, "outside_secret.txt")
		mustWriteFile3213(t, outsideFile, "get "+outsideCanary+"\n", 0o600)
		outsideDir := filepath.Join(outer, "outside_dir")
		mustWriteFile3213(t, filepath.Join(outsideDir, "v1..v2.md"), "get "+outsideCanary+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(outsideDir, "deep", ".gitattributes"), outsideCanary+"\n", 0o600)

		repo := filepath.Join(outer, "r3_outside_sym_repo")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c0")
		if err := os.Symlink(outsideFile, filepath.Join(repo, "v1..v2.md")); err != nil {
			t.Fatalf("symlink v1..v2.md: %v", err)
		}
		if err := os.Symlink("README.md", filepath.Join(repo, "sym..v2.md")); err != nil {
			t.Fatalf("symlink sym..v2.md: %v", err)
		}
		if err := os.Link(outsideFile, filepath.Join(repo, "hl..v2.md")); err != nil {
			t.Fatalf("hardlink hl..v2.md: %v", err)
		}
		vectors := []string{
			"git diff v1..v2.md",
			"git diff ./v1..v2.md",
			"git show v1..v2.md",
			"git show ./v1..v2.md",
			"git grep get v1..v2.md",
			"git grep get ./v1..v2.md",
			"git log v1..v2.md",
			"git log ./v1..v2.md",
			"git diff sym..v2.md",
			"git diff ./sym..v2.md",
			"git log sym..v2.md",
			"git diff hl..v2.md",
			"git diff ./hl..v2.md",
			"git log hl..v2.md",
		}
		if mkfifoBin, err := exec.LookPath("mkfifo"); err == nil {
			mustMkfifo3307(t, mkfifoBin, filepath.Join(repo, "fifo..v2.md"))
			vectors = append(vectors, "git diff fifo..v2.md", "git log fifo..v2.md")
		}
		assertPrecheck3240AllRejected(t, newPrecheck3213Runners(repo), "rem_3370_r3_sym_rej", vectors, outsideCanary)

		if err := os.Symlink(outsideDir, filepath.Join(repo, "link_dir")); err != nil {
			t.Fatalf("symlink link_dir: %v", err)
		}
		assertPrecheck3240AllRejected(t, newPrecheck3213Runners(repo), "rem_3370_r3_symdir_rej", []string{
			"git diff link_dir/v1..v2.md",
			"git log link_dir/v1..v2.md",
		}, outsideCanary)

		histRepo := filepath.Join(outer, "r3_hist_sym_repo")
		mustWriteFile3213(t, filepath.Join(histRepo, "README.md"), "base\n", 0o600)
		runGitFixtureDated3370(t, histRepo, fixtureEnv, "2025-06-15 12:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, histRepo, fixtureEnv, "2025-06-15 12:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, histRepo, fixtureEnv, "2025-06-15 12:30:00 +0000", "commit", "-qm", "c0")
		c0 := runGitFixtureOut(t, histRepo, fixtureEnv, "rev-parse", "HEAD")
		mustWriteFile3213(t, filepath.Join(histRepo, "gone", "deep", "x.txt"), "hist\n", 0o600)
		runGitFixtureDated3370(t, histRepo, fixtureEnv, "2025-06-15 12:31:00 +0000", "add", "gone/deep/x.txt")
		runGitFixtureDated3370(t, histRepo, fixtureEnv, "2025-06-15 12:31:00 +0000", "commit", "-qm", "c1")
		c1 := runGitFixtureOut(t, histRepo, fixtureEnv, "rev-parse", "HEAD")
		runGitFixtureDated3370(t, histRepo, fixtureEnv, "2025-06-15 12:32:00 +0000", "reset", "--hard", c0)
		if err := os.Symlink(outsideDir, filepath.Join(histRepo, "gone")); err != nil {
			t.Fatalf("symlink gone: %v", err)
		}
		mustWriteFile3213(t, filepath.Join(histRepo, c1+"..HEAD"), "decoy\n", 0o600)
		assertPrecheck3240AllRejected(t, newPrecheck3213Runners(histRepo), "rem_3370_r3_hist_decoy", []string{
			"git diff " + c1 + "..HEAD",
			"git show " + c1 + "..HEAD",
			"git log " + c1 + "..HEAD",
		}, outsideCanary)
	})
}
