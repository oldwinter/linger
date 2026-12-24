package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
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

func TestRuntimeObservationsOmitsWelcomeGatedIdentityFields(t *testing.T) {
	computer := computerconfig.Config{
		Owners: []computerconfig.Owner{{
			TenantID:     "ten-1",
			OwnerActorID: "act-1",
		}},
	}
	observations := runtimeObservations(computer, []provider.RuntimeDiagnostic{{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  "1.5.26",
		CheckedAt:                time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC),
		AccountEmail:             "account-a@example.com",
		AccountKeyHash:           "local-only-hash-a",
		AccountIdentityKnown:     true,
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}}, 7)
	if len(observations) != 1 {
		t.Fatalf("observations count = %d, want 1", len(observations))
	}
	text := string(observations[0].RuntimeDiagnostics)
	for _, forbidden := range []string{
		"account_email",
		"executable_override",
		"executable_override_source",
		"account-a@example.com",
		"agy-locked",
		"local-only-hash-a",
		"AccountKeyHash",
		"account_key_hash",
		"AccountIdentityKnown",
		"account_identity_known",
	} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("runtimeObservations leaked %q: %s", forbidden, text)
		}
	}
}

func TestProviderInstallationsPropagatesLocalAntigravityIdentityMetadata(t *testing.T) {
	diag := provider.RuntimeDiagnostic{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  "1.5.26",
		ExecutablePath:           "/usr/bin/agy-locked",
		AccountEmail:             "",
		AccountKeyHash:           "hash-email-less-b",
		AccountIdentityKnown:     true,
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}
	discovered := provider.DiscoveryResult{
		Diagnostics:   []provider.RuntimeDiagnostic{diag},
		Installations: map[string]provider.RuntimeDiagnostic{"antigravity": diag},
	}
	providers, _ := providerInstallations(discovered, map[string]string{}, t.TempDir())
	got := providers["antigravity"]
	if got.AccountEmail != "" || !got.AccountIdentityKnown || got.AccountKeyHash != "hash-email-less-b" {
		t.Fatalf("providerInstallations antigravity identity = (%q, known=%v, hash=%q), want empty email + known + hash-email-less-b",
			got.AccountEmail, got.AccountIdentityKnown, got.AccountKeyHash)
	}
	if gotHash := antigravityAccountKeyHashFromDiagnostics(discovered.Diagnostics); gotHash != "hash-email-less-b" {
		t.Fatalf("antigravityAccountKeyHashFromDiagnostics(ready) = %q, want hash-email-less-b", gotHash)
	}
	diag.Status = "authentication_required"
	if gotHash := antigravityAccountKeyHashFromDiagnostics([]provider.RuntimeDiagnostic{diag}); gotHash != "" {
		t.Fatalf("antigravityAccountKeyHashFromDiagnostics(auth_required) = %q, want empty", gotHash)
	}
}

type fakeRuntimeIdentityBackend struct {
	onStart func(context.Context, string, native.RunSpec) (*native.Run, error)
}

func (f fakeRuntimeIdentityBackend) Start(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error) {
	return f.onStart(ctx, prompt, spec)
}

func TestApplyRuntimeDiscoveryAndMonitorPreserveAdoptedBAndInvalidateNewAccountOnceBeforeCatalog(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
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
	jwtHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	hostClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-host-a","email":"account-a@example.com"}`))
	hostToken := `{"access_token":"ya29.host-a","refresh_token":"1//host-a","id_token":"` + jwtHeader + `.` + hostClaims + `.sig","token_type":"Bearer"}`
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostToken), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapperClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-wrapper-b-no-email"}`))
	wrapperToken := `{"access_token":"ya29.wrapper-b","refresh_token":"1//wrapper-b","id_token":"` + jwtHeader + `.` + wrapperClaims + `.sig","token_type":"Bearer"}`
	wrapperIdentity, ok := localworkspace.ParseAntigravityPublicIdentity([]byte(wrapperToken))
	if !ok || wrapperIdentity.AccountKeyHash == "" {
		t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v), want valid hash", wrapperIdentity, ok)
	}

	agyBin := filepath.Join(root, "agy-locked")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyCanonical, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}

	makeDiscovery := func(email, keyHash string) provider.DiscoveryResult {
		diag := provider.RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.26",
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

	initial := makeDiscovery("account-a@example.com", "hash-account-a")
	initialProviders, initialRuntimes := providerInstallations(initial, env, "")
	providerCatalog := lingercontext.NewProviderCatalog(initialProviders)
	computer := computerconfig.Config{
		ComputerID: "comp-1",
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
	defer closeOnce.Do(func() { close(release) })
	stream := &mainTestStream{
		commands: []protocol.Command{{Type: "runner.welcome", ConnectionEpoch: 1}},
		wait:     release,
	}

	tracker := provider.NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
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
					if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperToken), 0o600); err != nil {
						return nil, err
					}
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
	controller := &controlController{daemon: localDaemon, diagnostics: initial.Diagnostics}
	inventory, err := newRuntimeInventory(computer, provider.NewRejectedModels(nil), initialRuntimes, initial.Diagnostics, 1)
	if err != nil {
		t.Fatal(err)
	}
	inventory.start(t.Context(), localDaemon)

	// 1. Live execution resolves stale nonempty hash-account-a from providerCatalog, runs wrapper B, hits 429, adopts B.
	instA, ok, err := providerCatalog.Lookup(t.Context(), "antigravity")
	if err != nil || !ok || instA.AccountKeyHash != "hash-account-a" {
		t.Fatalf("initial catalog lookup = (%+v, ok=%v, err=%v), want hash-account-a", instA, ok, err)
	}
	spec1 := provider.OperationSpec{
		OperationKind:        "run.start",
		Provider:             "antigravity",
		ExecutablePath:       instA.ExecutablePath,
		WorkingDirectory:     root,
		Environment:          env,
		AccountEmail:         instA.AccountEmail,
		AccountKeyHash:       instA.AccountKeyHash,
		AccountIdentityKnown: instA.AccountIdentityKnown,
		Model:                "claude-opus-4-6",
		Prompt:               "op-1",
		TaskID:               "op_1",
		TenantID:             "ten-1",
		OwnerActorID:         "act-1",
		AgentID:              "agt-1",
		ScopeID:              "scope-1",
	}
	exec1, err := executor.Start(t.Context(), spec1, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-1): %v", err)
	}
	res1 := <-exec1.Result
	if res1.FailureCode != "rate_limited" || res1.CooldownBlocked || res1.AccountEmail != "" || !res1.AccountIdentityKnown {
		t.Fatalf("res1 = %+v, want initial 429 with empty authoritative email", res1)
	}
	genAfterAdopt := tracker.Generation("antigravity")
	if genAfterAdopt != 1 {
		t.Fatalf("generation after adopting B = %d, want 1", genAfterAdopt)
	}

	// 2. Run MonitorRuntimeDiagnostics wired like main.go:
	// phase 1 confirms wrapper B (must preserve B cooldown and NOT advance generation),
	// phase 2 switches to genuinely new C (must invalidate B ONCE before catalog replace).
	var phase atomic.Int32
	appliedCh := make(chan string, 4)
	monitorCtx, cancelMonitor := context.WithCancel(t.Context())
	defer cancelMonitor()
	monitorDone := make(chan error, 1)
	go func() {
		monitorDone <- provider.MonitorRuntimeDiagnostics(monitorCtx, provider.RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             provider.DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			QuotaCooldown:         localDaemon.QuotaCooldown(),
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			OnCredentialsChanged: func(runtimeType string) {
				if runtimeType == "antigravity" {
					localDaemon.NotifyAntigravityCredentialsChanged()
				}
			},
			Discover: func(context.Context, provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
				switch phase.Load() {
				case 1:
					return makeDiscovery("", wrapperIdentity.AccountKeyHash), nil
				case 2:
					return makeDiscovery("", "hash-account-c"), nil
				default:
					return initial, nil
				}
			},
			OnChanged: func(next provider.DiscoveryResult) error {
				if applyErr := applyRuntimeDiscovery(monitorCtx, next, env, "", providerCatalog, controller, inventory); applyErr != nil {
					return applyErr
				}
				appliedCh <- antigravityAccountKeyHashFromDiagnostics(next.Diagnostics)
				return nil
			},
		})
	}()

	// Phase 1: Confirm adopted B.
	phase.Store(1)
	select {
	case gotHash := <-appliedCh:
		if gotHash != wrapperIdentity.AccountKeyHash {
			t.Fatalf("phase 1 applied hash = %q, want %q", gotHash, wrapperIdentity.AccountKeyHash)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for monitor confirmation of wrapper B")
	}
	if tracker.Generation("antigravity") != genAfterAdopt {
		t.Fatalf("generation after monitor confirmation of B = %d, want %d (must preserve B cooldown)", tracker.Generation("antigravity"), genAfterAdopt)
	}
	instB, ok, err := providerCatalog.Lookup(t.Context(), "antigravity")
	if err != nil || !ok || instB.AccountKeyHash != wrapperIdentity.AccountKeyHash || instB.AccountEmail != "" || !instB.AccountIdentityKnown {
		t.Fatalf("catalog after B confirmation = (%+v, ok=%v, err=%v)", instB, ok, err)
	}
	// Retry using updated catalog for B still hits B's preserved cooldown.
	specRetryB := spec1
	specRetryB.AccountEmail = instB.AccountEmail
	specRetryB.AccountKeyHash = instB.AccountKeyHash
	specRetryB.AccountIdentityKnown = instB.AccountIdentityKnown
	specRetryB.Prompt, specRetryB.TaskID = "op-2-retry-b", "op_2_retry_b"
	exec2, err := executor.Start(t.Context(), specRetryB, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-2-retry-b): %v", err)
	}
	res2 := <-exec2.Result
	if !res2.CooldownBlocked || res2.AccountEmail != "" || !res2.AccountIdentityKnown {
		t.Fatalf("res2 = %+v, want preserved B cooldown fast-fail", res2)
	}
	if backendCalls.Load() != 1 {
		t.Fatalf("backendCalls = %d, want 1", backendCalls.Load())
	}

	// Phase 2: Switch to genuinely new C -> invalidates ONCE (generation 1 -> 2, NOT 3!).
	phase.Store(2)
	select {
	case gotHash := <-appliedCh:
		if gotHash != "hash-account-c" {
			t.Fatalf("phase 2 applied hash = %q, want hash-account-c", gotHash)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for monitor switch to hash-account-c")
	}
	if tracker.Generation("antigravity") != genAfterAdopt+1 {
		t.Fatalf("generation after monitor switch B -> C = %d, want %d (must invalidate exactly once)", tracker.Generation("antigravity"), genAfterAdopt+1)
	}
	instC, ok, err := providerCatalog.Lookup(t.Context(), "antigravity")
	if err != nil || !ok || instC.AccountKeyHash != "hash-account-c" {
		t.Fatalf("catalog after C switch = (%+v, ok=%v, err=%v), want hash-account-c", instC, ok, err)
	}

	// Verify wire-serialized ProviderInstallation never leaks AccountKeyHash or AccountIdentityKnown.
	rawInstC, err := json.Marshal(instC)
	if err != nil {
		t.Fatalf("json.Marshal(instC): %v", err)
	}
	if strings.Contains(string(rawInstC), "hash-account-c") || strings.Contains(string(rawInstC), "AccountKeyHash") || strings.Contains(string(rawInstC), "AccountIdentityKnown") {
		t.Fatalf("ProviderInstallation leaked local-only identity fields: %s", string(rawInstC))
	}

	cancelMonitor()
	if monitorErr := <-monitorDone; monitorErr != nil && !errors.Is(monitorErr, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", monitorErr)
	}
}

type runtimeIdentityTestViews struct{ root string }

func (v runtimeIdentityTestViews) ValidatedView(context.Context, string, json.RawMessage) (lingercontext.ViewRecord, error) {
	return lingercontext.ViewRecord{WorkspacePath: v.root}, nil
}

func TestResolvedStaleASnapshotBeforeBConfirmationHitsBCooldownAfterConfirmationAndSkippedReplayPreservesB(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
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
	jwtHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	hostClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-host-a","email":"account-a@example.com"}`))
	hostToken := `{"access_token":"ya29.host-a","refresh_token":"1//host-a","id_token":"` + jwtHeader + `.` + hostClaims + `.sig","token_type":"Bearer"}`
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostToken), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapperBClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-wrapper-b-snapshot"}`))
	wrapperBToken := `{"access_token":"ya29.wrapper-b","refresh_token":"1//wrapper-b","id_token":"` + jwtHeader + `.` + wrapperBClaims + `.sig","token_type":"Bearer"}`
	wrapperBIdentity, ok := localworkspace.ParseAntigravityPublicIdentity([]byte(wrapperBToken))
	if !ok || wrapperBIdentity.AccountKeyHash == "" {
		t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v)", wrapperBIdentity, ok)
	}

	agyBin := filepath.Join(root, "agy-locked")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyCanonical, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}

	makeDiscovery := func(version, email, keyHash string, cached bool, codexStatus string) provider.DiscoveryResult {
		agyDiag := provider.RuntimeDiagnostic{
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
			AccountObservationCached: cached,
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
			Models: []provider.RuntimeModel{
				{ID: "claude-opus-4-6", Label: "Claude Opus 4.6"},
				{ID: "gemini-4-neon", Label: "Gemini 4 Neon"},
			},
		}
		diags := []provider.RuntimeDiagnostic{agyDiag}
		if codexStatus != "" {
			diags = append(diags, provider.RuntimeDiagnostic{
				Type:           "codex",
				Status:         codexStatus,
				Protocol:       "app-server",
				Version:        "0.120.0",
				CheckedAt:      now,
				ExecutablePath: agyCanonical,
			})
		}
		return provider.DiscoveryResult{
			Diagnostics:   diags,
			Installations: provider.InstallationsFromDiagnostics(diags),
		}
	}

	initial := makeDiscovery("1.5.26", "account-a@example.com", "hash-account-a", false, "authentication_required")
	initialProviders, initialRuntimes := providerInstallations(initial, env, "")
	providerCatalog := lingercontext.NewProviderCatalog(initialProviders)
	computer := computerconfig.Config{
		ComputerID: "comp-1",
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
	defer close(release)
	stream := &mainTestStream{
		commands: []protocol.Command{{Type: "runner.welcome", ConnectionEpoch: 1}},
		wait:     release,
	}

	tracker := provider.NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
	var succeedNext atomic.Bool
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
					if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperBToken), 0o600); err != nil {
						return nil, err
					}
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if succeedNext.Load() {
						outcome <- native.Outcome{Status: "completed", Output: "ok-after-c"}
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
	controller := &controlController{daemon: localDaemon, diagnostics: initial.Diagnostics}
	inventory, err := newRuntimeInventory(computer, provider.NewRejectedModels(nil), initialRuntimes, initial.Diagnostics, 1)
	if err != nil {
		t.Fatal(err)
	}
	inventory.start(t.Context(), localDaemon)

	resolver := lingercontext.ExecutionResolver{
		ProviderLookup: providerCatalog.Lookup,
		WorkspaceGrants: map[string]lingercontext.WorkspaceGrant{
			"grant-1": {GrantID: "grant-1", TenantID: "ten-1", Path: root},
		},
		Views: runtimeIdentityTestViews{root: root},
		Registrations: map[string]lingercontext.RegistrationBinding{
			"reg-agy": {
				RegistrationID: "reg-agy",
				TenantID:       "ten-1",
				OwnerActorID:   "act-1",
				ProviderType:   "antigravity",
				Status:         registration.StatusOnline,
			},
		},
	}
	resolveSpec := func(t *testing.T, model, prompt string) provider.OperationSpec {
		t.Helper()
		payload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"antigravity","model":"` + model + `"},"input":{"type":"text","text":"` + prompt + `"}}`)
		spec, resolveErr := resolver.Resolve(t.Context(), protocol.Command{
			TenantID:           "ten-1",
			RegistrationID:     "reg-agy",
			AssignmentRevision: 1,
			WorkspaceGrantID:   "grant-1",
			RuntimeType:        "antigravity",
			AgentID:            "agt-1",
			OperationID:        prompt,
			ContextViewRef:     json.RawMessage(`{"receipt_ref":"r1"}`),
		}, payload)
		if resolveErr != nil {
			t.Fatalf("Resolve(%s): %v", prompt, resolveErr)
		}
		spec.ScopeID = "scope-" + prompt
		spec.TaskID = "task-" + prompt
		return spec
	}

	// 1. Live ops adopt B on BOTH primary (3p) and catch-all (all) buckets.
	specAdopt3P := resolveSpec(t, "claude-opus-4-6", "adopt-3p")
	execAdopt3P, err := executor.Start(t.Context(), specAdopt3P, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(adopt-3p): %v", err)
	}
	if res := <-execAdopt3P.Result; res.FailureCode != "rate_limited" || res.CooldownBlocked {
		t.Fatalf("adopt-3p result = %+v, want initial 429", res)
	}
	specAdoptAll := resolveSpec(t, "", "adopt-all")
	execAdoptAll, err := executor.Start(t.Context(), specAdoptAll, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(adopt-all): %v", err)
	}
	if res := <-execAdoptAll.Result; res.FailureCode != "rate_limited" || res.CooldownBlocked {
		t.Fatalf("adopt-all result = %+v, want initial 429", res)
	}
	genAfterAdopt := tracker.Generation("antigravity")
	if genAfterAdopt != 1 {
		t.Fatalf("generation after adopting B = %d, want 1", genAfterAdopt)
	}

	// 2. Capture TWO OperationSpec snapshots from ExecutionResolver BEFORE B confirmation
	// (carrying stale discovery hash-account-a & account-a@example.com).
	preConfirm3P := resolveSpec(t, "claude-opus-4-6", "pre-confirm-3p")
	preConfirmGemini := resolveSpec(t, "gemini-4-neon", "pre-confirm-gemini")
	if preConfirm3P.AccountKeyHash != "hash-account-a" || preConfirmGemini.AccountKeyHash != "hash-account-a" {
		t.Fatalf("pre-confirm snapshots = (%q, %q), want stale hash-account-a", preConfirm3P.AccountKeyHash, preConfirmGemini.AccountKeyHash)
	}

	// 3. A skipped-Antigravity applyRuntimeDiscovery (codex changed, antigravity cached stale A)
	// AND a cached inventory.republish() MUST BOTH preserve adopted B's identity and cooldowns.
	cachedTick := makeDiscovery("1.5.26", "account-a@example.com", "hash-account-a", true, "ready")
	if err := applyRuntimeDiscovery(t.Context(), cachedTick, env, "", providerCatalog, controller, inventory); err != nil {
		t.Fatalf("applyRuntimeDiscovery(cached antigravity): %v", err)
	}
	inventory.republish()
	if tracker.Generation("antigravity") != genAfterAdopt {
		t.Fatalf("generation after cached replay/republish = %d, want %d", tracker.Generation("antigravity"), genAfterAdopt)
	}

	// 4. Discovery now CONFIRMS B (replacing ProviderCatalog with hashB and marking B confirmed).
	freshConfirmB := makeDiscovery("1.5.26", "", wrapperBIdentity.AccountKeyHash, false, "ready")
	if err := applyRuntimeDiscovery(t.Context(), freshConfirmB, env, "", providerCatalog, controller, inventory); err != nil {
		t.Fatalf("applyRuntimeDiscovery(confirm B): %v", err)
	}
	if tracker.Generation("antigravity") != genAfterAdopt {
		t.Fatalf("generation after B confirmation = %d, want %d", tracker.Generation("antigravity"), genAfterAdopt)
	}

	// 5. Execute BOTH pre-confirmation stale-A snapshots right AFTER B confirmation:
	// the retained hash-account-a -> hashB alias MUST hit B's cooldown in BOTH buckets
	// without leaking account-a@example.com or launching subprocesses!
	for label, snap := range map[string]provider.OperationSpec{
		"3p":     preConfirm3P,
		"gemini": preConfirmGemini,
	} {
		execSnap, startErr := executor.Start(t.Context(), snap, func(context.Context, protocol.Event) error { return nil })
		if startErr != nil {
			t.Fatalf("Start(pre-confirm %s): %v", label, startErr)
		}
		resSnap := <-execSnap.Result
		if !resSnap.CooldownBlocked || resSnap.FailureCode != "rate_limited" {
			t.Fatalf("pre-confirm %s after B confirmation = %+v, want CooldownBlocked fast-fail", label, resSnap)
		}
		if resSnap.AccountEmail != "" || !resSnap.AccountIdentityKnown {
			t.Fatalf("pre-confirm %s identity = (%q, known=%v), want empty authoritative email", label, resSnap.AccountEmail, resSnap.AccountIdentityKnown)
		}
	}
	if backendCalls.Load() != 2 {
		t.Fatalf("backendCalls = %d, want 2 (pre-confirm stale-A snapshots must fast-fail)", backendCalls.Load())
	}

	// 6. Switch B -> C simultaneously with CLI version change 1.5.26 -> 1.5.27:
	// must invalidate strictly once AND clear the retained hash-account-a -> hashB alias.
	localDaemon.NotifyAntigravityCredentialsChanged()
	freshSwitchC := makeDiscovery("1.5.27", "c@example.com", "hash-account-c", false, "ready")
	if err := applyRuntimeDiscovery(t.Context(), freshSwitchC, env, "", providerCatalog, controller, inventory); err != nil {
		t.Fatalf("applyRuntimeDiscovery(switch C v1.5.27): %v", err)
	}
	if tracker.Generation("antigravity") != genAfterAdopt+1 {
		t.Fatalf("generation after simultaneous B->C + version bump = %d, want %d (single invalidation)", tracker.Generation("antigravity"), genAfterAdopt+1)
	}
	succeedNext.Store(true)
	execAfterC, err := executor.Start(t.Context(), preConfirm3P, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(after C switch): %v", err)
	}
	resAfterC := <-execAfterC.Result
	if resAfterC.CooldownBlocked || resAfterC.Status != "completed" {
		t.Fatalf("after C switch, stale-A alias must be cleared: got %+v", resAfterC)
	}
}

func TestApplyRuntimeDiscoveryPreservesIdentityAndRejectionsOnInconclusiveProbe(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	agyBin := filepath.Join(binDir, "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyCanonical, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		agyCanonical = agyBin
	}
	env := map[string]string{"HOME": root}
	now := time.Date(2026, 12, 16, 15, 0, 0, 0, time.UTC)

	initialDiag := provider.RuntimeDiagnostic{
		Type:                   "antigravity",
		Status:                 "ready",
		Protocol:               "acp",
		Version:                "1.5.26",
		CheckedAt:              now,
		ExecutablePath:         agyCanonical,
		EntryPath:              agyBin,
		AccountEmail:           "confirmed-a@example.com",
		AccountKeyHash:         "hash-confirmed-a",
		AccountIdentityKnown:   true,
		AntigravityLoginSource: localworkspace.AntigravityStorageKeychain,
		Models: []provider.RuntimeModel{
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen"},
			{ID: "gemini-4-neon", Label: "Gemini 4 Neon"},
		},
	}
	initial := provider.DiscoveryResult{
		Diagnostics:   []provider.RuntimeDiagnostic{initialDiag},
		Installations: provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{initialDiag}),
	}
	initialProviders, initialRuntimes := providerInstallations(initial, env, "")
	providerCatalog := lingercontext.NewProviderCatalog(initialProviders)
	computer := computerconfig.Config{
		ComputerID: "comp-1",
		Owners:     []computerconfig.Owner{{TenantID: "ten-1", OwnerActorID: "act-1"}},
	}
	rejected := provider.NewRejectedModels(nil)
	rejected.SetCheckedFingerprint("antigravity", func() (string, bool) { return "fp-a", false })
	rejected.Reject("antigravity", "gemini-4-neon")

	inventory, err := newRuntimeInventory(computer, rejected, initialRuntimes, initial.Diagnostics, 1)
	if err != nil {
		t.Fatal(err)
	}

	identity, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	defer close(release)
	stream := &mainTestStream{
		commands: []protocol.Command{{Type: "runner.welcome", ConnectionEpoch: 1}},
		wait:     release,
	}
	initialDiagJSON, err := provider.DiagnosticsJSON(provider.GatewayDiagnostics(initial.Diagnostics))
	if err != nil {
		t.Fatal(err)
	}
	tracker := provider.NewQuotaCooldownTracker(func() time.Time { return now })
	tracker.Record("antigravity:auth:aaa:acct:bbb:bucket:gemini", provider.QuotaLimitEvent{
		Runtime:      "antigravity",
		ModelBucket:  provider.AntigravityQuotaBucketGemini,
		AccountEmail: "confirmed-a@example.com",
		ResetsAt:     now.Add(time.Hour),
	})
	localDaemon, err := daemon.New(daemon.Options{
		ComputerID:                computer.ComputerID,
		ControlPlane:              mainTestControlPlane{stream: stream},
		IdentityStore:             mainTestIdentityStore{value: identity},
		OperationResolver:         mainTestResolver{},
		Ledger:                    daemon.NewMemoryLedger(),
		Registrations:             registration.NewMemoryStore(),
		Assignments:               assignment.NewMemoryStore(),
		Executor:                  provider.Executor{QuotaCooldown: tracker},
		Runtimes:                  initialRuntimes,
		RuntimeDiagnostics:        initialDiagJSON,
		AntigravityAccountKeyHash: "hash-confirmed-a",
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- localDaemon.Run(ctx) }()
	inventory.start(ctx, localDaemon)
	defer func() {
		cancel()
		localDaemon.Drain()
		<-runDone
	}()

	// Direct discover() refresh (like onModelSourceApplied / runtimeSetup) returns
	// ready with empty email/hash + AccountIdentityInconclusive=true.
	inconclusiveDiag := provider.RuntimeDiagnostic{
		Type:                        "antigravity",
		Status:                      "ready",
		Protocol:                    "acp",
		Version:                     "1.5.26",
		CheckedAt:                   now.Add(10 * time.Second),
		ExecutablePath:              agyCanonical,
		EntryPath:                   agyBin,
		AccountEmail:                "",
		AccountKeyHash:              "",
		AccountIdentityKnown:        false,
		AccountIdentityInconclusive: true,
		Models: []provider.RuntimeModel{
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen"},
			{ID: "gemini-4-neon", Label: "Gemini 4 Neon"},
		},
	}
	inconclusiveRes := provider.DiscoveryResult{
		Diagnostics:   []provider.RuntimeDiagnostic{inconclusiveDiag},
		Installations: provider.InstallationsFromDiagnostics([]provider.RuntimeDiagnostic{inconclusiveDiag}),
	}

	// 1. reconcileDiscovery MUST NOT clear RejectedModels on an inconclusive observation.
	if inventory.reconcileDiscovery(now.Add(10*time.Second), inconclusiveRes.Diagnostics) {
		t.Fatal("reconcileDiscovery cleared rejected model on inconclusive observation")
	}
	filtered := rejected.Filter(inconclusiveRes.Diagnostics)
	if len(filtered[0].Models) != 1 || filtered[0].Models[0].ID != "gemini-4-hydrogen" {
		t.Fatalf("rejected model gemini-4-neon was cleared on inconclusive probe: %+v", filtered[0].Models)
	}

	// 2. applyRuntimeDiscovery MUST preserve confirmed identity in ProviderCatalog
	// and MUST NOT wipe Daemon's identity or active cooldown.
	if err := applyRuntimeDiscovery(ctx, inconclusiveRes, env, "", providerCatalog, nil, inventory); err != nil {
		t.Fatalf("applyRuntimeDiscovery(inconclusive): %v", err)
	}
	if _, active := tracker.Active("antigravity:auth:aaa:acct:bbb:bucket:gemini"); !active {
		t.Fatal("applyRuntimeDiscovery wiped active cooldown on inconclusive probe")
	}
	inst, ok, lookupErr := providerCatalog.Lookup(ctx, "antigravity")
	if lookupErr != nil || !ok || inst.AccountEmail != "confirmed-a@example.com" || inst.AccountKeyHash != "hash-confirmed-a" {
		t.Fatalf("ProviderCatalog identity lost on inconclusive probe: %+v (ok=%v err=%v)", inst, ok, lookupErr)
	}
	if inst.AntigravityLoginSource != localworkspace.AntigravityStorageKeychain {
		t.Error("direct refresh changed the confirmed login's quota scope")
	}
}

func TestAntigravityInconclusiveRefreshWithoutPublicAccount(t *testing.T) {
	for _, source := range []localworkspace.AntigravityCredentialStorageMode{localworkspace.AntigravityStorageKeychain, localworkspace.AntigravityStorageAPIKey} {
		prev := provider.RuntimeDiagnostic{Type: "antigravity", Status: "ready", ExecutablePath: "agy",
			AntigravityLoginSource: source, AntigravityFileRetry: source == localworkspace.AntigravityStorageAPIKey}
		inv := runtimeInventory{diagnostics: []provider.RuntimeDiagnostic{prev}}
		next := provider.RuntimeDiagnostic{Type: prev.Type, Status: prev.Status, ExecutablePath: prev.ExecutablePath, AccountIdentityInconclusive: true}
		got := inv.preserveInconclusiveIdentities(provider.DiscoveryResult{Diagnostics: []provider.RuntimeDiagnostic{next}}).Diagnostics[0]
		if !got.AccountObservationCached || got.AntigravityLoginSource != source || got.AntigravityFileRetry != prev.AntigravityFileRetry {
			t.Errorf("lost %s routing when no account label was available", source)
		}
	}
}

func TestAntigravityStoreChangeDoesNotRetainOtherAccount(t *testing.T) {
	prev := provider.RuntimeDiagnostic{Type: "antigravity", Status: "ready", ExecutablePath: "agy", AntigravityLoginSource: localworkspace.AntigravityStorageFileStore, AccountEmail: "file@example.com", AccountKeyHash: "file", AccountIdentityKnown: true}
	inv := runtimeInventory{diagnostics: []provider.RuntimeDiagnostic{prev}}
	next := provider.RuntimeDiagnostic{Type: prev.Type, Status: prev.Status, ExecutablePath: prev.ExecutablePath, AntigravityLoginSource: localworkspace.AntigravityStorageKeychain, AccountIdentityInconclusive: true}
	got := inv.preserveInconclusiveIdentities(provider.DiscoveryResult{Diagnostics: []provider.RuntimeDiagnostic{next}}).Diagnostics[0]
	if got.AntigravityLoginSource != next.AntigravityLoginSource || got.AccountEmail != "" || got.AccountKeyHash != "" || got.AccountIdentityKnown {
		t.Fatal("a confirmed store inherited another store's account")
	}
}
