package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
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
