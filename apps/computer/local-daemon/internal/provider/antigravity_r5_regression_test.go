package provider

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestQuotaCooldownTrackerHasConflictingObservedAccountCoversConfirmedIdentities(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 4, 0, 0, 0, time.UTC)
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	specA := OperationSpec{Provider: "antigravity", AccountKeyHash: "hash-a"}
	baseScope := quotaCooldownBaseScopeKey(specA, "host-fp")
	scopeB := quotaCooldownScopeKeyWithIdentity(specA, "host-fp", "hash-b", AntigravityQuotaBucket3P)

	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity",
		baseScope,
		"hash-a",
		"hash-b",
		"",
		true,
		scopeB,
		QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucket3P,
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		},
		0,
	); !applied {
		t.Fatal("failed to adopt B")
	}

	// Unconfirmed B conflicts with A and matches B.
	if !tracker.HasConflictingObservedAccount("antigravity", "hash-a") {
		t.Fatal("unconfirmed B must conflict with fresh A")
	}
	if tracker.HasConflictingObservedAccount("antigravity", "hash-b") {
		t.Fatal("unconfirmed B must not conflict with matching B")
	}
	if tracker.HasConflictingObservedAccount("antigravity", "") {
		t.Fatal("empty discovery hash must not falsely conflict")
	}

	// Confirm B: confirmed B must STILL conflict with a fresh revert to A,
	// while still matching B with no false conflict.
	if !tracker.ConfirmObservedAccount("antigravity", "hash-b") {
		t.Fatal("ConfirmObservedAccount(hash-b) returned false")
	}
	if !tracker.HasConflictingObservedAccount("antigravity", "hash-a") {
		t.Fatal("confirmed B must still conflict with fresh revert to A")
	}
	if !tracker.HasConflictingObservedAccount("antigravity", "hash-c") {
		t.Fatal("confirmed B must conflict with fresh C")
	}
	if tracker.HasConflictingObservedAccount("antigravity", "hash-b") {
		t.Fatal("confirmed B must not conflict with matching fresh B")
	}
}

func TestMonitorRuntimeDiagnosticsFreshRevertAfterFailedConfirmPublishInvalidatesConfirmedB(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	now := time.Now().UTC()
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	makeDiag := func(email, keyHash string, checkedAt time.Time) RuntimeDiagnostic {
		return RuntimeDiagnostic{
			Type:                 "antigravity",
			Status:               "ready",
			Protocol:             "acp",
			Version:              "1.5.26",
			CheckedAt:            checkedAt,
			ExecutablePath:       "/usr/bin/agy-locked",
			AccountEmail:         email,
			AccountKeyHash:       keyHash,
			AccountIdentityKnown: true,
			Models:               []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
		}
	}

	initialDiag := makeDiag("account-a@example.com", "hash-a", now)
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{initialDiag},
		Installations: map[string]RuntimeDiagnostic{"antigravity": initialDiag},
	}

	// Live op adopts B with active cooldown before monitor runs.
	specA := OperationSpec{Provider: "antigravity", AccountKeyHash: "hash-a"}
	baseScope := quotaCooldownBaseScopeKey(specA, "unchanged-host-fp")
	scopeB := quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fp", "hash-b", AntigravityQuotaBucket3P)
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity",
		baseScope,
		"hash-a",
		"hash-b",
		"",
		true,
		scopeB,
		QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucket3P,
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		},
		0,
	); !applied {
		t.Fatal("failed to pre-adopt B")
	}

	var phase atomic.Int32
	refreshRuntimeCh := make(chan string, 4)
	publishErrCh := make(chan error, 4)
	credChangedCh := make(chan string, 4)
	publishedCh := make(chan DiscoveryResult, 8)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       25 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  10 * time.Minute,
			RefreshRuntime:        refreshRuntimeCh,
			QuotaCooldown:         tracker,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			OnCredentialsChanged: func(rt string) {
				tracker.ClearRuntime(rt)
				credChangedCh <- rt
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				ts := time.Now().UTC()
				var diag RuntimeDiagnostic
				if phase.Load() == 1 {
					diag = makeDiag("", "hash-b", ts)
				} else {
					diag = makeDiag("account-a@example.com", "hash-a", ts)
				}
				return DiscoveryResult{
					Diagnostics:   []RuntimeDiagnostic{diag},
					Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{diag}),
				}, nil
			},
			OnChanged: func(result DiscoveryResult) error {
				agy := findRuntimeDiagnostic(result.Diagnostics, "antigravity")
				if agy != nil && !agy.AccountObservationCached && agy.AccountKeyHash == "hash-b" {
					// Confirm B before gateway publication fails (mirrors applyRuntimeDiscovery).
					tracker.ConfirmObservedAccount("antigravity", agy.AccountKeyHash)
					return errors.New("simulated gateway publish failure")
				}
				publishedCh <- result
				return nil
			},
			OnError: func(err error) {
				publishErrCh <- err
			},
		})
	}()

	// 1. Fresh probe observes B -> confirms B in tracker, then gateway publish fails leaving monitor published=A.
	phase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case err := <-publishErrCh:
		if err == nil {
			t.Fatal("expected simulated gateway publish error")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for simulated gateway publish failure on B")
	}
	if _, active := tracker.Active(scopeB); !active {
		t.Fatal("B cooldown was cleared during B confirmation before publish failure")
	}
	if !tracker.HasConflictingObservedAccount("antigravity", "hash-a") {
		t.Fatal("confirmed B must report conflict against fresh A after failed publish")
	}

	// 2. Fresh probe reverts to A (matching monitor's retained published=A):
	// must still fire OnCredentialsChanged, invalidate confirmed B's cooldown, and invoke OnChanged(fresh A).
	phase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged on fresh revert to A")
	}
	select {
	case res := <-publishedCh:
		agy := findRuntimeDiagnostic(res.Diagnostics, "antigravity")
		if agy == nil || agy.AccountObservationCached || agy.AccountKeyHash != "hash-a" {
			t.Fatalf("revert publish = %+v, want fresh hash-a", agy)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnChanged on fresh revert to A")
	}
	if _, active := tracker.Active(scopeB); active {
		t.Fatal("confirmed B cooldown survived fresh revert to A after failed publish")
	}
	if tracker.Generation("antigravity") != 2 {
		t.Fatalf("generation after revert to A = %d, want 2", tracker.Generation("antigravity"))
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestMonitorRuntimeDiagnosticsDeferredCredNotificationReconcilesOnFirstFreshUnchangedProbe(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	now := time.Now().UTC()
	makeReady := func(version string, checkedAt time.Time) RuntimeDiagnostic {
		return RuntimeDiagnostic{
			Type:                 "antigravity",
			Status:               "ready",
			Protocol:             "acp",
			Version:              version,
			CheckedAt:            checkedAt,
			ExecutablePath:       "/usr/bin/agy-locked",
			AccountEmail:         "account-a@example.com",
			AccountKeyHash:       "hash-a",
			AccountIdentityKnown: true,
			Models:               []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
		}
	}
	initialDiag := makeReady("1.5.26", now)
	initial := DiscoveryResult{
		Diagnostics:   []RuntimeDiagnostic{initialDiag},
		Installations: map[string]RuntimeDiagnostic{"antigravity": initialDiag},
	}

	var (
		hostCredPhase atomic.Int32
		probePhase    atomic.Int32
		pendingToken  atomic.Bool
		initCredSeen  atomic.Bool
	)
	initCredReady := make(chan struct{})
	refreshRuntimeCh := make(chan string, 4)
	credChangedCh := make(chan string, 4)
	freshOnChangedCh := make(chan RuntimeDiagnostic, 8)
	cachedOnChangedCh := make(chan RuntimeDiagnostic, 8)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       25 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  10 * time.Minute,
			RefreshRuntime:        refreshRuntimeCh,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				if initCredSeen.CompareAndSwap(false, true) {
					close(initCredReady)
				}
				if hostCredPhase.Load() == 0 {
					return "host-fp-1"
				}
				return "host-fp-2"
			},
			HasPendingAntigravityCredentialReconciliation: pendingToken.Load,
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					pendingToken.Store(true)
				}
				credChangedCh <- rt
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				ts := time.Now().UTC()
				var diag RuntimeDiagnostic
				switch probePhase.Load() {
				case 1:
					// Retained timeout probe -> retained degraded ready A (AccountObservationCached=true).
					diag = RuntimeDiagnostic{
						Type:              "antigravity",
						Status:            "error",
						Protocol:          "acp",
						Version:           "1.5.26",
						CheckedAt:         ts,
						ExecutablePath:    "/usr/bin/agy-locked",
						authProbeFailed:   true,
						authProbeTimedOut: true,
						Error:             &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "probe timed out"},
					}
				default:
					diag = makeReady("1.5.26", ts)
				}
				return DiscoveryResult{
					Diagnostics:   []RuntimeDiagnostic{diag},
					Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{diag}),
				}, nil
			},
			OnChanged: func(result DiscoveryResult) error {
				agy := findRuntimeDiagnostic(result.Diagnostics, "antigravity")
				if agy == nil {
					return nil
				}
				if agy.AccountObservationCached {
					cachedOnChangedCh <- *agy
					return nil
				}
				pendingToken.Store(false)
				freshOnChangedCh <- *agy
				return nil
			},
		})
	}()

	// Wait for the monitor to capture its initial credential baseline before switching it.
	select {
	case <-initCredReady:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for monitor initial credential baseline")
	}

	// 1. Trigger host credential change while the immediate probe times out (retained cached tick).
	probePhase.Store(1)
	hostCredPhase.Store(1)
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged")
	}
	select {
	case cached := <-cachedOnChangedCh:
		if !cached.AccountObservationCached {
			t.Fatalf("expected cached observation on timeout tick, got %+v", cached)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for retained timeout publish")
	}
	if !pendingToken.Load() {
		t.Fatal("retained timeout tick unexpectedly cleared pending credential token")
	}

	// 2. Subsequent fresh probe returns UNCHANGED wrapper diagnostics matching published (A, v1.5.26):
	// monitor MUST force OnChanged with AccountObservationCached=false to consume the pending token.
	probePhase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case fresh := <-freshOnChangedCh:
		if fresh.AccountObservationCached || fresh.AccountKeyHash != "hash-a" || fresh.Version != "1.5.26" {
			t.Fatalf("fresh reconciliation observation = %+v, want fresh unchanged hash-a v1.5.26", fresh)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forced OnChanged on first unchanged fresh probe after deferred credential notification")
	}
	if pendingToken.Load() {
		t.Fatal("pending credential token survived first unchanged fresh probe")
	}

	// 3. Also verify external pending token (set outside monitor's OnCredentialsChanged)
	// forces reconciliation on the next unchanged fresh probe.
	pendingToken.Store(true)
	refreshRuntimeCh <- "antigravity"
	select {
	case fresh := <-freshOnChangedCh:
		if fresh.AccountObservationCached {
			t.Fatalf("external pending reconciliation saw cached observation: %+v", fresh)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forced OnChanged from external pending credential token")
	}
	if pendingToken.Load() {
		t.Fatal("external pending credential token survived unchanged fresh probe")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}
