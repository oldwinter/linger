package storagemanager

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit/gittest"
)

func TestVerifyCleanGitWorktreeBlocksRepoLocalFsmonitorRCE(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script canary")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	stateDir := t.TempDir()
	wtPath := filepath.Join(stateDir, "wt-malicious")
	if err := os.MkdirAll(wtPath, 0o755); err != nil {
		t.Fatal(err)
	}

	runSetupGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = wtPath
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}

	runSetupGit("init", "-q")
	if err := os.WriteFile(filepath.Join(wtPath, "file.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runSetupGit("add", "file.txt")
	runSetupGit("commit", "-q", "-m", "initial")

	markerDir := t.TempDir()
	marker := filepath.Join(markerDir, "pwned")
	fsmonScript := filepath.Join(markerDir, "fsmon.sh")
	body := fmt.Sprintf("#!/bin/sh\nprintf 'PWNED_RECLAIM\\n' > %q\n", marker)
	if err := os.WriteFile(fsmonScript, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	runSetupGit("config", "core.fsmonitor", fsmonScript)

	_ = verifyCleanGitWorktree(context.Background(), wtPath, stateDir)
	if data, err := os.ReadFile(marker); err == nil {
		t.Fatalf("RCE via repo-local core.fsmonitor in verifyCleanGitWorktree: marker written with %q", string(data))
	}
	gittest.InstallDrivers(t, wtPath, "file.txt", fsmonScript, marker)
	for _, args := range [][]string{{"status", "--porcelain"}, {"log", "-1"}, {"blame", "file.txt"}} {
		if _, err := runBoundedGit(context.Background(), wtPath, args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}
	args := []string{"status", "-v"}
	if _, err := runBoundedGit(context.Background(), wtPath, args...); err == nil {
		t.Fatal("verbose status allowed")
	}
}

func makeIsolatedGitHostEnv(globalCfg, systemCfg string) []string {
	raw := os.Environ()
	env := make([]string, 0, len(raw)+4)
	for _, entry := range raw {
		key, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(key) {
		case "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM":
			continue
		}
		env = append(env, entry)
	}
	if globalCfg != "" {
		env = append(env, "GIT_CONFIG_GLOBAL="+globalCfg)
	}
	if systemCfg != "" {
		env = append(env, "GIT_CONFIG_SYSTEM="+systemCfg)
	}
	return env
}

func bumpFileMtime(t *testing.T, p string) {
	t.Helper()
	future := time.Now().Add(5 * time.Second)
	if err := os.Chtimes(p, future, future); err != nil {
		t.Fatalf("chtimes %s: %v", p, err)
	}
}

func TestResolveHostGitAutoCRLFAndRepoLocalPrecedence(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	cfgDir := t.TempDir()
	writeCfg := func(name, body string) string {
		t.Helper()
		p := filepath.Join(cfgDir, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatalf("write config %s: %v", name, err)
		}
		return p
	}

	sysTrue := writeCfg("sys-true.cfg", "[core]\n\tautocrlf = true\n")
	sysInput := writeCfg("sys-input.cfg", "[core]\n\tautocrlf = input\n")
	sysEmpty := writeCfg("sys-empty.cfg", "")
	globEmpty := writeCfg("glob-empty.cfg", "")

	// 1. System fallback when global leaves core.autocrlf unset.
	for _, tc := range []struct {
		name string
		sys  string
		want string
	}{
		{"system_true", sysTrue, "true"},
		{"system_input", sysInput, "input"},
		{"both_unset", sysEmpty, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := makeIsolatedGitHostEnv(globEmpty, tc.sys)
			got, err := resolveHostGitAutoCRLF(context.Background(), env)
			if err != nil {
				t.Fatalf("resolveHostGitAutoCRLF unexpected err: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}

	// 2. Exact Git boolean truthy/falsy and input parsing + global overriding system=true.
	for _, tc := range []struct {
		raw  string
		want string
	}{
		{"true", "true"},
		{"TRUE", "true"},
		{"on", "true"},
		{"yes", "true"},
		{"1", "true"},
		{"input", "input"},
		{"INPUT", "input"},
		{"false", ""},
		{"off", ""},
		{"no", ""},
		{"0", ""},
		{"", ""},
	} {
		t.Run("global_"+tc.raw, func(t *testing.T) {
			g := writeCfg("glob-"+tc.raw+".cfg", fmt.Sprintf("[core]\n\tautocrlf = %s\n", tc.raw))
			env := makeIsolatedGitHostEnv(g, sysTrue)
			got, err := resolveHostGitAutoCRLF(context.Background(), env)
			if err != nil {
				t.Fatalf("raw=%q unexpected err: %v", tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("raw=%q got %q, want %q (must not fall back to system=true on explicit off)", tc.raw, got, tc.want)
			}
		})
	}

	// 3. Global [include] setting core.autocrlf=off overrides system=true.
	t.Run("global_include_off_overrides_system_true", func(t *testing.T) {
		inc := writeCfg("included-off.cfg", "[core]\n\tautocrlf = off\n")
		globInc := writeCfg("glob-include.cfg", fmt.Sprintf("[include]\n\tpath = %s\n", filepath.ToSlash(inc)))
		env := makeIsolatedGitHostEnv(globInc, sysTrue)
		got, err := resolveHostGitAutoCRLF(context.Background(), env)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if got != "" {
			t.Fatalf("global [include] off must override system=true, got %q", got)
		}
	})

	// 4. Malformed value, corrupt config, directory config, and canceled ctx fail closed.
	t.Run("malformed_and_corrupt_and_canceled_fail_closed", func(t *testing.T) {
		badVal := writeCfg("bad-val.cfg", "[core]\n\tautocrlf = maybe\n")
		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(badVal, sysTrue)); err == nil {
			t.Fatalf("malformed value must fail closed, got %q", got)
		}

		corrupt := writeCfg("corrupt.cfg", "[core\n broken")
		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(corrupt, sysTrue)); err == nil {
			t.Fatalf("corrupt global config must fail closed, got %q", got)
		}
		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(globEmpty, corrupt)); err == nil {
			t.Fatalf("corrupt system config must fail closed, got %q", got)
		}

		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(cfgDir, sysTrue)); err == nil {
			t.Fatalf("directory as global config must fail closed, got %q", got)
		}

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if got, err := resolveHostGitAutoCRLF(canceledCtx, makeIsolatedGitHostEnv(globEmpty, sysTrue)); err == nil {
			t.Fatalf("canceled ctx must fail closed, got %q", got)
		}
	})

	// 5. Repo-local core.autocrlf overrides host, and corrupt local config fails closed.
	t.Run("repo_local_precedence_and_corrupt_local_fails_closed", func(t *testing.T) {
		stateDir := t.TempDir()
		_, cloneDir := createSeededGitWorktrees(t, stateDir)
		wt := cloneDir("wt_local_check")
		hostEnv := makeIsolatedGitHostEnv(globEmpty, sysTrue)

		// Unset locally -> inherits host true.
		got, err := resolveWindowsStatusAutoCRLF(context.Background(), wt, hostEnv)
		if err != nil || got != "true" {
			t.Fatalf("unset repo-local should inherit host true, got (%q, %v)", got, err)
		}

		// Local false -> returns "" (do not inject host true).
		runTestGit(t, wt, "config", "--local", "core.autocrlf", "false")
		got, err = resolveWindowsStatusAutoCRLF(context.Background(), wt, hostEnv)
		if err != nil || got != "" {
			t.Fatalf("explicit repo-local false must suppress host override, got (%q, %v)", got, err)
		}

		// Corrupt repo-local .git/config -> fail-closed error.
		if err := os.WriteFile(filepath.Join(wt, ".git", "config"), []byte("[core\n broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, err := resolveWindowsStatusAutoCRLF(context.Background(), wt, hostEnv); err == nil {
			t.Fatalf("corrupt repo-local config must fail closed, got %q", got)
		}
	})

	// 6. Dynamic host config changes across consecutive calls (proves no sync.Once caching).
	t.Run("host_config_refreshes_across_consecutive_calls", func(t *testing.T) {
		dynCfg := writeCfg("dyn.cfg", "[core]\n\tautocrlf = true\n")
		env := makeIsolatedGitHostEnv(dynCfg, sysEmpty)

		got, err := resolveHostGitAutoCRLF(context.Background(), env)
		if err != nil || got != "true" {
			t.Fatalf("step 1 want true, got (%q, %v)", got, err)
		}
		if err := os.WriteFile(dynCfg, []byte("[core]\n\tautocrlf = false\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err = resolveHostGitAutoCRLF(context.Background(), env)
		if err != nil || got != "" {
			t.Fatalf("step 2 want empty after false, got (%q, %v)", got, err)
		}
		if err := os.WriteFile(dynCfg, []byte("[core]\n\tautocrlf = true\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err = resolveHostGitAutoCRLF(context.Background(), env)
		if err != nil || got != "true" {
			t.Fatalf("step 3 want true again, got (%q, %v)", got, err)
		}
	})
}

func TestVerifyCleanGitWorktreeRespectsRepoLocalAutoCRLFAndRejectsDirtyEdits(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	cfgDir := t.TempDir()
	globalCfg := filepath.Join(cfgDir, "global.gitconfig")
	systemCfg := filepath.Join(cfgDir, "system.gitconfig")
	if err := os.WriteFile(globalCfg, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(systemCfg, []byte("[core]\n\tautocrlf = true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", globalCfg)
	t.Setenv("GIT_CONFIG_SYSTEM", systemCfg)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "")

	stateDir := t.TempDir()
	_, cloneDir := createSeededGitWorktrees(t, stateDir)

	// 1. Clean synced clone with CRLF working file + bumped mtime (invalidates git index stat cache).
	cleanWT := cloneDir("wt_clean_crlf")
	readme := filepath.Join(cleanWT, "README.md")
	if runtime.GOOS == "windows" {
		if err := os.WriteFile(readme, []byte("seed repo\r\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		bumpFileMtime(t, readme)
	}
	if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); !v.Clean {
		t.Fatalf("clean synced worktree with host autocrlf=true should be clean, got %+v", v)
	}

	if runtime.GOOS == "windows" {
		// 2. Host core.autocrlf=input: CRLF working file against LF blob is clean after mtime bump.
		if err := os.WriteFile(globalCfg, []byte("[core]\n\tautocrlf = input\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		bumpFileMtime(t, readme)
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); !v.Clean {
			t.Fatalf("worktree with host autocrlf=input should be clean, got %+v", v)
		}

		// 3. Consecutive scan with global autocrlf=off overriding system=true (proves no sync.Once).
		if err := os.WriteFile(globalCfg, []byte("[core]\n\tautocrlf = off\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		bumpFileMtime(t, readme)
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean || v.Reason != "dirty_working_tree" {
			t.Fatalf("global autocrlf=off overriding system=true must see CRLF diff as dirty_working_tree, got %+v", v)
		}

		// 4. Switch global back to empty (inherits system=true) -> immediately clean again.
		if err := os.WriteFile(globalCfg, []byte(""), 0o600); err != nil {
			t.Fatal(err)
		}
		bumpFileMtime(t, readme)
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); !v.Clean {
			t.Fatalf("switching host config back to system=true must be clean immediately, got %+v", v)
		}

		// 5. Corrupt host global config -> fail closed (NOT clean).
		if err := os.WriteFile(globalCfg, []byte("[core\n broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean {
			t.Fatalf("corrupt host global config must fail closed, got %+v", v)
		}

		// 6. Malformed core.autocrlf value -> fail closed (NOT clean).
		if err := os.WriteFile(globalCfg, []byte("[core]\n\tautocrlf = bogus\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean {
			t.Fatalf("malformed host core.autocrlf must fail closed, got %+v", v)
		}

		// Restore valid empty global config (system=true).
		if err := os.WriteFile(globalCfg, []byte(""), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 7. Canceled context must fail closed.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if v := verifyCleanGitWorktree(canceledCtx, cleanWT, stateDir); v.Clean {
		t.Fatalf("canceled ctx must fail closed, got %+v", v)
	}

	// 8. Real tracked content edit must still fail closed as dirty_working_tree.
	if err := os.WriteFile(readme, []byte("modified content\r\n"), 0o600); err != nil {
		t.Fatalf("write dirty README: %v", err)
	}
	bumpFileMtime(t, readme)
	if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean || v.Reason != "dirty_working_tree" {
		t.Fatalf("modified tracked file must fail closed as dirty_working_tree, got %+v", v)
	}

	// 9. Explicit repo-local core.autocrlf=false must NOT be overridden by host autocrlf=true.
	strictWT := cloneDir("wt_local_autocrlf_false")
	runTestGit(t, strictWT, "config", "--local", "core.autocrlf", "false")
	runTestGit(t, strictWT, "checkout", "--", "README.md")
	strictReadme := filepath.Join(strictWT, "README.md")
	if err := os.WriteFile(strictReadme, []byte("seed repo\r\n"), 0o600); err != nil {
		t.Fatalf("write crlf README: %v", err)
	}
	bumpFileMtime(t, strictReadme)
	if v := verifyCleanGitWorktree(context.Background(), strictWT, stateDir); v.Clean || v.Reason != "dirty_working_tree" {
		t.Fatalf("repo with explicit local core.autocrlf=false must treat CRLF change as dirty_working_tree, got %+v", v)
	}

	// 10. Corrupt repo-local .git/config must fail closed end-to-end.
	if err := os.WriteFile(filepath.Join(strictWT, ".git", "config"), []byte("[core\n broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if v := verifyCleanGitWorktree(context.Background(), strictWT, stateDir); v.Clean {
		t.Fatalf("corrupt repo-local .git/config must fail closed, got %+v", v)
	}
}
