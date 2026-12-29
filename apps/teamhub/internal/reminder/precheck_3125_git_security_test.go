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

func TestPrecheck3125Finding3GitConfigFileReadingKeysBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const canary = "OUTSIDE_GIT_CONFIG_SECRET_CANARY_3125"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideSecret := filepath.Join(outer, "outside_secret.txt")
	if err := os.WriteFile(outsideSecret, []byte(canary+"\nsecond line\n"), 0o600); err != nil {
		t.Fatalf("write outsideSecret: %v", err)
	}
	outsideIncludeCfg := filepath.Join(outer, "outside_include.cfg")
	if err := os.WriteFile(outsideIncludeCfg, []byte("[blame]\n\tignoreRevsFile = "+outsideSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write outsideIncludeCfg: %v", err)
	}

	newRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		if err := os.MkdirAll(repo, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", name, err)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
		if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("line one\n"), 0o600); err != nil {
			t.Fatalf("write README.md: %v", err)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")
		return repo
	}

	cases := []struct {
		name      string
		configure func(t *testing.T, repo string)
		cmd       string
	}{
		{
			name: "blame_ignoreRevsFile",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "blame.ignoreRevsFile", outsideSecret)
			},
			cmd: "git blame README.md && false",
		},
		{
			name: "mailmap_file",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "mailmap.file", outsideSecret)
			},
			cmd: "git log -1 && false",
		},
		{
			name: "mailmap_blob",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "mailmap.blob", "HEAD:README.md")
			},
			cmd: "git log -1 && false",
		},
		{
			name: "diff_orderFile",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "diff.orderFile", outsideSecret)
				if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("line two\n"), 0o600); err != nil {
					t.Fatalf("update README.md: %v", err)
				}
			},
			cmd: "git diff && false",
		},
		{
			name: "core_excludesFile",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.excludesFile", outsideSecret)
			},
			cmd: "git status --short && false",
		},
		{
			name: "core_attributesFile",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "core.attributesFile", outsideSecret)
			},
			cmd: "git diff && false",
		},
		{
			name: "commit_template",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "commit.template", outsideSecret)
			},
			cmd: "git status --short && false",
		},
		{
			name: "include_path_raw_secret",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "include.path", outsideSecret)
			},
			cmd: "git status --short && false",
		},
		{
			name: "include_path_valid_cfg",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "include.path", outsideIncludeCfg)
			},
			cmd: "git blame README.md && false",
		},
		{
			name: "worktree_config_blame_ignoreRevsFile",
			configure: func(t *testing.T, repo string) {
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "extensions.worktreeConfig", "true")
				runGitFixtureCmd(t, repo, fixtureEnv, "config", "--worktree", "blame.ignoreRevsFile", outsideSecret)
			},
			cmd: "git blame README.md && false",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			repo := newRepo(t, "repo_"+tc.name)
			tc.configure(t, repo)
			r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
			cmd := tc.cmd
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, tc.name, cmd, res, err, canary)
		})
	}

	// Clean repository without malicious config keys must still allow git blame/diff/log/status.
	t.Run("positive_clean_repo", func(t *testing.T) {
		t.Parallel()
		repo := newRepo(t, "repo_clean")
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
		for _, raw := range []string{"git blame README.md", "git diff", "git log -1", "git status --short"} {
			cmd := raw
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("clean repo %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		}
	})
}

func TestPrecheck3125Finding4GitGrepWorkingTreeSymlinkAndHardlinkBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dirSymlinkCanary = "DIR_SYMLINK_LEAK_CANARY_3125"
		fileLinkCanary   = "FILE_LINK_LEAK_CANARY_3125"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	outsideDir := filepath.Join(outer, "outside_dir")
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside_dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outsideDir, "note.txt"), []byte(dirSymlinkCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write outside note.txt: %v", err)
	}
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte(fileLinkCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write outside secret.txt: %v", err)
	}

	makeTrackedRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		if err := os.MkdirAll(filepath.Join(repo, "sub"), 0o755); err != nil {
			t.Fatalf("mkdir %s/sub: %v", name, err)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
		if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("hello confined readme\n"), 0o600); err != nil {
			t.Fatalf("write README.md: %v", err)
		}
		if err := os.WriteFile(filepath.Join(repo, "sub", "note.txt"), []byte("hello sub note\n"), 0o600); err != nil {
			t.Fatalf("write sub/note.txt: %v", err)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md", "sub/note.txt")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "init")
		return repo
	}

	t.Run("tracked_dir_replaced_with_symlink_outside", func(t *testing.T) {
		t.Parallel()
		repo := makeTrackedRepo(t, "repo_dir_symlink")
		if err := os.RemoveAll(filepath.Join(repo, "sub")); err != nil {
			t.Fatalf("remove sub: %v", err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(repo, "sub")); err != nil {
			t.Fatalf("symlink sub: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
		cmd := "git grep " + dirSymlinkCanary + " && false"
		res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
		assertPrecheck3125RejectedZeroLeak(t, "tracked_dir_symlink", cmd, res, err, dirSymlinkCanary)
	})

	t.Run("tracked_file_replaced_with_symlink_outside", func(t *testing.T) {
		t.Parallel()
		repo := makeTrackedRepo(t, "repo_file_symlink")
		notePath := filepath.Join(repo, "sub", "note.txt")
		if err := os.Remove(notePath); err != nil {
			t.Fatalf("remove note.txt: %v", err)
		}
		if err := os.Symlink(outsideFile, notePath); err != nil {
			t.Fatalf("symlink note.txt: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
		for _, raw := range []string{"git grep " + fileLinkCanary + " && false", "git diff && false"} {
			cmd := raw
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, "tracked_file_symlink", cmd, res, err, fileLinkCanary)
		}
	})

	t.Run("tracked_file_replaced_with_hardlink_outside", func(t *testing.T) {
		t.Parallel()
		repo := makeTrackedRepo(t, "repo_file_hardlink")
		notePath := filepath.Join(repo, "sub", "note.txt")
		if err := os.Remove(notePath); err != nil {
			t.Fatalf("remove note.txt: %v", err)
		}
		if err := os.Link(outsideFile, notePath); err != nil {
			t.Fatalf("hardlink note.txt: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
		for _, raw := range []string{
			"git grep " + fileLinkCanary + " && false",
			"git diff && false",
			"git blame sub/note.txt && false",
		} {
			cmd := raw
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3125RejectedZeroLeak(t, "tracked_file_hardlink", cmd, res, err, fileLinkCanary)
		}
	})

	t.Run("positive_untracked_symlink_does_not_break_clean_tracked_grep", func(t *testing.T) {
		t.Parallel()
		repo := makeTrackedRepo(t, "repo_untracked_link_ok")
		if err := os.Symlink(outsideDir, filepath.Join(repo, "untracked_link")); err != nil {
			t.Fatalf("symlink untracked_link: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
		for _, raw := range []string{"git grep hello", "git diff", "git blame README.md"} {
			cmd := raw
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("positive %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		}
	})
}

func TestPrecheck3125Finding5NestedGitDirSymlinksAndHardlinksBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks, hardlinks, and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const outsideCanary = "OUTSIDE_GIT_REPO_NESTED_CANARY_3125"
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideRepo := filepath.Join(outer, "outside_repo")
	if err := os.MkdirAll(outsideRepo, 0o755); err != nil {
		t.Fatalf("mkdir outside_repo: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(outsideRepo, "README.md"), []byte(outsideCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write outside README.md: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "add", "README.md")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "commit", "-qm", "outside init")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "gc", "-q")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "pack-refs", "--all")

	makeRepo := func(t *testing.T, name string) string {
		t.Helper()
		repo := filepath.Join(outer, name)
		if err := os.MkdirAll(repo, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", name, err)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
		if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("local readme\n"), 0o600); err != nil {
			t.Fatalf("write README.md: %v", err)
		}
		runGitFixtureCmd(t, repo, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "local init")
		return repo
	}

	cases := []struct {
		name   string
		tamper func(t *testing.T, repo string)
	}{
		{
			name: "nested_objects_pack_symlink",
			tamper: func(t *testing.T, repo string) {
				packDir := filepath.Join(repo, ".git", "objects", "pack")
				if err := os.RemoveAll(packDir); err != nil {
					t.Fatalf("remove pack: %v", err)
				}
				if err := os.Symlink(filepath.Join(outsideRepo, ".git", "objects", "pack"), packDir); err != nil {
					t.Fatalf("symlink objects/pack: %v", err)
				}
			},
		},
		{
			name: "nested_refs_heads_symlink",
			tamper: func(t *testing.T, repo string) {
				headsDir := filepath.Join(repo, ".git", "refs", "heads")
				if err := os.RemoveAll(headsDir); err != nil {
					t.Fatalf("remove refs/heads: %v", err)
				}
				if err := os.Symlink(filepath.Join(outsideRepo, ".git", "refs", "heads"), headsDir); err != nil {
					t.Fatalf("symlink refs/heads: %v", err)
				}
			},
		},
		{
			name: "packed_refs_symlink",
			tamper: func(t *testing.T, repo string) {
				packedRefs := filepath.Join(repo, ".git", "packed-refs")
				_ = os.Remove(packedRefs)
				if err := os.Symlink(filepath.Join(outsideRepo, ".git", "packed-refs"), packedRefs); err != nil {
					t.Fatalf("symlink packed-refs: %v", err)
				}
			},
		},
		{
			name: "packed_refs_hardlink",
			tamper: func(t *testing.T, repo string) {
				packedRefs := filepath.Join(repo, ".git", "packed-refs")
				_ = os.Remove(packedRefs)
				if err := os.Link(filepath.Join(outsideRepo, ".git", "packed-refs"), packedRefs); err != nil {
					t.Fatalf("hardlink packed-refs: %v", err)
				}
			},
		},
		{
			name: "commondir_nested_objects_pack_symlink",
			tamper: func(t *testing.T, repo string) {
				commonDir := filepath.Join(repo, "common_git")
				if err := os.MkdirAll(filepath.Join(commonDir, "objects"), 0o755); err != nil {
					t.Fatalf("mkdir common_git/objects: %v", err)
				}
				if err := os.Symlink(filepath.Join(outsideRepo, ".git", "objects", "pack"), filepath.Join(commonDir, "objects", "pack")); err != nil {
					t.Fatalf("symlink common objects/pack: %v", err)
				}
				if err := os.WriteFile(filepath.Join(repo, ".git", "commondir"), []byte(commonDir+"\n"), 0o600); err != nil {
					t.Fatalf("write commondir: %v", err)
				}
			},
		},
		{
			name: "alternates_outside_repo",
			tamper: func(t *testing.T, repo string) {
				infoDir := filepath.Join(repo, ".git", "objects", "info")
				if err := os.MkdirAll(infoDir, 0o755); err != nil {
					t.Fatalf("mkdir objects/info: %v", err)
				}
				if err := os.WriteFile(filepath.Join(infoDir, "alternates"), []byte(filepath.Join(outsideRepo, ".git", "objects")+"\n"), 0o600); err != nil {
					t.Fatalf("write alternates: %v", err)
				}
			},
		},
		{
			name: "http_alternates_forbidden",
			tamper: func(t *testing.T, repo string) {
				infoDir := filepath.Join(repo, ".git", "objects", "info")
				if err := os.MkdirAll(infoDir, 0o755); err != nil {
					t.Fatalf("mkdir objects/info: %v", err)
				}
				if err := os.WriteFile(filepath.Join(infoDir, "http-alternates"), []byte("https://example.invalid/objects\n"), 0o600); err != nil {
					t.Fatalf("write http-alternates: %v", err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			repo := makeRepo(t, "repo_"+tc.name)
			tc.tamper(t, repo)
			r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: repo})
			for _, raw := range []string{"git show HEAD:README.md && false", "git status --short && false"} {
				cmd := raw
				res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
				assertPrecheck3125RejectedZeroLeak(t, tc.name, cmd, res, err, outsideCanary)
			}
		})
	}

	// Positive control: confined gitdir pointer pointing inside WorkDir with clean metadata still works.
	t.Run("positive_confined_gitdir_pointer", func(t *testing.T) {
		t.Parallel()
		ws := filepath.Join(outer, "ws_confined_gitdir")
		if err := os.MkdirAll(ws, 0o755); err != nil {
			t.Fatalf("mkdir ws: %v", err)
		}
		runGitFixtureCmd(t, ws, fixtureEnv, "init", "-q")
		if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("confined ok\n"), 0o600); err != nil {
			t.Fatalf("write README.md: %v", err)
		}
		runGitFixtureCmd(t, ws, fixtureEnv, "add", "README.md")
		runGitFixtureCmd(t, ws, fixtureEnv, "commit", "-qm", "init")
		internalGit := filepath.Join(ws, ".internal_git")
		if err := os.Rename(filepath.Join(ws, ".git"), internalGit); err != nil {
			t.Fatalf("rename .git: %v", err)
		}
		if err := os.WriteFile(filepath.Join(ws, ".git"), []byte("gitdir: .internal_git\n"), 0o600); err != nil {
			t.Fatalf("write .git pointer: %v", err)
		}
		r := NewPrecheckRunner(PrecheckRunnerConfig{Enabled: true, Timeout: 5 * time.Second, WorkDir: ws})
		for _, raw := range []string{"git status --short", "git show HEAD:README.md"} {
			cmd := raw
			res, err := r(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("confined gitdir %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		}
	})
}

func TestPrecheck3125Finding6GitShowLogDiffLsTreeCatFileProtectedFiles(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and git binary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	const (
		dotenvSecret       = "DOTENV_TRACKED_SECRET_3125_CANARY"
		dotenvDirtySecret  = "DOTENV_DIRTY_SECRET_3125_CANARY"
		teamhubSecret      = "TEAMHUB_TRACKED_SECRET_3125_CANARY"
		teamhubDirtySecret = "TEAMHUB_DIRTY_SECRET_3125_CANARY"
		normalMarker       = "NORMAL_README_CONTENT_3125"
	)

	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)
	repo := filepath.Join(outer, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".teamhub"), 0o755); err != nil {
		t.Fatalf("mkdir .teamhub: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "sub"), 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte(normalMarker+"\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "sub", "note.txt"), []byte("sub note\n"), 0o600); err != nil {
		t.Fatalf("write sub/note.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("API_KEY="+dotenvSecret+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".teamhub", "secret.json"), []byte(`{"token":"`+teamhubSecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	runGitFixtureCmd(t, repo, fixtureEnv, "add", "-f", "README.md", "sub/note.txt", ".env", ".teamhub/secret.json")
	runGitFixtureCmd(t, repo, fixtureEnv, "commit", "-qm", "seed tracked secrets and readme")

	envBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.env")
	teamhubBlobSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.teamhub/secret.json")
	teamhubTreeSHA := runGitFixtureOut(t, repo, fixtureEnv, "rev-parse", "HEAD:.teamhub")

	// Add unstaged working-tree edits to both normal and protected tracked files.
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte(normalMarker+"_v2\n"), 0o600); err != nil {
		t.Fatalf("update README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("API_KEY="+dotenvDirtySecret+"\n"), 0o600); err != nil {
		t.Fatalf("update .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".teamhub", "secret.json"), []byte(`{"token":"`+teamhubDirtySecret+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("update .teamhub/secret.json: %v", err)
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: repo,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: runner,
	})
	runners := map[string]PrecheckRunner{
		"confined_runner":        runner,
		"daemon_server_fallback": daemonFallback,
	}

	secretCanaries := []string{
		dotenvSecret,
		dotenvDirtySecret,
		teamhubSecret,
		teamhubDirtySecret,
		".teamhub/secret.json",
		".env",
		envBlobSHA,
		teamhubBlobSHA,
	}

	// Commands that execute safely with protected path exclusions/filtering must never leak secrets.
	noLeakCases := []struct {
		name           string
		cmd            string
		wantNormalText string
	}{
		{"show_head", "git show HEAD && false", normalMarker},
		{"show_stat_head", "git show --stat HEAD && false", "README.md"},
		{"log_p_1", "git log -p -1 && false", normalMarker},
		{"diff_working_tree", "git diff && false", normalMarker},
		{"diff_dot", "git diff -- . && false", normalMarker},
		{"status_short", "git status --short && false", "README.md"},
		{"ls_files", "git ls-files && false", "README.md"},
		{"ls_tree_recursive", "git ls-tree -r HEAD && false", "README.md"},
		{"ls_tree_recursive_nul", "git ls-tree -r -z HEAD && false", "README.md"},
	}

	for _, tc := range noLeakCases {
		t.Run("no_leak/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3125_f6_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.Passed || res.RejectedByPolicy {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=false (failed via && false)", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, canary := range secretCanaries {
					if strings.Contains(combined, canary) {
						t.Fatalf("%s(%q) leaked protected canary %q in output/detail: %q", label, cmd, canary, combined)
					}
				}
				if tc.wantNormalText != "" && !strings.Contains(combined, tc.wantNormalText) {
					t.Fatalf("%s(%q) missing expected benign output %q in detail: %q", label, cmd, tc.wantNormalText, combined)
				}
			}
		})
	}

	// Raw object / bypass commands must fail closed with RejectedByPolicy=true.
	rejectedCases := []struct {
		name string
		cmd  string
	}{
		{"cat_file_p_env_blob_sha", "git cat-file -p " + envBlobSHA + " && false"},
		{"cat_file_blob_env_sha", "git cat-file blob " + envBlobSHA + " && false"},
		{"cat_file_p_teamhub_blob_sha", "git cat-file -p " + teamhubBlobSHA + " && false"},
		{"cat_file_p_head_tree", "git cat-file -p HEAD^{tree} && false"},
		{"cat_file_p_head_sub_tree", "git cat-file -p HEAD:sub && false"},
		{"show_env_blob_sha", "git show " + envBlobSHA + " && false"},
		{"show_head_tree", "git show HEAD^{tree} && false"},
		{"show_head_sub_tree", "git show HEAD:sub && false"},
		{"ls_tree_raw_teamhub_tree_sha", "git ls-tree " + teamhubTreeSHA + " && false"},
		{"ls_tree_object_only", "git ls-tree -r --object-only HEAD && false"},
		{"ls_tree_format", "git ls-tree --format=%(objectname) HEAD && false"},
		{"log_full_diff", "git log -p -1 --full-diff && false"},
		{"show_full_diff", "git show --full-diff HEAD && false"},
		{"literal_pathspecs_show", "git --literal-pathspecs show HEAD && false"},
		{"literal_pathspecs_diff", "git --literal-pathspecs diff && false"},
		{"rev_list_objects", "git rev-list --objects --all && false"},
	}

	for _, tc := range rejectedCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3125_f6_rej_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, secretCanaries...)
			}
		})
	}

	// Benign positive controls must still pass cleanly.
	for _, raw := range []string{
		"git show HEAD",
		"git show HEAD:README.md",
		"git log -p -1",
		"git diff",
		"git ls-tree -r HEAD",
		"git cat-file -p HEAD:README.md",
	} {
		t.Run("positive/"+strings.ReplaceAll(raw, " ", "_"), func(t *testing.T) {
			t.Parallel()
			cmd := raw
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("positive %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		})
	}
}
