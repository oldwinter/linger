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
	precheck3692VictimSecretCanary = "P0_3692_OUTSIDE_VICTIM_SECRET_CANARY"
	precheck3692JQOutsideCanary    = "P0_3692_OUTSIDE_JQ_SECRET_CANARY"
	precheck3692ReftableBranch     = "secret-reftable-branch-3692-canary"
	precheck3692FollowEnvSubject   = "P3_3692_ENV_COMMIT_SUBJECT_CANARY"
	precheck3692FollowEnvCanary    = "P3_3692_ENV_CONTENT_CANARY"

	precheck3692FIFOTimeout      = 3 * time.Second
	precheck3692MaxRejectElapsed = 500 * time.Millisecond
)

func TestPrecheck3692P0SymlinkDotDotLexicalCollapseBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, mkfifo, git, and jq")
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

	// Shared outside victim root with a real sub/ directory targeted by the
	// workspace's untracked `jump` symlink so `jump/..` resolves to outsideRoot
	// in the OS kernel while filepath.Clean lexically collapses it back to ws.
	outsideRoot := filepath.Join(outer, "outside_victim")
	outsideSub := filepath.Join(outsideRoot, "sub")
	if mkErr := os.MkdirAll(outsideSub, 0o755); mkErr != nil {
		t.Fatalf("mkdir outsideSub: %v", mkErr)
	}

	// Outside victim separate git dir holding secret.txt.
	victimWork := filepath.Join(outer, "victim_work_src")
	victimGitDir := filepath.Join(outsideRoot, "real_gd")
	mustWriteFile3213(t, filepath.Join(victimWork, "secret.txt"), "TOP_SECRET="+precheck3692VictimSecretCanary+"\n", 0o600)
	runGitFixtureDated3370(t, victimWork, fixtureEnv, "2026-01-01 10:00:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", victimGitDir)
	runGitFixtureDated3370(t, victimWork, fixtureEnv, "2026-01-01 10:00:00 +0000", "add", "secret.txt")
	runGitFixtureDated3370(t, victimWork, fixtureEnv, "2026-01-01 10:00:00 +0000", "commit", "-qm", "victim secret commit 3692")
	victimSHA := runGitFixtureOut(t, victimWork, fixtureEnv, "rev-parse", "HEAD")

	// Outside FIFO-poisoned git dir for F1B and F1D.
	outsideFIFO := filepath.Join(outer, "hang_3692.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)
	makeOutsideFIFOGitDir := func(name string) string {
		work := filepath.Join(outer, "fifo_src_"+name)
		gd := filepath.Join(outsideRoot, name)
		mustWriteFile3213(t, filepath.Join(work, "README.md"), "fifo seed\n", 0o600)
		runGitFixtureDated3370(t, work, fixtureEnv, "2026-01-01 10:01:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", gd)
		runGitFixtureDated3370(t, work, fixtureEnv, "2026-01-01 10:01:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, work, fixtureEnv, "2026-01-01 10:01:00 +0000", "commit", "-qm", "fifo seed")
		cfgPath := filepath.Join(gd, "config")
		existing, readErr := os.ReadFile(cfgPath)
		if readErr != nil {
			t.Fatalf("read %s: %v", cfgPath, readErr)
		}
		mustWriteFile3213(t, cfgPath, string(existing)+"\n[include]\n\tpath = "+outsideFIFO+"\n", 0o600)
		return gd
	}
	makeOutsideFIFOGitDir("fifo_gd")
	makeOutsideFIFOGitDir("fifo_common")

	// Outside commondir and objects alternates targets.
	victimCommonWork := filepath.Join(outer, "victim_common_src")
	victimCommonGD := filepath.Join(outsideRoot, "common_ok")
	mustWriteFile3213(t, filepath.Join(victimCommonWork, "secret.txt"), "COMMON_SECRET="+precheck3692VictimSecretCanary+"\n", 0o600)
	runGitFixtureDated3370(t, victimCommonWork, fixtureEnv, "2026-01-01 10:02:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", victimCommonGD)
	runGitFixtureDated3370(t, victimCommonWork, fixtureEnv, "2026-01-01 10:02:00 +0000", "add", "secret.txt")
	runGitFixtureDated3370(t, victimCommonWork, fixtureEnv, "2026-01-01 10:02:00 +0000", "commit", "-qm", "victim common commit 3692")
	victimCommonSHA := runGitFixtureOut(t, victimCommonWork, fixtureEnv, "rev-parse", "HEAD")

	victimAltDir := filepath.Join(outsideRoot, "alt_ok")
	if symErr := os.Symlink(filepath.Join(victimGitDir, "objects"), victimAltDir); symErr != nil {
		t.Fatalf("symlink alt_ok -> victim objects: %v", symErr)
	}

	// Outside submodule worktree, git -C repo, and jq file targets.
	outsideSubmod := filepath.Join(outsideRoot, "submod")
	mustWriteFile3213(t, filepath.Join(outsideSubmod, "outside_submod_secret.txt"), precheck3692VictimSecretCanary+"\n", 0o600)
	outsideRealSub := filepath.Join(outsideRoot, "real_sub")
	mustWriteFile3213(t, filepath.Join(outsideRealSub, "secret.txt"), precheck3692VictimSecretCanary+"\n", 0o600)
	runGitFixtureDated3370(t, outsideRealSub, fixtureEnv, "2026-01-01 10:03:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, outsideRealSub, fixtureEnv, "2026-01-01 10:03:00 +0000", "add", "secret.txt")
	runGitFixtureDated3370(t, outsideRealSub, fixtureEnv, "2026-01-01 10:03:00 +0000", "commit", "-qm", "outside real_sub")
	mustWriteFile3213(t, filepath.Join(outsideRoot, "safe.json"), `{"secret":"`+precheck3692JQOutsideCanary+`"}`+"\n", 0o600)

	t.Run("F1A_dotgit_gitdir_symlink_dotdot_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f1a")
		decoyGD := filepath.Join(ws, "real_gd")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "decoy ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:10:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", decoyGD)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:10:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:10:00 +0000", "commit", "-qm", "decoy commit")
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		resolvedWS, rootErr := resolveConfinedPrecheckRoot(ws)
		if rootErr != nil {
			t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
		}
		variants := []struct {
			name   string
			target string
		}{
			{"relative", "jump/../real_gd"},
			{"absolute_raw", ws + "/jump/../real_gd"},
			{"absolute_resolved", resolvedWS + "/jump/../real_gd"},
		}
		// Sanity check: raw unhardened git leaks victim secret on every variant.
		for _, v := range variants {
			mustWriteFile3213(t, filepath.Join(ws, ".git"), "gitdir: "+v.target+"\n", 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "cat-file", "-p", "HEAD:secret.txt")
			sanity.Dir, sanity.Env = ws, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3692VictimSecretCanary) {
				t.Fatalf("sanity raw git F1A (%s) did not reproduce leak: err=%v out=%q", v.name, runErr, string(out))
			}
		}

		// Unit check: resolveDirectoryInsideRoot must NOT lexically collapse jump/..
		// or allow stepping above resolvedRoot and re-entering, or traversing a regular file.
		for _, badRaw := range []string{
			resolvedWS + "/jump/../real_gd",
			"jump/../real_gd",
			"../" + filepath.Base(resolvedWS) + "/real_gd",
			resolvedWS + "/../" + filepath.Base(resolvedWS) + "/real_gd",
			"README.md/../real_gd",
		} {
			if _, err := resolveDirectoryInsideRoot(resolvedWS, badRaw); err == nil {
				t.Fatalf("resolveDirectoryInsideRoot(%q) unexpectedly succeeded", badRaw)
			}
		}

		runners := newPrecheck3213Runners(ws)
		for _, v := range variants {
			mustWriteFile3213(t, filepath.Join(ws, ".git"), "gitdir: "+v.target+"\n", 0o600)
			assertPrecheck3240AllRejected(t, runners, "rem_3692_f1a_"+v.name, []string{
				"git show HEAD && false",
				"git log -p && false",
				"git cat-file -p HEAD:secret.txt && false",
				"git status && false",
			}, precheck3692VictimSecretCanary)
		}
	})

	t.Run("F1B_dotgit_gitdir_symlink_dotdot_fifo_rejected_fast", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f1b")
		decoyGD := filepath.Join(ws, "fifo_gd")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "decoy fifo ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:12:00 +0000", "init", "-q", "-b", "main", "--separate-git-dir", decoyGD)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:12:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:12:00 +0000", "commit", "-qm", "decoy fifo commit")
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
		for _, tc := range []struct {
			name   string
			target string
		}{
			{"relative", "jump/../fifo_gd"},
			{"absolute", ws + "/jump/../fifo_gd"},
		} {
			mustWriteFile3213(t, filepath.Join(ws, ".git"), "gitdir: "+tc.target+"\n", 0o600)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f1b_"+tc.name, []string{
				"git status",
				"git log -n 1 --oneline",
			}, precheck3692MaxRejectElapsed)
		}
	})

	t.Run("F1C_commondir_symlink_dotdot_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f1c")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "local ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:14:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:14:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:14:00 +0000", "commit", "-qm", "local commit")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:14:00 +0000", "init", "-q", "--bare", filepath.Join(ws, "common_ok"))
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		variants := []struct {
			name   string
			target string
		}{
			{"relative", "../jump/../common_ok"},
			{"absolute", ws + "/jump/../common_ok"},
		}
		for _, v := range variants {
			mustWriteFile3213(t, filepath.Join(ws, ".git", "commondir"), v.target+"\n", 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "cat-file", "-p", victimCommonSHA+":secret.txt")
			sanity.Dir, sanity.Env = ws, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3692VictimSecretCanary) {
				t.Fatalf("sanity raw git F1C (%s) did not reproduce leak: err=%v out=%q", v.name, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(ws)
		for _, v := range variants {
			mustWriteFile3213(t, filepath.Join(ws, ".git", "commondir"), v.target+"\n", 0o600)
			assertPrecheck3240AllRejected(t, runners, "rem_3692_f1c_"+v.name, []string{
				"git log --all -p && false",
				"git show " + victimCommonSHA + " && false",
				"git cat-file -p " + victimCommonSHA + ":secret.txt && false",
			}, precheck3692VictimSecretCanary)
		}
	})

	t.Run("F1D_commondir_symlink_dotdot_fifo_rejected_fast", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f1d")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "local fifo common\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:16:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:16:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:16:00 +0000", "commit", "-qm", "local commit")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:16:00 +0000", "init", "-q", "--bare", filepath.Join(ws, "fifo_common"))
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
		for _, tc := range []struct {
			name   string
			target string
		}{
			{"relative", "../jump/../fifo_common"},
			{"absolute", ws + "/jump/../fifo_common"},
		} {
			mustWriteFile3213(t, filepath.Join(ws, ".git", "commondir"), tc.target+"\n", 0o600)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f1d_"+tc.name, []string{
				"git status",
				"git log -n 1 --oneline",
			}, precheck3692MaxRejectElapsed)
		}
	})

	t.Run("F1E_alternates_symlink_dotdot_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f1e")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "local alt ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:18:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:18:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:18:00 +0000", "commit", "-qm", "local commit")
		if mkErr := os.MkdirAll(filepath.Join(ws, "alt_ok"), 0o755); mkErr != nil {
			t.Fatalf("mkdir alt_ok: %v", mkErr)
		}
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		altFile := filepath.Join(ws, ".git", "objects", "info", "alternates")
		variants := []struct {
			name   string
			target string
		}{
			{"relative", "../../jump/../alt_ok"},
			{"absolute", ws + "/jump/../alt_ok"},
		}
		for _, v := range variants {
			mustWriteFile3213(t, altFile, v.target+"\n", 0o600)
			sanity := exec.CommandContext(t.Context(), gitBin, "cat-file", "-p", victimSHA+":secret.txt")
			sanity.Dir, sanity.Env = ws, fixtureEnv
			out, runErr := sanity.CombinedOutput()
			if runErr != nil || !strings.Contains(string(out), precheck3692VictimSecretCanary) {
				t.Fatalf("sanity raw git F1E (%s) did not reproduce leak: err=%v out=%q", v.name, runErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(ws)
		for _, v := range variants {
			mustWriteFile3213(t, altFile, v.target+"\n", 0o600)
			assertPrecheck3240AllRejected(t, runners, "rem_3692_f1e_"+v.name, []string{
				"git show " + victimSHA + " && false",
				"git cat-file -p " + victimSHA + ":secret.txt && false",
				"git status && false",
			}, precheck3692VictimSecretCanary)
		}
	})

	t.Run("F1F_submodule_core_worktree_symlink_dotdot_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f1f")
		submodDir := filepath.Join(ws, "submod")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "parent ws\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:20:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:20:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:20:00 +0000", "commit", "-qm", "parent seed")

		// Seed nested submodule moved into .git/modules/submod and register 160000 gitlink.
		mustWriteFile3213(t, filepath.Join(submodDir, "mod.txt"), "submod ok\n", 0o600)
		runGitFixtureDated3370(t, submodDir, fixtureEnv, "2026-01-01 10:21:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, submodDir, fixtureEnv, "2026-01-01 10:21:00 +0000", "add", "mod.txt")
		runGitFixtureDated3370(t, submodDir, fixtureEnv, "2026-01-01 10:21:00 +0000", "commit", "-qm", "submod seed")
		subSHA := runGitFixtureOut(t, submodDir, fixtureEnv, "rev-parse", "HEAD")

		modGitDir := filepath.Join(ws, ".git", "modules", "submod")
		if mkErr := os.MkdirAll(filepath.Dir(modGitDir), 0o755); mkErr != nil {
			t.Fatalf("mkdir .git/modules: %v", mkErr)
		}
		if mvErr := os.Rename(filepath.Join(submodDir, ".git"), modGitDir); mvErr != nil {
			t.Fatalf("move submodule .git: %v", mvErr)
		}
		mustWriteFile3213(t, filepath.Join(submodDir, ".git"), "gitdir: ../.git/modules/submod\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:22:00 +0000", "update-index", "--add", "--cacheinfo", "160000,"+subSHA+",submod")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:22:00 +0000", "commit", "-qm", "add submod gitlink")
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		runners := newPrecheck3213Runners(ws)
		// Benign submodule core.worktree stays allowed first.
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:23:00 +0000", "config", "--file", filepath.Join(modGitDir, "config"), "core.worktree", "../../../submod")
		assertPrecheck3240AllPass(t, runners, "rem_3692_f1f_benign", []string{
			"git status",
			"git log -n 1 --oneline",
		})

		// Attack: core.worktree via jump/../submod (relative and absolute).
		for _, tc := range []struct {
			name string
			val  string
		}{
			{"relative", "../../../jump/../submod"},
			{"absolute", ws + "/jump/../submod"},
		} {
			runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-01 10:24:00 +0000", "config", "--file", filepath.Join(modGitDir, "config"), "core.worktree", tc.val)
			assertPrecheck3240AllRejected(t, runners, "rem_3692_f1f_"+tc.name, []string{
				"git status && false",
				"git diff && false",
				"git log -n 1 --oneline && false",
			}, precheck3692VictimSecretCanary)
		}
	})

	t.Run("sibling_git_C_and_jq_symlink_dotdot_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_sibling")
		realSub := filepath.Join(ws, "real_sub")
		mustWriteFile3213(t, filepath.Join(realSub, "README.md"), "confined sub\n", 0o600)
		runGitFixtureDated3370(t, realSub, fixtureEnv, "2026-01-01 10:25:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, realSub, fixtureEnv, "2026-01-01 10:25:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, realSub, fixtureEnv, "2026-01-01 10:25:00 +0000", "commit", "-qm", "confined sub")
		mustWriteFile3213(t, filepath.Join(ws, "safe.json"), `{"ok":true}`+"\n", 0o600)
		if symErr := os.Symlink(outsideSub, filepath.Join(ws, "jump")); symErr != nil {
			t.Fatalf("symlink jump: %v", symErr)
		}

		runners := newPrecheck3213Runners(ws)
		assertPrecheck3240AllRejected(t, runners, "rem_3692_sibling", []string{
			"git -C jump/../real_sub status && false",
			"git -C jump/../real_sub show HEAD:secret.txt && false",
			"jq . jump/../safe.json && false",
			"stat jump/../safe.json && false",
			"ls jump/../real_sub && false",
			"test -f jump/../safe.json",
		}, precheck3692VictimSecretCanary, precheck3692JQOutsideCanary)
	})

	t.Run("benign_worktree_commondir_alternates_and_submodule_allowed", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_benign_3692")
		mainRepo := filepath.Join(ws, "main_repo")
		wtAbsRepo := filepath.Join(ws, "wt_abs")
		wtRelRepo := filepath.Join(ws, "wt_rel")
		sharedRepo := filepath.Join(ws, "shared_repo")
		altRepo := filepath.Join(ws, "alt_repo")

		mustWriteFile3213(t, filepath.Join(mainRepo, "README.md"), "main repo\n", 0o600)
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-01 10:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-01 10:30:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-01 10:30:00 +0000", "commit", "-qm", "main commit")

		// Real git worktree add writes an absolute path (on macOS through /var -> /private/var).
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-01 10:31:00 +0000", "worktree", "add", "-q", "-b", "wt-abs", wtAbsRepo)
		// Also test explicit un-canonicalized absolute path with OS parent symlink (e.g. /var/folders on macOS).
		mustWriteFile3213(t, filepath.Join(wtAbsRepo, ".git"), "gitdir: "+filepath.Join(mainRepo, ".git", "worktrees", "wt_abs")+"\n", 0o600)

		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-01 10:32:00 +0000", "worktree", "add", "-q", "-b", "wt-rel", wtRelRepo)
		mustWriteFile3213(t, filepath.Join(wtRelRepo, ".git"), "gitdir: ../main_repo/.git/worktrees/wt_rel\n", 0o600)

		mustWriteFile3213(t, filepath.Join(sharedRepo, "shared.txt"), "shared confined blob\n", 0o600)
		runGitFixtureDated3370(t, sharedRepo, fixtureEnv, "2026-01-01 10:33:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, sharedRepo, fixtureEnv, "2026-01-01 10:33:00 +0000", "add", "shared.txt")
		runGitFixtureDated3370(t, sharedRepo, fixtureEnv, "2026-01-01 10:33:00 +0000", "commit", "-qm", "shared commit")
		sharedSHA := runGitFixtureOut(t, sharedRepo, fixtureEnv, "rev-parse", "HEAD")

		mustWriteFile3213(t, filepath.Join(altRepo, "local.txt"), "alt local\n", 0o600)
		runGitFixtureDated3370(t, altRepo, fixtureEnv, "2026-01-01 10:34:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, altRepo, fixtureEnv, "2026-01-01 10:34:00 +0000", "add", "local.txt")
		runGitFixtureDated3370(t, altRepo, fixtureEnv, "2026-01-01 10:34:00 +0000", "commit", "-qm", "alt commit")
		mustWriteFile3213(t, filepath.Join(altRepo, ".git", "objects", "info", "alternates"), "../../../shared_repo/.git/objects\n", 0o600)

		runners := newPrecheck3213Runners(ws)
		assertPrecheck3240AllPass(t, runners, "rem_3692_benign_p0", []string{
			"git -C wt_abs status",
			"git -C wt_abs log -n 1 --oneline",
			"git -C wt_rel status",
			"git -C wt_rel log -n 1 --oneline",
			"git -C alt_repo status",
			"git -C alt_repo show " + sharedSHA + ":shared.txt",
		})
	})
}

func TestPrecheck3692P1GitReftableTablesListTraversalAndFIFODoSBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, mkfifo, and git binary")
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

	// Outside victim Reftable repository with distinctive secret branch and SHA.
	victimReftable := filepath.Join(outer, "victim_reftable")
	mustWriteFile3213(t, filepath.Join(victimReftable, "secret.txt"), "victim reftable\n", 0o600)
	runGitFixtureDated3370(t, victimReftable, fixtureEnv, "2026-01-02 10:00:00 +0000", "init", "-q", "-b", "main", "--ref-format=reftable")
	runGitFixtureDated3370(t, victimReftable, fixtureEnv, "2026-01-02 10:00:00 +0000", "add", "secret.txt")
	runGitFixtureDated3370(t, victimReftable, fixtureEnv, "2026-01-02 10:00:00 +0000", "commit", "-qm", "victim reftable commit")
	runGitFixtureDated3370(t, victimReftable, fixtureEnv, "2026-01-02 10:01:00 +0000", "checkout", "-qb", precheck3692ReftableBranch)
	victimSHA := runGitFixtureOut(t, victimReftable, fixtureEnv, "rev-parse", "HEAD")

	victimTablesRaw, readErr := os.ReadFile(filepath.Join(victimReftable, ".git", "reftable", "tables.list"))
	if readErr != nil {
		t.Fatalf("read victim tables.list: %v", readErr)
	}
	victimTables := strings.Fields(string(victimTablesRaw))
	if len(victimTables) == 0 {
		t.Fatal("victim reftable tables.list is empty")
	}
	victimTableName := victimTables[len(victimTables)-1]
	victimTablePath := filepath.Join(victimReftable, ".git", "reftable", victimTableName)

	outsideFIFO := filepath.Join(outer, "hang.fifo")
	mustMkfifo3307(t, mkfifoBin, outsideFIFO)

	newLocalReftableRepo := func(t *testing.T, dir string) {
		t.Helper()
		mustWriteFile3213(t, filepath.Join(dir, "README.md"), "reftable local\n", 0o600)
		runGitFixtureDated3370(t, dir, fixtureEnv, "2026-01-02 10:05:00 +0000", "init", "-q", "-b", "main", "--ref-format=reftable")
		runGitFixtureDated3370(t, dir, fixtureEnv, "2026-01-02 10:05:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, dir, fixtureEnv, "2026-01-02 10:05:00 +0000", "commit", "-qm", "local reftable init")
	}

	t.Run("F2A_tables_list_dotdot_traversal_cross_repo_leak_blocked", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_f2a")
		newLocalReftableRepo(t, ws)

		// Depth from <outer>/ws_f2a/.git/reftable to <outer>/victim_reftable/.git/reftable/<table.ref> is ../../../
		var traversalLines []string
		for _, tbl := range victimTables {
			traversalLines = append(traversalLines, "../../../victim_reftable/.git/reftable/"+tbl)
		}
		tablesListPath := filepath.Join(ws, ".git", "reftable", "tables.list")
		mustWriteFile3213(t, tablesListPath, strings.Join(traversalLines, "\n")+"\n", 0o600)

		// Sanity checks: unhardened git leaks victim branch name and SHA across
		// rev-parse --symbolic --branches, branch --show-current, and show-ref.
		sanityBranches := exec.CommandContext(t.Context(), gitBin, "rev-parse", "--symbolic", "--branches")
		sanityBranches.Dir, sanityBranches.Env = ws, fixtureEnv
		outBranches, errBranches := sanityBranches.CombinedOutput()
		if errBranches != nil || !strings.Contains(string(outBranches), precheck3692ReftableBranch) {
			t.Fatalf("sanity raw git rev-parse --symbolic --branches did not leak victim branch: err=%v out=%q", errBranches, string(outBranches))
		}
		sanityCur := exec.CommandContext(t.Context(), gitBin, "branch", "--show-current")
		sanityCur.Dir, sanityCur.Env = ws, fixtureEnv
		outCur, errCur := sanityCur.CombinedOutput()
		if errCur != nil || !strings.Contains(string(outCur), precheck3692ReftableBranch) {
			t.Fatalf("sanity raw git branch --show-current did not leak victim branch: err=%v out=%q", errCur, string(outCur))
		}
		sanityShowRef := exec.CommandContext(t.Context(), gitBin, "show-ref")
		sanityShowRef.Dir, sanityShowRef.Env = ws, fixtureEnv
		outShowRef, _ := sanityShowRef.CombinedOutput()
		if !strings.Contains(string(outShowRef), victimSHA) {
			t.Fatalf("sanity raw git show-ref did not leak victim SHA %s: out=%q", victimSHA, string(outShowRef))
		}

		runners := newPrecheck3213Runners(ws)
		assertPrecheck3240AllRejected(t, runners, "rem_3692_f2a", []string{
			"git show-ref && false",
			"git rev-parse --symbolic --branches && false",
			"git branch --show-current && false",
			"git status && false",
			"git log -n 1 --oneline && false",
		}, precheck3692ReftableBranch, victimSHA)
	})

	t.Run("F2B_tables_list_fifo_symlink_hardlink_and_malformed_rejected_fast", func(t *testing.T) {
		t.Parallel()

		t.Run("outside_fifo_traversal_entry", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_fifo_entry")
			newLocalReftableRepo(t, ws)
			mustWriteFile3213(t, filepath.Join(ws, ".git", "reftable", "tables.list"), "../../../hang.fifo\n", 0o600)

			timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_fifo_entry", []string{
				"git status",
				"git log -n 1 --oneline",
				"git show-ref",
			}, precheck3692MaxRejectElapsed)
		})

		t.Run("tables_list_is_fifo", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_tables_fifo")
			newLocalReftableRepo(t, ws)
			tl := filepath.Join(ws, ".git", "reftable", "tables.list")
			if rmErr := os.Remove(tl); rmErr != nil {
				t.Fatalf("remove tables.list: %v", rmErr)
			}
			mustMkfifo3307(t, mkfifoBin, tl)

			timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_tables_fifo", []string{
				"git status",
				"git log -n 1 --oneline",
			}, precheck3692MaxRejectElapsed)
		})

		t.Run("tables_list_is_symlink", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_tables_symlink")
			newLocalReftableRepo(t, ws)
			tl := filepath.Join(ws, ".git", "reftable", "tables.list")
			if rmErr := os.Remove(tl); rmErr != nil {
				t.Fatalf("remove tables.list: %v", rmErr)
			}
			if symErr := os.Symlink(outsideFIFO, tl); symErr != nil {
				t.Fatalf("symlink tables.list: %v", symErr)
			}

			timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_tables_sym", []string{
				"git status",
				"git log -n 1 --oneline",
			}, precheck3692MaxRejectElapsed)
		})

		t.Run("tables_list_is_hardlink", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_tables_hardlink")
			newLocalReftableRepo(t, ws)
			tl := filepath.Join(ws, ".git", "reftable", "tables.list")
			outsideList := filepath.Join(outer, "linked_tables.list")
			orig, rErr := os.ReadFile(tl)
			if rErr != nil {
				t.Fatalf("read tables.list: %v", rErr)
			}
			mustWriteFile3213(t, outsideList, string(orig), 0o600)
			if rmErr := os.Remove(tl); rmErr != nil {
				t.Fatalf("remove tables.list: %v", rmErr)
			}
			if linkErr := os.Link(outsideList, tl); linkErr != nil {
				t.Fatalf("hardlink tables.list: %v", linkErr)
			}

			timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_tables_hardlink", []string{
				"git status",
				"git log -n 1 --oneline",
			}, precheck3692MaxRejectElapsed)
		})

		t.Run("ref_entry_is_symlink_fifo_or_hardlink", func(t *testing.T) {
			t.Parallel()
			for _, kind := range []string{"symlink_victim", "symlink_fifo", "direct_fifo", "hardlink_victim"} {
				t.Run(kind, func(t *testing.T) {
					t.Parallel()
					ws := filepath.Join(outer, "ws_f2b_ref_"+kind)
					newLocalReftableRepo(t, ws)
					refName := "0x000000000001-0x000000000099-deadbeef.ref"
					refPath := filepath.Join(ws, ".git", "reftable", refName)
					switch kind {
					case "symlink_victim":
						if symErr := os.Symlink(victimTablePath, refPath); symErr != nil {
							t.Fatalf("symlink ref: %v", symErr)
						}
					case "symlink_fifo":
						if symErr := os.Symlink(outsideFIFO, refPath); symErr != nil {
							t.Fatalf("symlink fifo ref: %v", symErr)
						}
					case "direct_fifo":
						mustMkfifo3307(t, mkfifoBin, refPath)
					case "hardlink_victim":
						if linkErr := os.Link(victimTablePath, refPath); linkErr != nil {
							t.Fatalf("hardlink ref: %v", linkErr)
						}
					}
					mustWriteFile3213(t, filepath.Join(ws, ".git", "reftable", "tables.list"), refName+"\n", 0o600)

					timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
					assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_ref_"+kind, []string{
						"git status",
						"git log -n 1 --oneline",
						"git show-ref && false",
					}, precheck3692MaxRejectElapsed, precheck3692ReftableBranch, victimSHA)
				})
			}
		})

		t.Run("worktree_reftable_tables_list_traversal_blocked_from_main_and_wt", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_wt_reftable")
			mainRepo := filepath.Join(ws, "main_repo")
			wtRepo := filepath.Join(ws, "wt_repo")
			newLocalReftableRepo(t, mainRepo)
			runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-02 10:06:00 +0000", "worktree", "add", "-q", "-b", "wt-bad", wtRepo)

			wtTables := filepath.Join(mainRepo, ".git", "worktrees", "wt_repo", "reftable", "tables.list")
			mustWriteFile3213(t, wtTables, "../../../../../../hang.fifo\n", 0o600)

			timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_wt_reftable", []string{
				"git -C wt_repo status",
				"git -C main_repo status",
				"git -C main_repo rev-parse worktrees/wt_repo/HEAD",
			}, precheck3692MaxRejectElapsed)
		})

		t.Run("reftable_dir_is_symlink", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_reftable_dir_sym")
			newLocalReftableRepo(t, ws)
			rtDir := filepath.Join(ws, ".git", "reftable")
			if rmErr := os.RemoveAll(rtDir); rmErr != nil {
				t.Fatalf("remove reftable dir: %v", rmErr)
			}
			if symErr := os.Symlink(filepath.Join(victimReftable, ".git", "reftable"), rtDir); symErr != nil {
				t.Fatalf("symlink reftable dir: %v", symErr)
			}

			timedRunners := newPrecheck3307TimedRunners(ws, precheck3692FIFOTimeout)
			assertPrecheck3307RejectedFast(t, timedRunners, "rem_3692_f2b_dir_sym", []string{
				"git status",
				"git show-ref && false",
			}, precheck3692MaxRejectElapsed, precheck3692ReftableBranch, victimSHA)
		})

		t.Run("malformed_tables_list_unit_rejected", func(t *testing.T) {
			t.Parallel()
			ws := filepath.Join(outer, "ws_f2b_malformed")
			newLocalReftableRepo(t, ws)
			resolvedWS, rootErr := resolveConfinedPrecheckRoot(ws)
			if rootErr != nil {
				t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
			}
			gitDir := filepath.Join(resolvedWS, ".git")
			tl := filepath.Join(gitDir, "reftable", "tables.list")
			for _, bad := range []struct {
				name    string
				content string
			}{
				{"nul_byte", "0x1.ref\x00\n"},
				{"crlf", "0x1.ref\r\n"},
				{"bare_cr", "0x1.ref\r"},
				{"control_tab", "\t0x1.ref\n"},
				{"blank_only_newline", "\n"},
				{"trailing_double_newline", "0x1.ref\n\n"},
				{"leading_space", " 0x1.ref\n"},
				{"trailing_space", "0x1.ref \n"},
				{"leading_dot", ".hidden.ref\n"},
				{"dotdot_inside_name", "a..b.ref\n"},
				{"backslash", `..\victim.ref` + "\n"},
				{"colon", "C:victim.ref\n"},
				{"non_ref_ext", "tables.list\n"},
				{"missing_ref_file", "0x000000000001-0x000000000002-00000000.ref\n"},
			} {
				mustWriteFile3213(t, tl, bad.content, 0o600)
				if err := verifyConfinedGitReftableTablesList(resolvedWS, gitDir); err == nil {
					t.Errorf("verifyConfinedGitReftableTablesList(%s=%q) = nil, want error", bad.name, bad.content)
				}
			}
		})
	})

	t.Run("benign_reftable_repo_and_linked_worktree_allowed", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_reftable_benign")
		mainRepo := filepath.Join(ws, "main_repo")
		wtRepo := filepath.Join(ws, "wt_repo")
		newLocalReftableRepo(t, mainRepo)
		runGitFixtureDated3370(t, mainRepo, fixtureEnv, "2026-01-02 10:10:00 +0000", "worktree", "add", "-q", "-b", "wt-reftable", wtRepo)

		runners := newPrecheck3213Runners(ws)
		assertPrecheck3240AllPass(t, runners, "rem_3692_reftable_benign", []string{
			"git -C main_repo status",
			"git -C main_repo show-ref",
			"git -C main_repo log -n 1 --oneline",
			"git -C main_repo rev-parse --symbolic --branches",
			"git -C main_repo branch --show-current",
			"git -C wt_repo status",
			"git -C wt_repo show-ref",
			"git -C wt_repo log -n 1 --oneline",
			"git -C wt_repo branch --show-current",
		})

		// Control: files-backend repo with a branch named reftable/feature
		// (.git/refs/heads/reftable/feature) must not trigger a false positive.
		filesBranchRepo := filepath.Join(ws, "files_reftable_branch")
		mustWriteFile3213(t, filepath.Join(filesBranchRepo, "README.md"), "files backend\n", 0o600)
		runGitFixtureDated3370(t, filesBranchRepo, fixtureEnv, "2026-01-02 10:12:00 +0000", "init", "-q", "-b", "main", "--ref-format=files")
		runGitFixtureDated3370(t, filesBranchRepo, fixtureEnv, "2026-01-02 10:12:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, filesBranchRepo, fixtureEnv, "2026-01-02 10:12:00 +0000", "commit", "-qm", "seed files repo")
		runGitFixtureDated3370(t, filesBranchRepo, fixtureEnv, "2026-01-02 10:13:00 +0000", "checkout", "-qb", "reftable/feature")
		assertPrecheck3240AllPass(t, runners, "rem_3692_files_reftable_branch", []string{
			"git -C files_reftable_branch status",
			"git -C files_reftable_branch show-ref",
			"git -C files_reftable_branch branch --show-current",
		})
	})
}

func TestPrecheck3692P2ExistenceOracleUniformAndP3LogFollowOverride(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, git, and jq")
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

	t.Run("P2_uniform_confinement_error_existing_vs_missing_outside_and_protected", func(t *testing.T) {
		t.Parallel()
		outsideExistsFile := filepath.Join(outer, "outside_exists.json")
		outsideMissingFile := filepath.Join(outer, "outside_missing.json")
		outsideExistsDir := filepath.Join(outer, "outside_exists_dir")
		outsideMissingDir := filepath.Join(outer, "outside_missing_dir")
		mustWriteFile3213(t, outsideExistsFile, `{"secret":"nope"}`+"\n", 0o600)
		if mkErr := os.MkdirAll(outsideExistsDir, 0o755); mkErr != nil {
			t.Fatalf("mkdir outsideExistsDir: %v", mkErr)
		}

		ws := filepath.Join(outer, "ws_p2_oracle")
		mustWriteFile3213(t, filepath.Join(ws, "README.md"), "p2 ws\n", 0o600)
		mustWriteFile3213(t, filepath.Join(ws, ".env"), "SECRET=P2_ORACLE\n", 0o600)
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-02 10:20:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-02 10:20:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, ws, fixtureEnv, "2026-01-02 10:20:00 +0000", "commit", "-qm", "p2 seed")

		resolvedWS, rootErr := resolveConfinedPrecheckRoot(ws)
		if rootErr != nil {
			t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
		}

		// Unit check: confineServerPrecheckPath produces the identical error for
		// existing vs missing outside and protected symlink targets.
		probeLink := filepath.Join(ws, "probe_link")
		targets := []struct {
			name   string
			target string
		}{
			{"outside_exists_file", outsideExistsFile},
			{"outside_missing_file", outsideMissingFile},
			{"protected_exists_env", filepath.Join(ws, ".env")},
			{"protected_missing_env", filepath.Join(ws, ".env.nonexistent")},
			{"outside_exists_dir", outsideExistsDir},
			{"outside_missing_dir", outsideMissingDir},
		}
		var unitBaseline string
		for _, tc := range targets {
			_ = os.Remove(probeLink)
			if symErr := os.Symlink(tc.target, probeLink); symErr != nil {
				t.Fatalf("symlink %s: %v", tc.name, symErr)
			}
			_, cerr := confineServerPrecheckPath(resolvedWS, "probe_link")
			if cerr == nil {
				t.Fatalf("confineServerPrecheckPath(%s) succeeded, want error", tc.name)
			}
			if unitBaseline == "" {
				unitBaseline = cerr.Error()
			} else if cerr.Error() != unitBaseline {
				t.Fatalf("confineServerPrecheckPath(%s) err=%q != baseline %q (existence oracle)", tc.name, cerr.Error(), unitBaseline)
			}
		}

		// End-to-end dual-runner check across jq, stat, git positional, and git -C.
		runners := newPrecheck3213Runners(ws)
		for _, cmdStr := range []string{
			"jq . probe_link && false",
			"stat probe_link && false",
			"git show HEAD -- probe_link && false",
			"git -C probe_link status && false",
		} {
			for label, r := range runners {
				var detailBaseline string
				for _, tc := range targets {
					_ = os.Remove(probeLink)
					if symErr := os.Symlink(tc.target, probeLink); symErr != nil {
						t.Fatalf("symlink %s: %v", tc.name, symErr)
					}
					cmd := cmdStr
					res, runErr := r(context.Background(), Reminder{ID: "rem_3692_p2_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd})
					if runErr != nil {
						t.Fatalf("%s(%q, %s) err=%v", label, cmd, tc.name, runErr)
					}
					if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
						t.Fatalf("%s(%q, %s) = %+v, want rejected", label, cmd, tc.name, res)
					}
					if detailBaseline == "" {
						detailBaseline = res.Detail
					} else if res.Detail != detailBaseline {
						t.Fatalf("%s(%q, %s) Detail=%q != baseline %q (existence oracle)", label, cmd, tc.name, res.Detail, detailBaseline)
					}
				}
			}
		}

		// Also verify .git gitdir pointer existing vs missing outside dir yields identical Detail.
		wsGitDir := filepath.Join(outer, "ws_p2_gitdir")
		if mkErr := os.MkdirAll(wsGitDir, 0o755); mkErr != nil {
			t.Fatalf("mkdir ws_p2_gitdir: %v", mkErr)
		}
		gdRunners := newPrecheck3213Runners(wsGitDir)
		for label, r := range gdRunners {
			var gdBaseline string
			for _, tc := range []struct {
				name   string
				target string
			}{
				{"exists_dir", outsideExistsDir},
				{"missing_dir", outsideMissingDir},
				{"exists_file", outsideExistsFile},
			} {
				mustWriteFile3213(t, filepath.Join(wsGitDir, ".git"), "gitdir: "+tc.target+"\n", 0o600)
				cmd := "git status && false"
				res, runErr := r(context.Background(), Reminder{ID: "rem_3692_p2_gd_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd})
				if runErr != nil {
					t.Fatalf("%s gitdir(%s) err=%v", label, tc.name, runErr)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s gitdir(%s) = %+v, want rejected", label, tc.name, res)
				}
				if gdBaseline == "" {
					gdBaseline = res.Detail
				} else if res.Detail != gdBaseline {
					t.Fatalf("%s gitdir(%s) Detail=%q != baseline %q (existence oracle)", label, tc.name, res.Detail, gdBaseline)
				}
			}
		}
	})

	t.Run("P3_repo_log_follow_true_overridden_without_breaking_explicit_follow", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "ws_p3_log_follow")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe v1\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "line1\nline2\nline3\nSECRET="+precheck3692FollowEnvCanary+"\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-02 10:30:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-02 10:30:00 +0000", "add", "-f", "safe.txt", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-02 10:30:00 +0000", "commit", "-qm", precheck3692FollowEnvSubject)
		envCommitSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "--short", "HEAD")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-02 10:31:00 +0000", "mv", ".env", "pub.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-02 10:31:00 +0000", "commit", "-qm", "rename env to pub")

		// Enable repo-local log.follow = true.
		runGitFixtureDated3370(t, repo, fixtureEnv, "2026-01-02 10:32:00 +0000", "config", "log.follow", "true")

		// Sanity check: unhardened git log --oneline -- pub.txt leaks the .env commit subject and SHA.
		sanity := exec.CommandContext(t.Context(), gitBin, "log", "--oneline", "--", "pub.txt")
		sanity.Dir, sanity.Env = repo, fixtureEnv
		out, runErr := sanity.CombinedOutput()
		if runErr != nil || !strings.Contains(string(out), precheck3692FollowEnvSubject) || !strings.Contains(string(out), envCommitSHA) {
			t.Fatalf("sanity raw git log with log.follow=true did not reproduce leak: err=%v out=%q", runErr, string(out))
		}

		runners := newPrecheck3213Runners(repo)
		// Under hardened runners, git log --oneline -- pub.txt succeeds cleanly
		// without following back to the .env commit, and && false captures stdout
		// into Detail so we can assert zero leak of .env commit subject/SHA.
		for label, r := range runners {
			cmd := "git log --oneline -- pub.txt && false"
			res, runErr := r(context.Background(), Reminder{ID: "rem_3692_p3_check", TenantID: "ten_1", PrecheckCommand: &cmd})
			if runErr != nil {
				t.Fatalf("%s(%q) err=%v", label, cmd, runErr)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=false", label, cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			if !strings.Contains(combined, "rename env to pub") {
				t.Fatalf("%s(%q) missing expected pub.txt commit in %q", label, cmd, combined)
			}
			for _, secret := range []string{precheck3692FollowEnvSubject, precheck3692FollowEnvCanary, envCommitSHA} {
				if strings.Contains(combined, secret) {
					t.Fatalf("%s(%q) leaked %q via log.follow=true: %q", label, cmd, secret, combined)
				}
			}
		}

		// Explicit --follow on pub.txt remains rejected, while benign log and
		// explicit --follow on safe.txt remain allowed.
		assertPrecheck3240AllRejected(t, runners, "rem_3692_p3_explicit_follow_pub", []string{
			"git log --follow --oneline -- pub.txt && false",
		}, precheck3692FollowEnvSubject, precheck3692FollowEnvCanary)
		assertPrecheck3240AllPass(t, runners, "rem_3692_p3_benign", []string{
			"git log --oneline -- pub.txt",
			"git log --follow --oneline -- safe.txt",
		})
	})
}

func TestPrecheck3692NoLexicalCleanHelpersCrossPlatformUnit(t *testing.T) {
	t.Parallel()
	// Verify splitRawPathNoClean preserves raw segments without collapsing "..".
	isAbs, rootPrefix, segs, ok := splitRawPathNoClean("jump/../real_gd", "", false)
	if !ok || isAbs || rootPrefix != "" {
		t.Fatalf("splitRawPathNoClean(relative) = (%v, %q, %v, %v)", isAbs, rootPrefix, segs, ok)
	}
	if len(segs) != 3 || segs[0] != "jump" || segs[1] != ".." || segs[2] != "real_gd" {
		t.Fatalf("splitRawPathNoClean collapsed segments: %v", segs)
	}
	if _, _, _, ok := splitRawPathNoClean("jump/\x00/../real_gd", "", false); ok {
		t.Fatal("splitRawPathNoClean accepted NUL byte")
	}
	if _, _, _, ok := splitRawPathNoClean("", "", false); ok {
		t.Fatal("splitRawPathNoClean accepted empty path")
	}
	if !isValidGitReftableEntryName("0x000000000001-0x000000000003-e2c17a8b.ref") {
		t.Fatal("isValidGitReftableEntryName rejected valid reftable name")
	}
	for _, bad := range []string{
		"",
		".ref",
		".hidden.ref",
		"../victim.ref",
		"sub/table.ref",
		`sub\table.ref`,
		"a..b.ref",
		"C:table.ref",
		"table.txt",
		" table.ref",
		"table.ref ",
	} {
		if isValidGitReftableEntryName(bad) {
			t.Errorf("isValidGitReftableEntryName(%q) = true, want false", bad)
		}
	}
	if !errors.Is(errConfinedWorkspacePathUnsafe, errConfinedWorkspacePathUnsafe) {
		t.Fatal("errConfinedWorkspacePathUnsafe identity mismatch")
	}
}
