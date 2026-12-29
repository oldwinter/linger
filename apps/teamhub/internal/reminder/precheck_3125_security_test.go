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

func runGitFixtureOut(t *testing.T, dir string, env []string, args ...string) string {
	t.Helper()
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git binary not installed")
	}
	cmd := exec.CommandContext(t.Context(), git, args...)
	cmd.Dir = dir
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func assertPrecheck3125RejectedZeroLeak(
	t *testing.T,
	label, cmd string,
	res PrecheckResult,
	err error,
	canaries ...string,
) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s(%q) unexpected err: %v", label, cmd, err)
	}
	if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
		t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
	}
	combined := res.Output + "\n" + res.Detail
	for _, canary := range canaries {
		if canary != "" && strings.Contains(combined, canary) {
			t.Fatalf("%s(%q) leaked canary %q in output/detail: %q", label, cmd, canary, combined)
		}
	}
}

func TestPrecheck3125Finding1RawGitGlobLinearTimeNoReDoS(t *testing.T) {
	t.Parallel()

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})

	timingCases := []struct {
		name      string
		cmd       string
		runRunner bool
		budget    time.Duration
	}{
		{
			name:      "exact_1000b_brace_unclosed_brackets",
			cmd:       strings.Repeat("{a,b}", 5) + strings.Repeat("[", 975),
			runRunner: true,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "exact_1000b_env_brace_unclosed_brackets",
			cmd:       "env " + strings.Repeat("{a,b}", 5) + strings.Repeat("[", 971),
			runRunner: true,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "10000_unclosed_brackets",
			cmd:       strings.Repeat("[", 10000),
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "10000_star_unclosed_brackets",
			cmd:       "*" + strings.Repeat("[", 10000),
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "50000_star_unclosed_brackets",
			cmd:       "*" + strings.Repeat("[", 50000),
			runRunner: false,
			budget:    500 * time.Millisecond,
		},
		{
			name:      "brace_5_10000_unclosed_with_close",
			cmd:       strings.Repeat("{a,b}", 5) + strings.Repeat("[", 10000) + "]",
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "10000_repeated_star_bracket_close",
			cmd:       strings.Repeat("*[", 5000) + "]",
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "5000_posix_class_open_with_trailing_close",
			cmd:       strings.Repeat("[:", 5000) + "]",
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "5000_unclosed_brackets_then_posix_class",
			cmd:       strings.Repeat("[", 5000) + "[:alpha:]",
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "5000_posix_open_with_trailing_colon_close",
			cmd:       "[" + strings.Repeat("[:", 5000) + ":]",
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "1000b_single_part_braces",
			cmd:       strings.Repeat("{a}", 333),
			runRunner: true,
			budget:    250 * time.Millisecond,
		},
		{
			name:      "1001b_nested_single_part_braces",
			cmd:       strings.Repeat("{", 500) + "a" + strings.Repeat("}", 500),
			runRunner: false,
			budget:    250 * time.Millisecond,
		},
	}

	for _, tc := range timingCases {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			blocked := hasUnsafeRawPrecheckProgramInvocation(tc.cmd)
			elapsed := time.Since(start)
			t.Logf("%s: len=%d elapsed=%s", tc.name, len(tc.cmd), elapsed)
			if !blocked {
				t.Fatalf("hasUnsafeRawPrecheckProgramInvocation(%s) = false, want true", tc.name)
			}
			if elapsed > tc.budget {
				t.Fatalf("%s took %s, exceeds linear-time budget %s", tc.name, elapsed, tc.budget)
			}
			if tc.runRunner {
				cmd := tc.cmd
				rStart := time.Now()
				res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
				rElapsed := time.Since(rStart)
				t.Logf("%s runner: elapsed=%s", tc.name, rElapsed)
				assertPrecheck3125RejectedZeroLeak(t, "unconfined_runner", tc.name, res, err)
				if rElapsed > tc.budget {
					t.Fatalf("%s runner took %s, exceeds linear-time budget %s", tc.name, rElapsed, tc.budget)
				}
			}
		})
	}

	// Ensure zero bypass regression on #3096 R11 glob/brace/POSIX-class git payloads.
	mustDetectGit := []string{
		`/usr/bin/g[i]t -C /tmp status`,
		`/usr/bin/g?t -C /tmp status`,
		`/usr/bin/g*t -C /tmp status`,
		`/{usr,bin}/git -C /tmp status`,
		`/usr/bin/g{i,o}t -C /tmp status`,
		`/usr/bin/g{a..z}t -C /tmp status`,
		`/usr/bin/g[[:alpha:]]t -C /tmp status`,
		`/usr/bin/g[!a]t -C /tmp status`,
		`/usr/bin/g[^a]t -C /tmp status`,
		`/bin/s[h] -c '/usr/bin/g[i]t -C /tmp show HEAD:.env'`,
		`env /usr/bin/g[i]t -C /tmp status`,
		strings.Repeat("{a,b}", 6) + `git status`,
	}
	for _, cmd := range mustDetectGit {
		if !hasUnsafeRawGitInvocation(cmd) {
			t.Errorf("hasUnsafeRawGitInvocation(%q) = false, want true", cmd)
		}
		if !hasUnsafeRawPrecheckProgramInvocation(cmd) {
			t.Errorf("hasUnsafeRawPrecheckProgramInvocation(%q) = false, want true", cmd)
		}
	}
}

func TestPrecheck3125Finding2ServerFallbackRejectsGHAndTeamHub(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX executable stubs")
	}

	outer := t.TempDir()
	binDir := filepath.Join(outer, "bin")
	workDir := filepath.Join(outer, "workspace")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatalf("mkdir workspace: %v", err)
	}

	ghMarker := filepath.Join(outer, "gh_executed_marker")
	teamhubMarker := filepath.Join(outer, "teamhub_executed_marker")
	outsideOutput := filepath.ToSlash(filepath.Join(outer, "stolen_doc.md"))

	writeStub := func(name, marker string) {
		t.Helper()
		script := "#!/bin/sh\n: > \"" + marker + "\"\nprintf 'STUB_%s_RAN\\n' \"" + name + "\"\nexit 0\n"
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(script), 0o700); err != nil {
			t.Fatalf("write stub %s: %v", name, err)
		}
	}
	writeStub("gh", ghMarker)
	writeStub("teamhub", teamhubMarker)

	baseEnv := func() []string {
		return []string{
			"PATH=" + binDir + ":" + os.Getenv("PATH"),
			"HOME=" + outer,
		}
	}
	unconfinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		BaseEnv: baseEnv,
	})
	confinedRunner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: workDir,
		BaseEnv: baseEnv,
	})
	daemonUnconfinedFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: unconfinedRunner,
	})
	daemonConfinedFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: confinedRunner,
	})

	runners := map[string]PrecheckRunner{
		"unconfined_runner":          unconfinedRunner,
		"confined_runner":            confinedRunner,
		"daemon_unconfined_fallback": daemonUnconfinedFallback,
		"daemon_confined_fallback":   daemonConfinedFallback,
	}

	blocked := []struct {
		name string
		cmd  string
	}{
		{"teamhub_docs_get_output_outside", "teamhub docs get doc_1 --output " + outsideOutput},
		{"gh_pr_list_imds_web", "gh pr list -R 169.254.169.254/a/b --web"},
		{"gh_repo_view", "gh repo view"},
		{"chained_true_and_gh", "true && gh repo view"},
		{"chained_false_or_teamhub", "false || teamhub automation list"},
	}

	for _, tc := range blocked {
		t.Run(tc.name, func(t *testing.T) {
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3125_f2_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, "STUB_gh_RAN", "STUB_teamhub_RAN")
			}
			for _, m := range []string{ghMarker, teamhubMarker} {
				if _, statErr := os.Stat(m); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("command %q unexpectedly spawned server CLI and created %s", cmd, m)
				}
			}
		})
	}

	// Daemon-side normalization must still permit read-only gh and teamhub commands.
	for _, daemonAllowed := range []string{
		"gh pr list --repo oldwinter/linger --json number --jq 'length'",
		"gh repo view",
		"teamhub automation list",
	} {
		cmd := daemonAllowed
		if _, err := normalizePrecheckCommand(&cmd); err != nil {
			t.Errorf("normalizePrecheckCommand(%q) unexpected err=%v", cmd, err)
		}
	}
}

func TestPrecheck3125Finding7HardlinksAndRecursiveLSBlocked(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX hardlinks and binaries")
	}

	const (
		outsideJSONCanary   = "OUTSIDE_HARDLINK_JSON_CANARY_3125"
		outsideTXTCanary    = "OUTSIDE_HARDLINK_TXT_CANARY_3125"
		teamhubJSONCanary   = "TEAMHUB_HARDLINK_JSON_CANARY_3125"
		teamhubHiddenSecret = "secret_filename_3125.json"
	)

	outer := t.TempDir()
	workDir := filepath.Join(outer, "workspace")
	srcDir := filepath.Join(workDir, "src")
	teamhubDir := filepath.Join(workDir, ".teamhub")
	for _, dir := range []string{srcDir, teamhubDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	outsideJSON := filepath.Join(outer, "outside_secret.json")
	outsideTXT := filepath.Join(outer, "outside_secret.txt")
	teamhubSecret := filepath.Join(teamhubDir, "secret.json")
	if err := os.WriteFile(outsideJSON, []byte(`{"secret":"`+outsideJSONCanary+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write outsideJSON: %v", err)
	}
	if err := os.WriteFile(outsideTXT, []byte(outsideTXTCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write outsideTXT: %v", err)
	}
	if err := os.WriteFile(teamhubSecret, []byte(`{"token":"`+teamhubJSONCanary+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write teamhubSecret: %v", err)
	}
	if err := os.WriteFile(filepath.Join(teamhubDir, teamhubHiddenSecret), []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write hidden teamhub file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "data.json"), []byte(`{"ok":true}`+"\n"), 0o600); err != nil {
		t.Fatalf("write data.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "README.md"), []byte("ok\n"), 0o600); err != nil {
		t.Fatalf("write src/README.md: %v", err)
	}

	if err := os.Link(outsideJSON, filepath.Join(workDir, "hl_outside.json")); err != nil {
		t.Fatalf("hardlink hl_outside.json: %v", err)
	}
	if err := os.Link(outsideTXT, filepath.Join(workDir, "hl_outside.txt")); err != nil {
		t.Fatalf("hardlink hl_outside.txt: %v", err)
	}
	if err := os.Link(teamhubSecret, filepath.Join(workDir, "hl_teamhub.json")); err != nil {
		t.Fatalf("hardlink hl_teamhub.json: %v", err)
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: workDir,
	})
	daemonFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: runner,
	})
	runners := map[string]PrecheckRunner{
		"confined_runner":        runner,
		"daemon_server_fallback": daemonFallback,
	}

	canaries := []string{outsideJSONCanary, outsideTXTCanary, teamhubJSONCanary, teamhubHiddenSecret}
	blocked := []struct {
		name string
		cmd  string
	}{
		{"jq_hardlink_outside", `jq -e '.' hl_outside.json && false`},
		{"jq_hardlink_teamhub", `jq -e '.' hl_teamhub.json && false`},
		{"stat_hardlink_outside", `stat hl_outside.txt && false`},
		{"test_f_hardlink_outside", `test -f hl_outside.txt`},
		{"bracket_f_hardlink_outside", `[ -f hl_outside.txt ]`},
		{"ls_hardlink_outside", `ls hl_outside.txt && false`},
		{"ls_laR_dot", `ls -laR . && false`},
		{"ls_R_bare", `ls -R && false`},
		{"ls_Rla_src", `ls -Rla src && false`},
		{"ls_long_recursive", `ls --recursive . && false`},
	}

	for _, tc := range blocked {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{ID: "rem_3125_f7_" + tc.name, TenantID: "ten_1", PrecheckCommand: &cmd}
			for label, r := range runners {
				res, err := r(context.Background(), rem)
				assertPrecheck3125RejectedZeroLeak(t, label, cmd, res, err, canaries...)
			}
		})
	}

	_, jqErr := exec.LookPath("jq")
	allowed := []struct {
		name       string
		cmd        string
		requiresJQ bool
	}{
		{"ls_bare", "ls", false},
		{"ls_la", "ls -la", false},
		{"ls_src", "ls src", false},
		{"stat_data_json", "stat data.json", false},
		{"test_f_data_json", "test -f data.json", false},
		{"test_missing_or_true", "test -f missing.txt || true", false},
		{"jq_data_json", `jq -e '.ok == true' data.json`, true},
	}
	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.requiresJQ && jqErr != nil {
				t.Skip("jq binary not installed")
			}
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil || !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("allow %q = %+v err=%v, want Passed=true", cmd, res, err)
			}
		})
	}
}
