package provider

import (
	"context"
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
	t.Parallel()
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
	t.Parallel()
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

func TestRejectedModelsCustomAntigravityFingerprintAndMonitorCredentialDetection(t *testing.T) {
	t.Parallel()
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

func TestAntigravityQuotaCooldownSurvivesRoutineOAuthTokenRefresh(t *testing.T) {
	t.Parallel()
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

func TestExecutorIgnoresStaleAntigravityCompletionCooldownAcrossAccountSwitch(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 1, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	t.Run("late 429 from account A after switch to B keeps A failure metadata and does not pollute B cooldown", func(t *testing.T) {
		root := t.TempDir()
		home := filepath.Join(root, "home")
		env := map[string]string{
			"HOME":            home,
			"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
			"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
		}
		hostDir := localworkspace.AntigravityUserAppDataDir(env)
		if err := os.MkdirAll(hostDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeHostEmail := func(email string) {
			t.Helper()
			payload := testAntigravityOAuthPayload(t, email, "ya29."+email, "1//"+email)
			if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(payload), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		writeHostEmail("account-a@example.com")

		tracker := NewQuotaCooldownTracker(clock)
		var credFP atomic.Value
		credFP.Store("fp-account-a")

		startedA := make(chan struct{})
		releaseA := make(chan struct{})
		var calls atomic.Int32

		executor := Executor{
			QuotaCooldown: tracker,
			Now:           clock,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return credFP.Load().(string)
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
						calls.Add(1)
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						if prompt == "op-a" {
							go func() {
								close(startedA)
								<-releaseA
								outcome <- native.Outcome{
									Status: "failed",
									Error:  "Individual quota reached. Resets in 2h.",
								}
								close(outcome)
							}()
						} else {
							outcome <- native.Outcome{Status: "completed", Output: "ok-b"}
							close(outcome)
						}
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}

		execA, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:            "run.start",
			Provider:                 "antigravity",
			ExecutablePath:           "/usr/bin/fake-agy",
			ExecutableOverride:       filepath.Join(home, ".lingerx", "tools", "agy-a"),
			ExecutableOverrideSource: "env",
			WorkingDirectory:         root,
			Environment:              env,
			Model:                    "claude-opus-4-6",
			Prompt:                   "op-a",
			TaskID:                   "op_a_late_429",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-a): %v", err)
		}
		<-startedA

		// Switch active account A -> B while op-a is in flight.
		writeHostEmail("account-b@example.com")
		credFP.Store("fp-account-b")

		// Release op-a to fail with 429.
		close(releaseA)
		resA := <-execA.Result
		if resA.Status != "failed" || resA.FailureCode != "rate_limited" {
			t.Fatalf("resA = %+v, want rate_limited failure", resA)
		}
		if resA.AccountEmail != "account-a@example.com" {
			t.Fatalf("resA.AccountEmail = %q, want account-a@example.com (pinned at start)", resA.AccountEmail)
		}
		if resA.QuotaLimit == nil || resA.QuotaLimit.AccountEmail != "account-a@example.com" {
			t.Fatalf("resA.QuotaLimit = %+v, want AccountEmail=account-a@example.com", resA.QuotaLimit)
		}
		if resA.ExecutableOverride != "~/.lingerx/tools/agy-a" || resA.ExecutableOverrideSource != "env" {
			t.Fatalf("resA override = (%q, %q), want (~/.lingerx/tools/agy-a, env)", resA.ExecutableOverride, resA.ExecutableOverrideSource)
		}

		// Account B must NOT be placed into cooldown by A's late 429.
		execB, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			Environment:      env,
			Model:            "claude-opus-4-6",
			Prompt:           "op-b",
			TaskID:           "op_b_after_switch",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-b): %v", err)
		}
		resB := <-execB.Result
		if resB.Status != "completed" || resB.Output != "ok-b" || resB.CooldownBlocked {
			t.Fatalf("resB = %+v, want completed without cooldown block", resB)
		}
		if calls.Load() != 2 {
			t.Fatalf("backend calls = %d, want 2", calls.Load())
		}
	})

	t.Run("late success from account A after switch to B does not clear B cooldown", func(t *testing.T) {
		root := t.TempDir()
		tracker := NewQuotaCooldownTracker(clock)
		var credFP atomic.Value
		credFP.Store("fp-account-a")

		startedA := make(chan struct{})
		releaseA := make(chan struct{})
		var calls atomic.Int32

		executor := Executor{
			QuotaCooldown: tracker,
			Now:           clock,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return credFP.Load().(string)
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
						calls.Add(1)
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						switch prompt {
						case "op-a-success":
							go func() {
								close(startedA)
								<-releaseA
								outcome <- native.Outcome{Status: "completed", Output: "ok-a"}
								close(outcome)
							}()
						case "op-b-429":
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

		execA, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			AccountEmail:     "account-a@example.com",
			Model:            "claude-opus-4-6",
			Prompt:           "op-a-success",
			TaskID:           "op_a_late_success",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-a-success): %v", err)
		}
		<-startedA

		// Switch A -> B and let B enter 3p cooldown.
		credFP.Store("fp-account-b")
		execB1, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			AccountEmail:     "account-b@example.com",
			Model:            "claude-opus-4-6",
			Prompt:           "op-b-429",
			TaskID:           "op_b_429",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-b-429): %v", err)
		}
		resB1 := <-execB1.Result
		if resB1.FailureCode != "rate_limited" {
			t.Fatalf("resB1 = %+v, want rate_limited", resB1)
		}

		// Now let op-a finish successfully -> must NOT clear account B's active cooldown!
		close(releaseA)
		resA := <-execA.Result
		if resA.Status != "completed" {
			t.Fatalf("resA = %+v, want completed", resA)
		}

		execB2, err := executor.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			AccountEmail:     "account-b@example.com",
			Model:            "claude-opus-4-6",
			Prompt:           "op-b-blocked",
			TaskID:           "op_b_blocked",
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Start(op-b-blocked): %v", err)
		}
		resB2 := <-execB2.Result
		if !resB2.CooldownBlocked || resB2.AccountEmail != "account-b@example.com" {
			t.Fatalf("resB2 = %+v, want CooldownBlocked=true with AccountEmail=account-b@example.com", resB2)
		}
		if calls.Load() != 2 {
			t.Fatalf("backend calls = %d, want 2 (B2 must fast-fail from cooldown)", calls.Load())
		}
	})

	t.Run("generation invalidation blocks stale completion writes and clears concurrently", func(t *testing.T) {
		root := t.TempDir()
		tracker := NewQuotaCooldownTracker(clock)
		release := make(chan struct{})
		started := make(chan struct{}, 2)

		executor := Executor{
			QuotaCooldown: tracker,
			Now:           clock,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				return "same-fp-reauthed"
			},
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, prompt string, _ native.RunSpec) (*native.Run, error) {
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						go func() {
							started <- struct{}{}
							<-release
							if prompt == "stale-429" {
								outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
							} else {
								outcome <- native.Outcome{Status: "completed", Output: "ok"}
							}
							close(outcome)
						}()
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}

		specBase := OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/usr/bin/fake-agy",
			WorkingDirectory: root,
			AccountEmail:     "account-a@example.com",
			Model:            "claude-opus-4-6",
		}
		spec1 := specBase
		spec1.Prompt, spec1.TaskID = "stale-429", "op_gen0_429"
		spec2 := specBase
		spec2.Prompt, spec2.TaskID = "stale-ok", "op_gen0_ok"

		exec1, err := executor.Start(context.Background(), spec1, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		exec2, err := executor.Start(context.Background(), spec2, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		<-started
		<-started

		// ClearRuntime advances antigravity generation from 0 -> 1.
		tracker.ClearRuntime("antigravity")
		scopeKey := quotaCooldownScopeKeyWithFingerprint(specBase, "same-fp-reauthed", AntigravityQuotaBucket3P)
		gen1Resets := now.Add(3 * time.Hour)
		tracker.Record(scopeKey, QuotaLimitEvent{
			Runtime:         "antigravity",
			ModelBucket:     AntigravityQuotaBucket3P,
			AccountEmail:    "account-fresh@example.com",
			ResetsAt:        gen1Resets,
			ParsedResetTime: true,
		})

		close(release)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-exec1.Result
		}()
		go func() {
			defer wg.Done()
			<-exec2.Result
		}()
		wg.Wait()

		cd, active := tracker.Active(scopeKey)
		if !active {
			t.Fatal("stale gen-0 completion cleared gen-1 cooldown")
		}
		if cd.AccountEmail != "account-fresh@example.com" || !cd.ResetsAt.Equal(gen1Resets) {
			t.Fatalf("gen-1 cooldown mutated by stale gen-0 completion: %+v", cd)
		}
	})
}
