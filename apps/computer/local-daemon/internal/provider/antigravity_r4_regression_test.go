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
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestMonitorRuntimeDiagnosticsSkippedReadyTickPreservesAdoptedBAndFreshProbeConfirmsOrInvalidates(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	now := time.Now().UTC()
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	makeAntigravityDiag := func(email, keyHash string, checkedAt time.Time) RuntimeDiagnostic {
		return RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.26",
			CheckedAt:                checkedAt,
			ExecutablePath:           "/usr/bin/agy-locked",
			AccountEmail:             email,
			AccountKeyHash:           keyHash,
			AccountIdentityKnown:     true,
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
			Models:                   []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
		}
	}
	makeCodexDiag := func(status string, checkedAt time.Time) RuntimeDiagnostic {
		return RuntimeDiagnostic{
			Type:           "codex",
			Status:         status,
			Protocol:       "app-server",
			Version:        "0.120.0",
			CheckedAt:      checkedAt,
			ExecutablePath: "/usr/bin/codex",
		}
	}

	initialAgy := makeAntigravityDiag("account-a@example.com", "hash-account-a", now)
	initialCodex := makeCodexDiag("not_installed", now)
	initialCodex.ExecutablePath = ""
	initial := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{initialAgy, initialCodex},
		Installations: map[string]RuntimeDiagnostic{
			"antigravity": initialAgy,
		},
	}

	// Pre-adopt wrapper B and record B's active cooldown at generation 0 -> 1.
	specA := OperationSpec{Provider: "antigravity", AccountKeyHash: "hash-account-a"}
	baseScope := quotaCooldownBaseScopeKey(specA, "unchanged-host-fp")
	scopeB3P := quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fp", "hash-account-b", AntigravityQuotaBucket3P)
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity",
		baseScope,
		"hash-account-a",
		"hash-account-b",
		"",
		true,
		scopeB3P,
		QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucket3P,
			AccountEmail:         "",
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		},
		0,
	); !applied {
		t.Fatal("failed to pre-adopt wrapper B")
	}

	var (
		agyPhase        atomic.Int32
		agyDiscoverHits atomic.Int32
		codexReady      atomic.Bool
	)
	refreshRuntimeCh := make(chan string, 4)
	credChangedCh := make(chan string, 8)
	publishedCh := make(chan DiscoveryResult, 16)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity", "codex"}},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 2,
			// Large ReadyRefreshInterval mirrors the production 15m throttle so
			// routine ticks skip healthy ready Antigravity while still probing
			// non-ready codex.
			ReadyRefreshInterval: 10 * time.Minute,
			RefreshRuntime:       refreshRuntimeCh,
			QuotaCooldown:        tracker,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			OnCredentialsChanged: func(rt string) {
				tracker.ClearRuntime(rt)
				credChangedCh <- rt
			},
			Discover: func(_ context.Context, opts DiscoveryOptions) (DiscoveryResult, error) {
				ts := time.Now().UTC()
				var diags []RuntimeDiagnostic
				targets := opts.Runtimes
				if len(targets) == 0 {
					targets = []string{"antigravity", "codex"}
				}
				for _, rt := range targets {
					switch rt {
					case "antigravity":
						agyDiscoverHits.Add(1)
						switch agyPhase.Load() {
						case 1:
							diags = append(diags, makeAntigravityDiag("", "hash-account-b", ts))
						case 2:
							diags = append(diags, makeAntigravityDiag("", "hash-account-c", ts))
						case 3:
							diags = append(diags, makeAntigravityDiag("account-a@example.com", "hash-account-a", ts))
						default:
							diags = append(diags, makeAntigravityDiag("account-a@example.com", "hash-account-a", ts))
						}
					case "codex":
						if codexReady.Load() {
							diags = append(diags, makeCodexDiag("ready", ts))
						} else {
							diag := makeCodexDiag("not_installed", ts)
							diag.ExecutablePath = ""
							diags = append(diags, diag)
						}
					}
				}
				return DiscoveryResult{
					Diagnostics:   diags,
					Installations: InstallationsFromDiagnostics(diags),
				}, nil
			},
			OnChanged: func(result DiscoveryResult) error {
				if agy := findRuntimeDiagnostic(result.Diagnostics, "antigravity"); agy != nil && !agy.AccountObservationCached {
					tracker.ConfirmObservedAccount("antigravity", agy.AccountKeyHash)
				}
				publishedCh <- result
				return nil
			},
		})
	}()

	// 1. Trigger a codex state change while Antigravity is skipped on routine +
	// scheduled full ticks. Even though OnChanged publishes a snapshot carrying
	// cached stale A for Antigravity, B's adopted identity and cooldown MUST stay intact.
	codexReady.Store(true)
	select {
	case res := <-publishedCh:
		agy := findRuntimeDiagnostic(res.Diagnostics, "antigravity")
		if agy == nil {
			t.Fatal("missing antigravity diagnostic in codex-triggered publish")
		}
		if !agy.AccountObservationCached {
			t.Fatalf("expected antigravity diagnostic to be marked AccountObservationCached=true on skipped tick, got %+v", agy)
		}
		if agy.AccountKeyHash != "hash-account-a" {
			t.Fatalf("skipped-tick antigravity hash = %q, want cached hash-account-a", agy.AccountKeyHash)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for codex-triggered publish during skipped antigravity ticks")
	}
	// Let multiple additional skipped ticks elapse without probing Antigravity.
	time.Sleep(80 * time.Millisecond)
	if agyDiscoverHits.Load() != 0 {
		t.Fatalf("antigravity was unexpectedly probed %d times during skipped ready ticks", agyDiscoverHits.Load())
	}
	select {
	case rt := <-credChangedCh:
		t.Fatalf("OnCredentialsChanged(%q) fired on skipped/cached Antigravity tick", rt)
	default:
	}
	if tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after skipped ticks = %d, want 1", tracker.Generation("antigravity"))
	}
	if !tracker.MatchesObservedAccount("antigravity", "hash-account-b") {
		t.Fatal("skipped tick cleared adopted wrapper B identity")
	}
	if cd, active := tracker.Active(scopeB3P); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
		t.Fatalf("B cooldown after skipped ticks = (%+v, active=%v), want preserved active cooldown", cd, active)
	}

	// 2. Now run a FRESH Antigravity probe confirming B -> must preserve B's cooldown
	// and generation while marking the observation fresh (AccountObservationCached=false).
	agyPhase.Store(1)
	refreshRuntimeCh <- "antigravity"
	select {
	case res := <-publishedCh:
		agy := findRuntimeDiagnostic(res.Diagnostics, "antigravity")
		if agy == nil || agy.AccountObservationCached || agy.AccountKeyHash != "hash-account-b" {
			t.Fatalf("fresh B publish = %+v, want fresh hash-account-b", agy)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fresh B confirmation")
	}
	select {
	case rt := <-credChangedCh:
		t.Fatalf("OnCredentialsChanged(%q) fired while fresh probe confirmed B", rt)
	case <-time.After(40 * time.Millisecond):
	}
	if tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after fresh B confirmation = %d, want 1", tracker.Generation("antigravity"))
	}
	if _, active := tracker.Active(scopeB3P); !active {
		t.Fatal("B cooldown was cleared when fresh probe confirmed B")
	}

	// 3. Now run a FRESH Antigravity probe observing C -> must invalidate B cleanly.
	agyPhase.Store(2)
	refreshRuntimeCh <- "antigravity"
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged on fresh probe C")
	}
	select {
	case res := <-publishedCh:
		agy := findRuntimeDiagnostic(res.Diagnostics, "antigravity")
		if agy == nil || agy.AccountObservationCached || agy.AccountKeyHash != "hash-account-c" {
			t.Fatalf("fresh C publish = %+v, want fresh hash-account-c", agy)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fresh C publish")
	}
	if tracker.Generation("antigravity") != 2 {
		t.Fatalf("generation after fresh C switch = %d, want 2", tracker.Generation("antigravity"))
	}
	if _, active := tracker.Active(scopeB3P); active {
		t.Fatal("B cooldown survived fresh probe switch to C")
	}

	// 4. Adopt unconfirmed D from C, verify skipped ticks keep D intact, then run
	// a fresh probe genuinely reverting to A -> must invalidate D cleanly.
	scopeD3P := quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fp", "hash-account-d", AntigravityQuotaBucket3P)
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity",
		baseScope,
		"hash-account-c",
		"hash-account-d",
		"",
		true,
		scopeD3P,
		QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucket3P,
			AccountEmail:         "",
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		},
		2,
	); !applied {
		t.Fatal("failed to pre-adopt account D")
	}
	time.Sleep(60 * time.Millisecond)
	if _, active := tracker.Active(scopeD3P); !active {
		t.Fatal("skipped ticks cleared adopted account D cooldown")
	}

	agyPhase.Store(3)
	refreshRuntimeCh <- "antigravity"
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged on fresh revert to A = %q, want antigravity", rt)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged on fresh probe reverting to A")
	}
	select {
	case res := <-publishedCh:
		agy := findRuntimeDiagnostic(res.Diagnostics, "antigravity")
		if agy == nil || agy.AccountObservationCached || agy.AccountKeyHash != "hash-account-a" {
			t.Fatalf("fresh revert-to-A publish = %+v, want fresh hash-account-a", agy)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fresh revert-to-A publish")
	}
	if _, active := tracker.Active(scopeD3P); active {
		t.Fatal("adopted D cooldown survived fresh revert to A")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestAntigravityObservationAcceptedRejectsRetainedTransientAndSkippedProbes(t *testing.T) {
	t.Parallel()
	prevReady := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		AccountKeyHash: "hash-a",
		Models:         []RuntimeModel{{ID: "gemini-4-neon"}},
	}
	if antigravityObservationAccepted([]RuntimeDiagnostic{prevReady}, []RuntimeDiagnostic{prevReady}, []string{"codex"}) {
		t.Fatal("unprobed antigravity must not be treated as a fresh accepted observation")
	}
	timedOutRaw := RuntimeDiagnostic{
		Type:              "antigravity",
		Status:            "error",
		authProbeFailed:   true,
		authProbeTimedOut: true,
	}
	degradedRetained := prevReady
	degradedRetained.authProbeDegraded = true
	if antigravityObservationAccepted([]RuntimeDiagnostic{timedOutRaw}, []RuntimeDiagnostic{degradedRetained}, []string{"antigravity"}) {
		t.Fatal("timed-out probe retained as degraded ready must not be treated as fresh accepted observation")
	}
	emptyModelsRaw := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		AccountKeyHash: "hash-a",
	}
	if antigravityObservationAccepted([]RuntimeDiagnostic{emptyModelsRaw}, []RuntimeDiagnostic{prevReady}, []string{"antigravity"}) {
		t.Fatal("transient empty-catalog probe retained as previous ready must not be treated as fresh accepted observation")
	}
	freshReady := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		AccountKeyHash: "hash-b",
		Models:         []RuntimeModel{{ID: "gemini-4-neon"}},
	}
	if !antigravityObservationAccepted([]RuntimeDiagnostic{freshReady}, []RuntimeDiagnostic{freshReady}, []string{"antigravity"}) {
		t.Fatal("fresh accepted ready probe must be treated as fresh accepted observation")
	}
	if !antigravityObservationAccepted([]RuntimeDiagnostic{freshReady}, []RuntimeDiagnostic{freshReady}, nil) {
		t.Fatal("full discovery fresh ready probe must be treated as fresh accepted observation")
	}
}

func TestExecutorConcurrentWrapperBPreAdoption429sMergeBucketsWhileRejectingStaleAAndStaleSuccess(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	root := t.TempDir()
	runtimeHomeRoot := filepath.Join(root, "runtime-homes")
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
	hostPayload := testAntigravityOAuthPayload(t, "host-a@example.com", "ya29.host-a", "1//host-a")
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostPayload), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapperAPayload := testAntigravityOAuthPayload(t, "account-a@example.com", "ya29.wrapper-a", "1//wrapper-a")
	wrapperAIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperAPayload))
	if !ok || wrapperAIdentity.AccountKeyHash == "" {
		t.Fatalf("ParseAntigravityPublicIdentity(wrapperA) = (%+v, ok=%v)", wrapperAIdentity, ok)
	}
	wrapperBPayload := testAntigravityEmailLessOAuthPayload(t, "sub-wrapper-b-concurrent", "ya29.wrapper-b", "1//wrapper-b")
	wrapperBIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperBPayload))
	if !ok || wrapperBIdentity.AccountKeyHash == "" {
		t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v)", wrapperBIdentity, ok)
	}

	tracker := NewQuotaCooldownTracker(clock)
	started := make(chan string, 4)
	releaseB3P := make(chan struct{})
	releaseRest := make(chan struct{})
	var backendCalls atomic.Int32

	executor := Executor{
		RuntimeHomeRoot: runtimeHomeRoot,
		QuotaCooldown:   tracker,
		Now:             clock,
		AntigravityCredentialFingerprint: func(map[string]string) string {
			return "unchanged-host-fp"
		},
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, prompt string, runSpec native.RunSpec) (*native.Run, error) {
					backendCalls.Add(1)
					appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
					if err := os.MkdirAll(appDataDir, 0o700); err != nil {
						return nil, err
					}
					payload := wrapperBPayload
					if prompt == "op-stale-a-429" {
						payload = wrapperAPayload
					}
					if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(payload), 0o600); err != nil {
						return nil, err
					}
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					go func() {
						started <- prompt
						switch prompt {
						case "op-b-3p-429":
							<-releaseB3P
							outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
						case "op-b-catchall-429":
							<-releaseRest
							outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 3h."}
						case "op-stale-a-429":
							<-releaseRest
							outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 4h."}
						case "op-b-stale-success":
							<-releaseRest
							outcome <- native.Outcome{Status: "completed", Output: "ok"}
						default:
							outcome <- native.Outcome{Status: "completed", Output: "unexpected"}
						}
						close(outcome)
					}()
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	baseSpec := OperationSpec{
		OperationKind:        "run.start",
		Provider:             "antigravity",
		ExecutablePath:       "/usr/bin/agy-locked",
		WorkingDirectory:     root,
		Environment:          env,
		AccountEmail:         "account-a@example.com",
		AccountKeyHash:       wrapperAIdentity.AccountKeyHash,
		AccountIdentityKnown: true,
		TenantID:             "ten-1",
		OwnerActorID:         "act-1",
		AgentID:              "agt-1",
	}

	// Start all 4 operations concurrently at pre-adoption generation G=0.
	specB3P := baseSpec
	specB3P.Model, specB3P.Prompt, specB3P.TaskID, specB3P.ScopeID = "claude-opus-4-6", "op-b-3p-429", "op_b_3p", "scope-b-3p"
	specBAll := baseSpec
	specBAll.Model, specBAll.DefaultModel, specBAll.Prompt, specBAll.TaskID, specBAll.ScopeID = "", "", "op-b-catchall-429", "op_b_all", "scope-b-all"
	specA429 := baseSpec
	specA429.Model, specA429.Prompt, specA429.TaskID, specA429.ScopeID = "gemini-4-neon", "op-stale-a-429", "op_a_429", "scope-a-429"
	specBSuc := baseSpec
	specBSuc.Model, specBSuc.Prompt, specBSuc.TaskID, specBSuc.ScopeID = "claude-opus-4-6", "op-b-stale-success", "op_b_ok", "scope-b-ok"

	execB3P, err := executor.Start(context.Background(), specB3P, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-b-3p-429): %v", err)
	}
	execBAll, err := executor.Start(context.Background(), specBAll, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-b-catchall-429): %v", err)
	}
	execA429, err := executor.Start(context.Background(), specA429, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-stale-a-429): %v", err)
	}
	execBSuc, err := executor.Start(context.Background(), specBSuc, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Start(op-b-stale-success): %v", err)
	}
	for range 4 {
		<-started
	}

	// 1. opB3P finishes first -> adopts B (generation 0 -> 1) and records B's 3p cooldown.
	close(releaseB3P)
	resB3P := <-execB3P.Result
	if resB3P.FailureCode != "rate_limited" || resB3P.CooldownBlocked || resB3P.AccountEmail != "" || !resB3P.AccountIdentityKnown {
		t.Fatalf("resB3P = %+v, want initial 3p 429 with empty authoritative email", resB3P)
	}
	if tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after first adoption = %d, want 1", tracker.Generation("antigravity"))
	}

	// 2. Release concurrent gen-0 opBAll (same-scope same-B catch-all 429), opA429 (stale A),
	// and opBSuc (stale gen-0 success) simultaneously under -race.
	close(releaseRest)
	var (
		resBAll Result
		resA429 Result
		resBSuc Result
		wg      sync.WaitGroup
	)
	wg.Add(3)
	go func() { defer wg.Done(); resBAll = <-execBAll.Result }()
	go func() { defer wg.Done(); resA429 = <-execA429.Result }()
	go func() { defer wg.Done(); resBSuc = <-execBSuc.Result }()
	wg.Wait()

	if resBAll.FailureCode != "rate_limited" || resBAll.QuotaLimit == nil || resBAll.QuotaLimit.ModelBucket != AntigravityQuotaBucketAll {
		t.Fatalf("resBAll = %+v, want catch-all 429", resBAll)
	}
	if resA429.FailureCode != "rate_limited" || resBSuc.Status != "completed" {
		t.Fatalf("unexpected concurrent outcomes: resA429=%+v resBSuc=%+v", resA429, resBSuc)
	}
	if tracker.Generation("antigravity") != 1 {
		t.Fatalf("generation after concurrent completions = %d, want 1", tracker.Generation("antigravity"))
	}

	// Both B's 3p AND catch-all buckets MUST be active, while stale A MUST be rejected.
	keyB3P := quotaCooldownScopeKeyWithIdentity(baseSpec, "unchanged-host-fp", wrapperBIdentity.AccountKeyHash, AntigravityQuotaBucket3P)
	keyBAll := quotaCooldownScopeKeyWithIdentity(baseSpec, "unchanged-host-fp", wrapperBIdentity.AccountKeyHash, AntigravityQuotaBucketAll)
	keyAGemini := quotaCooldownScopeKeyWithIdentity(baseSpec, "unchanged-host-fp", wrapperAIdentity.AccountKeyHash, AntigravityQuotaBucketGemini)

	if cd, active := tracker.Active(keyB3P); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
		t.Fatalf("B 3p cooldown = (%+v, active=%v), want active with empty known identity", cd, active)
	}
	if cd, active := tracker.Active(keyBAll); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
		t.Fatalf("B catch-all cooldown = (%+v, active=%v), want active merged cooldown", cd, active)
	}
	if _, active := tracker.Active(keyAGemini); active {
		t.Fatal("stale gen-0 account A 429 unexpectedly recorded cooldown after B adoption")
	}

	// Immediate retries on BOTH 3p AND gemini (covered by merged catch-all bucket) MUST fast-fail!
	for _, retryModel := range []string{"claude-opus-4-6", "gemini-4-neon"} {
		retrySpec := baseSpec
		retrySpec.Model = retryModel
		retrySpec.Prompt = "retry-" + retryModel
		retrySpec.TaskID = "op_retry_" + retryModel
		retrySpec.ScopeID = "scope-retry-" + retryModel
		execRetry, err := executor.Start(context.Background(), retrySpec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(retry %s): %v", retryModel, err)
		}
		resRetry := <-execRetry.Result
		if !resRetry.CooldownBlocked || resRetry.FailureCode != "rate_limited" || resRetry.AccountEmail != "" || !resRetry.AccountIdentityKnown {
			t.Fatalf("retry(%s) = %+v, want CooldownBlocked with empty authoritative email", retryModel, resRetry)
		}
	}
	if backendCalls.Load() != 4 {
		t.Fatalf("backendCalls = %d, want 4 (both retries must fast-fail without launching subprocesses)", backendCalls.Load())
	}
}

func TestQuotaCooldownTrackerAdoptionLineageAndConfirmedAliasBounds(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	// Advance to generation G=1 first so we can test older < adoptedFromGen (gen 0).
	tracker.ClearRuntime("antigravity")
	genBefore := tracker.Generation("antigravity")
	if genBefore != 1 {
		t.Fatalf("initial cleared generation = %d, want 1", genBefore)
	}

	specA := OperationSpec{Provider: "antigravity", AccountKeyHash: "hash-a"}
	baseScope := quotaCooldownBaseScopeKey(specA, "host-fp-1")
	keyB3P := quotaCooldownScopeKeyWithIdentity(specA, "host-fp-1", "hash-b", AntigravityQuotaBucket3P)
	keyBGemini := quotaCooldownScopeKeyWithIdentity(specA, "host-fp-1", "hash-b", AntigravityQuotaBucketGemini)
	keyBAll := quotaCooldownScopeKeyWithIdentity(specA, "host-fp-1", "hash-b", AntigravityQuotaBucketAll)
	keyA3P := quotaCooldownScopeKeyWithIdentity(specA, "host-fp-1", "hash-a", AntigravityQuotaBucket3P)
	keyBOtherScope := quotaCooldownScopeKeyWithIdentity(specA, "host-fp-other", "hash-b", AntigravityQuotaBucketGemini)

	// Adopt B from gen 1 -> gen 2 with 3p bucket cooldown.
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity", baseScope, "hash-a", "hash-b", "", true, keyB3P,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P, AccountIdentityKnown: true, ResetsAt: now.Add(2 * time.Hour)},
		genBefore,
	); !applied {
		t.Fatal("failed to adopt B from gen 1 -> 2")
	}

	// Same-scope same-B RecordIfGeneration from adoptedFromGen (1) MUST merge Gemini bucket.
	if _, _, applied := tracker.RecordIfGeneration(
		keyBGemini,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini, AccountIdentityKnown: true, ResetsAt: now.Add(3 * time.Hour)},
		"antigravity",
		genBefore,
	); !applied {
		t.Fatal("same-scope same-B RecordIfGeneration from adoptedFromGen was rejected")
	}
	// Stale A from adoptedFromGen MUST be rejected.
	if _, _, applied := tracker.RecordIfGeneration(
		keyA3P,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P, ResetsAt: now.Add(3 * time.Hour)},
		"antigravity",
		genBefore,
	); applied {
		t.Fatal("stale A RecordIfGeneration from adoptedFromGen was unexpectedly applied")
	}
	// Different scope same-B from adoptedFromGen MUST be rejected.
	if _, _, applied := tracker.RecordIfGeneration(
		keyBOtherScope,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini, ResetsAt: now.Add(3 * time.Hour)},
		"antigravity",
		genBefore,
	); applied {
		t.Fatal("different-scope same-B RecordIfGeneration from adoptedFromGen was unexpectedly applied")
	}
	// Older generation (< adoptedFromGen, i.e. 0) MUST be rejected even for same-scope same-B.
	if _, _, applied := tracker.RecordIfGeneration(
		keyBAll,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketAll, ResetsAt: now.Add(3 * time.Hour)},
		"antigravity",
		genBefore-1,
	); applied {
		t.Fatal("older generation (< adoptedFromGen) RecordIfGeneration was unexpectedly applied")
	}
	// Stale ClearIfGeneration from adoptedFromGen MUST ALWAYS be rejected (even for same-scope same-B!).
	if tracker.ClearIfGeneration(keyB3P, "antigravity", genBefore) {
		t.Fatal("stale ClearIfGeneration from adoptedFromGen unexpectedly cleared B cooldown")
	}
	if _, active := tracker.Active(keyB3P); !active {
		t.Fatal("B 3p cooldown missing after rejected ClearIfGeneration")
	}

	// Confirm B: must retain hash-a -> hash-b lookup alias AND adoption lineage for gen 1 -> 2.
	if !tracker.ConfirmObservedAccount("antigravity", "hash-b") {
		t.Fatal("ConfirmObservedAccount(hash-b) returned false")
	}
	resolvedHash, resolvedEmail, resolvedKnown, adopted, resolvedGen := tracker.resolveObservedIdentity("antigravity", baseScope, "hash-a")
	if resolvedHash != "hash-b" || resolvedEmail != "" || !resolvedKnown || !adopted || resolvedGen != genBefore+1 {
		t.Fatalf("resolveObservedIdentity(hash-a after B confirm) = (%q, %q, known=%v, adopted=%v, gen=%d), want hash-b",
			resolvedHash, resolvedEmail, resolvedKnown, adopted, resolvedGen)
	}
	// Confirming B also preserves gen-1 same-B merge for an in-flight catch-all 429.
	if _, _, applied := tracker.RecordIfGeneration(
		keyBAll,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketAll, AccountIdentityKnown: true, ResetsAt: now.Add(4 * time.Hour)},
		"antigravity",
		genBefore,
	); !applied {
		t.Fatal("same-scope same-B RecordIfGeneration from adoptedFromGen failed after B confirmation")
	}
	// Different baseScope MUST NOT match the retained hash-a -> hash-b alias.
	if gotHash, _, _, gotAdopted, _ := tracker.resolveObservedIdentity("antigravity", quotaCooldownBaseScopeKey(specA, "host-fp-other"), "hash-a"); gotAdopted || gotHash != "hash-a" {
		t.Fatalf("other baseScope unexpectedly matched confirmed alias: hash=%q adopted=%v", gotHash, gotAdopted)
	}

	// Subsequent switch B -> C via ClearRuntime clears BOTH the alias and adoption lineage.
	tracker.ClearRuntime("antigravity")
	if gotHash, _, _, gotAdopted, _ := tracker.resolveObservedIdentity("antigravity", baseScope, "hash-a"); gotAdopted || gotHash != "hash-a" {
		t.Fatalf("confirmed alias survived ClearRuntime: hash=%q adopted=%v", gotHash, gotAdopted)
	}
	if _, _, applied := tracker.RecordIfGeneration(
		keyB3P,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P, ResetsAt: now.Add(2 * time.Hour)},
		"antigravity",
		genBefore,
	); applied {
		t.Fatal("stale adoptedFromGen 429 was applied after B -> C ClearRuntime")
	}
	if _, _, applied := tracker.RecordIfGeneration(
		keyB3P,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P, ResetsAt: now.Add(2 * time.Hour)},
		"antigravity",
		genBefore+1,
	); applied {
		t.Fatal("stale adoptedToGen 429 was applied after B -> C ClearRuntime")
	}

	// Also verify live adoption replacing confirmed B -> C clears the old hash-a alias
	// and supersedes hash-b -> hash-c cleanly.
	genBeforeB2 := tracker.Generation("antigravity")
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity", baseScope, "hash-a", "hash-b", "", true, keyB3P,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P, AccountIdentityKnown: true, ResetsAt: now.Add(2 * time.Hour)},
		genBeforeB2,
	); !applied {
		t.Fatal("failed to re-adopt B")
	}
	if !tracker.ConfirmObservedAccount("antigravity", "hash-b") {
		t.Fatal("failed to confirm B before C adoption")
	}
	keyC3P := quotaCooldownScopeKeyWithIdentity(specA, "host-fp-1", "hash-c", AntigravityQuotaBucket3P)
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity", baseScope, "hash-a", "hash-c", "c@example.com", true, keyC3P,
		QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucket3P, AccountEmail: "c@example.com", AccountIdentityKnown: true, ResetsAt: now.Add(2 * time.Hour)},
		genBeforeB2+1,
	); !applied {
		t.Fatal("failed to adopt C after confirmed B")
	}
	if gotHash, _, _, gotAdopted, _ := tracker.resolveObservedIdentity("antigravity", baseScope, "hash-a"); gotAdopted || gotHash != "hash-a" {
		t.Fatalf("stale hash-a alias survived C replacing confirmed B: hash=%q adopted=%v", gotHash, gotAdopted)
	}
	if gotHash, _, _, gotAdopted, _ := tracker.resolveObservedIdentity("antigravity", baseScope, "hash-b"); !gotAdopted || gotHash != "hash-c" {
		t.Fatalf("hash-b -> hash-c alias missing after C replaced confirmed B: hash=%q adopted=%v", gotHash, gotAdopted)
	}
}
