package provider

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type syncProbeLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncProbeLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncProbeLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func captureSyncProbeLog(t *testing.T) *syncProbeLogBuffer {
	t.Helper()
	output := &syncProbeLogBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(output, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return output
}

type isolatedClaudePeriodicFixture struct {
	root           string
	home           string
	hostConfig     string
	homesRoot      string
	configDirs     []string
	executable     string
	hostCredFile   string
	modeFile       string
	securityTrace  string
	initialHostRaw string
}

func newIsolatedClaudePeriodicFixture(t *testing.T, contextCount int) *isolatedClaudePeriodicFixture {
	t.Helper()
	root := t.TempDir()
	home := filepath.Join(root, "home")
	hostConfig := filepath.Join(home, ".claude")
	homesRoot := filepath.Join(root, "runtime-homes")
	if err := os.MkdirAll(hostConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	initialHost := `{"claudeAiOauth":{"accessToken":"host-token-v1","expiresAt":4102444800000}}`
	if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(initialHost), 0o600); err != nil {
		t.Fatal(err)
	}
	hostCredFile := filepath.Join(root, "security-host-cred.json")
	if err := os.WriteFile(hostCredFile, []byte(initialHost), 0o600); err != nil {
		t.Fatal(err)
	}
	modeFile := filepath.Join(root, "claude-mode")

	configDirs := make([]string, 0, contextCount)
	for index := range contextCount {
		managedHome := filepath.Join(homesRoot, "claude", fmt.Sprintf("%064x", index+1))
		configDir := filepath.Join(managedHome, ".claude")
		if err := os.MkdirAll(configDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Give each Context home a distinct newer native refresh token so
		// VisitClaudeAuthEnvironments probes every Context home individually.
		cred := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"context-valid-%d","expiresAt":%d}}`, index, 4102448400000+int64(index)*1000)
		if err := os.WriteFile(filepath.Join(configDir, ".credentials.json"), []byte(cred), 0o600); err != nil {
			t.Fatal(err)
		}
		used := time.Now().Add(time.Duration(index-contextCount) * time.Minute)
		if err := os.Chtimes(managedHome, used, used); err != nil {
			t.Fatal(err)
		}
		configDirs = append(configDirs, configDir)
	}

	// Keep every macOS Keychain lookup inside this isolated fixture directory.
	securityPath := filepath.Join(root, "security")
	securityTrace := filepath.Join(root, "security-trace")
	securityScript := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
if [ -n "$SECURITY_TRACE" ]; then
  printf '%s\n' "$*" >> "$SECURITY_TRACE"
fi
if [ "$1" = "find-generic-password" ] && [ -n "$SECURITY_HOST_CRED_FILE" ] && [ -f "$SECURITY_HOST_CRED_FILE" ]; then
  for arg in "$@"; do
    if [ "$arg" = "Claude Code-credentials" ]; then
      /bin/cat "$SECURITY_HOST_CRED_FILE"
      printf '\n'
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
	t.Setenv("SECURITY_HOST_CRED_FILE", hostCredFile)

	executable := filepath.Join(root, "claude")
	claudeScript := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
if [ "$1" = "--version" ]; then
  echo '2.1.282 (Claude Code)'
  exit 0
fi
if [ "$1 $2 $3" = "auth status --json" ]; then
  if [ -n "$AUTH_TRACE" ]; then
    printf '%s\n' "$CLAUDE_CONFIG_DIR" >> "$AUTH_TRACE"
  fi
  if [ -n "$CLAUDE_MODE_FILE" ] && [ -f "$CLAUDE_MODE_FILE" ]; then
    mode=$(/bin/cat "$CLAUDE_MODE_FILE")
    if [ "$mode" = "probe-error" ]; then
      echo 'simulated transient cli failure' >&2
      exit 2
    fi
  fi
  cred=""
  if [ -n "$CLAUDE_CONFIG_DIR" ] && [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then
    cred=$(/bin/cat "$CLAUDE_CONFIG_DIR/.credentials.json")
  fi
  case "$cred" in
    *revoked-context-token*)
      echo '{"loggedIn":false}'
      exit 1
      ;;
  esac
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
	primeTestExecutable(t, securityPath, "WARM_STUB=1")
	primeTestExecutable(t, executable, "WARM_STUB=1")
	_ = os.Remove(securityTrace)

	return &isolatedClaudePeriodicFixture{
		root:           root,
		home:           home,
		hostConfig:     hostConfig,
		homesRoot:      homesRoot,
		configDirs:     configDirs,
		executable:     executable,
		hostCredFile:   hostCredFile,
		modeFile:       modeFile,
		securityTrace:  securityTrace,
		initialHostRaw: initialHost,
	}
}

func (f *isolatedClaudePeriodicFixture) discoveryOptions(tracePath string) DiscoveryOptions {
	return DiscoveryOptions{
		Runtimes:        []string{"claude"},
		ConfiguredPaths: map[string]string{"claude": f.executable},
		RuntimeHomeRoot: f.homesRoot,
		TempBase:        filepath.Join(f.root, "operation-tmp"),
		Timeout:         0, // Exact production default (defaultTimeout=true).
		Environment: map[string]string{
			"HOME":             f.home,
			"PATH":             f.root + string(os.PathListSeparator) + "/usr/bin:/bin",
			"SHELL":            filepath.Join(f.root, "no-shell"),
			"AUTH_TRACE":       tracePath,
			"CLAUDE_MODE_FILE": f.modeFile,
		},
	}
}

func (f *isolatedClaudePeriodicFixture) setHostCredential(t *testing.T, raw string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.hostConfig, ".credentials.json"), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.hostCredFile, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
}

func countTraceVisits(t *testing.T, tracePath string) map[string]int {
	t.Helper()
	raw, err := os.ReadFile(tracePath)
	if err != nil {
		t.Fatalf("read auth trace %s: %v", tracePath, err)
	}
	counts := make(map[string]int)
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if line != "" {
			counts[line]++
		}
	}
	return counts
}

// Regression test for Issue #2835 (#issuecomment-8144749823):
// Verifies startup discovery plus >=2 periodic full-discovery cycles under
// production default DiscoveryOptions (Timeout=0, defaultTimeout=true,
// FullRefreshEveryTicks=4, scaled ReadyRefreshInterval modeling the 16-minute
// cadence) visit ALL managed Claude Context runtime-homes on every cycle with
// 0 context_check_incomplete warnings, genuinely detect a revoked Context
// credential and repair an expired Context credential, and recover on relogin.
func TestClaudeMonitorStartupAndPeriodicCyclesVisitAllManagedContexts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	fx := newIsolatedClaudePeriodicFixture(t, 4)
	tracePath := filepath.Join(fx.root, "trace-periodic")
	opts := fx.discoveryOptions(tracePath)
	logged := captureSyncProbeLog(t)

	// 1. Initial startup discovery with production Timeout=0.
	startup, err := Discover(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(startup.Diagnostics) != 1 || startup.Diagnostics[0].Status != "ready" || startup.Diagnostics[0].Error != nil {
		t.Fatalf("startup Discover(Timeout=0) = %+v, want ready without error", startup.Diagnostics)
	}
	startupVisits := countTraceVisits(t, tracePath)
	for i, dir := range fx.configDirs {
		if startupVisits[dir] != 1 {
			t.Fatalf("startup discovery visited Context home %d (%s) %d times, want 1", i, dir, startupVisits[dir])
		}
	}
	if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
		t.Fatalf("startup discovery emitted unexpected context_check_incomplete warning:\n%s", logged.String())
	}

	// 2. Run >=2 periodic discovery cycles modeling production's 15s tick /
	// 4-tick full cadence / 15m ReadyRefreshInterval (16-minute full cycle).
	monitorCtx, cancelMonitor := context.WithCancel(t.Context())
	defer cancelMonitor()
	var allowRefresh atomic.Bool
	allowRefresh.Store(true)
	var periodicReadyCycles atomic.Int32
	twoCyclesDone := make(chan struct{})
	var twoCyclesOnce sync.Once
	changedCh := make(chan RuntimeDiagnostic, 8)
	monitorDone := make(chan error, 1)

	go func() {
		monitorDone <- MonitorRuntimeDiagnostics(monitorCtx, RuntimeMonitorOptions{
			Initial:               startup,
			Discovery:             opts,
			TerminalEnvironment:   NewTerminalEnvironmentCache(),
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 4,
			ReadyRefreshInterval:  90 * time.Millisecond,
			RefreshAllowed:        func() bool { return allowRefresh.Load() },
			OnCatalogObserved: func(runtimeType string, _ time.Time, _ []RuntimeModel) bool {
				if runtimeType == "claude" && periodicReadyCycles.Add(1) >= 2 {
					allowRefresh.Store(false)
					twoCyclesOnce.Do(func() { close(twoCyclesDone) })
				}
				return false
			},
			OnChanged: func(next DiscoveryResult) error {
				if diag := findRuntimeDiagnostic(next.Diagnostics, "claude"); diag != nil {
					select {
					case changedCh <- *diag:
					default:
					}
				}
				return nil
			},
		})
	}()

	var stopOnce sync.Once
	stopMonitor := func() {
		stopOnce.Do(func() {
			cancelMonitor()
			if monitorErr := <-monitorDone; monitorErr != nil && !errors.Is(monitorErr, context.Canceled) {
				t.Errorf("MonitorRuntimeDiagnostics exited with unexpected error: %v", monitorErr)
			}
		})
	}
	t.Cleanup(stopMonitor)

	select {
	case <-twoCyclesDone:
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for 2 periodic Claude discovery cycles (observed=%d)", periodicReadyCycles.Load())
	}

	// Verify startup (1) + 2 periodic cycles (2) visited EVERY Context home on
	// every single cycle without emitting context_check_incomplete warnings.
	cyclesDone := int(periodicReadyCycles.Load())
	wantVisits := 1 + cyclesDone
	periodicVisits := countTraceVisits(t, tracePath)
	for i, dir := range fx.configDirs {
		if periodicVisits[dir] != wantVisits {
			t.Fatalf("after startup + %d periodic cycles, Context home %d (%s) visited %d times, want %d",
				cyclesDone, i, dir, periodicVisits[dir], wantVisits)
		}
	}
	if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
		t.Fatalf("periodic cycles emitted unexpected context_check_incomplete warning:\n%s", logged.String())
	}

	// 3. Inject an expired token into home 3 (marked most recently used so it
	// is visited first and repaired from host) and a revoked future-expiry
	// token into home 0 (visited after home 3 and triggers
	// authentication_required).
	expiredCred := `{"claudeAiOauth":{"accessToken":"expired-local","expiresAt":1}}`
	revokedCred := `{"claudeAiOauth":{"accessToken":"revoked-context-token","expiresAt":4102448900000}}`
	if err := os.WriteFile(filepath.Join(fx.configDirs[3], ".credentials.json"), []byte(expiredCred), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fx.configDirs[0], ".credentials.json"), []byte(revokedCred), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for idx, dir := range fx.configDirs {
		used := now.Add(time.Duration(idx-len(fx.configDirs)) * time.Minute)
		if err := os.Chtimes(filepath.Dir(dir), used, used); err != nil {
			t.Fatal(err)
		}
	}
	allowRefresh.Store(true)

	waitForStatus := func(wantStatus, wantCode string) RuntimeDiagnostic {
		t.Helper()
		deadline := time.After(15 * time.Second)
		for {
			select {
			case diag := <-changedCh:
				if diag.Status == wantStatus {
					if wantCode != "" && (diag.Error == nil || diag.Error.Code != wantCode) {
						continue
					}
					return diag
				}
			case <-deadline:
				t.Fatalf("timed out waiting for Claude monitor status %q (code=%q)", wantStatus, wantCode)
			}
		}
	}

	waitForStatus("authentication_required", "RUNTIME_AUTHENTICATION_REQUIRED")
	repairedBody, err := os.ReadFile(filepath.Join(fx.configDirs[3], ".credentials.json"))
	if err != nil || string(repairedBody) != fx.initialHostRaw {
		t.Fatalf("expired Context home 3 was not repaired from host credential: body=%q err=%v", string(repairedBody), err)
	}

	// 4. Host relogin reconciles the revoked Context home and restores ready.
	reloginHost := `{"claudeAiOauth":{"accessToken":"host-token-relogin","expiresAt":4102444700000}}`
	fx.setHostCredential(t, reloginHost)
	waitForStatus("ready", "")

	stopMonitor()
	if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
		t.Fatalf("startup/periodic/recovery lifecycle emitted context_check_incomplete warning:\n%s", logged.String())
	}
}

// Regression test for Issue #2835 (#issuecomment-8150786283):
// Models a same-version normal manual_quit followed by a clean daemon restart
// against the same isolated RuntimeHomeRoot, verifying both healthy restarts
// and restarts after prior failure/backoff complete startup + >=2 periodic
// discovery cycles across all Context homes with 0 context_check_incomplete
// warnings and no stale cached failure state.
func TestClaudeCleanRestartAndPeriodicCyclesCheckAllManagedContexts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}

	runSession := func(t *testing.T, fx *isolatedClaudePeriodicFixture, tracePath string, wantPeriodicCycles int) int {
		t.Helper()
		opts := fx.discoveryOptions(tracePath)
		startup, err := Discover(t.Context(), opts)
		if err != nil {
			t.Fatal(err)
		}
		if len(startup.Diagnostics) != 1 || startup.Diagnostics[0].Status != "ready" || startup.Diagnostics[0].Error != nil {
			t.Fatalf("session startup Discover(Timeout=0) = %+v, want ready without error", startup.Diagnostics)
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var allowRefresh atomic.Bool
		allowRefresh.Store(true)
		var cycles atomic.Int32
		doneCycles := make(chan struct{})
		var doneOnce sync.Once
		monitorDone := make(chan error, 1)

		go func() {
			monitorDone <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
				Initial:               startup,
				Discovery:             opts,
				TerminalEnvironment:   NewTerminalEnvironmentCache(),
				RefreshInterval:       15 * time.Millisecond,
				FullRefreshEveryTicks: 4,
				ReadyRefreshInterval:  90 * time.Millisecond,
				RefreshAllowed:        func() bool { return allowRefresh.Load() },
				OnCatalogObserved: func(runtimeType string, _ time.Time, _ []RuntimeModel) bool {
					if runtimeType == "claude" && int(cycles.Add(1)) >= wantPeriodicCycles {
						allowRefresh.Store(false)
						doneOnce.Do(func() { close(doneCycles) })
					}
					return false
				},
				OnChanged: func(DiscoveryResult) error { return nil },
			})
		}()

		var stopOnce sync.Once
		stopSession := func() {
			stopOnce.Do(func() {
				cancel()
				if monitorErr := <-monitorDone; monitorErr != nil && !errors.Is(monitorErr, context.Canceled) {
					t.Errorf("session monitor manual_quit exited with %v, want context.Canceled", monitorErr)
				}
			})
		}
		t.Cleanup(stopSession)

		select {
		case <-doneCycles:
		case <-time.After(15 * time.Second):
			t.Fatalf("timed out waiting for %d periodic cycles (observed=%d)", wantPeriodicCycles, cycles.Load())
		}
		// Clean manual_quit shutdown.
		stopSession()
		return int(cycles.Load())
	}

	t.Run("same_version_manual_quit_restart_completes_startup_and_two_periodic_cycles", func(t *testing.T) {
		fx := newIsolatedClaudePeriodicFixture(t, 4)
		logged := captureSyncProbeLog(t)

		// Session 1: startup + 1 periodic cycle, then clean manual_quit.
		trace1 := filepath.Join(fx.root, "trace-session-1")
		cycles1 := runSession(t, fx, trace1, 1)
		visits1 := countTraceVisits(t, trace1)
		for i, dir := range fx.configDirs {
			if visits1[dir] != 1+cycles1 {
				t.Fatalf("session 1 visited Context home %d (%s) %d times, want %d", i, dir, visits1[dir], 1+cycles1)
			}
		}

		// Session 2: fresh restart (same version, same isolated RuntimeHomeRoot)
		// followed by >=2 periodic discovery cycles.
		trace2 := filepath.Join(fx.root, "trace-session-2")
		cycles2 := runSession(t, fx, trace2, 2)
		visits2 := countTraceVisits(t, trace2)
		for i, dir := range fx.configDirs {
			if visits2[dir] != 1+cycles2 {
				t.Fatalf("post-restart session 2 visited Context home %d (%s) %d times, want %d", i, dir, visits2[dir], 1+cycles2)
			}
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("clean manual_quit restart emitted context_check_incomplete warning:\n%s", logged.String())
		}
	})

	t.Run("restart_after_prior_failure_clears_stale_failure_state_across_periodic_cycles", func(t *testing.T) {
		fx := newIsolatedClaudePeriodicFixture(t, 4)
		logged := captureSyncProbeLog(t)

		// Session 1 starts with a revoked credential in Context home 3, then
		// experiences a transient CLI error before normal manual_quit.
		revokedCred := `{"claudeAiOauth":{"accessToken":"revoked-context-token","expiresAt":4102448900000}}`
		if err := os.WriteFile(filepath.Join(fx.configDirs[3], ".credentials.json"), []byte(revokedCred), 0o600); err != nil {
			t.Fatal(err)
		}
		trace1 := filepath.Join(fx.root, "trace-fail-session-1")
		opts1 := fx.discoveryOptions(trace1)
		startup1, err := Discover(t.Context(), opts1)
		if err != nil {
			t.Fatal(err)
		}
		if len(startup1.Diagnostics) != 1 || startup1.Diagnostics[0].Status != "authentication_required" {
			t.Fatalf("session 1 startup = %+v, want authentication_required", startup1.Diagnostics)
		}

		// Transition Session 1 into transient CLI error state, then manual_quit.
		if err := os.WriteFile(fx.modeFile, []byte("probe-error"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx1, cancel1 := context.WithCancel(t.Context())
		defer cancel1()
		sawError := make(chan struct{})
		var sawErrorOnce sync.Once
		done1 := make(chan error, 1)
		go func() {
			done1 <- MonitorRuntimeDiagnostics(ctx1, RuntimeMonitorOptions{
				Initial:               startup1,
				Discovery:             opts1,
				TerminalEnvironment:   NewTerminalEnvironmentCache(),
				RefreshInterval:       15 * time.Millisecond,
				FullRefreshEveryTicks: 4,
				ReadyRefreshInterval:  90 * time.Millisecond,
				OnChanged: func(next DiscoveryResult) error {
					if diag := findRuntimeDiagnostic(next.Diagnostics, "claude"); diag != nil && diag.Status == "error" {
						sawErrorOnce.Do(func() { close(sawError) })
					}
					return nil
				},
			})
		}()
		var stop1Once sync.Once
		stop1 := func() {
			stop1Once.Do(func() {
				cancel1()
				if monitorErr := <-done1; monitorErr != nil && !errors.Is(monitorErr, context.Canceled) {
					t.Errorf("session 1 manual_quit exited with %v, want context.Canceled", monitorErr)
				}
			})
		}
		t.Cleanup(stop1)
		select {
		case <-sawError:
		case <-time.After(15 * time.Second):
			t.Fatal("session 1 monitor did not observe transient error before manual_quit")
		}
		stop1()

		// Restore valid distinct credentials and clear CLI error before restart.
		if err := os.Remove(fx.modeFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		restoredCred := `{"claudeAiOauth":{"accessToken":"context-valid-3-restored","expiresAt":4102448900000}}`
		if err := os.WriteFile(filepath.Join(fx.configDirs[3], ".credentials.json"), []byte(restoredCred), 0o600); err != nil {
			t.Fatal(err)
		}

		// Session 2: fresh discovery + monitor pointing at the same isolated
		// RuntimeHomeRoot must immediately report ready with no stale cached
		// failure/backoff state and visit all 4 Context homes across startup +
		// >=2 periodic cycles.
		trace2 := filepath.Join(fx.root, "trace-recovered-session-2")
		cycles2 := runSession(t, fx, trace2, 2)
		visits2 := countTraceVisits(t, trace2)
		for i, dir := range fx.configDirs {
			if visits2[dir] != 1+cycles2 {
				t.Fatalf("post-failure restart session 2 visited Context home %d (%s) %d times, want %d",
					i, dir, visits2[dir], 1+cycles2)
			}
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("post-failure restart emitted context_check_incomplete warning:\n%s", logged.String())
		}
	})
}
