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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestExecutorFileModeSwitchStaleDiscoveryAttributesFirstB429ToAccountB(t *testing.T) {
	t.Parallel()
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
	idB, ok := ws.ParseAntigravityPublicIdentity([]byte(payloadB))
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(B) failed")
	}
	// Host file has already switched to Account B, while OperationSpec still carries stale discovery A.
	if err := os.WriteFile(tokenPath, []byte(payloadB), 0o600); err != nil {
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
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	staleSpec := OperationSpec{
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
		ScopeID:              "scope-file-ab",
		TaskID:               "op-b-first-429",
		Prompt:               "hello",
	}

	exec1, err := executor.Start(context.Background(), staleSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(1): %v", err)
	}
	res1 := <-exec1.Result
	if res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
		t.Fatalf("run 1 = %+v, want initial 429", res1)
	}
	if res1.AccountEmail != "b@example.com" {
		t.Fatalf("run 1 AccountEmail = %q, want b@example.com (must not attribute untouched B seed to stale A)", res1.AccountEmail)
	}
	if res1.QuotaLimit == nil || res1.QuotaLimit.AccountEmail != "b@example.com" {
		t.Fatalf("run 1 QuotaLimit = %+v, want b@example.com", res1.QuotaLimit)
	}

	fpB := ws.AntigravityAccountIdentityFingerprint(env)
	keyB := quotaCooldownScopeKeyWithIdentity(staleSpec, fpB, idB.AccountKeyHash, AntigravityQuotaBucketGemini)
	if cd, active := tracker.Active(keyB); !active || cd.AccountEmail != "b@example.com" {
		t.Fatalf("cooldown for (B fp, B acct) = (%+v, active=%v), want active for b@example.com", cd, active)
	}
	keyWrong := quotaCooldownScopeKeyWithIdentity(staleSpec, fpB, idA.AccountKeyHash, AntigravityQuotaBucketGemini)
	if _, active := tracker.Active(keyWrong); active {
		t.Fatal("cooldown erroneously recorded under (B fingerprint + A account)")
	}
}

func TestExecutorPreservesAdoptedWrapperBTokenAcrossTurnsAndSelfHealsOnExecutableChange(t *testing.T) {
	t.Parallel()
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
	hostA := testAntigravityOAuthPayload(t, "host-a@example.com", "ya29.host-a", "1//host-a")
	wrapperB := testAntigravityOAuthPayload(t, "wrapper-b@example.com", "ya29.wrap-b", "1//wrap-b")
	idA, _ := ws.ParseAntigravityPublicIdentity([]byte(hostA))
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostA), 0o600); err != nil {
		t.Fatal(err)
	}

	tracker := NewQuotaCooldownTracker(clock)
	var preRunIdentityTurn2 string
	var preRunIdentityAfterUnlock string
	executor := Executor{
		RuntimeHomeRoot: runtimeHomeRoot,
		QuotaCooldown:   tracker,
		Now:             clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, prompt string, runSpec native.RunSpec) (*native.Run, error) {
					appData := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
					switch prompt {
					case "turn-1-wrapper":
						if err := os.WriteFile(filepath.Join(appData, "antigravity-oauth-token"), []byte(wrapperB), 0o600); err != nil {
							return nil, err
						}
					case "turn-2-wrapper":
						if id, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runSpec.RuntimeHome); ok {
							preRunIdentityTurn2 = id.Email
						}
					case "turn-3-unlocked":
						if id, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runSpec.RuntimeHome); ok {
							preRunIdentityAfterUnlock = id.Email
						}
					}
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{Status: "completed", Output: "ok"}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	wrapperSpec := OperationSpec{
		OperationKind:            "run.start",
		Provider:                 "antigravity",
		ExecutablePath:           "/usr/local/bin/agy-locked",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
		WorkingDirectory:         root,
		Environment:              env,
		Model:                    "gemini-4-neon",
		AccountEmail:             "host-a@example.com",
		AccountKeyHash:           idA.AccountKeyHash,
		AccountIdentityKnown:     true,
		TenantID:                 "ten-1",
		OwnerActorID:             "act-1",
		AgentID:                  "agt-1",
		ScopeID:                  "scope-wrap-b",
		TaskID:                   "op-1",
		Prompt:                   "turn-1-wrapper",
	}

	// Turn 1: wrapper writes wrapperB into runtimeHome and adopts it for /usr/local/bin/agy-locked.
	exec1, err := executor.Start(context.Background(), wrapperSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-exec1.Result

	// Turn 2: same wrapper executable with STILL stale spec.AccountKeyHash == idA must NOT overwrite wrapperB with hostA.
	wrapperSpec.TaskID = "op-2"
	wrapperSpec.Prompt = "turn-2-wrapper"
	exec2, err := executor.Start(context.Background(), wrapperSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-exec2.Result
	if preRunIdentityTurn2 != "wrapper-b@example.com" {
		t.Fatalf("turn 2 pre-run isolated identity = %q, want wrapper-b@example.com preserved", preRunIdentityTurn2)
	}

	// Turn 3: wrapper removed (executable changed to standard /usr/local/bin/agy) -> self-heals back to hostA.
	unlockedSpec := wrapperSpec
	unlockedSpec.ExecutablePath = "/usr/local/bin/agy"
	unlockedSpec.ExecutableOverride = ""
	unlockedSpec.ExecutableOverrideSource = ""
	unlockedSpec.TaskID = "op-3"
	unlockedSpec.Prompt = "turn-3-unlocked"
	exec3, err := executor.Start(context.Background(), unlockedSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-exec3.Result
	if preRunIdentityAfterUnlock != "host-a@example.com" {
		t.Fatalf("turn 3 unlocked pre-run isolated identity = %q, want host-a@example.com self-healed", preRunIdentityAfterUnlock)
	}
}

func TestMonitorBusyUrgentRecoveryIsolatesAntigravityPreservesFreshWindowAndInconclusiveIdentity(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	origAgy := runtimeDetectionPolicies["antigravity"]
	origCodex := runtimeDetectionPolicies["codex"]
	var agyPhase atomic.Int32
	var codexAuthCalls atomic.Int32
	runtimeDetectionPolicies["antigravity"] = runtimeDetectionPolicy{
		authenticationRefresh: true,
		authenticationProbe: func(_ context.Context, _ string, _ map[string]string, _ time.Duration, _ probeOptions) runtimeProbeOutcome {
			if agyPhase.Load() == 0 {
				// Phase 0: ready probe with inconclusive identity must preserve previous identity.
				return runtimeProbeOutcome{
					Status:                      "ready",
					accountIdentityInconclusive: true,
					catalog: &native.ModelList{
						Models: []native.ModelOption{
							{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", ContextWindow: 1_000_000},
						},
					},
				}
			}
			// Phase 1: urgent switch to Account B reports a newly measured 2M context window for the same model ID.
			return runtimeProbeOutcome{
				Status:               "ready",
				accountEmail:         "account-b@example.com",
				accountKeyHash:       "hash-account-b",
				accountIdentityKnown: true,
				catalog: &native.ModelList{
					Models: []native.ModelOption{
						{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", ContextWindow: 2_000_000},
					},
				},
			}
		},
	}
	runtimeDetectionPolicies["codex"] = runtimeDetectionPolicy{
		authenticationRefresh: true,
		authenticationProbe: func(_ context.Context, _ string, _ map[string]string, _ time.Duration, _ probeOptions) runtimeProbeOutcome {
			codexAuthCalls.Add(1)
			return runtimeProbeOutcome{Status: "ready"}
		},
	}
	t.Cleanup(func() {
		runtimeDetectionPolicies["antigravity"] = origAgy
		runtimeDetectionPolicies["codex"] = origCodex
	})

	initialAgy := RuntimeDiagnostic{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		ExecutablePath:       "/usr/local/bin/agy",
		AccountEmail:         "account-a@example.com",
		AccountKeyHash:       "hash-account-a",
		AccountIdentityKnown: true,
		Models: []RuntimeModel{
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen", AllowedReasoningEffort: []string{}, Link: "subscription", ContextWindow: 1_000_000},
		},
	}
	failedCodex := RuntimeDiagnostic{
		Type:              "codex",
		Status:            "error",
		Protocol:          "app-server",
		Version:           "0.50.0",
		ExecutablePath:    "/usr/local/bin/codex",
		ModelCatalogError: "codex model catalog failed",
		Error:             &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "codex model catalog failed"},
	}
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{failedCodex, initialAgy},
		Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{failedCodex, initialAgy}),
	}

	// Verify shouldSkipAuthDiagnosticRefresh directly keeps Codex skipped even when urgent.
	if !shouldSkipAuthDiagnosticRefresh(failedCodex, false, true) {
		t.Fatal("urgent auth refresh must skip Codex when ModelCatalogError is set")
	}
	failedAgy := initialAgy
	failedAgy.Status = "error"
	failedAgy.ModelCatalogError = "antigravity model catalog failed"
	if shouldSkipAuthDiagnosticRefresh(failedAgy, false, true) {
		t.Fatal("urgent auth refresh must allow Antigravity ModelCatalogError recovery")
	}

	refreshRuntimeCh := make(chan string, 4)
	publishedCh := make(chan DiscoveryResult, 4)
	credChangedCh := make(chan string, 4)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"codex", "antigravity"}},
			RefreshInterval:       10 * time.Minute,
			FullRefreshEveryTicks: 4,
			ReadyRefreshInterval:  15 * time.Minute,
			FullRefreshAllowed:    func() bool { return false },
			RuntimeBusy:           func() bool { return true },
			RefreshRuntime:        refreshRuntimeCh,
			AntigravityCredentialFingerprintChecked: func(map[string]string) (string, bool) {
				return "stable-fp", false
			},
			OnCredentialsChanged: func(rt string) {
				credChangedCh <- rt
			},
			OnChanged: func(result DiscoveryResult) error {
				publishedCh <- result
				return nil
			},
		})
	}()

	// 1. Trigger urgent refresh for BOTH codex and antigravity while phase 0 returns inconclusive identity.
	// Codex must NOT be probed or marked ready; Antigravity must preserve account-a@example.com and NOT fire OnCredentialsChanged.
	refreshRuntimeCh <- "codex"
	refreshRuntimeCh <- "antigravity"
	select {
	case rt := <-credChangedCh:
		t.Fatalf("unexpected OnCredentialsChanged(%q) during inconclusive ready probe", rt)
	case <-time.After(150 * time.Millisecond):
	}
	if calls := codexAuthCalls.Load(); calls != 0 {
		t.Fatalf("codexAuthCalls = %d while busy with ModelCatalogError, want 0", calls)
	}

	// 2. Phase 1 switches Antigravity to Account B with freshly measured 2M context window for gemini-4-hydrogen.
	agyPhase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case published := <-publishedCh:
		agy := findRuntimeDiagnostic(published.Diagnostics, "antigravity")
		if agy == nil || agy.AccountEmail != "account-b@example.com" {
			t.Fatalf("published antigravity = %+v, want account-b@example.com", agy)
		}
		if len(agy.Models) != 1 || agy.Models[0].ContextWindow != 2_000_000 {
			t.Fatalf("published antigravity models = %+v, want freshly measured ContextWindow=2000000", agy.Models)
		}
		codex := findRuntimeDiagnostic(published.Diagnostics, "codex")
		if codex == nil || codex.Status != "error" {
			t.Fatalf("codex diagnostic = %+v, want Status=error preserved while busy", codex)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for phase 1 Antigravity publication")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestRejectedModelsInconclusivePreservationAndStaleSnapshotFiltering(t *testing.T) {
	t.Parallel()
	rejected := NewRejectedModels(nil)
	fp := "fp-account-a"
	inconclusive := false
	rejected.SetCheckedFingerprint("antigravity", func() (string, bool) {
		return fp, inconclusive
	})

	// Capture start snapshot on Account A and record refusal.
	snapA := rejected.Snapshot("antigravity")
	if !rejected.RejectIfCurrent("antigravity", "gemini-4-neon", snapA) {
		t.Fatal("RejectIfCurrent on matching Account A snapshot returned false")
	}

	// Transient inconclusive probe must NOT expire Account A's refusal.
	inconclusive = true
	if rejected.Expire() {
		t.Fatal("Expire() cleared rejections during inconclusive probe")
	}
	diags := []RuntimeDiagnostic{{
		Type:   "antigravity",
		Status: "ready",
		Models: []RuntimeModel{{ID: "gemini-4-hydrogen"}, {ID: "gemini-4-neon"}},
	}}
	if filtered := rejected.Filter(diags); len(filtered[0].Models) != 1 {
		t.Fatalf("Filter during inconclusive probe dropped refusal: %+v", filtered[0].Models)
	}

	// Switch to Account B while an in-flight Account A op finishes late.
	inconclusive = false
	fp = "fp-account-b"
	if rejected.RejectIfCurrent("antigravity", "claude-opus-4-6", snapA) {
		t.Fatal("late Account A refusal was erroneously recorded under Account B fingerprint")
	}
	if filtered := rejected.Filter([]RuntimeDiagnostic{{
		Type:   "antigravity",
		Status: "ready",
		Models: []RuntimeModel{{ID: "claude-opus-4-6"}, {ID: "gemini-4-neon"}},
	}}); len(filtered[0].Models) != 2 {
		t.Fatalf("Account B models filtered by stale Account A refusal: %+v", filtered[0].Models)
	}

	// Same-fingerprint wrapper switch via InvalidateRuntime also rejects stale generation snapshots.
	snapB := rejected.Snapshot("antigravity")
	rejected.InvalidateRuntime("antigravity")
	if rejected.RejectIfCurrent("antigravity", "gemini-4-neon", snapB) {
		t.Fatal("stale generation refusal after InvalidateRuntime was erroneously recorded")
	}
}

func TestObserveReadyCatalogsSkipsInconclusiveIdentity(t *testing.T) {
	t.Parallel()

	called := 0
	obs := []RuntimeDiagnostic{{
		Type:                        "antigravity",
		Status:                      "ready",
		AccountIdentityInconclusive: true,
		Models:                      []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
	}}
	reconciled := observeReadyCatalogs(func(string, time.Time, []RuntimeModel) bool {
		called++
		return true
	}, obs, []string{"antigravity"}, time.Now(), false)
	if reconciled || called != 0 {
		t.Fatalf("observeReadyCatalogs called=%d reconciled=%v for inconclusive diagnostic, want 0/false", called, reconciled)
	}
}

func TestExecutorProtectsAdoptedWrapperTokenAcrossHostAuthChangeAndKeychainFilelessMode(t *testing.T) {
	t.Parallel()
	t.Run("switch", func(t *testing.T) { testWrapperOwnership(t, false) })
	t.Run("already_discovered", func(t *testing.T) { testWrapperOwnership(t, true) })
}

func testWrapperOwnership(t *testing.T, alreadyDiscovered bool) {
	root := t.TempDir()
	hostHome := t.TempDir()
	env := map[string]string{"HOME": hostHome}
	hostAppData := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	hostA1 := []byte(`{"access_token":"tok-a1","refresh_token":"ref-a1","email":"host-a1@example.com","sub":"sub-a1"}`)
	hostA2 := []byte(`{"access_token":"tok-a2","refresh_token":"ref-a2","email":"host-a2@example.com","sub":"sub-a2"}`)
	wrapperB := []byte(`{"access_token":"tok-b","refresh_token":"ref-b","email":"wrapper-b@example.com","sub":"sub-b"}`)
	idA1, ok := ws.ParseAntigravityPublicIdentity(hostA1)
	if !ok {
		t.Fatal("parse hostA1 failed")
	}
	hostTokenPath := filepath.Join(hostAppData, "antigravity-oauth-token")
	if err := os.WriteFile(hostTokenPath, hostA1, 0o600); err != nil {
		t.Fatal(err)
	}

	var fpMu sync.Mutex
	hostFP := "host-fp-a1"
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	var preRunEmails []string
	executor := Executor{
		RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
		QuotaCooldown:   tracker,
		Now:             func() time.Time { return now },
		AntigravityCredentialFingerprint: func(map[string]string) string {
			fpMu.Lock()
			defer fpMu.Unlock()
			return hostFP
		},
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, prompt string, runSpec native.RunSpec) (*native.Run, error) {
					if pre, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runSpec.RuntimeHome); ok {
						preRunEmails = append(preRunEmails, pre.Email)
					} else {
						preRunEmails = append(preRunEmails, "")
					}
					if prompt == "turn-1-adopt-wrapper-b" {
						appData := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
						if err := os.WriteFile(filepath.Join(appData, "antigravity-oauth-token"), wrapperB, 0o600); err != nil {
							return nil, err
						}
					}
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{Status: "completed", Output: "ok"}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	wrapperSpec := OperationSpec{
		OperationKind:            "run.start",
		Provider:                 "antigravity",
		ExecutablePath:           "/usr/local/bin/agy-locked",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
		WorkingDirectory:         root,
		Environment:              env,
		Model:                    "gemini-4-neon",
		AccountEmail:             "host-a1@example.com",
		AccountKeyHash:           idA1.AccountKeyHash,
		AccountIdentityKnown:     true,
		TenantID:                 "ten-1",
		OwnerActorID:             "act-1",
		AgentID:                  "agt-1",
		ScopeID:                  "scope-p1-4",
		TaskID:                   "op-1",
		Prompt:                   "turn-1-adopt-wrapper-b",
	}

	idB, _ := ws.ParseAntigravityPublicIdentity(wrapperB)
	if alreadyDiscovered {
		wrapperSpec.AccountKeyHash, wrapperSpec.AccountEmail = idB.AccountKeyHash, idB.Email
	}
	// Turn 1: wrapper writes wrapperB and adopts it for /usr/local/bin/agy-locked.
	exec1, err := executor.Start(context.Background(), wrapperSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-exec1.Result

	if tracker.AdoptedAccountKeyHashForExecutable("antigravity", wrapperSpec.ExecutablePath) != idB.AccountKeyHash {
		t.Fatal("wrapper ownership not recorded")
	}
	if alreadyDiscovered && tracker.Generation("antigravity") != 0 {
		t.Fatal("same-account registration rotated quota generation")
	}
	// Host A rotates/switches to A2 AND lagged credential switch fires.
	if err := os.WriteFile(hostTokenPath, hostA2, 0o600); err != nil {
		t.Fatal(err)
	}
	fpMu.Lock()
	hostFP = "host-fp-a2"
	fpMu.Unlock()
	tracker.ClearRuntimeForCredentialSwitch("antigravity", "host-fp-a1", "host-fp-a2")

	// Turn 2: same wrapper executable MUST preserve wrapperB instead of overwriting with hostA2.
	wrapperSpec.TaskID = "op-2"
	wrapperSpec.Prompt = "turn-2-after-host-switch"
	exec2, err := executor.Start(context.Background(), wrapperSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-exec2.Result

	// Host removes oauth file (Keychain fileless mode).
	if err := os.Remove(hostTokenPath); err != nil {
		t.Fatal(err)
	}
	// Turn 3: same wrapper executable in Keychain fileless mode MUST preserve wrapperB (never delete).
	wrapperSpec.TaskID = "op-3"
	wrapperSpec.Prompt = "turn-3-keychain-fileless"
	exec3, err := executor.Start(context.Background(), wrapperSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	<-exec3.Result

	if len(preRunEmails) != 3 || preRunEmails[1] != "wrapper-b@example.com" || preRunEmails[2] != "wrapper-b@example.com" {
		t.Fatalf("preRunEmails = %v, want turn 2 & 3 preserved as wrapper-b@example.com", preRunEmails)
	}
}

func TestLaggedCredentialSwitchPreservesAccountBCooldownAndInFlightB429(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	specA := OperationSpec{Provider: "antigravity", Model: "gemini-4-neon"}
	specB := OperationSpec{Provider: "antigravity", Model: "gemini-4-neon"}
	keyA := quotaCooldownScopeKeyWithIdentity(specA, "fp-a", "hash-a", AntigravityQuotaBucketGemini)
	keyB := quotaCooldownScopeKeyWithIdentity(specB, "fp-b", "hash-b", AntigravityQuotaBucketGemini)
	keyB3P := quotaCooldownScopeKeyWithIdentity(specB, "fp-b", "hash-b", AntigravityQuotaBucket3P)

	// 1. Account A had an active cooldown, then host switched to B and B got a 429
	// BEFORE the lagged watcher fired ClearRuntimeForCredentialSwitch(fp-a -> fp-b).
	tracker.Record(keyA, QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini,
		AccountEmail: "a@example.com", ResetsAt: now.Add(time.Hour),
	})
	gen0 := tracker.Generation("antigravity")
	if _, _, applied := tracker.RecordIfGeneration(keyB, QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini,
		AccountEmail: "b@example.com", ResetsAt: now.Add(2 * time.Hour),
	}, "antigravity", gen0); !applied {
		t.Fatal("initial Account B 429 was not recorded")
	}

	// Lagged watcher now observes fp-a -> fp-b.
	cleared := tracker.ClearRuntimeForCredentialSwitch("antigravity", "fp-a", "fp-b")
	if cleared != 1 {
		t.Fatalf("ClearRuntimeForCredentialSwitch cleared = %d, want 1 (only Account A)", cleared)
	}
	if _, active := tracker.Active(keyA); active {
		t.Fatal("Account A cooldown survived credential switch")
	}
	if _, active := tracker.Active(keyB); !active {
		t.Fatal("Account B cooldown was wiped by lagged watcher credential switch")
	}

	// 2. An in-flight Account B request started at gen0 (before lagged watcher) finishes with 429:
	// MUST still be recorded instead of dropped!
	if _, _, applied := tracker.RecordIfGeneration(keyB3P, QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P,
		AccountEmail: "b@example.com", ResetsAt: now.Add(2 * time.Hour),
	}, "antigravity", gen0); !applied {
		t.Fatal("in-flight Account B 429 started before lagged watcher was dropped")
	}
	if _, active := tracker.Active(keyB3P); !active {
		t.Fatal("in-flight Account B 3p cooldown missing after completion")
	}

	// 3. A stale in-flight Account A request from gen0 MUST be rejected.
	if _, _, applied := tracker.RecordIfGeneration(keyA, QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini,
		AccountEmail: "a@example.com", ResetsAt: now.Add(time.Hour),
	}, "antigravity", gen0); applied {
		t.Fatal("stale in-flight Account A 429 was erroneously recorded after switch to B")
	}

	// 4. Subsequent switch fp-b -> fp-a MUST still reject ancient gen0 Account A.
	tracker.ClearRuntimeForCredentialSwitch("antigravity", "fp-b", "fp-a")
	if _, active := tracker.Active(keyB); active {
		t.Fatal("Account B cooldown survived switch back to A")
	}
	if _, _, applied := tracker.RecordIfGeneration(keyA, QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini,
		AccountEmail: "a@example.com", ResetsAt: now.Add(time.Hour),
	}, "antigravity", gen0); applied {
		t.Fatal("ancient gen0 Account A 429 was erroneously accepted after A -> B -> A")
	}
}

func TestAuthProbeFlightKeyIncludesAntigravityCustomWrapperSignal(t *testing.T) {
	t.Parallel()

	env := map[string]string{"HOME": "/tmp/home"}
	keyOfficial := authProbeFlightKey("antigravity", "/opt/homebrew/bin/agy", env, 5*time.Second, probeOptions{
		antigravityCustomWrapper: false,
	})
	keyWrapper := authProbeFlightKey("antigravity", "/opt/homebrew/bin/agy", env, 5*time.Second, probeOptions{
		antigravityCustomWrapper: true,
	})
	if keyOfficial == keyWrapper {
		t.Fatalf("authProbeFlightKey collided between official and custom wrapper: %q", keyOfficial)
	}
}

func TestRejectedModelsSlowAntigravityFingerprintDoesNotBlockCodex(t *testing.T) {
	t.Parallel()
	rejected := NewRejectedModels(nil)
	agyEntered := make(chan struct{})
	releaseAgy := make(chan struct{})
	var agyOnce sync.Once
	rejected.SetCheckedFingerprint("antigravity", func() (string, bool) {
		agyOnce.Do(func() { close(agyEntered) })
		<-releaseAgy
		return "fp-agy", false
	})
	rejected.SetFingerprint("codex", func() string { return "fp-codex" })

	agyDone := make(chan RejectionSnapshot, 1)
	go func() {
		agyDone <- rejected.Snapshot("antigravity")
	}()
	<-agyEntered

	// While Antigravity is blocked inside Keychain/Orca IPC, Codex Snapshot,
	// RejectIfCurrent, Filter, and InvalidateRuntime MUST all complete immediately.
	codexDone := make(chan struct{})
	go func() {
		defer close(codexDone)
		snap := rejected.Snapshot("codex")
		if snap.Fingerprint != "fp-codex" || snap.Inconclusive {
			t.Errorf("unexpected codex snapshot: %+v", snap)
		}
		if !rejected.RejectIfCurrent("codex", "gpt-5", snap) {
			t.Errorf("codex RejectIfCurrent returned false")
		}
		filtered := rejected.Filter([]RuntimeDiagnostic{{
			Type:   "codex",
			Status: "ready",
			Models: []RuntimeModel{{ID: "gpt-5"}, {ID: "gpt-5-mini"}},
		}})
		if len(filtered[0].Models) != 1 || filtered[0].Models[0].ID != "gpt-5-mini" {
			t.Errorf("unexpected codex filtered models: %+v", filtered[0].Models)
		}
		if !rejected.InvalidateRuntime("codex") {
			t.Errorf("codex InvalidateRuntime returned false")
		}
	}()

	select {
	case <-codexDone:
	case <-time.After(1 * time.Second):
		close(releaseAgy)
		t.Fatal("Codex RejectedModels operations blocked on slow Antigravity fingerprint IPC")
	}

	// Also prove concurrent InvalidateRuntime("antigravity") while Antigravity
	// is mid-Snapshot does not stall or return a stale mismatched generation.
	rejected.InvalidateRuntime("antigravity")
	close(releaseAgy)
	gotAgy := <-agyDone
	if !gotAgy.Inconclusive && gotAgy.Generation != 1 {
		t.Fatalf("Antigravity snapshot after concurrent invalidation = %+v, want generation 1 or inconclusive", gotAgy)
	}
}

func TestAntigravityMonitorSwitchFollowedByInconclusiveThenConfirmedDoesNotInvalidateTwice(t *testing.T) {
	t.Parallel()
	diag := func(hash string) []RuntimeDiagnostic {
		return []RuntimeDiagnostic{{Type: "antigravity", Status: "ready", AccountKeyHash: hash, AccountIdentityKnown: true}}
	}
	m := newAntigravityMonitorTracker(diag("a"))
	q := NewQuotaCooldownTracker(nil)
	fullClears := 0
	clear := func(string) { fullClears++; q.ClearRuntime("antigravity") }
	m.notifyHostCredentialsChanged(clear, func(a, b string) { q.ClearRuntimeForCredentialSwitch("antigravity", a, b) }, "fp-a", "fp-b")
	key := quotaCooldownScopeKeyWithIdentity(OperationSpec{Provider: "antigravity"}, "fp-b", "b", AntigravityQuotaBucketAll)
	q.Record(key, QuotaLimitEvent{Runtime: "antigravity", ResetsAt: time.Now().Add(time.Hour)})
	m.reconcilePostProbe(diag("a"), true, false, q, clear, nil)
	m.recordPublishOutcome(false, nil)
	_, force := m.reconcilePostProbe(diag("b"), false, true, q, clear, nil)
	if _, active := q.Active(key); !force || !active || fullClears != 0 || q.Generation("antigravity") != 1 {
		t.Fatal("confirmed B cleared twice or lost its cooldown")
	}
	m.recordPublishOutcome(true, errors.New("gateway disconnected"))
	m.reconcilePostProbe(diag("c"), false, true, q, clear, nil)
	if fullClears != 1 {
		t.Fatal("independent subsequent discovery was suppressed")
	}
}
