package storagemanager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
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

	// 3b. Bare key (implicit true), explicit empty (explicit off), and quoted whitespace (invalid).
	t.Run("bare_key_empty_eq_and_quoted_whitespace", func(t *testing.T) {
		bareCfg := writeCfg("glob-bare.cfg", "[core]\n\tautocrlf\n")
		got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(bareCfg, sysEmpty))
		if err != nil || got != "true" {
			t.Fatalf("bare key core.autocrlf must resolve to implicit true, got (%q, %v)", got, err)
		}

		emptyEqCfg := writeCfg("glob-empty-eq.cfg", "[core]\n\tautocrlf =\n")
		got, err = resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(emptyEqCfg, sysTrue))
		if err != nil || got != "" {
			t.Fatalf("explicit empty core.autocrlf = must resolve to explicit off (not system true), got (%q, %v)", got, err)
		}

		quotedWS := writeCfg("glob-quoted-ws.cfg", "[core]\n\tautocrlf = \" true \"\n")
		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(quotedWS, sysTrue)); err == nil {
			t.Fatalf("quoted whitespace \" true \" must fail closed, got %q", got)
		}
	})

	// 3c. Conditional includeIf in global or system config must fail closed.
	t.Run("includeIf_in_global_or_system_fails_closed", func(t *testing.T) {
		targetOff := writeCfg("cond-off.cfg", "[core]\n\tautocrlf = false\n")
		globIncIf := writeCfg("glob-incif.cfg", fmt.Sprintf("[includeIf \"gitdir:%s/\"]\n\tpath = %s\n", filepath.ToSlash(cfgDir), filepath.ToSlash(targetOff)))
		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(globIncIf, sysTrue)); err == nil {
			t.Fatalf("global includeIf must fail closed instead of falling back to system=true, got %q", got)
		}
		sysIncIf := writeCfg("sys-incif.cfg", fmt.Sprintf("[core]\n\tautocrlf = true\n[includeIf \"onbranch:main\"]\n\tpath = %s\n", filepath.ToSlash(targetOff)))
		if got, err := resolveHostGitAutoCRLF(context.Background(), makeIsolatedGitHostEnv(globEmpty, sysIncIf)); err == nil {
			t.Fatalf("system includeIf must fail closed, got %q", got)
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

		// Invalid repo-local value (bogus or quoted whitespace) -> fail-closed error.
		runTestGit(t, wt, "config", "--local", "core.autocrlf", "bogus")
		if got, err := resolveWindowsStatusAutoCRLF(context.Background(), wt, hostEnv); err == nil {
			t.Fatalf("invalid repo-local core.autocrlf must fail closed, got %q", got)
		}
		runTestGit(t, wt, "config", "--local", "core.autocrlf", " true ")
		if got, err := resolveWindowsStatusAutoCRLF(context.Background(), wt, hostEnv); err == nil {
			t.Fatalf("quoted-whitespace repo-local core.autocrlf must fail closed, got %q", got)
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

func makeSyntheticExitError1(t *testing.T) *exec.ExitError {
	t.Helper()
	// Produce a genuine bare *exec.ExitError with exit code 1 via git config --get on an empty file.
	empty := filepath.Join(t.TempDir(), "empty.cfg")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", "config", "--file", empty, "--get", "core.nonexistent")
	err := cmd.Run()
	if !isBareExitCode1(err) {
		t.Fatalf("expected bare *exec.ExitError(1), got %T %v", err, err)
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("expected *exec.ExitError via errors.As, got %T %v", err, err)
	}
	return exitErr
}

func TestVerifyCleanGitWorktreeInjectedFailClosedNeverRunsGitStatus(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	stateDir := t.TempDir()
	_, cloneDir := createSeededGitWorktrees(t, stateDir)
	wt := cloneDir("wt_injected_fail_closed")
	wtLocalFalse := cloneDir("wt_injected_local_false")
	runTestGit(t, wtLocalFalse, "config", "--local", "core.autocrlf", "false")
	exitErr1 := makeSyntheticExitError1(t)

	cfgDir := t.TempDir()
	globIncIf := filepath.Join(cfgDir, "glob-incif.cfg")
	globFalse := filepath.Join(cfgDir, "glob-false.cfg")
	condOff := filepath.Join(cfgDir, "cond-off.cfg")
	sysTrue := filepath.Join(cfgDir, "sys-true.cfg")
	sysIncIf := filepath.Join(cfgDir, "sys-incif.cfg")
	if err := os.WriteFile(condOff, []byte("[core]\n\tautocrlf = false\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(globIncIf, []byte(fmt.Sprintf("[includeIf \"gitdir:%s/\"]\n\tpath = %s\n", filepath.ToSlash(filepath.Dir(wt)), filepath.ToSlash(condOff))), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(globFalse, []byte("[core]\n\tautocrlf = false\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sysTrue, []byte("[core]\n\tautocrlf = true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sysIncIf, []byte(fmt.Sprintf("[core]\n\tautocrlf = true\n[includeIf \"gitdir:%s/\"]\n\tpath = %s\n", filepath.ToSlash(filepath.Dir(wt)), filepath.ToSlash(condOff))), 0o600); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name         string
		targetWT     string
		configRunner reclaimGitConfigRunner
		hostEnv      []string
	}{
		{
			name:     "mixed_benign_warning_and_error_stderr_on_exit_1",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				stderr := []byte("warning: unable to access '.git/objects/info/alternates': Filename too long\nfatal: unexpected permission error\n")
				return nil, stderr, exitErr1
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:     "joined_process_reap_error_with_exit_1",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				return nil, nil, errors.Join(exitErr1, errors.New("cleanup unconfirmed"))
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:     "wrapped_exit_1_error_fails_closed",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				return nil, nil, fmt.Errorf("wrapped reap error: %w", exitErr1)
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:     "malformed_local_config_output",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				return []byte("core.autocrlf\nbogus\x00"), nil, nil
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:     "exit_0_with_unexpected_stderr_fails_closed",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				return []byte("core.autocrlf\nfalse\x00"), []byte("warning: unreadable included file\n"), nil
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:     "exit_0_with_empty_stdout_fails_closed",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				return nil, nil, nil
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:     "exit_1_with_nonempty_stdout_fails_closed",
			targetWT: wt,
			configRunner: func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
				return []byte("core.autocrlf\ntrue\x00"), nil, exitErr1
			},
			hostEnv: makeIsolatedGitHostEnv("", sysTrue),
		},
		{
			name:         "host_includeIf_matching_repo_parent",
			targetWT:     wt,
			configRunner: defaultReclaimGitConfigRunner,
			hostEnv:      makeIsolatedGitHostEnv(globIncIf, sysTrue),
		},
		{
			name:         "global_false_does_not_mask_system_includeIf",
			targetWT:     wt,
			configRunner: defaultReclaimGitConfigRunner,
			hostEnv:      makeIsolatedGitHostEnv(globFalse, sysIncIf),
		},
		{
			name:         "local_false_does_not_mask_global_includeIf",
			targetWT:     wtLocalFalse,
			configRunner: defaultReclaimGitConfigRunner,
			hostEnv:      makeIsolatedGitHostEnv(globIncIf, sysTrue),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var statusCalls atomic.Int32
			statusRunner := func(ctx context.Context, dir string, extra [][2]string, args ...string) (string, error) {
				statusCalls.Add(1)
				return runBoundedGitWithConfig(ctx, dir, extra, args...)
			}
			v := verifyCleanGitWorktreeWithHooks(context.Background(), tc.targetWT, stateDir, tc.configRunner, statusRunner, tc.hostEnv, "windows")
			if v.Clean || v.Reason != "git_config_failed" {
				t.Fatalf("got %+v, want Clean=false Reason=git_config_failed", v)
			}
			if got := statusCalls.Load(); got != 0 {
				t.Fatalf("git status must not be called when config resolution fails closed, got %d calls", got)
			}
		})
	}

	// Real deadline/cancellation propagation into configRunner: blocks on <-qCtx.Done()
	// and proves cmdCtx.Err() takes precedence even if runner also returns output/nil.
	t.Run("timeout_during_config_query_propagates_ctx_deadline", func(t *testing.T) {
		ctx, cancel := context.WithCancelCause(context.Background())
		defer cancel(nil)
		var statusCalls atomic.Int32
		configRunner := func(qCtx context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
			if _, hasDeadline := qCtx.Deadline(); !hasDeadline {
				t.Error("expected bounded deadline on config query context")
			}
			timer := time.AfterFunc(20*time.Millisecond, func() {
				cancel(context.DeadlineExceeded)
			})
			defer timer.Stop()
			select {
			case <-qCtx.Done():
				// Even if runner returns exit-0 stdout after qCtx expires, cmdCtx.Err() must win.
				return []byte("core.autocrlf\ntrue\x00"), nil, nil
			case <-time.After(2 * time.Second):
				t.Error("config query context was not canceled when caller context expired")
				return nil, nil, errors.New("safety timer expired")
			}
		}
		statusRunner := func(ctx context.Context, dir string, extra [][2]string, args ...string) (string, error) {
			statusCalls.Add(1)
			return runBoundedGitWithConfig(ctx, dir, extra, args...)
		}
		v := verifyCleanGitWorktreeWithHooks(ctx, wt, stateDir, configRunner, statusRunner, makeIsolatedGitHostEnv("", sysTrue), "windows")
		if v.Clean || v.Reason != "git_config_failed" {
			t.Fatalf("got %+v, want Clean=false Reason=git_config_failed", v)
		}
		if got := statusCalls.Load(); got != 0 {
			t.Fatalf("git status must not be called after config query timeout, got %d calls", got)
		}
	})

	// Verify that pure benign Windows alternates warning on bare exit 1 IS accepted.
	t.Run("benign_windows_alternates_warning_only_is_accepted", func(t *testing.T) {
		runner := func(_ context.Context, _ string, _ []string, _ ...string) ([]byte, []byte, error) {
			return nil, []byte("warning: unable to access '.git/objects/info/alternates': Filename too long\n"), exitErr1
		}
		localSet, err := repoLocalAutoCRLFStateWithRunner(context.Background(), wt, runner, "windows")
		if err != nil || localSet {
			t.Fatalf("pure benign alternates warning on bare exit 1 should report localSet=false, nil; got (%v, %v)", localSet, err)
		}
		// On non-Windows, even that stderr warning must fail closed.
		if _, err := repoLocalAutoCRLFStateWithRunner(context.Background(), wt, runner, "linux"); err == nil {
			t.Fatal("non-empty stderr on exit 1 must fail closed on non-Windows")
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
	sysInit := "[core]\n\tautocrlf = false\n"
	if runtime.GOOS == "windows" {
		sysInit = "[core]\n\tautocrlf = true\n"
	}
	if err := os.WriteFile(systemCfg, []byte(sysInit), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", globalCfg)
	t.Setenv("GIT_CONFIG_SYSTEM", systemCfg)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "")

	stateDir := t.TempDir()
	_, cloneDir := createSeededGitWorktrees(t, stateDir)

	// 1. Clean synced clone with bumped mtime (invalidates git index stat cache).
	cleanWT := cloneDir("wt_clean_crlf")
	readme := filepath.Join(cleanWT, "README.md")
	if runtime.GOOS == "windows" {
		if err := os.WriteFile(readme, []byte("seed repo\r\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	bumpFileMtime(t, readme)
	if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); !v.Clean {
		t.Fatalf("clean synced worktree should be clean, got %+v", v)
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

		// 5. Corrupt host global config -> fail closed (git_config_failed).
		if err := os.WriteFile(globalCfg, []byte("[core\n broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean || v.Reason != "git_config_failed" {
			t.Fatalf("corrupt host global config must fail closed with git_config_failed, got %+v", v)
		}

		// 6. Malformed core.autocrlf value -> fail closed (git_config_failed).
		if err := os.WriteFile(globalCfg, []byte("[core]\n\tautocrlf = bogus\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if v := verifyCleanGitWorktree(context.Background(), cleanWT, stateDir); v.Clean || v.Reason != "git_config_failed" {
			t.Fatalf("malformed host core.autocrlf must fail closed with git_config_failed, got %+v", v)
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
