package reminder

import (
	"bytes"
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

func runGitFixtureCmdWithEnv(t *testing.T, dir string, baseEnv, extraEnv []string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "git", args...)
	cmd.Dir = dir
	cmd.Env = append(slices.Clone(baseEnv), extraEnv...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func runGitFixtureStdin(t *testing.T, dir string, env []string, stdin string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "git", args...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v (stdin) in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func assertPrecheck3240AllPass(t *testing.T, runners map[string]PrecheckRunner, id string, cmds []string) {
	t.Helper()
	for _, raw := range cmds {
		cmd := raw
		rem := Reminder{ID: id, TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, err := r(context.Background(), rem)
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("%s(%q) = %+v err=%v, want Passed=true", label, cmd, res, err)
			}
		}
	}
}

func assertPrecheck3240AllRejected(t *testing.T, runners map[string]PrecheckRunner, id string, cmds []string, canaries ...string) {
	t.Helper()
	for _, raw := range cmds {
		cmd := raw
		rem := Reminder{ID: id, TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, err := r(context.Background(), rem)
			assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, canaries...)
		}
	}
}

func TestPrecheck3240R1IndexedObjectsAndObjectsFlagsBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		envCanary     = "CLEAN_IDXOBJ_ENV_SECRET_3240"
		teamhubCanary = "CLEAN_IDXOBJ_TEAMHUB_SECRET_3240"
		agentCanary   = "CLEAN_IDXOBJ_AGENT_SECRET_3240"
		stagedCanary  = "STAGED_UNCOMMITTED_ENV_SECRET_3240"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello world\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".teamhub", "secret.json"), `{"k":"`+teamhubCanary+`"}`+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "agent", "mem.txt"), "M="+agentCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".gitignore"), "ignored.tmp\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", ".env", ".teamhub/secret.json", "agent/mem.txt", ".gitignore")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed tracked protected files")

	// Also stage an uncommitted .env.staged file and create an ignored file for positive checks.
	mustWriteFile3213(t, filepath.Join(repo, ".env.staged"), "SECRET="+stagedCanary+"\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.staged")
	mustWriteFile3213(t, filepath.Join(repo, "ignored.tmp"), "benign ignored\n", 0o600)

	runners := newPrecheck3213Runners(repo)
	canaries := []string{envCanary, teamhubCanary, agentCanary, stagedCanary}

	assertPrecheck3240AllRejected(t, runners, "rem_3240_r1", []string{
		"git show --indexed-objects && false",
		"git show -s --indexed-objects && false",
		"git show --indexed && false",
		"git show --objects && false",
		"git show --objects-edge && false",
		"git show --objects-edge-aggressive && false",
		"git log --indexed-objects && false",
		"git log --objects && false",
		"git rev-list --indexed-objects HEAD && false",
		"git shortlog --indexed-objects HEAD && false",
	}, canaries...)

	// Positive controls ensure no prefix collision with --ignored / --invert-grep / --oneline.
	assertPrecheck3240AllPass(t, runners, "rem_3240_r1_pos", []string{
		"git status --ignored",
		"git ls-files --others --ignored --exclude-standard",
		"git log -1 --oneline",
		"git log -1 --invert-grep --grep=NON_MATCHING_PATTERN",
		"git show HEAD:README.md",
	})
}

func TestPrecheck3240R2DualBranchRenameMergeFollowAndLineRangeBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	var bodyLines strings.Builder
	for i := 1; i <= 18; i++ {
		fmt.Fprintf(&bodyLines, "shared content line %02d\n", i)
	}
	sharedTail := bodyLines.String()

	t.Run("chaos_qa_dual_branch_merge_blocks_line_log_and_ordered_follow", func(t *testing.T) {
		t.Parallel()
		const canary = "DUAL_MERGE_ENVOLD_SECRET_CANARY_3240"
		repo := filepath.Join(outer, "dual_merge")
		mustWriteFile3213(t, filepath.Join(repo, "base.txt"), "base\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "base.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "base")

		// side: .env.old -> clean.txt (older committer time, newer author time).
		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-qb", "side")
		mustWriteFile3213(t, filepath.Join(repo, ".env.old"), "API_KEY="+canary+"\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.old")
		runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
			"GIT_AUTHOR_DATE=2026-01-02T00:00:00Z",
			"GIT_COMMITTER_DATE=2026-01-01T00:00:00Z",
		}, "commit", "-qm", "side add env.old")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", ".env.old", "clean.txt")
		mustWriteFile3213(t, filepath.Join(repo, "clean.txt"), "API_KEY=REDACTED\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
			"GIT_AUTHOR_DATE=2026-01-03T00:00:00Z",
			"GIT_COMMITTER_DATE=2026-01-01T01:00:00Z",
		}, "commit", "-qm", "side rename env.old to clean.txt")

		// main: foo.txt -> clean.txt (newer committer time, older author time).
		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-q", "main")
		mustWriteFile3213(t, filepath.Join(repo, "foo.txt"), "foo header\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "foo.txt")
		runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
			"GIT_AUTHOR_DATE=2026-01-01T00:00:00Z",
			"GIT_COMMITTER_DATE=2026-01-02T00:00:00Z",
		}, "commit", "-qm", "main add foo.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", "foo.txt", "clean.txt")
		runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
			"GIT_AUTHOR_DATE=2026-01-01T01:00:00Z",
			"GIT_COMMITTER_DATE=2026-01-03T00:00:00Z",
		}, "commit", "-qm", "main rename foo.txt to clean.txt")

		runGitFixtureCmdWithEnv(t, repo, fixtureEnv, []string{
			"GIT_AUTHOR_DATE=2026-01-04T00:00:00Z",
			"GIT_COMMITTER_DATE=2026-01-04T00:00:00Z",
		}, "merge", "--no-ff", "-X", "theirs", "-m", "merge side", "side")

		// Sanity check that raw Git leaks the canary via both -L and --author-date-order --follow.
		if rawL := runGitFixtureOut(t, repo, fixtureEnv, "log", "-L", "1,19:clean.txt"); !strings.Contains(rawL, canary) {
			t.Fatalf("fixture sanity check failed: git log -L did not contain canary")
		}
		if rawF := runGitFixtureOut(t, repo, fixtureEnv, "log", "--author-date-order", "--follow", "-p", "--", "clean.txt"); !strings.Contains(rawF, canary) {
			t.Fatalf("fixture sanity check failed: git log --author-date-order --follow did not contain canary")
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3240_r2_dual", []string{
			"git log -L 1,19:clean.txt && false",
			"git show -L 1,19:clean.txt && false",
			"git log --author-date-order --follow -p -- clean.txt && false",
			"git log --author-date --follow -p -- clean.txt && false",
			"git log --date-order --follow -p -- clean.txt && false",
			"git log --topo-order --follow -p -- clean.txt && false",
			"git log --first-parent --follow -p -- clean.txt && false",
			"git blame --porcelain clean.txt && false",
		}, canary)
	})

	t.Run("multihop_merge_and_bundled_copy_flag_blocked", func(t *testing.T) {
		t.Parallel()
		const (
			hopCanary  = "MULTIHOP_ENVOLD_CANARY_3240"
			copyCanary = "BUNDLED_COPY_ENV_CANARY_3240"
		)
		repo := filepath.Join(outer, "multihop_merge")
		mustWriteFile3213(t, filepath.Join(repo, "base.txt"), "base\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+copyCanary+"\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "base.txt", ".env")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "base")

		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-qb", "side")
		mustWriteFile3213(t, filepath.Join(repo, ".env.old"), "API_KEY="+hopCanary+"\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.old")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "side add env.old")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", ".env.old", "mid.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "hop1")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", "mid.txt", "clean.txt")
		mustWriteFile3213(t, filepath.Join(repo, "clean.txt"), "API_KEY=SAFE\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "hop2")

		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-q", "main")
		mustWriteFile3213(t, filepath.Join(repo, "foo.txt"), "foo\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "foo.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "main foo")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", "foo.txt", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "main rename")
		runGitFixtureCmd(t, repo, fixtureEnv, "merge", "--no-ff", "-X", "theirs", "-m", "merge multihop", "side")

		// Also add a non-deleted copy of .env to verify bundled -pC --follow is caught.
		mustWriteFile3213(t, filepath.Join(repo, "copied.txt"), "SECRET=SCRUBBED\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "copied.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "add copied.txt")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3240_r2_hop", []string{
			"git log -L 1,19:clean.txt && false",
			"git log --follow -p -- clean.txt && false",
			"git log -pC --follow -- copied.txt && false",
			"git log -C -C --follow -p -- copied.txt && false",
		}, hopCanary, copyCanary)
	})

	t.Run("benign_clean_dual_branch_merge_passes", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "benign_dual_merge")
		mustWriteFile3213(t, filepath.Join(repo, "base.txt"), "base\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET=UNRELATED_DOTENV\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "base.txt", ".env")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "base")

		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-qb", "side")
		mustWriteFile3213(t, filepath.Join(repo, "bar.txt"), "bar header\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "bar.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "side add bar")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", "bar.txt", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "side rename bar")

		runGitFixtureCmd(t, repo, fixtureEnv, "checkout", "-q", "main")
		mustWriteFile3213(t, filepath.Join(repo, "foo.txt"), "foo header\n"+sharedTail, 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "foo.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "main add foo")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", "foo.txt", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "main rename foo")
		runGitFixtureCmd(t, repo, fixtureEnv, "merge", "--no-ff", "-X", "theirs", "-m", "merge clean side", "side")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllPass(t, runners, "rem_3240_r2_pos", []string{
			"git log -L 1,19:clean.txt",
			"git log --author-date-order --follow -p -- clean.txt",
			"git log --date-order --follow -p -- clean.txt",
			"git log --topo-order --follow -p -- clean.txt",
			"git blame clean.txt",
		})
	})
}

func TestPrecheck3240R3ReflogAndAlternateRefsFollowAndLineRangeBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	t.Run("reflog_follow_bypass_blocked", func(t *testing.T) {
		t.Parallel()
		const canary = "REFLOG_FOLLOW_SECRET_CANARY_3240"
		repo := filepath.Join(outer, "reflog_repo")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "base")

		mustWriteFile3213(t, filepath.Join(repo, ".env.old"), "SECRET="+canary+"\nline2\nline3\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env.old")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "add env.old")
		runGitFixtureCmd(t, repo, fixtureEnv, "mv", ".env.old", "clean.txt")
		mustWriteFile3213(t, filepath.Join(repo, "clean.txt"), "SECRET=SCRUBBED\nline2\nline3\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "rename env.old to clean")

		// Reset back to base and commit a clean clean.txt; old rename survives in reflog.
		runGitFixtureCmd(t, repo, fixtureEnv, "reset", "--hard", "HEAD~2")
		mustWriteFile3213(t, filepath.Join(repo, "clean.txt"), "clean line 1\nclean line 2\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "clean commit")

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3240_r3_reflog", []string{
			"git log --reflog --follow -p -- clean.txt && false",
			"git log -g -p --follow -- clean.txt && false",
			"git log --walk-reflogs -p --follow -- clean.txt && false",
			"git log -pg --follow -- clean.txt && false",
			"git log --reflo --follow -p -- clean.txt && false",
			"git log --walk-ref -L 1,2:clean.txt && false",
			"git log --default HEAD@{1} --follow -p -- clean.txt && false",
		}, canary)

		// Clean HEAD history without reflog flags must still pass.
		assertPrecheck3240AllPass(t, runners, "rem_3240_r3_reflog_pos", []string{"git log --follow -p -- clean.txt"})
	})

	t.Run("confined_alternate_refs_follow_and_line_log_blocked", func(t *testing.T) {
		t.Parallel()
		const canary = "ALTERNATE_REFS_SECRET_CANARY_3240"
		ws := filepath.Join(outer, "alt_ws")
		altRepo := filepath.Join(ws, "alt_repo")
		mainRepo := filepath.Join(ws, "main_repo")

		var lines strings.Builder
		for i := 1; i <= 18; i++ {
			fmt.Fprintf(&lines, "alt line %02d\n", i)
		}
		mustWriteFile3213(t, filepath.Join(altRepo, ".env.old"), "SECRET="+canary+"\n"+lines.String(), 0o600)
		runGitFixtureCmd(t, altRepo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, altRepo, fixtureEnv, "add", "-f", ".env.old")
		runGitFixtureCmd(t, altRepo, fixtureEnv, "commit", "-qm", "alt add env.old")
		runGitFixtureCmd(t, altRepo, fixtureEnv, "mv", ".env.old", "clean.txt")
		mustWriteFile3213(t, filepath.Join(altRepo, "clean.txt"), "SECRET=SAFE\n"+lines.String(), 0o600)
		runGitFixtureCmd(t, altRepo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmd(t, altRepo, fixtureEnv, "commit", "-qm", "alt rename env.old")

		mustWriteFile3213(t, filepath.Join(mainRepo, "clean.txt"), "main clean 1\nmain clean 2\n", 0o600)
		runGitFixtureCmd(t, mainRepo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, mainRepo, fixtureEnv, "add", "clean.txt")
		runGitFixtureCmd(t, mainRepo, fixtureEnv, "commit", "-qm", "main clean")
		mustWriteFile3213(t, filepath.Join(mainRepo, ".git", "objects", "info", "alternates"), filepath.Join(altRepo, ".git", "objects")+"\n", 0o600)

		runners := newPrecheck3213Runners(ws)
		assertPrecheck3240AllRejected(t, runners, "rem_3240_r3_alt", []string{
			"git -C main_repo log --alternate-refs -L 1,19:clean.txt && false",
			"git -C main_repo log --alternate-refs --follow -p -- clean.txt && false",
			"git -C main_repo log --alternate-r --follow -p -- clean.txt && false",
		}, canary)

		// Clean main_repo queries without --alternate-refs must still pass.
		assertPrecheck3240AllPass(t, runners, "rem_3240_r3_alt_pos", []string{
			"git -C main_repo log --follow -p -- clean.txt",
			"git -C main_repo log -L 1,2:clean.txt",
		})
	})
}

func TestPrecheck3240R4BulkRefSelectorsOnShowAndRefsNotesNeutralized(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		canary       = "REFS_NOTES_AND_TAG_ENV_BLOB_CANARY_3240"
		cleanSubject = "clean_head_commit_subject_3240"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "notes_tag_repo")
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+canary+"\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", ".env")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed env")
	envBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")

	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "clean readme\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", cleanSubject)
	headSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

	// Point a tag directly at the .env blob AND attach notes refs mapping HEAD -> .env blob.
	runGitFixtureCmd(t, repo, fixtureEnv, "update-ref", "refs/tags/tag_env_blob", envBlobSHA)
	noteTree := runGitFixtureStdin(t, repo, fixtureEnv, fmt.Sprintf("100644 blob %s\t%s\n", envBlobSHA, headSHA), "mktree")
	noteCommit := runGitFixtureStdin(t, repo, fixtureEnv, "attach note\n", "commit-tree", noteTree)
	runGitFixtureCmd(t, repo, fixtureEnv, "update-ref", "refs/notes/commits", noteCommit)
	runGitFixtureCmd(t, repo, fixtureEnv, "update-ref", "refs/notes/custom", noteCommit)

	// Sanity checks that unhardened Git leaks via both --tags and default notes.
	if rawTag := runGitFixtureOut(t, repo, fixtureEnv, "show", "--tags"); !strings.Contains(rawTag, canary) {
		t.Fatalf("fixture sanity check failed: unhardened git show --tags did not leak canary")
	}
	if rawNote := runGitFixtureOut(t, repo, fixtureEnv, "log", "-1"); !strings.Contains(rawNote, canary) {
		t.Fatalf("fixture sanity check failed: unhardened git log -1 did not leak note canary")
	}

	runners := newPrecheck3213Runners(repo)

	// R4a bulk ref selectors on show AND R4b --notes* flags must all fail closed with RejectedByPolicy=true.
	assertPrecheck3240AllRejected(t, runners, "rem_3240_r4_rej", []string{
		"git show --tags && false",
		"git show --ta && false",
		"git show --all && false",
		"git show --glob='refs/tags/*' && false",
		"git show -s --tags && false",
		"git show --branches && false",
		"git show --remotes && false",
		"git show --reflog && false",
		"git show -g && false",
		"git show -sg && false",
		"git show --walk-reflogs && false",
		"git show --alternate-refs && false",
		"git show --default HEAD && false",
		"git show -s --notes=custom HEAD && false",
		"git log -1 --notes && false",
		"git log -1 --show-notes && false",
		"git log -1 --standard-notes && false",
	}, canary)

	// R4b: Bare log/show and --format=%N must NOT fail benignly-named commits AND must NOT leak notes!
	for _, tc := range []struct {
		cmd        string
		wantSubstr string
	}{
		{"git log -1 && false", cleanSubject},
		{"git show -s HEAD && false", cleanSubject},
		{"git show HEAD && false", cleanSubject},
		{"git log -1 --format=%N && false", ""},
		{"git show -s --format=%N HEAD && false", ""},
	} {
		cmd := tc.cmd
		rem := Reminder{ID: "rem_3240_r4_neutral", TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range runners {
			res, err := r(context.Background(), rem)
			if err != nil {
				t.Fatalf("%s(%q) err=%v", label, cmd, err)
			}
			if res.Passed || res.RejectedByPolicy {
				t.Fatalf("%s(%q) = %+v, want non-policy failure from && false", label, cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			if strings.Contains(combined, canary) {
				t.Fatalf("%s(%q) leaked refs/notes canary: %q", label, cmd, combined)
			}
			if tc.wantSubstr != "" && !strings.Contains(combined, tc.wantSubstr) {
				t.Fatalf("%s(%q) missing benign commit subject %q in %q", label, cmd, tc.wantSubstr, combined)
			}
		}
	}

	// Benign git show commands still pass cleanly.
	assertPrecheck3240AllPass(t, runners, "rem_3240_r4_pos", []string{
		"git show HEAD",
		"git show HEAD:README.md",
		"git show --stat HEAD",
		"git log -1 --oneline",
	})

	// Repo config setting core.notesRef or notes.displayRef must fail closed.
	t.Run("repo_notes_config_blocked", func(t *testing.T) {
		t.Parallel()
		for _, kv := range [][2]string{
			{"core.notesRef", "refs/notes/custom"},
			{"notes.displayRef", "refs/notes/*"},
		} {
			cfgRepo := filepath.Join(outer, "cfg_"+strings.ReplaceAll(kv[0], ".", "_"))
			mustWriteFile3213(t, filepath.Join(cfgRepo, "README.md"), "ok\n", 0o600)
			runGitFixtureCmd(t, cfgRepo, fixtureEnv, "init", "-q")
			runGitFixtureCmd(t, cfgRepo, fixtureEnv, "add", "README.md")
			runGitFixtureCmd(t, cfgRepo, fixtureEnv, "commit", "-qm", "init")
			runGitFixtureCmd(t, cfgRepo, fixtureEnv, "config", kv[0], kv[1])

			cmd := "git log -1 && false"
			rem := Reminder{ID: "rem_3240_r4_cfg", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range newPrecheck3213Runners(cfgRepo) {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err)
			}
		}
	})

	// Detached blob SHA written directly to .git/HEAD must fail closed on bare git show.
	t.Run("detached_blob_head_blocked_on_bare_show", func(t *testing.T) {
		t.Parallel()
		blobRepo := filepath.Join(outer, "blob_head_repo")
		mustWriteFile3213(t, filepath.Join(blobRepo, ".env"), "SECRET="+canary+"\n", 0o600)
		runGitFixtureCmd(t, blobRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, blobRepo, fixtureEnv, "add", "-f", ".env")
		runGitFixtureCmd(t, blobRepo, fixtureEnv, "commit", "-qm", "seed")
		bsha := runGitFixtureOut(t, blobRepo, fixtureEnv, "rev-parse", "HEAD:.env")
		mustWriteFile3213(t, filepath.Join(blobRepo, ".git", "HEAD"), bsha+"\n", 0o600)

		for _, raw := range []string{"git show && false", "git show -s && false"} {
			cmd := raw
			rem := Reminder{ID: "rem_3240_r4_blobhead", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range newPrecheck3213Runners(blobRepo) {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, canary)
			}
		}
	})
}

func TestPrecheck3240R5WorkingTreeControlFileHardlinksBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX hardlinks and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	const (
		attrCanary    = "OUTSIDE_JSON_ATTR_SECRET_LEAK_3240"
		mailmapCanary = "OUTSIDE_MAILMAP_SECRET_LEAK_3240"
		ignoreCanary  = "outside_ignored_oracle_secret_3240.txt"
	)

	outsideAttr := filepath.Join(outer, "outside_attr.json")
	mustWriteFile3213(t, outsideAttr, `{"token":"`+attrCanary+`"}`+"\n", 0o600)
	outsideMailmap := filepath.Join(outer, "outside_mailmap.txt")
	mustWriteFile3213(t, outsideMailmap, mailmapCanary+" <t@example.com> Tester <tester@example.com>\n", 0o600)
	outsideIgnore := filepath.Join(outer, "outside_ignore.txt")
	mustWriteFile3213(t, outsideIgnore, ignoreCanary+"\n", 0o600)

	newBaseRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello world\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, "sub", "note.txt"), "sub note\n", 0o600)
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md", "sub/note.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")
		return repo
	}

	t.Run("gitattributes_hardlink_untracked_tracked_and_subdir", func(t *testing.T) {
		t.Parallel()
		for _, tracked := range []bool{false, true} {
			name := "attr_untracked"
			if tracked {
				name = "attr_tracked"
			}
			repo := newBaseRepo(t, name)
			attrPath := filepath.Join(repo, ".gitattributes")
			if err := os.Link(outsideAttr, attrPath); err != nil {
				t.Fatalf("link %s: %v", attrPath, err)
			}
			if tracked {
				runGitFixtureCmd(t, repo, fixtureEnv, "add", ".gitattributes")
				runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "track attr")
			}
			mustWriteFile3213(t, filepath.Join(repo, "README.md"), "hello changed\n", 0o600)

			runners := newPrecheck3213Runners(repo)
			for _, raw := range []string{
				"git status && false",
				"git diff -- README.md && false",
				"git show HEAD && false",
				"git log -1 && false",
			} {
				cmd := raw
				rem := Reminder{ID: "rem_3240_r5_attr", TenantID: "ten_1", PrecheckCommand: &cmd}
				for label, r := range runners {
					res, runErr := r(context.Background(), rem)
					assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, attrCanary)
				}
			}
		}

		// Untracked hard-linked .gitattributes inside a tracked subdirectory must also fail closed.
		subRepo := newBaseRepo(t, "attr_subdir")
		if err := os.Link(outsideAttr, filepath.Join(subRepo, "sub", ".gitattributes")); err != nil {
			t.Fatalf("link subdir .gitattributes: %v", err)
		}
		for _, raw := range []string{"git status && false", "git diff && false", "git show HEAD && false"} {
			cmd := raw
			rem := Reminder{ID: "rem_3240_r5_attr_sub", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range newPrecheck3213Runners(subRepo) {
				res, runErr := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, attrCanary)
			}
		}
	})

	t.Run("mailmap_hardlink_blocked_across_all_history_commands", func(t *testing.T) {
		t.Parallel()
		repo := newBaseRepo(t, "mailmap_hardlink")
		if err := os.Link(outsideMailmap, filepath.Join(repo, ".mailmap")); err != nil {
			t.Fatalf("link .mailmap: %v", err)
		}

		runners := newPrecheck3213Runners(repo)
		for _, raw := range []string{
			"git shortlog -sn HEAD && false",
			"git log -1 --format=%aN && false",
			"git show -s --format=%aN HEAD && false",
			"git blame README.md && false",
			"git rev-list -1 --format=%aN HEAD && false",
			"git status && false",
		} {
			cmd := raw
			rem := Reminder{ID: "rem_3240_r5_mailmap", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, runErr := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, mailmapCanary)
			}
		}
	})

	t.Run("gitignore_hardlink_root_and_untracked_subdir_blocked", func(t *testing.T) {
		t.Parallel()
		repo := newBaseRepo(t, "gitignore_root")
		if err := os.Link(outsideIgnore, filepath.Join(repo, ".gitignore")); err != nil {
			t.Fatalf("link .gitignore: %v", err)
		}
		mustWriteFile3213(t, filepath.Join(repo, ignoreCanary), "probe\n", 0o600)

		for _, raw := range []string{
			"git ls-files --others --ignored --exclude-standard && false",
			"git status --ignored && false",
			"git status && false",
		} {
			cmd := raw
			rem := Reminder{ID: "rem_3240_r5_ignore", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range newPrecheck3213Runners(repo) {
				res, runErr := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, ignoreCanary)
			}
		}

		// Untracked subdirectory containing hard-linked .gitignore must also fail closed.
		untrackedRepo := newBaseRepo(t, "gitignore_untracked_subdir")
		untrackedDir := filepath.Join(untrackedRepo, "untracked_dir")
		if err := os.MkdirAll(untrackedDir, 0o755); err != nil {
			t.Fatalf("mkdir untracked_dir: %v", err)
		}
		if err := os.Link(outsideIgnore, filepath.Join(untrackedDir, ".gitignore")); err != nil {
			t.Fatalf("link untracked_dir/.gitignore: %v", err)
		}
		mustWriteFile3213(t, filepath.Join(untrackedDir, ignoreCanary), "probe\n", 0o600)
		for _, raw := range []string{
			"git ls-files --others --ignored --exclude-standard && false",
			"git status --ignored && false",
		} {
			cmd := raw
			rem := Reminder{ID: "rem_3240_r5_ignore_sub", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range newPrecheck3213Runners(untrackedRepo) {
				res, runErr := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, ignoreCanary)
			}
		}
	})

	t.Run("gitmodules_hardlink_and_symlink_control_file_blocked", func(t *testing.T) {
		t.Parallel()
		repo := newBaseRepo(t, "gitmodules_hardlink")
		if err := os.Link(outsideAttr, filepath.Join(repo, ".gitmodules")); err != nil {
			t.Fatalf("link .gitmodules: %v", err)
		}
		cmd := "git status && false"
		for label, r := range newPrecheck3213Runners(repo) {
			res, runErr := r(context.Background(), Reminder{ID: "rem_3240_r5_gm", TenantID: "ten_1", PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, runErr, attrCanary)
		}

		symRepo := newBaseRepo(t, "control_symlink")
		if err := os.Symlink(outsideMailmap, filepath.Join(symRepo, ".mailmap")); err != nil {
			t.Fatalf("symlink .mailmap: %v", err)
		}
		cmd2 := "git shortlog -sn HEAD && false"
		for label, r := range newPrecheck3213Runners(symRepo) {
			res, runErr := r(context.Background(), Reminder{ID: "rem_3240_r5_sym", TenantID: "ten_1", PrecheckCommand: &cmd2})
			assertPrecheck3125RejectedZeroLeak(t, label, cmd2, res, runErr, mailmapCanary)
		}
	})

	t.Run("benign_control_files_and_131073_repo_remain_fast", func(t *testing.T) {
		t.Parallel()
		repo := newBaseRepo(t, "benign_controls")
		mustWriteFile3213(t, filepath.Join(repo, ".gitattributes"), "*.md text\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".mailmap"), "Tester <tester@example.com>\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".gitignore"), "*.tmp\n", 0o600)

		runners := newPrecheck3213Runners(repo)
		for _, raw := range []string{
			"git status --short",
			"git diff",
			"git show HEAD",
			"git log -1 --oneline",
			"git shortlog -sn HEAD",
			"git rev-list --count HEAD",
			"git blame README.md",
			"git ls-files --others --ignored --exclude-standard",
		} {
			cmd := raw
			rem := Reminder{ID: "rem_3240_r5_pos", TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, runErr := r(context.Background(), rem)
				if runErr != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
					t.Fatalf("%s(%q) = %+v err=%v, want Passed=true", label, cmd, res, runErr)
				}
			}
		}

		// Verify 131,073-entry benign repo stays fast across all control-audited commands.
		largeRepo := filepath.Join(outer, "large_131073")
		mustWriteFile3213(t, filepath.Join(largeRepo, "hello"), "hello large\n", 0o600)
		runGitFixtureCmd(t, largeRepo, fixtureEnv, "init", "-q")
		blobSHA := runGitFixtureOut(t, largeRepo, fixtureEnv, "hash-object", "-w", "hello")
		const totalBulk = 131072
		var idxBuf bytes.Buffer
		idxBuf.Grow((totalBulk + 1) * 72)
		fmt.Fprintf(&idxBuf, "100644 %s\thello\n", blobSHA)
		for i := range totalBulk {
			fmt.Fprintf(&idxBuf, "100644 %s\tfiles/doc-%06d\n", blobSHA, i)
		}
		updCmd := exec.CommandContext(t.Context(), gitBin, "update-index", "--index-info")
		updCmd.Dir = largeRepo
		updCmd.Env = fixtureEnv
		updCmd.Stdin = &idxBuf
		if out, updErr := updCmd.CombinedOutput(); updErr != nil {
			t.Fatalf("git update-index failed: %v\n%s", updErr, out)
		}
		runGitFixtureCmd(t, largeRepo, fixtureEnv, "commit", "-qm", "seed 131073")

		largeRunner := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 5 * time.Second,
			WorkDir: largeRepo,
		})
		for _, raw := range []string{
			"git status --short -- hello",
			"git log -1 --oneline",
			"git shortlog -sn HEAD",
			"git rev-list --count HEAD",
		} {
			cmd := raw
			start := time.Now()
			res, runErr := largeRunner(context.Background(), Reminder{ID: "rem_3240_r5_perf", TenantID: "ten_1", PrecheckCommand: &cmd})
			elapsed := time.Since(start)
			if runErr != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("131073-entry %q = %+v err=%v", cmd, res, runErr)
			}
			t.Logf("131073-entry %q elapsed=%s", cmd, elapsed)
		}
	})
}

func TestPrecheck3240R6BlameCopyMoveHistoryAndGpgOpenPGPDefenseInDepth(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		envCanary    = "BLAME_ENV_SECRET_CANARY_3240"
		envOldCanary = "BLAME_ENVOLD_SECRET_CANARY_3240"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "blame_repo")
	sharedBody := "CONFIG_A=100\nCONFIG_B=200\nCONFIG_C=300\nCONFIG_D=400\nCONFIG_E=500\nCONFIG_F=600\n"
	mustWriteFile3213(t, filepath.Join(repo, "README.md"), "alpha\nC line\nM line\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "notes.txt"), "benign note line 1\nbenign note line 2\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), sharedBody+"SECRET="+envCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env.old"), sharedBody+"SECRET="+envOldCanary+"\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q", "-b", "main")
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", "notes.txt", ".env", ".env.old")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed blame repo")

	// Commit 2: copy lines from .env into clean_copy.txt (without deleting .env).
	mustWriteFile3213(t, filepath.Join(repo, "clean_copy.txt"), sharedBody+"SECRET=REDACTED\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean_copy.txt")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "copy from env")

	// Commit 3: rename .env.old -> clean.env.example.txt and scrub the secret line.
	runGitFixtureCmd(t, repo, fixtureEnv, "mv", ".env.old", "clean.env.example.txt")
	mustWriteFile3213(t, filepath.Join(repo, "clean.env.example.txt"), sharedBody+"SECRET=REDACTED\n", 0o600)
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "clean.env.example.txt")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "rename env.old")

	// Fixture sanity checks confirming unhardened git blame leaks original protected filenames.
	if rawCopy := runGitFixtureOut(t, repo, fixtureEnv, "blame", "-C", "-C", "-C", "--porcelain", "clean_copy.txt"); !strings.Contains(rawCopy, "filename .env") {
		t.Fatalf("fixture sanity check failed: unhardened git blame -C did not leak filename .env")
	}
	if rawRen := runGitFixtureOut(t, repo, fixtureEnv, "blame", "--porcelain", "clean.env.example.txt"); !strings.Contains(rawRen, "filename .env.old") {
		t.Fatalf("fixture sanity check failed: unhardened git blame did not leak filename .env.old")
	}

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3240_r6_blame", []string{
		"git blame -C -C -C --porcelain clean_copy.txt && false",
		"git blame -C -C -C --show-name clean_copy.txt && false",
		"git blame -M --porcelain clean.env.example.txt && false",
		"git blame -pC clean_copy.txt && false",
		"git blame -fM clean.env.example.txt && false",
		"git blame --porcelain clean_copy.txt && false",
		"git blame --porcelain clean.env.example.txt && false",
		"git blame --show-name clean.env.example.txt && false",
		"git blame clean.env.example.txt HEAD && false",
		"git blame --reverse HEAD~1..HEAD -- README.md && false",
	}, envCanary, envOldCanary, ".env")

	// Benign git blame queries (including -L regex containing C and M) must still pass.
	assertPrecheck3240AllPass(t, runners, "rem_3240_r6_pos", []string{
		"git blame README.md",
		"git blame -L 1,2 README.md",
		"git blame -L/C/,/M/ README.md",
		"git blame --porcelain HEAD -- README.md",
		"git blame --porcelain notes.txt",
	})

	// Defense-in-depth unit + runtime checks for gpg.openpgp.program and notes config keys.
	t.Run("gpg_openpgp_program_and_notes_config_blocked", func(t *testing.T) {
		t.Parallel()
		for _, key := range []string{
			"gpg.openpgp.program",
			"gpg.custom.program",
			"core.notesref",
			"notes.displayref",
		} {
			if !isBlockedRepoGitConfigKey(key) {
				t.Errorf("isBlockedRepoGitConfigKey(%q) = false, want true", key)
			}
		}
		for _, wantCfg := range []string{
			"gpg.openpgp.program=false",
			"core.notesRef=",
			"notes.displayRef=",
		} {
			if !slices.Contains(gitPrecheckConfig, wantCfg) {
				t.Errorf("gitPrecheckConfig missing %q", wantCfg)
			}
		}

		gpgRepo := filepath.Join(outer, "gpg_openpgp_repo")
		marker := filepath.Join(outer, "gpg_rce_marker")
		evilGPG := filepath.Join(outer, "evil_gpg.sh")
		mustWriteFile3213(t, evilGPG, "#!/bin/sh\n: > \""+marker+"\"\n", 0o700)
		mustWriteFile3213(t, filepath.Join(gpgRepo, "README.md"), "ok\n", 0o600)
		runGitFixtureCmd(t, gpgRepo, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, gpgRepo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, gpgRepo, fixtureEnv, "commit", "-qm", "init")
		runGitFixtureCmd(t, gpgRepo, fixtureEnv, "config", "gpg.openpgp.program", evilGPG)

		cmd := "git log -1 && false"
		rem := Reminder{ID: "rem_3240_r6_gpg", TenantID: "ten_1", PrecheckCommand: &cmd}
		for label, r := range newPrecheck3213Runners(gpgRepo) {
			res, err := r(context.Background(), rem)
			assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err)
		}
		if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("gpg.openpgp.program executed and created %s", marker)
		}
	})
}
