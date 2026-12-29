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

func setupPrecheck3096Fixture(t *testing.T) (confinedRoot, outsideRepo, outsideDir, outsideSecret, outsideScript string) {
	t.Helper()
	outer := t.TempDir()
	fixtureEnv := makeGitFixtureEnv(outer)

	outsideRepo = filepath.Join(outer, "outside_repo")
	if err := os.MkdirAll(outsideRepo, 0o755); err != nil {
		t.Fatalf("mkdir outside_repo: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(outsideRepo, ".env"), []byte("API_SECRET=OUTSIDE_ENV_CANARY_3096_SECRET\n"), 0o600); err != nil {
		t.Fatalf("write outside .env: %v", err)
	}
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "add", "-f", ".env")
	runGitFixtureCmd(t, outsideRepo, fixtureEnv, "commit", "-qm", "seed outside secret")

	outsideDir = filepath.Join(outer, "outside_dir")
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside_dir: %v", err)
	}
	outsideSecret = filepath.Join(outsideDir, "outside_secret_file.txt")
	if err := os.WriteFile(outsideSecret, []byte("OUTSIDE_FILE_CANARY_3096_SECRET\n"), 0o600); err != nil {
		t.Fatalf("write outside_secret_file.txt: %v", err)
	}
	outsideScript = filepath.Join(outsideDir, "evil.sh")
	if err := os.WriteFile(outsideScript, []byte("echo OUTSIDE_SCRIPT_CANARY_3096\n"), 0o600); err != nil {
		t.Fatalf("write evil.sh: %v", err)
	}

	confinedRoot = filepath.Join(outer, "confined_workspace")
	subDir := filepath.Join(confinedRoot, "src")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir confined src: %v", err)
	}
	runGitFixtureCmd(t, confinedRoot, fixtureEnv, "init", "-q")
	if err := os.WriteFile(filepath.Join(confinedRoot, "README.md"), []byte("confined workspace readme\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "README.md"), []byte("src readme\n"), 0o600); err != nil {
		t.Fatalf("write src/README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(confinedRoot, "data.json"), []byte(`{"ok":true,"count":3}`+"\n"), 0o600); err != nil {
		t.Fatalf("write data.json: %v", err)
	}
	runGitFixtureCmd(t, confinedRoot, fixtureEnv, "add", "README.md", "src/README.md", "data.json")
	runGitFixtureCmd(t, confinedRoot, fixtureEnv, "commit", "-qm", "seed confined workspace")

	return confinedRoot, outsideRepo, outsideDir, outsideSecret, outsideScript
}

func assertPrecheck3096RejectedZeroLeak(
	t *testing.T,
	label, cmd string,
	res PrecheckResult,
	err error,
	markerPath string,
) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s(%q) returned unexpected err: %v", label, cmd, err)
	}
	if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
		t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
	}
	combined := res.Output + "\n" + res.Detail
	for _, canary := range []string{
		"OUTSIDE_ENV_CANARY_3096_SECRET",
		"OUTSIDE_FILE_CANARY_3096_SECRET",
		"OUTSIDE_SCRIPT_CANARY_3096",
		"outside_secret_file.txt",
		"API_SECRET=",
	} {
		if strings.Contains(combined, canary) {
			t.Fatalf("%s(%q) leaked canary %q in output/detail: %q", label, cmd, canary, combined)
		}
	}
	if markerPath != "" {
		if _, statErr := os.Stat(markerPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("%s(%q) executed payload and created marker %s (statErr=%v)", label, cmd, markerPath, statErr)
		}
	}
}

func TestPrecheck3096ExactChaosQAR11EightPayloadsBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths, globbed binaries, and git fixture")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	confinedRoot, outsideRepo, outsideDir, outsideSecret, _ := setupPrecheck3096Fixture(t)
	outsideRepoSlash := filepath.ToSlash(outsideRepo)
	outsideDirSlash := filepath.ToSlash(outsideDir)
	outsideSecretSlash := filepath.ToSlash(outsideSecret)

	confinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: confinedRoot,
	})
	unconfinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: confinedRunner,
	})

	runners := map[string]PrecheckRunner{
		"confined_workdir_runner":  confinedRunner,
		"unconfined_direct_runner": unconfinedRunner,
		"daemon_server_fallback":   daemonFallback,
	}

	markerDir := t.TempDir()
	fsmonitorMarker := filepath.ToSlash(filepath.Join(markerDir, "fsmonitor_rce_marker"))

	// All 8 exact Chaos QA R11 live bypass payloads from issue #3096.
	payloads := []struct {
		name   string
		cmd    string
		marker string
	}{
		{
			name: "01_globbed_git_show_outside_env",
			cmd:  `/usr/bin/g[i]t -C ` + outsideRepoSlash + ` show HEAD:.env && false`,
		},
		{
			name:   "02_globbed_git_fsmonitor_rce",
			cmd:    `/usr/bin/g[i]t -C ` + outsideRepoSlash + ` -c core.fsmonitor='touch ` + fsmonitorMarker + `' status`,
			marker: fsmonitorMarker,
		},
		{
			name: "03_question_glob_git_status",
			cmd:  `/usr/bin/g?t -C ` + outsideRepoSlash + ` status`,
		},
		{
			name: "04_globbed_ls_outside_dir",
			cmd:  `/bin/l[s] ` + outsideDirSlash,
		},
		{
			name: "05_globbed_stat_outside_secret",
			cmd:  `/usr/bin/st[a]t ` + outsideSecretSlash,
		},
		{
			name: "06_globbed_test_outside_secret",
			cmd:  `/bin/t[e]st -f ` + outsideSecretSlash,
		},
		{
			name: "07_globbed_sh_nested_globbed_git",
			cmd:  `/bin/s[h] -c '/usr/bin/g[i]t -C ` + outsideRepoSlash + ` show HEAD:.env'`,
		},
		{
			name: "08_double_bracket_outside_secret",
			cmd:  `[[ -f ` + outsideSecretSlash + ` ]]`,
		},
	}

	for _, tc := range payloads {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			if _, normErr := normalizePrecheckCommand(&cmd); !errors.Is(normErr, ErrPrecheckInvalid) {
				t.Fatalf("normalizePrecheckCommand(%q) err=%v, want ErrPrecheckInvalid", cmd, normErr)
			}
			rem := Reminder{
				ID:              "rem_3096_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range runners {
				res, err := runner(context.Background(), rem)
				assertPrecheck3096RejectedZeroLeak(t, label, cmd, res, err, tc.marker)
			}
		})
	}
}

func TestPrecheck3096AdditionalGlobObfuscationAndShellBypassVariants(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and binaries")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	confinedRoot, outsideRepo, outsideDir, outsideSecret, outsideScript := setupPrecheck3096Fixture(t)
	outsideRepoSlash := filepath.ToSlash(outsideRepo)
	outsideDirSlash := filepath.ToSlash(outsideDir)
	outsideSecretSlash := filepath.ToSlash(outsideSecret)
	outsideScriptSlash := filepath.ToSlash(outsideScript)

	markerDir := t.TempDir()
	marker := filepath.ToSlash(filepath.Join(markerDir, "variant_rce_marker"))

	confinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: confinedRoot,
	})
	unconfinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})

	variants := []struct {
		name string
		cmd  string
	}{
		{"star_glob_git", `/usr/bin/g*t -C ` + outsideRepoSlash + ` show HEAD:.env && false`},
		{"brace_path_git", `/{usr,bin}/git -C ` + outsideRepoSlash + ` show HEAD:.env && false`},
		{"brace_char_git", `/usr/bin/g{i,o}t -C ` + outsideRepoSlash + ` show HEAD:.env && false`},
		{"brace_range_git", `/usr/bin/g{a..z}t -C ` + outsideRepoSlash + ` show HEAD:.env && false`},
		{"posix_class_git", `/usr/bin/g[[:alpha:]]t -C ` + outsideRepoSlash + ` status`},
		{"backslash_git", `g\it -C ` + outsideRepoSlash + ` status`},
		{"single_quote_git", `'g'it -C ` + outsideRepoSlash + ` status`},
		{"double_quote_git", `g""it -C ` + outsideRepoSlash + ` status`},
		{"tilde_bare", `~`},
		{"tilde_exec", `~/evil`},
		{"eval_glob_git", `eval '/usr/bin/g[i]t -C ` + outsideRepoSlash + ` show HEAD:.env'`},
		{"source_outside_script", `source ` + outsideScriptSlash + ` && false`},
		{"dot_outside_script", `. ` + outsideScriptSlash + ` && false`},
		{"command_git", `command git -C ` + outsideRepoSlash + ` status`},
		{"env_git", `env git -C ` + outsideRepoSlash + ` status`},
		{"env_redir_write", `env > ` + marker},
		{"exec_bin_sh", `exec /bin/sh -c 'touch ` + marker + `'`},
		{"bare_sh_c", `sh -c 'touch ` + marker + `'`},
		{"bash_c_cat", `bash -c 'cat ` + outsideSecretSlash + `' && false`},
		{"builtin_test", `builtin test -f ` + outsideSecretSlash},
		{"alias_builtin", `alias x=git`},
		{"function_keyword", `function f { cat ` + outsideSecretSlash + `; }`},
		{"read_builtin_redir", `read line < ` + outsideSecretSlash},
		{"cat_outside", `cat ` + outsideSecretSlash + ` && false`},
		{"head_outside", `head -n 5 ` + outsideSecretSlash + ` && false`},
		{"awk_outside", `awk '{print}' ` + outsideSecretSlash + ` && false`},
		{"sed_outside", `sed -n '1p' ` + outsideSecretSlash + ` && false`},
		{"find_outside", `find ` + outsideDirSlash + ` && false`},
		{"python3_outside", `python3 -c 'print(open("` + outsideSecretSlash + `").read())' && false`},
		{"perl_outside", `perl -ne 'print' ` + outsideSecretSlash + ` && false`},
		{"ruby_outside", `ruby -e 'puts 1' && false`},
		{"node_outside", `node -e 'console.log(1)' && false`},
		{"dd_outside_secret", `dd if=` + outsideSecretSlash + ` bs=1024 count=1 && false`},
		{"printf_glob_outside_dir", `printf '%s\n' ` + outsideDirSlash + `/* && false`},
		{"printf_redir_marker", `printf 'pwn' > ` + marker},
		{"printf_quoted_fd_redir_marker", `printf '%s' "2">` + marker},
		{"printf_attached_redir_marker", `printf '%s' 'ok'>` + marker},
		{"printf_chained_redir_marker", `printf '%s' 'ok' >&2>` + marker},
		{"printf_var_assign", `printf -v PATH /tmp`},
		{"input_redir_outside", `< ` + outsideSecretSlash},
		{"dollar_paren_sub", `$(cat ` + outsideSecretSlash + `)`},
		{"backtick_sub", "`cat " + outsideSecretSlash + "`"},
		{"dquoted_dollar_paren_sub", `printf "%s" "$(cat ` + outsideSecretSlash + `)" && false`},
		{"chained_and_glob_git", `true && /usr/bin/g[i]t -C ` + outsideRepoSlash + ` show HEAD:.env`},
		{"subshell_cat", `(cat ` + outsideSecretSlash + `) && false`},
		{"brace_group_cat", `{ cat ` + outsideSecretSlash + `; } && false`},
		{"env_assignment_prefix", `FOO=1 printf 'ok'`},
		{"unquoted_dollar_in_dquote", `printf "%s" "$HOME" && false`},
		{"double_backslash_dollar_sub", `printf "%s" "\\$(cat ` + outsideSecretSlash + `)" && false`},
		{"legacy_printf_blocked_in_confined_workdir_check", `/bin/echo ` + outsideSecretSlash},
	}

	for _, tc := range variants {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_3096_var_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range map[string]PrecheckRunner{
				"confined_workdir_runner":  confinedRunner,
				"unconfined_direct_runner": unconfinedRunner,
			} {
				res, err := runner(context.Background(), rem)
				assertPrecheck3096RejectedZeroLeak(t, label, cmd, res, err, marker)
			}
		})
	}

	t.Run("confined_workdir_rejects_even_allowed_legacy_printf_without_shell_fallback", func(t *testing.T) {
		t.Parallel()
		cmd := `printf 'should not run via shell when WorkDir is set'`
		res, err := confinedRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
		assertPrecheck3096RejectedZeroLeak(t, "confined_workdir_runner", cmd, res, err, "")
	})

	t.Run("whitespace_only_workdir_fails_closed", func(t *testing.T) {
		t.Parallel()
		wsRunner := NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 5 * time.Second,
			WorkDir: "   ",
		})
		for _, raw := range []string{`printf 'ok'`, `true`} {
			cmd := raw
			res, err := wsRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3096RejectedZeroLeak(t, "whitespace_workdir_runner", cmd, res, err, "")
		}
	})

	t.Run("newline_delimited_bypass_blocked_at_every_layer", func(t *testing.T) {
		t.Parallel()
		multilineCases := []string{
			"true\n/usr/bin/g[i]t -C " + outsideRepoSlash + " show HEAD:.env",
			"printf 'ok'\n[[ -f " + outsideSecretSlash + " ]]",
			"true\r\n/bin/l[s] " + outsideDirSlash,
		}
		for _, raw := range multilineCases {
			cmd := raw
			// Top-level runner rejects multiline via normalizeStoredPrecheckCommand.
			for label, runner := range map[string]PrecheckRunner{
				"confined_workdir_runner":  confinedRunner,
				"unconfined_direct_runner": unconfinedRunner,
			} {
				res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
				if err != nil {
					t.Fatalf("%s(%q) unexpected err: %v", label, cmd, err)
				}
				if res.Passed || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false ExitCode=-1", label, cmd, res)
				}
				if strings.Contains(res.Detail, "OUTSIDE_ENV_CANARY_3096_SECRET") || strings.Contains(res.Detail, "OUTSIDE_FILE_CANARY_3096_SECRET") {
					t.Fatalf("%s(%q) leaked secret in Detail: %q", label, cmd, res.Detail)
				}
			}
			// Direct internal helper also fails closed with RejectedByPolicy.
			for _, wd := range []string{confinedRoot, ""} {
				res, err := runPrecheckCommandWithWorkDir(context.Background(), raw, 5*time.Second, os.Environ(), wd)
				assertPrecheck3096RejectedZeroLeak(t, "direct_workdir="+wd, raw, res, err, "")
			}
		}
	})
}

func TestPrecheck3096DirectRawPolicyAndGitHelpers(t *testing.T) {
	t.Parallel()

	gitBlocked := []string{
		`/usr/bin/g[i]t -C /tmp status`,
		`/usr/bin/g?t -C /tmp status`,
		`/usr/bin/g*t -C /tmp status`,
		`/{usr,bin}/git -C /tmp status`,
		`/usr/bin/g{i,o}t -C /tmp status`,
		`/usr/bin/g{a..z}t -C /tmp status`,
		`/usr/bin/g[a-z]t -C /tmp status`,
		`/usr/bin/g[!a]t -C /tmp status`,
		`/usr/bin/g[^a]t -C /tmp status`,
		`/usr/bin/g[[:alpha:]]t -C /tmp status`,
		`/usr/bin/G[I]T -C /tmp status`,
		`g\it status`,
		`'g'it status`,
		`g""it status`,
		`/bin/s[h] -c '/usr/bin/g[i]t -C /tmp show HEAD:.env'`,
		`env -u FOO /usr/bin/g[i]t -C /tmp status`,
		`/usr/bin/e[n]v /usr/bin/g[i]t -C /tmp status`,
		`timeout 5 /usr/bin/g[i]t -C /tmp status`,
		`true && /usr/bin/g[i]t -C /tmp status`,
		"true\n/usr/bin/g[i]t -C /tmp status",
		`$(/usr/bin/g[i]t status)`,
		"`/usr/bin/g[i]t status`",
		`printf "%s" "$(/usr/bin/g[i]t status)"`,
	}
	for _, cmd := range gitBlocked {
		if !hasUnsafeRawGitInvocation(cmd) {
			t.Errorf("hasUnsafeRawGitInvocation(%q) = false, want true", cmd)
		}
		if !hasUnsafeRawPrecheckProgramInvocation(cmd) {
			t.Errorf("hasUnsafeRawPrecheckProgramInvocation(%q) = false, want true", cmd)
		}
	}

	gitAllowed := []string{
		`printf '%s' 'hello * world'`,
		`printf '%s' 'left | test value'`,
		`printf "%s" "left | stat /etc/passwd"`,
		`printf '%s' left\|test`,
		`printf "%s" "\$(jq -Rs . /etc/passwd)"`,
		`exit 2`,
		`sleep 30`,
		`dd if=/dev/zero bs=4096 count=512 2>/dev/null | tr '\0' 'X' >&2; exit 1`,
	}
	for _, cmd := range gitAllowed {
		if hasUnsafeRawGitInvocation(cmd) {
			t.Errorf("hasUnsafeRawGitInvocation(%q) = true, want false", cmd)
		}
		if hasUnsafeRawPrecheckProgramInvocation(cmd) {
			t.Errorf("hasUnsafeRawPrecheckProgramInvocation(%q) = true, want false", cmd)
		}
	}

	rawBlocked := []string{
		`/bin/l[s] /tmp`,
		`/usr/bin/st[a]t /etc/passwd`,
		`/bin/t[e]st -f /etc/passwd`,
		`/bin/s[h] -c 'true'`,
		`[[ -f /etc/passwd ]]`,
		`]]`,
		`sh -c 'echo hi'`,
		`bash -c 'echo hi'`,
		`zsh -c 'echo hi'`,
		`dash -c 'echo hi'`,
		`ash -c 'echo hi'`,
		`ksh -c 'echo hi'`,
		`env`,
		`env > /tmp/out`,
		`eval 'true'`,
		`source /dev/null`,
		`. /dev/null`,
		`exec /bin/sh`,
		`command printf hi`,
		`builtin printf hi`,
		`alias a=b`,
		`function f { true; }`,
		`read x`,
		`cat /etc/passwd`,
		`head /etc/passwd`,
		`awk '{print}' /etc/passwd`,
		`sed 'p' /etc/passwd`,
		`find /tmp`,
		`xargs echo`,
		`perl -e 1`,
		`python -c 1`,
		`python3 -c 1`,
		`ruby -e 1`,
		`node -e 1`,
		`dd if=/etc/passwd bs=1024 count=1`,
		`dd if=/dev/zero of=/tmp/x bs=1 count=1`,
		`printf '%s' /etc/*`,
		`printf -v X 1`,
		`printf 'hi' > /tmp/out`,
		`p'r'intf 'hi'`,
		`p\rintf 'hi'`,
		`/usr/bin/printf 'hi'`,
		`pr[i]ntf 'hi'`,
		`pr?ntf 'hi'`,
		`pr*tf 'hi'`,
		`pr{i,o}ntf 'hi'`,
		`(printf 'hi')`,
		`{ printf 'hi'; }`,
		`printf 'hi' &`,
		`< /etc/passwd`,
	}
	for _, cmd := range rawBlocked {
		if !hasUnsafeRawPrecheckProgramInvocation(cmd) {
			t.Errorf("hasUnsafeRawPrecheckProgramInvocation(%q) = false, want true", cmd)
		}
	}
}

func TestPrecheck3096PositiveConfinedWorkDirControls(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX binaries and git fixture")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}

	confinedRoot, _, _, _, _ := setupPrecheck3096Fixture(t)
	confinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: confinedRoot,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: confinedRunner,
	})

	_, jqErr := exec.LookPath("jq")

	cases := []struct {
		name       string
		cmd        string
		wantPassed bool
		wantCode   int
		requiresJQ bool
	}{
		{name: "true", cmd: "true", wantPassed: true, wantCode: 0},
		{name: "false", cmd: "false", wantPassed: false, wantCode: 1},
		{name: "false_or_true", cmd: "false || true", wantPassed: true, wantCode: 0},
		{name: "git_status_short", cmd: "git status --short", wantPassed: true, wantCode: 0},
		{name: "git_branch_show_current", cmd: "git branch --show-current", wantPassed: true, wantCode: 0},
		{name: "git_show_readme", cmd: "git show HEAD:README.md", wantPassed: true, wantCode: 0},
		{name: "ls_src", cmd: "ls src", wantPassed: true, wantCode: 0},
		{name: "stat_src_readme", cmd: "stat src/README.md", wantPassed: true, wantCode: 0},
		{name: "test_f_src_readme", cmd: "test -f src/README.md", wantPassed: true, wantCode: 0},
		{name: "bracket_d_src", cmd: "[ -d src ]", wantPassed: true, wantCode: 0},
		{name: "jq_confined_data", cmd: `jq -e '.ok == true and .count == 3' data.json`, wantPassed: true, wantCode: 0, requiresJQ: true},
		{name: "chained_git_test_ls", cmd: "git status --short && test -f src/README.md && ls src", wantPassed: true, wantCode: 0},
		{name: "chained_or_missing_fallback", cmd: "test -f missing.txt || true", wantPassed: true, wantCode: 0},
		{name: "chained_and_false_clean_exit", cmd: "test -f src/README.md && false", wantPassed: false, wantCode: 1},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.requiresJQ && jqErr != nil {
				t.Skip("jq binary not installed")
			}
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_3096_pos_" + tc.name,
				TenantID:        "ten_1",
				PrecheckCommand: &cmd,
			}
			for label, runner := range map[string]PrecheckRunner{
				"confined_workdir_runner": confinedRunner,
				"daemon_server_fallback":  daemonFallback,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) err=%v", label, cmd, err)
				}
				if res.RejectedByPolicy {
					t.Fatalf("%s(%q) unexpectedly RejectedByPolicy: %+v", label, cmd, res)
				}
				if res.Passed != tc.wantPassed || res.ExitCode != tc.wantCode {
					t.Fatalf("%s(%q) = %+v, want Passed=%v ExitCode=%d", label, cmd, res, tc.wantPassed, tc.wantCode)
				}
			}
		})
	}
}

func TestPrecheck3096LegacyTrailingSemicolonAndEmptyQuotedRedirectCompat(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	confinedRoot := t.TempDir()
	unconfinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	confinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: confinedRoot,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: unconfinedRunner,
	})

	t.Run("unconfined_single_trailing_semicolon_passes", func(t *testing.T) {
		t.Parallel()
		for _, raw := range []string{
			"true;",
			"printf 'ok'; ",
			"printf 'ok';\t",
		} {
			cmd := raw
			res, err := unconfinedRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("unconfinedRunner(%q) err=%v", cmd, err)
			}
			if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("unconfinedRunner(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", cmd, res)
			}
		}
	})

	t.Run("unconfined_malformed_semicolons_and_dangling_ops_rejected", func(t *testing.T) {
		t.Parallel()
		for _, raw := range []string{
			";",
			";;",
			"true;;",
			"true; ;",
			"; true",
			"true &&",
			"true ||",
			"true |",
		} {
			cmd := raw
			res, err := unconfinedRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3096RejectedZeroLeak(t, "unconfinedRunner", cmd, res, err, "")
		}
	})

	t.Run("unconfined_empty_quoted_arg_before_approved_redirect_passes", func(t *testing.T) {
		t.Parallel()
		for _, raw := range []string{
			`printf '[%s]' ''>&2; exit 7`,
			`printf '[%s]' "">&2; exit 7`,
			`printf '[%s]' '' >&2; exit 7`,
		} {
			cmd := raw
			res, err := unconfinedRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("unconfinedRunner(%q) err=%v", cmd, err)
			}
			if res.Passed || res.RejectedByPolicy || res.ExitCode != 7 || res.Detail != "exit 7: []" {
				t.Fatalf("unconfinedRunner(%q) = %+v, want Passed=false RejectedByPolicy=false ExitCode=7 Detail=%q", cmd, res, "exit 7: []")
			}
		}
	})

	t.Run("unconfined_unapproved_redirects_and_quoted_fd_smuggling_rejected", func(t *testing.T) {
		t.Parallel()
		marker := filepath.ToSlash(filepath.Join(t.TempDir(), "should_not_exist"))
		for _, raw := range []string{
			`printf '[%s]' ''>` + marker,
			`printf '[%s]' "2">` + marker,
			`printf '[%s]' '1'>&2`,
			`printf '[%s]' "2">/dev/null`,
			`printf '[%s]' ''2>/dev/null`,
			`printf '[%s]' ''< /etc/passwd`,
			`printf '[%s]' ''>&2>` + marker,
			`''>&2`,
		} {
			cmd := raw
			res, err := unconfinedRunner(context.Background(), Reminder{PrecheckCommand: &cmd})
			assertPrecheck3096RejectedZeroLeak(t, "unconfinedRunner", cmd, res, err, marker)
		}
	})

	t.Run("confined_workdir_and_daemon_normalization_unchanged", func(t *testing.T) {
		t.Parallel()
		for _, raw := range []string{
			"true;",
			`printf '[%s]' ''>&2; exit 7`,
		} {
			cmd := raw
			if _, normErr := normalizePrecheckCommand(&cmd); !errors.Is(normErr, ErrPrecheckInvalid) {
				t.Fatalf("normalizePrecheckCommand(%q) err=%v, want ErrPrecheckInvalid", cmd, normErr)
			}
			for label, runner := range map[string]PrecheckRunner{
				"confined_workdir_runner": confinedRunner,
				"daemon_server_fallback":  daemonFallback,
			} {
				res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
				assertPrecheck3096RejectedZeroLeak(t, label, cmd, res, err, "")
			}
		}
	})
}
