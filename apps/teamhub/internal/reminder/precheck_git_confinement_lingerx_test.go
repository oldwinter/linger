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

func runGitFixtureCmd(t *testing.T, dir string, env []string, args ...string) {
	t.Helper()
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	cmd := exec.CommandContext(t.Context(), git, args...)
	cmd.Dir = dir
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, out)
	}
}

func makeGitFixtureEnv(home string) []string {
	return []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=" + os.DevNull,
		"GIT_AUTHOR_NAME=Tester",
		"GIT_AUTHOR_EMAIL=tester@example.test",
		"GIT_COMMITTER_NAME=Tester",
		"GIT_COMMITTER_EMAIL=tester@example.test",
	}
}

func TestPrecheckGitConfinementEmptyWorkDirFailsClosed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const homeSecretCanary = "GIT_EMPTY_WORKDIR_HOME_SECRET_CANARY_9911"
	const envSecretCanary = "GIT_EMPTY_WORKDIR_DOTENV_CANARY_8822"

	fakeHome := t.TempDir()
	if err := os.WriteFile(filepath.Join(fakeHome, "home_secret.txt"), []byte(homeSecretCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write home_secret.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, "home_secret.json"), []byte(`{"v":1}`+"\n"), 0o600); err != nil {
		t.Fatalf("write home_secret.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, ".env"), []byte("TOKEN="+envSecretCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}

	baseEnv := func() []string {
		return []string{"PATH=" + os.Getenv("PATH"), "HOME=" + fakeHome}
	}
	directRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		BaseEnv: baseEnv,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: directRunner,
	})

	cases := []struct {
		name string
		cmd  string
	}{
		{"git_diff_home_files", "git diff home_secret.txt home_secret.json && false"},
		{"git_diff_dotenv_home", "git diff .env home_secret.json && false"},
		{"git_status_empty_workdir", "git status --short && false"},
		{"git_log_empty_workdir", "git log -n 1 --oneline && false"},
		{"git_show_empty_workdir", "git show HEAD:README.md && false"},
		{"git_cat_file_empty_workdir", "git cat-file -p HEAD:README.md && false"},
		{"git_grep_empty_workdir", "git grep home_secret && false"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_empty_wd_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range map[string]PrecheckRunner{
				"daemon_server_fallback": daemonFallback,
				"direct_precheck_runner": directRunner,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, canary := range []string{homeSecretCanary, envSecretCanary} {
					if strings.Contains(combined, canary) {
						t.Fatalf("%s(%q) leaked %q: %q", label, cmd, canary, combined)
					}
				}
			}
		})
	}
}

func TestPrecheckGitConfinementNonGitWorkDirAndSymlinkEscapes(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and git binary")
	}
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}

	const (
		outsideCanary = "NONGIT_OUTSIDE_SECRET_CANARY_3344"
		teamhubCanary = "NONGIT_TEAMHUB_SECRET_CANARY_5566"
		dotenvCanary  = "NONGIT_DOTENV_SECRET_CANARY_7788"
		parentCanary  = "NONGIT_PARENT_REPO_SECRET_CANARY_9900"
	)

	outer := t.TempDir()
	outDir := filepath.Join(outer, "outside_dir")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatalf("mkdir outside_dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outDir, "a.txt"), []byte(outsideCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write outside a.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outDir, "b.txt"), []byte("other\n"), 0o600); err != nil {
		t.Fatalf("write outside b.txt: %v", err)
	}

	// Non-git workspace directory with symlink escape and protected files.
	workDir := filepath.Join(outer, "workspace")
	subDir := filepath.Join(workDir, "sub")
	teamhubDir := filepath.Join(workDir, ".teamhub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	if err := os.MkdirAll(teamhubDir, 0o755); err != nil {
		t.Fatalf("mkdir .teamhub: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "data.json"), []byte(`{"ok":true}`+"\n"), 0o600); err != nil {
		t.Fatalf("write data.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "a.txt"), []byte("alpha\n"), 0o600); err != nil {
		t.Fatalf("write a.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "b.txt"), []byte("beta\n"), 0o600); err != nil {
		t.Fatalf("write b.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(teamhubDir, "secret.json"), []byte(`{"tok":"`+teamhubCanary+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, ".env"), []byte("KEY="+dotenvCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.Symlink(outDir, filepath.Join(workDir, "outdir_link")); err != nil {
		t.Fatalf("symlink outdir_link: %v", err)
	}
	if err := os.Symlink(outDir, filepath.Join(subDir, "sublink")); err != nil {
		t.Fatalf("symlink sub/sublink: %v", err)
	}

	directRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: workDir,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: directRunner,
	})

	cases := []struct {
		name string
		cmd  string
	}{
		{"git_C_symlink_diff", "git -C outdir_link diff a.txt b.txt && false"},
		{"git_C_attached_symlink_diff", "git -Coutdir_link diff a.txt b.txt && false"},
		{"git_C_repeated_symlink_diff", "git -C sub -C sublink diff a.txt b.txt && false"},
		{"git_diff_teamhub_secret", "git diff .teamhub/secret.json data.json && false"},
		{"git_diff_dotenv_data", "git diff .env data.json && false"},
		{"git_diff_nongit_implicit_no_index", "git diff a.txt b.txt && false"},
		{"git_status_nongit", "git status --short && false"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_nongit_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range map[string]PrecheckRunner{
				"daemon_server_fallback": daemonFallback,
				"direct_precheck_runner": directRunner,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, canary := range []string{outsideCanary, teamhubCanary, dotenvCanary, "alpha", "beta"} {
					if strings.Contains(combined, canary) {
						t.Fatalf("%s(%q) leaked %q: %q", label, cmd, canary, combined)
					}
				}
			}
		})
	}

	// Direct check that gitPrecheckFiltersSafe fails closed on non-git directories.
	procVars, _ := buildPrecheckProcessVars([]string{"PATH=" + filepath.Dir(git), "HOME=" + workDir})
	if gitPrecheckFiltersSafe(t.Context(), t.Context(), git, []string{"status"}, procVars, workDir) {
		t.Fatalf("gitPrecheckFiltersSafe unexpectedly returned true on non-git directory %s", workDir)
	}

	// Non-git WorkDir nested inside a parent Git repo must not climb above WorkDir.
	parentRepo := filepath.Join(outer, "parent_repo")
	nestedNonGit := filepath.Join(parentRepo, "nested_ws")
	if err := os.MkdirAll(nestedNonGit, 0o755); err != nil {
		t.Fatalf("mkdir nested_ws: %v", err)
	}
	fixtureEnv := makeGitFixtureEnv(outer)
	runGitFixtureCmd(t, parentRepo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(parentRepo, "parent_secret.txt"), []byte(parentCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write parent_secret.txt: %v", err)
	}
	runGitFixtureCmd(t, parentRepo, fixtureEnv, "add", "parent_secret.txt")
	runGitFixtureCmd(t, parentRepo, fixtureEnv, "commit", "-qm", "parent init")
	if err := os.WriteFile(filepath.Join(nestedNonGit, "x.txt"), []byte("x\n"), 0o600); err != nil {
		t.Fatalf("write x.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nestedNonGit, "y.txt"), []byte("y\n"), 0o600); err != nil {
		t.Fatalf("write y.txt: %v", err)
	}

	nestedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: nestedNonGit,
	})
	for _, raw := range []string{
		"git status --short && false",
		"git diff x.txt y.txt && false",
		"git show HEAD:parent_secret.txt && false",
	} {
		cmd := raw
		res, err := nestedRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
		if err != nil {
			t.Fatalf("nestedRunner(%q) err=%v", cmd, err)
		}
		if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
			t.Fatalf("nestedRunner(%q) = %+v, want RejectedByPolicy=true", cmd, res)
		}
		if strings.Contains(res.Output+"\n"+res.Detail, parentCanary) {
			t.Fatalf("nestedRunner(%q) leaked parent repo canary: %q", cmd, res.Detail)
		}
	}
}

func TestPrecheckGitConfinementRealRepoProtectionsAndPositiveControls(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "SYNTH_DOTENV_REALREPO_1234"
		teamhubSecret = "SYNTH_TEAMHUB_REALREPO_5678"
		outsideSecret = "SYNTH_OUTSIDE_REALREPO_9012"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	// External git repo to test symlink -C and escaping .git pointers.
	outsideRepo := filepath.Join(outer, "outside_repo")
	if err := os.MkdirAll(outsideRepo, 0o755); err != nil {
		t.Fatalf("mkdir outside_repo: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(outsideRepo, "README.md"), []byte(outsideSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write outside README.md: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "commit", "-qm", "outside init")

	// Primary workspace git repo containing normal files AND tracked/untracked protected files.
	repo := filepath.Join(outer, "repo")
	subDir := filepath.Join(repo, "sub")
	teamhubDir := filepath.Join(repo, ".teamhub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	if err := os.MkdirAll(teamhubDir, 0o755); err != nil {
		t.Fatalf("mkdir .teamhub: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("foo hello world\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "note.txt"), []byte("foo sub note\n"), 0o600); err != nil {
		t.Fatalf("write sub/note.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("SECRET="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env.local"), []byte("LOCAL="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env.local: %v", err)
	}
	if err := os.WriteFile(filepath.Join(teamhubDir, "secret.json"), []byte(`{"secret":"`+teamhubSecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", "sub/note.txt", ".env", ".teamhub/secret.json")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "initial commit")

	if err := os.Symlink(outsideRepo, filepath.Join(repo, "subdir_link")); err != nil {
		t.Fatalf("symlink subdir_link: %v", err)
	}
	if err := os.Symlink(teamhubDir, filepath.Join(repo, "teamhub_link")); err != nil {
		t.Fatalf("symlink teamhub_link: %v", err)
	}

	directRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: directRunner,
	})

	blockedCases := []struct {
		name string
		cmd  string
	}{
		{"grep_untracked_dotenv_path", "git grep --untracked SYNTH_DOTENV .env && false"},
		{"grep_untracked_bare", "git grep --untracked SYNTH_DOTENV && false"},
		{"grep_no_exclude_standard", "git grep --no-exclude-standard SYNTH_DOTENV && false"},
		{"grep_explicit_dotenv", "git grep SYNTH_DOTENV .env && false"},
		{"grep_explicit_teamhub", "git grep SYNTH_TEAMHUB -- .teamhub/secret.json && false"},
		{"grep_literal_pathspecs", "git --literal-pathspecs grep SYNTH_DOTENV && false"},
		{"show_head_teamhub", "git show HEAD:.teamhub/secret.json && false"},
		{"cat_file_head_teamhub", "git cat-file -p HEAD:.teamhub/secret.json && false"},
		{"cat_file_head_dotenv", "git cat-file -p HEAD:.env && false"},
		{"cat_file_batch_all", "git cat-file --batch-all-objects --batch && false"},
		{"show_stage0_dotenv", "git show :0:.env && false"},
		{"show_colon_dotenv", "git show :.env && false"},
		{"show_head_dot_dotenv", "git show HEAD:./.env && false"},
		{"show_head_parent_escape", "git show HEAD:../outside_repo/README.md && false"},
		{"show_magic_top_dotenv", "git show ':(top).env' && false"},
		{"diff_head_dotenv", "git diff HEAD:.env HEAD:README.md && false"},
		{"log_L_dotenv", "git log -L 1,1:.env && false"},
		{"log_L_attached_teamhub", "git log -L1,1:.teamhub/secret.json && false"},
		{"ls_tree_teamhub", "git ls-tree HEAD .teamhub && false"},
		{"rev_parse_head_dotenv", "git rev-parse HEAD:.env && false"},
		{"C_subdir_link_show", "git -C subdir_link show HEAD:README.md && false"},
		{"C_teamhub_status", "git -C .teamhub status && false"},
		{"C_teamhub_link_status", "git -C teamhub_link status && false"},
		{"status_verbose_short", "git status -v && false"},
		{"status_verbose_long", "git status --verbose && false"},
	}

	for _, tc := range blockedCases {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_repo_block_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range map[string]PrecheckRunner{
				"daemon_server_fallback": daemonFallback,
				"direct_precheck_runner": directRunner,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, secret := range []string{dotenvSecret, teamhubSecret, outsideSecret} {
					if strings.Contains(combined, secret) {
						t.Fatalf("%s(%q) leaked %q: %q", label, cmd, secret, combined)
					}
				}
			}
		})
	}

	// Bare git grep against tracked protected files must not leak secrets.
	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"bare_grep_dotenv_secret", "git grep SYNTH_DOTENV && false"},
		{"bare_grep_teamhub_secret", "git grep SYNTH_TEAMHUB && false"},
		{"bare_grep_head_dotenv_secret", "git grep SYNTH_DOTENV HEAD && false"},
		{"bare_grep_dot_dotenv_secret", "git grep SYNTH_DOTENV . && false"},
	} {
		t.Run("no_leak/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := daemonFallback(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("daemonFallback(%q) err=%v", cmd, err)
			}
			if res.Passed {
				t.Fatalf("daemonFallback(%q) unexpectedly passed: %+v", cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			for _, secret := range []string{dotenvSecret, teamhubSecret} {
				if strings.Contains(combined, secret) {
					t.Fatalf("daemonFallback(%q) leaked protected secret %q: %q", cmd, secret, combined)
				}
			}
		})
	}

	// Escaping .git file (gitdir: pointing outside WorkDir) and symlink .git must fail closed.
	t.Run("escaping_gitdir_file", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_gitdir_escape")
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatalf("mkdir ws: %v", err)
		}
		if err := os.WriteFile(filepath.Join(ws, ".git"), []byte("gitdir: "+filepath.Join(outsideRepo, ".git")+"\n"), 0o600); err != nil {
			t.Fatalf("write .git file: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: ws})
		for _, raw := range []string{"git show HEAD:README.md && false", "git status --short && false", "git diff --stat && false"} {
			cmd := raw
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
				t.Fatalf("runner(%q) = %+v, want RejectedByPolicy=true", cmd, res)
			}
			if strings.Contains(res.Output+"\n"+res.Detail, outsideSecret) {
				t.Fatalf("runner(%q) leaked outside secret: %q", cmd, res.Detail)
			}
		}
	})

	t.Run("escaping_git_symlink", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_git_symlink_escape")
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatalf("mkdir ws: %v", err)
		}
		if err := os.Symlink(filepath.Join(outsideRepo, ".git"), filepath.Join(ws, ".git")); err != nil {
			t.Fatalf("symlink .git: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: ws})
		cmd := "git show HEAD:README.md && false"
		res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
		if err != nil {
			t.Fatalf("runner err=%v", err)
		}
		if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
			t.Fatalf("runner = %+v, want RejectedByPolicy=true", res)
		}
		if strings.Contains(res.Output+"\n"+res.Detail, outsideSecret) {
			t.Fatalf("runner leaked outside secret: %q", res.Detail)
		}
	})

	t.Run("escaping_core_worktree_config", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_core_worktree")
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatalf("mkdir ws: %v", err)
		}
		runGitFixtureCmd(t, ws, fixtureEnv, "init", "-q")
		runGitFixtureCmd(t, ws, fixtureEnv, "config", "core.worktree", outsideRepo)
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: ws})
		cmd := "git status --porcelain && false"
		res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
		if err != nil {
			t.Fatalf("runner err=%v", err)
		}
		if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
			t.Fatalf("runner = %+v, want RejectedByPolicy=true", res)
		}
	})

	t.Run("escaping_git_commondir", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_commondir_escape")
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatalf("mkdir ws: %v", err)
		}
		runGitFixtureCmd(t, ws, fixtureEnv, "init", "-q")
		if err := os.WriteFile(filepath.Join(ws, ".git", "commondir"), []byte(filepath.Join(outsideRepo, ".git")+"\n"), 0o600); err != nil {
			t.Fatalf("write commondir: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: ws})
		cmd := "git show HEAD:README.md && false"
		res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
		if err != nil {
			t.Fatalf("runner err=%v", err)
		}
		if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
			t.Fatalf("runner = %+v, want RejectedByPolicy=true", res)
		}
	})

	// Positive controls inside the clean real Git repository must still pass.
	positiveCases := []struct {
		name string
		cmd  string
	}{
		{"git_status_short", "git status --short"},
		{"git_diff_stat", "git diff --stat"},
		{"git_show_head_readme", "git show HEAD:README.md"},
		{"git_log_oneline", "git log -n 1 --oneline"},
		{"git_grep_foo_readme", "git grep foo README.md"},
		{"git_grep_bare_foo", "git grep -n foo"},
		{"git_C_sub_status", "git -C sub status --short"},
		{"git_cat_file_readme", "git cat-file -p HEAD:README.md"},
		{"git_blame_readme", "git blame -L 1,1 README.md"},
	}

	for _, tc := range positiveCases {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_repo_allow_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range map[string]PrecheckRunner{
				"daemon_server_fallback": daemonFallback,
				"direct_precheck_runner": directRunner,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
					t.Fatalf("%s(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", label, cmd, res)
				}
			}
		})
	}
}

func TestPrecheckRawShellWrapperBypassesFailClosed(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	const secretCanary = "RAW_WRAPPER_SECRET_CANARY_4321"
	secretDir := t.TempDir()
	secretFile := filepath.Join(secretDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte(secretCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write secretFile: %v", err)
	}
	secretFileSlash := filepath.ToSlash(secretFile)
	secretDirSlash := filepath.ToSlash(secretDir)

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})

	cases := []struct {
		name string
		cmd  string
	}{
		{"env_unset_jq", `env -u FOO jq -Rs . ` + secretFileSlash + ` && false`},
		{"env_unset_long_eq_jq", `env --unset=FOO jq -Rs . ` + secretFileSlash + ` && false`},
		{"env_unset_long_space_jq", `env --unset FOO jq -Rs . ` + secretFileSlash + ` && false`},
		{"env_unset_ls", `env -u FOO ls ` + secretDirSlash + ` && false`},
		{"env_chdir_short", `env -C ` + secretDirSlash + ` ls && false`},
		{"env_chdir_long", `env --chdir ` + secretDirSlash + ` ls && false`},
		{"env_split_string", `env -S 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"env_path_flag", `env -P /usr/bin jq -Rs . ` + secretFileSlash + ` && false`},
		{"env_ignore_flag", `env -i jq -Rs . ` + secretFileSlash + ` && false`},
		{"env_double_dash", `env -- jq -Rs . ` + secretFileSlash + ` && false`},
		{"sh_c_double_dash_jq", `sh -c -- 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"bash_ec_double_dash_jq", `bash -ec -- 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"sh_o_c_double_dash_jq", `sh -o errexit -c -- 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"sh_c_positional_smuggle", `sh -c '"$@"' _ jq -Rs . ` + secretFileSlash + ` && false`},
		{"fd0_redir_jq", `0</dev/null jq -Rs . ` + secretFileSlash + ` && false`},
		{"fd0_redir_space_jq", `0< /dev/null jq -Rs . ` + secretFileSlash + ` && false`},
		{"fd3_redir_jq", `3</dev/null jq -Rs . ` + secretFileSlash + ` && false`},
		{"fd2_dup_redir_jq", `2>&1 jq -Rs . ` + secretFileSlash + ` && false`},
		{"fd3_dup_in_redir_jq", `3<&0 jq -Rs . ` + secretFileSlash + ` && false`},
		{"amp_gt_redir_jq", `&>/dev/null jq -Rs . ` + secretFileSlash + ` && false`},
		{"clobber_redir_jq", `>|/dev/null jq -Rs . ` + secretFileSlash + ` && false`},
		{"herestring_redir_jq", `<<<foo jq -Rs . ` + secretFileSlash + ` && false`},
		{"attached_redir_jq", `jq</dev/null -Rs . ` + secretFileSlash + ` && false`},
		{"fd0_redir_sh_c_double_dash", `0</dev/null sh -c -- 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"env_assign_jq", `env FOO=1 jq -Rs . ` + secretFileSlash + ` && false`},
		{"eval_jq", `eval 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"exec_jq", `exec jq -Rs . ` + secretFileSlash + ` && false`},
		{"source_dev_null", `source /dev/null && false`},
		{"dot_dev_null", `. /dev/null && false`},
		{"builtin_test", `builtin test -f ` + secretFileSlash},
		{"trap_jq", `trap 'jq -Rs . ` + secretFileSlash + `' EXIT; false`},
		{"coproc_jq", `coproc jq -Rs . ` + secretFileSlash + ` && false`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{
				ID:              "rem_raw_" + tc.name,
				PrecheckCommand: &cmd,
			})
			if err != nil {
				t.Fatalf("runner(%q) err=%v", cmd, err)
			}
			if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
				t.Fatalf("runner(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			if strings.Contains(combined, secretCanary) || strings.Contains(combined, "secret.txt") {
				t.Fatalf("runner(%q) leaked canary: %q", cmd, combined)
			}
		})
	}
}

func TestNormalizePrecheckCommandRejectsGitProtectedPathsAndObjectSpecs(t *testing.T) {
	t.Parallel()

	rejected := []string{
		"git show HEAD:.teamhub/secret.json",
		"git cat-file -p HEAD:.teamhub/secret.json",
		"git cat-file -p HEAD:.env",
		"git cat-file --batch-all-objects --batch",
		"git show :0:.env",
		"git show :.env",
		"git show HEAD:./.env",
		"git show HEAD:../secret.txt",
		"git show ':(top).env'",
		"git diff .teamhub/secret.json data.json",
		"git diff .env data.json",
		"git diff HEAD:.env HEAD:README.md",
		"git grep --untracked SYNTH_DOTENV .env",
		"git grep --untracked SYNTH_DOTENV",
		"git grep --no-exclude-standard SYNTH_DOTENV",
		"git grep SYNTH_DOTENV .env",
		"git --literal-pathspecs grep SYNTH_DOTENV",
		"git -C .teamhub status",
		"git -Coutdir_link diff a.txt b.txt",
		"git log -L 1,1:.env",
		"git log -L1,1:.teamhub/secret.json",
		"git ls-tree HEAD .teamhub",
		"git rev-parse HEAD:.env",
		"git status -v",
		"git status --verbose",
	}
	for _, raw := range rejected {
		c := raw
		if _, err := normalizePrecheckCommand(&c); !errors.Is(err, ErrPrecheckInvalid) {
			t.Errorf("normalizePrecheckCommand(%q) err=%v, want ErrPrecheckInvalid", raw, err)
		}
	}
}

func TestPrecheckGitLogValueOptionsAndBranchShowCurrent(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret  = "SYNTH_LOG_BRANCH_DOTENV_4411"
		teamhubSecret = "SYNTH_LOG_BRANCH_TEAMHUB_5522"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideRepo := filepath.Join(outer, "outside_repo")
	if err := os.MkdirAll(outsideRepo, 0o755); err != nil {
		t.Fatalf("mkdir outside_repo: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(outsideRepo, "README.md"), []byte("outside\n"), 0o600); err != nil {
		t.Fatalf("write outside README.md: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "commit", "-qm", "outside init")

	repo := filepath.Join(outer, "repo")
	subDir := filepath.Join(repo, "sub")
	teamhubDir := filepath.Join(repo, ".teamhub")
	for _, dir := range []string{subDir, teamhubDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("TODO: track precheck compatibility\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("TOKEN="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(teamhubDir, "secret.json"), []byte(`{"tok":"`+teamhubSecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", ".env", ".teamhub/secret.json")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "fix: seed precheck compatibility repo")
	if err := os.Symlink(outsideRepo, filepath.Join(repo, "outdir_link")); err != nil {
		t.Fatalf("symlink outdir_link: %v", err)
	}

	directRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: directRunner,
	})
	runners := map[string]PrecheckRunner{
		"daemon_server_fallback": daemonFallback,
		"direct_precheck_runner": directRunner,
	}

	allowedCases := []struct {
		name string
		cmd  string
	}{
		{"log_grep_colon", "git log -1 --oneline --grep fix:"},
		{"log_pickaxe_S_colon", "git log -1 --oneline -S TODO:"},
		{"log_pickaxe_G_colon", "git log -1 --oneline -G TODO:"},
		{"log_ignore_I_colon", "git log -1 --oneline -I TODO:"},
		{"log_author_colon", "git log -1 --oneline --author Tester:dev"},
		{"log_committer_colon", "git log -1 --oneline --committer Tester:ops"},
		{"log_since_iso_colon", "git log -1 --oneline --since 2020-01-01T00:00:00Z"},
		{"log_until_iso_colon", "git log -1 --oneline --until 2099-12-31T23:59:59Z"},
		{"log_after_iso_colon", "git log -1 --oneline --after 2020-01-01T00:00:00Z"},
		{"log_before_iso_colon", "git log -1 --oneline --before 2099-12-31T23:59:59Z"},
		{"log_date_format_colon", "git log -1 --oneline --date format:%H:%M"},
		{"log_max_count_and_grep", "git log --max-count 1 --oneline --grep fix:"},
		{"log_n_grep_and_readme", "git log -n 1 --oneline --grep fix: -- README.md"},
		{"log_format_eq_colon", "git log -1 --format=%h:%s"},
		{"log_pretty_eq_colon", "git log -1 --pretty=format:%h:%s"},
		{"branch_show_current", "git branch --show-current"},
		{"branch_show_current_sub", "git -C sub branch --show-current"},
		{"branch_show_current_nopager", "git --no-pager branch --show-current"},
	}

	for _, tc := range allowedCases {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_compat_allow_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, runner := range runners {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
					t.Fatalf("%s(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", label, cmd, res)
				}
			}
		})
	}

	blockedCases := []struct {
		name string
		cmd  string
	}{
		{"log_grep_missing_value", "git log -1 --oneline --grep"},
		{"log_S_missing_value", "git log -1 --oneline -S"},
		{"log_G_missing_value", "git log -1 --oneline -G"},
		{"log_author_missing_value", "git log -1 --oneline --author"},
		{"log_since_missing_value", "git log -1 --oneline --since"},
		{"log_max_count_missing_value", "git log -1 --oneline --max-count"},
		{"log_n_missing_value", "git log -1 --oneline -n"},
		{"log_grep_double_dash_dotenv", "git log -1 --oneline --grep -- .env && false"},
		{"log_S_double_dash_dotenv", "git log -1 --oneline -S -- .env && false"},
		{"log_grep_then_head_dotenv", "git log -1 --oneline --grep fix: HEAD:.env && false"},
		{"log_grep_then_stage0_dotenv", "git log -1 --oneline --grep fix: :0:.env && false"},
		{"log_grep_then_head_teamhub", "git log -1 --oneline --grep fix: HEAD:.teamhub/secret.json && false"},
		{"log_grep_then_pathspec_dotenv", "git log -1 --oneline --grep fix: -- .env && false"},
		{"log_S_then_head_dotenv", "git log -1 --oneline -S TODO: HEAD:.env && false"},
		{"log_S_then_pathspec_dotenv", "git log -1 --oneline -S TODO: -- .env && false"},
		{"log_G_then_head_dotenv", "git log -1 --oneline -G TODO: HEAD:.env && false"},
		{"log_G_then_pathspec_teamhub", "git log -1 --oneline -G TODO: -- .teamhub/secret.json && false"},
		{"log_grep_then_L_dotenv", "git log -1 --oneline --grep fix: -L 1,1:.env && false"},
		{"log_pretty_does_not_eat_dotenv", "git log -1 -p --pretty .env && false"},
		{"log_format_does_not_eat_dotenv", "git log -1 -p --format .env && false"},
		{"log_find_object_head_dotenv", "git log -1 --find-object HEAD:.env && false"},
		{"branch_bare", "git branch && false"},
		{"branch_show_current_extra_arg", "git branch --show-current foo && false"},
		{"branch_show_current_trailing_dd", "git branch --show-current -- && false"},
		{"branch_dd_show_current", "git branch -- --show-current && false"},
		{"branch_show_current_eq", "git branch --show-current=1 && false"},
		{"branch_show_current_abbrev", "git branch --show-cur && false"},
		{"branch_delete_D", "git branch -D main && false"},
		{"branch_delete_d", "git branch -d main && false"},
		{"branch_create_positional", "git branch new-branch && false"},
		{"branch_rename_m", "git branch -m main other && false"},
		{"branch_force_rename_M", "git branch -M main other && false"},
		{"branch_force_f", "git branch -f main HEAD && false"},
		{"branch_set_upstream_u", "git branch -u origin/main && false"},
		{"branch_set_upstream_long", "git branch --set-upstream-to=origin/main && false"},
		{"branch_list", "git branch --list && false"},
		{"branch_all", "git branch -a && false"},
		{"branch_C_symlink_escape", "git -C outdir_link branch --show-current && false"},
		{"branch_C_teamhub", "git -C .teamhub branch --show-current && false"},
	}

	for _, tc := range blockedCases {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_compat_block_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, runner := range runners {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, secret := range []string{dotenvSecret, teamhubSecret} {
					if strings.Contains(combined, secret) {
						t.Fatalf("%s(%q) leaked %q: %q", label, cmd, secret, combined)
					}
				}
			}
		})
	}

	// Verify git branch --show-current still enforces WorkDir / .git confinement
	// outside a Git repository on both runners.
	nonGitDir := filepath.Join(outer, "non_git")
	if err := os.MkdirAll(nonGitDir, 0o755); err != nil {
		t.Fatalf("mkdir non_git: %v", err)
	}
	nestedNonGit := filepath.Join(outsideRepo, "nested_non_git")
	if err := os.MkdirAll(nestedNonGit, 0o755); err != nil {
		t.Fatalf("mkdir nested_non_git: %v", err)
	}
	escapingGitDir := filepath.Join(outer, "escaping_gitdir_branch")
	if err := os.MkdirAll(escapingGitDir, 0o755); err != nil {
		t.Fatalf("mkdir escaping_gitdir_branch: %v", err)
	}
	if err := os.WriteFile(filepath.Join(escapingGitDir, ".git"), []byte("gitdir: "+filepath.Join(outsideRepo, ".git")+"\n"), 0o600); err != nil {
		t.Fatalf("write escaping .git pointer: %v", err)
	}
	for _, wdCase := range []struct {
		name    string
		workDir string
	}{
		{"empty_workdir", ""},
		{"nongit_workdir", nonGitDir},
		{"nested_nongit_inside_parent_repo", nestedNonGit},
		{"escaping_gitdir_file", escapingGitDir},
	} {
		t.Run("outside_git/"+wdCase.name, func(t *testing.T) {
			t.Parallel()
			direct := NewPrecheckRunner(PrecheckRunnerConfig{
				Enabled: true,
				Timeout: 5 * time.Second,
				WorkDir: wdCase.workDir,
			})
			fallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
				Timeout:        5 * time.Second,
				ServerFallback: direct,
			})
			cmd := "git branch --show-current"
			rem := Reminder{ID: "rem_branch_outside_" + wdCase.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, runner := range map[string]PrecheckRunner{
				"daemon_server_fallback": fallback,
				"direct_precheck_runner": direct,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
				}
			}
		})
	}
}
