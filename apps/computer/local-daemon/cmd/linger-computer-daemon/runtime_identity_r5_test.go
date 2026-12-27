package main

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type r5TestFixture struct {
	root            string
	env             map[string]string
	agyBin          string
	agyCanonical    string
	now             time.Time
	tracker         *provider.QuotaCooldownTracker
	executor        provider.Executor
	providerCatalog *lingercontext.ProviderCatalog
	controller      *controlController
	inventory       *runtimeInventory
	localDaemon     *daemon.Daemon
	stream          *mainTestStream
	backendCalls    *atomic.Int32
	activeToken     *atomic.Value
	succeedNext     *atomic.Bool
	cleanup         func()
}

func testR5OAuthToken(sub, email string) (string, localworkspace.AntigravityPublicIdentity) {
	jwtHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims := `{"sub":"` + sub + `"}`
	if email != "" {
		claims = `{"sub":"` + sub + `","email":"` + email + `"}`
	}
	encodedClaims := base64.RawURLEncoding.EncodeToString([]byte(claims))
	raw := `{"access_token":"ya29.` + sub + `","refresh_token":"1//` + sub + `","id_token":"` + jwtHeader + `.` + encodedClaims + `.sig","token_type":"Bearer"}`
	identity, _ := localworkspace.ParseAntigravityPublicIdentity([]byte(raw))
	return raw, identity
}

func newR5TestFixture(t *testing.T, initialVersion, initialEmail, initialKeyHash, hostTokenRaw string) *r5TestFixture {
	t.Helper()
	now := time.Date(2026, 12, 16, 4, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	root := t.TempDir()
	home := filepath.Join(root, "home")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
		"PATH":            "/usr/bin",
	}
	hostDir := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostTokenRaw), 0o600); err != nil {
		t.Fatal(err)
	}

	agyBin := filepath.Join(root, "agy-locked")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyCanonical, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}

	makeDiag := func(version, email, keyHash string) provider.DiscoveryResult {
		diag := provider.RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  version,
			CheckedAt:                now,
			ExecutablePath:           agyCanonical,
			EntryPath:                agyBin,
			AccountEmail:             email,
			AccountKeyHash:           keyHash,
			AccountIdentityKnown:     true,
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
			Models:                   []provider.RuntimeModel{{ID: "claude-opus-4-6", Label: "Claude Opus 4.6"}},
		}
		return provider.DiscoveryResult{
			Diagnostics:   []provider.RuntimeDiagnostic{diag},
			Installations: map[string]provider.RuntimeDiagnostic{"antigravity": diag},
		}
	}

	initial := makeDiag(initialVersion, initialEmail, initialKeyHash)
	initialProviders, initialRuntimes := providerInstallations(initial, env, "")
	providerCatalog := lingercontext.NewProviderCatalog(initialProviders)
	computer := computerconfig.Config{
		ComputerID: "comp-r5",
		Owners:     []computerconfig.Owner{{TenantID: "ten-1", OwnerActorID: "act-1"}},
	}
	initialDiagJSON, err := provider.DiagnosticsJSON(provider.GatewayDiagnostics(initial.Diagnostics))
	if err != nil {
		t.Fatal(err)
	}

	identity, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	var closeOnce sync.Once
	stream := &mainTestStream{
		commands: []protocol.Command{
			{
				Type:            protocol.CommandRunnerWelcome,
				ConnectionEpoch: 1,
				ServiceFeatures: []string{"runtime_identity_diagnostics"},
			},
			{
				Type:            protocol.CommandRunnerReconciled,
				RunnerID:        computer.ComputerID,
				ConnectionEpoch: 1,
			},
		},
		wait: release,
	}

	tracker := provider.NewQuotaCooldownTracker(clock)
	var (
		backendCalls atomic.Int32
		activeToken  atomic.Value
		succeedNext  atomic.Bool
	)
	activeToken.Store(hostTokenRaw)

	executor := provider.Executor{
		RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
		QuotaCooldown:   tracker,
		Now:             clock,
		AntigravityCredentialFingerprint: func(map[string]string) string {
			return "unchanged-host-fp"
		},
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeRuntimeIdentityBackend{
				onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
					backendCalls.Add(1)
					appDataDir := localworkspace.AntigravityAppDataDir(runSpec.RuntimeHome)
					if err := os.MkdirAll(appDataDir, 0o700); err != nil {
						return nil, err
					}
					tokenRaw, _ := activeToken.Load().(string)
					if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(tokenRaw), 0o600); err != nil {
						return nil, err
					}
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if succeedNext.Load() {
						outcome <- native.Outcome{Status: "completed", Output: "ok"}
					} else {
						outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	localDaemon, err := daemon.New(daemon.Options{
		ComputerID:                computer.ComputerID,
		ControlPlane:              mainTestControlPlane{stream: stream},
		IdentityStore:             mainTestIdentityStore{value: identity},
		OperationResolver:         mainTestResolver{},
		Ledger:                    daemon.NewMemoryLedger(),
		Registrations:             registration.NewMemoryStore(),
		Assignments:               assignment.NewMemoryStore(),
		Runtimes:                  initialRuntimes,
		RuntimeDiagnostics:        initialDiagJSON,
		AntigravityAccountKeyHash: antigravityAccountKeyHashFromDiagnostics(initial.Diagnostics),
		RuntimeObservations:       runtimeObservations(computer, provider.GatewayDiagnostics(initial.Diagnostics), 1),
		Executor:                  executor,
	})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() { runDone <- localDaemon.Run(runCtx) }()
	deadline := time.Now().Add(5 * time.Second)
	for localDaemon.GatewayState() != "connected" || stream.eventCount(protocol.EventRuntimeDiagnostics) < 1 {
		if time.Now().After(deadline) {
			cancelRun()
			closeOnce.Do(func() { close(release) })
			t.Fatal("daemon did not reach connected state and publish initial diagnostics")
		}
		time.Sleep(10 * time.Millisecond)
	}

	controller := &controlController{daemon: localDaemon, diagnostics: initial.Diagnostics}
	inventory, err := newRuntimeInventory(computer, provider.NewRejectedModels(nil), initialRuntimes, initial.Diagnostics, 1)
	if err != nil {
		cancelRun()
		closeOnce.Do(func() { close(release) })
		t.Fatal(err)
	}
	inventory.start(runCtx, localDaemon)

	return &r5TestFixture{
		root:            root,
		env:             env,
		agyBin:          agyBin,
		agyCanonical:    agyCanonical,
		now:             now,
		tracker:         tracker,
		executor:        executor,
		providerCatalog: providerCatalog,
		controller:      controller,
		inventory:       inventory,
		localDaemon:     localDaemon,
		stream:          stream,
		backendCalls:    &backendCalls,
		activeToken:     &activeToken,
		succeedNext:     &succeedNext,
		cleanup: func() {
			cancelRun()
			closeOnce.Do(func() { close(release) })
			<-runDone
		},
	}
}

func (f *r5TestFixture) makeDiscovery(version, email, keyHash string) provider.DiscoveryResult {
	diag := provider.RuntimeDiagnostic{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  version,
		CheckedAt:                time.Now().UTC(),
		ExecutablePath:           f.agyCanonical,
		EntryPath:                f.agyBin,
		AccountEmail:             email,
		AccountKeyHash:           keyHash,
		AccountIdentityKnown:     true,
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
		Models:                   []provider.RuntimeModel{{ID: "claude-opus-4-6", Label: "Claude Opus 4.6"}},
	}
	return provider.DiscoveryResult{
		Diagnostics:   []provider.RuntimeDiagnostic{diag},
		Installations: map[string]provider.RuntimeDiagnostic{"antigravity": diag},
	}
}

func (f *r5TestFixture) runOp(t *testing.T, prompt string) provider.Result {
	t.Helper()
	inst, ok, err := f.providerCatalog.Lookup(t.Context(), "antigravity")
	if err != nil || !ok {
		t.Fatalf("catalog lookup(%s) = (%+v, ok=%v, err=%v)", prompt, inst, ok, err)
	}
	spec := provider.OperationSpec{
		OperationKind:        "run.start",
		Provider:             "antigravity",
		ExecutablePath:       inst.ExecutablePath,
		WorkingDirectory:     f.root,
		Environment:          f.env,
		AccountEmail:         inst.AccountEmail,
		AccountKeyHash:       inst.AccountKeyHash,
		AccountIdentityKnown: inst.AccountIdentityKnown,
		Model:                "claude-opus-4-6",
		Prompt:               prompt,
		TaskID:               "task-" + prompt,
		TenantID:             "ten-1",
		OwnerActorID:         "act-1",
		AgentID:              "agt-1",
		ScopeID:              "scope-" + prompt,
	}
	exec, err := f.executor.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(%s): %v", prompt, err)
	}
	return <-exec.Result
}

func TestR5P1FreshRevertToAAfterConfirmedBFailedGatewayPublishInvalidatesB(t *testing.T) {
	tokenA, idA := testR5OAuthToken("sub-r5-p1-a", "account-a@example.com")
	tokenB, idB := testR5OAuthToken("sub-r5-p1-b", "")

	f := newR5TestFixture(t, "1.5.26", "account-a@example.com", idA.AccountKeyHash, tokenA)
	defer f.cleanup()

	// 1. Live op resolves A, runs wrapper B, hits 429 -> adopts B with active B cooldown (gen 0 -> 1).
	f.activeToken.Store(tokenB)
	resB := f.runOp(t, "adopt-b")
	if resB.FailureCode != "rate_limited" || resB.CooldownBlocked {
		t.Fatalf("adopt-b = %+v, want initial 429", resB)
	}
	if f.tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after adopting B = %d, want 1", f.tracker.Generation("antigravity"))
	}

	// 2. Wire MonitorRuntimeDiagnostics like main.go with transient Gateway send failure during B confirmation.
	var phase atomic.Int32
	refreshRuntimeCh := make(chan string, 4)
	publishErrCh := make(chan error, 4)
	appliedCh := make(chan string, 4)

	monitorCtx, cancelMonitor := context.WithCancel(t.Context())
	defer cancelMonitor()
	monitorDone := make(chan error, 1)
	initial := f.makeDiscovery("1.5.26", "account-a@example.com", idA.AccountKeyHash)

	go func() {
		monitorDone <- provider.MonitorRuntimeDiagnostics(monitorCtx, provider.RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       25 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  10 * time.Minute,
			RefreshRuntime:        refreshRuntimeCh,
			QuotaCooldown:         f.localDaemon.QuotaCooldown(),
			HasPendingAntigravityCredentialReconciliation: f.localDaemon.HasPendingAntigravityCredentialNotification,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					f.localDaemon.NotifyAntigravityCredentialsChanged()
				}
			},
			Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				if phase.Load() == 1 {
					return f.makeDiscovery("1.5.26", "", idB.AccountKeyHash), nil
				}
				return f.makeDiscovery("1.5.26", "account-a@example.com", idA.AccountKeyHash), nil
			},
			OnChanged: func(next provider.DiscoveryResult) error {
				if err := applyRuntimeDiscovery(monitorCtx, next, f.env, "", f.providerCatalog, f.controller, f.inventory); err != nil {
					return err
				}
				appliedCh <- antigravityAccountKeyHashFromDiagnostics(next.Diagnostics)
				return nil
			},
			OnError: func(err error) {
				publishErrCh <- err
			},
		})
	}()

	// Confirm B locally in catalog + tracker, but fail Gateway publish so monitor retains published=A.
	f.stream.setSendErr(errors.New("transient gateway publish failure"))
	phase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case err := <-publishErrCh:
		if err == nil {
			t.Fatal("expected gateway publish error on B confirmation")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for gateway publish error on B confirmation")
	}
	if inst, ok, _ := f.providerCatalog.Lookup(t.Context(), "antigravity"); !ok || inst.AccountKeyHash != idB.AccountKeyHash {
		t.Fatalf("catalog after B confirm + publish failure = %+v, want B", inst)
	}
	if f.tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after B confirm + publish failure = %d, want 1", f.tracker.Generation("antigravity"))
	}

	// 3. Gateway recovers and fresh probe reverts to A (matching monitor's retained published=A):
	// MUST conflict with confirmed B, invalidate B's cooldown, restore catalog to A, and unblock A!
	f.stream.setSendErr(nil)
	phase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case gotHash := <-appliedCh:
		if gotHash != idA.AccountKeyHash {
			t.Fatalf("applied hash on revert = %q, want %q", gotHash, idA.AccountKeyHash)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fresh revert-to-A reconciliation after failed B publish")
	}
	if f.tracker.Generation("antigravity") != 2 {
		t.Fatalf("generation after revert to A = %d, want 2 (single invalidation)", f.tracker.Generation("antigravity"))
	}
	if inst, ok, _ := f.providerCatalog.Lookup(t.Context(), "antigravity"); !ok || inst.AccountKeyHash != idA.AccountKeyHash {
		t.Fatalf("catalog after revert to A = %+v, want A", inst)
	}

	// Executing on A must NOT be blocked by B's invalidated cooldown.
	f.activeToken.Store(tokenA)
	f.succeedNext.Store(true)
	resA := f.runOp(t, "run-on-a-after-revert")
	if resA.CooldownBlocked || resA.Status != "completed" {
		t.Fatalf("run-on-a-after-revert = %+v, want unblocked completion on A", resA)
	}
	if f.backendCalls.Load() != 2 {
		t.Fatalf("backendCalls = %d, want 2", f.backendCalls.Load())
	}

	cancelMonitor()
	if err := <-monitorDone; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestR5P1NonAdoptedBFailedGatewayPublishThenRevertToAInvalidatesB(t *testing.T) {
	tokenA, idA := testR5OAuthToken("sub-r5-p1-nonadopt-a", "account-a@example.com")
	tokenB, idB := testR5OAuthToken("sub-r5-p1-nonadopt-b", "")

	f := newR5TestFixture(t, "1.5.26", "account-a@example.com", idA.AccountKeyHash, tokenA)
	defer f.cleanup()

	var phase atomic.Int32
	refreshRuntimeCh := make(chan string, 4)
	publishErrCh := make(chan error, 4)
	appliedCh := make(chan string, 4)

	monitorCtx, cancelMonitor := context.WithCancel(t.Context())
	defer cancelMonitor()
	monitorDone := make(chan error, 1)
	initial := f.makeDiscovery("1.5.26", "account-a@example.com", idA.AccountKeyHash)

	go func() {
		monitorDone <- provider.MonitorRuntimeDiagnostics(monitorCtx, provider.RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       25 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  10 * time.Minute,
			RefreshRuntime:        refreshRuntimeCh,
			QuotaCooldown:         f.localDaemon.QuotaCooldown(),
			HasPendingAntigravityCredentialReconciliation: f.localDaemon.HasPendingAntigravityCredentialNotification,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					f.localDaemon.NotifyAntigravityCredentialsChanged()
				}
			},
			Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				if phase.Load() == 1 {
					return f.makeDiscovery("1.5.26", "", idB.AccountKeyHash), nil
				}
				return f.makeDiscovery("1.5.26", "account-a@example.com", idA.AccountKeyHash), nil
			},
			OnChanged: func(next provider.DiscoveryResult) error {
				if err := applyRuntimeDiscovery(monitorCtx, next, f.env, "", f.providerCatalog, f.controller, f.inventory); err != nil {
					return err
				}
				appliedCh <- antigravityAccountKeyHashFromDiagnostics(next.Diagnostics)
				return nil
			},
			OnError: func(err error) {
				publishErrCh <- err
			},
		})
	}()

	// 1. Monitor observes external switch A -> B (no prior live adoption), updates local catalog/daemon to B,
	// then Gateway publish fails leaving monitor published=A.
	f.stream.setSendErr(errors.New("transient gateway publish failure"))
	phase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case err := <-publishErrCh:
		if err == nil {
			t.Fatal("expected gateway publish error on B")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for gateway publish error on B")
	}

	// 2. Live op resolves B from catalog (not adopting into observedIdentities) and records B's 429 cooldown.
	f.activeToken.Store(tokenB)
	resB := f.runOp(t, "run-on-b-429")
	if resB.FailureCode != "rate_limited" || resB.CooldownBlocked {
		t.Fatalf("run-on-b-429 = %+v, want initial 429 on B", resB)
	}
	genAfterB := f.tracker.Generation("antigravity")

	// 3. Gateway recovers and fresh probe reverts to A (matching monitor published=A):
	// MUST still notify, invalidate B's cooldown, restore catalog to A, and unblock A!
	f.stream.setSendErr(nil)
	phase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case gotHash := <-appliedCh:
		if gotHash != idA.AccountKeyHash {
			t.Fatalf("applied hash on revert = %q, want %q", gotHash, idA.AccountKeyHash)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for revert to A reconciliation")
	}
	if f.tracker.Generation("antigravity") != genAfterB+1 {
		t.Fatalf("generation after revert to A = %d, want %d", f.tracker.Generation("antigravity"), genAfterB+1)
	}
	f.activeToken.Store(tokenA)
	f.succeedNext.Store(true)
	resA := f.runOp(t, "run-on-a-unblocked")
	if resA.CooldownBlocked || resA.Status != "completed" {
		t.Fatalf("run-on-a-unblocked = %+v, want unblocked completion on A", resA)
	}

	cancelMonitor()
	if err := <-monitorDone; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestR5P2LiveAdoptionWithSimultaneousVersionChangePreservesCWhilePureUpgradeInvalidates(t *testing.T) {
	tokenB, idB := testR5OAuthToken("sub-r5-p2-b", "account-b@example.com")
	tokenC, idC := testR5OAuthToken("sub-r5-p2-c", "")

	f := newR5TestFixture(t, "1.5.26", "account-b@example.com", idB.AccountKeyHash, tokenB)
	defer f.cleanup()

	// 1. Live op adopts C and records C's 429 cooldown BEFORE monitor runs.
	f.activeToken.Store(tokenC)
	resAdoptC := f.runOp(t, "adopt-c")
	if resAdoptC.FailureCode != "rate_limited" || resAdoptC.CooldownBlocked {
		t.Fatalf("adopt-c = %+v, want initial 429 adopting C", resAdoptC)
	}
	if f.tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after adopting C = %d, want 1", f.tracker.Generation("antigravity"))
	}

	var (
		phase           atomic.Int32
		credChangeCount atomic.Int32
	)
	refreshRuntimeCh := make(chan string, 4)
	appliedCh := make(chan provider.RuntimeDiagnostic, 4)

	monitorCtx, cancelMonitor := context.WithCancel(t.Context())
	defer cancelMonitor()
	monitorDone := make(chan error, 1)
	initial := f.makeDiscovery("1.5.26", "account-b@example.com", idB.AccountKeyHash)

	go func() {
		monitorDone <- provider.MonitorRuntimeDiagnostics(monitorCtx, provider.RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       25 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  10 * time.Minute,
			RefreshRuntime:        refreshRuntimeCh,
			QuotaCooldown:         f.localDaemon.QuotaCooldown(),
			HasPendingAntigravityCredentialReconciliation: f.localDaemon.HasPendingAntigravityCredentialNotification,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					credChangeCount.Add(1)
					f.localDaemon.NotifyAntigravityCredentialsChanged()
				}
			},
			Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				switch phase.Load() {
				case 1:
					return f.makeDiscovery("1.5.27", "", idC.AccountKeyHash), nil
				case 2:
					return f.makeDiscovery("1.5.28", "", idC.AccountKeyHash), nil
				default:
					return initial, nil
				}
			},
			OnChanged: func(next provider.DiscoveryResult) error {
				if err := applyRuntimeDiscovery(monitorCtx, next, f.env, "", f.providerCatalog, f.controller, f.inventory); err != nil {
					return err
				}
				for _, d := range next.Diagnostics {
					if d.Type == "antigravity" {
						appliedCh <- d
						break
					}
				}
				return nil
			},
		})
	}()

	// 2. Fresh monitor tick delivers (C, v1.5.27): MUST preserve live-adopted C's cooldown!
	phase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case applied := <-appliedCh:
		if applied.AccountKeyHash != idC.AccountKeyHash || applied.Version != "1.5.27" {
			t.Fatalf("applied (C, v1.5.27) = %+v", applied)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for (C, v1.5.27)")
	}
	if credChangeCount.Load() != 0 {
		t.Fatalf("OnCredentialsChanged count = %d, want 0 while confirming live-adopted C", credChangeCount.Load())
	}
	if f.tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after (C, v1.5.27) = %d, want 1 (must preserve live-adopted C cooldown)", f.tracker.Generation("antigravity"))
	}
	resRetryC := f.runOp(t, "retry-c-preserved")
	if !resRetryC.CooldownBlocked || resRetryC.FailureCode != "rate_limited" {
		t.Fatalf("retry-c-preserved = %+v, want preserved C cooldown fast-fail", resRetryC)
	}
	if f.backendCalls.Load() != 1 {
		t.Fatalf("backendCalls = %d, want 1 (retry must fast-fail on preserved C cooldown)", f.backendCalls.Load())
	}

	// 3. Subsequent pure CLI version upgrade (C, v1.5.27) -> (C, v1.5.28) MUST invalidate once and unblock C!
	phase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case applied := <-appliedCh:
		if applied.AccountKeyHash != idC.AccountKeyHash || applied.Version != "1.5.28" {
			t.Fatalf("applied (C, v1.5.28) = %+v", applied)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for (C, v1.5.28)")
	}
	if f.tracker.Generation("antigravity") != 2 {
		t.Fatalf("generation after pure CLI upgrade (C v1.5.27 -> v1.5.28) = %d, want 2", f.tracker.Generation("antigravity"))
	}
	f.succeedNext.Store(true)
	resAfterUpgrade := f.runOp(t, "run-c-after-upgrade")
	if resAfterUpgrade.CooldownBlocked || resAfterUpgrade.Status != "completed" {
		t.Fatalf("run-c-after-upgrade = %+v, want unblocked completion after pure CLI upgrade", resAfterUpgrade)
	}
	if f.backendCalls.Load() != 2 {
		t.Fatalf("backendCalls = %d, want 2", f.backendCalls.Load())
	}

	cancelMonitor()
	if err := <-monitorDone; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestR5P2DeferredCredentialNotificationReconciledOnUnchangedFreshProbeBeforePureVersionUpgrade(t *testing.T) {
	tokenA, idA := testR5OAuthToken("sub-r5-p2-deferred-a", "account-a@example.com")

	f := newR5TestFixture(t, "1.5.26", "account-a@example.com", idA.AccountKeyHash, tokenA)
	defer f.cleanup()

	var (
		hostCredPhase atomic.Int32
		probePhase    atomic.Int32
		initCredSeen  atomic.Bool
	)
	initCredReady := make(chan struct{})
	checkCredsCh := make(chan struct{}, 4)
	credObservedCh := make(chan struct{}, 8)
	refreshRuntimeCh := make(chan string, 4)
	appliedCh := make(chan provider.RuntimeDiagnostic, 8)
	credNotifiedCh := make(chan struct{}, 4)
	transientDiscoveredCh := make(chan struct{}, 8)

	monitorCtx, cancelMonitor := context.WithCancel(t.Context())
	defer cancelMonitor()
	monitorDone := make(chan error, 1)
	initial := f.makeDiscovery("1.5.26", "account-a@example.com", idA.AccountKeyHash)

	go func() {
		monitorDone <- provider.MonitorRuntimeDiagnostics(monitorCtx, provider.RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       10 * time.Minute,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  10 * time.Minute,
			RefreshRuntime:        refreshRuntimeCh,
			CheckCredentials:      checkCredsCh,
			QuotaCooldown:         f.localDaemon.QuotaCooldown(),
			HasPendingAntigravityCredentialReconciliation: f.localDaemon.HasPendingAntigravityCredentialNotification,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				if initCredSeen.CompareAndSwap(false, true) {
					close(initCredReady)
					// Always return the initial baseline fingerprint even if the
					// test goroutine wakes on initCredReady and updates
					// hostCredPhase before this initial call returns.
					return "host-fp-v1"
				}
				fp := "host-fp-v1"
				if hostCredPhase.Load() != 0 {
					fp = "host-fp-v2"
				}
				select {
				case credObservedCh <- struct{}{}:
				default:
				}
				return fp
			},
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					f.localDaemon.NotifyAntigravityCredentialsChanged()
					select {
					case credNotifiedCh <- struct{}{}:
					default:
					}
				}
			},
			Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				switch probePhase.Load() {
				case 1:
					// Transient probe failure -> retained cached ready A (AccountObservationCached=true).
					select {
					case transientDiscoveredCh <- struct{}{}:
					default:
					}
					diag := provider.RuntimeDiagnostic{
						Type:           "antigravity",
						Status:         "error",
						Protocol:       "acp",
						Version:        "1.5.26",
						CheckedAt:      time.Now().UTC(),
						ExecutablePath: f.agyCanonical,
						EntryPath:      f.agyBin,
						Error:          &provider.DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "transient timeout"},
					}
					return provider.DiscoveryResult{
						Diagnostics:   []provider.RuntimeDiagnostic{diag},
						Installations: provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{diag}),
					}, nil
				case 2:
					// Unchanged fresh wrapper probe matching previous diagnostics (A, v1.5.26).
					return f.makeDiscovery("1.5.26", "account-a@example.com", idA.AccountKeyHash), nil
				case 3:
					// Subsequent pure CLI version upgrade (A, v1.5.26 -> v1.5.27).
					return f.makeDiscovery("1.5.27", "account-a@example.com", idA.AccountKeyHash), nil
				case 4:
					// Second pure CLI version upgrade (A, v1.5.27 -> v1.5.28).
					return f.makeDiscovery("1.5.28", "account-a@example.com", idA.AccountKeyHash), nil
				default:
					return initial, nil
				}
			},
			OnChanged: func(next provider.DiscoveryResult) error {
				if err := applyRuntimeDiscovery(monitorCtx, next, f.env, "", f.providerCatalog, f.controller, f.inventory); err != nil {
					return err
				}
				for _, d := range next.Diagnostics {
					if d.Type == "antigravity" {
						appliedCh <- d
						break
					}
				}
				return nil
			},
		})
	}()

	select {
	case <-initCredReady:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for monitor initial credential baseline")
	}

	// 1. Trigger external credential change -> NotifyAntigravityCredentialsChanged -> retained cached tick.
	probePhase.Store(1)
	hostCredPhase.Store(1)
	checkCredsCh <- struct{}{}
	select {
	case <-credNotifiedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for NotifyAntigravityCredentialsChanged")
	}
	select {
	case cached := <-appliedCh:
		if !cached.AccountObservationCached {
			t.Fatalf("expected cached observation on transient timeout tick, got %+v", cached)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cached timeout publish")
	}
	if !f.localDaemon.HasPendingAntigravityCredentialNotification() {
		t.Fatal("cached tick unexpectedly cleared pending credential notification")
	}
	genAfterNotify := f.tracker.Generation("antigravity")
	if genAfterNotify != 1 {
		t.Fatalf("generation after NotifyAntigravityCredentialsChanged = %d, want 1", genAfterNotify)
	}

	// Record a fresh 429 cooldown on A while the pending token is still awaiting the first fresh probe.
	res429 := f.runOp(t, "record-a-cooldown")
	if res429.FailureCode != "rate_limited" || res429.CooldownBlocked {
		t.Fatalf("record-a-cooldown = %+v, want initial 429", res429)
	}

	// 2. Unchanged fresh wrapper probe matching previous diagnostics (A, v1.5.26):
	// MUST force reconciliation, clear pending token, and NOT falsely invalidate A's cooldown.
	probePhase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case fresh := <-appliedCh:
		if fresh.AccountObservationCached || fresh.AccountKeyHash != idA.AccountKeyHash || fresh.Version != "1.5.26" {
			t.Fatalf("unchanged fresh reconcile = %+v, want fresh hash-a v1.5.26", fresh)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forced reconciliation on unchanged fresh wrapper probe")
	}
	if f.localDaemon.HasPendingAntigravityCredentialNotification() {
		t.Fatal("pending credential token survived unchanged fresh wrapper probe")
	}
	if f.tracker.Generation("antigravity") != genAfterNotify {
		t.Fatalf("unchanged fresh probe bumped generation to %d, want %d", f.tracker.Generation("antigravity"), genAfterNotify)
	}
	resStillCooling := f.runOp(t, "retry-a-before-upgrade")
	if !resStillCooling.CooldownBlocked {
		t.Fatalf("retry-a-before-upgrade = %+v, want active A cooldown preserved across unchanged fresh probe", resStillCooling)
	}

	// 3. Subsequent pure CLI version upgrade (1.5.26 -> 1.5.27): MUST invalidate once and unblock A!
	probePhase.Store(3)
	refreshRuntimeCh <- "antigravity"
	select {
	case upgraded := <-appliedCh:
		if upgraded.AccountObservationCached || upgraded.Version != "1.5.27" {
			t.Fatalf("pure CLI upgrade = %+v, want fresh v1.5.27", upgraded)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for pure CLI version upgrade")
	}
	if f.tracker.Generation("antigravity") != genAfterNotify+1 {
		t.Fatalf("generation after pure CLI upgrade = %d, want %d", f.tracker.Generation("antigravity"), genAfterNotify+1)
	}
	f.succeedNext.Store(true)
	resAfterUpgrade := f.runOp(t, "run-a-after-upgrade")
	if resAfterUpgrade.CooldownBlocked || resAfterUpgrade.Status != "completed" {
		t.Fatalf("run-a-after-upgrade = %+v, want unblocked completion after pure CLI upgrade", resAfterUpgrade)
	}

	// 4. Also verify direct NotifyAntigravityCredentialsChanged (outside monitor's OnCredentialsChanged)
	// followed by a retained timeout tick and an unchanged fresh probe (v1.5.27) clears the pending token
	// so the next pure CLI upgrade (v1.5.27 -> v1.5.28) invalidates cleanly.
	f.localDaemon.NotifyAntigravityCredentialsChanged()
	if !f.localDaemon.HasPendingAntigravityCredentialNotification() {
		t.Fatal("expected pending notification after direct NotifyAntigravityCredentialsChanged")
	}
	genAfterDirectNotify := f.tracker.Generation("antigravity")
	f.succeedNext.Store(false)
	if res := f.runOp(t, "record-a-cooldown-direct"); res.FailureCode != "rate_limited" || res.CooldownBlocked {
		t.Fatalf("record-a-cooldown-direct = %+v, want initial 429", res)
	}
	// Drain any earlier transient discover signals before testing direct notify.
	for len(transientDiscoveredCh) > 0 {
		<-transientDiscoveredCh
	}
	probePhase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case <-transientDiscoveredCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for retained transient probe after direct notify")
	}
	// Wait for the monitor loop to finish processing the retained transient
	// probe before asserting pending state (a no-op CheckCredentials wake only
	// observes credentials on the next loop iteration).
	for len(credObservedCh) > 0 {
		<-credObservedCh
	}
	checkCredsCh <- struct{}{}
	select {
	case <-credObservedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for retained transient probe tick to settle")
	}
	if !f.localDaemon.HasPendingAntigravityCredentialNotification() {
		t.Fatal("retained timeout tick cleared direct pending credential notification")
	}
	probePhase.Store(3)
	refreshRuntimeCh <- "antigravity"
	select {
	case fresh := <-appliedCh:
		if fresh.AccountObservationCached || fresh.Version != "1.5.27" {
			t.Fatalf("direct unchanged fresh reconcile = %+v, want fresh v1.5.27", fresh)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forced reconciliation after direct NotifyAntigravityCredentialsChanged")
	}
	if f.localDaemon.HasPendingAntigravityCredentialNotification() {
		t.Fatal("direct pending credential notification survived unchanged fresh probe")
	}
	if f.tracker.Generation("antigravity") != genAfterDirectNotify {
		t.Fatalf("direct unchanged fresh probe bumped generation to %d, want %d", f.tracker.Generation("antigravity"), genAfterDirectNotify)
	}
	probePhase.Store(4)
	refreshRuntimeCh <- "antigravity"
	select {
	case upgraded := <-appliedCh:
		if upgraded.AccountObservationCached || upgraded.Version != "1.5.28" {
			t.Fatalf("direct pure CLI upgrade = %+v, want fresh v1.5.28", upgraded)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for direct pure CLI version upgrade v1.5.28")
	}
	if f.tracker.Generation("antigravity") != genAfterDirectNotify+1 {
		t.Fatalf("generation after direct pure CLI upgrade = %d, want %d", f.tracker.Generation("antigravity"), genAfterDirectNotify+1)
	}

	cancelMonitor()
	if err := <-monitorDone; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}
