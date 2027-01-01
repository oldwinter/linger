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
	precheck3545EnvCanary     = "P1_ENV_SECRET_TWOPASS_3545"
	precheck3545RenamedCanary = "P1_RENAMED_ENV_SECRET_3545"
	precheck3545OutsideCanary = "P1_OUTSIDE_HARDLINK_SECRET_3545"
)

func assertPrecheck3545PathAbsent(t *testing.T, p, label string) {
	t.Helper()
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s unexpectedly created %s (stat err=%v)", label, p, err)
	}
}

func TestPrecheck3545P11GitShowTwoPassFlagSmugglingBlocked(t *testing.T) {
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
	repo := filepath.Join(outer, "p11_show_repo")

	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe line one\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3545EnvCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 10:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 10:00:00 +0000", "add", "-f", "safe.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 10:00:00 +0000", "commit", "-qm", "c0 seed")

	// Fixture sanity checks: real unhardened git consumes Pass-1 options hidden
	// behind Pass-2 separate value-taking options and leaks .env.
	for _, rawArgs := range [][]string{
		{"show", "--until", "--no-quiet", "HEAD:safe.txt"},
		{"show", "-I", "--no-quiet", "HEAD:safe.txt"},
		{"show", "-wI", "--no-quiet", "HEAD:safe.txt"},
		{"show", "-I", "-q", "HEAD:safe.txt", "-p"},
		{"show", "--until", "--decorate", "HEAD:safe.txt"},
		{"show", "--until", "--source", "HEAD:safe.txt"},
		{"show", "--until", "--clear-decorations", "HEAD:safe.txt"},
		{"show", "--until", "--use-mailmap", "HEAD:safe.txt"},
		{"show", "-I", "-L1,1:.env", "HEAD:safe.txt"},
		{"show", "--since", "-L1,1:.env", "HEAD:safe.txt"},
		{"show", "--src-prefix", "-L1,1:.env", "HEAD:safe.txt"},
		{"show", "-L1,1:safe.txt", "-I", "-L1,1:.env", "HEAD"},
	} {
		cmd := exec.CommandContext(t.Context(), gitBin, rawArgs...)
		cmd.Dir, cmd.Env = repo, fixtureEnv
		out, runErr := cmd.CombinedOutput()
		if runErr != nil || !strings.Contains(string(out), precheck3545EnvCanary) {
			t.Fatalf("sanity raw git %v did not leak env canary: err=%v out=%q", rawArgs, runErr, string(out))
		}
	}

	outsideWrite := filepath.Join(outer, "p11_short_dash_write.txt")
	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3545_p11_show", []string{
		"git show --until --no-quiet HEAD:safe.txt && false",
		"git show -I --no-quiet HEAD:safe.txt && false",
		"git show -wI --no-quiet HEAD:safe.txt && false",
		"git show -I -q HEAD:safe.txt -p && false",
		"git show --until --decorate HEAD:safe.txt && false",
		"git show --until --source HEAD:safe.txt && false",
		"git show --until --clear-decorations HEAD:safe.txt && false",
		"git show --until --use-mailmap HEAD:safe.txt && false",
		"git show --until --no-decorate-refs HEAD:safe.txt && false",
		"git show --until --decorate-refs=refs/heads/* HEAD:safe.txt && false",
		"git show -I -L1,1:.env HEAD:safe.txt && false",
		"git show --since -L1,1:.env HEAD:safe.txt && false",
		"git show --src-prefix -L1,1:.env HEAD:safe.txt && false",
		"git show -I -L 1,1:.env HEAD:safe.txt && false",
		"git show -L1,1:safe.txt -I -L1,1:.env HEAD && false",
		"git show -q-output=" + outsideWrite + " HEAD",
		"git show -q-all HEAD:safe.txt && false",
		"git show -q-since HEAD:safe.txt && false",
		"git log -p -q-output=" + outsideWrite + " HEAD",
		"git shortlog -s-output=" + outsideWrite + " HEAD",
		"git blame -p-output=" + outsideWrite + " safe.txt",
	}, precheck3545EnvCanary)
	assertPrecheck3545PathAbsent(t, outsideWrite, "p11_short_dash_write")
}

func TestPrecheck3545P12GitLogTwoPassSmugglingAndRenameLineageBlocked(t *testing.T) {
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
	repo := filepath.Join(outer, "p12_log_repo")

	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe line one\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3545EnvCanary+"\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env.renamed"), "RENAMED_SECRET="+precheck3545RenamedCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 11:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 11:00:00 +0000", "add", "-f", "safe.txt", ".env", ".env.renamed")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 11:00:00 +0000", "commit", "-qm", "c0 base")

	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 11:05:00 +0000", "mv", ".env.renamed", "renamed_pub.txt")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 11:05:00 +0000", "commit", "-qm", "c1 rename env")

	// Fixture sanity checks: unhardened git log runs Pass-1 -L before Pass-2
	// setup_revisions, leaking both .env and historical .env.renamed lineage.
	for _, tc := range []struct {
		args   []string
		canary string
	}{
		{[]string{"log", "--since", "-L1,1:.env", "2000-01-01"}, precheck3545EnvCanary},
		{[]string{"log", "-n", "-L1,1:.env", "1"}, precheck3545EnvCanary},
		{[]string{"log", "-L1,1:safe.txt", "-I", "-L1,1:.env", "HEAD"}, precheck3545EnvCanary},
		{[]string{"log", "--since", "-L1,1:renamed_pub.txt", "2000-01-01"}, precheck3545RenamedCanary},
	} {
		cmd := exec.CommandContext(t.Context(), gitBin, tc.args...)
		cmd.Dir, cmd.Env = repo, fixtureEnv
		out, runErr := cmd.CombinedOutput()
		if runErr != nil || !strings.Contains(string(out), tc.canary) {
			t.Fatalf("sanity raw git %v did not leak canary %q: err=%v out=%q", tc.args, tc.canary, runErr, string(out))
		}
	}

	logSmugglePairs := []struct {
		flag string
		val  string
	}{
		{"--since", "2000-01-01"},
		{"-n", "1"},
		{"--max-count", "1"},
		{"--skip", "0"},
		{"--until", "2099-01-01"},
		{"--after", "2000-01-01"},
		{"--before", "2099-01-01"},
		{"--since-as-filter", "2000-01-01"},
		{"--author", "Tester"},
		{"--committer", "Tester"},
		{"--grep", "c0"},
		{"--date", "short"},
		{"--encoding", "utf-8"},
	}

	cmds := make([]string, 0, len(logSmugglePairs)*2+10)
	for _, pair := range logSmugglePairs {
		cmds = append(cmds,
			"git log "+pair.flag+" -L1,1:.env "+pair.val+" && false",
			"git log "+pair.flag+" -L 1,1:.env "+pair.val+" && false",
		)
	}
	cmds = append(cmds,
		"git log -L1,1:safe.txt -I -L1,1:.env HEAD && false",
		"git log --since -L1,1:renamed_pub.txt 2000-01-01 && false",
		"git log --since --use-mailmap 2000-01-01 && false",
		"git log --since --mailmap 2000-01-01 && false",
		"git rev-list --since --use-mailmap 2000-01-01 HEAD && false",
		"git shortlog --since --use-mailmap 2000-01-01 HEAD && false",
		"git grep -e --no-index -- safe.txt && false",
		"git grep -A --no-index safe safe.txt && false",
	)

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3545_p12_log", cmds, precheck3545EnvCanary, precheck3545RenamedCanary)
}

func TestPrecheck3545P13GitDiffNoIndexSmugglingAndDiskCollisionBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX hardlinks, symlinks, mkfifo, and git binary")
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
	outsideSecret := filepath.Join(outer, "outside_secret.txt")
	mustWriteFile3213(t, outsideSecret, "OUTSIDE="+precheck3545OutsideCanary+"\n", 0o600)

	repo := filepath.Join(outer, "p13_diff_repo")
	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe one\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe2.txt"), "safe two\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3545EnvCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 12:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 12:00:00 +0000", "add", "-f", "safe.txt", "safe2.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 12:00:00 +0000", "commit", "-qm", "c0 seed")

	// Create untracked directories colliding literally with HEAD:safe.txt and
	// HEAD:safe2.txt, holding both a .env file and a hardlink to an outside file.
	dirA := filepath.Join(repo, "HEAD:safe.txt")
	dirB := filepath.Join(repo, "HEAD:safe2.txt")
	mustWriteFile3213(t, filepath.Join(dirA, ".env"), "SECRET="+precheck3545EnvCanary+"\n", 0o600)
	if linkErr := os.Link(outsideSecret, filepath.Join(dirA, "linked.txt")); linkErr != nil {
		t.Fatalf("hardlink outside secret: %v", linkErr)
	}
	if mkErr := os.MkdirAll(dirB, 0o755); mkErr != nil {
		t.Fatalf("mkdir %s: %v", dirB, mkErr)
	}

	// Fixture sanity checks: unhardened git diff pre-scans --no-index even behind
	// -I, --src-prefix, or --line-prefix and leaks both .env and the outside hardlink.
	for _, flag := range []string{"-I", "--src-prefix", "--line-prefix"} {
		cmd := exec.CommandContext(t.Context(), gitBin, "diff", flag, "--no-index", "HEAD:safe.txt", "HEAD:safe2.txt")
		cmd.Dir, cmd.Env = repo, fixtureEnv
		out, _ := cmd.CombinedOutput()
		text := string(out)
		if !strings.Contains(text, precheck3545EnvCanary) || !strings.Contains(text, precheck3545OutsideCanary) {
			t.Fatalf("sanity raw git diff %s --no-index did not leak both canaries: out=%q", flag, text)
		}
	}

	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllRejected(t, runners, "rem_3545_p13_diff", []string{
		"git diff -I --no-index HEAD:safe.txt HEAD:safe2.txt && false",
		"git diff --src-prefix --no-index HEAD:safe.txt HEAD:safe2.txt && false",
		"git diff --line-prefix --no-index HEAD:safe.txt HEAD:safe2.txt && false",
		"git diff --dst-prefix --no-index HEAD:safe.txt HEAD:safe2.txt && false",
		"git diff -wI --no-index HEAD:safe.txt HEAD:safe2.txt && false",
		"git diff --author --no-index HEAD:safe.txt HEAD:safe2.txt && false",
	}, precheck3545EnvCanary, precheck3545OutsideCanary)

	// Direct check: verifyConfinedGitObjectOperands forces allConfirmedBlobs=false
	// whenever ANY workspace disk entry (directory, regular file, symlink, or FIFO)
	// shares the literal name of a candidate rev:path operand.
	t.Run("disk_name_collision_forces_confirmed_blobs_false", func(t *testing.T) {
		t.Parallel()
		collisionCases := []struct {
			name  string
			setup func(t *testing.T, r string)
			args  []string
		}{
			{
				name: "directory_collision_diff",
				setup: func(t *testing.T, r string) {
					if mkErr := os.MkdirAll(filepath.Join(r, "HEAD:safe.txt"), 0o755); mkErr != nil {
						t.Fatalf("mkdir HEAD:safe.txt: %v", mkErr)
					}
				},
				args: []string{"diff", "HEAD:safe.txt", "HEAD:safe2.txt"},
			},
			{
				name: "regular_file_collision_show",
				setup: func(t *testing.T, r string) {
					mustWriteFile3213(t, filepath.Join(r, "HEAD:safe.txt"), "disk shadow\n", 0o600)
				},
				args: []string{"show", "HEAD:safe.txt"},
			},
			{
				name: "dangling_symlink_collision_diff",
				setup: func(t *testing.T, r string) {
					if symErr := os.Symlink(filepath.Join(r, "nonexistent_target"), filepath.Join(r, "HEAD:safe.txt")); symErr != nil {
						t.Fatalf("symlink HEAD:safe.txt: %v", symErr)
					}
				},
				args: []string{"diff", "HEAD:safe.txt", "HEAD:safe2.txt"},
			},
			{
				name: "fifo_collision_show",
				setup: func(t *testing.T, r string) {
					mustMkfifo3307(t, mkfifoBin, filepath.Join(r, "HEAD:safe.txt"))
				},
				args: []string{"show", "HEAD:safe.txt"},
			},
			{
				name: "subdir_minus_C_collision_diff",
				setup: func(t *testing.T, r string) {
					if mkErr := os.MkdirAll(filepath.Join(r, "sub", "HEAD:safe.txt"), 0o755); mkErr != nil {
						t.Fatalf("mkdir sub/HEAD:safe.txt: %v", mkErr)
					}
				},
				args: []string{"-C", "sub", "diff", "HEAD:safe.txt", "HEAD:safe2.txt"},
			},
		}

		protectedMarker := gitProtectedExcludePathspecs()[0]
		for _, tc := range collisionCases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				caseRepo := filepath.Join(outer, "collision_"+tc.name)
				mustWriteFile3213(t, filepath.Join(caseRepo, "safe.txt"), "safe one\n", 0o600)
				mustWriteFile3213(t, filepath.Join(caseRepo, "safe2.txt"), "safe two\n", 0o600)
				mustWriteFile3213(t, filepath.Join(caseRepo, "sub", "keep.txt"), "sub\n", 0o600)
				runGitFixtureDated3370(t, caseRepo, fixtureEnv, "2025-10-01 12:10:00 +0000", "init", "-q", "-b", "main")
				runGitFixtureDated3370(t, caseRepo, fixtureEnv, "2025-10-01 12:10:00 +0000", "add", "safe.txt", "safe2.txt", "sub/keep.txt")
				runGitFixtureDated3370(t, caseRepo, fixtureEnv, "2025-10-01 12:10:00 +0000", "commit", "-qm", "c0")

				tc.setup(t, caseRepo)

				resolvedRoot, rootErr := resolveConfinedPrecheckRoot(caseRepo)
				if rootErr != nil {
					t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
				}
				inv, ok := parseReadOnlyGitInvocation(tc.args)
				if !ok {
					t.Fatalf("parseReadOnlyGitInvocation(%v) = false, want true", tc.args)
				}
				procVars, _ := buildPrecheckProcessVars(fixtureEnv)
				clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
				ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()

				start := time.Now()
				allowed, confirmedBlobs, timedOut, canceled := verifyConfinedGitObjectOperands(
					ctx, t.Context(), gitBin, tc.args, inv, clauseEnv, resolvedRoot, resolvedRoot, resolvedRoot,
				)
				if timedOut || canceled || time.Since(start) > time.Second {
					t.Fatalf("verifyConfinedGitObjectOperands(%v) slow/canceled: to=%v canc=%v elapsed=%s", tc.args, timedOut, canceled, time.Since(start))
				}
				if !allowed {
					t.Fatalf("verifyConfinedGitObjectOperands(%v) allowed=false, want true with confirmedBlobs=false", tc.args)
				}
				if confirmedBlobs {
					t.Fatalf("verifyConfinedGitObjectOperands(%v) returned confirmedBlobOperandsOnly=true despite workspace disk collision", tc.args)
				}
				hardened := hardenGitPrecheckArgsWithOptions(tc.args, gitPrecheckHardenOptions{
					confirmedBlobOperandsOnly: confirmedBlobs,
				})
				if !slices.Contains(hardened, protectedMarker) {
					t.Fatalf("hardenGitPrecheckArgsWithOptions(%v) stripped protected exclude pathspecs", tc.args)
				}
			})
		}
	})
}

func TestPrecheck3545ParserSyncAndBenignControls(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	// Unit-level synchronization across all flag scanners: none may skip a
	// dash-prefixed separate option value or accept a pre-double-dash banned flag.
	for _, tc := range []struct {
		sub  string
		args []string
	}{
		{"show", []string{"--until", "--no-quiet", "HEAD:safe.txt"}},
		{"show", []string{"-I", "-q", "HEAD:safe.txt", "-p"}},
		{"show", []string{"-wI", "--no-quiet", "HEAD:safe.txt"}},
		{"show", []string{"--until", "--use-mailmap", "HEAD:safe.txt"}},
		{"show", []string{"-I", "-L1,1:.env", "HEAD:safe.txt"}},
		{"diff", []string{"-I", "--no-index", "HEAD:safe.txt", "HEAD:safe2.txt"}},
		{"diff", []string{"--src-prefix", "--no-index", "HEAD:safe.txt", "HEAD:safe2.txt"}},
		{"diff", []string{"--line-prefix", "--no-index", "HEAD:safe.txt", "HEAD:safe2.txt"}},
	} {
		if _, ok := parseReadOnlyGitInvocation(append([]string{tc.sub}, tc.args...)); ok {
			t.Errorf("parseReadOnlyGitInvocation(%s %v) = true, want false", tc.sub, tc.args)
		}
		if gitSubArgsAllowConfirmedBlobOperandsOnly(tc.sub, tc.args) {
			t.Errorf("gitSubArgsAllowConfirmedBlobOperandsOnly(%s, %v) = true, want false", tc.sub, tc.args)
		}
	}

	for _, args := range [][]string{
		{"--since", "-L1,1:.env", "2000-01-01"},
		{"-n", "-L1,1:.env", "1"},
		{"--since", "--use-mailmap", "2000-01-01"},
		{"--author", "--decorate", "Tester"},
	} {
		if gitHistoryFlagsArePureMetadata(args, false) {
			t.Errorf("gitHistoryFlagsArePureMetadata(%v, false) = true, want false", args)
		}
		if gitHistoryFlagsArePureMetadata(append([]string{"-s"}, args...), true) {
			t.Errorf("gitHistoryFlagsArePureMetadata(-s %v, true) = true, want false", args)
		}
	}

	if gitRevListIsPureMetadata(parsedReadOnlyGitInvocation{subcommand: "rev-list", subArgs: []string{"--since", "--use-mailmap", "2000-01-01", "HEAD"}}) {
		t.Error("gitRevListIsPureMetadata accepted smuggled --use-mailmap")
	}
	if gitShortlogIsPureMetadata(parsedReadOnlyGitInvocation{subcommand: "shortlog", subArgs: []string{"--since", "--use-mailmap", "2000-01-01", "HEAD"}}) {
		t.Error("gitShortlogIsPureMetadata accepted smuggled --use-mailmap")
	}
	if !hasDisallowedGitFollowRefFlag("log", []string{"--since", "--reflog", "2000-01-01"}) {
		t.Error("hasDisallowedGitFollowRefFlag missed dash-prefixed token after --since")
	}
	if hasFollow, _, _, valid := gitLogFollowPathspec(parsedReadOnlyGitInvocation{
		subcommand: "log",
		subArgs:    []string{"--since", "--follow", "safe.txt"},
	}); !hasFollow || valid {
		t.Errorf("gitLogFollowPathspec smuggled --follow = (hasFollow=%v, valid=%v), want (true, false)", hasFollow, valid)
	}

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "benign_3545_repo")

	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe alpha\n-flag marker\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, "safe2.txt"), "safe beta\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+precheck3545EnvCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 13:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 13:00:00 +0000", "add", "-f", "safe.txt", "safe2.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-10-01 13:00:00 +0000", "commit", "-qm", "c0 benign")

	// Benign controls must pass 100% on both runners when no disk collision exists.
	runners := newPrecheck3213Runners(repo)
	assertPrecheck3240AllPass(t, runners, "rem_3545_benign", []string{
		"git show HEAD:safe.txt",
		"git show --until=2099-01-01 HEAD:safe.txt",
		"git show -I-nomatch HEAD:safe.txt",
		"git diff HEAD:safe.txt HEAD:safe2.txt",
		"git diff --src-prefix=a/ --line-prefix=p: HEAD:safe.txt HEAD:safe2.txt",
		"git log --since=2000-01-01 -n 5 --oneline",
		"git log --since 2000-01-01 -n 5 --oneline",
		"git grep -e '-flag' -- safe.txt",
		"git grep -n -e safe -- safe.txt",
	})

	// Confirm clean workspace without disk collision preserves confirmedBlobOperandsOnly=true.
	resolvedRoot, rootErr := resolveConfinedPrecheckRoot(repo)
	if rootErr != nil {
		t.Fatalf("resolveConfinedPrecheckRoot: %v", rootErr)
	}
	procVars, _ := buildPrecheckProcessVars(fixtureEnv)
	clauseEnv := withGitCeilingEnv(procVars, resolvedRoot)
	for _, args := range [][]string{
		{"show", "HEAD:safe.txt"},
		{"diff", "HEAD:safe.txt", "HEAD:safe2.txt"},
	} {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		res := verifyConfinedGitRuntimePolicy(ctx, t.Context(), gitBin, args, clauseEnv, resolvedRoot, resolvedRoot)
		cancel()
		if !res.allowed || !res.confirmedBlobOperandsOnly {
			t.Fatalf("benign verifyConfinedGitRuntimePolicy(%v) = %+v, want allowed=true confirmedBlobOperandsOnly=true", args, res)
		}
	}
}
