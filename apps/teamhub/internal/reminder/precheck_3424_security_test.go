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
	precheck3424FIFOTimeout      = 2 * time.Second
	precheck3424MaxRejectElapsed = 1 * time.Second
)

func TestPrecheck3424P1MergePseudoOptionBlocked(t *testing.T) {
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

	const canary = "PHASE3_MERGE_HEAD_CANARY_3424"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideCanaryDir := filepath.Join(outer, "outside_canary")
	mustWriteFile3213(t, filepath.Join(outsideCanaryDir, "deep", ".gitattributes"), `{"token": "`+canary+`"}`+"\n", 0o600)

	outsideFIFODir := filepath.Join(outer, "outside_fifo")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFODir, "deep", ".gitattributes"))

	buildMergeHeadRepo := func(t *testing.T, name string, twoHop bool, targetDir string) (repo, c1 string) {
		t.Helper()
		repo = filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base readme 3424\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:00:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:00:00 +0000", "commit", "-qm", "c0 base")
		c0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		histRel := "gone/deep/x.txt"
		if twoHop {
			histRel = "gone/sub/deep/x.txt"
		}
		mustWriteFile3213(t, filepath.Join(repo, filepath.FromSlash(histRel)), "merge-head secret history\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:05:00 +0000", "add", histRel)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:05:00 +0000", "commit", "-qm", "c1 add gone")
		c1 = runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		// Reset main back to c0, clear reflogs, and point .git/MERGE_HEAD at c1
		// so rev-list --all --reflog cannot see c1 while git --merge loads it.
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:10:00 +0000", "reset", "--hard", c0)
		if rmErr := os.RemoveAll(filepath.Join(repo, ".git", "logs")); rmErr != nil {
			t.Fatalf("remove .git/logs: %v", rmErr)
		}
		mustWriteFile3213(t, filepath.Join(repo, ".git", "MERGE_HEAD"), c1+"\n", 0o600)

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
		return repo, c1
	}

	// Sanity check: unhardened git log --merge -p loads MERGE_HEAD and leaks outside .gitattributes canary.
	sanityRepo, sanityC1 := buildMergeHeadRepo(t, "p1_merge_sanity", false, outsideCanaryDir)
	sanityCmd := exec.CommandContext(t.Context(), gitBin, "log", "--merge", "--format=%H", "-p")
	sanityCmd.Dir, sanityCmd.Env = sanityRepo, fixtureEnv
	sanityOut, sanityErr := sanityCmd.CombinedOutput()
	if sanityErr != nil || !strings.Contains(string(sanityOut), sanityC1) || !strings.Contains(string(sanityOut), canary) {
		t.Fatalf("fixture sanity check failed: raw git log --merge did not load MERGE_HEAD %s and leak canary: err=%v out=%q", sanityC1, sanityErr, string(sanityOut))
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
				repo, _ := buildMergeHeadRepo(t, "p1_merge_"+hop.name+"_"+target.name, hop.twoHop, target.targetDir)
				vectors := []string{
					"git log --merge -p && false",
					"git show --merge && false",
					"git log --merge=1 -p && false",
					"git show --merge=1 && false",
					"git rev-list --merge && false",
					"git shortlog --merge && false",
					"git log --follow --merge -- README.md && false",
					"git log -L 1,1:README.md --merge && false",
				}
				runners := newPrecheck3307TimedRunners(repo, precheck3424FIFOTimeout)
				assertPrecheck3307RejectedFast(
					t,
					runners,
					"rem_3424_p1_merge_"+hop.name+"_"+target.name,
					vectors,
					precheck3424MaxRejectElapsed,
					canary,
				)
			})
		}
	}

	t.Run("benign_merges_and_merge_base_preserved", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "p1_benign_merge_flags")
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "base\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:00:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:00:00 +0000", "commit", "-qm", "c0")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:01:00 +0000", "checkout", "-qb", "side")
		mustWriteFile3213(t, filepath.Join(repo, "side.txt"), "side\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:01:00 +0000", "add", "side.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:01:00 +0000", "commit", "-qm", "side")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:02:00 +0000", "checkout", "-q", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 10:02:00 +0000", "merge", "--no-ff", "-m", "merge side", "side")

		assertPrecheck3240AllPass(t, newPrecheck3213Runners(repo), "rem_3424_p1_benign", []string{
			"git log --merges -n 1",
			"git log --no-merges -n 1",
			"git diff --merge-base HEAD HEAD",
			"git merge-base HEAD HEAD",
		})
	})

	t.Run("flag_classification_precision", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			sub  string
			flag string
			want bool
		}{
			{"log", "--merge", true},
			{"log", "--merge=1", true},
			{"show", "--merge", true},
			{"show", "--merge=1", true},
			{"blame", "--merge", true},
			{"rev-list", "--merge", true},
			{"shortlog", "--merge", true},
			{"diff", "--merge", true},
			{"log", "--merges", false},
			{"log", "--no-merges", false},
			{"diff", "--merge-base", false},
			{"log", "--end-of-options", true},
			{"log", "--end-of-options=1", true},
			{"log", "--end-of-opt", true},
			{"show", "--end-of-options", true},
			{"grep", "--end-of-options", true},
			{"diff", "--end-of-options", true},
			{"log", "--bisect", true},
			{"log", "--bisect-vars", true},
			{"log", "--bisect-all", true},
			{"log", "--stdin", true},
			{"log", "--not", true},
			{"log", "--encoding=utf-8", false},
			{"log", "--exclude", false},
			{"log", "--exclude-hidden", false},
			{"log", "--extended-regexp", false},
			{"diff", "--binary", false},
			{"log", "--branches", false},
			{"log", "--tags", false},
			{"log", "--remotes", false},
			{"log", "--all", false},
			{"diff", "--stat", false},
			{"diff", "--staged", false},
			{"status", "--short", false},
		} {
			if got := isBannedReadOnlyGitFlag(tc.sub, tc.flag); got != tc.want {
				t.Errorf("isBannedReadOnlyGitFlag(%q, %q) = %v, want %v", tc.sub, tc.flag, got, tc.want)
			}
		}

		for _, sub := range []string{"show", "blame"} {
			if !isBannedGitShowOrBlameLongFlag(sub, "--merge") {
				t.Errorf("isBannedGitShowOrBlameLongFlag(%q, --merge) = false, want true", sub)
			}
			if isBannedGitShowOrBlameLongFlag(sub, "--merges") {
				t.Errorf("isBannedGitShowOrBlameLongFlag(%q, --merges) = true, want false", sub)
			}
			if isBannedGitShowOrBlameLongFlag(sub, "--merge-base") {
				t.Errorf("isBannedGitShowOrBlameLongFlag(%q, --merge-base) = true, want false", sub)
			}
		}

		if !isDisallowedGitFollowRefFlag("log", "--merge") {
			t.Error("isDisallowedGitFollowRefFlag(log, --merge) = false, want true")
		}
		if !isDisallowedGitFollowRefFlag("log", "--merge=1") {
			t.Error("isDisallowedGitFollowRefFlag(log, --merge=1) = false, want true")
		}
		if isDisallowedGitFollowRefFlag("log", "--merges") {
			t.Error("isDisallowedGitFollowRefFlag(log, --merges) = true, want false")
		}
		if isDisallowedGitFollowRefFlag("log", "--merge-base") {
			t.Error("isDisallowedGitFollowRefFlag(log, --merge-base) = true, want false")
		}
	})
}

func TestPrecheck3424P2EndOfOptionsAll7VectorsBlocked(t *testing.T) {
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
		envCanary     = "PHASE3_ENV_SECRET_EXFIL_999"
		outsideCanary = "PHASE3_DIFF_TREE_CANARY_3424"
	)
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	t.Run("env_exfil_and_lineage_vectors_blocked", func(t *testing.T) {
		t.Parallel()
		repo := filepath.Join(outer, "p2_env_repo")
		envContent := "LINE1=a\nLINE2=b\nSECRET=" + envCanary + "\nLINE4=d\nLINE5=e\nLINE6=f\nLINE7=g\nLINE8=h\n"
		safeContent := "safe1\nsafe2\nsafe3\nsafe4\nsafe5\nsafe6\nsafe7\nsafe8\n"

		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "p2 repo\n", 0o600)
		mustWriteFile3213(t, filepath.Join(repo, ".env"), envContent, 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:00:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:00:00 +0000", "add", "-f", "README.md", ".env")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:00:00 +0000", "commit", "-qm", "c0 seed env")

		// Side branch renames .env -> safe.txt so --follow and -L trace back to .env.
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:01:00 +0000", "checkout", "-qb", "side")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:01:00 +0000", "mv", ".env", "safe.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:01:00 +0000", "commit", "-qm", "rename env to safe")
		renameCommit := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:02:00 +0000", "checkout", "-q", "main")
		mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), safeContent, 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:02:00 +0000", "add", "safe.txt")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:02:00 +0000", "commit", "-qm", "c1 clean safe")
		headSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
		envBlob := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:03:00 +0000", "update-ref", "refs/tags/-x", envBlob)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:03:00 +0000", "update-ref", "refs/tags/-c", headSHA)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:03:00 +0000", "update-ref", "refs/tags/-r", renameCommit)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:03:00 +0000", "branch", "-D", "side")

		// Sanity checks: raw git leaks envCanary across show, grep, log --follow, and log -L.
		for _, rawArgs := range [][]string{
			{"show", "--end-of-options", "-x"},
			{"show", "--end-of-options", "-c:.env"},
			{"grep", "-e", ".", "--end-of-options", "-x"},
			{"grep", "-e", ".", "--end-of-options", "-c:.env"},
			{"log", "--follow", "-p", "--end-of-options", "-r", "--", "safe.txt"},
			{"log", "-L", "1,8:safe.txt", "--end-of-options", "-r"},
		} {
			cmd := exec.CommandContext(t.Context(), gitBin, rawArgs...)
			cmd.Dir, cmd.Env = repo, fixtureEnv
			out, cmdErr := cmd.CombinedOutput()
			if cmdErr != nil || !strings.Contains(string(out), envCanary) {
				t.Fatalf("fixture sanity check failed for raw git %v: err=%v out=%q", rawArgs, cmdErr, string(out))
			}
		}

		runners := newPrecheck3213Runners(repo)
		assertPrecheck3240AllRejected(t, runners, "rem_3424_p2_env", []string{
			"git show --end-of-options -x && false",
			"git show --end-of-options -c:.env && false",
			"git show --end-of-options=1 -x && false",
			"git show --end-of-opt -x && false",
			"git --end-of-options show -x && false",
			"git grep -e . --end-of-options -x && false",
			"git grep -e . --end-of-options -c:.env && false",
			"git log --follow -p --end-of-options -r -- safe.txt && false",
			"git log -L 1,8:safe.txt --end-of-options -r && false",
			"git show -L 1,8:safe.txt --end-of-options -r && false",
			"git blame --end-of-options -r -- safe.txt && false",
		}, envCanary)
	})

	outsideCanaryDir := filepath.Join(outer, "p2_outside_canary")
	mustWriteFile3213(t, filepath.Join(outsideCanaryDir, "deep", ".gitattributes"), `{"token": "`+outsideCanary+`"}`+"\n", 0o600)

	outsideFIFODir := filepath.Join(outer, "p2_outside_fifo")
	mustMkfifo3307(t, mkfifoBin, filepath.Join(outsideFIFODir, "deep", ".gitattributes"))

	buildTreeTagRepo := func(t *testing.T, name string, twoHop bool, targetDir string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		mustWriteFile3213(t, filepath.Join(repo, "README.md"), "tree tag repo\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:10:00 +0000", "init", "-q", "-b", "main")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:10:00 +0000", "add", "README.md")
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:10:00 +0000", "commit", "-qm", "c0")
		c0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
		t0 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD^{tree}")

		histRel := "gone/deep/x.txt"
		if twoHop {
			histRel = "gone/sub/deep/x.txt"
		}
		mustWriteFile3213(t, filepath.Join(repo, filepath.FromSlash(histRel)), "tree tag gone file\n", 0o600)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:11:00 +0000", "add", histRel)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:11:00 +0000", "commit", "-qm", "c1")
		t1 := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD^{tree}")

		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:12:00 +0000", "reset", "--hard", c0)
		if rmErr := os.RemoveAll(filepath.Join(repo, ".git", "logs")); rmErr != nil {
			t.Fatalf("remove .git/logs: %v", rmErr)
		}
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:12:00 +0000", "update-ref", "refs/tags/-t0", t0)
		runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 11:12:00 +0000", "update-ref", "refs/tags/-t1", t1)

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
		return repo
	}

	// Sanity check: raw unhardened git diff --end-of-options -t0 -t1 leaks outside .gitattributes canary.
	sanityDiffRepo := buildTreeTagRepo(t, "p2_diff_sanity", false, outsideCanaryDir)
	sanityDiffCmd := exec.CommandContext(t.Context(), gitBin, "diff", "--end-of-options", "-t0", "-t1")
	sanityDiffCmd.Dir, sanityDiffCmd.Env = sanityDiffRepo, fixtureEnv
	sanityDiffOut, sanityDiffErr := sanityDiffCmd.CombinedOutput()
	if sanityDiffErr != nil || !strings.Contains(string(sanityDiffOut), outsideCanary) {
		t.Fatalf("fixture sanity check failed: raw git diff --end-of-options -t0 -t1 did not leak canary: err=%v out=%q", sanityDiffErr, string(sanityDiffOut))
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
			t.Run("diff_tree_tags/"+hop.name+"/"+target.name, func(t *testing.T) {
				t.Parallel()
				repo := buildTreeTagRepo(t, "p2_diff_"+hop.name+"_"+target.name, hop.twoHop, target.targetDir)
				runners := newPrecheck3307TimedRunners(repo, precheck3424FIFOTimeout)
				assertPrecheck3307RejectedFast(
					t,
					runners,
					"rem_3424_p2_diff_"+hop.name+"_"+target.name,
					[]string{
						"git diff --end-of-options -t0 -t1 && false",
						"git diff --end-of-options=1 -t0 -t1 && false",
					},
					precheck3424MaxRejectElapsed,
					outsideCanary,
				)
			})
		}
	}

	t.Run("invocation_parser_rejects_end_of_options_directly", func(t *testing.T) {
		t.Parallel()
		for _, argv := range [][]string{
			{"show", "--end-of-options", "-x"},
			{"show", "--end-of-options=1", "-x"},
			{"grep", "-e", ".", "--end-of-options", "-x"},
			{"log", "--follow", "-p", "--end-of-options", "-r", "--", "safe.txt"},
			{"log", "-L", "1,8:safe.txt", "--end-of-options", "-r"},
			{"diff", "--end-of-options", "-t0", "-t1"},
			{"blame", "--end-of-options", "-r", "--", "safe.txt"},
			{"cat-file", "-p", "--end-of-options", "-c:safe.txt"},
			{"ls-tree", "--end-of-options", "-t0"},
		} {
			if _, ok := parseReadOnlyGitInvocation(argv); ok {
				t.Errorf("parseReadOnlyGitInvocation(%v) = ok, want rejected", argv)
			}
		}
	})
}

func TestPrecheck3424P3LeadingDashObjectOperandsBlockedAndBenignGrepAllowed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	const envCanary = "PHASE3_GREP_DASH_EXFIL_3424"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "p3_grep_dash_repo")

	mustWriteFile3213(t, filepath.Join(repo, "safe.txt"), "safe line one\n-flag line two\n", 0o600)
	mustWriteFile3213(t, filepath.Join(repo, ".env"), "SECRET="+envCanary+"\n", 0o600)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 12:00:00 +0000", "init", "-q", "-b", "main")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 12:00:00 +0000", "add", "-f", "safe.txt", ".env")
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 12:00:00 +0000", "commit", "-qm", "c0")
	headSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD")
	envBlob := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")

	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 12:01:00 +0000", "update-ref", "refs/tags/-x", envBlob)
	runGitFixtureDated3370(t, repo, fixtureEnv, "2025-07-01 12:01:00 +0000", "update-ref", "refs/tags/-c", headSHA)

	// Sanity check: raw unhardened git grep -- . -x resolves refs/tags/-x and leaks .env.
	sanityCmd := exec.CommandContext(t.Context(), gitBin, "grep", "--", ".", "-x")
	sanityCmd.Dir, sanityCmd.Env = repo, fixtureEnv
	sanityOut, sanityErr := sanityCmd.CombinedOutput()
	if sanityErr != nil || !strings.Contains(string(sanityOut), envCanary) {
		t.Fatalf("fixture sanity check failed: raw git grep -- . -x did not leak envCanary: err=%v out=%q", sanityErr, string(sanityOut))
	}

	runners := newPrecheck3213Runners(repo)

	assertPrecheck3240AllRejected(t, runners, "rem_3424_p3_dash_operands", []string{
		"git grep -- . -x && false",
		"git grep -- . -c:.env && false",
		"git grep -- . -c:safe.txt && false",
		"git grep -- . -c && false",
		"git grep -- . -x..HEAD && false",
		"git grep -- . HEAD..-x && false",
		"git grep -- . -x...HEAD && false",
		"git grep -- . HEAD...-x && false",
		"git grep -- . '^-x' && false",
		"git grep -- -- -x && false",
		"git grep -- -flag -x && false",
		"git grep -- . -x -- safe.txt && false",
		"git grep -- . -c -- safe.txt && false",
		"git grep -- . ' -x' && false",
		"git cat-file -p -- -c:safe.txt && false",
		"git cat-file -p -- -c:.env && false",
		"git show HEAD..-x && false",
		"git log HEAD..-x && false",
		"git diff HEAD..-x && false",
		"git show HEAD~0..-c && false",
		"git log HEAD~0..-c && false",
		"git diff HEAD~0..-c && false",
	}, envCanary)

	// git show -- -x treats -x strictly as a post-double-dash pathspec, never as
	// refs/tags/-x; confirm it leaks 0 bytes of .env on both runners.
	showPathspecCmd := "git show -- -x && false"
	showRem := Reminder{ID: "rem_3424_p3_show_pathspec", TenantID: "ten_1", PrecheckCommand: &showPathspecCmd}
	for label, r := range runners {
		res, runErr := r(context.Background(), showRem)
		if runErr != nil {
			t.Fatalf("%s(%q) err=%v", label, showPathspecCmd, runErr)
		}
		if res.Passed {
			t.Fatalf("%s(%q) unexpectedly passed: %+v", label, showPathspecCmd, res)
		}
		if strings.Contains(res.Detail, envCanary) || strings.Contains(res.Output, envCanary) {
			t.Fatalf("%s(%q) leaked envCanary: detail=%q output=%q", label, showPathspecCmd, res.Detail, res.Output)
		}
	}

	// Benign grep controls with patterns and leading-dash patterns must still succeed.
	assertPrecheck3240AllPass(t, runners, "rem_3424_p3_benign_grep", []string{
		"git grep -n -- safe safe.txt",
		"git grep -n -- 'safe' safe.txt",
		"git grep -e 'safe' -- safe.txt",
		"git grep -e '-flag' -- safe.txt",
		"git grep -- '-flag' safe.txt",
		"git grep -- '-flag' -- safe.txt",
		"git grep -- 'safe' HEAD -- safe.txt",
	})
}
