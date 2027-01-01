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

const (
	// precheck3307FIFOTimeout is set well above precheck3307MaxRejectElapsed so
	// a real FIFO block always hits the 4s timeout while immediate fail-closed
	// policy rejections never flake under -race subprocess overhead on CI.
	precheck3307FIFOTimeout      = 4 * time.Second
	precheck3307MaxRejectElapsed = 2 * time.Second
)

func newPrecheck3307TimedRunners(workDir string, timeout time.Duration) map[string]PrecheckRunner {
	direct := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: timeout,
		WorkDir: workDir,
	})
	return map[string]PrecheckRunner{
		"confined_runner": direct,
		"daemon_server_fallback": NewDaemonPrecheckRunner(DaemonPrecheckConfig{
			Timeout:        timeout,
			ServerFallback: direct,
		}),
	}
}

func assertPrecheck3307RejectedFast(
	t *testing.T,
	runners map[string]PrecheckRunner,
	remID string,
	cmds []string,
	maxElapsed time.Duration,
	canaries ...string,
) {
	t.Helper()
	for _, raw := range cmds {
		cmd := raw
		rem := Reminder{ID: remID, TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			start := time.Now()
			res, runErr := r(context.Background(), rem)
			elapsed := time.Since(start)
			assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, canaries...)
			if strings.Contains(strings.ToLower(res.Detail), "timed out") {
				t.Fatalf("%s(%q) hit timeout detail %q instead of immediate policy rejection", label, cmd, res.Detail)
			}
			if elapsed >= maxElapsed {
				t.Fatalf("%s(%q) took %s, want immediate fail-closed rejection < %s", label, cmd, elapsed, maxElapsed)
			}
		}
	}
}

func mustMkfifo3307(t *testing.T, mkfifoBin, fifoPath string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(fifoPath), 0o755); err != nil {
		t.Fatalf("mkdir for fifo %s: %v", fifoPath, err)
	}
	cmd := exec.CommandContext(t.Context(), mkfifoBin, fifoPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mkfifo %s failed: %v\n%s", fifoPath, err, out)
	}
}

func TestPrecheck3307Finding1MultiHopAndCircularDirectorySymlinksBlocked(t *testing.T) {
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

	const canary = "TWO_HOP_SYMLINK_CONTROL_FILE_CANARY_3307"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideCanaryDir := filepath.Join(outer, "outside_canary")
	mustWriteFile3213(t, filepath.Join(outsideCanaryDir, "deep", ".gitattributes"), `{"token": "`+canary+`"}`+"\n", 0o600)

	outsideFIFODir := filepath.Join(outer, "outside_fifo")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFODir, "deep", ".gitattributes"))

	newDeletedHistoryRepo := func(t *testing.T, name, relFile, removeDir string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello 3307\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, filepath.FromSlash(relFile)), "historical content\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md", relFile)
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1 add deleted dir")
		runGitFixtureCmd(t, repo, fixtureEnv, "rm", "-qr", removeDir)
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2 delete dir")
		return repo
	}

	subcommands := []string{
		"git show HEAD~1 && false",
		"git log -p && false",
		"git diff HEAD~1 HEAD && false",
		"git grep historical HEAD~1 && false",
		"git blame README.md && false",
		"git shortlog -sn HEAD && false",
		"git rev-list --count HEAD && false",
	}

	for _, targetKind := range []struct {
		name      string
		targetDir string
	}{
		{"secret_canary", outsideCanaryDir},
		{"fifo_hang", outsideFIFODir},
	} {
		t.Run("two_hop_safe_dir/"+targetKind.name, func(t *testing.T) {
			t.Parallel()
			repo := newDeletedHistoryRepo(t, "two_hop_safe_"+targetKind.name, "gone/sub/deep/x.txt", "gone")
			safeDir := filepath.Join(repo, "safe_dir")
			if mkErr := os.MkdirAll(safeDir, 0o755); mkErr != nil {
				t.Fatalf("mkdir safe_dir: %v", mkErr)
			}
			if symErr := os.Symlink(targetKind.targetDir, filepath.Join(safeDir, "sub")); symErr != nil {
				t.Fatalf("symlink safe_dir/sub: %v", symErr)
			}
			if symErr := os.Symlink("safe_dir", filepath.Join(repo, "gone")); symErr != nil {
				t.Fatalf("symlink gone -> safe_dir: %v", symErr)
			}
			runners := newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3307_f1_safe_"+targetKind.name, subcommands, precheck3307MaxRejectElapsed, canary)
		})

		t.Run("two_hop_dot_root/"+targetKind.name, func(t *testing.T) {
			t.Parallel()
			repo := newDeletedHistoryRepo(t, "two_hop_dot_"+targetKind.name, "gone/sub/deep/x.txt", "gone")
			if symErr := os.Symlink(targetKind.targetDir, filepath.Join(repo, "sub")); symErr != nil {
				t.Fatalf("symlink sub -> outside: %v", symErr)
			}
			if symErr := os.Symlink(".", filepath.Join(repo, "gone")); symErr != nil {
				t.Fatalf("symlink gone -> .: %v", symErr)
			}
			runners := newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3307_f1_dot_"+targetKind.name, subcommands, precheck3307MaxRejectElapsed, canary)
		})

		t.Run("three_hop_mixed_dirs/"+targetKind.name, func(t *testing.T) {
			t.Parallel()
			repo := newDeletedHistoryRepo(t, "three_hop_mixed_"+targetKind.name, "a/b/c/deep/x.txt", "a")
			d1 := filepath.Join(repo, "d1")
			d2 := filepath.Join(repo, "d2")
			if mkErr := os.MkdirAll(d1, 0o755); mkErr != nil {
				t.Fatalf("mkdir d1: %v", mkErr)
			}
			if mkErr := os.MkdirAll(d2, 0o755); mkErr != nil {
				t.Fatalf("mkdir d2: %v", mkErr)
			}
			if symErr := os.Symlink(targetKind.targetDir, filepath.Join(d2, "c")); symErr != nil {
				t.Fatalf("symlink d2/c: %v", symErr)
			}
			if symErr := os.Symlink("../d2", filepath.Join(d1, "b")); symErr != nil {
				t.Fatalf("symlink d1/b: %v", symErr)
			}
			if symErr := os.Symlink("d1", filepath.Join(repo, "a")); symErr != nil {
				t.Fatalf("symlink a -> d1: %v", symErr)
			}
			runners := newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3307_f1_3hop_mixed_"+targetKind.name, subcommands[:3], precheck3307MaxRejectElapsed, canary)
		})

		t.Run("three_hop_chained_symlinks/"+targetKind.name, func(t *testing.T) {
			t.Parallel()
			repo := newDeletedHistoryRepo(t, "three_hop_chain_"+targetKind.name, "a/deep/x.txt", "a")
			if symErr := os.Symlink(targetKind.targetDir, filepath.Join(repo, "c")); symErr != nil {
				t.Fatalf("symlink c -> outside: %v", symErr)
			}
			if symErr := os.Symlink("c", filepath.Join(repo, "b")); symErr != nil {
				t.Fatalf("symlink b -> c: %v", symErr)
			}
			if symErr := os.Symlink("b", filepath.Join(repo, "a")); symErr != nil {
				t.Fatalf("symlink a -> b: %v", symErr)
			}
			runners := newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3307_f1_3hop_chain_"+targetKind.name, subcommands[:3], precheck3307MaxRejectElapsed, canary)
		})
	}

	t.Run("circular_symlinks_fail_closed_fast", func(t *testing.T) {
		t.Parallel()
		// Direct symlink loop (a -> b, b -> a): os.Stat returns ELOOP and fails closed immediately.
		loopRepo := newDeletedHistoryRepo(t, "circular_direct_loop", "gone/x.txt", "gone")
		if symErr := os.Symlink("b", filepath.Join(loopRepo, "a")); symErr != nil {
			t.Fatalf("symlink a -> b: %v", symErr)
		}
		if symErr := os.Symlink("a", filepath.Join(loopRepo, "b")); symErr != nil {
			t.Fatalf("symlink b -> a: %v", symErr)
		}
		assertPrecheck3307RejectedFast(
			t,
			newPrecheck3307TimedRunners(loopRepo, precheck3307FIFOTimeout),
			"rem_3307_f1_loop_direct",
			[]string{"git show HEAD~1 && false", "git status && false"},
			precheck3307MaxRejectElapsed,
		)

		// Directory-level symlink cycle (dir_a/x -> ../dir_b, dir_b/y -> ../dir_a) with history on dir_a/x.
		cycleRepo := newDeletedHistoryRepo(t, "circular_dir_cycle", "dir_a/x/y/x.txt", "dir_a")
		if mkErr := os.MkdirAll(filepath.Join(cycleRepo, "dir_a"), 0o755); mkErr != nil {
			t.Fatalf("mkdir dir_a: %v", mkErr)
		}
		if mkErr := os.MkdirAll(filepath.Join(cycleRepo, "dir_b"), 0o755); mkErr != nil {
			t.Fatalf("mkdir dir_b: %v", mkErr)
		}
		if symErr := os.Symlink("../dir_b", filepath.Join(cycleRepo, "dir_a", "x")); symErr != nil {
			t.Fatalf("symlink dir_a/x -> ../dir_b: %v", symErr)
		}
		if symErr := os.Symlink("../dir_a", filepath.Join(cycleRepo, "dir_b", "y")); symErr != nil {
			t.Fatalf("symlink dir_b/y -> ../dir_a: %v", symErr)
		}
		assertPrecheck3307RejectedFast(
			t,
			newPrecheck3307TimedRunners(cycleRepo, precheck3307FIFOTimeout),
			"rem_3307_f1_loop_dir",
			[]string{"git show HEAD~1 && false", "git log -p && false"},
			precheck3307MaxRejectElapsed,
		)
	})

	t.Run("inside_dot_symlink_cannot_reach_protected_root_agent_gitattributes", func(t *testing.T) {
		t.Parallel()
		const agentCanary = "AGENT_ROOT_ATTR_CANARY_3307"
		repo := newDeletedHistoryRepo(t, "dot_agent_attr", "gone/agent/x.txt", "gone")
		mustWriteFile3213(t, filepath.Join(repo, "agent", ".gitattributes"), `{"token": "`+agentCanary+`"}`+"\n", 0o600)
		if symErr := os.Symlink(".", filepath.Join(repo, "gone")); symErr != nil {
			t.Fatalf("symlink gone -> .: %v", symErr)
		}
		assertPrecheck3307RejectedFast(
			t,
			newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout),
			"rem_3307_f1_dot_agent",
			[]string{"git show HEAD~1 && false", "git log -p && false"},
			precheck3307MaxRejectElapsed,
			agentCanary,
		)
	})

	t.Run("benign_unused_and_tracked_internal_dir_symlinks_allowed", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "benign_internal_symlink")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello benign\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "docs", "guide.md"), "clean guide\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		if symErr := os.Symlink("docs", filepath.Join(repo, "tracked_docs_link")); symErr != nil {
			t.Fatalf("symlink tracked_docs_link: %v", symErr)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md", "docs/guide.md", "tracked_docs_link")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "initial with tracked internal dir symlink")
		if symErr := os.Symlink("docs", filepath.Join(repo, "untracked_docs_link")); symErr != nil {
			t.Fatalf("symlink untracked_docs_link: %v", symErr)
		}

		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3307_f1_benign", []string{
			"git status --short",
			"git show HEAD",
			"git log -n 1 --oneline",
			"git diff",
			"git grep benign",
		})
	})
}

func TestPrecheck3307Finding2LiteralPathspecsMagicSymlinkDirsBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX magic-named directories, symlinks, and mkfifo")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	mkfifoBin, err := exec.LookPath("mkfifo")
	if err != nil {
		t.Skip("mkfifo binary not installed")
	}

	const canary = "PATHSPEC_MAGIC_SYMLINK_CANARY_3307"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideCanaryDir := filepath.Join(outer, "outside_magic_canary")
	mustWriteFile3213(t, filepath.Join(outsideCanaryDir, "deep", ".gitattributes"), `{"token": "`+canary+`"}`+"\n", 0o600)

	outsideFIFODir := filepath.Join(outer, "outside_magic_fifo")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFODir, "deep", ".gitattributes"))

	magicNames := []struct {
		id      string
		dirName string
	}{
		{"top_fake", ":(top)fake"},
		{"attr_nonexistent", ":(attr:nonexistent)gone"},
		{"exclude_foo", ":(exclude)foo"},
		{"icase_bar", ":(icase)bar"},
		{"glob_bracket", "[a-z]dir"},
		{"glob_star", "a*dir"},
	}

	for _, mn := range magicNames {
		for _, targetKind := range []struct {
			name      string
			targetDir string
		}{
			{"secret_canary", outsideCanaryDir},
			{"fifo_hang", outsideFIFODir},
		} {
			t.Run(mn.id+"/"+targetKind.name, func(t *testing.T) {
				t.Parallel()
				repo := filepath.Join(outer, "magic_"+mn.id+"_"+targetKind.name)
				mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello magic\n", 0o600)
				mustWriteFile3213(t, filepath.Join(repo, mn.dirName, "deep", "x.txt"), "magic hist\n", 0o600)
				runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
				runGitFixtureCmd(t, repo, fixtureEnv, "--literal-pathspecs", "add", "--", "README.md", mn.dirName+"/deep/x.txt")
				runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1 add magic dir")
				runGitFixtureCmd(t, repo, fixtureEnv, "--literal-pathspecs", "rm", "-qr", "--", mn.dirName)
				runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2 delete magic dir")

				if symErr := os.Symlink(targetKind.targetDir, filepath.Join(repo, mn.dirName)); symErr != nil {
					t.Fatalf("symlink %q -> %s: %v", mn.dirName, targetKind.targetDir, symErr)
				}
				runners := newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout)
				assertPrecheck3307RejectedFast(
					t,
					runners,
					"rem_3307_f2_"+mn.id+"_"+targetKind.name,
					[]string{"git show HEAD~1 && false", "git log -p && false"},
					precheck3307MaxRejectElapsed,
					canary,
				)
			})
		}
	}

	t.Run("unused_glob_named_symlink_does_not_false_match_unrelated_history", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "magic_glob_no_false_positive")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "adir", "note.txt"), "note\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md", "adir/note.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init adir")

		// Outside dir with no root-level control files; [a-z]dir and a*dir were never in history.
		cleanOutside := filepath.Join(outer, "clean_outside_for_glob")
		mustWriteFile3213(t, filepath.Join(cleanOutside, "unused.txt"), "unused\n", 0o600)
		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "[a-z]dir")); symErr != nil {
			t.Fatalf("symlink [a-z]dir: %v", symErr)
		}
		if symErr := os.Symlink(cleanOutside, filepath.Join(repo, "a*dir")); symErr != nil {
			t.Fatalf("symlink a*dir: %v", symErr)
		}
		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3307_f2_benign_glob", []string{
			"git status --short",
			"git log -n 1 --oneline",
		})
	})

	t.Run("lineage_bfs_handles_literal_magic_intermediate_rename", func(t *testing.T) {
		t.Parallel()
		const lineageCanary = "MAGIC_INTERMEDIATE_RENAME_CANARY_3307"
		repo := filepath.Join(outer, "magic_lineage_bfs")
		var tail strings.Builder
		for i := 1; i <= 16; i++ {
			fmt.Fprintf(&tail, "shared lineage line %02d\n", i)
		}
		mustWriteFile3213(t, filepath.Join(repo, ".env.old"), "SECRET="+lineageCanary+"\n"+tail.String(), 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.old")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c1 seed env")

		// Rename .env.old -> :(top)mid -> clean.txt so hop 1 in lineage BFS passes a magic-like filename.
		runGitFixtureCmd(t, repo, fixtureEnv, "--literal-pathspecs", "mv", "--", ".env.old", ":(top)mid")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c2 rename to magic mid")
		runGitFixtureCmd(t, repo, fixtureEnv, "--literal-pathspecs", "mv", "--", ":(top)mid", "clean.txt")
		mustWriteFile3213(t, filepath.Join(repo, "clean.txt"), "SECRET=SAFE\n"+tail.String(), 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "c3 rename to clean")

		assertPrecheck3240AllRejected(t, newPrecheck3213Runners(repo), "rem_3307_f2_lineage", []string{
			"git log --follow -p -- clean.txt && false",
			"git log -L 1,10:clean.txt && false",
			"git blame --porcelain clean.txt && false",
		}, lineageCanary, ".env.old")
	})
}

func TestPrecheck3307Finding3GitConfigIncludePathFIFOFailsFast(t *testing.T) {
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

	newFIFORepo := func(t *testing.T, name string) (repo, fifo string) {
		t.Helper()
		repo = filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello config fifo\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")
		fifo = filepath.Join(repo, "myfifo")
		mustMkfifo3307(t, mkfifoBin, fifo)
		return repo, fifo
	}

	cases := []struct {
		name        string
		useWorktree bool
		key         string
	}{
		{"local_include_path", false, "include.path"},
		{"local_includeIf_gitdir", false, "includeIf.gitdir:/.path"},
		{"worktree_include_path", true, "include.path"},
		{"worktree_includeIf_gitdir", true, "includeIf.gitdir:/.path"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			repo, fifo := newFIFORepo(t, "cfg_fifo_"+tc.name)
			setGitConfigScope3292(t, repo, fixtureEnv, tc.useWorktree, tc.key, fifo)
			runners := newPrecheck3307TimedRunners(repo, precheck3307FIFOTimeout)
			assertPrecheck3307RejectedFast(
				t,
				runners,
				"rem_3307_f3_"+tc.name,
				[]string{"git status && false", "git log -n 1 && false"},
				precheck3307MaxRejectElapsed,
			)
		})
	}

	t.Run("submodule_include_path_fifo_fails_fast", func(t *testing.T) {
		t.Parallel()
		parentRepo := filepath.Join(outer, "cfg_fifo_submod_parent")
		submodDir := filepath.Join(parentRepo, "submod")
		mustWriteFile3213(t, filepath.Join(submodDir, "a.txt"), "sub\n", 0o600)
		runGitFixtureCmd(t, submodDir, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, submodDir, fixtureEnv, "add", "a.txt")
		runGitFixtureCmd(t, submodDir, fixtureEnv, "commit", "-qm", "sub init")
		subSHA := runGitFixtureOut(t, submodDir, fixtureEnv, "rev-parse", "HEAD")

		mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
		runGitFixtureCmd(t, parentRepo, fixtureEnv, "commit", "-qm", "add submod")

		fifo := filepath.Join(submodDir, "subfifo")
		mustMkfifo3307(t, mkfifoBin, fifo)
		runGitFixtureCmd(t, submodDir, fixtureEnv, "config", "include.path", fifo)

		runners := newPrecheck3307TimedRunners(parentRepo, precheck3307FIFOTimeout)
		assertPrecheck3307RejectedFast(
			t,
			runners,
			"rem_3307_f3_submod",
			[]string{"git status && false", "git diff && false"},
			precheck3307MaxRejectElapsed,
		)
	})

	t.Run("submodule_risky_symlink_and_include_fifo_fails_fast", func(t *testing.T) {
		t.Parallel()
		outsideSubTarget := filepath.Join(outer, "outside_submod_sym_target")
		mustWriteFile3213(t, filepath.Join(outsideSubTarget, "deep", "note.txt"), "outside\n", 0o600)

		for _, cfgKey := range []struct {
			name string
			key  string
		}{
			{"include_path", "include.path"},
			{"includeIf_gitdir", "includeIf.gitdir:/.path"},
		} {
			t.Run(cfgKey.name, func(t *testing.T) {
				t.Parallel()
				parentRepo := filepath.Join(outer, "cfg_fifo_submod_sym_"+cfgKey.name)
				submodDir := filepath.Join(parentRepo, "submod")
				mustWriteFile3213(t, filepath.Join(submodDir, "a.txt"), "sub\n", 0o600)
				runGitFixtureCmd(t, submodDir, fixtureEnv, "init", "-q", "-b", "main")
				runGitFixtureCmd(t, submodDir, fixtureEnv, "add", "a.txt")
				runGitFixtureCmd(t, submodDir, fixtureEnv, "commit", "-qm", "sub init")
				subSHA := runGitFixtureOut(t, submodDir, fixtureEnv, "rev-parse", "HEAD")

				mustWriteFile3213(t, filepath.Join(parentRepo, "README.md"), "parent\n", 0o600)
				runGitFixtureCmd(t, parentRepo, fixtureEnv, "init", "-q", "-b", "main")
				runGitFixtureCmd(t, parentRepo, fixtureEnv, "add", "README.md")
				runGitFixtureCmd(t, parentRepo, fixtureEnv, "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
				runGitFixtureCmd(t, parentRepo, fixtureEnv, "commit", "-qm", "add submod")

				// Combine a risky outside directory symlink inside submod with an
				// include FIFO so config pre-scan must run before history discovery.
				if symErr := os.Symlink(outsideSubTarget, filepath.Join(submodDir, "outside_link")); symErr != nil {
					t.Fatalf("symlink submod/outside_link: %v", symErr)
				}
				fifo := filepath.Join(submodDir, "subfifo")
				mustMkfifo3307(t, mkfifoBin, fifo)
				runGitFixtureCmd(t, submodDir, fixtureEnv, "config", cfgKey.key, fifo)

				runners := newPrecheck3307TimedRunners(parentRepo, precheck3307FIFOTimeout)
				assertPrecheck3307RejectedFast(
					t,
					runners,
					"rem_3307_f3_submod_sym_"+cfgKey.name,
					[]string{"git status && false", "git diff && false", "git show HEAD && false"},
					precheck3307MaxRejectElapsed,
				)
			})
		}
	})

	t.Run("benign_config_containing_include_word_in_branch_and_url_allowed", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "cfg_benign_include_word")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "include-feature")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")
		runGitFixtureCmd(t, repo, fixtureEnv, "config", "branch.include-feature.remote", "origin")
		runGitFixtureCmd(t, repo, fixtureEnv, "config", "remote.origin.url", "https://example.com/include/repo.git")

		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3307_f3_benign", []string{
			"git status --short",
			"git log -n 1 --oneline",
		})
	})
}

func TestPrecheck3307Finding4GitExcludeAllowedAndUnsafePrefixesBanned(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "exclude_flag_repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello exclude v1\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "initial commit")
	runGitFixtureCmd(t, repo, fixtureEnv, "tag", "v0.1.0")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello exclude v2\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "second commit")

	runners := newPrecheck3213Runners(repo)

	// All valid shell-free --exclude forms on log, rev-list, and shortlog must pass on both runners,
	// along with exact --text and --ignore-rev (no longer blocked by --textconv / --ignore-revs-file prefixes).
	assertPrecheck3240AllPass(t, runners, "rem_3307_f4_allow", []string{
		"git log '--exclude=refs/tags/*' -n 5",
		"git log --exclude='refs/tags/*' -n 5",
		"git log --exclude 'refs/tags/*' -n 5",
		"git log --exclude=refs/tags/v0.1.0 -n 5",
		"git log --exclude refs/tags/v0.1.0 -n 5",
		"git log '--exclude=refs/tags/*' --all -n 5",
		"git rev-list '--exclude=refs/tags/*' --all --count",
		"git rev-list --exclude 'refs/tags/*' --all --count",
		"git shortlog -sn '--exclude=refs/tags/*' --all",
		"git shortlog -sn --exclude=refs/tags/v0.1.0 --all",
		"git diff --text",
		"git blame --ignore-rev HEAD~1 README.md",
	})

	// Argv-level policy check confirms --exclude=refs/tags/* itself is allowed by validateReadOnlyGitArgs.
	if !validateReadOnlyGitArgs([]string{"log", "--exclude=refs/tags/*", "-n", "5"}) {
		t.Fatal("validateReadOnlyGitArgs rejected exact --exclude=refs/tags/* on git log")
	}

	// Unquoted shell glob `*` remains rejected by the shell-free precheck tokenizer
	// (matching local-daemon/internal/precheck/validator.go) while single-quoted forms pass above.
	unquotedGlob := "git log --exclude=refs/tags/* -n 5"
	if _, normErr := normalizePrecheckCommand(&unquotedGlob); !errors.Is(normErr, ErrPrecheckInvalid) {
		t.Fatalf("normalizePrecheckCommand(%q) err=%v, want ErrPrecheckInvalid for unquoted glob", unquotedGlob, normErr)
	}

	// File-reading --exclude-from / --exclude-per-directory, all unsafe abbreviations,
	// non-revision-walker --exclude (including ls-files), and --textc / --ignore-revs remain blocked.
	assertPrecheck3240AllRejected(t, runners, "rem_3307_f4_reject", []string{
		"git ls-files --exclude-from=/etc/passwd && false",
		"git ls-files --exclude-f=/etc/passwd && false",
		"git ls-files --exclude-fr=/etc/passwd && false",
		"git ls-files --exclude-per-directory=.env && false",
		"git ls-files --exclude-p=.env && false",
		"git ls-files --exclude-per=.env && false",
		"git ls-files --exclude=README.md && false",
		"git ls-files -X /etc/passwd && false",
		"git log --exclude-from=/etc/passwd -n 5 && false",
		"git log --exclude-f=/etc/passwd -n 5 && false",
		"git log --exclude-p=.env -n 5 && false",
		"git log --exclude- -n 5 && false",
		"git log --exc=refs/tags/v0.1.0 -n 5 && false",
		"git log --exclude -- .env && false",
		"git rev-list --exclude -- .env && false",
		"git shortlog --exclude -- .env && false",
		"git status --exclude=foo && false",
		"git diff --exclude=foo && false",
		"git show --exclude=refs/tags/v0.1.0 HEAD && false",
		"git diff --textc && false",
		"git diff --textconv && false",
		"git blame --ignore-revs=/etc/passwd README.md && false",
		"git blame --ignore-revs-file=/etc/passwd README.md && false",
	})
}
