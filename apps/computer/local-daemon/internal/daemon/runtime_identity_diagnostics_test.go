package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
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
		},
	}
	rawInput, err := provider.DiagnosticsJSON(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	rawBeforeWelcome, changed := filterGatewayDiagnosticsJSON(rawInput, true, true, true, false)
	if !changed {
		t.Fatal("expected filterGatewayDiagnosticsJSON to report changed=true when runtimeIdentityDiagnostics is false")
	}
	beforeText := string(rawBeforeWelcome)
	for _, forbidden := range []string{"account_email", "executable_override", "executable_override_source", "oldwinter9@gmail.com", "agy-locked"} {
		if strings.Contains(beforeText, forbidden) {
			t.Fatalf("diagnostics before welcome leaked %q: %s", forbidden, beforeText)
		}
	}

	rawAfterWelcome, changedAfter := filterGatewayDiagnosticsJSON(rawInput, true, true, true, true)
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

func TestTerminalPayloadPreservesAuthoritativeEmptyEmailOnInitial429AndCooldownFastFail(t *testing.T) {
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	staleSpec := provider.OperationSpec{
		Provider:                 "antigravity",
		OperationKind:            "run.start",
		AccountEmail:             "host-a@example.com",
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
