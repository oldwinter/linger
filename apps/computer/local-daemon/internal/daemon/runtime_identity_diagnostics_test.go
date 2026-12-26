package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestFilterGatewayDiagnosticsGatesRuntimeIdentityDiagnostics(t *testing.T) {
	diagnostics := []provider.RuntimeDiagnostic{
		{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.16",
			CheckedAt:                time.Date(2026, 12, 15, 4, 9, 15, 0, time.UTC),
			AccountEmail:             "oldwinter9@gmail.com",
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
			Health: &provider.RuntimeHealth{
				Overall: provider.HealthStateHealthy,
				Trigger: provider.HealthTriggerStartup,
			},
		},
	}
	rawInput, err := provider.DiagnosticsJSON(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	gates := diagnosticGates{dynamicEfforts: true, availableVersion: true, byokConcurrency: true, dshRuntime: true}
	rawBeforeWelcome, changed := filterGatewayDiagnosticsJSON(rawInput, gates)
	if !changed {
		t.Fatal("expected filterGatewayDiagnosticsJSON to report changed=true when runtimeIdentityDiagnostics is false")
	}
	beforeText := string(rawBeforeWelcome)
	for _, forbidden := range []string{"account_email", "executable_override", "executable_override_source", "oldwinter9@gmail.com", "agy-locked"} {
		if strings.Contains(beforeText, forbidden) {
			t.Fatalf("diagnostics before welcome leaked %q: %s", forbidden, beforeText)
		}
	}
	if strings.Contains(beforeText, `"health"`) {
		t.Fatalf("diagnostics before welcome leaked runtime health: %s", beforeText)
	}

	gates.runtimeIdentity, gates.runtimeHealth = true, true
	rawAfterWelcome, changedAfter := filterGatewayDiagnosticsJSON(rawInput, gates)
	if changedAfter {
		t.Fatal("expected filterGatewayDiagnosticsJSON to leave diagnostics unchanged when all features are enabled")
	}
	afterText := string(rawAfterWelcome)
	for _, want := range []string{
		`"account_email":"oldwinter9@gmail.com"`,
		`"executable_override":"~/.lingerx/tools/agy-locked"`,
		`"executable_override_source":"env"`,
	} {
		if !strings.Contains(afterText, want) {
			t.Fatalf("diagnostics after welcome missing %q: %s", want, afterText)
		}
	}
	if !strings.Contains(afterText, `"health"`) {
		t.Fatalf("diagnostics after welcome missing runtime health: %s", afterText)
	}
}

func TestAntigravityInventoryChangedDetectsAccountSwitch(t *testing.T) {
	previous, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		AccountEmail: "oldwinter102@gmail.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	switched, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		AccountEmail: "oldwinter9@gmail.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !antigravityInventoryChanged(previous, switched) {
		t.Fatal("expected account email switch to trigger inventory change republish")
	}
	if antigravityInventoryChanged(switched, switched) {
		t.Fatal("identical diagnostics must not trigger spurious inventory change")
	}
	emailLess, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		Version:      "1.5.26",
		AccountEmail: "",
	}})
	if err != nil {
		t.Fatal(err)
	}
	namedV26, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		Version:      "1.5.26",
		AccountEmail: "oldwinter102@gmail.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !antigravityInventoryChanged(namedV26, emailLess) {
		t.Fatal("expected ready switch from named account A to email-less account B to be detected")
	}
	if !antigravityInventoryChanged(emailLess, namedV26) {
		t.Fatal("expected ready switch from email-less account B to named account A to be detected")
	}
	if !antigravityInventoryChangedWithAccountHash(emailLess, emailLess, "hash-b1", "hash-b2") {
		t.Fatal("expected ready switch between two distinct email-less accounts to be detected by local AccountKeyHash")
	}
	if antigravityInventoryChangedWithAccountHash(emailLess, emailLess, "hash-b1", "hash-b1") {
		t.Fatal("identical email-less AccountKeyHash must not trigger spurious inventory change")
	}
}

func TestDaemonUpdateRuntimeInventoryWrapperSwitchToEmailLessAccountInvalidatesCooldownAndBumpsGeneration(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	tracker := provider.NewQuotaCooldownTracker(func() time.Time { return now })
	stream := &fakeStream{}
	initialDiag, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		Protocol:     "acp",
		Version:      "1.5.26",
		CheckedAt:    now,
		AccountEmail: "account-a@example.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	d, err := newTestDaemon(t, Options{
		ComputerID:                "computer-1",
		ControlPlane:              fakeControlPlane{stream: stream},
		IdentityStore:             fakeStore{},
		OperationResolver:         fakeOperationResolver{},
		Runtimes:                  []string{"antigravity"},
		RuntimeDiagnostics:        initialDiag,
		AntigravityAccountKeyHash: "hash-wrapper-a",
		Executor: provider.Executor{
			QuotaCooldown: tracker,
			Now:           func() time.Time { return now },
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	genBefore := tracker.Generation("antigravity")
	tracker.Record("antigravity:auth:host:acct:a:bucket:3p", provider.QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucket3P, AccountEmail: "account-a@example.com",
		ResetsAt: now.Add(2 * time.Hour), ParsedResetTime: true,
	})
	tracker.Record("antigravity:auth:host:acct:a:bucket:all", provider.QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucketAll, AccountEmail: "account-a@example.com",
		ResetsAt: now.Add(2 * time.Hour), ParsedResetTime: true,
	})

	// Wrapper switches A -> email-less B with identical status=ready and version=1.5.26.
	emailLessDiag, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:           "antigravity",
		Status:         "ready",
		Protocol:       "acp",
		Version:        "1.5.26",
		CheckedAt:      now,
		AccountEmail:   "",
		AccountKeyHash: "hash-wrapper-b",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(emailLessDiag), "hash-wrapper-b") || strings.Contains(string(emailLessDiag), "account_key_hash") {
		t.Fatalf("wire diagnostics leaked local AccountKeyHash: %s", string(emailLessDiag))
	}
	if err := d.UpdateRuntimeInventoryWithAntigravityIdentity(context.Background(), []string{"antigravity"}, emailLessDiag, nil, "hash-wrapper-b"); err != nil {
		t.Fatalf("UpdateRuntimeInventoryWithAntigravityIdentity: %v", err)
	}

	genAfterB := tracker.Generation("antigravity")
	if genAfterB <= genBefore {
		t.Fatalf("antigravity cooldown generation = %d, want > %d after A -> email-less B switch", genAfterB, genBefore)
	}
	if _, active := tracker.Active("antigravity:auth:host:acct:a:bucket:3p"); active {
		t.Fatal("account A 3p cooldown survived switch to email-less B")
	}
	if _, active := tracker.Active("antigravity:auth:host:acct:a:bucket:all"); active {
		t.Fatal("account A all-bucket cooldown survived switch to email-less B")
	}
	// Stale generation-0 write from account A must be rejected.
	if _, _, applied := tracker.RecordIfGeneration("antigravity:auth:host:acct:b:bucket:3p", provider.QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucket3P, ResetsAt: now.Add(2 * time.Hour),
	}, "antigravity", genBefore); applied {
		t.Fatal("stale gen0 RecordIfGeneration was applied after wrapper switch to email-less B")
	}

	// Switch email-less B -> email-less C with identical wire diagnostics via SyncAntigravityAccountKeyHash.
	tracker.Record("antigravity:auth:host:acct:b:bucket:3p", provider.QuotaLimitEvent{
		Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucket3P, AccountIdentityKnown: true,
		ResetsAt: now.Add(2 * time.Hour), ParsedResetTime: true,
	})
	d.SyncAntigravityAccountKeyHash("hash-wrapper-c")
	if tracker.Generation("antigravity") <= genAfterB {
		t.Fatalf("antigravity cooldown generation did not advance on email-less B -> email-less C switch")
	}
	if _, active := tracker.Active("antigravity:auth:host:acct:b:bucket:3p"); active {
		t.Fatal("email-less B cooldown survived switch to email-less C")
	}
}

func TestDaemonDiscoveryConfirmationPreservesAdoptedWrapperCooldownAndInvalidatesNewAccountOnce(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	root := t.TempDir()
	home := filepath.Join(root, "home")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
	}
	hostDir := ws.AntigravityUserAppDataDir(env)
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
	wrapperIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperToken))
	if !ok || wrapperIdentity.AccountKeyHash == "" {
		t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v), want valid hash", wrapperIdentity, ok)
	}

	tracker := provider.NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
	initialDiag, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		Protocol:     "acp",
		Version:      "1.5.26",
		CheckedAt:    now,
		AccountEmail: "account-a@example.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:                "computer-1",
		ControlPlane:              fakeControlPlane{stream: stream},
		IdentityStore:             fakeStore{},
		OperationResolver:         fakeOperationResolver{},
		Runtimes:                  []string{"antigravity"},
		RuntimeDiagnostics:        initialDiag,
		AntigravityAccountKeyHash: "hash-account-a",
		Executor: provider.Executor{
			RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
			QuotaCooldown:   tracker,
			Now:             clock,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return &fakeExecutorRuntime{
					onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
						backendCalls.Add(1)
						appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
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
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Live op with stale nonempty discovery hashA runs wrapper email-less B, hits 429, and adopts B.
	staleSpec := provider.OperationSpec{
		OperationKind:        "run.start",
		Provider:             "antigravity",
		ExecutablePath:       "/usr/bin/agy-locked",
		WorkingDirectory:     root,
		Environment:          env,
		AccountEmail:         "account-a@example.com",
		AccountKeyHash:       "hash-account-a",
		AccountIdentityKnown: true,
		Model:                "claude-opus-4-6",
		Prompt:               "op-1",
		TaskID:               "op_1",
		TenantID:             "ten-1",
		OwnerActorID:         "act-1",
		AgentID:              "agt-1",
		ScopeID:              "scope-1",
	}
	exec1, err := d.executor.Start(context.Background(), staleSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-1): %v", err)
	}
	res1 := <-exec1.Result
	if res1.FailureCode != "rate_limited" || res1.CooldownBlocked || res1.AccountEmail != "" || !res1.AccountIdentityKnown {
		t.Fatalf("res1 = %+v, want initial 429 with empty authoritative email", res1)
	}
	genAfterAdoptB := tracker.Generation("antigravity")
	if genAfterAdoptB != 1 {
		t.Fatalf("generation after adopting B = %d, want 1", genAfterAdoptB)
	}

	// 2. Immediate retry with stale discovery hashA fast-fails against B's cooldown.
	staleSpec.Prompt, staleSpec.TaskID = "op-2-stale", "op_2_stale"
	exec2, err := d.executor.Start(context.Background(), staleSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-2-stale): %v", err)
	}
	res2 := <-exec2.Result
	if !res2.CooldownBlocked || res2.AccountEmail != "" || !res2.AccountIdentityKnown {
		t.Fatalf("res2 = %+v, want cooldown fast-fail with empty authoritative email", res2)
	}

	// 3. Discovery refreshes and CONFIRMS email-less B: must preserve B's active cooldown and generation.
	diagB := []provider.RuntimeDiagnostic{{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		CheckedAt:            now,
		AccountEmail:         "",
		AccountKeyHash:       wrapperIdentity.AccountKeyHash,
		AccountIdentityKnown: true,
	}}
	diagBJSON, err := provider.DiagnosticsJSON(diagB)
	if err != nil {
		t.Fatal(err)
	}
	d.ReconcileAntigravityDiscoveryBeforeCatalog(diagB)
	d.ConfirmAntigravityObservedAccount(wrapperIdentity.AccountKeyHash)
	if err := d.UpdateRuntimeInventoryWithAntigravityIdentity(context.Background(), []string{"antigravity"}, diagBJSON, nil, wrapperIdentity.AccountKeyHash); err != nil {
		t.Fatalf("UpdateRuntimeInventoryWithAntigravityIdentity(B): %v", err)
	}
	if tracker.Generation("antigravity") != genAfterAdoptB {
		t.Fatalf("generation after confirming B = %d, want %d (must not invalidate)", tracker.Generation("antigravity"), genAfterAdoptB)
	}

	// Retry using refreshed discovery hashB still hits B's preserved cooldown!
	refreshedSpecB := staleSpec
	refreshedSpecB.AccountEmail = ""
	refreshedSpecB.AccountKeyHash = wrapperIdentity.AccountKeyHash
	refreshedSpecB.AccountIdentityKnown = true
	refreshedSpecB.Prompt, refreshedSpecB.TaskID = "op-3-refreshed-b", "op_3_refreshed_b"
	exec3, err := d.executor.Start(context.Background(), refreshedSpecB, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-3-refreshed-b): %v", err)
	}
	res3 := <-exec3.Result
	if !res3.CooldownBlocked || res3.AccountEmail != "" || !res3.AccountIdentityKnown {
		t.Fatalf("res3 = %+v, want preserved B cooldown fast-fail", res3)
	}
	if backendCalls.Load() != 1 {
		t.Fatalf("backendCalls = %d, want 1", backendCalls.Load())
	}

	// 4. Monitor switch to genuinely new email-less C (NotifyAntigravityCredentialsChanged +
	// ReconcileAntigravityDiscoveryBeforeCatalog + SyncAntigravityAccountKeyHash) must invalidate ONCE.
	diagC := []provider.RuntimeDiagnostic{{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		CheckedAt:            now,
		AccountEmail:         "",
		AccountKeyHash:       "hash-account-c",
		AccountIdentityKnown: true,
	}}
	d.NotifyAntigravityCredentialsChanged()
	d.ReconcileAntigravityDiscoveryBeforeCatalog(diagC)
	d.ConfirmAntigravityObservedAccount("hash-account-c")
	d.SyncAntigravityAccountKeyHash("hash-account-c")
	genAfterC := tracker.Generation("antigravity")
	if genAfterC != genAfterAdoptB+1 {
		t.Fatalf("generation after switch B -> C = %d, want %d (single invalidation only)", genAfterC, genAfterAdoptB+1)
	}

	// 5. Direct discovery switch C -> D without prior NotifyAntigravityCredentialsChanged also invalidates ONCE.
	diagD := []provider.RuntimeDiagnostic{{
		Type:                 "antigravity",
		Status:               "ready",
		Protocol:             "acp",
		Version:              "1.5.26",
		CheckedAt:            now,
		AccountEmail:         "account-d@example.com",
		AccountKeyHash:       "hash-account-d",
		AccountIdentityKnown: true,
	}}
	diagDJSON, err := provider.DiagnosticsJSON(diagD)
	if err != nil {
		t.Fatal(err)
	}
	d.ReconcileAntigravityDiscoveryBeforeCatalog(diagD)
	d.ConfirmAntigravityObservedAccount("hash-account-d")
	if err := d.UpdateRuntimeInventoryWithAntigravityIdentity(context.Background(), []string{"antigravity"}, diagDJSON, nil, "hash-account-d"); err != nil {
		t.Fatalf("UpdateRuntimeInventoryWithAntigravityIdentity(D): %v", err)
	}
	if tracker.Generation("antigravity") != genAfterC+1 {
		t.Fatalf("generation after direct switch C -> D = %d, want %d (single invalidation only)", tracker.Generation("antigravity"), genAfterC+1)
	}
}

func TestDaemonSimultaneousAccountSwitchAndVersionChangeInvalidatesCooldownOnce(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	makeDiag := func(version, email, keyHash string, cached bool) []provider.RuntimeDiagnostic {
		return []provider.RuntimeDiagnostic{{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  version,
			CheckedAt:                now,
			AccountEmail:             email,
			AccountKeyHash:           keyHash,
			AccountIdentityKnown:     true,
			AccountObservationCached: cached,
		}}
	}

	t.Run("B to C switch with simultaneous CLI version change clears cooldown strictly once", func(t *testing.T) {
		tracker := provider.NewQuotaCooldownTracker(clock)
		initialDiag := makeDiag("1.5.26", "", "hash-account-b", false)
		initialDiagJSON, err := provider.DiagnosticsJSON(initialDiag)
		if err != nil {
			t.Fatal(err)
		}
		d, err := newTestDaemon(t, Options{
			ComputerID:                "computer-1",
			ControlPlane:              fakeControlPlane{stream: &fakeStream{}},
			IdentityStore:             fakeStore{},
			OperationResolver:         fakeOperationResolver{},
			Runtimes:                  []string{"antigravity"},
			RuntimeDiagnostics:        initialDiagJSON,
			AntigravityAccountKeyHash: "hash-account-b",
			Executor: provider.Executor{
				QuotaCooldown: tracker,
				Now:           clock,
			},
		})
		if err != nil {
			t.Fatal(err)
		}

		// Seed active cooldown on B before the switch.
		tracker.Record("antigravity:auth:host:acct:b:bucket:3p", provider.QuotaLimitEvent{
			Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucket3P, AccountIdentityKnown: true,
			ResetsAt: now.Add(2 * time.Hour), ParsedResetTime: true,
		})
		genBefore := tracker.Generation("antigravity")

		// 1. Monitor notifies external account switch B -> C (invalidates B once, genBefore -> genBefore+1).
		d.NotifyAntigravityCredentialsChanged()
		genAfterNotify := tracker.Generation("antigravity")
		if genAfterNotify != genBefore+1 {
			t.Fatalf("generation after NotifyAntigravityCredentialsChanged = %d, want %d", genAfterNotify, genBefore+1)
		}
		if _, active := tracker.Active("antigravity:auth:host:acct:b:bucket:3p"); active {
			t.Fatal("B cooldown survived NotifyAntigravityCredentialsChanged")
		}

		// Record a fresh cooldown on C immediately after the switch notification.
		const scopeC = "antigravity:auth:host:acct:c:bucket:3p"
		tracker.Record(scopeC, provider.QuotaLimitEvent{
			Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucket3P, AccountEmail: "c@example.com",
			AccountIdentityKnown: true, ResetsAt: now.Add(2 * time.Hour), ParsedResetTime: true,
		})

		// A cached stale replay (e.g., background republish or skipped tick) must neither
		// clear C's cooldown nor consume the pending credential deduplication token.
		cachedB := makeDiag("1.5.26", "", "hash-account-b", true)
		cachedBJSON, err := provider.DiagnosticsJSON(cachedB)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(cachedB)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, cachedBJSON, nil, "hash-account-b", false); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(cached): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterNotify {
			t.Fatalf("cached replay bumped generation to %d, want %d", tracker.Generation("antigravity"), genAfterNotify)
		}

		// 2. Immediately following discovery commit carries BOTH account C AND CLI version 1.5.27.
		diagC := makeDiag("1.5.27", "c@example.com", "hash-account-c", false)
		diagCJSON, err := provider.DiagnosticsJSON(diagC)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagC)
		d.ConfirmAntigravityObservedAccount("hash-account-c")
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, diagCJSON, nil, "hash-account-c", true); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(C v1.5.27): %v", err)
		}

		if tracker.Generation("antigravity") != genAfterNotify {
			t.Fatalf("generation after simultaneous B->C + version change = %d, want %d (must invalidate strictly once)", tracker.Generation("antigravity"), genAfterNotify)
		}
		if cd, active := tracker.Active(scopeC); !active || cd.AccountEmail != "c@example.com" {
			t.Fatalf("fresh C cooldown after simultaneous B->C + version change = (%+v, active=%v), want preserved", cd, active)
		}

		// 3. Subsequent pure CLI version upgrade (C -> C, 1.5.27 -> 1.5.28) without
		// prior NotifyAntigravityCredentialsChanged must still invalidate once.
		diagCV28 := makeDiag("1.5.28", "c@example.com", "hash-account-c", false)
		diagCV28JSON, err := provider.DiagnosticsJSON(diagCV28)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagCV28)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, diagCV28JSON, nil, "hash-account-c", true); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(C v1.5.28): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterNotify+1 {
			t.Fatalf("generation after pure CLI version upgrade = %d, want %d", tracker.Generation("antigravity"), genAfterNotify+1)
		}
		if _, active := tracker.Active(scopeC); active {
			t.Fatal("cooldown survived pure CLI version upgrade")
		}
	})

	t.Run("cached stale A replay never clears adopted B cooldown", func(t *testing.T) {
		root := t.TempDir()
		home := filepath.Join(root, "home")
		env := map[string]string{
			"HOME":            home,
			"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
			"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
		}
		hostDir := ws.AntigravityUserAppDataDir(env)
		if err := os.MkdirAll(hostDir, 0o700); err != nil {
			t.Fatal(err)
		}
		jwtHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
		hostClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-host-a","email":"account-a@example.com"}`))
		hostToken := `{"access_token":"ya29.host-a","refresh_token":"1//host-a","id_token":"` + jwtHeader + `.` + hostClaims + `.sig","token_type":"Bearer"}`
		if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostToken), 0o600); err != nil {
			t.Fatal(err)
		}
		wrapperClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-wrapper-b-cached"}`))
		wrapperToken := `{"access_token":"ya29.wrapper-b","refresh_token":"1//wrapper-b","id_token":"` + jwtHeader + `.` + wrapperClaims + `.sig","token_type":"Bearer"}`
		wrapperIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperToken))
		if !ok || wrapperIdentity.AccountKeyHash == "" {
			t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v)", wrapperIdentity, ok)
		}

		tracker := provider.NewQuotaCooldownTracker(clock)
		initialDiag := makeDiag("1.5.26", "account-a@example.com", "hash-account-a", false)
		initialDiagJSON, err := provider.DiagnosticsJSON(initialDiag)
		if err != nil {
			t.Fatal(err)
		}
		d, err := newTestDaemon(t, Options{
			ComputerID:                "computer-1",
			ControlPlane:              fakeControlPlane{stream: &fakeStream{}},
			IdentityStore:             fakeStore{},
			OperationResolver:         fakeOperationResolver{},
			Runtimes:                  []string{"antigravity"},
			RuntimeDiagnostics:        initialDiagJSON,
			AntigravityAccountKeyHash: "hash-account-a",
			Executor: provider.Executor{
				RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
				QuotaCooldown:   tracker,
				Now:             clock,
				AntigravityCredentialFingerprint: func(map[string]string) string {
					return "unchanged-host-fp"
				},
				NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
					return &fakeExecutorRuntime{
						onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
							appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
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
			},
		})
		if err != nil {
			t.Fatal(err)
		}

		// Adopt B via live 429 execution.
		spec := provider.OperationSpec{
			OperationKind:        "run.start",
			Provider:             "antigravity",
			ExecutablePath:       "/usr/bin/agy-locked",
			WorkingDirectory:     root,
			Environment:          env,
			AccountEmail:         "account-a@example.com",
			AccountKeyHash:       "hash-account-a",
			AccountIdentityKnown: true,
			Model:                "claude-opus-4-6",
			Prompt:               "op-1",
			TaskID:               "op_1",
			TenantID:             "ten-1",
			OwnerActorID:         "act-1",
			AgentID:              "agt-1",
			ScopeID:              "scope-1",
		}
		exec1, err := d.executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-1): %v", err)
		}
		res1 := <-exec1.Result
		if res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
			t.Fatalf("res1 = %+v, want initial 429", res1)
		}
		genAfterAdopt := tracker.Generation("antigravity")

		// Replaying cached stale A must be a strict no-op for B's adopted identity & cooldown.
		cachedA := makeDiag("1.5.26", "account-a@example.com", "hash-account-a", true)
		d.ReconcileAntigravityDiscoveryBeforeCatalog(cachedA)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, initialDiagJSON, nil, "hash-account-a", false); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(cached A): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterAdopt {
			t.Fatalf("cached stale A bumped generation to %d, want %d", tracker.Generation("antigravity"), genAfterAdopt)
		}
		if !tracker.MatchesObservedAccount("antigravity", wrapperIdentity.AccountKeyHash) {
			t.Fatal("cached stale A cleared adopted wrapper B identity")
		}

		// A fresh observation reverting to A MUST invalidate B cleanly.
		freshA := makeDiag("1.5.26", "account-a@example.com", "hash-account-a", false)
		d.ReconcileAntigravityDiscoveryBeforeCatalog(freshA)
		if tracker.Generation("antigravity") != genAfterAdopt+1 {
			t.Fatalf("fresh revert to A generation = %d, want %d", tracker.Generation("antigravity"), genAfterAdopt+1)
		}

		// Simultaneous switch A -> B with CLI version bump 1.5.26 -> 1.5.27 where a live op
		// already adopted B between NotifyAntigravityCredentialsChanged and discovery commit
		// must also preserve B's fresh cooldown without double-invalidating on version change.
		d.NotifyAntigravityCredentialsChanged()
		genAfterSwitchNotify := tracker.Generation("antigravity")
		specAdoptB := spec
		specAdoptB.Prompt, specAdoptB.TaskID, specAdoptB.ScopeID = "op-adopt-b-during-version-switch", "op_adopt_b_ver", "scope-adopt-b-ver"
		execAdoptB, err := d.executor.Start(context.Background(), specAdoptB, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-adopt-b-during-version-switch): %v", err)
		}
		resAdoptB := <-execAdoptB.Result
		if resAdoptB.FailureCode != "rate_limited" || resAdoptB.CooldownBlocked {
			t.Fatalf("resAdoptB = %+v, want initial 429 adopting B", resAdoptB)
		}
		genAfterLiveAdoptB := tracker.Generation("antigravity")
		if genAfterLiveAdoptB != genAfterSwitchNotify+1 {
			t.Fatalf("generation after live adoption of B = %d, want %d", genAfterLiveAdoptB, genAfterSwitchNotify+1)
		}
		diagBV27 := makeDiag("1.5.27", "", wrapperIdentity.AccountKeyHash, false)
		diagBV27JSON, err := provider.DiagnosticsJSON(diagBV27)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagBV27)
		d.ConfirmAntigravityObservedAccount(wrapperIdentity.AccountKeyHash)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, diagBV27JSON, nil, wrapperIdentity.AccountKeyHash, true); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(B v1.5.27): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterLiveAdoptB {
			t.Fatalf("generation after confirming live-adopted B with version change = %d, want %d (must preserve B cooldown)", tracker.Generation("antigravity"), genAfterLiveAdoptB)
		}
	})

	t.Run("live-adopted hash switch with simultaneous CLI version change preserves C while pure upgrade invalidates", func(t *testing.T) {
		root := t.TempDir()
		home := filepath.Join(root, "home")
		env := map[string]string{
			"HOME":            home,
			"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
			"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
		}
		hostDir := ws.AntigravityUserAppDataDir(env)
		if err := os.MkdirAll(hostDir, 0o700); err != nil {
			t.Fatal(err)
		}
		jwtHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
		hostClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-host-b","email":"account-b@example.com"}`))
		hostToken := `{"access_token":"ya29.host-b","refresh_token":"1//host-b","id_token":"` + jwtHeader + `.` + hostClaims + `.sig","token_type":"Bearer"}`
		if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostToken), 0o600); err != nil {
			t.Fatal(err)
		}
		wrapperCClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-wrapper-c-ver-bump"}`))
		wrapperCToken := `{"access_token":"ya29.wrapper-c","refresh_token":"1//wrapper-c","id_token":"` + jwtHeader + `.` + wrapperCClaims + `.sig","token_type":"Bearer"}`
		wrapperCIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperCToken))
		if !ok || wrapperCIdentity.AccountKeyHash == "" {
			t.Fatalf("ParseAntigravityPublicIdentity(wrapperC) = (%+v, ok=%v)", wrapperCIdentity, ok)
		}

		tracker := provider.NewQuotaCooldownTracker(clock)
		initialDiag := makeDiag("1.5.26", "account-b@example.com", "hash-account-b", false)
		initialDiagJSON, err := provider.DiagnosticsJSON(initialDiag)
		if err != nil {
			t.Fatal(err)
		}
		var backendCalls atomic.Int32
		d, err := newTestDaemon(t, Options{
			ComputerID:                "computer-1",
			ControlPlane:              fakeControlPlane{stream: &fakeStream{}},
			IdentityStore:             fakeStore{},
			OperationResolver:         fakeOperationResolver{},
			Runtimes:                  []string{"antigravity"},
			RuntimeDiagnostics:        initialDiagJSON,
			AntigravityAccountKeyHash: "hash-account-b",
			Executor: provider.Executor{
				RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
				QuotaCooldown:   tracker,
				Now:             clock,
				AntigravityCredentialFingerprint: func(map[string]string) string {
					return "unchanged-host-fp"
				},
				NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
					return &fakeExecutorRuntime{
						onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
							backendCalls.Add(1)
							appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
							if err := os.MkdirAll(appDataDir, 0o700); err != nil {
								return nil, err
							}
							if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperCToken), 0o600); err != nil {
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
			},
		})
		if err != nil {
			t.Fatal(err)
		}

		// 1. Live op adopts C and records C's 429 cooldown BEFORE monitor runs (no NotifyAntigravityCredentialsChanged).
		spec := provider.OperationSpec{
			OperationKind:        "run.start",
			Provider:             "antigravity",
			ExecutablePath:       "/usr/bin/agy-locked",
			WorkingDirectory:     root,
			Environment:          env,
			AccountEmail:         "account-b@example.com",
			AccountKeyHash:       "hash-account-b",
			AccountIdentityKnown: true,
			Model:                "claude-opus-4-6",
			Prompt:               "op-adopt-c",
			TaskID:               "op_adopt_c",
			TenantID:             "ten-1",
			OwnerActorID:         "act-1",
			AgentID:              "agt-1",
			ScopeID:              "scope-adopt-c",
		}
		exec1, err := d.executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-adopt-c): %v", err)
		}
		res1 := <-exec1.Result
		if res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
			t.Fatalf("res1 = %+v, want initial 429 adopting C", res1)
		}
		genAfterAdoptC := tracker.Generation("antigravity")
		if genAfterAdoptC != 1 {
			t.Fatalf("generation after adopting C = %d, want 1", genAfterAdoptC)
		}

		// 2. Fresh monitor commit delivers (C, v1.5.27) WITHOUT prior NotifyAntigravityCredentialsChanged:
		// must PRESERVE live-adopted C's cooldown and generation.
		diagCV27 := makeDiag("1.5.27", "", wrapperCIdentity.AccountKeyHash, false)
		diagCV27JSON, err := provider.DiagnosticsJSON(diagCV27)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagCV27)
		d.ConfirmAntigravityObservedAccount(wrapperCIdentity.AccountKeyHash)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, diagCV27JSON, nil, wrapperCIdentity.AccountKeyHash, true); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(C v1.5.27): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterAdoptC {
			t.Fatalf("generation after ready-to-ready B->C + version bump = %d, want %d (must preserve live-adopted C)", tracker.Generation("antigravity"), genAfterAdoptC)
		}
		specRetryC := spec
		specRetryC.AccountEmail = ""
		specRetryC.AccountKeyHash = wrapperCIdentity.AccountKeyHash
		specRetryC.Prompt, specRetryC.TaskID, specRetryC.ScopeID = "op-retry-c", "op_retry_c", "scope-retry-c"
		execRetryC, err := d.executor.Start(context.Background(), specRetryC, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-retry-c): %v", err)
		}
		if resRetry := <-execRetryC.Result; !resRetry.CooldownBlocked || resRetry.FailureCode != "rate_limited" {
			t.Fatalf("retry after (C, v1.5.27) = %+v, want preserved C cooldown fast-fail", resRetry)
		}
		if backendCalls.Load() != 1 {
			t.Fatalf("backendCalls = %d, want 1", backendCalls.Load())
		}

		// 3. Subsequent pure CLI version upgrade (C, v1.5.27) -> (C, v1.5.28) must invalidate ONCE.
		diagCV28 := makeDiag("1.5.28", "", wrapperCIdentity.AccountKeyHash, false)
		diagCV28JSON, err := provider.DiagnosticsJSON(diagCV28)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagCV28)
		d.ConfirmAntigravityObservedAccount(wrapperCIdentity.AccountKeyHash)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, diagCV28JSON, nil, wrapperCIdentity.AccountKeyHash, true); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(C v1.5.28): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterAdoptC+1 {
			t.Fatalf("generation after pure CLI upgrade (C v1.5.27 -> v1.5.28) = %d, want %d", tracker.Generation("antigravity"), genAfterAdoptC+1)
		}
	})

	t.Run("unchanged fresh observation consumes deferred pending credential token before next pure CLI upgrade", func(t *testing.T) {
		tracker := provider.NewQuotaCooldownTracker(clock)
		initialDiag := makeDiag("1.5.26", "account-a@example.com", "hash-account-a", false)
		initialDiagJSON, err := provider.DiagnosticsJSON(initialDiag)
		if err != nil {
			t.Fatal(err)
		}
		d, err := newTestDaemon(t, Options{
			ComputerID:                "computer-1",
			ControlPlane:              fakeControlPlane{stream: &fakeStream{}},
			IdentityStore:             fakeStore{},
			OperationResolver:         fakeOperationResolver{},
			Runtimes:                  []string{"antigravity"},
			RuntimeDiagnostics:        initialDiagJSON,
			AntigravityAccountKeyHash: "hash-account-a",
			Executor: provider.Executor{
				QuotaCooldown: tracker,
				Now:           clock,
			},
		})
		if err != nil {
			t.Fatal(err)
		}

		// 1. Deferred credential notification arms the pending token.
		d.NotifyAntigravityCredentialsChanged()
		if !d.HasPendingAntigravityCredentialNotification() {
			t.Fatal("expected HasPendingAntigravityCredentialNotification=true after NotifyAntigravityCredentialsChanged")
		}
		genAfterNotify := tracker.Generation("antigravity")
		const scopeA = "antigravity:auth:host:acct:a:bucket:3p"
		tracker.Record(scopeA, provider.QuotaLimitEvent{
			Runtime: "antigravity", ModelBucket: provider.AntigravityQuotaBucket3P, AccountEmail: "account-a@example.com",
			AccountIdentityKnown: true, ResetsAt: now.Add(2 * time.Hour), ParsedResetTime: true,
		})

		// 2. Cached/timeout tick must leave the pending token armed and preserve cooldown.
		cachedA := makeDiag("1.5.26", "account-a@example.com", "hash-account-a", true)
		d.ReconcileAntigravityDiscoveryBeforeCatalog(cachedA)
		if !d.HasPendingAntigravityCredentialNotification() {
			t.Fatal("cached tick unexpectedly consumed pending credential notification")
		}
		if tracker.Generation("antigravity") != genAfterNotify {
			t.Fatalf("cached tick bumped generation to %d, want %d", tracker.Generation("antigravity"), genAfterNotify)
		}

		// 3. First unchanged fresh observation consumes the pending token without spurious invalidation.
		freshA := makeDiag("1.5.26", "account-a@example.com", "hash-account-a", false)
		d.ReconcileAntigravityDiscoveryBeforeCatalog(freshA)
		if d.HasPendingAntigravityCredentialNotification() {
			t.Fatal("unchanged fresh observation left pending credential notification armed")
		}
		if tracker.Generation("antigravity") != genAfterNotify {
			t.Fatalf("unchanged fresh observation bumped generation to %d, want %d", tracker.Generation("antigravity"), genAfterNotify)
		}
		if _, active := tracker.Active(scopeA); !active {
			t.Fatal("unchanged fresh observation cleared active A cooldown")
		}

		// 4. Subsequent pure CLI version upgrade (1.5.26 -> 1.5.27) MUST invalidate once.
		diagAV27 := makeDiag("1.5.27", "account-a@example.com", "hash-account-a", false)
		diagAV27JSON, err := provider.DiagnosticsJSON(diagAV27)
		if err != nil {
			t.Fatal(err)
		}
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagAV27)
		if err := d.UpdateRuntimeInventoryWithAntigravityObservation(context.Background(), []string{"antigravity"}, diagAV27JSON, nil, "hash-account-a", true); err != nil {
			t.Fatalf("UpdateRuntimeInventoryWithAntigravityObservation(A v1.5.27): %v", err)
		}
		if tracker.Generation("antigravity") != genAfterNotify+1 {
			t.Fatalf("generation after pure CLI version upgrade = %d, want %d", tracker.Generation("antigravity"), genAfterNotify+1)
		}
		if _, active := tracker.Active(scopeA); active {
			t.Fatal("A cooldown survived pure CLI version upgrade after unchanged fresh reconciliation")
		}
	})
}

func TestDaemonOptionsAntigravityAccountKeyHashHasJSONOmitTag(t *testing.T) {
	field, ok := reflect.TypeOf(Options{}).FieldByName("AntigravityAccountKeyHash")
	if !ok {
		t.Fatal("daemon.Options missing AntigravityAccountKeyHash field")
	}
	if got := field.Tag.Get("json"); got != "-" {
		t.Fatalf("daemon.Options.AntigravityAccountKeyHash json tag = %q, want \"-\"", got)
	}
}

func TestTerminalPayloadPreservesAuthoritativeEmptyEmailOnInitial429AndCooldownFastFail(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	staleSpec := provider.OperationSpec{
		Provider:                 "antigravity",
		OperationKind:            "run.start",
		AccountEmail:             "host-a@example.com",
		AccountKeyHash:           "hash-account-a",
		AccountIdentityKnown:     true,
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}

	decodeFailure := func(t *testing.T, label string, raw json.RawMessage) string {
		t.Helper()
		text := string(raw)
		for _, forbidden := range []string{"host-a@example.com", "account_email", "account_identity_known", "account_key_hash", "AccountIdentityKnown", "AccountKeyHash"} {
			if strings.Contains(text, forbidden) {
				t.Fatalf("%s leaked %q: %s", label, forbidden, text)
			}
		}
		var decoded struct {
			Failure struct {
				Code                     string `json:"code"`
				AccountEmail             string `json:"account_email"`
				ExecutableOverride       string `json:"executable_override"`
				ExecutableOverrideSource string `json:"executable_override_source"`
			} `json:"failure"`
		}
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("%s unmarshal: %v", label, err)
		}
		if decoded.Failure.AccountEmail != "" {
			t.Fatalf("%s AccountEmail = %q, want empty", label, decoded.Failure.AccountEmail)
		}
		if decoded.Failure.ExecutableOverride != "~/.lingerx/tools/agy-locked" || decoded.Failure.ExecutableOverrideSource != "env" {
			t.Fatalf("%s override = (%q, %q), want (~/.lingerx/tools/agy-locked, env)", label, decoded.Failure.ExecutableOverride, decoded.Failure.ExecutableOverrideSource)
		}
		return decoded.Failure.Code
	}

	// 1 & 2. End-to-end Executor initial 429 + second cooldown-blocked retry for email-less wrapper B
	// serialized through terminalPayloadForWithQuota with host A present and stale spec email.
	root := t.TempDir()
	home := filepath.Join(root, "home")
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
	}
	hostDir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	jwtHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	hostClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-host-a","email":"host-a@example.com"}`))
	hostToken := `{"access_token":"ya29.host-a","refresh_token":"1//host-a","id_token":"` + jwtHeader + `.` + hostClaims + `.sig","token_type":"Bearer"}`
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostToken), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapperClaims := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"sub-wrapper-b-no-email"}`))
	wrapperToken := `{"access_token":"ya29.wrapper-b","refresh_token":"1//wrapper-b","id_token":"` + jwtHeader + `.` + wrapperClaims + `.sig","token_type":"Bearer"}`

	tracker := provider.NewQuotaCooldownTracker(func() time.Time { return now })
	var backendCalls atomic.Int32
	executor := provider.Executor{
		RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
		QuotaCooldown:   tracker,
		Now:             func() time.Time { return now },
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return &fakeExecutorRuntime{
				onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
					backendCalls.Add(1)
					appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
					if err := os.MkdirAll(appDataDir, 0o700); err != nil {
						return nil, err
					}
					if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperToken), 0o600); err != nil {
						return nil, err
					}
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{
						Status: "failed",
						Error:  "Individual quota reached. Resets in 2h.",
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	staleSpec.ExecutablePath = "/usr/bin/agy-locked"
	staleSpec.WorkingDirectory = root
	staleSpec.Environment = env
	staleSpec.Model = "claude-opus-4-6"
	staleSpec.Prompt = "run-1"
	staleSpec.TaskID = "op_wrapper_b_1"
	staleSpec.TenantID = "ten-1"
	staleSpec.OwnerActorID = "act-1"
	staleSpec.AgentID = "agt-1"
	staleSpec.ScopeID = "scope-1"

	exec1, err := executor.Start(context.Background(), staleSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(run-1): %v", err)
	}
	res1 := <-exec1.Result
	if res1.CooldownBlocked || res1.FailureCode != "rate_limited" {
		t.Fatalf("res1 = %+v, want initial 429", res1)
	}
	if code := decodeFailure(t, "initial 429", terminalPayloadForWithQuota(staleSpec, res1, true, true, usageProviderFeatures{})); code != "rate_limited" {
		t.Fatalf("initial 429 failure code = %q, want rate_limited", code)
	}

	staleSpec.Prompt = "run-2"
	staleSpec.TaskID = "op_wrapper_b_2"
	exec2, err := executor.Start(context.Background(), staleSpec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(run-2): %v", err)
	}
	res2 := <-exec2.Result
	if !res2.CooldownBlocked || res2.FailureCode != "rate_limited" {
		t.Fatalf("res2 = %+v, want cooldown fast-fail", res2)
	}
	if backendCalls.Load() != 1 {
		t.Fatalf("backendCalls = %d, want 1", backendCalls.Load())
	}
	if code := decodeFailure(t, "cooldown fast-fail", terminalPayloadForWithQuota(staleSpec, res2, true, true, usageProviderFeatures{})); code != "rate_limited" {
		t.Fatalf("cooldown fast-fail code = %q, want rate_limited", code)
	}

	// 3. Authentication failure with authoritative empty email must also avoid stale spec backfill.
	authResult := provider.Result{
		Status:               "failed",
		FailureCode:          "authentication_required",
		AccountEmail:         "",
		AccountIdentityKnown: true,
	}
	if code := decodeFailure(t, "auth_required authoritative empty", terminalPayloadForWithQuota(staleSpec, authResult, true, true, usageProviderFeatures{})); code != "authentication_required" {
		t.Fatalf("auth_required code = %q, want authentication_required", code)
	}

	// 4. Legacy/non-authoritative empty result still falls back to spec.AccountEmail.
	legacyResult := provider.Result{
		Status:      "failed",
		FailureCode: "authentication_required",
	}
	legacyRaw := terminalPayloadForWithQuota(staleSpec, legacyResult, true, true, usageProviderFeatures{})
	if !strings.Contains(string(legacyRaw), `"account_email":"host-a@example.com"`) {
		t.Fatalf("legacy non-authoritative result lost spec.AccountEmail fallback: %s", string(legacyRaw))
	}
}

type fakeExecutorRuntime struct {
	onStart func(context.Context, string, native.RunSpec) (*native.Run, error)
}

func (f *fakeExecutorRuntime) Start(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error) {
	return f.onStart(ctx, prompt, spec)
}

func TestTerminalPayloadForWithQuotaCarriesIdentityOverrideAndDowngradesForOldGateway(t *testing.T) {
	resetsAt := time.Date(2026, 12, 20, 1, 10, 23, 0, time.UTC)
	spec := provider.OperationSpec{
		Provider:                 "antigravity",
		OperationKind:            "run.start",
		AccountEmail:             "oldwinter102@gmail.com",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}
	result := provider.Result{
		Status:                   "failed",
		FailureCode:              "rate_limited",
		Error:                    "429 quota exceeded; access_token=ya29.secret refresh_token=1//secret",
		PublicDetail:             provider.FormatQuotaWaitReason("antigravity", resetsAt),
		AccountEmail:             "oldwinter9@gmail.com",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
		CooldownBlocked:          true,
		QuotaLimit: &provider.QuotaLimitEvent{
			Runtime:         "antigravity",
			AccountEmail:    "oldwinter9@gmail.com",
			ResetsAt:        resetsAt,
			ParsedResetTime: true,
		},
	}

	raw := terminalPayloadForWithQuota(spec, result, true, true, usageProviderFeatures{})
	text := string(raw)
	for _, forbidden := range []string{"ya29.secret", "1//secret", "refresh_token", "access_token", "oldwinter102@gmail.com"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("failure payload leaked %q: %s", forbidden, text)
		}
	}

	var decoded struct {
		Failure struct {
			Code                     string `json:"code"`
			RuntimeType              string `json:"runtime_type"`
			AccountEmail             string `json:"account_email"`
			QuotaResetsAt            string `json:"quota_resets_at"`
			ExecutableOverride       string `json:"executable_override"`
			ExecutableOverrideSource string `json:"executable_override_source"`
		} `json:"failure"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if decoded.Failure.Code != "rate_limited" ||
		decoded.Failure.RuntimeType != "antigravity" ||
		decoded.Failure.AccountEmail != "oldwinter9@gmail.com" ||
		decoded.Failure.QuotaResetsAt != "2026-12-20T01:10:23Z" ||
		decoded.Failure.ExecutableOverride != "~/.lingerx/tools/agy-locked" ||
		decoded.Failure.ExecutableOverrideSource != "env" {
		t.Fatalf("unexpected decoded failure: %+v", decoded.Failure)
	}

	event := protocol.Event{
		Type:    protocol.EventOperationFailed,
		Payload: raw,
	}

	// Older Agent Services without runtime_identity_diagnostics must receive the downgraded payload.
	downgraded := downgradeUnsupportedFailurePayload(event, failurePayloadFeatures{
		byokAuthenticationFailed:   true,
		runtimeFailureDetail:       true,
		quotaLimitMetadata:         true,
		runtimeIdentityDiagnostics: false,
	})
	downgradedText := string(downgraded.Payload)
	for _, stripped := range []string{"account_email", "executable_override", "executable_override_source"} {
		if strings.Contains(downgradedText, stripped) {
			t.Fatalf("downgraded failure payload still contained %q: %s", stripped, downgradedText)
		}
	}
	if !strings.Contains(downgradedText, `"quota_resets_at":"2026-12-20T01:10:23Z"`) {
		t.Fatalf("downgraded failure payload unexpectedly dropped quota_resets_at: %s", downgradedText)
	}

	// Newer Agent Services advertising runtime_identity_diagnostics keep the fields intact.
	preserved := string(downgradeUnsupportedFailurePayload(event, failurePayloadFeatures{
		byokAuthenticationFailed:   true,
		runtimeFailureDetail:       true,
		quotaLimitMetadata:         true,
		runtimeIdentityDiagnostics: true,
	}).Payload)
	for _, kept := range []string{
		`"account_email":"oldwinter9@gmail.com"`,
		`"executable_override":"~/.lingerx/tools/agy-locked"`,
		`"executable_override_source":"env"`,
	} {
		if !strings.Contains(preserved, kept) {
			t.Fatalf("supported failure payload dropped %q: %s", kept, preserved)
		}
	}
}

func TestRuntimeIdentityDiagnosticsWelcomeGatingAndRegistrationFiltering(t *testing.T) {
	initialDiag := provider.RuntimeDiagnostic{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  "1.5.26",
		CheckedAt:                time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC),
		AccountEmail:             "account-a@example.com",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
		Models:                   []provider.RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon", AllowedReasoningEffort: []string{"medium"}}},
	}
	initialDiagJSON, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{initialDiag})
	if err != nil {
		t.Fatal(err)
	}
	rawSingleDiag, err := json.Marshal(initialDiag)
	if err != nil {
		t.Fatal(err)
	}
	initialObservations := []transport.RegistrationObservation{{
		TenantID:           "ten-1",
		OwnerActorID:       "act-1",
		ProviderType:       "antigravity",
		Status:             "online",
		Revision:           5,
		Capabilities:       []string{"turn"},
		RuntimeDiagnostics: rawSingleDiag,
	}}
	updatedDiag := initialDiag
	updatedDiag.AccountEmail = "account-b@example.com"
	updatedDiagJSON, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{updatedDiag})
	if err != nil {
		t.Fatal(err)
	}

	assertStripped := func(t *testing.T, label string, raw json.RawMessage) {
		t.Helper()
		text := string(raw)
		for _, forbidden := range []string{"account_email", "executable_override", "executable_override_source", "account-a@example.com", "account-b@example.com", "agy-locked"} {
			if strings.Contains(text, forbidden) {
				t.Fatalf("%s leaked %q: %s", label, forbidden, text)
			}
		}
	}

	t.Run("welcome with runtime_identity_diagnostics strips hello and registrations then republishes", func(t *testing.T) {
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		stream := &fakeStream{
			commands: []protocol.Command{
				{
					Type:            protocol.CommandRunnerWelcome,
					ConnectionEpoch: 1,
					ServiceFeatures: []string{serviceFeatureRuntimeIdentityDiagnostics},
				},
				{
					Type:            protocol.CommandRunnerReconciled,
					RunnerID:        "computer-1",
					ConnectionEpoch: 1,
				},
			},
			wait: release,
		}
		cp := &recordingControlPlane{stream: stream}
		d, err := newTestDaemon(t, Options{
			ComputerID:          "computer-1",
			OperationResolver:   fakeOperationResolver{},
			ControlPlane:        cp,
			IdentityStore:       fakeStore{value: device},
			Runtimes:            []string{"antigravity"},
			RuntimeDiagnostics:  initialDiagJSON,
			RuntimeObservations: initialObservations,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.daemonID = device.DaemonID

		done := make(chan error, 1)
		go func() { done <- d.runConnection(context.Background(), device) }()

		waitForReconciled(t, d)
		waitForEvents(t, stream, 2)

		if len(cp.hellos) != 1 {
			t.Fatalf("hello count = %d, want 1", len(cp.hellos))
		}
		assertStripped(t, "runner.hello.runtime_diagnostics", cp.hellos[0].RuntimeDiagnostics)
		if len(cp.hellos[0].Registrations) != 1 {
			t.Fatalf("runner.hello.registrations count = %d, want 1", len(cp.hellos[0].Registrations))
		}
		assertStripped(t, "runner.hello.registrations[0].runtime_diagnostics", cp.hellos[0].Registrations[0].RuntimeDiagnostics)

		var postWelcomePayload string
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics {
				postWelcomePayload = string(ev.Payload)
			}
		}
		for _, want := range []string{
			`"account_email":"account-a@example.com"`,
			`"executable_override":"~/.lingerx/tools/agy-locked"`,
			`"executable_override_source":"env"`,
		} {
			if !strings.Contains(postWelcomePayload, want) {
				t.Fatalf("post-welcome runtime_diagnostics missing %q: %s", want, postWelcomePayload)
			}
		}

		if err := d.UpdateRuntimeInventory(context.Background(), []string{"antigravity"}, updatedDiagJSON, nil); err != nil {
			t.Fatalf("UpdateRuntimeInventory: %v", err)
		}
		waitForEvents(t, stream, 3)
		var sawUpdated bool
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics && strings.Contains(string(ev.Payload), `"account_email":"account-b@example.com"`) {
				sawUpdated = true
				break
			}
		}
		if !sawUpdated {
			t.Fatalf("expected updated runtime_diagnostics with account-b@example.com, got %+v", stream.snapshotEvents())
		}

		close(release)
		if err := <-done; !errors.Is(err, io.EOF) {
			t.Fatalf("runConnection() = %v, want EOF", err)
		}
		if d.runtimeIdentityDiagnostics.Load() {
			t.Fatal("runtimeIdentityDiagnostics flag must reset on disconnect")
		}
	})

	t.Run("welcome without runtime_identity_diagnostics strips hello, registrations, and updates", func(t *testing.T) {
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		stream := &fakeStream{
			commands: []protocol.Command{
				{
					Type:            protocol.CommandRunnerWelcome,
					ConnectionEpoch: 2,
				},
				{
					Type:            protocol.CommandRunnerReconciled,
					RunnerID:        "computer-1",
					ConnectionEpoch: 2,
				},
			},
			wait: release,
		}
		cp := &recordingControlPlane{stream: stream}
		d, err := newTestDaemon(t, Options{
			ComputerID:          "computer-1",
			OperationResolver:   fakeOperationResolver{},
			ControlPlane:        cp,
			IdentityStore:       fakeStore{value: device},
			Runtimes:            []string{"antigravity"},
			RuntimeDiagnostics:  initialDiagJSON,
			RuntimeObservations: initialObservations,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.daemonID = device.DaemonID

		done := make(chan error, 1)
		go func() { done <- d.runConnection(context.Background(), device) }()

		waitForReconciled(t, d)
		waitForEvents(t, stream, 1)

		assertStripped(t, "runner.hello.runtime_diagnostics", cp.hellos[0].RuntimeDiagnostics)
		assertStripped(t, "runner.hello.registrations[0].runtime_diagnostics", cp.hellos[0].Registrations[0].RuntimeDiagnostics)
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics {
				t.Fatalf("unexpected post-welcome runtime_diagnostics without feature: %+v", ev)
			}
		}

		if err := d.UpdateRuntimeInventory(context.Background(), []string{"antigravity"}, updatedDiagJSON, nil); err != nil {
			t.Fatalf("UpdateRuntimeInventory: %v", err)
		}
		waitForEvents(t, stream, 2)
		var diagCount int
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventRuntimeDiagnostics {
				diagCount++
				assertStripped(t, "post-update runtime_diagnostics without feature", ev.Payload)
			}
		}
		if diagCount != 1 {
			t.Fatalf("runtime_diagnostics count = %d, want 1", diagCount)
		}

		close(release)
		if err := <-done; !errors.Is(err, io.EOF) {
			t.Fatalf("runConnection() = %v, want EOF", err)
		}
	})
}
