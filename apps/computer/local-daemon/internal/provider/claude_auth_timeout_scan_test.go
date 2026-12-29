package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestClaudeDiscoveryDefaultTimeoutManagedHomeScanPolicies(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	root := t.TempDir()
	executable := filepath.Join(root, "claude")
	hostConfig := filepath.Join(root, ".claude")
	if err := os.MkdirAll(hostConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
	if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
		t.Fatal(err)
	}

	makeManagedHomes := func(name string, count int) (string, []string) {
		t.Helper()
		homes := filepath.Join(root, name)
		var dirs []string
		for index := range count {
			home := filepath.Join(homes, "claude", fmt.Sprintf("%064x", index+1))
			configDir := filepath.Join(home, ".claude")
			if err := os.MkdirAll(configDir, 0o700); err != nil {
				t.Fatal(err)
			}
			cred := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"%s-%d","expiresAt":%d}}`, name, index, 4102448400000+int64(index)*1000)
			if err := os.WriteFile(filepath.Join(configDir, ".credentials.json"), []byte(cred), 0o600); err != nil {
				t.Fatal(err)
			}
			used := time.Now().Add(time.Duration(index-count) * time.Minute)
			if err := os.Chtimes(home, used, used); err != nil {
				t.Fatal(err)
			}
			dirs = append(dirs, configDir)
		}
		return homes, dirs
	}

	// Keep macOS Keychain lookups completely inside the test fixture.
	securityPath := filepath.Join(root, "security")
	securityScript := `#!/bin/sh
if [ -n "$SLOW_SECURITY_SERVICE" ]; then
  for arg in "$@"; do
    if [ "$arg" = "$SLOW_SECURITY_SERVICE" ]; then
      if [ -n "$SLOW_SECURITY_TRACE" ]; then
        printf '%s\n' "$*" >> "$SLOW_SECURITY_TRACE"
      fi
      exec /bin/sleep 30
    fi
  done
fi
exit 44
`
	if err := os.WriteFile(securityPath, []byte(securityScript), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))

	claudeScript := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo '2.1.282 (Claude Code)'
  exit 0
fi
if [ "$1 $2 $3" = "auth status --json" ]; then
  echo "$CLAUDE_CONFIG_DIR" >> "$AUTH_TRACE"
  if [ -n "$FAILED_CONFIG" ] && [ "$CLAUDE_CONFIG_DIR" = "$FAILED_CONFIG" ]; then
    echo '{"loggedIn":false}'
    exit 1
  fi
  if [ -n "$SLOW_CONFIG" ] && [ "$CLAUDE_CONFIG_DIR" = "$SLOW_CONFIG" ]; then
    if [ -n "$SLOW_ENTERED_FILE" ]; then
      printf 'entered\n' > "$SLOW_ENTERED_FILE"
    fi
    exec /bin/sleep 30
  fi
  echo '{"loggedIn":true}'
  exit 0
fi
if [ "$1 $2" = "-p --input-format" ]; then
  IFS= read -r _request
  printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"linger-catalog","response":{"models":[{"value":"claude-fixture","displayName":"Claude fixture"}]}}}'
  exit 0
fi
if [ "$1 $2" = "-p --output-format" ]; then
  IFS= read -r _request
  printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"linger-computer-doctor"}}'
  exit 0
fi
exit 2
`
	if err := os.WriteFile(executable, []byte(claudeScript), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, securityPath)
	primeTestExecutable(t, executable, "AUTH_TRACE="+os.DevNull)

	baseEnv := func(tracePath, failedConfig, slowConfig, slowEntered string) map[string]string {
		return map[string]string{
			"HOME":              root,
			"PATH":              root + string(os.PathListSeparator) + "/usr/bin:/bin",
			"SHELL":             filepath.Join(root, "no-shell"),
			"AUTH_TRACE":        tracePath,
			"FAILED_CONFIG":     failedConfig,
			"SLOW_CONFIG":       slowConfig,
			"SLOW_ENTERED_FILE": slowEntered,
		}
	}

	t.Run("slow_managed_home_timeout_preserves_host_readiness_and_warns", func(t *testing.T) {
		prevAuthCap, prevStage := authProbeCap, discoveryStageBudget
		authProbeCap = 900 * time.Millisecond
		discoveryStageBudget = 5 * time.Second
		t.Cleanup(func() {
			authProbeCap, discoveryStageBudget = prevAuthCap, prevStage
		})

		homes, dirs := makeManagedHomes("homes-slow-first", 3)
		tracePath := filepath.Join(root, "trace-slow-first")
		slowEntered := filepath.Join(root, "entered-slow-first")
		logged := captureProbeLog(t)

		result, err := Discover(t.Context(), DiscoveryOptions{
			Runtimes:        []string{"claude"},
			ConfiguredPaths: map[string]string{"claude": executable},
			RuntimeHomeRoot: homes,
			Timeout:         0,
			Environment:     baseEnv(tracePath, "", dirs[2], slowEntered),
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" || result.Diagnostics[0].Error != nil {
			t.Fatalf("Discover(Timeout=0, slow managed home) = %+v, want ready without error", result.Diagnostics)
		}
		if len(result.Diagnostics[0].Models) != 1 {
			t.Fatalf("Discover(Timeout=0, slow managed home) models = %+v, want 1 model", result.Diagnostics[0].Models)
		}
		if _, err := os.Stat(slowEntered); err != nil {
			t.Fatalf("slow managed home was not entered: %v", err)
		}
		logText := logged.String()
		if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("expected WARN runner.runtime_auth.context_check_incomplete, got:\n%s", logText)
		}
	})

	t.Run("outer_deadline_during_slow_managed_home_preserves_host_readiness_and_warns", func(t *testing.T) {
		homes, dirs := makeManagedHomes("homes-outer-deadline", 2)

		for _, tc := range []struct {
			name string
			call func(ctx context.Context, env map[string]string) runtimeProbeOutcome
		}{
			{
				name: "probeRuntimeAuthentication",
				call: func(ctx context.Context, env map[string]string) runtimeProbeOutcome {
					return probeRuntimeAuthentication(ctx, "claude", executable, env, 0, probeOptions{runtimeHomeRoot: homes})
				},
			},
			{
				name: "runRuntimeAuthenticationProbe",
				call: func(ctx context.Context, env map[string]string) runtimeProbeOutcome {
					return runRuntimeAuthenticationProbe(ctx, "claude", executable, env, 0, probeOptions{runtimeHomeRoot: homes})
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tracePath := filepath.Join(root, "trace-outer-"+tc.name)
				slowEntered := filepath.Join(root, "entered-outer-"+tc.name)
				logged := captureProbeLog(t)
				outerCtx, cancel := context.WithTimeout(t.Context(), 800*time.Millisecond)
				defer cancel()

				outcome := tc.call(outerCtx, baseEnv(tracePath, "", dirs[1], slowEntered))
				if outcome.Status != "ready" || outcome.Code != "" {
					t.Fatalf("%s(outer deadline during slow managed home) = %+v, want ready", tc.name, outcome)
				}
				if _, err := os.Stat(slowEntered); err != nil {
					t.Fatalf("%s did not reach slow managed home before deadline: %v", tc.name, err)
				}
				logText := logged.String()
				if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") {
					t.Fatalf("%s missing WARN runner.runtime_auth.context_check_incomplete:\n%s", tc.name, logText)
				}
			})
		}

		t.Run("explicit_cancel_still_cancels_without_incomplete_warning", func(t *testing.T) {
			tracePath := filepath.Join(root, "trace-outer-cancel")
			slowEntered := filepath.Join(root, "entered-outer-cancel")
			logged := captureProbeLog(t)
			cancelCtx, cancel := context.WithCancel(t.Context())
			defer cancel()

			done := make(chan runtimeProbeOutcome, 1)
			go func() {
				done <- probeRuntimeAuthentication(cancelCtx, "claude", executable, baseEnv(tracePath, "", dirs[1], slowEntered), 0, probeOptions{runtimeHomeRoot: homes})
			}()
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(slowEntered); err == nil {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if _, err := os.Stat(slowEntered); err != nil {
				t.Fatalf("slow managed home did not start before cancel: %v", err)
			}
			cancel()
			outcome := <-done
			if outcome.Status != "error" || outcome.failureKind != runtimeProbeFailureCanceled {
				t.Fatalf("explicit cancel outcome = %+v, want canceled error", outcome)
			}
			if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
				t.Fatalf("explicit cancel emitted spurious context_check_incomplete warning:\n%s", logged.String())
			}
		})
	})

	t.Run("definite_logout_stops_early_without_visiting_later_slow_home", func(t *testing.T) {
		homes, dirs := makeManagedHomes("homes-early-logout", 2)

		t.Run("discover_default_timeout", func(t *testing.T) {
			tracePath := filepath.Join(root, "trace-early-logout-discover")
			slowEntered := filepath.Join(root, "entered-early-logout-discover")
			logged := captureProbeLog(t)

			result, err := Discover(t.Context(), DiscoveryOptions{
				Runtimes:        []string{"claude"},
				ConfiguredPaths: map[string]string{"claude": executable},
				RuntimeHomeRoot: homes,
				Timeout:         0,
				Environment:     baseEnv(tracePath, dirs[1], dirs[0], slowEntered),
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(result.Diagnostics) != 1 ||
				result.Diagnostics[0].Status != "authentication_required" ||
				result.Diagnostics[0].Error == nil ||
				result.Diagnostics[0].Error.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
				t.Fatalf("Discover(early logout) = %+v, want authentication_required", result.Diagnostics)
			}
			traceBytes, err := os.ReadFile(tracePath)
			if err != nil {
				t.Fatalf("read auth trace: %v", err)
			}
			trace := string(traceBytes)
			if !strings.Contains(trace, dirs[1]+"\n") {
				t.Fatalf("logged-out managed home %s was not visited:\n%s", dirs[1], trace)
			}
			if strings.Contains(trace, dirs[0]+"\n") {
				t.Fatalf("later slow managed home %s was visited after definite logout:\n%s", dirs[0], trace)
			}
			if _, err := os.Stat(slowEntered); !os.IsNotExist(err) {
				t.Fatalf("later slow managed home started after definite logout: err=%v", err)
			}
			if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
				t.Fatalf("early logout emitted spurious context_check_incomplete warning:\n%s", logged.String())
			}
		})

		t.Run("runRuntimeAuthenticationProbe", func(t *testing.T) {
			tracePath := filepath.Join(root, "trace-early-logout-direct")
			slowEntered := filepath.Join(root, "entered-early-logout-direct")
			logged := captureProbeLog(t)

			outcome := runRuntimeAuthenticationProbe(t.Context(), "claude", executable, baseEnv(tracePath, dirs[1], dirs[0], slowEntered), 0, probeOptions{runtimeHomeRoot: homes})
			if outcome.Status != "authentication_required" || outcome.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
				t.Fatalf("runRuntimeAuthenticationProbe(early logout) = %+v, want authentication_required", outcome)
			}
			traceBytes, err := os.ReadFile(tracePath)
			if err != nil {
				t.Fatalf("read auth trace: %v", err)
			}
			if strings.Contains(string(traceBytes), dirs[0]+"\n") {
				t.Fatalf("later slow managed home %s was visited after definite logout:\n%s", dirs[0], traceBytes)
			}
			if _, err := os.Stat(slowEntered); !os.IsNotExist(err) {
				t.Fatalf("later slow managed home started after definite logout: err=%v", err)
			}
			if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
				t.Fatalf("early logout emitted spurious context_check_incomplete warning:\n%s", logged.String())
			}
		})
	})

	t.Run("last_visited_managed_home_timeout_is_detected_and_warned", func(t *testing.T) {
		prevAuthCap, prevStage := authProbeCap, discoveryStageBudget
		authProbeCap = 900 * time.Millisecond
		discoveryStageBudget = 5 * time.Second
		t.Cleanup(func() {
			authProbeCap, discoveryStageBudget = prevAuthCap, prevStage
		})

		for _, tc := range []struct {
			name  string
			count int
		}{
			{name: "single_managed_home", count: 1},
			{name: "last_of_two_managed_homes", count: 2},
		} {
			t.Run(tc.name, func(t *testing.T) {
				homes, dirs := makeManagedHomes("homes-"+tc.name, tc.count)
				lastVisited := dirs[0] // Oldest mtime is visited last.
				tracePath := filepath.Join(root, "trace-"+tc.name)
				slowEntered := filepath.Join(root, "entered-"+tc.name)
				logged := captureProbeLog(t)

				result, err := Discover(t.Context(), DiscoveryOptions{
					Runtimes:        []string{"claude"},
					ConfiguredPaths: map[string]string{"claude": executable},
					RuntimeHomeRoot: homes,
					Timeout:         0,
					Environment:     baseEnv(tracePath, "", lastVisited, slowEntered),
				})
				if err != nil {
					t.Fatal(err)
				}
				if len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" || result.Diagnostics[0].Error != nil {
					t.Fatalf("Discover(%s) = %+v, want ready without error", tc.name, result.Diagnostics)
				}
				traceBytes, err := os.ReadFile(tracePath)
				if err != nil {
					t.Fatalf("read auth trace: %v", err)
				}
				trace := string(traceBytes)
				for _, dir := range dirs {
					if !strings.Contains(trace, dir+"\n") {
						t.Fatalf("%s did not visit managed home %s:\n%s", tc.name, dir, trace)
					}
				}
				if _, err := os.Stat(slowEntered); err != nil {
					t.Fatalf("%s did not enter last slow managed home: %v", tc.name, err)
				}
				logText := logged.String()
				if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") {
					t.Fatalf("%s failed to warn on last-visit timeout:\n%s", tc.name, logText)
				}
			})
		}
	})

	t.Run("inner_keychain_timeout_warns_and_preserves_host_readiness_before_outer_scan_budget", func(t *testing.T) {
		if runtime.GOOS != "darwin" {
			t.Skip("macOS Keychain inner timeout regression")
		}
		homes, dirs := makeManagedHomes("homes-inner-keychain-timeout", 1)
		absConfig, err := filepath.Abs(dirs[0])
		if err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(absConfig))
		targetService := "Claude Code-credentials-" + hex.EncodeToString(digest[:4])
		securityTrace := filepath.Join(root, "slow-security-trace")
		tracePath := filepath.Join(root, "trace-inner-keychain-timeout")
		t.Setenv("SLOW_SECURITY_SERVICE", targetService)
		t.Setenv("SLOW_SECURITY_TRACE", securityTrace)

		logged := captureProbeLog(t)
		started := time.Now()
		outcome := runRuntimeAuthenticationProbe(t.Context(), "claude", executable, baseEnv(tracePath, "", "", ""), 15*time.Second, probeOptions{runtimeHomeRoot: homes})
		elapsed := time.Since(started)

		if outcome.Status != "ready" || outcome.Code != "" {
			t.Fatalf("runRuntimeAuthenticationProbe(inner Keychain timeout) = %+v, want ready", outcome)
		}
		if elapsed >= 12*time.Second {
			t.Fatalf("inner 5s Keychain timeout waited for outer 15s budget (elapsed=%v)", elapsed)
		}
		traceBytes, err := os.ReadFile(securityTrace)
		if err != nil || !strings.Contains(string(traceBytes), targetService) {
			t.Fatalf("expected slow scoped Keychain call for %s: err=%v trace=%q", targetService, err, string(traceBytes))
		}
		logText := logged.String()
		if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("inner Keychain timeout failed to emit WARN runner.runtime_auth.context_check_incomplete:\n%s", logText)
		}
	})
}

func TestRuntimeAuthProbeMultiWaiterClaudeOptionalScanAndNonClaudeTeardown(t *testing.T) {
	t.Run("claude_150ms_non_last_waiter_receives_host_ready_and_warns_while_leader_finishes", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX fixture")
		}
		root := t.TempDir()
		executable := filepath.Join(root, "claude")
		hostConfig := filepath.Join(root, ".claude")
		homes := filepath.Join(root, "runtime-homes")
		managedHome := filepath.Join(homes, "claude", strings.Repeat("c", 64))
		managedConfig := filepath.Join(managedHome, ".claude")
		for _, dir := range []string{hostConfig, managedConfig} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
		managedCred := `{"claudeAiOauth":{"accessToken":"managed-token","expiresAt":4102448400000}}`
		if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(managedConfig, ".credentials.json"), []byte(managedCred), 0o600); err != nil {
			t.Fatal(err)
		}
		securityPath := filepath.Join(root, "security")
		if err := os.WriteFile(securityPath, []byte("#!/bin/sh\nexit 44\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))

		enteredFile := filepath.Join(root, "managed-entered")
		releaseFile := filepath.Join(root, "managed-release")
		script := `#!/bin/sh
if [ -n "$MANAGED_CONFIG" ] && [ "$CLAUDE_CONFIG_DIR" = "$MANAGED_CONFIG" ]; then
  printf 'entered\n' > "$ENTERED_FILE"
  while [ ! -f "$RELEASE_FILE" ]; do
    /bin/sleep 0.01
  done
  echo '{"loggedIn":false}'
  exit 1
fi
echo '{"loggedIn":true}'
`
		if err := os.WriteFile(executable, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, securityPath)
		primeTestExecutable(t, executable)

		envMap := map[string]string{
			"HOME":           root,
			"PATH":           root + string(os.PathListSeparator) + "/usr/bin:/bin",
			"MANAGED_CONFIG": managedConfig,
			"ENTERED_FILE":   enteredFile,
			"RELEASE_FILE":   releaseFile,
		}
		opts := probeOptions{runtimeHomeRoot: homes}
		logged := captureProbeLog(t)

		leaderDone := make(chan runtimeProbeOutcome, 1)
		go func() {
			leaderDone <- probeRuntimeAuthentication(t.Context(), "claude", executable, envMap, 0, opts)
		}()

		// Wait until host auth has succeeded, optionalScanReady is published,
		// and the shared flight is blocked inside the managed-home scan.
		waitDeadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(waitDeadline) {
			if _, err := os.Stat(enteredFile); err == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if _, err := os.Stat(enteredFile); err != nil {
			_ = os.WriteFile(releaseFile, []byte("go"), 0o600)
			<-leaderDone
			t.Fatalf("leader did not enter managed-home scan: %v", err)
		}

		// Launch a 150ms non-last waiter on the identical singleflight key.
		waiterCtx, waiterCancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
		defer waiterCancel()
		waiterOutcome := probeRuntimeAuthentication(waiterCtx, "claude", executable, envMap, 0, opts)

		// Release the leader so both goroutines settle before reading logs.
		if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		leaderOutcome := <-leaderDone

		if waiterOutcome.Status != "ready" || waiterOutcome.Code != "" {
			t.Fatalf("150ms non-last waiter outcome = %+v, want ready", waiterOutcome)
		}
		if leaderOutcome.Status != "authentication_required" || leaderOutcome.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("leader outcome = %+v, want authentication_required after release", leaderOutcome)
		}
		logText := logged.String()
		if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("150ms non-last waiter did not emit WARN runner.runtime_auth.context_check_incomplete:\n%s", logText)
		}
	})

	t.Run("cursor_deadline_during_teardown_returns_timeout_not_ready", func(t *testing.T) {
		origCursor := runtimeDetectionPolicies["cursor"]
		t.Cleanup(func() { runtimeDetectionPolicies["cursor"] = origCursor })
		runtimeDetectionPolicies["cursor"] = runtimeDetectionPolicy{
			authenticationProbe: func(ctx context.Context, _ string, _ map[string]string, _ time.Duration, _ probeOptions) runtimeProbeOutcome {
				<-ctx.Done()
				// Simulate a non-Claude teardown race that resolves to ready
				// after the caller's deadline has already fired.
				return runtimeProbeOutcome{Status: "ready"}
			},
			authenticationRefresh: true,
		}

		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		outcome := probeRuntimeAuthentication(ctx, "cursor", "/fixture/cursor-agent", map[string]string{"HOME": t.TempDir()}, 0, probeOptions{})
		if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !outcome.timedOut || outcome.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("cursor deadline during teardown = %+v, want timeout error (not ready)", outcome)
		}
	})
}

func TestClaudeHostProbeCleanupDeadlineNeverPublishesPostCancelReadiness(t *testing.T) {
	t.Run("darwin_slow_host_keychain_delete_returns_timeout_consistently_with_or_without_managed_homes", func(t *testing.T) {
		if runtime.GOOS != "darwin" {
			t.Skip("macOS Keychain delete cleanup regression")
		}
		root := t.TempDir()
		home := filepath.Join(root, "home")
		hostConfig := filepath.Join(home, ".claude")
		homes := filepath.Join(root, "runtime-homes")
		managedConfig := filepath.Join(homes, "claude", strings.Repeat("d", 64), ".claude")
		for _, dir := range []string{hostConfig, managedConfig} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
		managedCred := `{"claudeAiOauth":{"accessToken":"managed-token","expiresAt":4102448400000}}`
		if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(managedConfig, ".credentials.json"), []byte(managedCred), 0o600); err != nil {
			t.Fatal(err)
		}

		// Keep all macOS Keychain calls inside this test fixture; hold
		// delete-generic-password until the caller deadline fires to reproduce
		// slow host probe cleanup racing cancellation.
		securityPath := filepath.Join(root, "security")
		securityScript := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
if [ "$1" = "delete-generic-password" ] && [ -n "$DELETE_STARTED_FILE" ]; then
  printf 'started\n' > "$DELETE_STARTED_FILE"
  while [ ! -f "$DELETE_RELEASE_FILE" ]; do
    /bin/sleep 0.01
  done
  exit 44
fi
exit 44
`
		if err := os.WriteFile(securityPath, []byte(securityScript), 0o700); err != nil {
			t.Fatal(err)
		}
		executable := filepath.Join(root, "claude")
		claudeScript := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
if [ -n "$AUTH_TRACE" ]; then
  printf '%s\n' "$CLAUDE_CONFIG_DIR" >> "$AUTH_TRACE"
fi
echo '{"loggedIn":true}'
`
		if err := os.WriteFile(executable, []byte(claudeScript), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, securityPath, "WARM_STUB=1")
		primeTestExecutable(t, executable, "WARM_STUB=1")
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))

		for _, tc := range []struct {
			name            string
			runtimeHomeRoot string
		}{
			{name: "with_managed_homes", runtimeHomeRoot: homes},
			{name: "without_managed_homes", runtimeHomeRoot: ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				deleteStarted := filepath.Join(root, "delete-started-"+tc.name)
				deleteRelease := filepath.Join(root, "delete-release-"+tc.name)
				tracePath := filepath.Join(root, "trace-"+tc.name)
				t.Setenv("DELETE_STARTED_FILE", deleteStarted)
				t.Setenv("DELETE_RELEASE_FILE", deleteRelease)
				t.Cleanup(localworkspace.WaitForClaudeKeychainCleanup)
				env := map[string]string{
					"HOME":       home,
					"PATH":       root + string(os.PathListSeparator) + "/usr/bin:/bin",
					"AUTH_TRACE": tracePath,
				}
				logged := captureProbeLog(t)

				callerCtx, callerCancel := context.WithTimeout(t.Context(), 600*time.Millisecond)
				defer callerCancel()
				done := make(chan runtimeProbeOutcome, 1)
				go func() {
					done <- probeRuntimeAuthentication(callerCtx, "claude", executable, env, 15*time.Second, probeOptions{runtimeHomeRoot: tc.runtimeHomeRoot})
				}()

				waitDeadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(waitDeadline) {
					if _, err := os.Stat(deleteStarted); err == nil {
						break
					}
					time.Sleep(5 * time.Millisecond)
				}
				if _, err := os.Stat(deleteStarted); err != nil {
					_ = os.WriteFile(deleteRelease, []byte("go"), 0o600)
					<-done
					t.Fatalf("host Keychain delete did not start before timeout: %v", err)
				}
				// Wait for the caller deadline to fire while still blocked in
				// host cleanup, then release the mocked delete so
				// probeClaudeAuthentication returns ready after cancellation.
				<-callerCtx.Done()
				if err := os.WriteFile(deleteRelease, []byte("go"), 0o600); err != nil {
					t.Fatal(err)
				}
				outcome := <-done

				if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !outcome.timedOut || outcome.failureKind != runtimeProbeFailureTimeout {
					t.Fatalf("%s outcome = %+v, want timeout error (not ready)", tc.name, outcome)
				}
				if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
					t.Fatalf("%s emitted spurious context_check_incomplete warning after host cleanup deadline:\n%s", tc.name, logged.String())
				}
				traceBytes, err := os.ReadFile(tracePath)
				if err != nil {
					t.Fatalf("read auth trace: %v", err)
				}
				if strings.Contains(string(traceBytes), managedConfig+"\n") {
					t.Fatalf("%s visited managed home after host probe cancellation:\n%s", tc.name, traceBytes)
				}
			})
		}
	})

	t.Run("post_cancel_host_ready_never_publishes_optional_scan_or_warns", func(t *testing.T) {
		root := t.TempDir()
		homes := filepath.Join(root, "runtime-homes")
		if err := os.MkdirAll(filepath.Join(homes, "claude", strings.Repeat("e", 64), ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		origClaude := runtimeDetectionPolicies["claude"]
		t.Cleanup(func() { runtimeDetectionPolicies["claude"] = origClaude })
		runtimeDetectionPolicies["claude"] = runtimeDetectionPolicy{
			authenticationProbe: func(ctx context.Context, _ string, _ map[string]string, _ time.Duration, _ probeOptions) runtimeProbeOutcome {
				<-ctx.Done()
				return runtimeProbeOutcome{Status: "ready"}
			},
			authenticationBeforeProtocol: true,
			authenticationRefresh:        true,
		}

		logged := captureProbeLog(t)
		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		outcome := probeRuntimeAuthentication(ctx, "claude", "/fixture/claude", map[string]string{"HOME": root}, 15*time.Second, probeOptions{runtimeHomeRoot: homes})
		if outcome.Status != "error" || outcome.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !outcome.timedOut || outcome.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("post-cancel host ready outcome = %+v, want timeout error (not ready)", outcome)
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("emitted spurious context_check_incomplete warning after cancellation:\n%s", logged.String())
		}
	})

	t.Run("darwin_wedged_host_keychain_delete_aborts_promptly_under_budget_without_ready", func(t *testing.T) {
		if runtime.GOOS != "darwin" {
			t.Skip("macOS Keychain wedged delete cleanup regression")
		}
		root := t.TempDir()
		home := filepath.Join(root, "home")
		hostConfig := filepath.Join(home, ".claude")
		tempBase := filepath.Join(root, "operation-tmp")
		if err := os.MkdirAll(hostConfig, 0o700); err != nil {
			t.Fatal(err)
		}
		hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
		if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
			t.Fatal(err)
		}
		firstDeleteMarker := filepath.Join(root, "first-delete-seen")
		detachedRemovedFile := filepath.Join(root, "detached-removed")
		securityPath := filepath.Join(root, "security")
		securityScript := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
if [ "$1" = "delete-generic-password" ]; then
  if [ "$ALWAYS_WEDGE_DELETE" = "1" ]; then
    exec /bin/sleep 30
  fi
  if [ ! -f "$FIRST_DELETE_MARKER" ]; then
    printf 'first\n' > "$FIRST_DELETE_MARKER"
    exec /bin/sleep 30
  fi
  printf '%s\n' "$*" > "$DETACHED_REMOVED_FILE"
  exit 0
fi
exit 44
`
		if err := os.WriteFile(securityPath, []byte(securityScript), 0o700); err != nil {
			t.Fatal(err)
		}
		executable := filepath.Join(root, "claude")
		if err := os.WriteFile(executable, []byte("#!/bin/sh\nif [ \"$WARM_STUB\" = \"1\" ]; then exit 0; fi\necho '{\"loggedIn\":true}'\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, securityPath, "WARM_STUB=1")
		primeTestExecutable(t, executable, "WARM_STUB=1")
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
		t.Setenv("FIRST_DELETE_MARKER", firstDeleteMarker)
		t.Setenv("DETACHED_REMOVED_FILE", detachedRemovedFile)
		t.Cleanup(localworkspace.WaitForClaudeKeychainCleanup)
		env := map[string]string{"HOME": home, "PATH": root + string(os.PathListSeparator) + "/usr/bin:/bin"}

		// 1. Short caller deadline aborts wedged delete promptly (<2s, not 5s)
		// without returning ready, and detached cleanup deletes the scoped entry.
		ctx, cancel := context.WithTimeout(t.Context(), 350*time.Millisecond)
		defer cancel()
		started := time.Now()
		outcome := probeRuntimeAuthentication(ctx, "claude", executable, env, 15*time.Second, probeOptions{tempBase: tempBase})
		elapsed := time.Since(started)
		if outcome.Status != "error" || !outcome.timedOut || outcome.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("wedged delete cleanup outcome = %+v, want timeout error (not ready)", outcome)
		}
		if elapsed >= 2*time.Second {
			t.Fatalf("wedged host Keychain delete blocked for %v instead of aborting promptly at 350ms", elapsed)
		}
		if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
			t.Fatalf("read tempBase: %v", err)
		} else if len(entries) != 0 {
			t.Fatalf("wedged delete cleanup leaked tempBase entries: %v", entries)
		}
		detachedDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(detachedDeadline) {
			if raw, err := os.ReadFile(detachedRemovedFile); err == nil && strings.Contains(string(raw), "delete-generic-password") {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if raw, err := os.ReadFile(detachedRemovedFile); err != nil || !strings.Contains(string(raw), "Claude Code-credentials-") {
			t.Fatalf("detached cleanup did not delete synthetic scoped Keychain entry: err=%v raw=%q", err, string(raw))
		}
		localworkspace.WaitForClaudeKeychainCleanup()

		// 2. Internal 5s Keychain deletion timeout under a 15s live caller ctx
		// must propagate as timeout error and never return ready.
		t.Setenv("ALWAYS_WEDGE_DELETE", "1")
		liveCtx, liveCancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer liveCancel()
		liveStarted := time.Now()
		liveOutcome := probeRuntimeAuthentication(liveCtx, "claude", executable, env, 15*time.Second, probeOptions{tempBase: tempBase})
		liveElapsed := time.Since(liveStarted)
		if liveOutcome.Status != "error" || !liveOutcome.timedOut || liveOutcome.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("internal Keychain delete timeout outcome = %+v, want timeout error (not ready)", liveOutcome)
		}
		if liveElapsed >= 12*time.Second {
			t.Fatalf("internal 5s Keychain delete timeout waited for 15s outer budget (%v)", liveElapsed)
		}
	})
}

func TestAuthProbeSingleFlightOptionalScanScopingAndPostCancelGuard(t *testing.T) {
	t.Run("cursor_deadline_during_teardown_returning_ready_still_times_out", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "cursor-deadline-teardown-ready", func(flightCtx context.Context) runtimeProbeOutcome {
			// Even if a non-Claude runtime attempts to publish optional scan
			// readiness, the singleflight fallback is strictly Claude-only.
			publishOptionalAuthScanState(flightCtx, "cursor", runtimeProbeOutcome{Status: "ready"})
			<-flightCtx.Done()
			return runtimeProbeOutcome{Status: "ready"}
		})
		if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("cursor teardown deadline outcome = %+v, want timeout error (not ready)", out)
		}
	})

	t.Run("claude_host_deadline_during_teardown_before_optional_scan_still_times_out", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "claude-host-deadline-teardown-ready", func(flightCtx context.Context) runtimeProbeOutcome {
			<-flightCtx.Done()
			return runtimeProbeOutcome{Status: "ready"}
		})
		if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("claude host teardown deadline outcome = %+v, want timeout error (not ready)", out)
		}
	})

	t.Run("claude_post_cancel_optional_scan_publish_ignored_and_times_out", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "claude-post-cancel-publish", func(flightCtx context.Context) runtimeProbeOutcome {
			<-flightCtx.Done()
			// Publishing readiness after cancellation must not flip the flight
			// from timeout to ready.
			publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
			return runtimeProbeOutcome{Status: "ready"}
		})
		if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("post-cancel publish outcome = %+v, want timeout error (not ready)", out)
		}
	})
}

func TestAuthProbeSingleFlightClaudeOptionalScanSnapshotForNonLastWaiter(t *testing.T) {
	t.Run("expiring_non_last_waiter_receives_ready_and_warns_while_cancel_still_cancels", func(t *testing.T) {
		logged := captureProbeLog(t)
		sf := newAuthProbeSingleFlight()
		enteredScan := make(chan struct{})
		releaseScan := make(chan struct{})
		leaderDone := make(chan runtimeProbeOutcome, 1)

		go func() {
			out, shared := sf.do(t.Context(), "claude-optional-scan-shared", func(flightCtx context.Context) runtimeProbeOutcome {
				publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
				close(enteredScan)
				select {
				case <-releaseScan:
					return runtimeProbeOutcome{
						Status:  "authentication_required",
						Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
						Message: "Claude Code login is required",
					}
				case <-flightCtx.Done():
					return canceledProbeOutcome(flightCtx.Err())
				}
			})
			if shared {
				t.Error("leader unexpectedly shared an existing flight")
			}
			leaderDone <- out
		}()
		<-enteredScan

		// Waiter 2 expires with a short deadline while Waiter 1 keeps the flight
		// alive; Waiter 2 must preserve host readiness and emit WARN.
		waiterDeadlineCtx, cancelDeadline := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancelDeadline()
		outDeadline, sharedDeadline := sf.do(waiterDeadlineCtx, "claude-optional-scan-shared", func(context.Context) runtimeProbeOutcome {
			t.Error("deadline waiter started a duplicate flight")
			return runtimeProbeOutcome{Status: "error"}
		})
		if !sharedDeadline || outDeadline.Status != "ready" {
			close(releaseScan)
			<-leaderDone
			t.Fatalf("expiring non-last waiter = (shared=%v, %+v), want shared=true Status=ready", sharedDeadline, outDeadline)
		}

		// Waiter 3 explicitly cancels; cancellation must still return canceled.
		waiterCancelCtx, cancelExplicit := context.WithCancel(t.Context())
		cancelDone := make(chan runtimeProbeOutcome, 1)
		go func() {
			out, shared := sf.do(waiterCancelCtx, "claude-optional-scan-shared", func(context.Context) runtimeProbeOutcome {
				t.Error("canceled waiter started a duplicate flight")
				return runtimeProbeOutcome{Status: "error"}
			})
			if !shared {
				t.Error("canceled waiter did not share flight")
			}
			cancelDone <- out
		}()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			sf.mu.Lock()
			call := sf.inFlight["claude-optional-scan-shared"]
			waiters := 0
			if call != nil {
				waiters = call.waiters
			}
			sf.mu.Unlock()
			if waiters >= 2 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		cancelExplicit()
		if outCancel := <-cancelDone; outCancel.Status != "error" || outCancel.failureKind != runtimeProbeFailureCanceled {
			close(releaseScan)
			<-leaderDone
			t.Fatalf("explicitly canceled non-last waiter = %+v, want canceled error", outCancel)
		}

		// Release the leader; it must not have been canceled and observes the
		// full managed-home logout result.
		close(releaseScan)
		if outLeader := <-leaderDone; outLeader.Status != "authentication_required" || outLeader.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("leader outcome = %+v, want authentication_required", outLeader)
		}
		logText := logged.String()
		if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") || !strings.Contains(logText, "runtime_type=claude") {
			t.Fatalf("expected WARN runner.runtime_auth.context_check_incomplete for expiring non-last waiter, got:\n%s", logText)
		}
		if count := strings.Count(logText, "runner.runtime_auth.context_check_incomplete"); count != 1 {
			t.Fatalf("expected exactly 1 context_check_incomplete warning, got %d:\n%s", count, logText)
		}
	})

	t.Run("confirmed_logout_beats_expiring_non_last_waiter_without_warn", func(t *testing.T) {
		logged := captureProbeLog(t)
		sf := newAuthProbeSingleFlight()
		logoutPublished := make(chan struct{})
		releaseLeader := make(chan struct{})
		leaderDone := make(chan runtimeProbeOutcome, 1)

		go func() {
			out, _ := sf.do(t.Context(), "claude-optional-scan-logout", func(flightCtx context.Context) runtimeProbeOutcome {
				publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
				logout := runtimeProbeOutcome{
					Status:  "authentication_required",
					Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
					Message: "Claude Code login is required",
				}
				publishOptionalAuthScanState(flightCtx, "claude", logout)
				close(logoutPublished)
				<-releaseLeader
				return logout
			})
			leaderDone <- out
		}()
		<-logoutPublished

		waiterCtx, cancelWaiter := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancelWaiter()
		outWaiter, shared := sf.do(waiterCtx, "claude-optional-scan-logout", func(context.Context) runtimeProbeOutcome {
			t.Error("waiter started a duplicate flight")
			return runtimeProbeOutcome{Status: "error"}
		})
		close(releaseLeader)
		<-leaderDone
		if !shared || outWaiter.Status != "authentication_required" || outWaiter.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("expiring non-last waiter after logout = (shared=%v, %+v), want authentication_required", shared, outWaiter)
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("unexpected context_check_incomplete warning after confirmed logout:\n%s", logged.String())
		}
	})
}
