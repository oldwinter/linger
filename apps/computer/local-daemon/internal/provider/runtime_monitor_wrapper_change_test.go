package provider

import (
	"bytes"
	"context"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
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
	mins := func(values ...int) []time.Duration {
		out := make([]time.Duration, len(values))
		for i, m := range values {
			out[i] = time.Duration(m) * time.Minute
		}
		return out
	}
	for _, scenario := range []wrapperScenario{
		{name: "idle", revision: "v2", probes: mins(1)},
		{name: "busy", revision: "v2", probes: mins(3)},
		{name: "unchanged", probes: mins(15)},
		{name: "peer", revision: "v2", probes: mins(1)},
		{name: "account", revision: "account", probes: mins(1)},
		{name: "broken", revision: "broken", replaceAt: 16, probes: mins(1, 2, 3, 4, 5, 6, 7, 9, 13, 16)},
		{name: "version", revision: "version", replaceAt: 16, probes: mins(1, 2, 3, 4, 5, 6, 7, 9, 13, 16)},
		// A success on the same file at minute 13 carries forward a four-minute delay.
		{name: "recovered", revision: "broken", recoverAt: 13, replaceAt: 14, probes: mins(1, 2, 3, 4, 5, 6, 7, 9, 13, 14)},
		// Retry timed-out protocol handshakes as soon as backoff expires (+30s, +1m, +2m, +4m, +8m, +16m, +32m),
		// then stay exhausted beyond the point where an uncapped retry would run (128m30s).
		{name: "timeout", revision: "timeout", replaceAt: 131, probes: []time.Duration{
			time.Minute,
			90 * time.Second,
			2*time.Minute + 30*time.Second,
			4*time.Minute + 30*time.Second,
			8*time.Minute + 30*time.Second,
			16*time.Minute + 30*time.Second,
			32*time.Minute + 30*time.Second,
			64*time.Minute + 30*time.Second,
			131 * time.Minute,
		}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			if scenario.revision != "timeout" {
				t.Parallel()
			}
			testWrapperChange(t, fake, scenario)
		})
	}
}

type wrapperScenario struct {
	name, revision       string
	recoverAt, replaceAt int
	probes               []time.Duration
}

// Keep the CLI version, path, model catalog and host login identical. The
// script's file identity alone must cause publication of the new login proof.
func installMonitorWrapper(t *testing.T, path, revision string) {
	t.Helper()
	script := `#!/bin/sh
echo ` + revision + ` >> "$LAUNCH_LOG"
if [ "` + revision + `" = version ]; then exit 17; fi
if [ "$1" = "--version" ]; then echo "agy 1.6.4"; exit 0; fi
`
	switch revision {
	case "broken":
		script += "if [ ! -f \"$LAUNCH_LOG.ready\" ]; then export NATIVE_AGY_FAKE=load-and-new-error; fi\n"
	case "timeout":
		script += "exec /bin/sleep 10\n"
	case "account":
		// Only the isolated CLI home receives B. The host grant remains A.
		grant := testAntigravityOAuthPayload(t, "second@example.com", "second", "second-refresh")
		script += `for arg; do
 if [ "$prev" = --gemini-dir ]; then
   echo '` + grant + `' > "$arg/antigravity-cli/antigravity-oauth-token"
 fi
 prev=$arg
done
`
	}
	script += "exec \"$FAKE_CLI\" \"$@\"\n"
	// Write the executable wrapper in a short-lived child process so the parent
	// Go test process never holds an O_WRONLY fd that parallel subtests' fork()
	// calls could inherit and trigger Linux ETXTBSY (golang/go#22315).
	nextPath := path + ".next"
	cmd := exec.Command("/bin/sh", "-c", `cat > "$1" && chmod 0700 "$1"`, "--", nextPath)
	cmd.Stdin = strings.NewReader(script)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("write wrapper %s: %v (%s)", nextPath, err, string(out))
	}
	if revision != "v1" {
		stamp := time.Now().Add(-time.Hour)
		if err := os.Chtimes(nextPath, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Rename(nextPath, path); err != nil {
		t.Fatal(err)
	}
}

func testWrapperChange(t *testing.T, fake string, scenario wrapperScenario) {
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
	token := filepath.Join(store, "antigravity-oauth-token")
	if err := os.WriteFile(token, []byte(grant), 0o600); err != nil {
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
	if d.Status != "ready" || d.AntigravityFileLogin.Script == nil || d.AccountKeyHash == "" || len(d.Models) == 0 {
		t.Fatalf("initial wrapper not verified: status=%s err=%q", initial.Diagnostics[0].Status, initial.Diagnostics[0].Error)
	}
	if scenario.name == "peer" {
		peer := RuntimeDiagnostic{Type: "codex", Status: "ready", Version: "0.171.0", ExecutablePath: filepath.Join(home, "codex")}
		if err := os.WriteFile(peer.ExecutablePath, []byte("#!/bin/sh\necho peer >> \"$LAUNCH_LOG\"\nexit 1\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		opts.ConfiguredPaths[peer.Type] = peer.ExecutablePath
		opts.Runtimes = append(opts.Runtimes, peer.Type)
		initial.Diagnostics = append(initial.Diagnostics, peer)
		initial.Installations[peer.Type] = peer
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
	launches := func(t *testing.T) int {
		t.Helper()
		data, err := os.ReadFile(trace)
		if err != nil {
			t.Fatal(err)
		}
		return bytes.Count(data, []byte("\n"))
	}
	initialLaunches := launches(t)
	var active *Execution
	gate := filepath.Join(work, "continue")
	if scenario.name == "busy" {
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
	before := launches(t)
	if scenario.revision != "" {
		installMonitorWrapper(t, path, scenario.revision)
		if _, err := start(""); !errors.Is(err, ws.ErrAntigravityLoginUnavailable) {
			t.Fatalf("foreground did not reject stale login: %v", err)
		}
		if got := invoke(); got.Outcome != ModelInvokeRuntimeUnavailable || got.Reason != ws.ErrAntigravityLoginUnavailable.Error() {
			t.Fatalf("background did not reject stale login: %s", got.Outcome)
		}
		if launches(t) != before {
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
	var probes, readyAt, revokedAt []time.Duration
	var cycles, probeLaunches, turnLaunches int
	until := max(15, scenario.replaceAt+1)
	if scenario.name == "peer" {
		until = 14 // Stop before the peer's own refresh is due.
	}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), time.Duration(until)*time.Minute+time.Second)
		defer cancel()
		begin := time.Now()
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial: initial, Discovery: opts,
			RefreshInterval: 15 * time.Second, FullRefreshEveryTicks: 4, ReadyRefreshInterval: 15 * time.Minute,
			FullRefreshAllowed: func() bool {
				if active != nil && time.Since(begin) > 2*time.Minute {
					if launches(t) != before || len(readyAt)+len(revokedAt) != 0 || len(probes) != 0 {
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
			RuntimeBusy: func() bool { return active != nil },
			BeforePeriodicRefresh: func(context.Context) {
				cycles++
				minute := int(time.Since(begin) / time.Minute)
				if minute == scenario.recoverAt {
					if err := os.WriteFile(trace+".ready", nil, 0o600); err != nil {
						t.Fatal(err)
					}
				}
				if minute == scenario.replaceAt {
					installMonitorWrapper(t, path, "v3")
				}
			},
			Discover: func(_ context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
				elapsed := time.Since(begin)
				probes = append(probes, elapsed)
				if !slices.Equal(opts.Runtimes, []string{"antigravity"}) {
					t.Fatalf("unexpected discovery targets: %v", opts.Runtimes)
				}
				failing := elapsed < time.Duration(scenario.replaceAt)*time.Minute &&
					(scenario.recoverAt == 0 || elapsed < time.Duration(scenario.recoverAt)*time.Minute)
				if failing && scenario.revision == "timeout" {
					opts.Timeout = 500 * time.Millisecond
				}
				if elapsed == time.Duration(scenario.replaceAt)*time.Minute && opts.AuthProbeAttempts["antigravity"] != 1 {
					t.Errorf("replacement inherited the failed script's attempts at %v", elapsed)
				}
				count := launches(t)
				var found DiscoveryResult
				realTime(func() { found = discoverResolved(realCtx, opts) })
				probeLaunches += launches(t) - count
				if failing {
					diag := found.Diagnostics[0]
					if diag.Status != "error" || diag.authProbeTimedOut != (scenario.revision == "timeout") ||
						(diag.Version == "") != (scenario.revision == "version") {
						t.Fatalf("wrong failure at %v: status=%s timeout=%t version=%q", elapsed, diag.Status, diag.authProbeTimedOut, diag.Version)
					}
				}
				return found, nil
			},
			OnChanged: func(next DiscoveryResult) error {
				elapsed := time.Since(begin)
				if scenario.name == "peer" && next.Installations["codex"].Status != "ready" {
					t.Fatal("targeted discovery lost the healthy peer")
				}
				diag := findRuntimeDiagnostic(next.Diagnostics, "antigravity")
				if diag == nil {
					t.Fatal("missing wrapper diagnostic")
				}
				d = next.Installations["antigravity"]
				if diag.Status != "ready" {
					revokedAt = append(revokedAt, elapsed)
					if diag.Status != "error" || d.Type != "" || len(diag.Models) != 0 || diag.AccountEmail != "" ||
						diag.AccountKeyHash != "" || diag.AccountIdentityKnown || diag.AntigravityFileLogin.Script != nil {
						t.Errorf("failed replacement retained stale installation, models or identity at %v", elapsed)
					}
					return nil
				}
				readyAt = append(readyAt, elapsed)
				if d.AntigravityFileLogin.Script == nil || runtimeExecutableChanged(d) {
					t.Fatal("published stale wrapper")
				}
				if scenario.name == "account" {
					first := initial.Installations["antigravity"]
					if first.AccountEmail != "fixture@example.com" || d.AccountEmail != "second@example.com" ||
						d.AccountKeyHash == "" || d.AccountKeyHash == first.AccountKeyHash || !d.AccountIdentityKnown ||
						!d.AntigravityFileLogin.Independent || d.AntigravityFileLogin.AccountKeyHash != d.AccountKeyHash {
						t.Error("replacement did not publish only the new wrapper account")
					}
				}
				if elapsed == time.Duration(scenario.recoverAt)*time.Minute {
					return nil
				}
				count := launches(t)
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
				turnLaunches += launches(t) - count
				return nil
			},
		})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
	})
	t.Logf("cycles=%d probes=%v revoked=%v ready=%v probe launches=%d turn launches=%d", cycles, probes, revokedAt, readyAt, probeLaunches, turnLaunches)
	if got, err := os.ReadFile(token); err != nil || string(got) != grant {
		t.Error("host grant changed during wrapper recovery")
	}
	if launches(t)-before != probeLaunches+turnLaunches || probeLaunches < len(probes) {
		t.Fatal("unexpected launches outside full discovery")
	}
	if !slices.Equal(probes, scenario.probes) {
		t.Errorf("want full discovery at %v, got %v", scenario.probes, probes)
	}
	if scenario.replaceAt == 0 && probeLaunches != len(probes)*initialLaunches {
		t.Error("unexpected number of launches per healthy discovery")
	}
	var wantRevoked, wantReady []time.Duration
	if scenario.replaceAt != 0 {
		wantRevoked = []time.Duration{time.Minute}
	}
	if scenario.recoverAt != 0 {
		wantReady = append(wantReady, time.Duration(scenario.recoverAt)*time.Minute)
	}
	wantTurns := 0
	if scenario.revision != "" {
		wantReady = append(wantReady, scenario.probes[len(scenario.probes)-1])
		wantTurns = 2
	}
	if !slices.Equal(revokedAt, wantRevoked) || !slices.Equal(readyAt, wantReady) || turnLaunches != wantTurns || d.Status != "ready" {
		t.Fatalf("want revoked=%v ready=%v and %d successful launches", wantRevoked, wantReady, wantTurns)
	}
}

func TestRuntimeMonitorAntigravityNativeUpgradeKeepsTransientProtection(t *testing.T) {
	t.Parallel()
	// The executable is only statted. A shell script here would exercise the
	// verified wrapper path instead of a same-version native replacement.
	path := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(path, []byte("native"), 0o700); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	previous := RuntimeDiagnostic{Type: "antigravity", ExecutablePath: path, executable: info, Status: "ready", Version: "1.6.4"}
	if err := os.WriteFile(path, []byte("updated native"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !runtimeExecutableChanged(previous) {
		t.Fatal("expected an in-place upgrade")
	}
	current := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{previous}}
	failed := previous
	failed.Status = "error"
	for _, timeout := range []bool{false, true} {
		failed.authProbeTimedOut = timeout
		next := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{failed}}
		got := retainReadyRuntimesDuringTransientFailures(current, current, next, make(map[string]int), false).Diagnostics[0]
		if got.Status != "ready" || got.authProbeDegraded != timeout {
			t.Errorf("lost native transient protection on timeout=%t", timeout)
		}
	}
	now := time.Now()
	backoff := newRuntimeProbeBackoff()
	backoff.recordFailure(previous.Type, true, now, now, time.Minute, time.Hour)
	opts := DiscoveryOptions{Runtimes: []string{previous.Type}}
	due, skipped := filterDueDiscoveryRuntimes(opts, []RuntimeDiagnostic{failed}, backoff, nil, nil, nil, 0, now)
	if !skipped || len(due) != 0 || !backoff.shouldSkip(previous.Type, now) {
		t.Fatal("native replacement bypassed backoff")
	}
}

func TestRetainReadyAntigravityWrapperInconclusiveIdentity(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "agy")
	observation := func(revision string) RuntimeDiagnostic {
		installMonitorWrapper(t, path, revision)
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return RuntimeDiagnostic{
			Type: "antigravity", ExecutablePath: path, executable: info, Status: "ready", Version: "1.6.4",
			AntigravityFileLogin:   ws.AntigravityFileLogin{Script: info},
			AntigravityLoginSource: ws.AntigravityStorageFileStore,
		}
	}
	previous := observation("v1")
	previous.AccountEmail, previous.AccountKeyHash, previous.AccountIdentityKnown = "first@example.com", "first", true
	previous.Models = []RuntimeModel{{ID: "prior"}}
	current := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{previous}}
	replacement := observation("v2")
	replacement.AccountIdentityInconclusive = true
	for _, status := range []string{"ready", "error"} {
		replacement.Status = status
		next := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{replacement}}
		got := retainReadyRuntimesDuringTransientFailures(current, current, next, make(map[string]int), false).Diagnostics[0]
		if got.Status != status || got.AccountEmail != "" || got.AccountIdentityKnown || got.AccountKeyHash != "" ||
			len(got.Models) != 0 || runtimeExecutableChanged(got) {
			t.Errorf("%s replacement inherited prior identity or models", status)
		}
	}
}
