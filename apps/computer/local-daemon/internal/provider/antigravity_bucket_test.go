package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityModelBucketClassification(t *testing.T) {
	cases := []struct {
		model string
		want  string
	}{
		{"gemini-4-neon", AntigravityQuotaBucketGemini},
		{"gemini-3-pro", AntigravityQuotaBucketGemini},
		{"GEMINI-2.5-FLASH", AntigravityQuotaBucketGemini},
		{"google/gemini-2.5-pro", AntigravityQuotaBucketGemini},
		{"google/gemma-3-27b", AntigravityQuotaBucketGemini},
		{"gemma-2-9b", AntigravityQuotaBucketGemini},
		{"tab_flash_lite", AntigravityQuotaBucketGemini},
		{"TAB_FAST", AntigravityQuotaBucketGemini},
		{"claude-sonnet-4-6", AntigravityQuotaBucket3P},
		{"claude-opus-4-6", AntigravityQuotaBucket3P},
		{"anthropic/claude-sonnet-4-6", AntigravityQuotaBucket3P},
		{"gpt-5.4", AntigravityQuotaBucket3P},
		{"openai/gpt-4o", AntigravityQuotaBucket3P},
		{"o1", AntigravityQuotaBucket3P},
		{"o1-mini", AntigravityQuotaBucket3P},
		{"o3", AntigravityQuotaBucket3P},
		{"o3-mini", AntigravityQuotaBucket3P},
		{"o4-mini", AntigravityQuotaBucket3P},
		{"openai/o3", AntigravityQuotaBucket3P},
		{"openai/o4-mini", AntigravityQuotaBucket3P},
		{"o2-preview", AntigravityQuotaBucketAll},
		{"o300", AntigravityQuotaBucketAll},
		{"", AntigravityQuotaBucketAll},
		{"   ", AntigravityQuotaBucketAll},
		{"default", AntigravityQuotaBucketAll},
		{"antigravity-default", AntigravityQuotaBucketAll},
		{"custom-unknown-model", AntigravityQuotaBucketAll},
	}
	for _, tc := range cases {
		if got := AntigravityModelBucket(tc.model); got != tc.want {
			t.Errorf("AntigravityModelBucket(%q) = %q, want %q", tc.model, got, tc.want)
		}
	}
	if got := QuotaModelBucket("claude", "claude-sonnet-4-6"); got != "" {
		t.Errorf("QuotaModelBucket(claude) = %q, want empty", got)
	}
	if got := QuotaModelBucket("antigravity", "gemini-4-neon"); got != AntigravityQuotaBucketGemini {
		t.Errorf("QuotaModelBucket(antigravity, gemini-4-neon) = %q, want gemini", got)
	}
}

func TestExecutorAntigravityDualDimensionQuotaCooldown(t *testing.T) {
	now := time.Date(2026, 12, 9, 3, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	root := t.TempDir()
	tracker := NewQuotaCooldownTracker(clock)

	var credRev atomic.Value
	credRev.Store("account-a-keychain-rev")
	var backendCalls atomic.Int32

	executor := Executor{
		QuotaCooldown: tracker,
		Now:           clock,
		AntigravityCredentialFingerprint: func(map[string]string) string {
			return credRev.Load().(string)
		},
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, spec native.RunSpec) (*native.Run, error) {
					backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if AntigravityModelBucket(spec.Model) == AntigravityQuotaBucket3P && credRev.Load().(string) == "account-a-keychain-rev" {
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "Individual quota reached. Resets in 2h.",
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "ok:" + spec.Model + ":" + credRev.Load().(string),
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	run := func(model string) Result {
		t.Helper()
		exec, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			Model:            model,
			Prompt:           "hello",
			TaskID:           "op_" + model,
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(%s): %v", model, err)
		}
		return <-exec.Result
	}

	// 1. 3P model hits quota limit -> enters 3p cooldown for account-a.
	res3P := run("claude-opus-4-6")
	if res3P.Status != "failed" || res3P.FailureCode != "rate_limited" || res3P.CooldownBlocked {
		t.Fatalf("initial 3p result = %+v", res3P)
	}
	if res3P.QuotaLimit == nil || res3P.QuotaLimit.ModelBucket != AntigravityQuotaBucket3P {
		t.Fatalf("initial 3p QuotaLimit = %+v, want model_bucket=3p", res3P.QuotaLimit)
	}

	// 2. Another 3P model (gpt-5.4) fast-fails without spawning backend.
	resGPT := run("gpt-5.4")
	if resGPT.Status != "failed" || resGPT.FailureCode != "rate_limited" || !resGPT.CooldownBlocked {
		t.Fatalf("3p cooldown fast-fail result = %+v", resGPT)
	}
	if backendCalls.Load() != 1 {
		t.Fatalf("backendCalls = %d after 3p fast-fail, want 1", backendCalls.Load())
	}

	// 3. Gemini model (gemini-4-neon) is NOT blocked by 3p cooldown and runs cleanly!
	resGemini := run("gemini-4-neon")
	if resGemini.Status != "completed" || resGemini.Output != "ok:gemini-4-neon:account-a-keychain-rev" {
		t.Fatalf("gemini run during 3p cooldown = %+v, want completed", resGemini)
	}
	if backendCalls.Load() != 2 {
		t.Fatalf("backendCalls = %d after gemini run, want 2", backendCalls.Load())
	}

	// 4. External account switch changes Keychain revision -> old 3p cooldown is
	// immediately bypassed for the new account without waiting for ResetsAt!
	credRev.Store("account-b-keychain-rev")
	resNewAccount3P := run("claude-opus-4-6")
	if resNewAccount3P.Status != "completed" || resNewAccount3P.Output != "ok:claude-opus-4-6:account-b-keychain-rev" {
		t.Fatalf("3p run after account switch = %+v, want completed", resNewAccount3P)
	}
	if backendCalls.Load() != 3 {
		t.Fatalf("backendCalls = %d after account switch, want 3", backendCalls.Load())
	}

	// 5. ClearRuntime clears only Antigravity entries and preserves other runtimes.
	tracker.Record("codex", QuotaLimitEvent{Runtime: "codex", ResetsAt: now.Add(time.Hour)})
	if cleared := tracker.ClearRuntime("antigravity"); cleared == 0 {
		t.Fatal("expected ClearRuntime(antigravity) to clear at least 1 entry")
	}
	if _, ok := tracker.Active("codex"); !ok {
		t.Fatal("ClearRuntime(antigravity) unexpectedly cleared codex cooldown")
	}
}

func TestSubscriptionPoolAntigravityBucketedCooldownsAndFailover(t *testing.T) {
	var mu sync.Mutex
	now := time.Date(2026, 12, 9, 3, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	root := t.TempDir()
	storePath := filepath.Join(root, SubscriptionAccountsFilename)
	homeA := filepath.Join(root, "agy-primary")
	homeB := filepath.Join(root, "agy-backup")

	pool, err := NewSubscriptionPool(storePath, clock)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}
	p1, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "Primary", HomeDir: homeA, Priority: 1})
	if err != nil {
		t.Fatalf("add p1: %v", err)
	}
	p2, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "Backup", HomeDir: homeB, Priority: 2})
	if err != nil {
		t.Fatalf("add p2: %v", err)
	}

	// Rate-limit P1 on 3p bucket for 2 hours.
	reset3P1 := clock().Add(2 * time.Hour)
	updatedP1, fallback3P, err := pool.MarkRateLimitedForModel(p1.ID, "claude-opus-4-6", reset3P1, "3p quota reached")
	if err != nil {
		t.Fatalf("MarkRateLimitedForModel p1 3p: %v", err)
	}
	if !fallback3P {
		t.Fatal("expected fallback=true for 3p when p2 is healthy")
	}
	if updatedP1.Status != SubscriptionProfileStatusReady {
		t.Fatalf("p1 status with only 3p cooled down = %s, want ready", updatedP1.Status)
	}
	if !updatedP1.BucketCooldowns[AntigravityQuotaBucket3P].Equal(reset3P1) {
		t.Fatalf("p1 3p cooldown = %v, want %v", updatedP1.BucketCooldowns, reset3P1)
	}

	// Routing by target model bucket: 3p goes to P2, gemini stays on P1!
	sel3P, ok := pool.SelectHealthyForModel("antigravity", "gpt-5.4")
	if !ok || sel3P.ID != p2.ID {
		t.Fatalf("SelectHealthyForModel(gpt-5.4) = (%s, %v), want %s", sel3P.ID, ok, p2.ID)
	}
	selGemini, ok := pool.SelectHealthyForModel("antigravity", "gemini-4-neon")
	if !ok || selGemini.ID != p1.ID {
		t.Fatalf("SelectHealthyForModel(gemini-4-neon) = (%s, %v), want %s", selGemini.ID, ok, p1.ID)
	}

	// Exhaust 3p on P2 as well (1 hour reset): 3p has no healthy profile, gemini still works on P1!
	reset3P2 := clock().Add(1 * time.Hour)
	_, fallback3P2, err := pool.MarkRateLimitedForModel(p2.ID, "claude-sonnet-4-6", reset3P2, "3p quota reached")
	if err != nil {
		t.Fatalf("MarkRateLimitedForModel p2 3p: %v", err)
	}
	if fallback3P2 {
		t.Fatal("expected fallback=false for 3p when both p1 and p2 are 3p-limited")
	}
	if _, ok := pool.SelectHealthyForModel("antigravity", "claude-opus-4-6"); ok {
		t.Fatal("expected no healthy profile for 3p")
	}
	earliest3P, ok := pool.EarliestResetForModel("antigravity", "claude-opus-4-6")
	if !ok || !earliest3P.Equal(reset3P2) {
		t.Fatalf("EarliestResetForModel(3p) = (%v, %v), want %v", earliest3P, ok, reset3P2)
	}
	if selGemini, ok := pool.SelectHealthyForModel("antigravity", "gemini-4-neon"); !ok || selGemini.ID != p1.ID {
		t.Fatalf("gemini should still route to p1 when both profiles are 3p-limited, got (%s, %v)", selGemini.ID, ok)
	}

	// Rate-limit P1 on gemini too (30m reset) -> now both buckets on P1 are cooling down -> status=rate_limited, CooldownUntil=30m!
	resetGem1 := clock().Add(30 * time.Minute)
	updatedP1Both, fallbackGem, err := pool.MarkRateLimitedForModel(p1.ID, "gemini-4-neon", resetGem1, "gemini quota reached")
	if err != nil {
		t.Fatalf("MarkRateLimitedForModel p1 gemini: %v", err)
	}
	if !fallbackGem {
		t.Fatal("expected fallback=true for gemini when p2 is healthy")
	}
	if updatedP1Both.Status != SubscriptionProfileStatusRateLimited || updatedP1Both.CooldownUntil == nil || !updatedP1Both.CooldownUntil.Equal(resetGem1) {
		t.Fatalf("p1 with both buckets limited = %+v, want rate_limited until %v", updatedP1Both, resetGem1)
	}
	if selGem, ok := pool.SelectHealthyForModel("antigravity", "gemini-4-neon"); !ok || selGem.ID != p2.ID {
		t.Fatalf("gemini after p1 limit = (%s, %v), want %s", selGem.ID, ok, p2.ID)
	}

	// Verify persistence across disk reload preserves BucketCooldowns.
	reloaded, err := NewSubscriptionPool(storePath, clock)
	if err != nil {
		t.Fatalf("reload SubscriptionPool: %v", err)
	}
	reloadedP1, ok := reloaded.Get(p1.ID)
	if !ok || len(reloadedP1.BucketCooldowns) != 2 {
		t.Fatalf("reloaded p1 bucket cooldowns = %+v, want 2 buckets", reloadedP1.BucketCooldowns)
	}

	// Advance past 30m: P1's gemini bucket recovers automatically while 3p stays cooled down!
	advance(31 * time.Minute)
	if !reloaded.SweepExpiredCooldowns() {
		t.Fatal("expected SweepExpiredCooldowns to clear expired gemini bucket on p1")
	}
	recoveredP1, _ := reloaded.Get(p1.ID)
	if recoveredP1.Status != SubscriptionProfileStatusReady || recoveredP1.CooldownUntil != nil {
		t.Fatalf("p1 after gemini expiry = %+v, want ready with nil CooldownUntil", recoveredP1)
	}
	if _, still3P := recoveredP1.BucketCooldowns[AntigravityQuotaBucket3P]; !still3P {
		t.Fatalf("p1 3p bucket should remain active: %+v", recoveredP1.BucketCooldowns)
	}
	if selGem, ok := reloaded.SelectHealthyForModel("antigravity", "gemini-4-neon"); !ok || selGem.ID != p1.ID {
		t.Fatalf("gemini after p1 recovery = (%s, %v), want %s", selGem.ID, ok, p1.ID)
	}
	if _, ok := reloaded.SelectHealthyForModel("antigravity", "claude-opus-4-6"); ok {
		t.Fatal("3p should still be cooling down on both profiles at +31m")
	}
}

func TestExecutorSubscriptionPoolAntigravityBucketFailoverEndToEnd(t *testing.T) {
	now := time.Date(2026, 12, 9, 3, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	root := t.TempDir()
	homeA := filepath.Join(root, "agy-a")
	homeB := filepath.Join(root, "agy-b")

	pool, err := NewSubscriptionPool(filepath.Join(root, SubscriptionAccountsFilename), clock)
	if err != nil {
		t.Fatal(err)
	}
	p1, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "A", HomeDir: homeA, Priority: 1})
	if err != nil {
		t.Fatal(err)
	}
	p2, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "B", HomeDir: homeB, Priority: 2})
	if err != nil {
		t.Fatal(err)
	}

	executor := Executor{
		SubscriptionPool: pool,
		Now:              clock,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			agyHome := profile.Env["ANTIGRAVITY_HOME"]
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, spec native.RunSpec) (*native.Run, error) {
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if agyHome == homeA && AntigravityModelBucket(spec.Model) == AntigravityQuotaBucket3P {
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "Individual quota reached. Resets in 2h.",
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "served:" + filepath.Base(agyHome) + ":" + spec.Model,
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	// 1. 3P request starts on P1, hits quota, automatically fails over to P2.
	exec3P, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/bin/fake-agy",
		WorkingDirectory: root,
		Model:            "claude-opus-4-6",
		Prompt:           "work",
		TaskID:           "op_pool_3p",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	res3P := <-exec3P.Result
	if res3P.Status != "completed" || res3P.SubscriptionProfileID != p2.ID || res3P.Output != "served:agy-b:claude-opus-4-6" {
		t.Fatalf("3p failover result = %+v, want profile=%s", res3P, p2.ID)
	}

	// 2. Gemini request still routes directly to higher-priority P1!
	execGem, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/bin/fake-agy",
		WorkingDirectory: root,
		Model:            "gemini-4-neon",
		Prompt:           "work",
		TaskID:           "op_pool_gem",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	resGem := <-execGem.Result
	if resGem.Status != "completed" || resGem.SubscriptionProfileID != p1.ID || resGem.Output != "served:agy-a:gemini-4-neon" {
		t.Fatalf("gemini routing result = %+v, want profile=%s", resGem, p1.ID)
	}
}

type stubProviderCredentialStore struct {
	mu      sync.Mutex
	data    []byte
	present bool
}

func (s *stubProviderCredentialStore) StorageMode() localworkspace.AntigravityCredentialStorageMode {
	return localworkspace.AntigravityStorageKeychain
}

func (s *stubProviderCredentialStore) Read(context.Context) ([]byte, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.present {
		return nil, false, nil
	}
	return append([]byte(nil), s.data...), true, nil
}

func (s *stubProviderCredentialStore) Write(_ context.Context, payload []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data = append([]byte(nil), payload...)
	s.present = true
	return nil
}

func (s *stubProviderCredentialStore) Delete(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data = nil
	s.present = false
	return nil
}

func TestNewAntigravityAccountSwitcherEvictsResidentsAndClearsCooldown(t *testing.T) {
	now := time.Date(2026, 12, 9, 3, 0, 0, 0, time.UTC)
	cooldown := NewQuotaCooldownTracker(func() time.Time { return now })
	cooldown.Record("antigravity:auth:abc:bucket:3p", QuotaLimitEvent{
		Runtime:     "antigravity",
		ModelBucket: AntigravityQuotaBucket3P,
		ResetsAt:    now.Add(2 * time.Hour),
	})
	cooldown.Record("codex", QuotaLimitEvent{
		Runtime:  "codex",
		ResetsAt: now.Add(2 * time.Hour),
	})

	payloadA := []byte(`{"access_token":"tok-a","email":"a@example.com"}`)
	payloadB := []byte(`{"access_token":"tok-b","email":"b@example.com"}`)
	sumA, _ := localworkspace.ParseAntigravityNativeCredential(payloadA)
	store := &stubProviderCredentialStore{data: payloadA, present: true}

	var evicted atomic.Int32
	var afterCalled atomic.Int32
	switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
		Cooldown:     cooldown,
		ResolveStore: func(map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
		EvictResidents: func() error {
			evicted.Add(1)
			return nil
		},
		AfterInvalidated: func(localworkspace.AntigravityCredentialSwitchResult) error {
			afterCalled.Add(1)
			return nil
		},
	})

	// Failed CAS conflict must not evict residents or clear cooldowns.
	_, err := switcher.Switch(context.Background(), localworkspace.AntigravityCredentialSwitchRequest{
		TargetPayload:         payloadB,
		ExpectedPayloadDigest: "wrong-digest",
	})
	if !errors.Is(err, localworkspace.ErrAntigravityCredentialCASConflict) {
		t.Fatalf("conflict err = %v", err)
	}
	if evicted.Load() != 0 || afterCalled.Load() != 0 {
		t.Fatalf("failed switch triggered invalidation: evicted=%d after=%d", evicted.Load(), afterCalled.Load())
	}
	if _, active := cooldown.Active("antigravity:auth:abc:bucket:3p"); !active {
		t.Fatal("failed switch cleared antigravity cooldown")
	}

	// Successful CAS switch evicts residents and clears only antigravity cooldowns.
	res, err := switcher.Switch(context.Background(), localworkspace.AntigravityCredentialSwitchRequest{
		TargetPayload:         payloadB,
		ExpectedPayloadDigest: sumA.PayloadDigest,
	})
	if err != nil || !res.Changed || !res.InvalidatedOK {
		t.Fatalf("Switch = (%+v, %v)", res, err)
	}
	if evicted.Load() != 1 || afterCalled.Load() != 1 {
		t.Fatalf("evicted=%d after=%d, want 1/1", evicted.Load(), afterCalled.Load())
	}
	if _, active := cooldown.Active("antigravity:auth:abc:bucket:3p"); active {
		t.Fatal("antigravity cooldown survived account switch")
	}
	if _, active := cooldown.Active("codex"); !active {
		t.Fatal("unrelated codex cooldown was cleared by antigravity switch")
	}
}

func TestRejectedModelsCustomAntigravityFingerprintAndMonitorCredentialDetection(t *testing.T) {
	// 1. RejectedModels uses custom fingerprint for Antigravity.
	var fp atomic.Value
	fp.Store("keychain-rev-1")
	rejected := NewRejectedModels(nil)
	rejected.SetFingerprint("antigravity", func() string { return fp.Load().(string) })

	diagnostics := []RuntimeDiagnostic{
		{Type: "antigravity", Models: []RuntimeModel{{ID: "claude-opus-4-6"}, {ID: "gemini-4-neon"}}},
	}
	rejected.Reject("antigravity", "claude-opus-4-6")
	filtered := rejected.Filter(diagnostics)
	if len(filtered[0].Models) != 1 || filtered[0].Models[0].ID != "gemini-4-neon" {
		t.Fatalf("filtered before switch = %+v", filtered[0].Models)
	}

	fp.Store("keychain-rev-2")
	if !rejected.Expire() {
		t.Fatal("expected Expire() true when Antigravity Keychain revision changed")
	}
	filteredAfter := rejected.Filter(diagnostics)
	if len(filteredAfter[0].Models) != 2 {
		t.Fatalf("filtered after switch = %+v, want both models restored", filteredAfter[0].Models)
	}

	// 2. MonitorRuntimeDiagnostics detects external Antigravity credential switch and fires OnCredentialsChanged.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var monRev atomic.Value
	monRev.Store("mon-keychain-1")
	credChangedCh := make(chan string, 4)
	discoverCalls := atomic.Int32{}

	initial := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{
			{Type: "antigravity", Status: "ready", ExecutablePath: "/usr/bin/agy", Version: "1.5.26"},
		},
	}
	done := make(chan error, 1)
	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 100,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return monRev.Load().(string)
			},
			OnCredentialsChanged: func(rt string) {
				select {
				case credChangedCh <- rt:
				default:
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				discoverCalls.Add(1)
				return initial, nil
			},
			OnChanged: func(DiscoveryResult) error { return nil },
		})
	}()

	time.Sleep(35 * time.Millisecond)
	monRev.Store("mon-keychain-2")

	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged after external Antigravity credential switch")
	}

	deadline := time.Now().Add(2 * time.Second)
	for discoverCalls.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if discoverCalls.Load() == 0 {
		t.Fatal("expected full discovery refresh after external Antigravity credential change")
	}

	cancel()
	<-done
}

func TestExecutorDefaultModelBucketFailoverEarliestResetAndPartialTextFallback(t *testing.T) {
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	t.Run("subscription_pool_skips_cooling_bucket_profile_and_reports_earliest_reset", func(t *testing.T) {
		root := t.TempDir()
		home1 := filepath.Join(root, "agy-p1")
		home2 := filepath.Join(root, "agy-p2")
		home3 := filepath.Join(root, "agy-p3")

		pool, err := NewSubscriptionPool(filepath.Join(root, SubscriptionAccountsFilename), clock)
		if err != nil {
			t.Fatal(err)
		}
		p1, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "P1", HomeDir: home1, Priority: 1})
		if err != nil {
			t.Fatal(err)
		}
		p2, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "P2", HomeDir: home2, Priority: 2})
		if err != nil {
			t.Fatal(err)
		}
		p3, err := pool.Add(AddSubscriptionProfileInput{Runtime: "antigravity", Label: "P3", HomeDir: home3, Priority: 3})
		if err != nil {
			t.Fatal(err)
		}

		// P2 is already cooling on gemini until now+5m, while 3p remains healthy
		// (so P2's overall status is "ready" and "all" bucket is not cooling).
		p2Reset := now.Add(5 * time.Minute)
		if _, _, err := pool.MarkRateLimitedForBucket(p2.ID, AntigravityQuotaBucketGemini, p2Reset, "gemini cooling"); err != nil {
			t.Fatal(err)
		}

		var mu sync.Mutex
		var triedHomes []string
		executor := Executor{
			SubscriptionPool: pool,
			Now:              clock,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				agyHome := profile.Env["ANTIGRAVITY_HOME"]
				mu.Lock()
				triedHomes = append(triedHomes, agyHome)
				mu.Unlock()
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						if agyHome == home1 {
							outcome <- native.Outcome{
								Status: "failed",
								Error:  "RESOURCE_EXHAUSTED: Gemini quota exhausted, try again in 5 hours",
								Usage:  map[string]native.TokenCount{"gemini-2.5-pro": {Input: 100, Output: 20}},
							}
						} else {
							outcome <- native.Outcome{
								Status: "completed",
								Output: "served:" + filepath.Base(agyHome),
							}
						}
						close(outcome)
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}

		// Default model run (Model==""): P1 fails on gemini-2.5-pro -> failover must skip
		// P2 (cooling on gemini) and pick healthy P3!
		exec1, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			Model:            "",
			Prompt:           "work",
			TaskID:           "op_default_bucket_failover",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		res1 := <-exec1.Result
		if res1.Status != "completed" || res1.SubscriptionProfileID != p3.ID {
			t.Fatalf("expected failover to P3 (%s), got %+v", p3.ID, res1)
		}
		mu.Lock()
		gotHomes := append([]string(nil), triedHomes...)
		mu.Unlock()
		if len(gotHomes) != 2 || gotHomes[0] != home1 || gotHomes[1] != home3 {
			t.Fatalf("triedHomes = %v, want [%s %s] (must skip cooling P2)", gotHomes, home1, home3)
		}

		// Now cool P3 on gemini until now+2h and reset P1 so P1 runs and hits a 5h
		// gemini limit: all 3 profiles are now cooling on gemini only, so EarliestReset
		// must report P2's 5m reset (not P1's 5h reset)!
		if _, _, err := pool.MarkRateLimitedForBucket(p3.ID, AntigravityQuotaBucketGemini, now.Add(2*time.Hour), "gemini cooling"); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.ResetCooldown(p1.ID); err != nil {
			t.Fatal(err)
		}
		execExhausted, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			Model:            antigravityDefaultModelID,
			Prompt:           "work",
			TaskID:           "op_default_bucket_earliest",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		resExhausted := <-execExhausted.Result
		if resExhausted.FailureCode != "rate_limited" || resExhausted.QuotaLimit == nil {
			t.Fatalf("expected rate_limited QuotaLimit, got %+v", resExhausted)
		}
		if resExhausted.QuotaLimit.ModelBucket != AntigravityQuotaBucketGemini || resExhausted.QuotaLimit.FallbackAvailable {
			t.Fatalf("unexpected QuotaLimit metadata: %+v", resExhausted.QuotaLimit)
		}
		if !resExhausted.QuotaLimit.ResetsAt.Equal(p2Reset) {
			t.Fatalf("EarliestReset = %s, want P2 reset %s", resExhausted.QuotaLimit.ResetsAt, p2Reset)
		}

		// Partial streamed text with a healthy fallback available: must NOT retry
		// mid-stream, and must accurately report FallbackAvailable=true.
		if _, err := pool.ResetCooldown(p1.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.ResetCooldown(p3.ID); err != nil {
			t.Fatal(err)
		}
		var partialAttempts atomic.Int32
		partialExecutor := Executor{
			SubscriptionPool: pool,
			Now:              clock,
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
						partialAttempts.Add(1)
						events := make(chan native.Event, 2)
						outcome := make(chan native.Outcome, 1)
						events <- native.Event{Kind: native.EventStatus, TurnID: "turn-partial-1"}
						events <- native.Event{Kind: native.EventText, ID: "msg-1", Body: "partial streamed answer"}
						close(events)
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "RESOURCE_EXHAUSTED: Gemini quota exhausted, try again in 5 hours",
							Usage:  map[string]native.TokenCount{"gemini-2.5-pro": {Input: 80, Output: 15}},
						}
						close(outcome)
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}
		execPartial, err := partialExecutor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			Model:            "",
			Prompt:           "stream",
			TaskID:           "op_pool_partial_fallback",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		resPartial := <-execPartial.Result
		if partialAttempts.Load() != 1 {
			t.Fatalf("partial streamed turn retried unexpectedly: attempts=%d", partialAttempts.Load())
		}
		if resPartial.QuotaLimit == nil || !resPartial.QuotaLimit.FallbackAvailable {
			t.Fatalf("expected FallbackAvailable=true after partial text with healthy fallback, got %+v", resPartial.QuotaLimit)
		}
	})

	t.Run("antigravity_vault_default_model_earliest_reset_and_partial_text_fallback_available", func(t *testing.T) {
		aliceCred := makeFakeAntigravityCredentialJSON(t, "ya29.vault-fb-a", "1//ref-vfb-a", makeFakeIDToken(t, map[string]any{"sub": "sub-vfb-a", "email": "a@vfb.test"}))
		bobCred := makeFakeAntigravityCredentialJSON(t, "ya29.vault-fb-b", "1//ref-vfb-b", makeFakeIDToken(t, map[string]any{"sub": "sub-vfb-b", "email": "b@vfb.test"}))

		store := newFakeAntigravityStore(localworkspace.AntigravityStorageKeychain, aliceCred)
		switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
			ResolveStore:   func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
			Revision:       store.Revision,
			EvictResidents: func() error { return nil },
		})
		vault, err := NewAntigravityVault(AntigravityVaultOptions{
			Switcher: switcher,
			Probe:    store.Probe,
			Now:      clock,
		})
		if err != nil {
			t.Fatal(err)
		}
		aliceSnap, err := vault.SaveCurrent(context.Background(), nil, "Alice")
		if err != nil {
			t.Fatal(err)
		}
		store.SetExternalPayload(bobCred, "rev-bob")
		bobSnap, err := vault.SaveCurrent(context.Background(), nil, "Bob")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := vault.Select(context.Background(), nil, aliceSnap.TargetAccountID, ""); err != nil {
			t.Fatal(err)
		}

		// Cool Bob on gemini until now+5m so both accounts are gemini-limited after Alice fails with 5h.
		bobReset := now.Add(5 * time.Minute)
		if _, _, err := vault.MarkRateLimitedForBucket(bobSnap.TargetAccountID, AntigravityQuotaBucketGemini, bobReset, "bob gemini limit"); err != nil {
			t.Fatal(err)
		}

		execVault := Executor{
			AntigravityVault: vault,
			Now:              clock,
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "RESOURCE_EXHAUSTED: Gemini quota exhausted, try again in 5 hours",
							Usage:  map[string]native.TokenCount{"gemini-2.5-pro": {Input: 60, Output: 10}},
						}
						close(outcome)
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}
		run1, err := execVault.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: t.TempDir(),
			Model:            antigravityDefaultModelID,
			Prompt:           "hello",
			TaskID:           "op_vault_default_earliest",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		res1 := <-run1.Result
		if res1.QuotaLimit == nil || res1.QuotaLimit.ModelBucket != AntigravityQuotaBucketGemini || res1.QuotaLimit.FallbackAvailable {
			t.Fatalf("unexpected vault exhausted QuotaLimit: %+v", res1.QuotaLimit)
		}
		if !res1.QuotaLimit.ResetsAt.Equal(bobReset) {
			t.Fatalf("vault EarliestReset = %s, want Bob 5m reset %s", res1.QuotaLimit.ResetsAt, bobReset)
		}

		// Reset both accounts; now Alice streams partial text before hitting gemini quota
		// while Bob is healthy -> Vault switches to Bob, does not retry mid-stream, and
		// sets FallbackAvailable=true.
		if _, err := vault.ResetCooldown(context.Background(), nil, aliceSnap.TargetAccountID); err != nil {
			t.Fatal(err)
		}
		if _, err := vault.ResetCooldown(context.Background(), nil, bobSnap.TargetAccountID); err != nil {
			t.Fatal(err)
		}
		var vaultPartialAttempts atomic.Int32
		execVaultPartial := Executor{
			AntigravityVault: vault,
			Now:              clock,
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
						vaultPartialAttempts.Add(1)
						events := make(chan native.Event, 2)
						outcome := make(chan native.Outcome, 1)
						events <- native.Event{Kind: native.EventStatus, TurnID: "turn-vault-partial"}
						events <- native.Event{Kind: native.EventText, ID: "msg-vault-1", Body: "partial text already emitted"}
						close(events)
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "RESOURCE_EXHAUSTED: Gemini quota exhausted, try again in 5 hours",
							Usage:  map[string]native.TokenCount{"gemini-2.5-pro": {Input: 60, Output: 10}},
						}
						close(outcome)
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}
		run2, err := execVaultPartial.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: t.TempDir(),
			Model:            "",
			Prompt:           "hello",
			TaskID:           "op_vault_partial_fallback",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		res2 := <-run2.Result
		if vaultPartialAttempts.Load() != 1 {
			t.Fatalf("expected 1 attempt when partial text was emitted, got %d", vaultPartialAttempts.Load())
		}
		if res2.QuotaLimit == nil || !res2.QuotaLimit.FallbackAvailable {
			t.Fatalf("expected FallbackAvailable=true after vault switched on partial text, got %+v", res2.QuotaLimit)
		}
		afterSnap, err := vault.List(context.Background(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if afterSnap.CurrentAccount.AccountID != bobSnap.TargetAccountID {
			t.Fatalf("expected active account switched to Bob (%s), got %+v", bobSnap.TargetAccountID, afterSnap.CurrentAccount)
		}
	})
}

func TestAntigravityQuotaCooldownSurvivesRoutineOAuthTokenRefresh(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 44, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	root := t.TempDir()
	userHome := t.TempDir()
	appDataDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	cacheDir := filepath.Join(appDataDir, "cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Force file_store mode deterministically regardless of host OS/Keychain.
	if err := os.WriteFile(filepath.Join(cacheDir, localworkspace.AntigravityKeyringUnavailableFile), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(appDataDir, "antigravity-oauth-token")
	writeToken := func(accessToken, refreshToken, email, expiry string) {
		t.Helper()
		payload := `{"access_token":"` + accessToken + `","refresh_token":"` + refreshToken + `","id_token_email":"` + email + `","expiry":"` + expiry + `"}`
		tmpPath := tokenPath + ".tmp"
		if err := os.WriteFile(tmpPath, []byte(payload), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpPath, tokenPath); err != nil {
			t.Fatal(err)
		}
	}
	writeToken("ya29.token-1", "1//refresh-alice", "alice@example.com", "2026-12-09T11:00:00Z")

	env := map[string]string{
		"HOME":                             userHome,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}

	tracker := NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
	executor := Executor{
		QuotaCooldown: tracker,
		Now:           clock,
		// Leave AntigravityCredentialFingerprint nil to exercise the real default.
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					call := backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if call == 1 {
						outcome <- native.Outcome{
							Status:      "failed",
							FailureCode: "rate_limited",
							Error:       "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 33m27s.",
							Diagnostics: native.RuntimeFailureDiagnostics{Code: "RESOURCE_EXHAUSTED"},
						}
					} else {
						outcome <- native.Outcome{Status: "completed", Output: "ok"}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	run := func(taskID string) Result {
		t.Helper()
		exec, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			Environment:      env,
			Model:            "gemini-4-neon",
			Prompt:           "dispatch subtasks",
			TaskID:           taskID,
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(%s): %v", taskID, err)
		}
		return <-exec.Result
	}

	// 1. First run hits Gemini quota limit and enters cooldown.
	res1 := run("op-1")
	if res1.Status != "failed" || res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
		t.Fatalf("run 1 = %+v, want initial failed rate_limited", res1)
	}
	if res1.QuotaLimit == nil || res1.QuotaLimit.ModelBucket != AntigravityQuotaBucketGemini {
		t.Fatalf("run 1 QuotaLimit = %+v, want gemini bucket", res1.QuotaLimit)
	}

	// 2. Routine OAuth access_token + expiry refresh for the SAME account must NOT
	// invalidate the active cooldown or trigger MonitorRuntimeDiagnostics OnCredentialsChanged.
	writeToken("ya29.token-2-refreshed", "1//refresh-alice", "alice@example.com", "2026-12-09T12:00:00Z")

	res2 := run("op-2")
	if res2.Status != "failed" || res2.FailureCode != "rate_limited" || !res2.CooldownBlocked {
		t.Fatalf("run 2 after routine OAuth refresh = %+v, want CooldownBlocked=true", res2)
	}
	if backendCalls.Load() != 1 {
		t.Fatalf("backendCalls = %d after routine OAuth refresh, want 1 (must stay blocked by cooldown)", backendCalls.Load())
	}

	// 3. MonitorRuntimeDiagnostics with default fingerprint must NOT fire OnCredentialsChanged
	// on a routine access_token/expiry refresh, and MUST fire when the account email switches.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	credChangedCh := make(chan string, 4)
	initial := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{
			{Type: "antigravity", Status: "ready", ExecutablePath: "/usr/bin/agy", Version: "1.5.27"},
		},
	}
	done := make(chan error, 1)
	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			OnCredentialsChanged: func(rt string) {
				select {
				case credChangedCh <- rt:
				default:
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				return initial, nil
			},
			OnChanged: func(DiscoveryResult) error { return nil },
		})
	}()

	time.Sleep(35 * time.Millisecond)
	writeToken("ya29.token-3-refreshed", "1//refresh-alice", "alice@example.com", "2026-12-09T13:00:00Z")
	select {
	case rt := <-credChangedCh:
		t.Fatalf("OnCredentialsChanged(%q) fired on routine OAuth access_token refresh", rt)
	case <-time.After(75 * time.Millisecond):
	}

	// 4. Switching to a DIFFERENT account immediately clears/bypasses cooldown and fires OnCredentialsChanged.
	writeToken("ya29.token-bob", "1//refresh-bob", "bob@example.com", "2026-12-09T13:00:00Z")
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged after real account switch")
	}

	res3 := run("op-3")
	if res3.Status != "completed" || res3.Output != "ok" {
		t.Fatalf("run 3 after real account switch = %+v, want completed", res3)
	}
	if backendCalls.Load() != 2 {
		t.Fatalf("backendCalls = %d after real account switch, want 2", backendCalls.Load())
	}

	cancel()
	<-done
}
