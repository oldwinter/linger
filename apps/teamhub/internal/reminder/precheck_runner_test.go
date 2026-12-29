package reminder

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func strPtr(v string) *string {
	return &v
}

func TestPrecheckRunnerExitZeroPasses(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	res, err := runner(context.Background(), Reminder{
		ID:              "routine_pass",
		PrecheckCommand: strPtr("printf 'all clear\\n' && exit 0"),
	})
	if err != nil {
		t.Fatalf("runner returned unexpected error: %v", err)
	}
	if !res.Passed || res.ExitCode != 0 {
		t.Fatalf("got %+v, want Passed=true ExitCode=0", res)
	}
}

func TestPrecheckRunnerNonZeroExitCapturesSanitizedDetail(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	cmd := `printf '\033[31mno new failures\033[0m\007\nsecond\tline\n' >&2; exit 7`
	res, err := runner(context.Background(), Reminder{
		ID:              "routine_fail",
		PrecheckCommand: &cmd,
	})
	if err != nil {
		t.Fatalf("runner returned unexpected error: %v", err)
	}
	if res.Passed || res.ExitCode != 7 {
		t.Fatalf("got %+v, want Passed=false ExitCode=7", res)
	}
	if !strings.Contains(res.Detail, "exit 7: no new failures second line") {
		t.Fatalf("Detail = %q, want sanitized stdout/stderr with exit code", res.Detail)
	}
	if strings.ContainsAny(res.Detail, "\x00\x07\x1b\r\n\t") {
		t.Fatalf("Detail still contains control characters: %q", res.Detail)
	}
}

func TestPrecheckRunnerNonZeroSilentExit(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	res, err := runner(context.Background(), Reminder{
		ID:              "routine_silent_fail",
		PrecheckCommand: strPtr("exit 2"),
	})
	if err != nil {
		t.Fatalf("runner returned unexpected error: %v", err)
	}
	if res.Passed || res.ExitCode != 2 {
		t.Fatalf("got %+v, want Passed=false ExitCode=2", res)
	}
	if res.Detail != "precheck exited with status 2" {
		t.Fatalf("Detail = %q, want %q", res.Detail, "precheck exited with status 2")
	}
}

func TestPrecheckRunnerTimeoutKillsGrandchildIgnoringSIGTERM(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX process-group SIGKILL verification")
	}

	dir := t.TempDir()
	pidFile := filepath.Join(dir, "grandchild.pid")
	// Spawn a nested subshell that traps and ignores SIGTERM, writes its own
	// PID, and sleeps. Verify NewPrecheckRunner rejects raw sh/trap commands
	// fail-closed, while exercising the lower-level subprocess runner directly
	// to prove timeout SIGKILLs the entire process group with zero survivors.
	blockedPIDFile := filepath.Join(dir, "blocked.pid")
	blockedCmd := `trap '' TERM; sh -c 'trap "" TERM; echo $$ > "` + blockedPIDFile + `"; sleep 30' & wait`
	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 400 * time.Millisecond,
	})
	if blockedRes, blockedErr := runner(context.Background(), Reminder{
		ID:              "routine_timeout_blocked",
		PrecheckCommand: &blockedCmd,
	}); blockedErr != nil || blockedRes.Passed || !blockedRes.RejectedByPolicy {
		t.Fatalf("NewPrecheckRunner must reject raw sh/trap command, got res=%+v err=%v", blockedRes, blockedErr)
	}
	if _, statErr := os.Stat(blockedPIDFile); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("rejected sh/trap command unexpectedly spawned subprocess and created %s", blockedPIDFile)
	}

	cmd := `trap '' TERM; sh -c 'trap "" TERM; echo $$ > "` + pidFile + `"; sleep 30' & wait`
	start := time.Now()
	res, err := runRawShellPrecheckWithHostEnv(context.Background(), cmd, 400*time.Millisecond, os.Environ())
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("timeout must not return scheduler error, got: %v", err)
	}
	if res.Passed {
		t.Fatalf("timed-out precheck must not pass: %+v", res)
	}
	if !strings.Contains(res.Detail, "timed out") {
		t.Fatalf("Detail = %q, want timeout explanation", res.Detail)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("timed-out precheck took %s, expected fast SIGKILL cleanup", elapsed)
	}

	rawPID, readErr := os.ReadFile(pidFile)
	if readErr != nil {
		t.Fatalf("grandchild did not write pid file before timeout: %v", readErr)
	}
	grandchildPID, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID)))
	if convErr != nil || grandchildPID <= 0 {
		t.Fatalf("invalid grandchild pid %q: %v", string(rawPID), convErr)
	}

	// Verify the SIGTERM-ignoring grandchild is gone.
	deadline := time.Now().Add(1 * time.Second)
	for {
		proc, findErr := os.FindProcess(grandchildPID)
		if findErr != nil {
			break
		}
		sigErr := proc.Signal(syscall.Signal(0))
		if sigErr != nil {
			break
		}
		if time.Now().After(deadline) {
			_ = proc.Kill()
			t.Fatalf("grandchild pid %d survived precheck timeout SIGKILL", grandchildPID)
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestPrecheckRunnerTruncatesHugeOutputWithoutOOM(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 10 * time.Second,
	})
	// Emit ~2 MiB across stdout and stderr then fail.
	cmd := `dd if=/dev/zero bs=4096 count=512 2>/dev/null | tr '\0' 'X' >&2; exit 1`
	res, err := runner(context.Background(), Reminder{
		ID:              "routine_huge_output",
		PrecheckCommand: &cmd,
	})
	if err != nil {
		t.Fatalf("runner returned unexpected error: %v", err)
	}
	if res.Passed || res.ExitCode != 1 {
		t.Fatalf("got %+v, want Passed=false ExitCode=1", res)
	}
	if len(res.Detail) > maxPrecheckOutputBytes {
		t.Fatalf("Detail length = %d, exceeds bound %d", len(res.Detail), maxPrecheckOutputBytes)
	}
	if !strings.Contains(res.Detail, "(truncated)") {
		t.Fatalf("Detail = %q, want truncation indicator", res.Detail[:min(len(res.Detail), 120)])
	}
}

func TestPrecheckRunnerStripsSensitiveEnvAndPreservesSafeAllowlist(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	homeDir := t.TempDir()
	outFile := filepath.Join(t.TempDir(), "child-env.txt")

	// Set live process env secrets to prove default os.Environ path strips them.
	t.Setenv("DATABASE_URL", "postgres://secret-user:secret-pass@db.internal/prod")
	t.Setenv("TEAMHUB_DATABASE_URL", "postgres://teamhub:secret@db.internal/teamhub")
	t.Setenv("TEAMHUB_MASTER_KEY", "super-secret-master-key")
	t.Setenv("TEAMHUB_LOCAL_IDENTITY_KEY", "super-secret-local-identity")
	t.Setenv("TEAMHUB_SECRET_ENCRYPTION_KEY", "super-secret-encryption-key")
	t.Setenv("LINGER_SECRET_SEED", "super-secret-linger-seed-value-32chars")
	t.Setenv("OPENAI_API_KEY", "sk-secret-openai-key")
	t.Setenv("ANTHROPIC_API_KEY", "sk-ant-secret-anthropic-key")
	t.Setenv("GEMINI_API_KEY", "AIzaSecretGeminiKey")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "wJalrXUtnFEMI/secret")
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE")
	t.Setenv("GITHUB_TOKEN", "ghp_secret_github_token")
	t.Setenv("CUSTOM_PASSWORD", "hunter2")
	t.Setenv("APP_SECRET", "top-secret")
	t.Setenv("HTTPS_PROXY", "http://proxyuser:proxypass@127.0.0.1:7890")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:7890")
	t.Setenv("NO_PROXY", "localhost,127.0.0.1")
	t.Setenv("HOME", homeDir)
	t.Setenv("USER", "precheck-tester")
	t.Setenv("LANG", "en_US.UTF-8")
	t.Setenv("LC_ALL", "en_US.UTF-8")
	t.Setenv("TERM", "xterm-256color")
	t.Setenv("PATH", "/custom/tool/bin")

	blockedOutFile := filepath.Join(t.TempDir(), "blocked-env.txt")
	blockedCmd := `env > "` + blockedOutFile + `"`
	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	if blockedRes, blockedErr := runner(context.Background(), Reminder{
		ID:              "routine_env_audit_blocked",
		PrecheckCommand: &blockedCmd,
	}); blockedErr != nil || blockedRes.Passed || !blockedRes.RejectedByPolicy {
		t.Fatalf("NewPrecheckRunner must reject raw env redirection, got res=%+v err=%v", blockedRes, blockedErr)
	}
	if _, statErr := os.Stat(blockedOutFile); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("rejected env command unexpectedly created %s", blockedOutFile)
	}

	cmd := `env > "` + outFile + `"`
	res, err := runRawShellPrecheckWithHostEnv(context.Background(), cmd, 5*time.Second, os.Environ())
	if err != nil {
		t.Fatalf("runner returned unexpected error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("env dump precheck failed: %+v", res)
	}

	raw, err := os.ReadFile(outFile)
	if err != nil {
		t.Fatalf("failed reading child env dump: %v", err)
	}
	childEnv := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			childEnv[k] = v
		}
	}

	forbidden := []string{
		"DATABASE_URL",
		"TEAMHUB_DATABASE_URL",
		"TEAMHUB_MASTER_KEY",
		"TEAMHUB_LOCAL_IDENTITY_KEY",
		"TEAMHUB_SECRET_ENCRYPTION_KEY",
		"LINGER_SECRET_SEED",
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"GEMINI_API_KEY",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_ACCESS_KEY_ID",
		"GITHUB_TOKEN",
		"CUSTOM_PASSWORD",
		"APP_SECRET",
		"HTTPS_PROXY", // Dropped because it carried user:pass credentials.
	}
	for _, key := range forbidden {
		if val, exists := childEnv[key]; exists {
			t.Errorf("sensitive env %s leaked into precheck child (value=%q)", key, val)
		}
	}

	wantExact := map[string]string{
		"HOME":       homeDir,
		"USER":       "precheck-tester",
		"LANG":       "en_US.UTF-8",
		"LC_ALL":     "en_US.UTF-8",
		"TERM":       "xterm-256color",
		"HTTP_PROXY": "http://127.0.0.1:7890",
		"NO_PROXY":   "localhost,127.0.0.1",
	}
	for key, want := range wantExact {
		if got := childEnv[key]; got != want {
			t.Errorf("safe env %s = %q, want %q", key, got, want)
		}
	}

	pathEntries := filepath.SplitList(childEnv["PATH"])
	for _, required := range []string{"/custom/tool/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"} {
		found := false
		for _, entry := range pathEntries {
			if entry == required {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("PATH %q missing required entry %q", childEnv["PATH"], required)
		}
	}
}

func TestPrecheckRunnerDisabledFailsClosedWithoutSpawning(t *testing.T) {
	t.Parallel()

	marker := filepath.Join(t.TempDir(), "should-not-exist")
	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: false,
		Timeout: 5 * time.Second,
	})
	cmd := `touch "` + marker + `"`
	res, err := runner(context.Background(), Reminder{
		ID:              "routine_disabled",
		PrecheckCommand: &cmd,
	})
	if err != nil {
		t.Fatalf("disabled runner returned error: %v", err)
	}
	if res.Passed {
		t.Fatalf("disabled runner must fail closed, got %+v", res)
	}
	if !strings.Contains(res.Detail, "disabled") {
		t.Fatalf("Detail = %q, want disabled notice", res.Detail)
	}
	if _, statErr := os.Stat(marker); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("disabled runner spawned subprocess and created %s", marker)
	}
}

func TestPrecheckRunnerRejectsEmptyAndMultilineCommands(t *testing.T) {
	t.Parallel()

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	cases := []struct {
		name string
		cmd  *string
	}{
		{name: "nil command", cmd: nil},
		{name: "whitespace command", cmd: strPtr("   ")},
		{name: "multiline command", cmd: strPtr("echo hi\nexit 0")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			res, err := runner(context.Background(), Reminder{
				ID:              "routine_invalid",
				PrecheckCommand: tc.cmd,
			})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if res.Passed {
				t.Fatalf("invalid command must fail closed: %+v", res)
			}
		})
	}
}

func TestPrecheckRunnerCleansUpBackgroundChildHoldingPipe(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	dir := t.TempDir()
	pidFile := filepath.Join(dir, "bg.pid")
	blockedPIDFile := filepath.Join(dir, "blocked-bg.pid")
	blockedCmd := `sh -c 'echo $$ > "` + blockedPIDFile + `"; sleep 30' & echo done >&2; exit 1`
	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})
	if blockedRes, blockedErr := runner(context.Background(), Reminder{
		ID:              "routine_bg_child_blocked",
		PrecheckCommand: &blockedCmd,
	}); blockedErr != nil || blockedRes.Passed || !blockedRes.RejectedByPolicy {
		t.Fatalf("NewPrecheckRunner must reject raw sh background child, got res=%+v err=%v", blockedRes, blockedErr)
	}
	if _, statErr := os.Stat(blockedPIDFile); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("rejected sh command unexpectedly created %s", blockedPIDFile)
	}

	cmd := `sh -c 'echo $$ > "` + pidFile + `"; sleep 30' & echo done >&2; exit 1`
	start := time.Now()
	res, err := runRawShellPrecheckWithHostEnv(context.Background(), cmd, 5*time.Second, os.Environ())
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Passed || res.ExitCode != 1 {
		t.Fatalf("got %+v, want Passed=false ExitCode=1", res)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("lingering background child delayed return to %s", elapsed)
	}
	if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
		if bgPID, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && bgPID > 0 {
			deadline := time.Now().Add(1 * time.Second)
			for {
				proc, findErr := os.FindProcess(bgPID)
				if findErr != nil || proc.Signal(syscall.Signal(0)) != nil {
					break
				}
				if time.Now().After(deadline) {
					_ = proc.Kill()
					t.Fatalf("background child pid %d survived precheck completion", bgPID)
				}
				time.Sleep(15 * time.Millisecond)
			}
		}
	}
}

func TestPrecheckRunnerContextCancelTerminatesSubprocess(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(150*time.Millisecond, cancel)

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 10 * time.Second,
	})
	start := time.Now()
	res, err := runner(ctx, Reminder{
		ID:              "routine_cancel",
		PrecheckCommand: strPtr("sleep 30"),
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled (res=%+v)", err, res)
	}
	if res.Passed {
		t.Fatalf("canceled precheck must not pass: %+v", res)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("canceled precheck took %s to exit", elapsed)
	}
}
