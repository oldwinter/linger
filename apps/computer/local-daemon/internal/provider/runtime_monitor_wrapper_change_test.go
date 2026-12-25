package provider

import (
	"bytes"
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestRuntimeMonitorAntigravityWrapperChange(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell wrapper")
	}
	fake := buildAntigravityFakeBinary(t)
	for _, scenario := range []string{"idle", "busy", "unchanged", "broken"} {
		t.Run(scenario, func(t *testing.T) {
			testWrapperChange(t, fake, scenario)
		})
	}
}

// Keep the CLI version, path, model catalog and host login identical. The
// script's file identity alone must cause publication of the new login proof.
func installMonitorWrapper(t *testing.T, path, revision string) {
	t.Helper()
	script := `#!/bin/sh
echo ` + revision + ` >> "$LAUNCH_LOG"
if [ "$1" = "--version" ]; then echo "agy 1.6.4"; exit 0; fi
`
	if revision == "broken" {
		script += "export NATIVE_AGY_FAKE=load-and-new-error\n"
	}
	script += "exec \"$FAKE_CLI\" \"$@\"\n"
	if err := os.WriteFile(path+".next", []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if revision != "v1" {
		stamp := time.Now().Add(-time.Hour)
		if err := os.Chtimes(path+".next", stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Rename(path+".next", path); err != nil {
		t.Fatal(err)
	}
}

func testWrapperChange(t *testing.T, fake, scenario string) {
	home, work := t.TempDir(), t.TempDir()
	path := filepath.Join(home, "agy")
	trace := filepath.Join(work, "launches")
	env := map[string]string{
		"HOME": home, "PATH": home, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
		"NATIVE_AGY_FAKE": "token-file", "AGY_FAKE_RECORD": filepath.Join(work, "requests"),
		"FAKE_CLI": fake, "LAUNCH_LOG": trace,
	}
	store := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(store, 0o700); err != nil {
		t.Fatal(err)
	}
	grant := testAntigravityOAuthPayload(t, "fixture@example.com", "access", "refresh")
	if err := os.WriteFile(filepath.Join(store, "antigravity-oauth-token"), []byte(grant), 0o600); err != nil {
		t.Fatal(err)
	}
	installMonitorWrapper(t, path, "v1")
	opts := DiscoveryOptions{
		Environment: env, Runtimes: []string{"antigravity"}, TempBase: t.TempDir(),
		ConfiguredPaths: map[string]string{"antigravity": path},
	}
	realCtx := t.Context()
	initial := discoverResolved(realCtx, opts)
	d := initial.Installations["antigravity"]
	if d.Status != "ready" || d.AntigravityFileLogin.Script == nil || d.AccountKeyHash == "" {
		t.Fatalf("initial wrapper not verified: %s", initial.Diagnostics[0].Status)
	}

	// Both entry points use only the last published installation.
	executor := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), SandboxHelper: fake}
	t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(t.Name()) })
	start := func(gate string) (*Execution, error) {
		runEnv := maps.Clone(env)
		runEnv["AGY_FAKE_GATE"] = gate
		return executor.Start(t.Context(), OperationSpec{
			Provider: d.Type, OperationKind: "run.start", TaskID: "turn", Prompt: "test", Model: "gemini-pro",
			WorkingDirectory: work, Environment: runEnv, ExecutablePath: d.ExecutablePath, ExecutableOverride: d.ExecutableOverride,
			TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: t.Name(), AccountEmail: d.AccountEmail,
			AccountIdentityKnown: d.AccountIdentityKnown, AccountKeyHash: d.AccountKeyHash, AntigravityLoginSource: d.AntigravityLoginSource,
			AntigravityFileLogin: d.AntigravityFileLogin, AntigravityFileRetry: d.AntigravityFileRetry,
		}, func(context.Context, protocol.Event) error { return nil })
	}
	modelEnv := maps.Clone(env)
	modelEnv["NATIVE_AGY_FAKE"] = "model-invoke-json"
	invoker := ModelInvoker{
		TempBase: t.TempDir(), StableWorkDir: t.TempDir(),
		Lookup: func(context.Context, string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: d.ExecutablePath, Environment: modelEnv, Version: d.Version,
				AntigravityFileWrapper: d.AntigravityLoginSource.UsesFileWrapper(d.ExecutablePath, d.ExecutableOverride),
				AntigravityFileLogin:   d.AntigravityFileLogin, AntigravityFileRetry: d.AntigravityFileRetry,
			}, true, nil
		},
	}
	defer invoker.Close()
	invoke := func() ModelInvokeResult {
		return invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType: "antigravity", Mode: ModelInvokeText, Instructions: "Test", Input: "Test", Timeout: 10 * time.Second,
		})
	}
	launches := func() int {
		data, err := os.ReadFile(trace)
		if err != nil {
			t.Fatal(err)
		}
		return bytes.Count(data, []byte("\n"))
	}
	initialLaunches := launches()
	var active *Execution
	gate := filepath.Join(work, "continue")
	if scenario == "busy" {
		var err error
		active, err = start(gate)
		if err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(15 * time.Second)
		for {
			if _, err := os.Stat(gate + ".started"); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("active turn did not start")
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	before := launches()
	if scenario != "unchanged" {
		revision := "v2"
		if scenario == "broken" {
			revision = "broken"
		}
		installMonitorWrapper(t, path, revision)
		if _, err := start(""); !errors.Is(err, ws.ErrAntigravityLoginUnavailable) {
			t.Fatalf("foreground did not reject stale login: %v", err)
		}
		if got := invoke(); got.Outcome != ModelInvokeRuntimeUnavailable || got.Reason != ws.ErrAntigravityLoginUnavailable.Error() {
			t.Fatalf("background did not reject stale login: %s", got.Outcome)
		}
		if launches() != before {
			t.Fatal("stale login launched the replacement")
		}
	}

	// Only virtualize the monitor clock. Keep subprocess I/O and its deadlines
	// on the real clock, including the requests issued at publication time.
	workItems := make(chan func())
	done := make(chan struct{})
	go func() {
		for run := range workItems {
			run()
			done <- struct{}{}
		}
	}()
	defer close(workItems)
	realTime := func(run func()) { workItems <- run; <-done }
	var probes []time.Duration
	var cycles, published, turnLaunches int
	var changedAt time.Duration
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Minute+time.Second)
		defer cancel()
		begin := time.Now()
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: opts,
			RefreshInterval: 15 * time.Second, FullRefreshEveryTicks: 4, ReadyRefreshInterval: 15 * time.Minute,
			FullRefreshAllowed: func() bool {
				if active != nil && time.Since(begin) > 2*time.Minute {
					if launches() != before || published != 0 || len(probes) != 0 {
						t.Fatal("monitor interfered with an active turn")
					}
					if err := os.WriteFile(gate, nil, 0o600); err != nil {
						t.Fatal(err)
					}
					if result := <-active.Result; result.Status != "completed" {
						t.Fatalf("active turn: %s", result.Status)
					}
					active = nil
				}
				return active == nil
			},
			RuntimeBusy:           func() bool { return active != nil },
			BeforePeriodicRefresh: func(context.Context) { cycles++ },
			Discover: func(_ context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
				probes = append(probes, time.Since(begin))
				var found DiscoveryResult
				realTime(func() { found = discoverResolved(realCtx, opts) })
				return found, nil
			},
			OnChanged: func(next DiscoveryResult) error {
				published++
				changedAt = time.Since(begin)
				d = next.Installations["antigravity"]
				if d.Status != "ready" {
					return nil
				}
				if d.AntigravityFileLogin.Script == nil || runtimeExecutableChanged(d) {
					t.Fatal("published stale wrapper")
				}
				count := launches()
				realTime(func() {
					op, err := start("")
					if err != nil {
						t.Errorf("foreground start: %v", err)
					} else if result := <-op.Result; result.Status != "completed" {
						t.Errorf("foreground: %s %s", result.Status, result.FailureCode)
					}
					if got := invoke(); got.Outcome != ModelInvokeCompleted {
						t.Errorf("background: %s", got.Outcome)
					}
				})
				turnLaunches += launches() - count
				return nil
			},
		})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
	})
	monitorLaunches := launches() - before - turnLaunches
	t.Logf("changed=%v cycles=%d full probes=%v published=%d probe launches=%d", changedAt, cycles, probes, published, monitorLaunches)
	if monitorLaunches != len(probes)*initialLaunches {
		t.Fatal("unexpected launches outside full discovery")
	}
	switch scenario {
	case "unchanged":
		if published != 0 || len(probes) != 1 || probes[0] != 15*time.Minute {
			t.Fatal("unchanged wrapper lost ready throttling")
		}
	case "broken":
		if d.Status == "ready" || len(probes) < 2 || len(probes) >= cycles || probes[0] != time.Minute || probes[len(probes)-1]-probes[len(probes)-2] <= time.Minute {
			t.Fatal("broken wrapper did not back off")
		}
	default:
		want := time.Minute
		if scenario == "busy" {
			want = 3 * time.Minute
		}
		if d.Status != "ready" || changedAt != want || published != 1 || len(probes) != 1 || probes[0] != want || turnLaunches != 2 {
			t.Fatalf("expected both calls to recover on first idle full tick (%v), got %d launches", want, turnLaunches)
		}
	}
}
