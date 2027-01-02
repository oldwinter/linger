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

const (
	precheck3786FIFOTimeout      = 1200 * time.Millisecond
	precheck3786MaxRejectElapsed = 200 * time.Millisecond
)

func initCleanGitRepo3786(t *testing.T, repoDir string, fixtureEnv []string, fileContent string) {
	t.Helper()
	mustWriteFile3213(t, filepath.Join(repoDir, "README.md"), fileContent, 0o600)
	runGitFixtureDated3370(t, repoDir, fixtureEnv, "2026-01-04 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repoDir, fixtureEnv, "2026-01-04 10:00:00 +0000", "add", "README.md")
	runGitFixtureDated3370(t, repoDir, fixtureEnv, "2026-01-04 10:00:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "init 3786")
}

func assertPrecheck3786RunnersRejectWithIdenticalDetail(
	t *testing.T,
	yesRunners, noRunners map[string]PrecheckRunner,
	remID string,
	cmds []string,
	maxElapsed time.Duration,
	canaries ...string,
) {
	t.Helper()
	for _, raw := range cmds {
		cmd := raw
		rem := Reminder{ID: remID, TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, yesRunner := range yesRunners {
			noRunner, ok := noRunners[label]
			if !ok {
				t.Fatalf("missing matching noRunner for label %q", label)
			}
			yesStart := time.Now()
			yesRes, yesErr := yesRunner(context.Background(), rem)
			yesElapsed := time.Since(yesStart)
			assertPrecheck3125RejectedZeroLeak(t, label+":yes", cmd, yesRes, yesErr, canaries...)
			if strings.Contains(strings.ToLower(yesRes.Detail), "timed out") {
				t.Fatalf("%s:yes(%q) timed out: %q", label, cmd, yesRes.Detail)
			}
			if yesElapsed >= maxElapsed {
				t.Fatalf("%s:yes(%q) took %s, want < %s", label, cmd, yesElapsed, maxElapsed)
			}

			noStart := time.Now()
			noRes, noErr := noRunner(context.Background(), rem)
			noElapsed := time.Since(noStart)
			assertPrecheck3125RejectedZeroLeak(t, label+":no", cmd, noRes, noErr, canaries...)
			if strings.Contains(strings.ToLower(noRes.Detail), "timed out") {
				t.Fatalf("%s:no(%q) timed out: %q", label, cmd, noRes.Detail)
			}
			if noElapsed >= maxElapsed {
				t.Fatalf("%s:no(%q) took %s, want < %s", label, cmd, noElapsed, maxElapsed)
			}

			if yesRes.Detail != noRes.Detail || yesRes.ExitCode != noRes.ExitCode || yesRes.RejectedByPolicy != noRes.RejectedByPolicy {
				t.Fatalf("%s(%q) existence oracle mismatch: yes=%+v no=%+v", label, cmd, yesRes, noRes)
			}
		}
	}
}

func TestPrecheck3786P23ReftableDirRelPathWithRefsSegment(t *testing.T) {
	t.Parallel()

	tmp := t.TempDir()

	// Worktree named with a "refs" segment: worktrees/a/refs/b/reftable.
	wtWithRefs := filepath.Join(tmp, "worktrees", "a", "refs", "b", "reftable")
	if err := os.MkdirAll(wtWithRefs, 0o755); err != nil {
		t.Fatalf("mkdir wtWithRefs: %v", err)
	}
	if isGitReftableDirRelPath("worktrees/a/refs/b/reftable", wtWithRefs) {
		t.Fatal("expected false before sibling HEAD exists")
	}
	mustWriteFile3213(t, filepath.Join(filepath.Dir(wtWithRefs), "HEAD"), "ref: refs/heads/main\n", 0o600)
	if !isGitReftableDirRelPath("worktrees/a/refs/b/reftable", wtWithRefs) {
		t.Fatal("isGitReftableDirRelPath(worktrees/a/refs/b/reftable) = false, want true")
	}

	// Module named with a "refs" segment: modules/a/refs/b/reftable.
	modWithRefs := filepath.Join(tmp, "modules", "a", "refs", "b", "reftable")
	if err := os.MkdirAll(modWithRefs, 0o755); err != nil {
		t.Fatalf("mkdir modWithRefs: %v", err)
	}
	mustWriteFile3213(t, filepath.Join(filepath.Dir(modWithRefs), "HEAD"), "ref: refs/heads/main\n", 0o600)
	if !isGitReftableDirRelPath("modules/a/refs/b/reftable", modWithRefs) {
		t.Fatal("isGitReftableDirRelPath(modules/a/refs/b/reftable) = false, want true")
	}

	// Actual Git ref namespaces must remain false even if a decoy HEAD exists under refs/heads.
	rootRefs := filepath.Join(tmp, "refs", "heads", "reftable")
	if err := os.MkdirAll(rootRefs, 0o755); err != nil {
		t.Fatalf("mkdir rootRefs: %v", err)
	}
	mustWriteFile3213(t, filepath.Join(filepath.Dir(rootRefs), "HEAD"), "ref: refs/heads/main\n", 0o600)
	if isGitReftableDirRelPath("refs/heads/reftable", rootRefs) {
		t.Fatal("isGitReftableDirRelPath(refs/heads/reftable) = true, want false")
	}
	if isGitReftableDirRelPath("logs/refs/heads/reftable", filepath.Join(tmp, "logs", "refs", "heads", "reftable")) {
		t.Fatal("isGitReftableDirRelPath(logs/refs/heads/reftable) = true, want false")
	}

	// Worktree admin dir with immediate refs/ and logs/refs/ namespaces.
	wtAdmin := filepath.Join(tmp, "worktrees", "wt1")
	mustWriteFile3213(t, filepath.Join(wtAdmin, "HEAD"), "ref: refs/heads/main\n", 0o600)
	wtRefsHeads := filepath.Join(wtAdmin, "refs", "heads", "reftable")
	if err := os.MkdirAll(wtRefsHeads, 0o755); err != nil {
		t.Fatalf("mkdir wtRefsHeads: %v", err)
	}
	mustWriteFile3213(t, filepath.Join(filepath.Dir(wtRefsHeads), "HEAD"), "deadbeef\n", 0o600)
	if isGitReftableDirRelPath("worktrees/wt1/refs/heads/reftable", wtRefsHeads) {
		t.Fatal("isGitReftableDirRelPath(worktrees/wt1/refs/heads/reftable) = true, want false")
	}
	wtLogsRefs := filepath.Join(wtAdmin, "logs", "refs", "heads", "reftable")
	if err := os.MkdirAll(wtLogsRefs, 0o755); err != nil {
		t.Fatalf("mkdir wtLogsRefs: %v", err)
	}
	mustWriteFile3213(t, filepath.Join(filepath.Dir(wtLogsRefs), "HEAD"), "deadbeef\n", 0o600)
	if isGitReftableDirRelPath("worktrees/wt1/logs/refs/heads/reftable", wtLogsRefs) {
		t.Fatal("isGitReftableDirRelPath(worktrees/wt1/logs/refs/heads/reftable) = true, want false")
	}

	// Ref namespace nested inside a worktree whose name itself contains "refs".
	wtNestedRefs := filepath.Join(filepath.Dir(wtWithRefs), "refs", "heads", "reftable")
	if err := os.MkdirAll(wtNestedRefs, 0o755); err != nil {
		t.Fatalf("mkdir wtNestedRefs: %v", err)
	}
	mustWriteFile3213(t, filepath.Join(filepath.Dir(wtNestedRefs), "HEAD"), "deadbeef\n", 0o600)
	if isGitReftableDirRelPath("worktrees/a/refs/b/refs/heads/reftable", wtNestedRefs) {
		t.Fatal("isGitReftableDirRelPath(worktrees/a/refs/b/refs/heads/reftable) = true, want false")
	}
}

func TestPrecheck3786NestedDotGitConfinementAndCompanions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX mkfifo, symlinks, hardlinks, and real git binary")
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

	outsideRepo := filepath.Join(outer, "outside_real_repo")
	initCleanGitRepo3786(t, outsideRepo, fixtureEnv, "OUTSIDE_3786_SECRET_CANARY\n")

	outsideFIFOGitDir := filepath.Join(outer, "outside_fifo_gd")
	if mkErr := os.MkdirAll(outsideFIFOGitDir, 0o755); mkErr != nil {
		t.Fatalf("mkdir outsideFIFOGitDir: %v", mkErr)
	}
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFOGitDir, "HEAD"))

	outsideFIFO := filepath.Join(outer, "outside_3786.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)

	outsideText := filepath.Join(outer, "outside_hardlink_source.txt")
	mustWriteFile3213(t, outsideText, "gitdir: ../.git\n", 0o600)

	t.Run("5A_deep_nested_dotgit_HEAD_fifo_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_5a")
		initCleanGitRepo3786(t, ws, fixtureEnv, "ws 5a\n")
		mustMkfifo3307(t, mkfifoBin, filepath.Join(ws, "a", "b", "sub", ".git", "HEAD"))
		mustWriteFile3213(t, filepath.Join(ws, "a", "b", "sub", "file.txt"), "payload\n", 0o600)

		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_5a", []string{
			"git status --short",
			"git status -uall",
			"git ls-files --others",
			"git status --ignore-submodules=all",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("5A_case_folded_nested_DOTGIT_HEAD_fifo_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_5a_case")
		initCleanGitRepo3786(t, ws, fixtureEnv, "ws 5a case\n")
		mustMkfifo3307(t, mkfifoBin, filepath.Join(ws, "sub", ".GIT", "HEAD"))

		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_5a_case", []string{
			"git status --short",
			"git status -uall",
			"git ls-files --others",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("5B_nested_dotgit_commondir_fifo_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_5b")
		initCleanGitRepo3786(t, ws, fixtureEnv, "ws 5b\n")
		nestedSub := filepath.Join(ws, "sub")
		initCleanGitRepo3786(t, nestedSub, fixtureEnv, "nested 5b\n")
		mustMkfifo3307(t, mkfifoBin, filepath.Join(nestedSub, ".git", "commondir"))

		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_5b", []string{
			"git status --short",
			"git status -uall",
			"git ls-files --others",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("5C_nested_dotgit_gitdir_pointer_outside_fifo_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_5c")
		initCleanGitRepo3786(t, ws, fixtureEnv, "ws 5c\n")
		mustWriteFile3213(t, filepath.Join(ws, "sub", ".git"), "gitdir: "+outsideFIFOGitDir+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(ws, "sub", "x.txt"), "x\n", 0o600)

		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_5c", []string{
			"git status --short",
			"git status -uall",
			"git ls-files --others",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("5D_nested_dotgit_symlink_outside_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_5d")
		initCleanGitRepo3786(t, ws, fixtureEnv, "ws 5d\n")
		subDir := filepath.Join(ws, "sub")
		if mkErr := os.MkdirAll(subDir, 0o755); mkErr != nil {
			t.Fatalf("mkdir subDir: %v", mkErr)
		}
		if symErr := os.Symlink(outsideFIFOGitDir, filepath.Join(subDir, ".git")); symErr != nil {
			t.Fatalf("symlink sub/.git: %v", symErr)
		}
		mustWriteFile3213(t, filepath.Join(subDir, "x.txt"), "x\n", 0o600)

		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_5d", []string{
			"git status --short",
			"git status -uall",
			"git ls-files --others",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("5E_external_git_repo_existence_oracle_closed", func(t *testing.T) {
		wsYes := filepath.Join(outer, "ws_5e_yes")
		initCleanGitRepo3786(t, wsYes, fixtureEnv, "ws 5e yes\n")
		mustWriteFile3213(t, filepath.Join(wsYes, "probe", ".git"), "gitdir: "+filepath.Join(outsideRepo, ".git")+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(wsYes, "probe", "x.txt"), "x\n", 0o600)

		wsNo := filepath.Join(outer, "ws_5e_no")
		initCleanGitRepo3786(t, wsNo, fixtureEnv, "ws 5e no\n")
		mustWriteFile3213(t, filepath.Join(wsNo, "probe", ".git"), "gitdir: "+filepath.Join(outer, "does_not_exist_3786")+"\n", 0o600)
		mustWriteFile3213(t, filepath.Join(wsNo, "probe", "x.txt"), "x\n", 0o600)

		// Sanity check: raw git 2.54.0 with --ignore-submodules=all leaks existence.
		rawYesCmd := exec.CommandContext(t.Context(), gitBin, "status", "--ignore-submodules=all", "--short", "-uall")
		rawYesCmd.Dir, rawYesCmd.Env = wsYes, fixtureEnv
		rawYesOut, rawYesErr := rawYesCmd.CombinedOutput()
		rawNoCmd := exec.CommandContext(t.Context(), gitBin, "status", "--ignore-submodules=all", "--short", "-uall")
		rawNoCmd.Dir, rawNoCmd.Env = wsNo, fixtureEnv
		rawNoOut, rawNoErr := rawNoCmd.CombinedOutput()
		if rawYesErr != nil || rawNoErr != nil || string(rawYesOut) == string(rawNoOut) {
			t.Fatalf("sanity raw git 5E did not differentiate: yes=(%v,%q) no=(%v,%q)", rawYesErr, string(rawYesOut), rawNoErr, string(rawNoOut))
		}

		yesRunners := newPrecheck3307TimedRunners(wsYes, precheck3786FIFOTimeout)
		noRunners := newPrecheck3307TimedRunners(wsNo, precheck3786FIFOTimeout)
		assertPrecheck3786RunnersRejectWithIdenticalDetail(
			t,
			yesRunners,
			noRunners,
			"rem_3786_5e",
			[]string{
				"git status --short -uall && false",
				"git ls-files --others && false",
			},
			precheck3786MaxRejectElapsed,
			"probe/x.txt",
			"probe/",
			"OUTSIDE_3786_SECRET_CANARY",
		)
	})

	t.Run("6_nested_dotgit_fifo_hardlink_refstorage_and_inworkspace_fifo_head_rejected_fast", func(t *testing.T) {
		t.Run("nested_dotgit_fifo_itself", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_6_fifo_itself")
			initCleanGitRepo3786(t, ws, fixtureEnv, "ws 6 fifo\n")
			mustMkfifo3307(t, mkfifoBin, filepath.Join(ws, "sub", ".git"))

			runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3786_6_fifo", []string{
				"git status --short",
				"git ls-files --others",
			}, precheck3786MaxRejectElapsed)
		})

		t.Run("nested_dotgit_hardlink_nlink2", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_6_hardlink")
			initCleanGitRepo3786(t, ws, fixtureEnv, "ws 6 hardlink\n")
			subDir := filepath.Join(ws, "sub")
			if mkErr := os.MkdirAll(subDir, 0o755); mkErr != nil {
				t.Fatalf("mkdir subDir: %v", mkErr)
			}
			if linkErr := os.Link(outsideText, filepath.Join(subDir, ".git")); linkErr != nil {
				t.Fatalf("link sub/.git: %v", linkErr)
			}

			runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3786_6_hardlink", []string{
				"git status --short",
				"git ls-files --others",
			}, precheck3786MaxRejectElapsed)
		})

		t.Run("nested_dotgit_config_extensions_refstorage_uri", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_6_refstorage")
			initCleanGitRepo3786(t, ws, fixtureEnv, "ws 6 refstorage\n")
			nestedSub := filepath.Join(ws, "sub")
			initCleanGitRepo3786(t, nestedSub, fixtureEnv, "nested refstorage\n")
			runGitFixtureDated3370(t, nestedSub, fixtureEnv, "2026-01-04 10:05:00 +0000", "config", "core.repositoryformatversion", "1")
			runGitFixtureDated3370(t, nestedSub, fixtureEnv, "2026-01-04 10:05:00 +0000", "config", "extensions.refStorage", "files://"+filepath.Join(outsideRepo, ".git"))

			runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3786_6_refstorage", []string{
				"git status --short",
				"git ls-files --others",
				"git log -n 1 --oneline",
			}, precheck3786MaxRejectElapsed)
		})

		t.Run("nested_dotgit_config_include_fifo_and_outside_worktree", func(t *testing.T) {
			wsInc := filepath.Join(outer, "ws_6_inc_fifo")
			initCleanGitRepo3786(t, wsInc, fixtureEnv, "ws 6 inc fifo\n")
			nestedInc := filepath.Join(wsInc, "sub")
			initCleanGitRepo3786(t, nestedInc, fixtureEnv, "nested inc fifo\n")
			runGitFixtureDated3370(t, nestedInc, fixtureEnv, "2026-01-04 10:05:00 +0000", "config", "include.path", outsideFIFO)
			assertPrecheck3307RejectedFast(t, newPrecheck3307TimedRunners(wsInc, precheck3786FIFOTimeout), "rem_3786_6_inc", []string{
				"git status --short",
				"git ls-files --others",
			}, precheck3786MaxRejectElapsed)

			wsWT := filepath.Join(outer, "ws_6_outside_wt")
			initCleanGitRepo3786(t, wsWT, fixtureEnv, "ws 6 outside wt\n")
			nestedWT := filepath.Join(wsWT, "sub")
			initCleanGitRepo3786(t, nestedWT, fixtureEnv, "nested outside wt\n")
			runGitFixtureDated3370(t, nestedWT, fixtureEnv, "2026-01-04 10:05:00 +0000", "config", "core.worktree", outsideRepo)
			assertPrecheck3307RejectedFast(t, newPrecheck3307TimedRunners(wsWT, precheck3786FIFOTimeout), "rem_3786_6_wt", []string{
				"git status --short",
				"git ls-files --others",
			}, precheck3786MaxRejectElapsed)
		})

		t.Run("nested_dotgit_gitdir_inworkspace_with_fifo_HEAD", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_6_inws_fifo_head")
			initCleanGitRepo3786(t, ws, fixtureEnv, "ws 6 inws fifo head\n")
			inWSGitDir := filepath.Join(ws, "confined_gd")
			if mkErr := os.MkdirAll(inWSGitDir, 0o755); mkErr != nil {
				t.Fatalf("mkdir confined_gd: %v", mkErr)
			}
			mustMkfifo3307(t, mkfifoBin, filepath.Join(inWSGitDir, "HEAD"))
			mustWriteFile3213(t, filepath.Join(ws, "sub", ".git"), "gitdir: ../confined_gd\n", 0o600)

			runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
			assertPrecheck3307RejectedFast(t, runners, "rem_3786_6_inws_fifo", []string{
				"git status --short",
				"git status -uall",
				"git ls-files --others",
			}, precheck3786MaxRejectElapsed)
		})
		t.Run("nested_dotgit_gitdir_symlink_dotdot_and_whitespace_rejected_fast", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_6_ptr_variants")
			initCleanGitRepo3786(t, ws, fixtureEnv, "ws 6 ptr variants\n")
			siblingGD := filepath.Join(ws, "sibling_gd")
			nestedSrc := filepath.Join(ws, "seed_sub")
			mustWriteFile3213(t, filepath.Join(nestedSrc, "README.md"), "seed\n", 0o600)
			runGitFixtureDated3370(t, nestedSrc, fixtureEnv, "2026-01-04 10:06:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", siblingGD)
			runGitFixtureDated3370(t, nestedSrc, fixtureEnv, "2026-01-04 10:06:00 +0000", "add", "README.md")
			runGitFixtureDated3370(t, nestedSrc, fixtureEnv, "2026-01-04 10:06:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "seed")
			if rmErr := os.RemoveAll(nestedSrc); rmErr != nil {
				t.Fatalf("remove nestedSrc: %v", rmErr)
			}
			outsideSub := filepath.Join(outer, "outside_jump_sub")
			if mkErr := os.MkdirAll(outsideSub, 0o755); mkErr != nil {
				t.Fatalf("mkdir outsideSub: %v", mkErr)
			}
			if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
				t.Fatalf("symlink jump: %v", symErr)
			}

			runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
			badPointers := []struct {
				name    string
				content string
			}{
				{"symlink_dotdot", "gitdir: ../jump/../outside_fifo_gd\n"},
				{"leading_space", "gitdir:  ../sibling_gd\n"},
				{"trailing_space", "gitdir: ../sibling_gd \n"},
				{"bare_cr", "gitdir: ../sibling_gd\r"},
				{"multiline", "gitdir: ../sibling_gd\ngitdir: ../sibling_gd\n"},
				{"inside_symlink_dotgit", ""},
			}
			for _, tc := range badPointers {
				subDotGit := filepath.Join(ws, "sub", ".git")
				_ = os.RemoveAll(subDotGit)
				if tc.name == "inside_symlink_dotgit" {
					if mkErr := os.MkdirAll(filepath.Dir(subDotGit), 0o755); mkErr != nil {
						t.Fatalf("mkdir sub: %v", mkErr)
					}
					if symErr := os.Symlink(siblingGD, subDotGit); symErr != nil {
						t.Fatalf("symlink inside sub/.git: %v", symErr)
					}
				} else {
					mustWriteFile3213(t, subDotGit, tc.content, 0o600)
				}
				assertPrecheck3307RejectedFast(t, runners, "rem_3786_6_ptr_"+tc.name, []string{
					"git status --short",
					"git ls-files --others",
				}, precheck3786MaxRejectElapsed)
			}
		})

		t.Run("nested_dotgit_shared_visited_and_budget_bounds", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_6_budget")
			initCleanGitRepo3786(t, ws, fixtureEnv, "ws 6 budget\n")
			resolvedWS, rootErr := resolveConfinedPrecheckRoot(ws)
			if rootErr != nil {
				t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
			}
			siblingGD := filepath.Join(ws, "shared_gd")
			nestedSrc := filepath.Join(ws, "seed_budget")
			mustWriteFile3213(t, filepath.Join(nestedSrc, "README.md"), "budget\n", 0o600)
			runGitFixtureDated3370(t, nestedSrc, fixtureEnv, "2026-01-04 10:07:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", siblingGD)
			runGitFixtureDated3370(t, nestedSrc, fixtureEnv, "2026-01-04 10:07:00 +0000", "add", "README.md")
			runGitFixtureDated3370(t, nestedSrc, fixtureEnv, "2026-01-04 10:07:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "budget")
			if rmErr := os.RemoveAll(nestedSrc); rmErr != nil {
				t.Fatalf("remove nestedSrc: %v", rmErr)
			}
			mustWriteFile3213(t, filepath.Join(ws, "sub1", ".git"), "gitdir: ../shared_gd\n", 0o600)
			mustWriteFile3213(t, filepath.Join(ws, "sub2", ".git"), "gitdir: ../shared_gd\n", 0o600)

			budget := newGitMetadataWalkBudget()
			if !verifyConfinedNestedDotGitEntry(resolvedWS, filepath.Join(resolvedWS, "sub1"), filepath.Join(resolvedWS, "sub1", ".git"), budget) {
				t.Fatal("first nested pointer unexpectedly failed")
			}
			entriesAfterFirst := budget.entriesSeen
			if !verifyConfinedNestedDotGitEntry(resolvedWS, filepath.Join(resolvedWS, "sub2"), filepath.Join(resolvedWS, "sub2", ".git"), budget) {
				t.Fatal("second nested pointer to same gitdir unexpectedly failed")
			}
			if budget.entriesSeen != entriesAfterFirst {
				t.Fatalf("shared visited map did not deduplicate walk: entriesBefore=%d after=%d", entriesAfterFirst, budget.entriesSeen)
			}
			budget.nestedCount = maxGitNestedDotGitCount
			if verifyConfinedNestedDotGitEntry(resolvedWS, filepath.Join(resolvedWS, "sub2"), filepath.Join(resolvedWS, "sub2", ".git"), budget) {
				t.Fatal("exceeding maxGitNestedDotGitCount unexpectedly succeeded")
			}
		})
	})

	t.Run("P2_2_tracked_100644_replaced_by_fifo_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_p2_2_fifo")
		initCleanGitRepo3786(t, ws, fixtureEnv, "tracked file content\n")
		trackedPath := filepath.Join(ws, "README.md")
		if rmErr := os.Remove(trackedPath); rmErr != nil {
			t.Fatalf("remove README.md: %v", rmErr)
		}
		mustMkfifo3307(t, mkfifoBin, trackedPath)

		// Direct unit assertion on verifyTrackedGitIndexEntryOnDisk.
		checkedDirs := make(map[string]uint8)
		record := "100644 " + strings.Repeat("a", 40) + " 0\tREADME.md"
		if ok, _ := verifyTrackedGitIndexEntryOnDisk(ws, record, checkedDirs); ok {
			t.Fatal("verifyTrackedGitIndexEntryOnDisk allowed tracked 100644 replaced by FIFO")
		}

		// End-to-end dual-runner assertion with real git 2.54.0.
		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_p2_2", []string{
			"git diff",
			"git grep tracked",
			"git blame README.md",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("P2_3_worktree_named_with_refs_reftable_traversal_rejected_fast", func(t *testing.T) {
		ws := filepath.Join(outer, "ws_p2_3_rt")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "ws p2_3\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-04 10:10:00 +0000", "init", "-q", "-b", "main", "--ref-format=reftable")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-04 10:10:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-04 10:10:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "seed p2_3")

		wtAdmin := filepath.Join(ws, ".git", "worktrees", "a", "refs", "b")
		mustWriteFile3213(t, filepath.Join(wtAdmin, "HEAD"), "ref: refs/heads/main\n", 0o600)
		mustWriteFile3213(t, filepath.Join(wtAdmin, "reftable", "tables.list"), "../../../../../../../outside_3786.fifo\n", 0o600)

		runners := newPrecheck3307TimedRunners(ws, precheck3786FIFOTimeout)
		assertPrecheck3307RejectedFast(t, runners, "rem_3786_p2_3", []string{
			"git status --short",
			"git log -n 1 --oneline",
		}, precheck3786MaxRejectElapsed)
	})

	t.Run("9_benign_controls_pass_on_both_runners", func(t *testing.T) {
		t.Run("clean_inworkspace_nested_git_repo", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_benign_nested")
			initCleanGitRepo3786(t, ws, fixtureEnv, "parent repo\n")
			initCleanGitRepo3786(t, filepath.Join(ws, "sub"), fixtureEnv, "nested clean repo\n")

			assertPrecheck3240AllPass(t, newPrecheck3213Runners(ws), "rem_3786_benign_nested", []string{
				"git status --short",
				"git status -uall",
				"git ls-files --others",
				"git log -n 1 --oneline",
			})
		})

		t.Run("clean_inworkspace_gitdir_pointer_to_confined_sibling", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_benign_gitdir_ptr")
			initCleanGitRepo3786(t, ws, fixtureEnv, "parent ptr repo\n")
			siblingGD := filepath.Join(ws, "sibling_gd")
			nestedSub := filepath.Join(ws, "sub")
			mustWriteFile3213(t, filepath.Join(nestedSub, "README.md"), "separate git dir\n", 0o600)
			runGitFixtureDated3370(t, nestedSub, fixtureEnv, "2026-01-04 10:15:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", siblingGD)
			runGitFixtureDated3370(t, nestedSub, fixtureEnv, "2026-01-04 10:15:00 +0000", "add", "README.md")
			runGitFixtureDated3370(t, nestedSub, fixtureEnv, "2026-01-04 10:15:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "sep commit")
			mustWriteFile3213(t, filepath.Join(nestedSub, ".git"), "gitdir: ../sibling_gd\n", 0o600)

			assertPrecheck3240AllPass(t, newPrecheck3213Runners(ws), "rem_3786_benign_ptr", []string{
				"git status --short",
				"git status -uall",
				"git ls-files --others",
				"git log -n 1 --oneline",
			})
		})

		t.Run("clean_tracked_submodule", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_benign_submodule")
			initCleanGitRepo3786(t, ws, fixtureEnv, "parent submodule repo\n")
			subOrigin := filepath.Join(outer, "benign_sub_origin")
			initCleanGitRepo3786(t, subOrigin, fixtureEnv, "submodule origin\n")
			runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-04 10:20:00 +0000", "-c", "protocol.file.allow=always", "submodule", "add", "-q", "file://"+subOrigin, "deps/submod")
			runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-04 10:20:00 +0000", "-c", "maintenance.auto=false", "commit", "-qm", "add submodule")

			assertPrecheck3240AllPass(t, newPrecheck3213Runners(ws), "rem_3786_benign_submod", []string{
				"git status --short",
				"git status -uall",
				"git ls-files --others",
				"git log -n 1 --oneline",
			})
		})

		t.Run("clean_inworkspace_worktree", func(t *testing.T) {
			ws := filepath.Join(outer, "ws_benign_worktree")
			initCleanGitRepo3786(t, ws, fixtureEnv, "parent worktree repo\n")
			runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-04 10:25:00 +0000", "worktree", "add", "-q", "-b", "wt-3786", filepath.Join(ws, "wt_child"))

			assertPrecheck3240AllPass(t, newPrecheck3213Runners(ws), "rem_3786_benign_wt", []string{
				"git status --short",
				"git status -uall",
				"git ls-files --others",
				"git log -n 1 --oneline",
			})
		})
	})
}
