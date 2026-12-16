package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestMonitorRuntimeDiagnosticsHotSwitchViaCheckCredentialsRecoversDegradedCatalog(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	degradedA := RuntimeDiagnostic{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		ExecutablePath:       "/usr/local/bin/agy",
		AccountEmail:         "account-a@example.com",
		AccountKeyHash:       "hash-account-a",
		AccountIdentityKnown: true,
		Models: []RuntimeModel{
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen"},
		},
	}
	healthyB := RuntimeDiagnostic{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		ExecutablePath:       "/usr/local/bin/agy",
		AccountEmail:         "account-b@example.com",
		AccountKeyHash:       "hash-account-b",
		AccountIdentityKnown: true,
		Models: []RuntimeModel{
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen"},
			{ID: "gemini-4-neon", Label: "Gemini 4 Neon"},
			{ID: "claude-opus-4-6", Label: "Claude Opus 4.6"},
		},
	}
	codexReady := RuntimeDiagnostic{
		Type:           "codex",
		Status:         "ready",
		Protocol:       "app-server",
		Version:        "0.50.0",
		ExecutablePath: "/usr/local/bin/codex",
	}
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{codexReady, degradedA},
		Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{codexReady, degradedA}),
	}

	var credPhase atomic.Int32
	var discoverCalls atomic.Int32
	var initCredSeen atomic.Bool
	initCredReady := make(chan struct{})
	var mu sync.Mutex
	var lastDiscoverRuntimes []string
	checkCredsCh := make(chan struct{}, 4)
	credChangedCh := make(chan string, 4)
	publishedCh := make(chan DiscoveryResult, 4)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"codex", "antigravity"}},
			RefreshInterval:       10 * time.Minute,
			FullRefreshEveryTicks: 4,
			ReadyRefreshInterval:  15 * time.Minute,
			CheckCredentials:      checkCredsCh,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				if initCredSeen.CompareAndSwap(false, true) {
					close(initCredReady)
				}
				if credPhase.Load() == 0 {
					return "host-fp-a"
				}
				return "host-fp-b"
			},
			OnCredentialsChanged: func(rt string) {
				credChangedCh <- rt
			},
			Discover: func(_ context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
				discoverCalls.Add(1)
				mu.Lock()
				lastDiscoverRuntimes = slices.Clone(opts.Runtimes)
				mu.Unlock()
				return DiscoveryResult{
					Diagnostics:   []RuntimeDiagnostic{healthyB},
					Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{healthyB}),
				}, nil
			},
			OnChanged: func(result DiscoveryResult) error {
				publishedCh <- result
				return nil
			},
		})
	}()

	select {
	case <-initCredReady:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial credential baseline")
	}

	// 1. False-positive wake on CheckCredentials (e.g. unrelated macOS login.keychain-db write)
	// must NOT fire OnCredentialsChanged or invoke Discover.
	checkCredsCh <- struct{}{}
	select {
	case rt := <-credChangedCh:
		t.Fatalf("unexpected OnCredentialsChanged(%q) on unchanged CheckCredentials wake", rt)
	case <-time.After(100 * time.Millisecond):
	}
	if calls := discoverCalls.Load(); calls != 0 {
		t.Fatalf("discoverCalls = %d on unchanged CheckCredentials wake, want 0", calls)
	}

	// 2. Real account switch + CheckCredentials wake immediately fires OnCredentialsChanged,
	// runs targeted Discover ONLY for antigravity (without probing codex), and publishes
	// the restored multi-model catalog + new account email without waiting 10m.
	credPhase.Store(1)
	checkCredsCh <- struct{}{}

	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged after CheckCredentials wake")
	}
	select {
	case published := <-publishedCh:
		agy := findRuntimeDiagnostic(published.Diagnostics, "antigravity")
		if agy == nil {
			t.Fatalf("published diagnostics missing antigravity: %+v", published.Diagnostics)
		}
		if agy.AccountEmail != "account-b@example.com" || len(agy.Models) != 3 {
			t.Fatalf("published antigravity = %+v, want account-b@example.com with 3 models", agy)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnChanged after hot account switch")
	}

	mu.Lock()
	probed := slices.Clone(lastDiscoverRuntimes)
	mu.Unlock()
	if !slices.Equal(probed, []string{"antigravity"}) {
		t.Fatalf("targeted discover runtimes = %v, want [antigravity]", probed)
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestMonitorRuntimeDiagnosticsHotSwitchWhileSiblingRuntimeBusy(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Override antigravity authenticationProbe temporarily to inspect probeOpts
	// and verify urgent recovery runs while FullRefreshAllowed() == false even
	// when the previous diagnostic had ModelCatalogError or degraded models=1.
	origPolicy := runtimeDetectionPolicies["antigravity"]
	var capturedSkipWindows atomic.Bool
	var authProbeCalls atomic.Int32
	runtimeDetectionPolicies["antigravity"] = runtimeDetectionPolicy{
		authenticationRefresh: true,
		authenticationProbe: func(_ context.Context, _ string, _ map[string]string, _ time.Duration, opts probeOptions) runtimeProbeOutcome {
			authProbeCalls.Add(1)
			capturedSkipWindows.Store(opts.skipAntigravityContextWindows)
			return runtimeProbeOutcome{
				Status:               "ready",
				accountEmail:         "account-b@example.com",
				accountKeyHash:       "hash-account-b",
				accountIdentityKnown: true,
				catalog: &native.ModelList{
					Models: []native.ModelOption{
						{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", ContextWindow: 1_000_000},
						{ID: "gemini-4-neon", Label: "Gemini 4 Neon", ContextWindow: 1_000_000},
					},
				},
			}
		},
	}
	t.Cleanup(func() {
		runtimeDetectionPolicies["antigravity"] = origPolicy
	})

	degradedA := RuntimeDiagnostic{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		ExecutablePath:       "/usr/local/bin/agy",
		AccountEmail:         "account-a@example.com",
		AccountKeyHash:       "hash-account-a",
		AccountIdentityKnown: true,
		Models: []RuntimeModel{
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", Link: "https://example.test/h", ContextWindow: 1_000_000},
		},
	}
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{degradedA},
		Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{degradedA}),
	}

	var credPhase atomic.Int32
	var initCredSeen atomic.Bool
	initCredReady := make(chan struct{})
	checkCredsCh := make(chan struct{}, 4)
	publishedCh := make(chan DiscoveryResult, 4)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       10 * time.Minute,
			FullRefreshEveryTicks: 4,
			ReadyRefreshInterval:  15 * time.Minute,
			// Sibling runtime (e.g. Codex) is busy so FullRefreshAllowed is false.
			FullRefreshAllowed: func() bool { return false },
			RuntimeBusy:        func() bool { return true },
			CheckCredentials:   checkCredsCh,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				if initCredSeen.CompareAndSwap(false, true) {
					close(initCredReady)
				}
				if credPhase.Load() == 0 {
					return "busy-fp-a"
				}
				return "busy-fp-b"
			},
			OnChanged: func(result DiscoveryResult) error {
				publishedCh <- result
				return nil
			},
		})
	}()

	select {
	case <-initCredReady:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial busy-mode credential baseline")
	}

	credPhase.Store(1)
	checkCredsCh <- struct{}{}

	select {
	case published := <-publishedCh:
		agy := findRuntimeDiagnostic(published.Diagnostics, "antigravity")
		if agy == nil || agy.AccountEmail != "account-b@example.com" || len(agy.Models) != 2 {
			t.Fatalf("busy-mode recovered antigravity = %+v, want account-b@example.com with 2 models", agy)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for urgent busy-mode Antigravity recovery")
	}
	if authProbeCalls.Load() == 0 {
		t.Fatal("expected urgent authenticationProbe call while sibling runtime busy")
	}
	if capturedSkipWindows.Load() {
		t.Fatal("urgent Antigravity recovery skipped context window probing for newly restored models")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestStartAntigravityCredentialWatcherDetectsTokenAndOrcaSwitchChanges(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	userHome := t.TempDir()
	env := map[string]string{
		"HOME":                             userHome,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	sourceDir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(sourceDir, "antigravity-oauth-token")
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"tok-a","id_token_email":"a@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	changedCh := make(chan struct{}, 8)
	StartAntigravityCredentialWatcher(ctx, func() map[string]string { return env }, 15*time.Millisecond, func() {
		select {
		case changedCh <- struct{}{}:
		default:
		}
	})

	// Idle ticks must not emit spurious wakes.
	select {
	case <-changedCh:
		t.Fatal("unexpected credential watch notification while idle")
	case <-time.After(60 * time.Millisecond):
	}

	// Updating token file wakes watcher promptly.
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"tok-b-longer","id_token_email":"b@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for credential watcher after token update")
	}

	// Creating Orca's switch lock directory also wakes watcher promptly.
	switchDir := filepath.Join(sourceDir, ".orca-credential-switch")
	if err := os.MkdirAll(switchDir, 0o700); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for credential watcher after .orca-credential-switch creation")
	}
}

func TestExecutorImmediatePostSwitchBypassesCooldownBeforeCatalogRefreshes(t *testing.T) {
	now := time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	root := t.TempDir()
	home := filepath.Join(root, "home")
	runtimeHomeRoot := filepath.Join(root, "runtime-homes")
	env := map[string]string{
		"HOME":                             home,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	hostDir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(hostDir, "antigravity-oauth-token")
	payloadA := testAntigravityOAuthPayload(t, "a@example.com", "ya29.a", "1//a")
	payloadB := testAntigravityOAuthPayload(t, "b@example.com", "ya29.b", "1//b")
	idA, ok := ws.ParseAntigravityPublicIdentity([]byte(payloadA))
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(A) failed")
	}
	if err := os.WriteFile(tokenPath, []byte(payloadA), 0o600); err != nil {
		t.Fatal(err)
	}

	tracker := NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
	executor := Executor{
		RuntimeHomeRoot: runtimeHomeRoot,
		QuotaCooldown:   tracker,
		Now:             clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
					call := backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if call == 1 {
						outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 92h."}
					} else {
						outcome <- native.Outcome{Status: "completed", Output: "ok-from-account-b"}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	// OperationSpec carries stale Account A identity (simulating an immediate send
	// right after switching accounts before discovery updates ProviderCatalog).
	spec := OperationSpec{
		OperationKind:        "run.start",
		Provider:             "antigravity",
		ExecutablePath:       "/usr/local/bin/agy",
		WorkingDirectory:     root,
		Environment:          env,
		Model:                "gemini-4-neon",
		AccountEmail:         "a@example.com",
		AccountKeyHash:       idA.AccountKeyHash,
		AccountIdentityKnown: true,
		TenantID:             "ten-1",
		OwnerActorID:         "act-1",
		AgentID:              "agt-1",
		ScopeID:              "scope-1",
		TaskID:               "op-1",
		Prompt:               "hello",
	}

	// 1. Account A triggers a 92h cooldown.
	exec1, err := executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(1): %v", err)
	}
	res1 := <-exec1.Result
	if res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
		t.Fatalf("run 1 = %+v, want initial live rate_limited", res1)
	}

	// 2. Retry while still on Account A fast-fails via cooldown.
	spec.TaskID = "op-2"
	exec2, err := executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(2): %v", err)
	}
	res2 := <-exec2.Result
	if !res2.CooldownBlocked || backendCalls.Load() != 1 {
		t.Fatalf("run 2 = %+v (backendCalls=%d), want CooldownBlocked", res2, backendCalls.Load())
	}

	// 3. Switch host credentials to Account B while spec STILL carries stale Account A metadata:
	// Account B must immediately bypass Account A's 92h cooldown and succeed.
	if err := os.WriteFile(tokenPath, []byte(payloadB), 0o600); err != nil {
		t.Fatal(err)
	}
	spec.TaskID = "op-3"
	exec3, err := executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(3): %v", err)
	}
	res3 := <-exec3.Result
	if res3.Status != "completed" || res3.Output != "ok-from-account-b" || backendCalls.Load() != 2 {
		t.Fatalf("run 3 after switch = %+v (backendCalls=%d), want completed via Account B", res3, backendCalls.Load())
	}
}
