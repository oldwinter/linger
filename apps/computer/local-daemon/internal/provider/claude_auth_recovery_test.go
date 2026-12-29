package provider

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestClaudeAuthenticationChecksExistingContextsAndRecovers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	root := t.TempDir()
	executable := filepath.Join(root, "claude")
	source := filepath.Join(root, "source")
	homes := filepath.Join(root, "runtime-homes")
	config := filepath.Join(homes, "claude", strings.Repeat("a", 64), ".claude")
	for _, dir := range []string{source, config} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	// Keychain access stays inside this test even on macOS.
	if err := os.WriteFile(filepath.Join(root, "security"), []byte("#!/bin/sh\nexit 44\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	script := `#!/bin/sh
echo "$CLAUDE_CONFIG_DIR" >> "$AUTH_TRACE"
if [ "$CLAUDE_CONFIG_DIR" = "$FAILED_CONFIG" ] && ! /usr/bin/grep -q relogin "$CLAUDE_CONFIG_DIR/.credentials.json"; then
 echo '{"loggedIn":false}'; exit 1
fi
echo '{"loggedIn":true}'
`
	if err := os.WriteFile(executable, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, filepath.Join(root, "security"))
	primeTestExecutable(t, executable, "AUTH_TRACE="+os.DevNull)
	credential := filepath.Join(source, ".credentials.json")
	if err := os.WriteFile(credential, []byte(`{"claudeAiOauth":{"accessToken":"initial","expiresAt":4102448400000}}`), 0600); err != nil {
		t.Fatal(err)
	}
	options := DiscoveryOptions{RuntimeHomeRoot: homes, Timeout: 10 * time.Second, Environment: map[string]string{
		"HOME": root, "CLAUDE_CONFIG_DIR": source, "PATH": root, "FAILED_CONFIG": config, "AUTH_TRACE": filepath.Join(root, "trace"),
	}}
	current := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "claude", Status: "ready", ExecutablePath: executable}}}
	failed, err := RefreshRuntimeAuthentication(t.Context(), current, options)
	if err != nil || failed.Diagnostics[0].Status != "authentication_required" {
		t.Fatalf("fresh probe hid existing Context failure: %+v %v", failed, err)
	}
	// Relogin changes the credential but has an earlier expiry.
	if err := os.WriteFile(credential, []byte(`{"claudeAiOauth":{"accessToken":"relogin","expiresAt":4102444800000}}`), 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := RefreshRuntimeAuthentication(t.Context(), failed, options)
	if err != nil || recovered.Diagnostics[0].Status != "ready" {
		t.Fatalf("existing Context did not recover: %+v %v", recovered, err)
	}
	trace, _ := os.ReadFile(filepath.Join(root, "trace"))
	if strings.Count(string(trace), config+"\n") != 2 {
		t.Fatal("authentication did not probe the existing Context on both refreshes")
	}
}

func TestClaudeAuthenticationStaysReadyWithManyIdleHomesAndASlowProbe(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	root := t.TempDir()
	executable := filepath.Join(root, "claude")
	homes := filepath.Join(root, "runtime-homes")
	var slowest string
	for index := range 150 {
		home := filepath.Join(homes, "claude", fmt.Sprintf("%064x", index))
		if err := os.MkdirAll(filepath.Join(home, ".claude"), 0700); err != nil {
			t.Fatal(err)
		}
		used := time.Now().Add(time.Duration(index-150) * time.Hour)
		if err := os.Chtimes(home, used, used); err != nil {
			t.Fatal(err)
		}
		slowest = filepath.Join(home, ".claude")
	}
	// Keychain access stays inside this test even on macOS.
	if err := os.WriteFile(filepath.Join(root, "security"), []byte("#!/bin/sh\nexit 44\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	script := `#!/bin/sh
echo "$CLAUDE_CONFIG_DIR" >> "$AUTH_TRACE"
if [ -n "$SLOW_CONFIG" ] && [ "$CLAUDE_CONFIG_DIR" = "$SLOW_CONFIG" ]; then exec /bin/sleep 30; fi
echo '{"loggedIn":true}'
`
	if err := os.WriteFile(executable, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, filepath.Join(root, "security"))
	primeTestExecutable(t, executable, "AUTH_TRACE="+os.DevNull)
	trace := filepath.Join(root, "trace")
	options := DiscoveryOptions{RuntimeHomeRoot: homes, Timeout: 250 * time.Millisecond, Environment: map[string]string{
		"HOME": root, "PATH": root, "ANTHROPIC_API_KEY": "fixture-key", "SLOW_CONFIG": slowest, "AUTH_TRACE": trace,
	}}
	current := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{Type: "claude", Status: "ready", ExecutablePath: executable}}}
	refreshed, err := RefreshRuntimeAuthentication(t.Context(), current, options)
	if err != nil || refreshed.Diagnostics[0].Status != "ready" {
		t.Fatalf("idle Context homes made Claude unavailable: %+v %v", refreshed, err)
	}
	probes, _ := os.ReadFile(trace)
	// One host check plus one Context check: every home shares the API key.
	if lines := strings.Count(string(probes), "\n"); lines != 2 {
		t.Fatalf("ran %d authentication probes, want 2:\n%s", lines, probes)
	}
}

func TestClaudeDiscoveryDefaultTimeoutVisitsManagedContextsAndDetectsAuthFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	root := t.TempDir()
	executable := filepath.Join(root, "claude")
	hostConfig := filepath.Join(root, ".claude")
	homes := filepath.Join(root, "runtime-homes")
	if err := os.MkdirAll(hostConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
	if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
		t.Fatal(err)
	}
	var configDirs []string
	for index := range 4 {
		home := filepath.Join(homes, "claude", fmt.Sprintf("%064x", index))
		configDir := filepath.Join(home, ".claude")
		if err := os.MkdirAll(configDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Distinct newer native refreshes ensure all four managed Context homes
		// retain distinct credentials and are each probed individually.
		cred := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"context-%d","expiresAt":%d}}`, index, 4102448400000+int64(index)*1000)
		if err := os.WriteFile(filepath.Join(configDir, ".credentials.json"), []byte(cred), 0o600); err != nil {
			t.Fatal(err)
		}
		used := time.Now().Add(time.Duration(index-4) * time.Minute)
		if err := os.Chtimes(home, used, used); err != nil {
			t.Fatal(err)
		}
		configDirs = append(configDirs, configDir)
	}

	// Keep macOS Keychain lookups completely inside the test fixture.
	securityPath := filepath.Join(root, "security")
	securityTrace := filepath.Join(root, "security-trace")
	securityScript := `#!/bin/sh
if [ -n "$SECURITY_TRACE" ]; then
  printf '%s\n' "$*" >> "$SECURITY_TRACE"
fi
if [ "$1" = "find-generic-password" ] && [ -n "$SECURITY_HOST_CRED" ]; then
  for arg in "$@"; do
    if [ "$arg" = "Claude Code-credentials" ]; then
      printf '%s\n' "$SECURITY_HOST_CRED"
      exit 0
    fi
  done
fi
exit 44
`
	if err := os.WriteFile(securityPath, []byte(securityScript), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("SECURITY_TRACE", securityTrace)
	t.Setenv("SECURITY_HOST_CRED", hostCred)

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
	_ = os.Remove(securityTrace)

	baseEnv := func(tracePath, failedConfig string) map[string]string {
		return map[string]string{
			"HOME":          root,
			"PATH":          root + string(os.PathListSeparator) + "/usr/bin:/bin",
			"SHELL":         filepath.Join(root, "no-shell"),
			"AUTH_TRACE":    tracePath,
			"FAILED_CONFIG": failedConfig,
		}
	}

	t.Run("discover_default_timeout_visits_all_managed_homes", func(t *testing.T) {
		tracePath := filepath.Join(root, "trace-ready")
		logged := captureProbeLog(t)
		result, err := Discover(t.Context(), DiscoveryOptions{
			Runtimes:        []string{"claude"},
			ConfiguredPaths: map[string]string{"claude": executable},
			RuntimeHomeRoot: homes,
			Timeout:         0,
			Environment:     baseEnv(tracePath, ""),
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" || result.Diagnostics[0].Error != nil {
			t.Fatalf("Discover(Timeout=0) = %+v, want ready without error", result.Diagnostics)
		}
		traceBytes, err := os.ReadFile(tracePath)
		if err != nil {
			t.Fatalf("read auth trace: %v", err)
		}
		trace := string(traceBytes)
		for i, configDir := range configDirs {
			if !strings.Contains(trace, configDir+"\n") {
				t.Fatalf("managed Claude Context home %d (%s) was skipped under default timeout:\n%s", i, configDir, trace)
			}
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("unexpected context_check_incomplete warning under default timeout:\n%s", logged.String())
		}
		if runtime.GOOS == "darwin" {
			secCalls, err := os.ReadFile(securityTrace)
			if err != nil || !strings.Contains(string(secCalls), "Claude Code-credentials") {
				t.Fatalf("expected isolated macOS Keychain stub calls under normalized probeCtx: err=%v calls=%q", err, string(secCalls))
			}
		}
	})

	t.Run("discover_default_timeout_detects_unauthenticated_managed_home", func(t *testing.T) {
		tracePath := filepath.Join(root, "trace-unauth")
		failedConfig := configDirs[3]
		logged := captureProbeLog(t)
		result, err := Discover(t.Context(), DiscoveryOptions{
			Runtimes:        []string{"claude"},
			ConfiguredPaths: map[string]string{"claude": executable},
			RuntimeHomeRoot: homes,
			Timeout:         0,
			Environment:     baseEnv(tracePath, failedConfig),
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Diagnostics) != 1 ||
			result.Diagnostics[0].Status != "authentication_required" ||
			result.Diagnostics[0].Error == nil ||
			result.Diagnostics[0].Error.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("Discover(Timeout=0) missed unauthenticated managed Context home: %+v", result.Diagnostics)
		}
		traceBytes, err := os.ReadFile(tracePath)
		if err != nil {
			t.Fatalf("read auth trace: %v", err)
		}
		if !strings.Contains(string(traceBytes), failedConfig+"\n") {
			t.Fatalf("unauthenticated managed Context home %s was not visited:\n%s", failedConfig, traceBytes)
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("unexpected context_check_incomplete warning when detecting unauthenticated Context home:\n%s", logged.String())
		}
	})

	t.Run("direct_probe_normalizes_zero_and_negative_timeout", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			timeout time.Duration
			call    func(env map[string]string, timeout time.Duration) runtimeProbeOutcome
		}{
			{
				name:    "probeRuntimeAuthentication_zero",
				timeout: 0,
				call: func(env map[string]string, timeout time.Duration) runtimeProbeOutcome {
					return probeRuntimeAuthentication(t.Context(), "claude", executable, env, timeout, probeOptions{runtimeHomeRoot: homes})
				},
			},
			{
				name:    "runRuntimeAuthenticationProbe_negative",
				timeout: -time.Second,
				call: func(env map[string]string, timeout time.Duration) runtimeProbeOutcome {
					return runRuntimeAuthenticationProbe(t.Context(), "claude", executable, env, timeout, probeOptions{runtimeHomeRoot: homes})
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tracePath := filepath.Join(root, "trace-"+tc.name)
				failedConfig := configDirs[0]
				logged := captureProbeLog(t)
				outcome := tc.call(baseEnv(tracePath, failedConfig), tc.timeout)
				if outcome.Status != "authentication_required" || outcome.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
					t.Fatalf("%s outcome = %+v, want authentication_required", tc.name, outcome)
				}
				traceBytes, err := os.ReadFile(tracePath)
				if err != nil {
					t.Fatalf("read auth trace: %v", err)
				}
				if !strings.Contains(string(traceBytes), failedConfig+"\n") {
					t.Fatalf("%s did not visit managed Context home %s:\n%s", tc.name, failedConfig, traceBytes)
				}
				if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
					t.Fatalf("%s emitted spurious context_check_incomplete warning:\n%s", tc.name, logged.String())
				}
			})
		}
	})
}

func TestRuntimeAuthProbeTimeoutNormalizationAndSingleFlightKeys(t *testing.T) {
	env := map[string]string{"HOME": "/tmp/linger-home"}
	opts := probeOptions{runtimeHomeRoot: "/tmp/linger-homes"}

	for _, runtimeType := range AllRuntimeTypes() {
		wantDefault := authProbeCap
		if runtimeType == "antigravity" {
			wantDefault = antigravityAuthProbeCap
		}
		if got := boundedAuthTimeoutForRuntime(runtimeType, 0); got != wantDefault {
			t.Fatalf("boundedAuthTimeoutForRuntime(%s, 0) = %v, want %v", runtimeType, got, wantDefault)
		}
		if got := boundedAuthTimeoutForRuntime(runtimeType, -time.Second); got != wantDefault {
			t.Fatalf("boundedAuthTimeoutForRuntime(%s, -1s) = %v, want %v", runtimeType, got, wantDefault)
		}
		if got := boundedAuthTimeoutForRuntime(runtimeType, wantDefault); got != wantDefault {
			t.Fatalf("boundedAuthTimeoutForRuntime(%s, %v) = %v, want %v", runtimeType, wantDefault, got, wantDefault)
		}
		if got := boundedAuthTimeoutForRuntime(runtimeType, 60*time.Second); got != wantDefault {
			t.Fatalf("boundedAuthTimeoutForRuntime(%s, 60s) = %v, want %v", runtimeType, got, wantDefault)
		}
		explicitShort := 2 * time.Second
		if got := boundedAuthTimeoutForRuntime(runtimeType, explicitShort); got != explicitShort {
			t.Fatalf("boundedAuthTimeoutForRuntime(%s, %v) = %v, want %v", runtimeType, explicitShort, got, explicitShort)
		}

		keyZero := authProbeFlightKey(runtimeType, "/bin/runtime", env, 0, opts)
		keyNeg := authProbeFlightKey(runtimeType, "/bin/runtime", env, -time.Second, opts)
		keyCap := authProbeFlightKey(runtimeType, "/bin/runtime", env, wantDefault, opts)
		keyOver := authProbeFlightKey(runtimeType, "/bin/runtime", env, 60*time.Second, opts)
		keyShort := authProbeFlightKey(runtimeType, "/bin/runtime", env, explicitShort, opts)
		if keyZero != keyNeg || keyZero != keyCap || keyZero != keyOver {
			t.Fatalf("%s singleflight keys did not coalesce normalized timeouts: zero=%s neg=%s cap=%s over=%s",
				runtimeType, keyZero, keyNeg, keyCap, keyOver)
		}
		if keyZero == keyShort {
			t.Fatalf("%s explicit short timeout (%v) collided with normalized default key", runtimeType, explicitShort)
		}
		if runtimeType == "antigravity" {
			if got := boundedAuthTimeoutForRuntime(runtimeType, authProbeCap); got != authProbeCap {
				t.Fatalf("antigravity explicit %v was promoted to %v", authProbeCap, got)
			}
			keyExplicit15s := authProbeFlightKey(runtimeType, "/bin/runtime", env, authProbeCap, opts)
			if keyZero == keyExplicit15s {
				t.Fatal("antigravity explicit 15s key collided with 30s default key")
			}
		}
	}

	t.Run("coalesces_zero_negative_and_cap_in_flight_while_isolating_explicit_short", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX fixture")
		}
		root := t.TempDir()
		executable := filepath.Join(root, "claude")
		securityPath := filepath.Join(root, "security")
		if err := os.WriteFile(securityPath, []byte("#!/bin/sh\nexit 44\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
		startedFile := filepath.Join(root, "started")
		releaseFile := filepath.Join(root, "release")
		traceFile := filepath.Join(root, "invocations")
		script := `#!/bin/sh
echo call >> "$INVOCATION_TRACE"
if [ ! -f "$STARTED_FILE" ]; then
  echo started > "$STARTED_FILE"
fi
while [ ! -f "$RELEASE_FILE" ]; do
  /bin/sleep 0.01
done
echo '{"loggedIn":true}'
`
		if err := os.WriteFile(executable, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, securityPath)
		envMap := map[string]string{
			"HOME":              root,
			"PATH":              root + string(os.PathListSeparator) + "/usr/bin:/bin",
			"ANTHROPIC_API_KEY": "fixture-key",
			"INVOCATION_TRACE":  traceFile,
			"STARTED_FILE":      startedFile,
			"RELEASE_FILE":      releaseFile,
		}

		// Launch leader with timeout=0; once it starts, launch callers with
		// timeout=-1s and timeout=authProbeCap (must coalesce) plus an explicit
		// shorter timeout=3s (must run independently).
		outcomes := make([]runtimeProbeOutcome, 4)
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			outcomes[0] = probeRuntimeAuthentication(t.Context(), "claude", executable, envMap, 0, probeOptions{})
		}()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(startedFile); err == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if _, err := os.Stat(startedFile); err != nil {
			t.Fatalf("leader auth probe did not start: %v", err)
		}
		for idx, timeout := range []time.Duration{-time.Second, authProbeCap, 3 * time.Second} {
			wg.Add(1)
			go func(slot int, dur time.Duration) {
				defer wg.Done()
				outcomes[slot] = probeRuntimeAuthentication(t.Context(), "claude", executable, envMap, dur, probeOptions{})
			}(idx+1, timeout)
		}
		// Wait until both -1s and authProbeCap have joined the leader's flight
		// (waiters == 3) and the explicit 3s caller has started its own flight,
		// then release all in-flight probes deterministically.
		defaultKey := authProbeFlightKey("claude", executable, envMap, 0, probeOptions{})
		deadline = time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			defaultAuthProbeFlight.mu.Lock()
			call := defaultAuthProbeFlight.inFlight[defaultKey]
			waiters := 0
			if call != nil {
				waiters = call.waiters
			}
			defaultAuthProbeFlight.mu.Unlock()
			raw, err := os.ReadFile(traceFile)
			if waiters == 3 && err == nil && strings.Count(string(raw), "\n") >= 2 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		wg.Wait()

		for i, out := range outcomes {
			if out.Status != "ready" {
				t.Fatalf("caller %d outcome = %+v, want ready", i, out)
			}
		}
		rawTrace, err := os.ReadFile(traceFile)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Count(string(rawTrace), "\n"); got != 2 {
			t.Fatalf("ran %d probes for [0, -1s, cap, 3s], want 2 (1 coalesced default + 1 explicit short):\n%s", got, rawTrace)
		}
	})
}

func TestRefreshRuntimeAuthenticationNeverFlipsToReadyAfterCallerDeadline(t *testing.T) {
	root := t.TempDir()
	homes := filepath.Join(root, "runtime-homes")
	managedConfig := filepath.Join(homes, "claude", strings.Repeat("f", 64), ".claude")
	if err := os.MkdirAll(managedConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	managedCred := `{"claudeAiOauth":{"accessToken":"managed-token","expiresAt":4102448400000}}`
	if err := os.WriteFile(filepath.Join(managedConfig, ".credentials.json"), []byte(managedCred), 0o600); err != nil {
		t.Fatal(err)
	}
	securityPath := filepath.Join(root, "security")
	if err := os.WriteFile(securityPath, []byte("#!/bin/sh\nexit 44\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	tracePath := filepath.Join(root, "managed-cli-trace")
	executable := filepath.Join(root, "claude")
	if err := os.WriteFile(executable, []byte("#!/bin/sh\necho \"$CLAUDE_CONFIG_DIR\" >> \"$AUTH_TRACE\"\necho '{\"loggedIn\":true}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	origClaude := runtimeDetectionPolicies["claude"]
	t.Cleanup(func() { runtimeDetectionPolicies["claude"] = origClaude })

	var mu sync.Mutex
	var currentParentDone <-chan struct{}
	runtimeDetectionPolicies["claude"] = runtimeDetectionPolicy{
		authenticationProbe: func(ctx context.Context, _ string, _ map[string]string, _ time.Duration, _ probeOptions) runtimeProbeOutcome {
			mu.Lock()
			parentDone := currentParentDone
			mu.Unlock()
			select {
			case <-parentDone:
				// Return ready strictly after the caller's deadline has fired.
				return runtimeProbeOutcome{Status: "ready"}
			case <-ctx.Done():
				return canceledProbeOutcome(context.Cause(ctx))
			}
		},
		authenticationBeforeProtocol: true,
		authenticationRefresh:        true,
	}

	current := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type:           "claude",
		Status:         "authentication_required",
		ExecutablePath: executable,
		Error:          &DiagnosticError{Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Claude Code login is required"},
	}}}
	opts := DiscoveryOptions{
		RuntimeHomeRoot: homes,
		Timeout:         0,
		Environment: map[string]string{
			"HOME":       root,
			"PATH":       root + string(os.PathListSeparator) + "/usr/bin:/bin",
			"AUTH_TRACE": tracePath,
		},
	}

	logged := captureSyncProbeLog(t)
	readyFlips := 0
	for iter := range 100 {
		parentCtx, cancel := context.WithTimeout(t.Context(), 5*time.Millisecond)
		mu.Lock()
		currentParentDone = parentCtx.Done()
		mu.Unlock()
		refreshed, err := RefreshRuntimeAuthentication(parentCtx, current, opts)
		cancel()
		if err != nil {
			t.Fatalf("iter %d: RefreshRuntimeAuthentication error = %v", iter, err)
		}
		if len(refreshed.Diagnostics) != 1 {
			t.Fatalf("iter %d: diagnostics len = %d, want 1", iter, len(refreshed.Diagnostics))
		}
		if refreshed.Diagnostics[0].Status == "ready" {
			readyFlips++
		}
		if refreshed.Diagnostics[0].Status != "error" || !refreshed.Diagnostics[0].authProbeTimedOut {
			t.Fatalf("iter %d: refreshed diagnostic = %+v, want timed-out error (never ready)", iter, refreshed.Diagnostics[0])
		}
	}
	if readyFlips != 0 {
		t.Fatalf("late ready after caller deadline flipped authentication_required -> ready %d/100 times, want 0/100", readyFlips)
	}
	if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
		t.Fatalf("late ready after caller deadline emitted spurious context_check_incomplete warning:\n%s", logged.String())
	}
	if rawTrace, err := os.ReadFile(tracePath); err == nil && len(strings.TrimSpace(string(rawTrace))) > 0 {
		t.Fatalf("late ready after caller deadline still ran managed CLI probes:\n%s", rawTrace)
	}

	// Multi-waiter check: Waiter 1 expires BEFORE host publishes ready while
	// Waiter 2 stays alive; Waiter 1 must get timeout error (not ready) and
	// Waiter 2 must receive ready. Synchronize on leader registration BEFORE
	// starting Waiter 1's timeout so scheduling jitter never misses sharing.
	t.Run("multi_waiter_rejects_late_ready_for_expired_waiter_only", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		leaderEntered := make(chan struct{})
		waiter1Expired := make(chan struct{})
		releaseReady := make(chan struct{})
		leaderDone := make(chan runtimeProbeOutcome, 1)

		go func() {
			out, _ := sf.do(t.Context(), "claude-late-ready-multi-waiter", func(flightCtx context.Context) runtimeProbeOutcome {
				close(leaderEntered)
				<-releaseReady
				publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
				return runtimeProbeOutcome{Status: "ready"}
			})
			leaderDone <- out
		}()
		<-leaderEntered

		waiter1Ctx, cancel1 := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel1()
		go func() {
			<-waiter1Ctx.Done()
			close(waiter1Expired)
			close(releaseReady)
		}()
		out1, shared1 := sf.do(waiter1Ctx, "claude-late-ready-multi-waiter", func(context.Context) runtimeProbeOutcome {
			t.Error("waiter 1 started duplicate flight")
			return runtimeProbeOutcome{Status: "ready"}
		})
		<-waiter1Expired
		outLeader := <-leaderDone
		if !shared1 || out1.Status != "error" || !out1.timedOut || out1.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("expired waiter 1 got (shared=%v, %+v), want timeout error (not ready)", shared1, out1)
		}
		if outLeader.Status != "ready" {
			t.Fatalf("live leader got %+v, want ready", outLeader)
		}
	})
}

type panickingDoneContext struct {
	context.Context
}

func (panickingDoneContext) Done() <-chan struct{} {
	panic("synthetic Done() panic")
}

func TestAuthProbeSingleFlightCompletedCallRacingCtxDoneAndPanickingContext(t *testing.T) {
	t.Run("completed_managed_dir_error_never_returns_ready_or_warns_when_ctx_also_expired", func(t *testing.T) {
		logged := captureSyncProbeLog(t)
		for iter := range 100 {
			sf := newAuthProbeSingleFlight()
			call := &authProbeFlightCall{
				done:                make(chan struct{}),
				cancel:              func(error) {},
				completed:           true,
				completedAt:         time.Now().Add(-5 * time.Millisecond),
				outcome:             runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Claude Context authentication could not be verified"},
				optionalScanReady:   true,
				optionalScanReadyAt: time.Now().Add(-10 * time.Millisecond),
				optionalScanRuntime: "claude",
				optionalScanOutcome: runtimeProbeOutcome{Status: "ready"},
			}
			close(call.done)

			ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Millisecond))
			sf.mu.Lock()
			sf.nextWaiterID++
			waiterID := sf.nextWaiterID
			call.addWaiterLocked(ctx, waiterID)
			// Keep a second synthetic waiter so await would have hit the
			// non-last waiter branch if <-ctx.Done() bypassed completed check.
			sf.nextWaiterID++
			call.addWaiterLocked(t.Context(), sf.nextWaiterID)
			sf.mu.Unlock()

			out := sf.await(ctx, "completed-error-race", call, waiterID)
			cancel()
			if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || out.timedOut || out.Message != "Claude Context authentication could not be verified" {
				t.Fatalf("iter %d: completed error racing expired ctx = %+v, want preserved managed-dir error (never ready or false timeout)", iter, out)
			}
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("completed managed-dir error emitted spurious context_check_incomplete warning:\n%s", logged.String())
		}
	})

	t.Run("completed_unscanned_ready_before_deadline_never_falsely_times_out_when_ctx_also_expired", func(t *testing.T) {
		for iter := range 100 {
			sf := newAuthProbeSingleFlight()
			deadline := time.Now().Add(-time.Millisecond)
			call := &authProbeFlightCall{
				done:        make(chan struct{}),
				cancel:      func(error) {},
				completed:   true,
				completedAt: deadline.Add(-5 * time.Millisecond),
				outcome:     runtimeProbeOutcome{Status: "ready"},
			}
			close(call.done)

			ctx, cancel := context.WithDeadline(t.Context(), deadline)
			sf.mu.Lock()
			sf.nextWaiterID++
			waiterID := sf.nextWaiterID
			call.addWaiterLocked(ctx, waiterID)
			sf.mu.Unlock()

			out := sf.await(ctx, "completed-ready-race", call, waiterID)
			cancel()
			if out.Status != "ready" {
				t.Fatalf("iter %d: completed unscanned ready before deadline = %+v, want ready (0/100 false timeouts)", iter, out)
			}
		}
	})

	t.Run("panicking_ctx_done_deregisters_waiter_immediately_upon_recovery", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		entered := make(chan struct{})
		release := make(chan struct{})
		leaderDone := make(chan runtimeProbeOutcome, 1)

		go func() {
			out, _ := sf.do(t.Context(), "panic-done-key", func(flightCtx context.Context) runtimeProbeOutcome {
				close(entered)
				select {
				case <-release:
					return runtimeProbeOutcome{Status: "ready"}
				case <-flightCtx.Done():
					return canceledProbeOutcome(flightCtx.Err())
				}
			})
			leaderDone <- out
		}()
		<-entered

		recovered := false
		func() {
			defer func() {
				if r := recover(); r != nil {
					recovered = true
				}
			}()
			_, _ = sf.do(panickingDoneContext{Context: t.Context()}, "panic-done-key", func(context.Context) runtimeProbeOutcome {
				return runtimeProbeOutcome{Status: "ready"}
			})
		}()
		if !recovered {
			close(release)
			<-leaderDone
			t.Fatal("expected panicking Done() context to panic")
		}
		sf.mu.Lock()
		call := sf.inFlight["panic-done-key"]
		waiters := -1
		entries := -1
		if call != nil {
			waiters = call.waiters
			entries = len(call.waiterEntries)
		}
		sf.mu.Unlock()
		if waiters != 1 || entries != 1 {
			close(release)
			<-leaderDone
			t.Fatalf("after panic recovery on shared flight, waiters=%d entries=%d, want 1/1 (only leader)", waiters, entries)
		}
		close(release)
		if out := <-leaderDone; out.Status != "ready" {
			t.Fatalf("leader outcome = %+v, want ready", out)
		}

		// Also verify a sole panicking waiter leaves waiters=0 and removes the in-flight entry.
		soleCanceled := make(chan struct{})
		soleRecovered := false
		func() {
			defer func() {
				if r := recover(); r != nil {
					soleRecovered = true
				}
			}()
			_, _ = sf.do(panickingDoneContext{Context: t.Context()}, "panic-sole-key", func(flightCtx context.Context) runtimeProbeOutcome {
				<-flightCtx.Done()
				close(soleCanceled)
				return canceledProbeOutcome(flightCtx.Err())
			})
		}()
		if !soleRecovered {
			t.Fatal("expected sole panicking waiter to panic")
		}
		sf.mu.Lock()
		_, stillInFlight := sf.inFlight["panic-sole-key"]
		sf.mu.Unlock()
		if stillInFlight {
			t.Fatal("sole panicking waiter left inFlight entry active")
		}
		select {
		case <-soleCanceled:
		case <-time.After(2 * time.Second):
			t.Fatal("sole panicking waiter did not cancel underlying flight")
		}
	})
}

type providerSyntheticTimeoutError struct {
	message string
}

func (e *providerSyntheticTimeoutError) Error() string { return e.message }

func (e *providerSyntheticTimeoutError) Timeout() bool { return true }

type providerBranchCycleError struct {
	timeout  bool
	children []error
	unwraps  atomic.Int32
}

func (e *providerBranchCycleError) Error() string {
	panic("must not call Error() on cyclic error")
}

func (e *providerBranchCycleError) Timeout() bool { return e.timeout }

func (e *providerBranchCycleError) Unwrap() []error {
	e.unwraps.Add(1)
	return e.children
}

type providerPlainBranchCycleError struct {
	children []error
	unwraps  atomic.Int32
}

func (e *providerPlainBranchCycleError) Error() string {
	panic("must not call Error() on cyclic error")
}

func (e *providerPlainBranchCycleError) Unwrap() []error {
	e.unwraps.Add(1)
	return e.children
}

type providerChainWrapError struct{ inner error }

func (e *providerChainWrapError) Error() string { return "wrap" }
func (e *providerChainWrapError) Unwrap() error { return e.inner }

func TestClaudeProbeNonContextKeychainTimeoutNeverPublishesReady(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	hostConfig := filepath.Join(home, ".claude")
	if err := os.MkdirAll(hostConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
	if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(root, "claude")
	if err := os.WriteFile(executable, []byte("#!/bin/sh\nif [ \"$WARM_STUB\" = \"1\" ]; then exit 0; fi\necho '{\"loggedIn\":true}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, executable, "WARM_STUB=1")
	env := map[string]string{"HOME": home, "PATH": root + string(os.PathListSeparator) + "/usr/bin:/bin"}

	wrapChain := func(leaf error, depth int) error {
		cur := leaf
		for range depth {
			cur = &providerChainWrapError{inner: cur}
		}
		return cur
	}
	makeTimeoutCycle := func() (*atomic.Int32, error) {
		c := &providerBranchCycleError{timeout: true}
		c.children = []error{c, c}
		return &c.unwraps, c
	}
	makePlainCycle := func(extra ...error) (*atomic.Int32, error) {
		c := &providerPlainBranchCycleError{}
		c.children = append([]error{c, c}, extra...)
		return &c.unwraps, c
	}

	timeoutCycleUnwraps, timeoutCycleErr := makeTimeoutCycle()
	cancelCycleUnwraps, cancelCycleErr := makePlainCycle(context.Canceled)
	plainCycleUnwraps, plainCycleErr := makePlainCycle()

	cases := []struct {
		name               string
		firstErr           error
		cycleUnwraps       *atomic.Int32
		wantStatus         string
		wantTimedOut       bool
		wantFailureKind    runtimeProbeFailureKind
		wantDeleteAttempts int32
	}{
		{name: "os_err_deadline_exceeded", firstErr: os.ErrDeadlineExceeded, wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "bare_timeout_interface_error", firstErr: &providerSyntheticTimeoutError{message: "bare keychain timeout"}, wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "wrapped_timeout_interface_error", firstErr: fmt.Errorf("keychain delete stalled: %w", &providerSyntheticTimeoutError{message: "wrapped keychain timeout"}), wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "path_error_wrapping_false_timeout_around_wrapped_timeout", firstErr: &os.PathError{Op: "remove", Path: "x", Err: fmt.Errorf("wrap: %w", &providerSyntheticTimeoutError{message: "nested timeout behind PathError"})}, wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "joined_error_with_path_error_wrapping_timeout", firstErr: errors.Join(errors.New("unrelated warning"), &os.PathError{Op: "remove", Path: "y", Err: fmt.Errorf("wrap: %w", &providerSyntheticTimeoutError{message: "joined nested timeout"})}), wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "deep_80_wrapper_acyclic_timeout", firstErr: wrapChain(&providerSyntheticTimeoutError{message: "deep 80 timeout"}, 80), wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "over_budget_1200_wrapper_chain_fails_closed", firstErr: wrapChain(errors.New("deep non-timeout"), 1200), wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "branching_timeout_cycle", firstErr: timeoutCycleErr, cycleUnwraps: timeoutCycleUnwraps, wantStatus: "error", wantTimedOut: true, wantFailureKind: runtimeProbeFailureTimeout, wantDeleteAttempts: 2},
		{name: "branching_cancel_cycle", firstErr: cancelCycleErr, cycleUnwraps: cancelCycleUnwraps, wantStatus: "error", wantTimedOut: false, wantFailureKind: runtimeProbeFailureCanceled, wantDeleteAttempts: 1},
		{name: "branching_non_timeout_non_cancel_cycle", firstErr: plainCycleErr, cycleUnwraps: plainCycleUnwraps, wantStatus: "ready", wantTimedOut: false, wantFailureKind: runtimeProbeFailureNone, wantDeleteAttempts: 1},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tempBase := filepath.Join(root, "tmp-"+tc.name)
			var (
				mu             sync.Mutex
				scopedEntries  = map[string]bool{}
				deleteAttempts atomic.Int32
			)
			restore := localworkspace.SetClaudeKeychainHooksForTest(
				func(_ context.Context, configRoot string) ([]byte, error) {
					if configRoot == "" {
						return []byte(hostCred), nil
					}
					mu.Lock()
					scopedEntries[configRoot] = true
					mu.Unlock()
					return nil, nil
				},
				func(_ context.Context, configRoot string) error {
					if deleteAttempts.Add(1) == 1 {
						return tc.firstErr
					}
					mu.Lock()
					delete(scopedEntries, configRoot)
					mu.Unlock()
					return nil
				},
			)
			t.Cleanup(restore)

			liveCtx, liveCancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer liveCancel()
			outcome := probeClaudeAuthentication(liveCtx, executable, env, 15*time.Second, probeOptions{tempBase: tempBase})
			if outcome.Status != tc.wantStatus || outcome.timedOut != tc.wantTimedOut || outcome.failureKind != tc.wantFailureKind {
				t.Fatalf("%s: probeClaudeAuthentication = %+v, want status=%q timedOut=%v failureKind=%v", tc.name, outcome, tc.wantStatus, tc.wantTimedOut, tc.wantFailureKind)
			}
			if tc.cycleUnwraps != nil {
				if count := tc.cycleUnwraps.Load(); count > 32 {
					t.Fatalf("%s: cycle Unwrap() called %d times, want <= 32", tc.name, count)
				}
			}
			localworkspace.WaitForClaudeKeychainCleanup()
			if attempts := deleteAttempts.Load(); attempts != tc.wantDeleteAttempts {
				t.Fatalf("%s: deleteAttempts = %d, want %d", tc.name, attempts, tc.wantDeleteAttempts)
			}
			if tc.wantDeleteAttempts == 2 {
				mu.Lock()
				leftover := len(scopedEntries)
				mu.Unlock()
				if leftover != 0 {
					t.Fatalf("%s: %d synthetic scoped Keychain entries leaked after bounded retry", tc.name, leftover)
				}
			}
			if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
				t.Fatalf("%s: read tempBase: %v", tc.name, err)
			} else if len(entries) != 0 {
				t.Fatalf("%s: tempBase leaked dirs: %v", tc.name, entries)
			}
		})
	}
}
