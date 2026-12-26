package provider

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func testAntigravityEmailLessOAuthPayload(t *testing.T, subject, accessToken, refreshToken string) string {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(map[string]string{
		"sub": subject,
	})
	if err != nil {
		t.Fatal(err)
	}
	idToken := header + "." + base64.RawURLEncoding.EncodeToString(claims) + ".raw-id-token-sig-secret"
	raw, err := json.Marshal(map[string]string{
		"access_token":  accessToken,
		"refresh_token": refreshToken,
		"id_token":      idToken,
		"token_type":    "Bearer",
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestMonitorRuntimeDiagnosticsDetectsWrapperSwitchToEmailLessAccountWithUnchangedHost(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	makeResult := func(email, keyHash string) DiscoveryResult {
		diag := RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.26",
			ExecutablePath:           "/usr/bin/agy-locked",
			AccountEmail:             email,
			AccountKeyHash:           keyHash,
			AccountIdentityKnown:     true,
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
			Models:                   []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
		}
		return DiscoveryResult{
			Diagnostics:   []RuntimeDiagnostic{diag},
			Installations: map[string]RuntimeDiagnostic{"antigravity": diag},
		}
	}

	initial := makeResult("account-a@example.com", "hash-wrapper-account-a")
	var phase atomic.Int32
	credChangedCh := make(chan string, 8)
	publishedCh := make(chan RuntimeDiagnostic, 8)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			// Host ~/.gemini stays completely unchanged across all wrapper switches.
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fingerprint"
			},
			OnCredentialsChanged: func(rt string) {
				select {
				case credChangedCh <- rt:
				default:
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				switch phase.Load() {
				case 1:
					return makeResult("", "hash-wrapper-account-b"), nil
				case 2:
					return makeResult("", "hash-wrapper-account-c"), nil
				default:
					return initial, nil
				}
			},
			OnChanged: func(result DiscoveryResult) error {
				if len(result.Diagnostics) > 0 {
					publishedCh <- result.Diagnostics[0]
				}
				return nil
			},
		})
	}()

	// 1. Switch A (email) -> B (email-less) with unchanged host, CLI version, and status=ready.
	phase.Store(1)
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged on wrapper switch A -> email-less B")
	}
	select {
	case diag := <-publishedCh:
		if diag.AccountEmail != "" || !diag.AccountIdentityKnown || diag.AccountKeyHash != "hash-wrapper-account-b" {
			t.Fatalf("published B diag = %+v, want empty email + known + hash-wrapper-account-b", diag)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnChanged on wrapper switch A -> email-less B")
	}

	// 2. Switch email-less B -> email-less C with unchanged host, CLI version, and status=ready.
	phase.Store(2)
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged on wrapper switch email-less B -> email-less C")
	}
	select {
	case diag := <-publishedCh:
		if diag.AccountEmail != "" || !diag.AccountIdentityKnown || diag.AccountKeyHash != "hash-wrapper-account-c" {
			t.Fatalf("published C diag = %+v, want empty email + known + hash-wrapper-account-c", diag)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnChanged on wrapper switch email-less B -> email-less C")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestMonitorRuntimeDiagnosticsPreservesConfirmedAdoptedAccountAndInvalidatesNewOrRevertedAccount(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	tracker := NewQuotaCooldownTracker(func() time.Time { return now })

	makeResult := func(email, keyHash string) DiscoveryResult {
		diag := RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.26",
			ExecutablePath:           "/usr/bin/agy-locked",
			AccountEmail:             email,
			AccountKeyHash:           keyHash,
			AccountIdentityKnown:     true,
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
			Models:                   []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
		}
		return DiscoveryResult{
			Diagnostics:   []RuntimeDiagnostic{diag},
			Installations: map[string]RuntimeDiagnostic{"antigravity": diag},
		}
	}

	initial := makeResult("account-a@example.com", "hash-account-a")
	// Pre-adopt email-less account B in tracker (as if a live run observed B before discovery refreshed).
	specA := OperationSpec{
		Provider:       "antigravity",
		AccountKeyHash: "hash-account-a",
	}
	baseScope := quotaCooldownBaseScopeKey(specA, "unchanged-host-fingerprint")
	scopeB := quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fingerprint", "hash-account-b", AntigravityQuotaBucket3P)
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity",
		baseScope,
		"hash-account-a",
		"hash-account-b",
		"",
		true,
		scopeB,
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
		t.Fatal("failed to pre-adopt email-less account B in tracker")
	}

	var phase atomic.Int32
	credChangedCh := make(chan string, 8)
	publishedCh := make(chan RuntimeDiagnostic, 8)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			QuotaCooldown:         tracker,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fingerprint"
			},
			OnCredentialsChanged: func(rt string) {
				tracker.ClearRuntime(rt)
				select {
				case credChangedCh <- rt:
				default:
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				switch phase.Load() {
				case 1:
					return makeResult("", "hash-account-b"), nil
				case 2:
					return makeResult("", "hash-account-c"), nil
				default:
					return initial, nil
				}
			},
			OnChanged: func(result DiscoveryResult) error {
				if len(result.Diagnostics) > 0 {
					tracker.ConfirmObservedAccount("antigravity", result.Diagnostics[0].AccountKeyHash)
					publishedCh <- result.Diagnostics[0]
				}
				return nil
			},
		})
	}()

	// 1. Monitor confirms already-adopted B -> must NOT fire OnCredentialsChanged and must preserve B cooldown.
	phase.Store(1)
	select {
	case diag := <-publishedCh:
		if diag.AccountEmail != "" || !diag.AccountIdentityKnown || diag.AccountKeyHash != "hash-account-b" {
			t.Fatalf("published B diag = %+v, want empty email + known + hash-account-b", diag)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnChanged confirming hash-account-b")
	}
	select {
	case rt := <-credChangedCh:
		t.Fatalf("OnCredentialsChanged(%q) fired while confirming already-adopted hash-account-b", rt)
	case <-time.After(60 * time.Millisecond):
	}
	if cd, active := tracker.Active(scopeB); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
		t.Fatalf("B cooldown after monitor confirmation = (%+v, active=%v), want preserved active cooldown", cd, active)
	}

	// 2. Monitor sees genuinely new C -> MUST fire OnCredentialsChanged once and clear B cooldown.
	phase.Store(2)
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged on switch to hash-account-c")
	}
	select {
	case diag := <-publishedCh:
		if diag.AccountKeyHash != "hash-account-c" {
			t.Fatalf("published C diag = %+v, want hash-account-c", diag)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnChanged on switch to hash-account-c")
	}
	if _, active := tracker.Active(scopeB); active {
		t.Fatal("B cooldown survived monitor switch to hash-account-c")
	}

	// 3. Re-adopt a different account D pre-refresh while monitor still holds C, then have monitor rediscover C:
	// the conflicting observed account D must still trigger OnCredentialsChanged + OnChanged and clear D's cooldown.
	scopeD := quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fingerprint", "hash-account-d", AntigravityQuotaBucket3P)
	if _, _, applied := tracker.adoptObservedAndRecordIfGeneration(
		"antigravity",
		baseScope,
		"hash-account-c",
		"hash-account-d",
		"",
		true,
		scopeD,
		QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucket3P,
			AccountEmail:         "",
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		},
		tracker.Generation("antigravity"),
	); !applied {
		t.Fatal("failed to pre-adopt account D before revert-to-C check")
	}
	select {
	case rt := <-credChangedCh:
		if rt != "antigravity" {
			t.Fatalf("OnCredentialsChanged on revert C != adopted D = %q, want antigravity", rt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnCredentialsChanged when discovery C conflicts with adopted D")
	}
	select {
	case diag := <-publishedCh:
		if diag.AccountKeyHash != "hash-account-c" {
			t.Fatalf("published C diag on conflict = %+v, want hash-account-c", diag)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnChanged when discovery C conflicts with adopted D")
	}
	if _, active := tracker.Active(scopeD); active {
		t.Fatal("adopted D cooldown survived conflicting monitor discovery of hash-account-c")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestExecutorWrapperSwitchToEmailLessAccountIsolatesCooldownsAndPreservesEmptyEmail(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	setupHostEnv := func(t *testing.T, root string) map[string]string {
		t.Helper()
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
		return env
	}

	t.Run("account A active cooldown and late 429 do not block email-less B or leak A email", func(t *testing.T) {
		root := t.TempDir()
		env := setupHostEnv(t, root)
		tracker := NewQuotaCooldownTracker(clock)

		startedA := make(chan struct{})
		releaseA := make(chan struct{})
		var calls atomic.Int32

		executor := Executor{
			QuotaCooldown: tracker,
			Now:           clock,
			// Host ~/.gemini fingerprint stays constant across wrapper A and email-less B.
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
						calls.Add(1)
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						switch prompt {
						case "op-a-late-429":
							go func() {
								close(startedA)
								<-releaseA
								outcome <- native.Outcome{
									Status: "failed",
									Error:  "Individual quota reached. Resets in 2h.",
								}
								close(outcome)
							}()
						case "op-b-ok":
							outcome <- native.Outcome{Status: "completed", Output: "ok-b"}
							close(outcome)
						case "op-b-fail":
							outcome <- native.Outcome{
								Status: "failed",
								Error:  "Individual quota reached. Resets in 1h.",
							}
							close(outcome)
						default:
							outcome <- native.Outcome{Status: "completed", Output: "unexpected"}
							close(outcome)
						}
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}

		specA := OperationSpec{
			OperationKind:            "run.start",
			Provider:                 "antigravity",
			ExecutablePath:           "/usr/bin/agy-locked",
			ExecutableOverride:       filepath.Join(env["HOME"], ".lingerx", "tools", "agy-locked"),
			ExecutableOverrideSource: "env",
			WorkingDirectory:         root,
			Environment:              env,
			AccountEmail:             "account-a@example.com",
			AccountKeyHash:           "hash-wrapper-a",
			AccountIdentityKnown:     true,
			Model:                    "claude-opus-4-6",
			Prompt:                   "op-a-late-429",
			TaskID:                   "op_a_late_429",
		}
		specB := OperationSpec{
			OperationKind:            "run.start",
			Provider:                 "antigravity",
			ExecutablePath:           "/usr/bin/agy-locked",
			ExecutableOverride:       filepath.Join(env["HOME"], ".lingerx", "tools", "agy-locked"),
			ExecutableOverrideSource: "env",
			WorkingDirectory:         root,
			Environment:              env,
			AccountEmail:             "",
			AccountKeyHash:           "hash-wrapper-b",
			AccountIdentityKnown:     true,
			Model:                    "claude-opus-4-6",
			Prompt:                   "op-b-ok",
			TaskID:                   "op_b_ok",
		}

		// Pre-seed an active account-wide (all bucket) cooldown for wrapper account A.
		tracker.Record(quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fp", "hash-wrapper-a", AntigravityQuotaBucketAll), QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucketAll,
			AccountEmail:         "account-a@example.com",
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		})

		// Start an in-flight A op on gemini bucket that will finish late with 429.
		specAGemini := specA
		specAGemini.Model = "gemini-4-neon"
		execA, err := executor.Start(context.Background(), specAGemini, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specA): %v", err)
		}
		// Note: execA is blocked by A's own all-bucket cooldown; clear A's all-bucket
		// only to let an in-flight A run begin, then re-seed A's all-bucket cooldown.
		<-execA.Result
		tracker.Clear(quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fp", "hash-wrapper-a", AntigravityQuotaBucketAll))

		execA, err = executor.Start(context.Background(), specA, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specA in-flight): %v", err)
		}
		<-startedA

		tracker.Record(quotaCooldownScopeKeyWithIdentity(specA, "unchanged-host-fp", "hash-wrapper-a", AntigravityQuotaBucketAll), QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucketAll,
			AccountEmail:         "account-a@example.com",
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		})

		// Release A's late 429 (records 3p cooldown for hash-wrapper-a without any generation bump).
		close(releaseA)
		resA := <-execA.Result
		if resA.Status != "failed" || resA.FailureCode != "rate_limited" || resA.AccountEmail != "account-a@example.com" {
			t.Fatalf("resA = %+v, want rate_limited with account-a@example.com", resA)
		}

		// Email-less B must NOT be blocked by A's active 3p or all-bucket cooldowns.
		execB, err := executor.Start(context.Background(), specB, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specB): %v", err)
		}
		resB := <-execB.Result
		if resB.Status != "completed" || resB.Output != "ok-b" || resB.CooldownBlocked {
			t.Fatalf("resB = %+v, want completed without cooldown block", resB)
		}

		// When email-less B itself fails with 429, neither A's email nor host email may leak.
		specBFail := specB
		specBFail.Prompt = "op-b-fail"
		specBFail.TaskID = "op_b_fail"
		execBFail, err := executor.Start(context.Background(), specBFail, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specBFail): %v", err)
		}
		resBFail := <-execBFail.Result
		if resBFail.Status != "failed" || resBFail.FailureCode != "rate_limited" || resBFail.CooldownBlocked {
			t.Fatalf("resBFail = %+v, want initial 429 failure", resBFail)
		}
		if resBFail.AccountEmail != "" || !resBFail.AccountIdentityKnown {
			t.Fatalf("resBFail identity = (%q, known=%v), want empty authoritative email", resBFail.AccountEmail, resBFail.AccountIdentityKnown)
		}
		if resBFail.QuotaLimit == nil || resBFail.QuotaLimit.AccountEmail != "" || !resBFail.QuotaLimit.AccountIdentityKnown {
			t.Fatalf("resBFail.QuotaLimit = %+v, want empty authoritative email", resBFail.QuotaLimit)
		}
		if calls.Load() != 3 {
			t.Fatalf("backend calls = %d, want 3", calls.Load())
		}
	})

	t.Run("account A late success does not clear email-less B cooldown in either bucket", func(t *testing.T) {
		root := t.TempDir()
		env := setupHostEnv(t, root)
		tracker := NewQuotaCooldownTracker(clock)

		startedA := make(chan struct{})
		releaseA := make(chan struct{})
		var calls atomic.Int32

		executor := Executor{
			QuotaCooldown: tracker,
			Now:           clock,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
						calls.Add(1)
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						switch prompt {
						case "op-a-late-success":
							go func() {
								close(startedA)
								<-releaseA
								outcome <- native.Outcome{Status: "completed", Output: "ok-a"}
								close(outcome)
							}()
						case "op-b-3p-429", "op-b-all-429":
							outcome <- native.Outcome{
								Status: "failed",
								Error:  "Individual quota reached. Resets in 2h.",
							}
							close(outcome)
						default:
							outcome <- native.Outcome{Status: "completed", Output: "unexpected"}
							close(outcome)
						}
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}

		specA := OperationSpec{
			OperationKind:            "run.start",
			Provider:                 "antigravity",
			ExecutablePath:           "/usr/bin/agy-locked",
			ExecutableOverride:       filepath.Join(env["HOME"], ".lingerx", "tools", "agy-locked"),
			ExecutableOverrideSource: "env",
			WorkingDirectory:         root,
			Environment:              env,
			AccountEmail:             "account-a@example.com",
			AccountKeyHash:           "hash-wrapper-a",
			AccountIdentityKnown:     true,
			Model:                    "claude-opus-4-6",
			Prompt:                   "op-a-late-success",
			TaskID:                   "op_a_late_success",
		}
		execA, err := executor.Start(context.Background(), specA, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specA): %v", err)
		}
		<-startedA

		// Email-less B hits 429 on primary 3p bucket AND catch-all bucket.
		specB3P := OperationSpec{
			OperationKind:            "run.start",
			Provider:                 "antigravity",
			ExecutablePath:           "/usr/bin/agy-locked",
			ExecutableOverride:       filepath.Join(env["HOME"], ".lingerx", "tools", "agy-locked"),
			ExecutableOverrideSource: "env",
			WorkingDirectory:         root,
			Environment:              env,
			AccountEmail:             "",
			AccountKeyHash:           "hash-wrapper-b",
			AccountIdentityKnown:     true,
			Model:                    "claude-opus-4-6",
			Prompt:                   "op-b-3p-429",
			TaskID:                   "op_b_3p_429",
		}
		execB3P, err := executor.Start(context.Background(), specB3P, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specB3P): %v", err)
		}
		resB3P := <-execB3P.Result
		if resB3P.FailureCode != "rate_limited" || resB3P.CooldownBlocked || resB3P.AccountEmail != "" || !resB3P.AccountIdentityKnown {
			t.Fatalf("resB3P = %+v, want initial 429 with authoritative empty email", resB3P)
		}

		specBAll := specB3P
		specBAll.Model = ""
		specBAll.DefaultModel = ""
		specBAll.Prompt = "op-b-all-429"
		specBAll.TaskID = "op_b_all_429"
		execBAll, err := executor.Start(context.Background(), specBAll, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specBAll): %v", err)
		}
		resBAll := <-execBAll.Result
		if resBAll.FailureCode != "rate_limited" || resBAll.CooldownBlocked || resBAll.QuotaLimit == nil || resBAll.QuotaLimit.ModelBucket != AntigravityQuotaBucketAll {
			t.Fatalf("resBAll = %+v, want initial all-bucket 429", resBAll)
		}

		// Account A now completes successfully -> must NOT clear either of B's buckets!
		close(releaseA)
		resA := <-execA.Result
		if resA.Status != "completed" {
			t.Fatalf("resA = %+v, want completed", resA)
		}

		// Verify both B's 3p bucket and all bucket remain active and fast-fail with empty email.
		keyB3P := quotaCooldownScopeKeyWithIdentity(specB3P, "unchanged-host-fp", "hash-wrapper-b", AntigravityQuotaBucket3P)
		if cd, active := tracker.Active(keyB3P); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
			t.Fatalf("B 3p cooldown after A late success = (%+v, active=%v), want active with empty known identity", cd, active)
		}
		keyBAll := quotaCooldownScopeKeyWithIdentity(specB3P, "unchanged-host-fp", "hash-wrapper-b", AntigravityQuotaBucketAll)
		if cd, active := tracker.Active(keyBAll); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
			t.Fatalf("B all cooldown after A late success = (%+v, active=%v), want active with empty known identity", cd, active)
		}

		// Second blocked retry on 3p bucket (even with stale spec email!) must fast-fail with empty email.
		specBRetry3P := specB3P
		specBRetry3P.Model = "gpt-5.4"
		specBRetry3P.AccountEmail = "host-a@example.com"
		specBRetry3P.TaskID = "op_b_retry_3p"
		execBRetry3P, err := executor.Start(context.Background(), specBRetry3P, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specBRetry3P): %v", err)
		}
		resBRetry3P := <-execBRetry3P.Result
		if !resBRetry3P.CooldownBlocked || resBRetry3P.AccountEmail != "" || !resBRetry3P.AccountIdentityKnown {
			t.Fatalf("resBRetry3P = %+v, want CooldownBlocked with authoritative empty email", resBRetry3P)
		}
		if resBRetry3P.QuotaLimit == nil || resBRetry3P.QuotaLimit.AccountEmail != "" || !resBRetry3P.QuotaLimit.AccountIdentityKnown {
			t.Fatalf("resBRetry3P.QuotaLimit = %+v, want authoritative empty email", resBRetry3P.QuotaLimit)
		}

		// Second blocked retry on gemini bucket (blocked via B's all bucket!) must fast-fail with empty email.
		specBRetryGemini := specB3P
		specBRetryGemini.Model = "gemini-4-neon"
		specBRetryGemini.AccountEmail = "account-a@example.com"
		specBRetryGemini.TaskID = "op_b_retry_gemini"
		execBRetryGemini, err := executor.Start(context.Background(), specBRetryGemini, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(specBRetryGemini): %v", err)
		}
		resBRetryGemini := <-execBRetryGemini.Result
		if !resBRetryGemini.CooldownBlocked || resBRetryGemini.AccountEmail != "" || !resBRetryGemini.AccountIdentityKnown {
			t.Fatalf("resBRetryGemini = %+v, want CooldownBlocked via all-bucket with authoritative empty email", resBRetryGemini)
		}
		if calls.Load() != 3 {
			t.Fatalf("backend calls = %d, want 3 (both retries must fast-fail)", calls.Load())
		}
	})

	t.Run("runtimeHome wrapper email-less B 429 with nonempty stale discovery hashA adopts B before retry across both buckets", func(t *testing.T) {
		root := t.TempDir()
		runtimeHomeRoot := filepath.Join(root, "runtime-homes")
		env := setupHostEnv(t, root)
		wrapperBPayload := testAntigravityEmailLessOAuthPayload(t, "sub-wrapper-b-no-email", "ya29.wrapper-b", "1//wrapper-b")
		wrapperBIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperBPayload))
		if !ok || wrapperBIdentity.AccountKeyHash == "" {
			t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v), want valid hash", wrapperBIdentity, ok)
		}
		tracker := NewQuotaCooldownTracker(clock)
		var calls atomic.Int32

		executor := Executor{
			RuntimeHomeRoot: runtimeHomeRoot,
			QuotaCooldown:   tracker,
			Now:             clock,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "unchanged-host-fp"
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
						calls.Add(1)
						appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
						if err := os.MkdirAll(appDataDir, 0o700); err != nil {
							return nil, err
						}
						if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperBPayload), 0o600); err != nil {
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

		// Simulate stale discovery carrying NONEMPTY hashA + account-a@example.com while wrapper runs email-less B.
		spec := OperationSpec{
			OperationKind:        "run.start",
			Provider:             "antigravity",
			ExecutablePath:       "/usr/bin/agy-locked",
			WorkingDirectory:     root,
			Environment:          env,
			AccountEmail:         "account-a@example.com",
			AccountKeyHash:       "hash-account-a",
			AccountIdentityKnown: true,
			Model:                "claude-opus-4-6",
			Prompt:               "run-1-3p",
			TaskID:               "op_b_runtime_home_1",
			TenantID:             "ten-1",
			OwnerActorID:         "act-1",
			AgentID:              "agt-1",
			ScopeID:              "scope-1",
		}

		// Pre-seed a stale cooldown for account A on the gemini bucket (must be cleared when B is adopted).
		staleAGeminiKey := quotaCooldownScopeKeyWithIdentity(spec, "unchanged-host-fp", "hash-account-a", AntigravityQuotaBucketGemini)
		tracker.Record(staleAGeminiKey, QuotaLimitEvent{
			Runtime:              "antigravity",
			ModelBucket:          AntigravityQuotaBucketGemini,
			AccountEmail:         "account-a@example.com",
			AccountIdentityKnown: true,
			ResetsAt:             now.Add(2 * time.Hour),
			ParsedResetTime:      true,
		})

		exec1, err := executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(run-1): %v", err)
		}
		res1 := <-exec1.Result
		if res1.Status != "failed" || res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
			t.Fatalf("res1 = %+v, want initial 429 failure", res1)
		}
		if res1.AccountEmail != "" || !res1.AccountIdentityKnown {
			t.Fatalf("res1 identity = (%q, known=%v), want empty authoritative email", res1.AccountEmail, res1.AccountIdentityKnown)
		}
		if res1.QuotaLimit == nil || res1.QuotaLimit.AccountEmail != "" || !res1.QuotaLimit.AccountIdentityKnown {
			t.Fatalf("res1.QuotaLimit = %+v, want empty authoritative email", res1.QuotaLimit)
		}
		if _, active := tracker.Active(staleAGeminiKey); active {
			t.Fatal("stale account A cooldown survived adoption of wrapper account B")
		}
		if !tracker.MatchesObservedAccount("antigravity", wrapperBIdentity.AccountKeyHash) {
			t.Fatalf("tracker did not adopt observed wrapper B hash %q", wrapperBIdentity.AccountKeyHash)
		}

		// Immediate retry on primary 3p bucket (still carrying stale nonempty hash-account-a & account-a@example.com)
		// must resolve against adopted B and fast-fail with authoritative empty email.
		spec.Prompt = "run-2-3p-retry"
		spec.TaskID = "op_b_runtime_home_2"
		exec2, err := executor.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(run-2): %v", err)
		}
		res2 := <-exec2.Result
		if !res2.CooldownBlocked || res2.FailureCode != "rate_limited" {
			t.Fatalf("res2 = %+v, want cooldown fast-fail on primary 3p bucket", res2)
		}
		if res2.AccountEmail != "" || !res2.AccountIdentityKnown {
			t.Fatalf("res2 identity = (%q, known=%v), want empty authoritative email on fast-fail", res2.AccountEmail, res2.AccountIdentityKnown)
		}
		if res2.QuotaLimit == nil || res2.QuotaLimit.AccountEmail != "" || !res2.QuotaLimit.AccountIdentityKnown {
			t.Fatalf("res2.QuotaLimit = %+v, want empty authoritative email on fast-fail", res2.QuotaLimit)
		}
		if calls.Load() != 1 {
			t.Fatalf("backend calls = %d, want 1 (primary 3p retry must fast-fail)", calls.Load())
		}

		// Now record an account-wide (all bucket) 429 on wrapper B while discovery STILL carries stale hash-account-a.
		specAll := spec
		specAll.Model = ""
		specAll.DefaultModel = ""
		specAll.Prompt = "run-3-all"
		specAll.TaskID = "op_b_runtime_home_3_all"
		exec3, err := executor.Start(context.Background(), specAll, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(run-3-all): %v", err)
		}
		res3 := <-exec3.Result
		if res3.CooldownBlocked || res3.FailureCode != "rate_limited" || res3.QuotaLimit == nil || res3.QuotaLimit.ModelBucket != AntigravityQuotaBucketAll {
			t.Fatalf("res3 = %+v, want initial all-bucket 429", res3)
		}

		// Immediate retry on gemini bucket (no gemini-specific cooldown) STILL passing stale nonempty hash-account-a
		// must fast-fail via adopted B's catch-all bucket and preserve authoritative empty email.
		specGeminiRetry := spec
		specGeminiRetry.Model = "gemini-4-neon"
		specGeminiRetry.Prompt = "run-4-gemini-retry"
		specGeminiRetry.TaskID = "op_b_runtime_home_4_gemini"
		exec4, err := executor.Start(context.Background(), specGeminiRetry, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(run-4-gemini): %v", err)
		}
		res4 := <-exec4.Result
		if !res4.CooldownBlocked || res4.FailureCode != "rate_limited" {
			t.Fatalf("res4 = %+v, want cooldown fast-fail via catch-all bucket", res4)
		}
		if res4.AccountEmail != "" || !res4.AccountIdentityKnown {
			t.Fatalf("res4 identity = (%q, known=%v), want empty authoritative email via catch-all bucket", res4.AccountEmail, res4.AccountIdentityKnown)
		}
		if res4.QuotaLimit == nil || res4.QuotaLimit.ModelBucket != AntigravityQuotaBucketAll || res4.QuotaLimit.AccountEmail != "" || !res4.QuotaLimit.AccountIdentityKnown {
			t.Fatalf("res4.QuotaLimit = %+v, want catch-all bucket with empty authoritative email", res4.QuotaLimit)
		}
		if calls.Load() != 2 {
			t.Fatalf("backend calls = %d, want 2 (both primary and catch-all retries must fast-fail)", calls.Load())
		}
	})

	t.Run("late in-flight A completion (429 and success) after B adoption cannot revert identity or clear B cooldown", func(t *testing.T) {
		root := t.TempDir()
		runtimeHomeRoot := filepath.Join(root, "runtime-homes")
		env := setupHostEnv(t, root)
		wrapperAPayload := testAntigravityOAuthPayload(t, "account-a@example.com", "ya29.wrapper-a", "1//wrapper-a")
		wrapperBPayload := testAntigravityEmailLessOAuthPayload(t, "sub-wrapper-b-no-email", "ya29.wrapper-b", "1//wrapper-b")
		wrapperBIdentity, ok := ws.ParseAntigravityPublicIdentity([]byte(wrapperBPayload))
		if !ok || wrapperBIdentity.AccountKeyHash == "" {
			t.Fatalf("ParseAntigravityPublicIdentity(wrapperB) = (%+v, ok=%v), want valid hash", wrapperBIdentity, ok)
		}
		tracker := NewQuotaCooldownTracker(clock)

		startedA := make(chan struct{}, 2)
		releaseA := make(chan struct{})
		var calls atomic.Int32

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
						calls.Add(1)
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						appDataDir := ws.AntigravityAppDataDir(runSpec.RuntimeHome)
						if err := os.MkdirAll(appDataDir, 0o700); err != nil {
							return nil, err
						}
						switch prompt {
						case "op-a-late-429", "op-a-late-success":
							if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperAPayload), 0o600); err != nil {
								return nil, err
							}
							go func() {
								startedA <- struct{}{}
								<-releaseA
								if prompt == "op-a-late-429" {
									outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 3h."}
								} else {
									outcome <- native.Outcome{Status: "completed", Output: "ok-a"}
								}
								close(outcome)
							}()
						case "op-b-429":
							if err := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(wrapperBPayload), 0o600); err != nil {
								return nil, err
							}
							outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
							close(outcome)
						default:
							outcome <- native.Outcome{Status: "completed", Output: "unexpected"}
							close(outcome)
						}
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
			AccountKeyHash:       "hash-account-a",
			AccountIdentityKnown: true,
			Model:                "claude-opus-4-6",
			TenantID:             "ten-1",
			OwnerActorID:         "act-1",
			AgentID:              "agt-1",
		}

		// Start two in-flight A operations at generation 0.
		specA429 := baseSpec
		specA429.Prompt, specA429.TaskID, specA429.ScopeID = "op-a-late-429", "op_a_429", "scope-a-1"
		specAOK := baseSpec
		specAOK.Prompt, specAOK.TaskID, specAOK.ScopeID = "op-a-late-success", "op_a_ok", "scope-a-2"
		execA429, err := executor.Start(context.Background(), specA429, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-a-late-429): %v", err)
		}
		execAOK, err := executor.Start(context.Background(), specAOK, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-a-late-success): %v", err)
		}
		<-startedA
		<-startedA

		// Wrapper switches to email-less B; op-b finishes first with 429 -> adopts B and bumps generation 0 -> 1.
		specB := baseSpec
		specB.Prompt, specB.TaskID, specB.ScopeID = "op-b-429", "op_b_429", "scope-b-1"
		execB, err := executor.Start(context.Background(), specB, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-b-429): %v", err)
		}
		resB := <-execB.Result
		if resB.FailureCode != "rate_limited" || resB.CooldownBlocked || resB.AccountEmail != "" || !resB.AccountIdentityKnown {
			t.Fatalf("resB = %+v, want initial 429 with empty authoritative email", resB)
		}
		genAfterB := tracker.Generation("antigravity")
		if genAfterB == 0 {
			t.Fatal("expected generation to advance when adopting wrapper B")
		}

		// Release both stale gen-0 A operations concurrently under -race.
		close(releaseA)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-execA429.Result
		}()
		go func() {
			defer wg.Done()
			<-execAOK.Result
		}()
		wg.Wait()

		// Identity must stay adopted as B, generation must not change, A must not record a cooldown, and B must stay active.
		if !tracker.MatchesObservedAccount("antigravity", wrapperBIdentity.AccountKeyHash) {
			t.Fatal("late A completion reverted adopted identity away from B")
		}
		if tracker.Generation("antigravity") != genAfterB {
			t.Fatalf("generation changed after stale A completions: got %d, want %d", tracker.Generation("antigravity"), genAfterB)
		}
		keyA3P := quotaCooldownScopeKeyWithIdentity(baseSpec, "unchanged-host-fp", "hash-account-a", AntigravityQuotaBucket3P)
		if _, active := tracker.Active(keyA3P); active {
			t.Fatal("late A 429 polluted tracker with stale account A cooldown")
		}
		keyB3P := quotaCooldownScopeKeyWithIdentity(baseSpec, "unchanged-host-fp", wrapperBIdentity.AccountKeyHash, AntigravityQuotaBucket3P)
		if cd, active := tracker.Active(keyB3P); !active || cd.AccountEmail != "" || !cd.AccountIdentityKnown {
			t.Fatalf("B 3p cooldown after late A completions = (%+v, active=%v), want active with empty known email", cd, active)
		}

		// Immediate retry with stale discovery hash-account-a still hits B's cooldown with empty email.
		specRetry := baseSpec
		specRetry.Prompt, specRetry.TaskID, specRetry.ScopeID = "op-retry-after-late-a", "op_retry_after_late_a", "scope-b-2"
		execRetry, err := executor.Start(context.Background(), specRetry, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(retry): %v", err)
		}
		resRetry := <-execRetry.Result
		if !resRetry.CooldownBlocked || resRetry.AccountEmail != "" || !resRetry.AccountIdentityKnown {
			t.Fatalf("resRetry = %+v, want CooldownBlocked with empty authoritative email", resRetry)
		}
		if calls.Load() != 3 {
			t.Fatalf("backend calls = %d, want 3 (retry must fast-fail)", calls.Load())
		}
	})
}

func TestAntigravityInternalIdentityFieldsNeverSerializeToWireJSON(t *testing.T) {
	t.Parallel()
	const localHash = "deadbeefcafebabe0123456789abcdef0123456789abcdef0123456789abcdef"
	diag := RuntimeDiagnostic{
		Type:                        "antigravity",
		Status:                      "ready",
		Protocol:                    "acp",
		Version:                     "1.5.26",
		CheckedAt:                   time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC),
		AccountEmail:                "",
		AccountKeyHash:              localHash,
		AccountIdentityKnown:        true,
		AccountObservationCached:    true,
		AccountIdentityInconclusive: true,
		ExecutableOverride:          "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource:    "env",
		Models:                      []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
	}

	rawDiagList, err := DiagnosticsJSON([]RuntimeDiagnostic{diag})
	if err != nil {
		t.Fatalf("DiagnosticsJSON: %v", err)
	}
	rawDiagSingle, err := json.Marshal(diag)
	if err != nil {
		t.Fatalf("json.Marshal(diag): %v", err)
	}
	quotaEvent := QuotaLimitEvent{
		Runtime:              "antigravity",
		AccountEmail:         "",
		AccountIdentityKnown: true,
		ModelBucket:          AntigravityQuotaBucket3P,
		ResetsAt:             time.Date(2026, 12, 16, 4, 0, 0, 0, time.UTC),
		ParsedResetTime:      true,
		RawMessage:           "Antigravity subscription quota resets at 2026-12-16T04:00:00Z",
	}
	rawQuotaEvent, err := json.Marshal(quotaEvent)
	if err != nil {
		t.Fatalf("json.Marshal(quotaEvent): %v", err)
	}
	probe := native.AntigravityProbe{
		AccountEmail:         "",
		AccountIdentityKnown: true,
		AccountKeyHash:       localHash,
	}
	rawProbe, err := json.Marshal(probe)
	if err != nil {
		t.Fatalf("json.Marshal(probe): %v", err)
	}
	rawResult, err := json.Marshal(Result{
		Status:               "failed",
		FailureCode:          "rate_limited",
		AccountEmail:         "",
		AccountIdentityKnown: true,
		QuotaLimit:           &quotaEvent,
	})
	if err != nil {
		t.Fatalf("json.Marshal(Result): %v", err)
	}
	rawCooldown, err := json.Marshal(QuotaCooldown{
		Runtime:              "antigravity",
		ModelBucket:          AntigravityQuotaBucket3P,
		AccountEmail:         "",
		AccountIdentityKnown: true,
		ResetsAt:             time.Date(2026, 12, 16, 4, 0, 0, 0, time.UTC),
		ParsedResetTime:      true,
	})
	if err != nil {
		t.Fatalf("json.Marshal(QuotaCooldown): %v", err)
	}
	rawPublicIdentity, err := json.Marshal(ws.AntigravityPublicIdentity{
		Email:          "",
		Subject:        "sub-local-1",
		AuthMethod:     "oauth",
		AccountKeyHash: localHash,
	})
	if err != nil {
		t.Fatalf("json.Marshal(AntigravityPublicIdentity): %v", err)
	}

	for label, payload := range map[string]string{
		"DiagnosticsJSON":           string(rawDiagList),
		"RuntimeDiag":               string(rawDiagSingle),
		"QuotaLimitEvent":           string(rawQuotaEvent),
		"Probe":                     string(rawProbe),
		"Result":                    string(rawResult),
		"QuotaCooldown":             string(rawCooldown),
		"AntigravityPublicIdentity": string(rawPublicIdentity),
	} {
		for _, forbidden := range []string{
			localHash,
			"AccountKeyHash",
			"account_key_hash",
			"AccountIdentityKnown",
			"account_identity_known",
			"AccountObservationCached",
			"account_observation_cached",
			"AccountIdentityInconclusive",
			"account_identity_inconclusive",
		} {
			if strings.Contains(payload, forbidden) {
				t.Fatalf("%s leaked internal field %q: %s", label, forbidden, payload)
			}
		}
	}

	specType := reflect.TypeOf(OperationSpec{})
	for _, fieldName := range []string{"AccountKeyHash", "AccountIdentityKnown"} {
		field, ok := specType.FieldByName(fieldName)
		if !ok {
			t.Fatalf("OperationSpec missing expected field %s", fieldName)
		}
		if gotTag := field.Tag.Get("json"); gotTag != "-" {
			t.Fatalf("OperationSpec.%s json tag = %q, want \"-\"", fieldName, gotTag)
		}
	}
}
